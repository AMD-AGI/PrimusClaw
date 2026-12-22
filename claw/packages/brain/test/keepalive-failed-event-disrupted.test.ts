// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The sandbox failed event says whether the platform took the sandbox.
 *
 * `sandboxStatus` `status: "failed"`, `reason: "sandbox_container_failed"` covers a
 * node the platform took back and the optimizer's own OOM or non-zero exit alike, so a
 * consumer that reads the code alone files an OOM as an infrastructure loss. The event
 * now always carries `disrupted`, read the way the sandbox state reads it
 * (`workloadDisrupted()` on SaFE's workload record, through the provider's status):
 *
 *   D1 a node lost or a preemption: `disrupted: true`
 *   D2 an OOM, a non-zero exit, or an eviction for what the pod used itself:
 *      `disrupted: false`, written out
 *   D3 every route that publishes the event carries it: a live sandbox's ping, an idle
 *      sandbox's expiry probe and its background probe
 *   D4 a verdict that is not read from a workload (a replaced instance) says false
 *   D5 the terminal error a sandbox exec raises carries the same reading
 *
 * The control plane is the real provider behind a stubbed `fetch`, so the field is the
 * one the status carries, not one the test wrote. What `workloadDisrupted()` reads, and
 * that it never reads the top-level message, is pinned by L5 in app-platform-loss.test.ts;
 * the event takes its answer and does not read the workload again.
 */

import "./reclaim-single-reading-env.js";
import "./sandbox-router-env.js";
import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { StringCodec } from "nats";
import type { KV } from "nats";
import {
  runKeepaliveTickForTest,
  resetBackgroundWorkStateForTest,
  unregisterSandbox,
} from "../src/sandbox/keepalive.js";
import { bindHandsKv } from "../src/sandbox/registry.js";
import { bindSandboxProviders } from "../src/sandbox/factory.js";
import { bindSandboxStopRetry } from "../src/sandbox/reaper.js";
import { SandboxInstanceReplacedError } from "../src/sandbox/job-probe.js";
import { SandboxRuntimeTerminalError } from "../src/sandbox/errors.js";
import { E2bSandboxProvider } from "../src/sandbox/e2b-sandbox-provider.js";
import { filterToRegExp } from "./nats-kv-stub.js";
import type { SandboxProvider } from "../src/sandbox/provider.js";

const sc = StringCodec();
const SESSION = "sess-failed-disrupted";
const KEY = `hands.${SESSION}`;
const WORKLOAD = "wl-disrupted";

afterEach(() => {
  resetBackgroundWorkStateForTest();
  unregisterSandbox(SESSION);
});

function storeKv(initial: Record<string, unknown>): KV {
  const store = new Map<string, { value: Uint8Array; revision: number }>();
  store.set(KEY, { value: sc.encode(JSON.stringify(initial)), revision: 5 });
  return {
    async keys(filter = ">") {
      const matched = [...store.keys()].filter((k) => filterToRegExp(filter).test(k));
      return (async function* () { yield* matched; })();
    },
    async get(k: string) {
      const hit = store.get(k);
      return hit ? { key: k, value: hit.value, revision: hit.revision } : null;
    },
    async delete(k: string) { store.delete(k); },
    async put(k: string, value: Uint8Array) {
      const next = (store.get(k)?.revision ?? 0) + 1;
      store.set(k, { value, revision: next });
      return next;
    },
    async update(k: string, value: Uint8Array, rev: number) {
      const hit = store.get(k);
      if (!hit || hit.revision !== rev) {
        const err = new Error("wrong last sequence");
        (err as { code?: string }).code = "BAD_REVISION";
        throw err;
      }
      store.set(k, { value, revision: rev + 1 });
      return rev + 1;
    },
  } as unknown as KV;
}

/** The ended-sandbox detail the control plane answers for a workload that finished with `text`. */
function ended(text: string): Record<string, unknown> {
  return { sandboxID: WORKLOAD, state: "ended", endReason: `workload_finished: workload ${WORKLOAD} phase Failed: ${text}` };
}

const podFailed = (detail: string) => `Pod phase is Failed, details: [${detail}]`;

interface Scenario {
  name: string;
  detail: Record<string, unknown>;
  disrupted: boolean;
}

const SCENARIOS: Scenario[] = [
  {
    name: "node lost",
    detail: ended(podFailed("{\"pod\":\"p\",\"message\":\"NodeLost, Node node-b which was running pod p is unresponsive\"}")),
    disrupted: true,
  },
  {
    name: "preempted",
    detail: ended(podFailed("{\"pod\":\"p\",\"message\":\"DisruptionTarget: PreemptionByScheduler: preempted by a higher-priority pod\"}")),
    disrupted: true,
  },
  {
    name: "OOM killed",
    detail: ended(podFailed("{\"container\":{\"name\":\"main\",\"reason\":\"OOMKilled\",\"exitCode\":137}}")),
    disrupted: false,
  },
  {
    name: "non-zero exit",
    detail: ended(podFailed("{\"container\":{\"name\":\"main\",\"reason\":\"Error\",\"exitCode\":1}}")),
    disrupted: false,
  },
  {
    name: "evicted for what the pod used itself",
    detail: ended(podFailed("{\"pod\":\"p\",\"message\":\"Evicted, The node was low on resource: memory. Container main was using 60Gi, request is 8Gi, has larger consumption of memory.\"}")),
    disrupted: false,
  },
];

type Failed = Record<string, unknown>;

/** Stub the control plane's answer for the sandbox, and give the real provider's `get` to keepalive. */
function withControlPlane(body: () => Record<string, unknown>) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify(body()), { status: 200 })) as typeof fetch;
  const real = new E2bSandboxProvider();
  const stopped: string[] = [];
  const provider = {
    kind: "e2b",
    get: (inst: Parameters<SandboxProvider["get"]>[0], signal?: AbortSignal) => real.get(inst, signal),
    async exec() { return { exitCode: 0, stdout: "", stderr: "" }; },
    async stop(inst: { id?: string }) { stopped.push(String(inst.id ?? "")); },
  } as unknown as SandboxProvider;
  const restoreProviders = bindSandboxProviders({ safeWorkload: provider });
  const restoreRetry = bindSandboxStopRetry({ attempts: 1, delayMs: 0 });
  return {
    stopped,
    restore() {
      restoreRetry();
      restoreProviders();
      globalThis.fetch = realFetch;
    },
  };
}

function enrollment(patch: Record<string, unknown>): Record<string, unknown> {
  return {
    status: "ready",
    provider: "e2b",
    workloadId: WORKLOAD,
    platformKey: "pk",
    namespace: "ns",
    handsUrl: "http://sandbox:9100/mcp",
    token: "tok",
    ...patch,
  };
}

async function eventually(events: Failed[], what: string): Promise<void> {
  for (let i = 0; i < 200 && events.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(events.length > 0, `${what}: no failed event was published`);
}

function assertFailedEvent(events: Failed[], s: Scenario, where: string): void {
  assert.equal(events.length, 1, `${where}: exactly one failed event`);
  const evt = events[0]!;
  assert.equal(evt.type, "sandboxStatus", where);
  assert.equal(evt.status, "failed", where);
  assert.equal(evt.reason, "sandbox_container_failed", where);
  assert.ok(Object.hasOwn(evt, "disrupted"), `${where}: disrupted is always on the event, false written out`);
  assert.equal(evt.disrupted, s.disrupted, `${where}: ${s.name}`);
}

test("D1 D2 a live sandbox that ended: the failed event says whether the platform took it", async () => {
  for (const s of SCENARIOS) {
    const kv = storeKv(enrollment({}));
    bindHandsKv(kv);
    const events: Failed[] = [];
    const cp = withControlPlane(() => s.detail);
    try {
      await runKeepaliveTickForTest({
        kv,
        countActiveShells: async () => 0,
        emitSandboxFailure: async (_sid, evt) => { events.push(evt); },
      });
      assertFailedEvent(events, s, "ping");
    } finally {
      cp.restore();
      resetBackgroundWorkStateForTest();
      unregisterSandbox(SESSION);
    }
  }
});

test("D3 an idle sandbox that ended, found by the expiry probe: the failed event carries disrupted", async () => {
  for (const s of SCENARIOS) {
    const kv = storeKv(enrollment({ keepalive: false, idleSince: 0, quiescedAt: 0 }));
    bindHandsKv(kv);
    const events: Failed[] = [];
    const cp = withControlPlane(() => s.detail);
    try {
      await runKeepaliveTickForTest({
        kv,
        countActiveShells: async () => 0,
        emitSandboxFailure: async (_sid, evt) => { events.push(evt); },
        now: () => 1_000_000,
      });
      assertFailedEvent(events, s, "expiry probe");
      assert.ok(cp.stopped.includes(WORKLOAD), "the ended sandbox is still stopped");
    } finally {
      cp.restore();
      resetBackgroundWorkStateForTest();
      unregisterSandbox(SESSION);
    }
  }
});

test("D3 an idle sandbox that ended, found by the background probe: the failed event carries disrupted", async () => {
  for (const s of SCENARIOS) {
    const now = Date.now();
    const kv = storeKv(enrollment({ keepalive: false, idleSince: now, quiescedAt: now }));
    bindHandsKv(kv);
    const events: Failed[] = [];
    const cp = withControlPlane(() => s.detail);
    try {
      await runKeepaliveTickForTest({
        kv,
        countActiveShells: async () => 0,
        emitSandboxFailure: async (_sid, evt) => { events.push(evt); },
      });
      await eventually(events, s.name);
      assertFailedEvent(events, s, "background probe");
    } finally {
      cp.restore();
      resetBackgroundWorkStateForTest();
      unregisterSandbox(SESSION);
    }
  }
});

test("D4 a replaced instance is not read from a workload: the failed event says disrupted false", async () => {
  const kv = storeKv(enrollment({ keepalive: false, idleSince: 0, quiescedAt: 0, podUid: "pod-1", envdInstanceId: "envd-1" }));
  bindHandsKv(kv);
  const events: Failed[] = [];
  const cp = withControlPlane(() => ({ sandboxID: WORKLOAD, state: "running" }));
  try {
    await runKeepaliveTickForTest({
      kv,
      countActiveShells: async () => {
        throw new SandboxInstanceReplacedError("EnvD instance changed", { instanceId: "envd-1" }, { count: 0, instanceId: "envd-2" });
      },
      emitSandboxFailure: async (_sid, evt) => { events.push(evt); },
      now: () => 1_000_000,
    });
    assert.equal(events.length, 1);
    assert.equal(events[0]?.reason, "sandbox_instance_replaced");
    assert.ok(Object.hasOwn(events[0]!, "disrupted"));
    assert.equal(events[0]?.disrupted, false);
  } finally {
    cp.restore();
  }
});

test("D5 a sandbox exec that finds the workload ended raises a terminal error with the same reading", async () => {
  const realFetch = globalThis.fetch;
  try {
    for (const s of SCENARIOS) {
      globalThis.fetch = (async (url: string | URL | Request) => String(url).includes("/invocations/api/execute")
        ? new Response("not found", { status: 404 })
        : new Response(JSON.stringify(s.detail), { status: 200 })) as typeof fetch;
      const inst = { provider: "e2b", id: WORKLOAD, sandboxName: WORKLOAD, namespace: "ns", handsUrl: "", handsBaseUrl: "", platformKey: "pk" } as const;
      const err = await new E2bSandboxProvider().exec(inst, "true", "5s").then(() => null, (e: unknown) => e);
      assert.ok(err instanceof SandboxRuntimeTerminalError, `${s.name}: a terminal error`);
      assert.equal(err.reason, "sandbox_container_failed", s.name);
      assert.equal(err.disrupted, s.disrupted, s.name);
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});
