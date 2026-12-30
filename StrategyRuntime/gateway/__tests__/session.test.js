import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DeploymentSession } from '../src/session.js';

const T = Date.UTC(2027, 0, 4, 4, 0, 0);
const deployment = { deployment_id: 'd1', user_id: 'u1', account_id: 'a1', strategy_mode: 'PAPER', params: { q: 1 }, symbols: [{ symbol: 'NIFTY', tradable: true }, { symbol: 'BANKNIFTY', tradable: false }] };
const version = { compiled_js: 'js', compiled_hash: 'h', requirements: { timeframes: ['1m', '5m'], warmup: { '5m': 2 }, ticks: false } };
const candle = (ts, close = 100) => ({ ts, open: close, high: close, low: close, close, volume: 1 });

function fakes({ respond } = {}) {
  const calls = { runner: [], orders: [], failed: [], logs: [], state: {}, counters: {} };
  const deps = {
    runner: {
      load: async () => ({ ok: true }),
      event: async (event, state) => {
        calls.runner.push(event);
        return respond ? respond(event, state) : { state, intents: [], logs: [], warnings: [], error: null };
      },
    },
    orders: { place: async (order) => { calls.orders.push(order); return { status: 'FILLED', filledQuantity: order.quantity, avgPrice: 100 }; } },
    store: {
      getState: async (id) => calls.state[id],
      setState: async (id, s) => { calls.state[id] = s; },
      getCounters: async (id) => calls.counters[id],
      setCounters: async (id, c) => { calls.counters[id] = c; },
    },
    market: { view: async () => ({ cash: 1000, positions: {}, ltp: { NIFTY: 100 } }) },
    warmup: { load: async ({ requirements }) => ({ NIFTY: { '5m': [candle(T - 600_000), candle(T - 300_000)] }, _req: requirements }) },
    status: { markFailed: async (id, reason, message) => { calls.failed.push({ id, reason, message }); } },
    logs: { append: async (id, lines) => { calls.logs.push(...lines); } },
    limits: { max_orders_per_day: 200, max_orders_per_second: 10 },
    clock: () => T,
  };
  return { deps, calls };
}

describe('deployment session', () => {
  it('TC-RUN-011: onInit receives the warm-up history and the trusted config', async () => {
    const { deps, calls } = fakes();
    const s = new DeploymentSession(deployment, version, deps);
    await s.start();
    const init = calls.runner[0];
    assert.equal(init.kind, 'init');
    assert.equal(init.history.NIFTY['5m'].length, 2);
    assert.deepEqual(init.config.symbols, deployment.symbols);
    assert.equal(init.config.mode, 'PAPER');
  });

  it('TC-RUN-008b: candles closing together reach the runner in order; others are filtered out', async () => {
    const { deps, calls } = fakes();
    const s = new DeploymentSession(deployment, version, deps);
    await s.start();
    await s.onCandles('77', [
      { symbol: 'NIFTY', timeframe: '5m', candle: candle(T) },
      { symbol: 'BANKNIFTY', timeframe: '1m', candle: candle(T) },
      { symbol: 'NIFTY', timeframe: '15m', candle: candle(T) }, // not required
      { symbol: 'RELIANCE', timeframe: '1m', candle: candle(T) }, // not this deployment's
      { symbol: 'NIFTY', timeframe: '1m', candle: candle(T) },
    ]);
    const seen = calls.runner.slice(1).map((e) => `${e.seq} ${e.timeframe}:${e.symbol}`);
    assert.deepEqual(seen, ['77.0 1m:NIFTY', '77.1 1m:BANKNIFTY', '77.2 5m:NIFTY']);
  });

  it('TC-RUN-009: two symbols, one quiet: the other keeps flowing', async () => {
    const { deps, calls } = fakes();
    const s = new DeploymentSession(deployment, version, deps);
    await s.start();
    for (let i = 0; i < 5; i += 1) await s.onCandles(String(i), [{ symbol: 'NIFTY', timeframe: '1m', candle: candle(T + i * 60_000) }]);
    assert.equal(calls.runner.filter((e) => e.kind === 'candle').length, 5);
  });

  it('TC-RUN-005b: orders use identity from the record; refusals are logged; outcomes come back as onOrderUpdate', async () => {
    const { deps, calls } = fakes({
      respond: (event, state) => (event.kind === 'candle'
        ? { state: { n: 1 }, intents: [{ symbol: 'NIFTY', side: 'BUY', quantity: 2 }, { symbol: 'BANKNIFTY', side: 'BUY', quantity: 1 }, { symbol: 'NIFTY', side: 'BUY', quantity: 1, account_id: 'stolen' }], logs: [], warnings: [] }
        : { state, intents: [], logs: [], warnings: [] }),
    });
    let placedWith;
    deps.orders.place = async (order, dep) => { placedWith = dep; calls.orders.push(order); return { status: 'FILLED', filledQuantity: order.quantity, avgPrice: 100 }; };
    const s = new DeploymentSession(deployment, version, deps);
    await s.start();
    await s.onCandles('9', [{ symbol: 'NIFTY', timeframe: '1m', candle: candle(T) }]);
    await s.queue;
    assert.equal(calls.orders.length, 1);
    assert.equal(calls.orders[0].client_order_id, 'd1-9.0-1');
    assert.equal(placedWith.account_id, 'a1');
    assert.equal(calls.logs.filter((l) => /refused \(not-tradable\)/.test(l.message)).length, 1);
    assert.equal(calls.logs.filter((l) => /refused \(foreign-deployment\)/.test(l.message)).length, 1);
    const update = calls.runner.find((e) => e.kind === 'order');
    assert.equal(update.update.status, 'FILLED');
    assert.equal(update.update.clientOrderId, 'd1-9.0-1');
    assert.deepEqual(calls.state.d1, { n: 1 });
  });

  it('TC-RUN-012: re-processing the same event after a gateway restart gives the same client order ids', async () => {
    const respond = (event, state) => (event.kind === 'candle' ? { state, intents: [{ symbol: 'NIFTY', side: 'BUY', quantity: 1 }], logs: [], warnings: [] } : { state, intents: [], logs: [], warnings: [] });
    const first = fakes({ respond });
    const a = new DeploymentSession(deployment, version, first.deps);
    await a.start();
    await a.onCandles('100', [{ symbol: 'NIFTY', timeframe: '1m', candle: candle(T) }]);
    const second = fakes({ respond });
    const b = new DeploymentSession(deployment, version, second.deps);
    await b.start();
    await b.onCandles('100', [{ symbol: 'NIFTY', timeframe: '1m', candle: candle(T) }]);
    // placeorder treats a repeated client_order_id as the same order.
    assert.equal(first.calls.orders[0].client_order_id, second.calls.orders[0].client_order_id);
  });

  it('TC-RUN-013: a runner that dies or reports a fatal error fails the deployment once; nothing is replayed', async () => {
    const { deps, calls } = fakes({ respond: (event) => (event.kind === 'candle' ? { fatal: true, reason: 'timeout', message: 'A callback ran longer than its time limit.' } : { state: {}, intents: [] }) });
    const s = new DeploymentSession(deployment, version, deps);
    await s.start();
    await s.onCandles('1', [{ symbol: 'NIFTY', timeframe: '1m', candle: candle(T) }]);
    await s.onCandles('2', [{ symbol: 'NIFTY', timeframe: '1m', candle: candle(T + 60_000) }]);
    assert.deepEqual(calls.failed.map((f) => f.reason), ['timeout']);
    assert.equal(calls.runner.filter((e) => e.kind === 'candle').length, 1);
    assert.equal(calls.orders.length, 0);

    const dead = fakes();
    dead.deps.runner.event = async () => { throw new Error('ECONNREFUSED'); };
    const d = new DeploymentSession(deployment, version, dead.deps);
    await d.start();
    assert.equal(dead.calls.failed[0].reason, 'runner-unreachable');
  });

  it('TC-RUN-026: callback errors keep the old state; 20 in a row stop the deployment', async () => {
    const { deps, calls } = fakes({ respond: (event, state) => (event.kind === 'candle' ? { state: { broken: true }, intents: [{ symbol: 'NIFTY', side: 'BUY', quantity: 1 }], error: 'boom' } : { state: { ok: 1 }, intents: [] }) });
    const s = new DeploymentSession(deployment, version, deps);
    await s.start();
    for (let i = 0; i < 25; i += 1) await s.onCandles(String(i), [{ symbol: 'NIFTY', timeframe: '1m', candle: candle(T + i) }]);
    assert.deepEqual(calls.state.d1, { ok: 1 });
    assert.equal(calls.orders.length, 0);
    assert.equal(calls.failed[0].reason, 'errors');
    assert.equal(calls.runner.filter((e) => e.kind === 'candle').length, 20);
  });

  it('TC-RUN-023b: ticks are not sent unless the strategy asked for them', async () => {
    const { deps, calls } = fakes();
    const s = new DeploymentSession(deployment, version, deps);
    await s.start();
    await s.onTick('5', { symbol: 'NIFTY', ts: T, ltp: 1 });
    assert.equal(calls.runner.filter((e) => e.kind === 'tick').length, 0);
    const t = new DeploymentSession(deployment, { ...version, requirements: { ...version.requirements, ticks: true } }, deps);
    await t.start();
    await t.onTick('5', { symbol: 'NIFTY', ts: T, ltp: 1 });
    await t.onTick('6', { symbol: 'RELIANCE', ts: T, ltp: 1 });
    assert.equal(calls.runner.filter((e) => e.kind === 'tick').length, 1);
  });
});
