// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Notices from a platform service for named people, as the Claw HTTP API defines them: what a service posts to
 * `POST /v1/notifications`, what `GET /v1/notifications/{id}` answers, and the `service.notice` event a subscription that
 * lists that type is posted.
 *
 * Types and constants only. The API builds these in `packages/api/src/notifications/service-notices.ts` and
 * `packages/api/src/routes/notifications.ts`.
 */

/** The event type a notice reaches a subscription as. Not in a new subscription's default set: a receiver asks for it. */
export const SERVICE_NOTICE_EVENT_TYPE = "service.notice";

/** What one notice may carry. A request over any of these is refused whole (400), never cut. */
export const SERVICE_NOTICE_LIMITS = {
  recipients: 100,
  source: 64,
  eventType: 64,
  title: 300,
  body: 4000,
  fields: 20,
  fieldKey: 100,
  fieldValue: 500,
  links: 5,
  linkLabel: 100,
  linkUrl: 2000,
  dedupeKey: 200,
} as const;

/** What `source` and `event_type` may be: a lowercase letter, then lowercase letters, digits, `.`, `_` or `-`. */
export const SERVICE_NOTICE_NAME_PATTERN = /^[a-z][a-z0-9._-]*$/;

export interface ServiceNoticeField {
  key: string;
  value: string;
}

/** A link a channel shows only as a button that opens it. */
export interface ServiceNoticeLink {
  label: string;
  url: string;
}

/** The body of `POST /v1/notifications`. */
export interface ServiceNoticeRequest {
  source: string;
  event_type: string;
  /** Claw user ids, 1 to `SERVICE_NOTICE_LIMITS.recipients`. */
  recipients: string[];
  title: string;
  body?: string;
  fields?: ServiceNoticeField[];
  links?: ServiceNoticeLink[];
  /**
   * The caller's own key for this notice. Scoped to the caller, `source` and this key; kept as long as the notice is (the
   * retention). A repeat answers the first notice; a repeat whose source, event type, title, body, fields or links differ is
   * `409 dedupe_key_conflict`. The recipients are not compared.
   */
  dedupe_key?: string;
  /** ISO 8601 with a zone; the time of the request when absent. */
  occurred_at?: string;
}

/**
 * Where a notice stands for one person.
 *
 *  - `pending`: queued, or being retried.
 *  - `delivered`: the person's chat app posted it to them.
 *  - `held`: the chat app took it and holds it (quiet hours, a pause). Not final.
 *  - `muted`: the person muted this source or event type in their chat app.
 *  - `unreachable`: nothing can carry it to them (`reason`: `no_subscription`, `subscription_disabled`, `no_chat`,
 *    `blocked`: the person blocked the chat app's bot).
 *  - `rate_limited`: over the person's own limit (`reason`: `per_source`, `all_sources`); never sent.
 *  - `failed`: given up (`reason`: `expired`, `quarantined`).
 */
export const SERVICE_NOTICE_RECIPIENT_STATES = [
  "pending", "delivered", "held", "muted", "unreachable", "rate_limited", "failed",
] as const;
export type ServiceNoticeRecipientState = (typeof SERVICE_NOTICE_RECIPIENT_STATES)[number];

export interface ServiceNoticeRecipient {
  user_id: string;
  state: ServiceNoticeRecipientState;
  /** Why, for `unreachable`, `rate_limited` and `failed`; absent otherwise. */
  reason?: string;
}

/** What `POST /v1/notifications` (201, or 200 for a repeat) and `GET /v1/notifications/{id}` answer. */
export interface ServiceNoticeView<Time = string> {
  id: string;
  source: string;
  event_type: string;
  created_at: Time;
  recipients: ServiceNoticeRecipient[];
}

/** A notice as posted to one person's subscription. */
export interface ServiceNoticePayload {
  event_id: string;
  type: typeof SERVICE_NOTICE_EVENT_TYPE;
  occurred_at: string;
  user_id: string;
  notification_id: string;
  source: string;
  event_type: string;
  title: string;
  body: string;
  fields: ServiceNoticeField[];
  links: ServiceNoticeLink[];
}

/**
 * What a receiver may answer in a 2xx body as `{"status": ...}` for a `service.notice`, and what each records:
 * `delivered`, `held` and `muted` as themselves; `dropped` (no chat with the person) as `unreachable`; `duplicate` keeps
 * what an earlier copy recorded. Anything else, or no body, is `delivered`.
 */
export const SERVICE_NOTICE_RECEIVER_STATUSES = ["delivered", "held", "muted", "dropped", "duplicate"] as const;
export type ServiceNoticeReceiverStatus = (typeof SERVICE_NOTICE_RECEIVER_STATUSES)[number];

/**
 * What a person's chat app may report about a notice it held: it sent it from its own store, muted it, or could not send it
 * because the person blocked it (`blocked`, recorded as `unreachable` with that reason).
 */
export const SERVICE_NOTICE_RELEASE_STATES = ["delivered", "muted", "blocked"] as const;
export type ServiceNoticeReleaseState = (typeof SERVICE_NOTICE_RELEASE_STATES)[number];

/** Where the person's chat app reports it, with the person's own Claw credential: `POST` with `{"state": ...}`. */
export const serviceNoticeStatePath = (notificationId: string): string =>
  `/v1/notifications/${encodeURIComponent(notificationId)}/recipients/me/state`;
