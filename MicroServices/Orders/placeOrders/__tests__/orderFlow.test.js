import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createOrderFlow, isEntryBuy } from '../orderFlow.js';
import { liveOrderKey } from '../liveOrderGate.js';
import { brokerRefFor } from '../brokerRef.js';
import { setupFlow, fakeAdapter, brokerFailure, liveBody as body, liveSd as sd } from './helpers.js';

const accepted = (ids = ['B1']) => () => ({ broker_order_ids: ids });
const stored = (redis, id = body.client_order_id) => JSON.parse(redis.data.get(liveOrderKey(id)));

describe('orderFlow: LIVE orders are answered on broker acceptance', () => {
    it('TC-PO-022: accepted orders answer success with the broker ids and write no ledger trade yet', async () => {
        const adapter = fakeAdapter('upstox', { place: accepted(['B1', 'B2']) });
        const { flow, redis, ledger, deps } = setupFlow({ adapters: [adapter] });
        const res = await flow.handleLiveBrokerOrder(body, sd);
        assert.deepEqual(res, { status: 'success', broker: 'upstox', broker_ref: brokerRefFor(body.client_order_id), data: { order_ids: ['B1', 'B2'] } });
        assert.equal(ledger.length, 0, 'the tracker books the fills, not the request');
        const rec = stored(redis);
        assert.equal(rec.state, 'ACCEPTED');
        assert.deepEqual(rec.broker_order_ids, ['B1', 'B2']);
        assert.equal(rec.reserved, true);
        assert.equal(rec.ledger_body.client_order_id, body.client_order_id);
        assert.ok(deps.tracker.scheduled.has(body.client_order_id));
    });

    it('TC-PO-023: a rejection releases the reservation and the id and writes nothing', async () => {
        const adapter = fakeAdapter('upstox', { place: () => { throw brokerFailure('REJECTED', 422); } });
        const { flow, redis, ledger, deps, journal } = setupFlow({ adapters: [adapter] });
        await assert.rejects(flow.handleLiveBrokerOrder(body, sd), (e) => e.statusCode === 422 && e.retrySafe === false);
        assert.equal(redis.data.has(liveOrderKey(body.client_order_id)), false);
        assert.equal(deps.reservations.held.size, 0);
        assert.equal(ledger.length, 0);
        assert.equal(journal.at(-1).state, 'REJECTED');
    });

    it('TC-PO-024: routes by the account broker; unsupported brokers are refused with 409', async () => {
        const upstox = fakeAdapter('upstox', { place: accepted(['U1']) });
        const zerodha = fakeAdapter('zerodha', { place: accepted(['Z1']) });
        const { flow } = setupFlow({ adapters: [upstox, zerodha] });
        const res = await flow.handleLiveBrokerOrder(body, { ...sd, external_broker_id: 'zerodha' });
        assert.equal(res.broker, 'zerodha');
        assert.equal(zerodha.calls.place.length, 1);
        assert.equal(upstox.calls.place.length, 0);
        await assert.rejects(flow.handleLiveBrokerOrder({ ...body, client_order_id: 'x2' }, { ...sd, external_broker_id: 'angel' }), (e) => e.statusCode === 409);
    });

    it('TC-PO-041: an entry BUY is refused when the account cannot cover it after open orders', async () => {
        const adapter = fakeAdapter('upstox', { place: accepted() });
        const { flow } = setupFlow({ adapters: [adapter], balances: { a1: 1500 } });
        await flow.handleLiveBrokerOrder(body, sd); // reserves 1000
        await assert.rejects(
            flow.handleLiveBrokerOrder({ ...body, client_order_id: 'second' }, sd),
            (e) => e.statusCode === 409 && /500 available/.test(e.message) && e.retrySafe === false
        );
        assert.equal(adapter.calls.place.length, 1);
    });

    it('TC-PO-042: exits and forced flattens never reserve cash', async () => {
        const adapter = fakeAdapter('upstox', { place: accepted() });
        const { flow, deps } = setupFlow({ adapters: [adapter], balances: { a1: 0 } });
        await flow.handleLiveBrokerOrder({ ...body, transaction_type: 'SELL' }, sd);
        await flow.handleLiveBrokerOrder({ ...body, client_order_id: 'cover', force_close: true }, sd);
        assert.equal(adapter.calls.place.length, 2);
        assert.equal(deps.reservations.held.size, 0);
        assert.equal(isEntryBuy({ transaction_type: 'buy' }), true);
        assert.equal(isEntryBuy({ transaction_type: 'BUY', strategy_details: { force_close: true } }), false);
    });

    it('TC-PO-043: an invalid order is refused before anything is held or the broker is called', async () => {
        let sessions = 0;
        const adapter = fakeAdapter('upstox', { place: accepted(), session: async () => { sessions++; return {}; } });
        const { flow, redis } = setupFlow({ adapters: [adapter] });
        await assert.rejects(flow.handleLiveBrokerOrder({ ...body, product: 'CNC' }, sd), (e) => e.statusCode === 400);
        assert.equal(sessions, 0);
        assert.equal(redis.data.size, 0);
    });

    it('TC-PO-062: a frozen account refuses entries (423) but still sends exits', async () => {
        const adapter = fakeAdapter('upstox', { place: accepted() });
        const { flow, deps, redis } = setupFlow({ adapters: [adapter] });
        await deps.entryFreeze.freeze('a1', 'partial fill');
        await assert.rejects(flow.handleLiveBrokerOrder(body, sd), (e) => e.statusCode === 423 && /partial fill/.test(e.message));
        assert.equal(redis.data.has(liveOrderKey(body.client_order_id)), false, 'the id is released');
        await flow.handleLiveBrokerOrder({ ...body, client_order_id: 'exit1', transaction_type: 'SELL' }, sd);
        assert.equal(adapter.calls.place.length, 1);
    });

    it('TC-PO-063: the rate limit refuses with 429 before the broker, keyed by broker and user', async () => {
        const keys = [];
        const adapter = fakeAdapter('zerodha', { place: accepted() });
        const { flow, deps } = setupFlow({ adapters: [adapter], rateAllowed: (k, n) => { keys.push([k, n]); return false; } });
        await assert.rejects(flow.handleLiveBrokerOrder(body, { ...sd, external_broker_id: 'zerodha' }), (e) => e.statusCode === 429 && e.retrySafe === true);
        assert.deepEqual(keys, [['zerodha:u1', 7]]);
        assert.equal(adapter.calls.place.length, 0);
        assert.equal(deps.reservations.held.size, 0);
    });

    it('TC-PO-064: a BUY without any price or ltp is refused (the reservation cannot be sized)', async () => {
        const { flow } = setupFlow({ adapters: [fakeAdapter('upstox', { place: accepted() })] });
        await assert.rejects(flow.handleLiveBrokerOrder({ ...body, price: 0, ltp: 0 }, sd), (e) => e.statusCode === 400);
    });

    it('TC-PO-065: an auth rejection drops the cached session', async () => {
        const adapter = fakeAdapter('groww', { place: () => { throw brokerFailure('REJECTED', 401, { authFailed: true }); } });
        const { flow } = setupFlow({ adapters: [adapter] });
        await assert.rejects(flow.handleLiveBrokerOrder(body, { ...sd, external_broker_id: 'groww' }), (e) => e.statusCode === 401);
        assert.equal(adapter.calls.invalidated, 1);
    });

    it('TC-PO-066: the record keeps the segment the adapter built for (Groww looks orders up by segment)', async () => {
        const adapter = fakeAdapter('groww', { place: accepted() });
        const { flow, redis } = setupFlow({ adapters: [adapter] });
        await flow.handleLiveBrokerOrder({ ...body, segment: 'FNO' }, { ...sd, external_broker_id: 'groww' });
        assert.equal(stored(redis).segment, 'FNO');
    });
});

describe('orderFlow internal (PAPER / BACKTEST) orders', () => {
    const deps = (ledger) => {
        const log = [];
        return {
            log,
            deps: {
                recordTradeInLedger: async () => { log.push('ledger'); return ledger(); },
                setAccountBalanceToRedis: async (_a, bal) => { log.push(`balance:${bal}`); },
            },
        };
    };

    it('TC-PO-044: PAPER orders write the ledger and balance and never call the broker', async () => {
        const { deps: d, log } = deps(async () => ({ data: { closing_balance: 500 } }));
        const msg = await createOrderFlow(d).handleInternalOrder(body, sd, false);
        assert.match(msg, /Paper Mode/);
        assert.deepEqual(log, ['ledger', 'balance:500']);
    });

    it('TC-PO-045: BACKTEST orders are reported as backtest', async () => {
        const { deps: d } = deps(async () => ({ data: { closing_balance: 400 } }));
        assert.match(await createOrderFlow(d).handleInternalOrder(body, sd, true), /Backtest Mode/);
    });

    it('TC-PO-055: ledger-only failures are retry-safe', async () => {
        const { deps: d } = deps(async () => { throw new Error('backtestapp down'); });
        await assert.rejects(createOrderFlow(d).handleInternalOrder(body, sd, false), (e) => e.retrySafe === true);
    });
});
