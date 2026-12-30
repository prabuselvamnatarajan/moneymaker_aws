/**
 * The live order store, keyed by client_order_id: `live_order:<id>` holds the
 * order's record (state, broker ids, what to book in the ledger).
 *
 * The broker is reached at most once per client_order_id: the first request
 * claims the key with SET NX; every later request with the same id gets the
 * recorded state back instead of a second broker call. The claim is released
 * only when the broker certainly holds no order (validation failure, definite
 * rejection, request never sent), so a later retry is allowed. An order whose
 * outcome is unknown stays claimed; if it is still not found after 30 s it is
 * kept as NOT_PLACED so end-of-day reconciliation can still match it.
 *
 * `broker_orders:open` lists orders not yet final; `broker_orders:day:<date>`
 * lists the day's orders for end-of-day reconciliation.
 */
export const LIVE_ORDER_STATES = Object.freeze({
    SUBMITTING: 'SUBMITTING',
    ACCEPTED: 'ACCEPTED',
    UNKNOWN: 'UNKNOWN',
    PARTIALLY_FILLED: 'PARTIALLY_FILLED',
    FILLED: 'FILLED',
    CANCELLED: 'CANCELLED',
    REJECTED: 'REJECTED',
    /** The broker reference was not found within 30 s of an unknown outcome. */
    NOT_PLACED: 'NOT_PLACED',
});

export const FINAL_STATES = new Set(['FILLED', 'CANCELLED', 'REJECTED']);
/** States in which the broker holds (or held) the order, so a resend must be answered, not sent. */
export const BROKER_HOLDS_ORDER = new Set(['ACCEPTED', 'PARTIALLY_FILLED', 'FILLED', 'CANCELLED']);

export const LIVE_ORDER_TTL_SECONDS = Number(process.env.LIVE_ORDER_GATE_TTL_SECONDS) || 3 * 24 * 60 * 60;
export const OPEN_ORDERS_KEY = 'broker_orders:open';

export function liveOrderKey(clientOrderId) {
    return `live_order:${clientOrderId}`;
}

export function dayKey(date) {
    return `broker_orders:day:${date}`;
}

/** Trading day in IST (UTC+05:30), as YYYY-MM-DD. */
export function istDate(ms = Date.now()) {
    return new Date(ms + 330 * 60 * 1000).toISOString().slice(0, 10);
}

function parseRecord(raw) {
    if (!raw) return null;
    try {
        return JSON.parse(raw);
    } catch {
        return { state: LIVE_ORDER_STATES.UNKNOWN };
    }
}

export function createLiveOrderGate(getRedisClient, { ttlSeconds = LIVE_ORDER_TTL_SECONDS, now = () => Date.now() } = {}) {
    async function write(clientOrderId, record, options = {}) {
        const client = await getRedisClient();
        const value = JSON.stringify({ ...record, client_order_id: clientOrderId, updated_at: new Date(now()).toISOString() });
        return client.set(liveOrderKey(clientOrderId), value, { EX: ttlSeconds, ...options });
    }

    async function get(clientOrderId) {
        const client = await getRedisClient();
        return parseRecord(await client.get(liveOrderKey(clientOrderId)));
    }

    /**
     * Claim the id. Returns { claimed: true } for the first caller, otherwise
     * { claimed: false, existing } with the recorded state. Throws when Redis is
     * unreachable: a LIVE order never goes out without the gate.
     */
    async function claim(clientOrderId, record = {}) {
        for (let attempt = 0; attempt < 2; attempt++) {
            const res = await write(clientOrderId, { ...record, state: LIVE_ORDER_STATES.SUBMITTING, submitted_at: record.submitted_at || new Date(now()).toISOString() }, { NX: true });
            if (res === 'OK') {
                const client = await getRedisClient();
                const day = dayKey(istDate(now()));
                // One round trip for the index writes.
                await client.multi()
                    .sAdd(OPEN_ORDERS_KEY, String(clientOrderId))
                    .sAdd(day, String(clientOrderId))
                    .expire(day, 4 * 24 * 60 * 60)
                    .exec();
                return { claimed: true };
            }
            const existing = await get(clientOrderId);
            // Key expired between SET NX and GET: try the claim once more.
            if (existing) return { claimed: false, existing };
        }
        return { claimed: false, existing: { state: LIVE_ORDER_STATES.SUBMITTING } };
    }

    async function save(clientOrderId, record) {
        return write(clientOrderId, record);
    }

    /** Merge fields into the stored record. Only the order's current owner writes it. */
    async function update(clientOrderId, patch) {
        const current = (await get(clientOrderId)) || {};
        const next = { ...current, ...patch };
        await write(clientOrderId, next);
        return next;
    }

    async function markAccepted(clientOrderId, extra = {}) {
        return update(clientOrderId, { ...extra, state: LIVE_ORDER_STATES.ACCEPTED });
    }

    async function markUnknown(clientOrderId, extra = {}) {
        return update(clientOrderId, { ...extra, state: LIVE_ORDER_STATES.UNKNOWN });
    }

    /** Final state: keep the record (resends are answered from it), stop tracking it. */
    async function finish(clientOrderId, record) {
        await write(clientOrderId, record);
        const client = await getRedisClient();
        await client.sRem(OPEN_ORDERS_KEY, String(clientOrderId));
    }

    /** The broker holds no order: forget the id so a later retry may send it. */
    async function release(clientOrderId) {
        const client = await getRedisClient();
        await client.sRem(OPEN_ORDERS_KEY, String(clientOrderId));
        return client.del(liveOrderKey(clientOrderId));
    }

    async function listOpen() {
        const client = await getRedisClient();
        return client.sMembers(OPEN_ORDERS_KEY);
    }

    async function listDay(date) {
        const client = await getRedisClient();
        return client.sMembers(dayKey(date));
    }

    return { claim, get, save, update, markAccepted, markUnknown, finish, release, listOpen, listDay };
}
