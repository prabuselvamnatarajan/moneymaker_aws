import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    resolveAccountBalanceKey,
    resolveBoughtQuantityKey,
    resolveShortQuantityKey,
    resolveOrderLockKey,
    acquireOrderLockWithClient,
    releaseOrderLockWithClient,
    RELEASE_ORDER_LOCK_SCRIPT,
    ORDER_LOCK_TTL_SECONDS,
    resolveAccountReservedKey,
    sumReserved,
} from '../account_utils.js';

describe('shared/Accounts account_utils logic & key resolution', () => {

    it('resolves account balance key: isolated by deploymentId in backtest mode', () => {
        const key = resolveAccountBalanceKey('acc_123', 'dep_456', true);
        assert.equal(key, 'account_balance:dep_456');
    });

    it('resolves account balance key: uses account_id in live and paper mode even if deploymentId is given', () => {
        const liveKey = resolveAccountBalanceKey('acc_123', 'dep_456', false);
        assert.equal(liveKey, 'account_balance:acc_123');
    });

    it('resolves account balance key: falls back to account_id if deploymentId is empty in backtest mode', () => {
        const key = resolveAccountBalanceKey('acc_123', null, true);
        assert.equal(key, 'account_balance:acc_123');
    });

    it('resolves bought_quantity key with deploymentId prefix when available', () => {
        assert.equal(resolveBoughtQuantityKey('BUY_NIFTY', 'dep_100'), 'bought_quantity:dep_100:BUY_NIFTY');
        assert.equal(resolveBoughtQuantityKey('BUY_NIFTY', null), 'bought_quantity:BUY_NIFTY');
    });

    it('resolves short_quantity key with deploymentId prefix when available', () => {
        assert.equal(resolveShortQuantityKey('SHORT_NIFTY', 'dep_200'), 'short_quantity:dep_200:SHORT_NIFTY');
        assert.equal(resolveShortQuantityKey('SHORT_NIFTY', undefined), 'short_quantity:SHORT_NIFTY');
    });

    it('resolves pending_order lock key with deploymentId prefix when available', () => {
        assert.equal(resolveOrderLockKey('LOCK_NIFTY', 'dep_300'), 'pending_order:dep_300:LOCK_NIFTY');
        assert.equal(resolveOrderLockKey('LOCK_NIFTY', ''), 'pending_order:LOCK_NIFTY');
    });

    it('prevents parallel backtests on same account from colliding on balance key', () => {
        const backtestA = resolveAccountBalanceKey('shared_acc', 'dep_A', true);
        const backtestB = resolveAccountBalanceKey('shared_acc', 'dep_B', true);
        assert.notEqual(backtestA, backtestB);
    });

    it('allows concurrent live strategies on same account to share live ledger balance key', () => {
        const liveA = resolveAccountBalanceKey('shared_acc', 'dep_A', false);
        const liveB = resolveAccountBalanceKey('shared_acc', 'dep_B', false);
        assert.equal(liveA, liveB);
        assert.equal(liveA, 'account_balance:shared_acc');
    });
});

describe('shared/Accounts order lock tokens', () => {
    function fakeLockRedis() {
        const data = new Map();
        return {
            data,
            async set(key, value, opts = {}) {
                if (opts.NX && data.has(key)) return null;
                data.set(key, value);
                return 'OK';
            },
            async eval(script, { keys, arguments: args }) {
                assert.equal(script, RELEASE_ORDER_LOCK_SCRIPT);
                if (data.get(keys[0]) === args[0]) { data.delete(keys[0]); return 1; }
                return 0;
            },
        };
    }

    it('gives each holder its own token and refuses a second holder', async () => {
        const redis = fakeLockRedis();
        const first = await acquireOrderLockWithClient(redis, 'pending_order:d1:X', 60);
        assert.equal(typeof first, 'string');
        assert.equal(await acquireOrderLockWithClient(redis, 'pending_order:d1:X', 60), null);
    });

    it('only the holder can release the lock', async () => {
        const redis = fakeLockRedis();
        const stale = await acquireOrderLockWithClient(redis, 'k', 60, 'token-a');
        redis.data.delete('k'); // token-a's lock expired
        await acquireOrderLockWithClient(redis, 'k', 60, 'token-b');
        assert.equal(await releaseOrderLockWithClient(redis, 'k', stale), 0, 'an expired holder must not delete the next lock');
        assert.equal(redis.data.get('k'), 'token-b');
        assert.equal(await releaseOrderLockWithClient(redis, 'k', 'token-b'), 1);
        assert.equal(redis.data.has('k'), false);
    });

    it('the lock outlasts a placeorder request', () => {
        assert.ok(ORDER_LOCK_TTL_SECONDS >= 30);
    });
});

describe('shared/Accounts reservations', () => {
    it('reads the order gateway reservation hash for the account', () => {
        assert.equal(resolveAccountReservedKey('acc1'), 'account_reserved:acc1');
    });

    it('sums reserved amounts and ignores junk values', () => {
        assert.equal(sumReserved(['1000', '250.5', 'x']), 1250.5);
        assert.equal(sumReserved([]), 0);
    });
});
