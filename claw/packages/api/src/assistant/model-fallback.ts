// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A turn of the assistant the gateway refused because of the user's key -- it has no binding to the upstream subscription, or the
 * subscription key it is bound to is refused as invalid (`key-refusal.ts`) -- run again once on the fallback model, which needs none.
 *
 * Claw calls a model with the user's own key. A key with no subscription binding is refused by the gateway for a model behind that
 * subscription, before the model runs: the turn fails with nothing done, and its whole text is the gateway's refusal. The gateway's
 * own model list may still name the model (`model-choice.ts` cannot tell beforehand), so this is where such a turn is caught: at its
 * end, for a task item's worker, a review item's session and the user's router alike.
 *
 * Once per refused turn (`claw_assistant_model_fallbacks`, keyed by the turn's message), and never for a turn that already ran on the
 * fallback: its failure is reported as any other. A task or review item moves to the fallback model for good (its session's model and
 * `params.model`, with `params.model_asked` the one refused); the router's model is the deployment's, so only the turn run again takes
 * the fallback (`rerunModelOf`, read when that turn's request is finished). The user is told once, in the language of the turn, which
 * model ran instead and where to bind the key (`CLAW_ASSISTANT_KEY_BINDING_URL`). A user's router turns are run again every time their key
 * is refused, but the reminder to bind it is said once per user and kind of refusal, with the steps the deployment gives
 * (`CLAW_ASSISTANT_KEY_BINDING_STEPS`): not under every message they send.
 *
 * Which turns are run again:
 *  - a worker's, with the words of its run (the brief or the instruction it was given);
 *  - a review item's first turn only, the one the person's request made; a later turn of a review was the person's own message in the
 *    session, which only they can send again;
 *  - a router's turn that answers a message the user sent: the message is queued again, and what the route wrote down about it (how it
 *    was authenticated, when, its context) is copied to the new turn's id, so the turn acts for the person exactly as the refused one
 *    would have and goes stale at the same moment. A turn a worker's report started is not run again: the report is on its item, which
 *    the next turn lists.
 *
 * Only with model choice on (`modelChoiceOn`) and a fallback model on the allow-list; otherwise this asks nothing of the database.
 */
import pino from "pino";
import {
  CLAW_ASSISTANT_KEY_BINDING_STEPS, CLAW_ASSISTANT_KEY_BINDING_STEPS_ZH, CLAW_ASSISTANT_KEY_BINDING_URL, CLAW_NOTIFICATIONS_ENABLED,
} from "../config.js";
import { db, inTransaction, type Querier } from "../infra/db.js";
import { queuedMessageId } from "../tasks/chat-run.js";
import { detectLanguage } from "./language.js";
import { drainSessionIfIdle, queueServerMessage, type QueuedServerMessage } from "./messages.js";
import { fallbackModel, modelChoiceOn } from "./model-choice.js";
import { keyRefusalOf, keyRefusalOfEnd, type KeyRefusal } from "./key-refusal.js";
import { recordSystemNotice, UNSENT_SAY_HOURS, type SayDeps } from "./outbound.js";
import { told } from "./silent-sweep.js";
import { deterministicEventId } from "../notifications/outbox.js";
import { queueReviewFirstTurnAgain } from "./review-items.js";
import { redactStoredText } from "@claw/utils";

const logger = pino({ name: "assistant-model-fallback" });

/** Whether a failed turn's text is the gateway's refusal of a key with no subscription binding (`key-refusal.ts`). */
export function isMissingKeyRefusal(text: unknown): boolean {
  return keyRefusalOf(text) === "missing";
}

/** The model the turn under `messageId` runs on when it is a router turn run again here, or null. */
export async function rerunModelOf(sessionId: string, messageId: string): Promise<string | null> {
  if (!modelChoiceOn() || !messageId) return null;
  const row = (await db.query(
    "SELECT model FROM claw_assistant_model_fallbacks WHERE session_id = $1 AND rerun_message_id = $2", [sessionId, messageId],
  )).rows[0] as { model: string } | undefined;
  return row?.model ?? null;
}

export interface FailedTurn {
  sessionId: string;
  /** The runs the completion closed. */
  runIds: string[];
  messageId?: string;
  failed: boolean;
  interrupted: boolean;
  finalText?: string;
  failureReason?: string;
}

export type Whose =
  | { kind: "router"; ownerId: string }
  | { kind: "task" | "review"; ownerId: string; itemId: string; seq: number };

async function whoseSession(sessionId: string): Promise<Whose | null> {
  const router = (await db.query("SELECT user_id FROM claw_assistants WHERE session_id = $1", [sessionId])).rows[0] as { user_id: string } | undefined;
  if (router) return { kind: "router", ownerId: router.user_id };
  const item = (await db.query(
    "SELECT item_id, user_id, kind, seq FROM claw_work_items WHERE worker_session_id = $1", [sessionId],
  )).rows[0] as { item_id: string; user_id: string; kind: string; seq: number } | undefined;
  if (!item || (item.kind !== "task" && item.kind !== "review")) return null;
  return { kind: item.kind, ownerId: item.user_id, itemId: item.item_id, seq: Number(item.seq) };
}

/** What the operator gave for binding the key, for a reply in Chinese or not (`CLAW_ASSISTANT_KEY_BINDING_STEPS_ZH` first for one): at most 600 characters. */
export const BINDING_STEPS_MAX = 600;
function bindingSteps(zh: boolean, plain: string, chinese: string): string {
  const text = (zh && chinese.trim() ? chinese : plain).trim();
  return Array.from(text).slice(0, BINDING_STEPS_MAX).join("");
}

export interface BindingText {
  /** Where the key is bound (`CLAW_ASSISTANT_KEY_BINDING_URL`). */
  url: string;
  /** The steps (`CLAW_ASSISTANT_KEY_BINDING_STEPS`), and the ones for a reply in Chinese. */
  steps: string;
  stepsZh: string;
}

const bindingNow = (): BindingText => ({
  url: CLAW_ASSISTANT_KEY_BINDING_URL, steps: CLAW_ASSISTANT_KEY_BINDING_STEPS, stepsZh: CLAW_ASSISTANT_KEY_BINDING_STEPS_ZH,
});

/**
 * What the user is told of a turn run again on the fallback model, in the language of what they wrote. The router's is a reminder, said
 * once (`reminderKey`): why the key was refused, which model answered instead and that its answers may differ, that binding is done once
 * and that this reminder is not normally repeated, then the steps the deployment gives and the address, or the address alone. An item's says which item runs
 * again on which model, and where to bind.
 */
export function notice(whose: Whose, refusal: KeyRefusal, from: string | null, to: string, words: string, binding: BindingText = bindingNow()): string {
  const zh = detectLanguage(words) === "Chinese";
  const { url } = binding;
  const steps = bindingSteps(zh, binding.steps, binding.stepsZh);
  const was = from ?? (zh ? "默认模型" : "the default model");
  const invalid = refusal === "invalid";
  const why = invalid
    ? (zh ? "你绑定的 APIM Key 无效或已过期" : "the APIM key bound to your key is invalid or expired")
    : (zh ? "你的 key 还没有绑定 APIM Key" : "your key has no APIM key bound");
  const cure = invalid
    ? (zh ? "重新上传有效的 APIM Key 后" : "Upload a valid APIM key")
    : (zh ? "上传 APIM Key 后" : "Upload an APIM key");
  if (whose.kind === "router") {
    const where = steps
      ? `\n${zh ? "绑定步骤：" : "To bind it:"}\n${steps}${url ? `\n${url}` : ""}`
      : url ? `\n${zh ? `${cure}即可使用 ${was}：` : `${cure} to use ${was}:`}\n${url}` : "";
    return zh
      ? `${why}，用不了 ${was}，这条消息改用 ${to} 处理，回答质量可能有差别。绑定一次就好，这条提示一般不会重复。${where}`
      : `${why[0].toUpperCase()}${why.slice(1)}, so ${was} could not answer; ${to} handled this message instead, and its answers may differ. Bind it once; this reminder is not normally repeated.${where}`;
  }
  return zh
    ? `#${whose.seq} 用 ${was} 时被拒：${why}。已改用 ${to} 重新运行。${url ? `${cure}再说一次即可改回 ${was}：\n${url}` : ""}`
    : `#${whose.seq} was refused on ${was}: ${why}. It runs again on ${to}.${url ? ` ${cure}, then ask again to use ${was}:\n${url}` : ""}`;
}

/**
 * The key of a notice: the router's reminder is one per kind of refusal for the user (a notice is stored once per user and key, and
 * the say that holds it stays), so that the second message of a user without a binding is answered on the fallback with nothing added,
 * and a user who bound a key that is then refused as invalid is told that once, too (`freshReminderKey` says when it is said again). An
 * item's notice is its own, per run.
 */
export function reminderKey(whose: Whose, refusal: KeyRefusal, sessionId: string, messageId: string, generation = 0): string {
  return whose.kind === "router" ? `model_fallback_reminder:${refusal}${generation ? `:${generation}` : ""}` : `model_fallback:${sessionId}:${messageId}`;
}

/** How many times a reminder that never reached the user is said again. */
export const REMINDER_GENERATIONS_MAX = 5;

/**
 * The key to store the router's reminder under for this user and kind of refusal, or null when they are told: a reminder that was
 * told as the silent sweep counts it (`told`: delivered; or still queued for a channel and being retried; or shown in their assistant's
 * session when no channel of theirs takes it, so that a channel whose delivery failed is not told by the session), or that was stored
 * lately enough for a subscription that comes to still be handed it (`UNSENT_SAY_HOURS`, as the delivery
 * retries last). A reminder stored longer ago that reached nobody is said again, under the next generation's key, so that "once" is
 * once told and not once stored: a user with no channel for a day does not go without it for good.
 */
export async function freshReminderKey(
  userId: string, refusal: KeyRefusal, q: Querier = (t, p) => db.query(t, p), notifications: boolean = CLAW_NOTIFICATIONS_ENABLED,
): Promise<string | null> {
  const whose: Whose = { kind: "router", ownerId: userId };
  for (let generation = 0; generation < REMINDER_GENERATIONS_MAX; generation += 1) {
    const key = reminderKey(whose, refusal, "", "", generation);
    const said = (await q(
      `SELECT (${told(notifications)}) AS delivered, s.created_at > NOW() - make_interval(hours => $2) AS recent
         FROM claw_assistant_says s WHERE s.say_id = $1`,
      [deterministicEventId("assistant.notice", userId, key), UNSENT_SAY_HOURS],
    )).rows[0] as { delivered: boolean; recent: boolean } | undefined;
    if (!said) return key;
    if (said.delivered || said.recent) return null;
  }
  return null;
}

/**
 * The completion handler's hook, before it records how the turn ended: `rerun` when the turn was queued again on the fallback model (the
 * caller then records nothing of the refused turn, which is not over for the user), `skipped` otherwise.
 */
export async function rerunOnFallback(end: FailedTurn, deps: SayDeps = {}): Promise<"rerun" | "skipped"> {
  if (!modelChoiceOn() || !end.failed || end.interrupted || !end.runIds.length) return "skipped";
  const refusal = keyRefusalOfEnd(end);
  if (!refusal) return "skipped";
  const to = fallbackModel();
  if (!to) return "skipped";
  const run = (await db.query(
    `SELECT t.task_id, t.metadata->>'message_id' AS message_id, COALESCE(t.prompt, t.input->>'prompt', '') AS prompt,
            COALESCE(t.input->>'model', s.model) AS model
       FROM claw_tasks t JOIN claw_sessions s ON s.session_id = t.session_id
      WHERE t.session_id = $1 AND t.task_id = ANY($2::text[]) AND t.origin = 'chat' AND s.deleted_at IS NULL
      ORDER BY t.created_at LIMIT 1`,
    [end.sessionId, end.runIds],
  )).rows[0] as { task_id: string; message_id: string | null; prompt: string; model: string | null } | undefined;
  const messageId = end.messageId || run?.message_id || "";
  if (!run || !messageId || run.model === to) return "skipped";
  const whose = await whoseSession(end.sessionId);
  if (!whose) return "skipped";

  const queued = await inTransaction(async (query): Promise<{ words: string } | null> => {
    // A turn that is itself a re-run is not run again: its failure is the answer.
    const isRerun = await query(
      "SELECT 1 FROM claw_assistant_model_fallbacks WHERE session_id = $1 AND rerun_message_id = $2", [end.sessionId, messageId],
    );
    if (isRerun.rowCount) return null;
    const once = await query(
      `INSERT INTO claw_assistant_model_fallbacks (session_id, message_id, model, from_model) VALUES ($1, $2, $3, $4)
       ON CONFLICT (session_id, message_id) DO NOTHING`,
      [end.sessionId, messageId, to, run.model],
    );
    if (!once.rowCount) return null;
    const dedupeKey = `model-fallback:${messageId}`;
    if (whose.kind === "router") return rerunRouterTurn(query, end.sessionId, whose.ownerId, messageId, dedupeKey, run.prompt);
    // The item's row, held to the end of this transaction, as a stop and a restart hold it (`stopWorkItem`, `restartReview`): one that was
    // stopped or restarted since it was read above is not run again, and none can be stopped between this check and the queueing.
    const open = (await query("SELECT board_state FROM claw_work_items WHERE item_id = $1 FOR UPDATE", [whose.itemId])).rows[0] as
      { board_state: string } | undefined;
    if (!open || open.board_state === "done") throw new NotRerun();
    const content = run.prompt;
    if (!content) return null;
    const q = { query };
    const out: QueuedServerMessage | null = whose.kind === "review"
      ? await queueReviewFirstTurnAgain(q, end.sessionId, whose.ownerId, content, dedupeKey)
      : await queueServerMessage(q, { sessionId: end.sessionId, userId: whose.ownerId, content, dedupeKey });
    if (!out || !out.ok || out.pendingId === null) throw new NotRerun();
    await query("UPDATE claw_assistant_model_fallbacks SET rerun_message_id = $3 WHERE session_id = $1 AND message_id = $2",
      [end.sessionId, messageId, queuedMessageId(out.pendingId)]);
    // The item runs on the fallback from now on; the model it was to run on is kept as the one asked for.
    await query("UPDATE claw_sessions SET model = $2, updated_at = NOW() WHERE session_id = $1", [end.sessionId, to]);
    await query(
      `UPDATE claw_work_items SET params = params || jsonb_build_object('model', $2::text, 'model_asked', COALESCE(params->>'model_asked', $3::text)),
              updated_at = NOW() WHERE item_id = $1`,
      [whose.itemId, to, run.model],
    );
    await query(
      `INSERT INTO claw_work_item_events (item_id, kind, source, generation, summary)
       SELECT item_id, 'model_fallback', 'policy', generation, $2 FROM claw_work_items WHERE item_id = $1`,
      [whose.itemId, `The gateway refused ${run.model ?? "the default model"} ${refusal === "invalid" ? "for an invalid subscription key" : "for want of a key binding"}; running again on ${to}.`],
    );
    return { words: content };
  }).catch((err) => {
    if (err instanceof NotRerun) return null;
    throw err;
  });
  if (!queued) return "skipped";
  await drainSessionIfIdle(end.sessionId, whose.ownerId);
  const router = whose.kind === "router"
    ? end.sessionId
    : ((await db.query("SELECT session_id FROM claw_assistants WHERE user_id = $1", [whose.ownerId])).rows[0] as { session_id: string } | undefined)?.session_id;
  // The router's reminder is said once to a user who was told, and again to one who never got it; an item's is its own. When the check
  // could not be made (a database fault after the re-run was committed, which a redelivered completion cannot redo), the first
  // reminder's own key is tried rather than the reminder skipped: it is stored once, so it is not said twice. (A fault in storing it is
  // logged and the turn goes on, as it always did: the reminder is the system's word beside an answer, and never holds one back.)
  const noticeKey = whose.kind === "router"
    ? await freshReminderKey(whose.ownerId, refusal).catch((err) => {
      logger.warn({ errorClass: (err as Error)?.constructor?.name, sessionId: end.sessionId }, "assistant.model_fallback_reminder_check_failed");
      return reminderKey(whose, refusal, end.sessionId, messageId);
    })
    : reminderKey(whose, refusal, end.sessionId, messageId);
  if (router && noticeKey) {
    await recordSystemNotice({
      userId: whose.ownerId, sessionId: router, text: notice(whose, refusal, run.model, to, queued.words), key: noticeKey,
      // A router turn's notice goes back to the surface of the message it was answering; a worker's is not the person's turn.
      ...(whose.kind === "router" && messageId ? { sourceTurn: messageId } : {}),
    }, deps).catch((err) => logger.warn({ err, sessionId: end.sessionId }, "assistant.model_fallback_notice_failed"));
  }
  logger.warn({ sessionId: end.sessionId, kind: whose.kind, from: run.model, to }, "assistant.model_fallback_rerun");
  return "rerun";
}

/** Thrown inside the re-run's transaction when nothing could be queued: the record of the attempt is rolled back with it. */
class NotRerun extends Error {}

/**
 * The user's message queued again on their router session, with what the route wrote down about it copied to the new turn's id: the same
 * words, the same authentication, the same moment received (so it goes stale when the first would have), and whether it had read what a
 * worker wrote. Nothing for a turn that answers no message of the user's.
 *
 * The stored message has credential-shaped content masked (`recordAssistantMessage`), and the model is not to be given a different message
 * the second time: when the refused run's prompt is that same message as the user wrote it (masking it gives the stored words), the
 * prompt is what is queued. Otherwise the stored words are.
 */
async function rerunRouterTurn(
  query: Querier, sessionId: string, userId: string, messageId: string, dedupeKey: string, prompt: string,
): Promise<{ words: string } | null> {
  const message = (await query(
    "SELECT content FROM claw_assistant_messages WHERE session_id = $1 AND message_id = $2", [sessionId, messageId],
  )).rows[0] as { content: string } | undefined;
  if (!message) throw new NotRerun();
  const words = prompt && redactStoredText(prompt).text === message.content ? prompt : message.content;
  const out = await queueServerMessage({ query }, { sessionId, userId, content: words, dedupeKey });
  if (!out.ok || out.pendingId === null) throw new NotRerun();
  const rerunId = queuedMessageId(out.pendingId);
  await query(
    `INSERT INTO claw_assistant_messages (session_id, message_id, user_id, user_name, content, attended_via, channel_context, received_at, untrusted_read_at)
     SELECT session_id, $3, user_id, user_name, content, attended_via, channel_context, received_at, untrusted_read_at
       FROM claw_assistant_messages WHERE session_id = $1 AND message_id = $2
     ON CONFLICT (session_id, message_id) DO NOTHING`,
    [sessionId, messageId, rerunId],
  );
  await query("UPDATE claw_assistant_model_fallbacks SET rerun_message_id = $3 WHERE session_id = $1 AND message_id = $2", [sessionId, messageId, rerunId]);
  return { words };
}
