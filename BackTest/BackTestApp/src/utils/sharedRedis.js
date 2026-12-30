import { createClient } from "redis";

/**
 * One long-lived Redis client for best-effort reads on request paths (for
 * example the symbol latency lookup). It is never connected per request.
 *
 * - It always has an `error` listener. node-redis emits `error` on every failed
 *   connect or reconnect, and an EventEmitter with no listener throws, which
 *   would take BackTestApp down during a Redis blip.
 * - The offline queue is disabled, so a command sent while Redis is down fails
 *   at once instead of hanging the HTTP request until Redis comes back.
 * - `getReadySharedRedisClient()` returns null until the client is connected,
 *   so callers simply skip the optional enrichment.
 */

const ERROR_LOG_INTERVAL_MS = 30_000;

let factory = createClient;
let client = null;
let lastErrorLogAt = 0;

function logError(err) {
  const now = Date.now();
  if (now - lastErrorLogAt < ERROR_LOG_INTERVAL_MS) return;
  lastErrorLogAt = now;
  console.error(`[SharedRedis] ${err?.message || err}`);
}

/** Creates the client on first use and starts connecting in the background. */
export function getSharedRedisClient() {
  const url = process.env.REDIS_URL;
  if (!url) return null;
  if (!client) {
    client = factory({ url, disableOfflineQueue: true });
    client.on("error", logError);
    client.connect().catch(logError);
  }
  return client;
}

/** The shared client when it is connected, otherwise null (never waits). */
export function getReadySharedRedisClient() {
  const c = getSharedRedisClient();
  return c && c.isReady ? c : null;
}

export async function closeSharedRedisClient() {
  const c = client;
  client = null;
  if (c) await c.quit().catch(() => c.disconnect?.().catch(() => {}));
  const s = secretsClient;
  secretsClient = null;
  if (s && s !== c) await s.quit().catch(() => s.disconnect?.().catch(() => {}));
}

/**
 * Broker tokens and sessions live in a separate Redis (SECRETS_REDIS_URL)
 * that only BackTestApp, the order service, the Upstox login and the market
 * data services can reach. Strategy and consumer pods have no route or
 * password for it. Without SECRETS_REDIS_URL (local runs) this is the
 * shared client.
 */
let secretsClient = null;

export function getSecretsRedisClient() {
  const url = process.env.SECRETS_REDIS_URL;
  if (!url) return getSharedRedisClient();
  if (!secretsClient) {
    secretsClient = factory({ url, disableOfflineQueue: true });
    secretsClient.on("error", logError);
    secretsClient.connect().catch(logError);
  }
  return secretsClient;
}

/**
 * Once broker secrets have their own Redis, remove any copies left in the
 * main Redis (written before the move), so strategy pods can't read them.
 * Returns the number of keys removed.
 */
export async function purgeSecretsFromMainRedis(client = getSharedRedisClient()) {
  if (!process.env.SECRETS_REDIS_URL || !client) return 0;
  let removed = 0;
  for (const match of ["redis_upstox_access_token*", "broker_session:*"]) {
    for await (const batch of client.scanIterator({ MATCH: match, COUNT: 200 })) {
      const keys = Array.isArray(batch) ? batch : [batch];
      if (keys.length) removed += await client.del(keys);
    }
  }
  return removed;
}

export function getReadySecretsRedisClient() {
  const c = getSecretsRedisClient();
  return c && c.isReady ? c : null;
}

/** Test hook: swap the client factory and drop any existing client. */
export function __setRedisClientFactoryForTests(nextFactory) {
  factory = nextFactory || createClient;
  client = null;
  secretsClient = null;
  lastErrorLogAt = 0;
}
