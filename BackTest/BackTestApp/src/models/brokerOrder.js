import mongoose from "mongoose";

/**
 * Durable journal of LIVE orders sent to an external broker, written by the
 * order gateway (placeorder). The hot state lives in Redis; this is the audit
 * trail and what reconciliation reports point to. States only move forward
 * (see STATE_RANK in services/brokerOrder.js).
 */
const historySchema = new mongoose.Schema(
  { state: String, at: Date, reason: String },
  { _id: false }
);

const brokerOrderSchema = new mongoose.Schema(
  {
    client_order_id: { type: String, required: true, unique: true },
    broker: { type: String, required: true },
    broker_ref: { type: String, required: true },
    broker_order_ids: { type: [String], default: [] },
    user_id: { type: String, index: true },
    account_id: { type: String, index: true },
    deployment_id: { type: String },
    instrument_token: { type: String },
    order_type: { type: String },
    side: { type: String },
    segment: { type: String },
    quantity: { type: Number },
    price: { type: Number },
    estimated_cost: { type: Number },
    state: { type: String, required: true },
    state_rank: { type: Number, required: true },
    filled_quantity: { type: Number, default: 0 },
    average_price: { type: Number, default: 0 },
    reason: { type: String },
    booked: { type: Boolean, default: false },
    ledger_error: { type: String },
    submitted_at: { type: Date },
    accepted_at: { type: Date },
    final_at: { type: Date },
    history: { type: [historySchema], default: [] },
  },
  { timestamps: { createdAt: "created_at", updatedAt: "updated_at" }, collection: "broker_orders" }
);

brokerOrderSchema.index({ broker: 1, broker_ref: 1 });
brokerOrderSchema.index({ user_id: 1, submitted_at: -1 });

export default mongoose.models.BrokerOrder || mongoose.model("BrokerOrder", brokerOrderSchema);
