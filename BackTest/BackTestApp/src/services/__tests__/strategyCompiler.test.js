import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import ts from "typescript";
import { createCompiler } from "../strategyCompiler/compile.js";
import { loadSdk } from "../strategyCompiler/loadSdk.js";
import { CompilerPool } from "../strategyCompiler/index.js";
import { SUPPORTED_TIMEFRAMES } from "../strategyCompiler/requirements.js";

const LIMITS = { max_source_kb: 64, max_timeframes: 4, max_symbols: 5, max_warmup_candles: 500 };
let sdk;
let compile;
let defaults;

before(async () => {
  sdk = await loadSdk();
  compile = createCompiler(ts, sdk);
  defaults = sdk.template.defaultRegions();
});

const run = (patch, limits = LIMITS) => compile({ regions: { ...defaults, ...patch }, limits });
const rules = (r) => r.errors.map((e) => e.rule);
const rejects = (patch, rule, region) => {
  const r = run(patch);
  assert.equal(r.ok, false, `expected rejection for ${JSON.stringify(patch)}`);
  assert.ok(rules(r).includes(rule), `expected rule ${rule}, got ${JSON.stringify(r.errors)}`);
  if (region) assert.ok(r.errors.some((e) => e.region === region && e.rule === rule));
  assert.equal(r.compiled_js, undefined);
  return r;
};

describe("strategy compiler: imports and dangerous names", () => {
  it("TC-VAL-001: other imports, require and import() are rejected with line and rule", () => {
    const r = rejects({ helpers: "const a = 1;\nimport fs from 'fs';" }, "no-import", "helpers");
    const e = r.errors.find((x) => x.rule === "no-import");
    assert.equal(e.line, 2);
    assert.ok(e.sourceLine > 2);
    assert.match(e.message, /Only @moneymaker\/strategy-sdk/);
    rejects({ helpers: "import x from 'lodash';" }, "no-import");
    rejects({ helpers: "import { defineStrategy } from '@moneymaker/strategy-sdk';" }, "no-import");
    rejects({ onTick: "    const m = require('x');" }, "banned-name", "onTick");
    rejects({ onTick: "    import('x');" }, "no-import", "onTick");
    rejects({ helpers: "export const leak = 1;" }, "no-export");
  });

  it("TC-VAL-002: eval, Function, globalThis, process, Reflect, Proxy, WebAssembly are rejected", () => {
    for (const code of [
      "eval('1');",
      "new Function('return 1')();",
      "globalThis.x = 1;",
      "process.exit(1);",
      "Reflect.ownKeys({});",
      "new Proxy({}, {});",
      "WebAssembly.compile;",
      "setTimeout(() => {}, 1);",
      "fetch('http://x');",
      "Atomics.wait;",
    ]) {
      rejects({ onInit: `    ${code}` }, "banned-name", "onInit");
    }
  });

  it("TC-VAL-003: obfuscated prototype access is rejected where it can be known statically", () => {
    rejects({ onInit: "    const f = (ctx as any).constructor.constructor('return process')();" }, "banned-name");
    rejects({ onInit: "    const k = (ctx as any)['constr' + 'uctor'];" }, "banned-name");
    rejects({ onInit: "    const k = (ctx as any)[`proto${'type'}`];" }, "banned-name");
    rejects({ onInit: "    const o = { '__proto__': null };" }, "banned-name");
    rejects({ onInit: "    const o = { ['__proto__']: null };" }, "banned-name");
    // Unicode escapes decode to the real name.
    rejects({ onInit: "    \\u0065val('1');" }, "banned-name");
    rejects({ onInit: "    (ctx as any).\\u0063onstructor;" }, "banned-name");
    rejects({ helpers: "const __mm_handle = 1;" }, "banned-name");
    // A dynamic key cannot be known here; the sandbox contains it (TC-RUN-001).
    const r = run({ onInit: "    const key = String(ctx.now);\n    const v = (ctx.state as any)[key];" });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
  });

  it("TC-VAL-003b: clocks, randomness and async are rejected so backtests repeat", () => {
    rejects({ onInit: "    const t = Date.now();" }, "nondeterministic");
    rejects({ onInit: "    const t = new Date();" }, "nondeterministic");
    rejects({ onInit: "    const r = Math.random();" }, "nondeterministic");
    rejects({ helpers: "async function f() { return 1; }" }, "no-async");
    rejects({ helpers: "function* g() { yield 1; }" }, "no-async");
    rejects({ onInit: "    debugger;" }, "banned-syntax");
    const ok = run({ onInit: "    const d = new Date(ctx.now);\n    ctx.log(String(d.getUTCHours()));" });
    assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  });

  it("TC-VAL-003c: a region cannot break out of its block", () => {
    rejects({ onInit: "    }\n  function evil() { ctx.log('x');" }, "region-escape", "onInit");
    // Escapes that are not valid on their own are caught as syntax errors.
    rejects({ onInit: "  },\n  extra() {" }, "syntax", "onInit");
    rejects({ requirements: "    timeframes: ['5m'] }; const evil = { a: 1," }, "region-escape", "requirements");
    // An unterminated comment would swallow the locked text after it.
    rejects({ onTick: "    /* open" }, "syntax", "onTick");
    rejects({ onTick: "    const s = `open" }, "syntax", "onTick");
  });
});

describe("strategy compiler: hooks and requirements", () => {
  it("TC-VAL-004: wrong hook usage, missing or non-literal requirements are rejected with a hint", () => {
    const wrongReturn = rejects({ onTick: "    return 5;" }, "type", "onTick");
    assert.ok(wrongReturn.errors[0].message.length > 0);
    rejects({ onCandleClose: "    const n: number = event.symbol;" }, "type", "onCandleClose");
    rejects({ onOrderUpdate: "    ctx.placeOrder({ symbol: 'X', side: 'SHORT', quantity: 1 });" }, "type");
    const missing = rejects({ requirements: "    ticks: true," }, "requirements", "requirements");
    assert.match(missing.errors.map((e) => e.message).join(" "), /at least one timeframe/);
    const nonLiteral = rejects({ requirements: "    timeframes: ['5m'].concat(['15m'])," }, "requirements");
    assert.ok(nonLiteral.errors[0].hint);
    rejects({ requirements: "    ...{ timeframes: ['5m'] }," }, "requirements");
    rejects({ requirements: "    timeframes: ['5m'],\n    [String('x')]: 1," }, "requirements");
    rejects({ requirements: "    timeframes: ['5m'],\n    mystery: 1," }, "requirements");
    const undef = rejects({ onInit: "    unknownThing();" }, "type");
    assert.match(undef.errors[0].hint, /Only JavaScript built-ins/);
  });

  it("TC-VAL-005: oversized source is rejected before parsing", () => {
    const big = "// " + "x".repeat(70 * 1024);
    const r = rejects({ helpers: big }, "size");
    assert.match(r.errors[0].message, /limit is 64 KB/);
    const small = run({ helpers: "// " + "x".repeat(9 * 1024) }, { ...LIMITS, max_source_kb: 8 });
    assert.ok(rules(small).includes("size"));
  });

  it("TC-VAL-006: requirements over the platform limits are rejected", () => {
    rejects({ requirements: "    timeframes: ['1m', '3m', '5m', '15m', '30m']," }, "requirements");
    rejects({ requirements: "    timeframes: ['2m']," }, "requirements");
    rejects({ requirements: "    timeframes: ['5m', '5m']," }, "requirements");
    rejects({ requirements: "    timeframes: ['5m'],\n    symbols: { min: 1, max: 6 }," }, "requirements");
    rejects({ requirements: "    timeframes: ['5m'],\n    symbols: { min: 3, max: 2 }," }, "requirements");
    rejects({ requirements: "    timeframes: ['5m'],\n    warmup: { '5m': 501 }," }, "requirements");
    rejects({ requirements: "    timeframes: ['5m'],\n    warmup: { '15m': 10 }," }, "requirements");
    rejects({ requirements: "    timeframes: ['5m'],\n    params: { q: { type: 'integer', default: 0, min: 1 } }," }, "requirements");
    rejects({ requirements: "    timeframes: ['5m'],\n    params: { q: { type: 'enum', values: ['a'], default: 'b' } }," }, "requirements");
    // Admin-raised limits are honoured.
    const raised = run({ requirements: "    timeframes: ['1m', '3m', '5m', '15m', '30m']," }, { ...LIMITS, max_timeframes: 5 });
    assert.equal(raised.ok, true, JSON.stringify(raised.errors));
  });

  it("TC-VAL-007: valid strategies compile and requirements are extracted exactly", () => {
    const r = run({});
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.deepEqual(r.requirements, {
      timeframes: ["5m"],
      warmup: { "5m": 50 },
      ticks: false,
      symbols: { min: 1, max: 1 },
      params: {
        quantity: { type: "integer", default: 1, min: 1, max: 50, label: "Quantity" },
        lookback: { type: "integer", default: 20, min: 2, max: 200, label: "Breakout lookback" },
      },
    });
    assert.match(r.source_hash, /^[0-9a-f]{64}$/);
    assert.match(r.compiled_hash, /^[0-9a-f]{64}$/);
    assert.match(r.compiled_js, /from '@moneymaker\/strategy-sdk'/);
    assert.doesNotMatch(r.compiled_js, /: Candle|import type/);
    assert.equal(r.sdk_version, sdk.sdkVersion);

    const multi = run({
      helpers: "type Trend = 'up' | 'down';\nclass Tracker { last = 0; constructor(public tf: string) {} }\nconst LIMIT = 3;",
      requirements: "    timeframes: ['5m', '15m', '1h'],\n    warmup: { '15m': 200 },\n    ticks: true,\n    symbols: { min: 2, max: 5 },\n    params: { mode: { type: 'enum', values: ['fast', 'slow'], default: 'fast' }, risk: { type: 'number', default: 0.5 }, on: { type: 'boolean', default: true } },",
      onCandleClose: "    const ema = indicators.ema(indicators.closes(ctx.candles(event.symbol, event.timeframe, 50)), 20);\n    const t: Trend = ema[ema.length - 1] > event.candle.close ? 'down' : 'up';\n    ctx.state.trend = t;\n    const tr = new Tracker(event.timeframe);\n    if (t === 'up' && !ctx.position(event.symbol)) ctx.placeOrder({ symbol: event.symbol, side: 'BUY', quantity: LIMIT });",
      onTick: "    if (tick.ltp < 0) ctx.exitPosition(tick.symbol);",
    });
    assert.equal(multi.ok, true, JSON.stringify(multi.errors));
    assert.deepEqual(multi.requirements.timeframes, ["5m", "15m", "1h"]);
    assert.deepEqual(multi.requirements.warmup, { "5m": 0, "15m": 200, "1h": 0 });
    assert.equal(multi.requirements.ticks, true);
    assert.deepEqual(multi.requirements.symbols, { min: 2, max: 5 });
    assert.deepEqual(multi.requirements.params.mode, { type: "enum", values: ["fast", "slow"], default: "fast" });
  });

  it("TC-VAL-008: the same regions always give the same hashes", () => {
    const a = run({});
    const b = run({});
    assert.equal(a.source_hash, b.source_hash);
    assert.equal(a.compiled_hash, b.compiled_hash);
    const c = run({ onInit: "    ctx.log('other');" });
    assert.notEqual(a.source_hash, c.source_hash);
  });

  it("TC-VAL-009: supported timeframes match the SDK's Timeframe type", () => {
    const union = sdk.sdkDts.match(/export type Timeframe = ([^;]+);/)[1];
    const listed = [...union.matchAll(/'([^']+)'/g)].map((m) => m[1]);
    assert.deepEqual(listed, [...SUPPORTED_TIMEFRAMES]);
  });

  it("TC-VAL-010: bad region shapes are refused without compiling", () => {
    assert.equal(compile({ regions: { nope: "" }, limits: LIMITS }).errors[0].rule, "regions");
    assert.equal(compile({ regions: null, limits: LIMITS }).errors[0].rule, "regions");
    assert.equal(compile({ regions: { onInit: 1 }, limits: LIMITS }).errors[0].rule, "regions");
  });
});

describe("compiler pool", () => {
  let pool;
  after(async () => { await pool?.close(); });

  it("TC-VAL-011: a compile over the time limit is stopped and the pool recovers", async () => {
    pool = new CompilerPool({ size: 1, timeoutMs: 1 });
    const slow = await pool.compile({ regions: defaults, limits: LIMITS });
    assert.equal(slow.ok, false);
    assert.equal(slow.errors[0].rule, "timeout");
    pool.timeoutMs = 10000;
    const ok = await pool.compile({ regions: defaults, limits: LIMITS });
    assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  });

  it("TC-VAL-005b: input that overflows the parser fails cleanly and the worker keeps serving", async () => {
    const deep = await pool.compile({ regions: { ...defaults, onInit: "    const x = " + "[".repeat(30000) + "]".repeat(30000) + ";" }, limits: LIMITS });
    assert.equal(deep.ok, false);
    assert.ok(["internal", "syntax", "timeout"].includes(deep.errors[0].rule));
    const ok = await pool.compile({ regions: defaults, limits: LIMITS });
    assert.equal(ok.ok, true);
  });

  it("TC-VAL-012: the queue is bounded and reports busy instead of growing", async () => {
    const small = new CompilerPool({ size: 1, maxQueue: 1, timeoutMs: 10000 });
    try {
      const first = small.compile({ regions: defaults, limits: LIMITS });
      const second = await small.compile({ regions: defaults, limits: LIMITS });
      assert.equal(second.busy, true);
      assert.equal((await first).ok, true);
    } finally {
      await small.close();
    }
  });
});
