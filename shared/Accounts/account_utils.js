import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let redisOpsLoaded = false;
let RedisClient, RedisJson;
let redisClientInstance;
let redisJson;

async function ensureRedisOps() {
    if (redisOpsLoaded) return;
    const redisOpsCandidates = [
        path.resolve(__dirname, '../redis_operations/index.js'),
        path.resolve(__dirname, './redis_operations/index.js'),
        '/app/redis_operations/index.js',
        '/app/redis_utils/redis_operations/index.js',
    ];
    const redisOpsPath = redisOpsCandidates.find(p => existsSync(p));
    if (redisOpsPath) {
        try {
            const mod = await import(pathToFileURL(redisOpsPath).href);
            RedisClient = mod.RedisClient;
            RedisJson = mod.RedisJson;
        } catch {
            // Redis package may not be in current node_modules environment
        }
    }
    if (!RedisClient) {
        RedisClient = class {
            constructor() {}
            connect() { return Promise.resolve(); }
            getClient() { return null; }
        };
    }
    if (!RedisJson) {
        RedisJson = class {
            constructor() {}
            getJson() { return Promise.resolve(null); }
            setJson() { return Promise.resolve(); }
        };
    }
    redisOpsLoaded = true;
}

async function getRedisClientInstance() {
    await ensureRedisOps();
    if (!redisClientInstance) {
        const redisUrl = process.env.REDIS_URL;
        redisClientInstance = new RedisClient(redisUrl ? { url: redisUrl } : {});
    }
    return redisClientInstance;
}

async function ensureRedisJson() {
    if (!redisJson) {
        const clientInst = await getRedisClientInstance();
        await clientInst.connect();
        redisJson = new RedisJson(clientInst.getClient());
    }
    return redisJson;
}

export function resolveAccountBalanceKey(account_id, deploymentId, isBacktest = false) {
    return (isBacktest && deploymentId)
        ? `account_balance:${deploymentId}`
        : `account_balance:${account_id}`;
}

export function resolveBoughtQuantityKey(tag, deploymentId) {
    return deploymentId ? `bought_quantity:${deploymentId}:${tag}` : `bought_quantity:${tag}`;
}

export function resolveShortQuantityKey(tag, deploymentId) {
    return deploymentId ? `short_quantity:${deploymentId}:${tag}` : `short_quantity:${tag}`;
}

export function resolveOrderLockKey(tag, deploymentId) {
    return deploymentId ? `pending_order:${deploymentId}:${tag}` : `pending_order:${tag}`;
}

export function resolveAccountReservedKey(account_id) {
    return `account_reserved:${account_id}`;
}

/** Sum of a reservation hash's values (client_order_id -> amount). */
export function sumReserved(values = []) {
    return values.reduce((sum, v) => sum + (Number(v) || 0), 0);
}

/**
 * Cash a strategy may size a new order from. For LIVE/PAPER accounts this is
 * the balance minus cash the order gateway has reserved for LIVE orders sent
 * to the broker but not yet booked (`account_reserved:<account_id>`), the same
 * figure the gateway checks before it sends a BUY.
 */
async function getAccountBalanceFromRedis(account_id, deploymentId, isBacktest = false) {
    // Only namespace by deploymentId in BACKTEST mode to prevent cross-deployment balance collisions.
    // Live/paper deployments share a real brokerage account so they MUST read the account-level key.
    const redisKey = resolveAccountBalanceKey(account_id, deploymentId, isBacktest);
    await ensureRedisJson();
    let balance = 0;
    try {
        const response = await redisJson.getJson(redisKey);
        balance = (response && response.balance) || 0;
    } catch (error) {
        console.error(`Error fetching account balance for key ${redisKey} from Redis:`, error.message);
        return 0;
    }
    if (isBacktest || !balance) return balance;
    try {
        const client = redisClientInstance && redisClientInstance.getClient();
        if (!client || typeof client.hVals !== 'function') return balance;
        const reserved = sumReserved(await client.hVals(resolveAccountReservedKey(account_id)));
        return Math.max(0, balance - reserved);
    } catch (error) {
        // Sizing must not overspend: without the reservations, report nothing available.
        console.error(`Error reading reservations for account ${account_id}; sizing from 0:`, error.message);
        return 0;
    }
}

async function setAccountBalanceToRedis(account_id, balance, deploymentId, isBacktest = false) {
    // Only namespace by deploymentId in BACKTEST mode.
    const redisKey = resolveAccountBalanceKey(account_id, deploymentId, isBacktest);
    await ensureRedisJson();
    try {
        await redisJson.setJson(redisKey, { balance });
        console.log(`Set account balance for key ${redisKey} to Redis:`, balance);
    } catch (error) {
        console.error(`Error setting account balance for key ${redisKey} in Redis:`, error.message);
        return 0;
    }
}

async function getBoughtQuantityWithTagFromRedis(tag, deploymentId) {
    const redisKey = resolveBoughtQuantityKey(tag, deploymentId);
    await ensureRedisJson();
    try {
        const response = await redisJson.getJson(redisKey);
        return (response && response.quantity) || 0;
    } catch (error) {
        console.error(`Error fetching bought quantity for tag ${tag} from Redis (key: ${redisKey}):`, error.message);
        return 0;
    }
}
async function setBoughtQuantityWithTagToRedis(tag, quantity, deploymentId) {
    const redisKey = resolveBoughtQuantityKey(tag, deploymentId);
    await ensureRedisJson();
    try {
        await redisJson.setJson(redisKey, { quantity });
        console.log(`Set bought quantity for tag ${tag} (key: ${redisKey}): ${quantity}`);
    } catch (error) {
        console.error(`Error setting bought quantity for tag ${tag} in Redis (key: ${redisKey}):`, error.message);
    }
}

async function getShortQuantityWithTagFromRedis(tag, deploymentId) {
    const redisKey = resolveShortQuantityKey(tag, deploymentId);
    await ensureRedisJson();
    try {
        const response = await redisJson.getJson(redisKey);
        return (response && response.quantity) || 0;
    } catch (error) {
        console.error(`Error fetching short quantity for tag ${tag} from Redis (key: ${redisKey}):`, error.message);
        return 0;
    }
}

async function setShortQuantityWithTagToRedis(tag, quantity, deploymentId) {
    const redisKey = resolveShortQuantityKey(tag, deploymentId);
    await ensureRedisJson();
    try {
        await redisJson.setJson(redisKey, { quantity });
        console.log(`Set short quantity for tag ${tag} (key: ${redisKey}): ${quantity}`);
    } catch (error) {
        console.error(`Error setting short quantity for tag ${tag} in Redis (key: ${redisKey}):`, error.message);
    }
}

/**
 * Per deployment+symbol order lock. Each holder gets its own random token and
 * only the holder can release it (compare-and-delete in Lua), so a holder whose
 * lock expired can never delete the next holder's lock. The TTL outlasts the
 * whole placeorder request (broker 3 s, ledger up to ~16 s with retries, funds 2 s).
 */
export const ORDER_LOCK_TTL_SECONDS = Number(process.env.ORDER_LOCK_TTL_SECONDS) || 60;
/** Returned when the lock could not be checked and the caller chose to go ahead (non-LIVE). */
export const UNGUARDED_LOCK_TOKEN = 'unguarded';
export const RELEASE_ORDER_LOCK_SCRIPT =
    "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

export async function acquireOrderLockWithClient(client, redisKey, ttlSeconds, token = randomUUID()) {
    const res = await client.set(redisKey, token, { NX: true, EX: ttlSeconds });
    return res !== null ? token : null;
}

export async function releaseOrderLockWithClient(client, redisKey, token) {
    return client.eval(RELEASE_ORDER_LOCK_SCRIPT, { keys: [redisKey], arguments: [String(token)] });
}

/**
 * Returns the lock token, or null when the lock is held elsewhere.
 * When Redis cannot be reached: failClosed (LIVE orders) returns null so no
 * order goes out unguarded; otherwise UNGUARDED_LOCK_TOKEN, as before.
 */
async function acquireOrderLockInRedis(tag, deploymentId, ttlSeconds = ORDER_LOCK_TTL_SECONDS, { failClosed = false } = {}) {
    const redisKey = resolveOrderLockKey(tag, deploymentId);
    const unavailable = failClosed ? null : UNGUARDED_LOCK_TOKEN;
    try {
        const clientInst = await getRedisClientInstance();
        if (!clientInst) return unavailable;
        await clientInst.connect();
        const client = clientInst.getClient();
        if (!client) return unavailable;
        return await acquireOrderLockWithClient(client, redisKey, ttlSeconds);
    } catch (error) {
        console.error(
            `Error acquiring order lock for tag ${tag} in Redis (key: ${redisKey}); ${failClosed ? 'refusing the order' : 'continuing unguarded'}:`,
            error.message
        );
        return unavailable;
    }
}

async function releaseOrderLockInRedis(tag, deploymentId, token) {
    if (!token || token === UNGUARDED_LOCK_TOKEN || token === true) return;
    const redisKey = resolveOrderLockKey(tag, deploymentId);
    try {
        const clientInst = await getRedisClientInstance();
        if (!clientInst) return;
        await clientInst.connect();
        const client = clientInst.getClient();
        if (client) {
            await releaseOrderLockWithClient(client, redisKey, token);
        }
    } catch (error) {
        console.error(`Error releasing order lock for tag ${tag} in Redis (key: ${redisKey}); it expires in at most ${ORDER_LOCK_TTL_SECONDS} s:`, error.message);
    }
}

export {
    getAccountBalanceFromRedis,
    setAccountBalanceToRedis,
    getBoughtQuantityWithTagFromRedis,
    setBoughtQuantityWithTagToRedis,
    getShortQuantityWithTagFromRedis,
    setShortQuantityWithTagToRedis,
    acquireOrderLockInRedis,
    releaseOrderLockInRedis
};