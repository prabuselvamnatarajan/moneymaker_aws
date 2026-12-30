// Keeps the platform's own Studio strategies published: the SDK ports of the
// built-in services (shared/strategy-sdk/examples). Each is a PUBLIC
// strategy with its source shared, owned by the first active admin, so every
// user can read it as an example and deploy it like any other public
// strategy. On startup a new version is published only when the code in the
// repo differs from the latest published version, so versions stay
// immutable and deployments keep the version they were started with.
import path from "node:path";
import { pathToFileURL } from "node:url";
import Strategy from "../models/strategy.js";
import StrategyDraft from "../models/strategyDraft.js";
import StrategyVersion from "../models/strategyVersion.js";
import User from "../models/user.js";
import { sdkDir } from "./strategyCompiler/sdkLocation.js";
import { createInitialDraft, publish } from "./strategyCode.js";

async function loadBuiltins() {
  const mod = await import(pathToFileURL(path.join(sdkDir(), "examples", "index.js")).href);
  return mod.BUILTIN_SDK_STRATEGIES;
}

async function findPlatformOwner() {
  const Role = (await import("../iam/models/role.js")).default;
  const admin = await Role.findOne({ name: "admin" }).lean();
  if (!admin) return null;
  return User.findOne({ roles: admin._id, is_active: true }).sort({ created_at: 1 }).lean();
}

const sameRegions = (a, b) => {
  const keys = new Set([...Object.keys(a || {}), ...Object.keys(b || {})]);
  for (const k of keys) if ((a || {})[k] !== (b || {})[k]) return false;
  return true;
};

/**
 * Create or update each built-in Studio strategy. Returns one line per
 * strategy: { key, action: 'created' | 'published' | 'unchanged', version }.
 */
export async function ensureBuiltinSdkStrategies({ builtins, owner } = {}) {
  const list = builtins || (await loadBuiltins());
  const platformOwner = owner || (await findPlatformOwner());
  if (!platformOwner) return { skipped: "no active admin user yet", results: [] };

  const results = [];
  for (const [key, def] of Object.entries(list)) {
    let strategy = await Strategy.findOne({ builtin_key: key });
    let action = "unchanged";
    if (!strategy) {
      strategy = await Strategy.create({
        user_id: platformOwner._id,
        strategy_name: def.name,
        strategy_description: def.description,
        kind: "sdk",
        visibility: "PUBLIC",
        share_source: true,
        builtin_key: key,
      });
      await createInitialDraft(strategy);
      action = "created";
    }
    if (strategy.deleted_at) {
      results.push({ key, action: "deleted", version: strategy.latest_version });
      continue;
    }

    const latest = strategy.latest_version
      ? await StrategyVersion.findOne({ strategy_id: strategy._id, version: strategy.latest_version }, { regions: 1 }).lean()
      : null;
    if (latest && sameRegions(latest.regions, def.regions)) {
      results.push({ key, action, version: strategy.latest_version });
      continue;
    }

    if (!(await StrategyDraft.findOne({ strategy_id: strategy._id }, { _id: 1 }).lean())) await createInitialDraft(strategy);
    await StrategyDraft.updateOne(
      { strategy_id: strategy._id },
      { $set: { regions: { ...def.regions }, updated_at: new Date() } },
    );
    const version = await publish(String(strategy.user_id), String(strategy._id), {
      release_note: latest ? "Platform update of the built-in strategy." : "First version, ported from the built-in service.",
    });
    results.push({ key, action: action === "created" ? "created" : "published", version: version.version });
  }
  return { results };
}
