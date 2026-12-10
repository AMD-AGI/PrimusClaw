// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

// Two rules `claw/scripts/lint-metrics-must-register.sh` enforces, because the
// code cannot: every prom-client object carries `registers: [registry]`, or the
// metric lands in the global default registry that /metrics does not expose and
// simply disappears; and no label may be one a scrape supplies or rewrites --
// `service`, `pod`, `instance`, `namespace`, `node`.

import { Registry, collectDefaultMetrics, Counter, Gauge, Histogram } from "prom-client";
import type { RunFailClaimReason, RunUnclaimReason } from "@claw/protocol";
import type { DecisionMetrics, IdentityMetrics } from "@claw/utils";
// A leaf too: config imports nothing of this package that emits a metric.
import { CLAW_USER_SKILLS_ENABLED } from "../config.js";
// Type-only, so this stays a leaf module: the emitting modules import it at runtime.
import type { AdmissionAsk, AdmissionRejectReason } from "../tasks/admission.js";
import type { ExhaustedClaim } from "../tasks/run-claim.js";
import type { HandOffResult } from "../tasks/run-dispatch.js";

export type AdmissionOrigin = AdmissionAsk["origin"];

export type AdmissionDecisionLabel = "admit" | "queue" | "reject" | "error";

export type AdmissionStage = "pre_insert" | "post_insert";

/** Taken from the producing module: a second copy could drift into an unlabelled reason. */
export type AdmissionRejectReasonLabel = AdmissionRejectReason;

export const ADMISSION_DIMENSIONS = [
  "soft_runs", "hard_runs",
  "soft_sandboxes", "hard_sandboxes",
  "soft_gpu_nodes", "hard_gpu_nodes",
  "tree_max_nodes", "tree_max_depth",
] as const;
export type AdmissionDimension = (typeof ADMISSION_DIMENSIONS)[number];

export type DispatchPath = "chat" | "pending";

export type DispatchOutcome = HandOffResult["kind"] | "error";

export type DispatchHeldCause =
  | "hard_limit_exceeded"
  | "hard_limit_recheck_threw"
  | "doorbell_publish_failed";

/** `by_id` is the doorbell wakeup route, `next` the pull loop. */
export type ClaimMode = "by_id" | "next";

export type ClaimOutcome =
  | "claimed" | "empty" | "all_skipped" | "retry_limit"
  | "missing" | "busy" | "unclaimable" | "deferred" | "exhausted" | "error";

/** `missing` and `busy` share `raced`; only the persistent causes can mean a stuck queue. */
export type ClaimSkipCause = "raced" | "unclaimable" | "deferred" | "exhausted" | "error";

export type ClaimExhaustionReason = ExhaustedClaim["reason"];

/** `unspecified` exists only here: a body carrying it is refused, and it reports version skew. */
export type UnclaimReasonLabel = RunUnclaimReason | "unspecified";

export type HolderVerdict = "accepted" | "not_holder" | "error";

export type QueueEntryCause = "admission" | "direct" | "requeue";

export type QueueExitOutcome =
  | "claimed" | "timed_out" | "budget_exhausted" | "duplicate_closed"
  | "dispatch_failed" | "chat_closed" | "cancelled";

/** The exits that can read the `metadata.queued_since` marker. */
export type QueueWaitOutcome = Extract<QueueExitOutcome, "claimed" | "timed_out">;

function isQueueWaitOutcome(outcome: QueueExitOutcome): outcome is QueueWaitOutcome {
  return outcome === "claimed" || outcome === "timed_out";
}

export type EverHeld = "true" | "false";

/** Why the event consumer set an event aside (events/poison.ts). */
export type EventQuarantineReason = "unparseable" | "unstorable" | "bounded";

export const registry = new Registry();
registry.setDefaultLabels({ service: "claw-api" });
collectDefaultMetrics({ register: registry });

const sessionCreatedTotal = new Counter({
  name: "claw_api_session_created_total",
  help: "Session creations by outcome.",
  labelNames: ["outcome"] as const,
  registers: [registry],
});
const sessionDeletedTotal = new Counter({
  name: "claw_api_session_deleted_total",
  help: "Session soft-deletes by outcome.",
  labelNames: ["outcome"] as const,
  registers: [registry],
});
const messageDispatchedTotal = new Counter({
  name: "claw_api_message_dispatched_total",
  help: "Messages dispatched to Brain via NATS task stream.",
  labelNames: ["outcome"] as const,
  registers: [registry],
});
const eventPersistedTotal = new Counter({
  name: "claw_api_event_persisted_total",
  help: "Events persisted by the durable event consumer.",
  labelNames: ["outcome"] as const,
  registers: [registry],
});
// A run's result carried characters Postgres refuses (U+0000, a lone
// surrogate) and they were replaced so the result could land.
const agentDoneSanitizedTotal = new Counter({
  name: "claw_api_agent_done_sanitized_total",
  help: "agent_done callbacks whose text had unstorable characters replaced with U+FFFD before the write.",
  registers: [registry],
});
// A result the database still refused for its values, answered 422 so the
// sender stops resending it. Rising means a field the sanitiser does not cover.
const agentDoneRefusedTotal = new Counter({
  name: "claw_api_agent_done_refused_total",
  help: "agent_done callbacks refused with 422 because the database rejected their values, by SQLSTATE.",
  labelNames: ["sqlstate"] as const,
  registers: [registry],
});

// The event consumer's own health (events/poison.ts). Consecutive failures is this replica's run of deliveries answered
// with a retry since it last stored an event or set one aside; an outage or a poison event shows here first. Quarantined is an event set aside with a
// durable copy in claw_event_quarantine, by why: `unparseable` (not a JSON object) or `unstorable` (the database refused
// its value after sanitising), or `bounded` (a completion the database refused for its depth, run with a depth-bounded
// copy; the record keeps the original). Sanitised counts the events newly stored with characters Postgres cannot hold (NUL, a
// lone surrogate) replaced by U+FFFD; a delivery that fails, is dropped, or finds its row already stored is not counted.
const eventConsumerConsecutiveFailures = new Gauge({
  name: "claw_api_event_consumer_consecutive_failures",
  help: "Event deliveries this replica answered with a retry since it last stored or set aside an event.",
  registers: [registry],
});
const eventQuarantinedTotal = new Counter({
  name: "claw_api_event_quarantined_total",
  help: "Events the event consumer set aside in claw_event_quarantine, by reason.",
  labelNames: ["reason"] as const,
  registers: [registry],
});
const eventSanitisedTotal = new Counter({
  name: "claw_api_event_sanitised_total",
  help: "Events stored with NUL or lone-surrogate characters replaced by U+FFFD.",
  registers: [registry],
});
// The durable consumer's backlog as the server reports it, read every 30 s by each replica (the same numbers on
// every replica). Oldest pending age is how long the oldest event not yet acknowledged has waited: the stall signal.
const eventConsumerAckPending = new Gauge({
  name: "claw_api_event_consumer_ack_pending",
  help: "Events delivered to the api-consumer durable and not yet acknowledged.",
  registers: [registry],
});
const eventConsumerPending = new Gauge({
  name: "claw_api_event_consumer_pending",
  help: "Events on the event stream not yet delivered to the api-consumer durable.",
  registers: [registry],
});
const eventConsumerOldestPendingAge = new Gauge({
  name: "claw_api_event_consumer_oldest_pending_age_seconds",
  help: "Age of the oldest event the api-consumer durable has not acknowledged; 0 when none is pending.",
  registers: [registry],
});

// A worker's report refused because its run is no longer the item's current one (stopped, replaced or
// overtaken): the fencing doing its job, and the number to watch if reports seem to go missing.
const workItemStaleRejectedTotal = new Counter({
  name: "claw_work_item_stale_rejected_total",
  help: "Worker reports refused by the work item's generation fence, by source.",
  labelNames: ["source"] as const,
  registers: [registry],
});

// A message the assistant was not let say because its user had their cap (`sayMaxPerHour`) of them in the last
// hour, by what the user was told: the notice that replies are paused (`sent`, the first refusal of a stretch at the
// cap), nothing more because they had it already (`already_sent`), or nothing because storing it failed (`failed`).
const assistantSayRateLimitedTotal = new Counter({
  name: "claw_assistant_say_rate_limited_total",
  help: "Assistant messages refused by the hourly say cap, by whether the user was sent the cap notice.",
  labelNames: ["notice"] as const,
  registers: [registry],
});

// The sources the assistant's `say` was sent (`assistant/citations.ts`), by what became of each: shown with the message (`cited`),
// dropped because no lookup of the turn returned the address (`dropped_not_in_turn`, the number that says the model is writing
// addresses of its own), malformed (`dropped_invalid`), past the per-message cap (`dropped_over_cap`), not cited in the text
// (`unreferenced`), or cited in a text that can make a link of its own and so cites nothing (`suppressed_link_text`).
const assistantSaySourcesTotal = new Counter({
  name: "claw_assistant_say_sources_total",
  help: "Sources an assistant say was sent, by outcome.",
  labelNames: ["outcome"] as const,
  registers: [registry],
});

// An assistant message stored with no subscription to carry it (`assistant.say` or `work_item.needs_you`): the web
// client can still show it, but no channel the user reads on was sent it. Counted every time; the log line it also
// writes is limited to one per user an hour.
const assistantSayUnreachableTotal = new Counter({
  name: "claw_assistant_say_unreachable_total",
  help: "Assistant messages stored with no notification subscription for their type, by type.",
  labelNames: ["type"] as const,
  registers: [registry],
});

// A router turn that answered the user and ended without its answer said (`assistant/router-turn-end.ts`), by what became of it: its
// plain text said for it (`delivered`, a turn that said nothing; `replaced_early_line`, a turn whose only say came before its last
// lookup, "查一下 Autopilot 的状态。"), the system's notice instead (`lost_notice` for a failed or stopped turn, `withheld` for text with
// internal words in it), refused by the say cap (`refused`), or left unsaid after a say that answered (`after_say`). One run
// had a turn of the second kind that nobody counted: the user got only the early line. `silent_notice`: a turn that looked
// things up and ended with no word and no text at all, told so by the system. `report_answer`: a turn a worker's answer woke
// that ended without saying it (stopped for the user's next message, failed, or plain text), the answer said by the system instead.
// `redacted`: plain text whose only internal text was an id, said with the id left out.
export type RouterUnsaidOutcome =
  | "delivered" | "replaced_early_line" | "lost_notice" | "withheld" | "redacted" | "refused" | "after_say" | "silent_notice" | "report_answer";
const assistantRouterUnsaidTotal = new Counter({
  name: "claw_assistant_router_unsaid_total",
  help: "Router turns answering the user that ended without their answer said, by what the turn end did about it.",
  labelNames: ["outcome"] as const,
  registers: [registry],
});

// The user's personal skills as the assistant's router sees them (`assistant/skill-tools.ts`): the characters of the list a router turn
// is given with its message, how many turns had to leave some out for its budget, and every `skill_read` by its outcome (`ok`, a
// skill or file the user does not have `not_found`, or one refused because the conversation is not where their skills are `not_here`).
// The reads are the signal that a skill was used without being named. With CLAW_USER_SKILLS_ENABLED off none of them is registered, so
// /metrics reads as it did before them.
const userSkillListedChars = new Histogram({
  name: "claw_user_skill_listed_chars",
  help: "Characters of the personal skill list given to a turn, by role.",
  labelNames: ["role"] as const,
  buckets: [0, 100, 250, 500, 1000, 1500, 2000, 3000],
  registers: [registry],
});
const userSkillTruncatedTotal = new Counter({
  name: "claw_user_skill_truncated_total",
  help: "Turns whose personal skill list left skills out for its budget, by role.",
  labelNames: ["role"] as const,
  registers: [registry],
});
const userSkillReadTotal = new Counter({
  name: "claw_user_skill_read_total",
  help: "Reads of a personal skill, by role and outcome.",
  labelNames: ["role", "outcome"] as const,
  registers: [registry],
});
// Every write of a personal skill from a conversation (`assistant/skill-writes.ts`, a worker's save_skill): `op` the write (create,
// update, draft, delete, disable, enable, undo), `outcome` ok, or why it was refused (secret, injection, full, invalid, duplicate, ...).
const userSkillSaveTotal = new Counter({
  name: "claw_user_skill_save_total",
  help: "Writes of a personal skill from a conversation, by op and outcome.",
  labelNames: ["op", "outcome"] as const,
  registers: [registry],
});
if (!CLAW_USER_SKILLS_ENABLED) {
  for (const name of ["claw_user_skill_listed_chars", "claw_user_skill_truncated_total", "claw_user_skill_read_total", "claw_user_skill_save_total"]) {
    registry.removeSingleMetric(name);
  }
}

// `error` keeps a throw out of loadUsage or queueLength in the denominator;
// without it a partial outage makes every rollout ratio read healthier.
const admissionDecisionTotal = new Counter({
  name: "claw_api_admission_decision_total",
  help: "Terminal answers of decideAdmission, including throws.",
  labelNames: ["origin", "decision"] as const,
  registers: [registry],
});
const admissionRejectedTotal = new Counter({
  name: "claw_api_admission_rejected_total",
  help: "Admission refusals by reason and by the stage that refused.",
  labelNames: ["origin", "stage", "reason"] as const,
  registers: [registry],
});
// Enablement rather than the ceiling: re-tuning capacity would orphan the series.
const admissionEnforced = new Gauge({
  name: "claw_api_admission_enforced",
  help: "1 when this dimension's ceiling is non-zero in this process, else 0.",
  labelNames: ["dimension"] as const,
  registers: [registry],
});

const doorbellDispatchEnabled = new Gauge({
  name: "claw_api_doorbell_dispatch_enabled",
  help: "1 when RUN_DOORBELL_DISPATCH is true in this process, set once at startup.",
  registers: [registry],
});

const runDispatchTotal = new Counter({
  name: "claw_api_run_dispatch_total",
  help: "handOffAssembledRun results by caller, including throws.",
  labelNames: ["path", "outcome"] as const,
  registers: [registry],
});
// Its own counter: the hand-off really is `dispatched`, so folding the two
// would hide the anomaly inside the honest answer.
const runDispatchHeldTotal = new Counter({
  name: "claw_api_run_dispatch_held_total",
  help: "Compensations declined because a worker already held the row.",
  labelNames: ["cause"] as const,
  registers: [registry],
});

const runClaimTotal = new Counter({
  name: "claw_api_run_claim_total",
  help: "Claim requests by route and outcome.",
  labelNames: ["mode", "outcome"] as const,
  registers: [registry],
});
const runClaimSkippedTotal = new Counter({
  name: "claw_api_run_claim_skipped_total",
  help: "Candidate rows claim-next passed over, one per row.",
  labelNames: ["cause"] as const,
  registers: [registry],
});
const runClaimExhaustedTotal = new Counter({
  name: "claw_api_run_claim_exhausted_total",
  help: "Rows the poison guard closed during a claim, by route and cause.",
  labelNames: ["mode", "reason"] as const,
  registers: [registry],
});
// A failed unclaim leaves the row `running` under a holder that has given up,
// recoverable only at lease expiry; the requeue counter reports that recovery.
const runUnclaimTotal = new Counter({
  name: "claw_api_run_unclaim_total",
  help: "Unclaim requests by declared reason and holder verdict.",
  labelNames: ["reason", "outcome"] as const,
  registers: [registry],
});
const runFailClaimTotal = new Counter({
  name: "claw_api_run_fail_claim_total",
  help: "Terminal fail-claim requests by reason and holder verdict.",
  labelNames: ["reason", "outcome"] as const,
  registers: [registry],
});

const runQueueEnteredTotal = new Counter({
  name: "claw_api_run_queue_entered_total",
  help: "Rows reaching status queued, by what put them there.",
  labelNames: ["cause"] as const,
  registers: [registry],
});
const runQueueExitedTotal = new Counter({
  name: "claw_api_run_queue_exited_total",
  help: "Rows leaving status queued, counted by the write that moved them.",
  labelNames: ["outcome"] as const,
  registers: [registry],
});
// Last finite bucket is RUN_QUEUE_MAX_SEC's two-hour default, so a timed-out
// sojourn lands in it rather than in the overflow.
const runQueueWaitSeconds = new Histogram({
  name: "claw_api_run_queue_wait_seconds",
  help: "Length of one queue sojourn, measured from the metadata.queued_since marker.",
  labelNames: ["origin", "outcome"] as const,
  buckets: [1, 5, 15, 30, 60, 300, 900, 1800, 3600, 7200],
  registers: [registry],
});
const runQueueTimeoutTotal = new Counter({
  name: "claw_api_run_queue_timeout_total",
  help: "Queued rows closed by the reaper, split by whether a worker ever held them.",
  labelNames: ["ever_held"] as const,
  registers: [registry],
});
const doorbellLeaseRequeuedTotal = new Counter({
  name: "claw_api_doorbell_lease_requeued_total",
  help: "Rows requeued by requeueLostDoorbellLeases.",
  registers: [registry],
});

// ─── Identity client ───────────────────────────────────────────────────
// What the shared identity client reports about itself (@claw/utils, identity/).
// `op` and `result` are closed unions in the client, so none of these can grow a
// series per credential or per user. Absent while the client is off: the
// counters only move once something asks it a question.
const identityCacheTotal = new Counter({
  name: "claw_identity_cache_total",
  help: "Identity client lookups by operation and how the cache answered them: hit, hit_negative, miss, coalesced.",
  labelNames: ["op", "result"] as const,
  registers: [registry],
});
// The one to alert on: an answer served from an expired entry because the
// identity provider could not be asked. A sustained rate is an outage.
const identityStaleServedTotal = new Counter({
  name: "claw_identity_stale_served_total",
  help: "Identity answers served stale because the provider could not be asked (stale_if_error).",
  labelNames: ["op"] as const,
  registers: [registry],
});
const identityUpstreamTotal = new Counter({
  name: "claw_identity_upstream_total",
  help: "Calls made to the identity provider, by operation and outcome.",
  labelNames: ["op", "outcome"] as const,
  registers: [registry],
});
const identityUpstreamSeconds = new Histogram({
  name: "claw_identity_upstream_duration_seconds",
  help: "Wall-clock time of calls to the identity provider, by operation.",
  labelNames: ["op"] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [registry],
});
const identityClientEnabled = new Gauge({
  name: "claw_identity_client_enabled",
  help: "1 when the identity client is configured on in this process, set once at startup.",
  registers: [registry],
});

// ─── Decision models (@claw/utils, decision/) ─────────────────────────
// What the shared decision runtime reports. `path` tells a call to the decision model from the existing path it is
// compared with, so one query gives calls, time and tokens side by side. `scenario`, `path`, `outcome` and `kind` are
// closed unions; `model` is a name from configuration (the decision model, the existing path's model), never a request's.
// Nothing is recorded while DECISION_MODEL is blank.
const decisionCallsTotal = new Counter({
  name: "claw_decision_calls_total",
  help: "Decision model calls and the existing path's judgements, by scenario, model, path and outcome (ok or the failure reason).",
  labelNames: ["scenario", "model", "path", "outcome"] as const,
  registers: [registry],
});
const decisionDurationSeconds = new Histogram({
  name: "claw_decision_duration_seconds",
  help: "Wall-clock time of a decision model call or of the existing path's judgement, by scenario, model and path.",
  labelNames: ["scenario", "model", "path"] as const,
  buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 240],
  registers: [registry],
});
const decisionTokensTotal = new Counter({
  name: "claw_decision_tokens_total",
  help: "Tokens a decision model call or the existing path's judgement used, by scenario, model, path and kind (input, output).",
  labelNames: ["scenario", "model", "path", "kind"] as const,
  registers: [registry],
});
const decisionShadowTotal = new Counter({
  name: "claw_decision_shadow_total",
  help: "Shadow comparisons of the decision model with the existing path, by scenario, model and agreement (agree, disagree).",
  labelNames: ["scenario", "model", "agreement"] as const,
  registers: [registry],
});

// ─── Outbound notifications (notifications/outbox.ts) ─────────────────
// What became of each delivery attempt. `failed` is a row that will be tried again; the `dropped_*` and `quarantined`
// outcomes are the ones it will not.
export const NOTIFICATION_DELIVERY_OUTCOMES = [
  "delivered", "failed", "quarantined", "dropped_gone", "dropped_expired", "dropped_subscription_gone",
] as const;
export type NotificationDeliveryOutcome = (typeof NOTIFICATION_DELIVERY_OUTCOMES)[number];
export const NOTIFICATION_QUARANTINE_REASONS = ["isolated_failures"] as const;
export type NotificationQuarantineReason = (typeof NOTIFICATION_QUARANTINE_REASONS)[number];
const notificationDeliveryTotal = new Counter({
  name: "claw_notification_delivery_total",
  help: "Outbound notification delivery attempts, by outcome.",
  labelNames: ["outcome"] as const,
  registers: [registry],
});
// The one to alert on: an event a person was owed and did not get, set aside because the receiver works and kept refusing it
// (400, 413, 415, 422) for an hour while it took everything else (`isolated_failures`).
const notificationQuarantinedTotal = new Counter({
  name: "claw_notification_quarantined_total",
  help: "Outbound notifications quarantined instead of retried, by reason.",
  labelNames: ["reason"] as const,
  registers: [registry],
});
// Every series is exported at 0 from the start. prom-client exports a labelled series only once it has a value, so without
// this a pod's first quarantine would appear to Prometheus already at 1, increase() over it would read 0, and the alert on
// it (ClawNotificationQuarantined) would stay silent for exactly the case it exists for.
for (const reason of NOTIFICATION_QUARANTINE_REASONS) notificationQuarantinedTotal.inc({ reason }, 0);
for (const outcome of NOTIFICATION_DELIVERY_OUTCOMES) notificationDeliveryTotal.inc({ outcome }, 0);
const notificationReadFailedTotal = new Counter({
  name: "claw_notification_outbox_read_failed_total",
  help: "Scrapes whose read of the notification outbox failed; the outbox gauges then keep their last value.",
  registers: [registry],
});

export interface NotificationOutboxHealth {
  oldestPendingAgeSeconds: number;
  pending: number;
}
let notificationOutboxReader: (() => Promise<NotificationOutboxHealth>) | null = null;
let notificationOutboxRead: { at: number; reading: Promise<NotificationOutboxHealth | null> } | null = null;
/** One read of the table per scrape, shared by the gauges below (each collects on its own). */
function readNotificationOutbox(): Promise<NotificationOutboxHealth | null> {
  const reader = notificationOutboxReader;
  if (!reader) return Promise.resolve(null);
  const now = Date.now();
  if (notificationOutboxRead && now - notificationOutboxRead.at < 1000) return notificationOutboxRead.reading;
  const reading = reader().catch(() => {
    notificationReadFailedTotal.inc();
    return null;
  });
  notificationOutboxRead = { at: now, reading };
  return reading;
}
// The stall gauge: how long the oldest notification still to be delivered has waited. A receiver that is down, a delivery
// loop that stopped, a row retried without end -- each shows here, whatever the loop itself believes.
const notificationOldestPendingAge = new Gauge({
  name: "claw_notification_outbox_oldest_pending_age_seconds",
  help: "Age of the oldest outbound notification not yet delivered, dropped or quarantined (0 when none).",
  registers: [registry],
  async collect() {
    const r = await readNotificationOutbox();
    if (r) this.set(r.oldestPendingAgeSeconds);
  },
});
const notificationPending = new Gauge({
  name: "claw_notification_outbox_pending",
  help: "Outbound notifications not yet delivered, dropped or quarantined.",
  registers: [registry],
  async collect() {
    const r = await readNotificationOutbox();
    if (r) this.set(r.pending);
  },
});
// (registered by construction; nothing else refers to them. The failing subscriptions are the delivery-health sample's
// `claw_notification_subscriptions_failing` and `claw_notification_subscription_failures_max`, below.)
void [notificationOldestPendingAge, notificationPending];

// A2A push notifications (`routes/a2a-push.ts`). Each webhook gets its notifications in order, the oldest undelivered
// one first and alone, so one that keeps failing holds the rest back until it is set aside (quarantined) after a bounded
// number of attempts. The two gauges are read from the outbox on the worker's reconcile pass and are the same on every
// replica: the most attempts any webhook's current head has used, and how long the oldest undelivered notification has
// waited. A rising age with flat deliveries is a stalled webhook.
const a2aPushDeliveryTotal = new Counter({
  name: "claw_a2a_push_delivery_total",
  help: "A2A push notification delivery attempts, by outcome.",
  labelNames: ["outcome"] as const,
  registers: [registry],
});
const a2aPushQuarantinedTotal = new Counter({
  name: "claw_a2a_push_quarantined_total",
  help: "A2A push notifications set aside after failing every allowed attempt, so the ones behind them could be sent.",
  registers: [registry],
});
const a2aPushHeadConsecutiveFailures = new Gauge({
  name: "claw_a2a_push_head_consecutive_failures",
  help: "The most delivery attempts any webhook's oldest undelivered notification has used.",
  registers: [registry],
});
const a2aPushOldestPendingAgeSeconds = new Gauge({
  name: "claw_a2a_push_oldest_pending_age_seconds",
  help: "Age of the oldest A2A push notification that is neither delivered nor set aside; 0 when none waits.",
  registers: [registry],
});

export type A2aPushDeliveryOutcome = "delivered" | "retried" | "dropped" | "quarantined";

// The per-session message queue (`claw_pending_messages`). The two gauges are
// read from the table on every sweeper tick, by every replica, so they describe
// the queue rather than this process: alert on max() across replicas.
const pendingDrainFailuresTotal = new Counter({
  name: "claw_api_pending_drain_failures_total",
  help: "Attempts to send on a queued message that failed and left it queued.",
  registers: [registry],
});
const pendingQuarantinedTotal = new Counter({
  name: "claw_api_pending_quarantined_total",
  help: "Queued messages moved out of their session's queue after repeated failures to send them.",
  registers: [registry],
});
const pendingConsecutiveFailures = new Gauge({
  name: "claw_api_pending_messages_consecutive_failures",
  help: "Most consecutive failed attempts to send any one message still queued; 0 when every queued message is flowing.",
  registers: [registry],
});
const pendingOldestAgeSeconds = new Gauge({
  name: "claw_api_pending_messages_oldest_age_seconds",
  help: "Age of the oldest message still queued behind a session; 0 when nothing is queued.",
  registers: [registry],
});

// A marker ahead of the clock is pod skew, not a negative wait, so it clamps
// to zero rather than entering the first bucket as a measurement nobody took.
function sojournSeconds(markerIso: string | null | undefined): number | null {
  if (!markerIso) return null;
  const started = Date.parse(markerIso);
  if (Number.isNaN(started)) return null;
  return Math.max(0, (Date.now() - started) / 1000);
}

// ---------------------------------------------------------------------------
// Delivery health: whether what is on its way to a person is getting through (a connector's events once refused for
// hours with nobody told). One naming for every queue, so one alert rule covers them all
// (claw/deploy/charts/claw/alerts/delivery.rules.yaml).
//
// The backlog gauges are read from the database on a scrape (`setDeliverySampler`, `remote-agents/delivery-health.ts`),
// so every replica reports the same deployment-wide numbers; the rules take max() over replicas. `connector_id` is a
// label only on the per-connector gauges, and only for a connector that is behind or failing right now (at most
// DELIVERY_SAMPLE_MAX_CONNECTORS of them): a healthy fleet exports none of those series.
// ---------------------------------------------------------------------------

/** The queues the delivery gauges name. */
export const DELIVERY_QUEUES = ["remote_events", "notification_outbox"] as const;
export type DeliveryQueue = (typeof DELIVERY_QUEUES)[number];
export const DELIVERY_SAMPLE_MAX_CONNECTORS = 50;

export interface DeliverySample {
  backlog: Array<{ queue: DeliveryQueue; oldestAgeSeconds: number; size: number }>;
  /** Connectors behind or failing now, the worst first. */
  connectors: Array<{ connectorId: string; backlogAgeSeconds: number; postFailures: number; apiFailures: number }>;
  /** Connectors the delivery-health sweep holds as stalled. */
  stalled: number;
  /** Notification subscriptions failing now, and the most consecutive failures of any (null without notifications). */
  subscriptions: { failing: number; failuresMax: number } | null;
}

let deliverySampler: (() => Promise<DeliverySample | null>) | null = null;
let deliverySampled: { at: number; value: Promise<DeliverySample | null> } | null = null;
/** One read per scrape: every gauge below shares it, and a second scrape within this long reuses it. */
const DELIVERY_SAMPLE_TTL_MS = 5_000;

async function deliverySample(): Promise<DeliverySample | null> {
  if (!deliverySampler) return null;
  if (!deliverySampled || Date.now() - deliverySampled.at > DELIVERY_SAMPLE_TTL_MS) {
    const sampler = deliverySampler;
    // A read that fails reports nothing (the gauges go absent, which `absent()`-free rules read as no data), never a stale zero.
    deliverySampled = { at: Date.now(), value: sampler().catch(() => null) };
  }
  return deliverySampled.value;
}

const deliveryBacklogOldestAge = new Gauge({
  name: "claw_delivery_backlog_oldest_age_seconds",
  help: "How long the oldest item still waiting to be delivered has waited, by queue.",
  labelNames: ["queue"] as const,
  registers: [registry],
  async collect() {
    const s = await deliverySample();
    this.reset();
    for (const b of s?.backlog ?? []) this.set({ queue: b.queue }, b.oldestAgeSeconds);
  },
});
const deliveryBacklogSize = new Gauge({
  name: "claw_delivery_backlog_size",
  help: "Items still waiting to be delivered, by queue.",
  labelNames: ["queue"] as const,
  registers: [registry],
  async collect() {
    const s = await deliverySample();
    this.reset();
    for (const b of s?.backlog ?? []) this.set({ queue: b.queue }, b.size);
  },
});
const remoteConnectorBacklogAge = new Gauge({
  name: "claw_remote_connector_backlog_age_seconds",
  help: "How long the oldest event a connector has not got through has waited, for connectors behind or failing now.",
  labelNames: ["connector_id"] as const,
  registers: [registry],
  async collect() {
    const s = await deliverySample();
    this.reset();
    for (const c of s?.connectors ?? []) this.set({ connector_id: c.connectorId }, c.backlogAgeSeconds);
  },
});
const remoteConnectorPostFailures = new Gauge({
  name: "claw_remote_connector_post_failures",
  help: "Consecutive failed event posts of a connector, as the connector reports them and as the API answered them, for connectors failing now.",
  labelNames: ["connector_id", "side"] as const,
  registers: [registry],
  async collect() {
    const s = await deliverySample();
    this.reset();
    for (const c of s?.connectors ?? []) {
      this.set({ connector_id: c.connectorId, side: "connector" }, c.postFailures);
      this.set({ connector_id: c.connectorId, side: "api" }, c.apiFailures);
    }
  },
});
const remoteDeliveryStalled = new Gauge({
  name: "claw_remote_delivery_stalled",
  help: "Connectors whose events have not got through for longer than the notice threshold, as the delivery-health sweep holds them.",
  registers: [registry],
  async collect() {
    const s = await deliverySample();
    this.reset();
    if (s) this.set(s.stalled);
  },
});
const notificationSubscriptionsFailing = new Gauge({
  name: "claw_notification_subscriptions_failing",
  help: "Enabled notification subscriptions whose receiver is failing now.",
  registers: [registry],
  async collect() {
    const s = await deliverySample();
    this.reset();
    if (s?.subscriptions) this.set(s.subscriptions.failing);
  },
});
const notificationSubscriptionFailuresMax = new Gauge({
  name: "claw_notification_subscription_failures_max",
  help: "The most consecutive failed deliveries of any enabled notification subscription.",
  registers: [registry],
  async collect() {
    const s = await deliverySample();
    this.reset();
    if (s?.subscriptions) this.set(s.subscriptions.failuresMax);
  },
});

// Every batch a connector posted to `POST /v1/remote-agents/connectors/:cid/events`, by how the API answered it: stored
// (`ok`), refused as malformed (`client_error`), or failed (`server_error`, a 5xx the connector retries).
export type RemoteEventsPostOutcome = "ok" | "client_error" | "server_error";
const remoteEventsPostTotal = new Counter({
  name: "claw_remote_events_post_total",
  help: "Event batches posted by connectors, by how the API answered them.",
  labelNames: ["outcome"] as const,
  registers: [registry],
});

// A delivery of the durable event consumer (`api-consumer`) that JetStream had delivered before (a nak or an ack timeout),
// and how long the longest-redelivered message still being retried has been (`events/redelivery.ts`).
const eventRedeliveredTotal = new Counter({
  name: "claw_api_event_redelivered_total",
  help: "Event consumer deliveries that were redeliveries of a message delivered before.",
  registers: [registry],
});
let redeliveryOldestAge: () => number = () => 0;
const eventRedeliveryOldestAge = new Gauge({
  name: "claw_api_event_redelivery_oldest_age_seconds",
  help: "How long the event consumer has been redelivering the message it has retried longest without acknowledging it; 0 when none.",
  registers: [registry],
  collect() {
    this.set(redeliveryOldestAge());
  },
});

// What the delivery-health sweep told a person about their replies (`remote-agents/delivery-health.ts`): that they are
// delayed, or that they get through again; `told`, or `no_assistant` (nobody to say it through), or `failed` (retried).
export type DeliveryNoticeKind = "delayed" | "recovered";
export type DeliveryNoticeOutcome = "told" | "no_assistant" | "failed";
const deliveryStallNoticesTotal = new Counter({
  name: "claw_delivery_stall_notices_total",
  help: "Notices to a person that their replies are delayed or get through again, by kind and outcome.",
  labelNames: ["kind", "outcome"] as const,
  registers: [registry],
});
// Referenced so a gauge read only by its collect() is not reported unused.
void [deliveryBacklogOldestAge, deliveryBacklogSize, remoteConnectorBacklogAge, remoteConnectorPostFailures, remoteDeliveryStalled,
  notificationSubscriptionsFailing, notificationSubscriptionFailuresMax, eventRedeliveryOldestAge];

export const metrics = {
  /** Handed to the identity client at construction; see @claw/utils identity/. */
  identity: {
    onCache(op, result): void {
      identityCacheTotal.inc({ op, result });
    },
    onStaleServed(op): void {
      identityStaleServedTotal.inc({ op });
    },
    onUpstream(op, outcome, seconds): void {
      identityUpstreamTotal.inc({ op, outcome });
      identityUpstreamSeconds.observe({ op }, seconds);
    },
  } satisfies IdentityMetrics,
  /** Handed to the decision runtime at construction; see @claw/utils decision/. */
  decision: {
    onCall({ scenario, model, path, outcome, seconds, inputTokens, outputTokens }): void {
      decisionCallsTotal.inc({ scenario, model, path, outcome });
      decisionDurationSeconds.observe({ scenario, model, path }, seconds);
      decisionTokensTotal.inc({ scenario, model, path, kind: "input" }, inputTokens);
      decisionTokensTotal.inc({ scenario, model, path, kind: "output" }, outputTokens);
    },
    onShadowCompared(scenario, model, agreed): void {
      decisionShadowTotal.inc({ scenario, model, agreement: agreed ? "agree" : "disagree" });
    },
  } satisfies DecisionMetrics,
  setIdentityClientEnabled(enabled: boolean): void {
    identityClientEnabled.set(enabled ? 1 : 0);
  },
  onAgentDoneSanitized(): void {
    agentDoneSanitizedTotal.inc();
  },
  onAgentDoneRefused(sqlstate: string): void {
    agentDoneRefusedTotal.inc({ sqlstate });
  },
  onSessionCreated(outcome: "ok" | "error"): void {
    sessionCreatedTotal.inc({ outcome });
  },
  onSessionDeleted(outcome: "ok" | "error"): void {
    sessionDeletedTotal.inc({ outcome });
  },
  onMessageDispatched(outcome: "ok" | "error"): void {
    messageDispatchedTotal.inc({ outcome });
  },
  onEventPersisted(outcome: "ok" | "error"): void {
    eventPersistedTotal.inc({ outcome });
  },
  setEventConsumerConsecutiveFailures(n: number): void {
    eventConsumerConsecutiveFailures.set(n);
  },
  onEventQuarantined(reason: EventQuarantineReason): void {
    eventQuarantinedTotal.inc({ reason });
  },
  onEventSanitised(): void {
    eventSanitisedTotal.inc();
  },
  setEventConsumerBacklog(b: { ackPending: number; pending: number; oldestPendingAgeSeconds: number }): void {
    eventConsumerAckPending.set(b.ackPending);
    eventConsumerPending.set(b.pending);
    eventConsumerOldestPendingAge.set(b.oldestPendingAgeSeconds);
  },

  onAdmissionDecision(origin: AdmissionOrigin, decision: AdmissionDecisionLabel): void {
    admissionDecisionTotal.inc({ origin, decision });
  },
  onAdmissionRejected(
    origin: AdmissionOrigin,
    stage: AdmissionStage,
    reason: AdmissionRejectReasonLabel,
  ): void {
    admissionRejectedTotal.inc({ origin, stage, reason });
  },
  setAdmissionEnforced(dimension: AdmissionDimension, enforced: boolean): void {
    admissionEnforced.set({ dimension }, enforced ? 1 : 0);
  },
  setDoorbellDispatchEnabled(enabled: boolean): void {
    doorbellDispatchEnabled.set(enabled ? 1 : 0);
  },

  onRunDispatch(path: DispatchPath, outcome: DispatchOutcome): void {
    runDispatchTotal.inc({ path, outcome });
  },
  onRunDispatchHeld(cause: DispatchHeldCause): void {
    runDispatchHeldTotal.inc({ cause });
  },

  /** Where the delivery gauges read their numbers from; null stops reading (a test, or a process going down). */
  setDeliverySampler(sampler: (() => Promise<DeliverySample | null>) | null): void {
    deliverySampler = sampler;
    deliverySampled = null;
  },
  onRemoteEventsPost(outcome: RemoteEventsPostOutcome): void {
    remoteEventsPostTotal.inc({ outcome });
  },
  onEventRedelivered(): void {
    eventRedeliveredTotal.inc();
  },
  setRedeliveryOldestAge(read: () => number): void {
    redeliveryOldestAge = read;
  },
  onDeliveryStallNotice(kind: DeliveryNoticeKind, outcome: DeliveryNoticeOutcome): void {
    deliveryStallNoticesTotal.inc({ kind, outcome });
  },

  onRunClaim(mode: ClaimMode, outcome: ClaimOutcome): void {
    runClaimTotal.inc({ mode, outcome });
  },
  onRunClaimSkipped(cause: ClaimSkipCause): void {
    runClaimSkippedTotal.inc({ cause });
  },
  onRunClaimExhausted(mode: ClaimMode, reason: ClaimExhaustionReason): void {
    runClaimExhaustedTotal.inc({ mode, reason });
  },
  onRunUnclaim(reason: UnclaimReasonLabel, outcome: HolderVerdict): void {
    runUnclaimTotal.inc({ reason, outcome });
  },
  onRunFailClaim(reason: RunFailClaimReason, outcome: HolderVerdict): void {
    runFailClaimTotal.inc({ reason, outcome });
  },

  onQueueEntered(cause: QueueEntryCause, rows = 1): void {
    if (rows > 0) runQueueEnteredTotal.inc({ cause }, rows);
  },
  onQueueExited(outcome: QueueExitOutcome, rows = 1): void {
    if (rows > 0) runQueueExitedTotal.inc({ outcome }, rows);
  },
  /** A row that never waited carries no marker, and must contribute no wait rather than a zero. */
  observeQueueExit(
    origin: AdmissionOrigin,
    markerIso: string | null | undefined,
    outcome: QueueExitOutcome,
  ): void {
    metrics.onQueueExited(outcome);
    if (!isQueueWaitOutcome(outcome)) return;
    const waited = sojournSeconds(markerIso);
    if (waited === null) return;
    runQueueWaitSeconds.observe({ origin, outcome }, waited);
  },
  onQueueTimeout(everHeld: EverHeld): void {
    runQueueTimeoutTotal.inc({ ever_held: everHeld });
  },
  onDoorbellLeaseRequeued(rows: number): void {
    if (rows > 0) doorbellLeaseRequeuedTotal.inc(rows);
  },
  onWorkItemStaleRejected(source: "worker" | "turn_end" | "sweep" | "watchdog"): void {
    workItemStaleRejectedTotal.inc({ source });
  },
  onAssistantSayRateLimited(notice: "sent" | "already_sent" | "failed"): void {
    assistantSayRateLimitedTotal.inc({ notice });
  },
  onAssistantSaySources(
    outcome: "cited" | "dropped_not_in_turn" | "dropped_invalid" | "dropped_over_cap" | "unreferenced" | "suppressed_link_text", n: number,
  ): void {
    if (n > 0) assistantSaySourcesTotal.inc({ outcome }, n);
  },
  onAssistantSayUnreachable(type: string): void {
    assistantSayUnreachableTotal.inc({ type });
  },
  onAssistantRouterUnsaid(outcome: RouterUnsaidOutcome): void {
    assistantRouterUnsaidTotal.inc({ outcome });
  },
  onA2aPushDelivery(outcome: A2aPushDeliveryOutcome): void {
    a2aPushDeliveryTotal.inc({ outcome });
    if (outcome === "quarantined") a2aPushQuarantinedTotal.inc();
  },
  setA2aPushBacklog(headConsecutiveFailures: number, oldestPendingAgeSeconds: number): void {
    a2aPushHeadConsecutiveFailures.set(headConsecutiveFailures);
    a2aPushOldestPendingAgeSeconds.set(oldestPendingAgeSeconds);
  },
  onUserSkillListed(role: "router", chars: number, truncated: boolean): void {
    userSkillListedChars.observe({ role }, chars);
    if (truncated) userSkillTruncatedTotal.inc({ role });
  },
  onUserSkillRead(role: "router", outcome: "ok" | "not_found" | "not_here"): void {
    userSkillReadTotal.inc({ role, outcome });
  },
  onNotificationDelivery(outcome: NotificationDeliveryOutcome): void {
    notificationDeliveryTotal.inc({ outcome });
  },
  onNotificationQuarantined(reason: NotificationQuarantineReason): void {
    notificationQuarantinedTotal.inc({ reason });
    notificationDeliveryTotal.inc({ outcome: "quarantined" });
  },
  /** Set by a process that has the outbox tables; until then the outbox gauges read 0. */
  setNotificationOutboxReader(reader: (() => Promise<NotificationOutboxHealth>) | null): void {
    notificationOutboxReader = reader;
    notificationOutboxRead = null;
  },
  onUserSkillSave(op: "create" | "update" | "draft" | "delete" | "disable" | "enable" | "undo", outcome: string): void {
    userSkillSaveTotal.inc({ op, outcome });
  },
  onPendingDrainFailure(): void {
    pendingDrainFailuresTotal.inc();
  },
  onPendingQuarantined(): void {
    pendingQuarantinedTotal.inc();
  },
  setPendingQueueState(consecutiveFailures: number, oldestAgeSeconds: number): void {
    pendingConsecutiveFailures.set(Math.max(0, consecutiveFailures));
    pendingOldestAgeSeconds.set(Math.max(0, oldestAgeSeconds));
  },
};
