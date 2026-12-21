// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * What the cleanup sweep's two reports select, against a real table.
 *
 * session-cleanup-sweep.test.ts pins the sweep with the database stubbed, which
 * is right for the order things happen in and cannot say what a WHERE clause
 * selects. Both reports are WHERE clauses: the stuck report has to name a row
 * that has been tried and failed and no other, and the backlog report has to
 * count what the next pass would take. Each exclusion is a row seeded beside one
 * that is reported, and the assertion is the exact answer. The same goes for
 * what a pass leaves behind it: where a session whose pass ran out of time goes
 * in the queue, and what that does to the count of failures the stuck report
 * reads, are statements about rows and their order. Skipped without
 * DATABASE_URL; a skip is not a pass.
 */
import assert from "node:assert/strict";
import test, { after, before, beforeEach, describe } from "node:test";

import { postgresSkipReason, startPgCluster, type PgCluster } from "./support/pg-cluster.js";

const skip = postgresSkipReason();
const cluster: PgCluster | undefined = skip ? undefined : await startPgCluster();
if (cluster) {
  process.env.DATABASE_URL = cluster.url;
  delete process.env.DB_SCHEMA;
}

describe("cleanup sweep reports", { skip }, () => {
  let dbModule: typeof import("../src/infra/db.js");
  let sweep: typeof import("../src/sessions/cleanup-sweep.js");
  let teardown: typeof import("../src/sessions/teardown.js");
  const originalPorts: Record<string, unknown> = {};

  interface Seed {
    id: string;
    state?: "pending" | "done" | null;
    attempts?: number;
    /** Hours since the deletion. */
    deletedHours?: number;
    /** Hours until the next try; negative is already due, null is never scheduled. */
    nextInHours?: number | null;
  }

  async function seed(s: Seed): Promise<void> {
    await dbModule.db.query(
      `INSERT INTO claw_sessions (session_id, user_id, status, deleted_at, cleanup_state,
                                  cleanup_attempts, cleanup_next_at)
       VALUES ($1, 'u1', 'archived', NOW() - ($2::float8 * INTERVAL '1 hour'), $3, $4,
               CASE WHEN $5::float8 IS NULL THEN NULL ELSE NOW() + ($5::float8 * INTERVAL '1 hour') END)`,
      [s.id, s.deletedHours ?? 3, s.state === undefined ? "pending" : s.state, s.attempts ?? 0,
        s.nextInHours === undefined ? -1 : s.nextInHours],
    );
  }

  before(async () => {
    dbModule = await import("../src/infra/db.js");
    const named = (await dbModule.db.query("SELECT current_database() AS name")).rows[0] as { name: string };
    assert.equal(named.name, cluster!.schema);
    await dbModule.initDb();
    sweep = await import("../src/sessions/cleanup-sweep.js");
    teardown = await import("../src/sessions/teardown.js");
    Object.assign(originalPorts, teardown.teardownPorts);
  });
  after(async () => {
    Object.assign(teardown?.teardownPorts ?? {}, originalPorts);
    await dbModule?.db.pool.end().catch(() => {});
    await dbModule?.db.lockPool.end().catch(() => {});
    await cluster?.end();
  });
  beforeEach(async () => {
    await dbModule.db.query("DELETE FROM claw_sessions");
    Object.assign(teardown.teardownPorts, originalPorts);
  });

  /** What a row says about its own cleanup, as the sweep reads it. */
  async function cleanupRow(id: string): Promise<{
    attempts: number; error: string | null; due: boolean; state: string;
  }> {
    const r = await dbModule.db.query(
      `SELECT cleanup_attempts AS attempts, cleanup_error AS error, cleanup_state AS state,
              (cleanup_next_at IS NULL OR cleanup_next_at <= NOW()) AS due
         FROM claw_sessions WHERE session_id = $1`,
      [id],
    );
    return r.rows[0] as { attempts: number; error: string | null; due: boolean; state: string };
  }

  /** Every step but the files succeeding, and the files step reporting what the test says. */
  function portsWhere(
    files: (sessionId: string) => { deleted: number; failed: number; complete: boolean },
  ): string[] {
    const order: string[] = [];
    const ports = teardown.teardownPorts;
    ports.writeTombstones = async () => "written";
    ports.notifyCleanup = () => true;
    ports.parkHands = async () => "parked";
    ports.purgeSessionEvents = async () => {};
    ports.deleteGateLocks = async () => true;
    ports.revokeAppGrants = async () => true;
    ports.releaseWorkspaceRefs = async () => "released";
    ports.deleteWorkspaceObjects = async (_owner, sessionId) => {
      order.push(sessionId);
      return files(sessionId);
    };
    return order;
  }

  test("a deletion is reported as stuck only after its third attempt", async () => {
    // Every row is old enough; what differs is how often it was tried. The first
    // two are the false report: a pass that lost a race with its clock, a store
    // that blinked. The sixth is the row that is not stuck but was finished.
    await seed({ id: "tried-0", attempts: 0, deletedHours: 5 });
    await seed({ id: "tried-1", attempts: 1, deletedHours: 4 });
    await seed({ id: "tried-2", attempts: 2, deletedHours: 3.5 });
    await seed({ id: "tried-3", attempts: 3, deletedHours: 3 });
    await seed({ id: "tried-9-but-recent", attempts: 9, deletedHours: 0.1 });
    await seed({ id: "tried-9-and-done", attempts: 9, deletedHours: 6, state: "done", nextInHours: null });

    const stuck = await sweep.stuckCleanups();

    assert.equal(stuck?.sessionId, "tried-3");
    assert.equal(stuck?.attempts, 3);
    assert.equal(stuck?.stuck, 1, "one row qualifies, and the count says so");

    await dbModule.db.query("UPDATE claw_sessions SET cleanup_attempts = 4 WHERE session_id = 'tried-1'");
    const two = await sweep.stuckCleanups();
    assert.equal(two?.sessionId, "tried-1", "the oldest qualifying row is the one named");
    assert.equal(two?.stuck, 2);
  });

  test("a queue that one pass cannot take is counted, by what is due", async () => {
    // Twenty-five due: some never scheduled, some scheduled in the past. Beside
    // them a row waiting out its backoff, a finished one, and one that is not
    // yet due -- none of which the next pass would select.
    await seed({ id: "never-scheduled", deletedHours: 3, nextInHours: null });
    for (let i = 0; i < 24; i++) await seed({ id: `due-${i}`, nextInHours: -(i % 5) - 0.01 });
    await seed({ id: "backing-off", attempts: 2, nextInHours: 1 });
    await seed({ id: "finished", state: "done", nextInHours: null });

    const backlog = await sweep.cleanupBacklog();

    assert.equal(backlog?.due, 25);
    // The longest-waiting scheduled row was due 4.01 hours ago; the row nothing
    // ever scheduled is due since its deletion, three hours ago, and is younger.
    assert.ok(backlog!.oldestDueSec >= 4.01 * 3600 - 5 && backlog!.oldestDueSec <= 4.01 * 3600 + 60,
      `the oldest due has waited about 4 hours (${backlog?.oldestDueSec} s)`);
  });

  test("a row without a schedule is due since its deletion", async () => {
    for (let i = 0; i < 20; i++) await seed({ id: `due-${i}`, nextInHours: -0.01 });
    await seed({ id: "never-scheduled", deletedHours: 9, nextInHours: null });

    const backlog = await sweep.cleanupBacklog();

    assert.equal(backlog?.due, 21);
    assert.ok(backlog!.oldestDueSec >= 9 * 3600 - 5 && backlog!.oldestDueSec <= 9 * 3600 + 60,
      `a row nothing ever scheduled waits from its deletion (${backlog?.oldestDueSec} s)`);
  });

  test("a queue one pass takes whole is not reported", async () => {
    for (let i = 0; i < 20; i++) await seed({ id: `due-${i}` });
    await seed({ id: "backing-off", attempts: 2, nextInHours: 1 });

    assert.equal(await sweep.cleanupBacklog(), null, "twenty due is one pass's batch");

    await dbModule.db.query("DELETE FROM claw_sessions");
    assert.equal(await sweep.cleanupBacklog(), null, "and nothing outstanding is nothing to report");
  });
  test("a pass that deleted something ends the run of failures the stuck report counts", async () => {
    // Recorded through the function a pass records with, not by writing the
    // columns: that the counter is cleared is what the report depends on, and
    // the same sequence without the clearing reports a row that progressed.
    await seed({ id: "s-1", deletedHours: 2 });
    const { recordCleanupOutcome, NO_PROGRESS, BUDGET_EXHAUSTED } = teardown;

    await recordCleanupOutcome("s-1", [NO_PROGRESS]);
    await recordCleanupOutcome("s-1", [NO_PROGRESS]);
    assert.equal((await cleanupRow("s-1")).attempts, 2);
    assert.equal(await sweep.stuckCleanups(), null, "two failures are not yet a stuck deletion");

    await recordCleanupOutcome("s-1", [BUDGET_EXHAUSTED]);
    const progressed = await cleanupRow("s-1");
    assert.equal(progressed.attempts, 0, "what it failed at before is history");
    assert.equal(progressed.error, "budget");
    assert.equal(progressed.due, true, "and it is due again at once, as it was");

    await recordCleanupOutcome("s-1", [NO_PROGRESS]);
    assert.equal(await sweep.stuckCleanups(), null,
      "one failure after progress is one failure, not the third of a run that was broken off");
    await recordCleanupOutcome("s-1", [NO_PROGRESS]);
    await recordCleanupOutcome("s-1", [NO_PROGRESS]);
    assert.equal((await sweep.stuckCleanups())?.sessionId, "s-1", "three in a row is");
  });

  test("a row the previous version left counted is reported until its own next pass clears it", async () => {
    // Nine failures and an error of `budget`: what a session that failed while the
    // store was misbehaving and was then deleting objects looked like on
    // production. Nothing in the row says what that `budget` meant when it was
    // written, so it is reported -- and the pass that next deletes something of it
    // is what ends the report, with no one-off statement to run.
    await seed({ id: "left-counted", attempts: 9, deletedHours: 2 });
    await dbModule.db.query("UPDATE claw_sessions SET cleanup_error = 'budget' WHERE session_id = 'left-counted'");
    assert.equal((await sweep.stuckCleanups())?.sessionId, "left-counted");

    await teardown.recordCleanupOutcome("left-counted", [teardown.BUDGET_EXHAUSTED]);

    assert.equal(await sweep.stuckCleanups(), null);
  });

  test("a session whose pass ran out of time waits behind every session due before the pass ended", async () => {
    // The head of the queue is the oldest schedule, and a pass that ends on the
    // budget schedules its session for the end of the pass. So a deletion too
    // large for one pass goes to the back and takes its turn again after the
    // others have had theirs -- it cannot hold the front of the queue while
    // others wait, however long it takes. Seeded the other way round: the big
    // one is the oldest row there is, so only what the pass wrote to it can
    // put it last.
    await seed({ id: "big", deletedHours: 9, nextInHours: -9 });
    await seed({ id: "small-1", deletedHours: 8, nextInHours: -3 });
    await seed({ id: "small-2", deletedHours: 7, nextInHours: -2 });
    await seed({ id: "never-scheduled", deletedHours: 6, nextInHours: null });
    const order = portsWhere(() => ({ deleted: 1, failed: 0, complete: true }));
    await teardown.recordCleanupOutcome("big", [teardown.BUDGET_EXHAUSTED]);

    assert.equal(await sweep.sweepSessionCleanups(undefined, 1), 4);

    assert.deepEqual(order, ["never-scheduled", "small-1", "small-2", "big"]);
  });

  test("a deletion whose passes keep deleting objects is reported once it is overdue", async () => {
    // The row 114 sessions were in on production: pending for a day and a half,
    // `budget` after every pass, no failures on record because progress clears
    // them. Attempts cannot see it, so age does: a row is in the report when it
    // is older than the overdue threshold, whatever it has been doing. Seeded
    // either side of the line, and beside a row that is failing and young.
    const overdueHours = sweep.OVERDUE_AFTER_SEC / 3600;
    await seed({ id: "slow-old", attempts: 0, deletedHours: overdueHours + 1 });
    await dbModule.db.query("UPDATE claw_sessions SET cleanup_error = 'budget' WHERE session_id = 'slow-old'");
    await seed({ id: "slow-young", attempts: 0, deletedHours: overdueHours - 1 });
    await seed({ id: "failing-young", attempts: 3, deletedHours: 1 });
    await seed({ id: "slow-old-and-done", deletedHours: overdueHours + 5, state: "done", nextInHours: null });

    const stuck = await sweep.stuckCleanups();

    assert.equal(stuck?.sessionId, "slow-old", "the oldest qualifying row is the one named");
    assert.equal(stuck?.reason, "overdue", "and it says it is slow, not failing");
    assert.equal(stuck?.attempts, 0);
    assert.equal(stuck?.error, "budget");
    assert.equal(stuck?.stuck, 2, "the failing row counts too; the young slow one and the finished one do not");
    assert.equal(stuck?.failing, 1);

    // The pass that deletes objects clears the failures and not the age.
    await teardown.recordCleanupOutcome("slow-old", [teardown.BUDGET_EXHAUSTED]);
    assert.equal((await sweep.stuckCleanups())?.sessionId, "slow-old", "still reported after a pass that made progress");

    await dbModule.db.query(
      "UPDATE claw_sessions SET cleanup_state = 'done', cleanup_next_at = NULL WHERE session_id = 'slow-old'",
    );
    const rest = await sweep.stuckCleanups();
    assert.equal(rest?.sessionId, "failing-young", "finished, it is no longer in the report");
    assert.equal(rest?.reason, "failing");
  });

  test("the backlog says how long ago its oldest deletion was made, which is not how long it has been due", async () => {
    // A row that ended its last pass on the budget is due from the end of that
    // pass. A queue of such rows taking turns is minutes old by the due age and a
    // day and a half old by the deletion, and the second is the one an operator
    // acts on.
    for (let i = 0; i < 20; i++) await seed({ id: `due-${i}`, deletedHours: 2, nextInHours: -0.01 });
    await seed({ id: "taking-turns", deletedHours: 36, nextInHours: -0.005 });

    const backlog = await sweep.cleanupBacklog();

    assert.equal(backlog?.due, 21);
    assert.ok(backlog!.oldestDueSec >= 0.01 * 3600 - 5 && backlog!.oldestDueSec <= 0.01 * 3600 + 60,
      `due about thirty-six seconds (${backlog?.oldestDueSec} s)`);
    assert.ok(backlog!.oldestDeletedSec >= 36 * 3600 - 5 && backlog!.oldestDeletedSec <= 36 * 3600 + 60,
      `deleted a day and a half ago (${backlog?.oldestDeletedSec} s)`);
  });
});
