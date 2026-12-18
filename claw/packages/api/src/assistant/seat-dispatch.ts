// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Handing a task to one of the user's seats (`work_create` with `target: "seat:<seat_id>"`): the agent working in that folder on their
 * machine does it, as a remote item of its own (an errand, `remote-items.ts`), and its result comes back through the router as a
 * worker's report does.
 *
 * What may go without a card is decided here, never by the prompt. A task goes to a seat directly only when all of these hold: the
 * turn answers the user's own message, signed in, fresh, and has read nothing Claw did not write (`attendedTurn`); it names one seat
 * (several are a choice card); the user confirmed what the seat is for; a card for that seat was pressed before (`dispatch_mode`
 * `auto`, which only a press makes) and the user did not ask for a card every time (`confirm_each`); and the seat's agent asks before
 * it acts (not `unattended`). Anything else is a card the user presses (`seat_dispatch`), and a turn that answers no message of the
 * user's (a report, a wake) hands nothing to a seat at all. A seat is named only by its seat_id: an alias or a machine name is not one.
 * A press is checked again as it is made: the seat, its agent and machine, and whether it is free.
 *
 * One task at a time runs in a seat; the others wait in its queue (at most {@link SEAT_QUEUE_MAX}), in order, and go when it is free:
 * after the events that free it (`drainSeatsOf`), the heartbeat that reports its terminal's turn ended (`drainAfterHeartbeat`), or the
 * sweep. A seat whose conversation is open in a terminal is not typed into while a turn runs there or waits for the user, or when the
 * terminal can only be watched; at its prompt it is typed into at once (`terminalBusy`), however recently it was written. So is a seat
 * whose session open through Claw already shows that conversation (`SeatLive.held`): a turn the person runs there is not ended in that
 * session, so only a task of Claw's not yet ended is work in it, and it is the one the next task is sent to. A task waiting for its
 * machine fails after a day.
 *
 * A task that waits for its seat's terminal can be typed into it at once when the user says not to wait (`work_send` with `send_now`,
 * `planNow`): Claude Code queues what is typed into a terminal whose turn is running, as it does for an attached chat. What a task
 * waits for, and every change of that reason, is in its history (`queued` events); one that has waited over half an hour with nothing
 * written to its terminal's transcript is said to the user once, without being asked (`tellStuckQueues`).
 */
import { createHash, randomUUID } from "node:crypto";
import pino from "pino";
import { REMOTE_AGENT_LIMITS, REMOTE_AGENT_TIMING, REMOTE_EVENT_SESSION_CLOSED, REMOTE_EVENT_USER_PROMPT, type AssistantConfirmOption } from "@claw/protocol";
import { readTrustedSessionCredentials, sealedCredentialFields } from "../auth/sealed-session-credentials.js";
import { CLAW_ASSISTANT_MAX_ACTIVE_ITEMS, CLAW_ASSISTANT_WORKER_MODEL } from "../config.js";
import { connectionLost, db, inTransaction, type Querier } from "../infra/db.js";
import { insertSessionRow } from "../routes/sessions.js";
import { executeSend, inertMd, type SendPlan } from "./devenv-tools.js";
import { markUntrustedRead, turnMessage } from "./inbound.js";
import { drainSessionIfIdle, queueServerMessage } from "./messages.js";
import { recordSystemNotice } from "./outbound.js";
import {
  errandNotice, errandText, errandWorkerSessionId, langOf, noteErrandPrompt, noteRemoteEvents, REMOTE_EVENT_COMMAND_REJECTED, REMOTE_EVENT_TURN_END, reportErrand,
  SEAT_QUEUE_REASONS, type ErrandParams, type ErrandQueue, type RemoteLang,
} from "./remote-items.js";
import { SEAT_QUEUE_MAX, seatDispatchOn, seatDisplayName, seatsLive, syncSeats, terminalFactsOf, type SeatLive } from "./seats.js";
import { QUEUE_SUSPECT_MS, queueLooksWrong } from "./prompts.js";
import type { AssistantTokenClaims } from "./token.js";
import { assertLiveRun, attendedTurn, ToolRefused } from "./tools.js";
import { asksForOneTimeKey, ONE_TIME_KEY_REFUSAL } from "./one-time-key.js";
import { typedCommand } from "./typed-commands.js";
import { clipOneLine, insertWorkItem, RUNNING, TITLE_MAX } from "./work-items.js";
import { newWorkItemId } from "../tasks/ids.js";

const logger = pino({ name: "assistant-seat-dispatch" });

type Row = Record<string, any>;

/** A target that is the sandbox (a worker of Claw's), and the prefix of one that is a seat. */
export const SANDBOX_TARGET = "sandbox";
export const SEAT_TARGET_PREFIX = "seat:";
/** A choice card offers 2 to 5 places. */
export const CHOICES_MIN = 2;
export const CHOICES_MAX = 5;
/** A task waiting for its machine fails after this long. */
export const OFFLINE_QUEUE_MS = 24 * 3600_000;
/** A task that has run this long is said in one line, and again each time as long again. */
export const PROGRESS_EVERY_MS = 3600_000;
/** A machine offline this long under a running task is said once. */
export const OFFLINE_TOLD_MS = 3600_000;
/** Two calls for one title and seat within this long are one task (a replayed call). */
const DUPLICATE_WINDOW = "10 minutes";
const LABEL_MAX = 40;

const flat = (v: unknown, max: number): string => clipOneLine(typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]+/g, " ") : "", max);

export type Target = { kind: "sandbox" } | { kind: "seats"; seats: string[]; sandbox: boolean };

/**
 * What `target` names: the sandbox, one seat, or the places of a choice card; null when it is not a target. A seat is named by its
 * seat_id (`seat:<seat_id>`); anything else (an alias, a machine's name) is read as a seat_id too, so it is refused as no seat of the
 * user's (`seat_not_found`), never matched to one.
 */
export function parseTarget(raw: unknown): Target | null {
  if (raw === undefined || raw === null || raw === "") return { kind: "sandbox" };
  const list = Array.isArray(raw) ? raw : [raw];
  if (!list.length || list.some((t) => typeof t !== "string")) return null;
  const seats: string[] = [];
  let sandbox = false;
  for (const t0 of list as string[]) {
    const t = t0.trim();
    if (t.toLowerCase() === SANDBOX_TARGET) { sandbox = true; continue; }
    const id = (t.toLowerCase().startsWith(SEAT_TARGET_PREFIX) ? t.slice(SEAT_TARGET_PREFIX.length) : t).trim();
    if (!id || id.length > 200) return null;
    if (!seats.includes(id)) seats.push(id);
  }
  if (!seats.length) return list.length > 1 ? null : { kind: "sandbox" };
  const places = seats.length + (sandbox ? 1 : 0);
  if (places === 1) return { kind: "seats", seats, sandbox: false };
  if (places < CHOICES_MIN || places > CHOICES_MAX) return null;
  return { kind: "seats", seats, sandbox };
}

/**
 * How a seat is named to the user on a card: the alias they confirmed with the name its session has on their machine beside it (what
 * `/agents` shows), else that name, else `<machine>/<agent>`; one line of at most 40 code points.
 */
export function seatLabel(live: Pick<SeatLive, "machine" | "seat"> & { names?: readonly string[] }): string {
  const alias = typeof live.seat.alias === "string" && live.seat.alias ? live.seat.alias : null;
  return flat(seatDisplayName(alias, live.names ?? []) ?? `${live.machine}/${String(live.seat.agent_id)}`, LABEL_MAX);
}

/** Why a task for this seat needs a card, or null when it may go directly (see the module's comment). */
export function whyCard(live: SeatLive, attendedRefusal: string | null): string | null {
  if (attendedRefusal) return attendedRefusal;
  const s = live.seat;
  if (s.role_state !== "confirmed") return s.role_state === "suggested" ? "suggested" : "new_seat";
  if (s.confirm_each === true) return "confirm_each";
  if (s.dispatch_mode !== "auto") return "first_dispatch";
  if (live.unattended) return "unattended";
  return null;
}

/** A refusal for a seat that cannot take a task, or null. */
export function seatRefusal(live: SeatLive | undefined, seatId: string): ToolRefused | null {
  if (!live) {
    return new ToolRefused("seat_not_found", "no seat of the user's has that seat_id: use the seat_id from seat_roster (an alias or a machine name is not a target)");
  }
  if (live.seat.role_state === "retired") return new ToolRefused("seat_retired", "the user said not to send work to that seat");
  // A seat of a folder whose agent only takes conversations over, with no session of its own now: which conversation would be a guess
  // (each has its own seat), so nothing goes to it until a session of it holds one again.
  if (!live.seat.conversation_ref && String(live.agent?.kind) === "attach" && !live.session) {
    return new ToolRefused("seat_unbound", "that seat is a folder's from before seats were per session, and its sessions are seats of their "
      + "own now: hand the task to one of those (seat_roster), or say which session it is (seat_set)");
  }
  if (live.unsupported === "conversation_gone" || live.unsupported === "conversation_closed") {
    return new ToolRefused("seat_gone", live.unsupported === "conversation_gone"
      ? "that seat's conversation is no longer on its machine (deleted, or too old to resume): nothing can be sent to it; tell the user, and offer another seat or the sandbox"
      : "that seat's conversation was closed and no agent on its machine can take it over again: nothing can be sent to it; tell the user, and offer another seat or the sandbox");
  }
  if (live.unsupported) {
    return new ToolRefused("seat_unsupported", live.unsupported === "connector_outdated"
      ? "the connector on that machine is too old to take tasks: tell the user to upgrade it"
      : live.unsupported === "agent_kind" ? "tasks can only be handed to Claude Code for now; that seat's agent is another one"
        : "that seat's agent is no longer offered by its machine", live.upgrade_command ? { upgrade_command: live.upgrade_command } : undefined);
  }
  return null;
}

/**
 * A new session asked for a seat that is one conversation: refused. That session would be another conversation, so another seat, than
 * the one the user confirmed (and a card for this seat would show this seat): a task for a seat only ever goes to its own conversation.
 */
export function newSessionRefusal(live: SeatLive | undefined, newSession: boolean): ToolRefused | null {
  if (!newSession || !live?.seat.conversation_ref) return null;
  return new ToolRefused("seat_new_session", "a seat is one session: a task for it goes to that session (it waits in its queue while the "
    + "user is in its terminal). A new session in its folder is not that seat: for one, devenv_send with new_session (a card), or another seat");
}

/**
 * What the user let through still holds when the task goes (it may have waited in the queue): one that went without a card needs the
 * seat to still take tasks without one (the user may have asked for a card each time since, or its agent turned unattended); one the user
 * pressed a card for needs its agent to still ask before it acts, unless the card said it would not.
 */
function policyRefusal(live: SeatLive, p: Partial<ErrandParams>): ToolRefused | null {
  const zh = p.lang === "zh";
  if (p.approved !== "card" && whyCard(live, null)) {
    return new ToolRefused("needs_card", zh
      ? "这个工位现在要先确认（每次都确认或刚改过设置），所以没有发出；回复“继续”会出卡片让你确认"
      : "that seat now asks for a card first, so it was not sent; reply \"continue\" to get a card for it");
  }
  if (live.unattended && p.approved_unattended !== true) {
    return new ToolRefused("seat_unattended", zh
      ? "这个工位的 agent 现在处于无人值守模式，你确认时并非如此，所以没有发出；回复“继续”重新确认"
      : "that seat's agent now runs unattended, which was not so when you let it through, so it was not sent; reply \"continue\" to confirm again");
  }
  return null;
}

/** The other seats a full queue's refusal offers (online, free, not retired), as targets. */
function otherSeats(all: Map<string, SeatLive>, except: string): string[] {
  return [...all.values()].filter((l) => String(l.seat.seat_id) !== except && l.seat.role_state !== "retired" && (l.state === "idle"))
    .slice(0, 3).map((l) => `${SEAT_TARGET_PREFIX}${String(l.seat.seat_id)}`);
}

/** The card's text: the task as it would be sent, to which seat and folder, and what pressing it does. */
export function seatCardText(
  p: { label: string; cwd: string; brief: string; why: string | null; makesAuto: boolean; unattended: boolean; choice?: string[] }, ref: string, zh: boolean,
): string {
  // Whole: what the card lets through is exactly what it shows.
  const brief = p.brief;
  if (p.choice) {
    const auto = p.makesAuto
      ? (zh ? "\n选了已确认的工位后，以后发给它不再确认；说“每次都确认”可改回。" : "\nOnce you pick a confirmed seat, tasks for it go without asking; say \"always ask first\" to change that.")
      : "";
    return zh
      ? `这件事交给谁？\n${brief}\n${p.choice.map((c) => `- ${inertMd(c)}`).join("\n")}\n在下面选一个，或直接告诉我交给哪个。${auto}`
      : `Who should do this?\n${brief}\n${p.choice.map((c) => `- ${inertMd(c)}`).join("\n")}\nPick one below, or just tell me which.${auto}`;
  }
  const lines = [
    zh ? `把这件事交给 ${inertMd(p.label)}（${inertMd(p.cwd)}）吗？` : `Hand this to ${inertMd(p.label)} (${inertMd(p.cwd)})?`,
    brief,
    ...(p.unattended ? [zh ? "注意：它处于无人值守模式，执行时不会再问你。" : "Note: it runs unattended and will not ask you before it acts."] : []),
    ...(p.makesAuto ? [zh ? "确认后，以后发给它不再确认；说“每次都确认”可改回。" : "Once you confirm, tasks for it go without asking; say \"always ask first\" to change that."] : []),
    zh ? `点「发送」确认，或回复 ${typedCommand("approve", ref, "zh")}。` : `Press "Send" to confirm, or reply ${typedCommand("approve", ref, "en")}.`,
  ];
  return lines.join("\n");
}

// --- the seat's lock ----------------------------------------------------------------------------------------------------------

/**
 * Run `fn` holding the seat's lock (a session-level advisory lock on its own connection), so one task at a time is planned and sent
 * there. `wait: false` gives up at once when another holds it (a drain: the holder sends what can be sent).
 */
async function withSeatLock<T>(seatId: string, wait: boolean, fn: () => Promise<T>): Promise<T | null> {
  const client = await db.pool.connect();
  let locked = false;
  try {
    if (wait) {
      await client.query("SELECT pg_advisory_lock(hashtext($1))", [`claw-seat-dispatch:${seatId}`]);
      locked = true;
    } else {
      locked = (await client.query("SELECT pg_try_advisory_lock(hashtext($1)) AS ok", [`claw-seat-dispatch:${seatId}`])).rows[0]?.ok === true;
      if (!locked) return null;
    }
    return await fn();
  } finally {
    if (locked) await client.query("SELECT pg_advisory_unlock(hashtext($1))", [`claw-seat-dispatch:${seatId}`]).catch(() => undefined);
    client.release();
  }
}

// --- sending a task -----------------------------------------------------------------------------------------------------------

export type DispatchOutcome =
  | { dispatch: "sent"; session_id: string }
  | { dispatch: "queued"; queued_reason: ErrandQueue; position: number; ahead: number[] }
  | { error: string; message: string; data?: Record<string, unknown> };

/** Where a task goes in this seat now: a session to continue, a terminal to type into, a new session; or why it waits. */
function planFor(live: SeatLive, newSession: boolean): { plan: SendPlan } | { wait: ErrandQueue } | { error: string; message: string } {
  if (live.base === "gone") return { error: "seat_gone", message: "that seat's conversation is gone: nothing can be sent to it" };
  if (live.base === "offline") return { wait: "machine_offline" };
  if (live.base === "unsupported") return { error: "seat_unsupported", message: "that seat cannot take tasks now" };
  if (live.base === "working" || live.base === "waiting_for_you") return { wait: "seat_busy" };
  if (live.base === "in_terminal" && !newSession) return { wait: "in_terminal" };
  const seat = live.seat;
  const base = { connector_id: String(seat.connector_id), machine: live.machine, agent_id: String(seat.agent_id), agent_name: null, cwd: String(seat.cwd) };
  // ① Its session open through Claw, free.
  // (One that holds the conversation of a terminal that is at its prompt: its events cannot say so, the terminal's report did; `terminal_held`.)
  if (!newSession && live.session && live.session.read_only !== true) {
    return {
      plan: {
        ...base, session_id: String(live.session.session_id), resume_ref: null, label: `${live.machine}/${String(seat.agent_id)}`,
        ...(live.held ? { terminal_held: true as const } : {}),
      },
    };
  }
  // ② Its conversation open in a terminal, at its prompt, that the connector types into (it holds the message back while the box holds
  // someone's half-typed text).
  if (!newSession && live.terminal?.typed) {
    return { plan: { ...base, agent_id: live.terminal.agent_id, session_id: null, resume_ref: live.terminal.ref, label: `${live.machine}/${live.terminal.agent_id}`, terminal: true } };
  }
  // ③ Its own conversation, taken over (a seat is one conversation: never a new one in its folder, unless the user asked for that).
  const ref: string | null = typeof seat.conversation_ref === "string" && seat.conversation_ref ? seat.conversation_ref : null;
  if (ref && newSession) {
    // (refused before it was made: `newSessionRefusal`; a task from before seats were per conversation that asked for one goes there too)
    const refusal = newSessionRefusal(live, true)!;
    return { error: refusal.code, message: refusal.message };
  }
  // (Its conversation, held by no session open through Claw: its agent takes it over.)
  if (ref) return { plan: { ...base, session_id: null, resume_ref: ref, label: `${live.machine}/${String(seat.agent_id)}` } };
  // (A seat of a folder whose agent only takes conversations over: never a guess at one of them; `seatRefusal` says so first.)
  if (String(live.agent?.kind) === "attach") return { error: "seat_unbound", message: "that seat is a folder's: hand the task to one of its sessions' seats" };
  return { plan: { ...base, session_id: null, resume_ref: ref, label: `${live.machine}/${String(seat.agent_id)}/new` } };
}

/**
 * Where a task goes when the user says not to wait (`send_now`): into the terminal its seat's conversation is open in, now, whatever
 * the turn there is doing: Claude Code queues what is typed into a terminal that is busy, and the connector holds it back only while
 * the box holds someone's half-typed text or a question is on the screen. A terminal that can only be watched takes nothing; a seat
 * Claw's own task runs in goes after that task; a seat that is free is sent to as the queue would send it.
 */
function planNow(live: SeatLive): { plan: SendPlan } | { error: string; message: string } {
  if (live.base === "offline") return { error: "machine_offline", message: "that seat's machine is offline: nothing can be typed into its terminal now, so the task keeps waiting for it" };
  if (live.base === "working" || live.base === "waiting_for_you") {
    return { error: "seat_busy", message: "a task of Claw's is running in that seat: it goes after that one, so nothing was typed in" };
  }
  if (live.base !== "in_terminal") {
    const free = planFor(live, false);
    return "wait" in free ? { error: "seat_busy", message: "that seat is not free: nothing was typed in" } : free;
  }
  const seat = live.seat;
  const base = { connector_id: String(seat.connector_id), machine: live.machine, agent_id: String(seat.agent_id), agent_name: null, cwd: String(seat.cwd) };
  // Its session open through Claw holds the terminal's conversation: typed into through it, as the queue does when the turn there ends.
  if (live.held && live.session && live.session.read_only !== true && terminalFactsOf(live)?.activity !== "waiting_for_you") {
    return { plan: { ...base, session_id: String(live.session.session_id), resume_ref: null, label: `${live.machine}/${String(seat.agent_id)}`, terminal_held: true } };
  }
  const facts = terminalFactsOf(live);
  if (facts && facts.typed && facts.activity === "waiting_for_you") {
    // A question on its screen is waited out by the connector, never typed over: nothing is "typed now" there. (A terminal that cannot be
    // typed into at all is refused below, whatever it reports.)
    return {
      error: "terminal_waiting_for_person",
      message: "that seat's terminal asks the person at it a question, and nothing is typed into a screen that asks one: the task goes after they have answered and the turn there has ended; say so",
    };
  }
  if (live.terminal?.typed) {
    return { plan: { ...base, agent_id: live.terminal.agent_id, session_id: null, resume_ref: live.terminal.ref, label: `${live.machine}/${live.terminal.agent_id}`, terminal: true } };
  }
  return {
    error: "terminal_not_typable",
    message: "that seat's terminal can only be watched, not typed into, so the task cannot be sent now and stays queued for as long as that conversation "
      + "is open there, whatever its turn is doing: say so, and offer to stop the task or hand it to the sandbox",
  };
}

/**
 * The session a task's command went to once the task has noted it, else null: its session is set and it no longer waits in a queue. Whether
 * it still runs does not matter: a turn that ended before the noting was read when it was noted (`noteIssuedPrompt`), and closed the task.
 */
export function notedSession(p: Pick<ErrandParams, "queued" | "session_id"> | undefined): string | null {
  return p && !p.queued && typeof p.session_id === "string" && p.session_id ? p.session_id : null;
}

/** Where a waiting task stands in its seat's queue: what is ahead of it (the task running there first), and its place. */
function placeIn(live: SeatLive, itemId: string): { position: number; ahead: number[] } {
  const ahead = [...live.running.map((r) => r.seq)];
  for (const q of live.queue) {
    if (q.item_id === itemId) break;
    ahead.push(q.seq);
  }
  return { position: ahead.length + 1, ahead };
}

/**
 * Send a task to its seat now, or put it in the seat's queue (`queued`), under the seat's lock. A task already in the queue keeps its
 * place; a new one is refused when the queue is full. The seat is read again here: whatever a card showed, it is what it is now.
 */
export async function dispatchErrand(
  owner: string, itemId: string, opts: { wait?: boolean; onlineWindowMs?: number; sendNow?: boolean } = {},
): Promise<DispatchOutcome | null> {
  const onlineWindowMs = opts.onlineWindowMs ?? REMOTE_AGENT_TIMING.onlineWindowMs;
  const read = async () => (await db.query(
    "SELECT item_id, seq, generation, board_state, params FROM claw_work_items WHERE item_id = $1 AND user_id = $2 AND kind = 'remote'",
    [itemId, owner],
  )).rows[0] as { item_id: string; seq: number; generation: number; board_state: string; params: ErrandParams } | undefined;
  const first = await read();
  if (!first || first.board_state === "done" || first.params?.errand !== true) return { error: "item_closed", message: "that task is closed" };
  const seatId = String(first.params.seat_id ?? "");
  return withSeatLock(seatId, opts.wait !== false, async () => {
    // Read again under the seat's lock: another dispatch may have sent it meanwhile, and it is never sent (or queued) a second time.
    const item = await read();
    if (!item || item.board_state === "done" || item.params?.errand !== true) return { error: "item_closed", message: "that task is closed" };
    if (!item.params.queued && Array.isArray(item.params.open_cmd_seqs) && item.params.open_cmd_seqs.length > 0) {
      return { dispatch: "sent", session_id: String(item.params.session_id) };
    }
    const all = await seatsLive(owner, onlineWindowMs);
    const live = all.get(seatId);
    const refused = seatRefusal(live, seatId) ?? policyRefusal(live!, item.params);
    if (refused) return { error: refused.code, message: refused.message, ...(refused.data ? { data: refused.data } : {}) };
    // Only the head of the queue goes; a task behind others waits its turn (where it is, or at the end).
    const queuedHere = live!.queue.findIndex((q) => q.item_id === itemId);
    const behind = queuedHere > 0 || (queuedHere < 0 && live!.queue.length > 0);
    const waitWhy: ErrandQueue = live!.base === "offline" ? "machine_offline" : live!.base === "in_terminal" ? "in_terminal" : "seat_busy";
    // The user said not to wait: this task, as it was approved, into its terminal now. Only one that waits for its terminal, and only the
    // head of its seat's queue (the ones ahead of it are never overtaken).
    if (opts.sendNow === true) {
      if (item.params.queued !== "in_terminal") {
        return { error: "not_waiting_for_terminal", message: "that task does not wait for its seat's terminal (it is running, waits for its card or for something else): nothing was sent" };
      }
      if (queuedHere > 0) {
        const ahead = placeIn(live!, itemId).ahead;
        return {
          error: "queue_ahead", message: `${ahead.map((n) => `#${n}`).join(", ")} of that seat goes first: say so; sending this one now would overtake it`,
          data: { ahead },
        };
      }
    }
    const planned = opts.sendNow === true ? planNow(live!)
      : behind ? { wait: queuedHere > 0 ? (live!.queue[queuedHere]!.queued as ErrandQueue) : waitWhy } : planFor(live!, item.params.new_session === true);
    if ("error" in planned) return { error: planned.error, message: planned.message };
    const queue = async (reason: ErrandQueue): Promise<DispatchOutcome> => {
      if (queuedHere < 0 && live!.queue.length >= SEAT_QUEUE_MAX) {
        return {
          error: "seat_queue_full", message: `${SEAT_QUEUE_MAX} tasks already wait for that seat: offer to wait, the sandbox, or another seat`,
          data: { choices: ["wait", SANDBOX_TARGET, ...otherSeats(all, seatId)] },
        };
      }
      const now = new Date();
      const previous = item.params.queued ?? null;
      const terminal = terminalFactsOf(live!) ?? null;
      const queuedAt = item.params.queued_at && item.params.queued !== "card" ? item.params.queued_at : now.toISOString();
      // One transaction: the reason it waits for and the record of its change are never apart.
      await inTransaction(async (tx) => {
        await tx(
          `UPDATE claw_work_items SET params = params || $2::jsonb, updated_at = NOW() WHERE item_id = $1`,
          [itemId, JSON.stringify({
            queued: reason, queued_at: queuedAt,
            // Since when it waits for this reason: kept while the reason stays (a task queued before this was kept has waited since it
            // queued, as far as is known), as of now when the reason changes.
            queued_reason_at: previous === reason ? item.params.queued_reason_at ?? queuedAt : now.toISOString(),
            ...(reason === "machine_offline" ? { queue_expires_at: item.params.queue_expires_at ?? new Date(now.getTime() + OFFLINE_QUEUE_MS).toISOString() } : {}),
          })],
        );
        if (reason !== "machine_offline" && item.params.queue_expires_at) {
          await tx("UPDATE claw_work_items SET params = params - 'queue_expires_at' WHERE item_id = $1", [itemId]);
        }
        // A change of why it waits (and its first wait) is part of its history: with what its terminal reported then, so that a task
        // that waited for days can be explained afterwards.
        if (previous !== reason) {
          await tx(
            `INSERT INTO claw_work_item_events (item_id, kind, source, generation, summary, result)
             SELECT item_id, 'queued', 'remote', generation, $2, $3::jsonb FROM claw_work_items WHERE item_id = $1`,
            [itemId, `queued: ${reason}${previous ? ` (was ${previous})` : ""}${terminal ? `, terminal ${terminal.activity}` : ""}`,
              JSON.stringify({ reason, previous, terminal })],
          );
        }
      });
      const after = (await seatsLive(owner, onlineWindowMs, [seatId])).get(seatId) ?? live!;
      return { dispatch: "queued", queued_reason: reason, ...placeIn(after, itemId) };
    };
    if ("wait" in planned) return queue(planned.wait);
    // A slot of the user's (`CLAW_ASSISTANT_MAX_ACTIVE_ITEMS`): a task out of the queue takes one only when one is free.
    if (item.params.queued) {
      const active = Number((await db.query(
        `SELECT COUNT(*)::int AS n FROM claw_work_items WHERE user_id = $1 AND ${RUNNING} AND NOT (params ? 'requested_by')`, [owner],
      )).rows[0].n);
      if (active >= CLAW_ASSISTANT_MAX_ACTIVE_ITEMS) return queue(item.params.queued === "card" ? "seat_busy" : item.params.queued);
    }
    const lang: RemoteLang = item.params.lang === "zh" ? "zh" : "en";
    const caps = live!.agent?.capabilities as Row | undefined;
    const cmdId = `errand:${itemId}:${Number(item.generation)}`;
    // Written before the command is queued: a stop that finds the task with no command noted (its noting failed) cancels the one it was
    // sent with, by this id (`cancelErrand`).
    await db.query("UPDATE claw_work_items SET params = params || jsonb_build_object('sending_cmd', $2::text) WHERE item_id = $1", [itemId, cmdId]);
    let sent: Awaited<ReturnType<typeof executeSend>>;
    try {
      sent = await executeSend(owner, planned.plan, errandText(Number(item.seq), String(item.params.brief ?? ""), lang), cmdId, lang, onlineWindowMs,
        { errandItemId: itemId, parkPermissions: caps?.permission_park === true });
    } catch (err) {
      // Still under the seat's lock, so no stop or other dispatch of this seat can come between: the command may have been queued before
      // this failed (its noting is what failed), and is noted as the task's now, when it went or when that is not known, so the task is
      // not left reading as queued while the connector runs it. A repair that fails too is left to the next look at the seat, which sends
      // the same command id (the session it first went to) and notes that duplicate.
      const issued = await commandWasIssued(owner, cmdId).catch(() => null);
      if (issued !== false) {
        const repaired = await noteIssuedPrompt(owner, itemId, cmdId).then(() => true, (e) => { logger.warn({ err: e, itemId }, "assistant.errand_repair_failed"); return false; });
        // Noted: the command went and the task runs under it, which is what the caller was told it would be. Not noted (or nothing to
        // note): the failure stands, and the next look at the seat tries again.
        const now = repaired ? (await db.query("SELECT params FROM claw_work_items WHERE item_id = $1", [itemId])).rows[0]?.params as ErrandParams | undefined : undefined;
        const noted = notedSession(now);
        if (noted) {
          logger.warn({ err, itemId }, "assistant.errand_send_repaired");
          return { dispatch: "sent", session_id: noted };
        }
      }
      throw err;
    }
    if (!sent.ok) {
      if (sent.error === "busy" || sent.error === "session_closed" || sent.error === "session_read_only") return queue("seat_busy");
      if (sent.error === "connector_offline" || sent.error === "machine_reconnected") return queue("machine_offline");
      return { error: sent.error, message: sent.message };
    }
    // The same command sent again (a call that failed after it was queued, made again): its first sending was not noted, or is noted
    // already; the noting is idempotent, so the task's state follows the command that went.
    if (sent.duplicate) await noteIssuedPrompt(owner, itemId, cmdId).catch((err) => logger.warn({ err, itemId }, "assistant.errand_duplicate_note_failed"));
    // A session opened for it (its conversation taken over, or a new one in its folder) is the seat's own from now on: the next task
    // goes into it, not into one more.
    if (!planned.plan.session_id) {
      await db.query("UPDATE claw_devenv_seats SET current_session_id = $2::uuid, updated_at = NOW() WHERE seat_id = $1 AND owner_user_id = $3",
        [seatId, sent.session_id, owner]);
    }
    return { dispatch: "sent", session_id: sent.session_id };
  });
}

/** Send one more instruction to a task running in its session (the connector queues it behind the turn under way). */
async function sendFollowup(
  owner: string, itemId: string, text: string, onlineWindowMs: number,
  /** How the user let this instruction through: without a card, or pressing one (that said whether its agent runs unattended). */
  approved: { by: "auto" | "card"; unattended: boolean },
  /** The command's id, when a repeat of this instruction must be the same command (one router turn's words); else a new one. */
  cmdId?: string,
): Promise<DispatchOutcome> {
  const read = async () => (await db.query(
    "SELECT item_id, seq, board_state, outcome, params FROM claw_work_items WHERE item_id = $1 AND user_id = $2 AND kind = 'remote'",
    [itemId, owner],
  )).rows[0] as { item_id: string; seq: number; board_state: string; outcome: string | null; params: ErrandParams } | undefined;
  const first = await read();
  if (!first || (first.board_state === "done" && first.outcome !== "answered")) return { error: "item_closed", message: "that task is closed" };
  // Under the seat's lock, as a stop is: a task stopped meanwhile is sent nothing more.
  return (await withSeatLock(String(first.params.seat_id), true, async () => {
    const item = await read();
    if (!item || (item.board_state === "done" && item.outcome !== "answered")) return { error: "item_closed", message: "that task is closed" };
    return followupLocked(owner, itemId, item, text, onlineWindowMs, approved, cmdId);
  }))!;
}

async function followupLocked(
  owner: string, itemId: string, item: { seq: number; params: ErrandParams }, text: string, onlineWindowMs: number,
  approved: { by: "auto" | "card"; unattended: boolean }, cmdId?: string,
): Promise<DispatchOutcome> {
  const p = item.params;
  const live = (await seatsLive(owner, onlineWindowMs, [p.seat_id])).get(p.seat_id);
  // The seat as it is now, under its lock: what let the instruction through still holds (a card each time asked for since, an agent
  // turned unattended), or nothing is sent.
  const refused = seatRefusal(live, p.seat_id)
    ?? policyRefusal(live!, { lang: p.lang, approved: approved.by, approved_unattended: approved.unattended });
  if (refused) return { error: refused.code, message: refused.message };
  const lang: RemoteLang = p.lang === "zh" ? "zh" : "en";
  const plan: SendPlan = {
    connector_id: p.connector_id, machine: p.machine, agent_id: p.agent_id, agent_name: null, session_id: p.session_id, resume_ref: null,
    cwd: String(live!.seat.cwd), label: `${p.machine}/${p.agent_id}`,
  };
  const caps = live!.agent?.capabilities as Row | undefined;
  const sent = await executeSend(owner, plan, errandText(Number(item.seq), text, lang), cmdId ?? `errand:${itemId}:f:${randomUUID().slice(0, 8)}`, lang,
    onlineWindowMs, { errandItemId: itemId, parkPermissions: caps?.permission_park === true, queueBehind: true });
  if (!sent.ok) return { error: sent.error, message: sent.message };
  return { dispatch: "sent", session_id: sent.session_id };
}

// --- work_create with a seat --------------------------------------------------------------------------------------------------

export interface SeatCreateArgs { title: string; brief: string; target?: unknown; new_session?: unknown }

/** The answer a dispatch makes for the router. */
function dispatchAnswer(out: DispatchOutcome): Record<string, unknown> {
  if ("error" in out) throw new ToolRefused(out.error, out.message, out.data);
  if (out.dispatch === "sent") return { dispatch: "sent", note: "Sent: the seat's agent is on it; you will hear when it finishes or needs the user. Say in one line to whom and the item number." };
  return {
    dispatch: "queued", queued_reason: out.queued_reason, position: out.position, ahead: out.ahead,
    note: "Queued: it goes when the seat is free. Say in one line its place and the items ahead (#n).",
  };
}

/**
 * `work_create` with a seat target: the task as an errand item, sent now, queued, or put to the user on a card (one seat, or several
 * as a choice card), as the module's comment says.
 */
export async function seatWorkCreate(claims: AssistantTokenClaims, args: SeatCreateArgs): Promise<Record<string, unknown>> {
  const q: Querier = (t, p) => db.query(t, p);
  const { userId } = await assertLiveRun(q, claims);
  // A task for a seat is a task: none asks for an API key to be created (`one-time-key.ts`).
  if (asksForOneTimeKey(`${args.title}\n${args.brief}`)) throw new ToolRefused("refused_key_creation", ONE_TIME_KEY_REFUSAL);
  if (!seatDispatchOn(userId)) throw new ToolRefused("not_enabled", "tasks cannot be handed to seats for this user: use work_create without target");
  const target = parseTarget(args.target);
  if (!target) {
    throw new ToolRefused("invalid_target", `target is "sandbox", "seat:<seat_id>" from seat_roster, or a list of ${CHOICES_MIN} to ${CHOICES_MAX} of those`);
  }
  if (target.kind !== "seats") throw new ToolRefused("invalid_target", "no seat named");
  const title = clipOneLine(args.title, TITLE_MAX);
  const brief = String(args.brief ?? "").trim();
  if (!title || !brief) throw new ToolRefused("invalid_arguments", "work_create needs a title and a brief");
  const message = await turnMessage(q, claims.sid, claims.mid);
  if (!message) throw new ToolRefused("not_from_user", "only the user's own message can hand a task to their machine: a report or a wake cannot");
  const lang = langOf(message.content);
  const zh = lang === "zh";
  if (Buffer.byteLength(errandText(99_999_999, brief, lang)) > REMOTE_AGENT_LIMITS.maxPromptBytes) {
    throw new ToolRefused("brief_too_long", `the brief is too long to send to a machine (at most ${REMOTE_AGENT_LIMITS.maxPromptBytes} bytes)`);
  }
  let attendedRefusal: string | null = null;
  try {
    await attendedTurn(q, claims);
  } catch (err) {
    if (!(err instanceof ToolRefused)) throw err;
    attendedRefusal = err.code;
  }
  await syncSeats(userId);
  const all = await seatsLive(userId);
  for (const id of target.seats) {
    const refused = seatRefusal(all.get(id), id);
    if (refused) throw refused;
  }
  const newSession = args.new_session === true && target.seats.length === 1 && !target.sandbox;
  const choice = target.seats.length > 1 || target.sandbox;
  const live = choice ? null : all.get(target.seats[0]!)!;
  const noNew = newSessionRefusal(live ?? undefined, newSession);
  if (noNew) throw noNew;
  const why = live ? whyCard(live, attendedRefusal) : "choice";
  const { assistantSchedulesOn, proposeConfirmation, proposed } = await import("./schedules.js");
  if (why && !assistantSchedulesOn()) throw new ToolRefused("cards_off", "confirmation cards are off here, so nothing can be handed to the user's machine");
  // A full queue is said before anything is made: offer to wait, the sandbox, or another seat.
  if (live && live.base !== "idle" && live.queue.length >= SEAT_QUEUE_MAX && !(live.base === "in_terminal" && newSession)) {
    throw new ToolRefused("seat_queue_full", `${SEAT_QUEUE_MAX} tasks already wait for that seat: offer to wait, the sandbox, or another seat`,
      { choices: ["wait", SANDBOX_TARGET, ...otherSeats(all, target.seats[0]!)] });
  }
  const itemId = newWorkItemId();
  const seatId = live ? String(live.seat.seat_id) : "";
  const params: ErrandParams = {
    errand: true, seat_id: seatId, alias: live && typeof live.seat.alias === "string" ? live.seat.alias : null, brief,
    connector_id: live ? String(live.seat.connector_id) : "", session_id: "", agent_id: live ? String(live.seat.agent_id) : "",
    machine: live?.machine ?? "", asked: flat(brief, 120), origin: "assistant", lang, open_turns: 0, open_cmd_seqs: [], waiting: [], last_event_id: 0,
    ...(newSession ? { new_session: true as const } : {}), ...(live?.unattended ? { unattended: true as const } : {}),
    ...(why ? { queued: "card" as const, queued_at: new Date().toISOString() } : { approved: "auto" as const }),
    ...(choice ? { choices: [...target.seats, ...(target.sandbox ? [SANDBOX_TARGET] : [])] } : {}),
  };
  const options: AssistantConfirmOption[] | undefined = choice
    ? [
      ...target.seats.map((id) => {
        const l = all.get(id)!;
        const label = l.unattended ? `${seatLabel(l).slice(0, LABEL_MAX - 8)}${zh ? "（无人值守）" : " (unattended)"}` : seatLabel(l);
        return { id, label: flat(label, LABEL_MAX), detail: flat(l.seat.cwd, 200) };
      }),
      ...(target.sandbox ? [{ id: SANDBOX_TARGET, label: zh ? "沙箱" : "Sandbox" }] : []),
    ]
    : undefined;
  const made = await inTransaction(async (tx) => {
    await assertLiveRun(tx, claims);
    await tx("SELECT 1 FROM claw_assistants WHERE user_id = $1 FOR UPDATE", [userId]);
    // The same task for the same place a moment ago is a replayed call: that one.
    const same = (await tx(
      `SELECT item_id, seq FROM claw_work_items WHERE user_id = $1 AND kind = 'remote' AND params->>'errand' = 'true' AND board_state <> 'done'
          AND title = $2 AND params->>'seat_id' = $3 AND params->>'brief' = $5 AND COALESCE(params->'choices', 'null'::jsonb) = $6::jsonb
          AND created_at > NOW() - $4::interval`,
      [userId, title, seatId, DUPLICATE_WINDOW, brief, JSON.stringify(params.choices ?? null)],
    )).rows[0] as { item_id: string; seq: number } | undefined;
    if (same) return { itemId: same.item_id, seq: Number(same.seq), card: null, duplicate: true };
    const inserted = await insertWorkItem({ query: tx }, {
      userId, title, workerSessionId: errandWorkerSessionId(itemId), kind: "remote", params: params as unknown as Record<string, unknown>, itemId,
    });
    if (!inserted.ok) {
      throw new ToolRefused(inserted.error, inserted.error === "too_many_active_items"
        ? "too many unfinished items: ask the user which to stop or finish first" : "the user has no assistant");
    }
    if (!why) return { itemId, seq: inserted.seq, card: null, duplicate: false };
    const autoable = (l: SeatLive) => l.seat.role_state === "confirmed" && l.seat.confirm_each !== true && !l.unattended && l.seat.dispatch_mode !== "auto";
    const makesAuto = !!live && autoable(live);
    const autoSeats = choice ? target.seats.filter((id) => autoable(all.get(id)!)) : [];
    const cardParams = {
      item_id: itemId, seat_id: seatId, title, brief, lang, why_card: why, unattended: live?.unattended === true, makes_auto: makesAuto,
      ...(choice ? { auto_seats: autoSeats } : {}),
      ...(choice
        ? { choices: params.choices, options, unattended_seats: target.seats.filter((id) => all.get(id)!.unattended) }
        : { label: seatLabel(live!), cwd: flat(live!.seat.cwd, 300) }),
    };
    const card = await proposeConfirmation(tx, claims, userId, "seat_dispatch", cardParams, {
      text: (ref) => seatCardText({
        label: live ? seatLabel(live) : "", cwd: live ? flat(live.seat.cwd, 300) : "", brief, why, makesAuto: makesAuto || autoSeats.length > 0,
        unattended: live?.unattended === true,
        ...(choice ? { choice: options!.map((o) => (o.detail ? `${o.label}（${o.detail}）` : o.label)) } : {}),
      }, ref, zh),
      allowLabel: zh ? "发送" : "Send",
      ...(options ? { options } : {}),
    });
    await tx("UPDATE claw_work_items SET params = params || $2::jsonb WHERE item_id = $1",
      [itemId, JSON.stringify({ confirmation_id: String(card.row.confirmation_id) })]);
    return { itemId, seq: inserted.seq, card, duplicate: false };
  });
  const who = live ? { seat_id: seatId, alias: params.alias ?? null, ...(params.alias ? {} : { machine: live.machine, agent: String(live.seat.agent_id) }) } : {};
  // (A machine's name is what its connector reported: a turn that was told it acts on nothing more.)
  if (live && !params.alias) await markUntrustedRead(q, claims.sid, claims.mid);
  const base = { ok: true, item_id: made.itemId, seq: made.seq, ...who };
  if (made.duplicate) return { ...base, deduplicated: true, note: "This task was already handed over a moment ago: say so in one line." };
  if (made.card) {
    if (made.card.announce) await made.card.announce();
    return {
      ...base, dispatch: "card", why_card: why, ...proposed(made.card.row, made.card.subscribers, "sent", lang),
      ...(choice ? { choices: params.choices } : {}),
    };
  }
  const out = (await dispatchErrand(userId, made.itemId))!;
  // Nothing was sent and nothing waits: the item it made is dropped, and the refusal said.
  if ("error" in out) await dropErrand(q, made.itemId, out.message);
  return { ...base, ...dispatchAnswer(out) };
}

// --- the card pressed ---------------------------------------------------------------------------------------------------------

/**
 * A `seat_dispatch` card answered (`decideConfirmation`). Allowed: the seat (the one chosen, on a choice card) is checked again and the
 * task sent or queued; a confirmed seat's first press makes it send directly from now on (`auto`), unless the user asked for a card each
 * time or its agent runs unattended. The sandbox chosen: the task becomes a worker's item, under its number. Denied: the task is dropped.
 * A card for one more instruction (`followup`, to a running task) or for a task that ended (`reopen`) changes nothing until it is
 * allowed: denied, the task stays as it was; allowed, an ended task is opened again only then, and put back as it ended when nothing
 * could be sent.
 * What reaches beyond the database (sending, a worker's run) is `after`, run once the decision committed; its outcome is the card's result.
 */
export async function seatDispatchDecided(
  q: Querier, userId: string, row: Row, allow: boolean, choice: string | null,
): Promise<{ result: Record<string, unknown> & { ok: boolean }; after?: () => Promise<Record<string, unknown>> }> {
  const params = (row.params ?? {}) as Row;
  const itemId = String(params.item_id ?? "");
  const item = (await q(
    "SELECT item_id, seq, generation, board_state, title, params FROM claw_work_items WHERE item_id = $1 AND user_id = $2 AND kind = 'remote' FOR UPDATE",
    [itemId, userId],
  )).rows[0] as { item_id: string; seq: number; generation: number; board_state: string; title: string; params: ErrandParams } | undefined;
  const followup = typeof params.followup === "string" ? params.followup : null;
  const reopen = params.reopen && typeof params.reopen === "object" ? params.reopen as { generation?: unknown; new_session?: unknown } : null;
  if (!item || (item.board_state === "done" && !reopen)) return { result: { ok: false, error: "item_closed", message: "that task was stopped or closed" } };
  // Only a task the card made (one waiting for it) is dropped by a no; a running or ended task stays as it is.
  const ownTask = !followup && !reopen;
  if (!allow) {
    if (ownTask) await dropErrand(q, itemId, item.params.lang === "zh" ? "你没有让它交出去" : "the user did not send it");
    return { result: { ok: true, item_id: itemId, dropped: ownTask } };
  }
  // A card shown before a request for an API key was refused (`one-time-key.ts`) is checked again as it takes effect: the task or the
  // instruction it holds is not sent, and the task the card made is dropped.
  if (asksForOneTimeKey(`${String(item.title ?? "")}\n${String(item.params.brief ?? "")}\n${followup ?? ""}`)) {
    if (ownTask) await dropErrand(q, itemId, item.params.lang === "zh" ? "任务要求创建 API key，没有交出去" : "the task asked for an API key to be created, so it was not sent");
    return { result: { ok: false, error: "refused_key_creation", message: ONE_TIME_KEY_REFUSAL } };
  }
  // An ended task's card is for the task as it was shown: one opened again, queued or running since is not reopened a second time.
  if (reopen && (Number(item.generation) !== Number(reopen.generation) || item.params.queued
    || (item.board_state !== "done" && Array.isArray(item.params.open_cmd_seqs) && item.params.open_cmd_seqs.length > 0))) {
    return { result: { ok: false, error: "item_changed", message: "that task changed since the card was shown: nothing was sent; ask the user again" } };
  }
  const seatId = Array.isArray(params.choices) ? String(choice ?? "") : String(params.seat_id ?? "");
  if (seatId === SANDBOX_TARGET) {
    const started = await errandToSandbox(q, userId, item, String(row.session_id));
    if ("error" in started) {
      // Nothing of it was written; the card is closed, so the task it waited on goes too.
      const message = "the sandbox cannot be started for this user now";
      await dropErrand(q, itemId, message);
      return { result: { ok: false, error: started.error, message } };
    }
    return {
      result: { ok: true, item_id: itemId, seq: Number(item.seq), to: SANDBOX_TARGET },
      after: async () => { await drainSessionIfIdle(started.workerSessionId, userId).catch(() => undefined); return { ok: true, to: SANDBOX_TARGET }; },
    };
  }
  const live = (await seatsLive(userId, undefined, [seatId])).get(seatId);
  const refused = seatRefusal(live, seatId)
    // A seat whose agent runs unattended now, when the card did not say so (or, on a choice card, never could): what the person
    // pressed is not what would happen, so nothing is sent and they are asked again.
    ?? (live!.unattended && params.unattended !== true
      && !(Array.isArray(params.unattended_seats) && (params.unattended_seats as unknown[]).includes(seatId))
      ? new ToolRefused("seat_unattended", "that seat's agent now runs unattended, which the card did not say: nothing was sent; ask the user again")
      : null);
  if (refused) {
    if (ownTask) await dropErrand(q, itemId, refused.message);
    return { result: { ok: false, error: refused.code, message: refused.message } };
  }
  // The first card the user pressed for a confirmed seat, which said so: tasks go to it directly from now on (only when that still holds).
  const saidAuto = Array.isArray(params.choices)
    ? Array.isArray(params.auto_seats) && (params.auto_seats as unknown[]).includes(seatId)
    : params.makes_auto === true;
  if (saidAuto && ownTask && live!.seat.role_state === "confirmed" && live!.seat.confirm_each !== true && !live!.unattended && live!.seat.dispatch_mode !== "auto") {
    await q("UPDATE claw_devenv_seats SET dispatch_mode = 'auto', auto_since = NOW(), updated_at = NOW() WHERE seat_id = $1 AND owner_user_id = $2",
      [seatId, userId]);
  }
  // The ended task opened again now, as the person let it through; how it ended is kept to put it back if nothing can be sent.
  const prior = reopen
    ? await reopenErrand(q, itemId, String(params.brief ?? ""), reopen.new_session === true, { by: "card", unattended: live!.unattended })
    : null;
  if (ownTask) {
    await q(
      `UPDATE claw_work_items SET params = (params - 'queued' - 'queued_at') || $2::jsonb, updated_at = NOW() WHERE item_id = $1`,
      [itemId, JSON.stringify({
        seat_id: seatId, alias: typeof live!.seat.alias === "string" ? live!.seat.alias : null, connector_id: String(live!.seat.connector_id),
        agent_id: String(live!.seat.agent_id), machine: live!.machine, ...(live!.unattended ? { unattended: true } : {}),
        // What the person pressed: this task, with its agent as unattended as the card said.
        approved: "card", approved_unattended: live!.unattended,
      })],
    );
  }
  return {
    result: { ok: true, item_id: itemId, seq: Number(item.seq), seat_id: seatId, alias: live!.seat.alias ?? null },
    after: async () => {
      const dq: Querier = (t, v) => db.query(t, v);
      let out: DispatchOutcome | null;
      try {
        out = followup !== null
          ? await sendFollowup(userId, itemId, followup, REMOTE_AGENT_TIMING.onlineWindowMs, { by: "card", unattended: live!.unattended })
          : await dispatchErrand(userId, itemId);
      } catch (err) {
        if (prior) await restoreErrand(dq, itemId, prior).catch(() => undefined);
        throw err;
      }
      if (!out) return { ok: false, error: "busy", message: "try again" };
      if ("error" in out) {
        if (prior) await restoreErrand(dq, itemId, prior);
        else if (ownTask) await dropErrand(dq, itemId, out.message);
        return { ok: false, error: out.error, message: out.message };
      }
      return { ok: true, ...out };
    },
  };
}

/** A task closed unsent: its card denied or lapsed, its seat gone. Not said: the user knows, and the item list shows it. */
async function dropErrand(q: Querier, itemId: string, why: string): Promise<void> {
  await q(
    `UPDATE claw_work_items SET board_state = 'done', outcome = 'dropped', last_report_kind = 'dropped', summary = $2, pending_question = NULL,
            params = params - 'queued' - 'queued_at' - 'queue_expires_at', closed_at = NOW(), updated_at = NOW()
      WHERE item_id = $1 AND board_state <> 'done'`,
    [itemId, clipOneLine(why, 80)],
  );
  await q(`INSERT INTO claw_work_item_events (item_id, kind, source, generation, summary)
           SELECT item_id, 'dropped', 'remote', generation, $2 FROM claw_work_items WHERE item_id = $1`, [itemId, clipOneLine(why, 200)]);
}

/**
 * The sandbox chosen on a choice card: the task becomes a worker's item under its own number, with the credentials the user's messages
 * gave their assistant, as `work_create` starts one: its worker session, run once the decision committed. A first message that cannot be
 * queued (no key of the user's reached Claw) undoes what was written for it (a savepoint in the decision's transaction), so the item is
 * never left in progress under a worker that will not start.
 */
async function errandToSandbox(
  q: Querier, userId: string, item: { item_id: string; params: ErrandParams }, routerSid: string,
): Promise<{ workerSessionId: string } | { error: string }> {
  const router = (await q("SELECT config FROM claw_sessions WHERE session_id = $1", [routerSid])).rows[0] as { config: unknown } | undefined;
  const creds = readTrustedSessionCredentials(router?.config);
  const title = (await q("SELECT title FROM claw_work_items WHERE item_id = $1", [item.item_id])).rows[0]?.title as string;
  const workerSessionId = randomUUID();
  await q("SAVEPOINT errand_to_sandbox", []);
  await insertSessionRow({ query: q }, {
    sessionId: workerSessionId, name: title, userId, mode: "claw", agentStatus: "idle", systemPrompt: "",
    config: { ...sealedCredentialFields(creds) }, parentSid: null, role: "", model: CLAW_ASSISTANT_WORKER_MODEL || null,
  }, { parentSid: null });
  await q(
    `UPDATE claw_work_items SET kind = 'task', worker_session_id = $2, params = '{}'::jsonb, board_state = 'in_progress', updated_at = NOW()
      WHERE item_id = $1`,
    [item.item_id, workerSessionId],
  );
  const queued = await queueServerMessage({ query: q }, { sessionId: workerSessionId, userId, content: String(item.params.brief ?? ""), dedupeKey: `start:${item.item_id}` });
  if (!queued.ok) {
    await q("ROLLBACK TO SAVEPOINT errand_to_sandbox", []);
    return { error: queued.error };
  }
  await q("RELEASE SAVEPOINT errand_to_sandbox", []);
  return { workerSessionId };
}

// --- work_send to a task of a seat --------------------------------------------------------------------------------------------

/** `work_send` to a seat's task that has not started yet (its card or its seat's queue still waits): refused, or null. */
export function errandNotStarted(p: Pick<ErrandParams, "queued">): ToolRefused | null {
  if (!p.queued) return null;
  return new ToolRefused("item_not_started", p.queued === "card"
    ? "that task still waits for the user's card: ask them to press it (or say no), then send more"
    : p.queued === "in_terminal"
      ? "that task still waits in its seat's queue for its terminal: wait for it to start, type it into that terminal now (work_send with send_now: true, "
        + "only when the user says not to wait; leave text out), or stop it and create a new one"
      : "that task still waits in its seat's queue: wait for it to start, or stop it and create a new one");
}

/** Whether a seat's task is running: one more instruction goes into its session, rather than opening it again. */
export function errandRunning(item: { board_state?: unknown }, p: Pick<ErrandParams, "open_cmd_seqs">): boolean {
  return item.board_state !== "done" && Array.isArray(p.open_cmd_seqs) && p.open_cmd_seqs.length > 0;
}

/** `work_send` to a seat's task that ended more than a week ago: refused (it is not opened again), or null. */
export function errandClosed(item: { board_state?: unknown; closed_at?: unknown }, now: number = Date.now()): ToolRefused | null {
  const reopen = item.board_state !== "done" || (new Date(item.closed_at as Date | string).getTime() > now - 7 * 86_400_000);
  return reopen ? null : new ToolRefused("item_closed", "that task closed more than a week ago: hand a new one to the seat with work_create");
}

/** The words of an instruction as one turn's repeat is told by: the same text, spacing aside. */
export function sendKey(text: string): string {
  return createHash("sha256").update(text.replace(/\s+/g, " ").trim()).digest("hex").slice(0, 32);
}

/** Whether these words were already let through to the task in this router turn (sent, queued, opened again or put on a card). */
function sentThisTurn(p: ErrandParams, task: string, key: string): boolean {
  return p.turn_sends?.task === task && Array.isArray(p.turn_sends.keys) && p.turn_sends.keys.includes(key);
}

/**
 * The turn's claim on sending these words to the task, taken once: false when this turn already took it (a replayed or doubled
 * `work_send`). One statement on the item's row, so two calls at once meet there and only one goes on.
 */
async function claimTurnSend(q: Querier, itemId: string, task: string, key: string): Promise<boolean> {
  return (await q(
    `UPDATE claw_work_items
        SET params = params || jsonb_build_object('turn_sends', jsonb_build_object('task', $2::text, 'keys',
              CASE WHEN params->'turn_sends'->>'task' = $2::text THEN COALESCE(params->'turn_sends'->'keys', '[]'::jsonb) ELSE '[]'::jsonb END
              || to_jsonb($3::text))),
            updated_at = NOW()
      WHERE item_id = $1
        AND NOT COALESCE(params->'turn_sends'->>'task' = $2::text AND params->'turn_sends'->'keys' ? $3::text, false)
      RETURNING 1`,
    [itemId, task, key],
  )).rows.length > 0;
}

/** Whether the command `cmdId` (as `executeSend` was given it) was issued to the owner's machine: the audit trail keeps every one. */
async function commandWasIssued(owner: string, cmdId: string): Promise<boolean> {
  return (await db.query(
    "SELECT 1 FROM claw_remote_audit WHERE owner_user_id = $1 AND action = 'command.issued' AND detail->>'cmd_id' = $2 LIMIT 1",
    [owner, `k:${cmdId}`],
  )).rows.length > 0;
}

/**
 * A task's command that was issued but whose noting failed (`executeSend` notes it after the queue's commit): noted now, so its turn's
 * end is the task's and its answer reaches the router. Found by the prompt event Claw writes with the command (its number, and where the
 * session's events stood), which stays after the machine has collected the command and the queue has forgotten it. Not noted when the
 * task already reads that session's events past the command's own end: that end has gone by, and the task would wait for it forever.
 */
export async function noteIssuedPrompt(owner: string, itemId: string, cmdId: string): Promise<void> {
  const c = (await db.query(
    `SELECT e.id AS event_id, e.data->>'cmd_seq' AS cmd_seq, a.session_id::text AS session_id, a.connector_id::text AS connector_id,
            a.agent_id, k.name AS machine
       FROM claw_remote_audit a
       JOIN claw_remote_connectors k ON k.connector_id = a.connector_id AND k.owner_user_id = a.owner_user_id
       JOIN claw_remote_events e ON e.session_id = a.session_id AND e.type = $3 AND e.data->>'cmd_id' = $1
      WHERE a.owner_user_id = $2 AND a.action = 'command.issued' AND a.detail->>'cmd_id' = $1
      ORDER BY a.id LIMIT 1`,
    [`k:${cmdId}`, owner, REMOTE_EVENT_USER_PROMPT],
  )).rows[0] as { event_id: string; cmd_seq: string | null; session_id: string; connector_id: string; agent_id: string; machine: string } | undefined;
  const cmdSeq = Number(c?.cmd_seq);
  if (!c || !Number.isSafeInteger(cmdSeq)) return;
  const item = (await db.query(
    "SELECT params->'open_cmd_seqs' AS seqs, params->>'session_id' AS session_id, params->>'last_event_id' AS last FROM claw_work_items WHERE item_id = $1 AND user_id = $2",
    [itemId, owner],
  )).rows[0] as { seqs: unknown; session_id: string | null; last: string | null } | undefined;
  if (!item) return;
  const open = Array.isArray(item.seqs) ? item.seqs.map(Number) : [];
  if (open.includes(cmdSeq)) return;
  const read = Number(item.last) || 0;
  if (item.session_id === c.session_id && open.length > 0 && read > Number(c.event_id)) {
    const gone = (await db.query(
      `SELECT 1 FROM claw_remote_events WHERE session_id = $1 AND id > $2 AND id <= $3 AND type = ANY($4::text[]) AND data->>'cmd_seq' = $5 LIMIT 1`,
      [c.session_id, c.event_id, read, [REMOTE_EVENT_TURN_END, REMOTE_EVENT_COMMAND_REJECTED], String(cmdSeq)],
    )).rows.length > 0;
    if (gone) return;
  }
  await noteErrandPrompt({
    owner, itemId, sessionId: c.session_id, connectorId: c.connector_id, agentId: c.agent_id, machine: c.machine, cmdSeq,
    since: Number(c.event_id) - 1,
  });
  // The events the session gained since that prompt (its turn may have ended before it was noted): read now, in order, as the next post
  // would read them, so a task noted late is not left waiting for an end that already went by.
  await noteRemoteEvents(owner, [c.session_id]).catch((err) => logger.warn({ err, itemId }, "assistant.errand_catch_up_failed"));
}

/** A claim whose instruction went nowhere, given back: the same words may be sent again in this turn. */
async function releaseTurnSend(q: Querier, itemId: string, task: string, key: string): Promise<void> {
  await q(
    `UPDATE claw_work_items SET params = jsonb_set(params, '{turn_sends,keys}', (params->'turn_sends'->'keys') - $3::text)
      WHERE item_id = $1 AND params->'turn_sends'->>'task' = $2::text`,
    [itemId, task, key],
  );
}

/**
 * `work_send` to a seat's task: the same say as `work_create` for its seat. Running: one more instruction into its session. Ended
 * (finished within a week, failed, or stopped where it ran): opened again and sent again, as a new task to the same seat; put back as it
 * ended when nothing could be sent. When the seat asks for a card, nothing changes until the card is pressed: an ended task is opened
 * again only then, and a no leaves it as it ended. Not sent yet (its card waits, or its queue): nothing is added to what the user was shown.
 * The same words to the same task twice in one router turn go once (one send, one card, one task opened again): the second call is
 * answered that they were already sent.
 */
export async function errandWorkSend(
  claims: AssistantTokenClaims, userId: string, itemId: string, text: string, newSession: boolean, sendNow = false,
): Promise<Record<string, unknown>> {
  // A task made before a request for an API key was refused (`one-time-key.ts`) is not carried on, nor sent now: what it was asked for,
  // its title and its brief, is read with the new instruction (`work_send` and `send_now` alike).
  const own = (await db.query("SELECT title, params->>'brief' AS brief FROM claw_work_items WHERE item_id = $1 AND user_id = $2", [itemId, userId])).rows[0] as
    { title?: string; brief?: string | null } | undefined;
  if (own && asksForOneTimeKey(`${String(own.title ?? "")}\n${String(own.brief ?? "")}\n${text}`)) throw new ToolRefused("refused_key_creation", ONE_TIME_KEY_REFUSAL);
  // Two calls to one task at once wait for each other. The same words in one turn: the second finds the first's claim (it went) or
  // none (it went nowhere, and the second tries for itself), so neither is told "already sent" of words that were not. Other words:
  // the second finds the task the first opened again and follows it up, rather than opening it again over the first's instruction.
  // Held on the dedicated lock pool (`db.lockPool`, as the sessions idempotency lock is): the call's own queries and transactions take
  // main-pool connections, and calls waiting here must not hold the ones it needs. Released when the call ends, whatever its outcome.
  return withSeatSendLock(itemId, () => (sendNow ? errandSendNowOnce(claims, userId, itemId, text) : errandWorkSendOnce(claims, userId, itemId, text, newSession)));
}

/** `fn` under the session advisory lock of one item's `work_send`, taken on a `db.lockPool` connection and given back after it. */
async function withSeatSendLock<T>(itemId: string, fn: () => Promise<T>): Promise<T> {
  const key = `claw-seat-work-send:${itemId}`;
  const client = await db.lockPool.connect();
  try {
    await client.query("SELECT pg_advisory_lock(hashtext($1))", [key]);
  } catch (err) {
    // Not taken: the connection is dropped rather than pooled, in case the wait was cut short after the server granted it.
    client.release(err as Error);
    throw err;
  }
  // Taken on a connection that has since gone is not held (the server released it with the backend): nothing is done under it. A
  // loss after this point is not seen by the call: a second call may then come in, and the task's reopening refuses to open it over
  // the first (`reopenErrand`: its generation, and a reopening still under way).
  const lost = connectionLost(client);
  if (lost) {
    client.release(lost);
    throw lost;
  }
  try {
    return await fn();
  } finally {
    try {
      await client.query("SELECT pg_advisory_unlock(hashtext($1))", [key]);
      client.release();
    } catch (err) {
      // Not released: dropping the connection releases it, and no later call waits on a pooled connection still holding it.
      client.release(err as Error);
    }
  }
}

/** What a send now that typed nothing tells the router: why the task stays queued, by the reason it waits for now. */
export function notTypedNote(reason: ErrandQueue): string {
  const why = reason === "machine_offline" ? "its seat's machine went offline"
    : reason === "seat_busy" ? "its seat became busy" : "the user has too many active items for it to start now";
  return `Nothing was typed in: the task stays queued (${why}). Say so in one line, never that it was typed in.`;
}

/** The words `send_now` is counted by in one router turn's sends (`sendKey`): it carries no text of its own. */
const SEND_NOW_KEY = sendKey("\u0000send_now");

/**
 * `work_send` with `send_now` to a task waiting for its seat's terminal: the user said not to wait, so the task, as it was approved,
 * is typed into that terminal now (`planNow`): Claude Code starts it at once when no turn runs there, else queues it behind the turn there. Only the user's own message,
 * signed in, and a turn that read nothing Claw did not write may say it (as a card is pressed by them): a report or a text an agent
 * wrote never does. Typed once per router turn: the same call again answers that it was sent.
 */
async function errandSendNowOnce(claims: AssistantTokenClaims, userId: string, itemId: string, text: string): Promise<Record<string, unknown>> {
  const q: Querier = (t, p) => db.query(t, p);
  if (!seatDispatchOn(userId)) throw new ToolRefused("not_enabled", "tasks cannot be handed to seats for this user now");
  if (text) throw new ToolRefused("invalid_arguments", "send_now types the task as it was handed over: leave text out (an addition to a task that has not started cannot be sent)");
  const item = (await q("SELECT item_id, seq, generation, board_state, params FROM claw_work_items WHERE item_id = $1 AND user_id = $2", [itemId, userId])).rows[0] as Row | undefined;
  if (!item) throw new ToolRefused("item_not_found", "no such item");
  const p = item.params as ErrandParams;
  const already = (): Record<string, unknown> => ({
    ok: true, item_id: itemId, seq: Number(item.seq), dispatch: "already_sent",
    note: "Already handed to the connector in this turn; nothing was sent again. Do not say it twice.",
  });
  const sent = (): Record<string, unknown> => ({
    ok: true, item_id: itemId, seq: Number(item.seq), dispatch: "sent",
    // (Whether a turn runs there is only known when Claude Code takes the text; and the connector, not this call, types it: it holds it back
    // while someone's half-typed text is in the box or a question is on the screen, and refuses it after its own wait.)
    note: "Handed to the connector to type into that seat's terminal now: Claude Code starts it at once when no turn runs there, else queues it behind the turn running there. "
      + "If it cannot be typed in (someone's half-typed text is in the box), the task fails and the user is told. Say so in one line, not that it is already running.",
  });
  // Asked first: the first call typed it, so the task no longer waits, which would read as a refusal.
  if (sentThisTurn(p, claims.task_id, SEND_NOW_KEY)) return already();
  if (item.board_state === "done" || p.queued !== "in_terminal") {
    throw new ToolRefused("not_waiting_for_terminal", "that task does not wait for its seat's terminal (it is running, waits for its card or for something else, or is closed): nothing was sent");
  }
  const message = await turnMessage(q, claims.sid, claims.mid);
  if (!message) throw new ToolRefused("not_from_user", "only the user's own message can say not to wait: a report or a wake cannot");
  await attendedTurn(q, claims);
  const live = (await seatsLive(userId, undefined, [p.seat_id])).get(p.seat_id);
  const refused = seatRefusal(live, p.seat_id);
  if (refused) throw refused;
  if (!await claimTurnSend(q, itemId, claims.task_id, SEND_NOW_KEY)) return already();
  let out: DispatchOutcome;
  try {
    out = (await dispatchErrand(userId, itemId, { sendNow: true }))!;
  } catch (err) {
    // (Failed after its command was queued, it may still be typed: the call made again sends the same command id, and `dispatchErrand`
    // notes that duplicate as the task's, as does every later look at the seat, so nothing reaches the machine twice and no task is left
    // reading as queued.)
    await releaseTurnSend(q, itemId, claims.task_id, SEND_NOW_KEY).catch(() => undefined);
    throw err;
  }
  if ("error" in out) {
    await releaseTurnSend(q, itemId, claims.task_id, SEND_NOW_KEY).catch(() => undefined);
    throw new ToolRefused(out.error, out.message, out.data);
  }
  if (out.dispatch !== "sent") {
    // Still queued: nothing was typed (a slot of the user's is not free, or the seat became busy). Never told as sent.
    await releaseTurnSend(q, itemId, claims.task_id, SEND_NOW_KEY).catch(() => undefined);
    return {
      ok: true, item_id: itemId, seq: Number(item.seq), dispatch: "queued", queued_reason: out.queued_reason, position: out.position, ahead: out.ahead,
      note: notTypedNote(out.queued_reason),
    };
  }
  return sent();
}

async function errandWorkSendOnce(
  claims: AssistantTokenClaims, userId: string, itemId: string, text: string, newSession: boolean,
): Promise<Record<string, unknown>> {
  const q: Querier = (t, p) => db.query(t, p);
  if (!seatDispatchOn(userId)) throw new ToolRefused("not_enabled", "tasks cannot be handed to seats for this user now");
  const item = (await q("SELECT item_id, seq, board_state, outcome, closed_at, last_report_kind, generation, params FROM claw_work_items WHERE item_id = $1 AND user_id = $2",
    [itemId, userId])).rows[0] as Row | undefined;
  if (!item) throw new ToolRefused("item_not_found", "no such item");
  const p = item.params as ErrandParams;
  const key = sendKey(text);
  const already = (): Record<string, unknown> => ({
    ok: true, item_id: itemId, seq: Number(item.seq), dispatch: "already_sent",
    note: "Already sent: this turn already sent these words to that task (or put them to the user on a card); nothing was sent again. Do not say it twice.",
  });
  // Asked first: the first call may have queued the task, opened it again or put a card up, which would read as another refusal.
  if (sentThisTurn(p, claims.task_id, key)) return already();
  const notStarted = errandNotStarted(p);
  if (notStarted) throw notStarted;
  const message = await turnMessage(q, claims.sid, claims.mid);
  if (!message) throw new ToolRefused("not_from_user", "only the user's own message can send more to their machine: a report or a wake cannot");
  const lang = langOf(message.content);
  if (Buffer.byteLength(errandText(99_999_999, text, lang)) > REMOTE_AGENT_LIMITS.maxPromptBytes) {
    throw new ToolRefused("brief_too_long", `the instruction is too long to send to a machine (at most ${REMOTE_AGENT_LIMITS.maxPromptBytes} bytes)`);
  }
  let attendedRefusal: string | null = null;
  try { await attendedTurn(q, claims); } catch (err) {
    if (!(err instanceof ToolRefused)) throw err;
    attendedRefusal = err.code;
  }
  const live = (await seatsLive(userId, undefined, [p.seat_id])).get(p.seat_id);
  const refused = seatRefusal(live, p.seat_id) ?? newSessionRefusal(live, newSession);
  if (refused) throw refused;
  const running = errandRunning(item, p);
  if (!running) {
    const closed = errandClosed(item);
    if (closed) throw closed;
  }
  const why = whyCard(live!, attendedRefusal);
  const zh = lang === "zh";
  if (why) {
    const { assistantSchedulesOn, proposeConfirmation, proposed } = await import("./schedules.js");
    if (!assistantSchedulesOn()) throw new ToolRefused("cards_off", "confirmation cards are off here, so nothing can be sent to the user's machine");
    const card = await inTransaction(async (tx) => {
      await assertLiveRun(tx, claims);
      await tx("SELECT 1 FROM claw_assistants WHERE user_id = $1 FOR UPDATE", [userId]);
      // One card for the turn's words (given back with the card if it is not made).
      if (!await claimTurnSend(tx, itemId, claims.task_id, key)) return null;
      // The task is left as it is until the card is pressed: an ended one is opened again only then (`seatDispatchDecided`).
      return proposeConfirmation(tx, claims, userId, "seat_dispatch", {
        item_id: itemId, seat_id: p.seat_id, title: String(item.title ?? ""), brief: text, lang, why_card: why, label: seatLabel(live!),
        unattended: live!.unattended,
        cwd: flat(live!.seat.cwd, 300),
        ...(running ? { followup: text } : { reopen: { generation: Number(item.generation), new_session: newSession } }),
      }, {
        text: (ref) => seatCardText({ label: seatLabel(live!), cwd: flat(live!.seat.cwd, 300), brief: text, why, makesAuto: false, unattended: live!.unattended }, ref, zh),
        allowLabel: zh ? "发送" : "Send",
      });
    });
    if (!card) return already();
    if (card.announce) await card.announce();
    return { ok: true, item_id: itemId, seq: Number(item.seq), dispatch: "card", why_card: why, ...proposed(card.row, card.subscribers, "sent", lang) };
  }
  if (!await claimTurnSend(q, itemId, claims.task_id, key)) return already();
  const giveBack = () => releaseTurnSend(q, itemId, claims.task_id, key).catch(() => undefined);
  if (running) {
    // One command id for the turn's words: a call made again after a failure that came once the command was queued is that command.
    const cmdId = `errand:${itemId}:f:${createHash("sha256").update(`${claims.task_id}\u0000${key}`).digest("hex").slice(0, 16)}`;
    let out: DispatchOutcome;
    try {
      out = await sendFollowup(userId, itemId, text, REMOTE_AGENT_TIMING.onlineWindowMs, { by: "auto", unattended: false }, cmdId);
    } catch (err) {
      // Its command went (only its noting failed): noted now, and the turn's words stay claimed. Else nothing went: given back. Not
      // known (the audit could not be read): noted if it went, and given back, so the call made again in this turn tries again; under
      // the same command id, which the queue and the audit answer with the first, so nothing reaches the machine twice.
      const issued = await commandWasIssued(userId, cmdId).catch(() => null);
      if (issued !== false) await noteIssuedPrompt(userId, itemId, cmdId).catch(() => undefined);
      if (issued !== true) await giveBack();
      throw err;
    }
    if ("error" in out) await giveBack();
    return { ok: true, item_id: itemId, seq: Number(item.seq), ...dispatchAnswer(out) };
  }
  let prior: ErrandBefore;
  try {
    prior = await inTransaction((tx) => reopenErrand(tx, itemId, text, newSession, { by: "auto" }, Number(item.generation)));
  } catch (err) {
    // (Opened again by another call since this one read it, `ReopenedMeanwhile`: refused, nothing sent, the words free to send again.)
    await giveBack();
    throw err;
  }
  let out: DispatchOutcome;
  try {
    out = (await dispatchErrand(userId, itemId))!;
  } catch (err) {
    // Failed after its command was queued (`dispatchErrand` sends under this generation's id): it went, so it stays open and claimed,
    // and is noted now if its noting was what failed. Not known (the audit could not be read): kept claimed and open as if it went, since
    // a call made again would open the task again under a new generation's command id, which nothing would recognise as this one.
    const sentId = `errand:${itemId}:${prior.generation}`;
    if (await commandWasIssued(userId, sentId).catch(() => true)) {
      await noteIssuedPrompt(userId, itemId, sentId).catch(() => undefined);
      throw err;
    }
    await restoreErrand(q, itemId, prior).catch(() => undefined);
    await giveBack();
    throw err;
  }
  // Refused (its queue full, the seat gone meanwhile): the task is put back as it ended, not left open with nothing sent.
  if ("error" in out) {
    await restoreErrand(q, itemId, prior);
    await giveBack();
  }
  return { ok: true, item_id: itemId, seq: Number(item.seq), ...dispatchAnswer(out) };
}

/** How a seat's task stood before it was opened again: what `restoreErrand` puts back. */
interface ErrandBefore {
  generation: number; board_state: string; outcome: string | null; closed_at: Date | null; last_report_kind: string | null;
  pending_question: string | null; summary: string; params: Record<string, unknown>;
}

/**
 * How long a task opened again but not yet sent (nor queued, nor put back) is taken as another call's reopening still under way. Longer
 * than that, it is one whose call ended without finishing (its process gone), and it is opened again as an ended one.
 */
const REOPEN_IN_FLIGHT_MS = 120_000;

/** The task was opened again (a new generation) since the caller read it: its reopening is not done twice. */
class ReopenedMeanwhile extends ToolRefused {
  constructor() {
    super("item_changed", "that task was just given another instruction: nothing was sent; send this one again");
  }
}

/**
 * A seat's task opened again for a new instruction: in progress, a new generation, the instruction its brief, let through as `approved`
 * says (without a card, or by a card pressed, with its agent as unattended as the card said). Returns how it stood before. With
 * `generation`: only from that one (else `ReopenedMeanwhile`), so two callers that read it ended never both open it again.
 */
async function reopenErrand(
  q: Querier, itemId: string, text: string, newSession: boolean, approved: { by: "auto" } | { by: "card"; unattended: boolean },
  generation?: number,
): Promise<ErrandBefore> {
  const { generation: was, in_flight: inFlight, ...before } = (await q(
    `SELECT generation, board_state, outcome, closed_at, last_report_kind, pending_question, summary, params,
            (board_state <> 'done' AND (params ? 'queued' OR jsonb_array_length(COALESCE(params->'open_cmd_seqs', '[]'::jsonb)) > 0
              OR (NOT (params ? 'dispatched_at') AND (params->>'reopened_at')::timestamptz > NOW() - make_interval(secs => $2::float8 / 1000))))
              AS in_flight
       FROM claw_work_items WHERE item_id = $1 FOR UPDATE`,
    [itemId, REOPEN_IN_FLIGHT_MS],
  )).rows[0] as Omit<ErrandBefore, "generation"> & { generation: number; in_flight: boolean };
  if (generation !== undefined && Number(was) !== generation) throw new ReopenedMeanwhile();
  // Running or queued now, or opened again just now and not sent yet: another call's reopening went or is still under way (its lock
  // lost with its connection, else this one would still be waiting for it). Not opened over it, which would replace its instruction.
  if (generation !== undefined && inFlight) throw new ReopenedMeanwhile();
  const reopened = (await q(
    `UPDATE claw_work_items
        SET board_state = 'in_progress', outcome = NULL, closed_at = NULL, last_report_kind = 'progress', pending_question = NULL, summary = '',
            generation = generation + 1,
            params = (params - 'report_due' - 'progress' - 'progress_told_at' - 'progress_told_h' - 'offline_told' - 'new_session' - 'dispatched_at' - 'queued' - 'queued_at'
                       - 'approved' - 'approved_unattended')
                     || $2::jsonb || jsonb_build_object('reopened_at', NOW()),
            updated_at = NOW()
      WHERE item_id = $1
      RETURNING generation`,
    [itemId, JSON.stringify({
      brief: text, open_cmd_seqs: [], open_turns: 0, waiting: [], ...(newSession ? { new_session: true } : {}),
      ...(approved.by === "card" ? { approved: "card", approved_unattended: approved.unattended } : { approved: "auto" }),
    })],
  )).rows[0] as { generation: number };
  await q(`INSERT INTO claw_work_item_events (item_id, kind, source, generation, summary)
           SELECT item_id, 'progress', 'router', generation, $2 FROM claw_work_items WHERE item_id = $1`, [itemId, clipOneLine(text, 200)]);
  return { ...before, generation: Number(reopened.generation) };
}

/**
 * A task opened again whose instruction could not be sent: put back as it stood (its end, result and summary), while nothing of that
 * instruction went out or waits in a queue. Its generation stays the new one, so a later instruction never reuses the key of this one.
 */
async function restoreErrand(q: Querier, itemId: string, before: ErrandBefore): Promise<void> {
  await q(
    `UPDATE claw_work_items
        SET board_state = $3, outcome = $4, closed_at = $5, last_report_kind = $6, pending_question = $7, summary = $8, params = $9::jsonb,
            updated_at = NOW()
      WHERE item_id = $1 AND generation = $2 AND NOT (params ? 'queued')
        AND jsonb_array_length(COALESCE(params->'open_cmd_seqs', '[]'::jsonb)) = 0`,
    [itemId, before.generation, before.board_state, before.outcome, before.closed_at, before.last_report_kind, before.pending_question,
      before.summary, JSON.stringify(before.params)],
  );
}

// --- the queue going on -------------------------------------------------------------------------------------------------------

/** After events of these sessions: each seat of the user's with tasks waiting takes the next one, when it is free. Never throws. */
export async function drainSeatsOf(owner: string, _sessionIds: readonly string[]): Promise<number> {
  if (!seatDispatchOn(owner)) return 0;
  const seats = (await db.query(
    `SELECT DISTINCT params->>'seat_id' AS seat_id FROM claw_work_items
      WHERE user_id = $1 AND kind = 'remote' AND params->>'errand' = 'true' AND board_state <> 'done' AND params->>'queued' = ANY($2::text[])`,
    [owner, SEAT_QUEUE_REASONS],
  )).rows as Array<{ seat_id: string }>;
  let sent = 0;
  // Whether a seat's lock was held by another call (maybe on another replica): this drain could not look at that seat, and looks again soon.
  let locked = false;
  for (const s of seats) {
    try {
      const head = (await db.query(
        `SELECT item_id FROM claw_work_items
          WHERE user_id = $1 AND kind = 'remote' AND params->>'errand' = 'true' AND board_state <> 'done' AND params->>'seat_id' = $2
            AND params->>'queued' = ANY($3::text[])
          ORDER BY params->>'queued_at', seq LIMIT 1`,
        [owner, s.seat_id, SEAT_QUEUE_REASONS],
      )).rows[0] as { item_id: string } | undefined;
      if (!head) continue;
      const out = await dispatchErrand(owner, head.item_id, { wait: false });
      if (out === null) locked = true;
      if (out && "dispatch" in out && out.dispatch === "sent") sent += 1;
      if (out && "error" in out && PERMANENT.has(out.error)) {
        // It can never go now (the seat is gone, retired, or cannot take tasks): failed, and said. Anything else is tried again.
        await failQueued(owner, head.item_id, out.message);
      }
    } catch (err) {
      logger.warn({ err, seat: s.seat_id }, "assistant.seat_drain_failed");
    }
  }
  if (locked) armRedrain(owner, LOCK_RETRY_MS);
  return sent;
}

/** A drain that found a seat's lock held by another call looks again this soon. */
const LOCK_RETRY_MS = 1_000;
/** The look wanted for an owner's seats: when, and its timer. One per owner, the earliest wanted. */
const redrains = new Map<string, { at: number; timer: NodeJS.Timeout }>();

function armRedrain(owner: string, ms: number): void {
  const at = Date.now() + ms;
  const current = redrains.get(owner);
  if (current && current.at <= at) return;
  if (current) clearTimeout(current.timer);
  const timer = setTimeout(() => {
    redrains.delete(owner);
    void drainSeatsOf(owner, []).catch((err) => logger.warn({ err: (err as Error)?.message, owner }, "assistant.seat_redrain_failed"));
  }, ms);
  timer.unref();
  redrains.set(owner, { at, timer });
}

/**
 * Owners with a drain after a heartbeat under way in this process, and whether another heartbeat came meanwhile (so that the drain goes
 * round once more, while no more than one runs for an owner here at a time). Another replica's drain is shut out by the seat's lock
 * instead, and a drain that was shut out looks again soon (`LOCK_RETRY_MS`).
 */
const beatDrains = new Map<string, boolean>();

/**
 * After a connector's heartbeat: the tasks waiting for the user's seats go if the seat is free now. A conversation's turn running in a
 * terminal ends without any event of a session of Claw's, so the heartbeat that reports it (`activity: idle`, sent as soon as it changes)
 * is what frees its seat; waiting for the sweep would add up to a minute. Never throws, and is never waited for by the heartbeat.
 */
export async function drainAfterHeartbeat(owner: string): Promise<void> {
  if (!seatDispatchOn(owner)) return;
  if (beatDrains.has(owner)) { beatDrains.set(owner, true); return; }
  beatDrains.set(owner, false);
  try {
    do {
      beatDrains.set(owner, false);
      await drainSeatsOf(owner, []);
    } while (beatDrains.get(owner) === true);
  } catch (err) {
    logger.warn({ err: (err as Error)?.message, owner }, "assistant.seat_drain_after_heartbeat_failed");
  } finally {
    beatDrains.delete(owner);
  }
}

/** Refusals a queued task never gets past. */
const PERMANENT = new Set(["seat_not_found", "seat_retired", "seat_gone", "seat_unbound", "seat_new_session", "seat_unsupported", "item_closed", "needs_card", "seat_unattended"]);

/** A task that waited in a queue and will not go: it fails, said as such, and the router hears of it. */
async function failQueued(owner: string, itemId: string, why: string): Promise<void> {
  const row = (await db.query(
    `UPDATE claw_work_items SET params = params - 'queued' - 'queued_at' - 'queue_expires_at', updated_at = NOW()
      WHERE item_id = $1 AND user_id = $2 AND board_state <> 'done' AND params ? 'queued' RETURNING seq, generation, params`,
    [itemId, owner],
  )).rows[0] as { seq: number; generation: number; params: ErrandParams } | undefined;
  if (!row) return;
  const router = (await db.query("SELECT session_id FROM claw_assistants WHERE user_id = $1", [owner])).rows[0]?.session_id as string | undefined;
  if (router) {
    await recordSystemNotice({
      userId: owner, sessionId: router, text: errandNotice("failed", row.params, Number(row.seq), why), key: `remote:${itemId}:queue_failed:${row.generation}`,
      itemId, remote: {
        kind: "error", session_id: row.params.session_id ?? "", machine: row.params.machine ?? "", agent: row.params.agent_id ?? "", item_seq: Number(row.seq),
        ...(row.params.seat_id ? { seat: { seat_id: row.params.seat_id, alias: row.params.alias ?? null } } : {}),
      },
    }).catch((err) => logger.warn({ err, itemId }, "assistant.errand_notice_failed"));
  }
  await reportErrand({ itemId, generation: Number(row.generation), kind: "failed", summary: why });
}

/**
 * The sessions of running seat tasks that gained an end (a turn's end, a refused command, a closed session) their task has not read for
 * over a minute: read now, in order, as the next post would read it. An end whose post could not be applied (the pass failed) is caught
 * up by the next event of the session, and a session whose turn has ended posts no more: this is the next one. Never throws.
 */
async function catchUpEnds(owner: string): Promise<void> {
  try {
    const behind = (await db.query(
      `SELECT DISTINCT w.params->>'session_id' AS session_id FROM claw_work_items w
        WHERE w.user_id = $1 AND w.kind = 'remote' AND w.params->>'errand' = 'true' AND w.board_state <> 'done' AND NOT (w.params ? 'queued')
          AND jsonb_array_length(COALESCE(w.params->'open_cmd_seqs', '[]'::jsonb)) > 0 AND COALESCE(w.params->>'session_id', '') <> ''
          AND w.updated_at < NOW() - INTERVAL '1 minute'
          AND EXISTS (SELECT 1 FROM claw_remote_events e WHERE e.session_id = (w.params->>'session_id')::uuid
                        AND e.id > COALESCE((w.params->>'last_event_id')::bigint, 0) AND e.type = ANY($2::text[]))`,
      [owner, [REMOTE_EVENT_TURN_END, REMOTE_EVENT_COMMAND_REJECTED, REMOTE_EVENT_SESSION_CLOSED]],
    )).rows as Array<{ session_id: string }>;
    if (behind.length) await noteRemoteEvents(owner, behind.map((r) => r.session_id));
  } catch (err) {
    logger.warn({ err, owner }, "assistant.errand_catch_up_sweep_failed");
  }
}

/**
 * Tasks queued for their seat's terminal over {@link QUEUE_SUSPECT_MS} whose terminal's transcript was not written in that time (or
 * never reports a write): said to the user once each, in the system's own words, without waiting to be asked, with what the terminal
 * reports and the way out (typing the task in now). Not for a terminal that asks the person at it something (that is its own notice).
 * Returns how many were said.
 */
async function tellStuckQueues(owner: string, now: number, onlineWindowMs: number): Promise<number> {
  const due = (await db.query(
    `SELECT w.item_id, w.params->>'seat_id' AS seat_id
       FROM claw_work_items w
      WHERE w.user_id = $1 AND w.kind = 'remote' AND w.params->>'errand' = 'true' AND w.board_state <> 'done' AND w.params->>'queued' = 'in_terminal'
        AND COALESCE(w.params->>'queued_reason_at', w.params->>'queued_at')::timestamptz <= to_timestamp($2::float8 / 1000) - make_interval(secs => $3::float8)
        AND COALESCE((w.params->>'queue_suspect_told_at')::timestamptz < COALESCE(w.params->>'queued_reason_at', w.params->>'queued_at')::timestamptz, true)`,
    [owner, now, QUEUE_SUSPECT_MS / 1000],
  )).rows as Array<{ item_id: string; seat_id: string }>;
  let told = 0;
  for (const d of due) {
    try {
      // Decided under the seat's lock, from the task as it is then: a drain that sent it meanwhile is never followed by a line saying it
      // still waits. A seat another call is working on is looked at again by the next sweep.
      const said = await withSeatLock(d.seat_id, false, async () => {
        const r = (await db.query(
          `SELECT w.seq, w.params, a.session_id AS router_sid
             FROM claw_work_items w JOIN claw_assistants a ON a.user_id = w.user_id
            WHERE w.item_id = $1 AND w.user_id = $2 AND w.board_state <> 'done'`,
          [d.item_id, owner],
        )).rows[0] as { seq: number; params: ErrandParams; router_sid: string } | undefined;
        const p = r?.params;
        if (!r || !p || p.queued !== "in_terminal") return false;
        const waitingSince = String(p.queued_reason_at ?? p.queued_at);
        if (p.queue_suspect_told_at && Date.parse(p.queue_suspect_told_at) >= Date.parse(waitingSince)) return false;
        const live = (await seatsLive(owner, onlineWindowMs, [d.seat_id])).get(d.seat_id);
        // (Its machine offline: no terminal reports, and the task waits for the machine, which has its own notice: nothing is said of a terminal.)
        if (!live?.online) return false;
        // (Behind another task of the seat: only the head of a queue goes, so it is the head that is said to be stuck; this one is said when it is.)
        if (live.queue.findIndex((q) => q.item_id === d.item_id) > 0) return false;
        const terminal = terminalFactsOf(live);
        // (Waiting for this terminal that long: a task that waited behind another of Claw's has only just begun to wait for it.)
        if (!queueLooksWrong(now - Date.parse(waitingSince), terminal, now)) return false;
        const queuedMs = now - Date.parse(String(p.queued_at));
        const seat = p.seat_id ? { seat_id: p.seat_id, alias: p.alias ?? null } : undefined;
        await recordSystemNotice({
          userId: owner, sessionId: String(r.router_sid), text: errandNotice("queue_suspect", p, Number(r.seq), "", { queuedMs, terminal, nowMs: now }),
          key: `remote:${d.item_id}:queue_suspect:${waitingSince}`, itemId: d.item_id,
          remote: { kind: "progress", session_id: p.session_id ?? "", machine: p.machine ?? "", agent: p.agent_id ?? "", item_seq: Number(r.seq), ...(seat ? { seat } : {}) },
        });
        await db.query("UPDATE claw_work_items SET params = params || $2::jsonb WHERE item_id = $1", [d.item_id, JSON.stringify({ queue_suspect_told_at: new Date(now).toISOString() })]);
        return true;
      });
      if (said) told += 1;
    } catch (err) {
      logger.warn({ err, itemId: d.item_id }, "assistant.queue_suspect_notice_failed");
    }
  }
  return told;
}

export interface ErrandSweepResult { reported: number; dropped: number; expired: number; sent: number; told: number }

/**
 * One pass over a user's seat tasks: ends not yet reported are reported; tasks whose card lapsed (or was closed) are dropped; tasks that
 * waited a day for their machine fail; free seats take their next task; a task that has run an hour (and each hour after) is said in one
 * line with its latest step, and once when its machine has been offline for an hour.
 */
export async function runErrandSweep(owner: string, now: number = Date.now(), onlineWindowMs: number = REMOTE_AGENT_TIMING.onlineWindowMs): Promise<ErrandSweepResult> {
  const out: ErrandSweepResult = { reported: 0, dropped: 0, expired: 0, sent: 0, told: 0 };
  if (!seatDispatchOn(owner)) return out;
  const q: Querier = (t, p) => db.query(t, p);
  for (const r of (await q(
    `SELECT item_id, params->'report_due' AS due FROM claw_work_items
      WHERE user_id = $1 AND kind = 'remote' AND params->>'errand' = 'true' AND params ? 'report_due' AND updated_at < NOW() - INTERVAL '1 minute'`,
    [owner],
  )).rows as Row[]) {
    const due = r.due as ErrandParams["report_due"];
    if (!due) continue;
    await reportErrand({ itemId: String(r.item_id), generation: Number(due.generation), kind: due.kind, summary: String(due.summary) })
      .catch((err) => logger.warn({ err, itemId: r.item_id }, "assistant.errand_report_failed"));
    out.reported += 1;
  }
  // A card that is no longer waiting (lapsed, or closed with its machine): its task goes with it.
  for (const r of (await q(
    `SELECT w.item_id FROM claw_work_items w JOIN claw_assistant_confirmations c ON c.confirmation_id = w.params->>'confirmation_id'
      WHERE w.user_id = $1 AND w.kind = 'remote' AND w.params->>'errand' = 'true' AND w.board_state <> 'done' AND w.params->>'queued' = 'card'
        AND (c.status <> 'pending' OR c.expires_at <= NOW())`,
    [owner],
  )).rows as Row[]) {
    await dropErrand(q, String(r.item_id), "the card lapsed unanswered");
    out.dropped += 1;
  }
  for (const r of (await q(
    `SELECT item_id, params FROM claw_work_items
      WHERE user_id = $1 AND kind = 'remote' AND params->>'errand' = 'true' AND board_state <> 'done' AND params->>'queued' = 'machine_offline'
        AND (params->>'queue_expires_at')::timestamptz < to_timestamp($2::float8 / 1000)`,
    [owner, now],
  )).rows as Row[]) {
    const zh = (r.params as ErrandParams).lang === "zh";
    await failQueued(owner, String(r.item_id), zh ? "机器 24 小时没上线" : "its machine was not back within 24 hours");
    out.expired += 1;
  }
  out.sent += await drainSeatsOf(owner, []);
  await catchUpEnds(owner);
  out.told += await tellStuckQueues(owner, now, onlineWindowMs);
  // A task that has run an hour: one line each hour, with its latest step; a machine offline for an hour, once.
  const long = (await q(
    `SELECT w.item_id, w.seq, w.params, a.session_id AS router_sid, c.online, c.last_seen
       FROM claw_work_items w JOIN claw_assistants a ON a.user_id = w.user_id
       LEFT JOIN LATERAL (SELECT (x.heartbeat_at > NOW() - make_interval(secs => $3::float8)) AS online, x.heartbeat_at AS last_seen
                            FROM claw_remote_connectors x WHERE x.connector_id::text = w.params->>'connector_id') c ON TRUE
      WHERE w.user_id = $1 AND w.kind = 'remote' AND w.params->>'errand' = 'true' AND w.board_state <> 'done' AND NOT (w.params ? 'queued')
        AND jsonb_array_length(COALESCE(w.params->'open_cmd_seqs', '[]'::jsonb)) > 0
        AND (w.params->>'dispatched_at')::timestamptz < to_timestamp($2::float8 / 1000) - make_interval(secs => $4::float8)`,
    [owner, now, onlineWindowMs / 1000, PROGRESS_EVERY_MS / 1000],
  )).rows as Row[];
  for (const r of long) {
    const p = r.params as ErrandParams;
    const seat = p.seat_id ? { seat_id: p.seat_id, alias: p.alias ?? null } : undefined;
    const remote = { session_id: p.session_id, machine: p.machine, agent: p.agent_id, item_seq: Number(r.seq), ...(seat ? { seat } : {}) };
    const tell = async (key: string, kind: "progress" | "error", text: string) => {
      await recordSystemNotice({ userId: owner, sessionId: String(r.router_sid), text, key: `remote:${r.item_id}:${key}`, remote: { kind, ...remote } })
        .catch((err) => logger.warn({ err, itemId: r.item_id }, "assistant.errand_notice_failed"));
      out.told += 1;
    };
    if (r.online !== true) {
      const away = r.last_seen ? now - new Date(r.last_seen).getTime() : Infinity;
      if (!p.offline_told && away > OFFLINE_TOLD_MS) {
        await q("UPDATE claw_work_items SET params = params || '{\"offline_told\": true}'::jsonb WHERE item_id = $1", [r.item_id]);
        await tell("offline", "progress", errandNotice("offline", p, Number(r.seq)));
      }
      continue;
    }
    const hours = Math.floor((now - new Date(String(p.dispatched_at)).getTime()) / PROGRESS_EVERY_MS);
    if (hours < 1 || hours <= (Number(p.progress_told_h) || 0)) continue;
    // No step of a plan: the latest tool step it took (its title, as the agent wrote it).
    const step = p.progress?.current ? "" : flat((await q(
      `SELECT data->'update'->>'title' AS title FROM claw_remote_events WHERE session_id = $1::uuid AND type = 'tool_call'
          AND COALESCE(data->>'replay', '') <> 'true' ORDER BY id DESC LIMIT 1`,
      [p.session_id],
    )).rows[0]?.title, 80);
    await q("UPDATE claw_work_items SET params = params || $2::jsonb WHERE item_id = $1",
      [r.item_id, JSON.stringify({ progress_told_at: new Date(now).toISOString(), progress_told_h: hours })]);
    await tell(`progress:${hours}`, "progress", errandNotice("progress", p, Number(r.seq), step, { hours }));
  }
  return out;
}
