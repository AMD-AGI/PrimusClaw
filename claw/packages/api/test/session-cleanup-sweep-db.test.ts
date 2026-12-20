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
 * that is reported, and the assertion is the exact answer. Skipped without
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
  });
  after(async () => {
    await dbModule?.db.pool.end().catch(() => {});
    await dbModule?.db.lockPool.end().catch(() => {});
    await cluster?.end();
  });
  beforeEach(async () => {
    await dbModule.db.query("DELETE FROM claw_sessions");
  });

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
});
