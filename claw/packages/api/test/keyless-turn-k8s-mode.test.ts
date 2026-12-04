// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Kubernetes (BYOK) mode has no SaFE platform key to ask for: a caller without one is not refused a turn
 * (`keylessTurnRefusal` is for the deployment mode that authenticates to SaFE, as `assertSessionCredentialsForDispatch` is).
 */
import test from "node:test";
import assert from "node:assert/strict";

process.env.CLAW_DEPLOY_MODE = "kubernetes";
process.env.CLAW_IDENTITY_TOKEN_DELEGATED_KEY_CLIENT_IDS = "svc-delegated";

const { keylessTurnRefusal } = await import("../src/auth/session-credentials.js");

test("a caller with no platform key is not refused a turn in kubernetes mode", () => {
  assert.equal(keylessTurnRefusal({ platformKey: "", delegation: { clientId: "svc-delegated", actorSub: "svc-delegated" } }), null);
});
