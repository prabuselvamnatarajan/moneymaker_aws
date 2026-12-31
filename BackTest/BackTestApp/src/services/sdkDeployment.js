// Checks for deploying an sdk (Strategy Studio) strategy. The version is
// pinned, symbols are the user's own, params are checked against the
// version's declared params, and limits come from platform settings.
import mongoose from "mongoose";
import StrategyVersion from "../models/strategyVersion.js";
import UserSymbol from "../models/userSymbol.js";
import { getLimits } from "./platformSettings.js";

function bad(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

/** Validate and fill param values from the version's param specs. Pure. */
export function resolveParams(specs = {}, given = {}) {
  if (given === null || typeof given !== "object" || Array.isArray(given)) throw bad("params must be an object");
  const unknown = Object.keys(given).filter((k) => !Object.prototype.hasOwnProperty.call(specs, k));
  if (unknown.length) throw bad(`Unknown params: ${unknown.join(", ")}`);
  const out = {};
  for (const [name, spec] of Object.entries(specs)) {
    const value = given[name] === undefined ? spec.default : given[name];
    switch (spec.type) {
      case "integer":
      case "number": {
        const ok = spec.type === "integer" ? Number.isInteger(value) : Number.isFinite(value);
        if (!ok) throw bad(`${name} must be ${spec.type === "integer" ? "a whole number" : "a number"}`);
        if (spec.min !== undefined && value < spec.min) throw bad(`${name} must be at least ${spec.min}`);
        if (spec.max !== undefined && value > spec.max) throw bad(`${name} must be at most ${spec.max}`);
        break;
      }
      case "boolean":
        if (typeof value !== "boolean") throw bad(`${name} must be true or false`);
        break;
      case "enum":
        if (!spec.values.includes(value)) throw bad(`${name} must be one of ${spec.values.join(", ")}`);
        break;
      default:
        throw bad(`${name} has an unknown type`);
    }
    out[name] = value;
  }
  return out;
}

/**
 * Check the symbols list shape against the version and limits. Pure.
 * Returns [{ user_symbol_id, tradable }] with exactly the given order; when no
 * symbol is marked tradable the first one is.
 */
export function resolveSymbolList(list, requirements, limits) {
  if (!Array.isArray(list) || list.length === 0) throw bad("symbols must list at least one symbol");
  const { min, max } = requirements.symbols || { min: 1, max: 1 };
  const cap = Math.min(max, limits.max_symbols);
  if (list.length < min) throw bad(`This strategy needs at least ${min} symbols`);
  if (list.length > cap) throw bad(`This strategy can watch at most ${cap} symbols`);
  const seen = new Set();
  const out = list.map((item) => {
    const id = String(item?.user_symbol_id ?? "");
    if (!mongoose.isValidObjectId(id)) throw bad("Each symbol needs a user_symbol_id");
    if (seen.has(id)) throw bad("A symbol is listed twice");
    seen.add(id);
    return { user_symbol_id: id, tradable: item.tradable === true };
  });
  if (!out.some((s) => s.tradable)) out[0].tradable = true;
  return out;
}

/**
 * Fill `prepared` for an sdk strategy deployment. Mutates and returns it.
 * Sets the legacy single-symbol fields from the first symbol so the rest of
 * the deployment flow (caches, positions) keeps working.
 */
export async function prepareSdkDeployment(userId, strategy, prepared) {
  const versionId = prepared.strategy_version_id;
  if (!mongoose.isValidObjectId(versionId)) throw bad("strategy_version_id is required for Strategy Studio strategies");
  const version = await StrategyVersion.findOne(
    { _id: versionId, strategy_id: strategy._id },
    { requirements: 1, version: 1 },
  ).lean();
  if (!version) throw bad("That version does not belong to this strategy");

  const limits = await getLimits();
  const list = resolveSymbolList(prepared.symbols, version.requirements, limits);
  const docs = await UserSymbol.find({ _id: { $in: list.map((s) => s.user_symbol_id) }, user_id: userId }).lean();
  const byId = new Map(docs.map((d) => [String(d._id), d]));
  const symbols = list.map((s) => {
    const doc = byId.get(s.user_symbol_id);
    if (!doc) throw bad("Associated symbol not found");
    if (!doc.is_active) throw bad("Cannot associate an inactive symbol to deployment");
    return { symbol: String(doc.symbol).toUpperCase(), instrument_token: doc.instrument_token, user_symbol_id: doc._id, tradable: s.tradable };
  });

  prepared.strategy_version_id = version._id;
  prepared.symbols = symbols;
  prepared.strategy_params = resolveParams(version.requirements.params, prepared.params ?? prepared.strategy_params ?? {});
  delete prepared.params;
  prepared.timeframes = [...version.requirements.timeframes];
  prepared.data_mode = version.requirements.ticks ? "hybrid" : "timeframe";
  prepared.user_symbol_id = symbols[0].user_symbol_id;
  prepared.instrument_token = symbols[0].instrument_token;
  prepared.symbol = symbols[0].symbol;
  return prepared;
}
