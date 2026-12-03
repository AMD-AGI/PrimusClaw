// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The orphan sweep must not stop a sandbox Brain has not yet parked.
 *
 * Measured on a production chat turn: it started a background shell and
 * ended. Within the same second the API closed the run row, released the
 * workspace-save hold, and Brain wrote the park (`idleSince`) 0.1 s after that --
 * and in those 0.1 s the orphan sweep read the session binding with no
 * `idleSince`, got `clear / no_idle_period`, and stopped the sandbox, killing
 * the running shell. The reader's own comments say such an entry "has not been
 * parked ... a task is running in it or it is mid-start": that is a sandbox
 * nobody has measured, not one with nothing in it.
 *
 * These drive the real `reapOrphanHandles` over the real reader, with a fake KV
 * bucket standing in for NATS and the database answers the sweep reads, and
 * assert on the one outcome that matters: whether a stop reached SaFE. Every
 * deferral has a control that is stopped, because a sweep that defers everything
 * is the leak this guard must not reintroduce.
 *
 * Coverage:
 *   N1  a closed run whose sandbox is not parked yet is not stopped
 *   N2  ... but not forever: past one verdict lifetime from the run's end it is
 *   N3  the two ticks of the incident: deferred unparked, then read as parked
 *   N4  CONTROL: a parked entry with a running verdict defers, as before
 *   N5  CONTROL: a parked empty entry defers inside the reuse window, not after
 *   N6  CONTROL: an unparked entry that is closing, dead or deleted is stopped
 *   N7  an unparked entry still being created is held
 *   N8  CONTROL: no run of the session ever ended: nothing to wait for, stopped
 *   N9  an end time that cannot be read does not license a stop
 *   N10 a cancel stops an unparked sandbox at once: it never asks the reader
 *   N11 the reader names the state, and the old answers are unchanged
 *   N12 the park Brain writes ends the wait
 */
import test, { after, afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { applyRunEndedIdleFields, BG_VERDICT_TTL_MS, handsSessionKey } from "@claw/protocol";

process.env.SAFE_API_URL = "http://safe.test";

const { db } = await import("../src/infra/db.js");
const { SANDBOX_IDLE_REUSE_MS } = await import("../src/config.js");
const {
  handleRegistry, readSessionBackgroundWork, stopAllHandlesForDag, unreleasedRecord,
} = await import("../src/tasks/sandbox-stopper.js");

// The terminal claim is read from the registry bucket, which this suite does not
// stand up; no claim is in force unless a case says so.
handleRegistry.terminalHold = async () => ({ state: "none" });
const { reapOrphanHandles } = await import("../src/tasks/sweeper.js");

const originalQuery = db.query;
const originalRegistry = { ...handleRegistry };
const originalRecord = { ...unreleasedRecord };
const originalFetch = globalThis.fetch;
function restoreAll(): void {
  db.query = originalQuery;
  Object.assign(handleRegistry, originalRegistry);
  Object.assign(unreleasedRecord, originalRecord);
  globalThis.fetch = originalFetch;
}
after(restoreAll);
afterEach(restoreAll);

const MIN = 60_000;

/** Every workload id a stop was actually issued against, in order. */
let stopped: string[];
/** Every key the reader asked the bucket for. */
let reads: string[];
/** The bucket's content; a test rewrites it between ticks. */
let bucket: Record<string, unknown>;
/** What the session's "when did its last run end" read answers. */
let endedAgoSec: number | null | Error;

beforeEach(() => {
  stopped = [];
  reads = [];
  bucket = {};
  endedAgoSec = 1;
  handleRegistry.retained = async () => false;
  unreleasedRecord.mark = async () => {};
  unreleasedRecord.clear = async () => {};
  unreleasedRecord.any = async () => false;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    stopped.push(/\/workloads\/([^/]+)\/stop$/.exec(url)?.[1] ?? url);
    return new Response("", { status: 200 });
  }) as typeof globalThis.fetch;
  // The real reader over a Map, with its production default window -- the call
  // `handleRegistry.backgroundWork` makes, whose NATS KV cannot be substituted.
  const enc = new TextEncoder();
  const kv = {
    async get(key: string) {
      reads.push(key);
      const value = bucket[key];
      if (value === undefined) return null;
      return { value: enc.encode(JSON.stringify(value)), revision: 7 };
    },
  };
  handleRegistry.backgroundWork = (sessionId, workloadIds) =>
    readSessionBackgroundWork(kv, sessionId, workloadIds);
  const live = new Map([["main", { workload_id: "w-1", session_id: "s-1" }]]);
  const rows = (): Record<string, { workload_id: string; session_id: string }> => Object.fromEntries(live);
  handleRegistry.listAll = async () => [["t-chat", rows()]];
  handleRegistry.listForDag = async () => rows();
  handleRegistry.listForDagConsistent = async () => rows();
  handleRegistry.listDagRoots = async () => ["t-chat"];
  handleRegistry.lookup = async (_d: string, n: string) => live.get(n) ?? null;
  handleRegistry.destroy = async (_d: string, n: string) => {
    const w = live.get(n)?.workload_id ?? null;
    live.delete(n);
    return w;
  };
  // A finished chat: the DAG row is terminal, nothing in the session is live, no
  // save is held; and the session's last run ended `endedAgoSec` ago.
  db.query = (async (text: string) => {
    const sql = text.replace(/\s+/g, " ").trim();
    if (sql.startsWith("SELECT status, session_id FROM claw_tasks")) {
      return { rows: [{ status: "completed", session_id: "s-1" }], rowCount: 1 };
    }
    if (sql.includes("MAX(completed_at)") && sql.includes("FROM claw_tasks")) {
      if (endedAgoSec instanceof Error) throw endedAgoSec;
      return { rows: [{ ended_ago_sec: endedAgoSec }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }) as typeof db.query;
});

/** The entry Brain writes while a run holds the sandbox: ready, pinged, never parked. */
function unparked(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    status: "ready",
    provider: "safe-workload",
    workloadId: "w-1",
    platformKey: "pk-1",
    handsUrl: "http://hands.test",
    token: "tok-1",
    keepalive: true,
    ...extra,
  };
}

/** The same entry parked `idledFor` ms ago, carrying a verdict measured in that period. */
function parked(idledFor: number, bgRunning?: number): Record<string, unknown> {
  const idleSince = Date.now() - idledFor;
  return {
    ...unparked(),
    keepalive: false,
    idleSince,
    idleEpoch: idleSince,
    idleRev: 7,
    ...(bgRunning === undefined ? {} : {
      bgCheckedAt: Date.now() - 1_000,
      bgRunning,
      bgEpoch: idleSince,
      bgIdleSince: idleSince,
      bgIdleRev: 7,
      bgRev: 6,
    }),
  };
}

test("N1 a closed run whose sandbox is not parked yet is not stopped", async () => {
  // The defect. The row closed a second ago, the save's hold is released, and
  // Brain's park has not landed: the binding has no `idleSince`.
  endedAgoSec = 1;
  bucket[handsSessionKey("s-1")] = unparked();

  await reapOrphanHandles();

  assert.deepEqual(stopped, [], "an entry nobody has parked is not an entry with nothing in it");
});

test("N2 but not forever: past one verdict lifetime from the run's end it is stopped", async () => {
  bucket[handsSessionKey("s-1")] = unparked();

  endedAgoSec = (BG_VERDICT_TTL_MS - 5_000) / 1000;
  await reapOrphanHandles();
  assert.deepEqual(stopped, [], "just inside the bound it is still being waited for");

  // A brain that died between closing its run and parking would otherwise keep
  // the sandbox for as long as the binding lives.
  endedAgoSec = (BG_VERDICT_TTL_MS + MIN) / 1000;
  await reapOrphanHandles();
  assert.deepEqual(stopped, ["w-1"], "past the bound the sandbox is an orphan like any other");
});

test("N3 the tick that deferred reaps nothing, and the next one reads the park", async () => {
  // Tick 1 lands in the gap; Brain's park lands; tick 2 reads the entry the way
  // it always has: a shell running in it holds it.
  bucket[handsSessionKey("s-1")] = unparked();
  await reapOrphanHandles();
  assert.deepEqual(stopped, []);

  bucket[handsSessionKey("s-1")] = parked(100, 1);
  await reapOrphanHandles();
  assert.deepEqual(stopped, [], "the parked entry's running shell holds the sandbox");
});

test("N4 CONTROL: a parked entry with a running verdict defers, as before", async () => {
  // Ended long ago: the bound on an unparked entry is not what holds this one.
  endedAgoSec = (BG_VERDICT_TTL_MS + 10 * MIN) / 1000;
  bucket[handsSessionKey("s-1")] = parked(5 * MIN, 2);
  await reapOrphanHandles();
  assert.deepEqual(stopped, []);
});

test("N5 CONTROL: a parked empty entry defers inside the reuse window and is stopped after it", async () => {
  endedAgoSec = 1;
  bucket[handsSessionKey("s-1")] = parked(MIN, 0);
  await reapOrphanHandles();
  assert.deepEqual(stopped, [], "inside the window the next message is expected");

  bucket[handsSessionKey("s-1")] = parked(SANDBOX_IDLE_REUSE_MS + MIN, 0);
  await reapOrphanHandles();
  assert.deepEqual(stopped, ["w-1"], "after it, the sandbox measured empty is an orphan");
});

for (const [label, extra] of [
  ["closing", { status: "closing" }],
  ["reclaiming", { status: "reclaiming" }],
  ["dead (a terminal reason was recorded)", { terminalReason: "exec_sandbox_terminal" }],
  ["parked by a session delete", { sessionDeleted: true }],
] as const) {
  test(`N6 CONTROL: an unparked entry that is ${label} is stopped as before`, async () => {
    // There is nothing in it to wait for, and nothing coming to park it.
    endedAgoSec = 1;
    bucket[handsSessionKey("s-1")] = unparked(extra);
    await reapOrphanHandles();
    assert.deepEqual(stopped, ["w-1"]);
  });
}

test("N7 an unparked entry still being created is held", async () => {
  endedAgoSec = 1;
  bucket[handsSessionKey("s-1")] = unparked({ status: "pending" });
  await reapOrphanHandles();
  assert.deepEqual(stopped, []);
});

test("N8 CONTROL: with no run of the session ever ended there is nothing to wait for", async () => {
  // The owner row is gone and nothing else in the session has finished: this is
  // not the gap after a turn, and holding it would be the leak.
  endedAgoSec = null;
  bucket[handsSessionKey("s-1")] = unparked();
  await reapOrphanHandles();
  assert.deepEqual(stopped, ["w-1"]);
});

test("N9 an end time that cannot be read does not license a stop", async () => {
  endedAgoSec = new Error("database unavailable");
  bucket[handsSessionKey("s-1")] = unparked();
  await reapOrphanHandles();
  assert.deepEqual(stopped, [], "unknown is not absent");
});

test("N10 a cancel stops an unparked sandbox at once and never asks the reader", async () => {
  // The deferral is a sweep's answer: it runs again in a minute. A cancel is
  // explicit and has no next time, so deferring there would mean never stopping.
  bucket[handsSessionKey("s-1")] = unparked();
  const outcome = await stopAllHandlesForDag("t-chat", "s-1");
  assert.equal(outcome, "confirmed");
  assert.deepEqual(stopped, ["w-1"]);
  assert.deepEqual(reads, [], "the binding was not consulted");
});

test("N11 the reader names the state, and the answers around it are unchanged", async () => {
  const kvOf = (entries: Record<string, unknown>) => ({
    async get(key: string) {
      const value = entries[key];
      return value === undefined ? null : { value: new TextEncoder().encode(JSON.stringify(value)), revision: 7 };
    },
  });
  const key = handsSessionKey("s-1");

  const answer = await readSessionBackgroundWork(kvOf({ [key]: unparked() }), "s-1", ["w-1"]);
  assert.deepEqual(answer, { state: "unparked", workloadId: "w-1" });

  // The workload match is still a precondition on the whole answer.
  assert.deepEqual(
    await readSessionBackgroundWork(kvOf({ [key]: unparked({ workloadId: "w-2" }) }), "s-1", ["w-1"]),
    { state: "clear", reason: "other_sandbox", workloadId: "w-2" },
  );
  assert.deepEqual(
    await readSessionBackgroundWork(kvOf({}), "s-1", ["w-1"]),
    { state: "clear", reason: "no_binding" },
  );
  // Parked, and measured empty past the window: clear, which is what the sweep stops on.
  const idle = await readSessionBackgroundWork(kvOf({ [key]: parked(SANDBOX_IDLE_REUSE_MS + MIN, 0) }), "s-1", ["w-1"]);
  assert.equal(idle.state, "clear");
});

test("N12 the park Brain writes ends the wait: the entry then reads as parked", async () => {
  // `applyRunEndedIdleFields` is the shape both Brain's `markHandsIdle` and the
  // API's own park write, so the entry below is what a landed park leaves.
  const entry = unparked();
  assert.equal((await readOne(entry)).state, "unparked");
  applyRunEndedIdleFields(entry, Date.now(), 7);
  const parkedAnswer = await readOne(entry);
  assert.equal(parkedAnswer.state, "reusable", "inside its reuse window the next message is expected");

  async function readOne(e: Record<string, unknown>) {
    bucket[handsSessionKey("s-1")] = e;
    return handleRegistry.backgroundWork("s-1", ["w-1"]);
  }
});
