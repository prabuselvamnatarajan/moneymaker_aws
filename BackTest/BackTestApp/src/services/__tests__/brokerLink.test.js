import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  assertAccountBrokerChangeAllowed,
  assertBrokerPlatformChangeAllowed,
  assertBrokerOwnership,
} from "../brokerLink.js";

const counts = ({ deployments = {}, positions = {}, accountsByBroker = {} } = {}) => ({
  activeDeployments: async (id) => deployments[id] || 0,
  openPositions: async (id) => positions[id] || 0,
  liveAccountsForBroker: async (id) => accountsByBroker[id] || [],
});

describe("account broker link rules", () => {
  it("allows a broker change on an idle account", async () => {
    await assertAccountBrokerChangeAllowed("a1", counts());
  });

  it("refuses a broker change while deployments are active", async () => {
    await assert.rejects(
      assertAccountBrokerChangeAllowed("a1", counts({ deployments: { a1: 2 } })),
      (e) => e.statusCode === 409 && /2 active deployment/.test(e.message)
    );
  });

  it("refuses a broker change while positions are open", async () => {
    await assert.rejects(
      assertAccountBrokerChangeAllowed("a1", counts({ positions: { a1: 1 } })),
      (e) => e.statusCode === 409 && /1 open position/.test(e.message)
    );
  });

  it("refuses a platform change on a broker whose LIVE account is trading", async () => {
    const c = counts({ accountsByBroker: { b1: ["a1", "a2"] }, deployments: { a2: 1 } });
    await assert.rejects(assertBrokerPlatformChangeAllowed("b1", c), (e) => e.statusCode === 409);
    await assertBrokerPlatformChangeAllowed("b2", c);
  });

  it("only lets a user link their own external broker", () => {
    assertBrokerOwnership({ is_internal: false, user_id: "u1" }, "u1");
    assertBrokerOwnership({ is_internal: true }, "u2");
    assertBrokerOwnership({ is_internal: false, user_id: "u1" }, "u2", true);
    assert.throws(() => assertBrokerOwnership({ is_internal: false, user_id: "u1" }, "u2"), (e) => e.statusCode === 403);
  });
});
