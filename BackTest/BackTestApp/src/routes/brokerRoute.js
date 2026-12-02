import express from "express";
import { authenticate } from "../middlewares/authMiddleware.js";
import {
  createBrokerController,
  getAllBrokersController,
  updateBrokerController,
  deleteBrokerController,
  kiteLoginUrlController,
  kiteCallbackController,
  growwConnectController,
} from "../controllers/broker.js";

const router = express.Router();

router.get("/", authenticate, getAllBrokersController);
// Kite redirects the browser here (no JWT); the one-time state nonce identifies the broker.
router.get("/kite/callback", kiteCallbackController);
router.get("/:id/kite/login-url", authenticate, kiteLoginUrlController);
router.post("/:id/groww/connect", authenticate, growwConnectController);
router.post("/", authenticate, createBrokerController);
router.put("/:id", authenticate, updateBrokerController);
router.delete("/:id", authenticate, deleteBrokerController);

export default router;
