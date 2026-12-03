// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * What the orphan sweep dates an unparked sandbox from, read off real run rows.
 *
 * `orphan-sweep-unparked.test.ts` answers the sweep's questions from a stub, so
 * it cannot say whether the question it asks the database is the right one. This
 * runs the same sweep against a real Postgres with the production schema: the
 * run rows are real, `completed_at` is what the real terminalization stamps, and
 * only the NATS-backed registry and the registry bucket are fakes.
 * Skipped without DATABASE_URL; a skip is not a pass.
 *
 *   D1 a session whose last run ended seconds ago is waited for
 *   D2 and one whose last run ended past the bound is stopped
 *   D3 another session's recent run does not hold this session's sandbox
 *   D4 the session's LATEST run dates the wait, not the DAG owner's: a sandbox
 *      passed from one turn to the next is parked by the one that ended last
 *   D5 a session with no ended run has no park to wait for
 *   D6 a run closed by the product's own terminalization (the `exec_complete`
 *      path) stamps the end the wait is counted from
 */
import assert from "node:assert/strict";
import test, { after, before, beforeEach } from "node:test";
import { BG_VERDICT_TTL_MS, handsSessionKey } from "@claw/protocol";

import { postgresSkipReason } from "./support/pg-cluster.js";
import { startAdmissionCluster, seedRun, type AdmissionCluster } from "./support/admission-cluster.js";

process.env.SAFE_API_URL = "http://safe.test";

const skip = postgresSkipReason();
let c: AdmissionCluster;
let stopper: typeof import("../src/tasks/sandbox-stopper.js");
let sweeper: typeof import("../src/tasks/sweeper.js");
let originalRegistry: Record<string, unknown>;
let originalRecord: Record<string, unknown>;
const originalFetch = globalThis.fetch;
let stopped: string[];
let bucket: Record<string, unknown>;

const MIN = 60_000;
const sql = async (text: string, params: unknown[] = []) => (await c.app.db.db.query(text, params)).rows as any[];

before(async () => {
  if (skip) return;
  c = await startAdmissionCluster({});
  stopper = await import("../src/tasks/sandbox-stopper.js");
  sweeper = await import("../src/tasks/sweeper.js");
  originalRegistry = { ...stopper.handleRegistry };
  originalRecord = { ...stopper.unreleasedRecord };
});

beforeEach(async () => {
  if (skip) return;
  for (const t of ["claw_tasks", "claw_sessions"]) await sql(`DELETE FROM ${t}`);
  for (const id of ["s-1", "s-2"]) {
    await sql(
      "INSERT INTO claw_sessions (session_id, name, user_id, mode, agent_status) VALUES ($1, 't', 'u-1', 'claw', 'idle')",
      [id],
    );
  }
  stopped = [];
  bucket = {};
  const reg = stopper.handleRegistry;
  Object.assign(reg, originalRegistry);
  reg.retained = async () => false;
  reg.terminalHold = async () => ({ state: "none" });
  const enc = new TextEncoder();
  const kv = {
    async get(key: string) {
      const value = bucket[key];
      return value === undefined ? null : { value: enc.encode(JSON.stringify(value)), revision: 7 };
    },
  };
  reg.backgroundWork = (sessionId, workloadIds) => stopper.readSessionBackgroundWork(kv, sessionId, workloadIds);
  const live = new Map([["main", { workload_id: "w-1", session_id: "s-1" }]]);
  const rows = (): Record<string, { workload_id: string; session_id: string }> => Object.fromEntries(live);
  reg.listAll = async () => [["t-owner", rows()]];
  reg.listForDag = async () => rows();
  reg.listForDagConsistent = async () => rows();
  reg.listDagRoots = async () => ["t-owner"];
  reg.lookup = async (_d: string, n: string) => live.get(n) ?? null;
  reg.destroy = async (_d: string, n: string) => {
    const w = live.get(n)?.workload_id ?? null;
    live.delete(n);
    return w;
  };
  Object.assign(stopper.unreleasedRecord, {
    mark: async () => {}, clear: async () => {}, any: async () => false,
  });
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    stopped.push(/\/workloads\/([^/]+)\/stop$/.exec(url)?.[1] ?? url);
    return new Response("", { status: 200 });
  }) as typeof globalThis.fetch;
  // Brain's entry while the run holds the sandbox: ready, never parked.
  bucket[handsSessionKey("s-1")] = {
    status: "ready", provider: "safe-workload", workloadId: "w-1", platformKey: "pk-1",
    handsUrl: "http://hands.test", token: "tok-1", keepalive: true,
  };
});

after(async () => {
  if (skip) return;
  Object.assign(stopper.handleRegistry, originalRegistry);
  Object.assign(stopper.unreleasedRecord, originalRecord);
  globalThis.fetch = originalFetch;
  await c?.stop();
});

/** A run that ended `agoMs` ago, closed by the real terminalization's own column. */
async function endedRun(taskId: string, sessionId: string, agoMs: number): Promise<void> {
  const q = await c.connect();
  await seedRun(q, { taskId, sessionId, status: "completed" });
  await sql(
    "UPDATE claw_tasks SET completed_at = NOW() - make_interval(secs => $2) WHERE task_id = $1",
    [taskId, agoMs / 1000],
  );
}

test("D1 a session whose last run ended seconds ago is waited for", { skip }, async () => {
  await endedRun("t-owner", "s-1", 2_000);
  await sweeper.reapOrphanHandles();
  assert.deepEqual(stopped, []);
});

test("D2 and one whose last run ended past the bound is stopped", { skip }, async () => {
  await endedRun("t-owner", "s-1", BG_VERDICT_TTL_MS + MIN);
  await sweeper.reapOrphanHandles();
  assert.deepEqual(stopped, ["w-1"]);
});

test("D3 another session's recent run does not hold this session's sandbox", { skip }, async () => {
  await endedRun("t-owner", "s-1", BG_VERDICT_TTL_MS + MIN);
  await endedRun("t-other", "s-2", 1_000);
  await sweeper.reapOrphanHandles();
  assert.deepEqual(stopped, ["w-1"]);
});

test("D4 the session's latest run dates the wait, not the DAG owner's", { skip }, async () => {
  // T1 created the sandbox and ended long ago; T2, the next turn, reused it and
  // ended 3 s ago. T2 is the one about to park it.
  await endedRun("t-owner", "s-1", BG_VERDICT_TTL_MS + 10 * MIN);
  await endedRun("t-next", "s-1", 3_000);
  await sweeper.reapOrphanHandles();
  assert.deepEqual(stopped, []);
});

test("D5 a session with no ended run has no park to wait for", { skip }, async () => {
  // No row for the owner at all: an orphan whose rows are gone.
  await sweeper.reapOrphanHandles();
  assert.deepEqual(stopped, ["w-1"]);
});

test("D6 a run closed the way an exec_complete closes it stamps the end the wait is counted from", { skip }, async () => {
  // Not a hand-written `completed_at`: the same closing the API does when Brain's
  // completion arrives, so the column the sweep reads is the one that is written.
  const q = await c.connect();
  await seedRun(q, { taskId: "t-owner", sessionId: "s-1", status: "running", origin: "chat" });
  const closed = await c.app.chatRun.closeChatRun("s-1", undefined, "completed", undefined, { taskId: "t-owner" });
  assert.deepEqual(closed, ["t-owner"]);

  await sweeper.reapOrphanHandles();
  assert.deepEqual(stopped, [], "the run closed a moment ago and nobody has parked the sandbox");

  await sql("UPDATE claw_tasks SET completed_at = completed_at - make_interval(secs => $1) WHERE task_id = 't-owner'", [
    (BG_VERDICT_TTL_MS + MIN) / 1000,
  ]);
  await sweeper.reapOrphanHandles();
  assert.deepEqual(stopped, ["w-1"], "and once the bound has passed since that close it is an orphan");
});
