/**
 * Who may do what with a strategy. Every strategy read, list, update and
 * deploy goes through these rules; the UI only reflects them.
 *
 *  - PRIVATE: the owner alone sees, edits and deploys it. Admins see
 *    metadata only, never source code.
 *  - PUBLIC: anyone may list it, see its stats and deploy it (LIVE, PAPER,
 *    BACKTEST). Source is readable by others only when share_source is on.
 *  - A soft-deleted strategy, or one made PRIVATE again, takes no new
 *    deployments from other users; their running deployments keep running.
 *  - SHARED (a user list) is reserved for later and cannot be set yet.
 */
export const VISIBILITY = Object.freeze({ PRIVATE: "PRIVATE", PUBLIC: "PUBLIC", SHARED: "SHARED" });
export const SETTABLE_VISIBILITY = Object.freeze([VISIBILITY.PRIVATE, VISIBILITY.PUBLIC]);

/** Fields that hold or reveal strategy source code. */
export const SOURCE_FIELDS = Object.freeze(["regions", "source", "compiled_js"]);

function idOf(value) {
  if (value == null) return "";
  return String(value._id ?? value);
}

export function isOwner(strategy, userId) {
  return Boolean(strategy) && Boolean(userId) && idOf(strategy.user_id) === String(userId);
}

export function isDeleted(strategy) {
  return Boolean(strategy?.deleted_at);
}

export function isPublic(strategy) {
  return strategy?.visibility === VISIBILITY.PUBLIC && !isDeleted(strategy);
}

export function canView(strategy, userId, { isAdmin = false } = {}) {
  if (!strategy) return false;
  if (isOwner(strategy, userId)) return !isDeleted(strategy);
  if (isPublic(strategy)) return true;
  return isAdmin && !isDeleted(strategy);
}

export function canEdit(strategy, userId) {
  return isOwner(strategy, userId) && !isDeleted(strategy);
}

export function canDeploy(strategy, userId) {
  if (!strategy || isDeleted(strategy)) return false;
  return isOwner(strategy, userId) || isPublic(strategy);
}

/** Admins never read source unless they own the strategy. */
export function canReadSource(strategy, userId) {
  if (!strategy || isDeleted(strategy)) return false;
  if (isOwner(strategy, userId)) return true;
  return isPublic(strategy) && strategy.share_source === true;
}

/** Copy of a strategy as `userId` may see it: source fields removed unless allowed. */
export function presentStrategy(strategy, userId) {
  if (!strategy) return strategy;
  const plain = typeof strategy.toObject === "function" ? strategy.toObject() : { ...strategy };
  const owner = isOwner(plain, userId);
  plain.is_owner = owner;
  plain.can_read_source = canReadSource(plain, userId);
  if (!plain.can_read_source) {
    for (const field of SOURCE_FIELDS) delete plain[field];
  }
  return plain;
}

/** Mongo filter for strategies `userId` may list in a scope. */
export function listFilter(scope, userId, { isAdmin = false } = {}) {
  const notDeleted = { deleted_at: null };
  switch (scope) {
    case "explore":
      return { ...notDeleted, visibility: VISIBILITY.PUBLIC };
    case "all":
      if (isAdmin) return { ...notDeleted };
      return { ...notDeleted, $or: [{ user_id: userId }, { visibility: VISIBILITY.PUBLIC }] };
    case "mine":
    default:
      return { ...notDeleted, user_id: userId };
  }
}

/**
 * Validates visibility / share_source in a create or update body. Returns the
 * normalised pair, or throws a 400 error.
 */
export function normaliseVisibility(body = {}, current = {}) {
  const visibility = body.visibility ?? current.visibility ?? VISIBILITY.PRIVATE;
  if (!SETTABLE_VISIBILITY.includes(visibility)) {
    const err = new Error(`visibility must be one of ${SETTABLE_VISIBILITY.join(", ")}`);
    err.statusCode = 400;
    throw err;
  }
  let shareSource = body.share_source ?? current.share_source ?? false;
  if (typeof shareSource !== "boolean") {
    const err = new Error("share_source must be true or false");
    err.statusCode = 400;
    throw err;
  }
  // Source can only be shared on a PUBLIC strategy.
  if (visibility !== VISIBILITY.PUBLIC) shareSource = false;
  return { visibility, share_source: shareSource };
}
