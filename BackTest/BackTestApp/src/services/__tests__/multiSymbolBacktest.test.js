import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";

import "../../models/account.js";
import "../../models/broker.js";
import "../../models/deployment.js";
import "../../models/strategy.js";
import "../../models/userSymbol.js";
import "../../models/position.js";
import "../../models/trade.js";
import "../../models/ledger.js";

import {
  backtestSymbolsOf,
  backtestTriggerUrls,
  finalTickForPosition,
  closeTradeSymbolIds,
  clearFailure,
  createDeployment,
} from "../deployment.js";

const Strategy = mongoose.model("Strategy");
const UserSymbol = mongoose.model("UserSymbol");

const restores = [];
function stub(target, key, value) {
  const original = target[key];
  target[key] = value;
  restores.push(() => { target[key] = original; });
}
afterEach(() => { while (restores.length) restores.pop()(); });

const id = () => new mongoose.Types.ObjectId();
const sdkDeployment = (extra = {}) => ({
  _id: id(),
  symbol: "NIFTY",
  user_symbol_id: "us-nifty",
  instrument_token: "NSE_INDEX|Nifty 50",
  strategy_mode: "BACKTEST",
  backtest_date: "2026-12-30",
  backtest_speed: 0,
  symbols: [
    { symbol: "NIFTY", instrument_token: "NSE_INDEX|Nifty 50", user_symbol_id: "us-nifty", tradable: true },
    { symbol: "TCS", instrument_token: "NSE_EQ|INE467B01029", user_symbol_id: "us-tcs", tradable: true },
  ],
  ...extra,
});

describe("Multi-symbol (Studio) backtests", () => {
  it("TC-DEP-020: a Studio backtest replays every watched symbol with one run id; a built-in one replays its one symbol", () => {
    const dep = sdkDeployment();
    assert.deepEqual(backtestSymbolsOf(dep), ["NIFTY", "TCS"]);
    const urls = backtestTriggerUrls(dep, "r42");
    assert.equal(urls.length, 2);
    for (const [i, sym] of ["NIFTY", "TCS"].entries()) {
      const u = new URL(urls[i]);
      assert.equal(u.searchParams.get("symbolName"), sym);
      assert.equal(u.searchParams.get("run_id"), "r42");
      assert.equal(u.searchParams.get("deployment_id"), String(dep._id));
      assert.equal(u.searchParams.get("date"), "2026-12-30");
    }
    const builtin = { _id: id(), symbol: "NIFTY", strategy_mode: "BACKTEST" };
    assert.deepEqual(backtestSymbolsOf(builtin), ["NIFTY"]);
    assert.equal(backtestTriggerUrls(builtin, "r1").length, 1);
  });

  it("TC-DEP-021: a position is closed at its own symbol's final tick, never another symbol's", () => {
    const dep = sdkDeployment();
    const finalTick = { lastLtp: 3900, lastTickAt: 2000, bySymbol: { NIFTY: { lastLtp: 24100, lastTickAt: 1000 }, TCS: { lastLtp: 3900, lastTickAt: 2000 } } };
    const nifty = finalTickForPosition(dep, { symbol: "NIFTY" }, finalTick);
    assert.equal(nifty.finalLtp, 24100);
    assert.equal(nifty.finalTickAt.getTime(), 1000);
    assert.equal(finalTickForPosition(dep, { symbol: "TCS" }, finalTick).finalLtp, 3900);
    // Without a per-symbol tick, a multi-symbol deployment falls back to the
    // position's own marks rather than borrow the last symbol's price.
    assert.equal(finalTickForPosition(dep, { symbol: "NIFTY" }, { lastLtp: 3900, lastTickAt: 2000 }).finalLtp, null);
    // Single-symbol deployments keep using the one final tick.
    assert.equal(finalTickForPosition({ symbol: "NIFTY" }, { symbol: "NIFTY" }, { lastLtp: 24100 }).finalLtp, 24100);
  });

  it("TC-DEP-022: a force-close trade carries the position's own symbol ids on Studio deployments", () => {
    const pos = { symbol: "TCS", user_symbol_id: "us-tcs", instrument_token: "NSE_EQ|INE467B01029" };
    assert.deepEqual(closeTradeSymbolIds(sdkDeployment(), pos), { user_symbol_id: "us-tcs", instrument_token: "NSE_EQ|INE467B01029" });
    const builtin = { symbol: "NIFTY", user_symbol_id: "us-nifty", instrument_token: "N" };
    assert.deepEqual(closeTradeSymbolIds(builtin, pos), { user_symbol_id: "us-nifty", instrument_token: "N" });
  });
});

describe("Deployment restarts and Studio input checks", () => {
  it("TC-DEP-023: starting again clears the last run's failure details", () => {
    const dep = { failure_reason: "timeout", failure_message: "took too long", failed_at: new Date() };
    clearFailure(dep);
    assert.deepEqual(dep, { failure_reason: null, failure_message: null, failed_at: null });
  });

  it("TC-DEP-024: symbol control on a Studio strategy is refused before anything is looked up", async () => {
    const userId = id();
    const strategy = { _id: id(), kind: "sdk", user_id: userId, visibility: "PRIVATE", deleted_at: null };
    stub(Strategy, "findById", async () => strategy);
    let symbolLookups = 0;
    stub(UserSymbol, "findOne", async () => { symbolLookups += 1; return null; });
    await assert.rejects(
      createDeployment(userId, { strategy_id: String(strategy._id), symbol_control: { enabled: true, underlying_user_symbol_id: String(id()), moneyness: "ATM", option_type: "CE" } }),
      (e) => e.statusCode === 400 && /symbol_control is not supported/.test(e.message),
    );
    assert.equal(symbolLookups, 0);
  });
});
