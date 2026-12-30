import mongoose from "mongoose";
import Deployment from "../models/deployment.js";
import StrategyVersion from "../models/strategyVersion.js";
import { getLimits } from "./platformSettings.js";
import { recordAudit } from "./audit.js";
import { syncAllDeploymentsToRedis } from "./deployment.js";

/**
 * What the strategy gateway needs to run one Studio deployment. Identity
 * (user, account, mode) comes only from this record, never from strategy
 * code. The compiled code travels with its hash so the runner can check it.
 */
const FAIL_REASONS = new Set(["timeout", "memory", "crash", "state", "errors", "hash", "runner", "warmup"]);
const ACTIVE = ["RUNNING", "PAUSED"];

function notFound() {
  const err = new Error("Deployment not found");
  err.statusCode = 404;
  return err;
}

export async function listRunningSdkDeployments() {
  const rows = await Deployment.find(
    { current_status: { $in: ACTIVE }, strategy_version_id: { $ne: null } },
    { _id: 1, current_status: 1, updatedAt: 1 },
  ).lean();
  return rows.map((d) => ({ deployment_id: String(d._id), status: d.current_status }));
}

export async function getRunSpec(deploymentId) {
  if (!mongoose.isValidObjectId(deploymentId)) throw notFound();
  const dep = await Deployment.findOne({ _id: deploymentId, strategy_version_id: { $ne: null } }).lean();
  if (!dep) throw notFound();
  const version = await StrategyVersion.findOne({ _id: dep.strategy_version_id, strategy_id: dep.strategy_id }).lean();
  if (!version) throw notFound();
  const limits = await getLimits();
  return {
    deployment_id: String(dep._id),
    status: dep.current_status,
    user_id: String(dep.user_id),
    account_id: String(dep.account_id),
    strategy_id: String(dep.strategy_id),
    strategy_mode: dep.strategy_mode,
    backtest_run_id: dep.backtest_run_id || "",
    backtest_date: dep.backtest_date || null,
    symbols: (dep.symbols || []).map((s) => ({
      symbol: s.symbol, instrument_token: s.instrument_token, tradable: Boolean(s.tradable),
    })),
    params: dep.strategy_params || {},
    no_of_lots: dep.no_of_lots ?? 1,
    version: {
      id: String(version._id),
      version: version.version,
      sdk_version: version.sdk_version,
      compiled_js: version.compiled_js,
      compiled_hash: version.compiled_hash,
      requirements: version.requirements,
    },
    limits,
  };
}

/** Marks a running deployment FAILED. Only RUNNING/PAUSED can fail. */
export async function markFailed(deploymentId, { reason, message } = {}) {
  if (!mongoose.isValidObjectId(deploymentId)) throw notFound();
  if (!FAIL_REASONS.has(reason)) {
    const err = new Error("Unknown failure reason");
    err.statusCode = 400;
    throw err;
  }
  const text = typeof message === "string" ? message.slice(0, 500) : "";
  const dep = await Deployment.findOneAndUpdate(
    { _id: deploymentId, strategy_version_id: { $ne: null }, current_status: { $in: ACTIVE } },
    { $set: { current_status: "FAILED", failure_reason: reason, failure_message: text, failed_at: new Date(), end_time: new Date() } },
    { new: true },
  );
  if (!dep) return { changed: false };
  await recordAudit(null, "deployment.failed", "deployment", dep._id, { by: "strategy-gateway", reason, message: text });
  // Stop routing data to it straight away.
  await syncAllDeploymentsToRedis();
  return { changed: true };
}
