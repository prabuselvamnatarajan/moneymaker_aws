import mongoose from "mongoose";

/** Append-only record of security-relevant actions on strategies and limits. */
const auditEventSchema = new mongoose.Schema({
  actor: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  action: { type: String, required: true },
  target_type: { type: String, required: true },
  target_id: { type: String, required: true },
  details: { type: mongoose.Schema.Types.Mixed, default: {} },
  at: { type: Date, default: Date.now },
});

auditEventSchema.index({ target_type: 1, target_id: 1, at: -1 });

export default mongoose.model("AuditEvent", auditEventSchema, "audit_events");
