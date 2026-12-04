// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Sweeper (task-design.md §9.4 R-3).
 *
 * Periodic background reconciler that fixes drift between PostgreSQL,
 * DagHandleMap (NATS KV), and SaFE workloads:
 *
 *   - Back-stop runs past their `deadline_at` (or, for rows predating that
 *     column, past `BRAIN_TASK_TIMEOUT_SEC`), marking them terminal and
 *     interrupting whatever is still executing them.
 *   - Release sessions stuck at `agent_status = 'running'`.
 *   - Tear handle KV entries whose DAG root is already terminal.
 *   - Hands KV entries whose backing workload is unreachable get a
 *     warning log; we leave the actual teardown to ensureSandbox's
 *     existing destroyHands path so we don't race Brain rebuilds.
 *   - Finish session deletions whose cleanup did not complete in the request
 *     that asked for them (see sessions/cleanup-sweep.ts).
 */
import { interruptKeyOf } from "./lifecycle.js";
import { commitSessionDeletion } from "../sessions/teardown.js";
import { withCompletionLock } from "../events/completion-lock.js";
import { db, inTransaction } from "../infra/db.js";
import { metrics } from "../infra/metrics.js";
import { parkHandsOfSettledSessions } from "./park-settled-hands.js";
import { backfillPlatformFacts, drainPendingPlatformFacts } from "./platform-backfill.js";
import { publishEvent } from "../events/store.js";
import pino from "pino";
import {
  APP_MAX_STOP_GRACE_SEC,
  appendAttemptRecord, bankQueuedMs, endAttemptRecord, interruptSubject,
  noteAttemptRenewal, openAttemptRecord,
  BG_VERDICT_TTL_MS,
  type AttemptRecord,
} from "@claw/protocol";
import {
  CLAW_ASSISTANT_ENABLED, DOORBELL_DEAD_LEASE_GRACE_SEC, DOORBELL_TAKEOVER_SWEEP_MS, RUN_LEASE_HEARTBEAT_MS, RUN_LEASE_TTL_MS,
  envBool, envInt, LEASE_LOST_GRACE_SEC, RUN_FAT_PREPARING_RECONCILE, TASK_SWEEPER_TICK_MS,
} from "../config.js";
import { jsm, kv, nc, TASK_STREAM, taskDeliverySettlement } from "../infra/nats.js";
import { isNoMessageFound } from "./sandbox-stopper.js";
import { LEADER_LOCK_IDS, type LeaderLease, withLeaderLock } from "../infra/leader-lock.js";
import { drainOldestPendingMessage } from "../events/consumer.js";
import { runCleanupSweep } from "../sessions/cleanup-sweep.js";
import { releaseFinishedWorkspaceSaves, workspaceSaveHeldSql, workspaceSaveHoldsSession } from "../sessions/save-hold.js";
// `handleRegistry` is this branch's replacement for the bare `handleMap()`
// accessor main imported here: same KV bucket, but every read goes through the
// registry so a lookup can be re-read consistently before a destroy. The only
// caller in this file is reapOrphanHandles, so the rename is the whole change.
import {
  handleRegistry, stopAllHandlesForDag, type SessionBackgroundWork,
} from "./sandbox-stopper.js";
import {
  DISPATCH_RECONCILE_LEASE_SEC, queuedExits, requeueSojournSql,
  RUN_BUDGET_BACKSTOP_GRACE_SEC, RUN_QUEUE_MAX_SEC,
} from "./run-budget.js";
import { applyTaskStatusTransition } from "./db.js";
import type { ClawTaskRow } from "./types.js";
import { applyToLedger, settleTerminalRuns } from "./run-time-ledger.js";
import {
  releaseRefsOfDeletedSessions, releaseRefsOfFinishedRuns, releaseRefsOfIdleSessions, releaseRunUse,
  releaseRunUseStrict,
} from "../workspace/store.js";
import {
  ACTIONABLE_RECEIPT_SQL, deliverySettledSql, failChatRunDispatch, gateNamesEndedTurnSql, gateOwnershipEnforced,
  hasHolderEvidence, noDeliveryInFlightSql,
  parseDispatchCompensationRecord, SWEEPABLE_RUN_STATUSES, UNSUPPORTED_RECEIPT_SQL,
} from "./chat-run.js";
import { sweepAssistant } from "../assistant/sweep.js";
import { observePendingQueue, pruneQuarantinedMessages, retryQuarantineNotices } from "./pending-quarantine.js";

const logger = pino({ name: "task-sweeper" });

// Every one of these is a "how long before this counts as dead" window, so
// zero is not a shorter window -- it reaps everything the first time it runs.
const BRAIN_TASK_TIMEOUT_SEC = envInt("BRAIN_TASK_TIMEOUT_SEC", 60 * 60, { min: 1 });
const WAIT_EXTERNAL_DEFAULT_SEC = envInt("WAIT_EXTERNAL_DEFAULT_SEC", 30 * 60, { min: 1 });
// How long a session may sit at agent_status='running' with no sign of life.
// Defaults to the task timeout so the two agree unless deliberately split: both
// answer the same question, one for a claw_tasks row and one for a session.
const SESSION_STUCK_TIMEOUT_SEC = envInt(
  "SESSION_STUCK_TIMEOUT_SEC",
  BRAIN_TASK_TIMEOUT_SEC,
  { min: 1 },
);
/**
 * How long background work may keep the sandbox of a work item's worker once
 * the item no longer has its worker doing anything: it waits for a person
 * (`needs_you`) or it is over (`done`).
 *
 * Background shells hold a parked sandbox for as long as they run, which is
 * right for a chat whose user started a job and will come back to it. A work
 * item's worker is different: once its turn ended with a question for a person,
 * or the item closed, nothing in the session reads what those shells produce,
 * and the person may answer hours later or never. A review session that started
 * a Postgres for its tests and left it running held a pool-cpu sandbox for
 * two hours this way (a reviewer's held merges). Past this quiet time
 * the sandbox is stopped like any other orphan; the item, the session and its
 * history stay, and the next turn (the person's answer) starts a fresh sandbox.
 */
const WAITING_ITEM_SANDBOX_RELEASE_SEC = envInt(
  "WAITING_ITEM_SANDBOX_RELEASE_SECONDS", 15 * 60, { min: 60 },
);

/**
 * The work item `sessionId` is the worker of (one at most: the column is
 * unique), when it waits for a person, only watches a pull request after its
 * result was delivered, or is over, nothing is queued for the
 * session, and the session's last run -- or the item's last change, whichever
 * is later -- is at least WAITING_ITEM_SANDBOX_RELEASE_SEC ago. Null otherwise,
 * and null on a failed read: keeping the sandbox one more tick is what the
 * sweep did before this existed.
 */
export async function waitingItemPastRelease(
  sessionId: string,
  releaseSec: number = WAITING_ITEM_SANDBOX_RELEASE_SEC,
): Promise<{ itemId: string; boardState: string; quietSec: number } | null> {
  // Work items exist only with the assistant on (assistant/schema.ts).
  if (!sessionId || !CLAW_ASSISTANT_ENABLED) return null;
  try {
    const r = await db.query(
      `SELECT w.item_id, w.board_state, w.params ? 'watching_pr' AS watching,
              EXTRACT(EPOCH FROM NOW() - GREATEST(
                w.updated_at,
                (SELECT MAX(COALESCE(t.completed_at, t.started_at, t.created_at)) FROM claw_tasks t WHERE t.session_id = $1)
              ))::float8 AS quiet_sec,
              EXISTS (SELECT 1 FROM claw_pending_messages p WHERE p.session_id = $1) AS queued
         FROM claw_work_items w
        WHERE w.worker_session_id = $1`,
      [sessionId],
    );
    const row = r.rows[0] as
      | { item_id: string; board_state: string; watching: boolean; quiet_sec: number | string | null; queued: boolean }
      | undefined;
    // A delivered result's item that only watches its pull request (`watching_pr`) waits for GitHub as one in needs_you waits for a person.
    if (!row || (row.board_state !== "needs_you" && row.board_state !== "done" && !row.watching) || row.queued) return null;
    const quietSec = Number(row.quiet_sec);
    if (row.quiet_sec === null || !Number.isFinite(quietSec) || quietSec < releaseSec) return null;
    return { itemId: row.item_id, boardState: row.board_state, quietSec: Math.round(quietSec) };
  } catch (err) {
    logger.warn({ sessionId, err: (err as Error)?.message ?? err }, "sweeper.waiting_item_read_failed");
    return null;
  }
}

/**
 * How long the orphan sweep will wait for a background-work verdict that has
 * not been published yet, before it stops waiting for one.
 *
 * The wait exists because a verdict that has not been measured is not a
 * measurement of zero: a chat that has just ended leaves its sandbox parked
 * with the verdict fields deliberately cleared, and Brain's keepalive sweep
 * publishes the first answer about the new idle period one interval later
 * (SANDBOX_KEEPALIVE_INTERVAL_SEC, 60s by default). Reaping inside that window
 * is reaping on the absence of evidence, which is the defect this guard is for.
 *
 * The bound exists because "wait for a verdict" is only safe while something is
 * producing verdicts. A fleet with the keepalive sweep switched off entirely
 * (SANDBOX_KEEPALIVE_INTERVAL_SEC <= 0, which is permitted whenever
 * BG_SHELL_ENABLED is false) publishes none, ever, and an unbounded wait would
 * make this sweep permanently dead for its own primary case -- the leak it
 * exists to stop. That failure has already shipped on this branch once and must
 * not be reintroduced through the back door.
 *
 * One verdict lifetime is the value because it is the same span the reader uses
 * to decide a published verdict is too old to believe: past it, an entry that
 * still has nothing to say is not mid-measurement, it is unmeasured. In a fleet
 * that is measuring, the wait is never reached -- the answer arrives in about a
 * minute, well inside it -- so this bound bites only where the alternative is
 * waiting forever.
 *
 * It bounds the other wait on this path too: for the park of a sandbox whose run
 * ended and whose entry has no `idleSince` yet (`unparked`), counted from the end
 * of the session's last run. Brain writes the park right after the end (0.1 s in
 * the case this came from); a brain that died between the two never does, and past
 * this the sandbox is an
 * orphan like any other. (A sweep that cannot read that end defers instead; it
 * asks again on the next tick.)
 */
const ORPHAN_BG_VERDICT_WAIT_MS = BG_VERDICT_TTL_MS;

/**
 * How many of a session's live tasks the orphan sweep will enumerate before it
 * stops claiming to have seen all of them.
 *
 * The guard below is an assertion about EVERY live task in the session, so a
 * truncated list is not a smaller answer to the same question -- it is a
 * different question, and the row it did not read is exactly the one that may
 * be holding the workload about to be stopped. Past this many rows the answer
 * is `unknown`, which defers, the same as a read that failed outright.
 *
 * A session with two hundred simultaneously non-terminal tasks is not a shape
 * this system produces. If one ever appears, an operator gets a named log line
 * saying the sweep declined rather than a sweep that quietly reaped under it.
 */
const LIVE_TASK_SCAN_LIMIT = 200;

/** One non-terminal task of a session, and where its workload can be named. */
interface LiveTaskRow {
  task_id: string;
  dag_root_task_id: string | null;
  sandbox_workload_id: string | null;
}

/**
 * What a session's live work is holding, as far as this sweep can establish.
 *
 * `unknown` is not a quieter `idle`, and the whole safety of the narrowed
 * guard rests on keeping them apart. `idle` means the database was read and
 * there is no non-terminal task in this session. `unknown` means there IS live
 * work and this sweep could not find out what it holds -- a failed query, a
 * registry read that threw, or a live task that has not yet been given a
 * workload by anybody. Only `idle` and a `holding` set that misses the
 * candidate may license a stop.
 */
type SessionHoldings =
  | { state: "idle" }
  | { state: "unknown"; reason: string }
  | { state: "holding"; workloads: Set<string>; tasks: number };

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Every workload the session's live tasks hold, or why that cannot be said.
 *
 * Three stores can name the workload a live task is on, and none of them is
 * sufficient alone, so all three are unioned and the union is only believed
 * when it is non-empty:
 *
 *   - **The DAG handle registry.** Brain registers a handle under
 *     `dag_root_task_id ?? task_id` the moment SaFE assigns a workload id
 *     (`makeOnProvisioned`), i.e. while the task is still `preparing` and the
 *     pod may still be queued for a GPU, and reuse registers the ADOPTING DAG
 *     the same way. So this is the earliest and the most complete of the three.
 *     It is read from the stream leader, not from the local replica: the
 *     load-bearing answer here is the negative one -- "this live task does not
 *     hold that workload" -- and a direct read that is merely behind an
 *     acknowledged registration would answer it wrongly in the one direction
 *     that costs a running pod. A read that throws is `unknown`, never "holds
 *     nothing".
 *   - **`claw_tasks.sandbox_workload_id`.** Written best-effort when the run
 *     reports itself running, which is AFTER `ensureHands` returns -- so it is
 *     NULL for the whole of `preparing` and can lag a rebuild. It can only add
 *     a workload to the set, never remove one, so its staleness defers rather
 *     than reaps.
 *   - **`hands.<session>`**, read by the caller through the background-work
 *     reader it already runs. Not part of this union because it is a property
 *     of the session rather than of a task; the caller applies it separately.
 *
 * A live task that names no workload in any of them is the case the guard
 * exists to get right: a task sitting `preparing` before anything has been
 * created for it holds nothing YET, and it is about to either create a sandbox
 * or adopt the session's existing one -- possibly the very one being
 * considered. Reading it as "holds nothing, so reap everything" is how a pod
 * gets pulled out from under the task that was one moment away from using it.
 * It answers `unknown`, and `unknown` defers.
 */
async function liveWorkHoldings(
  sessionId: string,
  memo: Map<string, SessionHoldings>,
): Promise<SessionHoldings> {
  const cached = memo.get(sessionId);
  if (cached) return cached;
  const answer = await resolveLiveWorkHoldings(sessionId);
  memo.set(sessionId, answer);
  return answer;
}

async function resolveLiveWorkHoldings(sessionId: string): Promise<SessionHoldings> {
  let rows: LiveTaskRow[];
  try {
    const live = await db.query(
      `SELECT task_id, dag_root_task_id, sandbox_workload_id
         FROM claw_tasks
        WHERE session_id = $1
          AND status NOT IN ('completed','failed','cancelled')
        LIMIT $2`,
      [sessionId, LIVE_TASK_SCAN_LIMIT + 1],
    );
    rows = (live.rows ?? []) as LiveTaskRow[];
  } catch (e) {
    return { state: "unknown", reason: `live_task_query_failed: ${errMsg(e)}` };
  }
  if (rows.length === 0) return { state: "idle" };
  if (rows.length > LIVE_TASK_SCAN_LIMIT) {
    return { state: "unknown", reason: "live_tasks_past_scan_limit" };
  }
  // The key Brain registers a handle under, which for a standalone task -- a
  // chat turn -- is its own task id, because `dag_root_task_id` is NULL for
  // one. Collected before any read so each root is leader-read ONCE: every node
  // of a fan-out shares a root, and a session's live work is much more often
  // many nodes of one DAG than many DAGs.
  const byRoot = new Map<string, Set<string>>();
  for (const row of rows) {
    const dagRoot = row.dag_root_task_id || row.task_id;
    if (dagRoot) byRoot.set(dagRoot, new Set());
  }
  for (const [dagRoot, into] of byRoot) {
    try {
      for (const info of Object.values(await handleRegistry.listForDagConsistent(dagRoot))) {
        if (info.workload_id) into.add(info.workload_id);
      }
    } catch (e) {
      return { state: "unknown", reason: `handle_read_failed(${dagRoot}): ${errMsg(e)}` };
    }
  }
  const workloads = new Set<string>();
  for (const row of rows) {
    const dagRoot = row.dag_root_task_id || row.task_id;
    const held = new Set(byRoot.get(dagRoot) ?? []);
    if (row.sandbox_workload_id) held.add(row.sandbox_workload_id);
    if (held.size === 0) {
      return { state: "unknown", reason: `live_task_holds_nothing_yet(${row.task_id})` };
    }
    for (const workloadId of held) workloads.add(workloadId);
  }
  return { state: "holding", workloads, tasks: rows.length };
}

/**
 * How long ago the last run of a session ended, by the database's own clock.
 *
 * What the orphan sweep dates an unparked sandbox from: the park is written by
 * the run that ended, so the wait for it starts at that end, and the end is on
 * the run rows (`completed_at`, stamped by every terminalization). The session's
 * latest rather than the DAG owner's, because a sandbox is passed from one run
 * to the next in a session and the run that parks it is the last one to end, not
 * the one that created it.
 *
 * Three answers kept apart: `ended` (a run of the session ended that long ago),
 * `none` (no run of it has ended, so there is no park to wait for) and
 * `unreadable` (the read failed, which is not `none`).
 */
type SessionRunEnd =
  | { state: "ended"; agoMs: number }
  | { state: "none" }
  | { state: "unreadable"; reason: string };

async function sessionLastRunEndedAgo(sessionId: string): Promise<SessionRunEnd> {
  try {
    const r = await db.query(
      `SELECT EXTRACT(EPOCH FROM NOW() - MAX(completed_at))::float8 AS ended_ago_sec
         FROM claw_tasks
        WHERE session_id = $1 AND completed_at IS NOT NULL`,
      [sessionId],
    );
    const raw = (r.rows[0] as { ended_ago_sec?: number | string | null } | undefined)?.ended_ago_sec;
    if (raw === null || raw === undefined) return { state: "none" };
    const sec = Number(raw);
    if (!Number.isFinite(sec)) return { state: "unreadable", reason: `not_a_number(${String(raw)})` };
    // A completion stamped ahead of the database's clock (it moved back, as a
    // failover to a replica running behind does) reads as the future. Zero age,
    // so the wait runs from the moment the clock reaches the stamp: bounded by the
    // skew plus the wait, and by no more than that, rather than negative.
    return { state: "ended", agoMs: Math.max(0, Math.round(sec * 1000)) };
  } catch (e) {
    return { state: "unreadable", reason: errMsg(e) };
  }
}

/**
 * Does the session's `hands.<session>` slot currently name one of the
 * workloads this sweep is about to stop?
 *
 * Derived from the background-work answer the sweep already reads rather than
 * from a second point read, because that reader's workload match IS this
 * question: every state except the three below is reached only after the
 * binding was found to name one of the workloads asked about.
 *
 * `"unknown"` for an unreadable store, which is where every other unknown on
 * this path lands too.
 */
function bindingNamesOneOf(bg: SessionBackgroundWork): boolean | "unknown" {
  if (bg.state === "unreadable") return "unknown";
  if (
    bg.state === "running" || bg.state === "awaiting" || bg.state === "unparked"
    || bg.state === "reusable"
  ) return true;
  return bg.reason !== "no_binding" && bg.reason !== "other_sandbox"
    && bg.reason !== "no_workload";
}

/**
 * Whether the deadline backstop is allowed to act on chat runs.
 *
 * Narrower than it sounds, and deliberately: it gates `reapStaleTasks` and
 * nothing else. What makes that reaper different is not that it writes to the
 * row but that it publishes an interrupt, and an interrupt is keyed by session
 * rather than by run. A session outlives any one turn, so a shadow row left
 * open by a bug and reaped an hour later would abort whatever the user happened
 * to be running at that moment -- a failure worse than the wrong row that
 * caused it. Off until chat rows have been shown to close reliably.
 *
 * `reapLostLeases` is not behind it. An expired lease is direct evidence rather
 * than an inference from a timeout, it publishes no interrupt, and the row it
 * closes is read by the worker that eventually takes the delivery over, so
 * leaving chat rows out would leave exactly the runs this table exists to make
 * durable un-reaped.
 */
const RUN_ROWS_SWEEPABLE = envBool("RUN_ROWS_SWEEPABLE", false);

/**
 * Injection seam for the terminal events a reap has to announce.
 *
 * The census `reapOrphanHandles` traverses is NOT here, and that is the merge
 * of two branches rather than an oversight. It used to be reached through a
 * bare `handleMap()` bound by a module-level memo over a NATS KV bucket that no
 * caller could reach without a broker, which left the one sweep with an
 * irreversible action -- it destroys sandboxes -- as the one sweep whose loop no
 * test could enter. Naming it as a port here was one answer; going through
 * `handleRegistry` (sandbox-stopper.ts) is the other, and it is the one that
 * landed, because the registry is an exported object whose `listAll` a test can
 * replace directly and whose reads can be re-read consistently before a
 * destroy. Listing it in both places would be worse than either: a test would
 * stub the port and drive a traversal that no longer reads it.
 */
export const sweeperPorts = {
  publishSessionEvent: publishEvent,
  drainPendingMessage: drainOldestPendingMessage,
  deliverySettlement: taskDeliverySettlement,
};

let stopped = false;
let timer: NodeJS.Timeout | null = null;
let takeoverTimer: NodeJS.Timeout | null = null;

/**
 * An app run (`mode = 'app'`) past its deadline by the backstop's grace (`$3`) but
 * not yet by its application's stop grace on top, which `reapStaleTasks` leaves
 * alone.
 *
 * An app run's deadline is the moment the Brain stops it (`pastDeadline`, and the
 * deadline the dispatch carries): the Brain then sends SIGTERM and waits up to the
 * manifest's `stop_grace_sec` (bounded at `$5`, APP_MAX_STOP_GRACE_SEC) for the
 * application to write its own result, holding the run's lease throughout. Closing
 * the task inside that wait would end the run before the Brain's own deadline
 * handling does, as `run_budget_exhausted` instead of the `deadline` it is. The
 * grace is the one recorded at admission (`metadata.app_stop_grace_sec`); a run
 * admitted before it was recorded waits the ceiling. A row in the window that the
 * never-claimed arm would take waits at most the same.
 */
const APP_IN_STOP_GRACE_SQL = `(mode = 'app'
         AND deadline_at IS NOT NULL
         AND deadline_at < NOW() - ($3::int * INTERVAL '1 second')
         AND deadline_at >= NOW() - (($3::int + CASE WHEN metadata->>'app_stop_grace_sec' ~ '^[0-9]{1,9}$'
                                                  THEN LEAST((metadata->>'app_stop_grace_sec')::int, $5::int)
                                                  ELSE $5::int END) * INTERVAL '1 second'))`;

/**
 * Backstop for runs that outlived their budget and did not stop themselves.
 *
 * This used to be the only enforcement there was, and it enforced nothing: the
 * statement wrote `failed / brain_timeout` onto the row and stopped there. The
 * Brain process running the task never heard about it, so it carried on calling
 * the model and holding its sandbox while the UI showed the run as failed — and
 * for DAG rows, `reapOrphanHandles` then destroyed that sandbox within a tick,
 * leaving the still-running process to fail on its next tool call with an error
 * that mentioned neither a timeout nor a budget.
 *
 * Two things changed. Rows are judged against their own `deadline_at`, so a run
 * that declared a longer budget gets it and one that declared none still falls
 * back to the old global constant. And every row reaped here is followed by an
 * interrupt on the channel Brain already listens to, the same one the stop
 * button uses, so a process that is still alive ends the way a cancelled run
 * ends instead of being lied about.
 *
 * The grace period is what makes this a backstop rather than a competitor: the
 * run gets its own chance to notice the deadline and report a reason first.
 *
 * The second arm is for rows no worker ever claimed. A lease is written by the
 * worker executing the run, so a row the API moved to `preparing` and nothing
 * ever picked up -- the fleet was down, or the message aged out of the stream
 * -- has no lease for `reapLostLeases` to expire and a deadline that is hours
 * away, which for a graph node means a day of a row claiming to be preparing
 * and a DAG stalled behind it. Judging those by the old global timeout is the
 * behaviour they had before there was a budget, and it is the right one: the
 * question they pose is liveness, not how long the run may take. A row being
 * executed by a worker too old to take a lease is judged the same way, which is
 * also what it had before.
 */
export async function reapStaleTasks(): Promise<number> {
  const reaped = await applyTaskStatusTransition(
    { sql: "CASE WHEN status = 'cancelling' THEN 'cancelled' ELSE 'failed' END", terminal: true },
    {
      setSql: [
        `failure_reason = CASE
             WHEN status = 'cancelling' THEN 'cancelled'
             WHEN deadline_at IS NOT NULL
                  AND deadline_at < NOW() - ($3::int * INTERVAL '1 second')
               THEN 'run_budget_exhausted'
             ELSE 'brain_timeout'
           END`,
        // The same branch in the same position as the one above. Without it a
        // run the user stopped is archived as cancelled, beside an error
        // message saying its budget ran out.
        `error_message = CASE
             WHEN status = 'cancelling'
               THEN 'the run was cancelled; it never confirmed the stop, and the sweeper closed the row'
             WHEN deadline_at IS NOT NULL
                  AND deadline_at < NOW() - ($3::int * INTERVAL '1 second')
               THEN 'run budget exhausted at ' || deadline_at
                    || '; the run did not report a terminal state within the grace period'
             ELSE $2
           END`,
      ],
      where: `status IN ('preparing','running','cancelling')
       AND ($4::boolean OR origin IS DISTINCT FROM 'chat')
       -- The virtual DAG root is inserted at 'running' and never dispatched to
       -- a worker, so no lease and no liveness of its own: reapStuckDagRoots
       -- judges it against its children instead.
       AND executor IS DISTINCT FROM 'dag'
       AND (
         (deadline_at IS NOT NULL
            AND deadline_at < NOW() - ($3::int * INTERVAL '1 second'))
         OR
         -- The never-claimed arm. A healthy task or DAG node renews its lease
         -- immediately, so a NULL lease after this long means no worker ever
         -- accepted the run.
         (lease_expires_at IS NULL
            AND started_at IS NOT NULL
            AND started_at < NOW() - ($1::int * INTERVAL '1 second')
            -- a2a rows are closed by their own protocol, not by this backstop.
            AND origin IS DISTINCT FROM 'a2a')
       )
       AND NOT ${APP_IN_STOP_GRACE_SQL}`,
      params: [
        BRAIN_TASK_TIMEOUT_SEC,
        `no agent_done after ${BRAIN_TASK_TIMEOUT_SEC}s`,
        RUN_BUDGET_BACKSTOP_GRACE_SEC,
        RUN_ROWS_SWEEPABLE,
        APP_MAX_STOP_GRACE_SEC,
      ],
    },
  );
  const r = { rowCount: reaped.length };
  if (!r.rowCount) return 0;

  const rows = reaped as unknown as Array<{
    task_id: string;
    session_id: string;
    dag_root_task_id: string | null;
    mode?: string | null;
    deadline_at: string | null;
    sandbox_workload_id: string | null;
  }>;
  logger.warn(
    {
      reaped: r.rowCount,
      graceSec: RUN_BUDGET_BACKSTOP_GRACE_SEC,
      legacyTimeoutSec: BRAIN_TASK_TIMEOUT_SEC,
      ids: rows.map((row) => row.task_id),
    },
    "sweeper.reaped_stale_tasks",
  );
  await interruptReapedRuns(rows);
  // These are the runs that stopped reporting. Some of them stopped because the
  // node under them was reclaimed, and this is the last moment their pods can
  // still say so. Best-effort and after the interrupt: the close has already
  // happened and must stand regardless.
  await backfillPlatformFacts(rows).catch((err) => {
    logger.warn({ err }, "sweeper.platform_backfill_failed");
    return 0;
  });
  return r.rowCount;
}

/**
 * Tell whatever is still running these tasks to stop.
 *
 * Addressed the way every other interrupt is: the DAG root for graph nodes,
 * the session for everything else (see cancelTask, which derives it the same
 * way). Not the key Brain gates the run on, which is its own business and has
 * already been something else once. Deduplicated because a whole DAG can time
 * out at once and every node of it shares one address.
 *
 * Best effort by construction. Core NATS is at-most-once and the process may
 * already be gone, which is the usual reason a row got here; the row is already
 * terminal either way, and this only closes the gap where it is not.
 */
async function interruptReapedRuns(
  rows: Array<{ task_id: string; session_id: string; dag_root_task_id: string | null; mode?: string | null }>,
): Promise<void> {
  const keys = new Set(rows.map((row) => interruptKeyOf(row)).filter((k): k is string => !!k));
  if (!interruptPublisher.available()) {
    // The sweeper's own tick can outlive a NATS reconnect, and a missing
    // connection must not undo the row updates already committed above.
    logger.warn({ keys: [...keys] }, "sweeper.interrupt_skipped_no_nats");
    return;
  }
  for (const key of keys) {
    try {
      interruptPublisher.publish(interruptSubject(key));
    } catch (e) {
      // Keep going: one unreachable run must not strand the rest of the batch.
      logger.warn({ key, err: (e as Error).message }, "sweeper.interrupt_publish_failed");
    }
  }
  try {
    await interruptPublisher.flush();
  } catch (e) {
    logger.warn({ err: (e as Error).message }, "sweeper.interrupt_flush_failed");
  }
}

/**
 * Seam over the NATS connection.
 *
 * `nc` is a live binding on a module namespace, which is frozen, so a test
 * cannot substitute it. A plain object can be, and the indirection costs one
 * call on a path that runs at most once a minute.
 */
export const interruptPublisher = {
  available(): boolean { return !!nc; },
  publish(subject: string): void { nc.publish(subject); },
  async flush(): Promise<void> { await nc.flush(); },
};

/** Reap stuck `__dag_root__` rows.
 *
 *  `reapStaleTasks` above filters on `started_at IS NOT NULL`, which
 *  intentionally never matches dag_root rows — the root is a logical
 *  aggregate that Brain never marks as started; its state is reduced
 *  from its children. The downside is that when *children* fail (e.g.
 *  Hands workload poll timeout in `hydrate_benchmark`, brain_timeout in
 *  `pre_task`) but the scheduler doesn't propagate the failure back
 *  to the root, the root sits in `running` forever, pinning brain pods
 *  during rolling upgrades and polluting the leaderboard / runs UI.
 *
 *  This reaper closes the gap: any dag_root that's been running /
 *  preparing for longer than BRAIN_TASK_TIMEOUT_SEC AND has at least
 *  one terminally-failed child gets forced to `failed` with reason
 *  `dag_root_stuck`. Still-pending children of those roots are
 *  cascade-closed to `failed` (deps_failed) so the dispatcher /
 *  scheduler / brain don't keep polling them.
 *
 *  Idempotent (only matches non-terminal rows); audit-friendly
 *  (dedicated failure_reason + error_message keeps reaped rows
 *  greppable forever after).
 */
export async function reapStuckDagRoots(): Promise<number> {
  const reaped = await applyTaskStatusTransition("failed", {
    extra: {
      failure_reason: "dag_root_stuck",
      error_message: "reaper: child(ren) failed but dag_root still running",
    },
    where: `dag_node_id = '__dag_root__'
        AND status IN ('running','preparing')
        AND created_at < NOW() - ($1::int * INTERVAL '1 second')
        AND EXISTS (
          SELECT 1 FROM claw_tasks child
           WHERE child.dag_root_task_id = claw_tasks.task_id
             AND child.dag_node_id <> '__dag_root__'
             AND child.status = 'failed'
        )`,
    params: [BRAIN_TASK_TIMEOUT_SEC],
  });
  if (!reaped.length) return 0;
  const ids = reaped.map((r) => r.task_id);
  const cascade = await applyTaskStatusTransition("failed", {
    extra: {
      failure_reason: "deps_failed",
      error_message: "cascaded from dag_root_stuck reap",
    },
    where: `dag_root_task_id = ANY($1::text[])
        AND dag_node_id <> '__dag_root__'
        AND status NOT IN ('failed','completed','cancelled')`,
    params: [ids],
  });
  logger.warn(
    { reapedRoots: reaped.length, cascadedChildren: cascade.length, ids },
    "sweeper.reaped_dag_roots",
  );
  return reaped.length;
}

/**
 * Close runs whose worker stopped renewing their lease.
 *
 * The question this answers -- is anything still executing this run? -- used to
 * be answered by inference: a queue message still unacknowledged meant probably
 * yes, and running out of redelivery attempts meant probably no, hours later. Neither separates a worker that died from one that is slow, which
 * is why the backstop above waits out a whole timeout before touching anything.
 * A lease answers it directly, and an expired one is not ambiguous: the worker
 * would have renewed it seconds ago if it were there.
 *
 * Unlike the deadline backstop this publishes no interrupt. There is by
 * definition nothing listening -- that is what the expired lease means -- and
 * the interrupt is keyed by session, which outlives any one run: publishing it
 * would risk aborting whatever the user is running now over a run that ended
 * long ago. Closing the row is the entire job.
 *
 * Only rows that ever had a lease are eligible. Current chat, task, and DAG
 * dispatches all issue one; rows dispatched before that protocol, workers too
 * old to renew, and messages nobody claimed keep a NULL lease and reach the
 * never-claimed timeout above instead.
 *
 * The one exception is deliberate and follows the reap rather than widening
 * it: a chat row that
 * shares its message id with a row reaped here was opened by the same dispatch
 * and never claimed by anybody, and closing it is what lets the session's gate
 * be released -- see closeUnclaimedDispatchSiblings.
 *
 * The grace this waits out is the load-bearing part, and it is derived rather
 * than picked -- see LEASE_LOST_GRACE_SEC in config and the derivation it comes
 * from in @claw/protocol/run-lease. What it has to outlast is not the queue's
 * ack_wait but the takeover that ack_wait leads to: the redelivered copy still
 * has to acquire `lock.<key>`, which the dead worker holds for the registry
 * bucket's TTL, so the resume can land minutes after the redelivery. Reaping
 * first does not merely report early -- the worker that finally gets the lock
 * reads the terminal row and stands down, turning a pod death that would have
 * cost a resume from checkpoint into a lost turn.
 *
 * A row at `cancelling` is archived as cancelled rather than as a worker the
 * fleet lost, the same three branches the deadline backstop carries. This path
 * reaches such a row sooner -- minutes rather than a whole timeout -- so a stop
 * whose worker died before confirming it arrives here first. The trade is that
 * a run which had already crashed when the user pressed stop is recorded as
 * their cancellation and the worker loss goes uncounted; that way round is the
 * cheaper mistake, since the user's intent is the thing the archive is read
 * for, and the loss is still in this function's own log line either way.
 *
 * The branches are written out here rather than as SQL comments inside the
 * statement, because a `--` comment inside a template literal survives only as
 * long as nobody collapses the string onto one line.
 */
export async function requeueLostDoorbellLeases(
  graceSec: number = LEASE_LOST_GRACE_SEC,
  event = "sweeper.requeued_lost_doorbell_leases",
): Promise<number> {
  const rows = await applyTaskStatusTransition("queued", {
    extra: {
      lease_owner: null,
      lease_expires_at: null,
      heartbeat_at: null,
      internal_token_hash: null,
      attempt_id: null,
      started_at: null,
    },
    // Each trip round the requeue loop is measured as its own wait.
    setSql: [`metadata = ${requeueSojournSql("COALESCE(metadata, '{}'::jsonb)")}`],
    where: `status IN ('preparing','running')
        AND origin = 'chat'
        AND metadata->>'dispatch' = 'doorbell'
        AND lease_expires_at IS NOT NULL
        AND lease_expires_at < NOW() - ($1::int * INTERVAL '1 second')
        AND (deadline_at IS NULL OR deadline_at > NOW())`,
    params: [graceSec],
  });
  if (!rows.length) return 0;
  logger.warn(
    { requeued: rows.length, graceSec,
      rows: rows.map((row: ClawTaskRow) => ({ task_id: row.task_id, session_id: row.session_id })) },
    event,
  );
  metrics.onDoorbellLeaseRequeued(rows.length);
  metrics.onQueueEntered("requeue", rows.length);
  return rows.length;
}

/**
 * Whether this process has been able to hear lease renewals for long enough to
 * judge them, as of `now`; and the bookkeeping that answers it.
 *
 * A lease that looks expired is only evidence of a dead worker if the renewals
 * that would have extended it could have landed. They cannot while this
 * process is not running (a fresh pod, or the whole API rolled at once) or
 * while the database is not answering it -- and in both cases the renewals
 * of perfectly healthy brains failed too, so every lease in the table is
 * expired the moment things come back. Requeueing then would hand live runs
 * to other brains (they would find the lock fresh and defer, but the live
 * holder's next renewal is refused and its turn restarts from a checkpoint).
 * So the fast pass waits one whole lease TTL of clean observation first:
 * from its first successful round trip, and again after any pass that failed
 * or took longer than a heartbeat. The slow reaper's long grace already
 * outlasts such a window and is left as it is.
 */
export class LeaseObservation {
  private since: number | null = null;
  constructor(private readonly windowMs: number, private readonly slowMs: number) {}
  /** True when a pass may act. */
  ready(now: number): boolean {
    return this.since !== null && now - this.since >= this.windowMs;
  }
  /** After each pass, with how long it took and whether it failed. */
  record(now: number, tookMs: number, failed: boolean): void {
    if (failed || tookMs > this.slowMs) this.since = null;
    else if (this.since === null) this.since = now;
  }
}

const deadLeaseObservation = new LeaseObservation(RUN_LEASE_TTL_MS, RUN_LEASE_HEARTBEAT_MS);

/**
 * Hand a doorbell run whose brain was lost with its node to another brain,
 * one or two minutes after the loss rather than eleven.
 *
 * A brain restarted in place gives its runs back itself (release-orphans). One
 * whose node went away is rescheduled under a new name, so nothing ever speaks
 * for the dead id: its runs used to wait for the lease, the registry TTL on
 * its `lock.<key>` and LEASE_LOST_GRACE_SEC -- 675 s measured.
 * This is the same requeue with DOORBELL_DEAD_LEASE_GRACE_SEC instead, run on
 * its own short loop; brain completes it by taking the stale lock over for the
 * run it was handed (task-lock `deadHolderTakeover`).
 *
 * Exclusive execution does not rest on this guess being right. The claim that
 * follows bumps `claim_count`, so the previous holder's renewals and its
 * `agent_done` are refused from then on; and the next brain takes the lock
 * only if nobody has rewritten it for TASK_LOCK_DEAD_HOLDER_MS -- a holder
 * that is alive but cut off from the API is still renewing that, and keeps it.
 */
export async function requeueDeadDoorbellLeases(now = Date.now()): Promise<number> {
  if (DOORBELL_DEAD_LEASE_GRACE_SEC <= 0) return 0;
  const act = deadLeaseObservation.ready(now);
  const started = Date.now();
  let failed = true;
  try {
    // Until the window is full, a bare round trip: it is the observation.
    const n = act
      ? await requeueLostDoorbellLeases(DOORBELL_DEAD_LEASE_GRACE_SEC, "sweeper.requeued_dead_doorbell_leases")
      : (await db.query("SELECT 1"), 0);
    failed = false;
    return n;
  } finally {
    deadLeaseObservation.record(Date.now(), Date.now() - started, failed);
  }
}

/**
 * Put back every doorbell run a brain's previous incarnation was holding.
 *
 * Asked by a brain as it starts, before it claims anything, and only by one
 * whose `BRAIN_ID` is its pod name: a container restarted in place keeps that
 * name and is the only process that can carry it, so a running row leased to
 * it at this moment can only have belonged to the process that just died. In
 * one case a brain container crashed and restarted in seconds, and its runs
 * then stood for eleven minutes -- the lease's 45 seconds plus the reaper's
 * grace -- for a takeover the restarted container could have made at once.
 * The lock side of the same hand-back is in brain/src/tasks/lock.ts.
 *
 * Same transition, same columns, as `requeueLostDoorbellLeases`; what differs
 * is only how the row is known to be orphaned -- by its owner's own word rather
 * than by its lease running out.
 */
export async function requeueOrphanedDoorbellLeases(brainId: string): Promise<number> {
  const rows = await applyTaskStatusTransition("queued", {
    extra: {
      lease_owner: null,
      lease_expires_at: null,
      heartbeat_at: null,
      internal_token_hash: null,
      attempt_id: null,
      started_at: null,
    },
    setSql: [`metadata = ${requeueSojournSql("COALESCE(metadata, '{}'::jsonb)")}`],
    where: `status IN ('preparing','running')
        AND origin = 'chat'
        AND metadata->>'dispatch' = 'doorbell'
        AND lease_owner = $1
        AND (deadline_at IS NULL OR deadline_at > NOW())`,
    params: [brainId],
  });
  if (!rows.length) return 0;
  logger.warn(
    { requeued: rows.length, brainId,
      rows: rows.map((row: ClawTaskRow) => ({ task_id: row.task_id, session_id: row.session_id })) },
    "sweeper.requeued_orphaned_doorbell_leases",
  );
  metrics.onDoorbellLeaseRequeued(rows.length);
  metrics.onQueueEntered("requeue", rows.length);
  return rows.length;
}

/**
 * What a queue timeout has to say, and to whom.
 *
 * Closing the row and opening the gate is the database's half. The client
 * subscribed to the session is the other one: it has had a `UserMessage` on
 * screen since dispatch and is waiting for the turn to end. Nothing here used
 * to end it, so the turn simply stopped -- no assistant reply, no result, no
 * `exec_complete` -- and the stream stayed open on a question nobody answered.
 *
 * The same three events every other terminal path publishes, in the same
 * order, so a reader that already handles `announceClaimFailure` needs no new
 * case. `exec_complete` carries `failed: true`, which the durable consumer
 * turns into `agent_status = 'failed'` and a `closeChatRun` -- both harmless
 * here, since the row is already terminal and `failed` leaves the gate open.
 *
 * Two wordings, because a queued row is not always a run that never started.
 * `requeueLostDoorbellLeases` returns a row that lost its worker to `queued`,
 * and that row may have executed for an hour before the pod died -- telling
 * its user "nothing ran, send it again" would be a claim this function cannot
 * make. `claim_count` is what separates them: it is incremented by `takeClaim`
 * and never reset, so a non-zero count means somebody held this run.
 */
export async function reapExpiredQueuedRuns(): Promise<number> {
  const reaped = await applyTaskStatusTransition("failed", {
    extra: {
      failure_reason: "queue_timeout",
      error_message: "queued past RUN_QUEUE_MAX_SEC without a worker claiming the run",
    },
    where: `status = 'queued'
        AND origin = 'chat'
        AND metadata->>'dispatch' = 'doorbell'
        AND queued_at IS NOT NULL
        AND queued_at < NOW() - ($1::int * INTERVAL '1 second')`,
    params: [RUN_QUEUE_MAX_SEC],
  });
  const r = { rows: reaped.map(expiredRowOf), rowCount: reaped.length };
  if (!r.rowCount) return 0;
  // Ids, not rows: the RETURNING above carries `prompt` so the announcement
  // can quote the turn, and this sink has no redaction.
  logger.warn({ reaped: r.rowCount, ids: idsOf(r.rows) }, "sweeper.reaped_expired_queue");
  for (const row of r.rows as ExpiredQueuedRow[]) {
    // Hand the workspace reference back here, as the doorbell reaper and the
    // Stop path both do. Leaving it to releaseRefsOfFinishedRuns works, but
    // that fallback defaults `changed` to true, so a run that never started --
    // this one is queued, claim_count 0 -- would bump the workspace version as
    // if it had written something.
    await releaseRunUse(row.task_id, false);
    await announceQueueTimeout(row);
    // No claim ever completed, so there is no anchor instant in any domain to
    // measure a loss from. Recorded as not computable rather than as zero,
    // which for this class would read as "nothing was lost".
    await recordSlotlessAttempt(row.task_id);
  }
  await releaseSessionsOfLostRuns(
    (r.rows as Array<{ session_id: string; message_id?: string | null }>)
      .map((row) => ({ sessionId: row.session_id, messageId: row.message_id ?? null })),
  );
  return r.rowCount;
}

/** What a reap may log. The rows themselves carry the user's prompt. */
function idsOf(rows: unknown[]): Array<{ task_id: string; session_id: string }> {
  return rows.map((r) => ({
    task_id: (r as { task_id: string }).task_id,
    session_id: (r as { session_id: string }).session_id,
  }));
}

/** The announcement fields a reaper quotes, from the row it just closed. */
function expiredRowOf(row: ClawTaskRow): ExpiredQueuedRow {
  return {
    task_id: row.task_id,
    session_id: row.session_id,
    prompt: row.prompt ?? null,
    claim_count: (row as ClawTaskRow & { claim_count?: number }).claim_count ?? null,
    message_id: (row.metadata?.message_id as string | undefined)
      ?? (row as ClawTaskRow & { message_id?: string | null }).message_id ?? null,
    // Restamped on every requeue, so this is when the current wait began rather
    // than when the row was first written -- which is what the exit metric
    // measures against.
    queued_since: (row.metadata?.queued_since as string | undefined)
      ?? (row as ClawTaskRow & { queued_since?: string | null }).queued_since ?? null,
    user_id: (row.metadata?.user_id as string | undefined)
      ?? (row.input?.user_id as string | undefined)
      ?? (row as ClawTaskRow & { user_id?: string | null }).user_id ?? null,
  };
}

interface ExpiredQueuedRow {
  task_id: string;
  session_id: string;
  prompt: string | null;
  claim_count: number | null;
  message_id: string | null;
  /** When this row's current wait began, which is not when the row was written. */
  queued_since: string | null;
  user_id: string | null;
  /** What the row was before the sweep wrote over it. See priorStatuses. */
  prior_status?: string;
}

/**
 * The statuses a sweep's rows held before it wrote over them.
 *
 * `RETURNING` answers with what a row became, and whether a sweep took a row
 * off the QUEUE is a fact about what it was: `queuedExits` counts rows whose
 * `prior_status` was `queued`, and `claw_tasks` has no such column. Fed the
 * post-update rows it matches none of them, and the exit counter the rollout
 * gate balances against the entry counter never moves at all.
 *
 * Read with the pass's own predicate, immediately before it. A row entering or
 * leaving the set between the two statements mis-counts one metric and nothing
 * else, which is the same bargain `closeDuplicateChatRuns` already makes.
 */
async function priorStatuses(where: string, params: unknown[]): Promise<Map<string, string>> {
  const r = await db.query(`SELECT task_id, status FROM claw_tasks WHERE ${where}`, params);
  return new Map((r.rows as Array<{ task_id: string; status: string }>)
    .map((row) => [row.task_id, row.status]));
}

/** Those rows, each carrying the status it is leaving. */
function withPriorStatus<T extends { task_id: string }>(
  rows: T[], prior: Map<string, string>,
): Array<T & { prior_status?: string }> {
  return rows.map((row) => ({ ...row, prior_status: prior.get(row.task_id) }));
}

async function announceQueueTimeout(row: ExpiredQueuedRow): Promise<void> {
  const everHeld = Number(row.claim_count ?? 0) > 0;
  // Per row rather than once from the row count: whether a worker ever held it
  // is a per-row fact, and it is the difference between a queue nobody is
  // draining and one whose workers keep dying.
  metrics.onQueueTimeout(everHeld ? "true" : "false");
  metrics.observeQueueExit("chat", row.queued_since ?? null, "timed_out");
  const finalText = everHeld
    ? "This run lost its worker and no replacement claimed it before the queue "
      + "wait ran out. It may have partly run; check the session before resending."
    : "This run waited for a worker longer than the queue allows. Nothing ran, "
      + "and it can be sent again.";
  await announceRunFailure(row, "queue_timeout", finalText);
}

/** The terminal three events, for a reaper that closed a row out from under a turn. */
// The subset announceRunFailure actually reads. Narrowed from ExpiredQueuedRow
// so reapLostLeases' rows (which have no claim_count) satisfy it too.
type AnnounceableRow = Pick<
  ExpiredQueuedRow,
  "task_id" | "session_id" | "message_id" | "user_id" | "prompt"
>;

async function announceRunFailure(
  row: AnnounceableRow,
  failureReason: string,
  finalText: string,
): Promise<void> {
  const of = (event: Record<string, unknown>): Record<string, unknown> => ({
    session_id: row.session_id,
    message_id: row.message_id ?? undefined,
    task_id: row.task_id,
    ...event,
  });
  try {
    await sweeperPorts.publishSessionEvent(row.session_id, of({
      type: "AssistantMessage",
      data: { content: [{ type: "text", text: finalText }] },
    }));
    await sweeperPorts.publishSessionEvent(row.session_id, of({ type: "ResultMessage" }));
    await sweeperPorts.publishSessionEvent(row.session_id, of({
      type: "exec_complete",
      completion_source: "sweeper",
      user_id: row.user_id ?? "default",
      prompt: row.prompt ?? "",
      final_text: finalText,
      failed: true,
      failure_reason: failureReason,
      error_count: 0,
      skills_used: {},
    }));
  } catch (err) {
    // The row is already closed and the gate release still runs; a stream that
    // missed its terminal event is worth a line, not a failed tick.
    logger.warn({ err, taskId: row.task_id, failureReason }, "sweeper.run_failure_announce_failed");
  }
}

/**
 * Close a doorbell run that outlived its budget, because nothing else will.
 *
 * Every other reaper declines this row on purpose, and together the declines
 * leave a gap. `requeueLostDoorbellLeases` admits a row whose `deadline_at` is
 * NULL or still ahead, so it stops handing the row back only once a budget it
 * was given has been spent -- correctly, since another claim would only spend a
 * budget that is gone. `reapLostLeases` leaves doorbell `preparing`/`running`
 * rows to that requeue pass. `reapStaleTasks` skips chat rows unless
 * `RUN_ROWS_SWEEPABLE`. So a run whose lease lapsed after its deadline passed
 * stays non-terminal for ever.
 *
 * All of which is conditional on a budget existing. `RUN_BUDGET_CHAT_SEC`
 * defaults to 48 hours, so the ordinary row does reach here -- but a deployment
 * that sets it to `RUN_BUDGET_OFF` leaves `deadline_at` NULL, and then this
 * reaper's `deadline_at IS NOT NULL` predicate never matches and the function
 * is inert. Such a row keeps being requeued instead, on the NULL arm above, and
 * what ends it is the ceiling `claim_count` carries: twenty-two claims, then a
 * row archived as retries-exhausted, with nothing recorded about why.
 *
 * Not `reapExpiredQueuedRuns`, which is the tempting second backstop and is not
 * one. It judges the wait from `queued_at`, and `applyTaskStatusTransition`
 * stamps a fresh `queued_at` on every requeue, so a row going round that loop
 * never accumulates `RUN_QUEUE_MAX_SEC` of queue time and this reaper never
 * matches it. Turning the budget off does not hand the backstop to the queue
 * ceiling; it leaves exactly one, counted in claims rather than in time.
 *
 * Which is not merely untidy. The row keeps its slice of the admission count,
 * so a tenant's ceiling erodes one abandoned turn at a time, and it keeps the
 * workspace reference that stops the collector reclaiming those files. The
 * session gate is the one thing it does not hold, because `reapStuckSessions`
 * judges occupancy on `queued` or a live lease -- but the gate was only ever
 * half of what this row is holding.
 *
 * The grace matches the deadline backstop's, so a run that is about to report
 * its own timeout is given the same chance to do it first.
 */
const UNCLAIMED_SIBLING_WHERE = `EXISTS (
          SELECT 1 FROM unnest($1::text[], $2::text[]) AS sibling(session_id, message_id)
           WHERE claw_tasks.session_id = sibling.session_id
             AND claw_tasks.metadata->>'message_id' = sibling.message_id
        )
        AND origin = 'chat'
        -- A doorbell spare actually sits at queued. The rest of this list is
        -- the world before the doorbell, when every row a dispatch opened went
        -- straight to preparing.
        AND status IN ('queued','preparing','running','cancelling')
        AND lease_expires_at IS NULL
        -- Never claimed, which is what this row's own error message says about
        -- it: a spare no worker ever took is 0, a requeued row is at least 1.
        AND COALESCE(claim_count, 0) = 0`;

const EXPIRED_DOORBELL_WHERE = `origin = 'chat'
        AND metadata->>'dispatch' = 'doorbell'
        AND status IN ('queued','preparing','running')
        AND deadline_at IS NOT NULL
        AND deadline_at < NOW() - ($1::int * INTERVAL '1 second')
        AND (lease_expires_at IS NULL OR lease_expires_at < NOW())`;

export async function reapExpiredDoorbellRuns(): Promise<number> {
  const prior = await priorStatuses(EXPIRED_DOORBELL_WHERE, [RUN_BUDGET_BACKSTOP_GRACE_SEC]);
  const reaped = await applyTaskStatusTransition("failed", {
    extra: {
      failure_reason: "run_budget_exhausted",
      lease_owner: null,
      lease_expires_at: null,
      heartbeat_at: null,
      internal_token_hash: null,
    },
    setSql: [
      "error_message = 'run budget exhausted at ' || deadline_at"
      + " || '; the lease lapsed after the deadline, so no worker could take it again'",
    ],
    where: EXPIRED_DOORBELL_WHERE,
    params: [RUN_BUDGET_BACKSTOP_GRACE_SEC],
  });
  const r = {
    rows: withPriorStatus(reaped.map(expiredRowOf), prior),
    rowCount: reaped.length,
  };
  if (!r.rowCount) return 0;
  logger.warn({ reaped: r.rowCount, ids: idsOf(r.rows) }, "sweeper.reaped_expired_doorbell_runs");
  for (const row of r.rows as ExpiredQueuedRow[]) {
    // Both halves of what the row was holding, in the order the queue reaper
    // uses: tell the turn's reader it is over, then let go of the files.
    await announceRunFailure(
      row,
      "run_budget_exhausted",
      "This run used its whole time budget and its worker went away before it "
      + "reported a result. It can be sent again.",
    );
    await releaseRunUse(row.task_id, false);
  }
  await releaseSessionsOfLostRuns(
    (r.rows as Array<{ session_id: string; message_id?: string | null }>)
      .map((row) => ({ sessionId: row.session_id, messageId: row.message_id ?? null })),
  );
  metrics.onQueueExited("budget_exhausted", queuedExits(r.rows));
  return r.rowCount;
}

/**
 * No holder: the lease lapsed more than the grace ago, or its finish-only holder handed the finish
 * over (`app_finish_handed_over`, then lease given back). A lease given back by an ordinary nak is
 * NOT gone: its redelivery is coming and waits the grace like any other. A row nobody has taken yet has
 * no expiry and is neither; for a finish-only dispatch that is `FINISH_DISPATCH_UNACCEPTED_SQL`.
 */
const LEASE_GONE_SQL = `(lease_expires_at < NOW() - ($1::int * INTERVAL '1 second')
        OR (lease_owner IS NULL AND lease_expires_at IS NOT NULL
            AND metadata->>'app_finish_handed_over' = 'true')
        OR lease_expires_at IS NULL AND lease_owner IS NULL AND status IN ('cancelling','cancelled','failed'))`;

/**
 * A finish-only dispatch that no Brain accepted within the grace: the row was reopened and
 * published (`preparing`, a fresh `started_at`), and nobody ever wrote a lease on it.
 *
 * A Brain does not park a finish-only delivery behind its execution gate (`runDelivery`,
 * `isFinishOnly`), so the handler starts at once and its first lease renewal is the first thing the
 * run does: a healthy fleet writes the lease within seconds, a redelivery within `ack_wait`, and a
 * lock held by a dead worker for the lease-lost grace at most. Ten minutes without one means the
 * message was settled without being accepted (a Brain that dropped it, the stream gave up on it) or
 * never reached anyone, and it is not coming back.
 * `LEASE_GONE_SQL` cannot see this row -- it has no expiry to lapse -- and the generic backstop in
 * `reapStaleTasks` only notices it once the finish's fresh budget (the reopen sets `deadline_at` an
 * hour ahead) plus `RUN_BUDGET_BACKSTOP_GRACE_SEC` has gone, or `BRAIN_TASK_TIMEOUT_SEC` after the
 * dispatch if that is sooner, and the requeue that follows is then another grace later. Re-sending a
 * duplicate is safe: the new dispatch replaces the row's token hash, so the lease POST of a message
 * from the earlier one is refused.
 * `$1` is the grace, as in `LEASE_GONE_SQL`. Both callers already restrict to a task carrying
 * `app_finish_prior`, which is what makes a `preparing` row a finish-only dispatch.
 */
const FINISH_DISPATCH_UNACCEPTED_SQL = `(status = 'preparing' AND lease_owner IS NULL AND lease_expires_at IS NULL
        AND started_at < NOW() - ($1::int * INTERVAL '1 second'))`;

/**
 * Put a task that was reopened for a finish-only dispatch back to the terminal state it had
 * (`metadata.app_finish_prior`), once its run row is `ended`. No event is published: the user
 * was told how this run ended when it ended.
 *
 * The state restored is the prior one, except that an application that wrote a successful
 * `final` (return code 0) keeps its own result, as on the normal path: a `failed` task becomes
 * `completed`. A user's cancel stays a cancel. The success is read off the run row, which is
 * where both the Brain and this sweeper can see it.
 */
async function restoreFinishOnlyTasks(extraWhere: string, params: unknown[]): Promise<ClawTaskRow[]> {
  const succeeded = `(SELECT (r.last_exit->>'final') = 'true' AND (r.last_exit->>'returncode') = '0'
                        FROM claw_app_runs r WHERE r.task_id = claw_tasks.task_id)`;
  return inTransaction(async (query) => {
    const rows = await applyTaskStatusTransition(
      {
        sql: `CASE WHEN metadata->'app_finish_prior'->>'status' = 'failed'
                    THEN (CASE WHEN COALESCE(${succeeded}, false) THEN 'completed' ELSE 'failed' END)
                    ELSE 'cancelled' END`,
        terminal: true,
      },
      {
        extra: { lease_owner: null, lease_expires_at: null, heartbeat_at: null, internal_token_hash: null, attempt_id: null },
        setSql: [
          `failure_reason = CASE WHEN COALESCE(${succeeded}, false) AND metadata->'app_finish_prior'->>'status' = 'failed'
                                THEN NULL ELSE metadata->'app_finish_prior'->>'failure_reason' END`,
          `error_message = CASE WHEN COALESCE(${succeeded}, false) AND metadata->'app_finish_prior'->>'status' = 'failed'
                               THEN NULL ELSE metadata->'app_finish_prior'->>'error_message' END`,
          // What a success reported by the run's own holder carries (`outcomeOf`): the state
          // directory and the application's stop reason.
          `captures = CASE WHEN COALESCE(${succeeded}, false) AND metadata->'app_finish_prior'->>'status' = 'failed'
                          THEN COALESCE(captures, '{}'::jsonb) || (SELECT jsonb_strip_nulls(jsonb_build_object(
                                 'session_dir', r.state_dir, 'stop_reason', left(r.last_exit->>'stop_reason', 300)))
                               FROM claw_app_runs r WHERE r.task_id = claw_tasks.task_id)
                          ELSE captures END`,
        ],
        where: `mode = 'app' AND metadata->'app_finish_prior' IS NOT NULL AND ${extraWhere}`,
        params,
        query,
      },
    );
    if (rows.length) {
      // The timeline the reopen overwrote. A second statement because the status writer owns
      // `completed_at`; the prior is dropped here, so a failure between the two is retried.
      await query(
        `UPDATE claw_tasks
            SET started_at   = COALESCE((metadata->'app_finish_prior'->>'started_at')::timestamptz, started_at),
                completed_at = COALESCE((metadata->'app_finish_prior'->>'completed_at')::timestamptz, completed_at),
                deadline_at  = COALESCE((metadata->'app_finish_prior'->>'deadline_at')::timestamptz, deadline_at),
                metadata     = metadata - 'app_finish_prior' - 'app_finish_handed_over'
          WHERE task_id = ANY($1::text[])`,
        [rows.map((r) => r.task_id)],
      );
    }
    return rows;
  });
}

/**
 * A finish-only Brain that cannot finish says so before it gives the lease back, which is what
 * lets the sweeper take the row at once. Only the holder; the mark is cleared by the restore and
 * by the next reopen.
 */
export async function markFinishOnlyHandedOver(taskId: string, brainId: string): Promise<boolean> {
  const r = await db.query(
    `UPDATE claw_tasks
        SET metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), '{app_finish_handed_over}', 'true'::jsonb)
      WHERE task_id = $1 AND mode = 'app' AND lease_owner = $2
        AND status IN ('preparing','running') AND metadata->'app_finish_prior' IS NOT NULL`,
    [taskId, brainId],
  );
  return (r.rowCount ?? 0) > 0;
}

/** `app_finish_done`: the finish-only Brain that holds the lease says the run row is `ended`. */
export async function settleFinishedAppRun(taskId: string, brainId: string): Promise<boolean> {
  const rows = await restoreFinishOnlyTasks(
    `task_id = $1 AND status IN ('preparing','running') AND lease_owner = $2 AND lease_expires_at > NOW()
        AND EXISTS (SELECT 1 FROM claw_app_runs r WHERE r.task_id = claw_tasks.task_id AND r.state = 'ended')`,
    [taskId, brainId],
  );
  if (rows.length) logger.info({ taskId, status: rows[0]!.status }, "sweeper.app_finish_settled");
  return rows.length > 0;
}

/**
 * The same restore when `app_finish_done` never landed (the Brain died after the last finishing
 * step, or the call failed): the run row is `ended`, the task still carries `app_finish_prior`,
 * and the lease is dead. Runs BEFORE the reapers, which would otherwise close it as `worker_lost`.
 */
export async function settleEndedFinishOnlyRuns(): Promise<number> {
  const rows = await restoreFinishOnlyTasks(
    `status IN ('queued','preparing','running','cancelling','cancelled','failed')
        AND (lease_expires_at IS NULL OR ${LEASE_GONE_SQL})
        AND EXISTS (SELECT 1 FROM claw_app_runs r WHERE r.task_id = claw_tasks.task_id AND r.state = 'ended')`,
    [LEASE_LOST_GRACE_SEC],
  );
  if (rows.length) {
    logger.warn({ settled: rows.length, ids: rows.map((r) => r.task_id) }, "sweeper.app_finish_settled_by_sweeper");
  }
  return rows.length;
}

/**
 * A run whose finish was handed over `APP_FINISH_REQUEUE_MAX` times and is still `finishing`
 * is not handed round again. Said once, and the task gets its prior state back; the run row
 * is left as it is (its sandbox and grant need an operator).
 */
export async function giveUpExhaustedAppFinishes(): Promise<number> {
  const rows = await restoreFinishOnlyTasks(
    `((status IN ('cancelling','cancelled','failed') AND ${LEASE_GONE_SQL}) OR ${FINISH_DISPATCH_UNACCEPTED_SQL})
        AND COALESCE((metadata->>'app_finish_requeues')::int, 0) >= $2::int
        AND EXISTS (SELECT 1 FROM claw_app_runs r WHERE r.task_id = claw_tasks.task_id AND r.state = 'finishing')`,
    [LEASE_LOST_GRACE_SEC, APP_FINISH_REQUEUE_MAX],
  );
  if (rows.length) {
    logger.error({ ids: rows.map((r) => r.task_id), max: APP_FINISH_REQUEUE_MAX }, "sweeper.app_finish_requeue_exhausted");
  }
  return rows.length;
}

/** How many times one run's finishing may be handed to a new worker before it is left for an operator. */
const APP_FINISH_REQUEUE_MAX = 5;

/** The run states a live AppRunner drives; a run left in one of them with its task closed has nobody driving it. */
const APP_RUN_DRIVEN_STATES = "('provisioning','starting','running','restarting')";

/**
 * Move a run whose task was closed while it was still being driven to `finishing`, so that
 * {@link requeueUnfinishedAppRuns} hands its finish to a live Brain.
 *
 * A task is closed under its holder by a deleted session (straight to `cancelled`), by
 * `reapLostLeases` and by `reapStaleTasks`, and the API renews no lease on a closed task, so
 * the holder has what was left of its lease to move the run row to `finishing` and stop the
 * sandbox. A holder that did not -- it died, or it was still waiting for its sandbox to start
 * when the lease ran out and every write after that was refused (`not_holder`) -- leaves the
 * run row in a state only a live AppRunner moves, so `requeueUnfinishedAppRuns`, which takes
 * `finishing` rows only, never saw it. The sandbox then ran to its workload timeout: an app
 * sandbox carries no `CLAW_SESSION_ID`, so neither session teardown nor the Hands reaper finds
 * it, and only the run's own finish stops it.
 *
 * Only once the lease has been gone for the grace (`LEASE_GONE_SQL`) and the task closed for as
 * long, the same wait `requeueUnfinishedAppRuns` makes: until then the holder may still be
 * finishing inside its lease, and a Brain that takes a run over is never preempted. Nothing can
 * be handing the run over after that: a closed task's lease is never renewed, and the holder's
 * writes are refused. The finish that follows needs no recorded workload id: its last step
 * stops every live sandbox carrying the run's `CLAW_APP_RUN_ID`, a queued one included.
 *
 * `last_exit` says why (`row_terminal`); the restart history it held is not a finish's, and only
 * `recovery` (shared storage was already read once) and `platform_losses` (the run's count of
 * sandboxes the platform took away, shown as `app.platform_losses` and inside `app.restarts` for
 * as long as the run is shown) are kept. Not a task with `app_finish_prior`:
 * that is a finish-only dispatch, whose rows the passes above own.
 */
export async function finishAbandonedAppRuns(): Promise<number> {
  const r = await db.query(
    `WITH closed AS (
       SELECT task_id FROM claw_tasks
        WHERE mode = 'app'
          AND executor = 'brain'
          AND status IN ('cancelling','cancelled','failed')
          AND metadata->'app_finish_prior' IS NULL
          AND ${LEASE_GONE_SQL}
          AND (completed_at IS NULL OR completed_at < NOW() - ($1::int * INTERVAL '1 second'))
          AND task_id IN (SELECT task_id FROM claw_app_runs WHERE state IN ${APP_RUN_DRIVEN_STATES})
        FOR UPDATE
     ), prior AS (
       SELECT r.task_id, r.state FROM claw_app_runs r JOIN closed c ON c.task_id = r.task_id
     )
     UPDATE claw_app_runs r
        SET state = 'finishing',
            last_exit = jsonb_build_object('at', to_jsonb(NOW()), 'cause', 'row_terminal', 'final', false)
                        || CASE WHEN r.last_exit->'recovery' = 'true'::jsonb
                                THEN '{"recovery": true}'::jsonb ELSE '{}'::jsonb END
                        || CASE WHEN jsonb_typeof(r.last_exit->'platform_losses') = 'number'
                                THEN jsonb_build_object('platform_losses', r.last_exit->'platform_losses') ELSE '{}'::jsonb END,
            updated_at = NOW()
       FROM prior p
      WHERE r.task_id = p.task_id
        AND r.state IN ${APP_RUN_DRIVEN_STATES}
      RETURNING r.task_id, r.sandbox_workload_id, p.state AS prior_state`,
    [LEASE_LOST_GRACE_SEC],
  );
  const rows = r.rows as Array<{ task_id: string; sandbox_workload_id: string | null; prior_state: string }>;
  if (rows.length) logger.warn({ runs: rows }, "sweeper.abandoned_app_runs_to_finishing");
  return rows.length;
}

/**
 * Give a run left in `finishing` by a holder that lost its lease back to a live Brain.
 *
 * An app run has two rows: the task (who holds the lease, and whether the run
 * is over as far as the queue is concerned) and `claw_app_runs` (how far the
 * finishing steps got). A cancel, `reapLostLeases` and `reapStaleTasks` close
 * the TASK, and a worker that lost its lease mid-finish is refused every write
 * (`not_holder`) -- so the task is terminal while the run row sits in
 * `finishing`, its sandbox up and its grant live, with no row any Brain can
 * claim. An orphaned `running` run is taken over because its task is still
 * non-terminal and gets redelivered; this is the same takeover for a run whose
 * task was closed first. The task is reopened ONLY to be dispatched: it goes
 * back to `queued` with the lease cleared and its prior terminal state kept in
 * `metadata.app_finish_prior`; the dispatch carries `app_finish_only`, and the
 * Brain finishes the row from the step the last holder stopped at (every step is
 * recorded in `last_exit.finish_done`, so none is repeated). It says "running" to
 * nobody and reports no terminal state; `settleFinishedAppRun` then puts the task
 * back to what it was, so a user's cancel stays a cancel.
 *
 * Only a lease that is dead for the grace -- or a finish-only dispatch that nobody accepted for
 * as long (`FINISH_DISPATCH_UNACCEPTED_SQL`) -- and only `finishing`. A run whose task was
 * closed before its holder got it that far is moved to `finishing` first, by
 * `finishAbandonedAppRuns`, under the same wait. Bounded, so a run whose
 * finish cannot complete is not handed round for ever.
 */
export async function requeueUnfinishedAppRuns(): Promise<number> {
  const rows = await applyTaskStatusTransition("queued", {
    extra: {
      lease_owner: null,
      lease_expires_at: null,
      heartbeat_at: null,
      internal_token_hash: null,
      attempt_id: null,
      started_at: null,
    },
    setSql: [
      "completed_at = NULL",
      // A fresh budget for the finish: the old deadline is long past, and the deadline
      // backstop would close the run again the moment it is dispatched.
      "deadline_at = NOW() + INTERVAL '1 hour'",
      // The task is reopened only to be dispatched; what it was is kept (the first time only, so a
      // second close by a reaper does not overwrite the user's cancel) and put back by `app_finish_done`.
      `failure_reason = NULL, error_message = NULL`,
      `metadata = jsonb_set(
         (COALESCE(metadata, '{}'::jsonb) - 'app_finish_handed_over') || jsonb_build_object('app_finish_prior', COALESCE(
           metadata->'app_finish_prior',
           jsonb_build_object('status', status, 'failure_reason', failure_reason, 'error_message', error_message,
                              'started_at', started_at, 'completed_at', completed_at, 'deadline_at', deadline_at))),
         '{app_finish_requeues}',
         to_jsonb(COALESCE((metadata->>'app_finish_requeues')::int, 0) + 1))`,
    ],
    where: `mode = 'app'
        AND executor = 'brain'
        AND (status IN ('cancelling','cancelled','failed')
             OR (status IN ('preparing','running') AND metadata->'app_finish_prior' IS NOT NULL))
        AND (${LEASE_GONE_SQL} OR ${FINISH_DISPATCH_UNACCEPTED_SQL})
        AND (completed_at IS NULL OR completed_at < NOW() - ($1::int * INTERVAL '1 second'))
        AND COALESCE((metadata->>'app_finish_requeues')::int, 0) < $2::int
        AND EXISTS (SELECT 1 FROM claw_app_runs r
                     WHERE r.task_id = claw_tasks.task_id AND r.state = 'finishing')`,
    params: [LEASE_LOST_GRACE_SEC, APP_FINISH_REQUEUE_MAX],
  });
  if (!rows.length) return 0;
  logger.warn(
    { requeued: rows.length, ids: rows.map((row: ClawTaskRow) => row.task_id) },
    "sweeper.requeued_unfinished_app_runs",
  );
  return rows.length;
}

/** How many times one app run is handed to a new Brain after its holder went away; past it the run is closed as worker_lost. */
export const APP_TAKEOVER_REQUEUE_MAX = 10;

/**
 * Whether the task stream no longer holds the message at `seq`, so nothing can redeliver it.
 * True only on the stream's own "no message found"; any other answer, an error included, is
 * false: "could not look" must never send a second dispatch out beside a redelivery.
 */
export const appTakeoverPorts = {
  async taskMessageGone(
    seq: number,
    getMessage: (seq: number) => Promise<unknown> = (n) => jsm.streams.getMessage(TASK_STREAM, { seq: n }),
  ): Promise<boolean> {
    if (!(seq > 0)) return false;
    try {
      await getMessage(seq);
      return false;
    } catch (err) {
      if (isNoMessageFound(err)) return true;
      logger.warn({ seq, err: (err as Error)?.message ?? String(err) }, "sweeper.app_takeover_message_unknown");
      return false;
    }
  },
  /**
   * Whether nobody holds the run's lock (`lock.app.<task_id>` in the Brain registry): no entry,
   * or the tombstone a release leaves. A Brain still running the run refreshes it every few
   * seconds, whatever its database lease says, so a held lock means a holder that may be alive.
   * A read that fails, or an entry that is there, is false.
   */
  async runLockFree(
    taskId: string,
    get: (key: string) => Promise<{ operation?: string; value?: Uint8Array } | null> = (key) => kv.get(key),
  ): Promise<boolean> {
    try {
      const entry = await get(`lock.app.${taskId}`);
      // The same reading as Brain's `isTombstone`: a delete, a purge, or an empty value.
      return !entry || entry.operation === "DEL" || entry.operation === "PURGE" || !entry.value || entry.value.length === 0;
    } catch (err) {
      logger.warn({ taskId, err: (err as Error)?.message ?? String(err) }, "sweeper.app_takeover_lock_unknown");
      return false;
    }
  },
};

const LOST_APP_LEASE_SQL = `mode = 'app'
        AND executor = 'brain'
        AND status IN ('preparing','running')
        AND metadata->'app_finish_prior' IS NULL
        AND lease_expires_at IS NOT NULL
        AND lease_expires_at < NOW() - ($1::int * INTERVAL '1 second')
        AND (deadline_at IS NULL OR deadline_at > NOW())
        AND COALESCE((metadata->>'app_takeover_requeues')::int, 0) < $2::int
        AND EXISTS (SELECT 1 FROM claw_app_runs r
                     WHERE r.task_id = claw_tasks.task_id AND r.state IN ${APP_RUN_DRIVEN_STATES})`;

/**
 * Hand an app run whose holder went away to another Brain, instead of closing it as `worker_lost`,
 * once the queue can no longer do it.
 *
 * A Brain that drains (a release) or dies leaves its app run to be taken over, and the takeover
 * comes from the queue redelivering the task's message. The task stream keeps a message for
 * `resolveTaskStreamMaxAgeNs` (2 h 41 min on the default budget), and an app run routinely
 * outlives that: a three-hour run's Brain was drained at 3 h 16 min, there was no
 * message left to redeliver, nobody took the run over, and `reapLostLeases` closed it as
 * `worker_lost` -- while the application finished normally six minutes later and wrote
 * `final: true, returncode: 0` to its state directory, which nothing then read.
 *
 * So such a run is requeued: the scheduler dispatches it again and the Brain that takes it
 * reconciles the run row from where it is, which is the takeover a redelivery would have given.
 * The new holder reads `exit.json` when it finds the process or the sandbox gone, so an
 * application that finished in the gap ends as the success it was, and one still running carries
 * on.
 *
 * Only when the stream no longer holds the message the last holder was executing (`delivery_seq`,
 * asked of the stream itself), and nobody holds the run's lock (`lock.app.<task_id>`): while the
 * message is there a redelivery of it may still come, and while the lock is held a Brain may still
 * be running the run with its database lease unrenewed; either one would hold the lock against
 * the new dispatch (whose token replaces theirs), and the new delivery would wait out its budget
 * behind it. Such a run is left to the redelivery or its holder, and to `reapLostLeases` after
 * them, as before. Otherwise only after the lease has been gone for the grace, the same wait
 * `reapLostLeases` makes; only a run row a live AppRunner drives (a run in `finishing` has its own
 * hand-over, `requeueUnfinishedAppRuns`); not a finish-only dispatch; not past the task's
 * deadline; and bounded, so a run that loses every holder is closed in the end. `started_at` and
 * `deadline_at` are kept: the run has not started again.
 */
export async function requeueLostAppLeases(): Promise<number> {
  const params = [LEASE_LOST_GRACE_SEC, APP_TAKEOVER_REQUEUE_MAX];
  const candidates = (await db.query(
    `SELECT task_id, delivery_seq FROM claw_tasks WHERE ${LOST_APP_LEASE_SQL} ORDER BY lease_expires_at LIMIT 50`,
    params,
  )).rows as Array<{ task_id: string; delivery_seq: string | number | null }>;
  const gone: string[] = [];
  for (const c of candidates) {
    if (!(await appTakeoverPorts.taskMessageGone(Number(c.delivery_seq ?? 0)))) continue;
    if (await appTakeoverPorts.runLockFree(c.task_id)) gone.push(c.task_id);
  }
  if (!gone.length) return 0;
  const rows = await applyTaskStatusTransition("queued", {
    extra: {
      lease_owner: null,
      lease_expires_at: null,
      heartbeat_at: null,
      internal_token_hash: null,
      attempt_id: null,
    },
    setSql: [`metadata = jsonb_set(${requeueSojournSql("COALESCE(metadata, '{}'::jsonb)")},
         '{app_takeover_requeues}', to_jsonb(COALESCE((metadata->>'app_takeover_requeues')::int, 0) + 1))`],
    // Every condition again, in the statement that moves the row: a holder that came back, or a
    // redelivery that took the run, between the read and here keeps it.
    where: `task_id = ANY($3::text[]) AND ${LOST_APP_LEASE_SQL}`,
    params: [...params, gone],
  });
  if (!rows.length) return 0;
  logger.warn(
    { requeued: rows.length, graceSec: LEASE_LOST_GRACE_SEC,
      rows: rows.map((row: ClawTaskRow) => ({ task_id: row.task_id, session_id: row.session_id,
        requeues: Number(row.metadata?.app_takeover_requeues ?? 0) })) },
    "sweeper.requeued_lost_app_leases",
  );
  metrics.onQueueEntered("requeue", rows.length);
  return rows.length;
}

export async function reapLostLeases(): Promise<number> {
  const reaped = await applyTaskStatusTransition(
    { sql: "CASE WHEN status = 'cancelling' THEN 'cancelled' ELSE 'failed' END", terminal: true },
    {
      setSql: [
        "failure_reason = CASE WHEN status = 'cancelling' THEN 'cancelled' ELSE 'worker_lost' END",
        `error_message = CASE
             WHEN status = 'cancelling'
               THEN 'the run was cancelled; its worker went away before confirming the stop, '
                    || 'and the sweeper closed the row'
             ELSE 'the lease on this run expired at ' || lease_expires_at
                  || '; no worker has renewed it since'
           END`,
      ],
      where: `status IN ('preparing','running','cancelling')
        AND lease_expires_at IS NOT NULL
        AND lease_expires_at < NOW() - ($1::int * INTERVAL '1 second')
        -- COALESCE, not a bare comparison: a fat chat row has no dispatch
        -- key, so metadata->>'dispatch' = 'doorbell' is NULL, the whole
        -- conjunction is NULL, and NOT NULL is NULL -- which is not TRUE, so
        -- the row is dropped from the pass. This exclusion was written to hand
        -- live doorbell rows to requeueLostDoorbellLeases; without the COALESCE
        -- it also, silently, stopped this reaper from ever closing a fat chat
        -- row whose worker died. Nothing else closes one: reapStaleTasks skips
        -- chat unless RUN_ROWS_SWEEPABLE (default off), and every other chat
        -- reaper is scoped to doorbell rows.
        AND NOT (
          origin = 'chat'
          AND COALESCE(metadata->>'dispatch', '') = 'doorbell'
          AND status IN ('preparing','running')
        )`,
      params: [LEASE_LOST_GRACE_SEC],
      // The loss instant has to be the database's, and this is the statement
      // that detected the death.
      returning: "clock_timestamp() AS detected_at",
    },
  );
  if (!reaped.length) return 0;
  const rows = reaped.map((row) => ({
    task_id: row.task_id,
    session_id: row.session_id,
    origin: row.origin ?? "",
    lease_owner: (row as ClawTaskRow & { lease_owner?: string | null }).lease_owner ?? null,
    message_id: (row.metadata?.message_id as string | undefined) ?? null,
    sandbox_workload_id: row.sandbox_workload_id ?? null,
    failure_reason: row.failure_reason ?? "",
    prompt: row.prompt ?? null,
    user_id: (row.metadata?.user_id as string | undefined)
      ?? (row.input?.user_id as string | undefined) ?? null,
    attempt_id: (row as ClawTaskRow & { attempt_id?: string | null }).attempt_id ?? null,
    heartbeat_at: (row as ClawTaskRow & { heartbeat_at?: unknown }).heartbeat_at,
    detected_at: (row as ClawTaskRow & { detected_at?: unknown }).detected_at,
  }));
  for (const row of rows) await recordDeadAttempt(row);
  logger.warn(
    {
      reaped: rows.length,
      graceSec: LEASE_LOST_GRACE_SEC,
      rows: rows.map(({ prompt: _prompt, ...rest }) => rest),
    },
    "sweeper.reaped_lost_leases",
  );
  const chatRows = rows.filter((row) => row.origin === "chat");
  // Before the announce, because the announce is a publish and the consumer at
  // the other end of it closes rows by message id. `closeChatRun` updates every
  // open chat row carrying the reaped row's `metadata->>'message_id'`, which is
  // exactly the set this statement exists to close -- and it stamps them with
  // the event's own `worker_lost`. Publishing first is therefore a race the
  // spare row can lose: it is archived as a worker that was lost, on the one
  // row in the pair no worker ever held, and the statement below then finds
  // nothing left to correct. Closing first leaves the consumer nothing to
  // match, whichever of the two gets there first.
  //
  // Caught rather than awaited into the caller, because the ordering must not
  // buy back the failure it was reordered away from. The row above is already
  // terminal and this reaper's WHERE clause only ever selects
  // `preparing`/`running`/`cancelling`, so no later sweep can select it again:
  // anything that throws between closing the row and publishing loses that
  // turn's exec_complete permanently. A spare row left open is a smaller
  // failure than a turn the session forgets, and `reapStuckSessions` is still
  // the backstop for it, so this one is logged and stepped over.
  try {
    await closeUnclaimedDispatchSiblings(chatRows);
  } catch (err) {
    logger.error({ err, ids: idsOf(chatRows) }, "sweeper.close_dispatch_siblings_failed");
  }
  // A reaped chat run must still record its turn. recordCompletionTurns -- the
  // sole writer of claw_conversation_turns -- runs only on exec_complete, and
  // this reaper published none, so a later message rebuilt history from an empty
  // table and the session forgot the work. Mirror reapExpiredDoorbellRuns and
  // announce the terminal trio. worker_lost only: announceRunFailure emits
  // failed:true with no interrupted flag, so announcing the cancelled branch
  // would mislabel a user-cancelled turn as a failure.
  //
  // Ahead of the gate release below, and that order is a durability argument
  // rather than tidiness for the same reason the try/catch above is: the gate
  // release is a database call that can throw, it is not a precondition of the
  // announce, and a throw in it must not be able to take the turn with it.
  //
  // It also keeps the conversation shut until the turn is at least on its way.
  // releaseSessionsOfLostRuns is what makes the session able to accept another
  // message, and a message admitted before this exec_complete is even published
  // reaches buildMessages with nothing coming. What that order cannot promise
  // is that the turn has been *recorded* by then: publishSessionEvent waits for
  // JetStream to ack the message, not for the consumer to run
  // recordCompletionTurns, so the gate can still open ahead of the write. That
  // window is the same one reapExpiredDoorbellRuns and reapExpiredQueuedRuns
  // have -- both announce and then release in one pass, with no primitive here
  // that can wait on the consumer -- and closing it is a cross-service change
  // rather than an ordering one.
  for (const row of chatRows) {
    if (row.failure_reason !== "worker_lost") continue;
    await announceRunFailure(
      row,
      "worker_lost",
      "This run lost its worker and no replacement renewed its lease before the "
        + "sweeper closed it. Its sandbox may still be finishing work; check the "
        + "session before resending.",
    );
  }
  // After the sibling close, whose rows are non-terminal until it runs and each
  // of which is enough on its own to make this release match nothing.
  await releaseSessionsOfLostRuns(
    chatRows.map((row) => ({ sessionId: row.session_id, messageId: row.message_id ?? null })),
    chatRows.reduce((bySession, row) => {
      const workloadIds = bySession.get(row.session_id) ?? new Set<string>();
      if (row.sandbox_workload_id) workloadIds.add(row.sandbox_workload_id);
      return bySession.set(row.session_id, workloadIds);
    }, new Map<string, Set<string>>()),
  );
  // A worker and its sandbox commonly disappear together on node loss. The
  // expired lease closes the row; this read records the platform's reason while
  // the workload detail still exists. Best-effort because liveness cleanup must
  // not depend on the platform API being available.
  await backfillPlatformFacts(rows).catch((err) => {
    logger.warn({ err }, "sweeper.lost_lease_platform_backfill_failed");
    return 0;
  });
  return rows.length;
}

/**
 * Close the rows a retried dispatch left behind for the run just reaped.
 *
 * The queued-message drain opens the run row before it publishes and deletes the
 * queue row after, so a throw in between naks the `exec_complete` and runs the
 * whole handler again with the queue row still there. The republish carries the
 * queue row's id, so the stream recognises it as the message it already has and
 * drops it -- which is what keeps the turn from running twice. `openChatRun` has
 * run a second time by then, though, so two rows carry one
 * `metadata->>'message_id'` and only the first is the row a worker ever holds a
 * lease for.
 *
 * `closeChatRun` ends both, because it matches on the message id. The reap above
 * matches on an expired lease instead, so when the worker dies it closes the
 * leased row and leaves the spare at `preparing`: chat rows are exempt from the
 * deadline backstop unless RUN_ROWS_SWEEPABLE is set, and one non-terminal row
 * is enough to defeat the predicate that releases the conversation's gate. The
 * session then stayed gated until reapStuckSessions came past an hour later,
 * with every message sent in the meantime parked -- which is exactly the wait
 * releaseSessionsOfLostRuns was added to remove.
 *
 * Scoped as narrowly as the evidence is. A chat row with no lease is not
 * abandoned on that account -- it is what every run looks like in the seconds
 * before its worker's first renewal -- so only rows sharing the reaped row's
 * session and message id qualify. The reason says what they were rather than
 * borrowing `worker_lost`, which would claim a worker had held them.
 *
 * Where that argument ends: "the spare row never executes" holds only while the
 * stream still recognises the republish as a duplicate, and that is the task
 * stream's duplicate window, which is set to the same span as the retention and
 * therefore sized in hours by the redelivery budget rather than fixed (see
 * `resolveTaskStreamMaxAgeNs`). A replay that lands past it is a second publish,
 * so it is a second run that really does execute, and its row is at `preparing`
 * with `lease_expires_at IS NULL` until its worker's first renewal. A reap of
 * the first row landing inside those seconds closes a live run: the worker
 * carries on until its next renewal is refused, and the turn is archived as a
 * row nobody ever claimed.
 *
 * Stated rather than closed. Getting there needs one `exec_complete` to fail and
 * replay for the whole width of that window -- it naks in ten seconds, so some
 * hundreds of consecutive failures -- while the database and the stream stay
 * well enough for the retried drain to keep opening a row and publishing.
 * Closing it means telling the two rows apart by something other than the
 * absence of a lease: their `created_at` against the reaped row's, or a mark the
 * drain leaves on the row it replayed. That is a schema question rather than a
 * predicate one.
 */
async function closeUnclaimedDispatchSiblings(
  rows: Array<{ session_id: string; message_id: string | null }>,
): Promise<void> {
  const sessionIds: string[] = [];
  const messageIds: string[] = [];
  for (const row of rows) {
    // A row with no recorded message id has no sibling that can be identified,
    // and matching on NULL would pair it with every other such row.
    if (!row.message_id) continue;
    sessionIds.push(row.session_id);
    messageIds.push(row.message_id);
  }
  if (!sessionIds.length) return;
  const prior = await priorStatuses(UNCLAIMED_SIBLING_WHERE, [sessionIds, messageIds]);
  const closed = await applyTaskStatusTransition("failed", {
    extra: {
      failure_reason: "dispatch_retried",
      error_message: "a retried dispatch opened this row a second time; the turn ran "
        + "under the row that held the lease, and no worker ever claimed this one",
    },
    // The pairing arrives as a predicate: two arrays zipped by unnest, so a
    // sibling is matched on session and message id together rather than on
    // either alone.
    where: UNCLAIMED_SIBLING_WHERE,
    params: [sessionIds, messageIds],
  });
  const r = { rowCount: closed.length, rows: withPriorStatus(closed, prior) };
  if (!r.rowCount) return;
  metrics.onQueueExited("duplicate_closed", queuedExits(r.rows));
  logger.warn(
    { closed: r.rowCount, ids: r.rows.map((row) => (row as { task_id: string }).task_id) },
    "sweeper.closed_unclaimed_dispatch_siblings",
  );
}

/**
 * How many messages are parked behind each of these sessions' gates.
 *
 * For the log line beside a gate release, and nothing decides anything on it,
 * so a failure here is swallowed rather than raised: the tick is a serial chain
 * and every reaper after the caller would otherwise be skipped because a count
 * could not be read.
 */
async function countPendingBySession(
  sessionIds: string[],
): Promise<Array<{ session_id: string; n: number }>> {
  const r = await db.query(
    `SELECT session_id, COUNT(*)::int AS n
       FROM claw_pending_messages
      WHERE session_id = ANY($1::text[])
      GROUP BY session_id`,
    [sessionIds],
  ).catch((e: unknown) => {
    logger.warn({ err: (e as Error)?.message }, "sweeper.pending_count_failed");
    return { rows: [] };
  });
  return r.rows as Array<{ session_id: string; n: number }>;
}

/**
 * Let the conversation move again once its run has been given up on.
 *
 * Closing the row answers "did that run finish"; `claw_sessions.agent_status`
 * answers "may this session accept another message", and nothing here used to
 * touch it. So a pod death left the row reaped in minutes and the conversation
 * gated until `reapStuckSessions` came past an hour later -- with every message
 * the user sent in between parked in `claw_pending_messages` rather than
 * refused, so from the outside the session had simply stopped answering.
 *
 * The gate is only released for a session with nothing else executing. A
 * session outlives any one turn, so the run being reaped here is not
 * necessarily the run holding the gate: the user may already have started
 * another, and freeing the gate under it would let a second message dispatch
 * into a conversation that is mid-reply. Anything still non-terminal keeps the
 * gate shut and leaves the session to the reaper that judges it directly.
 *
 * What this does not itself do is answer the messages that piled up while the
 * gate was shut. Draining them is `handleComplete`'s job -- it takes the oldest
 * one per completion event -- and this function publishes nothing. For the
 * caller that matters most it is no longer true that no such event exists:
 * `reapLostLeases` now announces the terminal trio for a `worker_lost` chat row
 * just before calling this, so that turn does reach `handleComplete`, which
 * records it and drains a message behind it. What the announce does not
 * guarantee is when. A publish is acked by JetStream, not by the consumer, so
 * the drain -- and the `recordCompletionTurns` write in front of it -- happens
 * on the consumer's own clock, which may well be after this release has opened
 * the gate. Whichever order they land in, the release is what lets a message
 * move at all.
 *
 * The rows with no announce keep the old shape whole -- a `cancelled` reap,
 * which is deliberately not announced as a failure, and any row whose publish
 * threw and was swallowed. Their pending messages still wait for the user's
 * next message, dispatch behind it, and arrive out of order. They are counted
 * in the log below so that wait stays visible.
 */
/** One run's claim on the gate: the session it holds, and the turn that took it. */
export interface LostRunGate {
  sessionId: string;
  messageId: string | null;
}

/**
 * Hand back the gates of runs this tick closed, and only those.
 *
 * Keyed by the turn as well as the session because occupancy alone answers a
 * different question: the immediate path commits `agent_status = 'running'` and
 * inserts the run row several awaits later, so a release evaluated in that
 * window opens the gate under a live turn. Timestamps cannot close it either --
 * NOW() is transaction-start time, so a newer turn's flip can carry a stamp
 * older than the compensated row's completed_at.
 */
async function releaseSessionsOfLostRuns(
  gates: LostRunGate[],
  workloadIdsBySession?: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<void> {
  if (!gates.length) return;
  const sessionIds = gates.map((gate) => gate.sessionId);
  const r = await db.query(
    `UPDATE claw_sessions s
        SET agent_status = 'idle',
            agent_gate_message_id = NULL,
            updated_at = NOW()
       FROM UNNEST($1::text[], $2::text[]) AS g(session_id, message_id)
      WHERE s.session_id = g.session_id
        AND s.agent_status = 'running'
        AND s.deleted_at IS NULL
        AND (NOT $3::boolean OR s.agent_gate_message_id = g.message_id
             OR ${gateNamesEndedTurnSql("s.session_id", "s.agent_gate_message_id")})
        AND NOT EXISTS (
          SELECT 1 FROM claw_tasks t
           WHERE t.session_id = s.session_id
             AND t.status IN ('queued','preparing','running','cancelling')
        )
      RETURNING s.session_id`,
    [
      gates.map((g) => g.sessionId),
      gates.map((g) => g.messageId),
      gateOwnershipEnforced(),
    ],
  );
  // Parking is judged on the same question as the gate -- is anything still
  // running in this session -- but not on the same answer. The UPDATE above
  // reports only the sessions whose gate it actually moved, so a session
  // already `idle` (the gate was opened by an earlier tick, or never shut) is
  // absent from it while its handle is exactly as stranded. Asked separately
  // for that reason; the two would otherwise agree on every session except the
  // ones that need this most.
  await parkHandsOfSettledSessions(sessionIds, workloadIdsBySession);
  if (!r.rowCount) return;
  const ids = r.rows.map((row) => (row as { session_id: string }).session_id);
  logger.warn(
    { released: r.rowCount, ids, orphanedPending: await countPendingBySession(ids) },
    "sweeper.released_sessions_of_lost_runs",
  );
}

/**
 * What this tick can prove about deliveries still on the durable.
 *
 * Read once per tick rather than once per row, and fails closed: an unreadable
 * consumer or stream answers "not settled", which keeps a session gate shut
 * rather than handing it back under a delivery that may still execute.
 */
async function deliveryObservations(): Promise<DeliveryObservations> {
  const settlement = await sweeperPorts.deliverySettlement();
  if (settlement === null) return { wholeStream: false, ackFloor: null };
  // Two forms, because a row that recorded which message carries it can be
  // answered on its own sequence, while one whose receipt says a publish was
  // attempted but carries no sequence has only the whole-stream form: any
  // message for it was published before this read, so a floor past `last_seq`
  // is past that message too.
  return {
    wholeStream: settlement.ackFloor >= settlement.lastSeq,
    ackFloor: settlement.ackFloor,
  };
}

interface DeliveryObservations {
  /** Every message published before this tick has been settled. */
  wholeStream: boolean;
  /** How far the durable has settled, or null when it could not be read. */
  ackFloor: number | null;
}

/** Whether this row's own message is at or below the durable's ack floor. */
function rowDeliverySettled(
  observations: DeliveryObservations,
  dispatchSeq: unknown,
): boolean {
  if (observations.wholeStream) return true;
  if (observations.ackFloor === null) return false;
  const seq = Number(dispatchSeq);
  return Number.isFinite(seq) && seq > 0 && seq <= observations.ackFloor;
}

/**
 * Close fat and legacy-fat chat rows no Brain ever took a durable lease on.
 *
 * Inert while no evidence arm of the shared guard holds, by construction: the
 * guard is a term of the candidate scan, so the pass finds nothing rather than
 * being switched off somewhere else. `cancelling` is in the status list for the
 * debris of a Stop taken before cancellation became holder-aware, and `running`
 * because `markChatRunRunning` is session-scoped -- a later turn can move an
 * older holderless row out of `preparing`. Status is not holder evidence.
 *
 * An unsupported receipt is excluded from the scan rather than fetched and
 * declined: a limit's worth of undeclinable rows would otherwise starve every
 * actionable orphan behind them.
 */
export async function reapOrphanedFatRuns(limit = 200): Promise<number> {
  const settled = await deliveryObservations();
  const r = await db.query(
    `SELECT task_id, session_id, metadata
       FROM claw_tasks
      WHERE origin = 'chat'
        AND executor = 'brain'
        AND status IN ('preparing','running','cancelling')
        AND (metadata->>'dispatch' = 'fat' OR metadata->>'dispatch' IS NULL)
        AND lease_owner IS NULL
        AND lease_expires_at IS NULL
        AND COALESCE(claim_count, 0) = 0
        AND started_at IS NOT NULL
        AND started_at < NOW() - ($1::int * INTERVAL '1 second')
        AND NOT (${UNSUPPORTED_RECEIPT_SQL})
        AND (${noDeliveryInFlightSql("$2", deliverySettledSql("$3", "$4"))})
      ORDER BY started_at, task_id
      LIMIT $5`,
    [
      BRAIN_TASK_TIMEOUT_SEC, RUN_FAT_PREPARING_RECONCILE,
      settled.wholeStream, settled.ackFloor, limit,
    ],
  );
  if (!r.rowCount) return 0;
  let closed = 0;
  for (const row of r.rows as Array<{
    task_id: string; session_id: string; metadata: Record<string, unknown> | null;
  }>) {
    // The same CAS the request path uses, not a second UPDATE with subtly
    // different holder rules: a row accepted between the SELECT and the write
    // classifies as held, and one another replica already closed as closed.
    const verdict = await failChatRunDispatch(
      row.task_id,
      `no Brain established the first durable lease within ${BRAIN_TASK_TIMEOUT_SEC}s`,
      "dispatch_unconfirmed",
      {
        statuses: SWEEPABLE_RUN_STATUSES,
        observedReceipt: row.metadata?.dispatch_compensation,
        fleetAsserted: RUN_FAT_PREPARING_RECONCILE,
        deliverySettled: rowDeliverySettled(settled, row.metadata?.dispatch_seq),
      },
    );
    if (verdict === "closed") closed += 1;
  }
  if (closed) logger.warn({ closed }, "sweeper.reaped_orphaned_fat_runs");
  return closed;
}

/**
 * Finish the cleanup a terminal fat row is still owed.
 *
 * Existing terminal writers do not all know about the receipt -- a sibling
 * close can fail an armed duplicate, a session deletion can cancel one -- so
 * this pass owns adoption of a terminal never-held armed record, cleanup of one
 * already marked terminal, and the resources of a never-held terminal fat row
 * whose terminalizer left no receipt at all. Every fetched row is one this
 * deployment can act on, so each acted row leaves the set and a bounded batch
 * progresses by construction.
 */
export async function finalizeDispatchCompensations(limit = 200): Promise<number> {
  const r = await db.query(
    `SELECT task_id, session_id, status, failure_reason, error_message, metadata,
            metadata->>'message_id' AS message_id
       FROM claw_tasks
      WHERE status IN ('completed','failed','cancelled')
        AND lease_owner IS NULL
        AND lease_expires_at IS NULL
        AND COALESCE(claim_count, 0) = 0
        AND (
             (${ACTIONABLE_RECEIPT_SQL}
              AND metadata->'dispatch_compensation'->>'state' IN ('armed','terminal'))
             OR (
                  metadata->'dispatch_compensation' IS NULL
                  AND origin = 'chat'
                  AND (metadata->>'dispatch' = 'fat' OR metadata->>'dispatch' IS NULL)
                  AND ${OWED_RESOURCE_SQL}
             )
        )
      ORDER BY completed_at NULLS FIRST, task_id
      LIMIT $1`,
    [limit],
  );
  if (!r.rowCount) return 0;
  let completed = 0;
  for (const row of r.rows as FinalizableRow[]) {
    try {
      if (await finalizeOneCompensation(row)) completed += 1;
    } catch (err) {
      // One row's failure leaves it in the arm it was in for the next tick and
      // must not stop the rest of the batch.
      logger.warn({ err, taskId: row.task_id }, "sweeper.finalize_compensation_failed");
    }
  }
  if (completed) logger.info({ completed }, "sweeper.finalized_dispatch_compensations");
  return completed;
}

interface FinalizableRow {
  task_id: string;
  session_id: string;
  status: string;
  failure_reason: string | null;
  error_message: string | null;
  message_id: string | null;
  metadata: Record<string, unknown> | null;
}

/** A terminal row still naming a workspace it has not let go of. */
const OWED_RESOURCE_SQL = `(
  EXISTS (
    SELECT 1 FROM claw_workspace_refs wr
     WHERE wr.ref_kind = 'run' AND wr.ref_id = claw_tasks.task_id AND wr.released_at IS NULL
  )
  OR EXISTS (
    SELECT 1 FROM claw_workspaces w WHERE w.writer_run_id = claw_tasks.task_id
  )
)`;

/**
 * Adopt, release, verify, offer the gate, then mark complete -- in that order,
 * each step idempotent, so a failure anywhere leaves the row eligible next tick
 * rather than half-finished.
 */
async function finalizeOneCompensation(row: FinalizableRow): Promise<boolean> {
  const parsed = parseDispatchCompensationRecord(row.metadata);
  if (parsed.kind === "unsupported" || parsed.kind === "invalid") {
    logger.warn(
      { taskId: row.task_id, kind: parsed.kind },
      "sweeper.invalid_dispatch_compensation",
    );
    return false;
  }
  const adopting = parsed.kind === "absent" || parsed.record.state === "armed";
  if (adopting && !await adoptTerminalReceipt(row, parsed)) return false;
  // A completed run's result is evidence that work changed the workspace; a
  // never-held failed or cancelled row changed nothing, and marking it changed
  // would bump the workspace version for a run that never wrote a byte.
  // Strict here, unlike every other release: the receipt only reaches
  // `complete` once the cleanup it records actually happened, so a failure or
  // an ambiguous resolution has to leave the row for the next tick.
  const release = await releaseRunUseStrict(row.task_id, row.status === "completed");
  if (release === "ambiguous" || release === "failed") {
    logger.warn({ taskId: row.task_id, release }, "sweeper.compensation_release_failed");
    return false;
  }
  if (await stillOwesResources(row.task_id)) {
    logger.warn({ taskId: row.task_id }, "sweeper.compensation_cleanup_incomplete");
    return false;
  }
  await releaseSessionsOfLostRuns([{ sessionId: row.session_id, messageId: row.message_id }]);
  return await markReceiptComplete(row.task_id);
}

async function adoptTerminalReceipt(
  row: FinalizableRow,
  parsed: ReturnType<typeof parseDispatchCompensationRecord>,
): Promise<boolean> {
  if ((row.failure_reason === null) !== (row.error_message === null)) {
    logger.warn({ taskId: row.task_id }, "sweeper.terminal_row_missing_reason");
  }
  const observed = parsed.kind === "absent"
    ? null
    : JSON.stringify((row.metadata ?? {}).dispatch_compensation);
  const r = await db.query(
    `UPDATE claw_tasks
        SET metadata = jsonb_set(
              metadata, '{dispatch_compensation}',
              jsonb_build_object(
                'version', 1, 'state', 'terminal',
                'failure_reason', to_jsonb($2::text), 'error_message', to_jsonb($3::text)
              )
            )
      WHERE task_id = $1
        AND status IN ('completed','failed','cancelled')
        AND lease_owner IS NULL
        AND lease_expires_at IS NULL
        AND COALESCE(claim_count, 0) = 0
        AND metadata->'dispatch_compensation' IS NOT DISTINCT FROM $4::jsonb
      RETURNING task_id`,
    [row.task_id, row.failure_reason, row.error_message, observed],
  );
  return (r.rowCount ?? 0) > 0;
}

async function stillOwesResources(taskId: string): Promise<boolean> {
  const r = await db.query(
    `SELECT 1
       WHERE EXISTS (
         SELECT 1 FROM claw_workspace_refs
          WHERE ref_kind = 'run' AND ref_id = $1 AND released_at IS NULL
       ) OR EXISTS (
         SELECT 1 FROM claw_workspaces WHERE writer_run_id = $1
       )`,
    [taskId],
  );
  return (r.rowCount ?? 0) > 0;
}

async function markReceiptComplete(taskId: string): Promise<boolean> {
  const r = await db.query(
    `UPDATE claw_tasks
        SET metadata = jsonb_set(
              metadata, '{dispatch_compensation,state}', '"complete"'::jsonb
            )
      WHERE task_id = $1
        AND metadata->'dispatch_compensation'->>'version' = '1'
        AND metadata->'dispatch_compensation'->>'state' = 'terminal'
      RETURNING task_id`,
    [taskId],
  );
  return (r.rowCount ?? 0) > 0;
}

/**
 * Report every receipt no pass in this deployment will act on.
 *
 * Write-free and bounded separately from the writing passes, so a refusal can
 * never delay a receipt this deployment can finish. This is how an operator
 * sees a rollout-order violation.
 */
export async function auditRefusedCompensations(limit = 20): Promise<number> {
  const r = await db.query(
    `SELECT task_id, status,
            metadata->'dispatch_compensation'->>'version' AS version,
            metadata->'dispatch_compensation'->>'state' AS state
       FROM claw_tasks
      WHERE (
             (status IN ('completed','failed','cancelled')
              AND metadata->'dispatch_compensation' IS NOT NULL
              AND metadata->'dispatch_compensation'->>'state' IS DISTINCT FROM 'complete'
              AND NOT (${ACTIONABLE_RECEIPT_SQL}))
             OR (status IN ('preparing','running','cancelling')
                 AND origin = 'chat'
                 AND (${UNSUPPORTED_RECEIPT_SQL}))
      )
      LIMIT $1`,
    [limit],
  );
  if (!r.rowCount) return 0;
  for (const row of r.rows as Array<{ task_id: string; version: string | null; state: string | null }>) {
    const event = row.version !== null && row.version !== "1"
      ? "sweeper.unsupported_dispatch_compensation"
      : "sweeper.invalid_dispatch_compensation";
    logger.warn({ taskId: row.task_id, version: row.version, state: row.state }, event);
  }
  return r.rowCount;
}

/** Retry unsettled dispatch cleanup after its reconciliation deadline. */
export async function reconcileAmbiguousDispatches(limit = 100): Promise<number> {
  // Revoke the publisher's token atomically with taking the row, before cleanup can yield.
  const taken = await db.query(
    `WITH due AS (
       SELECT task_id FROM claw_tasks
        WHERE dispatch_reconcile_at IS NOT NULL
          AND dispatch_reconcile_at < NOW()
        ORDER BY dispatch_reconcile_at
        LIMIT $1
        FOR UPDATE SKIP LOCKED
     )
     UPDATE claw_tasks t
        SET dispatch_reconcile_at = NOW() + ($2::int * INTERVAL '1 second'),
            metadata = t.metadata - 'dispatch_reconcile_token'
       FROM due
      WHERE t.task_id = due.task_id
      RETURNING t.task_id, t.session_id, t.status, t.failure_reason,
                COALESCE(t.claim_count, 0) AS claim_count,
                -- Read here, in the statement that takes the row, rather
                -- than in a SELECT of their own: claim_count alone answers
                -- "did a worker ever have this row" only for a doorbell
                -- claim, and these two are the other two arms of
                -- hasHolderEvidence. Adding them to a RETURNING the take
                -- already computes costs nothing and keeps the whole decision
                -- on one atomic snapshot of the row, taken under the same
                -- lock that revoked the publisher's token.
                t.lease_owner, t.lease_expires_at,
                t.dispatch_reconcile_action AS action,
                t.metadata->>'message_id' AS message_id`,
    [limit, DISPATCH_RECONCILE_LEASE_SEC],
  );
  if (!taken.rowCount) return 0;
  let resolved = 0;
  for (const row of taken.rows as AmbiguousDispatch[]) {
    try {
      if (await resolveAmbiguousDispatch(row)) resolved += 1;
    } catch (err) {
      logger.warn({ err, taskId: row.task_id }, "sweeper.dispatch_reconcile_failed");
    }
  }
  if (resolved) logger.warn({ resolved }, "sweeper.reconciled_ambiguous_dispatches");
  return resolved;
}

interface AmbiguousDispatch {
  task_id: string;
  session_id: string;
  status: string;
  failure_reason: string | null;
  claim_count: number;
  lease_owner: string | null;
  lease_expires_at: Date | null;
  action: string | null;
  message_id: string | null;
}

const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled"]);

/**
 * Settle one such row, then clear the marker -- in that order, so a throw or a
 * process death leaves the same row eligible on the next tick.
 *
 * A row that is held, or was ever claimed, belongs to execution: it loses the
 * marker without any session rollback, because rolling one back would idle or
 * delete a session whose turn is running.
 *
 * "Was ever claimed" used to be the whole of it -- `claim_count > 0` -- and
 * that is a doorbell-only counter. `takeClaim` writes it, and on the fat path
 * the only writer is `acquireFatLease`, which sits behind the `accept` flag. A
 * Brain that predates that flag runs a whole fat turn without ever reaching it:
 * its attempt token quotes `claim_count = 0`, `renewRunLease`'s `claim_count =
 * $7` fence matches that zero and renews, and the completion is admitted
 * because no `lease_fenced` was ever written. The row then goes terminal at
 * zero. So on a fat row `claim_count > 0` still proves execution, while
 * `claim_count = 0` proves nothing at all -- it is silence, and this function
 * was reading silence as "this dispatch never ran" and deleting the
 * conversation the user had just been answered in. That is the fleet shape of
 * a rolling upgrade, which moves API before Brain.
 *
 * The decision has to live here and not in the publisher. Three publisher
 * branches now return without a failure while the marker is armed -- the lost
 * fence, the `held` catch arm, and a 503 `publish_unknown` whose request is
 * gone before the turn even runs -- and the last of those has no branch left
 * to patch: the marker outliving a request is the entire reason the marker
 * exists. Disarming at each site is a per-branch patch of a decision made
 * here; every future branch would be a fresh instance of the same bug. The
 * publisher-side disarms stay because they retire a marker promptly on a path
 * that has proof the publish landed, but they are an optimisation, not the
 * thing that prevents the delete.
 *
 * The evidence used instead is the one three other readers in this codebase
 * already use for this exact question, and it is now literally the same
 * function: `unheldOpenRowSql` binds these three columns as the CAS that
 * decides a row is unheld, `reapOrphanedFatRuns` scans on them under a comment
 * that says outright that status is not holder evidence, and
 * `finalizeDispatchCompensations` uses all three even though it only ever sees
 * terminal rows. Every route a worker takes a fat row through writes one of
 * them -- `renewLegacyRunLease` and `renewRunLease` for a pre-`accept` Brain,
 * `acquireFatLease` for a current one -- while `insertTask` and the publish
 * path write neither, and a terminal transition preserves both. Which is why
 * the narrower alternatives were all rejected on measurement rather than
 * taste: `started_at` is stamped at open on a row nothing has published yet,
 * `completed_at` is stamped by every terminalization including this pass's own
 * compensation, the dispatch receipt reads `attempted` identically on the
 * completed legacy row and on the genuinely undecided one (that identity is
 * why the marker exists), and a `failure_reason` whitelist is both too narrow
 * and too wide -- a row that truly never ran is closed `dispatch_unconfirmed`
 * by `reapOrphanedFatRuns` and `run_budget_exhausted` by
 * `reapExpiredDoorbellRuns`, and those cleanups are owed.
 *
 * All of which was still a proxy, and the third one to fail. Holder evidence is
 * written on the fat path by the lease heartbeat, and `startLeaseHeartbeat` is
 * un-awaited with its rejection swallowed: one failed POST during the rolling
 * restart plus a turn shorter than the heartbeat period leaves a row that
 * executed and answered the user with all three columns empty. The pattern
 * across all three attempts is the same -- each signal is an artefact of HOW
 * the run was serviced, and each is absent on some legitimate path -- so the
 * decision has stopped being taken from a signal at all. `closeChatRun` now
 * retires the marker in the statement that terminalizes a row a worker reported
 * on (see `RETIRE_DISPATCH_RECONCILE_SQL`): the act of completing is the
 * record, so a turn that ran is not here to be classified. `hasHolderEvidence`
 * stays as defence in depth for a row whose report never arrived, and the
 * delete arm below carries the floor for when even that is silent -- but
 * neither is load bearing any more, and neither should be made so again.
 */
async function resolveAmbiguousDispatch(row: AmbiguousDispatch): Promise<boolean> {
  const executed = hasHolderEvidence(row);
  if (!executed && !TERMINAL_STATUSES.has(row.status)) {
    const verdict = await failChatRunDispatch(
      row.task_id,
      "the dispatch never reported whether its message was published",
      "dispatch_failed",
      { statuses: SWEEPABLE_RUN_STATUSES, fleetAsserted: RUN_FAT_PREPARING_RECONCILE },
    );
    if (verdict !== "closed") return false;
  }
  // One condition, not two. This used to read `if (refused || !executed)` over a
  // `refused` defined as `!executed && failure_reason = 'dispatch_failed' && ...`
  // -- a conjunction beginning with `!executed`, so the disjunction was
  // identically `!executed` and the variable was dead. It is worth naming why it
  // was there: the function had computed a "who closed this row" discriminator,
  // which is the right question, and then thrown it away in favour of the row
  // property beside it. Asking that question where it can actually be answered
  // -- at the close, by the reporter -- is what `RETIRE_DISPATCH_RECONCILE_SQL`
  // now does, and there is nothing left for a second term here to add.
  if (!executed) {
    await releaseRunUse(row.task_id, false);
    if (!await runCleanupAction(row)) return false;
  }
  return await clearReconcileMarker(row.task_id);
}

/**
 * The cleanup the request path would have run, replayed from a stored value
 * rather than a reconstructed closure.
 *
 * Both actions check occupancy first: later work may have adopted the session,
 * and preserving that work is what stops the repair pairing a claimable row
 * with an idle or missing session.
 */
async function runCleanupAction(row: AmbiguousDispatch): Promise<boolean> {
  if (row.action === "idle_existing_session") {
    await db.query(
      `UPDATE claw_sessions s
          SET agent_status = 'idle', agent_gate_message_id = NULL, updated_at = NOW()
        WHERE s.session_id = $1
          AND s.agent_status = 'running'
          AND s.deleted_at IS NULL
          AND (NOT $3::boolean OR s.agent_gate_message_id IS NOT DISTINCT FROM $2
               OR ${gateNamesEndedTurnSql("s.session_id", "s.agent_gate_message_id")})
          AND NOT EXISTS (
            SELECT 1 FROM claw_tasks t
             WHERE t.session_id = s.session_id
               AND t.origin = 'chat'
               AND t.status IN ('queued','preparing','running','cancelling')
          )`,
      [row.session_id, row.message_id, gateOwnershipEnforced()],
    );
    return true;
  }
  if (row.action === "delete_created_session") {
    // Under the lock the completion consumer already holds for the whole of one
    // report -- its close, its gate release and the turn it records after them
    // -- because everything the arm below does is a read, a decision, and then
    // an irreversible write over state that consumer is concurrently writing,
    // and no re-read can serialise a decision against a writer it does not
    // exclude. For any SELECT there is a commit that lands after it and before
    // the delete; that is what the answered-probe under the R3 comment was, and
    // it is why a session whose worker had already answered was still deleted.
    //
    // Held, the two orderings are the only two: the report lands first, and the
    // floors in the take below see what it wrote, or the delete commits first
    // and the report finds a session that is gone. `withCompletionLock` is the
    // lock that consumer already treats as covering exactly that sequence, so
    // this adds a second party to an existing mutual exclusion rather than
    // inventing one.
    //
    // A `try` lock: losing it defers this row to the next tick with its marker
    // intact, which is the direction every other refusal here takes, rather
    // than waiting on a consumer that may be mid-turn. And it is not the 40P01
    // shape the earlier attempt hit -- that was a `claw_tasks` ROW lock held
    // across `commitSessionDeletion`, which inverts that function's documented
    // session-before-task order. An advisory lock is taken outermost by every
    // party that takes it, before any row lock, and degrades to a skip.
    const outcome = await withCompletionLock(row.session_id, () => deleteCreatedSession(row));
    if (!outcome.ran) {
      logger.info(
        { sessionId: row.session_id, taskId: row.task_id },
        "sweeper.reconcile_delete_session_deferred_busy",
      );
      return false;
    }
    return outcome.result;
  }
  return true;
}

/**
 * The delete arm proper, run under the session's completion lock.
 *
 * Returns true when this row is settled -- the session is deleted, or the
 * cleanup has been called off by something the arm may not overrule. False
 * means the cleanup is still owed and the marker must stay armed for the next
 * tick.
 */
async function deleteCreatedSession(row: AmbiguousDispatch): Promise<boolean> {
  // Already gone, before anything else. Under the marker lease below this
  // function is re-entrant: a crash between the take and `clearReconcileMarker`
  // leaves an armed row for a deletion that committed, and re-running
  // `commitSessionDeletion` on it would be idempotent on `deleted_at`
  // (COALESCE) but would reset `cleanup_attempts = 0` and `cleanup_error =
  // NULL` -- wiping the evidence `stuckCleanups` reports a failing cleanup
  // from. It also covers a session some other party deleted while this marker
  // was armed.
  //
  // The stamp is still written, and that is not bookkeeping: it is what
  // `releaseDispatchedFatReconcile` declines on, and a publisher that found
  // no stamp here would answer HTTP 200 `dispatched` naming a session that is
  // already deleted. The delete this row asked for has happened; the stamp
  // says so to the only reader that asks.
  const already = await db.query(
    `SELECT 1 FROM claw_sessions
      WHERE session_id = $1 AND deleted_at IS NOT NULL LIMIT 1`,
    [row.session_id],
  );
  if (already.rowCount) {
    await db.query(
      `UPDATE claw_tasks
          SET metadata = jsonb_set(
                COALESCE(metadata, '{}'::jsonb),
                '{dispatch_reconcile_deleted}', 'true'::jsonb
              )
        WHERE task_id = $1`,
      [row.task_id],
    );
    return true;
  }
  // Re-read, and wider than the status list it started as, because this is
  // the last statement before an irreversible write and the snapshot the
  // decision was taken on is by then as old as a `releaseRunUse` and
  // whatever the rest of the batch did. Two things can have changed under
  // it, and the caller's snapshot can see neither:
  //
  //   - A worker can have arrived after the take. `reconcileAmbiguousDispatches`
  //     reads `status`, `claim_count` and the two lease columns in the UPDATE
  //     that claims the row and never reads them again, so a heartbeat that
  //     lands one statement later is invisible to every guard above. Holder
  //     evidence on ANY chat row of this session is occupancy in the sense
  //     this check already means -- "later work has adopted the session" --
  //     and it catches the turn that completed at `claim_count = 0`, which a
  //     status list cannot, because a completed turn is in no status a status
  //     list of live states would name.
  //   - The publisher can have handed the marker back after the take.
  //     `releaseDispatchedFatReconcile` reports success to a request that then
  //     answers HTTP 200, so a disarm committed between the take and here is
  //     an explicit revocation of this cleanup that the snapshot cannot carry.
  //     Settled below by taking the marker rather than reading it, which is
  //     what makes "a successful marker update stops the delete" a statement
  //     this code can actually keep.
  const occupied = await db.query(
    `SELECT 1 FROM claw_tasks
      WHERE session_id = $1 AND origin = 'chat'
        AND (status IN ('queued','preparing','running','cancelling')
             OR lease_owner IS NOT NULL
             OR lease_expires_at IS NOT NULL
             OR COALESCE(claim_count, 0) > 0)
      LIMIT 1`,
    [row.session_id],
  );
  if (occupied.rowCount) return true;
  // The floor, and the only guard here that measures the harm rather than
  // guessing at the cause. Everything above asks "did this dispatch execute";
  // this asks the question that actually decides whether the write may be
  // made, which is "is there a conversation in here to destroy". The two
  // outcomes are not symmetric and the code should say so -- and it should
  // say it without the fallback this comment used to claim. There is no
  // hourly session reaper: `reapStuckSessions` only sets `agent_status =
  // 'idle'`, and `sweepSessionCleanups` and `stuckCleanups` both select
  // `cleanup_state = 'pending'`, which nothing but `commitSessionDeletion`
  // ever writes -- so a session this floor keeps is kept until an operator
  // removes it, and no pass in this deployment collects it. It is still the
  // side to fail towards, on the half of the asymmetry that is true: a leak
  // is a row someone can still act on, while a session deleted is a user's
  // conversation gone, its content tombstoned and its workspace objects
  // scheduled, with nothing that undoes it.
  //
  // `is_placeholder` is what keeps the floor from swallowing the cleanups
  // that are genuinely owed. `recordCompletionTurns` is the sole writer of
  // this table, and it marks the assistant turn a *sweeper*-synthesized
  // completion produces as a placeholder -- so a turn that is not one is an
  // answer a worker actually produced and the user actually saw. A session
  // holding only the placeholder an `announceRunFailure` wrote is still a
  // session whose turn never ran, and is still taken back.
  //
  // A cheap first look and a log line, not the fence. The fence is the same
  // predicate, folded into the take below where it is decided on one row's
  // lock together with the marker; this SELECT exists so the ordinary case --
  // an answer that was already there when the pass started -- is refused with
  // a message that names it, rather than as an anonymous `revoked`. It is
  // safe for it to be stale in only one direction, and the take covers that
  // direction.
  const answered = await db.query(
    `SELECT 1 FROM claw_conversation_turns
      WHERE session_id = $1 AND deleted_at IS NULL
        AND role = 'assistant' AND NOT is_placeholder
      LIMIT 1`,
    [row.session_id],
  );
  if (answered.rowCount) {
    logger.warn(
      { sessionId: row.session_id, taskId: row.task_id },
      "sweeper.reconcile_delete_session_answered",
    );
    return true;
  }
  // The revocation check, and it is now the marker itself rather than a look
  // at it. It used to be a SELECT, under a comment claiming that "a
  // successful marker update has to be able to stop the delete, or it
  // establishes nothing" -- which a SELECT cannot deliver, because it sees
  // only a disarm that committed before the read and the commit it guards
  // comes after. Taking the marker makes the claim true: whoever clears
  // `dispatch_reconcile_at` first wins, and the loser's own UPDATE matches no
  // row and says so. That is both halves of the race in one statement -- this
  // pass does not delete after a revocation, and `releaseDispatchedFatReconcile`
  // cannot report a release, and so cannot answer HTTP 200 `dispatched`, once
  // the delete has taken the marker.
  //
  // The stamp is what the other party reads, and it is needed because "the
  // marker is gone" is by itself ambiguous now: `closeChatRun` retires it
  // benignly on every turn a worker reports, and that must still leave
  // `releaseDispatchedFatReconcile` free to answer `dispatched`. Only this
  // statement writes it, only ever on the row it is about to delete the
  // session for, and the publisher declines exactly on it -- so the two
  // contend on one row's lock and neither can act on a stale reading of the
  // other. It is durable rather than in-process on purpose: the publisher
  // that has to read it is in a different process from the sweeper.
  //
  // Taking it used to mean clearing it, and that is the one part of the
  // earlier shape that was wrong. The two facts were written by one statement
  // and then read as indivisible, and they are not: the NULL is what fences
  // this pass against a revocation that has already committed, while the
  // stamp is what fences the publisher -- `releaseDispatchedFatReconcile`
  // declines on the stamp and on nothing else. So the marker is held with a
  // fresh lease instead of erased. The take still takes: one statement, one
  // row lock, `dispatch_reconcile_at IS NOT NULL` still loses to a disarm
  // that got there first, and the stamp still stops any 200 `dispatched`.
  // What changes is only the durable state when the delete does NOT commit.
  //
  // Which is what the old order got wrong, and not only on a crash: clearing
  // here made an ordinary transaction rollback -- a deadlock, a full disk,
  // `commitSessionDeletion` is one `inTransaction` and any abort reaches its
  // `TeardownRefused` -- permanent, because the `return false` below keeps
  // nothing eligible once the marker it relies on is gone, and nothing else
  // ever selects the row again. It was priced against a session reaper that
  // does not exist (see the floor above). A lease leaves the durable default
  // at "still owed": the row re-arms, the next tick re-takes it, and the
  // floors below are re-evaluated against whatever arrived in between.
  // `dispatch_reconcile_action` stays set for the same reason -- the retry
  // reads it to know what is owed -- and `clearReconcileMarker` retires both
  // on the way out when the delete does commit.
  //
  // The two floors move into this statement for the reason a SELECT cannot
  // serve as one: the completion consumer is a writer this pass does not
  // exclude by reading, so for any probe there is a commit that lands after
  // it and before the delete. Here "no report and no answer existed" and
  // "this pass won the marker" are one decision on one row's lock -- the same
  // move the revocation check already made, applied to the floor it left
  // behind as a read.
  //
  // Both traces, because they bound the report from opposite ends.
  // `consumeEventDelivery` persists the `exec_complete` row before it closes
  // anything, so that row is the earliest durable trace a report leaves; the
  // turn is written last and so is the one that survives event pruning.
  // Either alone has a window the other covers. A sweeper-synthesised
  // completion is excluded from both by the rule `is_placeholder` already
  // encodes: `announceRunFailure` publishes `completion_source: "sweeper"`,
  // `consumeEventDelivery` stores the event verbatim in `data`, and that
  // announcement is this pass talking to itself -- counting it would refuse
  // every cleanup this arm exists to perform.
  //
  // What this still does not close, said plainly rather than assumed away: the
  // consumer's event-row INSERT happens BEFORE it takes the completion lock, so
  // a report whose very first durable trace lands between this statement and
  // the commit below is invisible to both floors and the session is deleted
  // under it. The lock narrows the window to those two statements; it cannot
  // remove it, and moving the lock to cover the INSERT would not either -- it
  // would only move the loss from "a turn written and then tombstoned" to "a
  // turn never written", because a report the sweeper is excluding is a report
  // the sweeper cannot see. Closing it needs positive proof instead of absence
  // of evidence: an events-stream settlement read symmetric to
  // `taskDeliverySettlement`, so "no exec_complete is outstanding for this
  // session" becomes a fact this statement can require. Until then the window
  // is two statements wide and the failure is the one this arm has always had,
  // not a new one.
  const took = await db.query(
    `UPDATE claw_tasks
        SET dispatch_reconcile_at = NOW() + ($3::int * INTERVAL '1 second'),
            metadata = jsonb_set(
              COALESCE(metadata, '{}'::jsonb),
              '{dispatch_reconcile_deleted}', 'true'::jsonb
            )
      WHERE task_id = $1 AND dispatch_reconcile_at IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM claw_session_events e
           WHERE e.session_id = $2
             AND e.event = 'exec_complete'
             AND e.deleted_at IS NULL
             AND e.data->>'completion_source' IS DISTINCT FROM 'sweeper'
        )
        AND NOT EXISTS (
          SELECT 1 FROM claw_conversation_turns t
           WHERE t.session_id = $2 AND t.deleted_at IS NULL
             AND t.role = 'assistant' AND NOT t.is_placeholder
        )
      RETURNING task_id`,
    [row.task_id, row.session_id, DISPATCH_RECONCILE_LEASE_SEC],
  );
  if (!took.rowCount) {
    // Three ways to lose this statement and one answer to all of them: the
    // publisher revoked the marker, a worker's report retired it, or one of the
    // floors matched -- including a report that landed after the probes above
    // and before this line, which is the whole reason they are in the WHERE.
    // Every one of them says the cleanup is called off rather than deferred, so
    // this returns settled and `clearReconcileMarker` retires the row.
    logger.warn(
      { sessionId: row.session_id, taskId: row.task_id },
      "sweeper.reconcile_delete_session_revoked",
    );
    return true;
  }
  // The durable deletion, not a bare `deleted_at`. Hiding the row is only the
  // first of the things a delete owes: `sweepSessionCleanups` selects on
  // `cleanup_state = 'pending'`, so a session soft-deleted without it is one
  // whose content is never tombstoned and whose workspace references and
  // objects are never scheduled for collection. The marker is cleared a
  // moment later, so nothing comes back to notice.
  try {
    await commitSessionDeletion(row.session_id);
  } catch (err) {
    // Left for the next tick rather than swallowed, and that is true again
    // now that the take above holds the marker rather than clearing it: the
    // row is still armed, with its action, at a fresh lease, so answering
    // false keeps it eligible until the delete actually commits. The claim
    // this comment used to make -- "the marker is only cleared by a `true`
    // return" -- had stopped being true twenty lines earlier.
    //
    // A delete that can never commit therefore re-arms every lease and logs
    // this line every tick. That is deliberate: a loud loop bounded at one
    // attempt per `DISPATCH_RECONCILE_LEASE_SEC` is the norm this codebase
    // already uses for `cleanup_state = 'pending'`, and it is the failure an
    // operator can see. Silence was the other option and it is how a session
    // came to be abandoned with no collector.
    logger.warn(
      { err, sessionId: row.session_id, taskId: row.task_id },
      "sweeper.reconcile_delete_session_failed",
    );
    return false;
  }
  return true;
}

/**
 * Retire the marker once the action has run, and report whether this row is
 * settled -- which is not the same as whether this statement changed anything.
 *
 * Unfenced on `dispatch_reconcile_at` on purpose. The delete arm takes the
 * marker itself, as the fence that decides the race with the publisher, and it
 * can reach this line having left the column either way -- held at a fresh
 * lease when it took it, or already NULL when a revocation or a worker's report
 * beat it to it. A fenced statement would answer "not settled" for the second,
 * leaving the pass reporting nothing resolved for a row that is. The question
 * this return value is asked is "is this row still owed a reconciliation", and
 * a row with no marker is not.
 *
 * This is also what retires the lease the delete arm's take now holds, so a
 * committed deletion does not leave a row re-arming for ever.
 */
async function clearReconcileMarker(taskId: string): Promise<boolean> {
  const r = await db.query(
    `UPDATE claw_tasks
        SET dispatch_reconcile_at = NULL, dispatch_reconcile_action = NULL
      WHERE task_id = $1
      RETURNING task_id`,
    [taskId],
  );
  return (r.rowCount ?? 0) > 0;
}

/**
 * Drain a message parked behind a gate that was handed back without one.
 *
 * `dispatchPendingMessage` is reached from exactly one place, the completion
 * consumer, and only when that completion opened the gate. A dispatch that
 * fails before execution emits no completion, so a session idled by
 * publish-failure cleanup with a row still in the queue has no trigger left and
 * that turn is parked for ever. The occupancy test is the one the consumer
 * already applies, so this cannot stack a second turn onto a live session.
 *
 * `failed` counts as handed back, the same as `idle`. The consumer drains on a
 * failed completion too -- `releaseSessionGateIfLastRun` writes `failed` and
 * still reports the gate open -- so a backstop that looked only at `idle` was
 * narrower than the path it backs up, and left a queue parked behind exactly
 * the completions most likely to need it. One shape that reaches it: a refusal
 * publishes its completion but its queue row is not deleted; that completion
 * drains the row again, the second refusal's own completion is discarded as a
 * duplicate, and everything behind it waits on an event that has already been
 * spent.
 */
export async function drainOrphanedPendingMessages(limit = 20): Promise<number> {
  const r = await db.query(
    `SELECT DISTINCT ON (p.session_id) p.id, p.session_id, p.user_id
       FROM claw_pending_messages p
       JOIN claw_sessions s ON s.session_id = p.session_id
      WHERE s.agent_status IN ('idle','failed')
        AND s.deleted_at IS NULL
        AND NOT ${workspaceSaveHeldSql("s")}
        AND NOT EXISTS (
          SELECT 1 FROM claw_tasks t
           WHERE t.session_id = p.session_id
             AND t.origin = 'chat'
             AND t.status IN ('queued','preparing','running','cancelling')
        )
      ORDER BY p.session_id, p.created_at
      LIMIT $1`,
    [limit],
  );
  if (!r.rowCount) return 0;
  let drained = 0;
  for (const row of r.rows as Array<{ id: number; session_id: string; user_id: string | null }>) {
    try {
      // Re-asked immediately before dispatching, because the SELECT above is a
      // snapshot of the whole batch: a send can acquire any of these sessions
      // between that read and this call. What closes the rest of the window is
      // the drain's own claim on the session (`withPendingDrainClaim`): a drain
      // the completion handler is running at the same moment is waited for, and
      // the session it leaves running is not drained again.
      const stillFree = await db.query(
        `SELECT 1 FROM claw_sessions s
          WHERE s.session_id = $1
            AND s.agent_status IN ('idle','failed')
            AND s.deleted_at IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM claw_tasks t
               WHERE t.session_id = s.session_id
                 AND t.origin = 'chat'
                 AND t.status IN ('queued','preparing','running','cancelling')
            )
          LIMIT 1`,
        [row.session_id],
      );
      if (!stillFree.rowCount) {
        logger.info({ sessionId: row.session_id }, "sweeper.orphaned_pending_drain_taken");
        continue;
      }
      await sweeperPorts.drainPendingMessage(row.session_id, row.user_id ?? "default");
      drained += 1;
    } catch (err) {
      logger.warn(
        { err, sessionId: row.session_id, pendingId: row.id },
        "sweeper.orphaned_pending_drain_failed",
      );
    }
  }
  if (drained) logger.warn({ drained }, "sweeper.drained_orphaned_pending");
  return drained;
}

/** Fail `waiting_external` rows past their per-node timeout. */
export async function reapWaitExternal(): Promise<number> {
  const rows = await applyTaskStatusTransition("failed", {
    extra: {
      failure_reason: "external_timeout",
      error_message: "wait_external did not resolve in time",
    },
    where: `status = 'waiting_external'
       AND COALESCE((metadata->'derived'->>'wait_external_timeout_sec')::int, $1) > 0
       AND completed_at IS NULL
       AND queued_at IS NOT NULL
       AND queued_at < NOW() - (
         COALESCE((metadata->'derived'->>'wait_external_timeout_sec')::int, $1)
         * INTERVAL '1 second'
       )`,
    params: [WAIT_EXTERNAL_DEFAULT_SEC],
  });
  return rows.length;
}

/**
 * Release sessions stuck at `agent_status = 'running'`.
 *
 * That column is the gate on the whole conversation: POST /messages flips it to
 * running before dispatch and back on `exec_complete`, and while it reads
 * running every further message is parked in `claw_pending_messages` instead of
 * dispatched. Nothing else expired it, so any run that ended without its
 * terminal event — a pod OOM-killed, a node lost, an ack budget exhausted —
 * left the session permanently unable to accept another message. There was no
 * user-facing way out and no error to look for; the session simply stopped
 * responding.
 *
 * Liveness is judged by the session's own event stream rather than by
 * `updated_at`, which many unrelated writes touch. A live run emits events
 * continuously, so "running, and silent for the whole window" is the
 * conservative reading: a healthy long run keeps its status, and a dead one is
 * released. Both conditions have to hold, so a row written recently for another
 * reason is left alone for one more cycle.
 *
 * A doorbell chat row can sit at `queued` with no session events at all — the
 * wakeup was acked, or admission never rang — so silence is not a verdict
 * while that row still occupies the session.
 *
 * Occupying is the word doing the work, and it is narrower than non-terminal.
 * Two row states earn the reprieve: `queued`, which `reapExpiredQueuedRuns`
 * closes at `RUN_QUEUE_MAX_SEC` and which opens the gate itself on the way
 * out, and a lease that has not expired, which says a Brain is holding the run
 * right now. Everything else that is merely non-terminal has to stay
 * releasable, because for two row shapes nothing else will ever close it:
 *
 *   - a fat row at `preparing`, whose `lease_owner` and `lease_expires_at`
 *     stay null until the worker's first renewal. Chat rows are exempt from
 *     `reapStaleTasks` unless `RUN_ROWS_SWEEPABLE`, and `reapLostLeases` wants
 *     a lease that was actually written, so one that never reached a worker is
 *     invisible to both;
 *   - a doorbell row at `preparing`/`running` whose lease lapsed after its
 *     deadline passed. `requeueLostDoorbellLeases` declines it on
 *     `deadline_at > NOW()`, `reapLostLeases` leaves doorbell preparing/running
 *     to that requeue pass, and `reapStaleTasks` skips chat.
 *
 * Suppressing on non-terminal alone therefore does not delay the release, it
 * removes it: `agent_status` stays `running` for good and every later message
 * parks in `claw_pending_messages` behind it, which is the exact failure this
 * reaper exists to end.
 *
 * Queued messages are reported rather than replayed. Draining them is
 * `handleComplete`'s job and reaching it from here needs that path extracted
 * first; releasing the gate at least lets the next message dispatch instead of
 * joining them.
 */
export async function reapStuckSessions(): Promise<number> {
  const settled = await deliveryObservations();
  const r = await db.query(
    `UPDATE claw_sessions s
        SET agent_status = 'idle',
            agent_gate_message_id = NULL,
            updated_at = NOW()
      WHERE s.agent_status = 'running'
        AND s.deleted_at IS NULL
        AND s.updated_at < NOW() - ($1::int * INTERVAL '1 second')
        AND NOT EXISTS (
          SELECT 1 FROM claw_session_events e
           WHERE e.session_id = s.session_id
             AND e.created_at > NOW() - ($1::int * INTERVAL '1 second')
        )
        AND NOT EXISTS (
          SELECT 1 FROM claw_tasks t
           WHERE t.session_id = s.session_id
             AND t.origin = 'chat'
             AND t.status IN ('queued','preparing','running','cancelling')
             AND (
               t.status = 'queued'
               OR t.lease_expires_at > NOW()
               OR NOT COALESCE((
                 ${noDeliveryInFlightSql("false", deliverySettledSql("$2", "$3"))}
               ), false)
             )
        )
      RETURNING session_id`,
    [SESSION_STUCK_TIMEOUT_SEC, settled.wholeStream, settled.ackFloor],
  );
  if (!r.rowCount) return 0;
  const ids = r.rows.map((row) => (row as { session_id: string }).session_id);
  logger.warn(
    {
      released: r.rowCount,
      timeoutSec: SESSION_STUCK_TIMEOUT_SEC,
      ids,
      orphanedPending: await countPendingBySession(ids),
    },
    "sweeper.released_stuck_sessions",
  );
  return r.rowCount;
}

/**
 * Reconcile DagHandleMap: drop entries for terminal DAG roots.
 *
 * `lease` is the leadership this scan is running under, and the loop below
 * checks it because this is the one sweep whose action is irreversible: it
 * decides the DAG behind a handle is over and destroys the sandbox. The lock
 * that makes that decision safe is a session-scoped advisory lock on a
 * connection this function never touches -- every statement here goes through
 * `db.query` on the main pool -- so when that connection drops, Postgres
 * releases the lock immediately and nothing in this traversal notices. Measured:
 * a second replica took the same lock 200ms later while this loop ran on for
 * twenty-one more queries, which is two replicas both concluding "the DAG behind
 * this handle is over" about the same handle, and the second one deciding it
 * against a world the first has already changed.
 *
 * At the top of the iteration and not anywhere finer, because that is the only
 * boundary where stopping is coherent: mid-`stopAllHandlesForDag` there is a
 * teardown in flight that this function cannot take back.
 *
 * Stopping bounds the exposure and does not repair it. The handles torn down
 * before the drop stay torn down, and the count returned is of those. The
 * caller is told the pass was not exclusive by `withLeaderLock`, which throws
 * `LeadershipLostError` rather than letting this return read as a clean sweep.
 *
 * Optional because this is also called directly, by tests and by anything that
 * wants one pass without leadership; with no lease there is no boundary to
 * check and the loop runs to the end as it always did.
 *
 * `dropped` counts DAGs reached, which is not a count of sandboxes released --
 * `stopAllHandlesForDag` reports that separately, and this is the one teardown
 * path with no caller to report it to. So the sweeps it could not establish a
 * release for are counted and logged here, because an operator watching for a
 * leak has nowhere else to look: the per-handle warnings say which stop failed,
 * but only this says how much of a tick's reconciliation did not land.
 */
export async function reapOrphanHandles(lease?: LeaderLease): Promise<number> {
  const all = await handleRegistry.listAll();
  let dropped = 0;
  let unreleased = 0;
  let deferred = 0;
  // How much of the traversal happened, which is not how much of it did
  // anything. `dropped` counts teardowns and most handles are torn down by
  // nobody, so `all.length - dropped` answers "how many handles are alive"
  // rather than "how much of this pass was abandoned" -- a hundred handles
  // walked down to the last ten reported a hundred still to go. The number the
  // line exists to carry is how much work was handed to the next leader, so it
  // has to come off a counter the loop advances every iteration.
  let examined = 0;
  // One answer per session per tick. Several DAG roots of one session reach
  // this loop -- that is the shape the guard below is about -- and the question
  // "what is this session's live work holding" has the same answer for all of
  // them. Not held across ticks: the next tick asks again, which is what makes
  // "defer" a coherent answer here at all.
  const holdingsBySession = new Map<string, SessionHoldings>();
  for (const [dagRoot, handles] of all) {
    const lost = lease?.lost();
    if (lost) {
      // The handle this iteration had not yet judged is one of the remaining
      // ones: the gate is read before anything looks at it, so it is left whole
      // for the next leader along with everything behind it.
      logger.error(
        { dagRoot, examined, dropped, unreleased, deferred,
          remaining: all.length - examined, err: lost.message },
        "sweeper.orphan_handles_stopped (the lock connection dropped, so this traversal "
        + "was no longer exclusive and the rest of it is left to the next leader)",
      );
      break;
    }
    examined++;
    // Keyed by `task_id` alone, which is the primary key. The old predicate
    // also demanded `dag_node_id = '__dag_root__'`, and that was not a
    // narrowing of the same row -- it was a different row for half the
    // handles here. Brain registers under `dag_root_task_id ?? task_id`
    // (ensure-hands.ts), so a standalone task owns a handle under its own
    // task id, and a standalone task's `dag_node_id` is NULL. Every one of
    // them therefore matched nothing, read as `missing`, and was reaped as an
    // orphan -- **while it was still running**, tearing the sandbox out from
    // under a live task. Nothing had ever executed that path, because the
    // handle map this walks was the wrong bucket until this branch fixed it.
    const r = await db.query(
      `SELECT status, session_id FROM claw_tasks WHERE task_id = $1`,
      [dagRoot],
    );
    const owner = r.rows[0] as { status?: string; session_id?: string } | undefined;
    // A row that is absent is an orphan; a row that is present and not
    // terminal owns its sandbox, whatever shape of task it is.
    const status = owner?.status ?? "missing";
    if (status === "completed" || status === "failed" || status === "cancelled" || status === "missing") {
      // The registering task being terminal does not mean the sandbox is idle.
      // Brain keeps a finished task's pod warm as `hands.<session>` and the
      // next message in the same session reuses it (`tryReuseSessionSandbox`)
      // WITHOUT moving the DAG handle's ownership. So T1 completes, T2 picks up
      // the same workload, and this sweep -- reading only T1 -- stops the
      // sandbox T2 is running on. No race is needed: the two are sequential,
      // which is the normal shape of a session. Reuse now DOES register the
      // adopting DAG, but it adds that reference without removing the creating
      // task's, so this sweep still reaches a workload through a terminal owner
      // while a live DAG holds it too.
      //
      // **The question is which workload the live work holds, not whether the
      // session has any.** The session-wide form of it deferred a reap for a
      // task that could not possibly be using the sandbox in hand, and that is
      // not a harmless delay: T1 finishes on W1; T2 in the same session changes
      // the image, cannot reuse W1, and creates W2; T2 then sits `preparing`
      // waiting for the GPU W1 is still holding. Consecutive sweeps each saw a
      // live task and each skipped W1, Brain's keepalive kept it alive, and W1
      // was released only when T2 eventually timed out. A guard whose deferral
      // is what prevents the work that would end the deferral is not a
      // conservative guard, it is a deadlock.
      //
      // Asking per workload was not possible until this branch: every
      // registry-wide scan went through `scanPrefix`, which awaited `kv.get`
      // inside the `for await` over `kv.keys()`, stalling the ordered consumer
      // so it ended early and silently -- 21 live keys in the DAG_HANDLES
      // bucket, one row returned. A per-workload answer built on that would
      // have been a confident "nobody holds it" assembled from a list that was
      // mostly missing. With the drain fixed the same bucket returns all of it,
      // so who holds what can be asked and believed.
      //
      // `liveWorkHoldings` says which workloads the session's live tasks hold,
      // and the three ways it can fail to say -- a failed query, a registry
      // read that threw, a live task not yet given any workload -- all answer
      // `unknown`, which defers exactly as the old guard did. The trade this
      // guard was written to make is unchanged: it still never permits a stop
      // it cannot establish is safe, and a deferred reap is still preferred to
      // a pod pulled out from under a running task. What changed is that
      // "cannot establish" now means the answer was unavailable, rather than
      // meaning some unrelated task in the session was running.
      const sessionId = owner?.session_id
        ?? Object.values(handles).find((h) => h.session_id)?.session_id
        ?? "";
      // What this sweep would be stopping. Handles with no workload id are the
      // agent-sandbox (kubernetes) shape, which names a Router session instead
      // -- there is no workload to ask about, so a candidate made only of those
      // falls back to the session-wide question below rather than being reaped
      // on an answer about a set that is empty.
      const workloads = new Set(
        Object.values(handles).map((h) => h.workload_id ?? "").filter((w) => !!w),
      );
      const holdings = sessionId
        ? await liveWorkHoldings(sessionId, holdingsBySession)
        : { state: "idle" as const };
      if (holdings.state === "unknown") {
        logger.info(
          { dagRoot, sessionId, reason: holdings.reason },
          "sweeper.orphan_handles_live_work_unknown",
        );
        deferred++;
        continue;
      }
      if (holdings.state === "holding") {
        const held = [...workloads].filter((w) => holdings.workloads.has(w));
        if (workloads.size === 0 || held.length > 0) {
          logger.info(
            {
              dagRoot, sessionId, liveTasks: holdings.tasks,
              held: workloads.size === 0 ? "unnamed_workload" : held,
            },
            "sweeper.orphan_handles_session_live",
          );
          deferred++;
          continue;
        }
      }
      // A session with no live task can still be carrying live work.
      //
      // Background shells outlive the run that started them -- that is the
      // whole point of them. Ending a chat parks the sandbox and keeps them
      // running, and from that moment this sweep sees exactly the shape it was
      // written to reap: a terminal (or absent) DAG row, no live task in the
      // session, and a handle pointing at a workload. Stopping it kills the
      // user's background work, and the reproduction is not subtle -- at the
      // moment `/stop` was issued the running process count inside the sandbox
      // was still 1.
      //
      // Brain has a mechanism that means "do not stop this": it writes a
      // retention record, and `handleRegistry.retained` inside the teardown
      // refuses on one. But it writes that record when it RELEASES a container
      // whose DAG is finished with it -- not when a chat simply ends. This path
      // produces no retention record at all, so the gate that was supposed to
      // protect it never sees anything, and the liveness check above passes
      // because no *task* is running. Nothing else in the chain is looking at
      // the sandbox itself.
      //
      // So the session's entry is read. Brain's keepalive sweep probes idle
      // handles and publishes what it found onto `hands.<session>`, and that
      // verdict -- read under the freshness rules it was written with, which
      // live in `@claw/protocol` beside the writer rather than being restated
      // here -- is the evidence this sweep was missing.
      //
      // The session's entry, NOT the sandbox's, and the two stop being the same
      // thing the moment the session moves off the sandbox. `hands.<session>`
      // is one slot: a turn that changes the image cannot reuse W1, creates W2,
      // and W2's binding is written over W1's at that one key -- taking the
      // verdict that said "there are shells running in W1" with it. The reader
      // then answers `other_sandbox` about W1, which is true about the binding
      // it found and is not an answer about W1 at all, and this guard reads a
      // non-answer as nothing to defer for. Reproduced: T1 completes on W1 with
      // a shell still running, T2 binds W2, and this sweep stops W1 with the
      // shell alive inside it.
      //
      // That is not fixable from here, and the reason is worth writing down so
      // the next reader does not go looking for a read that would fix it. Once
      // the slot has moved there is no record left in this process's reach that
      // is ABOUT W1 -- and a sweep cannot manufacture one, because the
      // overwrite can happen in any gap between two ticks, so a verdict it
      // cached would be evidence only for the sessions it happened to be
      // watching at the right moment. Per-workload evidence has exactly one
      // durable home: a retention record, keyed by the container's own
      // generation rather than by session, which `handleRegistry.retained`
      // matches by workload id and which `stopSandboxByHandle` already refuses
      // on -- that whole chain is exercised over this very shape in
      // `orphan-sweep-displaced-sandbox.test.ts`. The missing half is the
      // write, and it belongs to the party that destroys the evidence at the
      // moment it destroys it: Brain retains a container it RELEASES
      // (`retainInsteadOfDestroying` in brain/src/sandbox/ensure-hands.ts) and
      // writes nothing on the path that merely abandons one for a replacement.
      //
      // The cost is one point read per DAG this sweep was about to act on, and
      // only for DAGs that got past every cheaper check above -- next to the
      // `retained` scan the stop itself already runs over the whole bucket per
      // handle, it is not a term worth trading a user's background work for.
      //
      // "Defer" is a coherent answer only because this is a periodic sweep: it
      // runs again in TASK_SWEEPER_TICK_MS and will reap the moment the sandbox
      // reports idle. It would not be coherent on the cancel path, where there
      // is no next time and deferring means never stopping, which is why the
      // guard is here and not inside `stopAllHandlesForDag`.
      // A terminal the owner has open holds the sandbox, and so does one that is
      // unreadable. The claim lapses on its own, so this defers rather than
      // keeps: the next tick after the expiry reaps it like any other orphan.
      // A run whose turn ended is still uploading its workspace from this sandbox
      // until its save is over: its row is closed, but stopping the sandbox now
      // loses every file not yet uploaded (sessions/save-hold.ts).
      if (sessionId && await workspaceSaveHoldsSession(sessionId)) {
        logger.info({ dagRoot, sessionId }, "sweeper.orphan_handles_workspace_save");
        deferred++;
        continue;
      }
      if (sessionId) {
        const termHold = await handleRegistry.terminalHold(sessionId);
        if (termHold.state !== "none") {
          logger.info(
            { dagRoot, sessionId, hold: termHold.state },
            "sweeper.orphan_handles_terminal_hold",
          );
          deferred++;
          continue;
        }
      }
      const bg = sessionId
        ? await handleRegistry.backgroundWork(sessionId, [...workloads])
        : { state: "clear" as const, reason: "no_workload" as const };
      // The second half of "does live work hold THIS workload", and the half
      // the handle registry cannot answer on its own.
      //
      // `hands.<session>` is the one slot a session reuses from: a live task
      // that has never touched this workload can still be a moment away from
      // adopting whatever that slot names, and adoption registers its handle
      // only afterwards. So while the session has live work, a binding pointing
      // at one of these workloads keeps them, and that is also the backstop for
      // a registration this sweep read late or not at all. It costs nothing
      // extra: the workload match is already the first thing the background-work
      // reader does, so this is the read above classified rather than a second
      // one, and it is skipped entirely for a session with no live work -- which
      // is where the genuine orphan lives, and where the background-work guard
      // below, not this one, is what decides.
      if (holdings.state === "holding") {
        const names = bindingNamesOneOf(bg);
        if (names !== false) {
          logger.info(
            { dagRoot, sessionId, liveTasks: holdings.tasks, certain: names !== "unknown" },
            "sweeper.orphan_handles_session_binding_holds",
          );
          deferred++;
          continue;
        }
      }
      if (bg.state === "running") {
        // A work item's worker that waits for a person, or whose item is over,
        // does not keep its sandbox for background work past the release time
        // (WAITING_ITEM_SANDBOX_RELEASE_SEC): it is stopped below like any orphan.
        const waiting = await waitingItemPastRelease(sessionId);
        if (!waiting) {
          logger.info(
            { dagRoot, sessionId, workloadId: bg.workloadId, running: bg.running, measuredAt: bg.at },
            "sweeper.orphan_handles_background_work",
          );
          deferred++;
          continue;
        }
        logger.info(
          {
            dagRoot, sessionId, workloadId: bg.workloadId, running: bg.running,
            itemId: waiting.itemId, boardState: waiting.boardState, quietSec: waiting.quietSec,
          },
          "sweeper.orphan_handles_waiting_item_released",
        );
      }
      // A finished turn leaves its sandbox parked for the session's next message
      // (Brain's SANDBOX_IDLE_REUSE_SECONDS). The DAG row being terminal and
      // nothing running inside is the normal state of such a sandbox, not
      // evidence that it is an orphan: reaping on it threw the sandbox away
      // 56-90 s after each turn and cold-started the next one. Deferred until
      // the window closes, and then reaped by the rules below like any other.
      if (bg.state === "reusable") {
        logger.info(
          {
            dagRoot, sessionId, workloadId: bg.workloadId,
            idleForMs: bg.idleForMs, remainingMs: bg.remainingMs,
          },
          "sweeper.orphan_handles_reuse_window",
        );
        deferred++;
        continue;
      }
      if (bg.state === "unreadable") {
        // An unreadable store is not a sandbox with nothing in it. Same
        // direction as every other unknown on this path: decline to act, and
        // say so where an operator can see it.
        logger.warn(
          { dagRoot, sessionId, reason: bg.reason },
          "sweeper.orphan_handles_background_unreadable",
        );
        deferred++;
        continue;
      }
      if (bg.state === "unparked") {
        // The entry names this workload and nobody has parked it. A chat turn
        // used to end in this order, and one with no save to wait for still does:
        // Brain's completion closes the run row, the save's hold is released, and
        // only then does Brain write the park -- measured 0.1 s after the hold,
        // which was the whole window in which this sweep read the entry, found no
        // idle period on it, and stopped a sandbox whose background shell was
        // still running. (A turn that saves now parks before it reports the save
        // over, which is what releases the hold.) An entry nobody has parked
        // is not one with nothing in it, so it waits for the park the way every
        // other unmeasured entry waits for its verdict: for a bounded time, from
        // the end of the run that is expected to write it.
        //
        // Bounded because the writer may not exist any more: a Brain that died
        // between closing its run and parking leaves this entry for good, and
        // an unbounded wait would be the leak this sweep exists to stop. A
        // session with no run that ever ended has no park to wait for, and an
        // end time that cannot be read is an unknown, which defers like every
        // other unknown here.
        const end = await sessionLastRunEndedAgo(sessionId);
        if (end.state === "unreadable") {
          logger.warn(
            { dagRoot, sessionId, workloadId: bg.workloadId, reason: end.reason },
            "sweeper.orphan_handles_unparked_unreadable",
          );
          deferred++;
          continue;
        }
        if (end.state === "ended") {
          if (end.agoMs < ORPHAN_BG_VERDICT_WAIT_MS) {
            // Its own line, as the `awaiting` one is: this repeats every tick
            // for the same handle while the park has not landed.
            logger.info(
              {
                dagRoot, sessionId, workloadId: bg.workloadId, endedAgoMs: end.agoMs,
                waitMs: ORPHAN_BG_VERDICT_WAIT_MS,
              },
              "sweeper.orphan_handles_unparked",
            );
            deferred++;
            continue;
          }
          logger.warn(
            {
              dagRoot, sessionId, workloadId: bg.workloadId, endedAgoMs: end.agoMs,
              waitMs: ORPHAN_BG_VERDICT_WAIT_MS,
            },
            "sweeper.orphan_handles_unparked_unresolved",
          );
        } else {
          logger.info(
            { dagRoot, sessionId, workloadId: bg.workloadId },
            "sweeper.orphan_handles_unparked_no_ended_run",
          );
        }
      }
      if (bg.state === "awaiting") {
        if (bg.sinceMs < ORPHAN_BG_VERDICT_WAIT_MS) {
          // Distinct from the `running` line on purpose. This one repeats every
          // tick for the same handle while nothing resolves it, and an operator
          // watching a workload that is never reclaimed needs to be able to
          // tell "held because work was measured" from "held because nothing
          // has measured it yet".
          logger.info(
            { dagRoot, sessionId, workloadId: bg.workloadId, sinceMs: bg.sinceMs },
            "sweeper.orphan_handles_background_unknown",
          );
          deferred++;
          continue;
        }
        if (bg.workSeenAt !== undefined) {
          // The bound below is for a fleet that never measures. This sandbox
          // WAS measured in this idle period and had live work; the verdict is
          // missing because the probe stopped getting answers (a NotReady node,
          // a network partition), and that is unknown, not empty. Kubernetes
          // does not delete a pod because its node stopped reporting. Keep it
          // and ask again next tick. This is not a new unbounded hold: a
          // sandbox that answers again gets a verdict this sweep acts on, Brain's
          // keepalive still expires a handle it finds gone or idle past its
          // reuse window, and the workload's own maximum lifetime still ends it.
          logger.warn(
            {
              dagRoot, sessionId, workloadId: bg.workloadId, sinceMs: bg.sinceMs,
              workSeenAt: bg.workSeenAt,
            },
            "sweeper.orphan_handles_background_unreachable",
          );
          deferred++;
          continue;
        }
        logger.warn(
          {
            dagRoot, sessionId, workloadId: bg.workloadId, sinceMs: bg.sinceMs,
            waitMs: ORPHAN_BG_VERDICT_WAIT_MS,
          },
          "sweeper.orphan_handles_background_unresolved",
        );
      }
      // The population this sweep cannot answer for, named so it can be counted.
      //
      // `other_sandbox` is the reader saying the binding it found names a
      // DIFFERENT workload, so about the one in hand it says nothing -- and
      // "nothing on record" is what the stop below then acts on. Every other
      // unknown on this path defers; this one must not, because a displaced
      // sandbox whose work really is finished is the orphan this sweep exists
      // to reap and deferring on it is both the leak and the deadlock that put
      // the narrowed guard above here in the first place. So the risk is
      // carried, and until a retention record is written wherever a session's
      // slot moves off a container that may still be running work, this line is
      // the only place in the fleet where it is visible.
      if (bg.state === "clear" && bg.reason === "other_sandbox") {
        logger.warn(
          { dagRoot, sessionId, stopping: [...workloads], bindingNames: bg.workloadId },
          "sweeper.orphan_handles_displaced_sandbox",
        );
      }
      // The owner's session id when known, the handles' own when the DAG row
      // is gone, and "" when neither names one.
      //
      // That fallback is not a stop that is skipped. `safeStopWorkload` does
      // NOT decline on a missing platform key -- it POSTs the stop with no
      // `Authorization` header, and SaFE answers 401 -- so "" means a request
      // that reaches the provider and cannot succeed. This comment used to
      // claim the opposite, and on the orphan path the difference was the
      // whole bug: the stop failed, the DAG row was gone so the failure had
      // nowhere to be recorded, and the mapping was destroyed anyway, leaving
      // a running workload that nothing in the system named.
      //
      // What makes passing "" acceptable is one level down, in
      // `stopSandboxByHandle`: a teardown that can neither issue the stop nor
      // record that it did not now KEEPS the handle mapping. So this sweep
      // finds the same workload again next tick instead of losing it, and
      // counts it in `unreleased` every one of those ticks -- which is where
      // an operator sees a session whose key never came back.
      if (await stopAllHandlesForDag(dagRoot, sessionId) === "unconfirmed") unreleased++;
      dropped++;
    }
  }
  if (unreleased > 0) {
    logger.warn({ dropped, unreleased }, "sweeper.orphan_handles_unreleased");
  }
  // Reported separately from `dropped`, which counts DAGs this sweep acted on.
  // A tick that acted on nothing because everything was deferred and a tick
  // that found nothing to do both return 0, and those are very different
  // states of the fleet.
  if (deferred > 0) {
    logger.info({ dropped, deferred }, "sweeper.orphan_handles_deferred");
  }
  return dropped;
}

/** Delete expired idempotency-cache rows so the table/index don't grow
 *  unbounded. Reads already filter on `expires_at > NOW()`, so these rows are
 *  dead — removing them changes no request behavior, only reclaims space. */
export async function reapExpiredIdempotency(): Promise<number> {
  const r = await db.query("DELETE FROM claw_idempotency_keys WHERE expires_at < NOW()");
  return r.rowCount ?? 0;
}

/**
 * Run one sweep so that a throw cannot take the rest of the tick with it.
 *
 * The tick is a serial chain. A statement timeout on a log-only count used
 * to skip every reaper scheduled after it. Leadership containment covered
 * two of the sites; the rest still shared one catch.
 */
async function runContained(event: string, work: () => Promise<unknown>): Promise<void> {
  try {
    await work();
  } catch (e) {
    logger.error({ err: (e as Error)?.message ?? e }, event);
  }
}

export async function sweeperTick(): Promise<void> {
  // Before every reaper: a finish-only run whose row already ended must get its task back, not be closed as worker_lost.
  await runContained("sweeper.app_finish_settle_failed", settleEndedFinishOnlyRuns);
  await runContained("sweeper.stale_tasks_failed", reapStaleTasks);
  // Run AFTER reapStaleTasks so children freshly marked as
  // `brain_timeout` show up to reapStuckDagRoots in the same tick.
  await runContained("sweeper.stuck_dag_roots_failed", reapStuckDagRoots);
  // Ahead of the wait-external and session scans, and after the deadline
  // backstop, so a run that is both past its budget and abandoned is closed
  // with the reason that explains it rather than the one that noticed second.
  await runContained("sweeper.requeued_doorbell_leases_failed", () => requeueLostDoorbellLeases());
  // Before reapLostLeases: an app run whose holder went away is handed to another Brain, not closed.
  await runContained("sweeper.lost_app_leases_failed", requeueLostAppLeases);
  await runContained("sweeper.lost_leases_failed", reapLostLeases);
  // After the reapers that close a task: a run they closed mid-finish is handed back here.
  // First one closed before its holder reached `finishing`, so the requeue below takes it in this tick.
  await runContained("sweeper.abandoned_app_runs_failed", finishAbandonedAppRuns);
  await runContained("sweeper.app_finish_exhausted_failed", giveUpExhaustedAppFinishes);
  await runContained("sweeper.unfinished_app_runs_failed", requeueUnfinishedAppRuns);
  // After reapLostLeases, so an accepted row whose worker died is closed as
  // worker_lost by its own reaper rather than reclassified as one that never
  // executed. Each contained independently: a throw from one must not cost the
  // later passes or the tick's final idempotency-key prune.
  // Before the queue and session reapers, so a dispatch whose outcome was never
  // decided is settled by the path that owns it rather than aged out by one
  // that does not know what it was.
  await runContained("sweeper.dispatch_reconcile_failed", reconcileAmbiguousDispatches);
  // Before the orphan drain: a save whose finish no replica released it for is released and drained here.
  await runContained("sweeper.finished_workspace_saves_failed", () => releaseFinishedWorkspaceSaves(drainOldestPendingMessage));
  await runContained("sweeper.orphaned_pending_drain_failed", drainOrphanedPendingMessages);
  // After the orphan drain, which is where a message that keeps failing is
  // quarantined: a notice its quarantine could not publish is retried here, and
  // the gauges then read the queue as the drains above left it.
  await runContained("sweeper.quarantine_notices_failed", retryQuarantineNotices);
  await runContained("sweeper.quarantine_prune_failed", pruneQuarantinedMessages);
  await runContained("sweeper.pending_queue_observe_failed", observePendingQueue);
  // After the orphan drain, so a queued report is already on its way; before the session reapers, which close runs this reads.
  await runContained("sweeper.assistant_failed", sweepAssistant);
  await runContained("sweeper.orphaned_fat_runs_failed", reapOrphanedFatRuns);
  await runContained("sweeper.finalize_compensations_failed", finalizeDispatchCompensations);
  await runContained("sweeper.audit_compensations_failed", auditRefusedCompensations);
  await runContained("sweeper.expired_queue_failed", reapExpiredQueuedRuns);
  // After the requeue pass: a row inside its deadline belongs to that pass,
  // and only what it declines is this one's.
  await runContained("sweeper.expired_doorbell_failed", reapExpiredDoorbellRuns);
  await runContained("sweeper.wait_external_failed", reapWaitExternal);
  await runContained("sweeper.stuck_sessions_failed", reapStuckSessions);
  // Retry platform reads deferred by a per-sweep cap or a transient failure,
  // even when this tick found no newly stale rows. Before this lived after
  // reapStaleTasks' early return, so a quiet next tick left the backlog forever.
  // Run before orphan cleanup can destroy the last workload detail available.
  await runContained("sweeper.platform_backfill_drain_failed", drainPendingPlatformFacts);
  // The one scan here whose action is not idempotent: it reads a handle,
  // decides the DAG behind it is over, and destroys a sandbox. Two replicas
  // reaching that conclusion together destroy it twice, and the second one is
  // deciding against a world that no longer exists -- which is how a sandbox
  // Brain has just rebuilt gets torn down under it.
  //
  // Contained rather than left to a tick-wide catch, because this is the
  // only sweep that needs a connection from the lock pool and it sits in
  // the middle of the tick. An exhausted or unreachable lock pool would
  // otherwise take the whole remainder with it.
  await withLeaderLock(LEADER_LOCK_IDS.orphanHandles, "orphan_handles", reapOrphanHandles)
    .catch((e) => {
      logger.error({ err: (e as Error)?.message ?? e }, "sweeper.orphan_handles_failed");
    });
  // Finish the session deletions the request that asked for them could not.
  // A leader for the same reason as the sweep above -- it reads a row, decides
  // the deletion is unfinished, and then walks S3 and writes to KV -- and
  // contained for the same reason too: this is the one part of the tick that
  // reaches four stores, and none of the sweeps after it need any of them.
  await withLeaderLock(LEADER_LOCK_IDS.sessionCleanup, "session_cleanup", runCleanupSweep)
    .catch((e) => {
      logger.error({ err: (e as Error)?.message ?? e }, "sweeper.session_cleanup_failed");
    });
  // After every reaper that can close a row, so a run this tick just ended
  // lets go of its workspace in the same tick rather than the next one. Also
  // a read-decide-act scan, and needs no leader for it: releasing a reference
  // that is already released does nothing, so two replicas agreeing is free.
  await runContained("sweeper.release_finished_refs_failed", releaseRefsOfFinishedRuns);
  // Both after the run sweep, so a session whose last run just closed is
  // judged on the state it ends the tick in rather than on the one it started
  // it in. The first reclaims what a failed teardown left behind and is on by
  // default; the second starts the countdown on the files of sessions that
  // still exist and is a no-op unless WORKSPACE_IDLE_RELEASE_DAYS is set.
  await runContained("sweeper.release_deleted_refs_failed", releaseRefsOfDeletedSessions);
  await runContained("sweeper.release_idle_refs_failed", releaseRefsOfIdleSessions);
  // After every reaper that can close a row, so a run this tick ended has its
  // terminal instant pinned in the same tick rather than the next one.
  await runContained("sweeper.settle_run_time_failed", settleTerminalRuns);
  // Maintenance: prune expired idempotency rows last so a failure here can't
  // skip the task reapers above.
  await runContained("sweeper.idempotency_prune_failed", reapExpiredIdempotency);
}

export function startSweeper(): void {
  if (timer) return;
  stopped = false;
  const loop = async () => {
    if (stopped) return;
    try {
      await sweeperTick();
    } catch (e) {
      logger.error({ err: (e as Error)?.message ?? e }, "sweeper.tick_failed");
    }
    if (!stopped) timer = setTimeout(loop, TASK_SWEEPER_TICK_MS);
  };
  void loop();
  logger.info({ tickMs: TASK_SWEEPER_TICK_MS }, "sweeper.started");
  if (DOORBELL_DEAD_LEASE_GRACE_SEC > 0) {
    const takeover = async () => {
      if (stopped) return;
      await runContained("sweeper.requeued_dead_doorbell_leases_failed", () => requeueDeadDoorbellLeases());
      if (!stopped) takeoverTimer = setTimeout(takeover, DOORBELL_TAKEOVER_SWEEP_MS);
    };
    takeoverTimer = setTimeout(takeover, DOORBELL_TAKEOVER_SWEEP_MS);
    logger.info(
      { tickMs: DOORBELL_TAKEOVER_SWEEP_MS, graceSec: DOORBELL_DEAD_LEASE_GRACE_SEC },
      "sweeper.dead_lease_takeover_started",
    );
  }
}

export function stopSweeper(): void {
  stopped = true;
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  if (takeoverTimer) {
    clearTimeout(takeoverTimer);
    takeoverTimer = null;
  }
}

/** A database instant as an ISO string, or null when the row carried none. */
function instantOf(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" && !Number.isNaN(Date.parse(value))) return value;
  return null;
}

/** No claim ever completed, so no anchor instant exists in any domain. */
const slotlessRecord = (): AttemptRecord => ({
  attemptId: null,
  attemptGeneration: null,
  startedAtDb: null,
  renewed: false,
  recoveryLoss: { computable: false, lossMs: null },
});

/**
 * Close the record of an attempt whose worker went away.
 *
 * The anchor is the attempt's own start, from the record its allocation
 * opened. The row's `started_at` cannot serve: `takeClaim` COALESCEs it, so
 * after a redelivery it names the first attempt's start and would charge every
 * later attempt with its predecessors' whole lifetimes. `heartbeat_at` cannot
 * either, for an attempt that never renewed -- it is stamped in the same
 * UPDATE as `started_at`, so the difference is zero by construction.
 *
 * An attempt with no open record never reached the allocating write, and is
 * recorded as the class whose loss is explicitly not computable.
 */
async function recordDeadAttempt(row: {
  task_id: string;
  attempt_id: string | null;
  heartbeat_at: unknown;
  detected_at: unknown;
}): Promise<void> {
  // The detection instant has to be the database's: a loss measured from an
  // API-pod clock against a DB-written anchor is a cross-domain subtraction
  // with no offset behind it, which this accounting does not do.
  const detectedAtDb = instantOf(row.detected_at);
  if (!detectedAtDb) return;
  const attemptId = row.attempt_id;
  const heartbeatAtDb = instantOf(row.heartbeat_at) ?? undefined;
  await applyToLedger(row.task_id, { key: row.task_id, source: "task_id" }, (read) => {
    const banked = bankQueuedMs(read.entry, read.queuedTotalMs, read.readAtDb);
    const open = attemptId ? openAttemptRecord(banked, attemptId) : undefined;
    if (!open || !attemptId) return appendAttemptRecord(banked, slotlessRecord());
    const renewed = !!heartbeatAtDb && !!open.startedAtDb && heartbeatAtDb > open.startedAtDb;
    const observed = renewed ? noteAttemptRenewal(banked, attemptId, heartbeatAtDb!) : banked;
    return endAttemptRecord(observed, attemptId, detectedAtDb);
  }).catch((err) => {
    logger.warn({ taskId: row.task_id, err: (err as Error)?.message }, "sweeper.attempt_record_failed");
    return null;
  });
}

/** A row dispatched but never claimed: no attempt id, no generation, no anchor. */
async function recordSlotlessAttempt(taskId: string): Promise<void> {
  await applyToLedger(taskId, { key: taskId, source: "task_id" }, (read) =>
    appendAttemptRecord(
      bankQueuedMs(read.entry, read.queuedTotalMs, read.readAtDb), slotlessRecord()),
  ).catch((err) => {
    logger.warn({ taskId, err: (err as Error)?.message }, "sweeper.attempt_record_failed");
    return null;
  });
}
