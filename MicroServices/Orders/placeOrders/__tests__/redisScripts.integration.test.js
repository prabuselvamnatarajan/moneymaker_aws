import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createClient } from 'redis';
import { createReservations } from '../reservations.js';
import { createRateLimiter } from '../rateLimiter.js';
import { createLiveOrderGate } from '../liveOrderGate.js';
import { CLAIM_DUE_SCRIPT, TRACKING_KEY } from '../orderTracker.js';
import { createEntryFreeze } from '../entryFreeze.js';

/**
 * The Lua scripts run against a real Redis: a throwaway redis-server on a
 * random port, or REDIS_TEST_URL. Skipped when neither is available.
 */
const hasServer = !process.env.REDIS_TEST_URL && spawnSync('redis-server', ['--version']).status === 0;
const skip = !process.env.REDIS_TEST_URL && !hasServer ? 'no redis-server or REDIS_TEST_URL' : false;

describe('Redis scripts against a real Redis', { skip }, () => {
    let server;
    let client;
    const get = async () => client;

    before(async () => {
        let url = process.env.REDIS_TEST_URL;
        if (!url) {
            const port = 20000 + Math.floor(Math.random() * 20000);
            server = spawn('redis-server', ['--port', String(port), '--save', '', '--appendonly', 'no'], { stdio: 'ignore' });
            url = `redis://127.0.0.1:${port}`;
        }
        for (let i = 0; i < 50; i++) {
            try {
                client = createClient({ url, socket: { reconnectStrategy: false } });
                client.on('error', () => {});
                await client.connect();
                break;
            } catch {
                client = null;
                await new Promise((r) => setTimeout(r, 100));
            }
        }
        assert.ok(client, 'could not reach the test Redis');
        await client.flushDb();
    });

    after(async () => {
        if (client) await client.quit().catch(() => {});
        if (server) server.kill();
    });

    it('TC-PO-110: 50 concurrent reservations on one account never overspend the balance', async () => {
        await client.set('account_balance:acc1', JSON.stringify({ balance: 10000 }));
        const reservations = createReservations(get);
        const results = await Promise.all(Array.from({ length: 50 }, (_, i) => reservations.reserve('acc1', `o${i}`, 1000)));
        assert.equal(results.filter((r) => r.ok).length, 10);
        assert.equal(await reservations.totalReserved('acc1'), 10000);
        const refused = results.find((r) => !r.ok);
        assert.equal(refused.reason, 'insufficient');
        assert.equal(refused.available, 0);
    });

    it('TC-PO-111: reservations are idempotent per order and freed on release', async () => {
        await client.set('account_balance:acc2', JSON.stringify({ balance: 1500 }));
        const reservations = createReservations(get);
        assert.equal((await reservations.reserve('acc2', 'o1', 1000)).ok, true);
        assert.equal((await reservations.reserve('acc2', 'o1', 1000)).ok, true, 'same order again is not a second hold');
        assert.equal(await reservations.totalReserved('acc2'), 1000);
        assert.equal((await reservations.reserve('acc2', 'o2', 1000)).ok, false);
        await reservations.release('acc2', 'o1');
        assert.equal((await reservations.reserve('acc2', 'o2', 1000)).ok, true);
        assert.deepEqual(await reservations.reserve('acc-none', 'o1', 1), { ok: false, reason: 'no_balance', available: null });
    });

    it('TC-PO-112: the sliding-window rate limiter admits exactly N per second, across bursts', async () => {
        let t = 1_000_000;
        const limiter = createRateLimiter(get, { now: () => t });
        const first = await Promise.all(Array.from({ length: 12 }, () => limiter.take('zerodha:u1', 7)));
        assert.equal(first.filter(Boolean).length, 7);
        t += 999;
        assert.equal(await limiter.take('zerodha:u1', 7), false, 'still inside the same 1 s window');
        t += 2;
        assert.equal(await limiter.take('zerodha:u1', 7), true);
        assert.equal(await limiter.take('groww:u1', 7), true, 'separate budget per broker user');
    });

    it('TC-PO-113: due orders are handed to exactly one of many concurrent pollers', async () => {
        const now = Date.now();
        for (let i = 0; i < 30; i++) await client.zAdd(TRACKING_KEY, { score: now - 1, value: `t${i}` });
        await client.zAdd(TRACKING_KEY, { score: now + 60000, value: 'later' });
        const claims = await Promise.all(Array.from({ length: 6 }, () => client.eval(CLAIM_DUE_SCRIPT, { keys: [TRACKING_KEY], arguments: [String(now), '10', '15000'] })));
        const all = claims.flat();
        assert.equal(all.length, 30);
        assert.equal(new Set(all).size, 30, 'no order handed out twice');
        assert.ok(!all.includes('later'));
        assert.equal(Number(await client.zScore(TRACKING_KEY, 't0')), now + 15000, 'claimed orders are leased, not removed');
    });

    it('TC-PO-114: the order gate claims once across concurrent requests, with the index sets in one round trip', async () => {
        const gate = createLiveOrderGate(get);
        const res = await Promise.all(Array.from({ length: 20 }, () => gate.claim('g1', { broker: 'upstox' })));
        assert.equal(res.filter((r) => r.claimed).length, 1);
        assert.ok(await client.sIsMember('broker_orders:open', 'g1'));
        assert.equal(JSON.parse(await client.get('live_order:g1')).state, 'SUBMITTING');
    });

    it('TC-PO-115: an entry freeze keeps its first reason', async () => {
        const freeze = createEntryFreeze(get);
        const realError = console.error;
        console.error = () => {};
        try {
            await freeze.freeze('acc9', 'first');
            await freeze.freeze('acc9', 'second');
        } finally {
            console.error = realError;
        }
        assert.equal((await freeze.isFrozen('acc9')).reason, 'first');
        assert.equal(await freeze.isFrozen('acc10'), null);
    });
});
