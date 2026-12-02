import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createUpstoxAdapter } from '../brokers/upstox.js';
import { liveOrderKey } from '../liveOrderGate.js';
import { brokerRefFor, BROKER_REF_LENGTH } from '../brokerRef.js';
import { createFakeRedis } from './fakeRedis.js';
import { setupFlow, fakeAdapter, brokerFailure, liveBody as body, liveSd as sd } from './helpers.js';

const stored = (redis) => JSON.parse(redis.data.get(liveOrderKey(body.client_order_id)));

describe('LIVE order safety: at most one broker call per client_order_id', () => {
    it('TC-PO-046: ten concurrent requests with one client_order_id reach the broker once', async () => {
        const adapter = fakeAdapter('upstox', { place: () => new Promise((res) => setTimeout(() => res({ broker_order_ids: ['B1'] }), 10)) });
        const { flow, deps } = setupFlow({ adapters: [adapter] });
        const results = await Promise.allSettled(Array.from({ length: 10 }, () => flow.handleLiveBrokerOrder(body, sd)));
        assert.equal(adapter.calls.place.length, 1);
        assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
        for (const r of results.filter((x) => x.status === 'rejected')) {
            assert.equal(r.reason.statusCode, 409);
            assert.equal(r.reason.retrySafe, false);
        }
        assert.equal(deps.reservations.held.size, 1, 'cash is reserved once');
    });

    it('TC-PO-047: an unknown outcome is never resent, keeps its reservation and goes to the resolver', async () => {
        const adapter = fakeAdapter('upstox', { place: () => { throw brokerFailure('UNKNOWN', 504); } });
        const { flow, redis, deps } = setupFlow({ adapters: [adapter] });
        await assert.rejects(flow.handleLiveBrokerOrder(body, sd), (e) => e.statusCode === 504 && e.retrySafe === false);
        assert.equal(stored(redis).state, 'UNKNOWN');
        assert.equal(deps.reservations.held.size, 1);
        assert.equal(deps.tracker.scheduled.get(body.client_order_id), 1000);
        await assert.rejects(flow.handleLiveBrokerOrder(body, sd), (e) => e.statusCode === 409 && e.retrySafe === false);
        assert.equal(adapter.calls.place.length, 1);
    });

    it('TC-PO-048: a broker rejection frees the id so a later retry may reach the broker', async () => {
        const adapter = fakeAdapter('upstox', { place: (n) => { if (n === 1) throw brokerFailure('REJECTED', 422); return { broker_order_ids: ['B2'] }; } });
        const { flow, redis } = setupFlow({ adapters: [adapter] });
        await assert.rejects(flow.handleLiveBrokerOrder(body, sd), (e) => e.statusCode === 422 && e.retrySafe === false);
        assert.equal(redis.data.has(liveOrderKey(body.client_order_id)), false);
        await flow.handleLiveBrokerOrder(body, sd);
        assert.equal(adapter.calls.place.length, 2);
    });

    it('TC-PO-049: an order that was never sent is retry-safe and frees the id', async () => {
        const adapter = fakeAdapter('upstox', { place: () => { throw brokerFailure('NOT_SENT', 503); } });
        const { flow, redis, deps } = setupFlow({ adapters: [adapter] });
        await assert.rejects(flow.handleLiveBrokerOrder(body, sd), (e) => e.statusCode === 503 && e.retrySafe === true);
        assert.equal(redis.data.has(liveOrderKey(body.client_order_id)), false);
        assert.equal(deps.reservations.held.size, 0);
    });

    it('TC-PO-050: a resend after acceptance is answered from the gate, not sent', async () => {
        const adapter = fakeAdapter('upstox', { place: () => ({ broker_order_ids: ['B3', 'B4'] }) });
        const { flow } = setupFlow({ adapters: [adapter] });
        await flow.handleLiveBrokerOrder(body, sd);
        const again = await flow.handleLiveBrokerOrder(body, sd);
        assert.equal(adapter.calls.place.length, 1);
        assert.equal(again.duplicate, true);
        assert.deepEqual(again.data.order_ids, ['B3', 'B4']);
    });

    it('TC-PO-051: with Redis down, LIVE orders are refused before the broker (fail closed, retry-safe)', async () => {
        const adapter = fakeAdapter('upstox', { place: () => ({ broker_order_ids: ['B'] }) });
        const { flow } = setupFlow({ adapters: [adapter], redis: createFakeRedis({ failWith: new Error('ECONNREFUSED') }) });
        await assert.rejects(flow.handleLiveBrokerOrder(body, sd), (e) => e.statusCode === 503 && e.retrySafe === true);
        assert.equal(adapter.calls.place.length, 0);
    });

    it('TC-PO-052: a missing broker session frees the id and the reservation', async () => {
        const adapter = fakeAdapter('zerodha', {
            place: () => ({ broker_order_ids: ['B'] }),
            session: async () => { const e = new Error('Unauthorized: no zerodha session'); e.statusCode = 401; throw e; },
        });
        const { flow, redis, deps } = setupFlow({ adapters: [adapter] });
        await assert.rejects(flow.handleLiveBrokerOrder(body, { ...sd, external_broker_id: 'zerodha' }), (e) => e.statusCode === 401);
        assert.equal(redis.data.has(liveOrderKey(body.client_order_id)), false);
        assert.equal(deps.reservations.held.size, 0);
        assert.equal(adapter.calls.place.length, 0);
    });

    it('TC-PO-053: the broker gets our broker reference, derived from client_order_id', async () => {
        const adapter = fakeAdapter('upstox', { place: () => ({ broker_order_ids: ['B5'] }) });
        const { flow, redis } = setupFlow({ adapters: [adapter] });
        await flow.handleLiveBrokerOrder(body, sd);
        assert.equal(adapter.calls.place[0].ref, brokerRefFor(body.client_order_id));
        assert.equal(stored(redis).broker_ref, brokerRefFor(body.client_order_id));
    });

    it('TC-PO-054: a gate write failing after acceptance still answers success (the sweep resolves it)', async () => {
        const adapter = fakeAdapter('upstox', { place: () => ({ broker_order_ids: ['B6'] }) });
        const { flow, deps } = setupFlow({ adapters: [adapter] });
        deps.tracker.schedule = async () => { throw new Error('redis blip'); };
        const res = await flow.handleLiveBrokerOrder(body, sd);
        assert.equal(res.status, 'success');
    });
});

describe('Upstox adapter outcome classification', () => {
    const json = (status, payload) => async () => ({ status, json: async () => payload });
    const place = (fetchImpl, timeoutMs) => createUpstoxAdapter({ fetchImpl, orderTimeoutMs: timeoutMs || 1000 }).placeOrder({ access_token: 't' }, {});

    it('TC-PO-056: success returns the broker order ids', async () => {
        const r = await place(json(200, { status: 'success', data: { order_ids: ['1', '2'] } }));
        assert.deepEqual(r.broker_order_ids, ['1', '2']);
    });

    it('TC-PO-057: a 4xx is a definite rejection (422); 401/403 also flag the session', async () => {
        await assert.rejects(
            place(json(400, { status: 'error', errors: [{ message: 'bad qty' }] })),
            (e) => e.brokerOutcome === 'REJECTED' && e.statusCode === 422 && /bad qty/.test(e.message)
        );
        await assert.rejects(place(json(429, null)), (e) => e.brokerOutcome === 'REJECTED');
        await assert.rejects(place(json(401, null)), (e) => e.brokerOutcome === 'REJECTED' && e.authFailed === true && e.statusCode === 401);
    });

    it('TC-PO-058: a 5xx or an unreadable body is an unknown outcome', async () => {
        await assert.rejects(place(json(500, { status: 'error' })), (e) => e.brokerOutcome === 'UNKNOWN' && e.statusCode === 502);
        await assert.rejects(place(async () => ({ status: 200, json: async () => { throw new SyntaxError('bad json'); } })), (e) => e.brokerOutcome === 'UNKNOWN');
    });

    it('TC-PO-059: a timeout is an unknown outcome (504), never a rejection', async (t) => {
        const hang = (_url, { signal }) => new Promise((_res, rej) => signal.addEventListener('abort', () => rej(signal.reason)));
        // AbortSignal.timeout's timer is unref'd; keep the loop alive for this test.
        const keepAlive = setTimeout(() => {}, 1000);
        t.after(() => clearTimeout(keepAlive));
        await assert.rejects(place(hang, 20), (e) => e.brokerOutcome === 'UNKNOWN' && e.statusCode === 504);
    });

    it('TC-PO-060: connection refused or DNS failure means the order was not sent', async () => {
        for (const code of ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']) {
            const fetchImpl = async () => { const e = new TypeError('fetch failed'); e.cause = { code }; throw e; };
            await assert.rejects(place(fetchImpl), (e) => e.brokerOutcome === 'NOT_SENT' && e.statusCode === 503);
        }
        const reset = async () => { const e = new TypeError('fetch failed'); e.cause = { code: 'ECONNRESET' }; throw e; };
        await assert.rejects(place(reset), (e) => e.brokerOutcome === 'UNKNOWN');
    });
});

describe('broker reference', () => {
    it('TC-PO-061: is deterministic, 16 base32 characters, and differs per client_order_id', () => {
        const a = brokerRefFor('dep1_X_BUY_1_1');
        assert.equal(a, brokerRefFor('dep1_X_BUY_1_1'));
        assert.equal(a.length, BROKER_REF_LENGTH);
        assert.match(a, /^[A-Z2-7]{16}$/);
        assert.notEqual(a, brokerRefFor('dep1_X_BUY_1_2'));
        assert.throws(() => brokerRefFor(''));
    });
});
