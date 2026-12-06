import mongoose from "mongoose";

/** Deployment states that can still place orders on an account. */
export const ACTIVE_DEPLOYMENT_STATES = ["SCHEDULED", "RUNNING", "PAUSED"];

function conflict(message) {
  const err = new Error(message);
  err.statusCode = 409;
  return err;
}

function forbidden(message) {
  const err = new Error(message);
  err.statusCode = 403;
  return err;
}

/**
 * Orders route by the account's broker, and the ledger, positions and any
 * open broker orders belong to the broker that placed them. So an account's
 * broker may not change while it has deployments that can trade or open
 * positions. `counts` is injectable for tests.
 */
export async function assertAccountBrokerChangeAllowed(accountObjectId, counts = defaultCounts()) {
  const [activeDeployments, openPositions] = await Promise.all([
    counts.activeDeployments(accountObjectId),
    counts.openPositions(accountObjectId),
  ]);
  if (activeDeployments > 0 || openPositions > 0) {
    throw conflict(
      `The account's broker cannot change while it has ${activeDeployments} active deployment(s) and ${openPositions} open position(s). Stop the deployments and close the positions first.`
    );
  }
}

/**
 * Changing which platform a broker record points at (for example upstox to
 * zerodha) re-routes every LIVE account linked to it, so the same rule applies
 * to each of those accounts.
 */
export async function assertBrokerPlatformChangeAllowed(brokerObjectId, counts = defaultCounts()) {
  const accountIds = await counts.liveAccountsForBroker(brokerObjectId);
  for (const accountId of accountIds) {
    await assertAccountBrokerChangeAllowed(accountId, counts);
  }
}

/** A non-admin may link an account only to an internal broker or to a broker they own. */
export function assertBrokerOwnership(broker, userId, isAdmin = false) {
  if (isAdmin || !broker || broker.is_internal) return;
  if (String(broker.user_id || "") !== String(userId || "")) {
    throw forbidden("You can only link an account to a broker you own.");
  }
}

function defaultCounts() {
  return {
    activeDeployments: (accountObjectId) =>
      mongoose.model("Deployment").countDocuments({ account_id: accountObjectId, current_status: { $in: ACTIVE_DEPLOYMENT_STATES } }),
    openPositions: (accountObjectId) =>
      mongoose.model("Position").countDocuments({ account_id: accountObjectId, status: "OPEN" }),
    liveAccountsForBroker: async (brokerObjectId) => {
      const accounts = await mongoose.model("Account").find({ broker_id: brokerObjectId, account_type: "LIVE" }).select("_id").lean();
      return accounts.map((a) => a._id);
    },
  };
}
