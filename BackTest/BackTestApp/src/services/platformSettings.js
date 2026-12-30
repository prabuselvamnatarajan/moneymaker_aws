import PlatformSettings from "../models/platformSettings.js";
import { recordAudit } from "./audit.js";

/**
 * Limits for user-authored strategies. Defaults agreed on 2026-12-30;
 * admins change them through PUT /api/admin/platform-settings/limits.
 * Each limit has a hard range so a typo cannot disable a safety limit.
 */
export const LIMIT_RULES = Object.freeze({
  max_symbols: { default: 5, min: 1, max: 20 },
  max_timeframes: { default: 4, min: 1, max: 8 },
  max_orders_per_day: { default: 200, min: 1, max: 5000 },
  max_orders_per_second: { default: 10, min: 1, max: 10 },
  memory_mb: { default: 64, min: 16, max: 512 },
  callback_ms: { default: 50, min: 5, max: 1000 },
  state_kb: { default: 1024, min: 16, max: 8192 },
  max_warmup_candles: { default: 500, min: 0, max: 5000 },
  max_source_kb: { default: 64, min: 8, max: 256 },
});

export function defaultLimits() {
  return Object.fromEntries(Object.entries(LIMIT_RULES).map(([k, r]) => [k, r.default]));
}

/** Validates a partial limits update; throws 400 with every problem listed. */
export function validateLimitsPatch(patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    const err = new Error("limits must be an object");
    err.statusCode = 400;
    throw err;
  }
  const problems = [];
  const clean = {};
  for (const [key, value] of Object.entries(patch)) {
    const rule = LIMIT_RULES[key];
    if (!rule) {
      problems.push(`${key} is not a known limit`);
      continue;
    }
    if (!Number.isInteger(value) || value < rule.min || value > rule.max) {
      problems.push(`${key} must be a whole number from ${rule.min} to ${rule.max}`);
      continue;
    }
    clean[key] = value;
  }
  if (problems.length || Object.keys(clean).length === 0) {
    const err = new Error(problems.length ? problems.join("; ") : "no limits given");
    err.statusCode = 400;
    throw err;
  }
  return clean;
}

export async function getLimits(scope = "global") {
  const doc = await PlatformSettings.findOne({ scope }).lean();
  return { ...defaultLimits(), ...(doc?.limits || {}) };
}

export async function updateLimits(adminUserId, patch, scope = "global") {
  const clean = validateLimitsPatch(patch);
  const before = await getLimits(scope);
  const limits = { ...before, ...clean };
  await PlatformSettings.findOneAndUpdate(
    { scope },
    { $set: { limits, updated_by: adminUserId, updated_at: new Date() } },
    { upsert: true, new: true },
  );
  await recordAudit(adminUserId, "limits.update", "platform_settings", scope, { before, after: limits });
  return limits;
}
