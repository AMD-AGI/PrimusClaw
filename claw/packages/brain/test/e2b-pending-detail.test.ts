// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

// A pending sandbox detail from the control plane carries the workload phase, its
// pods and the platform's whole status text. Read through `e2bDetailAsWorkload`,
// the wait tells a queued sandbox from one admitted but unplaced, and from one
// placed and starting, so the unschedulable and start ceilings apply.

import test from "node:test";
import assert from "node:assert/strict";

process.env.SAFE_API_URL = "http://safe.test";
const { waitForWorkloadReady } = await import("../src/sandbox/workload-wait.js");
const { e2bDetailAsWorkload } = await import("../src/sandbox/e2b-client.js");
const { SandboxProvisionTerminalError } = await import("../src/sandbox/errors.js");

type Body = Record<string, unknown>;

const UNPLACED = "0/7 nodes are available: 3 node(s) had untolerated taint(s), 4 node(s) were unschedulable.";

const pending = (extra: Body): Body => ({ sandboxID: "sbx-1", state: "pending", ...extra });

test("detail: workload phase, pods and status text map to the workload shape", () => {
  const out = e2bDetailAsWorkload(pending({
    queuePosition: 0,
    pendingReason: UNPLACED,
    workloadPhase: "Pending",
    pendingPods: [{ name: "sbx-1-abc", phase: "Pending", node: "n1", hostIP: "10.0.0.1", podIP: "", startTime: "t", containerCount: 2 }],
  }));
  assert.equal(out.phase, "Pending");
  assert.equal(out.message, UNPLACED);
  assert.deepEqual(out.pods, [{
    podId: "sbx-1-abc", phase: "Pending", adminNodeName: "n1", hostIP: "10.0.0.1", podIP: "", startTime: "t",
    containers: [{}, {}],
  }]);
});

test("detail: a running workload short of an address reads as NotReady", () => {
  assert.equal(e2bDetailAsWorkload(pending({ workloadPhase: "Running" })).phase, "NotReady");
  assert.equal(e2bDetailAsWorkload(pending({ workloadPhase: "NotReady" })).phase, "NotReady");
});

test("detail: no workload phase reads as Pending", () => {
  const out = e2bDetailAsWorkload(pending({ queuePosition: 2 }));
  assert.equal(out.phase, "Pending");
  assert.equal(out.queuePosition, 2);
  assert.equal(out.pods, undefined);
});

function scriptedFetch(bodies: Body[]) {
  let i = 0;
  return (async () => {
    const body = bodies[Math.min(i, bodies.length - 1)]!;
    i++;
    return { ok: true, status: 200, json: async () => body };
  }) as unknown as typeof fetch;
}

function fakeClock() {
  let nowMs = 0;
  return {
    now: () => nowMs,
    sleep: async (ms: number) => {
      if (nowMs > 100_000_000) throw new Error("wait did not end within 100000s of fake time");
      nowMs += ms;
    },
  };
}

/** Runs the wait over E2B details and returns the terminal reason. */
async function run(bodies: Body[], o: { unschedulableTimeoutMs?: number; startTimeoutMs?: number }): Promise<string | null> {
  const clock = fakeClock();
  try {
    await waitForWorkloadReady({
      workloadId: "sbx-1", apiKey: "key", logPrefix: "test",
      isReady: (d) => String(d.phase ?? "").toLowerCase() === "running",
      detailUrl: "http://sandbox.test/sandboxes/sbx-1",
      readDetail: e2bDetailAsWorkload,
      unschedulableTimeoutMs: o.unschedulableTimeoutMs,
      deps: {
        fetchImpl: scriptedFetch(bodies), sleepImpl: clock.sleep, nowImpl: clock.now, pollMs: 5000,
        unreadableTimeoutMs: 0, pendingTimeoutMs: 0, startTimeoutMs: o.startTimeoutMs ?? 0,
      },
    });
    return null;
  } catch (e) {
    assert.ok(e instanceof SandboxProvisionTerminalError, `unexpected error: ${String(e)}`);
    return e.reason;
  }
}

test("wait: an admitted sandbox no node takes ends as unschedulable", async () => {
  const reason = await run([pending({ queuePosition: 0, workloadPhase: "NotReady", pendingReason: UNPLACED })], {
    unschedulableTimeoutMs: 60_000,
  });
  assert.equal(reason, "sandbox_unschedulable");
});

test("wait: a placed sandbox that never gets an address ends on the start ceiling", async () => {
  const reason = await run([pending({
    queuePosition: 0, workloadPhase: "Running",
    pendingPods: [{ name: "sbx-1-abc", phase: "Running", node: "n1", hostIP: "10.0.0.1", containerCount: 1 }],
  })], { unschedulableTimeoutMs: 60_000, startTimeoutMs: 120_000 });
  assert.equal(reason, "sandbox_start_timeout");
});

test("wait: a sandbox in the queue is neither unschedulable nor starting", async () => {
  const reason = await run([
    ...Array.from({ length: 100 }, () => pending({ queuePosition: 3, workloadPhase: "Pending", pendingReason: "In queue - insufficient resources" })),
    { sandboxID: "sbx-1", state: "running" },
  ], { unschedulableTimeoutMs: 60_000, startTimeoutMs: 120_000 });
  assert.equal(reason, null);
});
