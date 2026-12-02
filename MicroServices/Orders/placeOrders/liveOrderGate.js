/**
 * Dedupe gate for LIVE broker orders, keyed by client_order_id.
 *
 * The broker is reached at most once per client_order_id: the first request
 * claims `live_order:<id>` with SET NX; every later request with the same id
 * gets the recorded state back instead of a second broker call. The claim is
 * released only when the broker certainly did not take the order (validation
 * failure, definite rejection, request never sent), so a later retry is allowed.
 * An order whose outcome is unknown (timeout, 5xx) stays claimed.
 */
export const LIVE_ORDER_STATES = Object.freeze({
    SUBMITTING: 'SUBMITTING',
    ACCEPTED: 'ACCEPTED',
    UNKNOWN: 'UNKNOWN',
});

export const LIVE_ORDER_TTL_SECONDS = Number(process.env.LIVE_ORDER_GATE_TTL_SECONDS) || 24 * 60 * 60;

export function liveOrderKey(clientOrderId) {
    return `live_order:${clientOrderId}`;
}

function parseState(raw) {
    if (!raw) return null;
    try {
        return JSON.parse(raw);
    } catch {
        return { state: LIVE_ORDER_STATES.UNKNOWN };
    }
}

export function createLiveOrderGate(getRedisClient, { ttlSeconds = LIVE_ORDER_TTL_SECONDS, now = () => new Date().toISOString() } = {}) {
    async function write(clientOrderId, state, extra, options) {
        const client = await getRedisClient();
        const value = JSON.stringify({ state, at: now(), ...extra });
        return client.set(liveOrderKey(clientOrderId), value, { EX: ttlSeconds, ...options });
    }

    /**
     * Claim the id. Returns { claimed: true } for the first caller, otherwise
     * { claimed: false, existing } with the recorded state. Throws when Redis is
     * unreachable: a LIVE order never goes out without the gate.
     */
    async function claim(clientOrderId) {
        for (let attempt = 0; attempt < 2; attempt++) {
            const res = await write(clientOrderId, LIVE_ORDER_STATES.SUBMITTING, {}, { NX: true });
            if (res === 'OK') return { claimed: true };
            const client = await getRedisClient();
            const existing = parseState(await client.get(liveOrderKey(clientOrderId)));
            // Key expired between SET NX and GET: try the claim once more.
            if (existing) return { claimed: false, existing };
        }
        return { claimed: false, existing: { state: LIVE_ORDER_STATES.SUBMITTING } };
    }

    async function markAccepted(clientOrderId, extra = {}) {
        return write(clientOrderId, LIVE_ORDER_STATES.ACCEPTED, extra);
    }

    async function markUnknown(clientOrderId, extra = {}) {
        return write(clientOrderId, LIVE_ORDER_STATES.UNKNOWN, extra);
    }

    async function release(clientOrderId) {
        const client = await getRedisClient();
        return client.del(liveOrderKey(clientOrderId));
    }

    return { claim, markAccepted, markUnknown, release };
}
