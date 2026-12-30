// Phase 5: the built-in MSB and msb_pts strategies, rewritten with the SDK.
// They must pass the same compiler checks as user code, and give the same
// orders as the built-in services on a recorded candle series. The golden
// files were recorded by running the built-in services (with their test
// mocks) over the series: see kafka/services/Strategies/MSB/scripts/record-sdk-golden.mjs.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { createCompiler } from "../strategyCompiler/compile.js";
import { loadSdk } from "../strategyCompiler/loadSdk.js";
import { sdkDir } from "../strategyCompiler/sdkLocation.js";

const LIMITS = { max_source_kb: 64, max_timeframes: 4, max_symbols: 5, max_warmup_candles: 500 };
const golden = (name) => JSON.parse(readFileSync(new URL(`./fixtures/builtin-golden-${name}.json`, import.meta.url), "utf8"));

let compile;
let builtins;
let dir;
const compiled = {};

before(async () => {
  const sdk = await loadSdk();
  compile = createCompiler(ts, sdk);
  ({ BUILTIN_SDK_STRATEGIES: builtins } = await import(pathToFileURL(path.join(sdkDir(), "examples", "index.js")).href));
  dir = mkdtempSync(path.join(tmpdir(), "sdk-builtin-"));
  const sdkUrl = pathToFileURL(path.join(sdkDir(), "index.js")).href;
  for (const key of Object.keys(builtins)) {
    const r = compile({ regions: builtins[key].regions, limits: LIMITS });
    compiled[key] = r;
    if (!r.ok) continue;
    const file = path.join(dir, `${key}.mjs`);
    writeFileSync(file, r.compiled_js.replace("'@moneymaker/strategy-sdk'", JSON.stringify(sdkUrl)));
    compiled[key].strategy = (await import(pathToFileURL(file).href)).default;
  }
});

after(() => rmSync(dir, { recursive: true, force: true }));

/**
 * A small host like the runner and gateway: keeps candles, positions and
 * cash, carries out each event's orders and fills them at `fillPrice`, then
 * reports the fill through onOrderUpdate. `reject` refuses chosen orders.
 */
function host(strategy, { params = {}, symbols = [{ symbol: "NIFTY", tradable: true }], cash = 100000, reject = () => false } = {}) {
  const spec = strategy.requirements.params || {};
  const merged = Object.fromEntries(Object.entries(spec).map(([k, v]) => [k, v.default]));
  Object.assign(merged, params);
  const store = {};
  const positions = {};
  const orders = [];
  let state = {};
  let intents = [];
  let seq = 0;
  let money = cash;
  const ctx = (now) => ({
    now,
    mode: "BACKTEST",
    params: Object.freeze({ ...merged }),
    symbols: Object.freeze(symbols.map((s) => Object.freeze({ ...s }))),
    state,
    candles: (symbol, tf, count = 100) => (store[`${symbol}|${tf}`] || []).slice(-count),
    position: (symbol) => (positions[symbol] ? { symbol, ...positions[symbol] } : null),
    cash: () => money,
    placeOrder(order) {
      if (!symbols.some((s) => s.symbol === order.symbol)) throw new TypeError("not a deployment symbol");
      if (!Number.isInteger(order.quantity) || order.quantity < 1) throw new TypeError("bad quantity");
      const id = `${seq}-${intents.length + 1}`;
      intents.push({ ...order, id });
      return id;
    },
    exitPosition(symbol, tag) {
      const p = positions[symbol];
      return p ? this.placeOrder({ symbol, side: "SELL", quantity: p.quantity, tag }) : null;
    },
    log() {},
  });
  const settle = (now, fillPrice, index) => {
    const queued = intents;
    intents = [];
    for (const o of queued) {
      orders.push({ i: index, side: o.side, quantity: o.quantity, tag: o.tag });
      if (reject(o, index)) {
        call("onOrderUpdate", now, { clientOrderId: o.id, symbol: o.symbol, side: o.side, status: "REJECTED", quantity: o.quantity, filledQuantity: 0, reason: "test" });
        continue;
      }
      if (o.side === "BUY") {
        positions[o.symbol] = { quantity: (positions[o.symbol]?.quantity || 0) + o.quantity, avgPrice: fillPrice };
        money -= o.quantity * fillPrice;
      } else {
        delete positions[o.symbol];
        money += o.quantity * fillPrice;
      }
      call("onOrderUpdate", now, { clientOrderId: o.id, symbol: o.symbol, side: o.side, status: "FILLED", quantity: o.quantity, filledQuantity: o.quantity, avgPrice: fillPrice });
    }
  };
  const call = (hook, now, arg) => {
    const c = ctx(now);
    strategy[hook](c, arg);
    state = JSON.parse(JSON.stringify(c.state));
  };
  return {
    orders,
    positions,
    get state() {
      return state;
    },
    init() {
      seq += 1;
      call("onInit", 0, { candles: () => [] });
      settle(0, 0, -1);
    },
    candle(index, symbol, timeframe, candle) {
      seq += 1;
      (store[`${symbol}|${timeframe}`] ||= []).push(candle);
      call("onCandleClose", candle.ts, { symbol, timeframe, candle });
      settle(candle.ts, candle.close, index);
    },
    tick(index, symbol, ts, ltp) {
      seq += 1;
      call("onTick", ts, { symbol, ts, ltp });
      settle(ts, ltp, index);
    },
  };
}

function replay(key, params, g) {
  const h = host(compiled[key].strategy, { params });
  h.init();
  g.candles.forEach((c, i) => h.candle(i, "NIFTY", "5m", c));
  return h;
}

describe("built-in strategies on the SDK", () => {
  it("TC-PORT-001: both pass the same compiler checks as user code, with no warnings", () => {
    for (const key of ["msb", "msb_pts"]) {
      assert.equal(compiled[key].ok, true, `${key}: ${JSON.stringify(compiled[key].errors)}`);
      assert.deepEqual(compiled[key].requirements.timeframes, ["1m", "5m", "15m", "1h"]);
      assert.equal(compiled[key].requirements.symbols.max, 5);
    }
    assert.equal(compiled.msb.requirements.ticks, false);
    assert.equal(compiled.msb_pts.requirements.ticks, true);
  });

  it("TC-PORT-002: MSB places the same orders as the built-in service on the recorded series", () => {
    const g = golden("msb");
    const h = replay("msb", { timeframe: "5m", sizing: "FIXED", quantity: 1 }, g);
    assert.ok(g.orders.length > 50, "the series should trade often enough to mean something");
    assert.deepEqual(h.orders.map(({ i, side, quantity }) => ({ i, side, quantity })), g.orders);
  });

  it("TC-PORT-003: msb_pts places the same orders as the built-in service, target and stop included", () => {
    const g = golden("msb_pts");
    const h = replay("msb_pts", { timeframe: "5m", sizing: "FIXED", quantity: 1, targetType: "POINTS", targetPts: 15, slPts: 10 }, g);
    assert.deepEqual(h.orders.map(({ i, side, quantity }) => ({ i, side, quantity })), g.orders);
    const tags = new Set(h.orders.map((o) => o.tag));
    assert.ok(tags.has("msb_pts-target") || tags.has("msb_pts-stop"), "the series should hit a target or stop");
  });

  it("TC-PORT-004: candles of other timeframes and non-tradable symbols never trade", () => {
    const g = golden("msb");
    const h = host(compiled.msb.strategy, { params: { timeframe: "15m" }, symbols: [{ symbol: "NIFTY", tradable: true }, { symbol: "BANKNIFTY", tradable: false }] });
    h.init();
    g.candles.forEach((c, i) => {
      h.candle(i, "NIFTY", "5m", c);
      h.candle(i, "BANKNIFTY", "15m", c);
    });
    assert.deepEqual(h.orders, []);
  });

  it("TC-PORT-005: msb_pts exits on a tick that reaches the stop, between candle closes", () => {
    const h = host(compiled.msb_pts.strategy, { params: { timeframe: "5m", slPts: 10, targetPts: 50 } });
    h.init();
    const c = (i, high, low, close) => ({ ts: i * 300000, open: close, high, low, close, volume: 1 });
    h.candle(0, "NIFTY", "5m", c(0, 100, 99, 100));
    h.candle(1, "NIFTY", "5m", c(1, 101, 100, 101)); // break up -> BUY at 101
    assert.deepEqual(h.orders.map((o) => o.side), ["BUY"]);
    h.tick(2, "NIFTY", 1 * 300000 + 1000, 95); // 101 - 10 = 91: no exit yet
    assert.equal(h.orders.length, 1);
    h.tick(3, "NIFTY", 1 * 300000 + 2000, 90.5);
    assert.deepEqual(h.orders.map((o) => [o.side, o.tag]), [["BUY", "msb_pts-entry"], ["SELL", "msb_pts-stop"]]);
    assert.equal(h.positions.NIFTY, undefined);
    h.tick(4, "NIFTY", 1 * 300000 + 3000, 80); // flat: nothing more to do
    assert.equal(h.orders.length, 2);
  });

  it("TC-PORT-006: a rejected BUY leaves the strategy flat and free to buy on the next up break", () => {
    const g = golden("msb");
    const first = g.orders[0].i;
    const h = host(compiled.msb.strategy, { params: { timeframe: "5m" }, reject: (o, i) => i === first });
    h.init();
    g.candles.forEach((c, i) => h.candle(i, "NIFTY", "5m", c));
    assert.equal(h.orders[0].i, first);
    assert.equal(h.orders[0].side, "BUY");
    assert.equal(h.orders[1].side, "BUY", "no SELL without a position; the next order is a fresh BUY");
    assert.deepEqual(h.state.pending, {});
  });

  it("TC-PORT-007: ALL_CASH sizing spends the available cash in whole lots, like the built-in sizing", () => {
    const h = host(compiled.msb.strategy, { params: { timeframe: "5m", sizing: "ALL_CASH", lotSize: 25 }, cash: 100000 });
    h.init();
    const c = (i, high, low, close) => ({ ts: i * 300000, open: close, high, low, close, volume: 1 });
    h.candle(0, "NIFTY", "5m", c(0, 100, 99, 100));
    h.candle(1, "NIFTY", "5m", c(1, 101, 100, 101));
    // floor(100000 / (101 * 25)) * 25 = 39 * 25
    assert.equal(h.orders[0].quantity, 975);
  });
});
