import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";

import "../../models/platformSettings.js";
import StrategyVersion from "../../models/strategyVersion.js";
import UserSymbol from "../../models/userSymbol.js";
import { prepareSdkDeployment, resolveParams, resolveSymbolList } from "../sdkDeployment.js";

const PlatformSettings = mongoose.model("PlatformSettings");
const restores = [];
function stub(target, key, value) {
  const original = target[key];
  target[key] = value;
  restores.push(() => { target[key] = original; });
}
afterEach(() => { while (restores.length) restores.pop()(); });
const q = (v) => ({ lean: async () => v, then: (a, b) => Promise.resolve(v).then(a, b) });
const id = () => new mongoose.Types.ObjectId();
const LIMITS = { max_symbols: 5 };
const status400 = (re) => (e) => e.statusCode === 400 && re.test(e.message);

describe("Studio deployment: params", () => {
  const specs = {
    qty: { type: "integer", default: 1, min: 1, max: 10 },
    risk: { type: "number", default: 0.5 },
    on: { type: "boolean", default: true },
    mode: { type: "enum", values: ["fast", "slow"], default: "fast" },
  };

  it("TC-DEP-001: defaults fill in; given values are checked against the version", () => {
    assert.deepEqual(resolveParams(specs, {}), { qty: 1, risk: 0.5, on: true, mode: "fast" });
    assert.deepEqual(resolveParams(specs, { qty: 3, mode: "slow" }), { qty: 3, risk: 0.5, on: true, mode: "slow" });
    assert.throws(() => resolveParams(specs, { qty: 11 }), status400(/at most 10/));
    assert.throws(() => resolveParams(specs, { qty: 1.5 }), status400(/whole number/));
    assert.throws(() => resolveParams(specs, { on: "yes" }), status400(/true or false/));
    assert.throws(() => resolveParams(specs, { mode: "x" }), status400(/one of/));
    assert.throws(() => resolveParams(specs, { extra: 1 }), status400(/Unknown params: extra/));
    assert.throws(() => resolveParams(specs, []), status400(/object/));
  });
});

describe("Studio deployment: symbols", () => {
  const a = String(id());
  const b = String(id());

  it("TC-DEP-002: the first symbol is tradable unless the user chose; counts follow the version and the admin limit", () => {
    assert.deepEqual(resolveSymbolList([{ user_symbol_id: a }, { user_symbol_id: b }], { symbols: { min: 1, max: 3 } }, LIMITS),
      [{ user_symbol_id: a, tradable: true }, { user_symbol_id: b, tradable: false }]);
    assert.deepEqual(resolveSymbolList([{ user_symbol_id: a }, { user_symbol_id: b, tradable: true }], { symbols: { min: 1, max: 3 } }, LIMITS).map((s) => s.tradable), [false, true]);
    assert.throws(() => resolveSymbolList([{ user_symbol_id: a }], { symbols: { min: 2, max: 3 } }, LIMITS), status400(/at least 2/));
    assert.throws(() => resolveSymbolList([{ user_symbol_id: a }, { user_symbol_id: b }], { symbols: { min: 1, max: 5 } }, { max_symbols: 1 }), status400(/at most 1/));
    assert.throws(() => resolveSymbolList([{ user_symbol_id: a }, { user_symbol_id: a }], { symbols: { min: 1, max: 3 } }, LIMITS), status400(/twice/));
    assert.throws(() => resolveSymbolList([], {}, LIMITS), status400(/at least one/));
    assert.throws(() => resolveSymbolList([{ user_symbol_id: "x" }], {}, LIMITS), status400(/user_symbol_id/));
  });
});

describe("Studio deployment: prepare", () => {
  const userId = id();
  const strategy = { _id: id(), kind: "sdk" };
  const versionId = id();
  const s1 = { _id: id(), user_id: userId, symbol: "nifty", instrument_token: "NSE|1", is_active: true };
  const s2 = { _id: id(), user_id: userId, symbol: "BANKNIFTY", instrument_token: "NSE|2", is_active: true };
  const version = { _id: versionId, version: 2, requirements: { timeframes: ["5m", "15m"], ticks: true, symbols: { min: 1, max: 2 }, params: { qty: { type: "integer", default: 1 } } } };

  it("TC-DEP-003: pins the version, resolves the user's symbols and fills the legacy single-symbol fields", async () => {
    let versionFilter;
    stub(StrategyVersion, "findOne", (f) => { versionFilter = f; return q(version); });
    stub(PlatformSettings, "findOne", () => q(null));
    let symbolFilter;
    stub(UserSymbol, "find", (f) => { symbolFilter = f; return q([s2, s1]); });
    const prepared = { strategy_version_id: String(versionId), symbols: [{ user_symbol_id: String(s1._id) }, { user_symbol_id: String(s2._id) }], params: { qty: 4 }, timeframes: ["1m"], data_mode: "tick" };
    await prepareSdkDeployment(userId, strategy, prepared);
    assert.equal(String(versionFilter.strategy_id), String(strategy._id));
    assert.equal(String(symbolFilter.user_id), String(userId));
    assert.deepEqual(prepared.symbols.map((s) => [s.symbol, s.tradable]), [["NIFTY", true], ["BANKNIFTY", false]]);
    assert.deepEqual(prepared.timeframes, ["5m", "15m"]);
    assert.equal(prepared.data_mode, "hybrid");
    assert.deepEqual(prepared.strategy_params, { qty: 4 });
    assert.equal(prepared.params, undefined);
    assert.equal(prepared.symbol, "NIFTY");
    assert.equal(prepared.instrument_token, "NSE|1");
  });

  it("TC-DEP-004: another strategy's version, a missing version or someone else's symbol is refused", async () => {
    stub(PlatformSettings, "findOne", () => q(null));
    stub(StrategyVersion, "findOne", () => q(null));
    await assert.rejects(prepareSdkDeployment(userId, strategy, { strategy_version_id: String(id()), symbols: [] }), status400(/does not belong/));
    await assert.rejects(prepareSdkDeployment(userId, strategy, { symbols: [] }), status400(/strategy_version_id is required/));
    restores.pop()();
    stub(StrategyVersion, "findOne", () => q(version));
    stub(UserSymbol, "find", () => q([s1]));
    await assert.rejects(prepareSdkDeployment(userId, strategy, { strategy_version_id: String(versionId), symbols: [{ user_symbol_id: String(s1._id) }, { user_symbol_id: String(s2._id) }] }), status400(/symbol not found/));
  });
});
