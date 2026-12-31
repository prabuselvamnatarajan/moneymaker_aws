import mongoose from "mongoose";

/**
 * Platform-wide settings that admins change through the admin API.
 * `scope` is "global" today; per-plan limits will add one document per plan.
 */
const platformSettingsSchema = new mongoose.Schema({
  scope: { type: String, required: true, unique: true, default: "global" },
  limits: { type: mongoose.Schema.Types.Mixed, default: {} },
  updated_by: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  updated_at: { type: Date, default: Date.now },
});

export default mongoose.model("PlatformSettings", platformSettingsSchema, "platform_settings");
