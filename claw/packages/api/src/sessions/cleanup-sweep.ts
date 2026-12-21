// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The half of a session delete that outlives the request that asked for it.
 *
 * Deleting a session commits one transaction and then finishes the job outside
 * this database -- the tombstone, the sandbox handle, the gate locks, the event
 * stream, the objects in S3 (see sessions/teardown.ts). The request runs that
 * cleanup itself on a five-second budget, which is enough on a healthy cluster
 * and is not the mechanism. This is: every session whose cleanup did not finish
 * is `cleanup_state = 'pending'` on its own row, and this sweep runs the same
 * body again until it does.
 *
 * That is what makes the delete a promise rather than an attempt. It is also why
 * this file ends with a report nobody wants to need: once the client is told
 * "deleted" before the files are gone, a cleanup that can never finish is
 * invisible unless something says so. On a working cluster the pending set is
 * empty between ticks, which is what makes a row that keeps failing worth an
 * alert -- but it is not always empty: a retention pass can delete hundreds of
 * sessions at once, and a pass finishes a few of them. A queue draining at that
 * speed is not a fault, so the alert waits for a row to have been tried and to
 * have failed (see {@link stuckCleanups}), and a separate, quieter line says
 * when the queue is longer than a pass can take (see {@link cleanupBacklog}).
 * A queue that drains, but not as fast as deletions arrive, is neither of those
 * until it is old enough to be a promise broken, and then it is the first one's
 * second reason: see {@link OVERDUE_AFTER_SEC}.
 */
import pino from "pino";

import { db } from "../infra/db.js";
import type { LeaderLease } from "../infra/leader-lock.js";
import { envInt, reportSettingProblem, TASK_SWEEPER_TICK_MS } from "../config.js";
import {
  CLEANUP_RETRY_MAX_SEC, recordCleanupOutcome, runSessionCleanup,
} from "./teardown.js";

const logger = pino({ name: "session-cleanup-sweep" });

/**
 * How many outstanding deletions one pass takes on.
 *
 * A bound rather than a throttle, and what it bounds is the first tick after an
 * upgrade: every session deleted before this existed is backfilled as pending
 * (see the migration in db.ts), so on a cluster with a year of deletions behind
 * it the first scan would otherwise walk every one of their prefixes in a single
 * pass while holding the leader lock. Twenty a minute drains a few thousand
 * overnight, which is the right speed for reconciling something nobody is
 * waiting on.
 */
const CLEANUP_BATCH = envInt("SESSION_CLEANUP_BATCH", 20, { min: 1 });

/**
 * How long a deletion may stay unfinished before it is somebody's problem.
 *
 * Twice the retry ceiling, so that a row is only reported once it has been tried,
 * backed off to the longest interval, and tried again -- a fifteen-minute S3
 * outage is not a fault of the delete. And below anything a compliance answer
 * would be given in: the point of the report is that somebody finds out on the
 * day, not that the number is precise.
 *
 * Derived rather than merely documented, because the two settings live in
 * different modules and a raised retry ceiling would otherwise turn every row
 * waiting out its own backoff into a page. A hand-set value below the floor is
 * raised to it and reported at startup, the way every other refused setting is.
 */
const STUCK_AFTER_SEC = resolveStuckAfterSec();

function resolveStuckAfterSec(): number {
  const floor = 2 * CLEANUP_RETRY_MAX_SEC;
  const configured = envInt("SESSION_CLEANUP_STUCK_SEC", floor, { min: 1 });
  if (configured >= floor) return configured;
  reportSettingProblem(
    `SESSION_CLEANUP_STUCK_SEC=${configured} is under twice SESSION_CLEANUP_RETRY_MAX_SEC `
    + `(${CLEANUP_RETRY_MAX_SEC}), which would report deletions that are only waiting out `
    + `their backoff; using ${floor}`,
  );
  return floor;
}

/**
 * How long a deletion may stay unfinished, whatever the sweep has done to it,
 * before it is reported.
 *
 * The stuck report above is about a deletion that is failing, and a deletion
 * that is only slow is not one: a pass that ends on the budget having deleted
 * objects clears its failures, so a session being worked on every few minutes and
 * never finishing has no attempts to count and was never reported. That is the
 * silence this ends. Measured on production, a retention batch of 343 sessions
 * left 114 of them with files still in the bucket thirty hours after the client
 * was told they were gone, every one of them `budget` with no failure on record,
 * each a few thousand to thirty thousand objects, most of them in thousands of
 * directories, and nothing said so.
 *
 * Six hours by default: far past what a healthy sweep needs for a retention
 * batch, and inside the day in which somebody can still act on it, which is to
 * raise {@link CLEANUP_CONCURRENCY} or {@link CLEANUP_WALKERS}. Not below
 * {@link STUCK_AFTER_SEC}, for the reason that one has its floor: a hand-set value
 * under it is raised to it and reported at startup. Exported for the test that
 * seeds rows either side of it.
 */
export const OVERDUE_AFTER_SEC = resolveOverdueAfterSec();

function resolveOverdueAfterSec(): number {
  const configured = envInt("SESSION_CLEANUP_OVERDUE_SEC", 6 * 3600, { min: 1 });
  if (configured >= STUCK_AFTER_SEC) return configured;
  reportSettingProblem(
    `SESSION_CLEANUP_OVERDUE_SEC=${configured} is under SESSION_CLEANUP_STUCK_SEC (${STUCK_AFTER_SEC}), `
    + `which would report deletions that are only waiting their turn; using ${STUCK_AFTER_SEC}`,
  );
  return STUCK_AFTER_SEC;
}

/**
 * How much of a tick one pass may spend.
 *
 * The sweeper tick is a serial chain and the next one is scheduled only when this
 * one returns, so a pass that does not bound itself is not merely slow: the
 * workspace-reference sweeps behind it and the next tick's lease reapers -- the
 * backstop that decides whether a run is still alive -- wait for it. Twenty
 * sessions against an endpoint that accepts connections and then stops answering
 * is twenty times the S3 client's own timeouts, which is well past a tick.
 *
 * Half a tick, so that a pass which spends all of it still leaves the rest of the
 * chain the other half, and derived rather than named so it follows a deployment
 * that changes the tick. What the bound costs is deletions deferred to the next
 * pass, which is what the pending set is for. Exported for the test that moves a
 * pass's clock against it.
 */
export const SWEEP_BUDGET_MS = envInt(
  "SESSION_CLEANUP_SWEEP_BUDGET_MS",
  Math.max(1, Math.floor(TASK_SWEEPER_TICK_MS / 2)),
  { min: 1 },
);

/**
 * The least a pass leaves for one more session before it stops taking them.
 *
 * A session handed the dregs of a pass cannot get as far as its first delete:
 * the walk lists a directory at a time, and a tree ten levels deep takes more
 * than a second to reach a file. That is not a failed cleanup, but it is
 * recorded as one -- an attempt counted, a backoff set -- because from the
 * outside "ran out of clock before the files" and "could never reach the files"
 * are the same outcome. Not starting it is the only way to tell them apart.
 *
 * Ten seconds, or the whole budget where that is smaller, so that a deployment
 * with a short tick still takes sessions at all; see the first-session rule in
 * {@link sweepSessionCleanups}. Exported for the test that pins that boundary.
 */
export const MIN_SESSION_SLICE_MS = Math.min(10_000, SWEEP_BUDGET_MS);

/**
 * How many deletions one pass works on at a time.
 *
 * Four, because one leaves the store idle. A session's walk is a chain of small
 * listings, a directory a request, each taking a few hundred milliseconds on the
 * store this was measured against (about three seconds for a hundred keys of a
 * wide directory), so a walk spends nearly all of its pass waiting for answers:
 * a pass over one session at a time deleted 480 to 760 objects of it and
 * stopped. A retention batch of 315 sessions then took over a day to drain, at
 * about eight sessions an hour. Listings of four different sessions at once,
 * measured read-only, ran within 16% of the page latency of one alone.
 *
 * Bounded, not open-ended: each deletion is up to sixteen deletes in flight
 * through the client every request handler shares, whose pool is 256 sockets
 * (MAX_SOCKETS there), and a background reconcile is not what a download should
 * wait behind. Eight lanes at most, which is half the pool at sixteen deletes a
 * lane and leaves the rest to the requests; four by default, a quarter; and one
 * is the behaviour this had before. The deadline is the pass's, not a session's:
 * every walk gets what the pass has left, so the budget still bounds the whole
 * of it.
 */
export const CLEANUP_CONCURRENCY = envInt("SESSION_CLEANUP_CONCURRENCY", 4, { min: 1, max: 8 });

/**
 * How many directories of one session's files a pass lists at once.
 *
 * What the lanes above did not reach: each lane walked its session one
 * directory at a time, and a session left over from a retention batch is a few
 * thousand directories of one or two objects, each a listing of 100 to 450
 * milliseconds, so a lane deleted 400 to 800 objects in its thirty seconds and
 * the whole pass about 2,600. Listings are what the pass waits on, and the store
 * answered a read-only walk of such a tree at 25 listings a second with four in
 * flight, 54 with eight and 69 with sixteen, the latency of each staying about
 * the same (a mean of 135 to 148 milliseconds). Four lanes of four is sixteen in
 * flight, the top of what was measured and about 2.8 times the listings a second
 * of four lanes of one; one is the walk this had before. At most four, so that
 * eight lanes of four listings and sixteen deletes are 160 of the 256 sockets
 * that every request handler shares: the deletes of a session are capped at
 * sixteen however many walk it, and the listings are what this adds.
 */
export const CLEANUP_WALKERS = envInt("SESSION_CLEANUP_WALK_CONCURRENCY", 4, { min: 1, max: 4 });

/** How many failed attempts make a pending deletion worth reporting as stuck. */
const STUCK_MIN_ATTEMPTS = 3;

/** A deletion this pass has to finish. */
interface PendingCleanup {
  session_id: string;
  /** The owner the objects are filed under, which is the row's, not a caller's. */
  user_id: string | null;
}

/**
 * Finish the deletions that are due, oldest schedule first.
 *
 * Bounded three times: by the batch, which is about the size of the backlog, by
 * {@link SWEEP_BUDGET_MS}, which is about the tick this runs inside, and by
 * {@link CLEANUP_CONCURRENCY}, which is about the store. A budget more generous
 * than the request's, since nobody is waiting on this one, but a budget
 * nonetheless -- the deadline is passed down so that a session too large for
 * what is left stops at a page boundary instead of overrunning it.
 *
 * A few at a time rather than all at once, because the work is a
 * page-at-a-time walk of somebody's whole workspace and the pool it goes through
 * is shared with request handling -- twenty of them at once is how a background
 * reconcile becomes the reason a download is slow. Each walk spends nearly all
 * its time waiting on the store, though, so one at a time left the store idle
 * and the queue a day long. The rows are taken in schedule order whatever the
 * number of lanes, so a session that ended its last pass on the budget -- and
 * was scheduled for the end of that pass -- is behind every other that was
 * already due, and takes its turn again after theirs.
 *
 * @returns how many deletions this pass finished.
 */
export async function sweepSessionCleanups(
  lease?: LeaderLease,
  concurrency = CLEANUP_CONCURRENCY,
): Promise<number> {
  const due = (await db.query(
    `SELECT session_id, user_id
       FROM claw_sessions
      WHERE cleanup_state = 'pending'
        AND (cleanup_next_at IS NULL OR cleanup_next_at <= NOW())
      ORDER BY cleanup_next_at NULLS FIRST
      LIMIT $1`,
    [CLEANUP_BATCH],
  )).rows as PendingCleanup[];
  if (!due.length) return 0;

  const deadline = Date.now() + SWEEP_BUDGET_MS;
  let finished = 0;
  let attempted = 0;
  let next = 0;
  let stopped = false;

  // One lane: takes the next due row, finishes it, takes another. Nothing here
  // is shared between lanes but these four counters, and they change only
  // between awaits, so no lane sees one half-updated.
  const lane = async (): Promise<void> => {
    while (!stopped && next < due.length) {
      // Checked here, beside the budget, because the two bound the same traversal
      // for the same reason: past either one this pass may not keep acting. The
      // difference is what they protect. The budget stops a pass that is merely
      // slow; this stops a pass that is no longer exclusive -- a dropped lock
      // connection releases the advisory lock server-side, so another replica
      // is already free to take the same rows while this loop is between
      // statements, and two holders deleting one session's S3 objects and
      // writing its KV keys decide against each other's half-finished state.
      //
      // A boundary, not a rollback: what this pass already deleted stays
      // deleted, and a session already running is left to reach its own
      // boundary, as it was when there was only one. The rows it stops before
      // are left `pending`, which is the state the next leader selects on, so
      // nothing is lost by stopping -- only by continuing.
      const lost = lease?.lost();
      if (lost) {
        stopped = true;
        logger.error(
          { finished, attempted, remaining: due.length - next, err: lost.message },
          "session_cleanup.stopped (the lock connection dropped, so this pass was no "
          + "longer exclusive and the rest of it is left to the next leader)",
        );
        return;
      }
      // A session is started only with a slice worth having, except the first of
      // the pass: that one gets whatever there is, so that a budget no larger than
      // the slice cannot leave the whole queue unvisited, and a pass that was
      // descheduled between computing its deadline and starting is not a pass
      // that did nothing. Whatever this stops before is untouched -- still
      // `pending`, no attempt counted -- and is the first the next pass takes.
      const left = deadline - Date.now();
      if (attempted === 0 ? left <= 0 : left < MIN_SESSION_SLICE_MS) return;
      const row = due[next++];
      attempted += 1;
      // No platform key: there is no caller to take one from, and nothing here
      // needs one. The compute side is Brain's, reached through the parked
      // `hands.<sid>` handle that carries the session's own key -- see
      // sweepStaleHands in brain/src/sandbox/reaper.ts.
      const incomplete = await runSessionCleanup(
        { sessionId: row.session_id, ownerId: row.user_id },
        { budgetMs: left, walkers: CLEANUP_WALKERS },
      );
      await recordCleanupOutcome(row.session_id, incomplete);
      if (!incomplete.length) finished += 1;
    }
  };
  // Every lane is waited for, including after one has thrown: this returns, and
  // the leader lock is let go, only once nothing it started is still running --
  // a lane left running behind a rejected pass would be a second holder.
  const laneCount = Math.max(1, Math.min(concurrency, due.length));
  const settled = await Promise.allSettled(Array.from({ length: laneCount }, lane));
  const failed = settled.find((l): l is PromiseRejectedResult => l.status === "rejected");
  if (failed) throw failed.reason;
  logger.info(
    { due: due.length, attempted, finished, lanes: laneCount, walkers: CLEANUP_WALKERS },
    "session_cleanup.pass_complete",
  );
  return finished;
}

/** The oldest unfinished deletion, and how many others are as old. */
export interface StuckCleanups {
  sessionId: string;
  attempts: number;
  error: string | null;
  pendingSec: number;
  /**
   * Why this one is named: `failing` for a deletion that has failed at least
   * {@link STUCK_MIN_ATTEMPTS} times since it last made progress, `overdue` for
   * one that has been unfinished for {@link OVERDUE_AFTER_SEC} and is not failing.
   */
  reason: "failing" | "overdue";
  /** How many deletions qualify for either reason, this one included. */
  stuck: number;
  /** How many of them are failing; the rest are overdue. */
  failing: number;
}

/**
 * Name the oldest deletion that is not getting anywhere, if there is one.
 *
 * Counted over every outstanding row and not only the batch above, so a pass
 * that reconciles twenty backfilled sessions cannot hide the one that has been
 * failing since yesterday. The count comes from the same statement as the
 * sample: two queries would let the number and the session it names disagree,
 * and the number on its own says nothing an operator can start from.
 *
 * Only rows that have been tried {@link STUCK_MIN_ATTEMPTS} times, which is the
 * same as rows that got nowhere: an attempt is counted for a cleanup that failed
 * and for one whose clock ran out before it had reached the files, and withheld
 * only from one that was in the files when the clock stopped. So a deletion that
 * can never finish accumulates attempts and arrives here however many passes it
 * takes, while a session merely too large for one pass does not -- until it is
 * overdue, below.
 *
 * Three rather than one because a single attempt proves little: one pass can
 * lose a race with the clock, a restart or a store that blinked, and nothing
 * has yet been retried. The backoff is a minute and then two, so a row that is
 * really failing has its three attempts within minutes of being first tried --
 * far inside the threshold above, so nothing real is reported later for it.
 *
 * What the count excludes is the row a retention pass or the upgrade backfill
 * put in the queue and the sweep has not reached, or has tried once -- a queue
 * draining at about a session a tick, all of it older than the stuck threshold,
 * and reporting it would make the hours after one such pass a page about
 * sessions that are being dealt with as designed. Only the hours: past
 * {@link OVERDUE_AFTER_SEC} the queue is not draining fast enough, whatever it
 * is doing, and is reported for that.
 *
 * The attempts are the ones since the last pass that got somewhere. Measured on
 * production, a session that had failed nine times while the store was
 * misbehaving was then deleting objects on every turn it got, and was reported
 * at error on every tick of every replica -- retrying is not fixing it, the
 * report said, of a row that every retry was fixing. A pass that ends only on
 * the budget (it deleted objects and nothing failed) now clears the counter
 * (see recordCleanupOutcome), so a row is named for what it has failed at since
 * it last made progress. A row the old code left with its failures counted and
 * its error `budget` is cleared the same way, by its own next pass, and is
 * reported until then: nothing here can tell what that `budget` meant when it
 * was written.
 *
 * The other way into the report is age alone: a deletion still pending after
 * {@link OVERDUE_AFTER_SEC} is named whatever it has done, because a row whose
 * passes keep deleting objects has no failures to count and can be unfinished
 * for ever. Progress clears the failures, so without this a deletion that
 * advanced a little every pass, or that new files kept refilling, was the one
 * kind of stuck row nothing reported. The oldest qualifying row is the one named
 * and `reason` says which way in it came; `failing` says how many of the rest
 * came in the first.
 *
 * @returns the report, or null when every outstanding deletion is recent.
 */
export async function stuckCleanups(): Promise<StuckCleanups | null> {
  const r = await db.query(
    `SELECT session_id,
            cleanup_attempts,
            cleanup_error,
            EXTRACT(EPOCH FROM (NOW() - deleted_at))::int AS pending_sec,
            COUNT(*) OVER ()::int AS stuck,
            COUNT(*) FILTER (WHERE cleanup_attempts >= $2::int) OVER ()::int AS failing
       FROM claw_sessions
      WHERE cleanup_state = 'pending'
        AND deleted_at < NOW() - ($1::int * INTERVAL '1 second')
        AND (cleanup_attempts >= $2::int
             OR deleted_at < NOW() - ($3::int * INTERVAL '1 second'))
      ORDER BY deleted_at
      LIMIT 1`,
    [STUCK_AFTER_SEC, STUCK_MIN_ATTEMPTS, OVERDUE_AFTER_SEC],
  );
  const row = r.rows[0] as {
    session_id: string;
    cleanup_attempts: number;
    cleanup_error: string | null;
    pending_sec: number;
    stuck: number;
    failing: number;
  } | undefined;
  if (!row) return null;
  return {
    sessionId: row.session_id,
    attempts: row.cleanup_attempts,
    error: row.cleanup_error,
    pendingSec: row.pending_sec,
    reason: row.cleanup_attempts >= STUCK_MIN_ATTEMPTS ? "failing" : "overdue",
    stuck: row.stuck,
    failing: row.failing,
  };
}

/** More deletions are due than one pass takes on. */
export interface CleanupBacklog {
  /** How many pending deletions are due now. */
  due: number;
  /** How long the one that has been due longest has been due. */
  oldestDueSec: number;
  /**
   * How long ago the oldest of them was deleted. Not the same number: a row that
   * ended its last pass on the budget is due from the end of that pass, so a
   * queue of rows taking turns reads as minutes old by the line above and as
   * the age of the deletion by this one.
   */
  oldestDeletedSec: number;
}

/**
 * Say how long the queue is, when it is longer than one pass takes on.
 *
 * The other half of {@link stuckCleanups}: that one says a row is failing, this
 * one says the rows are merely waiting. A retention pass deletes hundreds of
 * sessions in a minute and the sweep finishes about one a pass, so for hours the
 * pending set is long and none of it is wrong -- which is what an operator
 * reading a stuck report has to be able to tell from a deletion that is. The
 * count is of what is due and not of everything pending: a row waiting out its
 * backoff is not in the queue, it is in the stuck report.
 *
 * Counted over the same predicate as the scan, so "due" means what the next
 * pass will select from, and in one statement with the age for the reason the
 * stuck report's is.
 *
 * @returns the queue, or null when one pass can take all of it.
 */
export async function cleanupBacklog(): Promise<CleanupBacklog | null> {
  const r = await db.query(
    `SELECT COUNT(*)::int AS due,
            COALESCE(
              EXTRACT(EPOCH FROM (NOW() - MIN(COALESCE(cleanup_next_at, deleted_at))))::int,
              0
            ) AS oldest_due_sec,
            COALESCE(EXTRACT(EPOCH FROM (NOW() - MIN(deleted_at)))::int, 0) AS oldest_deleted_sec
       FROM claw_sessions
      WHERE cleanup_state = 'pending'
        AND (cleanup_next_at IS NULL OR cleanup_next_at <= NOW())`,
  );
  const row = r.rows[0] as
    | { due: number; oldest_due_sec: number; oldest_deleted_sec: number }
    | undefined;
  if (!row || !(row.due > CLEANUP_BATCH)) return null;
  return { due: row.due, oldestDueSec: row.oldest_due_sec, oldestDeletedSec: row.oldest_deleted_sec };
}

/**
 * One pass: finish what is due, then say whether anything is stuck, and whether
 * the rest is only waiting its turn.
 *
 * The report comes after the work so that a deletion this pass has just
 * completed is not reported as outstanding, and it runs whether or not the pass
 * found anything to do -- a row whose backoff has not elapsed is not due and is
 * exactly the row worth reporting.
 */
export async function runCleanupSweep(lease?: LeaderLease): Promise<void> {
  await sweepSessionCleanups(lease);
  const stuck = await stuckCleanups();
  if (stuck) {
    logger.error(
      { ...stuck, thresholdSec: STUCK_AFTER_SEC, overdueSec: OVERDUE_AFTER_SEC },
      stuck.reason === "failing"
        ? "session_cleanup.stuck (a session reported as deleted still has files, a sandbox "
          + "handle or a tombstone outstanding, and retrying is not fixing it)"
        : "session_cleanup.stuck (a session reported as deleted still has files, a sandbox "
          + "handle or a tombstone outstanding after overdueSec: it is queued or being worked "
          + "on, and the sweep is not draining deletions as fast as they arrive; "
          + "session_cleanup.backlog is the queue)",
    );
  }
  const backlog = await cleanupBacklog();
  if (backlog) {
    logger.warn(
      { ...backlog, batch: CLEANUP_BATCH, budgetMs: SWEEP_BUDGET_MS },
      "session_cleanup.backlog (more deletions are due than one pass takes on, so they "
      + "are queued behind each other and draining; session_cleanup.stuck is the line "
      + "that means one of them is failing)",
    );
  }
}
