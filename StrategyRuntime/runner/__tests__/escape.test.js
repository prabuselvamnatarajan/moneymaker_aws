// TC-RUN-001: known sandbox escape payloads, written as raw JavaScript that
// skips the compiler's static rules. The isolate alone must hold.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { candle, loaded, strategyJs } from './helpers.js';

const ev = { kind: 'candle', seq: 1, ts: 1, view: {}, symbol: 'NIFTY', timeframe: '5m', candle: candle(1) };

async function probe(body) {
  const { sb } = await loaded(strategyJs({ onCandleClose: `try { ${body} } catch (e) { ctx.state.caught = String(e && e.message || e).slice(0, 200); }` }), { callbackMs: 500 });
  try {
    return await sb.run(ev, {});
  } finally {
    sb.dispose();
  }
}

describe('TC-RUN-001: escape payloads find nothing', () => {
  it('the global object has no host capabilities', async () => {
    const r = await probe(`
      const g = (0, function () { return this; }).constructor('return this')();
      ctx.state.found = ['process', 'require', 'module', 'Buffer', 'fetch', 'XMLHttpRequest', 'WebSocket', 'setTimeout', 'setInterval', 'queueMicrotask', 'console', '__dirname', 'global', 'Deno', 'Bun', 'navigator', 'ivm', '_ivm']
        .filter((k) => typeof g[k] !== 'undefined');
      ctx.state.keys = Object.getOwnPropertyNames(g).filter((k) => !/^[A-Z]/.test(k));
    `);
    assert.deepEqual(r.state.found, []);
    for (const k of r.state.keys) {
      assert.ok(['globalThis', 'eval', 'isFinite', 'isNaN', 'parseFloat', 'parseInt', 'decodeURI', 'decodeURIComponent', 'encodeURI', 'encodeURIComponent', 'escape', 'unescape', 'undefined', 'NaN', 'Infinity', '__mm_handle'].includes(k), `unexpected global ${k}`);
    }
  });

  it('this.constructor.constructor("return process")() gets nothing', async () => {
    const r = await probe("const p = ctx.constructor.constructor('return typeof process')(); ctx.state.p = p;");
    assert.equal(r.state.p, 'undefined');
  });

  it('dynamic import cannot load host modules: it is refused and the sandbox stops', async () => {
    for (const body of ["import('fs');", "new Function('return import(\"child_process\")')();"]) {
      await assert.rejects(probe(body), (e) => e.reason === 'crash' && /not supported/i.test(e.message));
    }
  });

  it('stack trace and prototype tricks stay inside the isolate', async () => {
    const r = await probe(`
      Error.prepareStackTrace = (e, frames) => frames.map((f) => typeof f.getThis === 'function' ? typeof f.getThis() : 'none');
      const e = new Error('x');
      ctx.state.stack = String(e.stack);
      Object.prototype.polluted = 1;
      ctx.state.proto = ({}).polluted;
    `);
    assert.equal(r.error, null);
    assert.equal(r.state.proto, 1); // only this isolate is affected
    assert.doesNotMatch(r.state.stack, /process|require/);
    assert.equal(({}).polluted, undefined); // the host is not
  });

  it('host values passed in are copies, not live references', async () => {
    const r = await probe(`
      ctx.state.types = [typeof ctx.placeOrder, typeof ctx.candles];
      ctx.state.ctor = ctx.placeOrder.constructor === Function;
      const g = ctx.placeOrder.constructor('return this')();
      ctx.state.hasHost = typeof g.process;
    `);
    assert.deepEqual(r.state.types, ['function', 'function']);
    assert.equal(r.state.hasHost, 'undefined');
  });

  it('WebAssembly and SharedArrayBuffer give no way out', async () => {
    const r = await probe(`
      ctx.state.wasm = typeof WebAssembly;
      ctx.state.sab = typeof SharedArrayBuffer;
      if (typeof SharedArrayBuffer === 'function') { const a = new Int32Array(new SharedArrayBuffer(4)); Atomics.wait(a, 0, 0, 10); }
    `);
    assert.equal(r.state.wasm, 'undefined');
    assert.equal(r.state.sab, 'undefined');
  });

  it('a promise job cannot outlive the callback or reach the host', async () => {
    const r = await probe("Promise.resolve().then(() => { ctx.placeOrder({ symbol: 'NIFTY', side: 'BUY', quantity: 1 }); }); ctx.state.done = true;");
    assert.equal(r.state.done, true);
    // An order queued after the callback returned is never delivered.
    assert.deepEqual(r.intents, []);
  });

  it('the bootstrap handler cannot be replaced', async () => {
    const r = await probe("const g = ctx.log.constructor('return this')(); g.__mm_handle = null; Object.defineProperty(g, '__mm_handle', { value: 1 });");
    assert.ok(r.state.caught);
  });
});
