import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { decodeMessage } from '../src/messages.js';
import { applyFill, createRedisStore, createMarketView } from '../src/adapters/redisStore.js';
import { createPlaceOrderClient } from '../src/adapters/placeOrderClient.js';
import { createUpstoxWarmup, parseCandles, istDate } from '../src/adapters/warmup.js';
import { createRunnerController } from '../src/adapters/runnerController.js';
import { createBacktestAppClient, failReason } from '../src/adapters/backtestApp.js';
import { warmupBefore } from '../src/session.js';

const DEP = 'a'.repeat(24);
const deployment = {
  deployment_id: DEP, user_id: 'u1', account_id: 'acc1', strategy_id: 's1', strategy_mode: 'PAPER',
  symbols: [{ symbol: 'NIFTY', instrument_token: 'NSE_INDEX|Nifty 50', tradable: true }],
};

function fakeRedis() {
  const data = new Map();
  const lists = new Map();
  return {
    data, lists,
    get: async (k) => data.get(k) ?? null,
    set: async (k, v) => { data.set(k, v); },
    del: async (ks) => { for (const k of ks) data.delete(k); },
    hVals: async () => ['100', '50'],
    rPush: async (k, items) => { lists.set(k, [...(lists.get(k) || []), ...items]); },
    lTrim: async (k, start) => { lists.set(k, lists.get(k).slice(start)); },
  };
}

function res(status, data, headers = {}) {
  return { status, ok: status >= 200 && status < 300, headers: { get: (h) => headers[h.toLowerCase()] }, text: async () => (typeof data === 'string' ? data : JSON.stringify(data)) };
}

describe('gateway: chooser messages', () => {
  it('TC-GW-001: closed candles become candle events; open candles are ignored', () => {
    const m = decodeMessage({
      symbol: 'nifty', eventTimestamp: 1_700_000_060_000, ltp: 101,
      timeframes: {
        '1m': { isClosed: false, closedCandle: { startTime: 1_700_000_000_000, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10 } },
        '5m': { isClosed: false, closedCandle: null },
      },
      strategy_details: { deployment_id: DEP },
    });
    assert.equal(m.kind, 'candles');
    assert.deepEqual(m.candles, [{ symbol: 'NIFTY', timeframe: '1m', candle: { ts: 1_700_000_000_000, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10 } }]);
  });

  it('TC-GW-002: ticks, done signals, and messages without a valid deployment id', () => {
    assert.equal(decodeMessage({ symbol: 'NIFTY', ltp: 5, timestamp: 1000, strategy_details: { deployment_id: DEP } }).kind, 'tick');
    assert.equal(decodeMessage({ symbol: 'NIFTY', done: true, strategy_details: { deployment_id: DEP } }).kind, 'done');
    assert.equal(decodeMessage({ symbol: 'NIFTY', ltp: 5, strategy_details: { deployment_id: '../x' } }).kind, 'skip');
    assert.equal(decodeMessage({ symbol: 'NIFTY', ltp: 'x', timestamp: 1, strategy_details: { deployment_id: DEP } }).kind, 'skip');
  });
});

describe('gateway: positions, cash and logs', () => {
  it('TC-GW-003: fills average in on BUY and never go below zero on SELL', () => {
    let p = applyFill(null, 'BUY', 10, 100);
    p = applyFill(p, 'BUY', 10, 110);
    assert.deepEqual(p, { quantity: 20, avgPrice: 105 });
    assert.deepEqual(applyFill(p, 'SELL', 25, 120), { quantity: 0, avgPrice: 0 });
  });

  it('TC-GW-004: a fill updates the gateway position and the shared bought_quantity key', async () => {
    const redis = fakeRedis();
    const store = createRedisStore(redis);
    await store.recordFill(deployment, { symbol: 'NIFTY', side: 'BUY', quantity: 3 }, 50);
    assert.deepEqual(await store.getPositions(DEP), { NIFTY: { quantity: 3, avgPrice: 50 } });
    assert.equal(redis.data.get(`bought_quantity:${DEP}:NIFTY`), JSON.stringify({ quantity: 3 }));
  });

  it('TC-GW-005: LIVE/PAPER cash is the account balance minus reservations; backtest cash is per deployment', async () => {
    const redis = fakeRedis();
    redis.data.set('account_balance:acc1', JSON.stringify({ balance: 1000 }));
    redis.data.set(`account_balance:${DEP}`, JSON.stringify({ balance: 70 }));
    const store = createRedisStore(redis);
    assert.equal(await store.readCash(deployment), 850);
    assert.equal(await store.readCash({ ...deployment, strategy_mode: 'BACKTEST' }), 70);
  });

  it('TC-GW-006: prices are kept per deployment, so two backtests of one symbol never mix', async () => {
    const store = createRedisStore(fakeRedis());
    const view = createMarketView(store, () => null);
    view.noteLtp('d1', 'NIFTY', 100);
    view.noteLtp('d2', 'NIFTY', 200);
    assert.deepEqual((await view.view('d1', ['NIFTY'])).ltp, { NIFTY: 100 });
    view.forget('d1');
    assert.deepEqual((await view.view('d1', ['NIFTY'])).ltp, {});
  });

  it('TC-GW-007: logs are capped at 500 lines per deployment', async () => {
    const redis = fakeRedis();
    const store = createRedisStore(redis, { clock: () => 1 });
    await store.appendLogs(DEP, Array.from({ length: 600 }, (_, i) => ({ level: 'info', message: `l${i}` })));
    const lines = redis.lists.get(`gw:logs:${DEP}`);
    assert.equal(lines.length, 500);
    assert.equal(JSON.parse(lines[0]).message, 'l100');
  });
});

describe('gateway: orders', () => {
  const order = { symbol: 'NIFTY', side: 'BUY', quantity: 2, client_order_id: `${DEP}-l0.5-1` };

  it('TC-GW-008: sends a MARKET order as strategy-gateway with identity from the run spec', async () => {
    let sent; let filled;
    const client = createPlaceOrderClient({
      url: 'http://placeorder/', token: 't'.repeat(20),
      fetchImpl: async (url, init) => { sent = { url, init }; return res(200, 'ok'); },
      onFilled: async (...a) => { filled = a; },
    });
    const out = await client.place(order, deployment, { ltp: 100, ts: 1_700_000_000_000 });
    assert.deepEqual(out, { status: 'FILLED', filledQuantity: 2, avgPrice: 100 });
    assert.equal(sent.init.headers['X-Service-Name'], 'strategy-gateway');
    const body = JSON.parse(sent.init.body);
    assert.equal(body.order_type, 'MARKET');
    assert.equal(body.instrument_token, 'NSE_INDEX|Nifty 50');
    assert.equal(body.strategy_details.account_id, 'acc1');
    assert.equal(body.client_order_id, order.client_order_id);
    assert.equal(filled[2], 100);
    const live = await client.place(order, { ...deployment, strategy_mode: 'LIVE' }, { ltp: 100, ts: 1 });
    assert.equal(live.status, 'PLACED');
  });

  it('TC-GW-009: a refusal is REJECTED and books nothing; a timeout is never resent', async () => {
    let calls = 0; let filled = false;
    const refuse = createPlaceOrderClient({ url: 'u', token: 't'.repeat(20), fetchImpl: async () => { calls += 1; return res(403, 'Forbidden: not tradable'); }, onFilled: async () => { filled = true; } });
    assert.equal((await refuse.place(order, deployment, { ltp: 1, ts: 1 })).status, 'REJECTED');
    assert.equal(calls, 1);
    const timeout = createPlaceOrderClient({ url: 'u', token: 't'.repeat(20), fetchImpl: async () => { calls += 1; const e = new Error('t'); e.name = 'TimeoutError'; throw e; } });
    calls = 0;
    const out = await timeout.place(order, deployment, { ltp: 1, ts: 1 });
    assert.equal(out.status, 'REJECTED');
    assert.equal(calls, 1);
    assert.equal(filled, false);
    const retrySafe = createPlaceOrderClient({ url: 'u', token: 't'.repeat(20), fetchImpl: async () => { calls += 1; return calls < 2 ? res(503, 'busy', { 'x-order-retry-safe': 'true' }) : res(200, 'ok'); } });
    calls = 0;
    assert.equal((await retrySafe.place(order, deployment, { ltp: 1, ts: 1 })).status, 'FILLED');
    assert.equal(calls, 2);
  });

  it('TC-GW-010: no order without a price', async () => {
    const client = createPlaceOrderClient({ url: 'u', token: 't'.repeat(20), fetchImpl: async () => { throw new Error('not called'); } });
    assert.equal((await client.place(order, deployment, { ltp: undefined, ts: 1 })).status, 'REJECTED');
  });
});

describe('gateway: warm-up history', () => {
  const T = Date.parse('2026-12-29T10:00:00+05:30');

  it('TC-GW-011: parses Upstox candles and drops malformed rows', () => {
    const c = parseCandles({ data: { candles: [['2026-12-29T09:15:00+05:30', 1, 2, 0.5, 1.5, 100, 0], ['bad'], ['x', 'a', 1, 1, 1, 1]] } });
    assert.deepEqual(c, [{ ts: Date.parse('2026-12-29T09:15:00+05:30'), open: 1, high: 2, low: 0.5, close: 1.5, volume: 100, oi: 0 }]);
  });

  it('TC-GW-012: only closed candles before the start, oldest first, at most the declared count', async () => {
    const paths = [];
    const mk = (min) => [new Date(Date.parse('2026-12-29T09:15:00+05:30') + min * 60_000).toISOString(), 1, 1, 1, 1, 1];
    const warmup = createUpstoxWarmup({
      getToken: async () => 'tok',
      clock: () => T,
      fetchImpl: async (url) => {
        paths.push(new URL(url).pathname);
        if (url.includes('/intraday/')) return res(200, { data: { candles: [mk(44), mk(40), mk(35), mk(30)] } });
        return res(200, { data: { candles: [] } });
      },
    });
    const h = await warmup.load({ symbols: deployment.symbols, requirements: { timeframes: ['5m', '15m'], warmup: { '5m': 2 } }, before: T });
    assert.deepEqual(h.NIFTY['5m'].map((c) => c.ts), [mk(35), mk(40)].map((r) => Date.parse(r[0])), 'the 09:59 candle is still open at 10:00');
    assert.equal(h.NIFTY['15m'], undefined);
    assert.ok(paths[0].startsWith('/v3/historical-candle/intraday/NSE_INDEX%7CNifty%2050/minutes/5'));
  });

  it('TC-GW-013: a backtest warms up from before its day, without the intraday endpoint', async () => {
    const before = warmupBefore({ strategy_mode: 'BACKTEST', backtest_date: '2026-06-01' }, T);
    assert.equal(before, Date.parse('2026-06-01T09:15:00+05:30'));
    assert.equal(warmupBefore({ strategy_mode: 'PAPER', backtest_date: '2026-06-01' }, T), T);
    const paths = [];
    const warmup = createUpstoxWarmup({ getToken: async () => 'tok', clock: () => T, fetchImpl: async (url) => { paths.push(url); return res(200, { data: { candles: [] } }); } });
    await warmup.load({ symbols: deployment.symbols, requirements: { timeframes: ['1d'], warmup: { '1d': 20 } }, before });
    assert.ok(paths.every((p) => !p.includes('/intraday/')));
    assert.match(paths[0], /\/days\/1\/2026-06-01\/2026-04-27$/, '20 daily candles: 36 calendar days back');
    assert.equal(istDate(before), '2026-06-01');
  });

  it('TC-GW-014: no token or an API error fails the warm-up', async () => {
    const noToken = createUpstoxWarmup({ getToken: async () => null, clock: () => T });
    await assert.rejects(noToken.load({ symbols: deployment.symbols, requirements: { timeframes: ['5m'], warmup: { '5m': 1 } }, before: T }));
    const none = createUpstoxWarmup({ getToken: async () => null, clock: () => T });
    assert.deepEqual(await none.load({ symbols: deployment.symbols, requirements: { timeframes: ['5m'], warmup: {} }, before: T }), { NIFTY: {} });
  });
});

describe('gateway: runner pods', () => {
  it('TC-GW-015: creates a per-pod token secret and the locked-down pod, then waits for Ready', async () => {
    const calls = [];
    let polls = 0;
    const kube = async (method, path, body) => {
      calls.push({ method, path, body });
      if (method === 'GET') {
        polls += 1;
        return { status: 200, data: { status: { phase: 'Running', podIP: '10.0.0.7', conditions: [{ type: 'Ready', status: polls > 1 ? 'True' : 'False' }] } } };
      }
      return { status: 201, data: {} };
    };
    const ctl = createRunnerController({ kube, image: 'runner:1', runtimeClass: 'isolated-sandbox', requireSandbox: true, sleep: async () => {} });
    const out = await ctl.start(DEP, { memory_mb: 64, callback_ms: 50, state_kb: 1024 });
    assert.equal(out.baseUrl, 'http://10.0.0.7:8080');
    assert.equal(out.token.length, 64);
    const secret = calls.find((c) => c.method === 'POST' && c.path.endsWith('/secrets'));
    assert.equal(secret.body.stringData.RUNNER_TOKEN, out.token);
    const pod = calls.find((c) => c.method === 'POST' && c.path.endsWith('/pods'));
    assert.equal(pod.body.spec.runtimeClassName, 'isolated-sandbox');
    assert.equal(pod.body.spec.automountServiceAccountToken, false);
    assert.ok(calls.every((c) => c.path.startsWith('/api/v1/namespaces/strategy-runners/')));
    assert.equal(calls[0].method, 'DELETE', 'an old runner is removed first');
  });

  it('TC-GW-016: refuses to run user code without the sandbox in prod', () => {
    assert.throws(() => createRunnerController({ kube: async () => ({}), image: 'i', runtimeClass: '', requireSandbox: true }), /RUNNER_RUNTIME_CLASS/);
  });

  it('TC-GW-017: a pod that ends before Ready fails the start', async () => {
    const kube = async (method) => (method === 'GET' ? { status: 200, data: { status: { phase: 'Failed' } } } : { status: 201 });
    const ctl = createRunnerController({ kube, image: 'i', sleep: async () => {} });
    await assert.rejects(ctl.start(DEP, { memory_mb: 64, callback_ms: 50, state_kb: 64 }), /ended/);
  });
});

describe('gateway: BackTestApp client', () => {
  it('TC-GW-018: uses its own bearer token and maps failure reasons', async () => {
    let seen;
    const client = createBacktestAppClient({ baseUrl: 'http://backtest-app', token: 'k'.repeat(40), fetchImpl: async (url, init) => { seen = { url, init }; return res(200, []); } });
    await client.listRunning();
    assert.equal(seen.url, 'http://backtest-app/internal/strategy-gateway/deployments');
    assert.equal(seen.init.headers.Authorization, `Bearer ${'k'.repeat(40)}`);
    assert.throws(() => createBacktestAppClient({ baseUrl: 'x', token: 'short' }));
    assert.equal(failReason('runner-unreachable'), 'runner');
    assert.equal(failReason('memory'), 'memory');
  });
});
