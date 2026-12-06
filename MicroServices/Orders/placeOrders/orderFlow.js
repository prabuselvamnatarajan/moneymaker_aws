import { brokerRefFor } from './brokerRef.js';
import { BROKER_HOLDS_ORDER, LIVE_ORDER_STATES } from './liveOrderGate.js';
import { estimateOrderCost } from './reservations.js';

/**
 * Order flow for the placeOrders gateway. Dependencies are injected so the
 * ordering and failure handling can be unit tested.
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

/** A BUY that opens or adds to a position needs cash; exits and forced flattens never wait for it. */
export function isEntryBuy(body = {}) {
    return String(body.transaction_type).toUpperCase() === 'BUY' && !body.force_close && !(body.strategy_details && body.strategy_details.force_close);
}

/** Where a broker keeps the order (Groww looks orders up per segment). */
function segmentOf(brokerBody) {
    return (brokerBody && brokerBody.segment) || null;
}

export function createOrderFlow(deps) {
    const log = deps.logger || console;

    /** Release what a request holds when the broker certainly holds no order. */
    async function releaseAll(clientOrderId, record) {
        const { liveOrderGate, reservations } = deps;
        if (record.reserved && reservations) {
            await reservations.release(record.account_id, clientOrderId).catch((err) => {
                log.error(`Failed to release the reservation for ${clientOrderId} (expires on its own):`, err.message || err);
            });
        }
        await liveOrderGate.release(clientOrderId).catch((err) => {
            log.error(`Failed to release the order gate for ${clientOrderId}; a retry will be refused until it expires:`, err.message || err);
        });
    }

    /**
     * A request for a client_order_id that was already sent. If the broker holds
     * the order, answer as the first request did (the tracker books it). If the
     * outcome is still open (in flight, unknown) or it was rejected, refuse and
     * tell the strategy not to resend.
     */
    function answerDuplicate(clientOrderId, existing = {}) {
        if (BROKER_HOLDS_ORDER.has(existing.state)) {
            log.warn(`Duplicate LIVE order ${clientOrderId}: the broker already holds it (${existing.state}); not sent again.`);
            return {
                status: 'success',
                duplicate: true,
                broker: existing.broker,
                broker_ref: existing.broker_ref,
                data: { order_ids: existing.broker_order_ids || [] },
            };
        }
        throw retrySafe(
            httpError(409, `LIVE order ${clientOrderId} was already submitted (state ${existing.state || 'unknown'}); not sent again`),
            false
        );
    }

    /**
     * Live order with an external broker, answered as soon as the broker accepts.
     *
     * 1. Validate and build the broker's body (400 before anything is held).
     * 2. Claim the client_order_id: at most one broker call per id, across retries and pods.
     * 3. In parallel: the broker session, and the account's entry freeze.
     * 4. Rate limit per broker user, then reserve the cash for an entry BUY
     *    (one Lua script: two deployments on one account cannot spend the same rupee).
     * 5. Place the order once, with a hard deadline.
     *    - accepted: record ACCEPTED, hand it to the tracker, answer success.
     *      The ledger is written by the tracker from the broker's fills.
     *    - rejected / not sent: release everything; the strategy may resend.
     *    - unknown (timeout, 5xx): keep everything held, let the tracker find
     *      the order by our reference; the strategy must not resend.
     */
    async function handleLiveBrokerOrder(body, strategy_details) {
        const { registry, liveOrderGate, getClientOrderId, rateLimiter, reservations, entryFreeze, tracker, journal } = deps;
        const adapter = registry.get(strategy_details.external_broker_id);
        const clientOrderId = String(getClientOrderId(body));
        const brokerRef = brokerRefFor(clientOrderId);
        const entry = isEntryBuy(body);

        let brokerBody;
        try {
            brokerBody = await adapter.buildOrder(body, { brokerRef });
        } catch (err) {
            // Validation (400/409) or the instrument lookup failing; nothing is held.
            if (!err.statusCode) err.statusCode = 503;
            throw retrySafe(err, err.statusCode >= 500);
        }

        let estimatedCost = 0;
        if (entry) {
            estimatedCost = estimateOrderCost(body);
            if (!(estimatedCost > 0)) {
                throw retrySafe(httpError(400, 'LIVE BUY refused: no price or ltp to size the cash reservation'), false);
            }
        }

        const record = {
            broker: adapter.id,
            broker_ref: brokerRef,
            user_id: String(strategy_details.user_id),
            account_id: strategy_details.account_id != null ? String(strategy_details.account_id) : null,
            deployment_id: strategy_details.deployment_id != null ? String(strategy_details.deployment_id) : null,
            side: String(body.transaction_type).toUpperCase(),
            quantity: Number(body.quantity),
            price: Number(body.price) || Number(body.ltp) || 0,
            segment: segmentOf(brokerBody),
            entry,
            reserved: false,
            estimated_cost: estimatedCost,
            submitted_at: new Date().toISOString(),
            ledger_body: body,
        };

        let claim;
        try {
            claim = await liveOrderGate.claim(clientOrderId, record);
        } catch (err) {
            throw retrySafe(httpError(503, `LIVE order refused: order gate unavailable (${err.message || err})`), true);
        }
        if (!claim.claimed) {
            return answerDuplicate(clientOrderId, claim.existing);
        }

        let session;
        try {
            const [s, frozen] = await Promise.all([
                adapter.getSession(record.user_id),
                entry && record.account_id ? entryFreeze.isFrozen(record.account_id) : null,
            ]);
            session = s;
            if (frozen) {
                throw retrySafe(httpError(423, `LIVE entry refused: new entries on account ${record.account_id} are frozen (${frozen.reason}). Exits are still allowed.`), false);
            }
            const allowed = await rateLimiter.take(`${adapter.id}:${record.user_id}`, adapter.limits.ordersPerSecond);
            if (!allowed) {
                throw retrySafe(httpError(429, `LIVE order refused: ${adapter.name} order rate limit reached for this user; try on the next tick`), true);
            }
            if (entry) {
                if (!record.account_id) throw retrySafe(httpError(400, 'LIVE BUY refused: strategy_details.account_id is required'), false);
                const r = await reservations.reserve(record.account_id, clientOrderId, estimatedCost);
                if (!r.ok) {
                    throw retrySafe(httpError(409, r.reason === 'no_balance'
                        ? `LIVE BUY refused: no balance is known for account ${record.account_id}`
                        : `LIVE BUY refused: needs ${estimatedCost}, account ${record.account_id} has ${r.available} available after open orders`), false);
                }
                record.reserved = true;
            }
        } catch (err) {
            await releaseAll(clientOrderId, record);
            if (err.retrySafe === undefined) {
                // Session missing (401) or Redis trouble: nothing reached the broker.
                if (!err.statusCode) err.statusCode = 503;
                retrySafe(err, true);
            }
            throw err;
        }

        let result;
        try {
            result = await adapter.placeOrder(session, brokerBody);
        } catch (err) {
            if (err.brokerOutcome === 'UNKNOWN' || !err.brokerOutcome) {
                log.error(
                    `CRITICAL: ${adapter.name} order outcome unknown for client_order_id ${clientOrderId} (broker ref ${brokerRef}). `
                    + 'Not resent; the tracker looks it up by reference.'
                );
                const unknown = { ...record, state: LIVE_ORDER_STATES.UNKNOWN, reason: err.message || String(err) };
                await Promise.all([
                    liveOrderGate.save(clientOrderId, unknown),
                    tracker.schedule(clientOrderId, 1000),
                ]).catch((e) => log.error(`Failed to queue order ${clientOrderId} for resolution (the minute sweep picks it up):`, e.message || e));
                journal.write(unknown);
                if (!err.statusCode) err.statusCode = 504;
                throw retrySafe(err, false);
            }
            // REJECTED or NOT_SENT: the broker holds no order.
            if (err.authFailed && typeof adapter.invalidateSession === 'function') adapter.invalidateSession(record.user_id);
            await releaseAll(clientOrderId, record);
            if (err.brokerOutcome === 'REJECTED') {
                journal.write({ ...record, state: LIVE_ORDER_STATES.REJECTED, reason: err.message, final_at: new Date().toISOString() });
            }
            throw retrySafe(err, err.brokerOutcome === 'NOT_SENT');
        }

        const brokerOrderIds = result.broker_order_ids || [];
        const accepted = { ...record, state: LIVE_ORDER_STATES.ACCEPTED, broker_order_ids: brokerOrderIds, accepted_at: new Date().toISOString() };
        // If either write fails the record stays SUBMITTING: resends are still
        // refused, and the minute sweep resolves it by broker reference.
        await Promise.all([
            liveOrderGate.save(clientOrderId, accepted),
            tracker.schedule(clientOrderId, 500),
        ]).catch((e) => log.error(`Failed to record acceptance of ${clientOrderId} (the minute sweep resolves it):`, e.message || e));
        journal.write(accepted);
        return { status: 'success', broker: adapter.id, broker_ref: brokerRef, data: { order_ids: brokerOrderIds } };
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
