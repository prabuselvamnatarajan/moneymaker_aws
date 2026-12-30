import express from "express";
import { authenticate } from "../middlewares/authMiddleware.js";
import { requireServiceToken } from "../middlewares/serviceTokenMiddleware.js";
import { recordBrokerOrderController, listBrokerOrdersController } from "../controllers/brokerOrder.js";

const router = express.Router();

// Written only by the order gateway.
router.post("/", requireServiceToken, recordBrokerOrderController);
router.get("/", authenticate, listBrokerOrdersController);

export default router;
