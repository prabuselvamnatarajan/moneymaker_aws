import mongoose from "mongoose";

const strategySchema = new mongoose.Schema({
  strategy_id: {
    type: String,
    default: () => new mongoose.Types.ObjectId().toString(),
    unique: true,
  },
  user_id: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User",
    required: true,
  },
  strategy_name: {
    type: String,
    required: true,
    trim: true,
  },
  strategy_description: {
    type: String,
  },
  target_pts: {
    type: Number,
    default: 500,
  },
  sl_pts: {
    type: Number,
    default: 500,
  },
  target_type: {
    type: String,
    enum: ["POINTS", "PERCENTAGE"],
    default: "POINTS",
  },
  target_pct: {
    type: Number,
    default: 2,
  },
  sl_pct: {
    type: Number,
    default: 2,
  },
  advance_trade_decision: {
    type: Boolean,
    default: false,
  },
  params: {
    type: mongoose.Schema.Types.Mixed,
    default: {},
  },
  is_active: {
    type: Boolean,
    default: true,
  },
  // PRIVATE: owner only. PUBLIC: anyone may deploy and see stats.
  // SHARED (a user list) is reserved; the API refuses it for now.
  visibility: {
    type: String,
    enum: ["PRIVATE", "PUBLIC", "SHARED"],
    default: "PRIVATE",
  },
  // Others may read the source of a PUBLIC strategy only when this is on.
  share_source: {
    type: Boolean,
    default: false,
  },
  // Generated id for topics, Redis keys and runner names. The display name
  // (strategy_name) never reaches Kafka, Redis or Kubernetes.
  runtime_key: {
    type: String,
    default: () => `s${new mongoose.Types.ObjectId().toString()}`,
    unique: true,
    sparse: true, // strategies created before this field have none
  },
  // Soft delete: other users' running deployments keep their strategy.
  deleted_at: {
    type: Date,
    default: null,
  },
  created_at: {
    type: Date,
    default: Date.now,
  },
  updated_at: {
    type: Date,
    default: Date.now,
  },
});

// Update timestamp on save
strategySchema.pre("save", function (next) {
  this.updated_at = Date.now();
  next();
});

// Indexes
strategySchema.index({ user_id: 1 });
strategySchema.index({ user_id: 1, is_active: 1 });
strategySchema.index({ visibility: 1, deleted_at: 1 });

export default mongoose.model("Strategy", strategySchema);
