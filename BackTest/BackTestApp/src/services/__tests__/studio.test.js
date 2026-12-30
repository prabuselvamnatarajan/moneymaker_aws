import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";

import Deployment from "../../models/deployment.js";
import Strategy from "../../models/strategy.js";
import StrategyVersion from "../../models/strategyVersion.js";
import User from "../../models/user.js";
import { exploreStrategies, getRuntime, versionStats } from "../studio.js";

const restores = [];
function stub(target, key, value) {
  const original = target[key];
  target[key] = value;
  restores.push(() => { target[key] = original; });
}
afterEach(() => { while (restores.length) restores.pop()(); });
const q = (v) => ({ lean: async () => v, sort() { return this; }, limit() { return this; }, then: (a, b) => Promise.resolve(v).then(a, b) });
const id = () => new mongoose.Types.ObjectId();

describe("Strategy Studio read models", () => {
  const owner = id();
  const viewer = id();

  it("TC-STUDIO-001: version stats say whether a completed backtest exists, and count running deployments", async () => {
    const s = { _id: id(), user_id: owner, visibility: "PUBLIC", deleted_at: null };
    const v1 = id(); const v2 = id();
    stub(Strategy, "findById", () => q(s));
    stub(StrategyVersion, "find", () => q([{ _id: v1, version: 1 }, { _id: v2, version: 2 }]));
    stub(Deployment, "aggregate", async () => [{ _id: v1, active: 3, owner_backtests: 1, my_backtests: 0 }]);
    const out = await versionStats(viewer, String(s._id));
    assert.deepEqual(out.map((v) => [v.version, v.has_completed_backtest, v.active_deployments]), [[1, true, 3], [2, false, 0]]);
  });

  it("TC-STUDIO-002: a PRIVATE strategy of someone else has no stats", async () => {
    stub(Strategy, "findById", () => q({ _id: id(), user_id: owner, visibility: "PRIVATE", deleted_at: null }));
    await assert.rejects(versionStats(viewer, String(id())), (e) => e.statusCode === 404);
  });

  it("TC-STUDIO-003: Explore lists published PUBLIC Studio strategies with the author's name, never their source", async () => {
    const published = { _id: id(), user_id: owner, visibility: "PUBLIC", share_source: false, kind: "sdk", latest_version: 2, strategy_name: "Breakout", deleted_at: null };
    const draftOnly = { ...published, _id: id(), latest_version: 0 };
    let filter;
    stub(Strategy, "find", (f) => { filter = f; return q([published, draftOnly]); });
    stub(User, "find", () => q([{ _id: owner, name: "Asha" }]));
    stub(StrategyVersion, "findOne", () => q({ _id: id(), version: 2, requirements: { timeframes: ["5m"] }, release_note: "n" }));
    stub(Deployment, "countDocuments", async () => 4);
    stub(Deployment, "findOne", () => q(null));
    const out = await exploreStrategies(viewer, { search: "break(" });
    assert.equal(filter.visibility, "PUBLIC");
    assert.equal(filter.kind, "sdk");
    assert.ok(filter.$or[0].strategy_name.test("break("), "search text is escaped");
    assert.equal(out.length, 1, "a strategy with no published version is not listed");
    assert.equal(out[0].author_name, "Asha");
    assert.equal(out[0].active_deployments, 4);
    assert.equal(out[0].is_owner, false);
    assert.equal(out[0].owner_backtest, null);
  });

  it("TC-STUDIO-004: the runtime panel is owner-only and returns the gateway's log lines", async () => {
    const dep = { _id: id(), user_id: owner, strategy_version_id: id(), current_status: "FAILED", failure_reason: "memory", symbols: [{ symbol: "NIFTY", tradable: true }] };
    let filter;
    stub(Deployment, "findOne", (f) => { filter = f; return q(dep); });
    stub(StrategyVersion, "findOne", () => q({ version: 3 }));
    const out = await getRuntime(owner, String(dep._id), { readLogs: async (key) => { assert.equal(key, `gw:logs:${dep._id}`); return ['{"level":"error","message":"Stopped"}', "not json"]; } });
    assert.equal(String(filter.user_id), String(owner));
    assert.equal(out.status, "FAILED");
    assert.equal(out.failure_reason, "memory");
    assert.equal(out.version, 3);
    assert.deepEqual(out.logs, [{ level: "error", message: "Stopped" }]);
    restores.shift()();
    stub(Deployment, "findOne", () => q(null));
    assert.equal(await getRuntime(viewer, String(dep._id)), null);
  });
});
