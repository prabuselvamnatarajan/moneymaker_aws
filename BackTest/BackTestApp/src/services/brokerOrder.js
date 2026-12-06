import BrokerOrder from "../models/brokerOrder.js";

/** Journal states in the order they can happen. A write never moves an order back. */
export const STATE_RANK = Object.freeze({
  SUBMITTING: 0,
  UNKNOWN: 1,
  ACCEPTED: 2,
  PARTIALLY_FILLED: 3,
  FILLED: 4,
  CANCELLED: 4,
  REJECTED: 4,
  NOT_PLACED: 4,
});

const FIELDS = [
  "broker", "broker_ref", "broker_order_ids", "user_id", "account_id", "deployment_id", "instrument_token",
  "order_type", "side", "segment", "quantity", "price", "estimated_cost", "filled_quantity", "average_price",
  "reason", "booked", "ledger_error", "submitted_at", "accepted_at", "final_at",
];

function badRequest(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

/** The fields of a gateway journal entry that are stored, with the state rank. */
export function journalUpdate(entry = {}) {
  const clientOrderId = typeof entry.client_order_id === "string" ? entry.client_order_id.trim() : "";
  if (!clientOrderId) throw badRequest("client_order_id is required");
  const rank = STATE_RANK[entry.state];
  if (rank === undefined) throw badRequest(`Unknown broker order state ${JSON.stringify(entry.state)}`);
  if (!entry.broker || !entry.broker_ref) throw badRequest("broker and broker_ref are required");
  const set = { state: entry.state, state_rank: rank };
  for (const f of FIELDS) {
    if (entry[f] !== undefined && entry[f] !== null) set[f] = entry[f];
  }
  if (set.user_id !== undefined) set.user_id = String(set.user_id);
  if (set.account_id !== undefined) set.account_id = String(set.account_id);
  if (set.deployment_id !== undefined) set.deployment_id = String(set.deployment_id);
  return { clientOrderId, rank, set };
}

/**
 * Upsert one journal entry. The filter only matches a document at the same or
 * an earlier state, so a late or repeated write cannot undo a newer one: when
 * the stored order is already further on, the upsert collides on the unique
 * client_order_id and the write is ignored.
 */
export async function recordBrokerOrder(entry, { model = BrokerOrder } = {}) {
  const { clientOrderId, rank, set } = journalUpdate(entry);
  try {
    const doc = await model.findOneAndUpdate(
      { client_order_id: clientOrderId, state_rank: { $lte: rank } },
      {
        $set: set,
        $setOnInsert: { client_order_id: clientOrderId },
        $push: { history: { state: set.state, at: new Date(), ...(set.reason ? { reason: String(set.reason) } : {}) } },
      },
      { upsert: true, new: true }
    );
    return { applied: true, doc };
  } catch (err) {
    if (err && err.code === 11000) {
      return { applied: false, doc: await model.findOne({ client_order_id: clientOrderId }).lean() };
    }
    throw err;
  }
}

/** A user's broker orders, newest first. Optional IST trading day `date` (YYYY-MM-DD). */
export async function listBrokerOrders(userId, { date, limit = 200 } = {}, { model = BrokerOrder } = {}) {
  const query = { user_id: String(userId) };
  if (date) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw badRequest("date must be YYYY-MM-DD");
    const start = new Date(`${date}T00:00:00+05:30`);
    const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
    query.submitted_at = { $gte: start, $lt: end };
  }
  const n = Math.min(Math.max(Number(limit) || 200, 1), 1000);
  return model.find(query).sort({ submitted_at: -1 }).limit(n).lean();
}
