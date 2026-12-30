import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let redisOpsLoaded = false;
let RedisClient, RedisString;
let redisClientInstance = null;
let redisString = null;
let pubClientInstance = null;
let authorisedClient = null;

const DEFAULT_REDIS_KEY = 'redis_upstox_access_token';

async function ensureRedisOps() {
    if (redisOpsLoaded) return;
    const redisOpsCandidates = [
        path.resolve(__dirname, '../redis_operations/index.js'),
        path.resolve(__dirname, './redis_operations/index.js'),
        path.resolve(process.cwd(), 'shared/redis_operations/index.js'),
        '/app/redis_operations/index.js',
        '/app/redis_utils/redis_operations/index.js',
    ];
    const redisOpsPath = redisOpsCandidates.find(p => existsSync(p));
    if (redisOpsPath) {
        try {
            const mod = await import(pathToFileURL(redisOpsPath).href);
            RedisClient = mod.RedisClient;
            RedisString = mod.RedisString;
        } catch {
            // Redis package may not be installed in current environment
        }
    }
    if (!RedisClient) {
        RedisClient = class {
            constructor() {}
            connect() { return Promise.resolve(); }
            getClient() { return { del: () => Promise.resolve(), get: () => Promise.resolve(null), set: () => Promise.resolve() }; }
        };
    }
    if (!RedisString) {
        RedisString = class {
            constructor() {}
            getString() { return Promise.resolve(null); }
            setString() { return Promise.resolve(); }
        };
    }
    redisOpsLoaded = true;
}

// Broker tokens live in the secrets Redis (SECRETS_REDIS_URL), which only
// token-using services can reach. REDIS_URL is the fallback for local runs.
function getRedisClientInstance() {
    if (!redisClientInstance) {
        const redisUrl = process.env.SECRETS_REDIS_URL || process.env.REDIS_URL;
        redisClientInstance = new RedisClient(redisUrl ? { url: redisUrl } : {});
    }
    return redisClientInstance;
}

// Pub/sub notifications stay on the main Redis, where their subscribers are.
async function getPubClient() {
    if (!process.env.SECRETS_REDIS_URL) {
        await ensureRedisString();
        return redisClientInstance.getClient();
    }
    if (!pubClientInstance) {
        pubClientInstance = new RedisClient(process.env.REDIS_URL ? { url: process.env.REDIS_URL } : {});
        await pubClientInstance.connect();
    }
    return pubClientInstance.getClient();
}

async function getUpstoxClient() {
    try {
        const mod = await import('upstox-js-sdk');
        return mod.default || mod;
    } catch (err) {
        throw new Error(`Failed to load upstox-js-sdk: ${err.message}`);
    }
}

function httpError(message, statusCode) {
    const err = new Error(message);
    err.statusCode = statusCode;
    return err;
}

function isUpstoxTokenExpired(token, skewSeconds = 60) {
    if (!token || typeof token !== 'string') {
        return true;
    }

    try {
        const parts = token.split('.');
        if (parts.length < 2) {
            return true;
        }

        const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
        if (!payload.exp) {
            return true;
        }

        return Date.now() / 1000 >= payload.exp - skewSeconds;
    } catch {
        return true;
    }
}

async function deleteExpiredToken(redisKey) {
    try {
        await ensureRedisOps();
        const client = getRedisClientInstance().getClient();
        if (client && typeof client.del === 'function') {
            await client.del(redisKey);
        }
        console.warn(`[AuthoriseUpstox] Deleted expired access token from Redis key ${redisKey}`);
    } catch (error) {
        console.error(`[AuthoriseUpstox] Failed to delete expired token from key ${redisKey}:`, error.message);
    }
}

async function ensureRedisString() {
    if (!redisString) {
        await ensureRedisOps();
        const clientInstance = getRedisClientInstance();
        await clientInstance.connect();
        redisString = new RedisString(clientInstance.getClient());
    }
}

async function getAuthorisedClient(userId = '') {
    const cleanUserId = String(userId || '').trim();
    if (!cleanUserId || cleanUserId === 'default') {
        throw httpError('Bad Request: userId is required to authorize Upstox client', 400);
    }

    try {
        const access_token = await getAccessTokenFromRedis(cleanUserId);
        if (!access_token) {
            throw httpError(
                `Unauthorized: Upstox access token missing or expired for user ${cleanUserId}`,
                401
            );
        }
        const Upstox = await getUpstoxClient();
        const defaultClient = Upstox.ApiClient.instance;
        defaultClient.authentications['OAUTH2'].accessToken = access_token;
        authorisedClient = Upstox;
    } catch (error) {
        if (error.statusCode) throw error;
        console.error(`Error Creating Authorised Client with AccessToken :`, error.message);
        throw httpError(`Failed to authorize Upstox client: ${error.message}`, 500);
    }
    return authorisedClient;
}

async function getAccessTokenFromRedis(userId = '') {
    // User-scoped lookups require an explicit userId. Org feed must use getOrgAccessTokenFromRedis().
    const cleanUserId = (userId === 'default') ? '' : String(userId || '').trim();
    if (!cleanUserId) {
        throw httpError(
            'Bad Request: userId is required for getAccessTokenFromRedis. Use getOrgAccessTokenFromRedis for org feed.',
            400
        );
    }

    await ensureRedisString();
    const redisKey = `${DEFAULT_REDIS_KEY}:${cleanUserId}`;

    let access_token;
    try {
        access_token = await redisString.get(redisKey);
    } catch (error) {
        console.error(`Error fetching Access Token from key ${redisKey} :`, error.message);
        throw httpError(`Failed to read Upstox access token from Redis: ${error.message}`, 500);
    }

    if (access_token && !isUpstoxTokenExpired(access_token)) {
        console.log(`Fetched valid access token from key ${redisKey}`);
        return access_token;
    }

    if (access_token) {
        console.warn(`[AuthoriseUpstox] Access token expired in Redis for key ${redisKey}. Cleaning Redis key and attempting Mongo fallback.`);
        await deleteExpiredToken(redisKey);
    }

    const mongoUri = process.env.MONGODB_URI || process.env.MONGO_URI;
    if (mongoUri) {
        try {
            const { MongoClient, ObjectId } = await import('mongodb');
            const client = new MongoClient(mongoUri);
            await client.connect();
            try {
                const db = client.db('BacktestApp');
                const userIds = [cleanUserId];
                if (ObjectId.isValid(cleanUserId)) {
                    userIds.push(new ObjectId(cleanUserId));
                }
                const broker = await db.collection('brokers').findOne({
                    user_id: { $in: userIds },
                    external_broker_id: 'upstox',
                });
                if (broker && broker.access_token && !isUpstoxTokenExpired(broker.access_token)) {
                    console.log(`[AuthoriseUpstox] Fetched valid token from MongoDB brokers collection for key ${redisKey}`);
                    await redisString.set(redisKey, broker.access_token);
                    return broker.access_token;
                }
            } finally {
                await client.close();
            }
        } catch (mongoErr) {
            console.error(`[AuthoriseUpstox] Error fetching token from MongoDB for ${redisKey}:`, mongoErr.message);
        }
    }

    throw httpError(
        `Unauthorized: Upstox access token missing or expired for user ${cleanUserId}`,
        401
    );
}

async function getOrgAccessTokenFromRedis() {
    await ensureRedisString();

    const candidateKeys = [
        `${DEFAULT_REDIS_KEY}:admin`,
        `${DEFAULT_REDIS_KEY}:org`,
        DEFAULT_REDIS_KEY
    ];

    for (const key of candidateKeys) {
        try {
            const token = await redisString.get(key);
            if (token && !isUpstoxTokenExpired(token)) {
                console.log(`[AuthoriseUpstox] Found valid Org/Admin access token under Redis key: ${key}`);
                return token;
            }
            if (token) {
                await deleteExpiredToken(key);
            }
        } catch (err) {
            console.error(`[AuthoriseUpstox] Error checking key ${key}:`, err.message);
        }
    }

    const mongoUri = process.env.MONGODB_URI || process.env.MONGO_URI;
    if (mongoUri) {
        let mongodbModule = null;
        try {
            mongodbModule = await import('mongodb');
        } catch {
            // mongodb package not installed in this service
        }

        if (mongodbModule && mongodbModule.MongoClient) {
            try {
                const client = new mongodbModule.MongoClient(mongoUri);
                await client.connect();
                try {
                    const db = client.db('BacktestApp');
                    const adminRole = await db.collection('roles').findOne({ name: 'admin' });
                    let adminUserIds = [];
                    if (adminRole) {
                        const adminUsers = await db.collection('users').find({
                            roles: { $in: [adminRole._id, adminRole._id.toString()] }
                        }).toArray();
                        adminUserIds = adminUsers.flatMap(u => [u._id, u._id.toString()]);
                    }

                    let broker = null;
                    if (adminUserIds.length > 0) {
                        broker = await db.collection('brokers').findOne({
                            user_id: { $in: adminUserIds },
                            external_broker_id: 'upstox',
                            access_token: { $ne: '' }
                        });
                    }

                    if (broker && broker.access_token && !isUpstoxTokenExpired(broker.access_token)) {
                        console.log('[AuthoriseUpstox] Fetched Org/Admin token from MongoDB brokers collection.');
                        await redisString.set(`${DEFAULT_REDIS_KEY}:admin`, broker.access_token);
                        await redisString.set(`${DEFAULT_REDIS_KEY}:org`, broker.access_token);
                        await redisString.set(DEFAULT_REDIS_KEY, broker.access_token);
                        return broker.access_token;
                    }
                } finally {
                    await client.close();
                }
            } catch (mongoErr) {
                console.error('[AuthoriseUpstox] MongoDB lookup error for Org access token:', mongoErr.message);
            }
        }
    }

    throw httpError(
        'Service Unavailable: Org/Admin Upstox access token missing or expired — re-authenticate admin via Brokers page.',
        503
    );
}

async function resetAuthorisedClient() {
    authorisedClient = null;
}

/**
 * Clear a user's Upstox token from Redis (and Mongo when available) after Upstox rejects it.
 * Only clears Mongo token if Mongo token is also missing or expired (to protect newly re-authed tokens).
 */
async function invalidateUserAccessToken(userId) {
    const cleanUserId = String(userId || '').trim();
    if (!cleanUserId) return;

    await ensureRedisString();
    const redisKey = `${DEFAULT_REDIS_KEY}:${cleanUserId}`;
    await deleteExpiredToken(redisKey);
    authorisedClient = null;

    const mongoUri = process.env.MONGODB_URI || process.env.MONGO_URI;
    if (!mongoUri) return;

    try {
        const { MongoClient, ObjectId } = await import('mongodb');
        const client = new MongoClient(mongoUri);
        await client.connect();
        try {
            const db = client.db('BacktestApp');
            const userIds = [cleanUserId];
            if (ObjectId.isValid(cleanUserId)) {
                userIds.push(new ObjectId(cleanUserId));
            }
            const broker = await db.collection('brokers').findOne({
                user_id: { $in: userIds },
                external_broker_id: 'upstox',
            });
            if (broker && broker.access_token && !isUpstoxTokenExpired(broker.access_token)) {
                console.log(`[AuthoriseUpstox] Mongo still has a valid token for user ${cleanUserId}; skipping Mongo wipe.`);
                return;
            }

            await db.collection('brokers').updateOne(
                { user_id: { $in: userIds }, external_broker_id: 'upstox' },
                { $set: { access_token: '' } }
            );
            console.warn(`[AuthoriseUpstox] Cleared invalid Upstox access_token in Mongo for user ${cleanUserId}`);
        } finally {
            await client.close();
        }
    } catch (err) {
        console.error(`[AuthoriseUpstox] Failed to clear Mongo token for ${cleanUserId}:`, err.message);
    }
}

async function publishBrokerUpdated(userId) {
    if (!userId) return;
    try {
        await ensureRedisOps();
        const client = await getPubClient();
        const payload = JSON.stringify({
            event: 'broker_updated',
            userId: String(userId),
            brokerId: 'upstox',
        });
        await client.publish('broker_updates', payload);
    } catch (err) {
        console.error('[AuthoriseUpstox] Failed to publish broker_updates after token invalidation:', err.message);
    }
}

/**
 * Clear org/admin feed tokens after Upstox rejects them (e.g. WS 401 while JWT exp still valid).
 */
async function invalidateOrgAccessToken() {
    await ensureRedisString();

    for (const key of [
        `${DEFAULT_REDIS_KEY}:admin`,
        `${DEFAULT_REDIS_KEY}:org`,
        DEFAULT_REDIS_KEY,
    ]) {
        await deleteExpiredToken(key);
    }
    authorisedClient = null;

    const mongoUri = process.env.MONGODB_URI || process.env.MONGO_URI;
    if (!mongoUri) return;

    try {
        const { MongoClient } = await import('mongodb');
        const client = new MongoClient(mongoUri);
        await client.connect();
        try {
            const db = client.db('BacktestApp');
            const adminRole = await db.collection('roles').findOne({ name: 'admin' });
            if (!adminRole) return;

            const adminUsers = await db.collection('users').find({
                roles: { $in: [adminRole._id, adminRole._id.toString()] },
            }).toArray();
            if (!adminUsers.length) return;

            const adminUserIds = adminUsers.flatMap(u => [u._id, u._id.toString()]);
            const validBroker = await db.collection('brokers').findOne({
                user_id: { $in: adminUserIds },
                external_broker_id: 'upstox',
                access_token: { $ne: '' }
            });
            if (validBroker && validBroker.access_token && !isUpstoxTokenExpired(validBroker.access_token)) {
                console.log('[AuthoriseUpstox] Mongo still has a valid Org/Admin token; skipping Mongo wipe.');
                return;
            }

            await db.collection('brokers').updateMany(
                { user_id: { $in: adminUserIds }, external_broker_id: 'upstox' },
                { $set: { access_token: '' } }
            );
            console.warn('[AuthoriseUpstox] Cleared invalid Org/Admin Upstox access_token in MongoDB.');
            await publishBrokerUpdated(adminUserIds[0]?.toString() || '');
        } finally {
            await client.close();
        }
    } catch (err) {
        console.error('[AuthoriseUpstox] Failed to clear Org/Admin token:', err.message);
    }
}

export {
    isUpstoxTokenExpired,
    getAuthorisedClient,
    resetAuthorisedClient,
    getAccessTokenFromRedis,
    getOrgAccessTokenFromRedis,
    invalidateUserAccessToken,
    invalidateOrgAccessToken,
};

