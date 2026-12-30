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

/**
 * Broker sessions and tokens live in the secrets Redis (SECRETS_REDIS_URL),
 * which strategy and consumer pods cannot reach. Without it (local runs) the
 * main client is used.
 */
let secretsClient = null;
let secretsConnecting = null;

export async function getSecretsRedisClient() {
    const url = process.env.SECRETS_REDIS_URL;
    if (!url) return getRedisClient();
    if (secretsClient && secretsClient.isOpen) return secretsClient;
    if (!secretsConnecting) {
        secretsConnecting = (async () => {
            const c = createClient({ url });
            c.on('error', (err) => console.error('placeorder secrets Redis client error:', err.message));
            await c.connect();
            secretsClient = c;
            return c;
        })().finally(() => {
            secretsConnecting = null;
        });
    }
    return secretsConnecting;
}

export async function closeSecretsRedisClient() {
    const c = secretsClient;
    secretsClient = null;
    if (c && c.isOpen) await c.quit().catch(() => {});
}
