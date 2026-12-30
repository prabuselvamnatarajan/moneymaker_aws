/**
 * Who an order is for comes from the running deployment, never from the
 * caller. BackTestApp publishes every RUNNING deployment to Redis under
 * strategies:<live|backtest>:<SYMBOL> (see refreshStrategiesCache in
 * BackTestApp/src/services/deployment.js). An order must name a deployment
 * listed there, and the fields below are overwritten from that record, so a
 * caller cannot place an order on another user's account or switch a PAPER
 * deployment to LIVE.
 */
export const IDENTITY_FIELDS = Object.freeze([
    'deployment_id',
    'user_id',
    'account_id',
    'strategy_id',
    'strategy_mode',
    'account_type',
    'is_internal_broker',
    'external_broker_id',
    'isTest',
]);

function httpError(statusCode, message) {
    const err = new Error(message);
    err.statusCode = statusCode;
    err.retrySafe = false;
    return err;
}

export function deploymentCacheKey(strategyDetails) {
    const symbol = String(strategyDetails?.symbol || '').trim().toUpperCase();
    if (!symbol) return null;
    const scope = strategyDetails?.strategy_mode === 'BACKTEST' ? 'backtest' : 'live';
    return `strategies:${scope}:${symbol}`;
}

async function readActiveStrategies(client, key) {
    let doc = null;
    if (typeof client.json?.get === 'function') {
        try {
            doc = await client.json.get(key);
        } catch {
            doc = null; // stored as a plain string, or RedisJSON is not loaded
        }
    }
    if (doc == null) {
        let raw = null;
        try {
            raw = await client.get(key);
        } catch {
            raw = null;
        }
        if (raw) {
            try {
                doc = JSON.parse(raw);
            } catch {
                doc = null;
            }
        }
    }
    return Array.isArray(doc?.activeStrategies) ? doc.activeStrategies : [];
}

/**
 * Returns resolve(strategyDetails) -> strategy_details with identity fields
 * taken from the running deployment. Throws 403 when the deployment is not
 * running for that symbol and mode.
 */
export function createDeploymentIdentity(getRedisClient) {
    return async function resolveDeploymentIdentity(strategyDetails = {}) {
        const deploymentId = String(strategyDetails.deployment_id || '').trim();
        const key = deploymentCacheKey(strategyDetails);
        if (!deploymentId || !key) {
            throw httpError(400, 'strategy_details.deployment_id and strategy_details.symbol are required');
        }
        const client = await getRedisClient();
        const active = await readActiveStrategies(client, key);
        const record = active.find((d) => String(d?.deployment_id) === deploymentId);
        if (!record) {
            throw httpError(403, `Forbidden: deployment ${deploymentId} is not running for ${key.split(':').slice(1).join(' ')}`);
        }
        const resolved = { ...strategyDetails };
        for (const field of IDENTITY_FIELDS) {
            if (record[field] === undefined) {
                delete resolved[field];
            } else {
                resolved[field] = record[field];
            }
        }
        return resolved;
    };
}
