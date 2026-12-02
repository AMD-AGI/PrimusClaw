// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

// What an aborted multi-node wait does to the cluster, and what its wait
// ceiling is by default. The run's signal also fires for a graceful restart and
// for a successor taking the run over; the redelivered or successor run adopts
// the cluster through its idempotency key, so only a cancel may delete it. The
// control plane reports a cluster as pending until every role has its pods, so
// Brain sets no ceiling of its own unless configured and leaves the bound to
// the cluster template's pending timeout.

import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { ExecuteRequest } from "@claw/protocol";
import type { WorkloadWaitDeps } from "../src/sandbox/workload-wait.js";

process.env.SAFE_API_URL = "http://safe.test";
const { E2bMultiNodeProvider } = await import("../src/sandbox/multi-node/e2b-provider.js");
const { resolveTopology } = await import("../src/sandbox/multi-node/prompt-flags.js");
const { SandboxProvisionTerminalError } = await import("../src/sandbox/errors.js");

const spec = resolveTopology({
  prompt: "train --nodes 2 --mn-backend rayjob --mn-image img:1",
} as ExecuteRequest)!;

function recordSafe(t: TestContext, reply: (method: string) => Response) {
  const seen: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const method = String(init?.method ?? "GET");
    seen.push(method);
    return reply(method);
  }) as typeof globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  return seen;
}

function clock() {
  let now = 0;
  return {
    now: () => now,
    sleep: async (ms: number) => {
      if (now > 100_000_000) throw new Error("wait did not end");
      now += ms;
    },
  };
}

const notReady = () => new Response(JSON.stringify({ sandboxID: "sbx-mn", state: "pending" }), { status: 200 });
const running = () => new Response(JSON.stringify({
  sandboxID: "sbx-mn",
  state: "running",
  cluster: { kind: "RayJob", roles: { head: [{ name: "rc-head-abc", ip: "10.0.0.1" }] } },
}), { status: 200 });

function wait(opts: { signal?: AbortSignal; reclaimOnAbort?: () => boolean; sleepAborts?: AbortController; deps?: Partial<WorkloadWaitDeps> }) {
  const c = clock();
  let polls = 0;
  return new E2bMultiNodeProvider().waitForCluster(
    "sess", "sbx-mn", "key", "ws", spec, async () => {},
    {
      sleepImpl: async (ms) => {
        if (++polls === 2) opts.sleepAborts?.abort(new Error("stop"));
        await c.sleep(ms);
      },
      nowImpl: c.now, pollMs: 5000, unreadableTimeoutMs: 0, ...opts.deps,
    },
    opts.signal,
    opts.reclaimOnAbort,
  );
}

test("a cancel during the wait deletes the cluster", { timeout: 5000 }, async (t) => {
  const seen = recordSafe(t, (m) => (m === "DELETE" ? new Response(null, { status: 204 }) : notReady()));
  const ctl = new AbortController();
  await assert.rejects(
    wait({ signal: ctl.signal, sleepAborts: ctl, reclaimOnAbort: () => true }),
    (e: unknown) => e instanceof SandboxProvisionTerminalError && e.reason === "sandbox_wait_interrupted",
  );
  assert.ok(seen.includes("DELETE"), `requests: ${seen.join(",")}`);
});

test("an abort that is not a cancel (restart or lease loss) leaves the cluster alone", { timeout: 5000 }, async (t) => {
  const seen = recordSafe(t, (m) => (m === "DELETE" ? new Response(null, { status: 204 }) : notReady()));
  const ctl = new AbortController();
  await assert.rejects(
    wait({ signal: ctl.signal, sleepAborts: ctl, reclaimOnAbort: () => false }),
    (e: unknown) => e instanceof SandboxProvisionTerminalError && e.reason === "sandbox_wait_interrupted",
  );
  assert.ok(!seen.includes("DELETE"), `the cluster must not be deleted: ${seen.join(",")}`);
});

test("by default a multi-node cluster is not given up on for starting slowly", { timeout: 5000 }, async (t) => {
  // Three hours of pending, then running: Brain adds no ceiling of its own.
  let polls = 0;
  const seen = recordSafe(t, (m) => {
    if (m === "DELETE") return new Response(null, { status: 204 });
    return ++polls > 2160 ? running() : notReady();
  });
  const detail = await wait({});
  assert.equal(detail.phase, "Running");
  assert.ok(!seen.includes("DELETE"));
});

test("a configured multi-node wait ceiling still ends the wait, deleting the cluster", { timeout: 5000 }, async (t) => {
  const seen = recordSafe(t, (m) => (m === "DELETE" ? new Response(null, { status: 204 }) : notReady()));
  await assert.rejects(
    wait({ deps: { pendingTimeoutMs: 600_000 } }),
    (e: unknown) => e instanceof SandboxProvisionTerminalError && e.reason === "sandbox_pending_timeout",
  );
  assert.ok(seen.includes("DELETE"));
});
