import mongoose from "mongoose";
import Strategy from "../models/strategy.js";
import "../models/strategyDraft.js";
import "../models/strategyVersion.js";
import { parseQueryParams } from "../utils/queryHelper.js";
import { pickAllowedFields } from "../utils/updateHelper.js";
import { createClient } from "redis";
import {
  canDeploy,
  canEdit,
  canView,
  isOwner,
  listFilter,
  normaliseVisibility,
  presentStrategy,
} from "../utils/strategyAccess.js";
import { recordAudit } from "./audit.js";
import { createInitialDraft } from "./strategyCode.js";

const USER_UPDATABLE_FIELDS = ["strategy_name", "strategy_description", "is_active", "target_pts", "sl_pts", "advance_trade_decision", "target_type", "target_pct", "sl_pct"];
const ADMIN_UPDATABLE_FIELDS = [...USER_UPDATABLE_FIELDS];
// Only the owner changes who can see or deploy a strategy, admins included.
const OWNER_ONLY_FIELDS = ["visibility", "share_source"];

function notFound() {
  const err = new Error("Strategy not found");
  err.statusCode = 404;
  return err;
}

export const createStrategy = async (userId, strategyData) => {
  const data = { ...strategyData };
  if (!data.advance_trade_decision) {
    data.target_pts = 500;
    data.sl_pts = 500;
    data.target_type = "POINTS";
    data.target_pct = 2;
    data.sl_pct = 2;
    data.advance_trade_decision = false;
  }
  Object.assign(data, normaliseVisibility(data));
  // Server-owned fields are never taken from the request.
  delete data.runtime_key;
  delete data.deleted_at;
  delete data.latest_version;
  if (data.kind !== undefined && !["builtin", "sdk"].includes(data.kind)) {
    const err = new Error("kind must be builtin or sdk");
    err.statusCode = 400;
    throw err;
  }
  const strategy = new Strategy({ ...data, user_id: userId });
  const saved = await strategy.save();
  if (saved.kind === "sdk") await createInitialDraft(saved);
  await recordAudit(userId, "strategy.create", "strategy", saved._id, {
    visibility: saved.visibility,
    share_source: saved.share_source,
  });
  return saved;
};

export const getAllStrategies = async (userId, queryParams = {}, isAdmin = false) => {
  const { scope = "mine", ...rest } = queryParams || {};
  const { filter, skip, limit, sort, page } = parseQueryParams(rest, {
    defaultSort: "created_at",
    dateField: "created_at",
    searchFields: ["strategy_name", "strategy_description"],
  });

  Object.assign(filter, listFilter(scope, userId, { isAdmin }));

  const docs = await Strategy.find(filter).sort(sort).skip(skip).limit(limit).lean();
  const items = docs.map((d) => presentStrategy(d, userId));

  const total = await Strategy.countDocuments(filter);

  return {
    items,
    pagination: {
      total,
      page,
      limit,
      pages: Math.ceil(total / limit),
    },
  };
};

export const getStrategyById = async (userId, id, isAdmin = false) => {
  if (!mongoose.isValidObjectId(id)) return null;
  const strategy = await Strategy.findById(id);
  if (!canView(strategy, userId, { isAdmin })) return null;
  return presentStrategy(strategy, userId);
};

/** The strategy if `userId` may deploy it (owner, or PUBLIC and not deleted); else throws 404. */
export const getDeployableStrategy = async (userId, id) => {
  if (!mongoose.isValidObjectId(id)) throw notFound();
  const strategy = await Strategy.findById(id);
  if (!canDeploy(strategy, userId)) throw notFound();
  return strategy;
};

export const updateStrategy = async (userId, id, updateData = {}, isAdmin = false) => {
  if (!mongoose.isValidObjectId(id)) return null;
  const strategy = await Strategy.findById(id);
  if (!strategy || strategy.deleted_at) return null;
  const owner = isOwner(strategy, userId);
  if (!owner && !isAdmin) return null;

  const allowedFields = owner
    ? [...USER_UPDATABLE_FIELDS, ...OWNER_ONLY_FIELDS]
    : ADMIN_UPDATABLE_FIELDS;
  const sanitizedUpdate = pickAllowedFields(updateData, allowedFields);

  if (Object.keys(sanitizedUpdate).length === 0) {
    const err = new Error("No valid fields provided for update");
    err.statusCode = 400;
    throw err;
  }

  if (sanitizedUpdate.hasOwnProperty("advance_trade_decision") && !sanitizedUpdate.advance_trade_decision) {
    sanitizedUpdate.target_pts = 500;
    sanitizedUpdate.sl_pts = 500;
    sanitizedUpdate.target_type = "POINTS";
    sanitizedUpdate.target_pct = 2;
    sanitizedUpdate.sl_pct = 2;
  }

  const accessChanged = OWNER_ONLY_FIELDS.some((f) => Object.prototype.hasOwnProperty.call(sanitizedUpdate, f));
  if (accessChanged) {
    Object.assign(sanitizedUpdate, normaliseVisibility(sanitizedUpdate, strategy));
  }

  const updated = await Strategy.findOneAndUpdate({ _id: strategy._id }, sanitizedUpdate, {
    new: true,
    runValidators: true,
  });

  if (accessChanged) {
    await recordAudit(userId, "strategy.visibility", "strategy", strategy._id, {
      before: { visibility: strategy.visibility, share_source: strategy.share_source },
      after: { visibility: updated.visibility, share_source: updated.share_source },
    });
  }
  return presentStrategy(updated, userId);
};

/**
 * Soft delete while any deployment still depends on the strategy (another
 * user's, or a RUNNING / SCHEDULED one): those keep running on it, and nobody
 * can start new ones. Otherwise the owner's stopped deployments and records
 * are removed as before.
 */
async function hasDependentDeployments(strategy) {
  const Deployment = mongoose.model("Deployment");
  const count = await Deployment.countDocuments({
    strategy_id: strategy._id,
    $or: [
      { user_id: { $ne: strategy.user_id } },
      { current_status: { $in: ["RUNNING", "SCHEDULED"] } },
    ],
  });
  return count > 0;
}

export const deleteStrategy = async (userId, id, isAdmin = false) => {
  if (!mongoose.isValidObjectId(id)) return null;
  const query = { _id: id, deleted_at: null };
  if (!isAdmin) {
    query.user_id = userId;
  }
  const strategy = await Strategy.findOne(query);
  if (!strategy) return null;

  if (await hasDependentDeployments(strategy)) {
    strategy.deleted_at = new Date();
    strategy.visibility = "PRIVATE";
    strategy.share_source = false;
    await strategy.save();
    await recordAudit(userId, "strategy.soft_delete", "strategy", strategy._id, {});
    return strategy;
  }
  await recordAudit(userId, "strategy.delete", "strategy", strategy._id, {});

  const Deployment = mongoose.model("Deployment");
  const Position = mongoose.model("Position");
  const Trade = mongoose.model("Trade");
  const Ledger = mongoose.model("Ledger");

  // Step 1: Find all deployments linked to this strategy (scoped to user for non-admin)
  const deploymentQuery = { strategy_id: strategy._id };
  if (!isAdmin) deploymentQuery.user_id = userId;
  const deployments = await Deployment.find(deploymentQuery, { _id: 1 }).lean();
  const deploymentIds = deployments.map(d => d._id);

  // Step 2: Cascade-delete all child records by deployment_id first
  if (deploymentIds.length > 0) {
    await Trade.deleteMany({ deployment_id: { $in: deploymentIds } });
    await Position.deleteMany({ deployment_id: { $in: deploymentIds } });
    await Ledger.deleteMany({ deployment_id: { $in: deploymentIds } });
  }

  // Step 3: Delete any orphaned records that reference the strategy directly (no deployment)
  const orphanQuery = { strategy_id: strategy._id };
  if (!isAdmin) orphanQuery.user_id = userId;
  await Trade.deleteMany(orphanQuery);
  await Position.deleteMany(orphanQuery);
  await Ledger.deleteMany(orphanQuery);

  // Step 4: Delete all deployments for this strategy
  await Deployment.deleteMany(deploymentQuery);

  // Step 5: Delete the strategy, its draft and its published versions.
  // Nothing else references them once the deployments are gone.
  await mongoose.model("StrategyDraft").deleteMany({ strategy_id: strategy._id });
  await mongoose.model("StrategyVersion").deleteMany({ strategy_id: strategy._id });
  await Strategy.deleteOne({ _id: strategy._id });

  console.log(`[Strategy Service] Cascading delete complete for strategy ${strategy.strategy_name}: removed ${deploymentIds.length} deployments and all associated trades/positions/ledgers.`);

  // Clean runtime keys for all child deployments in Redis
  const redisUrl = process.env.REDIS_URL;
  if (redisUrl && deploymentIds.length > 0) {
    let client;
    try {
      client = createClient({ url: redisUrl });
      await client.connect();
      for (const depId of deploymentIds) {
        const depIdStr = depId.toString();
        let cursor = 0;
        const pattern = `*${depIdStr}*`;
        do {
          const reply = await client.scan(cursor, { MATCH: pattern, COUNT: 100 });
          cursor = reply.cursor;
          const keys = reply.keys || [];
          if (keys.length > 0) {
            await client.del(keys);
          }
        } while (cursor !== 0);
      }
    } catch (err) {
      console.error("[Strategy Service] Failed to clean Redis keys on strategy deletion:", err.message);
    } finally {
      if (client) {
        await client.disconnect().catch(() => {});
      }
    }
  }

  try {
    const { syncAllDeploymentsToRedis } = await import("./deployment.js");
    await syncAllDeploymentsToRedis();
  } catch (err) {
    console.error("Failed to sync deployments to Redis after strategy deletion:", err.message);
  }

  return strategy;
};
