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
  const log = { started: [], stopped: [], failed: [], events: [], done: [] };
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
    makeRunnerClient: () => ({ load: async () => ({ ok: true }), event: async (e) => { log.events.push(e.kind); return { state: {}, intents: [] }; } }),
    log: { error() {} },
    onBacktestDone: async (id, runId) => { log.done.push([id, runId]); },
  });
  return { m, log };
}

const tick = (id, symbol, extra = {}) => ({ symbol, ltp: 10, timestamp: 1000, run_id: 'r1', strategy_details: { deployment_id: id }, ...extra });

describe('gateway manager', () => {
  it('TC-GW-019: starts a runner per running deployment and stops it when the deployment stops', async () => {
    let list = [{ deployment_id: A, status: 'RUNNING' }];
    const { m, log } = setup({ running: () => list, specs: { [A]: spec(A) } });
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
});
