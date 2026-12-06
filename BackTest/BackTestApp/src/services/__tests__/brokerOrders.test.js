import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { journalUpdate, recordBrokerOrder, STATE_RANK } from "../brokerOrder.js";
import { requiresBalanceCheck, stripBrokerExecutionFields } from "../trade.js";
import {
  nextSessionExpiry, kiteChecksum, growwApprovalChecksum, createKiteLoginUrl, completeKiteLogin,
  requestGrowwToken, refreshGrowwSessions, inGrowwRefreshWindow, sessionKey, brokerLoginReturnUrl } from "../brokerLogin.js";

/** Minimal in-memory model with the forward-only upsert semantics of Mongo's unique index. */
function fakeBrokerOrderModel() {
  const docs = new Map();
  return {
    docs,
    async findOneAndUpdate(filter, update) {
      const id = filter.client_order_id;
      const doc = docs.get(id);
      if (doc && doc.state_rank <= filter.state_rank.$lte) {
        Object.assign(doc, update.$set);
        doc.history.push(update.$push.history);
        return doc;
      }
      if (doc) { const e = new Error("E11000 duplicate key"); e.code = 11000; throw e; }
      const created = { ...update.$setOnInsert, ...update.$set, history: [update.$push.history] };
      docs.set(id, created);
      return created;
    },
    findOne(filter) { return { lean: async () => docs.get(filter.client_order_id) || null }; },
  };
}

const entry = { client_order_id: "c1", broker: "zerodha", broker_ref: "REF", user_id: "u1", account_id: "a1" };

describe("broker order journal", () => {
  it("TC-BO-001: validates entries and keeps only known fields", () => {
    assert.throws(() => journalUpdate({ ...entry, client_order_id: "" }), (e) => e.statusCode === 400);
    assert.throws(() => journalUpdate({ ...entry, state: "WHATEVER" }), (e) => e.statusCode === 400);
    const { set } = journalUpdate({ ...entry, state: "ACCEPTED", ledger_body: { secret: 1 }, reserved: true });
    assert.equal(set.state_rank, STATE_RANK.ACCEPTED);
    assert.equal("ledger_body" in set, false);
  });

  it("TC-BO-002: states only move forward; a late ACCEPTED cannot undo FILLED", async () => {
    const model = fakeBrokerOrderModel();
    assert.equal((await recordBrokerOrder({ ...entry, state: "ACCEPTED" }, { model })).applied, true);
    assert.equal((await recordBrokerOrder({ ...entry, state: "FILLED", filled_quantity: 10 }, { model })).applied, true);
    const late = await recordBrokerOrder({ ...entry, state: "ACCEPTED" }, { model });
    assert.equal(late.applied, false);
    assert.equal(model.docs.get("c1").state, "FILLED");
    assert.equal(model.docs.get("c1").filled_quantity, 10);
  });
});

describe("ledger rules for broker fills", () => {
  it("TC-BO-003: broker fills and forced flattens skip the balance check; plain BUYs do not", () => {
    assert.equal(requiresBalanceCheck({ type_of_order: "BUY" }), true);
    assert.equal(requiresBalanceCheck({ type_of_order: "BUY", broker: "zerodha" }), false);
    assert.equal(requiresBalanceCheck({ type_of_order: "BUY", force_close: true }), false);
    assert.equal(requiresBalanceCheck({ type_of_order: "SELL" }), false);
  });

  it("TC-BO-004: a user cannot claim a broker fill (the field is stripped outside service auth)", () => {
    assert.equal("broker" in stripBrokerExecutionFields({ type_of_order: "BUY", broker: "zerodha" }), false);
  });
});

function fakeRedis() {
  const data = new Map();
  const published = [];
  return {
    data, published,
    async set(k, v, opts = {}) { if (opts.NX && data.has(k)) return null; data.set(k, v); return "OK"; },
    async get(k) { return data.get(k) ?? null; },
    async getDel(k) { const v = data.get(k) ?? null; data.delete(k); return v; },
    async publish(ch, m) { published.push([ch, m]); return 1; },
  };
}

function brokerDoc(fields) {
  return { _id: "b1", user_id: "u1", saved: 0, async save() { this.saved++; return this; }, ...fields };
}

const modelFor = (doc) => ({
  async findById(id) { return id === doc._id ? doc : null; },
  async find() { return [doc]; },
});

const IST_9AM = Date.parse("2026-12-02T09:00:00+05:30");

describe("Zerodha and Groww daily login", () => {
  it("TC-BL-001: sessions expire at the next 06:00 IST", () => {
    assert.equal(nextSessionExpiry(IST_9AM).toISOString(), "2026-12-03T00:30:00.000Z");
    assert.equal(nextSessionExpiry(Date.parse("2026-12-02T05:00:00+05:30")).toISOString(), "2026-12-02T00:30:00.000Z");
  });

  it("TC-BL-002: checksums follow the documented recipes", () => {
    assert.match(kiteChecksum("k", "r", "s"), /^[0-9a-f]{64}$/);
    assert.notEqual(kiteChecksum("k", "r", "s"), kiteChecksum("k", "r2", "s"));
    assert.match(growwApprovalChecksum("s", "1700000000"), /^[0-9a-f]{64}$/);
  });

  it("TC-BL-003: Kite login uses a one-time state and stores the session for the gateway", async () => {
    const redis = fakeRedis();
    const broker = brokerDoc({ external_broker_id: "zerodha", credentials: { api_key: "key1", api_secret: "sec1" } });
    const model = modelFor(broker);
    const url = new URL(await createKiteLoginUrl("b1", "u1", { model, redis }));
    assert.equal(url.searchParams.get("api_key"), "key1");
    const state = url.searchParams.get("redirect_params").replace("state=", "");
    let sent;
    const fetchImpl = async (u, init) => { sent = { u, body: new URLSearchParams(init.body) }; return { ok: true, status: 200, json: async () => ({ status: "success", data: { access_token: "AT1" } }) }; };
    await completeKiteLogin({ request_token: "rt", state, status: "success" }, { model, redis, fetchImpl, now: IST_9AM });
    assert.equal(sent.body.get("checksum"), kiteChecksum("key1", "rt", "sec1"));
    const session = JSON.parse(redis.data.get(sessionKey("zerodha", "u1")));
    assert.deepEqual(session, { access_token: "AT1", api_key: "key1", expires_at: "2026-12-03T00:30:00.000Z" });
    assert.equal(broker.access_token, "AT1");
    await assert.rejects(completeKiteLogin({ request_token: "rt", state }, { model, redis, fetchImpl }), (e) => e.statusCode === 400, "state is single use");
  });

  it("TC-BL-004: only the owner can start a login, and only for a Zerodha broker", async () => {
    const redis = fakeRedis();
    const model = modelFor(brokerDoc({ external_broker_id: "zerodha", credentials: { api_key: "k", api_secret: "s" } }));
    await assert.rejects(createKiteLoginUrl("b1", "someone-else", { model, redis }), (e) => e.statusCode === 404);
    const groww = modelFor(brokerDoc({ external_broker_id: "groww", credentials: {} }));
    await assert.rejects(createKiteLoginUrl("b1", "u1", { model: groww, redis }), (e) => e.statusCode === 409);
  });

  it("TC-BL-005: Groww token by TOTP, refreshed in the morning window only when due", async () => {
    const redis = fakeRedis();
    const broker = brokerDoc({ external_broker_id: "groww", credentials: { api_key: "gk", totp_secret: "JBSWY3DPEHPK3PXP" } });
    const calls = [];
    const fetchImpl = async (u, init) => { calls.push(JSON.parse(init.body)); return { ok: true, status: 200, json: async () => ({ token: `GT${calls.length}` }) }; };
    assert.equal(await requestGrowwToken(broker, { fetchImpl }), "GT1");
    assert.equal(calls[0].key_type, "totp");
    assert.match(calls[0].totp, /^\d{6}$/);
    const quiet = { error() {} };
    assert.equal(await refreshGrowwSessions({ model: modelFor(broker), redis, fetchImpl, now: IST_9AM, logger: quiet }), 1);
    assert.equal(JSON.parse(redis.data.get(sessionKey("groww", "u1"))).access_token, "GT2");
    assert.equal(await refreshGrowwSessions({ model: modelFor(broker), redis, fetchImpl, now: IST_9AM, logger: quiet }), 0, "fresh session is kept");
    assert.equal(inGrowwRefreshWindow(Date.parse("2026-12-02T07:45:00+05:30")), true);
    assert.equal(inGrowwRefreshWindow(Date.parse("2026-12-02T10:00:00+05:30")), false);
  });

  it("TC-BL-006: Groww approval checksum is used without a TOTP secret; failures are 502", async () => {
    const broker = brokerDoc({ external_broker_id: "groww", credentials: { api_key: "gk", api_secret: "sec" } });
    let body;
    const ok = async (u, init) => { body = JSON.parse(init.body); return { ok: true, status: 200, json: async () => ({ token: "T" }) }; };
    await requestGrowwToken(broker, { fetchImpl: ok, now: 1700000000000 });
    assert.deepEqual(body, { key_type: "approval", checksum: growwApprovalChecksum("sec", "1700000000"), timestamp: "1700000000" });
    const bad = async () => ({ ok: false, status: 401, json: async () => ({ error: { code: "GA001", message: "bad key" } }) });
    await assert.rejects(requestGrowwToken(broker, { fetchImpl: bad }), (e) => e.statusCode === 502 && /bad key/.test(e.message));
  });
});

describe("broker login return page", () => {
  it("TC-BL-007: Kite sends the browser to the UI Brokers page, not / (whose redirect drops the query)", () => {
    assert.equal(brokerLoginReturnUrl({ broker: "zerodha", broker_login: "connected" }, "/backtest-ui/"), "/backtest-ui/?broker=zerodha&broker_login=connected");
    assert.equal(brokerLoginReturnUrl({ broker: "zerodha", broker_login: "failed" }, "/x?a=1"), "/x?a=1&broker=zerodha&broker_login=failed");
    const saved = process.env.BROKER_LOGIN_RETURN_URL;
    delete process.env.BROKER_LOGIN_RETURN_URL;
    assert.ok(brokerLoginReturnUrl({ broker_login: "connected" }).startsWith("/backtest-ui/?"));
    if (saved !== undefined) process.env.BROKER_LOGIN_RETURN_URL = saved;
  });
});
