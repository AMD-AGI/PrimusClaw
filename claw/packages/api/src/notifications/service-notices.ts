// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Notices a platform service sends to named people (`POST /v1/notifications`): one more source of the outbox, not a second
 * delivery path. A notice is written, with one outbox row per person's subscription that lists `service.notice`, in one
 * transaction; from there the outbox delivers it as it delivers everything else (signing, retries, the surface the person
 * used last, quarantine), and the person's chat app decides when it reaches them.
 *
 * Every recipient has a state from the moment the notice is accepted (`SERVICE_NOTICE_RECIPIENT_STATES`): a person with no
 * subscription that takes the type is `unreachable` at once, and one over their own limit `rate_limited`; nobody is left
 * without one. What the outbox does later is read from its rows, and what the chat app said it did (`{"status": ...}`) is
 * recorded when it answers. `held` is not final: the app delivers a held notice when the person's quiet hours or pause end.
 *
 * Limits, counted here in Postgres so that every API replica shares them:
 *  - per caller and source: `callsPerMinute` calls (calls, not recipients: a call names up to 100); over it, 429 and nothing
 *    is written;
 *  - per person: `perSourcePerHour` notices from one source and `allSourcesPerHour` from all; over either, that person alone
 *    is `rate_limited` and the call is accepted for the others.
 *
 * `dedupe_key` is scoped to the caller and source and lives as long as the notice (`retentionDays`). A repeat answers the
 * first notice and sends nothing; a repeat that says something else about the notice (source, event type, title, body,
 * fields or links) is a conflict. The recipients are not compared: a caller that filters its recipients again on a retry
 * may name fewer people, and that is the same notice.
 *
 * Text the service wrote is stored as data and is never put into an assistant's context (`assistant/notices-read.ts` reads it back,
 * as quoted data, only when the person asks).
 */
import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import pino from "pino";
import {
  SERVICE_NOTICE_EVENT_TYPE, SERVICE_NOTICE_LIMITS as LIMITS, SERVICE_NOTICE_NAME_PATTERN, SERVICE_NOTICE_RECEIVER_STATUSES,
  type ServiceNoticeField, type ServiceNoticeLink, type ServiceNoticePayload, type ServiceNoticeRecipient,
  type ServiceNoticeReceiverStatus, type ServiceNoticeRecipientState, type ServiceNoticeReleaseState, type ServiceNoticeView,
} from "@claw/protocol";
import { storableJson } from "@claw/utils";
import { serviceNoticeSettings } from "../config.js";
import { db, inTransaction, type Querier } from "../infra/db.js";
import type { NotifyCaller } from "../auth/notify-caller.js";
import { deterministicEventId, enqueue, kickDelivery, onDelivered } from "./outbox.js";
import { routeToSurface } from "./surfaces.js";
import { guardLinkUrl } from "./url-guard.js";

const logger = pino({ name: "service-notices" });

export async function ensureServiceNoticeSchema(client: pg.PoolClient): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS claw_service_notices (
      notice_id        TEXT PRIMARY KEY,
      caller_client_id TEXT NOT NULL,
      source           TEXT NOT NULL,
      event_type       TEXT NOT NULL,
      dedupe_key       TEXT,
      -- sha256 of what the caller said about the notice (not its recipients): what a repeat of its dedupe_key is compared by.
      content_digest   TEXT NOT NULL,
      content          JSONB NOT NULL,
      occurred_at      TIMESTAMPTZ NOT NULL,
      created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at       TIMESTAMPTZ NOT NULL
    )
  `);
  await client.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_service_notices_dedupe
       ON claw_service_notices(caller_client_id, source, dedupe_key) WHERE dedupe_key IS NOT NULL`,
  );
  await client.query("CREATE INDEX IF NOT EXISTS idx_service_notices_calls ON claw_service_notices(caller_client_id, source, created_at)");
  await client.query("CREATE INDEX IF NOT EXISTS idx_service_notices_expiry ON claw_service_notices(expires_at)");
  await client.query(`
    CREATE TABLE IF NOT EXISTS claw_service_notice_recipients (
      notice_id   TEXT NOT NULL,
      user_id     TEXT NOT NULL,
      source      TEXT NOT NULL,
      state       TEXT NOT NULL,
      reason      TEXT,
      event_id    TEXT NOT NULL,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (notice_id, user_id)
    )
  `);
  await client.query("CREATE INDEX IF NOT EXISTS idx_service_notice_recipients_user ON claw_service_notice_recipients(user_id, created_at)");
}

/** A notice as the caller asked for it, checked and normalised. */
export interface NoticeRequest {
  source: string;
  eventType: string;
  recipients: string[];
  title: string;
  body: string;
  fields: ServiceNoticeField[];
  links: ServiceNoticeLink[];
  dedupeKey: string | null;
  occurredAt: Date | null;
}

export type Refusal = { status: number; error: string; message: string; retryAfterSeconds?: number };

const KNOWN_KEYS = new Set(["source", "event_type", "recipients", "title", "body", "fields", "links", "dedupe_key", "occurred_at"]);
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const MAX_USER_ID_CHARS = 128;
const ZONED_TIME = /(Z|[+-]\d{2}:?\d{2})$/i;

const bad = (message: string): Refusal => ({ status: 400, error: "invalid_notice", message });
const isText = (v: unknown, max: number, min = 1): v is string => typeof v === "string" && v.length >= min && v.length <= max;

function checkFields(raw: unknown): ServiceNoticeField[] | Refusal {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > LIMITS.fields) return bad(`fields must be a list of at most ${LIMITS.fields}`);
  const fields: ServiceNoticeField[] = [];
  for (const f of raw) {
    const key = (f as Record<string, unknown> | null)?.key;
    const value = (f as Record<string, unknown> | null)?.value;
    if (!isText(key, LIMITS.fieldKey) || !isText(value, LIMITS.fieldValue, 0)) {
      return bad(`each field is {key, value}: a key of 1 to ${LIMITS.fieldKey} characters, a value of at most ${LIMITS.fieldValue}`);
    }
    fields.push({ key, value });
  }
  return fields;
}

function checkLinks(raw: unknown): ServiceNoticeLink[] | Refusal {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > LIMITS.links) return bad(`links must be a list of at most ${LIMITS.links}`);
  const links: ServiceNoticeLink[] = [];
  for (const [i, l] of raw.entries()) {
    const label = (l as Record<string, unknown> | null)?.label;
    const url = (l as Record<string, unknown> | null)?.url;
    if (!isText(label, LIMITS.linkLabel) || !isText(url, LIMITS.linkUrl)) {
      return bad(`each link is {label, url}: a label of 1 to ${LIMITS.linkLabel} characters, a url of at most ${LIMITS.linkUrl}`);
    }
    const guard = guardLinkUrl(url);
    if (!guard.ok) return { status: 400, error: "link_refused", message: `links[${i}]: ${guard.reason}` };
    links.push({ label, url: guard.url });
  }
  return links;
}

function checkRecipients(raw: unknown): string[] | Refusal {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > LIMITS.recipients) {
    return bad(`recipients must name 1 to ${LIMITS.recipients} user ids`);
  }
  for (const id of raw) {
    if (typeof id !== "string" || !id || id.length > MAX_USER_ID_CHARS || id !== id.trim() || CONTROL_CHARS.test(id)) {
      return bad("each recipient is a user id, exactly as Claw knows it");
    }
  }
  return [...new Set(raw as string[])];
}

/** The body of `POST /v1/notifications` as a notice, or why it is refused. Nothing is cut: an over-long value is refused. */
export function parseNoticeRequest(raw: unknown): NoticeRequest | Refusal {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return bad("the body is a JSON object");
  const b = raw as Record<string, unknown>;
  const unknown = Object.keys(b).find((k) => !KNOWN_KEYS.has(k));
  if (unknown !== undefined) return bad(`unknown field: ${unknown.slice(0, 64)}`);
  for (const [key, max] of [["source", LIMITS.source], ["event_type", LIMITS.eventType]] as const) {
    const v = b[key];
    if (!isText(v, max) || !SERVICE_NOTICE_NAME_PATTERN.test(v)) {
      return bad(`${key} is a lowercase name of 1 to ${max} characters (a letter, then letters, digits, '.', '_' or '-')`);
    }
  }
  const recipients = checkRecipients(b.recipients);
  if ("status" in recipients) return recipients;
  if (!isText(b.title, LIMITS.title) || !b.title.trim()) return bad(`title is 1 to ${LIMITS.title} characters`);
  if (b.body !== undefined && !isText(b.body, LIMITS.body, 0)) return bad(`body is at most ${LIMITS.body} characters`);
  const fields = checkFields(b.fields);
  if ("status" in fields) return fields;
  const links = checkLinks(b.links);
  if ("status" in links) return links;
  if (b.dedupe_key !== undefined && !isText(b.dedupe_key, LIMITS.dedupeKey)) {
    return bad(`dedupe_key is 1 to ${LIMITS.dedupeKey} characters`);
  }
  let occurredAt: Date | null = null;
  if (b.occurred_at !== undefined) {
    const at = typeof b.occurred_at === "string" && ZONED_TIME.test(b.occurred_at) ? new Date(b.occurred_at) : null;
    if (!at || Number.isNaN(at.getTime())) return bad("occurred_at is an ISO 8601 time with a zone");
    occurredAt = at;
  }
  return {
    source: b.source as string, eventType: b.event_type as string, recipients, title: b.title, body: (b.body as string | undefined) ?? "",
    fields, links, dedupeKey: (b.dedupe_key as string | undefined) ?? null, occurredAt,
  };
}

/** What a repeat of a `dedupe_key` is compared by: what the caller says about the notice, never its recipients or time. */
export function contentDigest(n: Pick<NoticeRequest, "source" | "eventType" | "title" | "body" | "fields" | "links">): string {
  const said = [n.source, n.eventType, n.title, n.body, n.fields.map((f) => [f.key, f.value]), n.links.map((l) => [l.label, l.url])];
  return createHash("sha256").update(JSON.stringify(said)).digest("hex");
}

/** The outbox event id of a notice for one person: a redelivered copy carries the same, which the receiver dedups by. */
export function noticeEventId(noticeId: string, userId: string): string {
  return deterministicEventId(SERVICE_NOTICE_EVENT_TYPE, noticeId, userId);
}

const lockAll = (q: Querier, keys: string[]) =>
  q("SELECT pg_advisory_xact_lock(hashtextextended(k, 0)) FROM unnest($1::text[]) AS k ORDER BY k", [[...keys].sort()]);

/** Seam for a test: the after-commit kick of the outbox's delivery. */
export const serviceNoticePorts = { kickDelivery };

export type AcceptResult =
  | { status: 200 | 201; view: ServiceNoticeView<Date> }
  | { status: number; refusal: Refusal };

/** The existing notice under this key, or the refusal a different one under it is; null when the key is free. */
async function repeatOf(q: Querier, caller: NotifyCaller, n: NoticeRequest): Promise<AcceptResult | null> {
  if (n.dedupeKey === null) return null;
  const found = (await q(
    `SELECT notice_id, content_digest, expires_at <= NOW() AS expired FROM claw_service_notices
      WHERE caller_client_id = $1 AND source = $2 AND dedupe_key = $3`,
    [caller.clientId, n.source, n.dedupeKey],
  )).rows[0] as { notice_id: string; content_digest: string; expired: boolean } | undefined;
  if (!found) return null;
  if (found.expired) {
    // Past its lifetime and not swept yet: the key is free again.
    await q("DELETE FROM claw_service_notice_recipients WHERE notice_id = $1", [found.notice_id]);
    await q("DELETE FROM claw_service_notices WHERE notice_id = $1", [found.notice_id]);
    return null;
  }
  if (found.content_digest !== contentDigest(n)) {
    const message = "this dedupe_key names a notice with another source, event type, title, body, fields or links";
    return { status: 409, refusal: { status: 409, error: "dedupe_key_conflict", message } };
  }
  const view = await readNoticeWith(q, caller.clientId, found.notice_id);
  return view ? { status: 200, view } : null;
}

/** The refusal of a call over the caller's limit for this source, with when the oldest call in the window ages out. */
async function overCallLimit(q: Querier, caller: NotifyCaller, source: string, limit: number): Promise<Refusal | null> {
  const row = (await q(
    `SELECT COUNT(*)::int AS n, EXTRACT(EPOCH FROM (MIN(created_at) + interval '1 minute' - NOW()))::float8 AS wait
       FROM claw_service_notices WHERE caller_client_id = $1 AND source = $2 AND created_at > NOW() - interval '1 minute'`,
    [caller.clientId, source],
  )).rows[0] as { n: number; wait: number | null };
  if (row.n < limit) return null;
  return {
    status: 429, error: "rate_limited", message: `at most ${limit} calls a minute for one source`,
    retryAfterSeconds: Math.max(1, Math.ceil(Number(row.wait ?? 60))),
  };
}

/** Per person: why they are over their own limit for this source (`per_source`, `all_sources`), or undefined. */
async function recipientsOverLimit(q: Querier, users: string[], source: string, perSource: number, all: number): Promise<Map<string, string>> {
  const counted = (await q(
    `SELECT user_id, COUNT(*) FILTER (WHERE source = $2)::int AS from_source, COUNT(*)::int AS from_all
       FROM claw_service_notice_recipients
      WHERE user_id = ANY($1::text[]) AND created_at > NOW() - interval '1 hour' AND state NOT IN ('rate_limited', 'unreachable')
      GROUP BY user_id`,
    [users, source],
  )).rows as Array<{ user_id: string; from_source: number; from_all: number }>;
  const over = new Map<string, string>();
  for (const c of counted) {
    if (c.from_source >= perSource) over.set(c.user_id, "per_source");
    else if (c.from_all >= all) over.set(c.user_id, "all_sources");
  }
  return over;
}

/** Each person's subscriptions that take `service.notice`: the enabled ones, and whether any disabled one exists. */
async function subscriptionsOf(q: Querier, users: string[]): Promise<Map<string, { enabled: Array<{ subscription_id: string; surface: string }>; disabled: boolean }>> {
  const rows = (await q(
    `SELECT subscription_id, owner_user_id, surface, enabled FROM claw_notification_subscriptions
      WHERE owner_user_id = ANY($1::text[]) AND $2 = ANY(event_types)`,
    [users, SERVICE_NOTICE_EVENT_TYPE],
  )).rows as Array<{ subscription_id: string; owner_user_id: string; surface: string; enabled: boolean }>;
  const byUser = new Map<string, { enabled: Array<{ subscription_id: string; surface: string }>; disabled: boolean }>();
  for (const r of rows) {
    const entry = byUser.get(r.owner_user_id) ?? { enabled: [], disabled: false };
    if (r.enabled) entry.enabled.push({ subscription_id: r.subscription_id, surface: r.surface });
    else entry.disabled = true;
    byUser.set(r.owner_user_id, entry);
  }
  return byUser;
}

/** Write the notice, each person's state and the outbox rows of those who can be reached. */
async function writeNotice(q: Querier, caller: NotifyCaller, n: NoticeRequest): Promise<{ noticeId: string; queued: number }> {
  const settings = serviceNoticeSettings();
  const noticeId = `ntc_${randomUUID().replace(/-/g, "")}`;
  const content = storableJson({ title: n.title, body: n.body, fields: n.fields, links: n.links });
  const inserted = (await q(
    `INSERT INTO claw_service_notices
       (notice_id, caller_client_id, source, event_type, dedupe_key, content_digest, content, occurred_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, COALESCE($8::timestamptz, NOW()), NOW() + make_interval(days => $9))
     RETURNING occurred_at`,
    [noticeId, caller.clientId, n.source, n.eventType, n.dedupeKey, contentDigest(n), JSON.stringify(content), n.occurredAt, settings.retentionDays],
  )).rows[0] as { occurred_at: Date };
  await lockAll(q, n.recipients.map((u) => JSON.stringify(["claw-notice-recipient", u])));
  const over = await recipientsOverLimit(q, n.recipients, n.source, settings.perSourcePerHour, settings.allSourcesPerHour);
  const subs = await subscriptionsOf(q, n.recipients);
  let queued = 0;
  for (const userId of n.recipients) {
    const eventId = noticeEventId(noticeId, userId);
    let state: ServiceNoticeRecipientState = "pending";
    let reason: string | null = null;
    const mine = subs.get(userId);
    const limited = over.get(userId);
    if (limited) {
      state = "rate_limited";
      reason = limited;
    } else if (!mine?.enabled.length) {
      state = "unreachable";
      reason = mine?.disabled ? "subscription_disabled" : "no_subscription";
    } else {
      const payload: ServiceNoticePayload = {
        event_id: eventId, type: SERVICE_NOTICE_EVENT_TYPE, occurred_at: inserted.occurred_at.toISOString(), user_id: userId,
        notification_id: noticeId, source: n.source, event_type: n.eventType, title: n.title, body: n.body, fields: n.fields, links: n.links,
      };
      queued += await enqueue(eventId, await routeToSurface(q, userId, mine.enabled), payload, q);
    }
    await q(
      `INSERT INTO claw_service_notice_recipients (notice_id, user_id, source, state, reason, event_id) VALUES ($1, $2, $3, $4, $5, $6)`,
      [noticeId, userId, n.source, state, reason, eventId],
    );
  }
  return { noticeId, queued };
}

/**
 * Accept a notice from `caller`: the repeat of an earlier one (200), a new one (201), or the refusal (403 for a source the
 * caller may not send, 409 for a conflicting `dedupe_key`, 429 over the call limit). One transaction: a refusal writes nothing.
 */
export async function acceptNotice(caller: NotifyCaller, n: NoticeRequest): Promise<AcceptResult> {
  if (!caller.sources.includes(n.source)) {
    return { status: 403, refusal: { status: 403, error: "source_not_allowed", message: "this caller may not send that source" } };
  }
  const settings = serviceNoticeSettings();
  const result = await inTransaction(async (q) => {
    const keys = [JSON.stringify(["claw-notice-calls", caller.clientId, n.source])];
    if (n.dedupeKey !== null) keys.push(JSON.stringify(["claw-notice-key", caller.clientId, n.source, n.dedupeKey]));
    await lockAll(q, keys);
    const repeat = await repeatOf(q, caller, n);
    if (repeat) return { result: repeat, queued: 0 };
    const limited = await overCallLimit(q, caller, n.source, settings.callsPerMinute);
    if (limited) return { result: { status: 429, refusal: limited } as AcceptResult, queued: 0 };
    const { noticeId, queued } = await writeNotice(q, caller, n);
    const view = await readNoticeWith(q, caller.clientId, noticeId);
    if (!view) throw new Error("a notice written in this transaction was not found in it");
    return { result: { status: 201, view } as AcceptResult, queued };
  });
  if (result.queued > 0) void serviceNoticePorts.kickDelivery();
  if (result.result.status === 201 && "view" in result.result) {
    logger.info({ caller: caller.clientId, source: n.source, noticeId: result.result.view.id, recipients: n.recipients.length, queued: result.queued }, "service_notice.accepted");
  }
  return result.result;
}

interface OutboxSummary { delivered: boolean; open: boolean; statuses: string[]; quarantined: boolean }

/** A recipient still `pending` here, read from the outbox rows of their event: what the delivery loop did with them. */
export function stateFromOutbox(rows: OutboxSummary | undefined): { state: ServiceNoticeRecipientState; reason?: string } {
  if (!rows || rows.open) return { state: rows?.delivered ? "delivered" : "pending" };
  if (rows.delivered) return { state: "delivered" };
  if (rows.statuses.includes("http_410_blocked")) return { state: "unreachable", reason: "blocked" };
  if (rows.statuses.includes("http_410")) return { state: "unreachable", reason: "no_chat" };
  if (rows.statuses.includes("subscription_gone")) return { state: "unreachable", reason: "subscription_disabled" };
  if (rows.quarantined) return { state: "failed", reason: "quarantined" };
  return { state: "failed", reason: "expired" };
}

async function readNoticeWith(q: Querier, callerClientId: string, noticeId: string): Promise<ServiceNoticeView<Date> | null> {
  const notice = (await q(
    `SELECT notice_id, source, event_type, created_at FROM claw_service_notices
      WHERE notice_id = $1 AND caller_client_id = $2 AND expires_at > NOW()`,
    [noticeId, callerClientId],
  )).rows[0] as { notice_id: string; source: string; event_type: string; created_at: Date } | undefined;
  if (!notice) return null;
  const recipients = (await q(
    "SELECT user_id, state, reason, event_id FROM claw_service_notice_recipients WHERE notice_id = $1 ORDER BY user_id",
    [noticeId],
  )).rows as Array<{ user_id: string; state: ServiceNoticeRecipientState; reason: string | null; event_id: string }>;
  const now = await currentStates(q, recipients);
  return {
    id: notice.notice_id, source: notice.source, event_type: notice.event_type, created_at: notice.created_at,
    recipients: recipients.map((r, i): ServiceNoticeRecipient => ({ user_id: r.user_id, ...now[i] })),
  };
}

type RecordedState = { state: ServiceNoticeRecipientState; reason: string | null; event_id: string };

/** Each recipient's state now: as recorded, or, while it is still `pending`, from its outbox rows. */
async function currentStates(q: Querier, rows: readonly RecordedState[]): Promise<Array<{ state: ServiceNoticeRecipientState; reason?: string }>> {
  const pending = rows.filter((r) => r.state === "pending").map((r) => r.event_id);
  const outbox = new Map<string, OutboxSummary>();
  if (pending.length) {
    for (const r of (await q(
      `SELECT event_id, bool_or(delivered_at IS NOT NULL) AS delivered, bool_or(delivered_at IS NULL AND dropped_at IS NULL) AS open,
              array_agg(COALESCE(last_status, '')) AS statuses, bool_or(quarantined_at IS NOT NULL) AS quarantined
         FROM claw_notification_outbox WHERE event_id = ANY($1::text[]) GROUP BY event_id`,
      [pending],
    )).rows as Array<OutboxSummary & { event_id: string }>) outbox.set(r.event_id, r);
  }
  return rows.map((r) => {
    const now = r.state === "pending" ? stateFromOutbox(outbox.get(r.event_id)) : { state: r.state, reason: r.reason ?? undefined };
    return { state: now.state, ...(now.reason ? { reason: now.reason } : {}) };
  });
}

/** One notice as the person it was sent to may read it back: what the service wrote, and where it stands for them. */
export interface RecipientNotice {
  id: string;
  source: string;
  event_type: string;
  occurred_at: Date;
  title: string;
  body: string;
  fields: ServiceNoticeField[];
  links: ServiceNoticeLink[];
  state: ServiceNoticeRecipientState;
  reason?: string;
}

/** The most notices one read returns. */
export const RECIPIENT_NOTICES_MAX = 20;

/** A person's own notices still kept, newest first, optionally only one source, one event type or one notice. */
export async function recipientNotices(
  userId: string,
  filter: { source?: string; eventType?: string; noticeId?: string; limit?: number } = {},
): Promise<RecipientNotice[]> {
  const q: Querier = (text, params) => db.query(text, params);
  const rows = (await q(
    `SELECT n.notice_id, n.source, n.event_type, n.occurred_at, n.content, r.state, r.reason, r.event_id
       FROM claw_service_notice_recipients r JOIN claw_service_notices n ON n.notice_id = r.notice_id
      WHERE r.user_id = $1 AND n.expires_at > NOW()
        AND ($2::text IS NULL OR n.source = $2) AND ($3::text IS NULL OR n.event_type = $3) AND ($4::text IS NULL OR n.notice_id = $4)
      ORDER BY n.occurred_at DESC, n.notice_id LIMIT $5`,
    [userId, filter.source ?? null, filter.eventType ?? null, filter.noticeId ?? null, Math.min(filter.limit ?? RECIPIENT_NOTICES_MAX, RECIPIENT_NOTICES_MAX)],
  )).rows as Array<RecordedState & {
    notice_id: string; source: string; event_type: string; occurred_at: Date;
    content: { title: string; body: string; fields: ServiceNoticeField[]; links: ServiceNoticeLink[] };
  }>;
  const now = await currentStates(q, rows);
  return rows.map((r, i) => ({
    id: r.notice_id, source: r.source, event_type: r.event_type, occurred_at: r.occurred_at,
    title: r.content.title, body: r.content.body, fields: r.content.fields, links: r.content.links, ...now[i],
  }));
}

/** A notice as its caller may read it; null for a notice that is not the caller's, or no longer kept. */
export function readNotice(callerClientId: string, noticeId: string): Promise<ServiceNoticeView<Date> | null> {
  return readNoticeWith((text, params) => db.query(text, params), callerClientId, noticeId);
}

/**
 * The state a receiver's word records, and the states it may replace. `delivered` replaces anything but itself; `held` and
 * `muted` replace what the app had not shown yet; `dropped` (no chat with the person) only a `pending`; `duplicate` (an
 * earlier copy was taken) only a `pending`, as `delivered`: what that copy recorded stands.
 */
function recordedAs(word: string | undefined): { state: ServiceNoticeRecipientState; reason: string | null; over: string[] } {
  const status: ServiceNoticeReceiverStatus | undefined = SERVICE_NOTICE_RECEIVER_STATUSES.find((s) => s === word);
  switch (status) {
    case "held": return { state: "held", reason: null, over: ["pending", "unreachable"] };
    case "muted": return { state: "muted", reason: null, over: ["pending", "unreachable"] };
    case "dropped": return { state: "unreachable", reason: "no_chat", over: ["pending"] };
    case "duplicate": return { state: "delivered", reason: null, over: ["pending"] };
    // (`delivered`, and an answer without a word of this list: the app took the event)
    case "delivered":
    case undefined: return { state: "delivered", reason: null, over: ["pending", "held", "muted", "unreachable"] };
  }
}

/** Record what the person's chat app said it did with a notice it took. Call once at start-up, with the notification worker. */
export function registerServiceNoticeDeliveryHook(): void {
  onDelivered([SERVICE_NOTICE_EVENT_TYPE], async ({ payload, receiverStatus }) => {
    if (payload.type !== SERVICE_NOTICE_EVENT_TYPE) return;
    const to = recordedAs(receiverStatus);
    await db.query(
      `UPDATE claw_service_notice_recipients SET state = $3, reason = $4, updated_at = NOW()
        WHERE notice_id = $1 AND user_id = $2 AND state = ANY($5::text[])`,
      [payload.notification_id, payload.user_id, to.state, to.reason, to.over],
    );
  });
}

/**
 * The person's chat app sent a notice it held (quiet hours, a pause) from its own store, muted it then, or found itself
 * blocked: the person's state moves on from `held`. Only `held` moves; the same report again is answered as done, so the app may repeat it. `not_found` for a
 * notice that is not the person's or no longer kept.
 */
export async function releaseHeldNotice(
  userId: string, noticeId: string, to: ServiceNoticeReleaseState,
): Promise<{ outcome: "moved" | "already"; state: ServiceNoticeReleaseState } | { outcome: "not_found" } | { outcome: "not_held"; state: ServiceNoticeRecipientState }> {
  const recorded = to === "blocked" ? { state: "unreachable", reason: "blocked" } : { state: to, reason: null };
  const row = (await db.query(
    `UPDATE claw_service_notice_recipients r SET state = $3, reason = $4, updated_at = NOW()
       FROM claw_service_notices n
      WHERE r.notice_id = $1 AND r.user_id = $2 AND n.notice_id = r.notice_id AND n.expires_at > NOW() AND r.state = 'held'
      RETURNING r.state`,
    [noticeId, userId, recorded.state, recorded.reason],
  )).rows[0];
  if (row) return { outcome: "moved", state: to };
  const now = (await db.query(
    `SELECT r.state, r.reason FROM claw_service_notice_recipients r JOIN claw_service_notices n ON n.notice_id = r.notice_id
      WHERE r.notice_id = $1 AND r.user_id = $2 AND n.expires_at > NOW()`,
    [noticeId, userId],
  )).rows[0] as { state: ServiceNoticeRecipientState; reason: string | null } | undefined;
  if (!now) return { outcome: "not_found" };
  if (now.state === recorded.state && now.reason === recorded.reason) return { outcome: "already", state: to };
  return { outcome: "not_held", state: now.state };
}

const SWEEP_MS = 10 * 60_000;
const SWEEP_BATCH = 1000;
let sweepTimer: NodeJS.Timeout | null = null;

/** Delete notices past their lifetime, with their recipients: their `dedupe_key` is free again. Returns how many. Never throws. */
export async function sweepExpiredNotices(): Promise<number> {
  try {
    return await inTransaction(async (q) => {
      const ids = (await q(
        "SELECT notice_id FROM claw_service_notices WHERE expires_at <= NOW() ORDER BY expires_at LIMIT $1 FOR UPDATE SKIP LOCKED",
        [SWEEP_BATCH],
      )).rows.map((r) => String(r.notice_id));
      if (!ids.length) return 0;
      await q("DELETE FROM claw_service_notice_recipients WHERE notice_id = ANY($1::text[])", [ids]);
      await q("DELETE FROM claw_service_notices WHERE notice_id = ANY($1::text[])", [ids]);
      return ids.length;
    });
  } catch (err) {
    logger.error({ err }, "service_notice.sweep_failed");
    return 0;
  }
}

export function startServiceNoticeSweeper(): void {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => { void sweepExpiredNotices(); }, SWEEP_MS);
  sweepTimer.unref();
}

