/**
 * Order flow for the placeOrders gateway. Dependencies are injected so the
 * broker / ledger ordering and failure handling can be unit tested.
 */
export function closingBalanceOf(ledgerResponse) {
    const { data: { closing_balance } = {} } = ledgerResponse || {};
    return closing_balance === undefined ? null : closing_balance;
}

function httpError(statusCode, message) {
    const err = new Error(message);
    err.statusCode = statusCode;
    return err;
}

/** Tag an error with whether the strategy may resend the same order. */
function retrySafe(err, safe) {
    const e = err instanceof Error ? err : new Error(String(err));
    e.retrySafe = safe;
    return e;
}

export function createOrderFlow(deps) {
    function ledgerBodyFor(body, strategy_details, brokerRef, brokerOrderIds) {
        return {
            ...body,
            broker_execution: { broker: strategy_details.external_broker_id || 'upstox', broker_ref: brokerRef, broker_order_ids: brokerOrderIds },
        };
    }

    /**
     * A request for a client_order_id that already reached the broker.
     * Accepted: answer as the first request did, without a second broker call.
     * The ledger write is repeated (idempotent on client_order_id) so a retry
     * heals a ledger write the first request lost; the balance is left alone.
     * Still in flight or unknown: refuse, and tell the strategy not to resend.
     */
    async function handleDuplicate(body, strategy_details, clientOrderId, existing = {}) {
        if (existing.state !== 'ACCEPTED') {
            throw retrySafe(
                httpError(409, `LIVE order ${clientOrderId} was already submitted (state ${existing.state || 'unknown'}); not sent again`),
                false
            );
        }
        console.warn(`Duplicate LIVE order ${clientOrderId}: already accepted by the broker; not sent again.`);
        const brokerOrderIds = existing.broker_order_ids || [];
        try {
            await deps.recordTradeInLedger(ledgerBodyFor(body, strategy_details, existing.broker_ref, brokerOrderIds));
        } catch (err) {
            console.error(`CRITICAL: ledger write for accepted order ${clientOrderId} failed again:`, err.message || err);
        }
        return { status: 'success', duplicate: true, data: { order_ids: brokerOrderIds } };
    }

    async function releaseClaim(clientOrderId) {
        try {
            await deps.liveOrderGate.release(clientOrderId);
        } catch (err) {
            console.error(`Failed to release the order gate for ${clientOrderId}; a retry will be refused until it expires:`, err.message || err);
        }
    }

    /**
     * Live order with an external broker. The broker is always called first and
     * the ledger is written only after the broker accepts, so a rejection never
     * leaves a ledger trade (or a ledger-written Redis balance) behind.
     * The broker is called at most once per client_order_id (liveOrderGate), and
     * every error says whether the strategy may resend (`retrySafe`).
     * The response is sent only after the broker call, the ledger write and the
     * Redis balance update have all finished, so the strategy's next tick always
     * sees the post-order balance.
     */
    async function handleLiveBrokerOrder(body, strategy_details, isBacktest) {
        const { getAccessTokenFromRedis, placeOrders, buildBrokerOrderPayload, liveOrderGate, getClientOrderId } = deps;
        // Validate the Upstox payload before anything else; throws 400 on bad input.
        const brokerPayloadObject = buildBrokerOrderPayload(body);
        const brokerPayload = JSON.stringify(brokerPayloadObject);
        const clientOrderId = String(getClientOrderId(body));
        const brokerRef = brokerPayloadObject.tag;

        // At most one broker call per client_order_id, across retries and pods.
        let claim;
        try {
            claim = await liveOrderGate.claim(clientOrderId);
        } catch (err) {
            // The broker was not called, so the strategy may retry.
            throw retrySafe(httpError(503, `LIVE order refused: order gate unavailable (${err.message || err})`), true);
        }
        if (!claim.claimed) {
            return handleDuplicate(body, strategy_details, clientOrderId, claim.existing);
        }

        let access_token;
        try {
            // Throws 401 if token missing/expired — no silent fallback.
            access_token = await getAccessTokenFromRedis(strategy_details.user_id);
        } catch (err) {
            await releaseClaim(clientOrderId);
            throw retrySafe(err, true);
        }

        let brokerResult;
        try {
            brokerResult = await placeOrders(access_token, brokerPayload);
        } catch (err) {
            if (err.brokerOutcome === 'UNKNOWN') {
                console.error(
                    `CRITICAL: Upstox order outcome unknown for client_order_id ${clientOrderId} (broker tag ${brokerRef}). `
                    + 'Not retried; check the Upstox order book for this tag.'
                );
                await liveOrderGate.markUnknown(clientOrderId, { broker_ref: brokerRef }).catch((e) => {
                    console.error(`Failed to mark order ${clientOrderId} UNKNOWN (it stays SUBMITTING):`, e.message || e);
                });
                throw retrySafe(err, false);
            }
            // REJECTED or NOT_SENT: the broker holds no order, so a retry is allowed.
            await releaseClaim(clientOrderId);
            throw retrySafe(err, err.brokerOutcome === 'NOT_SENT');
        }

        const brokerOrderIds = brokerResult.broker_order_ids || [];
        await liveOrderGate.markAccepted(clientOrderId, { broker_ref: brokerRef, broker_order_ids: brokerOrderIds }).catch((e) => {
            console.error(`Failed to mark order ${clientOrderId} ACCEPTED (it stays SUBMITTING, so duplicates are still refused):`, e.message || e);
        });

        // From here the broker holds the order and the gate says ACCEPTED, so a
        // retry of this request is answered from the gate, never re-sent.
        try {
            return await finishAcceptedOrder(body, strategy_details, isBacktest, brokerRef, brokerOrderIds, brokerResult);
        } catch (err) {
            throw retrySafe(err, true);
        }
    }

    async function finishAcceptedOrder(body, strategy_details, isBacktest, brokerRef, brokerOrderIds, brokerResult) {
        const { recordTradeInLedger, getLiveAccountBalance, setAccountBalanceToRedis, resolveBalanceAfterLiveOrder } = deps;
        const ledgerBody = ledgerBodyFor(body, strategy_details, brokerRef, brokerOrderIds);

        let ledgerResponse = null;
        try {
            ledgerResponse = await recordTradeInLedger(ledgerBody);
        } catch (err) {
            console.error('CRITICAL: broker accepted the order but the ledger write failed after retries:', err.message || err);
        }

        const ledgerClosingBalance = closingBalanceOf(ledgerResponse);

        let liveBalance = null;
        try {
            liveBalance = await getLiveAccountBalance(strategy_details.user_id);
        } catch (err) {
            console.error('Failed to fetch live account balance after order (keeping ledger balance):', err.message || err);
        }

        const { balanceToStore, balanceSource } = resolveBalanceAfterLiveOrder(ledgerClosingBalance, liveBalance);
        if (balanceToStore !== null) {
            await setAccountBalanceToRedis(strategy_details.account_id, balanceToStore, strategy_details.deployment_id, isBacktest);
            if (balanceSource === 'ledger_kept_over_zero_live') {
                console.warn(
                    `Keeping ledger balance ${ledgerClosingBalance} for account ${strategy_details.account_id}; live availableMargin was ${liveBalance}`
                );
            }
        }

        return brokerResult;
    }

    /** PAPER and BACKTEST orders: ledger only, never the external broker. */
    async function handleInternalOrder(body, strategy_details, isBacktest) {
        const { recordTradeInLedger, setAccountBalanceToRedis } = deps;
        try {
            const ledgerResponse = await recordTradeInLedger(body);
            const closing_balance = closingBalanceOf(ledgerResponse);
            if (closing_balance !== null) {
                await setAccountBalanceToRedis(strategy_details.account_id, closing_balance, strategy_details.deployment_id, isBacktest);
            } else {
                console.warn('⚠️ Warning: Received invalid closing balance from BackTestApp:', closing_balance);
            }
        } catch (err) {
            // No broker involved and the ledger is idempotent on client_order_id.
            throw retrySafe(err, true);
        }
        return isBacktest
            ? 'Backtest Mode: Order recorded internally; not sent to a broker.'
            : 'Paper Mode: Order recorded internally; not sent to a broker.';
    }

    return { handleLiveBrokerOrder, handleInternalOrder };
}
