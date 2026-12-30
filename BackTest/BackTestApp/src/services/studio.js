import mongoose from "mongoose";
import { createClient } from "redis";
import Deployment from "../models/deployment.js";
import Strategy from "../models/strategy.js";
import StrategyVersion from "../models/strategyVersion.js";
import User from "../models/user.js";
import { listFilter, presentStrategy, canView } from "../utils/strategyAccess.js";
import { getDeploymentMetrics } from "./deployment.js";

/**
 * Read models for the Strategy Studio UI: version stats, Explore cards and a
 * deployment's runtime panel. Stats never include another user's P&L: only
 * the strategy owner's own backtests and a count of running deployments.
 */
const RUNNING = ["RUNNING", "PAUSED"];
const LOG_LINES = 200;

function httpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

async function versionCounts(strategyId, ownerId, viewerId) {
  const rows = await Deployment.aggregate([
    { $match: { strategy_id: new mongoose.Types.ObjectId(String(strategyId)), strategy_version_id: { $ne: null } } },
    {
      $group: {
        _id: "$strategy_version_id",
        active: { $sum: { $cond: [{ $in: ["$current_status", RUNNING] }, 1, 0] } },
        owner_backtests: {
          $sum: { $cond: [{ $and: [{ $eq: ["$user_id", new mongoose.Types.ObjectId(String(ownerId))] }, { $eq: ["$strategy_mode", "BACKTEST"] }, { $eq: ["$current_status", "COMPLETED"] }] }, 1, 0] },
        },
        my_backtests: {
          $sum: { $cond: [{ $and: [{ $eq: ["$user_id", new mongoose.Types.ObjectId(String(viewerId))] }, { $eq: ["$strategy_mode", "BACKTEST"] }, { $eq: ["$current_status", "COMPLETED"] }] }, 1, 0] },
        },
      },
    },
  ]);
  return new Map(rows.map((r) => [String(r._id), r]));
}

/** Per-version counts the deploy form needs, e.g. for the "no completed backtest" banner. */
export async function versionStats(userId, strategyId) {
  if (!mongoose.isValidObjectId(strategyId)) throw httpError(404, "Strategy not found");
  const strategy = await Strategy.findById(strategyId).lean();
  if (!canView(strategy, userId)) throw httpError(404, "Strategy not found");
  const versions = await StrategyVersion.find({ strategy_id: strategy._id }, { _id: 1, version: 1 }).lean();
  const counts = await versionCounts(strategy._id, strategy.user_id, userId);
  return versions.map((v) => {
    const c = counts.get(String(v._id)) || {};
    return {
      version_id: String(v._id),
      version: v.version,
      active_deployments: c.active || 0,
      owner_backtests_completed: c.owner_backtests || 0,
      has_completed_backtest: (c.owner_backtests || 0) + (c.my_backtests || 0) > 0,
    };
  });
}

async function latestOwnerBacktest(strategy) {
  const dep = await Deployment.findOne({
    strategy_id: strategy._id, user_id: strategy.user_id, strategy_mode: "BACKTEST", current_status: "COMPLETED",
  }).sort({ end_time: -1, updatedAt: -1 }).lean();
  if (!dep) return null;
  const m = await getDeploymentMetrics(strategy.user_id, dep._id);
  if (!m) return null;
  return { total_trades: m.total_trades, total_pnl: m.total_pnl, win_rate: m.win_rate, wins: m.wins, losses: m.losses, backtest_date: dep.backtest_date || null };
}

/** PUBLIC strategies with the author's display name and the owner's stats. */
export async function exploreStrategies(userId, { search = "", limit = 50 } = {}) {
  const filter = { ...listFilter("explore", userId), kind: "sdk" };
  if (typeof search === "string" && search.trim()) {
    const rx = new RegExp(search.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&").slice(0, 64), "i");
    filter.$or = [{ strategy_name: rx }, { strategy_description: rx }];
  }
  const docs = await Strategy.find(filter).sort({ updatedAt: -1 }).limit(Math.min(100, Number(limit) || 50)).lean();
  const owners = await User.find({ _id: { $in: docs.map((d) => d.user_id) } }, { name: 1, username: 1 }).lean();
  const nameOf = new Map(owners.map((u) => [String(u._id), u.name || u.username || "A trader"]));
  const out = [];
  for (const d of docs) {
    const latest = d.latest_version
      ? await StrategyVersion.findOne({ strategy_id: d._id, version: d.latest_version }, { requirements: 1, release_note: 1, version: 1, published_at: 1 }).lean()
      : null;
    if (!latest) continue; // nothing to deploy yet
    const active = await Deployment.countDocuments({ strategy_id: d._id, current_status: { $in: RUNNING } });
    out.push({
      ...presentStrategy(d, userId),
      // Platform strategies never show the admin's own name.
      author_name: d.builtin_key ? "Cobra Trades" : nameOf.get(String(d.user_id)) || "A trader",
      is_builtin: Boolean(d.builtin_key),
      latest: { version_id: String(latest._id), version: latest.version, requirements: latest.requirements, release_note: latest.release_note, published_at: latest.published_at },
      active_deployments: active,
      owner_backtest: await latestOwnerBacktest(d),
    });
  }
  return out;
}

let redis = null;
async function redisClient() {
  if (!process.env.REDIS_URL) return null;
  if (!redis) {
    redis = createClient({ url: process.env.REDIS_URL });
    redis.on("error", (e) => console.error("[studio] redis:", e.message));
    await redis.connect();
  }
  return redis;
}

/** Runtime panel for one Studio deployment, owner only. */
export async function getRuntime(userId, id, { readLogs } = {}) {
  if (!mongoose.isValidObjectId(id)) return null;
  const dep = await Deployment.findOne({ _id: id, user_id: userId }).lean();
  if (!dep || !dep.strategy_version_id) return null;
  const version = await StrategyVersion.findOne({ _id: dep.strategy_version_id }, { version: 1 }).lean();
  let logs = [];
  try {
    const read = readLogs || (async (key) => {
      const c = await redisClient();
      return c ? c.lRange(key, -LOG_LINES, -1) : [];
    });
    logs = (await read(`gw:logs:${dep._id}`)).map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    }).filter(Boolean);
  } catch (err) {
    console.error(`[studio] logs for ${dep._id}:`, err.message);
  }
  return {
    deployment_id: String(dep._id),
    status: dep.current_status,
    failure_reason: dep.failure_reason || null,
    failure_message: dep.failure_message || null,
    failed_at: dep.failed_at || null,
    version: version?.version ?? null,
    symbols: (dep.symbols || []).map((s) => ({ symbol: s.symbol, tradable: Boolean(s.tradable) })),
    params: dep.strategy_params || {},
    logs,
  };
}
