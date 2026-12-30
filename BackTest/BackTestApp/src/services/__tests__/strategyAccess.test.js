import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";

import "../../models/strategy.js";
import "../../models/deployment.js";
import "../../models/auditEvent.js";
import "../../models/platformSettings.js";

import {
  canDeploy,
  canEdit,
  canReadSource,
  canView,
  listFilter,
  normaliseVisibility,
  presentStrategy,
} from "../../utils/strategyAccess.js";
import {
  createStrategy,
  deleteStrategy,
  getAllStrategies,
  getStrategyById,
  updateStrategy,
} from "../strategy.js";
import { defaultLimits, getLimits, updateLimits, validateLimitsPatch } from "../platformSettings.js";

const Strategy = mongoose.model("Strategy");
const Deployment = mongoose.model("Deployment");
const AuditEvent = mongoose.model("AuditEvent");
const PlatformSettings = mongoose.model("PlatformSettings");

const restores = [];
function stub(target, key, value) {
  const original = target[key];
  target[key] = value;
  restores.push(() => { target[key] = original; });
}
afterEach(() => { while (restores.length) restores.pop()(); });

const ownerId = new mongoose.Types.ObjectId();
const otherId = new mongoose.Types.ObjectId();
const strat = (over = {}) => ({
  _id: new mongoose.Types.ObjectId(),
  user_id: ownerId,
  strategy_name: "Breakout",
  visibility: "PRIVATE",
  share_source: false,
  deleted_at: null,
  regions: { body: "secret code" },
  ...over,
});
const audits = () => {
  const events = [];
  stub(AuditEvent, "create", async (e) => { events.push(e); return e; });
  return events;
};

describe("strategy access rules", () => {
  it("TC-SACC-001: another user can't view, edit, deploy or read a PRIVATE strategy", () => {
    const s = strat();
    assert.equal(canView(s, otherId), false);
    assert.equal(canEdit(s, otherId), false);
    assert.equal(canDeploy(s, otherId), false);
    assert.equal(canReadSource(s, otherId), false);
    assert.equal(canView(s, ownerId), true);
    assert.equal(canDeploy(s, ownerId), true);
  });

  it("TC-SACC-002: anyone can view and deploy a PUBLIC strategy, but only the owner edits it", () => {
    const s = strat({ visibility: "PUBLIC" });
    assert.equal(canView(s, otherId), true);
    assert.equal(canDeploy(s, otherId), true);
    assert.equal(canEdit(s, otherId), false);
  });

  it("TC-SACC-003: PUBLIC source is readable by others only with share_source on", () => {
    assert.equal(canReadSource(strat({ visibility: "PUBLIC" }), otherId), false);
    assert.equal(canReadSource(strat({ visibility: "PUBLIC", share_source: true }), otherId), true);
    const shown = presentStrategy(strat({ visibility: "PUBLIC" }), otherId);
    assert.equal(shown.regions, undefined);
    assert.equal(shown.can_read_source, false);
    assert.deepEqual(presentStrategy(strat(), ownerId).regions, { body: "secret code" });
  });

  it("TC-SACC-004: an admin sees PRIVATE metadata but never its source", () => {
    const s = strat();
    assert.equal(canView(s, otherId, { isAdmin: true }), true);
    assert.equal(canReadSource(s, otherId), false);
    assert.equal(presentStrategy(s, otherId).regions, undefined);
  });

  it("TC-SACC-006: a deleted strategy takes no new deployments, from anyone", () => {
    const s = strat({ visibility: "PUBLIC", deleted_at: new Date() });
    assert.equal(canDeploy(s, otherId), false);
    assert.equal(canDeploy(s, ownerId), false);
    assert.equal(canView(s, otherId), false);
  });

  it("TC-SACC-011: list filters per scope", () => {
    assert.deepEqual(listFilter("mine", ownerId), { deleted_at: null, user_id: ownerId });
    assert.deepEqual(listFilter("explore", ownerId), { deleted_at: null, visibility: "PUBLIC" });
    assert.deepEqual(listFilter("all", ownerId), { deleted_at: null, $or: [{ user_id: ownerId }, { visibility: "PUBLIC" }] });
    assert.deepEqual(listFilter("all", ownerId, { isAdmin: true }), { deleted_at: null });
    assert.deepEqual(listFilter("anything-else", ownerId), { deleted_at: null, user_id: ownerId });
  });

  it("TC-SACC-012: visibility input is validated; SHARED is not settable yet", () => {
    assert.deepEqual(normaliseVisibility({}), { visibility: "PRIVATE", share_source: false });
    assert.deepEqual(normaliseVisibility({ visibility: "PRIVATE", share_source: true }), { visibility: "PRIVATE", share_source: false });
    assert.deepEqual(normaliseVisibility({ visibility: "PUBLIC", share_source: true }), { visibility: "PUBLIC", share_source: true });
    assert.throws(() => normaliseVisibility({ visibility: "SHARED" }), (e) => e.statusCode === 400);
    assert.throws(() => normaliseVisibility({ share_source: "yes" }), (e) => e.statusCode === 400);
  });
});

describe("strategy service enforces access", () => {
  it("TC-SACC-013: create stores visibility, ignores runtime_key and deleted_at, and audits", async () => {
    const events = audits();
    let saved;
    stub(Strategy.prototype, "save", async function () { saved = this; return this; });
    const out = await createStrategy(ownerId, {
      strategy_name: "Mine", visibility: "PUBLIC", share_source: true, runtime_key: "msb", deleted_at: new Date(),
    });
    assert.equal(out.visibility, "PUBLIC");
    assert.equal(out.share_source, true);
    assert.notEqual(saved.runtime_key, "msb");
    assert.equal(saved.deleted_at, null);
    assert.equal(events[0].action, "strategy.create");
  });

  it("TC-SACC-001b: getStrategyById hides another user's PRIVATE strategy", async () => {
    const s = strat();
    stub(Strategy, "findById", async () => s);
    assert.equal(await getStrategyById(otherId, s._id.toString()), null);
    assert.equal((await getStrategyById(ownerId, s._id.toString())).strategy_name, "Breakout");
    assert.equal(await getStrategyById(ownerId, "not-an-id"), null);
  });

  it("TC-SACC-009: explore lists PUBLIC strategies without source", async () => {
    let usedFilter;
    stub(Strategy, "find", (f) => {
      usedFilter = f;
      return { sort: () => ({ skip: () => ({ limit: () => ({ lean: async () => [strat({ visibility: "PUBLIC" })] }) }) }) };
    });
    stub(Strategy, "countDocuments", async () => 1);
    const out = await getAllStrategies(otherId, { scope: "explore" });
    assert.equal(usedFilter.visibility, "PUBLIC");
    assert.equal(usedFilter.deleted_at, null);
    assert.equal(out.items[0].regions, undefined);
  });

  it("TC-SACC-014: only the owner changes visibility; an admin's visibility change is ignored", async () => {
    const events = audits();
    const s = strat();
    stub(Strategy, "findById", async () => s);
    let applied;
    stub(Strategy, "findOneAndUpdate", async (q, u) => { applied = u; return { ...s, ...u }; });
    await assert.rejects(updateStrategy(otherId, s._id.toString(), { visibility: "PUBLIC" }, true), (e) => e.statusCode === 400);
    assert.equal(await updateStrategy(otherId, s._id.toString(), { visibility: "PUBLIC" }, false), null);
    const out = await updateStrategy(ownerId, s._id.toString(), { visibility: "PUBLIC", share_source: true });
    assert.deepEqual({ v: applied.visibility, s: applied.share_source }, { v: "PUBLIC", s: true });
    assert.equal(out.visibility, "PUBLIC");
    assert.equal(events.at(-1).action, "strategy.visibility");
  });

  it("TC-SACC-005: making a strategy PRIVATE also turns off share_source", async () => {
    audits();
    const s = strat({ visibility: "PUBLIC", share_source: true });
    stub(Strategy, "findById", async () => s);
    let applied;
    stub(Strategy, "findOneAndUpdate", async (q, u) => { applied = u; return { ...s, ...u }; });
    await updateStrategy(ownerId, s._id.toString(), { visibility: "PRIVATE" });
    assert.deepEqual({ v: applied.visibility, s: applied.share_source }, { v: "PRIVATE", s: false });
  });

  it("TC-SACC-006b: deleting a strategy another user runs soft-deletes it and keeps their deployment", async () => {
    const events = audits();
    const s = strat({ visibility: "PUBLIC" });
    let saved = false;
    s.save = async () => { saved = true; };
    stub(Strategy, "findOne", async () => s);
    let countQuery;
    stub(Deployment, "countDocuments", async (q) => { countQuery = q; return 1; });
    let deletedDeployments = false;
    stub(Deployment, "deleteMany", async () => { deletedDeployments = true; });
    const out = await deleteStrategy(ownerId, s._id.toString());
    assert.ok(out.deleted_at instanceof Date);
    assert.equal(out.visibility, "PRIVATE");
    assert.equal(saved, true);
    assert.equal(deletedDeployments, false);
    assert.deepEqual(countQuery.$or[0], { user_id: { $ne: ownerId } });
    assert.equal(events[0].action, "strategy.soft_delete");
  });
});

describe("platform limits", () => {
  it("TC-SACC-010: defaults match the agreed limits", () => {
    const d = defaultLimits();
    assert.deepEqual(
      { s: d.max_symbols, t: d.max_timeframes, o: d.max_orders_per_day, m: d.memory_mb, c: d.callback_ms },
      { s: 5, t: 4, o: 200, m: 64, c: 50 },
    );
  });

  it("TC-SACC-015: a limits update outside its range, unknown or empty is refused", () => {
    assert.throws(() => validateLimitsPatch({ max_symbols: 0 }), /from 1 to 20/);
    assert.throws(() => validateLimitsPatch({ max_orders_per_second: 50 }), /from 1 to 10/);
    assert.throws(() => validateLimitsPatch({ callback_ms: 12.5 }), /whole number/);
    assert.throws(() => validateLimitsPatch({ run_as_root: 1 }), /not a known limit/);
    assert.throws(() => validateLimitsPatch({}), /no limits given/);
    assert.throws(() => validateLimitsPatch([1]), /must be an object/);
  });

  it("TC-SACC-016: an admin update merges with stored limits and is audited", async () => {
    const events = audits();
    stub(PlatformSettings, "findOne", () => ({ lean: async () => ({ limits: { max_symbols: 3 } }) }));
    let written;
    stub(PlatformSettings, "findOneAndUpdate", async (q, u) => { written = u.$set.limits; });
    assert.equal((await getLimits()).max_symbols, 3);
    const out = await updateLimits(ownerId, { max_orders_per_day: 300 });
    assert.equal(out.max_symbols, 3);
    assert.equal(out.max_orders_per_day, 300);
    assert.equal(written.max_orders_per_day, 300);
    assert.equal(events[0].action, "limits.update");
  });
});

describe("deploying another user's strategy", () => {
  it("TC-SACC-002b: PUBLIC is deployable by others, PRIVATE and deleted are not", async () => {
    await import("../../models/account.js");
    await import("../../models/userSymbol.js");
    await import("../../models/broker.js");
    const { createDeployment } = await import("../deployment.js");
    const Account = mongoose.model("Account");
    const UserSymbol = mongoose.model("UserSymbol");
    stub(UserSymbol, "findOne", async () => null);
    stub(Account, "findOne", () => ({ populate: async () => null }));
    const body = { strategy_id: new mongoose.Types.ObjectId(), account_id: new mongoose.Types.ObjectId(), strategy_mode: "PAPER", symbol: "X", instrument_token: "t" };

    stub(Strategy, "findById", async () => strat({ visibility: "PRIVATE" }));
    await assert.rejects(createDeployment(otherId, body), /Associated strategy not found/);

    restores.pop()();
    stub(Strategy, "findById", async () => strat({ visibility: "PUBLIC", deleted_at: new Date() }));
    await assert.rejects(createDeployment(otherId, body), /Associated strategy not found/);

    restores.pop()();
    stub(Strategy, "findById", async () => strat({ visibility: "PUBLIC" }));
    await assert.rejects(createDeployment(otherId, body), (e) => !/Associated strategy not found/.test(e.message));
  });
});
