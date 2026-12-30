import express from "express";
import { requireGatewayToken } from "../middlewares/gatewayTokenMiddleware.js";
import { getRunSpec, listRunningSdkDeployments, markFailed } from "../services/gatewayInternal.js";

// Mounted at /internal/strategy-gateway only (never under /api). The public
// proxy also refuses this path; the token is the second lock.
const router = express.Router();
router.use(requireGatewayToken);

const wrap = (fn) => async (req, res, next) => {
  try {
    res.json(await fn(req));
  } catch (err) {
    next(err);
  }
};

router.get("/deployments", wrap(() => listRunningSdkDeployments()));
router.get("/deployments/:id", wrap((req) => getRunSpec(req.params.id)));
router.post("/deployments/:id/fail", wrap((req) => markFailed(req.params.id, req.body || {})));

export default router;
