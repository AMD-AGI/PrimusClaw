// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * In the SaFE deployment mode a turn is refused (`keylessTurnRefusal`) only for a caller that has no platform key and whose service
 * the operator named to run turns on people's keys (`CLAW_IDENTITY_TOKEN_OWN_KEY_CLIENT_IDS`,
 * `CLAW_IDENTITY_TOKEN_DELEGATED_KEY_CLIENT_IDS`).
 */
import test from "node:test";
import assert from "node:assert/strict";

process.env.CLAW_DEPLOY_MODE = "safe";
process.env.CLAW_IDENTITY_TOKEN_OWN_KEY_CLIENT_IDS = "svc-own";
process.env.CLAW_IDENTITY_TOKEN_DELEGATED_KEY_CLIENT_IDS = "svc-delegated";

const { keylessTurnRefusal } = await import("../src/auth/session-credentials.js");

test("a caller with a platform key, and a request with no caller, are not refused", () => {
  assert.equal(keylessTurnRefusal({ platformKey: "ak-x", delegation: { clientId: "svc-own", actorSub: "svc-own" } }), null);
  assert.equal(keylessTurnRefusal(null), null);
  assert.equal(keylessTurnRefusal(undefined), null);
});

test("a keyless caller of a service named for keys, by either setting, is refused with the word the assistant routes use", () => {
  for (const clientId of ["svc-own", "svc-delegated"]) {
    const refusal = keylessTurnRefusal({ platformKey: "", delegation: { clientId, actorSub: clientId } });
    assert.equal(refusal?.ok, false, clientId);
    assert.equal(refusal?.error, "platform_key_required", clientId);
  }
});

test("a keyless caller that no setting names, whose token is not delegated, or that has no delegation, is not refused", () => {
  assert.equal(keylessTurnRefusal({ platformKey: "", delegation: { clientId: "svc-answers-only", actorSub: "svc-answers-only" } }), null);
  assert.equal(keylessTurnRefusal({ platformKey: "", delegation: { actorSub: "someone" } }), null);
  // a named client's own token, not delegated (no `act`): no service is acting for the person
  assert.equal(keylessTurnRefusal({ platformKey: "", delegation: { clientId: "svc-own" } }), null);
  assert.equal(keylessTurnRefusal({ platformKey: "" }), null);
});
