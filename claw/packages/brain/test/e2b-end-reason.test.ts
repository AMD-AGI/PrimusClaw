// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

// The end reasons the sandbox control plane writes for an ended async sandbox,
// as the workload wait reads them through `e2bDetailAsWorkload`.

import test from "node:test";
import assert from "node:assert/strict";

const { e2bDetailAsWorkload } = await import("../src/sandbox/e2b-client.js");
const { classifyWorkloadTerminalReason } = await import("../src/sandbox/errors.js");

const ended = (endReason: string) => e2bDetailAsWorkload({ sandboxID: "sbx-1", state: "ended", endReason });

const CASES: Array<[string, string, string]> = [
  ["pending_timeout: not running after 15m0s (pendingTimeoutSec=900)", "Failed", "sandbox_pending_timeout"],
  ["pending_timeout: not running after 3h0m0s (pendingTimeoutSec=10800): workload sbx-1 is Failed: OOMKilled", "Failed", "sandbox_pending_timeout"],
  ["sandbox_refused: admission webhook \"vpod.kb.io\" denied the request: privileged", "Failed", "sandbox_rejected"],
  ["killed", "Stopped", "sandbox_gone"],
  ["reclaimed", "Failed", "sandbox_gone"],
  ["missing", "Failed", "sandbox_gone"],
  ["create_failed", "Failed", "sandbox_workload_terminal"],
  ["sandbox_create_failed: workload sbx-1 is Failed: the workload has timed out", "Failed", "sandbox_workload_terminal"],
  ["sandbox_create_failed: workload sbx-1 is Failed: container main terminated, exitCode=137", "Failed", "sandbox_container_failed"],
  ["something new", "Failed", "sandbox_workload_terminal"],
  ["workload_finished: workload sbx-1 phase Stopped: the workload has timed out", "Failed", "sandbox_timed_out"],
  ["workload_finished: workload sbx-1 phase Failed: Pod phase is Failed, details: [{\"container\":{\"reason\":\"OOMKilled\",\"exitCode\":137}}]", "Failed", "sandbox_container_failed"],
  ["workload_finished: workload sbx-1 phase Failed", "Failed", "sandbox_workload_terminal"],
];

for (const [endReason, phase, code] of CASES) {
  test(`end reason ${JSON.stringify(endReason.slice(0, 40))} reads as ${phase} / ${code}`, () => {
    const detail = ended(endReason);
    assert.equal(detail.phase, phase);
    assert.equal(detail.message, endReason);
    assert.equal(classifyWorkloadTerminalReason(detail), code);
  });
}

test("a SaFE workload detail without an end reason keeps its own classification", () => {
  assert.equal(classifyWorkloadTerminalReason({ phase: "Stopped", message: "the workload has timed out" }), "sandbox_timed_out");
});

// The fields of an ended sandbox detail: `endReason` says whether it ran until
// its deadline, and `endPod` how its pod ended.

const endedWith = (endReason: string, fields: Record<string, unknown>) =>
  e2bDetailAsWorkload({ sandboxID: "sbx-1", state: "ended", endReason, ...fields });

const FIELD_CASES: Array<[string, string, Record<string, unknown>, string]> = [
  ["a sandbox that ran until its deadline", "expired", {}, "sandbox_timed_out"],
  ["a deadline ahead of the pod", "expired",
    { endPod: { name: "p-0", phase: "Failed", exitCode: 137 } }, "sandbox_timed_out"],
  ["a removed Workload, whatever its times", "missing",
    { endAt: "2026-11-09T03:15:00Z", timeoutAt: "2026-11-09T03:15:00Z" }, "sandbox_gone"],
  ["a timed out Workload ahead of the pod", "workload_finished: workload sbx-1 phase Stopped: the workload has timed out",
    { endPod: { name: "p-0", phase: "Failed", exitCode: 137 } }, "sandbox_timed_out"],
  ["a failed pod whose text names another timeout", "workload_finished: workload sbx-1 phase Failed: HTTP request timeout",
    { endPod: { name: "p-0", phase: "Failed", exitCode: 1, reason: "Error" } }, "sandbox_container_failed"],
  ["a pod that failed", "workload_finished: workload sbx-1 phase Failed",
    { endPod: { name: "p-0", phase: "Failed", exitCode: 137, reason: "OOMKilled" } }, "sandbox_container_failed"],
  ["a pod whose container exited non-zero", "workload_finished: workload sbx-1 phase Failed",
    { endPod: { name: "p-0", phase: "Running", exitCode: 1, reason: "Error" } }, "sandbox_container_failed"],
  ["a failed pod without a container exit", "workload_finished: workload sbx-1 phase Failed",
    { endPod: { name: "p-0", phase: "Failed", message: "evicted" } }, "sandbox_container_failed"],
  ["a pod that exited 0", "workload_finished: workload sbx-1 phase Succeeded",
    { endPod: { name: "p-0", phase: "Succeeded", exitCode: 0, reason: "Completed" } }, "sandbox_envd_exited"],
  ["a pod that says nothing, whatever the text", "workload_finished: workload sbx-1 phase Failed: container main terminated, exitCode=137",
    { endPod: { name: "p-0", phase: "Running" } }, "sandbox_workload_terminal"],
  ["a failed create with its pod", "sandbox_create_failed: workload sbx-1 is Failed",
    { endPod: { name: "p-0", phase: "Failed", exitCode: 137, reason: "OOMKilled" } }, "sandbox_container_failed"],
  ["a pending timeout ahead of the pod", "pending_timeout: not running after 15m0s (pendingTimeoutSec=900)",
    { endPod: { name: "p-0", phase: "Failed", exitCode: 137, reason: "OOMKilled" } }, "sandbox_pending_timeout"],
];

for (const [name, endReason, fields, code] of FIELD_CASES) {
  test(`detail fields: ${name} reads as ${code}`, () => {
    assert.equal(classifyWorkloadTerminalReason(endedWith(endReason, fields)), code);
  });
}
