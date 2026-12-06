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
  brokerSetupInfoController,
  brokerStatusController,
  brokerTestController,
} from "../controllers/broker.js";

const router = express.Router();

router.get("/", authenticate, getAllBrokersController);
router.get("/setup-info", authenticate, brokerSetupInfoController);
router.get("/status", authenticate, brokerStatusController);
router.post("/:id/test", authenticate, brokerTestController);
// Kite redirects the browser here (no JWT); the one-time state nonce identifies the broker.
router.get("/kite/callback", kiteCallbackController);
router.get("/:id/kite/login-url", authenticate, kiteLoginUrlController);
router.post("/:id/groww/connect", authenticate, growwConnectController);
router.post("/", authenticate, createBrokerController);
router.put("/:id", authenticate, updateBrokerController);
router.delete("/:id", authenticate, deleteBrokerController);

export default router;
