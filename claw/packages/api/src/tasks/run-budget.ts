// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * How long a run is allowed to burn compute.
 *
 * `BRAIN_TASK_TIMEOUT_SEC` used to answer two questions at once: "how long may
 * this run take" and "is the worker running it still alive". Those want time
 * scales three orders of magnitude apart, so one number was necessarily wrong
 * both ways -- six hours kills a healthy ten-hour job, and waits six hours to
 * notice a worker that died in seconds. Liveness belongs to the lease; this
 * module owns the other half.
 *
 * `deadline_at` means **the moment the run's active budget is exhausted**, and
 * that meaning is fixed from here on even though the implementation does not
 * yet honour all of it. Today the deadline is stamped when the run starts, so
 * queue time is already excluded. Time spent parked in `waiting_external`, or
 * blocked on a question to the user, is not excluded yet and still burns
 * budget. Closing that gap means pausing and resuming the clock, not
 * redefining the column -- which is the point of naming it a budget now rather
 * than after chat runs move onto this table and make an unpausable wall clock
 * actively wrong.
 */

import { envInt } from "../config.js";

/** Which kind of run this is. Each gets its own default rather than sharing one constant. */
export type RunScope = "chat" | "dag_node";

/**
 * What produced a run, as recorded on the row.
 *
 * Distinct from {@link RunScope}, which is about how long the run may take:
 * `task` and `dag_node` are produced by different callers but want the same
 * budget, whereas the difference that matters to a sweeper deciding what it is
 * allowed to reap is exactly the one between a conversation and everything
 * else.
 */
export type RunOrigin = "chat" | "task" | "dag_node" | "a2a";

/**
 * A duration in seconds that must be positive to mean anything.
 *
 * No longer used for budgets -- those take {@link envBudgetSec}, where zero is
 * the off switch. What is left here is the backstop grace and the queue
 * ceiling, and a zero in either is not a shorter interval but a broken one: a
 * grace of zero races the run it exists to defer to, and a queue ceiling of
 * zero fails a row the instant it is enqueued.
 */
function envSec(key: string, fallback: number): number {
  return envInt(key, fallback, { min: 1 });
}

/**
 * A budget, where zero is the off switch rather than an instant expiry.
 *
 * Separate from {@link envSec} because the two answer differently to the same
 * input. `min: 1` rejects a zero and falls back to the default, so setting a
 * budget to 0 used to be a silent no-op that left the ceiling in place -- the
 * operator reads the setting they wrote, the fleet keeps the one they replaced,
 * and the only trace is a line in the settings-problem log. An off switch that
 * does nothing is worse than no off switch, because it is believed.
 *
 * Zero reaches the SQL and is turned into a NULL `deadline_at` there, which is
 * a state every reader already handles: the reapers all test
 * `deadline_at IS NOT NULL` before acting, `peekNextQueued` and the claim
 * predicate both admit `deadline_at IS NULL`, the row's index is partial on the
 * same condition, and Brain arms no timer for a request that carries none. So
 * "no budget" is not a new case being introduced here; it is the case that has
 * always described a row nobody stamped.
 */
function envBudgetSec(key: string, fallback: number): number {
  return envInt(key, fallback, { min: 0 });
}

/** A budget of this many seconds means the scope has no deadline at all. */
export const RUN_BUDGET_OFF = 0;

/**
 * Defaults per scope.
 *
 * Split because the two shapes of run are produced by different callers and
 * recorded differently, not because one is inherently shorter. A chat turn is
 * usually seconds, but the agent workloads this fleet exists for -- an
 * inference-optimization skill that installs a toolchain, launches a server and
 * then watches it for hours -- arrive as chat turns too, and they are the runs
 * a budget actually decides the fate of.
 *
 * The chat scope defaults to 48 hours. A chat row carries a lease and
 * `reapStaleTasks` skips it by default, so nothing caps a live chat turn at the
 * global timeout and all 48 hours are reachable.
 *
 * `dag_node` defaults to 72 hours so multi-day jobs are expressible without
 * disabling the safety ceiling. Both defaults are deployment policy and can be
 * set to zero when an operator deliberately wants no deadline.
 *
 * Liveness is independent of these numbers. Current chat, standalone task, and
 * DAG dispatches all issue a short renewable lease. A healthy long run keeps
 * renewing it; a dead worker is closed by the lost-lease reaper. A row that
 * never receives its first renewal still reaches `BRAIN_TASK_TIMEOUT_SEC`, even
 * when its execution deadline is much later, because an unclaimed run has not
 * started spending that budget.
 *
 * `deadline_at` is also carried on the ExecuteRequest so Brain can stop a live
 * run gracefully and report `run_budget_exhausted` before the sweeper's grace
 * period expires.
 */
export const RUN_BUDGET_DEFAULT_SEC: Record<RunScope, number> = {
  chat: envBudgetSec("RUN_BUDGET_CHAT_SEC", 48 * 60 * 60),
  dag_node: envBudgetSec("RUN_BUDGET_DAG_NODE_SEC", 72 * 60 * 60),
};

/**
 * Grace the backstop waits past the deadline before stepping in.
 *
 * The run is expected to stop itself and report why; the sweeper only exists
 * for the case where it cannot, because the process holding it is gone. Without
 * a gap the two race, and the sweeper -- which knows nothing about what the run
 * had done so far -- usually wins.
 */
export const RUN_BUDGET_BACKSTOP_GRACE_SEC = envSec("RUN_BUDGET_BACKSTOP_GRACE_SEC", 5 * 60);

// The same number as the grace above and unrelated to it; never fold the two.
export { RUN_TIME_ACCOUNTING_SKEW_BOUND_SEC } from "@claw/protocol";

/**
 * How long a doorbell may sit at `queued` before the sweeper gives up.
 *
 * Separate from {@link RUN_BUDGET_DEFAULT_SEC}: that clock is execution
 * budget, stamped when a worker claims. This one is wait time, judged from
 * `queued_at`. Sharing `deadline_at` for both made a long queue steal the
 * turn's run time, or kill it before anyone claimed it.
 */
export const RUN_QUEUE_MAX_SEC = envSec("RUN_QUEUE_MAX_SEC", 2 * 60 * 60);

/**
 * How long a dispatch has to get from its row insert to its publish before
 * reconciliation may take the row from it.
 *
 * A horizon rather than a flag, because the marker is written before the
 * publish and every marked row would otherwise be eligible on the first tick
 * after the insert: a sweep would terminalize a healthy dispatch whose only
 * fault was outlasting a sweeper interval. Comfortably above admission, the
 * hard-limit recheck and the publish together, and above one sweeper tick.
 */
export const DISPATCH_RECONCILE_LEASE_SEC = envSec("DISPATCH_RECONCILE_LEASE_SEC", 300);

/**
 * SQL that stamps the deadline when a run starts.
 *
 * Computed in the database from the row itself so it cannot disagree with the
 * `started_at` written in the same statement, and wrapped in COALESCE so a
 * status re-entry or a redelivery does not silently hand the run a second
 * budget. This is the only implementation of the rule: keeping a second copy in
 * TypeScript meant the tests could agree with a version of it that never ran.
 *
 * The CASE prefers what the row says it is. The fallback -- a DAG root means a
 * graph node, anything else is a conversation -- is what rows written before
 * `origin` existed have to be read with, and it is wrong for a standalone task:
 * those have no DAG root and so were given the budget meant for a chat turn
 * rather than the one for a job of its own kind. That costs something now
 * rather than hypothetically: the defaults moved apart in this change, so such
 * a row takes the chat scope's 48h where its kind is configured for 24h, and
 * any deployment that tunes the two further apart widens the gap. Recorded
 * origin fixes it going forward without rewriting old rows.
 *
 * `budget_sec` is a run's own declaration ({@link declaredBudgetSec}); a run
 * that declares none takes its scope default.
 *
 * The outer `NULLIF(..., 0)` is the off switch, and it is outside rather than
 * inside on purpose: zero means the same thing wherever it is written, so a
 * scope default of 0 and a declared `budget_sec` of 0 both stamp no deadline
 * instead of one meaning "off" and the other "I did not say". A NULL here
 * makes the whole `NOW() + (... * INTERVAL '1 second')` NULL, so the stamp
 * leaves `deadline_at` as it found it -- which for a fresh row is unset, the
 * state every reader of this column already treats as "no budget".
 *
 * Parameters are the two scope defaults, in that order.
 */
const BUDGET_SECONDS_SQL = `NULLIF(
  COALESCE(
    (@META@->'derived'->>'budget_sec')::int,
    CASE
      WHEN @ORIGIN@ = 'chat' THEN $CHAT$
      WHEN @ORIGIN@ = 'a2a' THEN $CHAT$
      WHEN @ORIGIN@ IN ('task','dag_node') THEN $DAG$
      WHEN @DAGROOT@ IS NULL THEN $CHAT$
      ELSE $DAG$
    END
  ),
  0
)`;

/**
 * Restamp the sojourn marker, wrapping whatever else the writer puts on the
 * metadata column.
 *
 * A fragment rather than a column assignment because both requeue writers
 * already assign `metadata`, and one statement may assign a column once. Each
 * sojourn is measured separately, so three trips round the requeue loop are
 * three waits rather than one that keeps growing.
 *
 * The clock reset this used to sit beside is gone: `applyTaskStatusTransition`
 * stamps a fresh `queued_at` on every transition into `queued`, and banks the
 * segment just ended into `queued_ms_accrued` first -- which the standalone
 * reset did not, so a requeued row used to lose the wait it had already served.
 *
 * `clock_timestamp()` and not `NOW()`, which is the instant the *transaction*
 * began rather than the instant this statement runs. Both requeue writers can
 * be inside one: `releaseClaim` puts its run-time settlement and this
 * transition in a single transaction, and the settlement's statements run
 * first. Under `NOW()` the marker is backdated to before them, so the next exit
 * reports the settlement's own duration as time the row spent waiting on the
 * queue -- a wait that never happened, added to every requeued run, in exactly
 * the series the doorbell rollout's bounded-waits gate takes its p99 from
 * (`claw_api_run_queue_wait_seconds_bucket{outcome="claimed"}`). The size of
 * the error is the length of the transaction, so it grows exactly as the
 * transaction picks up more work, which is the direction this code moves in.
 *
 * It is also the clock every other queue stamp already keeps: `queued_at` is
 * written `clock_timestamp()` by `applyTaskStatusTransition`, by the requeue
 * arm of `releaseClaim` in the same `setSql` list as this fragment, by the
 * retry clone in `lifecycle.ts`, and by the column's own default. These two
 * mark one instant, and a sojourn measured against a marker its own row's
 * `queued_at` disagrees with is not measuring anything.
 */
export function requeueSojournSql(inner: string): string {
  return `jsonb_set(${inner}, '{queued_since}', to_jsonb(clock_timestamp()::text))`;
}

/** How many of these rows were leaving the queue, as opposed to execution. */
export function queuedExits(rows: unknown[]): number {
  return rows.filter((row) => (row as { prior_status?: string }).prior_status === "queued").length;
}

const DEADLINE_STAMP_SQL = `deadline_at = COALESCE(
  deadline_at,
  NOW() + (${BUDGET_SECONDS_SQL} * INTERVAL '1 second')
)`;

function bindBudgetSql(
  fragment: string,
  ids: { meta: string; origin: string; dagRoot: string },
  chatParam: number,
  dagParam: number,
): string {
  return fragment
    .replaceAll("@META@", ids.meta)
    .replaceAll("@ORIGIN@", ids.origin)
    .replaceAll("@DAGROOT@", ids.dagRoot)
    .replaceAll("$CHAT$", `$${chatParam}::int`)
    .replaceAll("$DAG$", `$${dagParam}::int`);
}

/**
 * Bind the UPDATE stamp to concrete positional parameters.
 *
 * `replaceAll`, because each placeholder appears more than once: the CASE has a
 * branch for what the row says it is and a branch for inferring it from the
 * shape of older rows. Replacing only the first left the rest as literal text
 * for the database to choke on.
 */
export function deadlineStampSql(chatParam: number, dagParam: number): string {
  return bindBudgetSql(
    DEADLINE_STAMP_SQL,
    { meta: "metadata", origin: "origin", dagRoot: "dag_root_task_id" },
    chatParam,
    dagParam,
  );
}

/**
 * The same budget, written for INSERT, where VALUES cannot name columns.
 *
 * Chat rows open at `preparing` and never pass through `transitionStatus`, so
 * the UPDATE stamp above never runs for them. Naming the INSERT parameters
 * here is how that path gets a deadline without a second copy of the CASE.
 */
export function deadlineAtInsertSql(args: {
  metadataParam: number;
  originParam: number;
  dagRootParam: number;
  chatParam: number;
  dagParam: number;
}): string {
  const seconds = bindBudgetSql(
    BUDGET_SECONDS_SQL,
    {
      meta: `$${args.metadataParam}::jsonb`,
      origin: `$${args.originParam}::text`,
      dagRoot: `$${args.dagRootParam}::text`,
    },
    args.chatParam,
    args.dagParam,
  );
  return `NOW() + (${seconds} * INTERVAL '1 second')`;
}

/**
 * The budget a run declares for itself, in place of its scope's default: a
 * code-change attempt's time limit (`code_change.spec.limits.max_runtime_sec`,
 * code-changes/routes.ts). Recorded on the row as `metadata.derived.budget_sec`.
 */
export function declaredBudgetSec(task: Record<string, unknown>): number | undefined {
  const change = task.code_change as { spec?: { limits?: { max_runtime_sec?: unknown } } } | undefined;
  const sec = change?.spec?.limits?.max_runtime_sec;
  return typeof sec === "number" && Number.isInteger(sec) && sec > 0 ? sec : undefined;
}
