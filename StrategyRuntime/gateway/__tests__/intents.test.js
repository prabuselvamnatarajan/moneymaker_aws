import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { checkIntents, OrderCounters, istDay } from '../src/intents.js';
import { orderCandleEvents } from '../src/ordering.js';

const deployment = { deployment_id: 'd1', user_id: 'u1', account_id: 'a1', strategy_mode: 'LIVE', symbols: [{ symbol: 'NIFTY', tradable: true }, { symbol: 'BANKNIFTY', tradable: false }] };
const limits = { max_orders_per_day: 200, max_orders_per_second: 10 };
const T = Date.UTC(2027, 0, 4, 4, 0, 0); // 09:30 IST
const run = (intents, extra = {}) => checkIntents({ intents, deployment, positions: {}, counters: new OrderCounters(), limits, eventSeq: '42', now: T, ...extra });
const buy = (over = {}) => ({ id: '1-1', symbol: 'NIFTY', side: 'BUY', quantity: 1, tag: '', ...over });

describe('gateway intent checks', () => {
  it('TC-RUN-005: an untradable symbol or another deployment\'s ids are refused', () => {
    assert.equal(run([buy({ symbol: 'BANKNIFTY' })]).refused[0].reason, 'not-tradable');
    assert.equal(run([buy({ symbol: 'RELIANCE' })]).refused[0].reason, 'not-tradable');
    for (const field of ['deployment_id', 'user_id', 'account_id', 'strategy_mode']) {
      const r = run([buy({ [field]: 'other' })]);
      assert.equal(r.refused[0].reason, 'foreign-deployment', field);
      assert.equal(r.orders.length, 0);
    }
    // Matching ids are harmless and still ignored for identity.
    assert.equal(run([buy({ deployment_id: 'd1' })]).orders.length, 1);
  });

  it('TC-RUN-006: SELL is clamped to what is held, refused when flat; LIMIT is refused', () => {
    const positions = { NIFTY: { quantity: 3 } };
    const r = run([{ ...buy(), side: 'SELL', quantity: 5 }], { positions });
    assert.equal(r.orders[0].quantity, 3);
    assert.equal(r.orders[0].clamped, true);
    // Two sells in one event cannot together exceed the holding.
    const two = run([{ ...buy(), side: 'SELL', quantity: 2 }, { ...buy(), side: 'SELL', quantity: 2 }], { positions });
    assert.deepEqual(two.orders.map((o) => o.quantity), [2, 1]);
    assert.equal(run([{ ...buy(), side: 'SELL' }]).refused[0].reason, 'nothing-held');
    assert.equal(run([buy({ type: 'LIMIT' })]).refused[0].reason, 'market-only');
    assert.equal(run([buy({ price: 10 })]).refused[0].reason, 'market-only');
    assert.equal(run([buy({ side: 'SHORT' })]).refused[0].reason, 'bad-side');
    assert.equal(run([buy({ quantity: 0 })]).refused[0].reason, 'bad-quantity');
    assert.equal(run([buy({ tag: '<x>' })]).refused[0].reason, 'bad-tag');
    assert.equal(run(['x']).refused[0].reason, 'malformed');
  });

  it('TC-RUN-007: the 201st order of the day and the 11th in a second are refused', () => {
    const counters = new OrderCounters();
    let placed = 0;
    for (let i = 0; i < 200; i += 1) {
      placed += run([buy()], { counters, now: T + i * 1000 }).orders.length;
    }
    assert.equal(placed, 200);
    assert.equal(run([buy()], { counters, now: T + 300_000 }).refused[0].reason, 'daily-limit');
    // A new IST day resets the count.
    assert.equal(run([buy()], { counters, now: T + 86_400_000 }).orders.length, 1);

    const burst = new OrderCounters();
    const r = run(Array.from({ length: 11 }, () => buy()), { counters: burst });
    assert.equal(r.orders.length, 10);
    assert.equal(r.refused[0].reason, 'rate-limited');
    assert.equal(run([buy()], { counters: burst, now: T + 1001 }).orders.length, 1);
  });

  it('TC-RUN-015: client order ids are deterministic per deployment, event and position', () => {
    const a = run([buy(), buy()]);
    const b = run([buy(), buy()]);
    assert.deepEqual(a.orders.map((o) => o.client_order_id), ['d1-42-1', 'd1-42-2']);
    assert.deepEqual(a.orders, b.orders);
  });

  it('TC-RUN-016: counters survive a restart through toJSON/from', () => {
    const c = new OrderCounters();
    c.take(T, limits);
    const back = OrderCounters.from(JSON.parse(JSON.stringify(c)));
    assert.equal(back.dayCount, 1);
    assert.equal(back.day, istDay(T));
  });
});

describe('event ordering', () => {
  it('TC-RUN-008: candles closing together go smallest timeframe first, then listed symbol order', () => {
    const ev = (symbol, timeframe) => ({ symbol, timeframe });
    const out = orderCandleEvents([ev('B', '15m'), ev('A', '5m'), ev('B', '1m'), ev('A', '15m'), ev('A', '1m'), ev('B', '5m')], ['A', 'B']);
    assert.deepEqual(out.map((e) => `${e.timeframe}:${e.symbol}`), ['1m:A', '1m:B', '5m:A', '5m:B', '15m:A', '15m:B']);
  });
});
