import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Sandbox, SandboxFatal } from '../src/sandbox.js';
import { candle, initEvent, loaded, sha, strategyJs } from './helpers.js';

describe('sandbox: normal operation', () => {
  it('TC-RUN-020: a strategy gets warm-up history, candles in order, and returns intents and state', async () => {
    const js = strategyJs({
      onInit: "ctx.state.seen = history.candles('NIFTY', '5m').length; ctx.log('init', { n: ctx.state.seen });",
      onCandleClose: "const c = ctx.candles(event.symbol, event.timeframe, 3); ctx.state.last = c.map((x) => x.close); if (event.candle.close > 102) ctx.placeOrder({ symbol: 'NIFTY', side: 'BUY', quantity: Number(ctx.params.quantity), tag: 'up' });",
    });
    const history = { NIFTY: { '5m': [candle(0), candle(1)] } };
    const { sb, first } = await loaded(js, {}, initEvent({ history }));
    assert.equal(first.error, null);
    assert.equal(first.state.seen, 2);
    assert.deepEqual(first.logs, [{ message: 'init', data: '{"n":2}' }]);

    const r = await sb.run({ kind: 'candle', seq: 7, ts: candle(3).ts, view: { cash: 1, positions: {} }, symbol: 'NIFTY', timeframe: '5m', candle: candle(3) }, first.state);
    assert.deepEqual(r.state.last, [100, 101, 103]);
    assert.deepEqual(r.intents, [{ id: '7-1', symbol: 'NIFTY', side: 'BUY', quantity: 2, tag: 'up' }]);
    sb.dispose();
  });

  it('TC-RUN-021: placeOrder refuses bad orders inside the sandbox; the error is reported and no intents leak', async () => {
    const cases = [
      "ctx.placeOrder({ symbol: 'RELIANCE', side: 'BUY', quantity: 1 });",
      "ctx.placeOrder({ symbol: 'NIFTY', side: 'SHORT', quantity: 1 });",
      "ctx.placeOrder({ symbol: 'NIFTY', side: 'BUY', quantity: 1.5 });",
      "ctx.placeOrder({ symbol: 'NIFTY', side: 'BUY', quantity: 1, tag: '<script>' });",
      "ctx.placeOrder({ symbol: 'NIFTY', side: 'BUY', quantity: 1 }); for (let i = 0; i < 30; i++) ctx.placeOrder({ symbol: 'NIFTY', side: 'BUY', quantity: 1 });",
    ];
    for (const body of cases) {
      const { sb } = await loaded(strategyJs({ onCandleClose: body }));
      const r = await sb.run({ kind: 'candle', seq: 1, ts: 1, view: {}, symbol: 'NIFTY', timeframe: '5m', candle: candle(1) }, {});
      assert.ok(r.error, body);
      assert.deepEqual(r.intents, [], body);
      sb.dispose();
    }
  });

  it('TC-RUN-022: exitPosition sells exactly what is held, and nothing when flat', async () => {
    const { sb } = await loaded(strategyJs({ onCandleClose: "ctx.state.id = ctx.exitPosition('NIFTY', 'exit');" }));
    const held = await sb.run({ kind: 'candle', seq: 2, ts: 1, view: { positions: { NIFTY: { quantity: 5, avgPrice: 10 } } }, symbol: 'NIFTY', timeframe: '5m', candle: candle(1) }, {});
    assert.deepEqual(held.intents, [{ id: '2-1', symbol: 'NIFTY', side: 'SELL', quantity: 5, tag: 'exit' }]);
    const flat = await sb.run({ kind: 'candle', seq: 3, ts: 1, view: {}, symbol: 'NIFTY', timeframe: '5m', candle: candle(2) }, {});
    assert.deepEqual(flat.intents, []);
    assert.equal(flat.state.id, null);
    sb.dispose();
  });

  it('TC-RUN-023: ticks reach onTick only when the strategy asked for them', async () => {
    const tick = { kind: 'tick', seq: 1, ts: 1, view: {}, tick: { symbol: 'NIFTY', ts: 1, ltp: 5 } };
    const off = await loaded(strategyJs({ onTick: 'ctx.state.t = tick.ltp;' }));
    assert.equal((await off.sb.run(tick, {})).state.t, undefined);
    const on = await loaded(strategyJs({ requirements: "{ timeframes: ['5m'], ticks: true }", onTick: 'ctx.state.t = tick.ltp;' }));
    assert.equal((await on.sb.run(tick, {})).state.t, 5);
    off.sb.dispose(); on.sb.dispose();
  });

  it('TC-RUN-010: the same events give identical outputs every run', async () => {
    const js = strategyJs({ onCandleClose: "const e = indicators.ema(indicators.closes(ctx.candles('NIFTY', '5m', 50)), 3); ctx.state.e = e[e.length - 1] ?? null; if (event.candle.close % 3 === 0) ctx.placeOrder({ symbol: 'NIFTY', side: 'BUY', quantity: 1 });" });
    const runOnce = async () => {
      const { sb } = await loaded(js);
      const out = [];
      let state = {};
      for (let i = 0; i < 40; i += 1) {
        const r = await sb.run({ kind: 'candle', seq: i + 1, ts: candle(i).ts, view: {}, symbol: 'NIFTY', timeframe: '5m', candle: candle(i, 100 + ((i * 7) % 11)) }, state);
        state = r.state;
        out.push(JSON.stringify(r));
      }
      sb.dispose();
      return out;
    };
    assert.deepEqual(await runOnce(), await runOnce());
  });

  it('TC-RUN-024: compiled code that does not match its hash is refused', async () => {
    const js = strategyJs();
    const sb = new Sandbox();
    await assert.rejects(sb.load(js, sha(js + ' ')), (e) => e instanceof SandboxFatal && e.reason === 'hash');
  });

  it('TC-RUN-025: an exception in a callback is reported and the sandbox keeps running', async () => {
    const { sb } = await loaded(strategyJs({ onCandleClose: "if (event.candle.close === 101) throw new Error('boom'); ctx.state.ok = true;" }));
    const bad = await sb.run({ kind: 'candle', seq: 1, ts: 1, view: {}, symbol: 'NIFTY', timeframe: '5m', candle: candle(1) }, {});
    assert.equal(bad.error, 'boom');
    const good = await sb.run({ kind: 'candle', seq: 2, ts: 2, view: {}, symbol: 'NIFTY', timeframe: '5m', candle: candle(2) }, {});
    assert.equal(good.error, null);
    assert.equal(good.state.ok, true);
    sb.dispose();
  });
});

describe('sandbox: limits', () => {
  it('TC-RUN-002: an endless loop is stopped at the callback limit and the sandbox is ended', async () => {
    const { sb } = await loaded(strategyJs({ onCandleClose: 'while (true) {}' }), { callbackMs: 50 });
    const t = Date.now();
    await assert.rejects(sb.run({ kind: 'candle', seq: 1, ts: 1, view: {}, symbol: 'NIFTY', timeframe: '5m', candle: candle(1) }, {}), (e) => e.reason === 'timeout');
    assert.ok(Date.now() - t < 1000);
    await assert.rejects(sb.run({ kind: 'candle', seq: 2, ts: 1, view: {}, symbol: 'NIFTY', timeframe: '5m', candle: candle(2) }, {}), (e) => e.reason === 'timeout');
  });

  it('TC-RUN-002b: an endless loop at load time is stopped too', async () => {
    const js = strategyJs({ top: 'while (true) {}' });
    const sb = new Sandbox();
    await assert.rejects(sb.load(js, sha(js)), (e) => e.reason === 'timeout');
  });

  it('TC-RUN-003: allocating past the memory limit ends only this sandbox', async () => {
    const { sb } = await loaded(strategyJs({ onCandleClose: "const a = []; for (;;) a.push('x'.repeat(1024) + a.length);" }), { memoryMb: 16, callbackMs: 5000 });
    await assert.rejects(sb.run({ kind: 'candle', seq: 1, ts: 1, view: {}, symbol: 'NIFTY', timeframe: '5m', candle: candle(1) }, {}), (e) => ['memory', 'crash'].includes(e.reason));
    // The host process and other sandboxes are unaffected.
    const other = await loaded(strategyJs({ onCandleClose: 'ctx.state.ok = 1;' }));
    assert.equal((await other.sb.run({ kind: 'candle', seq: 1, ts: 1, view: {}, symbol: 'NIFTY', timeframe: '5m', candle: candle(1) }, {})).state.ok, 1);
    other.sb.dispose();
  });

  it('TC-RUN-003b: unbounded recursion is a normal error, not a crash', async () => {
    const { sb } = await loaded(strategyJs({ top: 'function f(n) { return f(n + 1) + 1; }', onCandleClose: 'f(0);' }));
    const r = await sb.run({ kind: 'candle', seq: 1, ts: 1, view: {}, symbol: 'NIFTY', timeframe: '5m', candle: candle(1) }, {});
    assert.match(r.error, /call stack/i);
    sb.dispose();
  });

  it('TC-RUN-004: state over the limit is refused once with a warning, then ends the sandbox', async () => {
    const { sb } = await loaded(strategyJs({ onCandleClose: "ctx.state.big = 'x'.repeat(20 * 1024);" }), { stateKb: 16 });
    const ev = (seq) => ({ kind: 'candle', seq, ts: 1, view: {}, symbol: 'NIFTY', timeframe: '5m', candle: candle(seq) });
    const first = await sb.run(ev(1), { keep: 1 });
    assert.deepEqual(first.state, { keep: 1 });
    assert.match(first.warnings.join(' '), /over 16 KB/);
    await assert.rejects(sb.run(ev(2), { keep: 1 }), (e) => e.reason === 'state');
  });
});
