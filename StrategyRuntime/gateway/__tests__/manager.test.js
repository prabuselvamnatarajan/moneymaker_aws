import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createManager } from '../src/manager.js';

const A = 'a'.repeat(24);
const B = 'b'.repeat(24);
const spec = (id, extra = {}) => ({
  deployment_id: id, status: 'RUNNING', user_id: 'u', account_id: 'acc', strategy_id: 's', strategy_mode: 'BACKTEST', backtest_run_id: 'r1',
  symbols: [{ symbol: 'NIFTY', instrument_token: 'N', tradable: true }, { symbol: 'TCS', instrument_token: 'T', tradable: false }],
  params: {}, limits: { memory_mb: 64, callback_ms: 50, state_kb: 64, max_orders_per_day: 200, max_orders_per_second: 10 },
  version: { compiled_js: 'js', compiled_hash: 'h', requirements: { timeframes: ['1m'], warmup: {}, ticks: true } },
  ...extra,
});

function setup({ running, specs, startFails = false }) {
  const log = { started: [], stopped: [], failed: [], events: [], done: [], ticks: [] };
  const backtestApp = {
    listRunning: async () => running(),
    getRunSpec: async (id) => specs[id],
    markFailed: async (id, reason) => { log.failed.push([id, reason]); },
  };
  const runners = {
    start: async (id) => { if (startFails) throw new Error('no node'); log.started.push(id); return { baseUrl: 'http://x', token: 't' }; },
    stop: async (id) => { log.stopped.push(id); },
  };
  const store = { getCounters: async () => null, getState: async () => ({}), setState: async () => {}, setCounters: async () => {}, appendLogs: async () => {}, getPositions: async () => ({}) };
  const market = { noteLtp() {}, forget() {}, view: async () => ({ positions: {}, cash: 0, ltp: {} }) };
  const m = createManager({
    backtestApp, runners, store, market,
    orders: { place: async () => ({ status: 'FILLED' }) },
    warmup: { load: async () => ({}) },
    makeRunnerClient: () => ({ load: async () => ({ ok: true }), event: async (e) => { log.events.push(e.kind); if (e.kind === 'tick') log.ticks.push(`${e.tick.symbol}@${e.tick.ts}`); return { state: {}, intents: [] }; } }),
    log: { error() {} },
    onBacktestDone: async (id, runId, last) => { log.done.push([id, runId]); log.last = last; },
  });
  return { m, log };
}

const tick = (id, symbol, extra = {}) => ({ symbol, ltp: 10, timestamp: 1000, run_id: 'r1', strategy_details: { deployment_id: id }, ...extra });

describe('gateway manager', () => {
  it('TC-GW-019: starts a runner per running deployment and stops it when the deployment stops', async () => {
    let list = [{ deployment_id: A, status: 'RUNNING' }];
    const one = spec(A, { symbols: [{ symbol: 'NIFTY', instrument_token: 'N', tradable: true }] });
    const { m, log } = setup({ running: () => list, specs: { [A]: one } });
    await m.reconcile();
    await m.dispatch('b0.1', tick(A, 'NIFTY'));
    assert.deepEqual(log.started, [A]);
    assert.deepEqual(log.events, ['init', 'tick']);
    list = [];
    await m.reconcile();
    assert.deepEqual(log.stopped, [A]);
    await m.dispatch('b0.2', tick(A, 'NIFTY'));
    assert.deepEqual(log.events, ['init', 'tick'], 'nothing is routed after stop');
  });

  it('TC-GW-020: a paused deployment gets no events; another deployment\'s messages never reach it', async () => {
    let list = [{ deployment_id: A, status: 'RUNNING' }];
    const { m, log } = setup({ running: () => list, specs: { [A]: spec(A) } });
    await m.reconcile();
    list = [{ deployment_id: A, status: 'PAUSED' }];
    await m.reconcile();
    await m.dispatch('b0.1', tick(A, 'NIFTY'));
    await m.dispatch('b0.2', tick(B, 'NIFTY'));
    assert.deepEqual(log.events, ['init']);
  });

  it('TC-GW-021: a stale backtest run is ignored; completion waits for every symbol', async () => {
    const { m, log } = setup({ running: () => [{ deployment_id: A, status: 'RUNNING' }], specs: { [A]: spec(A) } });
    await m.reconcile();
    await m.dispatch('b0.1', tick(A, 'NIFTY', { run_id: 'old' }));
    assert.deepEqual(log.events, ['init']);
    await m.dispatch('b0.2', { symbol: 'NIFTY', done: true, run_id: 'r1', strategy_details: { deployment_id: A } });
    assert.deepEqual(log.done, []);
    await m.dispatch('b0.3', { symbol: 'TCS', done: true, run_id: 'r1', strategy_details: { deployment_id: A } });
    assert.deepEqual(log.done, [[A, 'r1']]);
  });

  it('TC-GW-022: a runner that cannot start fails the deployment', async () => {
    const { m, log } = setup({ running: () => [{ deployment_id: A, status: 'RUNNING' }], specs: { [A]: spec(A) }, startFails: true });
    await m.reconcile();
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(log.failed, [[A, 'runner']]);
    assert.equal(m.sessions.size, 0);
  });

  it('TC-GW-023: a multi-symbol backtest delivers events from all symbols in time order, whatever order they arrive in', async () => {
    const { m, log } = setup({ running: () => [{ deployment_id: A, status: 'RUNNING' }], specs: { [A]: spec(A) } });
    await m.reconcile();
    await m.dispatch('b0.1', tick(A, 'NIFTY', { timestamp: 1000 }));
    await m.dispatch('b0.2', tick(A, 'NIFTY', { timestamp: 3000 }));
    assert.deepEqual(log.ticks, [], 'held until TCS has an event');
    await m.dispatch('b1.1', tick(A, 'TCS', { timestamp: 2000 }));
    assert.deepEqual(log.ticks, ['NIFTY@1000', 'TCS@2000']);
    await m.dispatch('b1.2', { symbol: 'TCS', done: true, run_id: 'r1', strategy_details: { deployment_id: A } });
    assert.deepEqual(log.ticks, ['NIFTY@1000', 'TCS@2000', 'NIFTY@3000'], 'a finished symbol stops holding the others back');
    assert.deepEqual(log.done, []);
    await m.dispatch('b0.3', { symbol: 'NIFTY', done: true, run_id: 'r1', last_ltp: 24000, strategy_details: { deployment_id: A } });
    assert.deepEqual(log.done, [[A, 'r1']]);
    assert.equal(log.last.bySymbol.NIFTY.lastLtp, 24000);
    assert.ok('TCS' in log.last.bySymbol);
  });

  it('TC-GW-024: ties go to the symbol listed first, and events for symbols outside the deployment are dropped', async () => {
    const { m, log } = setup({ running: () => [{ deployment_id: A, status: 'RUNNING' }], specs: { [A]: spec(A) } });
    await m.reconcile();
    await m.dispatch('b1.1', tick(A, 'TCS', { timestamp: 1000 }));
    await m.dispatch('b9.1', tick(A, 'INFY', { timestamp: 500 }));
    await m.dispatch('b0.1', tick(A, 'NIFTY', { timestamp: 1000 }));
    await m.dispatch('b0.2', { symbol: 'NIFTY', done: true, run_id: 'r1', strategy_details: { deployment_id: A } });
    await m.dispatch('b1.2', { symbol: 'TCS', done: true, run_id: 'r1', strategy_details: { deployment_id: A } });
    assert.deepEqual(log.ticks, ['NIFTY@1000', 'TCS@1000']);
  });

  it('TC-GW-025: LIVE deployments are not buffered', async () => {
    const { m, log } = setup({ running: () => [{ deployment_id: A, status: 'RUNNING' }], specs: { [A]: spec(A, { strategy_mode: 'LIVE', backtest_run_id: null }) } });
    await m.reconcile();
    await m.dispatch('b0.1', tick(A, 'NIFTY', { timestamp: 1000 }));
    assert.deepEqual(log.ticks, ['NIFTY@1000']);
  });
});
