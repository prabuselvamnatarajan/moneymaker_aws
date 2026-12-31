// Phase 6a: broker sessions go to the secrets Redis; notifications and login
// state stay on the main Redis, where their subscribers are.
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { __setRedisClientFactoryForTests, getSecretsRedisClient, getSharedRedisClient } from "../../utils/sharedRedis.js";
import { saveBrokerSession } from "../brokerLogin.js";

function fakeClient(url) {
  const calls = [];
  return {
    url,
    calls,
    isReady: true,
    on() {},
    connect: async () => {},
    quit: async () => {},
    set: async (...a) => { calls.push(["set", ...a]); return "OK"; },
    publish: async (...a) => { calls.push(["publish", ...a]); return 1; },
  };
}

const saved = { REDIS_URL: process.env.REDIS_URL, SECRETS_REDIS_URL: process.env.SECRETS_REDIS_URL };
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  __setRedisClientFactoryForTests(null);
});

describe("secrets Redis", () => {
  it("TC-SEC-029: a broker session is written to the secrets Redis and announced on the main Redis", async () => {
    process.env.REDIS_URL = "redis://main";
    process.env.SECRETS_REDIS_URL = "redis://secrets_rw:pw@redis-secrets:6379";
    const made = [];
    __setRedisClientFactoryForTests(({ url }) => { const c = fakeClient(url); made.push(c); return c; });
    const broker = { external_broker_id: "zerodha", user_id: "u1", save: async () => {} };
    await saveBrokerSession(broker, { access_token: "tok", api_key: "k" }, { now: Date.parse("2026-12-30T10:00:00Z") });
    const secrets = made.find((c) => c.url.includes("redis-secrets"));
    const main = made.find((c) => c.url === "redis://main");
    assert.deepEqual(secrets.calls.map((c) => [c[0], c[1]]), [["set", "broker_session:zerodha:u1"]]);
    assert.deepEqual(main.calls.map((c) => [c[0], c[1]]), [["publish", "broker_updates"]]);
    assert.ok(!main.calls.some((c) => JSON.stringify(c).includes("tok")), "the token never touches the main Redis");
  });

  it("TC-SEC-030: without SECRETS_REDIS_URL (local runs) the shared client is used for both", () => {
    process.env.REDIS_URL = "redis://main";
    delete process.env.SECRETS_REDIS_URL;
    __setRedisClientFactoryForTests(({ url }) => fakeClient(url));
    assert.equal(getSecretsRedisClient(), getSharedRedisClient());
  });
});

describe("leftover tokens in the main Redis", () => {
  it("TC-SEC-031: token and session keys are deleted from the main Redis once the secrets Redis is in use", async () => {
    const { purgeSecretsFromMainRedis } = await import("../../utils/sharedRedis.js");
    const keys = new Set(["redis_upstox_access_token", "redis_upstox_access_token:org", "broker_session:groww:u1", "gw:state:d1", "balance:a1"]);
    const glob = (m) => new RegExp(`^${m.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
    const client = {
      async *scanIterator({ MATCH }) { yield [...keys].filter((k) => glob(MATCH).test(k)); },
      async del(list) { let n = 0; for (const k of list) n += keys.delete(k) ? 1 : 0; return n; },
    };
    process.env.SECRETS_REDIS_URL = "redis://secrets_rw:pw@redis-secrets:6379";
    assert.equal(await purgeSecretsFromMainRedis(client), 3);
    assert.deepEqual([...keys].sort(), ["balance:a1", "gw:state:d1"]);
    delete process.env.SECRETS_REDIS_URL;
    keys.add("redis_upstox_access_token");
    assert.equal(await purgeSecretsFromMainRedis(client), 0, "nothing is removed while tokens still live in the main Redis");
  });
});
