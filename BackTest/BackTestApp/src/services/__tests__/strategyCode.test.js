import { describe, it, afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";

import "../../models/strategy.js";
import "../../models/auditEvent.js";
import "../../models/platformSettings.js";
import StrategyDraft from "../../models/strategyDraft.js";
import StrategyVersion from "../../models/strategyVersion.js";
import {
  getDraft,
  getTemplate,
  getVersionSource,
  listVersions,
  publish,
  resetRateLimitsForTests,
  saveDraft,
  setCompilerForTests,
  takeCompileToken,
  validate,
} from "../strategyCode.js";

const Strategy = mongoose.model("Strategy");
const AuditEvent = mongoose.model("AuditEvent");
const PlatformSettings = mongoose.model("PlatformSettings");

const ownerId = new mongoose.Types.ObjectId();
const otherId = new mongoose.Types.ObjectId();
const sid = new mongoose.Types.ObjectId();

const restores = [];
function stub(target, key, value) {
  const original = target[key];
  target[key] = value;
  restores.push(() => { target[key] = original; });
}
// A stand-in for a mongoose query: awaitable, with lean() and sort().
function q(value) {
  const query = {
    lean: () => query,
    sort: () => query,
    then: (ok, bad) => Promise.resolve(typeof value === "function" ? value() : value).then(ok, bad),
  };
  return query;
}
const strat = (over = {}) => ({ _id: sid, user_id: ownerId, kind: "sdk", visibility: "PRIVATE", share_source: false, deleted_at: null, latest_version: 0, ...over });
const okResult = { ok: true, errors: [], requirements: { timeframes: ["5m"] }, source_hash: "a".repeat(64), compiled_js: "export default 1;", compiled_hash: "b".repeat(64), sdk_version: "1.0.0", template_version: 1 };

let audits;
beforeEach(() => {
  audits = [];
  resetRateLimitsForTests();
  stub(PlatformSettings, "findOne", () => q(null));
  stub(AuditEvent, "create", async (doc) => { audits.push(doc); return doc; });
  setCompilerForTests(async () => okResult);
});
afterEach(() => {
  while (restores.length) restores.pop()();
  setCompilerForTests(null);
});

const status = (code) => (err) => { assert.equal(err.statusCode, code, err.message); return true; };

describe("strategy code: only the owner works on code", () => {
  it("TC-CODE-001: another user, an admin or a deleted strategy gets 404 on draft, save, validate and publish", async () => {
    stub(Strategy, "findById", async () => strat());
    stub(StrategyDraft, "findOne", () => q({ regions: {} }));
    for (const call of [
      () => getDraft(otherId, sid),
      () => saveDraft(otherId, sid, { regions: {} }),
      () => validate(otherId, sid, {}),
      () => publish(otherId, sid, {}),
    ]) await assert.rejects(call(), status(404));

    restores.pop()(); restores.pop()();
    stub(Strategy, "findById", async () => strat({ deleted_at: new Date() }));
    await assert.rejects(getDraft(ownerId, sid), status(404));
    await assert.rejects(getDraft(ownerId, "not-an-id"), status(404));
  });

  it("TC-CODE-002: builtin strategies have no draft", async () => {
    stub(Strategy, "findById", async () => strat({ kind: "builtin" }));
    await assert.rejects(getDraft(ownerId, sid), status(409));
  });
});

describe("strategy code: drafts", () => {
  it("TC-CODE-003: save stores normalised regions and keeps the last 20 saves", async () => {
    stub(Strategy, "findById", async () => strat());
    let update;
    stub(StrategyDraft, "findOneAndUpdate", (filter, u, opts) => { update = { filter, u, opts }; return q({ updated_at: new Date() }); });
    await saveDraft(ownerId, sid, { regions: { onInit: "a\r\nb\n" } });
    assert.equal(String(update.filter.strategy_id), String(sid));
    assert.equal(update.u.$set.regions.onInit, "a\nb");
    assert.equal(update.u.$set.last_validation, null);
    assert.equal(update.u.$push.revisions.$slice, -20);
    assert.equal(update.opts.upsert, true);
  });

  it("TC-CODE-004: save refuses unknown regions, locked text and oversized code", async () => {
    stub(Strategy, "findById", async () => strat());
    stub(StrategyDraft, "findOneAndUpdate", () => { throw new Error("must not save"); });
    await assert.rejects(saveDraft(ownerId, sid, { regions: { locked: "x" } }), status(400));
    await assert.rejects(saveDraft(ownerId, sid, { source: "full file" }), status(400));
    await assert.rejects(saveDraft(ownerId, sid, { regions: { helpers: "x".repeat(65 * 1024) } }), status(413));
  });

  it("TC-CODE-005: the template endpoint gives locked text, defaults and SDK types", async () => {
    const t = await getTemplate();
    assert.equal(t.regions.length, 6);
    assert.equal(t.locked.length, 7);
    assert.match(t.sdk_types, /export interface Ctx/);
    assert.ok(t.defaults.onCandleClose.length > 0);
  });
});

describe("strategy code: validate and publish", () => {
  it("TC-CODE-006: validate never returns compiled code and stores the result on the draft", async () => {
    stub(Strategy, "findById", async () => strat());
    stub(StrategyDraft, "findOne", () => q({ regions: { onInit: "" } }));
    let stored;
    stub(StrategyDraft, "updateOne", async (f, u) => { stored = u.$set.last_validation; });
    const r = await validate(ownerId, sid, {});
    assert.equal(r.ok, true);
    assert.equal(r.compiled_js, undefined);
    assert.equal(stored.ok, true);
    assert.equal(stored.compiled_js, undefined);
  });

  it("TC-CODE-007: publish refuses a draft with problems (422) and creates no version", async () => {
    stub(Strategy, "findById", async () => strat());
    stub(StrategyDraft, "findOne", () => q({ regions: {} }));
    setCompilerForTests(async () => ({ ok: false, errors: [{ rule: "banned-name", message: "x" }] }));
    stub(Strategy, "findOneAndUpdate", async () => { throw new Error("must not bump"); });
    stub(StrategyVersion, "create", async () => { throw new Error("must not create"); });
    await assert.rejects(publish(ownerId, sid, {}), (err) => err.statusCode === 422 && err.details.errors[0].rule === "banned-name");
  });

  it("TC-CODE-008: publish numbers versions atomically and audits the hashes", async () => {
    stub(Strategy, "findById", async () => strat({ latest_version: 2 }));
    stub(StrategyDraft, "findOne", () => q({ regions: { onInit: "    ctx.log('x');" } }));
    let bumpFilter;
    stub(Strategy, "findOneAndUpdate", async (filter) => { bumpFilter = filter; return strat({ latest_version: 3 }); });
    let created;
    stub(StrategyVersion, "create", async (doc) => { created = doc; return { toObject: () => ({ ...doc, _id: new mongoose.Types.ObjectId(), published_at: new Date() }) }; });
    const v = await publish(ownerId, sid, { release_note: "  first  " });
    assert.equal(v.version, 3);
    assert.equal(v.release_note, "first");
    assert.equal(v.regions, undefined);
    assert.equal(created.compiled_js, okResult.compiled_js);
    assert.equal(created.regions.onInit, "    ctx.log('x');");
    assert.equal(bumpFilter.deleted_at, null);
    assert.equal(String(bumpFilter.user_id), String(ownerId));
    const audit = audits.find((a) => a.action === "strategy.publish");
    assert.equal(audit.details.compiled_hash, okResult.compiled_hash);
    await assert.rejects(publish(ownerId, sid, { release_note: "x".repeat(501) }), status(400));
  });

  it("TC-CODE-009: compiles are rate limited per user", async () => {
    const now = 1_000_000;
    for (let i = 0; i < 20; i += 1) assert.equal(takeCompileToken(ownerId, now), true);
    assert.equal(takeCompileToken(ownerId, now), false);
    assert.equal(takeCompileToken(otherId, now), true);
    assert.equal(takeCompileToken(ownerId, now + 61_000), true);

    stub(Strategy, "findById", async () => strat());
    stub(StrategyDraft, "findOne", () => q({ regions: {} }));
    stub(StrategyDraft, "updateOne", async () => {});
    for (let i = 0; i < 20; i += 1) takeCompileToken(otherId);
    await assert.rejects(validate(otherId, sid, {}), status(404)); // not the owner: refused before the limit
    resetRateLimitsForTests();
    for (let i = 0; i < 20; i += 1) takeCompileToken(ownerId);
    await assert.rejects(validate(ownerId, sid, {}), status(429));
  });
});

describe("strategy code: versions and source access", () => {
  const version = { _id: new mongoose.Types.ObjectId(), strategy_id: sid, version: 1, regions: { onInit: "secret" }, requirements: {}, release_note: "" };

  it("TC-CODE-010: version list never includes code, and follows view rules", async () => {
    let projection;
    stub(StrategyVersion, "find", (f, p) => { projection = p; return q([{ ...version, regions: undefined }]); });
    stub(Strategy, "findById", () => q(strat({ visibility: "PUBLIC" })));
    const list = await listVersions(otherId, sid);
    assert.equal(list[0].regions, undefined);
    assert.deepEqual(projection, { regions: 0, compiled_js: 0 });
    restores.pop()();
    stub(Strategy, "findById", () => q(strat()));
    await assert.rejects(listVersions(otherId, sid), status(404));
    // Admins see private metadata, still without code.
    const admin = await listVersions(otherId, sid, { isAdmin: true });
    assert.equal(admin[0].regions, undefined);
  });

  it("TC-CODE-011: version source: owner yes; others only when PUBLIC and shared; admins no", async () => {
    stub(StrategyVersion, "findOne", () => q(version));
    const cases = [
      [strat(), ownerId, true],
      [strat(), otherId, false],
      [strat({ visibility: "PUBLIC" }), otherId, false],
      [strat({ visibility: "PUBLIC", share_source: true }), otherId, true],
      [strat({ visibility: "PUBLIC", share_source: true, deleted_at: new Date() }), otherId, false],
    ];
    for (const [s, user, allowed] of cases) {
      stub(Strategy, "findById", () => q(s));
      if (allowed) assert.equal((await getVersionSource(user, sid, 1)).regions.onInit, "secret");
      else await assert.rejects(getVersionSource(user, sid, 1), status(404));
      restores.pop()();
    }
    stub(Strategy, "findById", () => q(strat()));
    await assert.rejects(getVersionSource(ownerId, sid, "0"), status(404));
  });

  it("TC-CODE-012: published versions cannot be changed", async () => {
    for (const op of ["updateOne", "updateMany", "findOneAndUpdate", "replaceOne"]) {
      await assert.rejects(StrategyVersion[op]({ _id: version._id }, { $set: { compiled_js: "evil" } }), /immutable/);
    }
    const doc = StrategyVersion.hydrate({ ...version, user_id: ownerId, template_version: 1, sdk_version: "1.0.0", source_hash: "a", compiled_js: "x", compiled_hash: "b", validation: {} });
    doc.compiled_js = "evil";
    await assert.rejects(doc.save(), /immutable/);
  });
});
