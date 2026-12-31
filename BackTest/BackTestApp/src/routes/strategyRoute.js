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
import { exploreStrategies, versionStats } from "../services/studio.js";

const router = express.Router();

const wrap = (fn) => async (req, res, next) => {
  try {
    res.json({ data: await fn(req) });
  } catch (err) {
    next(err);
  }
};

// All endpoints require authentication
router.post("/", authenticate, createStrategyController);
router.get("/", authenticate, getAllStrategiesController);
// Strategy Studio. /sdk/template comes before /:id so it is not read as an id.
router.get("/sdk/template", authenticate, getTemplateController);
router.get("/explore", authenticate, wrap((req) => exploreStrategies(req.auth.userId, req.query)));
router.get("/:id/versions/stats", authenticate, wrap((req) => versionStats(req.auth.userId, req.params.id)));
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
