// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A session's placement binds its multi-node GPU cluster as it binds its Hands sandbox.
 *
 * A multi-node run creates its cluster sandbox before the Hands sandbox, through its own
 * create body. Every pod of that cluster must require the session's node labels too, or the
 * sandbox would wait on the nodes the session named while the GPU workers ran on any node at
 * all. And a placement that does not pass the check must stop the run before the cluster
 * exists, not at the Hands sandbox after it.
 *
 *   M2 the provider's create, against a stand-in control plane, sends them as the
 *      `node-labels` metadata (RayJob and Infera); without them it sends none
 *   M3 a placement that fails the check asks nothing at all
 *   M4 through the run: the cluster the runner opens carries them, and a bad one opens nothing
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { JsMsg, KV } from "nats";
import type { ExecuteRequest } from "@claw/protocol";
import type { Engine } from "../src/agent/index.js";
import type { NatsEmitter } from "../src/events/emitter.js";
import type { TaskRunnerSideEffects } from "../src/tasks/runner.js";

const SESSION = "sess-mn-placement";
const MESSAGE = "msg-mn-placement";
const LABELS = { "example.com/preemptible": "false", "example.com/pool": "reserved" };

/** What the stand-in control plane saw: "METHOD /path". */
const safeCalls: string[] = [];
/** Each cluster create the stand-in sandbox control plane saw. */
const sandboxCreates: Array<Record<string, unknown>> = [];

const safe = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", () => {
    const path = (req.url ?? "").split("?")[0]!;
    safeCalls.push(`${req.method} ${path}`);
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method === "POST" && path === "/sandboxes") {
      sandboxCreates.push(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>);
      // Accepted without an id: ensure ends there ("no sandboxID"). What these tests
      // read is the body the create sent.
      return reply(202, {});
    }
    // A release finds the workload already gone.
    return reply(404, { message: "not found" });
  });
});
await new Promise<void>((resolve) => { safe.listen(0, "127.0.0.1", resolve); });
safe.unref();

// Read once when config.ts loads, hence the dynamic imports below.
process.env.SAFE_API_URL = `http://127.0.0.1:${(safe.address() as AddressInfo).port}`;
process.env.SANDBOX_NAMESPACE = "gpu-ws";
process.env.AUTH_INTERNAL_TOKEN ??= "test-internal-token";
process.env.LOCK_REFRESH_INTERVAL_MS = "1000";

const { E2bMultiNodeProvider } = await import("../src/sandbox/multi-node/e2b-provider.js");
const { SANDBOX_PLACEMENT_INVALID } = await import("../src/sandbox/create-sandbox.js");
const { SandboxProvisionTerminalError } = await import("../src/sandbox/errors.js");
const { bindTaskRunnerDeps, runHandleTask } = await import("../src/tasks/runner.js");
const { activeAbort } = await import("../src/tasks/abort-registry.js");

const RAYJOB = "optimize --nodes 2 --mn-backend rayjob --mn-image img:1";
const INFERA = "optimize --nodes 2 --mn-backend infera --model /models/m --mn-image img:1";

function request(prompt: string, placement?: unknown): ExecuteRequest {
  return {
    session_id: SESSION,
    message_id: MESSAGE,
    workspace_id: "gpu-ws",
    prompt,
    user_id: "u1",
    platform_key: "safe-key",
    ...(placement === undefined ? {} : { placement }),
  } as ExecuteRequest;
}

function reset(): void {
  safeCalls.length = 0;
  sandboxCreates.length = 0;
}

// --- M2 / M3 the provider -------------------------------------------------------

const NODE_LABELS_KEY = "agent-sandbox.io/node-labels";

async function ensureFails(prompt: string, placement?: unknown): Promise<unknown> {
  reset();
  let caught: unknown;
  await new E2bMultiNodeProvider().ensure(SESSION, request(prompt, placement), async () => {})
    .catch((e: unknown) => { caught = e; });
  assert.ok(caught, "ensure succeeded against a control plane that names no sandbox");
  return caught;
}

for (const [kind, prompt] of [["RayJob", RAYJOB], ["Infera", INFERA]] as const) {
  test(`M2 ${kind}: the provider's create sends the session's labels as node-labels`, async () => {
    const err = await ensureFails(prompt, { nodeLabels: LABELS });
    assert.match(String((err as Error).message), /no sandboxID/);
    assert.equal(sandboxCreates.length, 1, "exactly one create went out");
    const metadata = sandboxCreates[0]!.metadata as Record<string, string>;
    assert.equal(metadata[NODE_LABELS_KEY], "example.com/preemptible=false,example.com/pool=reserved");
  });

  test(`M2 ${kind}: without a placement the create sends no node-labels`, async () => {
    for (const placement of [undefined, { nodeLabels: {} }]) {
      await ensureFails(prompt, placement);
      assert.equal(sandboxCreates.length, 1);
      const metadata = sandboxCreates[0]!.metadata as Record<string, string>;
      assert.equal(NODE_LABELS_KEY in metadata, false, JSON.stringify(placement));
    }
  });
}

const BAD: Array<[string, unknown]> = [
  ["the hostname key", { nodeLabels: { "kubernetes.io/hostname": "node-1" } }],
  ["the excluded-nodes key", { nodeLabels: { "excluded-nodes": "node-1" } }],
  ["a value with a space", { nodeLabels: { "example.com/pool": "a b" } }],
  ["not an object", "pool=a"],
];

for (const [label, placement] of BAD) {
  test(`M3 ${label}: refused with its own reason before anything is asked`, async () => {
    const err = await ensureFails(RAYJOB, placement);
    assert.ok(err instanceof SandboxProvisionTerminalError, String(err));
    assert.equal(err.reason, SANDBOX_PLACEMENT_INVALID);
    assert.deepEqual(safeCalls, [], "something was asked for a placement that fails the check");
  });
}

// --- M4 through the run -----------------------------------------------------------

function fakeMsg(): JsMsg {
  return {
    info: { deliveryCount: 1 },
    ack() {}, nak() {}, working() {}, term() {},
  } as unknown as JsMsg;
}

function fakeKv(): KV {
  return {
    async get() { return null; },
    async put() { return 1; },
    async create() { return 1; },
    async update() { return 1; },
    async delete() {},
  } as unknown as KV;
}

/** Side effects that keep the run off the network; counts the Hands sandbox opens. */
function sideEffects(counter: { ensureHands: number }): Partial<TaskRunnerSideEffects> {
  const resolved = <T>(value: T) => (..._a: unknown[]) => Promise.resolve(value) as never;
  return {
    ensureHands: ((..._a: unknown[]) => {
      counter.ensureHands++;
      return Promise.resolve({
        handsUrl: "http://hands.test", created: true, token: "t",
        identity: { provider: "safe-workload", workloadId: "wl-test", platformKey: "pk" },
      });
    }) as never,
    destroyHands: resolved(undefined),
    reapPendingHands: resolved(undefined),
    unregisterSandbox: (() => {}) as never,
    markHandsIdle: (() => Promise.resolve({ outcome: "parked" })) as never,
    syncWorkspaceToS3: resolved({ uploaded: 0, totalFiles: 0, failedCount: 0, exhausted: false, empty: true }),
    syncWorkspaceFromS3: resolved(undefined),
    archiveRunToS3: resolved(undefined),
    copyS3Prefix: resolved({ copied: 0 }),
    postAgentDone: resolved(undefined),
    postTaskRunning: resolved(undefined),
    refreshTaskLock: resolved(undefined),
    releaseTaskLock: resolved(undefined),
    flushTranscript: resolved(undefined),
    makeHandsClient: (() => ({ close: async () => {}, reapShells: async () => 1 })) as never,
  };
}

/** One run of the request through the task runner; returns what it emitted and opened. */
async function run(req: ExecuteRequest): Promise<{ events: Array<Record<string, unknown>>; ensureHands: number }> {
  reset();
  const events: Array<Record<string, unknown>> = [];
  const counter = { ensureHands: 0 };
  const kv = fakeKv();
  const engine: Engine = { async execute() { throw new Error("no engine in this scenario"); } };
  bindTaskRunnerDeps({
    kv, kvCkpt: kv,
    emitter: { async emit(_s: string, e: Record<string, unknown>) { events.push(e); } } as unknown as NatsEmitter,
    engine, sideEffects: sideEffects(counter),
  });
  const abortCtrl = new AbortController();
  const lockKey = `lock.${SESSION}`;
  activeAbort.set(lockKey, abortCtrl);
  await runHandleTask(fakeMsg(), req, SESSION, lockKey, MESSAGE, "u1", abortCtrl);
  return { events, ensureHands: counter.ensureHands };
}

test("M4 the cluster a run opens carries the session's labels", async () => {
  await run(request(RAYJOB, { nodeLabels: LABELS }));
  assert.equal(sandboxCreates.length, 1, `the run did not create its cluster: ${safeCalls.join(", ")}`);
  const metadata = sandboxCreates[0]!.metadata as Record<string, string>;
  assert.equal(metadata["agent-sandbox.io/node-labels"], "example.com/preemptible=false,example.com/pool=reserved");
});

test("M4 a run whose placement fails the check opens no cluster and no sandbox", async () => {
  const r = await run(request(RAYJOB, { nodeLabels: { "kubernetes.io/hostname": "node-1" } }));
  assert.deepEqual(safeCalls.filter((c) => c.startsWith("POST")), [], "a cluster was created");
  assert.deepEqual(sandboxCreates, []);
  assert.equal(r.ensureHands, 0, "the Hands sandbox was opened");
  assert.match(JSON.stringify(r.events), /placement/, "the run did not say why");
});
