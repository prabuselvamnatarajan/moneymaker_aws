import { createClient } from 'redis';

/**
 * One shared Redis connection for the order gateway. Concurrent callers share
 * a single in-flight connect; a closed client is replaced on the next call.
 */
let client = null;
let connecting = null;

export async function getRedisClient() {
    if (client && client.isOpen) return client;
    if (!connecting) {
        connecting = (async () => {
            const url = process.env.REDIS_URL;
            const c = createClient(url ? { url } : {});
            c.on('error', (err) => console.error('placeorder Redis client error:', err.message));
            await c.connect();
            client = c;
            return c;
        })().finally(() => {
            connecting = null;
        });
    }
    return connecting;
}

export async function closeRedisClient() {
    const c = client;
    client = null;
    if (c && c.isOpen) await c.quit().catch(() => {});
}
