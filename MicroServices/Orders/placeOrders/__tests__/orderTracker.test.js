import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createOrderTracker, pollDelayMs, unknownDelayMs, UNKNOWN_GIVE_UP_MS, LEDGER_MAX_ATTEMPTS, TRACKING_KEY } from '../orderTracker.js';
import { createReconciler, compareDay, STALE_SUBMITTING_MS } from '../reconciler.js';
import { createLiveOrderGate, liveOrderKey, OPEN_ORDERS_KEY } from '../liveOrderGate.js';
import { createBrokerRegistry } from '../brokers/registry.js';
import { createFakeRedis } from './fakeRedis.js';
import { fakeAdapter, memoryReservations, memoryFreeze } from './helpers.js';

const T0 = Date.parse('2026-12-02T05:00:00Z');
const quiet = { error() {}, warn() {}, log() {} };
const filled = (qty, price = 101, status = 'FILLED', extra = {}) => ({ broker_order_ids: ['B1'], status, quantity: 10, filled_quantity: qty, average_price: price, reason: null, ...extra });

async function setup({ adapter, state = 'ACCEPTED', ledger, clock = { t: T0 } } = {}) {
    const redis = createFakeRedis();
    const now = () => clock.t;
    const gate = createLiveOrderGate(async () => redis, { now });
    const reservations = memoryReservations({ a1: 100000 });
    const freeze = memoryFreeze();
    const journal = [];
    const ledgerCalls = [];
    const balances = [];
    const tracker = createOrderTracker({
        getRedisClient: async () => redis,
        gate,
        registry: createBrokerRegistry([adapter]),
        reservations,
        recordTradeInLedger: async (b) => { ledgerCalls.push(b); return ledger ? ledger(ledgerCalls.length) : { data: { closing_balance: 500 } }; },
        refreshBalance: async (rec, _a, _s, res) => balances.push(res.data.closing_balance),
        journal: { write: (r) => journal.push(r) },
        freeze,
        now,
        logger: quiet,
    });
    const id = 'c1';
    await gate.claim(id, {
        broker: adapter.id, broker_ref: 'REF', user_id: 'u1', account_id: 'a1', deployment_id: 'd1', side: 'BUY', quantity: 10, reserved: true,
        submitted_at: new Date(T0).toISOString(), ledger_body: { client_order_id: id, transaction_type: 'BUY', quantity: 10, price: 100, strategy_details: { user_id: 'u1' } },
    });
    await reservations.reserve('a1', id, 1000);
    if (state !== 'SUBMITTING') await gate.update(id, { state, broker_order_ids: ['B1'] });
    return { redis, gate, tracker, reservations, freeze, journal, ledgerCalls, balances, id, clock };
}

const rec = (redis, id = 'c1') => JSON.parse(redis.data.get(liveOrderKey(id)));

describe('order tracker', () => {
    it('TC-PO-090: a full fill is booked once at the average fill price, then the reservation is released', async () => {
        const adapter = fakeAdapter('zerodha', { order: () => filled(10, 101.25) });
        const s = await setup({ adapter });
        await s.tracker.processOrder(s.id);
        await s.tracker.processOrder(s.id); // already final: no second booking
        assert.equal(s.ledgerCalls.length, 1);
        assert.equal(s.ledgerCalls[0].quantity, 10);
        assert.equal(s.ledgerCalls[0].price, 101.25);
        assert.deepEqual(s.ledgerCalls[0].broker_execution, { broker: 'zerodha', broker_ref: 'REF', broker_order_ids: ['B1'] });
        assert.equal(rec(s.redis).state, 'FILLED');
        assert.equal(rec(s.redis).booked, true);
        assert.equal(s.reservations.held.size, 0);
        assert.deepEqual(s.balances, [500]);
        assert.equal(s.redis.sets.get(OPEN_ORDERS_KEY).has(s.id), false);
        assert.equal(s.freeze.frozen.size, 0);
    });

    it('TC-PO-091: an open order is polled again; a partial fill is recorded but not booked yet', async () => {
        let next = filled(0, 0, 'OPEN');
        const adapter = fakeAdapter('upstox', { order: () => next });
        const s = await setup({ adapter });
        await s.tracker.processOrder(s.id);
        assert.equal(s.redis.zsets.get(TRACKING_KEY).get(s.id), T0 + 1000);
        next = filled(4, 100, 'PARTIALLY_FILLED');
        await s.tracker.processOrder(s.id);
        assert.equal(rec(s.redis).state, 'PARTIALLY_FILLED');
        assert.equal(s.ledgerCalls.length, 0);
    });

    it('TC-PO-092: a cancel after a partial fill books the filled part and freezes new entries', async () => {
        const adapter = fakeAdapter('groww', { order: () => filled(4, 99, 'CANCELLED', { reason: 'cancelled by user' }) });
        const s = await setup({ adapter });
        await s.tracker.processOrder(s.id);
        assert.equal(s.ledgerCalls[0].quantity, 4);
        assert.equal(rec(s.redis).state, 'CANCELLED');
        assert.match(s.freeze.frozen.get('a1').reason, /4 of 10 filled/);
    });

    it('TC-PO-093: a rejection after acceptance books nothing, releases cash and freezes entries', async () => {
        const adapter = fakeAdapter('zerodha', { order: () => filled(0, 0, 'REJECTED', { reason: 'RMS: margin' }) });
        const s = await setup({ adapter });
        await s.tracker.processOrder(s.id);
        assert.equal(s.ledgerCalls.length, 0);
        assert.equal(s.reservations.held.size, 0);
        assert.match(s.freeze.frozen.get('a1').reason, /RMS: margin/);
    });

    it('TC-PO-094: an unknown outcome found by reference is adopted and tracked', async () => {
        const adapter = fakeAdapter('upstox', { byRef: () => filled(0, 0, 'OPEN', { broker_order_ids: ['X7'] }) });
        const s = await setup({ adapter, state: 'UNKNOWN' });
        await s.tracker.processOrder(s.id);
        assert.equal(rec(s.redis).state, 'ACCEPTED');
        assert.deepEqual(rec(s.redis).broker_order_ids, ['X7']);
        assert.equal(adapter.calls.findOrderByRef, 1);
    });

    it('TC-PO-095: an unknown outcome not found within 30 s: cash released, record kept as NOT_PLACED', async () => {
        const adapter = fakeAdapter('upstox', { byRef: () => null });
        const clock = { t: T0 + 1500 };
        const s = await setup({ adapter, state: 'UNKNOWN', clock });
        await s.tracker.processOrder(s.id);
        assert.equal(s.redis.zsets.get(TRACKING_KEY).get(s.id), clock.t + unknownDelayMs(1500));
        clock.t = T0 + UNKNOWN_GIVE_UP_MS + 1;
        await s.tracker.processOrder(s.id);
        assert.equal(rec(s.redis).state, 'NOT_PLACED', 'kept for end-of-day matching');
        assert.equal(s.redis.sets.get(OPEN_ORDERS_KEY)?.has(s.id) || false, false);
        assert.equal(s.reservations.held.size, 0);
        assert.equal(s.journal.at(-1).state, 'NOT_PLACED');
        await s.tracker.processOrder(s.id);
        assert.equal(adapter.calls.findOrderByRef, 2, 'not looked up again once given up');
    });

    it('TC-PO-101: a broker order carrying the reference of a NOT_PLACED order is a mismatch, not an outside trade', () => {
        const ours = [{ client_order_id: 'c4', account_id: 'a3', broker_ref: 'R4', state: 'NOT_PLACED' }];
        const broker = [{ broker_order_id: '4', broker_ref: 'R4', filled_quantity: 3, status: 'FILLED' }];
        const { mismatches, external } = compareDay(ours, broker);
        assert.deepEqual(mismatches.map((m) => [m.client_order_id, m.account_id, m.problem]), [['c4', 'a3', 'broker holds an order we treated as never placed']]);
        assert.deepEqual(external, []);
        assert.deepEqual(compareDay(ours, []).mismatches, [], 'no broker order: nothing to flag');
        assert.deepEqual(compareDay([{ ...ours[0], broker_order_ids: ['x'] }], []).mismatches, []);
    });

    it('TC-PO-096: a failed ledger write is retried, then frozen and stopped after the cap', async () => {
        const adapter = fakeAdapter('upstox', { order: () => filled(10) });
        const s = await setup({ adapter, ledger: () => { const e = new Error('ledger down'); e.statusCode = 503; throw e; } });
        await s.tracker.processOrder(s.id);
        assert.equal(rec(s.redis).state, 'ACCEPTED');
        assert.equal(rec(s.redis).ledger_attempts, 1);
        await s.gate.update(s.id, { ledger_attempts: LEDGER_MAX_ATTEMPTS - 1 });
        await s.tracker.processOrder(s.id);
        assert.equal(rec(s.redis).state, 'FILLED');
        assert.match(rec(s.redis).ledger_error, /ledger down/);
        assert.equal(rec(s.redis).booked, undefined);
        assert.match(s.freeze.frozen.get('a1').reason, /ledger refused/);
    });

    it('TC-PO-097: a missing session waits 30 s instead of failing the order', async () => {
        const adapter = fakeAdapter('zerodha', { session: async () => { throw Object.assign(new Error('no session'), { statusCode: 401 }); } });
        const s = await setup({ adapter });
        await s.tracker.processOrder(s.id);
        assert.equal(s.redis.zsets.get(TRACKING_KEY).get(s.id), T0 + 30000);
    });

    it('TC-PO-098: poll cadence slows as orders rest', () => {
        assert.equal(pollDelayMs(500), 1000);
        assert.equal(pollDelayMs(20000), 3000);
        assert.equal(pollDelayMs(120000), 10000);
        assert.equal(unknownDelayMs(0), 1000);
        assert.equal(unknownDelayMs(3000), 3000);
        assert.equal(unknownDelayMs(9000), 10000);
    });
});

describe('reconciler', () => {
    it('TC-PO-099: the sweep turns a long-stuck SUBMITTING order into UNKNOWN and queues it', async () => {
        const adapter = fakeAdapter('upstox', {});
        const clock = { t: T0 + STALE_SUBMITTING_MS + 1 };
        const s = await setup({ adapter, state: 'SUBMITTING', clock });
        const reconciler = createReconciler({ getRedisClient: async () => s.redis, gate: s.gate, tracker: s.tracker, registry: createBrokerRegistry([adapter]), freeze: s.freeze, now: () => clock.t, logger: quiet });
        const r = await reconciler.sweep();
        assert.deepEqual(r, { open: 1, requeued: 1 });
        assert.equal(rec(s.redis).state, 'UNKNOWN');
        assert.equal(await s.tracker.isTracked(s.id), true);
    });

    it('TC-PO-100: end of day flags mismatches and orders placed outside the platform, and freezes', async () => {
        const ours = [
            { client_order_id: 'c1', account_id: 'a1', broker_ref: 'R1', state: 'FILLED', filled_quantity: 10, broker_order_ids: ['1'] },
            { client_order_id: 'c2', account_id: 'a1', broker_ref: 'R2', state: 'FILLED', filled_quantity: 10, broker_order_ids: ['2'] },
            { client_order_id: 'c3', account_id: 'a2', broker_ref: 'R3', state: 'FILLED', filled_quantity: 5, broker_order_ids: ['3'] },
        ];
        const broker = [
            { broker_order_id: '1', broker_ref: 'R1', filled_quantity: 10, status: 'FILLED' },
            { broker_order_id: '2', broker_ref: 'R2', filled_quantity: 6, status: 'CANCELLED' },
            { broker_order_id: '9', broker_ref: null, filled_quantity: 1, status: 'FILLED' },
        ];
        const { mismatches, external } = compareDay(ours, broker);
        assert.deepEqual(mismatches.map((m) => [m.client_order_id, m.problem]), [['c2', 'filled quantity differs'], ['c3', 'broker has no order with our reference']]);
        assert.deepEqual(external.map((e) => e.broker_order_id), ['9']);

        const adapter = fakeAdapter('zerodha', {});
        adapter.listOrdersToday = async () => [{ broker_order_id: 'B1', broker_ref: 'REF', filled_quantity: 7, status: 'FILLED' }];
        const s = await setup({ adapter });
        await s.gate.update(s.id, { state: 'FILLED', filled_quantity: 10 });
        const reconciler = createReconciler({ getRedisClient: async () => s.redis, gate: s.gate, tracker: s.tracker, registry: createBrokerRegistry([adapter]), freeze: s.freeze, now: () => T0, logger: quiet });
        const report = await reconciler.endOfDay('2026-12-02');
        assert.equal(report.accounts[0].mismatches.length, 1);
        assert.ok(s.freeze.frozen.has('a1'));
        assert.ok(s.redis.data.has('broker_reconciliation:2026-12-02'));
    });
});
