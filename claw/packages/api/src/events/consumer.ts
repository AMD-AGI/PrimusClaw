// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import { js, sc, nc, jsm as _jsm, kvTombstones, EVENT_STREAM } from "../infra/nats.js";
import {
  cacheLiveAnswer, isKnownDeleted, liveAnswerIsFresh, rememberDeletedFromCleanupSubject,
  rememberSessionDeleted,
} from "../sessions/deleted-cache.js";
import { db, MarketplaceDb } from "../infra/db.js";
import { resolveTaskPlugin } from "../marketplace/plugins.js";

import { buildMessages } from "../sessions/context-builder.js";
import { sessionEffortFromRow, sessionModelFromRow } from "../sessions/session-model.js";
import { sessionRepoFromRow } from "../sessions/session-repo.js";
import { sessionPlacementFromRow } from "../sessions/session-placement.js";
import { withPendingDrainClaim } from "../sessions/drain-claim.js";
import { settleSteered, steerableBy } from "../sessions/steer.js";
import { releaseWorkspaceSaveHold, workspaceSaveHoldSet } from "../sessions/save-hold.js";
import {
  RUN_FAILURE_MESSAGE_FIELD, RUN_FAILURE_REASON_FIELD,
  WORKSPACE_SAVE_EVENT, WORKSPACE_SAVE_ID_FIELD, WORKSPACE_SAVE_PENDING, WORKSPACE_SAVE_PENDING_FIELD,
} from "@claw/protocol";
import { WORK_EVENT_PREFIX } from "../assistant/prompts.js";
import { promptImagesOf, workerFilesNote } from "../assistant/files.js";
import { parseChannelContext } from "../assistant/inbound.js";
import { memoryAccess } from "../memory/service.js";
import {
  recordSkillFeedback,
  maybeRecordTaskPattern,
  checkProbationGraduation,
} from "../marketplace/skill-service.js";
import { handleWorkerSkillWrites } from "../assistant/skill-writes.js";
import { maybeAutoDraft } from "../assistant/skill-auto-draft.js";
import { maybeSeatCard, seatsAnywhere } from "../assistant/seats.js";
import { appEventIdentity } from "./app-events.js";
import { ensureEventIdUniqueness, normalizeLegacyEventIdsOnce } from "./legacy-event-ids.js";
import { enqueueEvolutionJob } from "../marketplace/evolve-worker.js";
import { callMemoryLLM } from "../llm/client.js";
import { CLAW_ASSISTANT_ENABLED, CLAW_NOTIFICATIONS_ENABLED, CLAW_SKILL_AUTO_EVOLUTION_ENABLED, CLAW_USER_SKILLS_ENABLED } from "../config.js";
import { applyTurnUserSkills, userSkillsForTurn, userSkillsServe } from "../sessions/user-skills.js";
import { applyReadOnlyTurn, isReadOnlyCredential } from "../auth/read-only-credential.js";
import { readOnlyServiceOfSession } from "../auth/read-only-service.js";
import { reviewProfileSession } from "../github-review/session-tools.js";
import { deliverUnsaidAnswer } from "../assistant/router-turn-end.js";
import { ackBeforeLookupInBackground, noteTextPreview } from "../assistant/lookup-ack.js";
import { recordWorkerTurnEnd } from "../assistant/turn-end.js";
import { rerunOnFallback } from "../assistant/model-fallback.js";
import { a2aPushEnabled } from "../routes/a2a-flags.js";
import { recordSessionEvent as recordA2aPushEvent } from "../routes/a2a-push.js";
import { recordApprovalRequested, recordRunFinished, type RunFinished } from "../notifications/outbox.js";
import { holdForPerson, QUESTION_TOOL, releaseHold, releaseRunHolds } from "../assistant/holds.js";
import {
  markChatRunRunning, closeChatRun, gateNamesEndedTurnSql, gateOwnershipEnforced, queuedMessageId,
  retireDispatchReconcileForReport,
} from "../tasks/chat-run.js";
import { dispatchPendingMessage } from "../tasks/pending-dispatch.js";
import {
  CREDENTIALS_UNREADABLE, quarantineUnsendablePending, recordPendingDrainFailure,
} from "../tasks/pending-quarantine.js";
import { applySealedCredentials, RunCredentialFault } from "../tasks/run-secrets.js";
import { randomUUID } from "node:crypto";
import { redactStoredText, redactStoredValue } from "@claw/utils";
import pino from "pino";
import { TOOL_TEXT_VOID_EVENT } from "../assistant/router-speed.js";
import { metrics, type EventQuarantineReason } from "../infra/metrics.js";
import { trackDelivery } from "./redelivery.js";
import { publishSummaryIfCurrent } from "./summary.js";
import { completionAlreadyProcessed } from "./store.js";
import { withCompletionLock } from "./completion-lock.js";
import type { LeaderLease } from "../infra/leader-lock.js";
import { isSandboxOnlyRun, recordCompletionTurns } from "./completion-turns.js";
import {
  depthBoundedEvent, STORED_DEPTH_LIMITS, eventDeliveryHealth, quarantineEventDelivery, startEventBacklogGauges, storableEvent, storableText,
} from "./poison.js";

/** Brain's event for a streaming tool call's text so far (`ExecuteRequest.stream_tool_text`); never stored. */
export const TOOL_TEXT_DELTA_EVENT = "toolTextDelta";

export { recordCompletionTurns } from "./completion-turns.js";
// Re-exported: this predicate lived here until it gained a second caller, and
// moving it to the event store it queries would otherwise break its importers.
export { completionAlreadyProcessed } from "./store.js";

const logger = pino({ name: "event-consumer" });

function asJsonObject(v: unknown): Record<string, unknown> | undefined {
  if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  return undefined;
}

export { rememberSessionDeleted, rememberDeletedFromCleanupSubject };

/**
 * How long a delivery waits before asking the tombstone bucket again.
 *
 * A bare `nak()` is redelivery as soon as the server can manage it, which is the
 * wrong answer to a dependency that is down: the same message comes back, reads
 * the same unreachable bucket, and naks again as fast as the consume loop turns,
 * so the outage gets spent at the top of a spin loop adding load to the very
 * cluster that cannot answer. Nothing is gained by asking sooner, because the
 * bucket recovers on its own schedule rather than on the rate it is asked at --
 * and every other retry in this consumer already waits first.
 */
export const TOMBSTONE_UNKNOWN_NAK_MS = 5_000;

/**
 * Seam over the tombstone bucket.
 *
 * `kvTombstones` is a live binding on a module namespace, which is frozen, so
 * a test cannot substitute it. A plain object can be, and the indirection
 * costs one call on a path that is already about to do a network read.
 */
export const tombstoneReader = {
  async has(sessionId: string): Promise<boolean> {
    return !!(await kvTombstones.get(`deleted.${sessionId}`));
  },
};

/**
 * Whether this session has been deleted out from under the event.
 *
 * Deleting a session purges its event stream and then takes the row out of
 * reach, but that only covers what was in the stream at that moment. Anything
 * a Brain published concurrently -- and anything the consumer had already
 * pulled, or is redelivering after a nak -- arrives afterwards and is written
 * as though the session still existed, which puts conversation content back
 * under a session the user deleted.
 *
 * The tombstone is the same mark Brain's dispatcher consults, and its TTL is
 * sized to outlast both windows a message can reach a consumer from: the task
 * stream's redelivery budget, and -- the one that decides here -- the retention
 * of the event stream these very messages are pulled from, which is the longer
 * of the two on every configuration the delivery budget's clamp permits. So an
 * event the stream can still deliver still finds an answer, however far behind
 * this consumer has fallen. See `tombstoneTtlMs` in infra/nats.ts.
 *
 * A bucket that cannot be read answers `"unknown"` rather than either verdict.
 * Both verdicts would be wrong in a way that costs something: "deleted" discards
 * the events of live sessions for the duration of a NATS blip, and "not deleted"
 * writes conversation content back under a deleted session, which is the thing
 * this function exists to prevent. Since this is a JetStream delivery there is a
 * third answer available -- ask again later -- and the caller naks.
 */
export async function sessionWasDeleted(
  sessionId: string,
): Promise<boolean | "unknown"> {
  if (!sessionId) return false;
  if (isKnownDeleted(sessionId)) return true;
  if (liveAnswerIsFresh(sessionId)) return false;
  try {
    if (await tombstoneReader.has(sessionId)) {
      rememberSessionDeleted(sessionId);
      return true;
    }
  } catch (err) {
    logger.warn({ sessionId, err: (err as Error)?.message }, "event-consumer.tombstone_read_failed");
    return "unknown";
  }
  cacheLiveAnswer(sessionId);
  return false;
}

/** Generate event_id from JetStream stream sequence. */
function makeEventId(seq: unknown): string {
  if (typeof seq === "number" && Number.isFinite(seq)) return `claw-${seq}`;
  const s = String(seq ?? "");
  const m = s.match(/(\d+)$/);
  if (m) return `claw-${m[1]}`;
  return `claw-${randomUUID()}`;
}


/**
 * Background durable consumer: listens to all events, persists to DB,
 * and triggers post-completion logic (save turns, summarize, pending messages).
 */
export async function startEventConsumer(opts: { signal?: AbortSignal } = {}): Promise<void> {
  const subject = "events.>";
  const consumerName = "api-consumer";
  const jsm = await nc.jetstreamManager();
  try {
    await jsm.consumers.add(EVENT_STREAM, {
      durable_name: consumerName,
      filter_subject: subject,
      deliver_policy: "new" as any,
      ack_policy: "explicit" as any,
    });
  } catch { /* consumer may already exist */ }

  // The uniqueness the inserts below arbitrate on: two catalog reads once it is
  // in place. Then the legacy event-id rewrite: once per database (a marker row
  // records it), and in the background, so this replica persists events while
  // it runs.
  await ensureEventIdUniqueness();
  void normalizeLegacyEventIdsOnce();

  const consumer = await js.consumers.get(EVENT_STREAM, consumerName);
  const iter = await consumer.consume();

  const cleanupSub = listenForCleanupNotices();
  const stopGauges = startEventBacklogGauges(jsm, EVENT_STREAM, consumerName);
  // Stops pulling, so the loop below ends once the delivery in hand is answered.
  opts.signal?.addEventListener("abort", () => {
    stopGauges();
    cleanupSub.unsubscribe();
    void iter.close().catch(() => {});
  }, { once: true });
  logger.info({ subject, consumerName }, "event-consumer.started");

  for await (const msg of iter) {
    // `consumeEventDelivery` answers every delivery itself and does not throw;
    // were it ever to, this loop must not end with it, since every session's
    // events would stop with the one that threw.
    await consumeEventDelivery(trackDelivery(msg)).catch((err) => {
      logger.error({ err: (err as Error)?.message, seq: msg.seq }, "event-consumer.delivery_threw");
    });
  }
}

/**
 * Hear `cleanup.<sid>` the same way Brain does, and close the live-answer
 * window on this replica.
 *
 * The replica that committed the deletion remembers the id when it writes the
 * tombstone. Every other replica would otherwise keep admitting events for up
 * to ten seconds after a real read that said the session was alive -- and the
 * trailing `exec_complete` from the interrupt that this message causes lands
 * in that window. Core NATS, at-most-once: a missed notice only costs the
 * remaining TTL, which is how the cache behaved before this existed.
 */
function listenForCleanupNotices(): { unsubscribe(): void } {
  const sub = nc.subscribe("cleanup.>");
  (async () => {
    for await (const msg of sub) {
      rememberDeletedFromCleanupSubject(msg.subject);
    }
  })().catch((e) => {
    logger.error(
      { err: (e as Error)?.message ?? e },
      "event-consumer.cleanup_listener_died",
    );
  });
  return sub;
}

/**
 * What a completion delivery left to do. `done`: nothing, ack. `busy`: another
 * delivery holds the session's completion lock, ask again shortly. `owed`: the
 * completion is processed but its run notification could not be recorded, and
 * the event is redelivered until it is.
 */
type CompletionOutcome = "done" | "busy" | "owed";

/**
 * The run notification a processed completion still owes, as the stamp stored
 * it, or null. A value that is not one is logged and dropped rather than
 * redelivered for ever: nothing a retry does can make it readable.
 */
function owedRunNotice(raw: unknown, rowId: number): RunFinished | null {
  if (raw === null || raw === undefined) return null;
  const v = raw as Partial<RunFinished>;
  if (typeof v === "object" && typeof v.sessionId === "string" && Array.isArray(v.taskIds)
    && v.taskIds.every((t) => typeof t === "string") && (v.outcome === "completed" || v.outcome === "failed")) {
    return {
      sessionId: v.sessionId,
      taskIds: v.taskIds,
      outcome: v.outcome,
      ...(typeof v.failureReason === "string" ? { failureReason: v.failureReason } : {}),
      ...(typeof v.failureMessage === "string" ? { failureMessage: v.failureMessage } : {}),
    };
  }
  logger.error({ rowId }, "notification.owed_unreadable");
  return null;
}

/**
 * A processed completion whose run notification was not recorded (see the stamp in `processCompletionEvent`): record
 * that and nothing else. Everything else the completion did is done and is not done again; the notification's own key
 * (the run, not the delivery) is what makes recording it a second time, after a clear that did not land, write nothing.
 * Called with the completion lock held.
 */
async function recordOwedRunNotice(
  sessionId: string,
  rowId: number,
  raw: unknown,
  lease: Pick<LeaderLease, "lost">,
): Promise<CompletionOutcome> {
  const owed = CLAW_NOTIFICATIONS_ENABLED ? owedRunNotice(raw, rowId) : null;
  if (!owed) return "done";
  try {
    await completionPorts.recordRunFinished(owed);
  } catch (err) {
    logger.error({ err, sessionId, rowId }, "notification.record_failed");
    return "owed";
  }
  if (lease.lost()) return "done";
  await db.query("UPDATE claw_session_events SET run_notification_owed = NULL WHERE id = $1", [rowId]);
  logger.info({ sessionId, rowId, taskIds: owed.taskIds }, "notification.owed_recorded");
  return "done";
}

/**
 * The redelivery of a completion whose session was deleted after it was processed: the run it announces did end, and
 * a notification it still owes is recorded before the delivery is dropped (the run's end, not the session's content).
 * A completion that was never processed, or owes nothing, is dropped as before.
 */
async function recordOwedRunNoticeOfDeletedSession(sessionId: string, eventId: string): Promise<CompletionOutcome> {
  const stored = (await db.query(
    `SELECT id, run_notification_owed FROM claw_session_events
      WHERE event_id = $1 AND session_id = $2 AND processed_at IS NOT NULL AND run_notification_owed IS NOT NULL`,
    [eventId, sessionId],
  )).rows[0] as { id: number } | undefined;
  if (!stored) return "done";
  const outcome = await withCompletionLock(sessionId, async (lease): Promise<CompletionOutcome> => {
    const current = (await db.query(
      "SELECT run_notification_owed FROM claw_session_events WHERE id = $1",
      [stored.id],
    )).rows[0] as { run_notification_owed?: unknown } | undefined;
    return recordOwedRunNotice(sessionId, stored.id, current?.run_notification_owed, lease);
  });
  return outcome.ran ? outcome.result : "busy";
}

async function processCompletionEvent(
  sessionId: string,
  event: Record<string, unknown>,
  rowId: number,
): Promise<CompletionOutcome> {
  const messageId = typeof event.message_id === "string" && event.message_id
    ? event.message_id : null;
  const outcome = await withCompletionLock(sessionId, async (lease): Promise<CompletionOutcome> => {
    // Another delivery may have finished while this one was acquiring the lock.
    const current = (await db.query(
      "SELECT processed_at, run_notification_owed FROM claw_session_events WHERE id = $1 AND session_id = $2",
      [rowId, sessionId],
    )).rows[0];
    if (!current || !("processed_at" in current)) throw new Error("completion event row is missing");
    if (current.processed_at !== null) return recordOwedRunNotice(sessionId, rowId, current.run_notification_owed, lease);

    // A sweeper completion describes a row it already terminalized; its task id
    // is context for the turn, not a worker-generation fence.
    const provenance = event.completion_source === "sweeper"
      ? null
      : await resolveChatRunProvenance(event);
    const namesChatRow = provenance !== null && provenance !== "foreign";
    const messageAlreadyProcessed = await completionAlreadyProcessed(sessionId, messageId ?? "");
    const alreadyProcessed = !namesChatRow && messageAlreadyProcessed;
    // The same check the done-marker below makes, made before the writes
    // instead of only after them. Everything past this point writes: turn
    // indices, a closed row, a released gate. A hold that lost its lock during
    // the reads above would otherwise allocate turn indices while another
    // holder allocates its own, and a redelivery cannot repair it -- conflict
    // handling does not renumber turn_index, so the history keeps both
    // holders' copies side by side forever. Returning here leaves
    // `processed_at` NULL, which is the column's existing contract for a body
    // that did not finish: the nak retry re-runs it under whoever holds the
    // lock then.
    if (lease.lost()) return "done";
    let owed: RunFinished | undefined;
    if (alreadyProcessed) {
      if (messageId && event.completion_source !== "sweeper") {
        event = await settleSteered(sessionId, event);
        await recordCompletionTurns(sessionId, event, messageId, () => !lease.lost());
      }
      logger.info({ sessionId, rowId, messageId }, "exec_complete.skipped_already_processed");
    } else if (namesChatRow && messageAlreadyProcessed) {
      const verdict = await completionAdmissibility(provenance, runClaimOf(event));
      if (verdict === "active") {
        owed = await handleComplete(sessionId, event, rowId, provenance, () => !lease.lost());
      } else {
        if (verdict === "settled" && messageId && event.completion_source !== "sweeper") {
          event = await settleSteered(sessionId, event);
          await recordCompletionTurns(sessionId, event, messageId, () => !lease.lost());
        }
        logger.info(
          { sessionId, rowId, messageId, verdict },
          "exec_complete.skipped_already_processed",
        );
      }
    } else {
      owed = await handleComplete(sessionId, event, rowId, provenance, () => !lease.lost());
    }
    // The durable done-marker, and the one statement in this body that a hold
    // which has already lost its lock must not write.
    //
    // `withLeaderLock` throws `LeadershipLostError` after this function returns,
    // the caller below turns that into `nak(10_000)`, and the redelivery is the
    // only repair that exists for a completion two holders may both have run --
    // see the header of completion-lock.ts. That repair is reachable through
    // exactly one thing: the redelivery reading `processed_at` as NULL. Stamped
    // unconditionally, the pass that lost the lock wrote the marker on its way
    // out, its own redelivery returned at the gate at the top of this body, and
    // the duplicate terminalization and the second `recordCompletionTurns` at
    // the same turn index stood. The throw was still thrown and the nak still
    // went out; the remedy they were justified by had already been deleted by
    // the line that ran before them. Measured, against a real backend killed by
    // `pg_terminate_backend` mid-body: the row came back stamped and the
    // redelivery acked without running `handleComplete` at all.
    //
    // The check sits here rather than at the top because nothing above it can
    // be taken back -- `handleComplete` closes a row, releases a gate and
    // writes turns -- so a loss discovered at the top and one discovered here
    // leave the same work behind. What differs is only whether the delivery
    // that carried it can be redone, and that is decided by this statement
    // alone.
    //
    // Skipping it costs the ordinary crash window and nothing else: a process
    // that dies between `handleComplete` and here leaves `processed_at` NULL
    // and the redelivery redoes the completion, which is the contract the
    // column has always had ("on failure -> leave processed_at = NULL").
    //
    // Two alternatives were rejected. Moving the stamp out of the body, to
    // after `withCompletionLock` returns, puts the read of `processed_at` and
    // the write of it in different critical sections -- which is the race the
    // lock exists to prevent, since a second delivery could then take the lock,
    // read NULL and run `handleComplete` a second time on a completion that had
    // in fact just finished. Having the caller clear the stamp when it naks on
    // a `LeadershipLostError` repairs it after the fact instead of not writing
    // it, and it clears from a replica that demonstrably no longer holds the
    // lock: by then another holder may have taken it, read NULL, run
    // `handleComplete` and stamped its own marker, which an unconditional clear
    // would erase -- turning a duplicate into a triplicate. Made safe it needs
    // the stamp to return its own timestamp and the clear to be a
    // compare-and-swap against it, two extra statements on an error path, to
    // buy only the window this check cannot close: a drop recorded between this
    // read and the UPDATE's return, one round trip wide, where the stamp lands
    // and `withLeaderLock`'s own post-`fn` read then throws. That window is
    // unrepaired here and is no worse than it was; it is bounded by the same
    // limit the throw itself has, which is that a loss can only be acted on
    // once db.ts has recorded it. Closing it completely would mean sending this
    // statement on the lock's own connection, so that a released lock makes the
    // stamp fail rather than succeed -- which needs `LeaderLease` to expose its
    // client (infra/leader-lock.ts), and would put a completion's write on the
    // lock pool the bulkhead in db.ts keeps it off.
    //
    // A run notification `handleComplete` could not record is written in the same statement, so the marker that says the
    // completion is done and the record of what it still owes cannot be separated: stamped alone, a failed outbox write
    // was gone for good -- the redelivery read the marker and acked -- and the run's `run.completed` was never sent.
    // Left unstamped instead, the redelivery would run the whole completion again (skill feedback, the evolution job,
    // the fallback rerun) to retry one write.
    if (lease.lost()) return "done";
    await db.query(
      "UPDATE claw_session_events SET processed_at = NOW(), run_notification_owed = $2::jsonb WHERE id = $1",
      [rowId, owed ? JSON.stringify(owed) : null],
    );
    return owed ? "owed" : "done";
  });
  return outcome.ran ? outcome.result : "busy";
}

/** One delivery of the event stream, as `consumeEventDelivery` reads it. */
export interface EventDelivery {
  subject: string;
  data: Uint8Array;
  seq?: number;
  info?: { streamSequence?: number; deliveryCount?: number; redeliveryCount?: number; timestampNanos?: number };
  ack: () => void;
  nak: (millis?: number) => void;
}

/** Postgres refusing the value itself: retrying the same event cannot succeed. */
const UNSTORABLE_PG_CODES = new Set([
  "22P05", // untranslatable character (a \u0000 escape in jsonb)
  "22021", // invalid byte sequence (NUL in text)
  "22P02", // invalid text representation (a lone surrogate escape in jsonb)
  "54001", // statement too complex (nesting deeper than the server's stack)
]);

/** Postgres's stack depth limit: the only refusal a completion is stored bounded for. */
const STACK_DEPTH_EXCEEDED = "54001";

/**
 * One delivery: refuse a deleted session before any write, otherwise persist.
 *
 * Pulled out of the consume loop so the two properties the loop exists for --
 * the tombstone check sits in front of the INSERT, and a refusal acks rather
 * than naks -- can be pinned without a live JetStream iterator.
 *
 * Every delivery is answered (acked or nak'd), and none throws: a step that
 * throws is answered with a nak. Only an event no retry can store is set aside
 * (with a durable copy, see poison.ts): one that is not a JSON object, or one
 * Postgres refuses for its value. Every other failure is retried however long
 * it lasts, since an outage and a busy or owed completion look the same from
 * here as a bad event does, and only the retry tells them apart.
 */
export async function consumeEventDelivery(msg: EventDelivery): Promise<void> {
  const seq = msg.seq ?? msg.info?.streamSequence;
  const deliveries = msg.info?.deliveryCount ?? msg.info?.redeliveryCount ?? 1;
  const publishedMs = typeof msg.info?.timestampNanos === "number" && msg.info.timestampNanos > 0
    ? Math.floor(msg.info.timestampNanos / 1_000_000) : undefined;
  let answer: "ack" | "nak" | undefined;
  const tracked: EventDelivery = {
    subject: msg.subject, data: msg.data, seq: msg.seq, info: msg.info,
    ack: () => { answer ??= "ack"; msg.ack(); },
    nak: (millis?: number) => { answer ??= "nak"; msg.nak(millis); },
  };
  try {
    await processEventDelivery(tracked, { seq, deliveries, publishedMs });
  } catch (err) {
    eventDeliveryHealth.noteError(seq, err);
    logger.error({ err: (err as Error)?.message, seq, subject: msg.subject }, "event-consumer.delivery_failed");
    if (!answer) tracked.nak(5_000);
  }
  eventDeliveryHealth.answered(seq, answer ?? "none");
}

/**
 * The bytes kept for a quarantined delivery: the event masked the way a stored
 * one is (`redactStoredValue`), or the text masked when it is not JSON. A
 * quarantined event is still conversation content at rest.
 */
function quarantineCopy(text: string, event?: Record<string, unknown>): Uint8Array {
  let copy: string;
  try {
    copy = event ? JSON.stringify(redactStoredValue(event)) : redactStoredText(text).text;
  } catch {
    // An event too deeply nested to serialise again is kept as its text.
    copy = redactStoredText(text).text;
  }
  return new TextEncoder().encode(copy);
}

/**
 * Set a delivery aside: keep its copy, then ack it. A copy that cannot be
 * written naks instead, so the event is retried rather than lost. An event of a
 * session that has since been deleted is dropped without a copy, as the normal
 * path would drop it.
 */
async function setAside(
  msg: EventDelivery,
  reason: EventQuarantineReason,
  d: { seq?: number; deliveries: number; publishedMs?: number },
  event?: Record<string, unknown>,
): Promise<void> {
  const sessionId = storableText(msg.subject.split(".")[1] ?? "");
  const text = sc.decode(msg.data);
  if (!event && reason !== "unparseable") {
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) event = storableEvent(parsed as Record<string, unknown>).event;
    } catch { /* kept as text below */ }
  }
  const eventType = event && typeof event.type === "string" ? event.type : null;
  const payload = quarantineCopy(text, event);
  const deleted = await sessionWasDeleted(sessionId);
  if (deleted === "unknown") {
    // Neither keep a copy (the session may be gone) nor drop it (it may not be): ask again later.
    msg.nak(TOMBSTONE_UNKNOWN_NAK_MS);
    return;
  }
  if (deleted) {
    logger.info({ sessionId, type: eventType, reason }, "event-consumer.dropped_deleted_session");
    msg.ack();
    return;
  }
  try {
    await quarantineEventDelivery({
      eventId: makeEventId(d.seq), sessionId, subject: msg.subject, seq: d.seq, eventType, reason,
      deliveries: d.deliveries, publishedMs: d.publishedMs, lastError: eventDeliveryHealth.takeError(d.seq),
      payload,
    });
  } catch (err) {
    logger.error({ err: (err as Error)?.message, sessionId, seq: d.seq, reason }, "event-consumer.quarantine_failed");
    msg.nak(5_000);
    return;
  }
  msg.ack();
}

async function processEventDelivery(
  msg: EventDelivery,
  d: { seq?: number; deliveries: number; publishedMs?: number },
): Promise<void> {
    // subject layout: "events.{sessionId}"
    const sessionId = storableText(msg.subject.split(".")[1] ?? "");
    // Only the bytes decide `unparseable`: text that is not JSON, or JSON that
    // is not an object. Both fail the same way on every delivery.
    let parsed: unknown;
    try {
      parsed = JSON.parse(sc.decode(msg.data));
    } catch {
      parsed = undefined;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      await setAside(msg, "unparseable", d);
      return;
    }
    // The write boundary: every string Postgres cannot store (NUL, a lone
    // surrogate) is replaced here, before anything below writes it. Outside the
    // try above on purpose: were it ever to throw, the event is still valid
    // JSON, and a throw here is answered with a nak by `consumeEventDelivery`
    // (retried, never set aside -- a completion least of all).
    const storable = storableEvent(parsed as Record<string, unknown>);
    // Replaced only by a depth-bounded copy of a completion Postgres refused for its nesting (see the INSERT below).
    let event = storable.event;
    const sanitised = storable.replaced > 0;
    if (storable.replaced) {
      logger.warn(
        { sessionId, type: event.type, seq: d.seq, replaced: storable.replaced },
        "event-consumer.unstorable_characters_replaced",
      );
    }
    logger.info({ sessionId, type: event.type, seq: (msg as any).seq }, "event-consumer.msg_received");

    // A streaming tool call's text so far (`toolTextDelta`: an assistant router's `say` while the model writes it). It is a preview
    // for whoever follows the session live, who has it from the stream already; the call's whole input is stored with the call. So
    // nothing is kept of it: it would be rows nobody reads back, several for every message the assistant says. Nor of the event that
    // takes such a preview back (`toolTextVoid`): it is about the preview only.
    if (event.type === TOOL_TEXT_DELTA_EVENT || event.type === TOOL_TEXT_VOID_EVENT) {
      // A router turn's own text shown as its say's (`stream_text_as`), or taken back: noted on its run (`noteTextPreview`), which its
      // end reads to take back what it does not say. A note that could not be written is asked for again, not dropped.
      if (event.source === "text" && typeof event.message_id === "string" && typeof event.actionId === "string"
        && !(await noteTextPreview(sessionId, event.message_id, event.actionId, event.type === TOOL_TEXT_DELTA_EVENT))) {
        msg.nak(TOMBSTONE_UNKNOWN_NAK_MS);
        return;
      }
      msg.ack();
      return;
    }

    // Dropped rather than persisted: everything below writes conversation
    // content, and the session it belongs to is gone. Acked because there is
    // nothing to retry -- no later attempt will find the session again.
    //
    // An unreadable tombstone bucket is neither answer. Persisting on it would
    // put content back under a deleted session, and dropping on it would discard
    // a live session's events for the length of a NATS blip; a nak keeps both
    // properties by asking again once the bucket answers.
    const deleted = await sessionWasDeleted(sessionId);
    if (deleted === "unknown") {
      logger.warn({ sessionId, type: event.type }, "event-consumer.tombstone_unknown_nak");
      msg.nak(TOMBSTONE_UNKNOWN_NAK_MS);
      return;
    }
    if (deleted) {
      if (event.type === "exec_complete" && CLAW_NOTIFICATIONS_ENABLED) {
        let outcome: CompletionOutcome;
        try {
          outcome = await recordOwedRunNoticeOfDeletedSession(
            sessionId, makeEventId((msg as any).seq ?? (msg as any).info?.streamSequence),
          );
        } catch (err) {
          logger.error({ err, sessionId }, "notification.owed_record_failed");
          outcome = "owed";
        }
        if (outcome !== "done") {
          msg.nak(outcome === "busy" ? 1_000 : 10_000);
          return;
        }
      }
      logger.info({ sessionId, type: event.type }, "event-consumer.dropped_deleted_session");
      msg.ack();
      return;
    }

    // Sub-agent events are now persisted so page reload can reconstruct
    // the full conversation including sub-agent cards. The frontend uses
    // subagent_id to group them into collapsible cards. Only skip
    // handleComplete processing (sub-agent events never trigger it).

    // v3.5 #1: persist event audit row independent of processing state.
    // The `processed_at` column is the actual idempotency gate for handleComplete.
    // Old design used the INSERT row count, which silently dropped handleComplete
    // on NATS retry whenever the row already existed (regardless of whether
    // handleComplete had succeeded). Now:
    //   - INSERT (or no-op on conflict) → row always exists for audit
    //   - SELECT processed_at → tells us whether handleComplete finished previously
    //   - run handleComplete only if processed_at IS NULL
    //   - on success → UPDATE processed_at = NOW() (durable "done" marker)
    //   - on failure → leave processed_at = NULL, nak retry will re-run
    // Fallback uses randomUUID() (not Date.now()) — high-throughput batches
    // produced multiple events per millisecond, and the timestamp fallback would
    // collide and silently drop legitimate events under ON CONFLICT DO NOTHING.
    const seq = (msg as any).seq ?? (msg as any).info?.streamSequence;
    const eventId = makeEventId(seq);
    let rowId: number | null = null;
    // An application's progress event is published at least once (hosting design
    // 5.7), so the same one can arrive under a new stream sequence. It is stored
    // once per (session, app run, event id) by the unique index
    // `uq_session_events_app_event`. Every `appEvent` takes the bare ON CONFLICT,
    // not only one with a well-formed identity: the index's own predicate is
    // wider than the identity check (a numeric id, an empty app_task_id still have
    // index keys), and a targeted `ON CONFLICT (event_id, session_id)` does not
    // absorb that index's 23505, which would nak the message for ever.
    const isAppEvent = event.type === "appEvent";
    const appEvent = appEventIdentity(event);
    // The stored copy has credential-shaped content masked (`redactStoredValue`); `event` itself, which the completion below and
    // every hook after it read, is not touched.
    const insertRow = (stored: Record<string, unknown>) => db.query(
      `INSERT INTO claw_session_events (event_id, session_id, event, data) VALUES ($1, $2, $3, $4) ON CONFLICT ${isAppEvent ? "" : "(event_id, session_id) "}DO NOTHING RETURNING id`,
      [eventId, sessionId, (stored.type as string) || "message", redactStoredValue(stored)],
    );
    try {
      let insertResult;
      try {
        insertResult = await insertRow(event);
      } catch (e: any) {
        if (event.type !== "exec_complete" || e?.code !== STACK_DEPTH_EXCEEDED) throw e;
        // A completion Postgres refused for its nesting (54001: deeper than its parser's stack, about 13,000 levels with
        // the default `max_stack_depth`). It is never set aside -- its turn and its run notice would be left undone --
        // and no retry stores it whole. So a copy with every level past a limit replaced is stored, and it is that copy
        // the completion below runs on: the turn's writes would refuse the same nesting. The limit is not fixed: a
        // server with a smaller `max_stack_depth` refuses a shallower copy too, so each limit in `STORED_DEPTH_LIMITS`
        // is tried in turn until one is stored. The original, masked, is kept in quarantine (reason `bounded`) before
        // the completion runs; a copy that cannot be written throws to the nak below, and the redelivery finds the
        // bounded row already stored (the same limits are tried in the same order, so it is the same copy).
        eventDeliveryHealth.noteError(d.seq, e);
        let bounded: { event: Record<string, unknown>; cut: number; limit: number; result: Awaited<ReturnType<typeof insertRow>> } | null = null;
        for (const limit of STORED_DEPTH_LIMITS) {
          const copy = depthBoundedEvent(event, limit);
          if (!copy.cut) continue; // nothing that deep: the same event Postgres just refused
          try {
            bounded = { ...copy, limit, result: await insertRow(copy.event) };
            break;
          } catch (e2: any) {
            if (e2?.code !== STACK_DEPTH_EXCEEDED) throw e2;
          }
        }
        // Not one limit both cut something and was stored: retried like any other refusal.
        if (!bounded) throw e;
        insertResult = bounded.result;
        logger.warn(
          { sessionId, eventId, type: event.type, code: e.code, cut: bounded.cut, limit: bounded.limit },
          "event-consumer.completion_stored_depth_bounded",
        );
        await quarantineEventDelivery({
          eventId, sessionId, subject: msg.subject, seq: d.seq, eventType: "exec_complete", reason: "bounded",
          deliveries: d.deliveries, publishedMs: d.publishedMs, lastError: eventDeliveryHealth.takeError(d.seq),
          payload: quarantineCopy(sc.decode(msg.data), event),
        });
        event = bounded.event;
      }
      eventDeliveryHealth.stored();
      if (isAppEvent && !insertResult.rowCount) {
        logger.info({ sessionId, appTaskId: appEvent?.appTaskId, appEventId: appEvent?.eventId }, "event-consumer.app_event_duplicate_dropped");
        msg.ack();
        return;
      }
      if (insertResult.rowCount && insertResult.rows[0]) {
        metrics.onEventPersisted("ok");
        if (sanitised) metrics.onEventSanitised();
        rowId = insertResult.rows[0].id;
      } else {
        const existing = await db.query(
          "SELECT id FROM claw_session_events WHERE event_id = $1 AND session_id = $2",
          [eventId, sessionId],
        );
        if (existing.rowCount && existing.rows[0]) {
          rowId = existing.rows[0].id;
        }
      }
    } catch (e: any) {
      metrics.onEventPersisted("error");
      eventDeliveryHealth.noteError(d.seq, e);
      const pgCode = e?.code || "";
      if (UNSTORABLE_PG_CODES.has(pgCode) && event.type !== "exec_complete") {
        // Not expected once the event is sanitised above; if it happens anyway,
        // no retry can store it, so it is set aside at once with its copy.
        logger.error({ sessionId, eventId, type: event.type, code: pgCode }, "event-consumer.persist_unstorable");
        await setAside(msg, "unstorable", d, event);
      } else {
        // A completion is never set aside, unstorable or not: its row is what
        // `processCompletionEvent` stamps, and acking it without one would end
        // the run's turn and its `run.completed` notice with nothing done. One
        // refused for its nesting was stored bounded above; any other failure
        // is retried, and the gauge and this log line show it.
        logger.error({ err: e, sessionId }, "event-consumer.persist_failed");
        msg.nak(5000);
      }
      return;
    }

    // Handle completion — re-run on retry if the previous attempt didn't mark it done
    if (event.type === "exec_complete") {
      try {
        if (rowId === null) throw new Error("completion event has no durable row");
        const outcome = await processCompletionEvent(sessionId, event, rowId);
        if (outcome === "busy") {
          msg.nak(1_000);
          return;
        }
        if (outcome === "owed") {
          // Processed, with its run notification still to record: redelivered until it is (see the stamp in
          // `processCompletionEvent`). The wait is the one a failed completion gets.
          msg.nak(10_000);
          return;
        }
      } catch (e) {
        // Retry complete handling later, with `processed_at` still NULL so the
        // redelivery redoes it rather than reading a done-marker and acking.
        //
        // Two shapes arrive here and both depend on that. A step of
        // `handleComplete` that threw never reached the stamp at all; a
        // `LeadershipLostError` reached it and declined to write it, because
        // this delivery ran without the exclusion it assumed and the redelivery
        // is the only repair a possibly-duplicated completion has. See the
        // stamp in `processCompletionEvent`, which is the statement that makes
        // this comment true.
        logger.error({ err: e, sessionId }, "event-consumer.complete_failed");
        eventDeliveryHealth.noteError(d.seq, e);
        msg.nak(10_000);
        return;
      }
    } else if (event.type === WORKSPACE_SAVE_EVENT && event.phase === "finished" && typeof event.save_id === "string") {
      // The save the session's queue was held for is over, however it went: release and drain now.
      try {
        const released = await releaseWorkspaceSaveHold(sessionId, event.save_id);
        if (released) {
          logger.info({ sessionId, saveId: event.save_id, outcome: event.outcome }, "workspace_save.hold_released");
          await drainOldestPendingMessage(sessionId, released.userId);
        }
      } catch (e) {
        // Retried: until it lands, the queue waits for the sweeper's backstop or the hold's time bound.
        logger.error({ err: e, sessionId }, "workspace_save.hold_release_failed");
        msg.nak(10_000);
        return;
      }
    } else if (event.type === "taskInterrupted" || event.type === "taskResumed") {
      // INV-8 (checkpoint-architecture-redesign §5.3): brain emits these
      // events whenever a task is SIGTERM'd or a redelivery picks one back
      // up. We mirror the lifecycle into claw_sessions.agent_status, using
      // claw_sessions.status_event_at as a monotonic wall-clock filter so
      // out-of-order delivery (e.g. taskResumed arriving before its
      // partner taskInterrupted) cannot resurrect a stale state.
      try {
        await handleStatusEvent(sessionId, event);
      } catch (e) {
        logger.error(
          { err: e, sessionId, type: event.type },
          "event-consumer.status_event_failed",
        );
        msg.nak(5_000);
        return;
      }
    } else if (event.type === "statusUpdate" && event.agentStatus === "running") {
      // Brain has a sandbox and is starting the engine, which is the first
      // moment the shadow row for this turn is running rather than being set
      // up. Best-effort: a row left describing itself as preparing is a
      // reporting inaccuracy, and this event is not worth redelivering over.
      await markChatRunRunning(sessionId);
    } else if (event.type === "permissionRequest" || event.type === "userQuestion") {
      // A work item's worker asking its person is the item's to tell (`assistant/holds.ts`).
      const taken = CLAW_ASSISTANT_ENABLED ? await eventNotificationPorts.holdOrRetry(sessionId, event, msg) : "session";
      if (taken === "retry") return;
      if (taken === "session" && event.type === "permissionRequest" && CLAW_NOTIFICATIONS_ENABLED) {
        // Brain is now waiting for a person to decide on a held tool call. Tell the
        // owner's subscriptions, so the wait does not depend on someone watching the
        // run. Best-effort like the run notifications, and idempotent: the row's
        // key is derived from the request, so a redelivered event records nothing new.
        try {
          await eventNotificationPorts.recordApprovalRequested({ sessionId, event });
        } catch (err) {
          logger.error({ err, sessionId }, "notification.approval_record_failed");
        }
      }
    } else if (CLAW_ASSISTANT_ENABLED && event.type === "toolUsed" && event.status === "start" && event.tool !== QUESTION_TOOL) {
      // A router turn starting a slow lookup with nothing said yet: the person is told it is on it (`assistant/lookup-ack.ts`).
      // In the background: the lookup's own events are never held up by it.
      ackBeforeLookupInBackground(sessionId, event);
    } else if (CLAW_ASSISTANT_ENABLED && (event.type === "decisionResult" || (event.type === "toolUsed" && event.tool === QUESTION_TOOL))) {
      // The wait is over (a decision, an answer, or Brain gave up): an item held for it goes back to in progress.
      if ((await eventNotificationPorts.releaseOrRetry(sessionId, event, msg)) === "retry") return;
    }

    // After the event is stored and, for a completion, processed: the run row a
    // finished task's notification reports is closed by now. Best-effort, like
    // the run notifications: a notification not recorded is not worth failing
    // an event over, and the event is acked whatever happens here.
    if (a2aPushEnabled()) {
      try {
        await recordA2aPushEvent(sessionId, event, rowId);
      } catch (err) {
        logger.error({ err, sessionId, type: event.type }, "a2a_push.record_failed");
      }
    }

    msg.ack();
}

/**
 * Whether a lifecycle event is an app run's. Brain stamps `message_id` with the
 * run's task id for anything that is not a chat turn, so the id names the row.
 */
async function isAppRunEvent(sessionId: string, event: Record<string, unknown>): Promise<boolean> {
  const taskId = event.message_id;
  if (typeof taskId !== "string" || !taskId) return false;
  const r = await db.query(
    "SELECT 1 FROM claw_tasks WHERE task_id = $1 AND session_id = $2 AND mode = 'app'",
    [taskId, sessionId],
  );
  return (r.rowCount ?? 0) > 0;
}

/**
 * Apply a brain-emitted lifecycle event to claw_sessions.agent_status,
 * gated by the monotonic status_event_at column added in migration 0042.
 *
 * The WHERE clause's `$2::bigint > COALESCE(status_event_at, 0)` check
 * makes the UPDATE a no-op when a later event (by wallclock_ms) has
 * already advanced the row — relevant when SIGTERM and a fast resume
 * race through NATS in the wrong order. Both branches set both fields
 * in one statement so partial writes are impossible.
 */
async function handleStatusEvent(
  sessionId: string,
  event: Record<string, unknown>,
): Promise<void> {
  const wall = Number(event.wallclock_ms);
  if (!Number.isFinite(wall) || wall <= 0) {
    logger.warn({ sessionId, type: event.type }, "status_event.bad_wallclock_skip");
    return;
  }
  // An app run is not the session's foreground turn. `agent_status` is the gate on
  // the conversation (`running` parks every message in `claw_pending_messages`), and
  // a hosted application runs for hours beside it: a `taskResumed` from a redelivered
  // app run used to set `running` with no turn to complete and no marker, so nothing
  // released it and the application's own events kept the stuck-session reaper off.
  // The run's lifecycle is on its row and in `appStatus`; the gate is not its to move.
  if (await isAppRunEvent(sessionId, event)) {
    logger.info({ sessionId, type: event.type, taskId: event.message_id }, "status_event.app_run_ignored");
    return;
  }
  const nextStatus = event.type === "taskInterrupted" ? "interrupted" : "running";
  const result = await db.query(
    `UPDATE claw_sessions
        SET agent_status = $3,
            status_event_at = $2,
            updated_at = NOW()
      WHERE session_id = $1
        AND deleted_at IS NULL
        AND ($2::bigint > COALESCE(status_event_at, 0))`,
    [sessionId, wall, nextStatus],
  );
  if (result.rowCount === 0) {
    logger.info(
      { sessionId, type: event.type, wallclock_ms: wall },
      "status_event.stale_or_missing_session_skip",
    );
  } else {
    logger.info(
      { sessionId, type: event.type, agent_status: nextStatus, wallclock_ms: wall },
      "status_event.applied",
    );
  }
}

/**
 * Hand the conversation back, if this was the last run occupying it.
 *
 * `agent_status` is the gate: while it reads `running` every further message
 * parks in `claw_pending_messages`, and clearing it admits the next turn. It
 * used to be cleared unconditionally by any `exec_complete`, which is only
 * correct while a session can carry one run at a time.
 *
 * It cannot. `interruptUnstartedChatRuns` cancels a queued doorbell row and
 * publishes a terminal event for it; this then opened the gate over whatever
 * else the session still had executing. The case that hurts is a fat run,
 * whose stop is a core-NATS interrupt that a worker not yet subscribed never
 * hears: the run carries on, the gate is open, and the next message dispatches
 * on top of it. Scoping the Stop statement itself was half the fix -- it stops
 * closing that row -- and this is the other half.
 *
 * `queued` counts as occupying, for the same reason it does in
 * `reapStuckSessions`: the turn is waiting, not finished. Neither state can
 * wedge the gate. `reapExpiredQueuedRuns` bounds the first at
 * `RUN_QUEUE_MAX_SEC` and releases the session on its way out, and
 * `reapStuckSessions` is the backstop for everything else.
 *
 * The message-id exclusion is belt and braces. Callers close this turn's row
 * first, so it is already terminal and cannot match; the exclusion matters
 * only when that close found nothing, which is the one case where trusting row
 * state alone would gate the session for ever.
 */
export async function releaseSessionGateIfLastRun(
  sessionId: string,
  messageId: string | null,
  failed: boolean,
  taskId: string | null = null,
  workspaceSaveId: string | null = null,
): Promise<boolean> {
  // Compared with `IS NOT DISTINCT FROM` rather than `=`, which is the sibling
  // idiom in `runCleanupAction` and in `applySessionGateTransition`, and the
  // difference between the two is only ever the both-NULL case.
  //
  // A NULL marker still fails closed against a completion that names a turn:
  // `NULL IS NOT DISTINCT FROM 'm-1'` is false, so a session gated before this
  // column existed is released by no run-scoped caller and reapStuckSessions
  // stays the backstop for that bounded population.
  //
  // A completion that names no turn is the other NULL, and it is not the same
  // one. The field is optional on the wire -- a Brain that predates the echo
  // omits it, and an A2A send carrying no `messageId` never had one. Under `=`
  // such a completion matched no row at all, so the gate stayed shut and the
  // pending drain behind it never ran; under this operator it hands back
  // exactly the gate that is also unnamed, and nothing else. Switching
  // enforcement off for the call instead -- leaving occupancy as the only
  // test -- is what must not be done: `takeSessionGate` commits before
  // `dispatchTaskToBrain` writes the row that would occupy the session, so a
  // completion delayed into that window sees an empty occupancy check and
  // would clear the *next* turn's marker, admitting a second message on top of
  // a live run. Occupancy cannot stand in for ownership across that window.
  const r = await db.query(
    `UPDATE claw_sessions
        SET agent_status = $1, agent_gate_message_id = NULL, updated_at = NOW(),
            -- In the statement that sets the session idle, so no message is admitted between the two
            -- (sessions/save-hold.ts).
            ${workspaceSaveHoldSet("$2", "$6", "$5")}
      WHERE session_id = $2
        AND deleted_at IS NULL
        AND (NOT $4::boolean OR agent_gate_message_id IS NOT DISTINCT FROM $3
             OR ${gateNamesEndedTurnSql("$2", "agent_gate_message_id")})
        AND NOT EXISTS (
          SELECT 1 FROM claw_tasks t
           WHERE t.session_id = $2
             -- A2A rows count only for an unnamed completion. A client that
             -- sends two messages with no id leaves two rows this report
             -- cannot tell apart, and closeChatRun rightly closes neither;
             -- reading only chat rows would then hand the session back while
             -- accepted A2A work is still executing, and GetTask would answer
             -- "done". A named completion keeps the predicate it had.
             AND (t.origin = 'chat' OR ($3::text IS NULL AND t.origin = 'a2a'))
             AND t.status IN ('queued','preparing','running','cancelling')
             AND CASE
                   -- This turn's own row is what has to be excluded, and with
                   -- no id to name it by, the row is excluded by identity
                   -- instead. Excluding on a NULL id would take every other
                   -- anonymous row with it -- a legacy run still executing
                   -- reads as "the same turn" and stops occupying the session,
                   -- which is the gate opening over live work.
                   WHEN $3::text IS NULL
                     THEN $5::text IS NULL OR t.task_id IS DISTINCT FROM $5
                   ELSE t.metadata->>'message_id' IS DISTINCT FROM $3
                 END
        )`,
    [failed ? "failed" : "idle", sessionId, messageId, gateOwnershipEnforced(), taskId, workspaceSaveId],
  );
  return (r.rowCount ?? 0) > 0;
}

/**
 * The turn a completion belongs to, when the completion itself does not say.
 *
 * `message_id` is optional on the wire, but the row the report names is not
 * anonymous: it was opened under the same id the gate was taken with. Reading
 * it back is what lets an unnamed completion hand back the named gate it is
 * actually ending -- without it the gate only opens once `reapStuckSessions`
 * times the session out, minutes later, with every further message parked
 * behind it.
 *
 * Never invented: a row that carries no id, or none this session owns, leaves
 * the answer null and the gate is then matched as the unnamed one it is.
 */
async function turnOfChatRow(sessionId: string, taskId: string): Promise<string | null> {
  try {
    const r = await db.query(
      `SELECT metadata->>'message_id' AS message_id
         FROM claw_tasks WHERE task_id = $1 AND session_id = $2 AND origin IN ('chat','a2a')`,
      [taskId, sessionId],
    );
    const named = r.rows[0] as { message_id?: string | null } | undefined;
    return named?.message_id || null;
  } catch (err) {
    // Best effort by construction: failing to recover the id leaves the caller
    // where it was before this lookup existed, and a gate the sweeper reaps is
    // a better outcome than a completion that throws and is redelivered.
    logger.warn({ err, sessionId, taskId }, "exec_complete.turn_lookup_failed");
    return null;
  }
}

/**
 * Put the pending row's sealed credentials on the task, or end that turn.
 *
 * The throw used to escape `handleComplete` with nothing to bound it: the event
 * was naked with `processed_at` still null and redelivered every ten seconds,
 * failing identically, so one unreadable row wedged the drain for every session
 * behind it.
 *
 * A blob no replica can open (`RunCredentialFault.permanent`: too short to be
 * sealed, or opened to something that is not our JSON) is quarantined at once
 * (tasks/pending-quarantine.ts): it leaves the queue, is counted, and the
 * reader is told -- once, and by the sweeper if the notice cannot be published
 * now. A row that cannot be moved is a failed drain like any other, raised to
 * be counted on the row and retried.
 *
 * Any other failure to open it -- a tag that does not authenticate, a key not
 * loaded -- is also what a replica with a stale or missing key sees while the
 * other replicas open the same blob, so it is raised as a failed drain: counted
 * on the row, retried by whichever replica drains next, and quarantined only
 * once it has had its attempts.
 *
 * @returns whether the task is safe to dispatch.
 */
export async function applyPendingCredentials(
  task: Record<string, unknown>,
  pending: { id: number | string; content?: string; credentials_blob?: unknown },
  who: { sessionId: string; userId: string; messageId: string },
): Promise<boolean> {
  try {
    applySealedCredentials(task, pending.credentials_blob);
    return true;
  } catch (err) {
    const permanent = err instanceof RunCredentialFault && err.permanent;
    logger.error(
      { err, sessionId: who.sessionId, pendingId: pending.id, permanent },
      "pending.credentials_unreadable",
    );
    if (!permanent) throw err;
    await quarantineUnsendablePending({
      sessionId: who.sessionId,
      pendingId: Number(pending.id),
      userId: who.userId,
      content: pending.content ?? "",
    }, err, CREDENTIALS_UNREADABLE);
    return false;
  }
}

/**
 * Which chat row this completion belongs to, if any.
 *
 * Routing is by what the named row *is*, not by whether the field is present:
 * DAG and standalone execute requests have always carried `task_id`, and their
 * completions must keep doing exactly what they do today. A `task_id` naming a
 * row that is not a chat row, or naming no row at all, is not a chat completion.
 *
 * @returns the chat row's id, `"foreign"` for a task id that names something
 *   else, or null when the event names no task at all.
 */
export async function resolveChatRunProvenance(
  event: Record<string, unknown>,
): Promise<string | "foreign" | null> {
  const taskId = typeof event.task_id === "string" && event.task_id ? event.task_id : null;
  if (!taskId) return null;
  const r = await db.query(
    "SELECT origin FROM claw_tasks WHERE task_id = $1",
    [taskId],
  );
  const origin = (r.rows[0] as { origin?: string } | undefined)?.origin;
  return origin === "chat" ? taskId : "foreign";
}

/**
 * Whether the named row still admits this reporter, and whether it is active.
 * Settled rows may accept a turn repair, but only active rows still owe the
 * gate and queue side effects in `handleComplete`.
 */
async function completionAdmissibility(
  taskId: string,
  runClaim: number | undefined,
): Promise<"missing" | "active" | "settled" | "superseded"> {
  const r = await db.query(
    "SELECT status, claim_count, metadata->>'lease_fenced' AS fenced FROM claw_tasks WHERE task_id = $1",
    [taskId],
  );
  const row = r.rows[0] as {
    status?: string; claim_count?: unknown; fenced?: string | null;
  } | undefined;
  if (!row) return "missing";
  if (runClaim === undefined && row.fenced === "true") return "superseded";
  if (runClaim !== undefined && Number(row.claim_count ?? 0) !== runClaim) return "superseded";
  return ["completed", "failed", "cancelled"].includes(row.status ?? "")
    ? "settled"
    : "active";
}

/** The generation the reporter was issued, omitted rather than invented. */
function runClaimOf(event: Record<string, unknown>): number | undefined {
  const raw = event.run_claim;
  return typeof raw === "number" && Number.isInteger(raw) ? raw : undefined;
}

/**
 * What the event consumer does besides storing an event, behind a seam for the
 * same reason as `completionPorts`: an imported binding cannot be substituted.
 */
export const eventNotificationPorts = {
  recordApprovalRequested,
  holdForPerson,
  releaseHold,
  /**
   * A worker of a work item asks its person (`assistant/holds.ts`). "taken": the item holds it and its person is told, or it
   * is nobody's to tell any more. "session": not an item's worker; the request is any session's. "retry": recording it
   * failed, and the event is redelivered (it is idempotent), since an item left in progress is a request nobody hears of.
   */
  async holdOrRetry(sessionId: string, event: Record<string, unknown>, msg: { nak: (millis?: number) => void }): Promise<"taken" | "session" | "retry"> {
    try {
      return (await eventNotificationPorts.holdForPerson({ sessionId, event })) === "not_an_item" ? "session" : "taken";
    } catch (err) {
      logger.error({ err, sessionId, type: event.type }, "assistant.hold_record_failed");
      msg.nak(5_000);
      return "retry";
    }
  },
  /**
   * The end of a wait an item may hold (`assistant/holds.ts`). "retry": recording it failed, and the event is redelivered (it is
   * idempotent): no later event would put the item back in progress.
   */
  async releaseOrRetry(sessionId: string, event: Record<string, unknown>, msg: { nak: (millis?: number) => void }): Promise<"done" | "retry"> {
    try {
      await eventNotificationPorts.releaseHold({ sessionId, event });
      return "done";
    } catch (err) {
      logger.error({ err, sessionId, type: event.type }, "assistant.hold_release_failed");
      msg.nak(5_000);
      return "retry";
    }
  },
};

/**
 * The completion's side effects, behind a seam so a test can see which of them
 * a given run triggers (the functions are imported bindings, which cannot be
 * substituted). Production reads every one from here.
 */
export const completionPorts = {
  handleWorkerSkillWrites,
  recordSkillFeedback,
  checkProbationGraduation,
  maybeSummarize: (sessionId: string, userId: string) => maybeSummarize(sessionId, userId),
  maybeRecordTaskPattern,
  enqueueEvolutionJob,
  recordRunFinished,
  recordWorkerTurnEnd,
  releaseRunHolds,
  deliverUnsaidAnswer,
  maybeAutoDraft,
  maybeSeatCard,
  rerunOnFallback,
};

/**
 * The run failure a turn that ended normally reports (`run_failure_reason`, and
 * `run_failure_message` for a person), or null when it reports none.
 */
export function runFailureOf(event: Record<string, unknown>): { reason: string; message: string } | null {
  const reason = event[RUN_FAILURE_REASON_FIELD];
  if (typeof reason !== "string" || !reason.trim()) return null;
  const message = event[RUN_FAILURE_MESSAGE_FIELD];
  return { reason: reason.trim().slice(0, 200), message: typeof message === "string" ? message.slice(0, 2000) : "" };
}

async function handleComplete(
  sessionId: string,
  event: Record<string, unknown>,
  eventRowId?: number | null,
  provenance: string | "foreign" | null = null,
  // Asked again beside the turn write inside, not only before this call: the
  // steps above it each take a round trip, and the lock this body depends on
  // is held on another connection that can be released during any of them.
  stillHeld?: () => boolean,
): Promise<RunFinished | undefined> {
  const { failed, user_id, interrupted, failure_reason } = event as any;
  const userId: string = user_id || "default";
  // A turn that answered while its run failed (its sandbox could not be
  // provided): the conversation keeps its normal ending, the run row and its
  // notification record the failure (protocol run-failure.ts).
  const runFailure = !failed && !interrupted ? runFailureOf(event) : null;
  const runFailed = Boolean(failed) || runFailure !== null;
  const runFailureReason = failed ? String(failure_reason ?? "agent_error") : runFailure?.reason;
  // What the run failed with, for a person: a turn that answered carries it as
  // `run_failure_message`, a failed one whose sandbox could not be provided as
  // `failure_message` (the platform's account, masked by the worker).
  const runFailureMessage = runFailure
    ? runFailure.message
    : failed && typeof (event as any).failure_message === "string" ? String((event as any).failure_message).slice(0, 2000) : "";
  // Null rather than "" when absent: the unique index over the turns is partial
  // on this column, so an empty string would put every turn of every caller that
  // sends no message id into one index entry and let the first one written
  // suppress the rest.
  const messageId: string | null = typeof (event as any).message_id === "string"
    && (event as any).message_id
    ? (event as any).message_id
    : null;

  // A completion whose task id names a DAG or standalone row keeps every step
  // below and touches no chat row: widening the close to it would terminalize
  // that row before its own authoritative result applied.

  // 1. Close this turn's shadow row, saying how the run that was occupying the
  // session ended.
  //
  // Before the gate, not after, because the gate now asks whether anything is
  // still occupying the session and this row is the obvious wrong answer to
  // that question. `closeChatRun` is safe to run first: with no message id it
  // only closes a row that is the single open one, so it cannot take a
  // concurrent run's row with it.
  // Runs this completion ended, for the notification outbox below.
  let endedRunIds: string[] = [];
  if (provenance !== "foreign") {
    const closed = await closeChatRun(
      sessionId,
      messageId ?? undefined,
      interrupted ? "cancelled" : runFailed ? "failed" : "completed",
      runFailed ? runFailureReason : undefined,
      {
        taskId: provenance ?? undefined, runClaim: runClaimOf(event),
        ...(runFailureMessage ? { failureMessage: runFailureMessage } : {}),
      },
    );
    endedRunIds = closed.length ? closed : (provenance ? [provenance] : []);
    // A zero match classifies the event; it is not a yes/no gate. This
    // delivery may be its own redelivery, in which case every step below is
    // still owed and each is idempotent -- but it may equally be a report the
    // row's holder superseded, and then releasing the gate, recording a turn
    // or draining the queue would overtake the holder whose own completion is
    // still coming.
    if (!closed.length && provenance) {
      const verdict = await completionAdmissibility(provenance, runClaimOf(event));
      if (verdict === "missing" || verdict === "superseded") {
        logger.info(
          { sessionId, messageId, taskId: provenance, verdict },
          "exec_complete.not_admissible_for_row",
        );
        return;
      }
      // `settled`: a report this row still admits, on a row something else
      // already terminalized. The close had no transition to splice its record
      // into -- see `retireDispatchReconcileForReport` -- so the record is made
      // here, where the discriminator the close lacks has just been computed
      // for a different purpose and would otherwise be thrown away. That is the
      // same mistake `resolveAmbiguousDispatch` was carrying one level down.
      //
      // The sweeper's own announcement is excluded explicitly. It arrives with
      // `provenance` null and so cannot reach this line today, but the reason
      // it must never retire anything -- the sweeper terminalized the row
      // itself, and its completion is not a worker's report -- belongs here
      // rather than being inherited from a check three functions away.
      if (event.completion_source !== "sweeper"
        && await retireDispatchReconcileForReport(provenance)) {
        logger.info(
          { sessionId, messageId, taskId: provenance },
          "exec_complete.retired_reconcile_for_closed_row",
        );
      }
    }
  }

  // The messages the turn has read are part of it. They go before the gate opens, which lets the queue be sent on.
  event = await settleSteered(sessionId, event);

  // 2. Hand the conversation back -- but only if this was the last run on it.
  //
  // The column is the gate: while it reads `running` every further message
  // parks in `claw_pending_messages`, and clearing it admits the next turn. It
  // used to clear unconditionally on any `exec_complete`, which is wrong as
  // soon as a session can carry more than one run. `interruptUnstartedChatRuns`
  // makes that ordinary: cancelling a queued doorbell row publishes a terminal
  // event for that row, and this statement then opened the gate over whatever
  // else was still executing -- including a fat run whose own interrupt went
  // out on core NATS and may never have been heard. The next message dispatched
  // on top of a live run.
  //
  // `queued` counts as occupying for the same reason it does in
  // `reapStuckSessions`: the turn is waiting, not finished. Neither state can
  // wedge the gate -- `reapExpiredQueuedRuns` bounds the first at
  // `RUN_QUEUE_MAX_SEC` and releases the session itself, and `reapStuckSessions`
  // is the backstop for the rest.
  //
  // The message-id exclusion is belt and braces. After the close above this
  // turn's row is terminal and cannot match anyway; it matters only if that
  // close found nothing, which is the one case where trusting the row state
  // alone would leave the session gated for ever.
  //
  // The id the event omitted is recovered from the row it names before the
  // gate is asked about it, because the gate is matched on ownership and an
  // unnamed completion would otherwise only ever match an unnamed gate.
  const gateTurn = messageId
    ?? (provenance && provenance !== "foreign" ? await turnOfChatRow(sessionId, provenance) : null);
  // Classified once, here. A sandbox-only run (the terminal's start) is not a
  // conversation turn, so after the gate is released and the run row closed --
  // the lifecycle -- none of the completion's side effects apply to it: no
  // transcript turns, summaries, memory, skill feedback or evolution, and no
  // run.completed / run.failed notification. Everything below that is such a
  // side effect is gated on this one answer, or follows the early return.
  const sandboxOnly = messageId !== null && await isSandboxOnlyRun(sessionId, messageId);
  // A save that follows this turn holds the session's queue until it is over (sessions/save-hold.ts).
  const workspaceSaveId = (event as Record<string, unknown>)[WORKSPACE_SAVE_PENDING_FIELD] === WORKSPACE_SAVE_PENDING
    && typeof (event as Record<string, unknown>)[WORKSPACE_SAVE_ID_FIELD] === "string"
    ? String((event as Record<string, unknown>)[WORKSPACE_SAVE_ID_FIELD])
    : null;
  const gateOpened = await releaseSessionGateIfLastRun(
    sessionId, gateTurn, Boolean(failed),
    provenance !== "foreign" ? provenance : null,
    workspaceSaveId,
  );

  // 3. Save conversation turns.
  await recordCompletionTurns(sessionId, event, messageId, stillHeld);

  // 4. Memory is written during the turn, through the API's checks (routes/internal-memory.ts). A Brain from
  // before that still sends what its save_memory buffered; it bypassed every check, so it is dropped.
  const legacyMemories = (event as any).memories_to_save;
  if (Array.isArray(legacyMemories) && legacyMemories.length) {
    logger.warn({ sessionId, count: legacyMemories.length }, "memory.legacy_save_dropped");
  }

  // 4 + 4.5. Skill writes (save_skill tool, skill_file mutations).
  // Gated by CLAW_USER_SKILLS_ENABLED, and kept only from a session the user's skills serve (`userSkillsServe`: the
  // same turns that are offered the tools). Otherwise: dropped, warned for audit.
  const skillsToSave = sandboxOnly ? [] : (event as any).skills_to_save || [];
  const skillFileMutations = sandboxOnly ? [] : (event as any).skill_file_mutations || [];
  const skillWrites = skillsToSave.length > 0 || skillFileMutations.length > 0;
  if (!CLAW_USER_SKILLS_ENABLED || (skillWrites && !(await userSkillsServe(sessionId, userId)))) {
    if (skillWrites) {
      logger.warn({
        sessionId,
        skills: skillsToSave.length,
        mutations: skillFileMutations.length,
      }, CLAW_USER_SKILLS_ENABLED ? "skill.write_skipped_session_not_served" : "skill.write_skipped_flag_off");
    }
  } else if (skillWrites) {
    // 4 + 4.5. A skill the user asked for in their own words (its request_quote) is saved now and shown with Undo; any other is a
    // draft the user confirms first, its file writes folded in (`assistant/skill-writes.ts`). Every check a user's save passes is
    // saveUserSkill's; a refusal is audited there.
    await completionPorts.handleWorkerSkillWrites(sessionId, userId, skillsToSave, skillFileMutations);
  }

  // 5. Check pending messages (synchronous — must not be delayed by LLM calls).
  //    pending_messages has no soft-delete; queue consumption is hard delete by design.
  //
  //    Only when step 2 actually opened the gate. The two steps used to agree
  //    for free: the release was unconditional, so reaching here meant the
  //    session was free by construction. Making the release conditional --
  //    which it must be, now that a session can carry more than one run --
  //    split them apart, and this step kept draining regardless.
  //
  //    That is how a cancelled doorbell starts a second concurrent turn: Stop
  //    cancels a queued row while a fat run is still executing, the cancelled
  //    row publishes its own terminal event, step 2 correctly holds the gate
  //    shut for the run that is still going, and this step dispatched the next
  //    parked message straight on top of it. `dispatchPendingMessage` ends by
  //    setting `agent_status = 'running'`, which it already was, so the overlap
  //    left no trace: two agent loops on one session and workspace, and a gate
  //    reading exactly what it read before.
  //
  //    A false here is not a dropped message. The run still occupying the
  //    session publishes its own completion, and that event drains this queue.
  if (!gateOpened) {
    logger.info({ sessionId, messageId }, "chat.pending_drain_deferred_session_busy");
  }
  //    Nor while this turn's workspace save is still running: the next turn would
  //    wait for the save on Brain's workspace lock, where its wait is bounded, and
  //    the save's `finished` drains it instead (sessions/save-hold.ts). The drain's
  //    claim refuses a held session too; this only says why in the log.
  if (gateOpened && workspaceSaveId) {
    logger.info({ sessionId, messageId, workspaceSaveId }, "chat.pending_drain_deferred_workspace_save");
  } else if (gateOpened) await drainOldestPendingMessage(sessionId, userId);

  if (sandboxOnly) {
    logger.info({ sessionId, messageId, failed }, "exec_complete.handled_sandbox_only");
    return;
  }

  // 6. Record skill effectiveness feedback (synchronous DB update, no LLM).
  //    Score: failed = -1, mixed quality = 0, clean success = +1.
  //
  //    Gated by CLAW_SKILL_AUTO_EVOLUTION_ENABLED — when OFF, no feedback is
  //    recorded and probation skills don't graduate. selected_skills/skills_used
  //    on the event are harmless to ignore: no skill is inlined into a turn
  //    (`request.skills` is no longer filled from the user's skills).
  if (CLAW_SKILL_AUTO_EVOLUTION_ENABLED) {
    //    Attribution rules (revised after the "no-disk-write" optimization broke
    //    the simple selected ∩ used model):
    //
    //      - skills WITH sub-files: must be both SELECTED and runtime-USED
    //        (cat .skills/NAME/SKILL.md or its sub-files). The agent has to
    //        actually load the supporting files for "used" to be a real signal.
    //      - skills WITHOUT sub-files: SELECTED is enough. SKILL.md is already
    //        inlined into the prompt; we don't write it to disk anymore, so the
    //        agent has no .skills/NAME/SKILL.md to cat — it physically cannot
    //        produce a runtime-used signal even when actively following the skill.
    //
    //    Multi-skill runs now record feedback for every primary skill (was:
    //    only single-skill runs). Same score per skill — imperfect attribution
    //    but vastly better than discarding the signal entirely.
    const skillsUsed = (event as any).skills_used || {};
    const selectedSkills = (event as any).selected_skills || [];
    const selectedList = Array.isArray(selectedSkills) ? (selectedSkills as string[]) : [];

    let primarySkills: string[] = [];
    let hasSubfiles = new Set<string>();
    if (selectedList.length) {
      const subfileRows = (await db.query(
        `SELECT DISTINCT s.skill_name
         FROM claw_skills s
         JOIN claw_skill_files f ON f.skill_id = s.id
         WHERE s.user_id = $1 AND s.skill_name = ANY($2)
           AND s.deleted_at IS NULL
           AND s.status IN ('active', 'probation')`,
        [userId, selectedList]
      )).rows;
      hasSubfiles = new Set(subfileRows.map((r: any) => r.skill_name));

      primarySkills = selectedList.filter(name => {
        if (!hasSubfiles.has(name)) return true;       // no sub-files → trust selection
        return !!skillsUsed[name];                     // has sub-files → require runtime read
      });
    }

    // Backfill skills_used for inline-only skills (no sub-files) so downstream
    // queries (shouldEvolveSkill, getSkillStats) can match them via the same
    // (data->'skills_used'->>name)::int = version pattern without SQL changes.
    // Use the current active version so version-scoped queries stay accurate.
    let skillsUsedPatched = false;
    const inlineSkills = selectedList.filter(n => !skillsUsed[n] && !hasSubfiles.has(n));
    if (inlineSkills.length) {
      const versionRows = (await db.query(
        `SELECT skill_name, version FROM claw_skills
         WHERE user_id = $1 AND skill_name = ANY($2)
           AND status = 'active' AND deleted_at IS NULL`,
        [userId, inlineSkills]
      )).rows;
      const versionMap = new Map(versionRows.map((r: any) => [r.skill_name, r.version]));
      for (const name of inlineSkills) {
        skillsUsed[name] = versionMap.get(name) ?? 1;
        skillsUsedPatched = true;
      }
    }
    if (skillsUsedPatched) {
      (event as any).skills_used = skillsUsed;
      if (eventRowId) {
        // The stored copy again, masked as the insert above masked it: `event` itself is the one the turn's handling reads.
        await db.query(`UPDATE claw_session_events SET data = $1 WHERE id = $2`, [redactStoredValue(event), eventRowId]);
      }
    }

    if (primarySkills.length >= 1) {
      const eventFailed = !!(event as any).failed;
      const turns = Number((event as any).turns) || 0;
      const errorCount = Number((event as any).error_count) || 0;
      let score: number;
      if (eventFailed) score = -1;
      else if (errorCount > 5 || turns > 25) score = 0;
      else score = 1;
      try {
        for (const name of primarySkills) {
          await completionPorts.recordSkillFeedback(userId, [name], score);
          await completionPorts.checkProbationGraduation(userId, name);
        }
      } catch (err) {
        logger.error({ err, sessionId }, "skill.feedback_failed");
      }
    }
  }

  // 7a. Best-effort background tasks (setImmediate fire-and-forget).
  //     These produce signal but losing one occurrence is acceptable —
  //     a summary will be regenerated on the next exec_complete, and
  //     pattern occurrences accumulate over many sessions.
  //     Pattern recording gated by CLAW_SKILL_AUTO_EVOLUTION_ENABLED. Summary
  //     stays unconditional. Memory is never extracted in the background.
  // A review someone asked of the owner learns nothing for the owner: no pattern, no skill evolution from what a stranger's pull request
  // made its model do (`github-review/review-profile.ts`). A session whose profile cannot be read is treated as one.
  // Nor does a session that a read-only service created: its turns are the service's work, and may not change how the person's own run.
  // It is not summarized either, which would call a model with the person's key.
  const readOnlyService = (await readOnlyServiceOfSession(sessionId).catch(() => "")) !== null;
  const learns = !readOnlyService && !(await reviewProfileSession(sessionId).catch(() => ({ userId: "" })));
  setImmediate(() => {
    if (!readOnlyService) completionPorts.maybeSummarize(sessionId, userId).catch(err =>
      logger.error({ err, sessionId }, "summarize_failed"));
    if (CLAW_SKILL_AUTO_EVOLUTION_ENABLED && learns) {
      completionPorts.maybeRecordTaskPattern(sessionId, userId, event).catch(err =>
        logger.error({ err, sessionId }, "skill.pattern_record_failed"));
    }
  });

  // 7b. Durable evolution job — replaces the old setImmediate(maybeEvolveSkill).
  //     Skill evolution is the highest-value background task and the most
  //     expensive to lose (LLM-decided multi-mutation batches), so it goes
  //     into a real DB-backed queue. marketplace/evolve-worker.ts polls and runs jobs
  //     with retries and crash recovery. Gated by CLAW_SKILL_AUTO_EVOLUTION_ENABLED.
  if (CLAW_SKILL_AUTO_EVOLUTION_ENABLED && learns) {
    try {
      await completionPorts.enqueueEvolutionJob(sessionId, userId, event as Record<string, unknown>);
    } catch (err) {
      logger.error({ err, sessionId }, "evolve.enqueue_failed");
    }
  }

  // 8. Notify subscribers that a run ended. Opt-in (flag and a subscription),
  //    and idempotent: the outbox row key is derived from the run, so a
  //    redelivered completion records nothing new. Not best-effort: a write that
  //    fails here does not fail the rest of the completion, but it is returned,
  //    stored with the completion's done-marker, and retried on redelivery until
  //    it is recorded (`processCompletionEvent`). Nothing else would ever send it.
  let owedNotice: RunFinished | undefined;
  if (CLAW_NOTIFICATIONS_ENABLED && !interrupted && endedRunIds.length) {
    const notice: RunFinished = {
      sessionId,
      taskIds: endedRunIds,
      outcome: runFailed ? "failed" : "completed",
      ...(runFailed ? { failureReason: runFailureReason } : {}),
      ...(runFailed && runFailureMessage ? { failureMessage: runFailureMessage } : {}),
    };
    try {
      await completionPorts.recordRunFinished(notice);
    } catch (err) {
      logger.error({ err, sessionId }, "notification.record_failed");
      owedNotice = notice;
    }
  }

  // 8b. An assistant turn the gateway refused for want of a key binding is run again, once, on the fallback model
  //     (`assistant/model-fallback.ts`, model choice on only). It is not over for the user, so 9 and 9b record nothing of it.
  let rerun = false;
  if (CLAW_ASSISTANT_ENABLED && failed && !interrupted && endedRunIds.length) {
    try {
      rerun = await completionPorts.rerunOnFallback({
        sessionId,
        runIds: endedRunIds,
        messageId: messageId ?? undefined,
        failed: Boolean(failed),
        interrupted: Boolean(interrupted),
        finalText: typeof (event as any).final_text === "string" ? (event as any).final_text : undefined,
        failureReason: typeof failure_reason === "string" ? failure_reason : undefined,
      }) === "rerun";
    } catch (err) {
      logger.error({ err, sessionId }, "assistant.model_fallback_failed");
    }
  }

  // 8b. A request an item's worker was still waiting on when its run ended is over with the run: an aborted wait sends no
  //     decision (`assistant/holds.ts`). Before 9, so the turn's end reads the release as the run's last word. Best-effort:
  //     the assistant sweep releases what this misses.
  if (CLAW_ASSISTANT_ENABLED && endedRunIds.length) {
    try {
      await completionPorts.releaseRunHolds(sessionId, endedRunIds);
    } catch (err) {
      logger.error({ err, sessionId }, "assistant.run_hold_release_failed");
    }
  }

  // 9. A worker's turn that ended without telling the assistant anything it must act on becomes a report
  //    of its own (ready, or failed), so an accepted item is never one that just stopped. Best-effort here
  //    and not allowed to be the only line: the assistant sweep records a run whose end this lost.
  if (CLAW_ASSISTANT_ENABLED && !interrupted && endedRunIds.length && !rerun) {
    try {
      await completionPorts.recordWorkerTurnEnd({
        sessionId,
        runIds: endedRunIds,
        failed: Boolean(failed),
        interrupted: Boolean(interrupted),
        finalText: typeof (event as any).final_text === "string" ? (event as any).final_text : undefined,
        failureReason: failed ? String(failure_reason ?? "agent_error") : undefined,
      });
    } catch (err) {
      logger.error({ err, sessionId }, "assistant.turn_end_failed");
    }
  }
  // 9b. A router turn that answered the user in plain text and said nothing: the text is what it meant to say. One that
  //     failed or was stopped and said nothing: the user is told it did not go through. A fault is tried again, a few
  //     times over a few seconds -- long enough to outlast a database failover, whose first seconds are exactly when a
  //     model's `say` fails and its turn ends here -- and is not allowed to fail the completion, which is stored and
  //     processed by now. Delivering twice is not a risk: a retry finds what the first attempt stored.
  if (CLAW_ASSISTANT_ENABLED && endedRunIds.length && !rerun) {
    const unsaid = {
      sessionId,
      runIds: endedRunIds,
      messageId: messageId ?? undefined,
      failed: Boolean(failed),
      interrupted: Boolean(interrupted),
      fromSweeper: (event as any).completion_source === "sweeper",
      finalText: typeof (event as any).final_text === "string" ? (event as any).final_text : undefined,
      answerText: typeof (event as any).answer_text === "string" ? (event as any).answer_text : undefined,
      failureReason: failed && typeof failure_reason === "string" ? failure_reason : undefined,
    };
    for (let attempt = 1; ; attempt += 1) {
      try {
        await completionPorts.deliverUnsaidAnswer(unsaid);
        break;
      } catch (err) {
        if (attempt >= UNSAID_ANSWER_ATTEMPTS) {
          logger.error({ err, sessionId, runIds: endedRunIds, attempts: attempt }, "assistant.unsaid_answer_failed");
          break;
        }
        logger.warn({ err, sessionId, attempt }, "assistant.unsaid_answer_retry");
        await new Promise((resolve) => setTimeout(resolve, unsaidAnswerRetryDelayMs * attempt));
      }
    }
  }
  // 9c. A router turn whose message stated a way the user always works, and that saved or drafted no skill: the platform drafts one,
  //     with its card (`skill-auto-draft.ts`), rather than leave the suggestion to the model. In the background: it is a model call,
  //     and the completion is not held for it.
  if (CLAW_ASSISTANT_ENABLED && CLAW_USER_SKILLS_ENABLED && endedRunIds.length && !rerun && !failed && !interrupted && messageId) {
    void completionPorts.maybeAutoDraft({ sessionId, userId, messageId })
      .catch((err) => logger.error({ err, sessionId }, "assistant.skill_auto_draft_failed"));
  }

  // 9d. A router turn that answered the user's own message: a guess of what one of their seats is for, waiting, is put to them on a
  //     card (`seats.ts`), one at a time and a few a day. In the background, as the skill draft is.
  if (CLAW_ASSISTANT_ENABLED && seatsAnywhere() && endedRunIds.length && !rerun && !failed && !interrupted && messageId) {
    void completionPorts.maybeSeatCard({ sessionId, userId, messageId })
      .catch((err) => logger.error({ err, sessionId }, "assistant.seat_card_failed"));
  }

  logger.info({ sessionId, failed, userId }, "exec_complete.handled");
  return owedNotice;
}

/** How often a router turn's unsaid answer is tried when delivering it faults, and the first pause between tries. */
const UNSAID_ANSWER_ATTEMPTS = 3;
let unsaidAnswerRetryDelayMs = 2_000;
/** For tests: the pause between tries of an unsaid answer. */
export function setUnsaidAnswerRetryDelayForTest(ms: number): void {
  unsaidAnswerRetryDelayMs = ms;
}

const SUMMARIZE_THRESHOLD = 80_000;
const KEEP_RECENT = 50_000;

/**
 * What the queued row asked for, resolved against the plugin and the defaults.
 *
 * Resolution chain, in order: the pending row, then the plugin row, then the
 * database default. `claw_pending_messages.resources` holds the request body's
 * `resource` object; the column name is older than the field name.
 */
function resolvePendingRequestShape(
  pending: Record<string, unknown>,
  fallbacks: {
    pluginImage: string | undefined;
    pluginResource: Record<string, unknown> | undefined;
    defaultImage: string | undefined;
    defaultResource: Record<string, unknown> | undefined;
  },
): {
  finalSandboxImage: string | undefined;
  finalResources: Record<string, unknown>;
  pendingTimeout: number | undefined;
} {
  const requestImage = typeof pending.image === "string" && pending.image.trim() !== ""
    ? pending.image.trim()
    : undefined;
  const requestResource = asJsonObject(pending.resources);
  const timeout = pending.timeout !== undefined && pending.timeout !== null
    ? Number(pending.timeout)
    : NaN;
  return {
    finalSandboxImage: requestImage || fallbacks.pluginImage || fallbacks.defaultImage,
    finalResources: requestResource || fallbacks.pluginResource || fallbacks.defaultResource || {},
    pendingTimeout: Number.isFinite(timeout) ? Math.trunc(timeout) : undefined,
  };
}

/**
 * Dispatch the next message parked behind this session, if there is one and the session is free.
 *
 * Extracted from the completion handler rather than duplicated, because the
 * sweeper has to be able to run exactly this path: a dispatch that fails
 * before execution emits no completion, so a session idled by publish-failure
 * cleanup with a row still in the queue has no trigger left and that turn is
 * parked for ever. Every caller drains through the session's claim
 * (`withPendingDrainClaim`), which is what keeps two of them from starting two turns.
 */
export async function drainOldestPendingMessage(
  sessionId: string,
  userId: string,
): Promise<void> {
  await withPendingDrainClaim(sessionId, () => drainNextPendingMessage(sessionId, userId));
}

async function drainNextPendingMessage(sessionId: string, userId: string): Promise<void> {
  // `session_model` is read with the row rather than stored on it: the message
  // may have waited behind a long turn, and the model that applies is the one the
  // session has when the message is sent on, which is what a change "from the next
  // turn" means for a turn that was already parked.
  //
  // A worker's report queued for the assistant waits behind what its user sent: the user is waiting for an answer,
  // and the report is on the board already, where the turn answering the user reads it.
  const pending = (await db.query(
  "SELECT id, content, user_id, plugin_id, tool_ids, workspace_id, platform_key, llm_api_key, credentials_blob, image, resources, timeout, user_env, session_env, topology, tools_allowlist, files, steer, mcp_servers, credential_expires_at, (SELECT model FROM claw_sessions WHERE session_id = claw_pending_messages.session_id AND deleted_at IS NULL) AS session_model, (SELECT effort FROM claw_sessions WHERE session_id = claw_pending_messages.session_id AND deleted_at IS NULL) AS session_effort, (SELECT config->'repo' FROM claw_sessions WHERE session_id = claw_pending_messages.session_id AND deleted_at IS NULL) AS session_repo, (SELECT config->'placement' FROM claw_sessions WHERE session_id = claw_pending_messages.session_id AND deleted_at IS NULL) AS session_placement FROM claw_pending_messages WHERE session_id = $1 ORDER BY starts_with(content, $2), created_at LIMIT 1",
  [sessionId, WORK_EVENT_PREFIX],
)).rows[0];

if (pending) {
  try {
    await dispatchQueuedRow(sessionId, userId, pending);
  } catch (err) {
    // A failed send is counted on the row, and past its bound the row is moved
    // out of the queue (tasks/pending-quarantine.ts). Until then the failure is
    // raised exactly as before, for the nak or the next sweeper tick to retry;
    // once the row has left, nothing is owed to it here and the drain claim
    // goes straight on to the next message instead of failing the whole drain.
    const verdict = await recordPendingDrainFailure({
      sessionId, pendingId: Number(pending.id), userId: pending.user_id || userId,
      content: typeof pending.content === "string" ? pending.content : "",
    }, err);
    if (verdict !== "quarantined") throw err;
  }
}
}

/** Send one queued row on: the body of a drain, once the row has been read. */
async function dispatchQueuedRow(
  sessionId: string,
  userId: string,
  pending: Record<string, any> & { id: number | string },
): Promise<void> {
  {
  // A review someone asked of the session's owner runs only while the owner still lets others act for them, asked now, and while its
  // turn budget has room; otherwise it is halted here and nothing is sent (`gateRequestedReviewTurn`).
  if (!(await (await import("../assistant/review-items.js")).gateRequestedReviewTurn(sessionId))) return;
  const pendingUserId = pending.user_id || userId;
  // As the immediate path composes it (sessions/dispatch.ts): the sender's words, then where the files sent with them are.
  const files = parseChannelContext({ files: pending.files }).files;
  const prompt = pending.content + workerFilesNote(files);
  const history = await buildMessages(sessionId, prompt, pendingUserId);

  // Asked now, as the immediate path asks it: whose session it is and what the user's skills are when the turn is sent on.
  const pendingUserSkills = await userSkillsForTurn(sessionId, pendingUserId);
  const rawTools = pending.tool_ids;
  const toolIds: number[] = Array.isArray(rawTools)
    ? rawTools.map((x) => Number(x)).filter((n) => Number.isFinite(n))
    : [];
  const pid = pending.plugin_id;
  const pluginId =
    pid !== undefined && pid !== null && pid !== "" ? Number(pid) : undefined;
  const wsidRaw = pending.workspace_id;
  const workspaceId =
    typeof wsidRaw === "string" && wsidRaw.trim() !== "" ? wsidRaw.trim() : undefined;

  // Default resource row for cpu/memory/gpu/ephemeralStorage + image.
  const defaultResourceRow = await MarketplaceDb.resourceFirstByType("default");
  const defaultResource = asJsonObject(defaultResourceRow?.resource);
  const defaultImage = String(defaultResourceRow?.image ?? "").trim() || undefined;
  let pluginImage: string | undefined;
  let pluginResource: Record<string, unknown> | undefined;
  // What the immediate path attaches (`undefined` = the message names no plugin).
  // A message that names a plugin and leaves this out reaches Brain with
  // `plugin_id` set and no tool list, so Brain loads nothing from the plugin
  // and holds every bash command.
  let pluginTools: unknown[] | null | undefined;
  if (pluginId !== undefined && Number.isFinite(pluginId)) {
    try {
      // The session owner's own view. The roles of whoever sent this message
      // are not stored on the queue row and are not guessed at here, so the
      // admin override the immediate path applies is not applied: this can
      // only ever show the owner less than the immediate path would.
      const plugin = await resolveTaskPlugin(pluginId, pendingUserId, false);
      pluginTools = plugin.tools;
      pluginImage = plugin.image;
      pluginResource = plugin.resource;
    } catch (err) {
      // Not undefined: that would say the message named no plugin. Null says
      // the tool list could not be had, and Brain fails closed on it.
      pluginTools = null;
      logger.warn({ err, sessionId, pluginId }, "pending.plugin_resource_resolve_failed");
    }
  }
  const { finalSandboxImage, finalResources, pendingTimeout } = resolvePendingRequestShape(
    pending, { pluginImage, pluginResource, defaultImage, defaultResource },
  );

  // Same pairing as routes/sessions.ts immediate dispatch: tool_ids vs plugin_id (XOR at runtime; both keys for compat).
  // user_env snapshot frozen on the row at POST /messages time (see
  // routes/sessions.ts). Forward verbatim to Brain via ExecuteRequest.user_env.
  const pendingUserEnv =
    pending.user_env && typeof pending.user_env === "object" && !Array.isArray(pending.user_env)
      ? (pending.user_env as Record<string, string>)
      : undefined;
  const pendingSessionEnv =
    pending.session_env && typeof pending.session_env === "object" && !Array.isArray(pending.session_env)
      ? (pending.session_env as Record<string, string>)
      : undefined;
  const pendingMessageId = queuedMessageId(pending.id as number);
  const task: Record<string, unknown> = {
    session_id: sessionId,
    message_id: pendingMessageId,
    prompt,
    history,
    memory_enabled: (await memoryAccess(sessionId, pendingUserId)).serves,
    skill_evolution_enabled: CLAW_SKILL_AUTO_EVOLUTION_ENABLED,
    user_id: pendingUserId,
    llm_api_key: typeof pending.llm_api_key === "string" ? pending.llm_api_key : "",
    platform_key: typeof pending.platform_key === "string" ? pending.platform_key : "",
    tool_ids: toolIds.length ? toolIds : undefined,
    plugin_id: pluginId !== undefined && Number.isFinite(pluginId) ? pluginId : undefined,
    ...(pluginTools !== undefined ? { plugin_tools: pluginTools } : {}),
    workspace_id: workspaceId,
    sandbox_image: finalSandboxImage,
    resources: finalResources,
    timeout: pendingTimeout,
    user_env: pendingUserEnv && Object.keys(pendingUserEnv).length ? pendingUserEnv : undefined,
    session_env: pendingSessionEnv && Object.keys(pendingSessionEnv).length ? pendingSessionEnv : undefined,
    topology: asJsonObject(pending.topology),
    ...(Array.isArray(pending.tools_allowlist) && pending.tools_allowlist.length ? { tools_allowlist: pending.tools_allowlist } : {}),
  };
  applyTurnUserSkills(task, pendingUserSkills);
  const promptImages = promptImagesOf(files);
  if (promptImages.length) task.prompt_images = promptImages;
  // Same rule as the immediate path in sessions/dispatch.ts: no field at all for
  // a session with no choice, so Brain falls back on its own default.
  const pendingModel = sessionModelFromRow({ model: pending.session_model });
  if (pendingModel) task.model = pendingModel;
  const pendingEffort = sessionEffortFromRow({ effort: pending.session_effort });
  if (pendingEffort) task.effort = pendingEffort;
  // The session's bound repository, as the immediate path attaches it.
  const pendingRepo = sessionRepoFromRow({ repo: pending.session_repo }, sessionId);
  if (pendingRepo) task.repo = pendingRepo;
  // Where the session's sandboxes may run, as the immediate path attaches it.
  const pendingPlacement = sessionPlacementFromRow({ placement: pending.session_placement }, sessionId);
  if (pendingPlacement) task.placement = pendingPlacement;
  const credentialsReadable = await applyPendingCredentials(task, pending, {
    sessionId, userId: pendingUserId, messageId: pendingMessageId,
  });
  // A queued turn is a run like any other, so it gets the same row, lease and
  // workspace binding the immediate path gives one. Without them a replayed
  // turn is invisible to lease-based recovery: its worker can die and no
  // sweep reclaims it, because there is no row saying it was ever owned.
  if (credentialsReadable && pending.steer) task.steerable = steerableBy(task.platform_key);
  const readOnly = isReadOnlyCredential(task.platform_key);
  if (readOnly) {
    task.mcp_servers = pending.mcp_servers ?? undefined;
    applyReadOnlyTurn(task);
  }
  if (credentialsReadable) await dispatchPendingMessage({
    sessionId,
    pendingId: pending.id,
    userId: pendingUserId,
    messageId: pendingMessageId,
    prompt,
    workspaceId,
    pluginId: pluginId !== undefined && Number.isFinite(pluginId) ? pluginId : undefined,
    sandboxImage: readOnly ? undefined : finalSandboxImage,
    credentialExpiresAt: pending.credential_expires_at ?? undefined,
    task,
  });
}
}

async function maybeSummarize(sessionId: string, userId: string): Promise<void> {
  const totalTokens = (await db.query(
    "SELECT COALESCE(SUM(token_count), 0) as total FROM claw_conversation_turns WHERE session_id = $1 AND deleted_at IS NULL",
    [sessionId],
  )).rows[0].total;

  if (totalTokens < SUMMARIZE_THRESHOLD) return;

  // Find split point
  const turns = (await db.query(
    "SELECT turn_index, token_count FROM claw_conversation_turns WHERE session_id = $1 AND deleted_at IS NULL ORDER BY turn_index DESC",
    [sessionId],
  )).rows;

  let keep = 0, splitIdx = (turns[0]?.turn_index || 0) + 1;
  for (const t of turns) {
    keep += t.token_count || 0;
    if (keep > KEEP_RECENT) { splitIdx = t.turn_index; break; }
  }

  const toSummarize = (await db.query(
    "SELECT role, content, is_placeholder FROM claw_conversation_turns WHERE session_id = $1 AND deleted_at IS NULL AND turn_index < $2 ORDER BY turn_index",
    [sessionId, splitIdx],
  )).rows;

  if (!toSummarize.length) return;
  const placeholderCount = toSummarize.filter((turn) => turn.is_placeholder).length;

  // LLM-powered summarization with fallback to concatenation
  let summary: string;
  try {
    const conversationText = toSummarize
      .map((t: any) => `${t.role}: ${(t.content || "").slice(0, 500)}`)
      .join("\n");
    const result = await callMemoryLLM<{ summary: string }>(
      userId,
      `Summarize the following conversation into a concise summary (max 500 words). Focus on: key decisions made, problems solved, important context established, and any unresolved issues.\n\nConversation:\n{conversation}\n\nReturn JSON: { "summary": "..." }`,
      { conversation: conversationText },
    );
    summary = result.summary;
  } catch (err) {
    logger.warn({ err, sessionId }, "summarize.llm_fallback");
    summary = toSummarize.map((t: any) => `${t.role}: ${(t.content || "").slice(0, 300)}`).join("\n");
  }

  if (!await publishSummaryIfCurrent(sessionId, summary, splitIdx, placeholderCount)) {
    logger.info({ sessionId, splitIdx }, "summarize.publication_deferred");
    return;
  }

  logger.info({ sessionId, splitIdx, summaryLen: summary.length }, "summarized");
}
