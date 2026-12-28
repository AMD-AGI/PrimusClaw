// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The notification outbox: durable, at-least-once webhook delivery.
 *
 * An event becomes one row per matching subscription. `(event_id,
 * subscription_id)` is unique, and `event_id` is derived from what happened
 * rather than generated, so recording the same completion twice -- a redelivered
 * `exec_complete` -- stores it once, and a receiver that sees the same
 * `X-Claw-Event-Id` twice can drop the second.
 *
 * Delivery claims due rows with `FOR UPDATE SKIP LOCKED`, the same shape as the
 * skill-evolution worker, so any number of replicas can run the loop. A claim
 * pushes `next_attempt_at` a lease into the future, which is what makes a
 * replica that dies mid-send hand the row back instead of stranding it.
 *
 * Order is not a promise across claims: each process sends the rows it claimed
 * in id order per subscription, but two replicas can claim different rows of one
 * subscription at the same moment and send them side by side, and a row that
 * failed goes again after rows written later. A receiver that needs an order
 * reads it from the event (`occurred_at`), not from when the event arrived.
 */
import { createHash, randomUUID } from "node:crypto";
import pino from "pino";
import { storableJson, storableText } from "@claw/utils";
import { CLAW_ASSISTANT_ENABLED, NOTIFY_LINK_BASE, NOTIFY_MIN_RUN_SECONDS, NOTIFY_WEBHOOK_ALLOWED_HOSTS } from "../config.js";
import { decryptUserEnvValue } from "../crypto/user-env.js";
import { db, type Querier } from "../infra/db.js";
import { metrics, type NotificationOutboxHealth } from "../infra/metrics.js";
import { redactPublicJson, sandboxServerOf } from "../events/redaction.js";
import { approvalTarget, redactCommandSecrets } from "./approval-target.js";
import { SERVICE_NOTICE_EVENT_TYPE, type NotificationEventType, type NotificationPayload, type OutboundPayload } from "@claw/protocol";
import { EVENT_ID_HEADER, SIGNATURE_HEADER, TIMESTAMP_HEADER, signPayload } from "./signing.js";
import { answerOf, httpTransport, type Transport } from "./transport.js";
import { routeToSurface } from "./surfaces.js";
import { guardWebhookUrl, parseAllowedHosts, type Resolver } from "./url-guard.js";

const logger = pino({ name: "notification-outbox" });

/** Seconds to wait after the Nth failed attempt; the last step repeats. */
export const RETRY_BACKOFF_SECONDS = [1, 5, 30, 300];
/**
 * The longest wait of a subscription's probe: its oldest row that has failed, after a failure that says the receiver is down
 * rather than refusing (a connection error, a timeout, a 5xx, 408, 429). The other rows keep the backoff above, and go out the
 * moment the probe gets a 2xx (`releaseWaiting`). Without it a receiver that was down for more than about 40 s -- a pod rolled
 * with the Recreate strategy -- heard nothing until the 300 s step ran out: every notice of the outage came five minutes late.
 * One row per failing subscription, so a receiver down for a day is asked once every `PROBE_SECONDS`, not once per row.
 */
export const PROBE_SECONDS = 15;
/** A row that has not been delivered this long after it was created is dropped. */
export const GIVE_UP_AFTER_HOURS = 24;
/**
 * A subscription that has not had a single delivery succeed for this long is
 * disabled. Measured in time rather than attempts: attempts pile up quickly
 * across queued events, and the retry window is what promises a receiver that is
 * down for a few hours loses nothing.
 */
export const SUBSCRIPTION_DISABLE_AFTER_HOURS = GIVE_UP_AFTER_HOURS;
/**
 * How many times the receiver may refuse a row (`refusedForGood`) while it keeps taking the subscription's other rows before the
 * row is quarantined. Each such failure is one after which the receiver delivered something else (`recordFailure`), so a
 * receiver that is down -- which takes nothing -- never quarantines a row, and nor does one that refuses everything (a wrong
 * secret): the retry window above is what covers those. A row refused five times in between the receiver's successes is one the
 * receiver cannot take, and retrying it for the rest of the day sends the same doomed request every five minutes.
 *
 * Only a refusal counts, never a 5xx, a timeout or a connection error. The personal agent answers 503 for an event it cannot
 * take *yet* while it takes the others: a run's end while that chat's turn is still answering (`turn_in_progress`, for up to
 * the turn's 32-minute deadline), a copy another worker is sending (`in_progress`), a send to the chat that failed
 * (`send_failed`) -- `personal-agent/packages/runtime/src/http/claw-events.ts`. Counted, such a row was quarantined in under a
 * minute of a busy chat, and the person never heard how their run ended. A 5xx row keeps the retry window.
 */
export const QUARANTINE_AFTER_ISOLATED_FAILURES = 5;
/**
 * And how long the receiver must have been refusing the row (from the first refusal of an unbroken run of them) before it is quarantined. Five isolated
 * refusals take about ten minutes of the backoff above, and that is as long as a rolling deploy of the receiver can last: a
 * backend that is still the old version may refuse an event the new one takes, and a row that kept landing on it would be set
 * aside for a refusal that was the deploy's, not the event's. An hour of refusals across the receiver's own successes is not a
 * rollout. A single answer never quarantines a row, a 422 included: one status code from one backend is not proof.
 */
export const QUARANTINE_AFTER_REFUSING_MINUTES = 60;

/** Longer than the slowest group of sequential sends in one claimed batch. */
const CLAIM_LEASE_SECONDS = 120;
const CLAIM_BATCH = 10;
/**
 * How long a row that replaces or amends an earlier message of its turn (`replaces`, `amends`: the answer that takes the place of the
 * server's "on it") waits while that message is not yet taken. Two replicas send one subscription's rows side by side (see the top of
 * this file), so an answer written 1.2 s after its "on it" was sent while the receiver was still taking the "on it": the receiver knew
 * no message to put it in place of, showed it as a message of its own, and then showed the "on it" after it (release gate, claw 0.7.0
 * post gate: "on it" claimed 05:24:10.720 and taken at 12.166, the answer claimed 11.935 and taken at 12.030). Longer than the slowest
 * first delivery measured (2.7 s); a message still not taken by then is sent past, as before.
 */
export const REPLACED_WAIT_MS = 3_000;
const REPLACED_POLL_MS = 100;
const SUMMARY_MAX = 500;

// The payloads are the HTTP API's contract, defined in @claw/protocol (`claw-api/notifications.ts`) so that the receivers of these
// events share them; re-exported here so the API's own modules keep one import path.
export type { ApprovalInfo, HeldQuestion, NotificationEventType, NotificationPayload, OutboundPayload } from "@claw/protocol";

/** Same inputs, same id: the receiver's dedup key. */
export function deterministicEventId(type: string, sessionId: string, taskId: string): string {
  const h = createHash("sha256").update(`${type}\u0000${sessionId}\u0000${taskId}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

export function clipSummary(text: string): string {
  const redacted = String(redactPublicJson(text) ?? "");
  return redacted.length > SUMMARY_MAX ? `${redacted.slice(0, SUMMARY_MAX - 1)}…` : redacted;
}

/**
 * How long a run ran, in seconds, across every claim of it.
 *
 * Not `completed_at - started_at`: a run a draining brain hands back (`releaseClaim`) or a reaper requeues has its
 * `started_at` cleared, and the claim that resumes it stamps a new one. Measured from there, a 70-second run taken over
 * three seconds before its end ran three seconds, and was not announced as a long run at all (a release:
 * the run's `run.completed` was never recorded, so the chat that started it never heard it end). The row's
 * run-time anchor (`run_time_epoch_at`, stamped once) and the queue time banked across every requeue
 * (`queued_ms_accrued`) give the run's whole life minus its time in the queue, which is what `started_at` measured
 * for a run claimed once. A row from before the anchor existed keeps the old measure.
 */
const RUN_SECONDS_SQL = `CASE WHEN t.run_time_epoch_at IS NOT NULL
              THEN EXTRACT(EPOCH FROM (COALESCE(t.completed_at, NOW()) - t.run_time_epoch_at)) - t.queued_ms_accrued / 1000.0
              ELSE EXTRACT(EPOCH FROM (COALESCE(t.completed_at, NOW()) - COALESCE(t.started_at, t.created_at))) END`;

/**
 * Whether the session `s` is the one a review item runs in (`claw_work_items.worker_session_id`): its completion is told by the review.
 * The table is the assistant's, so without the assistant no session is one.
 */
const REVIEW_ITEM_SESSION_SQL = CLAW_ASSISTANT_ENABLED
  ? "EXISTS (SELECT 1 FROM claw_work_items w WHERE w.worker_session_id = s.session_id AND w.kind = 'review')"
  : "FALSE";

export interface RunFinished {
  sessionId: string;
  taskIds: string[];
  outcome: "completed" | "failed";
  failureReason?: string;
  /** What the run failed with, for a person (the platform's account of a sandbox it did not provide). */
  failureMessage?: string;
}

/** A failed run's summary: its code, and what it failed with when that is known. */
export function failureSummary(reason: string | undefined, message: string | undefined): string {
  const code = String(reason ?? "").trim();
  const text = String(message ?? "").trim();
  if (!text || text === code) return clipSummary(code);
  return clipSummary(code ? `${code}: ${text}` : text);
}

/**
 * Record notifications for runs that just finished.
 *
 * Which runs: those started by a trigger (the session carries `trigger_id`),
 * and those in a session that opted in with `config.notify_on_finish === true`
 * and ran at least `NOTIFY_MIN_RUN_SECONDS`. A short interactive turn is not
 * announced, or every chat message would push one, and a session that did not
 * opt in is never announced as a long run, or every API-created session of a
 * shared account would. The session of a review item is announced only when
 * its run failed.
 *
 * Returns how many outbox rows were newly written.
 */
export async function recordRunFinished(input: RunFinished): Promise<number> {
  if (!input.taskIds.length) return 0;
  const rows = (await db.query(
    `SELECT t.task_id, t.metadata->>'message_id' AS message_id, s.user_id, s.name, s.config->>'trigger_id' AS trigger_id,
            (s.config->'notify_on_finish' = 'true'::jsonb) AS notify_on_finish,
            ${REVIEW_ITEM_SESSION_SQL} AS review_session,
            COALESCE(t.completed_at, NOW()) AS finished_at,
            ${RUN_SECONDS_SQL} AS seconds
       FROM claw_tasks t JOIN claw_sessions s ON s.session_id = t.session_id
      WHERE t.session_id = $1 AND t.task_id = ANY($2)`,
    [input.sessionId, input.taskIds],
  )).rows;
  const type: NotificationEventType = input.outcome === "failed" ? "run.failed" : "run.completed";
  let written = 0;
  for (const row of rows) {
    if (!row.user_id || row.user_id === "default") continue;
    // The session of a review item does not announce that its run completed: the review's outcome is told by the review itself (the
    // requester's end line, the reviewer's summary), and the card said nothing beyond that (38 of 39 were the end line again).
    // Its failure is still announced, and so is the completion of a session bound to a pull request that no item backs.
    if (type === "run.completed" && row.review_session === true) continue;
    const sources: string[] = [];
    if (row.trigger_id) sources.push("trigger");
    if (row.notify_on_finish === true && Number(row.seconds) >= NOTIFY_MIN_RUN_SECONDS) sources.push("long_run");
    if (!sources.length) continue;
    // On the surface the owner wrote from last (`routeToSurface`): nobody's message in the chat is answered by a run's end.
    const subs = await routeToSurface(db.query, row.user_id, (await db.query(
      `SELECT subscription_id, surface FROM claw_notification_subscriptions
        WHERE owner_user_id = $1 AND enabled AND $2 = ANY(event_types) AND sources && $3::text[]`,
      [row.user_id, type, sources],
    )).rows as Array<{ subscription_id: string; surface: string }>);
    if (!subs.length) continue;
    const eventId = deterministicEventId(type, input.sessionId, row.task_id);
    const name = String(row.name || "").trim();
    const payload: NotificationPayload = {
      event_id: eventId,
      type,
      occurred_at: new Date(row.finished_at).toISOString(),
      user_id: row.user_id,
      session_id: input.sessionId,
      task_id: row.task_id,
      message_id: row.message_id || null,
      trigger_id: row.trigger_id ?? null,
      title: `${type === "run.failed" ? "Run failed" : "Run completed"}${name ? `: ${name}` : ""}`.slice(0, 200),
      summary: type === "run.failed" ? failureSummary(input.failureReason, input.failureMessage) : "",
      link: `${NOTIFY_LINK_BASE}/sessions/${input.sessionId}`,
    };
    written += await enqueue(eventId, subs, payload);
  }
  return written;
}

const direct: Querier = (text, params) => db.query(text, params);

/**
 * One outbox row per subscription; a row that already exists (same event, same
 * subscription) is left alone. `q` lets a caller write the rows in the transaction
 * that records what they announce.
 */
export async function enqueue(
  eventId: string,
  subs: Array<{ subscription_id: string }>,
  payload: OutboundPayload,
  q: Querier = direct,
  hold?: { status: string; seconds: number },
): Promise<number> {
  let written = 0;
  // What the database cannot store -- a NUL, a lone surrogate, in text a run or a model produced -- would fail this insert, and
  // the caller's whole transaction with it, every time it is retried (`@claw/utils` storableJson): each becomes U+FFFD instead.
  const body = JSON.stringify(storableJson(payload));
  const holdStatus = hold?.status === undefined ? null : storableText(hold.status);
  for (const sub of subs) {
    // A held row is not due until `seconds` from now, and says so in `last_status` (`assistant/say-hold.ts`): whoever holds it
    // releases it (due now) or drops it before then.
    const r = await q(
      `INSERT INTO claw_notification_outbox (event_id, subscription_id, payload, next_attempt_at, last_status)
       VALUES ($1, $2, $3::jsonb, NOW() + make_interval(secs => $4), $5) ON CONFLICT (event_id, subscription_id) DO NOTHING`,
      [storableText(eventId), sub.subscription_id, body, hold?.seconds ?? 0, holdStatus],
    );
    written += r.rowCount ?? 0;
  }
  return written;
}

/** How long Brain waits for a decision when the request does not say (HITL_DECISION_TIMEOUT_MS's default). */
const APPROVAL_DEFAULT_WAIT_MS = 300_000;
/** A decision window longer than this is not believed. */
const APPROVAL_MAX_WAIT_MS = 24 * 3_600_000;
const TITLE_MAX = 200;

const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/**
 * When Brain began waiting for a person on this request (`permissionRequest`, `userQuestion`), and when it stops: epoch
 * milliseconds. The wait began when Brain emitted the event. A timestamp in the future can only be clock skew: the wait
 * began now. A timestamp in the past is a late delivery (a consumer that fell behind, a redelivery) and is kept, so the
 * expiry is the one Brain is working to.
 */
export function waitWindow(event: Record<string, unknown>, clock: number): { startedAt: number; expiresAt: number } {
  const emittedAt = Number(event.ts);
  const startedAt = Number.isFinite(emittedAt) && emittedAt > 0 ? Math.min(emittedAt, clock) : clock;
  const waitMs = Number(event.timeout_ms);
  const waitWindowMs = Number.isFinite(waitMs) && waitMs > 0 && waitMs <= APPROVAL_MAX_WAIT_MS ? waitMs : APPROVAL_DEFAULT_WAIT_MS;
  return { startedAt, expiresAt: startedAt + waitWindowMs };
}

/**
 * Record a notification for a tool call that is held for a person's decision.
 *
 * Fed by the `permissionRequest` event Brain emits when it starts waiting. The
 * same opt-in as run notifications -- a session started by a trigger, or one
 * created with `config.notify_on_finish: true` -- and the same subscriptions,
 * except that a subscription must also list `approval.requested` in its
 * `event_types` (the default is still the two run events, so an existing receiver
 * is not sent a type it never asked for). `NOTIFY_MIN_RUN_SECONDS` does not apply:
 * a person who is not looking at the run is the very case an approval push is for,
 * and a short run can be the one that is waiting.
 *
 * A request whose wait window has already passed when the event is consumed is not
 * announced (see below); this holds back nothing a person could still act on.
 *
 * Idempotent: the event id is derived from (type, session, tool_use_id), so the
 * same request seen twice -- a redelivered event, a run resumed after a restart,
 * a sub-agent re-asking -- is one row per subscription.
 *
 * Returns how many outbox rows were newly written.
 */
export async function recordApprovalRequested(
  input: { sessionId: string; event: Record<string, unknown> },
  now: () => number = Date.now,
): Promise<number> {
  const { sessionId, event } = input;
  const toolUseId = text(event.tool_use_id) || text(event.actionId);
  const tool = text(event.tool);
  if (!toolUseId || !tool) {
    logger.warn({ sessionId, hasToolUseId: !!toolUseId, hasTool: !!tool }, "notification.approval_malformed_skipped");
    return 0;
  }
  const session = (await db.query(
    `SELECT user_id, name, config->>'trigger_id' AS trigger_id,
            (config->'notify_on_finish' = 'true'::jsonb) AS notify_on_finish
       FROM claw_sessions WHERE session_id = $1 AND deleted_at IS NULL`,
    [sessionId],
  )).rows[0];
  if (!session || !session.user_id || session.user_id === "default") return 0;
  const sources: string[] = [];
  if (session.trigger_id) sources.push("trigger");
  if (session.notify_on_finish === true) sources.push("long_run");
  if (!sources.length) return 0;
  const subs = await routeToSurface(db.query, session.user_id, (await db.query(
    `SELECT subscription_id, surface FROM claw_notification_subscriptions
      WHERE owner_user_id = $1 AND enabled AND 'approval.requested' = ANY(event_types) AND sources && $2::text[]`,
    [session.user_id, sources],
  )).rows as Array<{ subscription_id: string; surface: string }>);
  if (!subs.length) return 0;

  const clock = now();
  const window = waitWindow(event, clock);
  // Brain has already stopped waiting: a push now would announce a request nobody can still answer.
  if (window.expiresAt <= clock) {
    logger.info({ sessionId, lateByMs: clock - window.expiresAt }, "notification.approval_expired_skipped");
    return 0;
  }
  const { startedAt } = window;

  // The run this request belongs to: Brain stamps every event with the message id of the turn.
  const messageId = text(event.message_id);
  const taskId = messageId
    ? (await db.query(
      `SELECT task_id FROM claw_tasks WHERE session_id = $1 AND metadata->>'message_id' = $2 ORDER BY created_at DESC LIMIT 1`,
      [sessionId, messageId],
    )).rows[0]?.task_id ?? messageId
    : "";

  const eventId = deterministicEventId("approval.requested", sessionId, toolUseId);
  const name = String(session.name || "").trim();
  const payload: NotificationPayload = {
    event_id: eventId,
    type: "approval.requested",
    occurred_at: new Date(startedAt).toISOString(),
    user_id: session.user_id,
    session_id: sessionId,
    task_id: taskId,
    trigger_id: session.trigger_id ?? null,
    // Everything a person reads is masked the way the target is: the session's name and the
    // model-written summary are text somebody else wrote, and either can carry a credential.
    title: redactCommandSecrets(`Approval needed: ${tool}${name ? ` (${name})` : ""}`).slice(0, TITLE_MAX),
    summary: clipSummary(redactCommandSecrets(text(event.summary) || text(event.approval_label))),
    link: `${NOTIFY_LINK_BASE}/sessions/${sessionId}`,
    approval: {
      tool_use_id: toolUseId.slice(0, 200),
      tool: redactCommandSecrets(tool).slice(0, 200),
      target: approvalTarget(tool, event.input, sandboxServerOf(event)),
      expires_at: new Date(window.expiresAt).toISOString(),
    },
  };
  return enqueue(eventId, subs, payload);
}

export interface DeliveredRow {
  eventId: string;
  subscriptionId: string;
  payload: OutboundPayload;
  /** What the receiver said it did (`{"status": ...}` in its 2xx body), read only for a `service.notice`; absent when it said nothing. */
  receiverStatus?: string;
}

const deliveredHooks = new Map<string, Array<(row: DeliveredRow) => Promise<void>>>();

/**
 * Run `hook` after a delivery of one of `types` got a 2xx, before the outbox row is
 * marked delivered. A hook that throws is logged and does not undo the delivery: the
 * receiver has the event, and it is the receiver's dedup key that absorbs the send
 * a later retry would repeat. The hook may run again for the same event (another
 * subscription, a retry), so it has to be idempotent.
 */
export function onDelivered(types: readonly string[], hook: (row: DeliveredRow) => Promise<void>): void {
  for (const type of types) deliveredHooks.set(type, [...(deliveredHooks.get(type) ?? []), hook]);
}

async function runDeliveredHooks(row: Claimed, receiverStatus: string | undefined): Promise<void> {
  for (const hook of deliveredHooks.get(row.payload.type) ?? []) {
    const delivered: DeliveredRow = { eventId: row.event_id, subscriptionId: row.subscription_id, payload: row.payload };
    if (receiverStatus !== undefined) delivered.receiverStatus = receiverStatus;
    await hook(delivered).catch((err) => {
      logger.error({ err, eventId: row.event_id, type: row.payload.type }, "notification.delivered_hook_failed");
    });
  }
}

export interface DeliveryDeps {
  transport?: Transport;
  resolve?: Resolver;
  allowedHosts?: Set<string>;
  now?: () => number;
  /** How long a row that replaces or amends an earlier message waits for that message's delivery (`REPLACED_WAIT_MS`). */
  replacedWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

interface Claimed {
  id: string;
  event_id: string;
  subscription_id: string;
  payload: OutboundPayload;
  attempts: number;
  expired: boolean;
}

async function claimDue(): Promise<Claimed[]> {
  return (await db.query(
    `UPDATE claw_notification_outbox
        SET attempts = attempts + 1,
            next_attempt_at = NOW() + make_interval(secs => $2)
      WHERE id IN (
        SELECT id FROM claw_notification_outbox
         WHERE delivered_at IS NULL AND dropped_at IS NULL AND next_attempt_at <= NOW()
           -- A row whose subscription was deleted waits for its owner's next subscription (adoptOrphanedRows).
           AND subscription_id IS NOT NULL
         ORDER BY next_attempt_at ASC, id ASC
         LIMIT $1
         FOR UPDATE SKIP LOCKED)
      RETURNING id, event_id, subscription_id, payload, attempts,
                created_at < NOW() - make_interval(hours => $3) AS expired`,
    [CLAIM_BATCH, CLAIM_LEASE_SECONDS, GIVE_UP_AFTER_HOURS],
  )).rows;
}

/**
 * The answers that refuse the request's body -- what this event is -- and so come back the same whatever sends it or whichever
 * backend takes it: 400 (the personal agent's `bad_event`), 413 (too large), 415 and 422 (a body the receiver cannot take).
 */
const BODY_REFUSALS = new Set(["400", "413", "415", "422"]);
/** `refusedForGood` as a PostgreSQL regular expression over `last_status`. */
const BODY_REFUSAL_STATUS = `^http_(${[...BODY_REFUSALS].join("|")})$`;

/**
 * A failure that is the receiver refusing this event, the same way every time it is sent (`BODY_REFUSALS`). Only these count
 * towards a row's quarantine (`QUARANTINE_AFTER_ISOLATED_FAILURES`).
 *
 * Every other 4xx depends on who sent the request or where it landed, not on the event, and never counts. The personal agent
 * answers 401 `bad_signature` from a backend still on the old secret during a rotation or a rollout, and 401 `stale_timestamp`
 * to a Claw replica whose clock is more than five minutes off (`personal-agent/packages/runtime/src/http/claw-events.ts`):
 * behind a load balancer some sends get them while the rest succeed, and a good event that kept landing on the bad path would
 * be quarantined and never delivered. 403 and 404 are as often a proxy's or an ingress's as the receiver's; 408 and 429 ask for
 * a retry. Such a row keeps the 24-hour retry window, as does every row of a receiver that refuses everything.
 */
export function refusedForGood(status: string): boolean {
  const code = /^http_(\d{3})$/.exec(status)?.[1];
  return code !== undefined && BODY_REFUSALS.has(code);
}

/** A failure that says the receiver is not there (yet) rather than that it refuses: what the probe retries soon. */
export function receiverDown(status: string): boolean {
  if (status.startsWith("error:")) return true;
  const code = /^http_(\d{3})$/.exec(status)?.[1];
  return code !== undefined && (code.startsWith("5") || code === "408" || code === "429");
}

/**
 * A subscription whose receiver just answered 2xx after failing: every row of it that waits out a long backoff from an earlier
 * failure is due now, so what queued during an outage goes out with the probe's success instead of when each row's own wait runs
 * out. Not touched: a row never tried (a held say, `say-hold.ts`), and any row due within `CLAIM_LEASE_SECONDS` -- which is every
 * row a replica has claimed and may be sending right now (its lease), so releasing it cannot send it twice; such a row goes within
 * that time anyway. Returns how many were released.
 */
async function releaseWaiting(subscriptionId: string): Promise<number> {
  const r = await db.query(
    `UPDATE claw_notification_outbox SET next_attempt_at = NOW()
      WHERE subscription_id = $1 AND delivered_at IS NULL AND dropped_at IS NULL
        AND attempts > 0 AND last_status IS NOT NULL AND next_attempt_at > NOW() + make_interval(secs => $2)`,
    [subscriptionId, CLAIM_LEASE_SECONDS],
  );
  return r.rowCount ?? 0;
}

/**
 * Set a row aside for good: never claimed again (`dropped_at`), and marked `quarantined_at` so it stays the record of an event
 * that was not delivered, with its payload, for a person to look at or send again (clear both columns). The log line says which
 * row and why, never what it carries.
 */
async function quarantine(row: Claimed, status: string, reason: QuarantineReason, isolatedFailures: number): Promise<boolean> {
  const r = await db.query(
    `UPDATE claw_notification_outbox SET quarantined_at = NOW(), dropped_at = NOW(), last_status = $2
      WHERE id = $1 AND delivered_at IS NULL AND dropped_at IS NULL`,
    [row.id, status],
  );
  if ((r.rowCount ?? 0) === 0) return false;
  metrics.onNotificationQuarantined(reason);
  logger.warn({
    eventId: row.event_id, subscriptionId: row.subscription_id, type: row.payload?.type, status, reason,
    attempts: row.attempts, isolatedFailures,
  }, "notification.quarantined");
  return true;
}

export type QuarantineReason = "isolated_failures";

async function recordFailure(row: Claimed, status: string): Promise<void> {
  status = storableText(status);
  if (row.expired) {
    await db.query(
      `UPDATE claw_notification_outbox SET dropped_at = NOW(), last_status = $2, last_failed_at = NOW() WHERE id = $1`,
      [row.id, status],
    );
    metrics.onNotificationDelivery("dropped_expired");
    logger.warn({ eventId: row.event_id, subscriptionId: row.subscription_id, status }, "notification.dropped_after_retries");
  } else {
    const backoff = RETRY_BACKOFF_SECONDS[Math.min(row.attempts - 1, RETRY_BACKOFF_SECONDS.length - 1)];
    // The subscription's probe (`PROBE_SECONDS`): its oldest row that has been tried and is still pending, when the receiver is down.
    // A refusal is the row's own when the receiver delivered another of the subscription's rows since this row last failed: the
    // receiver works, and it is this event it refuses. The first failure is never counted (there is no "since" yet), and a
    // failure that is not a refusal (`refusedForGood`) never is: the receiver may take the row on a later try. `refused_since` is
    // the first refusal of the row's current run of refusals, what `QUARANTINE_AFTER_REFUSING_MINUTES` is measured from.
    // Only an unbroken run counts: any other failure (a 5xx, a 401, a timeout) ends it, and both counters start again. A good
    // event refused a few times during one rollout of the receiver (an old backend's schema refusing a new type or field), then
    // failing otherwise for an hour, must not be quarantined by one refusal during the next rollout.
    // The run is also taken as broken when the row's previous status is not a refusal (`$8`), or is NULL, whatever the counters
    // say: a replica of an older version writes `last_status` on a failure without resetting them, and a row carried over to
    // another subscription (`adoptOrphanedRows`) has its status cleared.
    const updated = (await db.query(
      `UPDATE claw_notification_outbox o
          SET next_attempt_at = NOW() + make_interval(secs => CASE
                WHEN $4::boolean AND NOT EXISTS (
                  SELECT 1 FROM claw_notification_outbox p
                   WHERE p.subscription_id = o.subscription_id AND p.id < o.id
                     AND p.delivered_at IS NULL AND p.dropped_at IS NULL AND p.attempts > 0)
                THEN LEAST($2::int, $5::int) ELSE $2::int END),
              last_status = $3,
              isolated_failures = CASE WHEN NOT $6::boolean THEN 0 ELSE CASE
                WHEN o.last_status IS NOT NULL AND o.last_status ~ $8::text THEN o.isolated_failures ELSE 0 END + CASE
                WHEN o.last_failed_at IS NOT NULL AND (
                  SELECT s.last_delivered_at FROM claw_notification_subscriptions s WHERE s.subscription_id = o.subscription_id
                ) > o.last_failed_at THEN 1 ELSE 0 END END,
              last_failed_at = NOW(),
              refused_since = CASE WHEN NOT $6::boolean THEN NULL
                WHEN o.last_status IS NOT NULL AND o.last_status ~ $8::text THEN COALESCE(o.refused_since, NOW()) ELSE NOW() END
        WHERE o.id = $1
        RETURNING o.isolated_failures,
                  (o.refused_since IS NOT NULL AND o.refused_since <= NOW() - make_interval(mins => $7::int)) AS refused_long`,
      [row.id, backoff, status, receiverDown(status), PROBE_SECONDS, refusedForGood(status), QUARANTINE_AFTER_REFUSING_MINUTES,
        BODY_REFUSAL_STATUS],
    )).rows[0] as { isolated_failures: number; refused_long: boolean } | undefined;
    const isolated = Number(updated?.isolated_failures ?? 0);
    // Not a failure of the subscription: the receiver took another row since this one last failed, which ended the streak, and
    // this row's last failure is not added to it.
    if (
      isolated >= QUARANTINE_AFTER_ISOLATED_FAILURES && updated?.refused_long === true
      && await quarantine(row, status, "isolated_failures", isolated)
    ) {
      return;
    }
    metrics.onNotificationDelivery("failed");
  }
  const sub = (await db.query(
    `UPDATE claw_notification_subscriptions
        SET consecutive_failures = consecutive_failures + 1,
            failing_since = COALESCE(failing_since, NOW()),
            enabled = enabled AND COALESCE(failing_since, NOW()) > NOW() - make_interval(hours => $2),
            -- Remember that it was the failure path that turned it off, so a
            -- delivery already in flight on another replica can turn it back on.
            auto_disabled = auto_disabled
              OR (enabled AND NOT (COALESCE(failing_since, NOW()) > NOW() - make_interval(hours => $2))),
            updated_at = NOW()
      WHERE subscription_id = $1
      RETURNING enabled`,
    [row.subscription_id, SUBSCRIPTION_DISABLE_AFTER_HOURS],
  )).rows[0];
  if (sub && !sub.enabled) {
    logger.warn({ subscriptionId: row.subscription_id }, "notification.subscription_disabled_after_failures");
  }
}

/**
 * Whether an earlier message of this row's turn, which the row replaces or amends, is not yet taken by the same receiver: claimed by
 * a replica and being sent, due, or waiting out a retry. Not when it was taken, dropped (a quarantined row is dropped too, `quarantine`), when it is held for a person
 * (`last_status` on a row not yet tried, `enqueue`), or when no row of it was ever written for this receiver.
 */
async function earlierMessagePending(row: Claimed): Promise<boolean> {
  const p = row.payload as { replaces?: unknown; amends?: unknown };
  const earlier = [p.replaces, p.amends].filter((v): v is string => typeof v === "string" && v !== "" && v !== row.event_id);
  if (!earlier.length) return false;
  const found = await db.query(
    `SELECT 1 FROM claw_notification_outbox
      WHERE subscription_id = $1 AND event_id = ANY($2::text[])
        AND delivered_at IS NULL AND dropped_at IS NULL
        AND NOT (attempts = 0 AND last_status IS NOT NULL)
      LIMIT 1`,
    [row.subscription_id, earlier],
  );
  return (found.rowCount ?? 0) > 0;
}

/** Deliver every row that is due. Returns counts, for tests and logs. */
export async function deliverDue(deps: DeliveryDeps = {}): Promise<{ delivered: number; failed: number }> {
  const transport = deps.transport ?? httpTransport;
  const allowed = deps.allowedHosts ?? parseAllowedHosts(NOTIFY_WEBHOOK_ALLOWED_HOSTS);
  const nowSeconds = deps.now ?? (() => Math.floor(Date.now() / 1000));
  let delivered = 0;
  let failed = 0;
  const sendOne = async (row: Claimed): Promise<void> => {
    const sub = (await db.query(
      `SELECT url, secret_enc, enabled FROM claw_notification_subscriptions WHERE subscription_id = $1`,
      [row.subscription_id],
    )).rows[0];
    if (!sub) {
      // Deleted after the claim: the row is now its owner's to carry over (`adoptOrphanedRows`), not a send that failed.
      return;
    }
    if (!sub.enabled) {
      await db.query(
        `UPDATE claw_notification_outbox SET dropped_at = NOW(), last_status = 'subscription_gone' WHERE id = $1`,
        [row.id],
      );
      metrics.onNotificationDelivery("dropped_subscription_gone");
      return;
    }
    // A row that takes the place of (or adds to) an earlier message waits for that message to be taken, so the receiver has the
    // message to put it in place of; bounded, so a receiver that never takes the earlier one does not hold this one up.
    const waitMs = deps.replacedWaitMs ?? REPLACED_WAIT_MS;
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    let waited = 0;
    while (waited < waitMs && await earlierMessagePending(row).catch(() => false)) {
      const step = Math.min(REPLACED_POLL_MS, waitMs - waited);
      await sleep(step);
      waited += step;
    }
    if (waited > 0) logger.info({ eventId: row.event_id, subscriptionId: row.subscription_id, waitedMs: waited, gaveUp: waited >= waitMs }, "notification.waited_for_earlier_message");
    let status = "";
    try {
      const target = await guardWebhookUrl(sub.url, allowed, deps.resolve);
      if (!target.ok) {
        status = `refused:${target.reason}`;
      } else {
        const body = JSON.stringify(row.payload);
        const ts = nowSeconds();
        const answer = answerOf(await transport({
          target,
          body,
          headers: {
            [TIMESTAMP_HEADER]: String(ts),
            [SIGNATURE_HEADER]: signPayload(decryptUserEnvValue(sub.secret_enc), ts, body),
            [EVENT_ID_HEADER]: row.event_id,
          },
          // What became of a service's notice is reported back to its caller (`service-notices.ts`): held, muted or delivered.
          ...(row.payload.type === SERVICE_NOTICE_EVENT_TYPE ? { readStatus: true } : {}),
        }));
        const code = answer.code;
        if (code >= 200 && code < 300) {
          // Before the row is marked: a crash in between repeats the send, which the
          // receiver's dedup absorbs, instead of leaving a delivered event unrecorded.
          await runDeliveredHooks(row, answer.status);
          await db.query(
            `UPDATE claw_notification_outbox SET delivered_at = NOW(), last_status = $2 WHERE id = $1`,
            [row.id, String(code)],
          );
          // What tells a later failure of another row that the receiver works (`recordFailure`).
          await db.query(
            "UPDATE claw_notification_subscriptions SET last_delivered_at = NOW() WHERE subscription_id = $1",
            [row.subscription_id],
          );
          metrics.onNotificationDelivery("delivered");
          const recovered = await db.query(
            `UPDATE claw_notification_subscriptions
                SET consecutive_failures = 0, failing_since = NULL,
                    -- A 2xx proves the receiver works. If another replica's failure
                    -- disabled the subscription while this send was in flight, undo
                    -- that; a subscription the owner disabled is left alone.
                    enabled = enabled OR auto_disabled, auto_disabled = FALSE
              WHERE subscription_id = $1
                AND (consecutive_failures <> 0 OR failing_since IS NOT NULL OR auto_disabled)`,
            [row.subscription_id],
          );
          // The receiver is back: what waits behind the probe goes now, in this process's next round.
          if ((recovered.rowCount ?? 0) > 0 && await releaseWaiting(row.subscription_id) > 0) rerun = true;
          delivered += 1;
          return;
        }
        if (code === 410) {
          // Gone: the receiver says this event has nowhere to go and never will (a person it cannot reach, or who blocked its bot), so it is
          // dropped now rather than retried for a day. It says nothing against the receiver itself -- which answered,
          // and on purpose -- so it is not a failure of the subscription: counted as one, a receiver that cannot reach
          // one of a user's conversations would have that user's whole subscription disabled within a day.
          await db.query(
            `UPDATE claw_notification_outbox SET dropped_at = NOW(), last_status = $2 WHERE id = $1`,
            // (the receiver's word `blocked`, read for a service notice, is the reason its caller is given)
            [row.id, answer.status === "blocked" ? "http_410_blocked" : "http_410"],
          );
          logger.warn({ eventId: row.event_id, subscriptionId: row.subscription_id }, "notification.dropped_gone");
          metrics.onNotificationDelivery("dropped_gone");
          failed += 1;
          return;
        }
        status = `http_${code}`;
      }
    } catch (err) {
      status = `error:${err instanceof Error ? err.message.slice(0, 80) : "unknown"}`;
    }
    failed += 1;
    await recordFailure(row, status);
  };
  // One receiver's slowness must not hold up the others: each subscription's rows
  // are sent one after another, and the subscriptions run side by side.
  await sweepOrphans();
  const bySub = new Map<string, Claimed[]>();
  // This claim's rows in the order they were written: `UPDATE ... RETURNING` hands them back in no particular order. Within one
  // claim only -- another replica may hold other rows of the subscription (see the top of this file).
  const claimed = (await claimDue()).sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0));
  for (const row of claimed) {
    const list = bySub.get(row.subscription_id) ?? [];
    list.push(row);
    bySub.set(row.subscription_id, list);
  }
  await Promise.all([...bySub.values()].map(async (rows) => {
    for (const row of rows) await sendOne(row);
  }));
  return { delivered, failed };
}

/**
 * The outbox's state as the metrics read it at a scrape (`metrics.setNotificationOutboxReader`): read from the table, not
 * counted by the delivery loop, so a loop that stopped -- the stall these exist to show -- cannot freeze them. Rows of a
 * deleted subscription are not pending here: they wait for their owner's next subscription (`adoptOrphanedRows`).
 */
export async function readOutboxHealth(): Promise<NotificationOutboxHealth> {
  const row = (await db.query(
    `SELECT
       (SELECT COALESCE(EXTRACT(EPOCH FROM (NOW() - MIN(created_at))), 0)::float8 FROM claw_notification_outbox
         WHERE delivered_at IS NULL AND dropped_at IS NULL AND subscription_id IS NOT NULL) AS oldest_pending_age_seconds,
       (SELECT COUNT(*)::int FROM claw_notification_outbox
         WHERE delivered_at IS NULL AND dropped_at IS NULL AND subscription_id IS NOT NULL) AS pending`,
  )).rows[0] as Record<string, unknown>;
  return {
    oldestPendingAgeSeconds: Math.max(0, Number(row.oldest_pending_age_seconds)),
    pending: Number(row.pending),
  };
}

/** Where the outbox gauges read from, in a process that has the tables (`CLAW_NOTIFICATIONS_ENABLED`). */
export function registerNotificationMetrics(): void {
  metrics.setNotificationOutboxReader(readOutboxHealth);
}

export function newSubscriptionId(): string {
  return randomUUID();
}

/**
 * Which of a subscription's `sources` an outbox row `o` was queued under, read from its payload: an item's approval
 * (`assistant_item`), a run or approval of a session a trigger started (`trigger`), any other run or approval (`long_run`: the only
 * other way one is queued), and none for the assistant's events, which every subscription that takes their type gets. A run both
 * started by a trigger and long reads as `trigger`: a subscription carried over only by `long_run` misses it rather than gets one
 * it did not ask for.
 */
const PAYLOAD_SOURCE_SQL = `CASE WHEN o.payload->>'source' = 'assistant_item' THEN 'assistant_item'
            WHEN o.payload->>'type' NOT IN ('run.completed', 'run.failed', 'approval.requested') THEN NULL
            WHEN o.payload->>'trigger_id' IS NOT NULL THEN 'trigger' ELSE 'long_run' END`;

/**
 * Hand a new (or re-enabled) subscription what its owner's deleted subscriptions had not delivered yet.
 *
 * Deleting a subscription leaves its pending rows in place, with no subscription (`ON DELETE SET NULL`, schema.ts), because the
 * usual reason for a delete is a receiver that makes its subscription again: a chat bot that lost the secret of its old one, or a
 * person who unlinked and linked again. Before, the delete took the rows with it, and every notice queued for that person -- most
 * of them during the receiver's own restart -- was gone for good. Here each such row from the last `GIVE_UP_AFTER_HOURS` whose type
 * (and, for a work item's approval, source) the subscription takes is moved to it and made due (a row that may be in flight keeps
 * its lease), one row per event, so a receiver
 * that dedups by event id sees it once. Concurrent calls cannot both take a row: the update re-reads `subscription_id` under its row
 * lock. Returns how many rows were carried over.
 */
export async function adoptOrphanedRows(subscriptionId: string, q: Querier = direct): Promise<number> {
  const r = await q(
    `WITH sub AS (
       SELECT subscription_id, owner_user_id, event_types, sources FROM claw_notification_subscriptions
        WHERE subscription_id = $1 AND enabled
     ), picked AS (
       SELECT DISTINCT ON (o.event_id) o.id
         FROM claw_notification_outbox o, sub
        WHERE o.subscription_id IS NULL AND o.delivered_at IS NULL AND o.dropped_at IS NULL
          AND o.created_at > NOW() - make_interval(hours => $2)
          AND o.payload->>'user_id' = sub.owner_user_id
          AND o.payload->>'type' = ANY(sub.event_types)
          AND ((${PAYLOAD_SOURCE_SQL}) IS NULL OR (${PAYLOAD_SOURCE_SQL}) = ANY(sub.sources))
          AND NOT EXISTS (SELECT 1 FROM claw_notification_outbox d WHERE d.event_id = o.event_id AND d.subscription_id = sub.subscription_id)
        ORDER BY o.event_id, o.id
     )
     UPDATE claw_notification_outbox o
        -- A row that failed before is due now, its failure forgotten, unless it is due within the claim lease anyway: that may be a
        -- row a replica claimed and is sending right now (deleted under it), which must not be sent a second time. One never tried
        -- keeps its time and status (a held say).
        SET subscription_id = $1,
            next_attempt_at = CASE WHEN o.attempts > 0 AND o.next_attempt_at > NOW() + make_interval(secs => $3) THEN NOW()
                                   ELSE o.next_attempt_at END,
            last_status = CASE WHEN o.attempts > 0 THEN NULL ELSE o.last_status END
       FROM picked
      WHERE o.id = picked.id AND o.subscription_id IS NULL`,
    [subscriptionId, GIVE_UP_AFTER_HOURS, CLAIM_LEASE_SECONDS],
  );
  const n = r.rowCount ?? 0;
  if (n > 0) logger.info({ subscriptionId, rows: n }, "notification.orphans_adopted");
  return n;
}

const ORPHAN_SWEEP_MS = 10 * 60_000;
let lastOrphanSweep = 0;

/**
 * Rows of a deleted subscription that no new one took within `GIVE_UP_AFTER_HOURS` are dropped, as a row that could not be delivered
 * in that time is. At most every `ORPHAN_SWEEP_MS` per process. Never throws.
 */
async function sweepOrphans(): Promise<void> {
  if (Date.now() - lastOrphanSweep < ORPHAN_SWEEP_MS) return;
  lastOrphanSweep = Date.now();
  await db.query(
    `UPDATE claw_notification_outbox SET dropped_at = NOW(), last_status = 'subscription_gone'
      WHERE subscription_id IS NULL AND delivered_at IS NULL AND dropped_at IS NULL
        AND created_at < NOW() - make_interval(hours => $1)`,
    [GIVE_UP_AFTER_HOURS],
  ).catch((err) => logger.error({ err }, "notification.orphan_sweep_failed"));
}

/** Test seam: the next `deliverDue` sweeps orphans whenever the last sweep was. */
export function __sweepOrphansNextForTest(): void {
  lastOrphanSweep = 0;
}

const POLL_MS = 5000;
let timer: NodeJS.Timeout | null = null;
let running: Promise<void> | null = null;
let rerun = false;
let latestDeps: DeliveryDeps = {};
let stopping = false;
let onRequest = true;

/**
 * Whether a request's kick delivers from this process. Off with CLAW_API_BACKGROUND=off (`index.ts`): a process that
 * runs no delivery worker claims no row either, and the replicas that run one send it within POLL_MS.
 */
export function deliverNotificationsOnRequest(on: boolean): void {
  onRequest = on;
}

/**
 * Deliver what is due now instead of at the next tick. The poll waits up to
 * `POLL_MS`, which a message a person is waiting for cannot spare.
 *
 * One delivery loop runs per process, whoever asks: a request that arrives while it
 * runs makes it go round once more, so a row written after its claim is not missed
 * and, within this process, two sends to one receiver do not overtake each other.
 * Never rejects.
 */
export function kickDelivery(deps: DeliveryDeps = {}): Promise<void> {
  // A process that is shutting down claims nothing more: a row it claimed is leased to it for CLAIM_LEASE_SECONDS, and its pools
  // end before it could send it, so the row waited out the lease (a review handoff kicked in the last
  // milliseconds of a pod reached the person two minutes late). Another replica's poll delivers it within POLL_MS.
  if (stopping || !onRequest) return Promise.resolve();
  latestDeps = deps;
  if (running) {
    rerun = true;
    return running;
  }
  running = (async () => {
    try {
      do {
        rerun = false;
        await deliverDue(latestDeps).catch((err) => logger.error({ err }, "notification.tick_failed"));
      } while (rerun);
    } finally {
      running = null;
    }
  })();
  return running;
}

export function startNotificationWorker(): void {
  if (timer) return;
  timer = setInterval(() => { if (!running) void kickDelivery(); }, POLL_MS);
  timer.unref();
  logger.info({ pollMs: POLL_MS }, "notification-worker.started");
}

export function stopNotificationWorker(): void {
  if (timer) clearInterval(timer);
  timer = null;
}

/**
 * The shutdown's step, before the pools end (`index.ts`): no new claim from here on, and the round in flight finishes, so every
 * row this process claimed is sent or handed back (`recordFailure`) while it can still write, instead of held for the lease.
 */
export async function stopNotificationDelivery(): Promise<void> {
  stopping = true;
  stopNotificationWorker();
  if (running) await running;
}

/** Test seam: a process that is not shutting down. */
export function __resumeNotificationDeliveryForTest(): void {
  stopping = false;
}
