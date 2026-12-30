import { describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import { encryptSecret, decryptSecret, isEncrypted, parseKey } from "../../utils/secretBox.js";
import {
  getSetupInfo,
  validateCredentialFormat,
  mergeCredentials,
  readCredential,
  maskBroker,
  getSessionStatus,
  listBrokerStatus,
  testBrokerConnection,
  availableCashFrom,
} from "../brokerSetup.js";

const key = crypto.randomBytes(32);
const quiet = { warn() {} };

function fakeRedis(entries = {}) {
  const data = new Map(Object.entries(entries));
  return { get: async (k) => (data.has(k) ? data.get(k) : null) };
}

function fakeFetch(status, body) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  impl.calls = calls;
  return impl;
}

const upstoxToken = (expSec) => jwt.sign({ sub: "u", exp: expSec }, "k");
const NOW = Date.parse("2026-12-07T04:00:00Z"); // 09:30 IST

describe("broker secrets at rest", () => {
  it("TC-BS-001: AES-GCM round trip; plain values pass through; wrong key fails loudly", () => {
    const enc = encryptSecret("my-secret", { key });
    assert.ok(isEncrypted(enc));
    assert.notEqual(enc, encryptSecret("my-secret", { key }), "random IV per value");
    assert.equal(decryptSecret(enc, { key }), "my-secret");
    assert.equal(decryptSecret("plain-old", { key }), "plain-old");
    assert.throws(() => decryptSecret(enc, { key: crypto.randomBytes(32) }), (e) => e.statusCode === 500);
    assert.throws(() => decryptSecret(enc, { key: null }), /BROKER_CREDENTIALS_KEY/);
  });

  it("TC-BS-002: without a key, secrets are stored as they are (cluster keeps working)", () => {
    assert.equal(encryptSecret("abc", { key: null, logger: quiet }), "abc");
    assert.equal(parseKey(""), null);
    assert.equal(parseKey(key.toString("hex")).length, 32);
    assert.equal(parseKey(key.toString("base64")).length, 32);
    assert.throws(() => parseKey("short"), (e) => e.statusCode === 500);
  });
});

describe("credential merge and masking", () => {
  const encrypt = (v) => encryptSecret(v, { key });
  const decrypt = (v) => decryptSecret(v, { key });

  it("TC-BS-003: Zerodha/Groww secrets are encrypted; a blank secret keeps the stored one", () => {
    const first = mergeCredentials("zerodha", {}, { api_key: " abc123 ", api_secret: "s3cret" }, { encrypt });
    assert.equal(first.api_key, "abc123", "the Kite api_key is not a secret");
    assert.ok(isEncrypted(first.api_secret));
    const second = mergeCredentials("zerodha", first, { api_key: "abc123", api_secret: "" }, { encrypt });
    assert.equal(second.api_secret, first.api_secret);
    assert.equal(readCredential({ credentials: second }, "api_secret", { decrypt }), "s3cret");
  });

  it("TC-BS-004: Groww TOTP secrets are normalised (spaces, case) before encryption", () => {
    const c = mergeCredentials("groww", {}, { api_key: "k", totp_secret: "abcd efgh ijkl mnop" }, { encrypt });
    assert.equal(decrypt(c.totp_secret), "ABCDEFGHIJKLMNOP");
    assert.ok(isEncrypted(c.api_key), "the Groww api_key is a bearer credential");
  });

  it("TC-BS-005: Upstox and unknown platforms are never encrypted (UpstoxLogin reads Mongo)", () => {
    const c = mergeCredentials("upstox", {}, { client_id: "id", client_secret: "sec" }, { encrypt });
    assert.equal(c.client_secret, "sec");
    assert.deepEqual(mergeCredentials(undefined, { a: 1, b: 2 }, { b: 3, c: 4 }, { encrypt }), { a: 1, b: 3, c: 4 });
  });

  it("TC-BS-006: responses never carry secrets or access tokens", () => {
    const out = maskBroker({
      _id: "b1",
      external_broker_id: "groww",
      credentials: { api_key: "enc:v1:x", totp_secret: "enc:v1:y", api_secret: "" },
      access_token: "live-token",
    });
    assert.deepEqual(out.credentials, { api_key: "", totp_secret: "", api_secret: "" });
    assert.deepEqual(out.secrets_set, ["api_key", "totp_secret"]);
    assert.equal(out.access_token, "");
    assert.equal(out.connected, true);
    const up = maskBroker({ external_broker_id: "upstox", credentials: { client_id: "id", client_secret: "s", redirect_uri: "r" }, access_token: upstoxToken(Math.floor(Date.now() / 1000) + 3600) });
    assert.deepEqual(up.credentials, { client_id: "id", client_secret: "", redirect_uri: "r" });
    assert.equal(up.token_status, "valid");
    assert.equal(up.access_token, "");
  });

  it("TC-BS-007: format checks catch a bad TOTP secret, a placeholder and a bad Kite key", () => {
    assert.throws(() => validateCredentialFormat("groww", { totp_secret: "123456" }), (e) => e.statusCode === 400 && /base32/.test(e.message));
    assert.throws(() => validateCredentialFormat("zerodha", { api_key: "dummy_key" }), (e) => e.statusCode === 400 && /placeholder/.test(e.message));
    assert.throws(() => validateCredentialFormat("zerodha", { api_key: "Has Spaces" }), (e) => e.statusCode === 400);
    validateCredentialFormat("groww", { totp_secret: "abcd efgh ijkl mnop", api_key: "" });
    validateCredentialFormat("zerodha", { api_key: "abc123xyz", api_secret: "" });
    validateCredentialFormat("someother", { anything: "dummy" });
  });
});

describe("setup info and session status", () => {
  it("TC-BS-008: setup info lists the three brokers and the cluster static IPs", () => {
    const info = getSetupInfo({ BROKER_STATIC_IPS: " 13.0.0.1 , 13.0.0.2" });
    assert.deepEqual(info.static_ips, ["13.0.0.1", "13.0.0.2"]);
    assert.deepEqual(info.platforms.map((p) => p.id), ["upstox", "zerodha", "groww"]);
    const kite = info.platforms.find((p) => p.id === "zerodha");
    assert.equal(kite.redirect_path, "/backtestapp/api/brokers/kite/callback");
    assert.ok(kite.fields.find((f) => f.key === "api_secret").secret);
    assert.deepEqual(getSetupInfo({}).static_ips, []);
  });

  it("TC-BS-009: Zerodha/Groww session state comes from the gateway's Redis session", async () => {
    const broker = { _id: "b1", user_id: "u1", external_broker_id: "zerodha", credentials: {} };
    const at = (iso) => fakeRedis({ "broker_session:zerodha:u1": JSON.stringify({ access_token: "t", expires_at: iso }) });
    assert.equal((await getSessionStatus(broker, { redis: fakeRedis(), now: NOW })).state, "missing");
    assert.equal((await getSessionStatus(broker, { redis: at("2026-12-08T00:30:00Z"), now: NOW })).state, "valid");
    assert.equal((await getSessionStatus(broker, { redis: at("2026-12-07T05:00:00Z"), now: NOW })).state, "expiring");
    assert.equal((await getSessionStatus(broker, { redis: at("2026-12-07T00:30:00Z"), now: NOW })).state, "expired");
    assert.equal((await getSessionStatus(broker, { now: NOW })).state, "unknown");
    const groww = { ...broker, external_broker_id: "groww", credentials: { totp_secret: "enc:v1:x" } };
    assert.equal((await getSessionStatus(groww, { redis: fakeRedis(), now: NOW })).auto_renew, true);
  });

  it("TC-BS-010: the reminder fires only for brokers that LIVE accounts trade through", async () => {
    const brokers = [
      { _id: "b1", name: "Kite", user_id: "u1", external_broker_id: "zerodha", credentials: {} },
      { _id: "b2", name: "Spare", user_id: "u1", external_broker_id: "groww", credentials: {} },
      { _id: "b3", name: "Up", user_id: "u1", external_broker_id: "upstox", access_token: upstoxToken(Math.floor(NOW / 1000) - 10) },
      { _id: "i1", name: "Cobra", is_internal: true },
    ];
    const items = await listBrokerStatus("u1", { brokers, liveAccountCounts: { b1: 1, b3: 2 }, redis: fakeRedis(), now: NOW });
    assert.deepEqual(items.map((i) => [i.broker_id, i.state, i.needs_login]), [
      ["b1", "missing", true],
      ["b2", "missing", false],
      ["b3", "expired", true],
    ]);
  });
});

describe("connection test", () => {
  const session = (platform) => fakeRedis({ [`broker_session:${platform}:u1`]: JSON.stringify({ access_token: "tok", api_key: "kk", expires_at: "2026-12-08T00:30:00Z" }) });

  it("TC-BS-011: Kite funds call uses today's session and reports live balance", async () => {
    const f = fakeFetch(200, { status: "success", data: { available: { live_balance: 12500.5 } } });
    const r = await testBrokerConnection({ user_id: "u1", external_broker_id: "zerodha", credentials: {} }, { redis: session("zerodha"), fetchImpl: f });
    assert.deepEqual(r, { ok: true, available_cash: 12500.5, message: "Zerodha (Kite Connect) is connected" });
    assert.equal(f.calls[0].url, "https://api.kite.trade/user/margins/equity");
    assert.equal(f.calls[0].init.headers.Authorization, "token kk:tok");
  });

  it("TC-BS-012: no session asks for a login; a 403 is reported as a login problem, not thrown", async () => {
    const none = await testBrokerConnection({ user_id: "u1", external_broker_id: "groww", credentials: {} }, { redis: fakeRedis(), fetchImpl: fakeFetch(200, {}) });
    assert.equal(none.ok, false);
    assert.equal(none.step, "login");
    const f = fakeFetch(403, { status: "FAILURE", error: { code: "GA001", message: "Invalid token" } });
    const r = await testBrokerConnection({ user_id: "u1", external_broker_id: "groww", credentials: {} }, { redis: session("groww"), fetchImpl: f });
    assert.equal(r.ok, false);
    assert.equal(r.step, "login");
    assert.match(r.message, /Invalid token/);
    assert.equal(f.calls[0].init.headers.Authorization, "Bearer tok");
  });

  it("TC-BS-013: Upstox uses the stored OAuth token; expired tokens are not sent", async () => {
    const f = fakeFetch(200, { status: "success", data: { equity: { available_margin: 900 } } });
    const valid = await testBrokerConnection({ external_broker_id: "upstox", access_token: upstoxToken(Math.floor(Date.now() / 1000) + 3600) }, { fetchImpl: f });
    assert.equal(valid.ok, true);
    assert.equal(valid.available_cash, 900);
    const expired = await testBrokerConnection({ external_broker_id: "upstox", access_token: upstoxToken(Math.floor(Date.now() / 1000) - 3600) }, { fetchImpl: f });
    assert.equal(expired.step, "login");
    assert.equal(f.calls.length, 1);
    await assert.rejects(testBrokerConnection({ external_broker_id: "angel" }, {}), (e) => e.statusCode === 409);
  });

  it("TC-BS-014: available cash is read from each broker's own field", () => {
    assert.equal(availableCashFrom("groww", { payload: { clear_cash: "450.25" } }), 450.25);
    assert.equal(availableCashFrom("zerodha", { data: {} }), null);
    assert.equal(availableCashFrom("upstox", null), null);
  });
});
