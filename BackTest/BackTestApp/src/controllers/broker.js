import mongoose from "mongoose";
import { createBroker, getAllBrokers, updateBroker, deleteBroker } from "../services/broker.js";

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
      data: result,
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
    res.status(200).json({
      message: "Brokers retrieved successfully",
      items: result,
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
      data: result,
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
