import mongoose from "mongoose";

// The working copy of an sdk strategy: only the editable regions are stored.
// The locked template text is rebuilt by the server on every compile.
export const MAX_DRAFT_REVISIONS = 20;

const revisionSchema = new mongoose.Schema(
  {
    regions: { type: mongoose.Schema.Types.Mixed, required: true },
    saved_at: { type: Date, default: Date.now },
  },
  { _id: false },
);

const strategyDraftSchema = new mongoose.Schema({
  strategy_id: { type: mongoose.Schema.Types.ObjectId, ref: "Strategy", required: true, unique: true },
  user_id: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  template_version: { type: Number, required: true },
  regions: { type: mongoose.Schema.Types.Mixed, required: true },
  // The last MAX_DRAFT_REVISIONS saves, oldest first.
  revisions: { type: [revisionSchema], default: [] },
  last_validation: { type: mongoose.Schema.Types.Mixed, default: null },
  updated_at: { type: Date, default: Date.now },
}, { minimize: false });

export default mongoose.model("StrategyDraft", strategyDraftSchema, "strategy_drafts");
