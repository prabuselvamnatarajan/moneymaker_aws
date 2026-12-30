import mongoose from "mongoose";

// A published, immutable version of an sdk strategy. Deployments pin one.
// Nothing may change a version after it is written: every update path on
// the model is refused, so a running deployment always runs exactly the
// code that was validated.
const strategyVersionSchema = new mongoose.Schema({
  strategy_id: { type: mongoose.Schema.Types.ObjectId, ref: "Strategy", required: true },
  user_id: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  version: { type: Number, required: true, min: 1 },
  template_version: { type: Number, required: true },
  sdk_version: { type: String, required: true },
  regions: { type: mongoose.Schema.Types.Mixed, required: true },
  source_hash: { type: String, required: true },
  compiled_js: { type: String, required: true },
  compiled_hash: { type: String, required: true },
  requirements: { type: mongoose.Schema.Types.Mixed, required: true },
  validation: { type: mongoose.Schema.Types.Mixed, required: true },
  release_note: { type: String, default: "" },
  published_at: { type: Date, default: Date.now },
}, { minimize: false });

strategyVersionSchema.index({ strategy_id: 1, version: 1 }, { unique: true });

function refuse() {
  throw new Error("Strategy versions are immutable");
}

strategyVersionSchema.pre("save", function (next) {
  if (!this.isNew) return next(new Error("Strategy versions are immutable"));
  next();
});
for (const op of ["updateOne", "updateMany", "findOneAndUpdate", "findOneAndReplace", "replaceOne"]) {
  strategyVersionSchema.pre(op, refuse);
}

export default mongoose.model("StrategyVersion", strategyVersionSchema, "strategy_versions");
