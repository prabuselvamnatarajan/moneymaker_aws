import mongoose from "mongoose";
import Broker from "../models/broker.js";
import { createBroker, getAllBrokers, updateBroker, deleteBroker } from "../services/broker.js";
import { maskBroker, getSetupInfo, getSessionStatus, listBrokerStatus, testBrokerConnection } from "../services/brokerSetup.js";
import { getSharedRedisClient } from "../utils/sharedRedis.js";

/** The shared Redis client when it is connected; null otherwise (status becomes "unknown"). */
function readyRedisOrNull() {
  const client = getSharedRedisClient();
  return client && client.isReady ? client : null;
}

/** Secrets and tokens never leave the server; Zerodha/Groww get today's session state. */
async function presentBroker(broker, redis) {
  const out = maskBroker(broker);
  if (out && !out.is_internal && (out.external_broker_id === "zerodha" || out.external_broker_id === "groww")) {
    const session = await getSessionStatus(broker.toObject ? broker.toObject() : broker, { redis });
    out.session = session;
    if (session.state !== "unknown") out.token_status = session.state === "missing" ? "missing" : session.state === "expired" ? "expired" : "valid";
  }
  return out;
}

async function isUserAdmin(userId) {
  const User = mongoose.model("User");
  const Role = mongoose.model("Role");
  const user = await User.findById(userId);
  if (!user) return false;
  const roles = await Role.find({ _id: { $in: user.roles } });
  return roles.some(r => r.name === "admin");
}

export const createBrokerController = async (req, res, next) => {
  try {
    const userId = req.auth.userId;
    const result = await createBroker(userId, req.body);
    res.status(201).json({
      message: "Broker created successfully",
      data: await presentBroker(result, readyRedisOrNull()),
    });
  } catch (err) {
    next(err);
  }
};

export const getAllBrokersController = async (req, res, next) => {
  try {
    const userId = req.auth.userId;
    const isAdmin = await isUserAdmin(userId);
    const result = await getAllBrokers(userId, isAdmin);
    const redis = readyRedisOrNull();
    res.status(200).json({
      message: "Brokers retrieved successfully",
      items: await Promise.all(result.map((b) => presentBroker(b, redis))),
    });
  } catch (err) {
    next(err);
  }
};

export const updateBrokerController = async (req, res, next) => {
  try {
    const brokerId = req.params.id;
    const userId = req.auth.userId;
    const isAdmin = await isUserAdmin(userId);
    const result = await updateBroker(brokerId, userId, isAdmin, req.body);
    res.status(200).json({
      message: "Broker updated successfully",
      data: await presentBroker(result, readyRedisOrNull()),
    });
  } catch (err) {
    next(err);
  }
};

export const deleteBrokerController = async (req, res, next) => {
  try {
    const brokerId = req.params.id;
    const userId = req.auth.userId;
    const isAdmin = await isUserAdmin(userId);
    await deleteBroker(brokerId, userId, isAdmin);
    res.status(200).json({
      message: "Broker deleted successfully",
    });
  } catch (err) {
    next(err);
  }
};

const BROKER_LOGIN_RETURN_URL = process.env.BROKER_LOGIN_RETURN_URL || "/";

export const kiteLoginUrlController = async (req, res, next) => {
  try {
    const { createKiteLoginUrl } = await import("../services/brokerLogin.js");
    const url = await createKiteLoginUrl(req.params.id, req.auth.userId);
    res.status(200).json({ url });
  } catch (err) {
    next(err);
  }
};

/** Public: Kite redirects the browser here after the user signs in. */
export const kiteCallbackController = async (req, res) => {
  const back = (params) => `${BROKER_LOGIN_RETURN_URL}${BROKER_LOGIN_RETURN_URL.includes("?") ? "&" : "?"}${new URLSearchParams(params)}`;
  try {
    const { completeKiteLogin } = await import("../services/brokerLogin.js");
    await completeKiteLogin(req.query);
    res.redirect(back({ broker: "zerodha", broker_login: "connected" }));
  } catch (err) {
    console.error("[Broker Login] Kite callback failed:", err.message);
    res.redirect(back({ broker: "zerodha", broker_login: "failed", reason: String(err.message || "error").slice(0, 200) }));
  }
};

export const growwConnectController = async (req, res, next) => {
  try {
    const { connectGroww } = await import("../services/brokerLogin.js");
    const totp = typeof req.body?.totp === "string" ? req.body.totp.trim() : undefined;
    const result = await connectGroww(req.params.id, req.auth.userId, { totp });
    res.status(200).json({ message: "Groww connected", data: result });
  } catch (err) {
    next(err);
  }
};

/** What each broker needs (fields, console link, redirect path) and the cluster's static IPs. */
export const brokerSetupInfoController = async (req, res, next) => {
  try {
    res.status(200).json(getSetupInfo());
  } catch (err) {
    next(err);
  }
};

/** The signed-in user's external brokers with today's session state (drives the login reminder). */
export const brokerStatusController = async (req, res, next) => {
  try {
    const userId = String(req.auth.userId);
    const brokers = await Broker.find({ user_id: userId, is_internal: { $ne: true } }).lean();
    const Account = (await import("../models/account.js")).default;
    const accounts = await Account.find({ broker_id: { $in: brokers.map((b) => b._id) }, account_type: "LIVE" }).select("broker_id").lean();
    const liveAccountCounts = {};
    for (const a of accounts) liveAccountCounts[String(a.broker_id)] = (liveAccountCounts[String(a.broker_id)] || 0) + 1;
    const items = await listBrokerStatus(userId, { brokers, liveAccountCounts, redis: readyRedisOrNull() });
    res.status(200).json({ items });
  } catch (err) {
    next(err);
  }
};

/** Live check of the user's own broker: a funds call with today's session. */
export const brokerTestController = async (req, res, next) => {
  try {
    const broker = await Broker.findById(req.params.id).lean().catch(() => null);
    if (!broker || broker.is_internal || String(broker.user_id) !== String(req.auth.userId)) {
      return res.status(404).json({ message: "Broker not found" });
    }
    let redis = null;
    if (broker.external_broker_id !== "upstox") {
      const { readyRedis } = await import("../services/brokerLogin.js");
      redis = await readyRedis();
    }
    const result = await testBrokerConnection(broker, { redis });
    res.status(200).json({ data: result });
  } catch (err) {
    next(err);
  }
};
