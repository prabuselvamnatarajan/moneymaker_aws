// Phase 5: BackTestApp keeps the SDK ports of the built-in strategies
// published as PUBLIC, source-shared strategies of the platform admin.
import { describe, it, afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";

import Strategy from "../../models/strategy.js";
import "../../models/auditEvent.js";
import "../../models/platformSettings.js";
import StrategyDraft from "../../models/strategyDraft.js";
import StrategyVersion from "../../models/strategyVersion.js";
import { resetRateLimitsForTests, setCompilerForTests } from "../strategyCode.js";
import { ensureBuiltinSdkStrategies } from "../builtinSdkStrategies.js";

const AuditEvent = mongoose.model("AuditEvent");
const PlatformSettings = mongoose.model("PlatformSettings");
const restores = [];
function stub(target, key, value) {
  const original = target[key];
  target[key] = value;
  restores.push(() => { target[key] = original; });
}
function q(value) {
  const query = { lean: () => query, sort: () => query, then: (ok, bad) => Promise.resolve(value).then(ok, bad) };
  return query;
}
const okResult = { ok: true, errors: [], requirements: { timeframes: ["5m"] }, source_hash: "a".repeat(64), compiled_js: "export default 1;", compiled_hash: "b".repeat(64), sdk_version: "1.0.0", template_version: 1 };
const owner = { _id: new mongoose.Types.ObjectId() };
const regions = { helpers: "", requirements: "    timeframes: ['5m'],", onInit: "", onCandleClose: "", onTick: "", onOrderUpdate: "" };
const builtins = { msb: { name: "MSB (market structure break)", description: "d", regions } };

let compiles;
beforeEach(() => {
  compiles = 0;
  resetRateLimitsForTests();
  stub(PlatformSettings, "findOne", () => q(null));
  stub(AuditEvent, "create", async (doc) => doc);
  setCompilerForTests(async () => { compiles += 1; return okResult; });
});
afterEach(() => {
  while (restores.length) restores.pop()();
  setCompilerForTests(null);
});

/** An in-memory strategy record that the publish path can bump. */
function world(existing) {
  const state = { strategy: existing, versions: [], drafts: existing ? [{ strategy_id: existing._id, regions: {} }] : [] };
  stub(Strategy, "findOne", async (f) => (f.builtin_key === "msb" ? state.strategy : null));
  stub(Strategy, "create", async (doc) => (state.strategy = { _id: new mongoose.Types.ObjectId(), deleted_at: null, latest_version: 0, ...doc }));
  stub(Strategy, "findById", async () => state.strategy);
  stub(Strategy, "findOneAndUpdate", async () => {
    state.strategy = { ...state.strategy, latest_version: state.strategy.latest_version + 1 };
    return state.strategy;
  });
  stub(StrategyDraft, "create", async (doc) => { state.drafts.push(doc); return doc; });
  stub(StrategyDraft, "findOne", () => q(state.drafts[0] || null));
  stub(StrategyDraft, "updateOne", async (f, u) => { state.drafts[0] = { ...state.drafts[0], ...u.$set }; });
  stub(StrategyVersion, "findOne", () => q(state.versions.find((v) => v.version === state.strategy?.latest_version) || null));
  stub(StrategyVersion, "create", async (doc) => { state.versions.push(doc); return { toObject: () => doc }; });
  return state;
}

describe("built-in Studio strategies are kept published", () => {
  it("TC-PORT-008: the first run creates a PUBLIC, source-shared strategy of the admin and publishes v1", async () => {
    const state = world(null);
    const out = await ensureBuiltinSdkStrategies({ builtins, owner });
    assert.deepEqual(out.results, [{ key: "msb", action: "created", version: 1 }]);
    assert.equal(state.strategy.visibility, "PUBLIC");
    assert.equal(state.strategy.share_source, true);
    assert.equal(state.strategy.kind, "sdk");
    assert.equal(String(state.strategy.user_id), String(owner._id));
    assert.equal(state.versions.length, 1);
    assert.deepEqual(state.versions[0].regions, regions);
  });

  it("TC-PORT-009: unchanged code publishes nothing; changed code publishes the next version", async () => {
    const state = world(null);
    await ensureBuiltinSdkStrategies({ builtins, owner });
    const again = await ensureBuiltinSdkStrategies({ builtins, owner });
    assert.deepEqual(again.results, [{ key: "msb", action: "unchanged", version: 1 }]);
    assert.equal(compiles, 1);

    const changed = { msb: { ...builtins.msb, regions: { ...regions, onInit: "    ctx.log('v2');" } } };
    const next = await ensureBuiltinSdkStrategies({ builtins: changed, owner });
    assert.deepEqual(next.results, [{ key: "msb", action: "published", version: 2 }]);
    assert.equal(state.versions[0].regions.onInit, "", "v1 is never changed");
  });

  it("TC-PORT-010: with no admin user yet nothing is created; a deleted built-in is left deleted", async () => {
    stub(Strategy, "create", async () => { throw new Error("must not create"); });
    const Role = (await import("../../iam/models/role.js")).default;
    stub(Role, "findOne", () => q(null));
    assert.deepEqual(await ensureBuiltinSdkStrategies({ builtins }), { skipped: "no active admin user yet", results: [] });

    restores.pop()(); restores.pop()();
    world({ _id: new mongoose.Types.ObjectId(), user_id: owner._id, kind: "sdk", deleted_at: new Date(), latest_version: 3 });
    const out = await ensureBuiltinSdkStrategies({ builtins, owner });
    assert.deepEqual(out.results, [{ key: "msb", action: "deleted", version: 3 }]);
    assert.equal(compiles, 0);
  });
});
