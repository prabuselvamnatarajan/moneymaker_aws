import { describe, it, afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";

import Deployment from "../../models/deployment.js";
import StrategyVersion from "../../models/strategyVersion.js";
import "../../models/platformSettings.js";
import AuditEvent from "../../models/auditEvent.js";
import { requireGatewayToken, tokensEqual } from "../../middlewares/gatewayTokenMiddleware.js";
import { getRunSpec, markFailed } from "../gatewayInternal.js";

const PlatformSettings = mongoose.model("PlatformSettings");
const restores = [];
function stub(target, key, value) {
  const original = target[key];
  target[key] = value;
  restores.push(() => { target[key] = original; });
}
afterEach(() => { while (restores.length) restores.pop()(); });
const q = (v) => ({ lean: async () => v, then: (a, b) => Promise.resolve(v).then(a, b) });
const id = () => new mongoose.Types.ObjectId();

function call(headers) {
  const res = { code: 200, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  let passed = false;
  requireGatewayToken({ headers }, res, () => { passed = true; });
  return { passed, code: res.code };
}

describe("Gateway API: token", () => {
  const TOKEN = "g".repeat(40);
  let saved;
  beforeEach(() => { saved = process.env.STRATEGY_GATEWAY_TOKEN; });
  afterEach(() => { if (saved === undefined) delete process.env.STRATEGY_GATEWAY_TOKEN; else process.env.STRATEGY_GATEWAY_TOKEN = saved; });

  it("TC-GWAPI-001: only the gateway's own bearer token gets in", () => {
    process.env.STRATEGY_GATEWAY_TOKEN = TOKEN;
    assert.equal(call({ authorization: `Bearer ${TOKEN}` }).passed, true);
    assert.equal(call({ authorization: `Bearer ${TOKEN}x` }).code, 403);
    assert.equal(call({ authorization: TOKEN }).code, 403);
    assert.equal(call({ "x-service-token": TOKEN }).code, 403);
    assert.equal(call({}).code, 403);
  });

  it("TC-GWAPI-002: refuses everyone when the token is unset or short", () => {
    delete process.env.STRATEGY_GATEWAY_TOKEN;
    assert.equal(call({ authorization: "Bearer " }).code, 503);
    process.env.STRATEGY_GATEWAY_TOKEN = "short";
    assert.equal(call({ authorization: "Bearer short" }).code, 503);
    assert.equal(tokensEqual("a", undefined), false);
  });
});

describe("Gateway API: run spec and failure", () => {
  const dep = {
    _id: id(), user_id: id(), account_id: id(), strategy_id: id(), strategy_version_id: id(),
    current_status: "RUNNING", strategy_mode: "PAPER",
    symbols: [{ symbol: "NIFTY", instrument_token: "NSE|1", tradable: true, user_symbol_id: id() }],
    strategy_params: { qty: 2 },
  };
  const version = { _id: dep.strategy_version_id, version: 3, sdk_version: "1.0.0", compiled_js: "x", compiled_hash: "h", requirements: { timeframes: ["5m"] }, regions: { secret: 1 } };

  it("TC-GWAPI-003: identity comes from the deployment; the version must belong to its strategy", async () => {
    let versionFilter;
    stub(Deployment, "findOne", () => q(dep));
    stub(StrategyVersion, "findOne", (f) => { versionFilter = f; return q(version); });
    stub(PlatformSettings, "findOne", () => q(null));
    const spec = await getRunSpec(String(dep._id));
    assert.equal(spec.user_id, String(dep.user_id));
    assert.equal(spec.account_id, String(dep.account_id));
    assert.equal(String(versionFilter.strategy_id), String(dep.strategy_id));
    assert.deepEqual(spec.symbols, [{ symbol: "NIFTY", instrument_token: "NSE|1", tradable: true }]);
    assert.equal(spec.version.compiled_hash, "h");
    assert.equal(spec.version.regions, undefined, "source regions never leave BackTestApp");
    assert.equal(spec.limits.max_orders_per_day, 200);
  });

  it("TC-GWAPI-004: a non-Studio or unknown deployment is not found", async () => {
    let filter;
    stub(Deployment, "findOne", (f) => { filter = f; return q(null); });
    await assert.rejects(getRunSpec(String(id())), (e) => e.statusCode === 404);
    assert.deepEqual(filter.strategy_version_id, { $ne: null });
    await assert.rejects(getRunSpec("nope"), (e) => e.statusCode === 404);
  });

  it("TC-GWAPI-005: only a running or paused deployment can be failed, with a known reason", async () => {
    await assert.rejects(markFailed(String(dep._id), { reason: "because" }), (e) => e.statusCode === 400);
    let filter; let update;
    stub(Deployment, "findOneAndUpdate", async (f, u) => { filter = f; update = u; return null; });
    assert.deepEqual(await markFailed(String(dep._id), { reason: "timeout", message: "m".repeat(900) }), { changed: false });
    assert.deepEqual(filter.current_status, { $in: ["RUNNING", "PAUSED"] });
    assert.equal(update.$set.current_status, "FAILED");
    assert.equal(update.$set.failure_message.length, 500);
    restores.pop()();
    stub(Deployment, "findOneAndUpdate", async () => ({ ...dep, current_status: "FAILED" }));
    let audited;
    stub(AuditEvent, "create", async (doc) => { audited = doc; });
    stub(Deployment, "find", () => ({ populate() { return this; }, lean: async () => [] }));
    const out = await markFailed(String(dep._id), { reason: "memory" });
    assert.equal(out.changed, true);
    assert.equal(audited.action, "deployment.failed");
    assert.equal(audited.details.reason, "memory");
  });
});
