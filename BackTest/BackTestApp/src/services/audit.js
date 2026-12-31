import AuditEvent from "../models/auditEvent.js";

/** Records an audit event. Never throws: a failed audit write is logged, not fatal. */
export async function recordAudit(actor, action, targetType, targetId, details = {}) {
  try {
    await AuditEvent.create({ actor: actor || null, action, target_type: targetType, target_id: String(targetId), details });
  } catch (err) {
    console.error(`[audit] failed to record ${action} on ${targetType} ${targetId}:`, err.message);
  }
}
