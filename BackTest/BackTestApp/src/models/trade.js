import mongoose from "mongoose";

const tradeSchema = new mongoose.Schema({
  trade_id: {
    type: String,
    default: () => new mongoose.Types.ObjectId().toString(),
    unique: true,
  },
  deployment_id: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Deployment",
    required: true,
  },
  position_id: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Position",
    default: null,
  },
  user_id: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User",
    required: true,
  },
  strategy_id: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Strategy",
    required: true,
  },
  account_id: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Account",
    required: true,
  },
  user_symbol_id: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "UserSymbol",
    required: true,
  },
  instrument_token: {
    type: String,
    required: true,
  },
  symbol: {
    type: String,
    required: true,
    uppercase: true,
  },
  price: {
    type: Number,
    required: true,
  },
  quantity: {
    type: Number,
    required: true,
  },
  type_of_order: {
    type: String,
    enum: ["BUY", "SELL"],
    required: true,
  },
  status: {
    type: String,
    enum: ["PENDING", "EXECUTED", "PARTIALLY_FILLED", "CANCELLED"],
    default: "EXECUTED",
  },
  created_at: {
    type: Date,
    default: Date.now,
  },
  execution_time: {
    type: Date,
    default: null,
  },
  pnl: {
    type: Number,
    default: 0,
  },
  commission: {
    type: Number,
    default: 0,
  },
  client_order_id: {
    type: String,
    default: undefined,
  },
  // LIVE orders only: which broker took the order, the reference we sent it
  // (derived from client_order_id) and the broker's order ids (one per slice).
  broker: {
    type: String,
    default: undefined,
  },
  broker_ref: {
    type: String,
    default: undefined,
  },
  broker_order_ids: {
    type: [String],
    default: undefined,
  },
});

// Indexes
tradeSchema.index({ deployment_id: 1 });
tradeSchema.index({ position_id: 1 });
tradeSchema.index({ account_id: 1 });
tradeSchema.index({ user_symbol_id: 1 });
tradeSchema.index({ user_id: 1 });
tradeSchema.index({ created_at: 1 });
tradeSchema.index({ deployment_id: 1, created_at: 1 });
tradeSchema.index(
  { broker: 1, broker_ref: 1 },
  { partialFilterExpression: { broker_ref: { $type: "string" } } }
);
tradeSchema.index(
  { client_order_id: 1 },
  { unique: true, partialFilterExpression: { client_order_id: { $type: "string" } } }
);

export default mongoose.model("Trade", tradeSchema);
