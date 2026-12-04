// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * What the run ceiling resolves to when a deployment sets it, and where it goes.
 *
 * Config reads each variable once at module scope, so the only way to test a
 * set value is a process that owns its environment: hence this file, and hence
 * the dynamic import below.
 *
 * The ceiling applies, so it must NOT be reported.
 *
 * Sibling environment: config-sandbox-lifetime-refused.test.ts.
 */
import test from "node:test";
import assert from "node:assert/strict";

process.env.AGENT_SANDBOX_MAX_SESSION_DURATION = "48h";

const {
  AGENT_SANDBOX_MAX_SESSION_SECONDS,
  envSettingProblems,
} = await import("../src/config.js");
const { workloadTimeoutSeconds } = await import("../src/sandbox/safe-workload-provider.js");

test("the ceiling is not reported, because it applies", () => {
  const problems = envSettingProblems().filter((p) => p.includes("AGENT_SANDBOX"));
  assert.deepEqual(problems, [], `unexpected: ${problems.join(" | ")}`);
});

test("and the ceiling reaches the workload the provider builds", () => {
  // End to end: env -> config -> seconds -> the field SaFE reads.
  assert.equal(AGENT_SANDBOX_MAX_SESSION_SECONDS, 48 * 3600);
  assert.equal(
    workloadTimeoutSeconds(undefined, AGENT_SANDBOX_MAX_SESSION_SECONDS),
    48 * 3600,
  );
  // And a caller asking for longer than the deployment allows gets the
  // deployment's answer -- the property that makes it a ceiling.
  assert.equal(
    workloadTimeoutSeconds(72 * 3600, AGENT_SANDBOX_MAX_SESSION_SECONDS),
    48 * 3600,
  );
});
