import jwt from "jsonwebtoken";
import { encryptSecret, decryptSecret, isEncrypted } from "../utils/secretBox.js";
import { getUpstoxTokenStatus } from "../utils/upstoxToken.js";
import { isDummyCredential } from "./broker.js";

/**
 * Connect Broker wizard: what each broker needs, what we keep secret, whether
 * today's session is usable, and a live connection test (a funds call).
 */
const HTTP_TIMEOUT_MS = 8000;
/** Warn before a session ends so the user can log in again before it matters. */
const EXPIRING_SOON_MS = 2 * 60 * 60 * 1000;

export const PLATFORMS = {
  upstox: {
    id: "upstox",
    label: "Upstox",
    console_url: "https://account.upstox.com/developer/apps",
    login: "oauth",
    redirect_path: "/logedin",
    static_ip: true,
    session_note: "Upstox tokens end at 3:30 AM IST. Log in once each trading day.",
    steps: [
      "Open the Upstox developer console and create a new app.",
      "Paste the redirect URL below into the app's Redirect URL field.",
      "Add the static IP below to the app (Upstox accepts orders only from registered IPs).",
      "Copy the app's API key and API secret into the next step.",
    ],
    fields: [
      { key: "client_id", label: "API key", secret: false, required: true },
      { key: "client_secret", label: "API secret", secret: true, required: true },
    ],
  },
  zerodha: {
    id: "zerodha",
    label: "Zerodha (Kite Connect)",
    console_url: "https://developers.kite.trade/apps",
    login: "kite_redirect",
    redirect_path: "/backtestapp/api/brokers/kite/callback",
    static_ip: true,
    session_note: "Kite sessions end at 6 AM IST. Log in once each trading day.",
    steps: [
      "Open the Kite Connect developer console and create a Connect app (paid by Zerodha credits).",
      "Paste the redirect URL below into the app's Redirect URL field.",
      "Add the static IP below to the app (Kite accepts orders only from the registered IP).",
      "Copy the app's API key and API secret into the next step.",
    ],
    fields: [
      { key: "api_key", label: "API key", secret: false, required: true, pattern: "^[a-z0-9]{6,64}$", pattern_hint: "lower-case letters and digits" },
      { key: "api_secret", label: "API secret", secret: true, required: true },
    ],
  },
  groww: {
    id: "groww",
    label: "Groww",
    console_url: "https://groww.in/trade-api/api-keys",
    login: "groww_token",
    redirect_path: null,
    static_ip: false,
    session_note: "Groww tokens end at 6 AM IST. With the TOTP secret saved, we renew the session every morning before the market opens.",
    steps: [
      "Open Groww Trade API (needs an active Trade API subscription).",
      "Create a TOTP key: copy the API key and the TOTP secret shown under the QR code.",
      "Paste both into the next step. Groww sessions then renew automatically each morning.",
    ],
    fields: [
      { key: "api_key", label: "API key", secret: true, required: true },
      { key: "totp_secret", label: "TOTP secret", secret: true, required: false, pattern: "^[A-Z2-7]{16,}=*$", pattern_hint: "the base32 code under the QR (16+ letters A-Z and digits 2-7)" },
      { key: "api_secret", label: "API secret (only if you use approval instead of TOTP)", secret: true, required: false },
    ],
  },
};

/** Platforms whose secrets we encrypt at rest (Upstox is read raw by UpstoxLogin). */
export const ENCRYPTED_PLATFORMS = new Set(["zerodha", "groww"]);
const GENERIC_SECRET = /secret|password|totp|token/i;

export function isSecretKey(platform, key) {
  const def = PLATFORMS[platform];
  const field = def && def.fields.find((f) => f.key === key);
  if (field) return field.secret;
  return GENERIC_SECRET.test(String(key));
}

function httpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

export function getSetupInfo(env = process.env) {
  const staticIps = String(env.BROKER_STATIC_IPS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return {
    static_ips: staticIps,
    platforms: Object.values(PLATFORMS).map((p) => ({
      ...p,
      fields: p.fields.map((f) => ({ ...f })),
      steps: [...p.steps],
    })),
  };
}

/** Field checks the browser can show next to the input; only present values are checked. */
export function validateCredentialFormat(platform, credentials = {}) {
  const def = PLATFORMS[platform];
  if (!def) return;
  for (const field of def.fields) {
    const raw = credentials[field.key];
    if (typeof raw !== "string" || raw.trim() === "") continue;
    const value = field.key === "totp_secret" ? raw.replace(/\s+/g, "").toUpperCase() : raw.trim();
    if (isEncrypted(value)) continue;
    if (isDummyCredential(value)) throw httpError(400, `${def.label} ${field.label} looks like a placeholder; paste the real value`);
    if (field.pattern && !new RegExp(field.pattern).test(value)) {
      throw httpError(400, `${def.label} ${field.label} should be ${field.pattern_hint}`);
    }
  }
}

/**
 * Merge incoming credentials into the stored ones. A blank secret keeps the
 * stored value (the browser never receives secrets, so it sends blanks back).
 * Zerodha and Groww secrets are encrypted at rest.
 */
export function mergeCredentials(platform, existing = {}, incoming = {}, { encrypt = encryptSecret } = {}) {
  const merged = { ...(existing || {}) };
  for (const [key, raw] of Object.entries(incoming || {})) {
    let value = typeof raw === "string" ? raw.trim() : raw;
    if (key === "totp_secret" && typeof value === "string") value = value.replace(/\s+/g, "").toUpperCase();
    const secret = isSecretKey(platform, key);
    if (secret && (value === "" || value == null) && merged[key]) continue;
    merged[key] = secret && ENCRYPTED_PLATFORMS.has(platform) ? encrypt(value) : value;
  }
  return merged;
}

/** Stored credential, decrypted, trimmed. */
export function readCredential(broker, key, { decrypt = decryptSecret } = {}) {
  const v = broker && broker.credentials && broker.credentials[key];
  return typeof v === "string" ? String(decrypt(v)).trim() : "";
}

/** What the browser may see: secrets and tokens blanked, with flags saying which are saved. */
export function maskBroker(broker) {
  if (!broker) return broker;
  const plain = broker.toObject ? broker.toObject() : { ...broker };
  const platform = plain.external_broker_id;
  const credentials = {};
  const secretsSet = [];
  for (const [key, value] of Object.entries(plain.credentials || {})) {
    if (isSecretKey(platform, key)) {
      credentials[key] = "";
      if (value !== "" && value != null) secretsSet.push(key);
    } else {
      credentials[key] = value;
    }
  }
  const out = { ...plain, credentials, secrets_set: secretsSet, connected: Boolean(plain.access_token) };
  out.access_token = "";
  if (!plain.is_internal && platform === "upstox" && !out.token_status) {
    out.token_status = getUpstoxTokenStatus(plain.access_token);
  }
  return out;
}

function sessionState(expiresAtMs, now) {
  if (!expiresAtMs || expiresAtMs <= now) return "expired";
  return expiresAtMs - now <= EXPIRING_SOON_MS ? "expiring" : "valid";
}

/**
 * Today's session for an external broker.
 * state: valid | expiring | expired | missing | unknown (Redis not reachable).
 */
export async function getSessionStatus(broker, { redis, now = Date.now() } = {}) {
  const platform = broker.external_broker_id;
  if (platform === "upstox") {
    const token = broker.access_token;
    if (!token) return { state: "missing", expires_at: null, auto_renew: false };
    if (getUpstoxTokenStatus(token) === "expired") return { state: "expired", expires_at: null, auto_renew: false };
    const payload = jwt.decode(token);
    const expMs = payload && payload.exp ? payload.exp * 1000 : null;
    return { state: sessionState(expMs, now), expires_at: expMs ? new Date(expMs).toISOString() : null, auto_renew: false };
  }
  if (platform === "zerodha" || platform === "groww") {
    const autoRenew = platform === "groww" && Boolean(broker.credentials && broker.credentials.totp_secret);
    if (!redis) return { state: "unknown", expires_at: null, auto_renew: autoRenew };
    let raw = null;
    try {
      raw = await redis.get(`broker_session:${platform}:${broker.user_id}`);
    } catch {
      return { state: "unknown", expires_at: null, auto_renew: autoRenew };
    }
    if (!raw) return { state: "missing", expires_at: null, auto_renew: autoRenew };
    let session = null;
    try {
      session = JSON.parse(raw);
    } catch {
      return { state: "missing", expires_at: null, auto_renew: autoRenew };
    }
    const expMs = Date.parse(session.expires_at);
    return { state: sessionState(Number.isFinite(expMs) ? expMs : null, now), expires_at: session.expires_at || null, auto_renew: autoRenew };
  }
  return { state: "unknown", expires_at: null, auto_renew: false };
}

/**
 * Status of each of the user's external brokers, with how many LIVE accounts
 * trade through it; `needs_login` drives the reminder banner.
 */
export async function listBrokerStatus(userId, { brokers, liveAccountCounts = {}, redis, now = Date.now() } = {}) {
  const items = [];
  for (const broker of brokers) {
    if (broker.is_internal || !PLATFORMS[broker.external_broker_id]) continue;
    const session = await getSessionStatus(broker, { redis, now });
    const liveAccounts = liveAccountCounts[String(broker._id)] || 0;
    items.push({
      broker_id: String(broker._id),
      name: broker.name,
      platform: broker.external_broker_id,
      ...session,
      live_accounts: liveAccounts,
      // "expiring" is shown but not nagged: a login before the 6 AM cut-off would expire at 6 AM anyway.
      needs_login: liveAccounts > 0 && (session.state === "missing" || session.state === "expired"),
    });
  }
  return items;
}

async function readJson(res) {
  return res.json().catch(() => null);
}

/** Pulls the usable cash figure out of each broker's funds response. */
export function availableCashFrom(platform, data) {
  const n = (v) => (v === undefined || v === null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
  if (platform === "zerodha") return n(data && data.data && data.data.available && data.data.available.live_balance);
  if (platform === "groww") return n(data && data.payload && data.payload.clear_cash);
  if (platform === "upstox") return n(data && data.data && data.data.equity && data.data.equity.available_margin);
  return null;
}

/**
 * Live check: call the broker's funds endpoint with today's session.
 * Never throws for a broker-side failure; returns { ok:false, message }.
 */
export async function testBrokerConnection(broker, { redis, fetchImpl = fetch } = {}) {
  const platform = broker.external_broker_id;
  const def = PLATFORMS[platform];
  if (!def) throw httpError(409, "Connection test is available for Upstox, Zerodha and Groww");
  let request;
  if (platform === "upstox") {
    if (!broker.access_token || getUpstoxTokenStatus(broker.access_token) !== "valid") {
      return { ok: false, step: "login", message: "Log in to Upstox first (today's session is missing or expired)" };
    }
    request = {
      url: "https://api.upstox.com/v2/user/get-funds-and-margin?segment=SEC",
      headers: { Authorization: `Bearer ${broker.access_token}`, Accept: "application/json" },
    };
  } else {
    if (!redis) throw httpError(503, "Redis is not reachable; try again shortly");
    const raw = await redis.get(`broker_session:${platform}:${broker.user_id}`);
    const session = raw ? JSON.parse(raw) : null;
    if (!session || !session.access_token) {
      return { ok: false, step: "login", message: `Log in to ${def.label} first (no session for today)` };
    }
    request =
      platform === "zerodha"
        ? {
            url: "https://api.kite.trade/user/margins/equity",
            headers: { "X-Kite-Version": "3", Authorization: `token ${session.api_key || readCredential(broker, "api_key")}:${session.access_token}` },
          }
        : {
            url: "https://api.groww.in/v1/margins/detail/user",
            headers: { Authorization: `Bearer ${session.access_token}`, Accept: "application/json", "X-API-VERSION": "1.0" },
          };
  }
  let res;
  try {
    res = await fetchImpl(request.url, { method: "GET", headers: request.headers, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
  } catch (err) {
    return { ok: false, step: "network", message: `${def.label} did not answer: ${err.message || err}` };
  }
  const data = await readJson(res);
  if (!res.ok) {
    const brokerMsg = data && (data.message || (data.error && (data.error.message || data.error.code)) || (Array.isArray(data.errors) && data.errors[0] && data.errors[0].message));
    const step = res.status === 401 || res.status === 403 ? "login" : "broker";
    return { ok: false, step, status: res.status, message: `${def.label} refused the check: ${brokerMsg || `HTTP ${res.status}`}` };
  }
  return { ok: true, available_cash: availableCashFrom(platform, data), message: `${def.label} is connected` };
}
