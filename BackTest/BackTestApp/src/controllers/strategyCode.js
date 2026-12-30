import {
  getDraft,
  getDraftRevision,
  getTemplate,
  getVersionSource,
  listVersions,
  publish,
  saveDraft,
  validate,
} from "../services/strategyCode.js";
import { checkAdmin } from "../utils/roleHelper.js";

const handle = (fn, status = 200) => async (req, res, next) => {
  try {
    res.status(status).json({ data: await fn(req) });
  } catch (err) {
    next(err);
  }
};

export const getTemplateController = handle(() => getTemplate());
export const getDraftController = handle((req) => getDraft(req.auth.userId, req.params.id));
export const getDraftRevisionController = handle((req) => getDraftRevision(req.auth.userId, req.params.id, req.params.index));
export const saveDraftController = handle((req) => saveDraft(req.auth.userId, req.params.id, req.body));
export const validateController = handle((req) => validate(req.auth.userId, req.params.id, req.body));
export const publishController = handle((req) => publish(req.auth.userId, req.params.id, req.body), 201);
export const listVersionsController = handle(async (req) => listVersions(req.auth.userId, req.params.id, { isAdmin: await checkAdmin(req.auth.userId) }));
export const getVersionSourceController = handle((req) => getVersionSource(req.auth.userId, req.params.id, req.params.version));
