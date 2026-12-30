import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createDeploymentIdentity, deploymentCacheKey } from '../deploymentIdentity.js';
import { createFakeRedis } from './fakeRedis.js';

const running = {
    deployment_id: 'dep1', user_id: 'owner', account_id: 'acc-owner', strategy_id: 's1',
    strategy_mode: 'PAPER', account_type: 'PAPER', is_internal_broker: true, external_broker_id: null, isTest: false,
    symbol: 'RELIANCE',
};

function setup(doc, { asJson = false } = {}) {
    const redis = createFakeRedis();
    if (asJson) {
        redis.json = { get: async (k) => (k === 'strategies:live:RELIANCE' ? doc : null) };
    } else {
        redis.data.set('strategies:live:RELIANCE', JSON.stringify(doc));
    }
    return createDeploymentIdentity(async () => redis);
}

describe('order identity comes from the running deployment', () => {
    it('TC-SEC-002: a caller naming another user and account gets the deployment owner\'s instead', async () => {
        const resolve = setup({ activeStrategies: [running] });
        const out = await resolve({ deployment_id: 'dep1', symbol: 'reliance', strategy_mode: 'PAPER', user_id: 'attacker', account_id: 'acc-victim', lot_size: 1 });
        assert.equal(out.user_id, 'owner');
        assert.equal(out.account_id, 'acc-owner');
        assert.equal(out.lot_size, 1, 'non-identity fields are kept');
    });

    it('TC-SEC-012: a PAPER deployment cannot be turned into a LIVE order', async () => {
        const resolve = setup({ activeStrategies: [running] });
        const out = await resolve({ deployment_id: 'dep1', symbol: 'RELIANCE', strategy_mode: 'LIVE', account_type: 'LIVE', is_internal_broker: false, external_broker_id: 'upstox' });
        assert.equal(out.strategy_mode, 'PAPER');
        assert.equal(out.is_internal_broker, true);
        assert.equal(out.external_broker_id, null);
    });

    it('TC-SEC-013: an unknown or stopped deployment is refused with 403', async () => {
        const resolve = setup({ activeStrategies: [running] });
        await assert.rejects(resolve({ deployment_id: 'other', symbol: 'RELIANCE', strategy_mode: 'PAPER' }), (e) => e.statusCode === 403 && e.retrySafe === false);
        await assert.rejects(resolve({ deployment_id: 'dep1', symbol: 'TCS', strategy_mode: 'PAPER' }), (e) => e.statusCode === 403);
    });

    it('TC-SEC-014: a BACKTEST claim only matches deployments in the backtest list', async () => {
        const resolve = setup({ activeStrategies: [running] });
        await assert.rejects(resolve({ deployment_id: 'dep1', symbol: 'RELIANCE', strategy_mode: 'BACKTEST' }), (e) => e.statusCode === 403);
        assert.equal(deploymentCacheKey({ symbol: 'nifty', strategy_mode: 'BACKTEST' }), 'strategies:backtest:NIFTY');
    });

    it('TC-SEC-015: missing deployment id or symbol is a 400', async () => {
        const resolve = setup({ activeStrategies: [running] });
        await assert.rejects(resolve({ symbol: 'RELIANCE' }), (e) => e.statusCode === 400);
        await assert.rejects(resolve({ deployment_id: 'dep1' }), (e) => e.statusCode === 400);
    });

    it('TC-SEC-016: reads the cache whether it is stored as RedisJSON or a string', async () => {
        const resolve = setup({ activeStrategies: [running] }, { asJson: true });
        const out = await resolve({ deployment_id: 'dep1', symbol: 'RELIANCE', strategy_mode: 'PAPER', user_id: 'x' });
        assert.equal(out.user_id, 'owner');
    });
});
