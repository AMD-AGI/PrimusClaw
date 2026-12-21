// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The sweep that finishes deletions the request could not.
 *
 * Which is what makes a delete a promise rather than an attempt: the client is
 * told the session is gone as soon as the transaction commits, and everything
 * outside this database -- the tombstone, the parked handle, the objects in S3
 * -- is finished afterwards, by this, however many attempts that takes.
 *
 * Two things are pinned here, because each of them is a way for a deleted
 * session to keep its files with nobody finding out. The scan has to select
 * exactly the deletions that are unfinished and due, since a row it does not
 * select is a row nothing else ever comes back for. And the report has to fire
 * on the whole pending set rather than on the batch, since the sessions worth
 * hearing about are precisely the ones whose backoff means they were not tried
 * this time.
 */
import test, { afterEach, type TestContext } from "node:test";
import assert from "node:assert/strict";

import {
  CLEANUP_CONCURRENCY, CLEANUP_WALKERS, MIN_SESSION_SLICE_MS, OVERDUE_AFTER_SEC, SWEEP_BUDGET_MS,
  cleanupBacklog, runCleanupSweep, stuckCleanups, sweepSessionCleanups,
} from "../src/sessions/cleanup-sweep.js";
import { teardownPorts } from "../src/sessions/teardown.js";
import { stubDb, type Answer, type DbStub } from "./support/db-stub.js";
import { captureLogLines } from "./support/log-capture.js";

const originalPorts = { ...teardownPorts };
let dbStub: DbStub | null = null;

afterEach(() => {
  Object.assign(teardownPorts, originalPorts);
  dbStub?.restore();
  dbStub = null;
});

/** Every step of the cleanup, succeeding, with a record of the sessions it ran for. */
function healthyPorts(): string[] {
  const cleaned: string[] = [];
  teardownPorts.writeTombstones = async () => "written";
  teardownPorts.notifyCleanup = () => true;
  teardownPorts.parkHands = async () => "parked";
  teardownPorts.purgeSessionEvents = async () => {};
  teardownPorts.deleteGateLocks = async () => true;
  teardownPorts.deleteWorkspaceObjects = async (_owner, sessionId) => {
    cleaned.push(sessionId);
    return { deleted: 1, failed: 0, complete: true };
  };
  teardownPorts.releaseWorkspaceRefs = async () => "released";
  return cleaned;
}

/** A database with these deletions outstanding and nothing else to say. */
function withPending(rows: unknown[], extra?: Answer): void {
  dbStub = stubDb((sql, params) => {
    if (/FROM claw_sessions WHERE cleanup_state = 'pending'/.test(sql)) return rows;
    return extra?.(sql, params) ?? [];
  });
}

test("the scan takes the deletions that are unfinished and due", async () => {
  // Both halves of the predicate are load-bearing. Without the state, the sweep
  // walks the S3 prefixes of every session ever deleted, on every tick; without
  // the schedule, a cleanup that is failing is retried as fast as the tick
  // comes round, which for a store that is down is a retry storm at the moment
  // it is least able to answer.
  withPending([]);

  await sweepSessionCleanups();

  const [scan] = dbStub!.seen;
  assert.match(scan.sql, /cleanup_state = 'pending'/);
  assert.match(scan.sql, /cleanup_next_at IS NULL OR cleanup_next_at <= NOW\(\)/);
  assert.match(scan.sql, /ORDER BY cleanup_next_at NULLS FIRST/);
  assert.equal(scan.params[0], 20, "the first tick after an upgrade has a year of them to take");
});

test("a deletion that finishes is written down as finished", async () => {
  const cleaned = healthyPorts();
  withPending([{ session_id: "s-1", user_id: "u-1", cleanup_attempts: 3 }]);

  assert.equal(await sweepSessionCleanups(), 1);

  assert.deepEqual(cleaned, ["s-1"], "the files are the reason this exists");
  assert.ok(dbStub!.ran(/cleanup_state = 'done'/));
});

test("a deletion that fails again is left pending, with a longer wait", async () => {
  healthyPorts();
  teardownPorts.deleteWorkspaceObjects = async () => { throw new Error("connect ECONNREFUSED"); };
  withPending([{ session_id: "s-1", user_id: "u-1", cleanup_attempts: 3 }]);

  assert.equal(await sweepSessionCleanups(), 0);

  assert.ok(dbStub!.ran(/cleanup_next_at = NOW\(\) \+/));
  assert.ok(!dbStub!.ran(/cleanup_state = 'done'/),
    "a session recorded as cleaned up is a session nothing comes back for");
});

test("a walk that deleted objects before the clock stopped comes straight back", async () => {
  // The case the budget outcome exists for: a workspace too large for one pass.
  // It is not stuck, it is long, so it is due again at once and no attempt is
  // counted against it -- pushing it onto the backoff of a store that is
  // refusing would buy thirty seconds of progress every fifteen minutes.
  healthyPorts();
  teardownPorts.deleteWorkspaceObjects = async () => ({ deleted: 4000, failed: 0, complete: false });
  withPending([{ session_id: "s-1", user_id: "u-1", cleanup_attempts: 0 }]);

  await sweepSessionCleanups();

  assert.ok(dbStub!.ran(/cleanup_next_at = NOW\(\),/), "due again on the next tick");
  assert.ok(!dbStub!.ran(/cleanup_attempts = cleanup_attempts \+ 1/),
    "a pass that was working is not an attempt against it");
});

test("a walk that ran out of time having deleted nothing is an attempt", async () => {
  // Reaching the files step is not progress. Recording it as the budget parked
  // the row at the tail of the due set, never counted an attempt, and kept it
  // out of the stuck report -- so a cleanup that can never finish was silent.
  healthyPorts();
  teardownPorts.deleteWorkspaceObjects = async () => ({ deleted: 0, failed: 0, complete: false });
  withPending([{ session_id: "s-1", user_id: "u-1", cleanup_attempts: 0 }]);

  await sweepSessionCleanups();

  assert.ok(dbStub!.ran(/cleanup_attempts = cleanup_attempts \+ 1/),
    "zero work is an attempt, so the stuck report can see it");
  assert.ok(dbStub!.ran(/cleanup_next_at = NOW\(\) \+/),
    "and it takes the backoff rather than cutting the queue");
  assert.ok(!dbStub!.ran(/cleanup_next_at = NOW\(\),/),
    "the immediate retry is for a walk that had already deleted something");
});

test("one session's cleanup failing does not strand the next one", async () => {
  // They are unrelated deletions that happen to be due together, and the reason
  // the first one is failing -- an unavailable store, an id nothing will accept
  // -- can be permanent. A pass that stopped at it would never reach the rest.
  const cleaned = healthyPorts();
  teardownPorts.parkHands = async (sessionId: string) => {
    if (sessionId === "s-1") throw new Error("no responders available for request");
    return "parked";
  };
  withPending([
    { session_id: "s-1", user_id: "u-1", cleanup_attempts: 0 },
    { session_id: "s-2", user_id: "u-2", cleanup_attempts: 0 },
  ]);

  assert.equal(await sweepSessionCleanups(), 1);
  assert.deepEqual(cleaned, ["s-1", "s-2"]);
});

test("every session the sweep takes on is given a deadline to stop at", async () => {
  // The sweeper tick is a serial chain and the next tick is only scheduled once
  // this one returns, so an unbounded pass does not merely run long: the lease
  // reapers that decide whether a run is still alive wait behind it. One S3
  // endpoint that accepts connections and stops answering is enough, which is why
  // the bound is handed all the way down to the walk rather than only checked
  // between sessions.
  healthyPorts();
  const deadlines: Array<number | undefined> = [];
  teardownPorts.deleteWorkspaceObjects = async (_owner, _sessionId, deadline) => {
    deadlines.push(deadline);
    return { deleted: 1, failed: 0, complete: true };
  };
  withPending([
    { session_id: "s-1", user_id: "u-1", cleanup_attempts: 0 },
    { session_id: "s-2", user_id: "u-2", cleanup_attempts: 0 },
  ]);

  await sweepSessionCleanups();

  assert.equal(deadlines.length, 2);
  for (const deadline of deadlines) {
    assert.equal(typeof deadline, "number",
      "an unbounded walk is the one thing a pass inside a tick cannot afford");
    assert.ok(deadline! > Date.now(), "and it has to be a stop time still ahead of the walk");
  }
});

test("the sweep's cleanup owns the files, not the caller's credentials", async () => {
  // There is no caller to take a platform key from, and nothing in the cleanup
  // body needs one: the compute side is reached through the parked handle,
  // which carries the session's own key. What the row does have to supply is
  // the owner, since it is the owner segment the objects are filed under.
  healthyPorts();
  const owners: Array<string | null> = [];
  teardownPorts.deleteWorkspaceObjects = async (ownerId) => {
    owners.push(ownerId);
    return { deleted: 0, failed: 0, complete: true };
  };
  withPending([{ session_id: "s-1", user_id: "u-1", cleanup_attempts: 0 }]);

  await sweepSessionCleanups();

  assert.deepEqual(owners, ["u-1"]);
});

test("nothing outstanding is nothing to report", async () => {
  withPending([]);

  assert.equal(await stuckCleanups(), null);
});

test("the report counts every outstanding deletion and names the oldest", async () => {
  // A count on its own says nothing anybody can start from, and a sample whose
  // count came from a second statement can disagree with it. The one that has
  // been failing longest is also the one whose error is worth reading.
  withPending([{
    session_id: "s-old",
    cleanup_attempts: 12,
    cleanup_error: "workspace_objects",
    pending_sec: 7_200,
    stuck: 4,
    failing: 3,
  }]);

  const stuck = await stuckCleanups();

  assert.deepEqual(stuck, {
    sessionId: "s-old",
    attempts: 12,
    error: "workspace_objects",
    pendingSec: 7_200,
    reason: "failing",
    stuck: 4,
    failing: 3,
  });
  const [q] = dbStub!.seen;
  assert.match(q.sql, /COUNT\(\*\) OVER \(\)/,
    "the number and the session it names have to come from one statement");
  assert.match(q.sql, /ORDER BY deleted_at LIMIT 1/);
});

test("a deletion tried once or twice is not yet a stuck one", async () => {
  // An upgrade, or a retention pass, hands the sweep hundreds of sessions at
  // once, all of them older than any threshold this could use. They drain at
  // about a session a pass and each one is tried before it can be reported,
  // which is what `cleanup_attempts` separates. One attempt is not enough: a
  // pass that loses a race with its clock, or meets a store that blinked, records
  // one and has retried nothing, and the first hour after such a pass is then a
  // page about sessions that are being dealt with as designed. The row that is
  // really failing has its third attempt within minutes, long before the age
  // threshold, so asking for three loses no report -- the query is pinned here,
  // and what it selects against a real table in session-cleanup-sweep-db.test.ts.
  withPending([]);

  await stuckCleanups();

  const [q] = dbStub!.seen;
  assert.match(q.sql, /cleanup_attempts >= \$2::int/);
  assert.equal(q.params[1], 3, "three tries, not one");
  assert.ok(!/cleanup_attempts > 0/.test(q.sql));
});

test("the report is taken after the work, over rows the pass never touched", async () => {
  // A session whose backoff has not elapsed is not due, so no pass picks it up
  // -- and a report scoped to what the pass did would be silent about exactly
  // the deletions that are stuck. Ordering it after the work is what keeps a
  // deletion this pass has just finished out of it.
  healthyPorts();
  const order: string[] = [];
  dbStub = stubDb((sql) => {
    if (/deleted_at < NOW\(\)/.test(sql)) {
      order.push("report");
      return [];
    }
    if (sql.startsWith("SELECT session_id, user_id")) {
      order.push("scan");
      return [{ session_id: "s-1", user_id: "u-1", cleanup_attempts: 0 }];
    }
    if (/COUNT\(\*\)::int AS due/.test(sql)) {
      order.push("backlog");
      return [];
    }
    return [];
  });

  await runCleanupSweep();

  assert.deepEqual(order, ["scan", "report", "backlog"]);
});

test("a pass whose lock connection drops stops before the next session, and leaves it pending", async () => {
  // The defect this pins is not slowness, it is loss of exclusivity: a dropped
  // lock connection releases the advisory lock server-side, so another replica
  // is free to take the same `cleanup_state = 'pending'` rows while this loop
  // sits between statements. Two holders then run runSessionCleanup for one
  // session against each other's half-finished state.
  //
  // Asserted on what the pass DID -- which sessions it cleaned -- rather than
  // on a log line, and the lease reports the loss only after the first session,
  // so a pass that ignored it would be visible by having cleaned the second.
  const cleaned = healthyPorts();
  const due = [
    { session_id: "s-1", user_id: "u-1" },
    { session_id: "s-2", user_id: "u-1" },
  ];
  dbStub = stubDb(((sql: string) => {
    if (sql.startsWith("SELECT session_id, user_id")) return due;
    return [];
  }) as Answer);

  let dropped = false;
  const lease = {
    lost: () => (dropped ? new Error("Connection terminated unexpectedly") : undefined),
  };
  teardownPorts.writeTombstones = async () => { dropped = true; return "written"; };

  const finished = await sweepSessionCleanups(lease, 1);

  assert.deepEqual(cleaned, ["s-1"], "the session after the drop is left for the next leader");
  assert.equal(finished, 1);
});

/** A pass's clock, which the test moves: `Date.now` stands still until it is told otherwise. */
function pinClock(t: TestContext): { now: number } {
  const clock = { now: 1_700_000_000_000 };
  t.mock.method(Date, "now", () => clock.now);
  return clock;
}

test("a session is not started on what is left of a spent pass", async (t) => {
  // A session handed the dregs of a pass cannot get as far as its first delete
  // in a tree ten levels deep, and the cleanup records that as a failed attempt
  // -- a backoff, a count towards the stuck report -- for a deletion that never
  // had a chance. Measured: the third session of a pass, a few seconds left,
  // `no_progress` with `attempts=1`, reported as stuck half an hour later while
  // it sat in a queue of three hundred. The one before it spends nearly the
  // whole budget here; the one after must not be started, and is left exactly
  // as it was.
  const clock = pinClock(t);
  const cleaned = healthyPorts();
  teardownPorts.deleteWorkspaceObjects = async (_owner, sessionId, deadline) => {
    cleaned.push(sessionId);
    // Everything but a sliver short of one slice.
    clock.now = deadline! - (MIN_SESSION_SLICE_MS - 1);
    return { deleted: 1, failed: 0, complete: true };
  };
  withPending([
    { session_id: "s-1", user_id: "u-1", cleanup_attempts: 0 },
    { session_id: "s-2", user_id: "u-1", cleanup_attempts: 0 },
  ]);

  const finished = await sweepSessionCleanups(undefined, 1);

  assert.deepEqual(cleaned, ["s-1"], "the second session is not attempted");
  assert.equal(finished, 1);
  assert.ok(!dbStub!.seen.some((q) => q.params[0] === "s-2"),
    "and nothing is written to its row: no attempt, no backoff");
});

test("a session with a whole slice left is still started", async (t) => {
  // The other side of the boundary, so that the guard above cannot be satisfied
  // by never starting a second session at all.
  const clock = pinClock(t);
  const cleaned = healthyPorts();
  teardownPorts.deleteWorkspaceObjects = async (_owner, sessionId, deadline) => {
    cleaned.push(sessionId);
    clock.now = deadline! - MIN_SESSION_SLICE_MS;
    return { deleted: 1, failed: 0, complete: true };
  };
  withPending([
    { session_id: "s-1", user_id: "u-1", cleanup_attempts: 0 },
    { session_id: "s-2", user_id: "u-1", cleanup_attempts: 0 },
  ]);

  await sweepSessionCleanups(undefined, 1);

  assert.deepEqual(cleaned, ["s-1", "s-2"]);
});

test("the first session of a pass is started on whatever is left", async (t) => {
  // A budget no larger than the slice, or a pass descheduled between computing
  // its deadline and starting, would otherwise find less than a slice left
  // before the first session and take none -- every pass, for ever, for a
  // deployment whose tick is short.
  const clock = pinClock(t);
  const cleaned = healthyPorts();
  withPending([
    { session_id: "s-1", user_id: "u-1", cleanup_attempts: 0 },
    { session_id: "s-2", user_id: "u-1", cleanup_attempts: 0 },
  ]);
  let first = true;
  const lease = {
    lost: () => {
      if (first) clock.now += SWEEP_BUDGET_MS - 1;
      first = false;
      return undefined;
    },
  };

  await sweepSessionCleanups(lease, 1);

  assert.deepEqual(cleaned, ["s-1"], "the first is started with a millisecond left; the second is not");
});

test("a pass works on several sessions at once, and never on more than it is allowed", async () => {
  // One walk spends nearly all its time waiting on the store, so a pass that took
  // its sessions one at a time finished about one of them a minute and a queue of
  // a hundred and thirty-six took a day. The stub holds every session it is given
  // until the pass has as many in flight as it may have, which is the only way a
  // pass that ran them one after another can fail this: it never gets there.
  assert.equal(CLEANUP_CONCURRENCY, 4, "the default is a few lanes, not one and not the whole batch");
  const lanes = 3;
  healthyPorts();
  let inFlight = 0;
  let peak = 0;
  let release!: () => void;
  const full = new Promise<void>((resolve) => { release = resolve; });
  const gave: string[] = [];
  teardownPorts.deleteWorkspaceObjects = async (_owner, sessionId) => {
    gave.push(sessionId);
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    if (inFlight === lanes) release();
    // Bounded so that a pass that never gets the lanes full fails the assertion
    // below instead of hanging: one second is only ever spent by a pass that is broken.
    await Promise.race([full, new Promise((resolve) => setTimeout(resolve, 1_000))]);
    inFlight -= 1;
    return { deleted: 1, failed: 0, complete: true };
  };
  withPending(Array.from({ length: 7 }, (_, i) => ({ session_id: `s-${i + 1}`, user_id: "u-1" })));

  const finished = await sweepSessionCleanups(undefined, lanes);

  assert.equal(peak, lanes, "the lanes were all busy at once");
  assert.equal(finished, 7, "and every session was still taken, each exactly once");
  assert.deepEqual([...gave].sort(), ["s-1", "s-2", "s-3", "s-4", "s-5", "s-6", "s-7"]);
});

test("a session that is slow to finish does not hold the sessions behind it", async () => {
  // The reason for lanes at all, in the shape the incident had: one deletion that
  // takes the whole pass, and others in the queue that each need a part of it.
  // With a single lane the others wait behind it for as long as it runs.
  healthyPorts();
  let holdSlow!: () => void;
  const slowMayEnd = new Promise<void>((resolve) => { holdSlow = resolve; });
  const finishedOrder: string[] = [];
  teardownPorts.deleteWorkspaceObjects = async (_owner, sessionId) => {
    if (sessionId === "slow") await slowMayEnd;
    finishedOrder.push(sessionId);
    // The slow one is let go only once both of the others are done.
    if (finishedOrder.length === 2) holdSlow();
    return { deleted: 1, failed: 0, complete: true };
  };
  withPending([
    { session_id: "slow", user_id: "u-1" },
    { session_id: "fast-1", user_id: "u-1" },
    { session_id: "fast-2", user_id: "u-1" },
  ]);

  await Promise.race([
    sweepSessionCleanups(undefined, 3),
    new Promise((_, reject) => setTimeout(() => reject(new Error("the fast sessions waited for the slow one")), 2_000)),
  ]);

  assert.deepEqual(finishedOrder, ["fast-1", "fast-2", "slow"]);
});

test("lanes share the pass's budget: none starts a session on what is left of a spent pass", async (t) => {
  // Two lanes begin together with the whole budget, so both of the first two
  // sessions start. When they end the pass has less than a slice left, and the
  // third is not started by either of them -- no attempt counted, nothing written.
  const clock = pinClock(t);
  const cleaned = healthyPorts();
  teardownPorts.deleteWorkspaceObjects = async (_owner, sessionId, deadline) => {
    cleaned.push(sessionId);
    clock.now = deadline! - (MIN_SESSION_SLICE_MS - 1);
    return { deleted: 1, failed: 0, complete: true };
  };
  withPending([
    { session_id: "s-1", user_id: "u-1" },
    { session_id: "s-2", user_id: "u-1" },
    { session_id: "s-3", user_id: "u-1" },
  ]);

  const finished = await sweepSessionCleanups(undefined, 2);

  assert.deepEqual(cleaned, ["s-1", "s-2"]);
  assert.equal(finished, 2);
  assert.ok(!dbStub!.seen.some((q) => q.params[0] === "s-3"), "the third row is left exactly as it was");
});

test("a lock lost while sessions are running stops every lane from taking another", async () => {
  // Two lanes, one session each, and the lock drops while they run: neither lane
  // may start the third. What is already running is left to reach its own
  // boundary, as it is with one lane -- it is bounded by the same deadline.
  const cleaned = healthyPorts();
  let dropped = false;
  teardownPorts.deleteWorkspaceObjects = async (_owner, sessionId) => {
    cleaned.push(sessionId);
    dropped = true;
    return { deleted: 1, failed: 0, complete: true };
  };
  withPending([
    { session_id: "s-1", user_id: "u-1" },
    { session_id: "s-2", user_id: "u-1" },
    { session_id: "s-3", user_id: "u-1" },
    { session_id: "s-4", user_id: "u-1" },
  ]);
  const lease = { lost: () => (dropped ? new Error("Connection terminated unexpectedly") : undefined) };

  await sweepSessionCleanups(lease, 2);

  assert.deepEqual(cleaned, ["s-1", "s-2"], "the rows behind the two that were running are the next leader's");
});

test("a lane that throws does not let the pass return while another is still running", async () => {
  // The pass holds the leader lock, and the caller lets it go when this returns.
  // A lane that was left running behind a rejected pass would be working on a
  // session without the lock, which is what the lock exists to prevent.
  healthyPorts();
  let letGo!: () => void;
  const held = new Promise<void>((resolve) => { letGo = resolve; });
  let running = false;
  teardownPorts.deleteWorkspaceObjects = async () => {
    running = true;
    await held;
    running = false;
    return { deleted: 1, failed: 0, complete: true };
  };
  withPending([
    { session_id: "s-1", user_id: "u-1" },
    { session_id: "s-2", user_id: "u-1" },
  ]);
  let calls = 0;
  const lease = {
    lost: () => {
      calls += 1;
      if (calls === 2) throw new Error("lease check failed");
      return undefined;
    },
  };

  let settled = false;
  const pass = sweepSessionCleanups(lease, 2).then(
    () => { settled = true; return null; },
    (err: Error) => { settled = true; return err; },
  );
  // The first lane is inside its session and the second has thrown: yield until
  // both have happened, then check that the pass is still waiting.
  while (!running) await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false, "the pass is still waiting for the lane that is working");
  letGo();
  const err = await pass;

  assert.equal(err?.message, "lease check failed", "and then it reports what went wrong");
});

test("a queue longer than a pass takes is reported with its length and the age of its oldest", async () => {
  // A retention pass puts hundreds of deletions in the queue at once and a pass
  // finishes about one, so for hours the pending set is long and none of it is
  // wrong. The report is what lets an operator tell that from a deletion that
  // is failing, which `stuckCleanups` names.
  dbStub = stubDb((sql) => (/COUNT\(\*\)::int AS due/.test(sql)
    ? [{ due: 315, oldest_due_sec: 7_800, oldest_deleted_sec: 108_000 }]
    : []));

  assert.deepEqual(await cleanupBacklog(), { due: 315, oldestDueSec: 7_800, oldestDeletedSec: 108_000 });
  const [q] = dbStub.seen;
  assert.match(q.sql, /cleanup_state = 'pending'/);
  assert.match(q.sql, /cleanup_next_at IS NULL OR cleanup_next_at <= NOW\(\)/,
    "due is what the next pass would select, not everything pending");
});

test("a queue that one pass takes whole is not a backlog", async () => {
  const batch = 20;
  dbStub = stubDb((sql) => (/COUNT\(\*\)::int AS due/.test(sql)
    ? [{ due: batch, oldest_due_sec: 90, oldest_deleted_sec: 5_400 }]
    : []));
  assert.equal(await cleanupBacklog(), null);

  dbStub.restore();
  dbStub = stubDb((sql) => (/COUNT\(\*\)::int AS due/.test(sql)
    ? [{ due: batch + 1, oldest_due_sec: 90, oldest_deleted_sec: 5_400 }]
    : []));
  assert.deepEqual(await cleanupBacklog(), { due: batch + 1, oldestDueSec: 90, oldestDeletedSec: 5_400 });
});

test("the pass logs the backlog at warn, apart from the stuck report", async () => {
  healthyPorts();
  dbStub = stubDb((sql) => {
    if (sql.startsWith("SELECT session_id, user_id")) return [];
    if (/COUNT\(\*\)::int AS due/.test(sql)) {
      return [{ due: 315, oldest_due_sec: 7_800, oldest_deleted_sec: 108_000 }];
    }
    return [];
  });

  const lines = await captureLogLines(() => runCleanupSweep(), "session_cleanup.backlog");

  const backlog = lines.find((line) => line.msg.startsWith("session_cleanup.backlog"));
  assert.ok(backlog, "the queue is reported");
  assert.equal(backlog.level, 40, "a warn, since nothing is failing");
  assert.equal(backlog.due, 315);
  assert.equal(backlog.oldestDueSec, 7_800);
  assert.equal(backlog.oldestDeletedSec, 108_000, "with how long ago its oldest was deleted, not only how long it has been due");
  assert.ok(!lines.some((line) => line.msg.startsWith("session_cleanup.stuck")),
    "and a queue alone is not a stuck deletion");
});

test("a pass over a short queue logs neither report", async () => {
  healthyPorts();
  dbStub = stubDb(() => []);

  const lines = await captureLogLines(() => runCleanupSweep());

  assert.deepEqual(
    lines.filter((line) => /^session_cleanup\.(backlog|stuck)/.test(line.msg)),
    [],
  );
});

test("the sweep hands every session's walk several directories to list at once", async () => {
  // What a pass waits on is listings, a directory a request, and a session left
  // over from a retention batch is thousands of directories of one or two objects:
  // a walk with one listing in flight deleted 400 to 800 objects of it in a whole
  // pass's budget. The number is decided here, where the budget and the lanes
  // are, and handed to the walk; the request that deletes a session leaves it at
  // one.
  healthyPorts();
  const asked: unknown[] = [];
  teardownPorts.deleteWorkspaceObjects = async (_owner, _sessionId, _deadline, opts) => {
    asked.push(opts?.walkers);
    return { deleted: 1, failed: 0, complete: true };
  };
  withPending([{ session_id: "s-1", user_id: "u-1", cleanup_attempts: 0 }]);

  await sweepSessionCleanups();

  assert.ok(CLEANUP_WALKERS > 1, "by default more than one");
  assert.deepEqual(asked, [CLEANUP_WALKERS]);
});

test("the pass says how many lanes it started and how many walkers each had", async () => {
  // The lanes it started, not the number it is allowed: with one session due only
  // one lane runs, and a line that said four would be read as four sessions
  // being worked on at once.
  healthyPorts();
  withPending([{ session_id: "s-1", user_id: "u-1", cleanup_attempts: 0 }]);
  const few = await captureLogLines(() => sweepSessionCleanups(), "session_cleanup.pass_complete");
  const one = few.find((line) => line.msg === "session_cleanup.pass_complete");
  assert.ok(one, "the pass is reported");
  assert.equal(one.lanes, 1);
  assert.equal(one.walkers, CLEANUP_WALKERS);

  dbStub?.restore();
  withPending(Array.from({ length: CLEANUP_CONCURRENCY + 2 }, (_, i) => (
    { session_id: `s-${i}`, user_id: "u-1", cleanup_attempts: 0 }
  )));
  const many = await captureLogLines(() => sweepSessionCleanups(), "session_cleanup.pass_complete");
  const full = many.find((line) => line.msg === "session_cleanup.pass_complete");
  assert.ok(full, "the pass is reported");
  assert.equal(full.lanes, CLEANUP_CONCURRENCY, "with more due than it may take on at once, every lane it is allowed");
});

test("a deletion that is only slow is reported as overdue, not as failing", async () => {
  // Progress clears the failures, so a session that deletes a few hundred objects
  // a pass for hours has no attempts to count and was never reported: 114 of
  // them were still in the bucket thirty hours after their deletion, every one
  // `budget`, and nothing said so. The reason is what an operator reads first, and
  // "retrying is not fixing it" is not true of a row every retry is working on.
  healthyPorts();
  dbStub = stubDb((sql) => {
    if (/deleted_at < NOW\(\)/.test(sql)) {
      return [{
        session_id: "s-slow", cleanup_attempts: 0, cleanup_error: "budget",
        pending_sec: 108_000, stuck: 114, failing: 0,
      }];
    }
    return [];
  });

  const stuck = await stuckCleanups();
  assert.equal(stuck?.reason, "overdue");
  assert.equal(stuck?.failing, 0);
  const query = dbStub.seen.find((q) => /deleted_at < NOW\(\)/.test(q.sql))!;
  assert.equal(query.params[2], OVERDUE_AFTER_SEC, "the age threshold is what lets a row with no failures in");
  assert.ok(OVERDUE_AFTER_SEC > query.params[0], "and it is later than the stuck threshold, never the same line");

  const lines = await captureLogLines(() => runCleanupSweep(), "session_cleanup.stuck");
  const line = lines.find((l) => l.msg.startsWith("session_cleanup.stuck"));
  assert.ok(line, "the pass says so");
  assert.equal(line.level, 50, "at error, as the other reason is");
  assert.equal(line.reason, "overdue");
  assert.equal(line.stuck, 114);
  assert.ok(!/retrying is not fixing it/.test(line.msg), "which is not claimed of a row that is being worked on");
});

test("a failing deletion is reported as failing", async () => {
  healthyPorts();
  dbStub = stubDb((sql) => {
    if (/deleted_at < NOW\(\)/.test(sql)) {
      return [{
        session_id: "s-bad", cleanup_attempts: 5, cleanup_error: "workspace_objects",
        pending_sec: 3_600, stuck: 1, failing: 1,
      }];
    }
    return [];
  });

  const lines = await captureLogLines(() => runCleanupSweep(), "session_cleanup.stuck");

  const line = lines.find((l) => l.msg.startsWith("session_cleanup.stuck"));
  assert.ok(line);
  assert.equal(line.reason, "failing");
  assert.match(line.msg, /retrying is not fixing it/);
});
