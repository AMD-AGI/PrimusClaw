// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A row for the thing a chat turn is.
 *
 * A conversational run has, until now, had no persisted identity: no row, no
 * authoritative status, no deadline, no record of what it owns. Everything it
 * did was tracked by one column on the session -- `agent_status` -- which says
 * whether the session is busy and nothing about the run making it busy. A
 * surprising number of separate problems are that absence wearing different
 * hats. The sweeper cannot see a chat run that hung, because there is nothing
 * to see. The workspace collector cannot tell whose files these are, so it
 * infers ownership from paths and consequently dares not delete much. Nothing
 * can answer how many runs a tenant has in flight, or what happened during a
 * run that finished an hour ago.
 *
 * So chat turns start writing rows to the same table DAG nodes use. This is
 * the first half of that, and it mostly adds: concurrency is still gated by
 * `agent_status`, and the deadline backstop still leaves these rows alone (see
 * RUN_ROWS_SWEEPABLE), so there is room to compare the rows against the
 * sessions they shadow before anything depends on them being right.
 *
 * "Mostly", because the lease is not shadow. An expired lease is what tells the
 * sweeper a worker died, and the worker that later takes the delivery over
 * reads the row it closed and stands down -- so these rows are already load
 * bearing on the path this exists for, which is a run surviving the loss of the
 * pod running it.
 *
 * Every function here is best-effort and swallows its errors, reporting by
 * returning null. Callers that publish a turn must treat that null as a failed
 * dispatch -- a message with no row cannot be leased or reaped -- but the
 * refusal belongs there, not here. The systematic failure this leaves
 * uncovered -- the column not existing at all -- is caught at startup by the
 * schema guard instead.
 */
import { createHash, randomBytes } from "node:crypto";
import pino from "pino";
import { DOORBELL_SEMANTICS_VERSION, interruptSubject } from "@claw/protocol";
import type { RunLease } from "@claw/protocol";
import { CLAW_ASSISTANT_ENABLED, CLAW_ASSISTANT_FIRST_ACK_USERS, RUN_FAT_PREPARING_RECONCILE } from "../config.js";
import type { PoolClient } from "pg";
import { db, inTransaction, type Querier } from "../infra/db.js";
import { nc } from "../infra/nats.js";
import { metrics, type QueueEntryCause } from "../infra/metrics.js";
import { newTaskId } from "./ids.js";
import { applyTaskStatusTransition, insertTask } from "./db.js";
import type { RunOrigin } from "./run-budget.js";
import type { TaskStatus } from "./types.js";
import { recordRunUse, releaseRunUse, releaseRunUseStrict } from "../workspace/store.js";
import { publishEvent } from "../events/store.js";
import { withoutFilesNote } from "../assistant/files-note.js";
import { holdPluginReference } from "../marketplace/plugin-expiry.js";

const logger = pino({ name: "chat-run" });

/**
 * Injection seam for the wire effects a Stop has to make.
 *
 * `nc` is a live binding on a frozen module namespace, so a test can only
 * substitute the call through an object like this one.
 */
export const chatRunPorts = {
  publishSessionEvent: publishEvent,
  publishInterrupt: (subject: string): void => { nc.publish(subject); },
};

// Same default the DAG expander uses: the API talking to itself, which works
// out of the box in dev and should be set explicitly in production.
const INTERNAL_BACKEND_URL =
  process.env.INTERNAL_BACKEND_URL || `http://127.0.0.1:${process.env.API_PORT || "8200"}`;

/** How a chat run ended, in the vocabulary the row uses. */
export type ChatRunOutcome = "completed" | "failed" | "cancelled";

/**
 * The message id a queued turn is dispatched under.
 *
 * Derived from the queued row rather than the clock, because the drain that
 * sends it can run twice for one message: publishing is not the last thing the
 * completion handler does, and anything after it failing brings the handler
 * back on redelivery with the queued row still there. A fresh `claw-<now>` each
 * time made the replay a different turn to everything downstream, and nothing
 * downstream could tell.
 *
 * The row's id is the one thing about a queued message that does not change
 * between attempts, and it is gone as soon as the turn is really dispatched, so
 * it cannot collide with a later one. What recognises the replay is the stream:
 * the publish carries this id as its message id, and the duplicate window drops
 * the second copy before any worker sees it.
 *
 * That is the whole of the protection, and it has to be, because nothing
 * downstream would notice a second turn that got past it. The transcript is
 * written by turn index with no uniqueness on the message, so a turn that ran
 * twice is simply in the history twice -- read back to the user, and fed to the
 * model on every later turn.
 *
 * The run row is not deduplicated either: `claw_tasks` is keyed by its own id,
 * so a replay whose publish is dropped still opens one. It is left open, and
 * `closeChatRun` ends it along with the row the worker is really executing,
 * because it matches on this message id and closes every row that carries it.
 *
 * The reaper that closes a run whose worker died does not match that way. It
 * matches on an expired lease, and the spare row never had one -- nothing writes
 * `lease_expires_at` until a worker renews -- so it used to be left at
 * `preparing`, where it was enough to hold the conversation's gate shut until
 * the hourly session reaper. `closeUnclaimedDispatchSiblings` in the sweeper
 * closes it alongside the row it reaps, keyed on this id being the one thing the
 * two rows share.
 */
/**
 * Release this publisher's reconciliation claim. Returns false after takeover.
 *
 * Swallowed like everything else in this file, and here that is load bearing
 * rather than routine, because of where the caller stands when it asks: the
 * doorbell is already on the stream. A throw leaving this function unwinds into
 * the publish's own `catch`, which can only read it as a publish that failed --
 * it terminalizes the row, and the create's rollback then deletes the session
 * and the user's message out from under a turn that really was dispatched.
 * Nothing after a successful publish may answer a publish failure.
 *
 * `false` is the answer both call sites already know how to give: the marker is
 * not this call's to hand back, so the outcome is not this caller's to report
 * and `reconcileAmbiguousDispatches` settles the row -- exactly what happens to
 * a marker lost to a takeover, which is the case this return value was written
 * for. A marker left armed is the designed state for that, not a leak.
 */
export async function clearDispatchReconcile(
  taskId: string,
  token: string,
): Promise<boolean> {
  try {
    const r = await db.query(
      `UPDATE claw_tasks
          SET dispatch_reconcile_at = NULL, dispatch_reconcile_action = NULL,
              metadata = metadata - 'dispatch_reconcile_token'
        WHERE task_id = $1 AND dispatch_reconcile_at IS NOT NULL
          AND metadata->>'dispatch_reconcile_token' = $2`,
      [taskId, token],
    );
    return (r.rowCount ?? 0) > 0;
  } catch (err) {
    logger.warn({ err, taskId }, "chat_run.clear_dispatch_reconcile_failed");
    return false;
  }
}

/**
 * The doorbell publisher's release, which has to tell a worker's own report
 * apart from a takeover -- and `clearDispatchReconcile` no longer can.
 *
 * That statement answers false for "somebody else owns this row", and until
 * `RETIRE_DISPATCH_RECONCILE_SQL` landed in the close that was the only way it
 * could answer false: nothing but the reconciler's take cleared a marker under
 * a live publisher. It is not true any more. A doorbell worker is on the stream
 * before `publishDoorbell` returns, and the claim it takes carries the whole
 * spec, so it can claim, run, report and have the completion consumer close its
 * row inside the one DB round trip this publisher still owes -- and the close
 * retires the marker. The publisher then read its own turn's success as a
 * takeover and answered HTTP 503 `task dispatch outcome unknown` for a turn
 * that was published, executed and answered, with nothing left armed for any
 * reconciler to revisit. `resolvePoisonedTask` reaches the same close without
 * executing anything, so the race does not even need a fast turn.
 *
 * So the row has to carry which of the two happened, because the two parties
 * are in different processes and "the marker is gone" is by itself ambiguous.
 * `dispatch_reconcile_reported` is written by the close, in the statement that
 * terminalizes the row, and this reads it:
 *
 *   - token still ours                -> a normal release.
 *   - `dispatch_reconcile_reported`   -> a worker reported on this dispatch.
 *     Released: the question this marker was armed to ask is answered, and
 *     answered `yes`.
 *   - `dispatch_reconcile_deleted`    -> the reconciler took the marker in
 *     order to delete the session this create minted. Declined whatever else
 *     the row says, exactly as `releaseDispatchedFatReconcile` declines, so no
 *     200 ever names a session that is about to stop existing.
 *   - anything else, the bare NULL included -> declined.
 *
 * That last bullet is load bearing and is not the same as "nobody owns it". A
 * marker at NULL with no stamp is the reconciler's own completed resolution --
 * `clearReconcileMarker` after an `idle_existing_session` -- and reading it as
 * released is how the publisher would answer 200 `dispatched` over a row the
 * reconciler has already failed `dispatch_failed`. (The fat path does exactly
 * that today; it is a separate defect and is not fixed by widening this.) Only
 * a positive report reads as released here.
 *
 * Declining a live takeover is safe on this path in a way it is not on the fat
 * path, and that asymmetry is the reason this is a second statement rather than
 * a copy of `releaseDispatchedFatReconcile`: a `RunDoorbell` carries no spec, so
 * a doorbell turn cannot execute without `takeClaim`, and `takeClaim`
 * increments `claim_count` in the same statement that hands the spec over. The
 * reconciler reads that counter in the statement that takes the row, so it can
 * still tell an executed doorbell row from an unexecuted one and will not roll
 * a session back under a running turn. A fat row has no such proof, which is
 * why its release force-takes the marker instead.
 */
export async function releaseDispatchedDoorbellReconcile(
  taskId: string,
  token: string,
): Promise<boolean> {
  try {
    const r = await db.query(
      `UPDATE claw_tasks
          SET dispatch_reconcile_at = NULL, dispatch_reconcile_action = NULL,
              metadata = metadata - 'dispatch_reconcile_token'
        WHERE task_id = $1
          AND COALESCE((metadata->>'dispatch_reconcile_deleted')::boolean, false) = false
          AND (
               (dispatch_reconcile_at IS NOT NULL
                AND metadata->>'dispatch_reconcile_token' = $2)
            OR COALESCE((metadata->>'dispatch_reconcile_reported')::boolean, false)
          )`,
      [taskId, token],
    );
    return (r.rowCount ?? 0) > 0;
  } catch (err) {
    logger.warn({ err, taskId }, "chat_run.release_doorbell_reconcile_failed");
    return false;
  }
}

/**
 * Commit what is known about this row's publish, before the publish is made.
 *
 * `not_attempted` and `refused` are both proofs that no message for this row
 * can exist, and both outlive the process that observed them -- which is what
 * lets a compensation that failed be retried from row state alone. Only
 * `attempted` is ambiguous, and it must be durable *before* the call it
 * describes: a crash between writing it and publishing leaves a row that
 * correctly says a message may exist, while the reverse order leaves one that
 * lies about a message already on the stream.
 *
 * CASed on the state it replaces, so a receipt a holder disarmed in between is
 * not resurrected.
 *
 * @throws when the receipt is not durable -- the statement failed, or it matched
 *   no armed row. A publisher must let that throw stop it: a row still reading
 *   `not_attempted` while its message is on the stream is exactly what
 *   {@link NO_DELIVERY_IN_FLIGHT_SQL} destroys a live run on.
 */
export async function recordPublishState(
  taskId: string,
  publish: DispatchPublishState,
): Promise<void> {
  const r = await db.query(
    `UPDATE claw_tasks
        SET metadata = jsonb_set(
              metadata, '{dispatch_compensation,publish}', to_jsonb($2::text)
            )
      WHERE task_id = $1
        AND metadata->'dispatch_compensation'->>'version' = '1'
        AND metadata->'dispatch_compensation'->>'state' = 'armed'`,
    [taskId, publish],
  );
  if ((r.rowCount ?? 0) === 0) {
    throw new Error(`chat_run.publish_state_unrecorded: ${taskId} is not armed for ${publish}`);
  }
}

/**
 * The compensation's own receipt write, which may not replace the failure it
 * compensates.
 *
 * Unlike the pre-publish write this one cannot fail open: the state it leaves
 * behind on failure is `attempted`, the ambiguous value every guard already
 * treats as a possible delivery.
 */
export async function noteRefusedPublish(taskId: string): Promise<void> {
  try {
    await recordPublishState(taskId, "refused");
  } catch (err) {
    logger.warn({ err, taskId }, "chat_run.publish_state_write_failed");
  }
}

/**
 * Record which stream message carries this row's work.
 *
 * Without it an ambiguous publish can only be resolved against the whole
 * stream; with it the sweeper can ask whether this row's own message has been
 * settled. Best-effort: a row whose sequence never lands falls back to the
 * whole-stream observation rather than blocking.
 */
export async function recordDispatchSeq(taskId: string, seq: number): Promise<void> {
  if (!Number.isFinite(seq) || seq <= 0) return;
  try {
    await db.query(
      `UPDATE claw_tasks
          SET metadata = jsonb_set(metadata, '{dispatch_seq}', to_jsonb($2::bigint))
        WHERE task_id = $1`,
      [taskId, seq],
    );
  } catch (err) {
    logger.warn({ err, taskId, seq }, "chat_run.dispatch_seq_write_failed");
  }
}

/** The receipt a fat row is opened with, before any publish is attempted. */
export function armedReceipt(publish: DispatchPublishState): DispatchCompensationRecord {
  return { version: 1, state: "armed", publish };
}

/** What a receipt on the row turned out to be. Only `valid` may be acted on. */
export type CompensationParse =
  | { kind: "absent" }
  | { kind: "valid"; record: DispatchCompensationRecord }
  | { kind: "unsupported"; version: number }
  | { kind: "invalid" };

const PUBLISH_STATES = new Set<string>(["not_attempted", "attempted", "refused"]);

/**
 * The only reader of `metadata.dispatch_compensation`.
 *
 * Fails closed in both directions: an unsupported version means a newer
 * deployment owns this row's contract and no writer here may change it, while a
 * malformed value must never be read as holder evidence and must never make an
 * otherwise eligible open orphan permanent.
 */
export function parseDispatchCompensationRecord(
  metadata: Record<string, unknown> | null | undefined,
): CompensationParse {
  const raw = metadata?.dispatch_compensation;
  if (raw === undefined || raw === null) {
    // A row that says it is fat owes a receipt; its absence is a broken
    // invariant rather than a legacy row.
    return metadata?.dispatch === "fat" ? { kind: "invalid" } : { kind: "absent" };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) return { kind: "invalid" };
  const record = raw as Record<string, unknown>;
  const version = Number(record.version);
  if (!Number.isInteger(version)) return { kind: "invalid" };
  if (!SUPPORTED_COMPENSATION_VERSIONS.includes(version as 1)) {
    return { kind: "unsupported", version };
  }
  if (record.state === "armed") {
    return typeof record.publish === "string" && PUBLISH_STATES.has(record.publish)
      ? { kind: "valid", record: armedReceipt(record.publish as DispatchPublishState) }
      : { kind: "invalid" };
  }
  if (record.state !== "terminal" && record.state !== "complete") return { kind: "invalid" };
  if (!("failure_reason" in record) || !("error_message" in record)) return { kind: "invalid" };
  return {
    kind: "valid",
    record: {
      version: 1,
      state: record.state,
      failure_reason: (record.failure_reason ?? null) as string | null,
      error_message: (record.error_message ?? null) as string | null,
    },
  };
}

/**
 * The parser's SQL image, for the two states a writer may act on.
 *
 * Exported once and reused verbatim wherever a predicate needs it, so the
 * statement and {@link parseDispatchCompensationRecord} cannot drift about what
 * is actionable.
 */
export const ACTIONABLE_RECEIPT_SQL = `
metadata->'dispatch_compensation'->>'version' = '1'
AND (
     (
          metadata->'dispatch_compensation'->>'state' = 'armed'
          AND metadata->'dispatch_compensation'->>'publish'
              IN ('not_attempted','attempted','refused')
     )
     OR (
          metadata->'dispatch_compensation'->>'state' = 'terminal'
          AND jsonb_exists(metadata->'dispatch_compensation', 'failure_reason')
          AND jsonb_exists(metadata->'dispatch_compensation', 'error_message')
     )
)`.trim();

/** The one shape no pass may act on or even fetch: a contract written by a newer deployment. */
export const UNSUPPORTED_RECEIPT_SQL = `
metadata->'dispatch_compensation'->>'version' IS NOT NULL
AND metadata->'dispatch_compensation'->>'version' <> '1'`.trim();

/**
 * Whether this row's null holder columns are trustworthy evidence that no
 * delivery is in flight for it.
 *
 * One guard, written once and bound by every no-holder terminalizer of a fat
 * row. `$fleet` is the deployment's assertion that every Brain takes a durable
 * SQL holder before its execution gate; `$settled` is a per-row observation of
 * the durable; the publish state answers it from the row itself; and the last
 * arm is construction, a doorbell row's claim writing owner and expiry in the
 * statement that takes it. The fat set is written positively so an unknown
 * dispatch value stays outside the guard.
 */
export const NO_DELIVERY_IN_FLIGHT_SQL = `
$fleet::boolean
OR $settled::boolean
OR metadata->'dispatch_compensation'->>'publish' IN ('not_attempted','refused')
OR NOT (
     origin = 'chat'
     AND (metadata->>'dispatch' = 'fat' OR metadata->>'dispatch' IS NULL)
)`.trim();

/**
 * Whether the durable has settled this row's delivery.
 *
 * Two forms: the whole stream drained past everything published before the
 * read, or this row's own recorded sequence is at or below the ack floor. The
 * second is what lets one live delivery hold only its own row rather than
 * every row in the batch.
 */
export function deliverySettledSql(wholeStreamParam: string, ackFloorParam: string): string {
  return `(
  ${wholeStreamParam}::boolean
  OR (
       ${ackFloorParam}::bigint IS NOT NULL
       AND (metadata->>'dispatch_seq') IS NOT NULL
       AND (metadata->>'dispatch_seq')::bigint <= ${ackFloorParam}::bigint
  )
)`;
}

/** Bind {@link NO_DELIVERY_IN_FLIGHT_SQL}'s two evidence arms to statement parameters. */
export function noDeliveryInFlightSql(fleetParam: string, settledParam: string): string {
  return NO_DELIVERY_IN_FLIGHT_SQL
    .replace("$fleet", fleetParam)
    .replace("$settled", settledParam);
}

export function queuedMessageId(pendingRowId: number | string): string {
  return `claw-pending-${pendingRowId}`;
}

/**
 * Which delivery carries this run's work.
 *
 * Explicit rather than inferred from whether a spec happens to be present: the
 * marker decides which reapers may touch the row, and a fat row that silently
 * lost it becomes indistinguishable from a legacy one.
 */
export type ChatDispatchKind = "fat" | "doorbell";

/**
 * The durable receipt a fat dispatch leaves on its own row.
 *
 * The row columns stay authoritative for status, reason, message and
 * timestamps; this records only what a later process needs in order to retry a
 * compensation the process that owed it did not finish.
 */
export type DispatchCompensationRecord =
  | { version: 1; state: "armed"; publish: DispatchPublishState }
  | {
    version: 1;
    state: "terminal" | "complete";
    failure_reason: string | null;
    error_message: string | null;
  };

/**
 * Whether a message for this row can exist.
 *
 * `not_attempted` and `refused` are both proofs that none does, and both
 * outlive the process that observed them, which is what makes a failed
 * compensation retryable from row state alone. Only `attempted` is ambiguous.
 */
export type DispatchPublishState = "not_attempted" | "attempted" | "refused";

export const SUPPORTED_COMPENSATION_VERSIONS = [1] as const;

export interface OpenChatRunInput {
  sessionId: string;
  userId: string;
  /**
   * What produced this run. `"a2a"` opens the row idempotently against
   * `idx_tasks_a2a_execution`, so a repeated `(session_id, message_id)` pair
   * writes nothing and returns null.
   */
  origin?: RunOrigin;
  /** Written to the `sandbox_spec` column, which is what the sandbox count reads. */
  sandboxSpec?: unknown;
  /** Which delivery carries the work. Fat rows get the compensation receipt. */
  dispatch: ChatDispatchKind;
  /**
   * The row id this turn was already handed off under, when one is recorded.
   *
   * A queued drain that publishes and then fails to delete its queue row comes
   * back to find the same message; without a durable identity it opens a second
   * run, and once the first is terminal no active-state uniqueness index can
   * stop the second executing. Supplying the recorded id makes the retry finish
   * that handoff instead.
   */
  taskId?: string;
  /**
   * Why this row is entering the queue.
   *
   * `admission` is a run held back by a soft ceiling, and is the only entry
   * whose wait is a queue wait: a `direct` row's transit through `queued` is
   * dispatch latency, and measuring it as a sojourn would make a bounded-waits
   * gate pass however bad the queue was.
   */
  queueEntryCause?: QueueEntryCause;
  /**
   * What a dispatch that never reports its publish outcome leaves for the
   * sweeper to finish. Absent for a caller with nothing to undo.
   */
  reconcileAction?: "idle_existing_session" | "delete_created_session";
  /** The chat message id, which is how Brain refers to this run. */
  messageId: string;
  prompt: string;
  workspaceId?: string;
  /**
   * The workspace the caller has already bound this turn to, if it has.
   *
   * Passed in rather than resolved here so a turn is bound exactly once. The
   * caller has to know the id before it writes anything -- a turn that cannot be
   * bound is refused, and the refusal must leave nothing behind -- and resolving
   * it a second time here would let the reference and the writer claim land on a
   * different workspace than the one the gate was told about. Absent for callers
   * that still leave the lookup to this function.
   */
  filesWorkspaceId?: string;
  /**
   * Whether this run should be recorded as a user of the session's workspace.
   *
   * On by default, because a run that is about to execute has to hold a
   * reference for as long as it is writing those files. The caller that says no
   * is opening a row for a turn whose binding has just been established as
   * impossible: there is no workspace to reference, and asking for one here
   * would put a second round trip -- and a second `workspace.ensure_failed` --
   * against the database that has just refused the first.
   */
  recordWorkspaceUse?: boolean;
  pluginId?: number;
  sandboxImage?: string;
  /** The tools the run may use, written to the `tools_allowlist` column. */
  toolsAllowlist?: string[];
  /**
   * Secret-free execute spec written to `claw_tasks.input`. Present when the
   * doorbell path is on: claim hydrates the request from this rather than
   * from the JetStream payload.
   */
  spec?: Record<string, unknown>;
  /** Defaults to `preparing`, which is "the doorbell is going out now". */
  status?: "queued" | "preparing";
  /**
   * Whether to mint a lease token at insert. The doorbell path issues the
   * token at claim time instead, because nothing holds it between the two.
   */
  issueLease?: boolean;
  /**
   * The transaction the admission decision was made on. The insert must run on
   * it, or the lock holder's own row is invisible to the read that admitted it.
   */
  client?: PoolClient;
  /** The run's own budget in place of the chat default (`declaredBudgetSec`), recorded as `metadata.derived.budget_sec`. */
  budgetSec?: number;
}

/** What openChatRun hands back: the row's id, and how to keep it alive. */
export interface OpenChatRunResult {
  taskId: string;
  /** The deadline stamped on the row, when it opened at `preparing` with a budget. */
  deadlineAt?: string;
  /** Absent when no reconciliation marker was armed. */
  reconcileToken?: string;
  /** The workspace this run's files belong to, when one could be recorded. */
  workspaceId?: string;
  /**
   * Where the run renews its lease, and the token to do it with. Issued here
   * because this is where the row is created, and the token has to be a secret
   * the row can verify -- only its sha256 is stored.
   *
   * Absent when `issueLease` was false: the doorbell path mints the token at
   * claim time, and there is nothing to hand back at insert.
   */
  lease?: RunLease;
}

/**
 * Record that a chat turn is about to be dispatched.
 *
 * Written before the publish rather than after, so a process that dies between
 * the two leaves a record of a run that was attempted rather than no record at
 * all. Callers that go on to publish must treat a null return as a failed
 * dispatch: a message with no row has no lease and no deadline, and sits at
 * `running` until an operator notices. What closes a row that did open is
 * worth being exact about, because three different things can:
 *
 * - `closeChatRun`, from the `exec_complete` of a run that ended normally;
 * - `reapLostLeases`, once the lease this row hands the worker stops being
 *   renewed. Chat rows are not exempt from that one, and a worker that later
 *   takes the delivery over reads the terminal row and stands down;
 * - `teardownSession`, when the session the run belongs to is deleted.
 *
 * `reapStaleTasks`, the deadline backstop, is the one that still leaves these
 * rows alone unless `RUN_ROWS_SWEEPABLE` is set -- it is the only reaper that
 * publishes an interrupt, and an interrupt is keyed by session rather than by
 * run. With the flag on, the row is reachable through the never-claimed arm,
 * which matches on the `started_at` that `insertTask` stamps for a row opened
 * at `preparing`.
 *
 * The budget arm is the other half of that sentence, and it reaches the one
 * case the never-claimed arm cannot: a worker still heartbeating a stuck
 * engine, whose lease keeps `lease_expires_at` in the future. It matches on
 * `deadline_at`, so it applies exactly when `RUN_BUDGET_CHAT_SEC` is non-zero
 * -- 48 hours by default, `api.runBudgetChatSec` in the chart. Set that to zero
 * and no deadline is stamped, which leaves this case unreachable by either arm;
 * see the note on RUN_BUDGET_DEFAULT_SEC for what else a deadline buys.
 *
 * Opens directly at `preparing` because that is what the DAG dispatcher means by
 * it -- the execution message is going out now -- and there is no queue in front
 * of a chat turn to sit in.
 *
 * `message_id` goes in metadata rather than becoming the primary key: the id
 * is a millisecond timestamp, which is unique enough for a serialised
 * conversation and not unique enough to be a key.
 *
 * @returns the new row's id, or null if the row could not be written.
 */
export async function openChatRun(input: OpenChatRunInput): Promise<OpenChatRunResult | null> {
  const taskId = input.taskId ?? newTaskId();
  // Scoped to this run and to lease renewal alone. The chat path deliberately
  // does not get `callback_url`: those endpoints move rows between states, wake
  // the scheduler and open the backend tool surface, and these rows are still a
  // shadow record. A lease says only that a worker is alive, which is safe to
  // accept now.
  //
  // Withholding the address is not withholding the authorization, though, and
  // that is where the scope actually lives: all four internal task routes verify
  // against the hash written below, and their URLs differ from the lease one by a
  // path segment. `internalTaskAuth` accepts a row's token for the acting routes
  // only when the row has the `callback_url` that named them, which is what makes
  // the absence here a limit rather than a convention.
  const issueLease = input.issueLease !== false;
  const leaseToken = issueLease ? randomBytes(32).toString("hex") : null;
  const reconcileToken = input.reconcileAction ? randomBytes(16).toString("hex") : undefined;
  const status = input.status ?? "preparing";
  try {
    // In a caller's transaction the row's plugin reference is written under a
    // hold, like every other reference, so the expiry sweep cannot race it. The
    // turn's tools were resolved before this (sessions/dispatch.ts), so a plugin
    // gone by now changes nothing the turn runs with.
    if (input.client && input.pluginId !== undefined && input.pluginId !== null) {
      await holdPluginReference(input.client, input.pluginId);
    }
    const row = await insertTask({
      task_id: taskId,
      session_id: input.sessionId,
      origin: input.origin ?? "chat",
      sandbox_spec: input.sandboxSpec,
      onConflictDoNothing: input.origin === "a2a",
      dispatch_reconcile_action: input.reconcileAction ?? null,
      workspace_id: input.workspaceId ?? null,
      plugin_id: input.pluginId ?? null,
      name: withoutFilesNote(input.prompt).slice(0, 64) || "chat",
      prompt: input.prompt,
      input: input.spec,
      tools_allowlist: input.toolsAllowlist,
      status,
      internal_token_hash: leaseToken
        ? createHash("sha256").update(leaseToken).digest("hex")
        : null,
      metadata: {
        message_id: input.messageId,
        user_id: input.userId,
        ...(input.budgetSec ? { derived: { budget_sec: input.budgetSec } } : {}),
        ...(input.sandboxImage ? { sandbox_image: input.sandboxImage } : {}),
        dispatch: input.dispatch,
        ...(reconcileToken ? { dispatch_reconcile_token: reconcileToken } : {}),
        ...(status === "queued" && input.queueEntryCause === "admission"
          ? { queued_since: new Date().toISOString() }
          : {}),
        // One spread writes both, so every doorbell row carries the version it
        // requires. The spec goes to the separate `input` column, where no
        // predicate here or in the reapers can see it.
        ...(input.dispatch === "doorbell"
          ? { doorbell_semantics: DOORBELL_SEMANTICS_VERSION }
          : { dispatch_compensation: armedReceipt("not_attempted") }),
      },
    }, input.client);
    // Only for the idempotent open: the pair already has its execution, and
    // recording a workspace use for a row that was not written would leak a
    // reference nothing releases.
    if (!row) return null;
    if (status === "queued") metrics.onQueueEntered(input.queueEntryCause ?? "direct");
    // A router turn that has said nothing a few seconds from now is told on it by the server (`assistant/lookup-ack.ts`). Imported when
    // first needed: the assistant's modules import this one.
    if (CLAW_ASSISTANT_ENABLED && CLAW_ASSISTANT_FIRST_ACK_USERS && (input.origin ?? "chat") === "chat") {
      void import("../assistant/lookup-ack.js")
        .then((ack) => ack.armFirstAck(input.sessionId, input.messageId, undefined, {}, input.userId))
        .catch((err) => logger.warn({ err, sessionId: input.sessionId }, "chat_run.first_ack_arm_failed"));
    }
    // On the insert's own transaction when there is one: a reference committed
    // beside a row that rolls back is one nothing can ever reclaim.
    const workspaceId = input.recordWorkspaceUse === false
      ? undefined
      : await recordRunUse(
        input.sessionId, input.userId, taskId, input.filesWorkspaceId,
        input.client
          ? ((text, params) => input.client!.query(text, params)) as Querier
          : undefined,
      );
    return {
      taskId,
      ...(row.deadline_at ? { deadlineAt: new Date(row.deadline_at).toISOString() } : {}),
      reconcileToken,
      workspaceId,
      ...(leaseToken ? {
        lease: {
          url: `${INTERNAL_BACKEND_URL}/v1/internal/tasks/${taskId}/lease`,
          token: leaseToken,
        },
      } : {}),
    };
  } catch (err) {
    // A caller that supplied a transaction has writes riding on this one: the
    // failed statement has already aborted it, so a null return would report a
    // duplicate while its `COMMIT` silently discarded the session this row
    // names.
    if (input.client) throw err;
    logger.warn(
      { err, sessionId: input.sessionId, messageId: input.messageId },
      "chat_run.open_failed",
    );
    return null;
  }
}

/**
 * Move the session's open chat run to `running`.
 *
 * Identified by session rather than by run id because the event that triggers
 * this -- Brain reporting that it has a sandbox and is starting -- is a
 * session event and carries no run identifier. That is sound while a session
 * runs one turn at a time, which is precisely what `agent_status` guarantees
 * and what this table is not yet allowed to change.
 */
export async function markChatRunRunning(sessionId: string): Promise<void> {
  try {
    await applyTaskStatusTransition("running", {
      where: "session_id = $1 AND origin = 'chat' AND status = 'preparing'",
      params: [sessionId],
    });
  } catch (err) {
    logger.warn({ err, sessionId }, "chat_run.mark_running_failed");
  }
}

/**
 * Stop the A2A run of a session whose worker starts although the run was cancelled. The interrupt of the cancel found no
 * worker then, and an A2A run has no lease to learn it from.
 */
export async function stopCancelledA2ARun(sessionId: string): Promise<void> {
  try {
    const cancelled = await db.query(
      "SELECT 1 FROM claw_tasks WHERE session_id = $1 AND origin = 'a2a' AND status = 'cancelling' LIMIT 1", [sessionId],
    );
    if (cancelled.rowCount) chatRunPorts.publishInterrupt(interruptSubject(sessionId));
  } catch (err) {
    logger.warn({ err, sessionId }, "a2a_run.stop_cancelled_failed");
  }
}

/**
 * Close the chat run a completion event belongs to.
 *
 * Prefers the run whose recorded `message_id` matches. Events from a Brain
 * that predates this carry none; falling back to every open chat row on the
 * session would close a turn that is still running -- a session is not
 * actually one-turn-at-a-time across the queued-drain window or a forced
 * interrupt idle. The fallback therefore fires only when exactly one row is
 * open, which is the case the missing id was meant to cover.
 *
 * `error_message` is bounded here rather than trusted: it comes from a failure
 * path, and failure paths are where oversized strings come from.
 *
 * @returns the ids of the rows it closed, so a caller releasing resources acts
 *   only on rows this statement actually settled.
 */
export interface CloseChatRunTarget {
  /** The row the reporter says it held. Absent from a Brain older than this contract. */
  taskId?: string;
  /** The generation that reporter was issued. Absent when its acceptance returned none. */
  runClaim?: number;
  /**
   * What happened, for a person, when `failureReason` is a code (a run whose
   * sandbox the platform could not provide). Stored as `error_message`, which is
   * otherwise the reason itself.
   */
  failureMessage?: string;
}

interface ClosedRow {
  task_id: string;
  prior_status: string;
  queued_since: string | null;
}

/**
 * Retire the dispatch reconcile marker, in the statement that terminalizes the
 * row a worker just reported on.
 *
 * This is the answer to a question three earlier signals got wrong, and it is
 * worth writing down why, because each of them looked sufficient at the time.
 * The marker is armed by `insertTask` before the publish and is supposed to be
 * handed back by the publisher once the publish is decided; when the publisher
 * never gets to say -- a lost token, a `held` catch arm, a 503 `publish_unknown`
 * whose request is gone -- `resolveAmbiguousDispatch` runs the stored cleanup at
 * the horizon, and for a create that cleanup deletes the session. So the
 * reconciler has to decide "did this dispatch ever reach anyone", and it kept
 * being handed a proxy:
 *
 *   - `claim_count > 0`: written by `takeClaim` (doorbell only) and by
 *     `acquireFatLease`, which sits behind the `accept` flag. A Brain that
 *     predates that flag runs a whole fat turn at zero.
 *   - holder evidence -- `lease_owner`, `lease_expires_at`, `claim_count`: on a
 *     pre-`accept` Brain the only writer of those is the lease heartbeat, and
 *     `startLeaseHeartbeat` is un-awaited with its rejection swallowed. One
 *     failed POST plus a turn shorter than the heartbeat period and the row has
 *     no holder evidence at all, having executed and answered the user.
 *   - the publisher-side disarms: correct where they apply, but they are per
 *     branch, and the branch that matters most has no request left to patch.
 *
 * What they have in common is that every one of them is an artefact of HOW the
 * run was serviced, and each is absent on some legitimate path. The fact that
 * is not an artefact is this one: a worker reported an outcome for this row.
 * That report can only exist if the message reached a worker, which is exactly
 * and only what the marker was armed to ask. It is not recorded anywhere on the
 * row today -- it lives in the call site and is thrown away -- so record it, by
 * letting the act of completing retire the marker rather than by inferring from
 * a trace the lease machinery happened to leave.
 *
 * Deliberately not a new column. The fact needs no independent lifetime: the
 * only reader is the reconciler, the only question is "is this cleanup still
 * owed", and clearing the marker answers it in the vocabulary every existing
 * reader already speaks -- `releaseDispatchedFatReconcile` makes the identical
 * statement for a banked publish sequence, and `runCleanupAction`'s delete arm
 * already re-reads the marker precisely so a revocation can stop it. A column
 * would be a second encoding of the same fact and a migration on a hot table
 * besides; the write we already make is the record.
 *
 * Spliced into the transition's own SET list rather than issued after it, so
 * the record and the terminalization are one statement. That is what makes it
 * scoped: it fires for exactly the rows this close moved off an open status, so
 * a superseded or duplicate report -- which `closeNamedChatRun`'s generation
 * fence already refuses -- retires nothing, and a sweeper-synthesized
 * completion retires nothing either, because the sweeper terminalizes the row
 * first and the consumer's close then matches no row at all.
 *
 * It fires for `failed` and `cancelled` as well as `completed`, and that is a
 * decision rather than an oversight. `resolvePoisonedTask` reports `failed` for
 * a delivery whose JetStream budget ran out without the turn ever executing --
 * a worker reporting a non-execution. It still proves the message was
 * delivered, repeatedly, which is the whole of what this marker asks; and that
 * path emits a terminal event the user can see, which `recordCompletionTurns`
 * writes into the conversation as a real turn. Rolling the session back under
 * an answer the user has already been shown is the failure this whole sequence
 * is about. A session left behind is a leak -- and it should be said plainly
 * that nothing in this deployment collects it: `sweepSessionCleanups` and
 * `stuckCleanups` both select `cleanup_state = 'pending'`, which only
 * `commitSessionDeletion` ever writes, and `reapStuckSessions` only sets
 * `agent_status = 'idle'`. So the leak is an operator's job, not a sweeper's.
 * It is still the side to fail towards: a session deleted is a conversation
 * gone, with its content tombstoned and its workspace objects scheduled, and
 * nothing undoes that either. Where a worker has spoken at all, we keep it.
 *
 * `dispatch_reconcile_reported` is the same fact in a form another process can
 * read, and it is written here rather than in a second statement because a
 * second statement would reintroduce the window this one closes. Retiring the
 * marker tells the reconciler the cleanup is no longer owed; it tells the
 * *publisher* nothing, because a NULL marker is also what the reconciler's own
 * resolution leaves behind, and the doorbell publisher that finds its token
 * gone has to know which of the two it is looking at -- see
 * `releaseDispatchedDoorbellReconcile`, whose 503 for an executed turn is what
 * this stamp exists to stop. Scoping carries over unchanged: the stamp lands
 * only on rows this close moved, so a superseded or duplicate report stamps
 * nothing.
 *
 * The one thing this gives up: an `idle_existing_session` marker is retired too,
 * so a close whose gate release then fails leaves the session `running` until
 * `reapStuckSessions` notices instead of until the horizon. That backstop
 * already exists and is the designed owner of exactly that state.
 */
const RETIRE_DISPATCH_RECONCILE_SQL = `dispatch_reconcile_at = NULL,
        dispatch_reconcile_action = NULL,
        metadata = jsonb_set(
          COALESCE(metadata, '{}'::jsonb) - 'dispatch_reconcile_token',
          '{dispatch_reconcile_reported}', 'true'::jsonb
        )`;

/**
 * Record the same fact for a report that arrived with no row left to move.
 *
 * The close above records "a worker reported on this dispatch" as a side effect
 * of the transition it wins, which makes the record conditional on this report
 * being the one that terminalizes the row. Something else can have got there
 * first and taken that transition away while leaving the report exactly as
 * authoritative as it was: `reapOrphanedFatRuns` closes a holderless fat row on
 * delivery-settled evidence, and a `publish_unknown` row qualifies for that scan
 * through the whole-stream arm, which says nothing about whether this row's
 * message ever entered the stream. The row is then `failed` and outside
 * `CLOSEABLE_RUN_STATUSES`, so the worker's own close matches nothing, retires
 * nothing, and the armed `delete_created_session` marker survives to delete the
 * conversation the worker had just answered in. The close cannot cover that; a
 * reaped row has no transition left to give.
 *
 * So the caller asks the question the close cannot. The consumer already
 * computes `completionAdmissibility`, and its `settled` verdict is precisely
 * "this row exists, this reporter's generation is current, and the row is
 * already terminal" -- a report about this dispatch with no row left to move,
 * which is exactly this case. `missing` and `superseded` keep retiring nothing,
 * which is what stops a stale generation's report disarming a cleanup that is
 * still owed, and the caller excludes a sweeper-synthesised completion for the
 * same reason `is_placeholder` excludes its turn: the sweeper terminalized the
 * row itself and its announcement is not a worker.
 *
 * Fenced on the row being terminal rather than on which statement closed it,
 * and deliberately unfenced on the marker's *value*: `reconcileAmbiguousDispatches`
 * pushes `dispatch_reconcile_at` forward when it takes the row, so a retire
 * landing mid-pass must still match -- that match is what makes the delete
 * arm's own take find no marker and stand down. It is not the whole of that
 * protection and is not asked to be: the arm's take carries the report and
 * answer floors in its own WHERE, so the two do not depend on each other.
 */
export async function retireDispatchReconcileForReport(taskId: string): Promise<boolean> {
  const r = await db.query(
    `UPDATE claw_tasks
        SET ${RETIRE_DISPATCH_RECONCILE_SQL}
      WHERE task_id = $1
        AND dispatch_reconcile_at IS NOT NULL
        AND status IN ('completed','failed','cancelled')
      RETURNING task_id`,
    [taskId],
  );
  return (r.rowCount ?? 0) > 0;
}

export async function closeChatRun(
  sessionId: string,
  messageId: string | undefined,
  outcome: ChatRunOutcome,
  failureReason?: string,
  target: CloseChatRunTarget = {},
): Promise<string[]> {
  const reason = outcome === "completed" ? null : (failureReason ?? outcome);
  const message = outcome === "completed" ? null : (target.failureMessage || failureReason || "").slice(0, 2000) || null;
  try {
    const closed = target.taskId
      ? await closeNamedChatRun(sessionId, target, outcome, reason, message)
      : await closeUnnamedChatRun(sessionId, messageId, outcome, reason, message);
    if (!closed.length) {
      // Not an error on its own: a run swept, cancelled or already closed by a
      // duplicate event has nothing left to close. The one case that fires by
      // construction is an abandoned queued message, which closes its own row
      // and then publishes the event that ends the turn.
      const expected = failureReason === "workspace_bind_failed";
      logger[expected ? "debug" : "info"](
        { sessionId, messageId, taskId: target.taskId, outcome, failureReason },
        "chat_run.close_matched_nothing",
      );
      return [];
    }
    for (const row of closed) {
      if (row.prior_status === "queued") {
        metrics.observeQueueExit("chat", row.queued_since ?? null, "chat_closed");
      }
    }
    const closedIds = closed.map((row) => row.task_id);
    if (messageId) await closeDuplicateDispatchSiblings(sessionId, messageId, closedIds[0]);
    // The run is over, so it is no longer a reason to keep the files and no
    // longer the workspace's writer. A run that failed still counts as having
    // changed it: it may have written half of what it meant to.
    for (const taskId of closedIds) await releaseRunUse(taskId);
    return closedIds;
  } catch (err) {
    logger.warn({ err, sessionId, messageId, outcome }, "chat_run.close_failed");
    return [];
  }
}

/**
 * Close the exact row the reporter held, under the generation it was issued.
 *
 * A superseded report -- a stale generation, or an unfenced attempt whose row a
 * fenced successor now holds -- matches nothing, so it can neither close the row
 * nor release its workspace under the successor.
 */
async function closeNamedChatRun(
  sessionId: string,
  target: CloseChatRunTarget,
  outcome: ChatRunOutcome,
  reason: string | null,
  message: string | null,
): Promise<ClosedRow[]> {
  // Prior state first, under the row's lock and on the write's own connection:
  // the queue-exit metric is measured from what the row was, and a transition
  // answers with what it became. `db.query` takes a connection per call, so a
  // `FOR UPDATE` sent through it is released at the semicolon, and the read
  // then describes a queue the row may already have left. The close of a
  // doorbell row is not generation-fenced -- nothing but `acquireFatLease`
  // writes `lease_fenced`, and a doorbell completion carries no `run_claim` --
  // so a claim landing in that window does not stop this UPDATE from matching,
  // and the one queue entry is booked as two exits: the claim's, and this one
  // off a `queued` that is no longer true. The rollout gate compares those two
  // totals directly. Holding the row for the whole decision is what makes the
  // orderings exclusive instead: the claim finds a row already terminal, or
  // this read finds the `preparing` the claim left.
  //
  // One row, so this adds no session-before-task lock ordering of its own --
  // the same shape as `transitionCancellation`, for the same reason.
  return await inTransaction(async (query) => {
    const before = await query(
      `SELECT status AS prior_status, metadata->>'queued_since' AS queued_since
         FROM claw_tasks WHERE task_id = $1 FOR UPDATE`,
      [target.taskId],
    );
    const closed = await applyTaskStatusTransition(outcome, {
      extra: { failure_reason: reason, error_message: message },
      setSql: [RETIRE_DISPATCH_RECONCILE_SQL],
      where: `task_id = $1
          AND session_id = $2
          AND origin IN ('chat','a2a')
          AND status = ANY($3::text[])
          AND (
               COALESCE(claim_count, 0) = $4::int
            OR ($4::int IS NULL AND metadata->>'lease_fenced' IS DISTINCT FROM 'true')
          )`,
      params: [target.taskId, sessionId, CLOSEABLE_RUN_STATUSES, target.runClaim ?? null],
      query,
    });
    const prior = before.rows[0] as { prior_status?: string; queued_since?: string } | undefined;
    return closed.map((row) => ({ ...row, ...(prior ?? {}) })) as ClosedRow[];
  });
}

/**
 * Close the row a completion that names no task must have meant.
 *
 * Only ever a guess, so it refuses whenever the guess could be wrong: more than
 * one candidate, a row for this message that is already terminal -- the event's
 * own subject may be the closed one -- or a candidate whose holder is fenced,
 * because a fenced holder always names its task.
 */
async function closeUnnamedChatRun(
  sessionId: string,
  messageId: string | undefined,
  outcome: ChatRunOutcome,
  reason: string | null,
  message: string | null,
): Promise<ClosedRow[]> {
  // Prior state first, keyed by task: this close may match several rows and
  // each one's queue-exit metric is measured from what that row was.
  const before = await db.query(
    `SELECT task_id, status AS prior_status, metadata->>'queued_since' AS queued_since
       FROM claw_tasks WHERE session_id = $1 AND origin IN ('chat','a2a') FOR UPDATE`,
    [sessionId],
  );
  const priorById = new Map(
    (before.rows as Array<{ task_id: string; prior_status: string; queued_since: string | null }>)
      .map((row) => [row.task_id, row]),
  );
  const moved = await applyTaskStatusTransition(outcome, {
    extra: { failure_reason: reason, error_message: message },
    setSql: [RETIRE_DISPATCH_RECONCILE_SQL],
    where: `session_id = $1
        AND origin IN ('chat','a2a')
        AND metadata->>'lease_fenced' IS DISTINCT FROM 'true'
        AND (
          (
            status = ANY($2::text[])
            AND metadata->>'message_id' = $3
            AND NOT EXISTS (
              SELECT 1 FROM claw_tasks settled
               WHERE settled.session_id = $1
                 AND settled.origin IN ('chat','a2a')
                 AND settled.metadata->>'message_id' = $3
                 AND NOT (settled.status = ANY($2::text[]))
            )
          )
          OR (
            $3::text IS NULL
            AND status = ANY($4::text[])
            AND NOT EXISTS (
              SELECT 1 FROM claw_tasks other
               WHERE other.session_id = $1
                 AND other.origin IN ('chat','a2a')
                 AND other.status = ANY($2::text[])
                 AND other.task_id <> claw_tasks.task_id
            )
          )
        )`,
    params: [sessionId, CLOSEABLE_RUN_STATUSES, messageId ?? null, GUESSABLE_RUN_STATUSES],
  });
  const closed = moved.map((row) => ({
    ...row,
    prior_status: priorById.get(row.task_id)?.prior_status,
    queued_since: priorById.get(row.task_id)?.queued_since ?? null,
  })) as ClosedRow[];
  if (closed.length > 1) {
    logger.warn({ sessionId, messageId, closed: closed.map((row) => row.task_id) }, "chat_run.close_ambiguous");
  }
  return closed;
}

/**
 * A replayed dispatch's spare row, closed as the duplicate it is.
 *
 * Never given the reporting run's outcome: this row executed nothing. It closes
 * only with no holder evidence and only under the shared rollback guard, so a
 * second publish that outlived the stream's duplicate window is left to the
 * sweeper rather than terminalized under the Brain still holding it.
 */
async function closeDuplicateDispatchSiblings(
  sessionId: string,
  messageId: string,
  closedTaskId: string,
): Promise<void> {
  // Prior state first: only rows that were `queued` count as queue exits, and
  // a transition answers with what they became.
  const before = await db.query(
    `SELECT task_id,
            CASE WHEN status = 'queued' THEN metadata->>'queued_since' END AS queued_since,
            status AS prior_status
       FROM claw_tasks WHERE session_id = $1 FOR UPDATE`,
    [sessionId],
  );
  const priorById = new Map(
    (before.rows as Array<{ task_id: string; prior_status: string; queued_since: string | null }>)
      .map((row) => [row.task_id, row]),
  );
  await applyTaskStatusTransition("failed", {
    extra: {
      failure_reason: "duplicate_dispatch_row",
      error_message: "a sibling row for this turn carried the run",
    },
    setSql: [`metadata = jsonb_set(
              COALESCE(metadata, '{}'::jsonb), '{dispatch_compensation}',
              jsonb_build_object(
                'version', 1, 'state', 'terminal',
                'failure_reason', to_jsonb('duplicate_dispatch_row'::text),
                'error_message', to_jsonb('a sibling row for this turn carried the run'::text)
              )
            )`],
    where: `session_id = $1
        AND origin = 'chat'
        AND metadata->>'message_id' = $2
        AND task_id <> $3
        AND status = ANY($4::text[])
        AND lease_owner IS NULL
        AND lease_expires_at IS NULL
        AND COALESCE(claim_count, 0) = 0
        AND NOT (${UNSUPPORTED_RECEIPT_SQL})
        AND (${noDeliveryInFlightSql("$5", "$6")})`,
    params: [sessionId, messageId, closedTaskId, CLOSEABLE_RUN_STATUSES,
      RUN_FAT_PREPARING_RECONCILE, false],
  }).then((moved) => {
    const r = { rows: moved.map((row) => priorById.get(row.task_id)).filter(Boolean) };
    for (const row of r.rows as Array<{ prior_status: string; queued_since: string | null }>) {
      if (row.prior_status === "queued") {
        metrics.observeQueueExit("chat", row.queued_since ?? null, "duplicate_closed");
      }
    }
  }).catch((err) => {
    logger.warn({ err, sessionId, messageId }, "chat_run.duplicate_sibling_close_failed");
  });
}

/**
 * What a completion may close from.
 *
 * `queued` belongs here: a lease judged lost puts a row back on the queue while
 * its worker may still be finishing, and the completion that follows found
 * nothing to close -- the row stayed queued, kept its workspace reference and
 * its slice of the admission count, and hours later the queue reaper archived a
 * completed run as one that never started.
 */
const CLOSEABLE_RUN_STATUSES = ["queued", "preparing", "running", "cancelling"] as const;

/**
 * What an unnamed completion may guess at.
 *
 * `queued` is excluded: with no id the fallback closes a row on the grounds that
 * it is the only open one, and a queued row is the one state where that
 * inference is wrong -- it is a turn that has not run, and the event in hand
 * belongs to a turn whose row is already terminal. It still counts as another
 * open row, so its presence stops the fallback guessing at anything else.
 */
const GUESSABLE_RUN_STATUSES = ["preparing", "running", "cancelling"] as const;

/**
 * Close a run that was persisted but will never execute.
 *
 * The row is written before the publish, so a publish that fails leaves one
 * describing a run nobody will ever execute. A doorbell opens at `queued`; a
 * fat message opens at `preparing`. The caller is already rolling the session
 * back to idle; this rolls back the other half.
 *
 * `failureReason` is what an operator filters on, so the one caller that is not
 * a failed publish says so instead: a queued turn abandoned because its workspace
 * could never be bound is the same event the DAG dispatcher records as
 * `workspace_bind_failed`, and reading it as a dispatch failure sends whoever
 * finds it looking at NATS.
 */
/**
 * @returns what this call actually established, which is three answers and
 *   not two. `closed` means the row is failed and nothing will execute it.
 *   `held` means a worker has it and is running the turn, so the caller must
 *   not roll back -- refusing a live turn deletes the user's message and then
 *   answers it. `unknown` means the statement itself failed and neither of
 *   those was established.
 *
 *   `unknown` used to be folded into `held`, on the grounds that a row nobody
 *   closed would be picked up by `reapExpiredQueuedRuns`. That is true only on
 *   the doorbell path: it selects `status = 'queued'` and
 *   `metadata->>'dispatch' = 'doorbell'`, and a fat row is `preparing` with
 *   neither. Nothing reaps that row -- `reapLostLeases` wants a non-null
 *   `lease_expires_at` and `insertTask` never writes one, `reapStaleTasks`
 *   skips chat unless RUN_ROWS_SWEEPABLE -- so folding the two together left
 *   the row occupying an admission slot fleet-wide *and* skipped the rollback
 *   that would at least have freed the session.
 */
/**
 * Why the close matched nothing, which is not one answer but two.
 *
 * A row a worker holds does not match, and neither does a row that is already
 * terminal -- including the one this very function closed a moment ago.
 * Reading both as `held` is how a second compensation on the same row reports
 * that a turn is running: `handOffAssembledRun` throws after a successful
 * close, the outer dispatch catch compensates again on the task id its own
 * `failRun` wrapper just remembered, and this returns `held` for a row it had
 * already failed. The caller then skips the rollback and answers `dispatched`,
 * so the user's message stays in the conversation with nothing coming.
 *
 * A terminal row is `closed`: nothing will execute it, which is exactly what
 * the caller needs to know and exactly what a first successful close means.
 */
async function verdictForUnmatchedRow(
  taskId: string,
  statuses: readonly TaskStatus[],
): Promise<FailDispatchVerdict> {
  const r = await db.query(
    `SELECT status, lease_owner, lease_expires_at, claim_count, metadata
       FROM claw_tasks WHERE task_id = $1`,
    [taskId],
  );
  const row = r.rows[0] as {
    status?: string;
    lease_owner?: string | null;
    lease_expires_at?: unknown;
    claim_count?: unknown;
    metadata?: Record<string, unknown> | null;
  } | undefined;
  // Gone entirely: whatever closed it, nothing is going to run it.
  if (!row) return "closed";
  const held = hasHolderEvidence(row);
  // Cancellation leaves the holder's lease on the row it moves to
  // `cancelling`, so that combination is a live turn rather than debris.
  if (row.status === "cancelling" && held) {
    logger.info({ taskId }, "chat_run.fail_dispatch_skipped_held");
    return "held";
  }
  if (!statuses.includes(String(row.status) as TaskStatus)) {
    logger.info({ taskId, status: row.status }, "chat_run.fail_dispatch_already_terminal");
    return "closed";
  }
  if (held) {
    logger.info({ taskId }, "chat_run.fail_dispatch_skipped_held");
    return "held";
  }
  const parsed = parseDispatchCompensationRecord(row.metadata);
  if (parsed.kind === "unsupported") {
    logger.warn(
      { taskId, version: parsed.version },
      "sweeper.unsupported_dispatch_compensation",
    );
    return "unknown";
  }
  // Open, unheld, and yet the UPDATE matched nothing: something changed under
  // the statement. Nothing was established, so say so.
  logger.warn({ taskId, status: row.status }, "chat_run.fail_dispatch_unmatched");
  return "unknown";
}

/**
 * Whether any durable trace of a holder exists.
 *
 * Deliberately broader than "is a lease live": an expired or released holder
 * belongs to the lease and retry lifecycle, not to a pass that reclassifies a
 * run as one that never executed.
 *
 * Exported because it is the definition, not a local helper: `unheldOpenRowSql`
 * below binds exactly these three columns, `reapOrphanedFatRuns` and
 * `finalizeDispatchCompensations` scan on them, and
 * `resolveAmbiguousDispatch` decides a session's existence from them. Those
 * readers asking the same question in their own words is how the drift
 * recorded a few lines down happened once already, so there is one predicate
 * and every reader calls it.
 */
export function hasHolderEvidence(row: {
  lease_owner?: string | null;
  lease_expires_at?: unknown;
  claim_count?: unknown;
}): boolean {
  return Boolean(row.lease_owner)
    || row.lease_expires_at != null
    || Number(row.claim_count ?? 0) > 0;
}

/**
 * The states a settle is willing to close from.
 *
 * Shared with the statement rather than restated beside it: the two had
 * already drifted once -- the SQL closed from three states and the check that
 * reads the outcome recognised four -- which quietly turned a `cancelling` row
 * into "a worker is running this".
 */
export const OPEN_RUN_STATUSES = ["queued", "preparing", "running"] as const;

/**
 * What a pass acting on durable evidence may close from.
 *
 * `cancelling` is here and absent from {@link OPEN_RUN_STATUSES} because
 * certain non-delivery has to reach a row a Stop moved there a moment earlier:
 * that row is never held, its message is known not to exist, and nothing else
 * would reclaim it.
 */
export const SWEEPABLE_RUN_STATUSES = [...OPEN_RUN_STATUSES, "cancelling"] as const;

/** What a compensation established about the row it was asked to close. */
export type FailDispatchVerdict = "closed" | "held" | "unknown";

export interface FailDispatchOptions {
  /** Which open states this caller may close from. Defaults to the request path's. */
  statuses?: readonly TaskStatus[];
  /**
   * The exact receipt value the caller read, letting a malformed one be
   * replaced without blindly overwriting a value that changed since the read.
   */
  observedReceipt?: unknown;
  /** Whether the deployment asserts every Brain takes a holder before its gate. */
  fleetAsserted?: boolean;
  /** Whether this row's delivery has been observed settled on the durable. */
  deliverySettled?: boolean;
}

/**
 * The row a dispatch compensation is allowed to act on, whatever it then does.
 *
 * Bound identically by the terminalizing UPDATE and by {@link
 * discardChatRunDispatch}'s DELETE, so the two cannot drift into disagreeing
 * about which rows are safe to touch. Takes its placeholders because the two
 * statements carry different numbers of parameters of their own, and Postgres
 * refuses a bind that supplies one the statement does not reference.
 */
function unheldOpenRowSql(
  task: string, statuses: string, receipt: string, fleet: string, settled: string,
): string {
  return `task_id = ${task}
          AND origin = 'chat'
          AND status = ANY(${statuses}::text[])
          AND lease_owner IS NULL
          AND lease_expires_at IS NULL
          AND COALESCE(claim_count, 0) = 0
          AND (
               metadata->'dispatch_compensation'->>'version' = '1'
               OR metadata->'dispatch_compensation' IS NULL
               OR metadata->'dispatch_compensation' IS NOT DISTINCT FROM ${receipt}::jsonb
          )
          AND (${noDeliveryInFlightSql(fleet, settled)})`;
}

/**
 * The one terminalizing CAS, taking the states it may close from as a parameter
 * so that one predicate serves every caller.
 *
 * Status, owner, lease, claim count and receipt form one atomic decision: no
 * preliminary SELECT may authorize the write, because a row accepted between
 * the two would be closed underneath its holder. The guard is bound rather than
 * read from configuration here, because one caller is exempt by evidence -- a
 * publish that certainly failed knows no message exists.
 */
export async function failChatRunDispatch(
  taskId: string | null,
  reason: string,
  failureReason = "dispatch_failed",
  opts: FailDispatchOptions = {},
): Promise<FailDispatchVerdict> {
  // No row exists, so nothing can be holding anything and the caller may roll
  // its session back without guessing.
  if (!taskId) {
    logger.info({ reason, failureReason }, "chat_run.fail_dispatch_no_row");
    return "closed";
  }
  const statuses = opts.statuses ?? OPEN_RUN_STATUSES;
  const message = reason.slice(0, 2000);
  const observed = opts.observedReceipt === undefined ? null : JSON.stringify(opts.observedReceipt);
  try {
    // Only while no durable holder evidence exists: `peekNextQueued` matches
    // the row the instant `insertTask` commits, so claim-next can be running
    // the turn by the time the dispatch this compensates for fails. A holder
    // settles its own row.
    const before = await db.query(
      "SELECT status AS prior_status FROM claw_tasks WHERE task_id = $1 FOR UPDATE",
      [taskId],
    );
    // A conditional status: a row already told to cancel ends cancelled, and
    // everything else fails. The one writer takes the expression whole.
    const settled = await applyTaskStatusTransition(
      { sql: "CASE WHEN status = 'cancelling' THEN 'cancelled' ELSE 'failed' END", terminal: true },
      {
        setSql: [
          `failure_reason = ${SETTLED_REASON_SQL}`,
          "error_message = $3",
          `metadata = jsonb_set(
                COALESCE(metadata, '{}'::jsonb), '{dispatch_compensation}',
                jsonb_build_object(
                  'version', 1,
                  'state', 'terminal',
                  'failure_reason', ${SETTLED_REASON_SQL},
                  'error_message', $3::text
                )
              )`,
        ],
        where: unheldOpenRowSql("$1", "$4", "$5", "$6", "$7"),
        params: [
          taskId, failureReason, message, statuses, observed,
          opts.fleetAsserted ?? false, opts.deliverySettled ?? false,
        ],
      },
    );
    const priorStatus = (before.rows[0] as { prior_status?: string } | undefined)?.prior_status;
    const r = {
      rowCount: settled.length,
      rows: settled.map((row) => ({ ...row, prior_status: priorStatus })),
    };
    // Every statement after a non-match must be a SELECT: attaching a receipt,
    // releasing a workspace or altering a session here would act on a row this
    // call did not establish anything about.
    if (!r.rowCount) return await verdictForUnmatchedRow(taskId, statuses);
    if ((r.rows[0] as { prior_status?: string }).prior_status === "queued") {
      metrics.onQueueExited("dispatch_failed");
    }
    // Reached only when the row was still unheld, so nothing ever executed and
    // the workspace is exactly as the run found it.
    await releaseRunUse(taskId, false);
    return "closed";
  } catch (err) {
    // No catch-only metadata write is attempted: it would have the same
    // unavailable dependency as the statement that just failed. The INSERT-time
    // armed receipt is what the sweeper retries from.
    logger.warn({ err, taskId }, "chat_run.fail_dispatch_failed");
    return "unknown";
  }
}

/**
 * Erase a refused run's row instead of recording it as failed.
 *
 * A turn the fleet declined is not a fault the caller should find recorded --
 * criterion: a refused create leaves nothing behind. Shares {@link
 * unheldOpenRowSql} and the unmatched-row verdict with {@link
 * failChatRunDispatch}, differing only in the verb, so a row a worker already
 * holds is still left to its holder and still answers `"held"`.
 *
 * @returns `closed` when the row is gone, `held` when a worker has it, and
 *   `unknown` for a row still open and unheld that the DELETE did not match --
 *   which is a row `peekNextQueued` can still claim and run.
 */
export async function discardChatRunDispatch(
  taskId: string | null,
  opts: FailDispatchOptions = {},
): Promise<FailDispatchVerdict> {
  if (!taskId) {
    logger.info({}, "chat_run.discard_dispatch_no_row");
    return "closed";
  }
  const statuses = opts.statuses ?? OPEN_RUN_STATUSES;
  const observed = opts.observedReceipt === undefined ? null : JSON.stringify(opts.observedReceipt);
  try {
    // The DELETE destroys the only way back to this run's workspace reference:
    // there is no foreign key, and every reclaimer -- the
    // `releaseRefsOfFinishedRuns` join, the finalizer's owed-resource arm,
    // `releaseSessionRefs` -- finds a run reference by joining `claw_tasks`. A
    // release a round trip later is therefore not merely late here, the way it
    // is for `failChatRunDispatch`, whose terminal row is precisely what keeps
    // the sweeper able to finish the job: a crash in between leaves a live
    // reference and a writer claim naming a task that does not exist, and the
    // workspace is pinned for good. So the removal and the release commit
    // together or not at all, through the release that reports rather than the
    // one that swallows, because a release this pass cannot prove happened is
    // exactly that leak.
    const deleted = await inTransaction(async (q) => {
      const r = await q(
        `DELETE FROM claw_tasks
          WHERE ${unheldOpenRowSql("$1", "$2", "$3", "$4", "$5")}
          RETURNING task_id`,
        [
          taskId, statuses, observed,
          opts.fleetAsserted ?? false, opts.deliverySettled ?? false,
        ],
      );
      if (!r.rowCount) return false;
      // Only `failed` rolls back. `none_held` is a run opened with
      // `recordWorkspaceUse: false`, which legitimately holds nothing, and
      // `ambiguous` is a split that does not clear by itself -- refusing every
      // discard of that row forever would leave a refused turn open, unheld and
      // claimable, which is the one outcome this path may not produce. A
      // failed statement is the only one a retry can still settle.
      const release = await releaseRunUseStrict(taskId, false, q);
      if (release === "failed") {
        throw new Error(`workspace release failed for ${taskId}`);
      }
      return true;
    });
    // Outside the transaction: a row the DELETE did not match is read with no
    // connection held, since nothing about that read is part of the decision.
    if (!deleted) return await verdictForUnmatchedRow(taskId, statuses);
    return "closed";
  } catch (err) {
    logger.warn({ err, taskId }, "chat_run.discard_dispatch_failed");
    return "unknown";
  }
}

/**
 * The reason a settle records, which is not the caller's for a stopped turn.
 *
 * A user who pressed Stop is owed that answer rather than a dispatch failure,
 * and the row columns and the receipt must carry the same value.
 */
const SETTLED_REASON_SQL =
  "CASE WHEN status = 'cancelling' THEN 'cancelled_before_dispatch_confirmed' ELSE $2 END";

/**
 * Cancel doorbell rows that Stop can never reach over NATS.
 *
 * A queued turn has no worker listening on `interrupt.<sessionId>`. Preparing
 * without a holder is the same: dispatcher CAS or an unclaim in flight. A
 * leased preparing/running row is already in a Brain, so the NATS interrupt
 * still owns that half.
 *
 * All of which is true of a doorbell row and of nothing else, so the predicate
 * says so. The fat path opens at `preparing` and leaves `lease_owner` null
 * until the worker's first renewal -- the renewal endpoint is the only writer
 * of that column -- so for the whole of delivery, the workspace gate and the
 * lock wait, a live fat run is indistinguishable on status alone from a
 * doorbell nobody took. Cancelling one of those closes the row, releases the
 * workspace reference and idles the session while its JetStream message is
 * still on the stream and about to execute: the interrupt published beside
 * this call is core NATS, so if the worker has not subscribed yet it is simply
 * lost, and the run carries on with nothing recording it.
 */
export async function interruptUnstartedChatRuns(sessionId: string, onlyMessageId?: string): Promise<number> {
  let rows: Array<{
    task_id: string; message_id: string | null; user_id: string | null; prompt: string | null;
    prior_status: string; queued_since: string | null;
  }>;
  try {
    const before = await db.query(
      `SELECT task_id, status AS prior_status, metadata->>'queued_since' AS queued_since
         FROM claw_tasks WHERE session_id = $1 AND origin = 'chat' FOR UPDATE`,
      [sessionId],
    );
    const priorById = new Map(
      (before.rows as Array<{ task_id: string; prior_status: string; queued_since: string | null }>)
        .map((row) => [row.task_id, row]),
    );
    const cancelled = await applyTaskStatusTransition("cancelled", {
      extra: {
        failure_reason: "cancelled",
        error_message: "interrupted before a worker claimed the run",
      },
      where: `session_id = $1
          AND origin = 'chat'
          AND metadata->>'dispatch' = 'doorbell'
          AND (
            status = 'queued'
            OR (status = 'preparing' AND lease_owner IS NULL)
          )${onlyMessageId === undefined ? "" : "\n          AND metadata->>'message_id' = $2"}`,
      params: onlyMessageId === undefined ? [sessionId] : [sessionId, onlyMessageId],
    });
    rows = cancelled.map((row) => ({
      task_id: row.task_id,
      prompt: row.prompt ?? null,
      message_id: (row.metadata?.message_id as string | undefined) ?? null,
      user_id: (row.metadata?.user_id as string | undefined)
        ?? (row.input?.user_id as string | undefined) ?? null,
      prior_status: priorById.get(row.task_id)?.prior_status ?? "",
      queued_since: priorById.get(row.task_id)?.queued_since ?? null,
    })) as typeof rows;
    for (const row of rows) {
      if (row.prior_status === "queued") {
        metrics.observeQueueExit("chat", row.queued_since, "cancelled");
      }
    }
  } catch (err) {
    // Zero is "there was nothing to cancel", which is what a Stop reports
    // success on. A failed statement knows neither, so it must be the caller's
    // to answer.
    logger.warn({ err, sessionId }, "chat_run.interrupt_unstarted_failed");
    throw err;
  }
  if (!rows.length) return 0;
  for (const row of rows) {
    await releaseRunUse(row.task_id, false);
    await announceInterruptedUnstarted(sessionId, row);
  }
  // On behalf of the turns just interrupted, one at a time and each by name.
  // Passing the session alone would open whichever gate the session happened to
  // hold, including one a send took after these rows were read -- and that send
  // has a marker before it has a row, so occupancy cannot see it.
  for (const row of rows) {
    await releaseSessionGateIfUnoccupied(sessionId, row.message_id ?? null);
  }
  return rows.length;
}

/**
 * Hand the session back, if this was the last thing on it.
 *
 * Anything non-terminal left on this session keeps the gate shut, whether or
 * not it carries a lease. `lease_owner IS NOT NULL` used to stand in for "a
 * Brain has this", which is the same mistake as the queued predicate above: it
 * does not see a fat row that is executing but has not renewed yet, and idling
 * the session under one lets the next message dispatch on top of a live run.
 *
 * Shared with the release rather than restated there, because the two callers
 * are the two ways a stopped turn ends and they have to agree on what counts
 * as still occupying the session. A Stop that parks a held row at `cancelling`
 * deliberately leaves the gate shut -- the turn is winding down, not over --
 * and it is the release that closes the row afterwards, so without this call
 * the gate would wait out `reapStuckSessions` with every later message parked
 * behind it. Before such a row could be parked at all, this same case reopened
 * the session by running the turn a second time, which released the gate for
 * the wrong reason.
 */
export async function releaseSessionGateIfUnoccupied(
  sessionId: string,
  /**
   * The turn this release is on behalf of. Required to open the gate.
   *
   * Occupancy alone is not evidence that nobody owns the gate: a send commits
   * its marker *before* it inserts its run row, so between those two writes the
   * session has an owner and no rows. A Stop cleanup arriving in that window
   * found nothing occupying the session, opened the gate, and the turn that had
   * just taken it went on to dispatch under an open session -- letting the next
   * message dispatch alongside it. Fusing the check into the statement removed
   * a different race and not this one; the owner is what removes this one.
   */
  owner: string | null,
): Promise<void> {
  // The occupancy test and the release are one statement, which is the whole
  // of the fix here. Asking first and writing second left a window a Stop makes
  // ordinary: the read finds nothing left, the cancelled turn's completion
  // releases the gate and drains the next message, and then this write -- which
  // named no owner -- cleared the marker of the turn that had just started and
  // called the session idle underneath it. The next message then dispatched
  // alongside a live run.
  //
  // Not routed through applySessionGateTransition: this release is conditional
  // on something the three intents do not express -- that no turn occupies the
  // session at all, rather than that a particular one does. It is a fourth
  // shape, and putting it in the transition function would widen that
  // function's contract to fit one caller. The guard test names this function
  // instead of the file it lives in, so the exemption covers the statement it
  // is about and nothing else.
  await db.query(
    `UPDATE claw_sessions
        SET agent_status = 'idle', agent_gate_message_id = NULL, updated_at = NOW()
      WHERE session_id = $1 AND agent_status = 'running' AND deleted_at IS NULL
        -- Unowned, or owned by the turn this release is for. A NULL marker
        -- cannot be the competing send this scoping exists to protect: a send
        -- writes its name when it takes the gate, so the window being guarded
        -- always has a name in it. NULL is the older shape -- a session gated
        -- before the column existed -- and refusing to release that would hand
        -- it to reapStuckSessions an hour later for no gain.
        AND (agent_gate_message_id IS NULL OR agent_gate_message_id = $2
             OR ${gateNamesEndedTurnSql("$1", "agent_gate_message_id")})
        AND NOT EXISTS (
          SELECT 1 FROM claw_tasks t
           WHERE t.session_id = $1
             AND t.origin = 'chat'
             AND t.status IN ('queued','preparing','running','cancelling')
        )`,
    [sessionId, owner],
  );
}

/**
 * Everything a Stop must reach durably on this session.
 *
 * The doorbell half is unchanged. The fat half is what a Stop could not reach
 * at all: a fat row sits at `preparing` with null holder columns for the whole
 * of delivery, so `cancelTask`'s status-only guess moved it to `cancelling`
 * and nothing reaped it from there -- the stale-task reaper skips chat, the
 * lost-lease reaper wants a lease this row never had, and the request path's
 * own state list excludes `cancelling`. The row and its session gate wedged
 * for the life of the deployment.
 *
 * Holder evidence is read in the statement that writes the new status, and it
 * is *current* evidence rather than the durable kind the compensation passes
 * use: a Stop asks whether a worker holds this row now. A positive claim count
 * is deliberately absent from that question -- it records that somebody once
 * held the row, and a requeued row carries one while being held by nobody.
 */
export async function interruptSessionRuns(sessionId: string): Promise<number> {
  const cancelled = await interruptUnstartedChatRuns(sessionId);
  return cancelled + await cancelUnheldRuns(sessionId);
}

/**
 * Both halves of a Stop: the wire interrupt, then the durable cancellation.
 *
 * The wire half reaches only a worker already subscribed, so its failure alone
 * is survivable. The durable half is what makes a Stop stick, and a caller told
 * `ok` for one that threw would never retry it, so that failure is rethrown.
 *
 * @returns how many runs the durable half settled.
 */
export async function stopSessionRuns(sessionId: string): Promise<number> {
  try {
    chatRunPorts.publishInterrupt(interruptSubject(sessionId));
  } catch (err) {
    logger.warn({ err, sessionId }, "chat_run.interrupt_publish_failed");
  }
  return await interruptSessionRuns(sessionId);
}

/**
 * Stop the runs of ONE turn on a session, not the session's runs.
 *
 * For a caller that decided to stop a particular turn (the trigger time limit)
 * and must not take out a turn that started after it decided. The decision is
 * made against the turn's own rows: only rows carrying `messageId` are
 * cancelled, and the wire interrupt -- which can only be addressed to the whole
 * session -- is sent only when one of those rows was still live. A turn that has
 * already ended leaves nothing to match, so a user's next turn in the same
 * session is never touched.
 */
export async function stopTurnRuns(sessionId: string, messageId: string): Promise<number> {
  const queued = await interruptUnstartedChatRuns(sessionId, messageId);
  const live = (await db.query(
    `SELECT task_id FROM claw_tasks
      WHERE session_id = $1 AND origin = 'chat'
        AND metadata->>'message_id' = $2
        AND status IN ('preparing','running')`,
    [sessionId, messageId],
  )).rows as Array<{ task_id: string }>;
  let moved = 0;
  for (const row of live) if (await cancelUnheldRun(row.task_id)) moved += 1;
  if (moved > 0) {
    try {
      chatRunPorts.publishInterrupt(interruptSubject(sessionId));
    } catch (err) {
      logger.warn({ err, sessionId }, "chat_run.interrupt_publish_failed");
    }
  }
  return queued + moved;
}

/**
 * Settle the executing rows on this session, by whether a worker holds them.
 *
 * Held rows take the `cancelling` handshake and their existing reapers;
 * unheld ones are closed outright with the receipt saying so.
 *
 * Both dispatch shapes come through here. The fat half is what a Stop could
 * not reach at all. The doorbell half could not be reached either, for the
 * opposite reason: a claimed doorbell row is `preparing` or `running` with a
 * lease, so `interruptUnstartedChatRuns` -- which wants `queued`, or
 * `preparing` with no holder -- steps over it, and until this pass covered it
 * a Stop landing there wrote nothing at all. The wire interrupt was the whole
 * of the durable half, and it is dropped by every Brain with no abort
 * registered for the address yet: `claimDoorbell` returns once the API has
 * written the lease, and `activeAbort.set` happens two NATS KV round trips
 * later, so the row is already out of the queued pass's reach before anything
 * can honour a stop. That is narrow. The lock-contention arm is not: it
 * returns without registering an abort at all and naks, and the claimed
 * wrapper's nak sleeps the whole backoff -- five seconds doubling to five
 * minutes -- before unclaiming. For all of it the row read as unstoppable.
 *
 * Leaving the row at `preparing` is what made that silence destructive rather
 * than merely late. The unclaim returns it to `queued`, and `peekNextQueued`
 * has no cancellation term to consult -- there was nothing written for one to
 * read -- so the next replica claims it and runs the turn the user stopped.
 * `cancelling` is the state the rest of the system already reads as "the user
 * asked this to end": `CLAIMABLE` and `peekNextQueued` both exclude it, and so
 * does `ACQUIRABLE_STATUSES` on the lease endpoint, whose comment had been
 * describing this exact row for as long as nothing could put one there.
 */
async function cancelUnheldRuns(sessionId: string): Promise<number> {
  // The settled count, which is what a Stop reports: a row parked at
  // `cancelling` is not settled, its holder still has to confirm.
  return (await cancelUnheld("session_id = $1", sessionId)).terminal;
}

/**
 * The same terminalization for one named row, for the cancel that names a task
 * rather than a session.
 */
export async function cancelUnheldRun(taskId: string): Promise<boolean> {
  // Whether a cancellation was applied, which is a different question from
  // whether one settled. A held row is moved to `cancelling` and its holder
  // confirms later; answering `false` for it sent `cancelTask` on to
  // `transitionCancellation`, whose eligible statuses do not include
  // `cancelling` -- so the row this call had just cancelled matched nothing,
  // the route answered 404, and the interrupt that tells the worker was never
  // published. The cancellation stuck and the caller was told it had not.
  return (await cancelUnheld("task_id = $1", taskId)).moved > 0;
}

async function cancelUnheld(
  scope: string, scopeValue: string,
): Promise<{ moved: number; terminal: number }> {
  const held = `(
    lease_owner IS NOT NULL
    OR lease_expires_at IS NOT NULL
    OR (status IN ('preparing','running') AND NOT (${noDeliveryInFlightSql("$2", "$3")}))
  )`;
  try {
    const before = await db.query(
      // `scope` carries $1 alone; the transition below is what needs the rest.
      `SELECT task_id, status AS prior_status FROM claw_tasks
        WHERE ${scope} AND origin = 'chat' FOR UPDATE`,
      [scopeValue],
    );
    const priorById = new Map(
      (before.rows as Array<{ task_id: string; prior_status: string }>)
        .map((row) => [row.task_id, row.prior_status]),
    );
    // A held row is only told to cancel; an unheld one is closed outright, and
    // carries the receipt saying so. One conditional expression, through the
    // one writer, so the accrual rides along either way.
    const moved = await applyTaskStatusTransition(
      { sql: `CASE WHEN ${held} THEN 'cancelling' ELSE 'cancelled' END`, terminal: true },
      {
        setSql: [
          `failure_reason = CASE WHEN ${held} THEN failure_reason
                                    ELSE 'cancelled_before_dispatch_confirmed' END`,
          `error_message = CASE WHEN ${held} THEN error_message ELSE $4::text END`,
          `metadata = CASE
                WHEN ${held} THEN COALESCE(metadata, '{}'::jsonb)
                ELSE jsonb_set(
                  COALESCE(metadata, '{}'::jsonb), '{dispatch_compensation}',
                  jsonb_build_object(
                    'version', 1, 'state', 'terminal',
                    'failure_reason', to_jsonb('cancelled_before_dispatch_confirmed'::text),
                    'error_message', to_jsonb($4::text)
                  )
                )
              END`,
        ],
        // Every executing chat row, whichever way it was dispatched. The
        // dispatch test that used to stand here read as a scoping detail and
        // was the whole of the doorbell hole: a claimed doorbell is `preparing`
        // or `running` with a lease, so it is held, and the branch above moves
        // it to `cancelling` exactly as it does a held fat row. Nothing here
        // decides on the third arm of `held` for such a row -- a doorbell opens
        // at `queued` and only a claim can put it in these two statuses, and a
        // claim writes the lease -- so the delivery probe stays a fat question.
        where: `${scope}
          AND origin = 'chat'
          AND status IN ('preparing','running')`,
        params: [
          scopeValue, RUN_FAT_PREPARING_RECONCILE, false,
          "the user stopped this turn before any worker took a lease on it",
        ],
      },
    );
    const r = {
      rowCount: moved.length,
      rows: moved.map((row) => ({
        task_id: row.task_id,
        status: row.status,
        prior_status: priorById.get(row.task_id),
      })),
    };
    const rows = r.rows as Array<{ task_id: string; status: string; prior_status?: string }>;
    const terminal = rows.filter((row) => row.status === "cancelled");
    const leftQueue = rows.filter((row) => row.prior_status === "queued").length;
    if (leftQueue) metrics.onQueueExited("cancelled", leftQueue);
    // Only a terminal row lets go of its workspace reference; a parked one is
    // still a live turn and its holder is still writing.
    for (const row of terminal) await releaseRunUse(row.task_id, false);
    return { moved: rows.length, terminal: terminal.length };
  } catch (err) {
    logger.warn({ err, scope: scopeValue }, "chat_run.cancel_unheld_fat_failed");
    throw err;
  }
}

/**
 * Break a session gate that an interrupt did not manage to close.
 *
 * The last resort behind Stop: a turn whose `exec_complete` never arrives
 * leaves `agent_status` at `running` for good, and every later message parks
 * behind it. Called on a timer, so by the time it runs the interrupt has had
 * its chance and anything still here is stuck.
 *
 * Unless it is not. This was the one writer of the column with no idea what
 * the session still held, so thirty seconds after a stop it handed the
 * conversation back whether or not a Brain was mid-turn, and the next message
 * dispatched alongside the live run. A lease still in the future is the single
 * unambiguous sign of a holder -- a worker renews it continuously and nothing
 * else writes it -- so that, and only that, stays its hand. A lapsed lease, or
 * none at all, is exactly the stuck case this exists for.
 *
 * @returns whether the gate was actually released.
 */
export async function forceIdleAfterInterrupt(
  sessionId: string,
  gateOwner: string | null = null,
): Promise<boolean> {
  const r = await db.query(
    `UPDATE claw_sessions
        SET agent_status = 'idle', agent_gate_message_id = NULL, updated_at = NOW()
      WHERE session_id = $1
        AND agent_status = 'running'
        AND (NOT $2::boolean OR agent_gate_message_id = $3
             OR ${gateNamesEndedTurnSql("$1", "agent_gate_message_id")})
        AND NOT EXISTS (
          SELECT 1 FROM claw_tasks t
           WHERE t.session_id = $1
             AND t.origin = 'chat'
             AND t.status IN ('preparing','running','cancelling')
             AND (
               t.lease_expires_at > NOW()
               OR ($4::boolean AND ${UNSETTLED_FAT_DELIVERY_SQL})
             )
        )`,
    [sessionId, gateOwner !== null && gateOwnershipEnforced(), gateOwner, gateOwnershipEnforced()],
  );
  return (r.rowCount ?? 0) > 0;
}

/**
 * A fat or legacy-fat delivery this session may still be holding.
 *
 * An absent lease is not an absent holder here: a fat run has null holder
 * columns for the whole of delivery, the workspace gate and the lock wait, so
 * handing the gate back on that evidence dispatches a second turn on top of a
 * live one. The cost is a gate that stays shut until the row is terminal, which
 * is bounded by the reconciliation pass that only runs under the same
 * assertion.
 */
const UNSETTLED_FAT_DELIVERY_SQL = `(
  t.origin = 'chat'
  AND (t.metadata->>'dispatch' = 'fat' OR t.metadata->>'dispatch' IS NULL)
  AND t.status IN ('preparing','running','cancelling')
)`;

/**
 * Whether a reader may act on the gate-ownership marker.
 *
 * Writers set it unconditionally from the moment this ships, so the value is
 * accurate for every new replica. Reading it is what must wait: a replica that
 * predates the column takes the gate without naming its turn and releases it
 * without clearing the marker, so a value one turn wrote can survive under a
 * later turn an old replica owns. Until the fleet assertion holds, releases
 * behave exactly as they do today.
 */
export function gateOwnershipEnforced(): boolean {
  return RUN_FAT_PREPARING_RECONCILE;
}

/**
 * SQL: the gate names a turn that has already ended.
 *
 * Two runs can hold one session at once: a user message takes the idle gate
 * while a drain is still dispatching the parked one, and the drain's forced take
 * then names its own turn over it. Whichever ends first leaves the gate to the
 * other, so the marker can outlive its turn; the run still going is then the
 * holder in all but name, and its completion and its tools must be treated as
 * the holder's. A marker with no row at all is not an ended turn: the immediate
 * path takes the gate before it writes the row. Nor is one whose replay is open
 * beside the row that ended.
 */
export function gateNamesEndedTurnSql(sessionId: string, marker: string): string {
  const named = `FROM claw_tasks h WHERE h.session_id = ${sessionId} AND h.metadata->>'message_id' = ${marker}`;
  return `(EXISTS (SELECT 1 ${named} AND h.status IN ('completed','failed','cancelled'))
           AND NOT EXISTS (SELECT 1 ${named} AND h.status NOT IN ('completed','failed','cancelled')))`;
}

/**
 * SQL: the gate names an ended turn and nothing else occupies the session, so
 * nobody is left to release it. Unlike a release, a take must also see the
 * session empty: an ended marker over a run still going names that run's gate
 * in all but name, and taking it would dispatch a second turn beside it. The
 * actor's own row is not occupying -- a drain writes its row before it takes.
 */
function gateIsStaleSql(sessionId: string, marker: string, actor: string): string {
  return `(${gateNamesEndedTurnSql(sessionId, marker)}
           AND NOT EXISTS (SELECT 1 FROM claw_tasks o
                            WHERE o.session_id = ${sessionId}
                              AND o.status IN ('queued','preparing','running','cancelling')
                              AND o.metadata->>'message_id' IS DISTINCT FROM ${actor}))`;
}

/**
 * The one statement that may write `agent_gate_message_id`.
 *
 * The column is a mutex whose holder is named by a message id, and until this
 * function existed every writer maintained the invariant on its own. Three
 * consecutive review rounds found nine defects in that arrangement, all the
 * same shape and none of them local: a writer that took the gate correctly for
 * its own path took it over another path's holder, or released one it did not
 * hold, or put back a snapshot that had stopped being true. Each fix was right
 * where it was written and created the conditions for the next one, because the
 * property that was broken -- *every gated session has exactly one live thing
 * that will release it* -- is about all the writers at once and so could not be
 * enforced by any of them.
 *
 * It is enforced here. Three intents, each with its own precondition, all
 * decided inside one statement so there is no window between the check and the
 * write:
 *
 *  - `take`     name this turn as the holder. Refused when someone else holds
 *               the gate, unless `force` says the caller is the backstop.
 *  - `release`  hand the gate back. Scoped to `owner` so a late caller cannot
 *               open a gate a later turn has since taken.
 *  - `restore`  put a previous holder back, for a turn that undid itself.
 *               Refused when that holder has no run left, because a marker
 *               naming nothing is a gate no completion can ever open -- and
 *               then the status goes with it, since a gated status with no
 *               owner strands the session just as badly.
 *
 * `expectReleaser` is the half that is easy to forget: taking the gate is a
 * promise that something will hand it back, so a caller that cannot keep that
 * promise must not take it. Passed explicitly rather than inferred, because the
 * two callers that got this wrong both looked correct locally.
 *
 * @returns whether the transition was applied.
 */
export async function applySessionGateTransition(input: {
  sessionId: string;
  /** The turn acting. Names the holder for `take`, and scopes the others. */
  actor: string | null;
  intent: "take" | "release" | "restore";
  /** `take`/`restore`: the status to write. `release`: idle unless failed. */
  status: string;
  /** `release`/`restore`: only act while the gate names this. */
  owner?: string | null;
  /** `restore`: the holder to put back, if it still has a turn. */
  priorOwner?: string | null;
  /** `take`: a gate already held by somebody else may be taken anyway. */
  force?: boolean;
  /** `take`: whether a completion for `actor` is expected to release this. */
  expectReleaser?: boolean;
  /**
   * Non-gate columns to set in the same statement.
   *
   * Here rather than in a second UPDATE so a caller that writes session
   * metadata alongside the gate still writes both or neither: a window with
   * the metadata moved and the gate not taken is a state no reader expects.
   * Keys are column names and must not name a gate column or `updated_at`,
   * both of which every intent assigns itself -- Postgres refuses two
   * assignments to one column, so accepting them here would turn a caller's
   * mistake into a runtime error on a path that may only run during a rollback.
   *
   * Honoured by all three intents. It was `take`-only at first, which made
   * `restore` silently drop what its caller handed it: the A2A rollback passes
   * the snapshot's context id through here, and a restore that ignored it put
   * the gate back while leaving the failed send's context in place.
   */
  also?: Record<string, unknown>;
  /**
   * `restore`: the `updated_at` the snapshot carried.
   *
   * Restoring means putting the row back as it was, and the timestamp is part
   * of that: A2A reports it as the task's public status time, so stamping NOW()
   * on a rollback moves a task's clock for a send that did not happen.
   */
  restoredAt?: unknown;
  q?: { query: (text: string, params?: unknown[]) => Promise<{ rowCount: number | null }> };
}): Promise<boolean> {
  const q = input.q ?? db;
  const alsoCols = Object.keys(input.also ?? {});
  for (const c of alsoCols) {
    if (!/^[a-z_][a-z0-9_]*$/.test(c)
        || c === "status" || c === "agent_status" || c === "agent_gate_message_id" || c === "updated_at") {
      throw new Error(`applySessionGateTransition: unsafe extra column ${c}`);
    }
  }
  const alsoVals = alsoCols.map((c) => input.also![c]);
  /** Extra assignments, numbered after this intent's own parameters. */
  const extra = (base: number): string =>
    alsoCols.map((c, i) => `, ${c} = $${base + i + 1}`).join("");
  if (input.intent === "take") {
    // A promise nobody will keep is not a promise. The caller says whether a
    // completion is coming; without one the gate is simply not taken, and the
    // session stays open for whatever comes next.
    if (input.expectReleaser === false) return false;
    const r = await q.query(
      `UPDATE claw_sessions
          SET agent_status = $3, agent_gate_message_id = $2, updated_at = NOW(),
              -- A run starting on an archived session makes it active again, whichever
              -- entry point started it (native message, compat event, A2A, app run).
              status = CASE WHEN status = 'archived' THEN 'active' ELSE status END${extra(4)}
        WHERE session_id = $1 AND deleted_at IS NULL
          AND ($4::boolean
               OR agent_gate_message_id IS NULL
               OR agent_gate_message_id = $2
               ${input.force === true ? "" : `OR ${gateIsStaleSql("$1", "agent_gate_message_id", "$2")}`})`,
      [input.sessionId, input.actor, input.status, input.force === true, ...alsoVals],
    );
    return (r.rowCount ?? 0) > 0;
  }
  if (input.intent === "release") {
    const r = await q.query(
      `UPDATE claw_sessions
          SET agent_status = $2, agent_gate_message_id = NULL, updated_at = NOW()${extra(4)}
        WHERE session_id = $1 AND deleted_at IS NULL
          AND ($4::boolean OR agent_gate_message_id IS NOT DISTINCT FROM $3)`,
      [input.sessionId, input.status, input.owner ?? null, input.force === true, ...alsoVals],
    );
    return (r.rowCount ?? 0) > 0;
  }
  // restore. The gate goes back to whoever still owes this session a
  // completion -- which is what a holder *is*, and is not the same question as
  // either of the two this used to ask.
  //
  // It asked whether the previous holder's row existed. A row that has already
  // completed exists and owes nothing: its completion was spent trying to
  // release a gate a later send had taken, so reinstating that name leaves a
  // task submitted with nothing left to answer for it.
  //
  // And when the previous holder was gone it opened the gate, reading "the
  // predecessor is not here" as "the session is free". A third turn may have
  // started in between and be running still; opening the gate under it lets
  // the next message dispatch alongside it.
  //
  // So the owner is selected rather than assumed: the live turn on this
  // session, preferring the snapshot's own holder when that is still one of
  // them, and no owner at all when there are none. The status follows the same
  // answer, because a gated status with no owner strands a session exactly as
  // badly as a marker naming nothing.
  const r = await q.query(
    `WITH
     -- The session row first, and only then the candidate task.
     --
     -- Locking the task first was a deadlock: this rollback took the task and
     -- waited for the session, while a duplicate send on the same session
     -- already held the session from resolveSendTarget and then asked for
     -- that same task. Postgres aborted one of them with 40P01, and this path
     -- logs its failure rather than retrying -- so the rollback it was doing
     -- simply did not happen. Every other writer here starts from the session,
     -- so starting from the session is what makes the order consistent.
     --
     -- A CTE is enough here and is not enough in teardown, which is worth
     -- saying because the two look alike. This is one statement: the task scan
     -- cannot qualify a row without the session id, so either the session is
     -- locked first or no task is locked at all. Teardown locks its tasks in
     -- one statement and updates the session in a later one, so an empty task
     -- scan there skipped the CTE entirely -- Postgres reports LockRows as
     -- never executed -- and left the next statement free to lock a task
     -- holding nothing. Its lock is a statement of its own for that reason.
     gate AS (
       SELECT session_id FROM claw_sessions
        WHERE session_id = $1 AND deleted_at IS NULL
        FOR UPDATE
     ),
     live AS (
       SELECT t.metadata->>'message_id' AS owner
         FROM claw_tasks t
        WHERE t.session_id = (SELECT session_id FROM gate)
          AND t.status IN ('queued','preparing','running','cancelling')
          AND t.metadata->>'message_id' IS NOT NULL
        -- Deterministic, so two restores of the same state choose the same
        -- owner: created_at can tie, and task_id cannot.
        ORDER BY (t.metadata->>'message_id' IS NOT DISTINCT FROM $4) DESC,
                 t.created_at DESC, t.task_id DESC
        LIMIT 1
        -- Held to this statement's commit. Without the lock the row is read
        -- from a snapshot that can go stale while the session row's own lock is
        -- waited on: the turn chosen as owner completes in that window, its
        -- completion cannot release a marker this transaction has not written
        -- yet, and the restore then installs a name that owes nothing. The
        -- session is left gated on a finished turn, which is the state this
        -- intent exists to prevent.
        FOR UPDATE
     )
     UPDATE claw_sessions
        SET agent_status = CASE
              WHEN (SELECT owner FROM live) IS NOT NULL THEN $2
              -- Nobody owes a completion, so the status may not be one that
              -- waits for one. Only the gated statuses are rewritten: a
              -- snapshot resting at input_required is already open, and
              -- forcing idle there would tell an A2A caller its task had
              -- completed when it is waiting on them.
              WHEN $2 IN ('pending','running') THEN 'idle'
              ELSE $2
            END,
            agent_gate_message_id = (SELECT owner FROM live),
            updated_at = COALESCE($5::timestamptz, NOW())${extra(5)}
      WHERE session_id = $1 AND deleted_at IS NULL
        AND agent_gate_message_id IS NOT DISTINCT FROM $3`,
    [
      input.sessionId, input.status, input.owner ?? null, input.priorOwner ?? null,
      input.restoredAt ?? null, ...alsoVals,
    ],
  );
  return (r.rowCount ?? 0) > 0;
}

export async function takeSessionGate(
  sessionId: string,
  messageId: string,
  client?: { query: (text: string, params?: unknown[]) => Promise<unknown> },
): Promise<void> {
  await applySessionGateTransition({
    sessionId,
    actor: messageId,
    intent: "take",
    status: "running",
    // Unconditional, as it has always been: this runs after the turn is
    // published, so the run it names exists and its completion is the releaser.
    // A drain takes it holding the session's drain claim, which a message sent
    // through `submitSessionMessage` waits for (`drain-claim.ts`); the sandbox
    // start and A2A sends do not wait, so they can still be written over.
    force: true,
    expectReleaser: true,
    ...(client ? { q: client as { query: (t: string, p?: unknown[]) => Promise<{ rowCount: number | null }> } } : {}),
  });
}

/**
 * Name this turn on the gate, but only where no turn is named already.
 *
 * A refusal has to be named or it cannot be released. `releaseSessionGateIfLastRun`
 * matches the completion's message against the marker once ownership is
 * enforced, so a refusal published against a null marker releases nothing --
 * and a release is what drains the next parked message. The queue then stops
 * on a message that was refused, with the session left `failed`, which is not
 * a state `drainOrphanedPendingMessages` picks up either.
 *
 * Conditional rather than unconditional, unlike `takeSessionGate`: this runs on
 * a drain, and a drain can race a turn that has already taken the gate. Writing
 * over that turn's marker would leave it unable to release its own gate -- the
 * exact failure this function exists to prevent, moved onto a run that is
 * actually executing. When the gate is already owned there is nothing to fix:
 * the owner's completion drains the queue.
 *
 * @returns whether this turn now owns the gate.
 */
export async function takeSessionGateIfUnowned(
  sessionId: string,
  messageId: string,
): Promise<boolean> {
  return await applySessionGateTransition({
    sessionId, actor: messageId, intent: "take", status: "running",
    expectReleaser: true,
  });
}

/**
 * Hand the gate back on behalf of one turn.
 *
 * The rollback clears the marker only while it still names the message being
 * rolled back: a later turn may already own the gate by the time a failed
 * dispatch gets here, and clearing it then would leave that turn unnamed.
 */
export async function releaseSessionGateForTurn(
  sessionId: string,
  messageId: string,
): Promise<void> {
  await applySessionGateTransition({
    sessionId, actor: messageId, intent: "release", status: "idle",
    owner: messageId,
    // Ownership enforcement off means the old behaviour: release regardless.
    force: !gateOwnershipEnforced(),
  });
}

async function announceInterruptedUnstarted(
  sessionId: string,
  row: { task_id: string; message_id: string | null; user_id: string | null; prompt: string | null },
): Promise<void> {
  const finalText = "Interrupted before the run started.";
  const of = (event: Record<string, unknown>): Record<string, unknown> => ({
    session_id: sessionId,
    message_id: row.message_id ?? undefined,
    task_id: row.task_id,
    ...event,
  });
  try {
    await chatRunPorts.publishSessionEvent(sessionId, of({
      type: "AssistantMessage",
      data: { content: [{ type: "text", text: finalText }] },
    }));
    await chatRunPorts.publishSessionEvent(sessionId, of({ type: "ResultMessage" }));
    await chatRunPorts.publishSessionEvent(sessionId, of({
      type: "exec_complete",
      user_id: row.user_id || "default",
      prompt: row.prompt ?? "",
      final_text: finalText,
      failed: false,
      interrupted: true,
      error_count: 0,
      skills_used: {},
    }));
  } catch (err) {
    logger.warn({ err, sessionId, taskId: row.task_id }, "chat_run.interrupt_unstarted_announce_failed");
  }
}
