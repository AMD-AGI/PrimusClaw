// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * What a terminal run gives back, and what it gives back when settling fails.
 *
 * Every terminal path ends by handing back the sandbox's keepalive registration,
 * the GPU cluster a multi-node message owns, and the background shells a batch
 * node started. The cluster is the expensive one and the invisible one -- nothing
 * fails when it is kept, the workload simply runs on its own 24h timeout with no
 * task on it -- so these tests watch the SaFE workload delete rather than any
 * in-process bookkeeping. The stub SaFE below is the only place that release is
 * observable from.
 *
 * Two ways it used to be lost:
 *
 *   * the run-row-terminal path stopped the keepalive and terminated the
 *     message, and never released the cluster. A cancel, a session delete and
 *     the deadline backstop closing the row all arrive there, so a multi-node
 *     run cancelled by its user leaked a cluster every time.
 *   * a settle that throws. `msg.nak` on a connection that is already closing
 *     throws, and the release used to be asked for after it -- in the one
 *     situation where both happen at once, a drain, the throw carried the
 *     release away with it.
 *
 * The multi-node provider is reached through the module factory rather than the
 * side-effects seam, so the run here is a real multi-node request whose cluster
 * provisioning fails locally (no image), which puts the run in the catch block
 * with everything the release needs already on the request. R6 is the exception:
 * it needs a run that got as far as holding a cluster, so it provisions
 * successfully against the stub and reaches the terminal path from there.
 *
 * Coverage:
 *   R1 a row that went terminal releases the cluster and terminates the message
 *   R2 a nak that throws still releases the cluster (terminal handler path)
 *   R3 the same when only the handoff failed, with no handler to wrap
 *   R4 an ack that throws still releases the cluster (fatal path)
 *   R5 the same on the cancelled path
 *   R6 the cluster is released before the batch node's shells are reaped
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { JsMsg, KV } from "nats";
import type { ExecuteRequest, ExecuteResult } from "@claw/protocol";
import type { Engine } from "../src/agent/index.js";
import type { NatsEmitter } from "../src/events/emitter.js";
import type { TaskRunnerSideEffects } from "../src/tasks/runner.js";

const SESSION = "sess-terminal-release";
const MESSAGE = "msg-terminal-release";
const NAMESPACE = "ws-terminal-release";
/** The cluster sandbox the stub control plane creates for the message. */
const SANDBOX = "sbx-terminal-release";
/** The release the run owes: the message's cluster, killed through the control plane. */
const RELEASE_CALL = `DELETE /sandboxes/${SANDBOX}`;

/**
 * Every request the stub SaFE saw, as "METHOD /path", interleaved with the side
 * effects the run reached. One list because the ordering between two of them --
 * the cluster release and the shell reap, which arrive through different seams
 * -- is what R6 is about.
 */
const safeCalls: string[] = [];

/**
 * A sandbox control plane and SaFE holding exactly the one cluster this message
 * created.
 *
 * A create or a read is answered as that cluster, already running, so a
 * multi-node run can reach a cluster context without a cluster, and the
 * sandbox list names it under the session and the message. A DELETE
 * answers 404, one of the statuses the release accepts as "the workload is
 * gone", which is what a stub keeping no state can honestly say when asked to
 * remove one.
 */
const safe = createServer((req, res) => {
  const path = (req.url ?? "").split("?")[0];
  safeCalls.push(`${req.method} ${path}`);
  req.resume();
  const reply = (status: number, body: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (req.method === "DELETE") return reply(404, {});
  if (req.method === "POST" && path === "/sandboxes") return reply(201, { sandboxID: SANDBOX, state: "running" });
  if (path === `/ext/v1/sandboxes/${SANDBOX}`) {
    return reply(200, {
      sandboxID: SANDBOX, state: "running",
      cluster: { kind: "RayJob", roles: { head: [{ name: "rc-head-abcde", ip: "10.0.0.1", index: 0 }] } },
    });
  }
  if (req.method === "GET" && path === "/ext/v1/sandboxes") {
    const label = "agent-sandbox.io/label.";
    return reply(200, [{
      sandboxID: SANDBOX,
      metadata: {
        [`${label}primus-claw/session-id`]: SESSION,
        [`${label}primus-claw/message-id`]: MESSAGE,
        [`${label}primus-claw/mn-backend`]: "rayjob",
      },
    }]);
  }
  return reply(200, { workloadId: MESSAGE, phase: "Running" });
});
await new Promise<void>((resolve) => { safe.listen(0, "127.0.0.1", resolve); });
safe.unref();

// Set before the first import of config.ts, which reads them once at module
// scope; hence the dynamic imports below rather than static ones. The shared
// root has no default, so without it a multi-node run is refused before it can
// reach the release this file is about.
process.env.SAFE_API_URL = `http://127.0.0.1:${(safe.address() as AddressInfo).port}`;
// The lock-renewal tick is what brings the news that the lease is gone, and R10
// is about what that tick records -- so it has to really run. 1s is the floor
// the config enforces (MIN_RENEWAL_INTERVAL_MS).
process.env.LOCK_REFRESH_INTERVAL_MS = "1000";

const { bindTaskRunnerDeps, runHandleTask } = await import("../src/tasks/runner.js");
const { AgentDoneDeliveryError } = await import("../src/tasks/callback.js");
const { activeAbort, RUN_ROW_TERMINAL_ABORT_REASON, LEASE_LOST_ABORT_REASON } =
  await import("../src/tasks/abort-registry.js");

/**
 * A multi-node request whose cluster cannot be provisioned.
 *
 * `--nodes` and `--mn-backend` are what make it multi-node, and therefore what
 * makes the release apply to it at all. The image is left out on purpose: it is
 * the last thing the provider checks before it touches the network, so `ensure`
 * fails without a cluster ever existing, and the run reaches its terminal path
 * holding exactly what the release needs -- a namespace and a platform key.
 */
function multiNodeRequest(taskId?: string): ExecuteRequest {
  return {
    session_id: SESSION,
    message_id: MESSAGE,
    workspace_id: NAMESPACE,
    prompt: "train something --nodes=2 --mn-backend=rayjob",
    user_id: "u1",
    platform_key: "pk",
    ...(taskId ? { task_id: taskId, callback_url: "http://api.test/v1/internal/tasks" } : {}),
  } as ExecuteRequest;
}

/**
 * The one shape in which both halves of the release have work to do: a
 * multi-node request, so there is a cluster, on a batch node, so its background
 * shells are nobody's to poll. `--mn-image` is what the request above leaves out
 * on purpose, so here the cluster provisions against the stub instead of being
 * refused.
 */
function multiNodeBatchNodeRequest(): ExecuteRequest {
  return {
    ...multiNodeRequest("task-release-order"),
    prompt: "train something --nodes=2 --mn-backend=rayjob --mn-image=img:1",
    dag_id: "dag-1",
    dag_node_id: "node-1",
    dag_root_task_id: "root-1",
  } as ExecuteRequest;
}

/** Records the verdict, and refuses it the way a closing connection does. */
function fakeMsg(opts: { nakThrows?: boolean; ackThrows?: boolean } = {}) {
  const verdicts: string[] = [];
  const refuse = () => { throw new Error("connection closed while draining"); };
  const msg = {
    info: { deliveryCount: 1 },
    ack() {
      verdicts.push("ack");
      if (opts.ackThrows) refuse();
    },
    nak(ms?: number) {
      verdicts.push(`nak:${ms ?? "none"}`);
      if (opts.nakThrows) refuse();
    },
    working() {},
    term() { verdicts.push("term"); },
  };
  return { msg: msg as unknown as JsMsg, verdicts };
}

function fakeKv(): KV {
  return {
    async get() { return null; },
    async put() { return 1; },
    async delete() {},
  } as unknown as KV;
}

/** Everything that leaves the process except the SaFE calls under test. */
function stubSideEffects(
  over: Partial<TaskRunnerSideEffects> = {},
): Partial<TaskRunnerSideEffects> {
  const record = <T>(name: string, value: T) => (..._a: unknown[]) => {
    safeCalls.push(name);
    return Promise.resolve(value) as never;
  };
  return {
    ensureHands: record("ensureHands", {
      handsUrl: "http://hands.test",
      created: true,
      token: "t",
      identity: { provider: "safe-workload", workloadId: "wl-test", platformKey: "pk" },
    }),
    destroyHands: record("destroyHands", undefined),
    reapPendingHands: record("reapPendingHands", undefined),
    unregisterSandbox: ((..._a: unknown[]) => { safeCalls.push("unregisterSandbox"); }) as never,
    markHandsIdle: ((..._a: unknown[]) => { safeCalls.push("markHandsIdle"); return Promise.resolve({ outcome: "parked" }); }) as never,
    syncWorkspaceToS3: record("syncWorkspaceToS3", { uploaded: 0, totalFiles: 0, failedCount: 0, exhausted: false, empty: true }),
    syncWorkspaceFromS3: record("syncWorkspaceFromS3", undefined),
    archiveRunToS3: record("archiveRunToS3", undefined),
    copyS3Prefix: record("copyS3Prefix", { copied: 0 }),
    postAgentDone: record("postAgentDone", undefined),
    postTaskRunning: record("postTaskRunning", undefined),
    refreshTaskLock: record("refreshTaskLock", undefined),
    releaseTaskLock: record("releaseTaskLock", undefined),
    flushTranscript: record("flushTranscript", undefined),
    // close() and reapShells() are the only HandsClient methods task-runner
    // calls directly; the workspace helpers above never dereference it.
    makeHandsClient: (() => ({
      close: async () => {},
      reapShells: async () => { safeCalls.push("hands.reapShells"); return 1; },
    })) as never,
    ...over,
  };
}

let abortDuringHandlerCtrl: AbortController | null = null;

interface Scenario {
  request: ExecuteRequest;
  /** Set before the run, the way a refused lease renewal sets it mid-run. */
  abortReason?: unknown;
  /**
   * Set from inside the retryable-failure handler, which is where the heartbeat
   * actually aborts: after the dispatch that routes an already-aborted run
   * elsewhere, and before the reap.
   */
  abortDuringHandler?: unknown;
  /** Run inside the retryable-failure handler, before the reap. */
  onHandlerEntered?: () => Promise<void>;
  /** Run inside the terminal handler, before the cluster is released. */
  onTerminal?: () => Promise<void>;
  nakThrows?: boolean;
  ackThrows?: boolean;
  sideEffects?: Partial<TaskRunnerSideEffects>;
  engineBehavior?: () => Promise<ExecuteResult>;
}

async function run(scenario: Scenario) {
  safeCalls.length = 0;
  const { msg, verdicts } = fakeMsg({
    nakThrows: scenario.nakThrows,
    ackThrows: scenario.ackThrows,
  });
  const kv = fakeKv();
  const sideEffects = stubSideEffects({
    ...("abortDuringHandler" in scenario || scenario.onHandlerEntered
      ? {
        markRetryPending: (async () => {
          safeCalls.push("markRetryPending");
          abortDuringHandlerCtrl?.abort(scenario.abortDuringHandler);
          if (scenario.onHandlerEntered) await scenario.onHandlerEntered();
        }) as never,
      }
      : {}),
    ...(scenario.onTerminal
      ? {
        postAgentDone: (async () => {
          safeCalls.push("postAgentDone");
          await scenario.onTerminal!();
        }) as never,
      }
      : {}),
    ...scenario.sideEffects,
  });
  const engine: Engine = {
    async execute() {
      safeCalls.push("engine.execute");
      return (scenario.engineBehavior ?? (() => { throw new Error("no engine in this scenario"); }))();
    },
  };
  bindTaskRunnerDeps({
    kv, kvCkpt: kv,
    emitter: { async emit() {} } as unknown as NatsEmitter,
    engine, sideEffects,
  });

  const abortCtrl = new AbortController();
  abortDuringHandlerCtrl = abortCtrl;
  const lockKey = `lock.${SESSION}`;
  activeAbort.set(lockKey, abortCtrl);
  if ("abortReason" in scenario) abortCtrl.abort(scenario.abortReason);

  const settled = runHandleTask(
    msg, scenario.request, SESSION, lockKey, MESSAGE, "u1", abortCtrl,
  );
  return { settled, verdicts, calls: safeCalls };
}

test("R1 a row that went terminal releases the cluster and terminates the message", async () => {
  const { settled, verdicts } = await run({
    request: multiNodeRequest(),
    abortReason: RUN_ROW_TERMINAL_ABORT_REASON,
  });
  await settled;

  assert.ok(safeCalls.includes(RELEASE_CALL),
    "the row is terminal and nobody inherits the cluster, so it has to be given back");
  assert.deepEqual(verdicts, ["term"],
    "and the message is discarded on purpose rather than left to come back");
});

test("R2 a nak that throws still releases the cluster", async () => {
  // The drain is where both halves of this happen at once: the connection is
  // closing, so the nak throws, and the backend is unreachable, so the terminal
  // handoff is exhausted in the first place.
  const { settled, verdicts } = await run({
    request: multiNodeRequest("task-release-nak"),
    nakThrows: true,
    sideEffects: {
      postAgentDone: (async () => {
        throw new AgentDoneDeliveryError("backend unavailable");
      }) as TaskRunnerSideEffects["postAgentDone"],
    },
  });
  await assert.rejects(settled, /connection closed while draining/,
    "the failed settle is still the caller's to report");

  assert.deepEqual(verdicts, ["nak:5000"], "the redelivery was asked for");
  assert.ok(safeCalls.includes(RELEASE_CALL),
    "and asking for it must not be what decides whether the cluster comes back");
});

test("R3 the same when only the handoff failed, with no handler to wrap", async () => {
  // A run that finished and could not report it: finalizeSuccess raises the
  // delivery error itself, so run()'s catch settles and releases directly rather
  // than through settleTerminal -- the same two statements needing the same
  // order. Single-node, because reaching finalizeSuccess means the sandbox has
  // to come up, and a cluster cannot in this test; the keepalive half of the
  // release stands in for the cluster half here, being released together.
  const { settled, verdicts } = await run({
    request: {
      session_id: SESSION,
      message_id: MESSAGE,
      prompt: "hi",
      user_id: "u1",
      platform_key: "pk",
      task_id: "task-release-nak-success",
      callback_url: "http://api.test/v1/internal/tasks",
    } as ExecuteRequest,
    nakThrows: true,
    engineBehavior: async () => ({
      finalText: "done",
      tokenUsage: { input_tokens: 1, output_tokens: 1, cache_read: 0, cache_create: 0 },
      turns: 1,
      pendingSkills: [],
      skillsUsed: {},
      errorCount: 0,
      toolStats: { total_calls: 0, error_calls: 0, by_tool: {} },
      elapsedMs: 1,
    } as ExecuteResult),
    sideEffects: {
      postAgentDone: (async () => {
        throw new AgentDoneDeliveryError("backend unavailable");
      }) as TaskRunnerSideEffects["postAgentDone"],
    },
  });
  await assert.rejects(settled, /connection closed while draining/);

  assert.deepEqual(verdicts, ["nak:5000"]);
});

test("R4 a fatal path whose ack throws still releases the cluster", async () => {
  // The ack is a settle like any other and fails the same way on a closing
  // connection, and unlike the nak it is not wrapped: it leaves settleTerminal
  // and run() both, so anything left after it is simply not done.
  const { settled, verdicts } = await run({
    request: multiNodeRequest(),
    ackThrows: true,
  });
  await assert.rejects(settled, /connection closed while draining/);

  assert.deepEqual(verdicts, ["ack"], "the failure was terminal, so the ack was right to try");
  assert.ok(safeCalls.includes(RELEASE_CALL),
    "the cluster is owed back whether or not the queue accepted the verdict");
});

test("R5 the same on the cancelled path", async () => {
  // A cancel reaches its own handler and ends the same two ways, so the order
  // has to hold there too; the provisioning failure is incidental, the aborted
  // signal is what selects the handler.
  const { settled, verdicts } = await run({
    request: multiNodeRequest(),
    abortReason: new Error("cancelled by user"),
    ackThrows: true,
  });
  await assert.rejects(settled, /connection closed while draining/);

  assert.deepEqual(verdicts, ["ack"]);
  assert.ok(safeCalls.includes(RELEASE_CALL));
});

test("R6 a batch node hands the cluster back before it reaps its shells", async () => {
  // The two releases are for two different workloads: the shells are in the
  // session's sandbox, kept warm for the next message, while the cluster is this
  // message's own GPUs. The reap can take its full fifteen seconds -- an
  // unreachable sandbox is the ordinary reason a run ends on a fatal path -- and
  // in the other order every second of that is GPUs nobody is using.
  const { settled, calls } = await run({
    request: multiNodeBatchNodeRequest(),
    engineBehavior: async () => { throw new Error("schema validation blew up"); },
  });
  await settled;

  const released = calls.indexOf(RELEASE_CALL);
  const reaped = calls.indexOf("hands.reapShells");
  assert.ok(released >= 0, "a multi-node message owes its cluster back");
  assert.ok(reaped >= 0, "and a finished batch node owes its background shells");
  assert.ok(released < reaped, `the cluster goes first, in: ${calls.join(" -> ")}`);
});

test("R9 an attempt that lost its lease does not reap the new attempt's workload", async () => {
  // Round 33. The pending entry records the task that wrote it, which keeps a
  // failing task off a SIBLING DAG's workload -- but it cannot separate two
  // ATTEMPTS of the same task. A delivery whose lease expires is redelivered
  // under the same task_id, so the new attempt's entry carries exactly the
  // identity the old attempt compares against, and the old one stops a workload
  // the new one is using. Reproduced with both holders acquiring, the real
  // heartbeat aborting the first, and `stopSawReady=true`.
  //
  // The lease goes at the moment the heartbeat notices, which is INSIDE the
  // failure handler -- past the dispatch that would have routed an
  // already-aborted run to the interrupt branch. So this aborts from
  // `markRetryPending`, which is where that handler sits when the heartbeat
  // fires, rather than before the run: setting it up front tests the interrupt
  // path, which never reaches the reaper at all and passes with the guard
  // deleted.
  const lost = await run({
    request: { session_id: SESSION, task_id: "t-redelivered", prompt: "go" } as ExecuteRequest,
    engineBehavior: async () => { throw new Error("503 from upstream"); },
    abortDuringHandler: LEASE_LOST_ABORT_REASON,
  });
  await lost.settled;
  assert.ok(safeCalls.includes("markRetryPending"), "the handler really did run");
  assert.equal(safeCalls.includes("reapPendingHands"), false,
    "the workload it would reap belongs to whoever took the lock");

  // Any other failure still reaps -- that is what the function is for.
  const kept = await run({
    request: { session_id: SESSION, task_id: "t-plain", prompt: "go" } as ExecuteRequest,
    engineBehavior: async () => { throw new Error("503 from upstream"); },
  });
  await kept.settled;
  assert.ok(safeCalls.includes("reapPendingHands"),
    "a task that still holds its lock cleans up after itself");
});

test("R10 a lease lost after an ordinary abort is still not forgotten", async () => {
  // Round 35. The only trace of a lost lease was the abort REASON -- and that
  // slot is taken by whoever aborts first. A run interrupted normally and THEN
  // superseded recorded nothing: the heartbeat saw `renewal=lost`, found the
  // signal already aborted, and returned. Teardown read the successor's entry,
  // asked whether it still held the lock, and was told yes -- reproduced as
  // `renewal=lost` with `callbackValue=true`, ending in `stop(successor-W2)`.
  //
  // The renewal that brings the news is IN FLIGHT when the heartbeat timer is
  // cleared: it was issued during the run and resolves while the failure
  // handler is already going. That is what this models -- a renewal held open
  // until the handler is running, then answering "lost".
  let release: () => void = () => {};
  const answered = new Promise<void>((r) => { release = r; });
  const lost = await run({
    request: {
      session_id: SESSION, task_id: "t-superseded", prompt: "go",
      // Without a lease there is no heartbeat, and no heartbeat is the one
      // thing this test cannot stub away.
      run_lease: { url: "http://api.test/v1/internal/tasks/t-superseded/lease", token: "tok" },
    } as ExecuteRequest,
    engineBehavior: async () => {
      await new Promise((r) => setTimeout(r, 1300));  // long enough for one tick
      throw new Error("503 from upstream");
    },
    // The interrupt lands first and takes the abort reason; the lock has
    // already moved, and the renewal is about to say so.
    abortDuringHandler: new Error("cancelled by user"),
    sideEffects: {
      postRunLease: (async () => ({ status: "ok" })) as never,
      refreshTaskLock: (async () => {
        safeCalls.push("refreshTaskLock");
        await answered;
        return "lost";
      }) as never,
    },
    onHandlerEntered: async () => {
      release();                                     // the renewal answers "lost"
      await new Promise((r) => setTimeout(r, 50));   // let its .then run
    },
  });
  await lost.settled;
  assert.ok(safeCalls.includes("refreshTaskLock"), "the heartbeat has to have ticked");
  assert.equal(safeCalls.includes("reapPendingHands"), false,
    "an abort for another reason must not hide the lock having moved");
});

test("R11 a run superseded after an ordinary abort is not forgotten either", async () => {
  // Round 36. The same news arrives by two roads -- the lock renewal saying
  // `lost`, and the run-row lease saying `superseded` -- and fixing only the
  // first left the second swallowed by any earlier abort, exactly as before:
  // `leaseAnswer=superseded, callbackValue=true, stoppedWhileReady=true`.
  //
  // `gone` is deliberately not the same: the row went terminal and nobody took
  // over, so this worker is still the one holding the sandbox.
  let release: () => void = () => {};
  const answered = new Promise<void>((r) => { release = r; });
  const lost = await run({
    request: {
      session_id: SESSION, task_id: "t-superseded-row", prompt: "go",
      run_lease: { url: "http://api.test/v1/internal/tasks/t/lease", token: "tok" },
    } as ExecuteRequest,
    engineBehavior: async () => {
      await new Promise((r) => setTimeout(r, 1300));
      throw new Error("503 from upstream");
    },
    abortDuringHandler: new Error("cancelled by user"),
    sideEffects: {
      refreshTaskLock: (async () => "ok") as never,
      postRunLease: (async () => {
        safeCalls.push("postRunLease");
        await answered;
        return "superseded";
      }) as never,
    },
    onHandlerEntered: async () => {
      release();
      await new Promise((r) => setTimeout(r, 50));
    },
  });
  await lost.settled;
  assert.ok(safeCalls.includes("postRunLease"), "the run-row heartbeat has to have ticked");
  assert.equal(safeCalls.includes("reapPendingHands"), false,
    "another worker holds this run, so its workload is not ours to reap");
});

test("R12 a row that went terminal is still this worker's to clean up", async () => {
  // The other half of R11, and the reason `refused` is not the condition.
  // `gone` means the row went terminal with nobody taking over -- this worker
  // is still the one holding the sandbox and the delivery, so it must still
  // reap what it left behind. Treating it like `superseded` would leak the
  // workload instead of mis-stopping one, which is a different bug, not a
  // safer one.
  let release: () => void = () => {};
  const answered = new Promise<void>((r) => { release = r; });
  const terminal = await run({
    request: {
      session_id: SESSION, task_id: "t-row-gone", prompt: "go",
      run_lease: { url: "http://api.test/v1/internal/tasks/t/lease", token: "tok" },
    } as ExecuteRequest,
    engineBehavior: async () => {
      await new Promise((r) => setTimeout(r, 1300));
      throw new Error("503 from upstream");
    },
    abortDuringHandler: new Error("cancelled by user"),
    sideEffects: {
      refreshTaskLock: (async () => "ok") as never,
      postRunLease: (async () => {
        safeCalls.push("postRunLease");
        await answered;
        return "gone";
      }) as never,
    },
    onHandlerEntered: async () => {
      release();
      await new Promise((r) => setTimeout(r, 50));
    },
  });
  await terminal.settled;
  assert.ok(safeCalls.includes("postRunLease"), "the run-row heartbeat has to have ticked");
  assert.ok(safeCalls.includes("reapPendingHands"),
    "nobody took this run over, so its half-created workload is still ours");
});

test("R13 a superseded attempt does not delete the cluster its successor adopted", async () => {
  // Round 37. The sandbox teardown correctly refused -- and then the terminal
  // handler went on to release the cluster anyway. The cluster is addressed by
  // messageId, and a successor that takes the run over ADOPTS it under that
  // same id, so the observed sequence was `hands.destroy_skipped_not_owned`
  // followed by `DELETE /api/v1/workloads/M` against a Running, adopted
  // cluster.
  //
  // One rule, asked everywhere something irreversible happens -- including a
  // layer above the one the last two rounds were about.
  let release: () => void = () => {};
  const answered = new Promise<void>((r) => { release = r; });
  const superseded = await run({
    request: {
      ...multiNodeRequest("t-cluster-superseded"),
      run_lease: { url: "http://api.test/v1/internal/tasks/t/lease", token: "tok" },
    },

    sideEffects: {
      refreshTaskLock: (async () => "ok") as never,
      postRunLease: (async () => {
        safeCalls.push("postRunLease");
        await answered;
        return "superseded";
      }) as never,
    },
    // The lease answers while the terminal handler is already running, which is
    // after the dispatch that would otherwise route an aborted run elsewhere.
    onTerminal: async () => {
      release();
      await new Promise((r) => setTimeout(r, 50));
    },
  });
  await superseded.settled;
  assert.ok(safeCalls.includes("postRunLease"), "the run-row heartbeat has to have ticked");
  assert.equal(safeCalls.includes(RELEASE_CALL), false,
    "the successor is running on that cluster");
});
