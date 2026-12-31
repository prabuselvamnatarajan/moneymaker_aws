import crypto from "node:crypto";
import { authenticator } from "otplib";
import Broker from "../models/broker.js";
import { getSecretsRedisClient, getSharedRedisClient } from "../utils/sharedRedis.js";
import { readCredential } from "./brokerSetup.js";

/**
 * Daily logins for brokers whose sessions the order gateway reads from Redis
 * (`broker_session:<broker>:<userId>` = { access_token, api_key, expires_at }).
 *
 * Zerodha (Kite Connect): the user signs in on Kite; Kite redirects to our
 * callback with a request_token, which we exchange for an access token with
 * sha256(api_key + request_token + api_secret). Tokens expire at 6 AM IST.
 *
 * Groww: the API key plus either a TOTP secret (we generate the code) or the
 * API secret (approval checksum sha256(secret + timestamp)) buys an access
 * token at POST /v1/token/api/access. Tokens expire at 6 AM IST. With a TOTP
 * secret the session is refreshed every morning without the user.
 */
export const KITE_LOGIN_URL = "https://kite.zerodha.com/connect/login";
export const KITE_SESSION_URL = "https://api.kite.trade/session/token";
export const GROWW_TOKEN_URL = "https://api.groww.in/v1/token/api/access";
const LOGIN_STATE_TTL_SECONDS = 600;
const HTTP_TIMEOUT_MS = 10000;

function httpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

/**
 * Brokers page of the UI with the login result. The default must be the UI
 * path itself: nginx answers "/" with a 301 that drops the query string.
 */
export function brokerLoginReturnUrl(params, base = process.env.BROKER_LOGIN_RETURN_URL || "/backtest-ui/") {
  return `${base}${base.includes("?") ? "&" : "?"}${new URLSearchParams(params)}`;
}

export function sessionKey(broker, userId) {
  return `broker_session:${broker}:${userId}`;
}

/** Next 06:00 IST after `ms`, when Kite and Groww tokens expire. */
export function nextSessionExpiry(ms = Date.now()) {
  const istOffset = 330 * 60 * 1000;
  const ist = new Date(ms + istOffset);
  let expiry = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate(), 6, 0, 0) - istOffset;
  if (expiry <= ms) expiry += 24 * 60 * 60 * 1000;
  return new Date(expiry);
}

export function kiteChecksum(apiKey, requestToken, apiSecret) {
  return crypto.createHash("sha256").update(`${apiKey}${requestToken}${apiSecret}`).digest("hex");
}

export function growwApprovalChecksum(apiSecret, timestamp) {
  return crypto.createHash("sha256").update(`${apiSecret}${timestamp}`).digest("hex");
}

/** Stored credential (Zerodha and Groww secrets are encrypted at rest). */
function cred(broker, key) {
  return readCredential(broker, key);
}

async function waitReady(client) {
  if (!client) throw httpError(503, "Redis is not configured (REDIS_URL)");
  for (let i = 0; i < 40 && !client.isReady; i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  if (!client.isReady) throw httpError(503, "Redis is not reachable; try again shortly");
  return client;
}

/** The main Redis: login state, locks and broker_updates notifications. */
export async function readyRedis() {
  return waitReady(getSharedRedisClient());
}

/** The secrets Redis: broker sessions (access tokens). */
export async function readySecretsRedis() {
  return waitReady(getSecretsRedisClient());
}

/** Store the session where the order gateway reads it, and on the broker document. */
export async function saveBrokerSession(broker, session, { redis, now = Date.now() } = {}) {
  const client = redis || (await readySecretsRedis());
  const pub = redis || (await readyRedis());
  const expiresAt = nextSessionExpiry(now);
  const value = { access_token: session.access_token, api_key: session.api_key || "", expires_at: expiresAt.toISOString() };
  const ttl = Math.max(60, Math.floor((expiresAt.getTime() - now) / 1000));
  await client.set(sessionKey(broker.external_broker_id, broker.user_id), JSON.stringify(value), { EX: ttl });
  broker.access_token = session.access_token;
  await broker.save();
  await pub.publish("broker_updates", JSON.stringify({ event: "broker_updated", userId: broker.user_id || "", brokerId: broker.external_broker_id }));
  return value;
}

async function ownedBroker(brokerId, userId, platform, model) {
  const broker = await model.findById(brokerId);
  if (!broker || String(broker.user_id) !== String(userId)) throw httpError(404, "Broker not found");
  if (broker.external_broker_id !== platform) throw httpError(409, `This broker is not linked to ${platform}`);
  return broker;
}

/** Kite login URL for the user's Zerodha broker; the nonce in `state` binds the callback to it. */
export async function createKiteLoginUrl(brokerId, userId, { model = Broker, redis } = {}) {
  const broker = await ownedBroker(brokerId, userId, "zerodha", model);
  const apiKey = cred(broker, "api_key");
  if (!apiKey || !cred(broker, "api_secret")) throw httpError(400, "Add the Kite api_key and api_secret to this broker first");
  const client = redis || (await readyRedis());
  const nonce = crypto.randomBytes(16).toString("hex");
  await client.set(`broker_login_state:${nonce}`, JSON.stringify({ broker_id: String(broker._id), user_id: String(userId) }), { EX: LOGIN_STATE_TTL_SECONDS });
  const params = new URLSearchParams({ v: "3", api_key: apiKey, redirect_params: `state=${nonce}` });
  return `${KITE_LOGIN_URL}?${params.toString()}`;
}

/** Kite redirect: exchange the request_token for the day's access token. */
export async function completeKiteLogin({ request_token: requestToken, state, status }, { model = Broker, redis, fetchImpl = fetch, now = Date.now() } = {}) {
  if (status && status !== "success") throw httpError(400, `Kite login was not completed (${status})`);
  if (!requestToken || !state) throw httpError(400, "request_token and state are required");
  const client = redis || (await readyRedis());
  const raw = await client.getDel(`broker_login_state:${state}`);
  if (!raw) throw httpError(400, "This Kite login link expired or was already used; start again from the Brokers page");
  const { broker_id: brokerId, user_id: userId } = JSON.parse(raw);
  const broker = await ownedBroker(brokerId, userId, "zerodha", model);
  const apiKey = cred(broker, "api_key");
  const body = new URLSearchParams({ api_key: apiKey, request_token: String(requestToken), checksum: kiteChecksum(apiKey, String(requestToken), cred(broker, "api_secret")) });
  const res = await fetchImpl(KITE_SESSION_URL, {
    method: "POST",
    headers: { "X-Kite-Version": "3", "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  const data = await res.json().catch(() => null);
  const accessToken = data && data.data && data.data.access_token;
  if (!res.ok || !accessToken) {
    throw httpError(502, `Kite session exchange failed: ${(data && data.message) || `HTTP ${res.status}`}`);
  }
  await saveBrokerSession(broker, { access_token: accessToken, api_key: apiKey }, { redis, now });
  return { broker_id: String(broker._id), user_id: String(userId) };
}

/** Buy a Groww access token with TOTP (preferred) or the approval checksum. */
export async function requestGrowwToken(broker, { fetchImpl = fetch, now = Date.now(), totp } = {}) {
  const apiKey = cred(broker, "api_key");
  if (!apiKey) throw httpError(400, "Add the Groww api_key to this broker first");
  const totpSecret = cred(broker, "totp_secret");
  const apiSecret = cred(broker, "api_secret");
  let payload;
  if (totp || totpSecret) {
    payload = { key_type: "totp", totp: totp || authenticator.generate(totpSecret) };
  } else if (apiSecret) {
    const timestamp = String(Math.floor(now / 1000));
    payload = { key_type: "approval", checksum: growwApprovalChecksum(apiSecret, timestamp), timestamp };
  } else {
    throw httpError(400, "Add a Groww totp_secret (or api_secret) to this broker first");
  }
  const res = await fetchImpl(GROWW_TOKEN_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", Accept: "application/json", "X-API-VERSION": "1.0" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  const data = await res.json().catch(() => null);
  const token = data && (data.token || data.access_token || (data.payload && (data.payload.token || data.payload.access_token)));
  if (!res.ok || !token) {
    const msg = data && (data.message || (data.error && (data.error.message || data.error.code)));
    throw httpError(502, `Groww token request failed: ${msg || `HTTP ${res.status}`}`);
  }
  return token;
}

export async function connectGroww(brokerId, userId, { totp } = {}, { model = Broker, redis, fetchImpl = fetch, now = Date.now() } = {}) {
  const broker = await ownedBroker(brokerId, userId, "groww", model);
  const token = await requestGrowwToken(broker, { fetchImpl, now, totp });
  const session = await saveBrokerSession(broker, { access_token: token }, { redis, now });
  return { expires_at: session.expires_at };
}

/**
 * Morning refresh for Groww brokers with a TOTP secret: renew any session that
 * is missing or expires within the next hour. One pod per day does it (lock).
 */
export async function refreshGrowwSessions({ model = Broker, redis, fetchImpl = fetch, now = Date.now(), logger = console } = {}) {
  const client = redis || (await readySecretsRedis());
  const brokers = await model.find({ external_broker_id: "groww", "credentials.totp_secret": { $exists: true, $ne: "" } });
  let refreshed = 0;
  for (const broker of brokers) {
    if (!broker.user_id) continue;
    try {
      const raw = await client.get(sessionKey("groww", broker.user_id));
      const current = raw ? JSON.parse(raw) : null;
      if (current && Date.parse(current.expires_at) - now > 60 * 60 * 1000) continue;
      const lockKey = `broker_login_lock:groww:${broker._id}`;
      if ((await client.set(lockKey, "1", { NX: true, EX: 300 })) !== "OK") continue;
      const token = await requestGrowwToken(broker, { fetchImpl, now });
      await saveBrokerSession(broker, { access_token: token }, { redis, now });
      refreshed++;
    } catch (err) {
      logger.error(`[Broker Login] Groww session refresh failed for broker ${broker._id}:`, err.message || err);
    }
  }
  return refreshed;
}

/** True between 07:30 and 09:15 IST, before the market opens. */
export function inGrowwRefreshWindow(ms = Date.now()) {
  const t = new Date(ms + 330 * 60 * 1000).toISOString().slice(11, 16);
  return t >= "07:30" && t <= "09:15";
}
