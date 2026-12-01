// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * What a value that is not a Go duration does.
 *
 * The failure this guards against is silence. The variable is passed through
 * to a backend that applies its own default when the field is absent, which is
 * indistinguishable from the operator never having set anything. So the
 * refusal has to happen here, out loud, and resolve to the same empty string
 * an unset variable does, so no provider invents a third behaviour for
 * "configured but bad".
 *
 * Sibling environment: config-sandbox-lifetime-safe.test.ts (accepted).
 */
import test from "node:test";
import assert from "node:assert/strict";

process.env.AGENT_SANDBOX_MAX_SESSION_DURATION = "forever";

const {
  AGENT_SANDBOX_MAX_SESSION_DURATION,
  AGENT_SANDBOX_MAX_SESSION_SECONDS,
  envSettingProblems,
} = await import("../src/config.js");

test("a refused value resolves to unset, not to the raw string", () => {
  assert.equal(AGENT_SANDBOX_MAX_SESSION_DURATION, "");
  assert.equal(AGENT_SANDBOX_MAX_SESSION_SECONDS, null);
});

test("and it is reported, naming the variable and the value", () => {
  const problems = envSettingProblems();
  const duration = problems.find((p) => p.startsWith("AGENT_SANDBOX_MAX_SESSION_DURATION="));
  assert.ok(duration, `no report for the ceiling: ${problems.join(" | ")}`);
  // The value has to be in the message. "not a positive Go duration" without
  // it sends the reader looking through a ConfigMap for which one it was.
  assert.match(duration!, /forever/);
});
