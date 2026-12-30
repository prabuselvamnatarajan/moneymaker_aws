import crypto from "node:crypto";

/**
 * AES-256-GCM for broker secrets at rest (Zerodha api_secret, Groww api_key,
 * api_secret, totp_secret). Upstox credentials stay plain because the
 * UpstoxLogin service reads them straight from Mongo.
 *
 * Key: BROKER_CREDENTIALS_KEY, 32 bytes as base64 or 64 hex characters.
 * Without a key, values are stored as they are (and a warning is logged once),
 * so a cluster without the key keeps working. Stored form:
 *   enc:v1:<iv base64>:<tag base64>:<ciphertext base64>
 */
export const ENCRYPTED_PREFIX = "enc:v1:";
let warned = false;

function httpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

export function parseKey(raw = process.env.BROKER_CREDENTIALS_KEY) {
  if (!raw || typeof raw !== "string") return null;
  const value = raw.trim();
  const key = /^[0-9a-fA-F]{64}$/.test(value) ? Buffer.from(value, "hex") : Buffer.from(value, "base64");
  if (key.length !== 32) throw httpError(500, "BROKER_CREDENTIALS_KEY must be 32 bytes (base64 or 64 hex characters)");
  return key;
}

export function isEncrypted(value) {
  return typeof value === "string" && value.startsWith(ENCRYPTED_PREFIX);
}

export function encryptSecret(value, { key = parseKey(), logger = console } = {}) {
  if (typeof value !== "string" || value === "" || isEncrypted(value)) return value;
  if (!key) {
    if (!warned) {
      warned = true;
      logger.warn("[SecretBox] BROKER_CREDENTIALS_KEY is not set; broker secrets are stored unencrypted");
    }
    return value;
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENCRYPTED_PREFIX}${iv.toString("base64")}:${tag.toString("base64")}:${ct.toString("base64")}`;
}

export function decryptSecret(value, { key = parseKey() } = {}) {
  if (!isEncrypted(value)) return value;
  if (!key) throw httpError(500, "This broker secret is encrypted but BROKER_CREDENTIALS_KEY is not set");
  const [ivB64, tagB64, ctB64] = value.slice(ENCRYPTED_PREFIX.length).split(":");
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivB64, "base64"));
    decipher.setAuthTag(Buffer.from(tagB64, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(ctB64, "base64")), decipher.final()]).toString("utf8");
  } catch {
    throw httpError(500, "A broker secret could not be decrypted (BROKER_CREDENTIALS_KEY changed?); save the broker keys again");
  }
}
