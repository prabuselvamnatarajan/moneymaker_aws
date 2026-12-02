import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createOrderFlow } from '../orderFlow.js';
import { buildBrokerOrderPayload, buildTradePayload, getClientOrderId, placeOrders, BROKER_OUTCOMES } from '../dependency.js';
import { resolveBalanceAfterLiveOrder } from '../resolveBalanceAfterLiveOrder.js';
import { createLiveOrderGate, liveOrderKey } from '../liveOrderGate.js';
import { brokerRefFor, BROKER_REF_LENGTH } from '../brokerRef.js';
import { createFakeRedis } from './fakeRedis.js';

const body = {
    client_order_id: 'dep1_RELIANCE_BUY_1700000000000_1', transaction_type: 'BUY', order_type: 'MARKET', price: 100, ltp: 100,
    quantity: 1, product: 'D', validity: 'DAY', instrument_token: 'NSE_EQ|INE002A01018', tag: 'RELIANCE',
};
const sd = { user_id: 'u1', account_id: 'a1', deployment_id: 'd1', external_broker_id: 'upstox' };

function brokerFailure(outcome, statusCode) {
    const err = new Error(`broker ${outcome}`);
    err.brokerOutcome = outcome;
    err.statusCode = statusCode;
    return err;
}

function setup({ broker, redis = createFakeRedis() } = {}) {
    const calls = { broker: 0, ledger: [], balance: [] };
    const deps = {
        liveOrderGate: createLiveOrderGate(async () => redis),
        getClientOrderId,
        buildBrokerOrderPayload,
        resolveBalanceAfterLiveOrder,
        getAccessTokenFromRedis: async () => 'token',
        placeOrders: async () => { calls.broker++; return broker(calls.broker); },
        recordTradeInLedger: async (b) => { calls.ledger.push(b); return { data: { closing_balance: 900 } }; },
        getLiveAccountBalance: async () => 900,
        setAccountBalanceToRedis: async (_a, bal) => { calls.balance.push(bal); },
    };
    return { flow: createOrderFlow(deps), calls, redis, deps };
}

const quietErrors = (t) => {
    const real = console.error;
    const realWarn = console.warn;
    console.error = () => {};
    console.warn = () => {};
    t.after(() => { console.error = real; console.warn = realWarn; });
};

describe('LIVE order safety: at most one broker call per client_order_id', () => {
    it('TC-PO-046: ten concurrent requests with one client_order_id reach the broker once', async (t) => {
        quietErrors(t);
        const { flow, calls } = setup({
            broker: () => new Promise((res) => setTimeout(() => res({ status: 'success', broker_order_ids: ['B1'] }), 10)),
        });
        const results = await Promise.allSettled(Array.from({ length: 10 }, () => flow.handleLiveBrokerOrder(body, sd, false)));
        assert.equal(calls.broker, 1);
        assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
        for (const r of results.filter((x) => x.status === 'rejected')) {
            assert.equal(r.reason.statusCode, 409);
            assert.equal(r.reason.retrySafe, false);
        }
    });

    it('TC-PO-047: an unknown broker outcome is never resent and is marked UNKNOWN', async (t) => {
        quietErrors(t);
        const { flow, calls, redis } = setup({ broker: () => { throw brokerFailure(BROKER_OUTCOMES.UNKNOWN, 504); } });
        await assert.rejects(flow.handleLiveBrokerOrder(body, sd, false), (e) => e.statusCode === 504 && e.retrySafe === false);
        assert.equal(JSON.parse(redis.data.get(liveOrderKey(body.client_order_id))).state, 'UNKNOWN');
        await assert.rejects(flow.handleLiveBrokerOrder(body, sd, false), (e) => e.statusCode === 409 && e.retrySafe === false);
        assert.equal(calls.broker, 1);
        assert.equal(calls.ledger.length, 0);
    });

    it('TC-PO-048: a broker rejection frees the id so a later retry may reach the broker', async (t) => {
        quietErrors(t);
        const { flow, calls, redis } = setup({
            broker: (n) => { if (n === 1) throw brokerFailure(BROKER_OUTCOMES.REJECTED, 422); return { status: 'success', broker_order_ids: ['B2'] }; },
        });
        await assert.rejects(flow.handleLiveBrokerOrder(body, sd, false), (e) => e.statusCode === 422 && e.retrySafe === false);
        assert.equal(redis.data.has(liveOrderKey(body.client_order_id)), false);
        await flow.handleLiveBrokerOrder(body, sd, false);
        assert.equal(calls.broker, 2);
        assert.equal(calls.ledger.length, 1);
    });

    it('TC-PO-049: an order that was never sent is retry-safe and frees the id', async (t) => {
        quietErrors(t);
        const { flow, redis } = setup({ broker: () => { throw brokerFailure(BROKER_OUTCOMES.NOT_SENT, 503); } });
        await assert.rejects(flow.handleLiveBrokerOrder(body, sd, false), (e) => e.statusCode === 503 && e.retrySafe === true);
        assert.equal(redis.data.has(liveOrderKey(body.client_order_id)), false);
    });

    it('TC-PO-050: a resend after acceptance answers from the gate, repeats only the idempotent ledger write', async (t) => {
        quietErrors(t);
        const { flow, calls } = setup({ broker: () => ({ status: 'success', broker_order_ids: ['B3', 'B4'] }) });
        await flow.handleLiveBrokerOrder(body, sd, false);
        const again = await flow.handleLiveBrokerOrder(body, sd, false);
        assert.equal(calls.broker, 1);
        assert.equal(again.duplicate, true);
        assert.deepEqual(again.data.order_ids, ['B3', 'B4']);
        assert.equal(calls.ledger.length, 2);
        assert.equal(calls.ledger[0].client_order_id, calls.ledger[1].client_order_id);
        assert.equal(calls.balance.length, 1, 'the resend must not overwrite the balance');
    });

    it('TC-PO-051: with Redis down, LIVE orders are refused before the broker (fail closed, retry-safe)', async (t) => {
        quietErrors(t);
        const { flow, calls } = setup({ broker: () => ({ status: 'success' }), redis: createFakeRedis({ failWith: new Error('ECONNREFUSED') }) });
        await assert.rejects(flow.handleLiveBrokerOrder(body, sd, false), (e) => e.statusCode === 503 && e.retrySafe === true);
        assert.equal(calls.broker, 0);
    });

    it('TC-PO-052: an expired token frees the id and is retry-safe', async (t) => {
        quietErrors(t);
        const { flow, deps, redis, calls } = setup({ broker: () => ({ status: 'success' }) });
        deps.getAccessTokenFromRedis = async () => { const e = new Error('Unauthorized'); e.statusCode = 401; throw e; };
        await assert.rejects(createOrderFlow(deps).handleLiveBrokerOrder(body, sd, false), (e) => e.statusCode === 401);
        assert.equal(redis.data.has(liveOrderKey(body.client_order_id)), false);
        assert.equal(calls.broker, 0);
        void flow;
    });

    it('TC-PO-053: the ledger trade carries the broker, broker reference and broker order ids', async (t) => {
        quietErrors(t);
        const { flow, calls } = setup({ broker: () => ({ status: 'success', broker_order_ids: ['B5'] }) });
        await flow.handleLiveBrokerOrder(body, sd, false);
        const trade = buildTradePayload(calls.ledger[0]);
        assert.equal(trade.broker, 'upstox');
        assert.equal(trade.broker_ref, brokerRefFor(body.client_order_id));
        assert.deepEqual(trade.broker_order_ids, ['B5']);
        assert.equal(trade.client_order_id, body.client_order_id);
    });

    it('TC-PO-054: an error after the broker accepted is retry-safe (the resend is answered by the gate)', async (t) => {
        quietErrors(t);
        const { flow, deps, calls } = setup({ broker: () => ({ status: 'success', broker_order_ids: ['B6'] }) });
        deps.setAccountBalanceToRedis = async () => { throw new Error('redis json down'); };
        await assert.rejects(flow.handleLiveBrokerOrder(body, sd, false), (e) => e.retrySafe === true);
        const again = await flow.handleLiveBrokerOrder(body, sd, false);
        assert.equal(again.duplicate, true);
        assert.equal(calls.broker, 1);
    });

    it('TC-PO-055: ledger-only (PAPER/BACKTEST) failures are retry-safe', async () => {
        const { deps } = setup({ broker: () => ({}) });
        deps.recordTradeInLedger = async () => { throw new Error('backtestapp down'); };
        await assert.rejects(createOrderFlow(deps).handleInternalOrder(body, sd, false), (e) => e.retrySafe === true);
    });
});

describe('Upstox placeOrders outcome classification', () => {
    const json = (status, payload) => async () => ({ status, json: async () => payload });

    it('TC-PO-056: success returns the broker order ids', async () => {
        const r = await placeOrders('t', '{}', { fetchImpl: json(200, { status: 'success', data: { order_ids: ['1', '2'] } }) });
        assert.deepEqual(r.broker_order_ids, ['1', '2']);
    });

    it('TC-PO-057: a 4xx is a definite rejection (422)', async () => {
        await assert.rejects(
            placeOrders('t', '{}', { fetchImpl: json(400, { status: 'error', errors: [{ message: 'bad qty' }] }) }),
            (e) => e.brokerOutcome === 'REJECTED' && e.statusCode === 422 && /bad qty/.test(e.message)
        );
        await assert.rejects(placeOrders('t', '{}', { fetchImpl: json(429, null) }), (e) => e.brokerOutcome === 'REJECTED');
    });

    it('TC-PO-058: a 5xx or an unreadable body is an unknown outcome', async () => {
        await assert.rejects(placeOrders('t', '{}', { fetchImpl: json(500, { status: 'error' }) }), (e) => e.brokerOutcome === 'UNKNOWN' && e.statusCode === 502);
        await assert.rejects(
            placeOrders('t', '{}', { fetchImpl: async () => ({ status: 200, json: async () => { throw new SyntaxError('bad json'); } }) }),
            (e) => e.brokerOutcome === 'UNKNOWN'
        );
    });

    it('TC-PO-059: a timeout is an unknown outcome (504), never a rejection', async (t) => {
        const hang = (_url, { signal }) => new Promise((_res, rej) => signal.addEventListener('abort', () => rej(signal.reason)));
        // AbortSignal.timeout's timer is unref'd; keep the loop alive for this test.
        const keepAlive = setTimeout(() => {}, 1000);
        t.after(() => clearTimeout(keepAlive));
        await assert.rejects(placeOrders('t', '{}', { timeoutMs: 20, fetchImpl: hang }), (e) => e.brokerOutcome === 'UNKNOWN' && e.statusCode === 504);
    });

    it('TC-PO-060: connection refused or DNS failure means the order was not sent', async () => {
        for (const code of ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']) {
            const fetchImpl = async () => { const e = new TypeError('fetch failed'); e.cause = { code }; throw e; };
            await assert.rejects(placeOrders('t', '{}', { fetchImpl }), (e) => e.brokerOutcome === 'NOT_SENT' && e.statusCode === 503);
        }
        const reset = async () => { const e = new TypeError('fetch failed'); e.cause = { code: 'ECONNRESET' }; throw e; };
        await assert.rejects(placeOrders('t', '{}', { fetchImpl: reset }), (e) => e.brokerOutcome === 'UNKNOWN');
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
