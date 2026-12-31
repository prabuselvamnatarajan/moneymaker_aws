// Drafts, validation and published versions of sdk strategies. Only the
// owner works on code; others may read a version's code only when the
// strategy is PUBLIC with share_source on. Admins never see code.
import mongoose from "mongoose";
import Strategy from "../models/strategy.js";
import StrategyDraft, { MAX_DRAFT_REVISIONS } from "../models/strategyDraft.js";
import StrategyVersion from "../models/strategyVersion.js";
import { canReadSource, canView, isDeleted, isOwner } from "../utils/strategyAccess.js";
import { getLimits } from "./platformSettings.js";
import { recordAudit } from "./audit.js";
import { compileStrategy as defaultCompile } from "./strategyCompiler/index.js";
import { loadSdk } from "./strategyCompiler/loadSdk.js";

const MAX_RELEASE_NOTE = 500;
const VALIDATE_PER_MINUTE = Number(process.env.STRATEGY_VALIDATE_PER_MINUTE) || 20;

let sdkPromise;
const sdk = () => (sdkPromise ??= loadSdk());

// Swappable for tests.
let compile = defaultCompile;
export function setCompilerForTests(fn) {
  compile = fn || defaultCompile;
}

function httpError(status, message, extra = {}) {
  const err = new Error(message);
  err.statusCode = status;
  Object.assign(err, extra);
  return err;
}

// Per-user rate limit for compile-heavy calls (validate and publish).
const buckets = new Map();
export function takeCompileToken(userId, now = Date.now()) {
  const key = String(userId);
  const windowStart = now - 60_000;
  const hits = (buckets.get(key) || []).filter((t) => t > windowStart);
  if (hits.length >= VALIDATE_PER_MINUTE) {
    buckets.set(key, hits);
    return false;
  }
  hits.push(now);
  buckets.set(key, hits);
  if (buckets.size > 10_000) {
    for (const [k, v] of buckets) if (!v.some((t) => t > windowStart)) buckets.delete(k);
  }
  return true;
}
export function resetRateLimitsForTests() {
  buckets.clear();
}

/** The owner's live sdk strategy, or a 404. Non-owners get the same 404. */
async function ownedSdkStrategy(userId, id) {
  if (!mongoose.isValidObjectId(id)) throw httpError(404, "Strategy not found");
  const strategy = await Strategy.findById(id);
  if (!strategy || !isOwner(strategy, userId) || isDeleted(strategy)) throw httpError(404, "Strategy not found");
  if (strategy.kind !== "sdk") throw httpError(409, "This strategy is not written in the Strategy Studio");
  return strategy;
}

export async function getTemplate() {
  const { template, sdkDts, sdkVersion } = await sdk();
  return {
    template_version: template.TEMPLATE_VERSION,
    sdk_version: sdkVersion,
    regions: template.REGIONS,
    locked: template.lockedSegments(),
    defaults: template.defaultRegions(),
    sdk_types: sdkDts,
  };
}

async function checkShape(regions) {
  const { template } = await sdk();
  const shape = template.checkRegions(regions);
  if (shape.error) throw httpError(400, shape.error);
  const limits = await getLimits();
  const size = Object.values(shape.regions).reduce((n, r) => n + Buffer.byteLength(r, "utf8"), 0);
  if (size > limits.max_source_kb * 1024) {
    throw httpError(413, `Source is ${Math.ceil(size / 1024)} KB; the limit is ${limits.max_source_kb} KB.`);
  }
  return { regions: shape.regions, limits, template };
}

/** Create the first draft for a new sdk strategy from the template defaults. */
export async function createInitialDraft(strategy) {
  const { template } = await sdk();
  return StrategyDraft.create({
    strategy_id: strategy._id,
    user_id: strategy.user_id,
    template_version: template.TEMPLATE_VERSION,
    regions: template.defaultRegions(),
  });
}

export async function getDraft(userId, id) {
  const strategy = await ownedSdkStrategy(userId, id);
  let draft = await StrategyDraft.findOne({ strategy_id: strategy._id }).lean();
  if (!draft) draft = (await createInitialDraft(strategy)).toObject();
  return {
    strategy_id: strategy._id,
    template_version: draft.template_version,
    regions: draft.regions,
    revisions: (draft.revisions || []).map((r, i) => ({ index: i, saved_at: r.saved_at })),
    last_validation: draft.last_validation,
    latest_version: strategy.latest_version,
    updated_at: draft.updated_at,
  };
}

export async function getDraftRevision(userId, id, index) {
  const strategy = await ownedSdkStrategy(userId, id);
  const draft = await StrategyDraft.findOne({ strategy_id: strategy._id }, { revisions: 1 }).lean();
  const rev = draft?.revisions?.[Number(index)];
  if (!rev) throw httpError(404, "Revision not found");
  return { index: Number(index), regions: rev.regions, saved_at: rev.saved_at };
}

export async function saveDraft(userId, id, body = {}) {
  const strategy = await ownedSdkStrategy(userId, id);
  const { regions, template } = await checkShape(body.regions);
  const now = new Date();
  const draft = await StrategyDraft.findOneAndUpdate(
    { strategy_id: strategy._id },
    {
      $set: { regions, template_version: template.TEMPLATE_VERSION, updated_at: now, last_validation: null, user_id: strategy.user_id },
      $push: { revisions: { $each: [{ regions, saved_at: now }], $slice: -MAX_DRAFT_REVISIONS } },
    },
    { upsert: true, new: true, projection: { revisions: 0 } },
  ).lean();
  return { strategy_id: strategy._id, updated_at: draft.updated_at };
}

function publicResult(result) {
  const { compiled_js: _js, ...rest } = result;
  return rest;
}

async function runCompile(userId, regions, limits) {
  if (!takeCompileToken(userId)) throw httpError(429, "Too many compiles. Wait a minute and try again.");
  const result = await compile({ regions, limits });
  if (result.busy) throw httpError(503, "The compiler is busy. Try again in a few seconds.");
  return result;
}

/** Validate the given regions, or the saved draft when none are given. */
export async function validate(userId, id, body = {}) {
  const strategy = await ownedSdkStrategy(userId, id);
  const fromDraft = body.regions === undefined;
  let input = body.regions;
  if (fromDraft) {
    const draft = await StrategyDraft.findOne({ strategy_id: strategy._id }, { regions: 1 }).lean();
    if (!draft) throw httpError(404, "No draft saved yet");
    input = draft.regions;
  }
  const { regions, limits } = await checkShape(input);
  const result = await runCompile(userId, regions, limits);
  const summary = { ...publicResult(result), validated_at: new Date() };
  if (fromDraft) {
    await StrategyDraft.updateOne({ strategy_id: strategy._id }, { $set: { last_validation: summary } });
  }
  return summary;
}

/** Freeze the saved draft as the next immutable version. */
export async function publish(userId, id, body = {}) {
  const strategy = await ownedSdkStrategy(userId, id);
  const note = body.release_note === undefined ? "" : body.release_note;
  if (typeof note !== "string" || note.length > MAX_RELEASE_NOTE) {
    throw httpError(400, `release_note must be text of up to ${MAX_RELEASE_NOTE} characters`);
  }
  const draft = await StrategyDraft.findOne({ strategy_id: strategy._id }, { regions: 1 }).lean();
  if (!draft) throw httpError(404, "No draft saved yet");
  const { regions, limits } = await checkShape(draft.regions);
  const result = await runCompile(userId, regions, limits);
  if (!result.ok) {
    throw httpError(422, "The draft has problems. Fix them before publishing.", { details: { errors: result.errors } });
  }

  // Reserve the next number atomically, still as the live owner.
  const bumped = await Strategy.findOneAndUpdate(
    { _id: strategy._id, user_id: strategy.user_id, deleted_at: null },
    { $inc: { latest_version: 1 }, $set: { updated_at: new Date() } },
    { new: true },
  );
  if (!bumped) throw httpError(404, "Strategy not found");

  const version = await StrategyVersion.create({
    strategy_id: strategy._id,
    user_id: strategy.user_id,
    version: bumped.latest_version,
    template_version: result.template_version,
    sdk_version: result.sdk_version,
    regions,
    source_hash: result.source_hash,
    compiled_js: result.compiled_js,
    compiled_hash: result.compiled_hash,
    requirements: result.requirements,
    validation: { ok: true, errors: [], validated_at: new Date() },
    release_note: note.trim(),
  });
  await recordAudit(userId, "strategy.publish", "strategy", strategy._id, {
    version: bumped.latest_version,
    source_hash: result.source_hash,
    compiled_hash: result.compiled_hash,
  });
  return presentVersion(version.toObject(), false);
}

function presentVersion(v, withSource) {
  const out = {
    _id: v._id,
    strategy_id: v.strategy_id,
    version: v.version,
    sdk_version: v.sdk_version,
    template_version: v.template_version,
    source_hash: v.source_hash,
    compiled_hash: v.compiled_hash,
    requirements: v.requirements,
    release_note: v.release_note,
    published_at: v.published_at,
  };
  if (withSource) out.regions = v.regions;
  return out;
}

export async function listVersions(userId, id, { isAdmin = false } = {}) {
  if (!mongoose.isValidObjectId(id)) throw httpError(404, "Strategy not found");
  const strategy = await Strategy.findById(id).lean();
  if (!canView(strategy, userId, { isAdmin })) throw httpError(404, "Strategy not found");
  const versions = await StrategyVersion.find(
    { strategy_id: strategy._id },
    { regions: 0, compiled_js: 0 },
  ).sort({ version: -1 }).lean();
  return versions.map((v) => presentVersion(v, false));
}

/** A version's editable code. Owner, or anyone when PUBLIC and shared. Never admins as such. */
export async function getVersionSource(userId, id, versionNumber) {
  if (!mongoose.isValidObjectId(id)) throw httpError(404, "Strategy not found");
  const n = Number(versionNumber);
  if (!Number.isInteger(n) || n < 1) throw httpError(404, "Version not found");
  const strategy = await Strategy.findById(id).lean();
  if (!canReadSource(strategy, userId)) throw httpError(404, "Strategy not found");
  const v = await StrategyVersion.findOne({ strategy_id: strategy._id, version: n }, { compiled_js: 0 }).lean();
  if (!v) throw httpError(404, "Version not found");
  return presentVersion(v, true);
}
