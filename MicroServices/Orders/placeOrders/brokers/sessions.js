import { httpError } from './common.js';

/**
 * Broker sessions for brokers whose login runs in BackTestApp (Zerodha, Groww).
 * BackTestApp writes `broker_session:<broker>:<userId>` = { access_token, api_key, expires_at }
 * after each daily login. Reads are cached per pod for a few seconds so an
 * order does not pay a Redis round trip; an auth failure drops the cache entry.
 */
export function sessionKey(broker, userId) {
    return `broker_session:${broker}:${userId}`;
}

export function createSessionStore(getRedisClient, { cacheMs = 15000, now = () => Date.now() } = {}) {
    const cache = new Map();

    async function get(broker, userId) {
        const id = String(userId || '').trim();
        if (!id) throw httpError(400, 'user_id is required to find a broker session');
        const key = sessionKey(broker, id);
        const hit = cache.get(key);
        if (hit && hit.until > now()) return hit.session;
        const client = await getRedisClient();
        const raw = await client.get(key);
        let session = null;
        try {
            session = raw ? JSON.parse(raw) : null;
        } catch {
            session = null;
        }
        if (!session || !session.access_token) {
            cache.delete(key);
            throw httpError(401, `Unauthorized: no ${broker} session for user ${id}. Connect the broker on the Brokers page (it expires daily at 6 AM IST).`);
        }
        if (session.expires_at && Date.parse(session.expires_at) <= now()) {
            cache.delete(key);
            throw httpError(401, `Unauthorized: the ${broker} session for user ${id} expired at ${session.expires_at}. Reconnect on the Brokers page.`);
        }
        cache.set(key, { session, until: now() + cacheMs });
        return session;
    }

    function invalidate(broker, userId) {
        cache.delete(sessionKey(broker, String(userId || '').trim()));
    }

    return { get, invalidate };
}
