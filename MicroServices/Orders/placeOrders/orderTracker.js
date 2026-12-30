import { TERMINAL_STATUSES, ORDER_STATUS } from './brokers/common.js';
import { LIVE_ORDER_STATES } from './liveOrderGate.js';

/**
 * Follows every LIVE order after the broker answered until it is final, then
 * books what actually filled in the ledger.
 *
 * Orders wait in the sorted set `broker_orders:tracking` (score = when to look
 * next). Every pod runs the loop; a Lua script hands each due order to exactly
 * one pod at a time by pushing its score out by a lease. Polling uses each
 * broker's documented order-status call, so it works the same for every broker.
 *
 * - ACCEPTED: poll the order until FILLED, CANCELLED or REJECTED.
 * - UNKNOWN (timeout or 5xx on placement): look the order up by our broker
 *   reference at about 1 s, 3 s and 10 s. Found: adopt it. Still missing after
 *   30 s: it was never placed; release the reservation and the id.
 * - Final: book filled quantity at the average fill price (idempotent on
 *   client_order_id), refresh the balance, release the reservation. A fill
 *   short of the order, or a rejection after acceptance, freezes new entries
 *   on the account, because the strategy already counted the order as placed.
 */
export const TRACKING_KEY = 'broker_orders:tracking';
export const UNKNOWN_GIVE_UP_MS = 30000;
/** Ledger write retries for a fill: every 5 s for about a minute, then freeze and stop. */
export const LEDGER_MAX_ATTEMPTS = 12;
const LEDGER_RETRY_MS = 5000;
const LEASE_MS = 15000;

export const CLAIM_DUE_SCRIPT = `
local due = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, tonumber(ARGV[2]))
for _, m in ipairs(due) do redis.call('ZADD', KEYS[1], tonumber(ARGV[1]) + tonumber(ARGV[3]), m) end
return due
`;

/** Next look at an open order: fast while it is young, slower once it rests. */
export function pollDelayMs(ageMs) {
    if (ageMs < 10000) return 1000;
    if (ageMs < 60000) return 3000;
    return 10000;
}

/** Next look-up of an order whose placement outcome is unknown. */
export function unknownDelayMs(ageMs) {
    if (ageMs < 2000) return 1000;
    if (ageMs < 5000) return 3000;
    return 10000;
}

export function createOrderTracker({
    getRedisClient, gate, registry, reservations, recordTradeInLedger, refreshBalance, journal, freeze,
    now = () => Date.now(), logger = console,
}) {
    async function schedule(clientOrderId, delayMs = 0) {
        const client = await getRedisClient();
        await client.zAdd(TRACKING_KEY, { score: now() + delayMs, value: String(clientOrderId) });
    }

    async function stopTracking(clientOrderId) {
        const client = await getRedisClient();
        await client.zRem(TRACKING_KEY, String(clientOrderId));
    }

    async function isTracked(clientOrderId) {
        const client = await getRedisClient();
        return (await client.zScore(TRACKING_KEY, String(clientOrderId))) !== null;
    }

    async function claimDue(limit = 20) {
        const client = await getRedisClient();
        return client.eval(CLAIM_DUE_SCRIPT, { keys: [TRACKING_KEY], arguments: [String(now()), String(limit), String(LEASE_MS)] });
    }

    const ageOf = (rec) => now() - Date.parse(rec.submitted_at || new Date(now()).toISOString());

    /**
     * Release the cash, but keep the record (state NOT_PLACED) instead of
     * forgetting the id: if the broker does hold the order after all (a late
     * acceptance, or an order book we could not read), end-of-day
     * reconciliation still matches it by reference and freezes the account,
     * instead of listing it as a trade placed outside the platform.
     */
    async function notPlaced(id, rec) {
        if (rec.account_id && rec.reserved) await reservations.release(rec.account_id, id);
        const next = { ...rec, state: LIVE_ORDER_STATES.NOT_PLACED, reserved: false, final_at: new Date(now()).toISOString() };
        await gate.finish(id, next);
        await stopTracking(id);
        journal.write(next);
        logger.error(`Order ${id} (${rec.broker} ref ${rec.broker_ref}) was not found at the broker within ${UNKNOWN_GIVE_UP_MS / 1000} s; treated as never placed and its cash released.`);
    }

    async function finalize(id, rec, order, adapter, session) {
        let next = { ...rec, filled_quantity: order.filled_quantity, average_price: order.average_price, broker_order_ids: order.broker_order_ids || rec.broker_order_ids };
        if (order.filled_quantity > 0 && !rec.booked) {
            const ledgerBody = {
                ...rec.ledger_body,
                quantity: order.filled_quantity,
                price: order.average_price,
                ltp: order.average_price,
                broker_execution: { broker: rec.broker, broker_ref: rec.broker_ref, broker_order_ids: next.broker_order_ids },
            };
            let ledgerResponse;
            try {
                ledgerResponse = await recordTradeInLedger(ledgerBody);
            } catch (err) {
                const attempts = (rec.ledger_attempts || 0) + 1;
                const permanent = (err.statusCode >= 400 && err.statusCode < 500) || attempts >= LEDGER_MAX_ATTEMPTS;
                if (!permanent) {
                    logger.error(`CRITICAL: ${rec.broker} filled ${order.filled_quantity} of order ${id} but the ledger write failed (attempt ${attempts}); retrying in 5 s:`, err.message || err);
                    await gate.save(id, { ...rec, ledger_attempts: attempts });
                    await schedule(id, LEDGER_RETRY_MS);
                    return;
                }
                // The ledger will not take it: stop retrying, keep the order final
                // and visible, and stop new entries until someone books it by hand.
                next = { ...next, ledger_error: err.message || String(err), ledger_attempts: attempts };
                await freeze.freeze(rec.account_id, `${rec.broker} filled ${order.filled_quantity} of order ${id} but the ledger refused it: ${next.ledger_error}`);
            }
            if (!next.ledger_error) next = { ...next, booked: true };
            await gate.save(id, next);
            if (next.booked) {
                try {
                    await refreshBalance(next, adapter, session, ledgerResponse);
                } catch (err) {
                    logger.error(`Balance refresh after order ${id} failed (the ledger balance stands):`, err.message || err);
                }
            }
        }
        if (rec.account_id && rec.reserved) await reservations.release(rec.account_id, id);
        next = { ...next, state: order.status, final_at: new Date(now()).toISOString(), reason: order.reason || null };
        await gate.finish(id, next);
        await stopTracking(id);
        journal.write(next);
        if (order.filled_quantity < rec.quantity) {
            await freeze.freeze(
                rec.account_id,
                `order ${id} on ${rec.broker} ended ${order.status} with ${order.filled_quantity} of ${rec.quantity} filled${order.reason ? ` (${order.reason})` : ''}; the strategy counted the full quantity`
            );
        }
    }

    async function processOrder(id) {
        const rec = await gate.get(id);
        if (!rec || TERMINAL_STATUSES.has(rec.state) || rec.state === LIVE_ORDER_STATES.NOT_PLACED) {
            await stopTracking(id);
            return;
        }
        const adapter = registry.get(rec.broker);
        let session;
        try {
            session = await adapter.getSession(rec.user_id);
        } catch (err) {
            logger.error(`Cannot check order ${id}: no ${rec.broker} session for user ${rec.user_id} (${err.message}). Retrying in 30 s.`);
            await schedule(id, 30000);
            return;
        }
        const age = ageOf(rec);
        let order;
        if (rec.state === LIVE_ORDER_STATES.UNKNOWN || rec.state === LIVE_ORDER_STATES.SUBMITTING) {
            order = await adapter.findOrderByRef(session, rec.broker_ref, rec);
            if (!order) {
                if (age < UNKNOWN_GIVE_UP_MS) {
                    await schedule(id, unknownDelayMs(age));
                } else {
                    await notPlaced(id, rec);
                }
                return;
            }
            await gate.save(id, { ...rec, state: LIVE_ORDER_STATES.ACCEPTED, broker_order_ids: order.broker_order_ids });
            logger.warn(`Order ${id} with an unknown outcome was found at ${rec.broker} (ids ${order.broker_order_ids.join(', ')}); tracking it.`);
            rec.broker_order_ids = order.broker_order_ids;
        } else {
            order = await adapter.getOrder(session, rec.broker_order_ids, rec);
        }
        if (!order) {
            await schedule(id, pollDelayMs(age));
            return;
        }
        if (TERMINAL_STATUSES.has(order.status)) {
            await finalize(id, rec, order, adapter, session);
            return;
        }
        if (order.status === ORDER_STATUS.PARTIALLY_FILLED && rec.state !== LIVE_ORDER_STATES.PARTIALLY_FILLED) {
            await gate.save(id, { ...rec, state: LIVE_ORDER_STATES.PARTIALLY_FILLED, filled_quantity: order.filled_quantity });
        }
        await schedule(id, pollDelayMs(age));
    }

    /** One pass of the loop: process every order that is due. */
    async function tick(limit = 20) {
        const due = await claimDue(limit);
        await Promise.all(due.map(async (id) => {
            try {
                await processOrder(id);
            } catch (err) {
                logger.error(`Order tracker failed on ${id}; retrying in 5 s:`, err.message || err);
                await schedule(id, 5000).catch(() => {});
            }
        }));
        return due.length;
    }

    return { schedule, stopTracking, isTracked, claimDue, processOrder, tick };
}
