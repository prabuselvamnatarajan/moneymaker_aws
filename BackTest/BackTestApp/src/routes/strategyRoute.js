import express from "express";
import { authenticate } from "../middlewares/authMiddleware.js";
import {
  createStrategyController,
  getAllStrategiesController,
  getStrategyByIdController,
  updateStrategyController,
  deleteStrategyController,
} from "../controllers/strategy.js";
import {
  getTemplateController,
  getDraftController,
  getDraftRevisionController,
  saveDraftController,
  validateController,
  publishController,
  listVersionsController,
  getVersionSourceController,
} from "../controllers/strategyCode.js";

const router = express.Router();

// All endpoints require authentication
router.post("/", authenticate, createStrategyController);
router.get("/", authenticate, getAllStrategiesController);
// Strategy Studio. /sdk/template comes before /:id so it is not read as an id.
router.get("/sdk/template", authenticate, getTemplateController);
router.get("/:id/draft", authenticate, getDraftController);
router.put("/:id/draft", authenticate, saveDraftController);
router.get("/:id/draft/revisions/:index", authenticate, getDraftRevisionController);
router.post("/:id/validate", authenticate, validateController);
router.post("/:id/versions", authenticate, publishController);
router.get("/:id/versions", authenticate, listVersionsController);
router.get("/:id/versions/:version/source", authenticate, getVersionSourceController);
router.get("/:id", authenticate, getStrategyByIdController);
router.put("/:id", authenticate, updateStrategyController);
router.patch("/:id", authenticate, updateStrategyController);
router.delete("/:id", authenticate, deleteStrategyController);

export default router;
