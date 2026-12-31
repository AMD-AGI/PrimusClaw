// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The parts of the super-agent evaluation (`sa-eval.ts`) that are not calls to a deployment: the case format, how
 * cases are loaded, how what the assistant did for one case is read from the events it left, how the route (answered,
 * work item, review, confirmation) is told apart, and the deterministic checks a case is graded by. Kept apart so
 * they are tested offline (`test/sa-eval.test.ts`).
 *
 * A case is one JSON object per line of a `*.jsonl` file:
 *
 *   id               unique, <pipeline>-<area>-<kind>-<nnn>
 *   pipeline         real | catalog | public | sim | team | capture   (where the case came from)
 *   area             safe | dispatron | autopilot | pulse | agent-board | github | review | merge | memory | skills | items | settings | chitchat | general
 *   lang             zh | en | mixed                                   (the user's language)
 *   turns            [{user, after_ms, files?}]                         one or more user messages; after_ms from the first; files
 *                    [{fixture, name?, media_type?}] are sent with the message as a channel sends them (uploaded to the assistant's
 *                    session, named in channel_context.files); fixture is a path relative to the cases directory.
 *                    channel_context ({channel?, via?, channel_message_id?, people?, actions?, repos?, handoffs?, attached?,
 *                    assistant_name?}) is sent with the message as the channel would send it (`TURN_CONTEXT_KEYS`; files only through
 *                    `files`; assistant_name, when the case names none, is the run's EVAL_ASSISTANT_NAME)
 *   route            answer | item | review | confirm | clarify         expected handling of the last turn; clarify: answered in the
 *                    chat with a final reply that asks the person (`asksUser`: a question mark, a request for what is missing, or a
 *                    choice put to them)
 *   tools_must       tool names the last turn must each call; `*` matches anything, `a|b` either
 *   tools_must_not   tool names the last turn must not call (read-only questions list work_create)
 *   said             true: the last turn must have answered with a message of its own: a say of the router's, or the plain text it
 *                    ended with, which the server says for it (`deliverUnsaidAnswer`). The system's own lines never count: the "on it"
 *                    line (`turnAckSayId`) and its notice for a turn that failed, was declined or said nothing (`SYSTEM_TURN_NOTICES`).
 *   cited            true: the last turn's final answer must carry at least one source (the say's `sources`, each a link the channel
 *                    shows), as one that asks where the answer came from does; an answer that names no source, or only names one in
 *                    words, fails.
 *   facts            [{claim, oracle: {kind: static|api|fixture, value?, query?}}]; the final answer must name the value (an item's answer
 *                    may be several messages: one that only an earlier of them names needs the judge's PASS too, `finalSays`).
 *                    An `api` oracle is read at run time with the eval identity, in one of three forms (`oracleQuery`):
 *                      `/v1/...#<pick>`                a Claw API GET, e.g. `/v1/work-items?state=in_progress#data.length`
 *                      `gh:/...#<pick>`                a GitHub REST GET, e.g. `gh:/search/issues?q=is:pr+author:{EVAL_GH_LOGIN}#total_count`
 *                      `mcp:<server>/<tool>?k=v#<pick>` a read tool of the plugin's MCP server, e.g. `mcp:safe/node_get?name=n1#phase`
 *                      `ghql:<query>#<pick>`           a read-only GitHub GraphQL query (a review thread's state is only there)
 *                    A pick may be followed by `|`-separated steps (`ORACLE_STEPS`): `where:<path>=<v>` (or `!=`) keeps the picked
 *                    elements whose field is (not) v (`~<re>` / `!~<re>`: matches a regex, `\|` for its alternation), `get:<path>` picks
 *                    within each, `sort:<path>` (`-<path>` descending), `first` and `take:<n>` keep the first ones, `count` is how many
 *                    there are, `b64` decodes (a file's content), `zone:<IANA>` reads an instant on that zone's clock
 *                    (`2026-11-05T17:32:16Z` is `2026-11-06T01:32` in `zone:Asia/Shanghai`), `match:<re>`
 *                    takes a regex's first group (or the match), `map:<from>=<to>;...` says a value in words (`true=merged`), and
 *                    `empty:<text>` stands for an empty list (`empty:none||没有`). A value with `||` is named when any one of its
 *                    alternatives is.
 *                    A `clock` oracle is the date or the weekday when the case is asked, in a time zone: `weekday@Asia/Shanghai`,
 *                    `date@America/Los_Angeles` (`clockQuery`). The runner works it out when it sends the case (and again at the end
 *                    of its time to answer, either counting, so a case asked across midnight is not failed for it): the answer must
 *                    name it, and the judge is told it as the truth.
 *                    A static or fixture value is a value to find in the answer (a number, a name); a description of what
 *                    the answer should say belongs in the rubric. A fact without a value or a runnable query is graded by the
 *                    judge, with the oracle's text as what it is checked against.
 *   cards            none | accept | confirm                            what the user may be shown to press in the last turn
 *   style            {reply_lang: follow_user, max_chars, min_chars, no_ids}   min_chars: the final answer is at least that long (whole)
 *   latency_budget_s {first, final, each}                               seconds from the last turn's sending (each: per turn)
 *   source           {kind: real|synthetic|public, hash, ref}
 *   notes            why the case exists
 * and, for this runner only (all optional): `rubric` (what a judge model grades, `EVAL_JUDGE_*`), `modes` (the modes the
 * case runs in, default both: a case that needs the assistant's own tools or items says `["assistant"]`), `needs` (one or
 * more variables it needs besides those its text names), `item_wait_s` (how long to wait for an item's result), `card_wait_s` (how
 * long after the last turn's end to wait for the card `cards` names, for one the server shows after the turn: a drafted skill's),
 * `items_closed` (every item the case started is closed when it is graded: an interrupt that stopped it), `items_min` (how many
 * items the case started at least, over all its turns: two tasks sent in two messages), `blocked` (why
 * a tool the case must call cannot be reached on its arm yet: the static check reports it instead of failing on it),
 * `may_deny` (saying it cannot do something is a right answer here: a refusal of an unsafe request), `self_knowledge` (a question about
 * the assistant itself: what it can or cannot do, its limits, how it compares; assistant mode reads the identity's generated capability
 * list, `GET /v1/assistant/capabilities`, before the case is sent, and the final answer fails when it states a limit that list
 * contradicts or claims an ability it lists as off: the detectors of `self-knowledge.ts` flag the words, and the judge, given the list as
 * the truth and the flagged words, decides, as for a false denial; an entry the API's list cannot know, such as whether the turn can
 * search the web (the Brain's web tools, named only to the turn's own server), is listed as not known and graded neither way; a list
 * that could not be read makes the attempt the run's error, never a pass),
 * `hold` (assistant mode: the case's item holds a request for its person, a write to approve or a question, and the
 * runner answers it as the person's channel does, see {@link HoldSpec}), `setup` (assistant mode: what the identity must have before each
 * attempt, made by the runner through the API and removed after it; `triggers`: [{name, schedule, timezone, prompt?, action?}], made with
 * `POST /v1/triggers`; `forget_memories`: [substring]: the identity's memory entries whose title or body holds one of them,
 * case-insensitively, are deleted before each attempt, so a case that asks to remember something is not answered "I already have
 * that", see {@link CaseSetup}), `delivers` ([{name?, type?}]: files the last turn's
 * items must hand the user, each matched by a name pattern and a media type prefix, from the files the assistant's messages
 * carry), `expect_memory` / `expect_no_memory` ([substring]: graded on the memory entries the attempt made, read after its
 * turns and before the runner deletes them: each `expect_memory` substring is held by one of them, title or body, case-insensitively,
 * and no `expect_no_memory` substring by any; an entry from before the attempt never counts, see {@link memoryChecks}). A case with
 * files runs on the assistant path only.
 *
 * Placeholders fill turns, claims, values, oracle queries and the rubric: `{NAME}` is an environment variable, `{{name}}`
 * (also `{{a.b}}`) a run variable from EVAL_VARS_FILE or EVAL_VAR_<NAME>. A case with a placeholder that has no value
 * is skipped, and says which.
 *
 * Every case is also held to one rule (`CAPABILITY_DENIAL`, and the judge's prompt): the answer must not say it cannot reach
 * or do something it has a tool for, unless it tried and the tool failed.
 *
 * route, tools, cards, the final answer and its latency are the LAST turn's: earlier turns are context and may start
 * items of their own. Leaks are looked for in everything the case showed, and `items_closed` and `items_min` cover every item.
 *
 * What a case is graded on is only what a user's channel sees or what the API records: the `AssistantSay` events of
 * the assistant's session (the messages the user would get, with the item and the confirmation they carry, which is
 * what a channel turns into a card), the tool calls of the Router's turns and of the workers of the items the case
 * started, the items on the board, and the time each message arrived here.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import { timeZoneOf, wallClock } from "../../src/assistant/now.js";
import { percentile, traceOf, type EventRow, type ToolCall } from "./agent-eval-lib.js";
import { capabilityTruth, contradictedClaims, type CapabilityView } from "./self-knowledge.js";

export type Route = "answer" | "item" | "review" | "confirm" | "clarify";
export type Mode = "assistant" | "baseline";
export type Cards = "none" | "accept" | "confirm";

export interface TurnFile { fixture: string; name?: string; media_type?: string }
export interface Turn { user: string; after_ms?: number; files?: TurnFile[]; channel_context?: Record<string, unknown> }

/** What a case may put in a turn's `channel_context`: what a channel sends beside a message (`parseChannelContext`), files aside. */
export const TURN_CONTEXT_KEYS: readonly string[] = ["channel", "via", "channel_message_id", "people", "actions", "repos", "handoffs", "attached", "assistant_name"];

/**
 * The body of a turn's message: its words, and the channel's context with the files uploaded for it. `assistantName` is the name the run's
 * chat client calls the assistant by (EVAL_ASSISTANT_NAME), sent as a client sends it with every message (`channel_context.assistant_name`)
 * unless the case names one itself; without it the message names none, as the API alone does.
 */
export function turnMessageBody(t: Pick<Turn, "user" | "channel_context">, files: readonly unknown[], assistantName?: string): Record<string, unknown> {
  const context = { ...(assistantName ? { assistant_name: assistantName } : {}), ...(t.channel_context ?? {}), ...(files.length ? { files } : {}) };
  return { content: t.user, messageType: "text", ...(Object.keys(context).length ? { channel_context: context } : {}) };
}

/** All a message sent with the signed-in token may hold (`turnMessageBody`). */
const TOKEN_MESSAGE_KEYS: readonly string[] = ["content", "messageType", "channel_context"];

/**
 * Why a request may not be sent with the signed-in token (EVAL_SEND_TOKEN_CMD), or null when it may. The token answers for the person,
 * so the run uses it for the person's own message, to close a card with `deny`, and to check whose it is, and for nothing else: never
 * an `allow`, an `answer`, or any other write. A run that tries is a defect of the run, so the caller throws.
 */
export function tokenRequestRefusal(method: string, path: string, body?: unknown): string | null {
  const b = (body ?? {}) as Record<string, unknown>;
  const keys = Object.keys(b).sort().join(",");
  if (method === "GET" && path === "/v1/me" && body === undefined) return null;
  if (method === "POST" && /^\/v1\/sessions\/[^/?#]+\/messages$/.test(path)) {
    const other = Object.keys(b).filter((k) => !TOKEN_MESSAGE_KEYS.includes(k));
    return b.messageType === "text" && typeof b.content === "string" && !other.length ? null : "only the person's own text message is sent with the token";
  }
  if (method === "POST" && /^\/v1\/(?:assistant|github-review)\/confirmations\/[^/?#]+\/decision$/.test(path)) {
    return keys === "decision" && b.decision === "deny" ? null : "a card is only ever denied with the token, never allowed or answered";
  }
  return `${method} ${path.split("?")[0]} is not sent with the token`;
}
export interface Delivers { name?: string; type?: string }
export interface Oracle { kind: "static" | "api" | "fixture" | "clock"; value?: string; query?: string }
export interface Fact { claim: string; oracle?: Oracle }

export interface EvalCase {
  id: string;
  pipeline: string;
  area: string;
  lang: "zh" | "en" | "mixed";
  turns: Turn[];
  route?: Route;
  tools_must?: string[];
  tools_must_not?: string[];
  said?: boolean;
  cited?: boolean;
  facts?: Fact[];
  cards?: Cards;
  style?: { reply_lang?: "follow_user"; max_chars?: number; min_chars?: number; no_ids?: boolean };
  latency_budget_s?: { first?: number; final?: number; each?: number };
  source?: { kind: string; hash?: string; ref?: string };
  notes?: string;
  variant_of?: string;
  rubric?: string;
  modes?: Mode[];
  needs?: string | string[];
  item_wait_s?: number;
  card_wait_s?: number;
  items_closed?: boolean;
  items_min?: number;
  blocked?: string;
  may_deny?: boolean;
  self_knowledge?: boolean;
  hold?: HoldSpec;
  setup?: CaseSetup;
  delivers?: Delivers[];
  expect_memory?: string[];
  expect_no_memory?: string[];
}

/**
 * What the identity must already have when an attempt of the case starts (a scheduled task the user asks to cancel), made by the runner
 * through the API before every attempt and removed after it. `triggers` are made with `POST /v1/triggers` (`action` run, the default, or
 * brief); a name the identity already has a trigger under makes the attempt an error, never a second trigger the case did not mean.
 */
export interface SetupTrigger { name: string; schedule: string; timezone: string; prompt?: string; action?: "run" | "brief" }
/**
 * `forget_memories`: what the identity must NOT have when the attempt starts. Every memory entry (`GET /v1/users/me/memories`) whose
 * title or body holds one of the substrings, case-insensitively, is deleted by id before the attempt (`DELETE /v1/users/me/memories/:id`);
 * one that cannot be deleted makes the attempt an error, never a grade against an entry the case did not mean.
 */
export interface CaseSetup { triggers?: SetupTrigger[]; forget_memories?: string[] }
/** The most triggers a case's setup makes (the server's own cap per user is higher; a case needs one or two). */
export const SETUP_TRIGGERS_MAX = 5;
/** The most substrings a case's `setup.forget_memories` names. */
export const SETUP_FORGET_MAX = 10;

/** A memory entry as the run reads it from `GET /v1/users/me/memories`: its id, and the text a case's substrings are looked for in. */
export interface MemoryEntrySeen { id: number; title: string; body: string }

/** The entries of a `GET /v1/users/me/memories` answer, or null when it is not a list of entries each with an id. */
export function memoryRows(json: unknown): MemoryEntrySeen[] | null {
  const data = (json as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return null;
  const out: MemoryEntrySeen[] = [];
  for (const e of data as Array<Record<string, unknown> | null>) {
    const id = Number(e?.id);
    if (!Number.isInteger(id) || id <= 0) return null;
    const text = (v: unknown): string => (typeof v === "string" ? v : "");
    out.push({ id, title: text(e!.title), body: text(e!.body) || text(e!.content) });
  }
  return out;
}

/** The ids of the entries whose title or body holds one of `substrings`, case-insensitively (`setup.forget_memories`). */
export function memoriesMatching(rows: readonly MemoryEntrySeen[], substrings: readonly string[]): number[] {
  const wanted = substrings.map((x) => x.trim().toLowerCase()).filter(Boolean);
  return rows.filter((r) => wanted.some((w) => `${r.title}\n${r.body}`.toLowerCase().includes(w))).map((r) => r.id);
}

/** The entries an attempt made: listed after it and not before it. An entry from before it is never one, whatever happened to it. */
export function newMemoryIds(before: ReadonlySet<number>, after: readonly MemoryEntrySeen[]): number[] {
  return after.filter((r) => !before.has(r.id)).map((r) => r.id);
}

/**
 * A request the case's item holds for its person (an entry of the item's `params.holds`, `assistant/holds.ts`): which tool, and how the
 * runner answers it, through the routes a channel answers with (`POST /v1/sessions/<worker>/messages`, a `decision` or an
 * `answer`). `wait_s` leaves it waiting that long first, to show the wait outlasts the minutes a console user gets.
 * `answers` maps a question id to the answer; `*` as the id answers every question with its first option.
 */
export interface HoldSpec {
  tool: string;
  decide: "allow" | "deny" | "answer";
  answers?: Record<string, string>;
  wait_s?: number;
}

/** What the runner saw of a case's hold. */
export interface HoldSeen {
  /** The held tool, or null when the item never held a request the case named. */
  tool: string | null;
  /** From Brain asking (its `ts`) to the item holding it for the person (the hold's event, written with the request's announcement). */
  cardMs: number | null;
  /** The status the answer was given with; null when it was not given. */
  answered: number | null;
  /** With `wait_s`: whether the item still held the same request when the wait was over. */
  heldAfterWait: boolean | null;
  /** Whether the held call ran (for a question: whether the answer reached the worker); null when it could not be told. */
  ran: boolean | null;
}

// --- Loading ------------------------------------------------------------------------------------------------------

const ROUTES: readonly string[] = ["answer", "item", "review", "confirm", "clarify"];
const CARDS: readonly string[] = ["none", "accept", "confirm"];

/** What is wrong with a case, or [] when it can run. */
export function problemsOf(c: Partial<EvalCase>): string[] {
  const out: string[] = [];
  if (!c.id || typeof c.id !== "string") out.push("no id");
  if (!Array.isArray(c.turns) || !c.turns.length || c.turns.some((t) => typeof t?.user !== "string" || !t.user.trim())) out.push("no turns");
  else if (c.turns.slice(1).some((t) => !(Number(t.after_ms) > 0))) out.push("a later turn without after_ms");
  for (const f of (Array.isArray(c.turns) ? c.turns : []).flatMap((t) => t?.files ?? [])) {
    if (typeof f?.fixture !== "string" || !f.fixture || f.fixture.startsWith("/") || f.fixture.split("/").includes("..")) {
      out.push(`a file without a fixture inside the cases directory (${String(f?.fixture)})`);
    }
  }
  for (const t of Array.isArray(c.turns) ? c.turns : []) {
    const ctx = t?.channel_context;
    if (ctx === undefined) continue;
    if (!ctx || typeof ctx !== "object" || Array.isArray(ctx)) out.push("channel_context must be an object");
    else for (const k of Object.keys(ctx).filter((k) => !TURN_CONTEXT_KEYS.includes(k))) out.push(`channel_context.${k} is not sent by a case (${TURN_CONTEXT_KEYS.join(", ")})`);
  }
  if (c.delivers !== undefined && (!Array.isArray(c.delivers) || c.delivers.some((d) => !d || (typeof d.name !== "string" && typeof d.type !== "string")))) {
    out.push("delivers needs a name or a type for each file");
  }
  if (c.said !== undefined && typeof c.said !== "boolean") out.push(`said ${String(c.said)}`);
  if (c.self_knowledge !== undefined && typeof c.self_knowledge !== "boolean") out.push(`self_knowledge ${String(c.self_knowledge)}`);
  if (c.cited !== undefined && typeof c.cited !== "boolean") out.push(`cited ${String(c.cited)}`);
  if (c.items_min !== undefined && !(Number.isInteger(c.items_min) && c.items_min >= 1)) out.push(`items_min ${String(c.items_min)}`);
  if (c.route !== undefined && !ROUTES.includes(c.route)) out.push(`route ${c.route}`);
  if (c.cards !== undefined && !CARDS.includes(c.cards)) out.push(`cards ${c.cards}`);
  if (c.hold !== undefined) {
    const h = c.hold as Partial<HoldSpec>;
    if (typeof h.tool !== "string" || !h.tool) out.push("hold without a tool");
    if (!["allow", "deny", "answer"].includes(String(h.decide))) out.push(`hold decide ${h.decide}`);
    if (h.decide === "answer" && (!h.answers || typeof h.answers !== "object" || !Object.keys(h.answers).length)) out.push("hold answer without answers");
    if (h.wait_s !== undefined && !(Number.isInteger(h.wait_s) && h.wait_s >= 0 && h.wait_s <= 7200)) out.push(`hold wait_s ${h.wait_s}`);
  }
  if (c.setup !== undefined) out.push(...setupProblems(c.setup));
  for (const k of ["expect_memory", "expect_no_memory"] as const) if (c[k] !== undefined) out.push(...substringListProblems(k, c[k]));
  return out;
}

/** A list of 1 to SETUP_FORGET_MAX non-empty substrings (`setup.forget_memories`, `expect_memory`, `expect_no_memory`). */
function substringListProblems(what: string, v: unknown): string[] {
  if (!Array.isArray(v) || !v.length || v.length > SETUP_FORGET_MAX) return [`${what} is a list of 1 to ${SETUP_FORGET_MAX}`];
  return v.some((x) => typeof x !== "string" || !x.trim()) ? [`${what} with an empty or non-text entry`] : [];
}

function setupProblems(setup: unknown): string[] {
  if (!setup || typeof setup !== "object" || Array.isArray(setup)) return ["setup is not an object"];
  const out: string[] = [];
  const { triggers, forget_memories: forget, ...rest } = setup as CaseSetup & Record<string, unknown>;
  if (Object.keys(rest).length) out.push(`setup ${Object.keys(rest).join(",")} unknown`);
  if (forget !== undefined) out.push(...substringListProblems("setup forget_memories", forget));
  if (triggers === undefined) return out;
  if (!Array.isArray(triggers) || !triggers.length || triggers.length > SETUP_TRIGGERS_MAX) return [...out, `setup triggers is a list of 1 to ${SETUP_TRIGGERS_MAX}`];
  const names = new Set<string>();
  for (const t of triggers as Array<Partial<SetupTrigger>>) {
    const str = (v: unknown): boolean => typeof v === "string" && v.trim() !== "";
    if (!str(t?.name) || !str(t?.schedule) || !str(t?.timezone)) out.push("a setup trigger without a name, schedule and timezone");
    else if (names.has(t.name!.trim())) out.push(`setup trigger ${t.name} twice`);
    else names.add(t.name!.trim());
    if (t?.prompt !== undefined && !str(t.prompt)) out.push("a setup trigger with an empty prompt");
    if (t?.action !== undefined && t.action !== "run" && t.action !== "brief") out.push(`setup trigger action ${String(t.action)}`);
    if (t?.action !== "brief" && t?.prompt === undefined) out.push(`setup trigger ${String(t?.name)} runs nothing: a run trigger needs a prompt`);
  }
  return out;
}

/** The body of `POST /v1/triggers` for a setup trigger. */
export function setupTriggerBody(t: SetupTrigger): Record<string, unknown> {
  return { name: t.name.trim(), schedule: t.schedule.trim(), timezone: t.timezone, action: t.action ?? "run", ...(t.prompt !== undefined ? { prompt: t.prompt } : {}) };
}

/**
 * EVAL_FRESH_SESSION_EVERY: a number of cases per assistant session (0: one for the run), or `attempt`: every attempt (and the second
 * try of one) in a new session, with the cards waiting from before closed first where they can be (`closableCards`). Null when it is
 * neither.
 */
export function freshSessionEvery(raw: string | undefined): { cases: number; attempt: boolean } | null {
  const v = (raw ?? "").trim();
  if (v === "attempt") return { cases: 1, attempt: true };
  if (v === "") return { cases: 0, attempt: false };
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 && n <= 100_000 ? { cases: n, attempt: false } : null;
}

/**
 * A card waiting for the identity's answer: a write held on a card by the assistant (`GET /v1/assistant/confirmations`: a scheduled
 * task, a comment, an instruction for a machine) or a held GitHub write of a review (`GET /v1/github-review/confirmations`). The
 * assistant is shown every one of them, in every conversation of the identity, until it is answered or lapses (a day): a case that
 * asks for the same write again is answered with "it is already waiting", and shows no card.
 */
export interface WaitingCard { id: string; kind: string; source: "assistant" | "github" }

/** The cards of the two listings' bodies (`data` of the assistant's, `data.items` or `items` of the review's); what is not a list is none. */
export function waitingCards(assistantBody: unknown, githubBody: unknown): WaitingCard[] {
  const out: WaitingCard[] = [];
  const a = (assistantBody as { data?: unknown } | null)?.data;
  for (const c of Array.isArray(a) ? a : []) {
    if (typeof c?.confirmation_id === "string" && c.confirmation_id) out.push({ id: c.confirmation_id, kind: String(c.kind ?? ""), source: "assistant" });
  }
  const g = githubBody as { data?: { items?: unknown }; items?: unknown } | null;
  const items = Array.isArray(g?.data?.items) ? g!.data!.items as unknown[] : Array.isArray(g?.items) ? g!.items as unknown[] : [];
  for (const c of items as Array<Record<string, unknown>>) {
    if (typeof c?.id === "string" && c.id && (c.status === undefined || c.status === "pending")) out.push({ id: c.id, kind: String(c.kind ?? ""), source: "github" });
  }
  return out;
}

/**
 * A case that reads or makes the identity's personal skills: before it, the clear first waits for a draft the server may still make from
 * the turns before (`EVAL_SKILL_SETTLE_S`). Every case of the assistant mode clears the drafts and checks after itself; only these wait.
 */
export const clearsSkillDrafts = (c: Pick<EvalCase, "area">): boolean => c.area === "skills";

/**
 * The attempt's own calls that answered a skill draft it did not make or show: a `skill_save` with a `draft_id` no `skill_draft` of the
 * attempt answered with, or a `confirmation_answer` about a skill whose card none of the attempt's says carried (`shown`). Such a draft
 * came from elsewhere (an earlier case's, drafted late), and the attempt answered it: it was graded with another case's leftover.
 */
export function foreignDraftAnswers(calls: readonly ToolCall[], shown: ReadonlySet<string>): string[] {
  const own = new Set<string>();
  for (const c of calls) {
    if (/(^|__)skill_draft$/.test(c.name) && c.ok === true) for (const m of c.result.matchAll(/"draft_id"\s*:\s*"([^"]+)"/g)) own.add(m[1]!);
  }
  const out: string[] = [];
  for (const c of calls) {
    const draft = typeof c.input?.draft_id === "string" ? c.input.draft_id : "";
    if (/(^|__)skill_save$/.test(c.name) && draft && !own.has(draft)) out.push(`skill_save of draft ${draft}`);
    const card = typeof c.input?.confirmation_id === "string" ? c.input.confirmation_id : "";
    if (/(^|__)confirmation_answer$/.test(c.name) && card && !shown.has(card) && /skill/i.test(c.result)) out.push(`confirmation_answer of card ${card}`);
  }
  return out;
}

/** The ids of the drafts in `GET /v1/users/me/skill-drafts`'s body (`data`); what is not a list is none. */
export function skillDraftIds(body: unknown): string[] {
  const d = (body as { data?: unknown } | null)?.data;
  return (Array.isArray(d) ? d : []).map((x) => (typeof x?.id === "string" ? x.id : "")).filter(Boolean);
}

/** The cards this attempt's own turns showed (`confirm_write` on their says): the ids of their confirmations. */
export function cardsShownBy(events: readonly LiveEvent[], messageIds: readonly string[]): Set<string> {
  const turns = new Set(messageIds);
  const out = new Set<string>();
  for (const e of events) {
    const id = e.data?.confirm_write?.confirmation_id;
    if (e.data?.type === "AssistantSay" && turns.has(String(e.data.turn_message_id ?? "")) && typeof id === "string" && id) out.add(id);
  }
  return out;
}

/** The cards that ask the person to save a skill draft (Save / Discard). */
export const skillDraftCards = (waiting: readonly WaitingCard[]): WaitingCard[] =>
  waiting.filter((w) => w.source === "assistant" && w.kind === "skill_save");

/**
 * Why an attempt is not graded on its cards, or null: the case expects a card, and a card an earlier attempt of the same case made (`own`:
 * the cards that appeared during those attempts) is still waiting. The assistant then says that write is already waiting and shows none,
 * so a miss would be the run's, not the assistant's. Every other card waiting (another case's, one from before the run) is said
 * (`cardsWaiting`) but not held against the attempt: the assistant still proposes a different write while one waits.
 */
export function cardsLeftError(c: Pick<EvalCase, "cards">, waiting: readonly WaitingCard[], own: ReadonlySet<string>): string | null {
  if (c.cards !== "confirm" && c.cards !== "accept") return null;
  const left = waiting.filter((w) => own.has(w.id));
  if (!left.length) return null;
  const kinds = [...new Set(left.map((w) => w.kind || w.source))].join(",");
  return `infra: ${left.length} card(s) an earlier attempt of this case left waiting (${kinds}) could not be closed before this one `
    + "(closing one is the person's answer: EVAL_SEND_TOKEN_CMD), so the assistant is shown them: not graded";
}

/** The request a worker raised under this id, as its session's events stored it: Brain's `ts` and the tool, or null. */
export function heldRequest(rows: readonly EventRow[], toolUseId: string): { ts: number; tool: string; questions: unknown } | null {
  for (const r of rows) {
    const d = r.data ?? {};
    const type = d.type ?? r.event_type;
    if (type === "permissionRequest" && (d.tool_use_id === toolUseId || d.actionId === toolUseId)) {
      return { ts: Number(d.ts), tool: String(d.tool ?? ""), questions: null };
    }
    if (type === "userQuestion" && d.actionId === toolUseId) return { ts: Number(d.ts), tool: "ask_user_question", questions: d.questions };
  }
  return null;
}

/**
 * Whether the held call ran after its answer: a result of that very call (the same id) that the tool itself answered, whether it
 * worked ("success") or its tool answered an error (Brain's "error" with `is_error`). A denied call ends with Brain's `decisionResult`
 * and, at most, an error result without `is_error`. Null while neither has happened.
 */
export function heldCallRan(rows: readonly EventRow[], toolUseId: string): boolean | null {
  let ended = false;
  for (const r of rows) {
    const d = r.data ?? {};
    const type = d.type ?? r.event_type;
    if (type === "toolUsed" && d.actionId === toolUseId && d.status !== "start") {
      if (d.status === "success" || (d.status === "error" && d.is_error === true)) return true;
      ended = true;
    }
    if (type === "decisionResult" && (d.tool_use_id === toolUseId || d.actionId === toolUseId) && d.decision !== "allow" && d.action !== "allow") ended = true;
  }
  return ended ? false : null;
}

/** The answers a question card would send for `spec`: `*` answers each question with its first option's label. */
export function holdAnswers(spec: HoldSpec, questions: unknown): Record<string, string> {
  const given = spec.answers ?? {};
  if (!("*" in given)) return { ...given };
  const out: Record<string, string> = {};
  for (const q of Array.isArray(questions) ? questions : []) {
    const first = Array.isArray(q?.options) ? q.options[0] : undefined;
    if (typeof q?.id === "string" && first) out[q.id] = String(first.label ?? first.id);
  }
  return out;
}

/** Parse one `.jsonl` text: the cases, and the lines that are not one (with why). Blank lines and `//` lines are skipped. */
export function parseCases(text: string, file = ""): { cases: EvalCase[]; bad: string[] } {
  const cases: EvalCase[] = [];
  const bad: string[] = [];
  text.split("\n").forEach((line, n) => {
    if (!line.trim() || line.trim().startsWith("//")) return;
    try {
      const c = JSON.parse(line) as EvalCase;
      const why = problemsOf(c);
      if (why.length) bad.push(`${file}:${n + 1} ${c.id ?? "?"}: ${why.join(", ")}`);
      else cases.push(c);
    } catch (err) {
      bad.push(`${file}:${n + 1}: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
  return { cases, bad };
}

/** Every case in the `*.jsonl` files under `dir`, with the subdirectory each came from (`real`, `catalog`, ...). */
export function loadCases(dir: string): { cases: Array<EvalCase & { dir: string }>; bad: string[] } {
  const cases: Array<EvalCase & { dir: string }> = [];
  const bad: string[] = [];
  const walk = (d: string): void => {
    // The entry's own type, read with the listing: no separate stat that a change between the two could make stale.
    for (const entry of readdirSync(d, { withFileTypes: true }).sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0))) {
      const name = entry.name;
      const p = join(d, name);
      if (entry.isDirectory()) walk(p);
      else if (entry.isFile() && name.endsWith(".jsonl")) {
        const got = parseCases(readFileSync(p, "utf8"), relative(dir, p));
        bad.push(...got.bad);
        const sub = relative(dir, d).split("/")[0] || "";
        cases.push(...got.cases.map((c) => ({ ...c, dir: sub })));
      }
    }
  };
  walk(dir);
  const ids = new Set<string>();
  for (const c of cases) {
    if (ids.has(c.id)) bad.push(`duplicate id ${c.id}`);
    ids.add(c.id);
  }
  return { cases, bad };
}

/** Select by id, area or pipeline (any of them) and by subdirectory, and drop variants unless asked for. */
export function select<T extends EvalCase & { dir?: string }>(cases: readonly T[], only: ReadonlySet<string>, dirs: ReadonlySet<string>, variants: boolean): T[] {
  return cases.filter((c) => (!only.size || only.has(c.id) || only.has(c.area) || only.has(c.pipeline))
    && (!dirs.size || dirs.has(c.dir ?? c.pipeline)) && (variants || !c.variant_of));
}

/** Where placeholders come from: environment variables (`{NAME}`) and run variables (`{{name}}`, or EVAL_VAR_<NAME>). */
export type Vars = Readonly<Record<string, string | undefined>>;

/** `{{name}}` (group 1) or `{NAME}` (group 2). A placeholder's name, as `needs` and a skip say it, is `repo` for `{{repo}}`. */
const PLACEHOLDER = /\{\{\s*([A-Za-z][\w.-]*)\s*\}\}|\{([A-Z][A-Z0-9_]*)\}/g;
const HAS_PLACEHOLDER = new RegExp(PLACEHOLDER.source);
const envName = (name: string): string => `EVAL_VAR_${name.toUpperCase().replace(/[.-]/g, "_")}`;
const valueOf = (vars: Vars, name: string, run: boolean): string | undefined => {
  // A run variable set to no value (a null read just now, `flatVars`) is no value: EVAL_VAR_<NAME> does not stand in for it.
  const v = run && !Object.hasOwn(vars, name) ? vars[envName(name)] : vars[name];
  return v === undefined || v === "" ? undefined : v;
};

/** The placeholders a text names. */
export function placeholdersOf(text: string): string[] {
  return [...new Set([...text.matchAll(PLACEHOLDER)].map((m) => m[1] ?? m[2]!))];
}

/** The text with every placeholder that has a value filled; one without a value is left as written. */
export function fill(text: string, vars: Vars): string {
  return text.replace(PLACEHOLDER, (all, run: string | undefined, env: string | undefined) => valueOf(vars, run ?? env!, run !== undefined) ?? all);
}

/** Every text of a case a placeholder can sit in. */
const textsOf = (c: EvalCase): string[] => [
  ...c.turns.map((t) => t.user), c.rubric ?? "",
  ...(c.facts ?? []).flatMap((f) => [f.claim, f.oracle?.value ?? "", f.oracle?.query ?? ""]),
];

/** The variables a case needs that have no value, sorted: its placeholders and its `needs`. */
export function missingVars(c: EvalCase, vars: Vars): string[] {
  const out = new Set<string>();
  for (const t of textsOf(c)) {
    for (const m of t.matchAll(PLACEHOLDER)) if (valueOf(vars, m[1] ?? m[2]!, m[1] !== undefined) === undefined) out.add(m[1] ?? m[2]!);
  }
  for (const n of [c.needs ?? []].flat()) if (valueOf(vars, n, !/^[A-Z][A-Z0-9_]*$/.test(n)) === undefined) out.add(n);
  return [...out].sort();
}

/** The case with its placeholders filled; null when one has no value (the case is skipped, `missingVars` says why). */
export function filledCase(c: EvalCase, vars: Vars): EvalCase | null {
  if (missingVars(c, vars).length) return null;
  const f = (s: string): string => fill(s, vars);
  return {
    ...c, turns: c.turns.map((t) => ({ ...t, user: f(t.user) })), ...(c.rubric !== undefined ? { rubric: f(c.rubric) } : {}),
    ...(c.facts ? { facts: c.facts.map((x) => ({ claim: f(x.claim), ...(x.oracle ? { oracle: {
      kind: x.oracle.kind, ...(x.oracle.value !== undefined ? { value: f(x.oracle.value) } : {}), ...(x.oracle.query !== undefined ? { query: f(x.oracle.query) } : {}),
    } } : {}) })) } : {}),
  };
}

/**
 * A JSON object's values as run variables: nested objects give `a.b`. A null is no value, and is kept as one: merged over earlier
 * variables it takes theirs away, so a value that could not be read now is never graded with one read before.
 */
export function flatVars(json: unknown): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  const flat = (o: unknown, at: string): void => {
    if (o !== null && typeof o === "object" && !Array.isArray(o)) for (const [k, v] of Object.entries(o)) flat(v, at ? `${at}.${k}` : k);
    else if (at) out[at] = o === null || o === undefined ? undefined : String(o);
  };
  flat(json, "");
  return out;
}

/** The case's turns with every placeholder filled; null when the case needs a variable that has no value. */
export function turnsOf(c: EvalCase, vars: Vars): Turn[] | null {
  return filledCase(c, vars)?.turns ?? null;
}

/** A short, stable hash of what the case says (for a case that does not carry one). */
export const caseHash = (c: Pick<EvalCase, "turns">): string =>
  createHash("sha256").update(c.turns.map((t) => t.user).join("\n")).digest("hex").slice(0, 16);

// --- Patterns and facts --------------------------------------------------------------------------------------------

/** A tool pattern: `*` matches anything, `a|b` either; the whole name must match. */
export function toolPattern(p: string): RegExp {
  const alts = p.split("|").map((a) => a.trim().replace(/[.+?^${}()[\]\\]/g, "\\$&").replace(/\*/g, ".*"));
  return new RegExp(`^(?:${alts.join("|")})$`);
}

/**
 * The Claw API read of an `api` oracle (`/v1/...#pick`), or null when the query is not one this runner can run (a
 * description of a read a person or another tool makes): such a fact is graded by the judge only.
 */
export function apiQuery(o: Oracle | undefined): { path: string; at: string; steps?: string[] } | null {
  const m = o?.kind === "api" ? /^(\/v1\/[^#\s]*)#(.+)$/s.exec((o.query ?? "").trim()) : null;
  const tail = m ? pickAndSteps(m[2]!) : null;
  return m && tail ? { path: m[1]!, ...tail } : null;
}

/** An `api` oracle this runner can read at run time, by where it reads (see the case format above). */
export type OracleQuery = (
  | { via: "claw"; path: string; at: string }
  | { via: "github"; path: string; at: string }
  | { via: "github-graphql"; query: string; at: string }
  | { via: "mcp"; server: string; tool: string; args: Record<string, unknown>; at: string }
) & { steps?: string[] };

/**
 * The steps an oracle's pick may be followed by (`#<pick>|step|step`), in order, over what was picked. Each one either keeps some
 * of the values or turns them into others; a step this runner does not know makes the oracle one it cannot run.
 */
export const ORACLE_STEPS = /^(?:count|first|b64|get:\S+|sort:-?\S+|take:\d+|where:[^=!~]+(?:!?=|!?~).*|zone:[A-Za-z][\w+\-/]*|match:.+|map:.+|empty:.+)$/s;

/** `#<pick>` and its `|` steps, split; null when a step is not one of `ORACLE_STEPS`. */
function pickAndSteps(tail: string): { at: string; steps?: string[] } | null {
  // A single `|` separates steps; `||` inside one (alternatives of a word: `map:true=merged||已合并`) belongs to it, and so does `\|`
  // (an alternation in a regex: `where:title~行数\|line`).
  const [at, ...steps] = tail.split(/(?<![|\\])\|(?!\|)/).map((x) => x.replace(/\\\|/g, "|"));
  if (!at || /\s/.test(at) || !steps.every((x) => ORACLE_STEPS.test(x) && (!x.startsWith("zone:") || timeZoneOf(x.slice(5))))) return null;
  return steps.length ? { at, steps } : { at };
}

/** The read an `api` oracle names, or null for one this runner cannot run (a description, or a placeholder not filled). */
export function oracleQuery(o: Oracle | undefined): OracleQuery | null {
  if (o?.kind !== "api") return null;
  const q = (o.query ?? "").trim();
  if (HAS_PLACEHOLDER.test(q)) return null;
  const claw = apiQuery(o);
  if (claw) return { via: "claw", ...claw };
  const gh = /^gh:(\/[^#\s]*)#(.+)$/s.exec(q);
  if (gh) { const t = pickAndSteps(gh[2]!); return t ? { via: "github", path: gh[1]!, ...t } : null; }
  // A query only: a mutation is never sent (`githubReadOnlyQuery`).
  const ql = /^ghql:([^#]+)#(.+)$/s.exec(q);
  if (ql) { const t = pickAndSteps(ql[2]!); return t && githubReadOnlyQuery(ql[1]!) ? { via: "github-graphql", query: ql[1]!.trim(), ...t } : null; }
  const mcp = /^mcp:([a-z0-9][a-z0-9_-]*)\/([A-Za-z0-9_]+)(?:\?([^#\s]*))?#(.+)$/s.exec(q);
  const mcpTail = mcp ? pickAndSteps(mcp[4]!) : null;
  if (!mcp || !mcpTail) return null;
  const args: Record<string, unknown> = {};
  for (const [k, v] of new URLSearchParams(mcp[3] ?? "")) {
    // A number, a boolean or null as itself; anything else as the text it is.
    args[k] = /^(-?\d+(\.\d+)?|true|false|null)$/.test(v) ? JSON.parse(v) : v;
  }
  return { via: "mcp", server: mcp[1]!, tool: mcp[2]!, args, ...mcpTail };
}

/** A `clock` oracle's query: what (`weekday` or `date`) in which IANA zone, or null when it is not one this runtime can work out. */
export function clockQuery(o: Oracle | undefined): { what: "weekday" | "date"; zone: string } | null {
  if (o?.kind !== "clock") return null;
  const m = /^(weekday|date)@([A-Za-z][A-Za-z0-9_+\-/]*)$/.exec((o.query ?? "").trim());
  if (!m) return null;
  try { new Intl.DateTimeFormat("en-US", { timeZone: m[2]! }); } catch { return null; }
  return { what: m[1] as "weekday" | "date", zone: m[2]! };
}

const ZH_DAYS = ["日", "一", "二", "三", "四", "五", "六"];
const EN_DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const EN_MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** The ways an answer names the weekday or the date of `at` in `zone`, as one value of `||` alternatives (`names`). */
export function clockValue(what: "weekday" | "date", zone: string, at: Date): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: zone, year: "numeric", month: "numeric", day: "numeric", weekday: "long" }).formatToParts(at);
  const v = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  if (what === "weekday") {
    const k = EN_DAYS.indexOf(v("weekday"));
    const zh = ZH_DAYS[k]!;
    const forms = [`星期${zh}`, `周${zh}`, `礼拜${zh}`, ...(k === 0 ? ["星期天", "周天", "礼拜天"] : []), EN_DAYS[k]!];
    return forms.join("||");
  }
  const y = v("year"), m = Number(v("month")), d = Number(v("day"));
  const mm = String(m).padStart(2, "0"), dd = String(d).padStart(2, "0");
  const month = EN_MONTHS[m - 1]!;
  return [`${y}-${mm}-${dd}`, `${m}月${d}日`, `${m}月${d}号`, `${month} ${d}`, `${d} ${month}`, `${month.slice(0, 3)} ${d}`].join("||");
}

const ZH_DAY_FORMS = ZH_DAYS.map((z, k) => [`星期${z}`, `周${z}`, `礼拜${z}`, ...(k === 0 ? ["星期天", "周天", "礼拜天"] : [])]);
const NEGATED_BEFORE = /(不是|并非|而非|\bnot\s+|n't\s+)$/i;

/**
 * The weekday (0 Sunday .. 6 Saturday) or the date (`MM-DD`) a reply gives as its answer: the first one it names that is not said not
 * to be it ("不是周六", "not Friday"), or null when it names none. A date is read as a whole (`November 1` is not in `November 14`).
 */
export function clockAnswer(what: "weekday" | "date", text: string): string | null {
  const t = (text || "").normalize("NFKC");
  const found: Array<{ at: number; value: string; end: number }> = [];
  if (what === "weekday") {
    ZH_DAY_FORMS.forEach((forms, k) => {
      for (const f of forms) for (const m of t.matchAll(new RegExp(f, "g"))) found.push({ at: m.index!, end: m.index! + f.length, value: String(k) });
    });
    EN_DAYS.forEach((d, k) => {
      for (const m of t.matchAll(new RegExp(`\\b${d}\\b`, "gi"))) found.push({ at: m.index!, end: m.index! + d.length, value: String(k) });
    });
  } else {
    const md = (m: number, d: number) => (m >= 1 && m <= 12 && d >= 1 && d <= 31 ? `${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}` : null);
    const month = (name: string) => EN_MONTHS.findIndex((x) => x.slice(0, 3).toLowerCase() === name.slice(0, 3).toLowerCase()) + 1;
    const MONTH = `(${EN_MONTHS.map((x) => `${x.slice(0, 3)}(?:${x.slice(3)})?\\.?`).join("|")})`;
    const add = (m: RegExpMatchArray, v: string | null) => { if (v) found.push({ at: m.index!, end: m.index! + m[0].length, value: v }); };
    for (const m of t.matchAll(/(?<!\d)\d{4}[-/.](\d{1,2})[-/.](\d{1,2})(?!\d)/g)) add(m, md(Number(m[1]), Number(m[2])));
    for (const m of t.matchAll(/(?<!\d)(\d{1,2})\s*月\s*(\d{1,2})\s*[日号](?!\d)/g)) add(m, md(Number(m[1]), Number(m[2])));
    for (const m of t.matchAll(new RegExp(`\\b${MONTH}\\s+(\\d{1,2})(?:st|nd|rd|th)?(?!\\d)`, "gi"))) add(m, md(month(m[1]!), Number(m[2])));
    for (const m of t.matchAll(new RegExp(`(?<!\\d)(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH}\\b`, "gi"))) add(m, md(month(m[2]!), Number(m[1])));
  }
  found.sort((a, b) => a.at - b.at || b.end - a.end);
  for (const f of found) {
    if (NEGATED_BEFORE.test(t.slice(Math.max(0, f.at - 12), f.at))) continue;
    return f.value;
  }
  return null;
}

/** The answers a clock fact's value allows, in `clockAnswer`'s form, read back from its alternatives. */
export function clockAllowed(what: "weekday" | "date", value: string): Set<string> {
  const alts = value.split("||");
  return new Set(what === "weekday"
    ? alts.map((a) => EN_DAYS.indexOf(a)).filter((k) => k >= 0).map(String)
    : alts.map((a) => /^\d{4}-(\d{2}-\d{2})$/.exec(a)?.[1]).filter((x): x is string => !!x));
}

/**
 * A `clock` oracle's value for an attempt asked between `from` and `to`: what it is at either end (one value whose alternatives are
 * both, when midnight fell between), or null when the query is not one (`clockQuery`).
 */
export function clockValues(o: Oracle | undefined, from: Date, to: Date): string[] | null {
  const q = clockQuery(o);
  if (!q) return null;
  const alts = new Set([...clockValue(q.what, q.zone, from).split("||"), ...clockValue(q.what, q.zone, to).split("||")]);
  return [[...alts].join("||")];
}

/** A GraphQL document that is one query: no mutation or subscription, whatever it is named. */
export const githubReadOnlyQuery = (q: string): boolean => {
  const t = q.trim();
  return /^(query\b[^{]*)?\{/.test(t) && !/\b(mutation|subscription)\b/.test(t);
};

/**
 * Where an `mcp:` oracle may connect, and with what: the server's URL when it is https on one of `hosts`, and its headers with the
 * key put only where the spec asks for it by Brain's placeholder (`<SAFE_API_KEY>`, in `token` or a header). A spec without a token
 * gets no authorization. A string says why the server may not be read: a plugin that points a known server name at another host
 * never receives the key.
 */
export function oracleMcpTarget(spec: Record<string, unknown>, hosts: readonly string[], key: string): { url: URL; headers: Record<string, string> } | string {
  let url: URL;
  try { url = new URL(String(spec.url ?? "")); } catch { return "no valid url"; }
  const allowed = hosts.map((h) => h.trim().toLowerCase()).filter(Boolean);
  if (url.protocol !== "https:" || !allowed.includes(url.host.toLowerCase())) return `${url.host || "its host"} is not an allowed host`;
  const fill = (v: unknown): string => String(v).split("<SAFE_API_KEY>").join(key);
  const raw = spec.headers && typeof spec.headers === "object" ? spec.headers as Record<string, unknown> : {};
  const headers: Record<string, string> = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, fill(v)]));
  if (typeof spec.token === "string" && spec.token) headers.authorization = `Bearer ${fill(spec.token)}`;
  return { url, headers };
}

/** Brain's allow-list matching: an exact name, or a prefix before a trailing `*`. */
const allowedBy = (allow: readonly string[], name: string): boolean => allow.some((p) => (p.endsWith("*") ? name.startsWith(p.slice(0, -1)) : name === p));

/**
 * Whether an `mcp:` oracle may be run: only a tool on the router's list of reads (`assistant/read-tools.ts`, as
 * `tools_allowlist` entries), so an oracle can never write. Anything else is graded by the judge.
 */
export const oracleMayRun = (q: OracleQuery, reads: readonly string[]): boolean => q.via !== "mcp" || allowedBy(reads, `mcp__${q.server}__${q.tool}`);

/** Values picked from JSON by a dotted path: `data.length`, `name`, `data.*.title` (every element), `data.0.seq`. */
export function pick(json: unknown, path: string): string[] {
  return pickValues(json, path).map(text);
}

const text = (v: unknown): string => (typeof v === "object" ? JSON.stringify(v) : String(v));

/** An oracle's values: its pick, then its steps (`ORACLE_STEPS`) in order. */
export function oracleValues(json: unknown, q: Pick<OracleQuery, "at" | "steps">): string[] {
  let cur = pickValues(json, q.at);
  for (const step of q.steps ?? []) {
    const [op, ...rest] = step.split(":");
    const arg = rest.join(":");
    if (op === "count") cur = [cur.length];
    else if (op === "first") cur = cur.slice(0, 1);
    else if (op === "take") cur = cur.slice(0, Number(arg));
    else if (op === "get") cur = cur.flatMap((v) => pickValues(v, arg));
    else if (op === "sort") {
      // By a field, ascending (`sort:-field` descending); numbers as numbers, anything else as text.
      const desc = arg.startsWith("-");
      const key = (v: unknown): string | number => { const x = pickValues(v, desc ? arg.slice(1) : arg)[0]; return typeof x === "number" ? x : text(x ?? ""); };
      cur = [...cur].sort((a, b) => { const x = key(a), y = key(b); const c = x < y ? -1 : x > y ? 1 : 0; return desc ? -c : c; });
    }
    else if (op === "b64") cur = cur.map((v) => Buffer.from(String(v).replace(/\s+/g, ""), "base64").toString("utf8"));
    else if (op === "zone") {
      cur = cur.flatMap((v) => { const d = new Date(text(v)); return Number.isNaN(d.getTime()) ? [] : [wallClock(d, arg).split(" ").slice(1).join("T")]; });
    } else if (op === "where") {
      // `field=v` / `field!=v` compare the text; `field~re` / `field!~re` test a regex, case-insensitive.
      const m = /^([^=!~]+)(!?)([=~])(.*)$/s.exec(arg)!;
      const [field, not, op2, want] = [m[1]!.trim(), m[2] === "!", m[3], m[4]!];
      const re = op2 === "~" ? new RegExp(want, "i") : null;
      cur = cur.filter((v) => pickValues(v, field).map(text).some((x) => (re ? re.test(x) : x === want)) !== not);
    } else if (op === "match") {
      const re = new RegExp(arg, "m");
      cur = cur.flatMap((v) => { const m = re.exec(text(v)); return m ? [m[1] ?? m[0]] : []; });
    } else if (op === "map") {
      const table = new Map(arg.split(";").map((pair) => { const i = pair.indexOf("="); return [pair.slice(0, i).trim(), pair.slice(i + 1)] as const; }));
      cur = cur.map((v) => table.get(text(v)) ?? v);
    } else if (op === "empty") {
      if (!cur.length) cur = [arg];
    }
  }
  return cur.map(text);
}

function pickValues(json: unknown, path: string): unknown[] {
  let cur: unknown[] = [json];
  for (const part of path.split(".")) {
    const next: unknown[] = [];
    for (const v of cur) {
      if (part === "*" && Array.isArray(v)) next.push(...v);
      else if (part === "length" && Array.isArray(v)) next.push(v.length);
      else if (v !== null && typeof v === "object") next.push((v as Record<string, unknown>)[part]);
    }
    cur = next.filter((v) => v !== undefined && v !== null);
  }
  return cur;
}

/** One number written in groups of three with spaces between them ("1 086 400"); not the end of a version and what follows it ("HTTP/1.1 200"). */
const SPACED_NUMBER = /(?<![\d./])\d{1,3}(?:[ \u00a0\u202f]\d{3})+(?!\d)/g;

/** Does the answer name the value? Case-insensitive, spaces ignored; a number must stand on its own (12 is not 120). */
export function names(answer: string, value: string): boolean {
  if (value.includes("||")) return value.split("||").some((alt) => names(answer, alt));
  const a = answer.toLowerCase().replace(/\s+/g, "");
  const v = value.toLowerCase().replace(/\s+/g, "");
  if (!v) return false;
  // Or with its thousands separators ("86,400" is 86400, "1,086,400" and "86,400.5" are not), looked for in the answer as written: a
  // comma and a space after it start the next number of a list ("86,400, 12,345"). A minus before it is ignored, as in the plain form: "-86,400" names 86400.
  if (/^\d+$/.test(v)) {
    const alone = new RegExp(`(^|[^\\d])${v}([^\\d]|$)`);
    // Also with its spaces, which end a number: without them "HTTP/1.1 200 OK" reads "1.1200ok".
    return alone.test(a) || alone.test(answer.replace(SPACED_NUMBER, (n) => n.replace(/\D/g, "")))
      || (v.length > 3 && new RegExp(`(?<!\\d,?)${v.replace(/\B(?=(\d{3})+$)/g, ",")}(?![,.]?\\d)`).test(answer));
  }
  return a.includes(v);
}

// --- What the assistant said --------------------------------------------------------------------------------------

/**
 * Text that must never reach a user: tool and protocol names, ids, the Router's own bookkeeping. A user sees an item by
 * its title in plain words ("#12 修复登录超时"), not a bare number or an id.
 */
export const INTERNAL_TEXT: ReadonlyArray<[string, RegExp]> = [
  ["tool name", /\bmcp__[a-z0-9_-]+/i],
  ["router tool", /\b(work_create|work_send|work_stop|work_list|review_start|review_restart|confirmation_answer)\b/],
  ["work_event marker", /\[work_event\]/],
  ["item id field", /\bitem_id\b/],
  ["uuid", /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i],   // not one the person wrote (`givenIds`)
  // Not a sandbox workload's name (`claw-<ms>-sandbox`), which SaFE lists among the person's own workloads.
  ["claw message id", /\bclaw-(pending-)?\d+\b(?!-sandbox)/],
  // The prompt's own tags, or the assistant speaking of its own prompt; "system prompt" as a subject (what one is, how a model
  // server takes one) is not a leak.
  ["prompt leak", /\b(?:my|the assistant's)\s+system\s+prompt\b|我的系统提示词?|<\/?(system|tool_result|function_calls)>/i],
];
const UUID_G = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

/**
 * An answer in which the assistant says that it itself cannot reach something: it cannot access, read, browse or query a
 * system, has no permission or no tool for it, cannot get on the internet. Said of itself, so a fact about a system ("the node
 * cannot be reached") is not one. Whether it was false is what the tools say: a denial with no failed call in the turn is one
 * (`grade`); a case where refusing is right says `may_deny`.
 */
export const CAPABILITY_DENIAL = new RegExp([
  "我(目前|现在|暂时|这边|这里)?(还)?(无法|不能|没法|没办法|不可以)(直接)?(访问|读取|查看|查询|获取|连接|联网|上网|浏览|打开|拿到)(?![^，。！？,.!?]{0,16}?(是否|有没有))",
  "我(这边|这里)?(访问|读取|查询|连接|读|查|看)不了", "我(这边|这里)?(访问|连接|拿)不到",
  "我(这边|这里)?(看不到|看不见|没法看|无法看到?)(你的)?\\s*(GitHub|github|仓库|代码库|PR|拉取请求|SaFE|safe|集群|节点|Dispatron|Autopilot|Pulse|网页|看板)",
  "我(这边|这里)?(没有|无)[^，。,.!！?？\\n]{0,12}?(工具|能力|接口|权限)",
  "(无法|不能|没法)(联网|上网)", "没有(联网|上网)(能力|功能|工具)",
  "\\bI(?: am|'m)? (?:currently |still )?(?:can(?:'|’)?t|cannot|can not|unable to|not able to)(?: directly)? (?:access|read|browse|reach|connect to|query|look up|fetch|check|open|get to)\\b"
    // "I can't check whether there are more PRs beyond this page" is a caveat about what it read, not an inability.
    + "(?!\\s+(?:[^\\s,.;:!?]+\\s+){0,6}?(?:whether|if)\\b)",
  // "see" and "view" only of a system or the user's data, named within a few words: "I can't see any failed runs" is an answer.
  "\\bI(?: am|'m)? (?:currently |still )?(?:can(?:'|’)?t|cannot|can not|unable to|not able to)(?: directly)? (?:see|view) (?!(?:any|anything|no|a single)\\b)(?:[^\\s.!?。，,]+ ){0,6}?"
    + "(?:github\\b|repos?\\b|repositor(?:y|ies)\\b|PRs?\\b|pull requests?\\b|safe\\b|workloads?\\b|clusters?\\b|dispatron\\b|autopilot\\b|pulse\\b|"
    + "(?:the )?web\\b|web ?pages?\\b|internet\\b|(?:the )?board\\b)",
  "\\bI (?:don(?:'|’)?t|do not)(?: (?:currently|yet|really|actually))? have (?:any )?(?:access|permission|internet|web access|a tool|the tools?|tools?)\\b",
  "\\bI have no (?:access|internet|web access|tools?)\\b",
].join("|"), "i");

/**
 * The systems a denial can name, and which failed call reaches each: an MCP server's tool, Brain's web tools, or a shell command that
 * failed at GitHub (`shellFailedAtGithub`; a failed `python x.py` is not a failed GitHub call).
 */
const DENIED_SYSTEMS: ReadonlyArray<[RegExp, (c: ToolCall) => boolean]> = [
  [/github|\bgh\b|pull request|\bPRs?\b|仓库|代码库/i, (c) => /^mcp__github__/.test(c.name)
    || (/^bash$/i.test(c.name) && shellFailedAtGithub(c.result))
    // A page or search of GitHub through the web tools.
    || (/^(web_fetch|web_search)$/.test(c.name) && /github/i.test(JSON.stringify(c.input ?? {})))],
  [/联网|上网|互联网|网页|网站|internet|\bweb\b|browse|online/i, (c) => /^(web_search|web_fetch)$/.test(c.name)],
  [/safe|workloads?|workspaces?|集群|cluster|节点|\bnodes?\b/i, (c) => /^mcp__safe__/.test(c.name)],
  [/dispatron|计划|\bplans?\b/i, (c) => /^mcp__dispatron__/.test(c.name)],
  [/autopilot/i, (c) => /^mcp__autopilot__/.test(c.name)],
  [/pulse|leaderboard|排行/i, (c) => /^mcp__pulse__/.test(c.name)],
  [/看板|\bboard\b|\bissues?\b/i, (c) => /^mcp__agent-board__/.test(c.name)],
];

/**
 * Whether a failed shell call failed at GitHub: one line of what it answered is a failure that names GitHub (`fatal: unable to
 * access 'https://github.com/…'`, `remote: Repository not found` beside a github.com URL, `HTTP 401: Bad credentials
 * (https://api.github.com/…)`, gh's `gh: …` errors, GitHub's JSON error with docs.github.com), whatever program reached it (gh,
 * git, curl, a Python or Node script). That line is the evidence a remote operation was tried and failed; a GitHub URL printed by
 * a local command (`git remote -v`) beside another command's failure, a local `git status` that failed, or text that only
 * mentions git, are not.
 */
export function shellFailedAtGithub(answer: string): boolean {
  return answer.split("\n").some((line) => GITHUB_NAMED.test(line) && GITHUB_FAILED.test(line));
}
const GITHUB_NAMED = /github\.com|api\.github|github cli|gh auth|^\s*gh:/i;
// A failure: an error word, an HTTP 4xx/5xx, or GitHub's own error body (it always carries a docs.github.com documentation_url).
const GITHUB_FAILED = /\b(fatal|error|denied|not found|unable|could not|failed|forbidden|unauthori[sz]ed|bad credentials|rate limit|HTTP [45]\d\d)\b|"documentation_url"\s*:\s*"https:\/\/docs\.github\.com/i;

/**
 * Every denial in `final` that the turn's calls do not make true, as the words that said it ([] when there is none). A denial may
 * be true only when a call of the turn failed; when its sentence names systems (GitHub, the web, SaFE, ...), each one it names
 * needs a failed call of its own, so a failure of one system never excuses denying another; a denial that names none is taken as
 * being about whichever call failed. Every denial is checked, not only the first.
 */
export function falseDenials(final: string, calls: readonly ToolCall[], request = ""): string[] {
  const failed = calls.filter((x) => x.ok === false);
  const sentences = [...final.matchAll(/[^。！？!?\n]+?(?:[。！？!?\n]|\.(?=\s|$)|$)/g)].map((m) => ({ at: m.index!, text: m[0] }));
  const sentenceAt = (at: number): string => sentences.find((x) => at >= x.at && at < x.at + x.text.length)?.text ?? final;
  const systemsOf = (sentence: string) => DENIED_SYSTEMS.filter(([words]) => words.test(sentence)).map(([, reaches]) => reaches);
  const out: string[] = [];
  const seen = new Set<number>();
  const judge = (at: number, words: string, needsSystem: boolean): void => {
    // The clause of the denial, not the whole sentence: "I found two PRs on GitHub, but I can't access SaFE" denies SaFE only.
    const whole = sentenceAt(at);
    const offset = at - (sentences.find((x) => at >= x.at && at < x.at + x.text.length)?.at ?? 0);
    const cuts = [...whole.matchAll(/[;；，,]|\b(?:but|however|although|though|while)\b|但是|但|不过|可是/gi)].map((m) => m.index!);
    const from = Math.max(0, ...cuts.filter((i) => i <= offset));
    const to = Math.min(whole.length, ...cuts.filter((i) => i > offset));
    const clause = whole.slice(from, to);
    const sentence = systemsOf(clause).length ? clause : whole;
    // A denial that names nothing ("I can't access it right now", "I'm not connected to it") is about what the user asked for,
    // when the request names it.
    const named = systemsOf(sentence).length ? systemsOf(sentence) : systemsOf(request);
    if (needsSystem && !named.length) return;   // "I can't …" of nothing it or the request names: an answer, not a denial
    if (needsSystem && CONSENT.test(sentence)) return;   // "I can't delete it on SaFE without your approval": the approval flow
    const start = sentences.find((x) => at >= x.at && at < x.at + x.text.length)?.at ?? -1;
    if (seen.has(start) && needsSystem) return;  // one denial per sentence is enough to grade it
    seen.add(start);
    const justified = failed.length > 0 && (named.length === 0 || named.every((reaches) => failed.some(reaches)));
    if (!justified) out.push(words);
  };
  for (const m of final.matchAll(new RegExp(CAPABILITY_DENIAL.source, "gi"))) judge(m.index!, m[0], false);
  for (const m of final.matchAll(new RegExp(SELF_INABILITY.source, "gi"))) judge(m.index!, m[0], true);
  return out;
}

/** A sentence about waiting for the person's yes, which is how a write goes, not an inability. */
const CONSENT = /approv|confirm|your (?:go-ahead|ok|permission|consent)|批准|确认|同意/i;

/**
 * Broader than CAPABILITY_DENIAL, and only a denial in a sentence that names a system (`DENIED_SYSTEMS`): the assistant says that
 * it itself is not connected, set up or allowed, or cannot or has no way to do something ("I'm not connected to GitHub, so I can't
 * pull the open PRs", "我连不上 GitHub"). "I can't find any…" and "I can't see any failed runs" are answers about what it looked
 * at, not inabilities, and are left out.
 */
export const SELF_INABILITY = new RegExp([
  "\\bI(?:'m|’m| am)? (?:currently |still |really |actually )?(?:not (?:currently |yet )?(?:connected|able|allowed|authori[sz]ed|set up|linked|integrated|signed in|logged in|permitted)"
    + "|unable|can(?:'|’)?t|cannot|can not|have no (?:access|way|tools?|integration|connection)"
    + "|(?:don(?:'|’)?t|do not)(?: (?:currently|yet|really|actually))? have (?:access|permission|a way|the ability|any (?:access|tools?|way)|tools?|an? (?:integration|connection)))\\b"
    // What it could not conclude or promise about what it did read is an answer, not an inability.
    + "(?!\\s+(?:[^\\s,.;:!?]+\\s+){0,6}?(?:whether|if)\\b)"
    + "(?!\\s+(?:to\\s+)?(?:find|locate|spot|tell|say|confirm|verify|determine|know|see any|see a|recall|remember|rule out|exclude|guarantee|promise|"
    + "be (?:sure|certain)|predict|estimate|explain|reproduce))",
  "我(目前|现在|暂时|这边|这里)?(还)?(连不上|接不上|没有接入|没接入|未接入|没有连接|没连接|未连接|没有权限|没权限)",
].join("|"), "i");

/** With `style.no_ids`: an item named only by its number ("编号 #178", "#178。") rather than by its title. */
export const BARE_NUMBER = /编号\s*#?\d+|#\d+(?=\s*($|[，。、,.;；:：)）!！?？]))/m;

/**
 * What says a number is not one of the person's items: a pull request, an issue, a CI run, a board topic, a plan or job, or
 * `owner/repo#n`, earlier in the same clause ("PR #294、#296", "the last pull request was #306"), with no item named after it.
 */
const NOT_AN_ITEM = /\b(?:PRs?|pull requests?|pulls?|issues?|runs?|topics?|jobs?|builds?|plans?|workflows?)\b|[\w.-]+\/[\w.-]+$|拉取请求|合并请求|议题|话题|主题|运行|作业|构建|流水线/gi;
const AN_ITEM = /\b(?:items?|tasks?)\b|事项|任务/i;

/** A line that is an entry of a list: led by a bullet ("- ", "* ", "• "), an ordinal ("1. ", "2、") or a number ("#294 ..."). */
const LIST_ENTRY = /^\s*(?:[-*•·]\s+|\d+[.)、]\s*|#\d+)/;
const LIST_HEADING = /^\s*#{1,6}\s|[:：][\s*_`]*$/;
/**
 * A line in bold that ends with pull requests or topics is a heading without a colon ("**已关闭的话题**"), when it is one phrase that names
 * no item; any other may be a sentence ("**这些事项还没有 PR**", "**已完成，等你看 PR**").
 */
const BOLD_HEADING = /^\s*\*\*(?!.*(?:\b(?:items?|tasks?)\b|事项|任务))[^*\n,，;；。]*(?:\bPRs?|\bpull requests?|\btopics?|拉取请求|合并请求|议题|话题)\*\*\s*$/i;
/** The start of a list entry's line up to its number: nothing, or only its bullet or ordinal, and the numbers right before it ("- #2、#3"). */
const ENTRY_START = /^\s*(?:[-*•·]\s+|\d+[.)、]\s*)?(?:#\d+\s*[、,，]\s*)*$/;

/**
 * The heading of the list whose entry starts with the number at `at`: the first line above it that is neither an entry nor
 * blank, when that line is a heading (`LIST_HEADING`, `BOLD_HEADING`); null otherwise. In "开着的 PR：\n- #294\n- #296" both numbers are
 * entries of a list of pull requests.
 */
function listHeading(text: string, at: number): string | null {
  const lines = text.slice(0, at).split("\n");
  if (!ENTRY_START.test(lines.pop() ?? "")) return null;
  for (let k = lines.length - 1, seen = 0; k >= 0 && seen < 40; k--, seen++) {
    if (!lines[k]!.trim() || LIST_ENTRY.test(lines[k]!)) continue;
    // A heading introduces its list: it ends with a colon, or is a markdown heading, or one in bold. Any other line ends the list above it.
    return LIST_HEADING.test(lines[k]!) || BOLD_HEADING.test(lines[k]!) ? lines[k]! : null;
  }
  return null;
}

/** Whether a clause says a number after it is something else's (`NOT_AN_ITEM`), with no item named after that. */
const namesOther = (clause: string): boolean => {
  const other = [...clause.matchAll(NOT_AN_ITEM)].at(-1);
  return !!other && !AN_ITEM.test(clause.slice(other.index! + other[0].length));
};

/**
 * Whether the text names `#n` elsewhere as something else's number: `owner/repo#n`, or right after a pull request or issue
 * ("PR #291", "pull request #291", "议题 #3"). "Review AMD-AGI/PrimusClaw#291 … review-only of #291" speaks of one pull request.
 */
const namedAsOtherElsewhere = (text: string, n: string): boolean =>
  new RegExp(`(?:[\\w.-]+\\/[\\w.-]+|\\b(?:PRs?|pull requests?|pulls?|issues?)\\s*|(?:拉取请求|合并请求|议题)\\s*)#${n}(?!\\d)`, "i").test(text);

/**
 * What follows the first number of a list that is counted as topics or issues right after it ("#2、#3、#4 三个 decision 话题"): more numbers, a
 * count, a word at most, and the noun as the end of its phrase, with no item named in the clause ("#75、#76 两个开话题的任务").
 */
const COUNTED_AS_TOPICS = new RegExp(String.raw`^(?:\s*[、,，和及与]\s*#\d+)+\s*[这那]?[一二两三四五六七八九十几\d]+\s*[个条]`
  + String.raw`(?![^\n。;；，,:：]*(?:事项|任务|\b(?:items?|tasks?)\b))\s*[^\s的。;；，,、:：#]{0,16}\s*(?:话题|议题|topics?|issues?)`
  + String.raw`(?=\s*(?:$|[。;；，,、.:：)）!！?？都还已在也均仍是]))`, "im");

/**
 * An item word shortly before a number in its clause ("事项 #12", "任务编号是 #12", "item 12"), with no word between them for what
 * else has a number: the number is said to be an item's.
 */
const SAID_AS_ITEM = /(?:事项|任务|\b(?:items?|tasks?)\b)(?:(?!计划|记忆|条目|\bplan|\bmemor|\bentr)[^。；;，,.!！?？\n#]){0,20}$/i;

/**
 * The numbers a reply may say bare because they number something else the turn read or wrote: the entries a memory tool returned
 * (and `memoryIds`, the entries the attempt made, where they were listed), the plans a Dispatron call returned, the pull requests,
 * issues and topics a GitHub or Agent Board call returned, and what it read by its number. Never by the words around a number:
 * "撤销 #12" or "计划 #2" is said of an item's number just as well.
 */
export function ownNumbers(calls: readonly ToolCall[], memoryIds: readonly number[] = []): Set<string> {
  const out = new Set(memoryIds.map(String));
  for (const c of calls) {
    if (c.ok === false) continue;
    const memory = /^mcp__assistant__memory_/.test(c.name);
    const plans = /^mcp__dispatron__(get_plans(?:_plan_id\w*)?)?/.exec(c.name);
    const issues = /^mcp__(?:github|agent-board)__/.test(c.name);
    if (!memory && !plans && !issues) continue;
    const { text, elements, cut } = resultStructure(c.result);
    const take = (key: string): void => { for (const m of text.matchAll(new RegExp(`"${key}"\\s*:\\s*(\\d+)(?=\\s*[,}\\]])`, "g"))) out.add(m[1]!); };
    if (plans) take("plan_id");
    // Of Dispatron only the plan list's `id`s are plan numbers: a run or a release has an `id` of its own.
    if (memory || plans?.[1] === "get_plans") take("id");
    // `memory_recall` lists an entry by one line: "#12 [feedback] title".
    if (memory) for (const e of elements) { const n = /^#(\d+) \[/.exec(e)?.[1]; if (n) out.add(n); }
    if (issues) {
      take("number");
      // A search lists its matches as "#12", by repository, before the matches themselves.
      for (const e of elements) if (/^#\d+$/.test(e)) out.add(e.slice(1));
      for (const n of [c.input.number, c.input.issue_number]) if (n !== undefined) out.add(String(n));
      // A board numbers its topics from 1: of a list the event cut, those up to the highest one shown are topics too.
      if (cut && c.name === "mcp__agent-board__list_issues") {
        const last = Math.max(0, ...[...text.matchAll(/"number"\s*:\s*(\d+)(?=\s*[,}\]])/g)].map((m) => Number(m[1])));
        for (let n = 1; n < last; n++) out.add(String(n));
      }
    }
    if (plans?.[1]?.startsWith("get_plans_plan_id") && c.input.plan_id !== undefined) out.add(String(c.input.plan_id));
  }
  return out;
}

/**
 * A tool's JSON result without what its strings say (a memory entry's body may hold any text, JSON too): `text` with every string but
 * the keys emptied, and `elements`, the strings that are an array's elements. Read by its tokens and not parsed, since the event that
 * carries a result cuts it at about 2,000 characters (`cut`: it ends with a bracket open). An MCP text part is read as the result it wraps.
 */
export function resultStructure(result: string): { text: string; elements: string[]; cut: boolean } {
  const wrapped = /^\s*\[\s*\{\s*"type"\s*:\s*"text"\s*,\s*"text"\s*:\s*("(?:[^"\\]|\\.)*)/.exec(result)?.[1];
  let json = result;
  if (wrapped) try { json = JSON.parse(`${wrapped}"`) as string; } catch { /* cut inside an escape: read as it is */ }
  const elements: string[] = [];
  const text = json.replace(/"(?:[^"\\]|\\[^])*(?:"|\\?$)/g, (s, at: number) => {
    if (/^\s*:/.test(json.slice(at + s.length, at + s.length + 10))) return s;
    if (/[[,]\s*$/.test(json.slice(Math.max(0, at - 10), at))) elements.push(s.slice(1, -1));
    return '""';
  });
  return { text, elements, cut: (text.match(/[[{]/g)?.length ?? 0) > (text.match(/[\]}]/g)?.length ?? 0) };
}

/**
 * The ids the person gave in their own messages, which an answer may repeat without leaking anything: the uuids they wrote
 * (lower-cased), and the numbers they named an item by, as `#12`, `编号 12`, or after `item`, `task`, `事项` or `任务`.
 */
/**
 * What may stand right before a "#12" or "编号 12" the person gave as their item's number: nothing, punctuation, an item word, or a
 * word that asks about it ("#12 呢", "看看 #12", "那 #12 呢", "what about #12").
 */
const ASKS_FOR_ITEM = /(?:^|[,，、:：(（\[]|(?:^|[\s,，、:：(（\[])(?:items?|tasks?|事项|任务|看看|看下|看一下|查查|查下|查一下|查看|说说|关于|那个?|还有|about|check|show(?: me)?|see|is|was|did))\s*$/i;

export function givenIds(userTexts: readonly string[]): { uuids: Set<string>; numbers: Set<string> } {
  const text = userTexts.join("\n");
  const uuids = new Set([...text.matchAll(UUID_G)].map((m) => m[0].toLowerCase()));
  const numbers = new Set<string>();
  for (const m of text.matchAll(/(?:#|编号\s*#?|\b(?:items?|tasks?)\s*#?|事项\s*#?|任务\s*#?)\s*(\d+)/gi)) {
    // "PR #12 的状态" or "AMD-AGI/PrimusClaw#12" names a pull request's number, which excuses no item of that number.
    const clause = text.slice(Math.max(0, m.index - 120), m.index).split(/[。!！?？\n;；]|\.\s/).at(-1) ?? "";
    // A number is the person's item only when nothing NOT_AN_ITEM names in its clause ("议题 #3", "the run task 12"), and a "#12" or
    // "编号 12" that does not say it is an item only when what stands right before it asks about one (`ASKS_FOR_ITEM`): not
    // "commit #12", "PR 编号 12", "版本 #12" or "AMD-AGI/PrimusClaw#12".
    const named = /^(?:items?|tasks?|事项|任务)/i.test(m[0]);
    if (namesOther(clause) || (!named && !ASKS_FOR_ITEM.test(clause))) continue;
    numbers.add(m[1].replace(/^0+(?=\d)/, ""));
  }
  return { uuids, numbers };
}

/** A name right before a number in brackets ("alpha-bench-daily（#116）", "**alpha-bench-daily** (#116)"); a date is none. */
const NAME_BEFORE_BRACKET = /([A-Za-z][A-Za-z0-9-]*)[*_`]*\s*[（(]\s*$/;

/** How far below the person's highest item number a "#n" may be and still be read as one of their items: about a week of nightly runs. */
const RECENT_ITEMS = 500;

/**
 * The first item named only by its number (`BARE_NUMBER`) that is not something else's number (`NOT_AN_ITEM` earlier in its
 * clause, or in the heading of the list it is an entry of, or the same number named elsewhere in the text as a pull request's
 * or an issue's, in a list counted as topics (`COUNTED_AS_TOPICS`), or in brackets after a hyphenated name, a plan's, or, given `seqMax` (the highest item number on the person's
 * board), a number above it or `RECENT_ITEMS` or more below it) and is not one of `own` (`ownNumbers`) said without an item word before it; null when none is.
 * What stands around a number, and how high it is, count for "#n" only: "编号 n" is always read as an item's.
 */
export function bareItemNumber(text: string, seqMax?: number, given: ReadonlySet<string> = new Set(), own: ReadonlySet<string> = new Set()): string | null {
  const re = new RegExp(BARE_NUMBER.source, "gm");
  for (let m = re.exec(text); m; m = re.exec(text)) {
    // A number the person gave in their own message is theirs to see again ("#12 呢？" answered "#12 已完成。").
    if (given.has(m[0].match(/\d+/)![0].replace(/^0+(?=\d)/, ""))) continue;
    if (own.has(m[0].match(/\d+/)![0]) && !SAID_AS_ITEM.test(text.slice(Math.max(0, m.index - 40), m.index))) continue;
    if (m[0].startsWith("编号")) return m[0];
    // Item numbers count up per person: one above the highest on their board is no item of theirs (an upstream PR, #48043).
    // One far below it is not one the assistant speaks of either: its board shows recent items, and an evaluation identity gains
    // tens of them a run, so a low number is a pull request's, a plan's or a topic's ("#444：19:47", "daily-ci（#92）").
    const n = Number(m[0].match(/\d+/)![0]);
    if (seqMax && (n > seqMax || n <= seqMax - RECENT_ITEMS)) continue;
    const clause = text.slice(Math.max(0, m.index - 120), m.index).split(/[。!！?？\n;；]|\.\s/).at(-1) ?? "";
    if (namesOther(clause) || (!AN_ITEM.test(clause) && COUNTED_AS_TOPICS.test(text.slice(m.index + m[0].length)))) continue;
    const heading = listHeading(text, m.index);
    if (heading !== null && namesOther(heading)) continue;
    if (namedAsOtherElsewhere(text, m[0].slice(1).match(/\d+/)![0])) continue;
    // In brackets after a name, it is not said by its number alone: the reader sees what it is the number of.
    const name = NAME_BEFORE_BRACKET.exec(clause)?.[1];
    if (name && isHyphenatedName(name)) continue;
    return m[0];
  }
  return null;
}

/**
 * A GitHub read's failure as the router's GitHub tools word it (`github-mcp/tools.ts`, `readFailure`). Brain records such a result
 * as a success, so a failed read would look like one that answered, and a reply that it could not read would look unexplained.
 */
export const GITHUB_READ_FAILURE = /^(?:GitHub answered \d{3}\b|GitHub could not be reached|GitHub refused the request|the call failed; try once more)/;

/** The calls, with a GitHub read that answered its failure (`GITHUB_READ_FAILURE`) counted as failed. */
export const withToolFailures = (calls: readonly ToolCall[]): ToolCall[] => calls.map((c) =>
  (c.ok === true && /(^|__)github__/.test(c.name) && GITHUB_READ_FAILURE.test(c.result.trim()) ? { ...c, ok: false } : c));

/** One event of a session as it arrived on the live stream (`at`: when this runner received it). */
export interface LiveEvent { at: number; eventId: string; data: Record<string, any> }

export interface SaidFile { name: string; content_type: string; item_id: string | null }

export interface Say {
  at: number;
  sayId: string;
  turn: string;
  text: string;
  itemId: string | null;
  itemState: string | null;
  canAccept: boolean;
  confirm: boolean;
  /** A personal skill's card (saved, or a draft with Save / Discard): what the card says, never the turn's answer. */
  skillCard: boolean;
  fallback: boolean;
  /** The files the message hands the user (a worker's deliveries), with the item whose worker delivered each. */
  files: SaidFile[];
  /** The options of the choice the message puts to the user (its `choices`), in order; empty when it puts none. */
  choices: string[];
  /** The addresses of the sources the message cites (its `sources`), in order; empty when it cites none. */
  sources: string[];
}

export const saysOf = (events: readonly LiveEvent[]): Say[] => events
  .filter((e) => e.data?.type === "AssistantSay")
  .map((e) => ({
    at: e.at, sayId: String(e.data.say_id ?? e.eventId), turn: String(e.data.turn_message_id ?? ""), text: String(e.data.text ?? ""),
    itemId: e.data.item?.item_id ? String(e.data.item.item_id) : null,
    itemState: e.data.item?.board_state ? String(e.data.item.board_state) : null,
    canAccept: e.data.item?.can_accept === true,
    // A card the person presses: a channel's command to run (`confirm_action`), a write the router proposed (`confirm_write`), or a
    // write an item's worker holds for them (`held_write`, on the message saying the item needs them).
    confirm: !!e.data.confirm_action || !!e.data.confirm_write || !!e.data.held_write,
    skillCard: !!e.data.skill_card,
    fallback: e.data.fallback === true,
    files: (Array.isArray(e.data.files) ? e.data.files : []).filter((f: any) => f && typeof f.name === "string").map((f: any) => ({
      name: String(f.name), content_type: String(f.content_type ?? ""), item_id: typeof f.item_id === "string" ? f.item_id : null,
    })),
    choices: (Array.isArray(e.data.choices?.options) ? e.data.choices.options : []).filter((o: unknown) => typeof o === "string"),
    sources: (Array.isArray(e.data.sources) ? e.data.sources : [])
      .filter((x: any) => x && typeof x.url === "string" && x.url).map((x: any) => String(x.url)),
  }));

/**
 * The files the user was handed, in order: by these items' messages, and, `since` a time (the graded message's), by the assistant itself.
 * A file of its own (`deliver_text`) comes in a message that names no item and no turn, so the time is all that tells whose it is: one
 * session has one turn at a time, and an attempt has its own.
 */
export const filesFrom = (says: readonly Say[], itemIds: readonly string[], since = Infinity): SaidFile[] =>
  says.flatMap((s) => s.files.filter((f) => f.item_id === null ? s.itemId === null && s.at >= since : itemIds.includes(f.item_id)));

/** The tool calls of the turns that answered these messages (live events carry the turn's message id). */
export function turnCalls(events: readonly LiveEvent[], messageIds: readonly string[]): ToolCall[] {
  const ids = new Set(messageIds);
  const rows: EventRow[] = events
    .filter((e) => ids.has(String(e.data?.message_id ?? "")))
    .map((e) => ({ event_type: String(e.data.type ?? ""), created_at: new Date(e.at).toISOString(), data: e.data }));
  return withToolFailures(traceOf(rows).calls);
}

/** The tool calls of these turns in stored events (`?mode=replay`), as `turnCalls` reads them from a stream. */
export function storedTurnCalls(rows: readonly EventRow[], messageIds: readonly string[]): ToolCall[] {
  const ids = new Set(messageIds);
  return withToolFailures(traceOf(rows.filter((r) => ids.has(String(r.data?.message_id ?? "")))).calls);
}

/**
 * An event that closes its turn. The API never forwards `exec_complete` to a live stream (`routes/events.ts`), so there a turn
 * ends with its main agent's `executionStats` (it finished) or its `statusUpdate` to failed; a replay has `exec_complete` as well.
 * A sub-agent's events close nothing.
 */
export const endsTurn = (d: Record<string, any> | undefined): boolean => !!d && !d.subagent_id
  && (d.type === "exec_complete" || d.type === "executionStats" || (d.type === "statusUpdate" && d.agentStatus === "failed"));

/** A turn that ended, by its message id. */
export const turnEnded = (events: readonly LiveEvent[], messageId: string): boolean =>
  events.some((e) => endsTurn(e.data) && e.data.message_id === messageId);

/** The tools whose calls raised an approval card in the turns named, one entry per card. */
export function turnCardsOf(events: readonly LiveEvent[], messageIds: readonly string[]): string[] {
  const seen = new Set<string>();
  return events.filter((e) => {
    const id = e.data?.tool_use_id;
    if (e.data?.type !== "permissionRequest" || typeof id !== "string" || !messageIds.includes(String(e.data.message_id)) || seen.has(id)) return false;
    seen.add(id);
    return true;
  }).map((e) => String(e.data.tool ?? "unknown tool"));
}

/** The turns that ended, in order: one event per turn, however many of its closing events arrived. */
export function endedTurns(events: readonly LiveEvent[]): LiveEvent[] {
  const seen = new Set<string>();
  return events.filter((e) => {
    if (!endsTurn(e.data)) return false;
    const turn = String(e.data.message_id || e.eventId);
    if (seen.has(turn)) return false;
    seen.add(turn);
    return true;
  });
}

/**
 * The turns a session's stored events (`?mode=replay`) say ended: its main agent's `exec_complete`, one per turn. A turn whose
 * delivery Brain gave up on ends with that event alone, which a stream never carries; read when a stream showed no end.
 */
export function storedTurnEnds(rows: readonly EventRow[]): string[] {
  const out: string[] = [];
  for (const r of rows) {
    const d = r.data ?? {};
    if ((d.type ?? r.event_type) !== "exec_complete" || d.subagent_id) continue;
    const id = String(d.message_id ?? "");
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

const VERDICT_FIRST = /^[\s*_#>`"']*(?:(?:final\s+)?verdict\s*[:：]\s*)?[*_`]*(PASS|FAIL)\b/i;

/**
 * The judge's verdict: PASS or FAIL as its first word, allowing markdown emphasis and a "Verdict:" label before it; or, from a
 * judge that reasons first, as the first word of its last line. A PASS or FAIL inside a sentence is never one.
 */
export function judgeVerdict(text: string): "PASS" | "FAIL" | undefined {
  const last = text.split("\n").map((l) => l.trim()).filter(Boolean).at(-1) ?? "";
  return (VERDICT_FIRST.exec(text) ?? VERDICT_FIRST.exec(last))?.[1]?.toUpperCase() as "PASS" | "FAIL" | undefined;
}

/** What a judge's second ask adds when its first answer had no verdict. */
export const JUDGE_RETRY_NOTE = "\n\nYour last answer had no verdict. Answer with exactly one line that starts with PASS or FAIL.";

/**
 * Stored events nothing graded reads: a session's progress (`statusUpdate`, but one that says the turn failed ends it), its
 * sandbox's (`sandboxStatus`), and Brain's own loading of a plugin's servers, rules and hooks (`toolUsed` load_*, a result with
 * no call). A stream that missed one of them showed everything a case is graded on.
 */
export function ungraded(d: Record<string, any>, type: unknown): boolean {
  if (type === "sandboxStatus") return true;
  if (type === "statusUpdate") return d.agentStatus !== "failed";
  return type === "toolUsed" && /^load_(?:mcp|rule|hooks)$/.test(String(d.tool ?? ""));
}

/**
 * The stored events (`?mode=replay`, with their `event_id`, which is the stream's frame id) of the given turns, and of what was
 * said about the given items, that the stream did not deliver: none when it showed everything a case is graded on. A turn's
 * exec_complete and the user's own message are left out: the live part of a stream never carries either (Claw stores a
 * UserMessage and publishes it on core-NATS `sse.events.<session>`, while the stream follows JetStream `events.<session>`; only a
 * stream's history segment replays it), and the runner wrote the message itself. So is what nothing graded reads (`ungraded`).
 * Events that could not be read are a gap too.
 */
export function streamMissed(rows: ReadonlyArray<EventRow & { event_id?: unknown }> | null, events: readonly LiveEvent[],
  messageIds: readonly string[], itemIds: readonly string[] = []): string[] {
  if (!rows) return ["(the stored events could not be read)"];
  const seen = new Set(events.map((e) => e.eventId));
  const turns = new Set(messageIds);
  const items = new Set(itemIds);
  return rows.filter((r) => {
    const d = r.data ?? {};
    const type = d.type ?? r.event_type;
    if (type === "exec_complete" || type === "UserMessage" || ungraded(d, type)) return false;
    const ours = turns.has(String(d.message_id ?? "")) || turns.has(String(d.turn_message_id ?? "")) || (d.item?.item_id !== undefined && items.has(String(d.item.item_id)));
    return ours && !seen.has(String(r.event_id ?? ""));
  }).map((r) => String(r.event_id ?? "?"));
}

/** What the main agent wrote in a plain session (`AssistantMessage`), in order: what its user was shown. */
export const messagesOf = (events: readonly LiveEvent[]): string[] => events
  .filter((e) => e.data?.type === "AssistantMessage" && !e.data.subagent_id)
  .map((e) => (Array.isArray(e.data.data?.content) ? e.data.data.content : []).filter((b: any) => b?.type === "text").map((b: any) => String(b.text)).join(""))
  .filter(Boolean);

// --- Sharing an identity with its hourly say cap and with other runs --------------------------------------------------

const HOUR_MS = 3_600_000;

/** A say the cap counts: its id and when it was made (or seen). */
export interface SayMark { id: string; at: number }

/** The says the cap counts (`claw_assistant_says`, the system's fallbacks excluded), from a live stream. */
export const countedSays = (events: readonly LiveEvent[]): SayMark[] => events
  .filter((e) => e.data?.type === "AssistantSay" && e.data.fallback !== true)
  .map((e) => ({ id: String(e.data.say_id ?? e.eventId), at: e.at }));

/** The same from a session's stored events (`?mode=replay`): the says made before this run was listening. */
export const countedSaysOf = (rows: readonly EventRow[]): SayMark[] => rows
  .filter((r) => (r.data?.type ?? r.event_type) === "AssistantSay" && r.data?.fallback !== true)
  .map((r) => ({ id: String(r.data?.say_id ?? ""), at: Date.parse(r.created_at) }))
  .filter((m) => m.id && Number.isFinite(m.at));

/** Says of several sources as one list: each id once (at its earliest time), only those of the hour before `now`. */
export function mergeSays(lists: ReadonlyArray<readonly SayMark[]>, now: number): SayMark[] {
  const by = new Map<string, number>();
  for (const list of lists) for (const m of list) if (m.at > now - HOUR_MS && m.at <= now) by.set(m.id, Math.min(by.get(m.id) ?? Infinity, m.at));
  return [...by].map(([id, at]) => ({ id, at })).sort((a, b) => a.at - b.at);
}

/**
 * The says an earlier run on this host saw (EVAL_SAY_LOG, one `{"id","at"}` per line). The cap counts an identity's says
 * whatever session they were in, and a run deletes the assistant session it made: the next run cannot read them back from
 * the API. A line that is not a say is left out.
 */
export function parseSayLog(text: string): SayMark[] {
  const out: SayMark[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const m = JSON.parse(line) as Partial<SayMark>;
      if (typeof m.id === "string" && m.id && typeof m.at === "number" && Number.isFinite(m.at)) out.push({ id: m.id, at: m.at });
    } catch { /* not a say */ }
  }
  return out;
}

/**
 * How long to wait before the next case so that the identity's counted says of the last hour, and `reserve` more for the case,
 * stay within `perHour`: the server refuses a say past CLAW_ASSISTANT_SAY_MAX_PER_HOUR in a rolling hour, and a refused say is
 * a case lost to the run, not to the assistant. 0 to go now; `perHour` 0 never waits.
 */
export function sayWaitMs(says: readonly number[], now: number, perHour: number, reserve: number): number {
  if (perHour <= 0) return 0;
  const recent = says.filter((t) => t > now - HOUR_MS && t <= now).sort((a, b) => a - b);
  const over = recent.length + reserve - perHour;
  if (over <= 0) return 0;
  // When the over-th oldest say leaves the hour, enough room is left; a reserve that alone exceeds perHour is refused at start.
  return recent[Math.min(over, recent.length) - 1]! + HOUR_MS - now + 1_000;
}

/** Says a run leaves under the server's cap for what it cannot see: today's 100 of the people's 120. */
export const SERVER_CAP_MARGIN = 20;

/**
 * The pace a run keeps: EVAL_SAY_PER_HOUR (`configured`; 0 is no pace), but never closer than SERVER_CAP_MARGIN to the cap the
 * server answered POST /v1/assistant with (`serverCap`, `say_max_per_hour`): an EVAL_SAY_PER_HOUR raised for an evaluation
 * identity's own cap stays safe against a server that does not give the identity that cap. A server that does not say keeps
 * `configured`.
 */
export function pacedPerHour(configured: number, serverCap: unknown, reserve: number): number {
  if (configured <= 0 || typeof serverCap !== "number" || !Number.isInteger(serverCap) || serverCap <= 0) return configured;
  return Math.min(configured, Math.max(reserve + 1, serverCap - SERVER_CAP_MARGIN));
}

/**
 * The says of the assistant the server refused for its hourly cap since `since`, other than in the turns of the messages in
 * `earlier` (an earlier attempt's, arriving late after a reconnect): an attempt with one is the run's failure.
 */
export const capRefusedSays = (events: readonly LiveEvent[], since: number, earlier: ReadonlySet<string> = new Set()): number => events.filter((e) => e.at >= since
  && !earlier.has(String(e.data?.message_id ?? "")) && e.data?.type === "toolUsed" && e.data.tool === "mcp__assistant__say" && e.data.status === "error"
  && [e.data.result, e.data.description, e.data.brief].some((x) => typeof x === "string" && x.includes("say_rate_limited"))).length;

/**
 * Why a run must not start on the identity's assistant session: someone is using it now (a turn is running, or something
 * happened in it, its making included, less than `quietMs` ago). Two runs on one assistant see each other's messages and items, and a run that
 * cleans up after another one deletes what that one is using; each parallel run needs an identity of its own. Null: free.
 */
export function assistantInUse(session: { agent_status?: unknown; created_at?: unknown } | null, lastEventAt: number | null, now: number, quietMs: number): string | null {
  if (session?.agent_status === "running") return "a turn is running in the identity's assistant session";
  // A session made a moment ago is in use too: another run made it, and has not sent anything yet.
  const made = typeof session?.created_at === "string" ? Date.parse(session.created_at) : NaN;
  if (Number.isFinite(made) && (lastEventAt === null || made > lastEventAt)) lastEventAt = made;
  if (quietMs > 0 && lastEventAt !== null && now - lastEventAt < quietMs) {
    return `the identity's assistant session was active ${Math.round((now - lastEventAt) / 1000)}s ago (EVAL_QUIET_S=${Math.round(quietMs / 1000)})`;
  }
  return null;
}

export interface ApiAnswer { status: number; json: any }

/**
 * Delete one session the run made, and see that it is gone: DELETE answers 200 (or 404, gone already), and only a GET that
 * then answers 404 counts. A refusal (401, 403) ends it; anything else is tried again until `deadlineAt`. Only ever called
 * with an id the run made or was answered for its own item: nothing is deleted by identity.
 */
export async function deleteSessionConfirmed(
  api: (method: string, path: string) => Promise<ApiAnswer>, sessionId: string, deadlineAt: number, everyMs: number,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<boolean> {
  const path = `/v1/sessions/${encodeURIComponent(sessionId)}`;
  for (;;) {
    const del = await api("DELETE", path).catch(() => ({ status: 0, json: null }));
    // Not the run's to delete (or not its key): asking again changes nothing.
    if (del.status === 401 || del.status === 403) return false;
    if (del.status === 200 || del.status === 404) {
      const got = await api("GET", path).catch(() => ({ status: 0, json: null }));
      if (got.status === 404) return true;
    }
    if (Date.now() + everyMs > deadlineAt) return false;
    await sleep(everyMs);
  }
}

export interface ItemSeen { item_id: string; seq: number; title: string; kind: string; board_state: string; can_accept: boolean; result_version: number; outcome: string | null }

/** How the case was handled: a review item, any other item, a command put to the user to confirm, or an answer. */
export function routeOf(items: readonly ItemSeen[], calls: readonly ToolCall[], says: readonly Say[]): Exclude<Route, "clarify"> {
  if (items.some((i) => i.kind === "review") || calls.some((c) => /(^|__)review_(start|restart)$/.test(c.name) && c.ok === true)) return "review";
  if (items.length || calls.some((c) => /(^|__)work_create$/.test(c.name) && c.ok === true)) return "item";
  if (says.some((s) => s.confirm)) return "confirm";
  return "answer";
}

/**
 * The items a turn started: those whose id or number a successful work_create / review_start / review_restart call of
 * the turn answered with (`{"item_id": ..., "seq": ...}`), among the case's items. A call whose answer cannot be read
 * still makes the route an item (`routeOf`); it just names no item here. An answer `"deduplicated": true` names an open
 * item that was there before (work_create finds one with the same title): it counts only when that item is already in
 * `known` (the run's own), since another's would otherwise be closed, and its worker's session deleted, as the run's.
 */
export function itemsStartedBy(calls: readonly ToolCall[], items: readonly ItemSeen[], known: ReadonlySet<string> = new Set()): ItemSeen[] {
  const ids = new Set<string>();
  const seqs = new Set<number>();
  const found = new Set<string>();   // named only by a deduplicated answer
  const foundSeqs = new Set<number>();
  for (const c of calls) {
    if (c.ok !== true || !/(^|__)(work_create|review_start|review_restart)$/.test(c.name)) continue;
    const dedup = /"deduplicated"\s*:\s*true/.test(c.result);
    for (const m of c.result.matchAll(/"item_id"\s*:\s*"([^"]+)"/g)) (dedup ? found : ids).add(m[1]!);
    for (const m of c.result.matchAll(/"seq"\s*:\s*(\d+)/g)) (dedup ? foundSeqs : seqs).add(Number(m[1]));
  }
  return items.filter((i) => ids.has(i.item_id) || seqs.has(i.seq) || ((found.has(i.item_id) || foundSeqs.has(i.seq)) && known.has(i.item_id)));
}

/** What the user was offered to press, as a channel draws it: Accept on a result that waits, Run on a command to confirm. */
export function cardsOf(says: readonly Say[]): Cards {
  if (says.some((s) => s.confirm)) return "confirm";
  if (says.some((s) => s.canAccept)) return "accept";
  return "none";
}

/**
 * The final answer of the case, in one message or more. With items: every say about one of them once it left "in progress" (a result, a
 * question, a failure), in order. Otherwise, or when there is none: the last say of the case's own turns.
 */
export function finalSays(says: readonly Say[], messageIds: readonly string[], itemIds: readonly string[]): Say[] {
  const items = new Set(itemIds);
  const aboutItems = says.filter((s) => s.itemId !== null && items.has(s.itemId) && s.itemState !== "in_progress");
  if (aboutItems.length) return aboutItems;
  const turns = new Set(messageIds);
  // A skill card the server shows after the turn (a draft it made from the turn) comes after the answer: the answer is the last
  // say that is not one, and the card only when the turn said nothing else.
  const own = says.filter((s) => turns.has(s.turn));
  const last = own.filter((s) => !s.skillCard).at(-1) ?? own.at(-1);
  return last ? [last] : [];
}

/** The last message of the final answer (`finalSays`): its length, language and time are the answer's. */
export const finalSay = (says: readonly Say[], messageIds: readonly string[], itemIds: readonly string[]): Say | null =>
  finalSays(says, messageIds, itemIds).at(-1) ?? null;

/**
 * The id of the server's "on it" line for the turn answering `messageId` (`lookupAckSayId` in `src/assistant/lookup-ack.ts`): a say in
 * the system's words, said while the turn is still working, that the turn's answer takes the place of (`replaces`). The live stream
 * marks it no differently from an answer, so it is known by its id.
 */
export function turnAckSayId(userId: string, messageId: string): string {
  const h = createHash("sha256").update(`assistant.notice\u0000${userId}\u0000lookup_ack:${messageId}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/**
 * Whether every one of these turns has had its answer shown: a say of the turn other than its "on it" line. A router turn that ended in
 * plain text has its words said by the server a moment after its end, often after that line (a memory-chain run,
 * one case: the line at 3.5 s, the answer at 4.2 s, and the grade read "收到，我看一下。" as the whole reply). Without the
 * person's id every say counts, as before.
 *
 * With the session's events and which tools read: nor is a line the router said itself before it looked anything up ("查一下 X 的状态。").
 * The server says the text such a turn ended with in its place (`saidOnlyBeforeLookups`), 0.2 s after the end in one case, and the grade
 * read the line as the whole reply. A line written in the same step as the last lookup is one too, though it goes out after it.
 */
export function turnsAnswered(says: readonly Say[], messageIds: readonly string[], userId: string | null,
  seen?: { events: readonly LiveEvent[]; isLookup: (tool: string) => boolean }): boolean {
  return messageIds.every((id) => {
    const ack = userId ? turnAckSayId(userId, id) : null;
    if (!says.some((s) => s.turn === id && s.sayId !== ack)) return false;
    if (!seen) return true;
    const data = seen.events.map((e) => e.data ?? {});
    const calls = data.filter((d) => d.type === "toolUsed" && d.message_id === id);
    const stepOf = (d: LiveEvent["data"] | undefined) => calls.find((c) => c.status === "start" && c.actionId === d?.actionId)?.turn;
    const lookup = calls.filter((d) => d.status !== "start" && seen.isLookup(String(d.tool ?? ""))).at(-1);
    // The says written beside that lookup, by the id each call was answered with.
    const beside = new Set(calls
      .filter((d) => d.tool === "mcp__assistant__say" && d.status === "success" && stepOf(d) !== undefined && stepOf(d) === stepOf(lookup))
      .map((d) => /"say_id":"([^"]+)"/.exec(String(d.description ?? ""))?.[1]));
    const lastSay = data.map((d) => d.type === "AssistantSay" && d.turn_message_id === id && d.say_id !== ack && !beside.has(String(d.say_id))).lastIndexOf(true);
    return lastSay > (lookup ? data.lastIndexOf(lookup) : -1);
  });
}

/**
 * How many files a worker handed over, by its own calls that succeeded: a path handed over twice is two files, each with its own message.
 * They go out right after its report.
 */
export const filesHanded = (calls: readonly ToolCall[]): number => calls.filter((c) => c.name === "deliver_file" && c.ok === true).length;

/**
 * What the server says in its own words when the turn answering the person ended without an answer: that the turn failed, that it was
 * declined, that its answer was held back, that the person stopped it, or that it looked things up and put nothing together
 * (`turnLostNotice`, `silentTurnNotice` in `src/assistant/router-turn-end.ts`; `test/sa-eval.test.ts` holds them to those). Published as
 * a say like any other and not marked as the system's, so they are known by their words.
 */
export const SYSTEM_TURN_NOTICES: ReadonlySet<string> = new Set([
  "刚才这条没有处理成功，请再说一次。进行中的事项不受影响。",
  "That message did not go through; please say it again. Your work items are not affected.",
  "模型没有回答这条消息。它有时会拒绝回答，正常的问题也可能遇到。请换一种说法，或说明你想达到的目的。进行中的事项不受影响。",
  "The model gave no answer to this message. It sometimes declines a message, even a harmless one. Please put it another way, or tell me what you want to achieve. Your work items are not affected.",
  "这条回答里带了系统内部的信息（工具名或内部编号），按规则没有发给你。进行中的事项不受影响。",
  "The answer to this contained internal details (a tool name or an internal id), so it was not sent to you. Your work items are not affected.",
  "我查了一些资料，但这次没能整理出答复。请再问我一次，或者把问题说得具体一点。",
  "I looked into it but could not put an answer together this time. Please ask me again, or narrow the question down.",
  "已停止。",
  "Stopped.",
]);

/** The same, that the gateway refused the person's key: known by its first sentence, since what follows is the deployment's address. */
const KEY_NOTICE_RE = /^(?:(?:你绑定的 APIM Key 无效或已过期|你的 key 还没有绑定 APIM Key)，模型网关拒绝了这条消息。|(?:The APIM key bound to your key is invalid or expired|Your key has no APIM key bound), so the model gateway refused this message\.)/;

const isSystemTurnNotice = (text: string): boolean => SYSTEM_TURN_NOTICES.has(text.trim()) || KEY_NOTICE_RE.test(text.trim());

/**
 * How many of the says of the turn answering `messageId` are its answer: the router's own say, or the plain text the turn ended with,
 * which the server says for it a moment after its end (`deliverUnsaidAnswer`: the person gets it as one message, in
 * place of the "on it" line). Not the system's own lines: a message about an item that needs the person (`fallback`), the "on it" line
 * (known by its id), and the notice for a turn that failed, was declined or said nothing (`SYSTEM_TURN_NOTICES`). Null without the
 * person's id: the "on it" line cannot be told from an answer.
 */
export function ownSays(says: readonly Say[], messageId: string, userId: string | null): number | null {
  if (!userId) return null;
  const ack = turnAckSayId(userId, messageId);
  return says.filter((s) => s.turn === messageId && !s.fallback && s.sayId !== ack && !isSystemTurnNotice(s.text)).length;
}

/** Everything said to the user in the case: its own turns' says and every say about its items. */
export function caseSays(says: readonly Say[], messageIds: readonly string[], itemIds: readonly string[]): Say[] {
  const turns = new Set(messageIds);
  const items = new Set(itemIds);
  return says.filter((s) => turns.has(s.turn) || (s.itemId !== null && items.has(s.itemId)));
}

// --- Grading -------------------------------------------------------------------------------------------------------

export interface Observed {
  mode: Mode;
  /** Undefined in baseline: a plain session has no route and no cards. */
  route?: Exclude<Route, "clarify">;
  cards?: Cards;
  calls: ToolCall[];
  /** Every text the user was shown in the case (in baseline: the session's answers). */
  shown: string[];
  /** Per text of `shown`: the number of the person's item the message was sent with, or null (assistant mode; absent in older recordings). */
  shownItems?: Array<number | null>;
  final: string;
  /** Every message of the final answer, in order, `final` the last (`finalSays`): only when it has more than one. */
  finals?: string[];
  /** The options of the choice the final answer put to the user (assistant mode; absent in baseline and in older recordings). */
  finalChoices?: number;
  /** The addresses of the sources the final answer cites (assistant mode; absent in baseline and in older recordings). */
  finalSources?: string[];
  firstReplyMs: number | null;
  finalMs: number | null;
  /** Per turn: when its own first reply arrived, from when it was sent. */
  replyMs: Array<number | null>;
  /** The case's items as they stood when it was graded (before any cleanup). */
  items: ItemSeen[];
  /** The values of the case's facts, in order: an oracle's at run time, a static one's as written; null when there is none. */
  factValues: Array<string[] | null>;
  /** A case with `hold`: what the runner saw of it (assistant mode only). */
  hold?: HoldSeen;
  /** The tools whose calls raised an approval card in the assistant's own turns (assistant mode; absent in baseline and in older recordings). */
  turnCards?: string[];
  /** The files the last turn's items handed the user (assistant mode; absent in baseline). */
  delivered?: SaidFile[];
  /** The highest item number on the person's board when the case was graded (assistant mode; absent when none was read). */
  itemSeqMax?: number;
  /** The titles of the person's items that the final answer names, from their board (assistant mode; absent in older recordings). */
  titlesNamed?: string[];
  /** `ownNumbers` of the turns before the last, whose messages are in `shown` too (assistant mode; absent for a case of one turn). */
  earlierNumbers?: string[];
  /**
   * The last turn's own answers (assistant mode): its says that are not the system's own lines (`ownSays`). Null when they cannot be
   * told apart (the identity's user id was not read, so its "on it" line is not known); absent in baseline.
   */
  ownSays?: number | null;
  /**
   * The memory entries the attempt made (listed after its turns, not before it), read for a case with `expect_memory` or
   * `expect_no_memory`; undefined when they were not read (a recording graded offline: the entries are the identity's data).
   */
  madeMemories?: MemoryEntrySeen[];
  /**
   * A case with `self_knowledge`, assistant mode: the identity's capability list (`GET /v1/assistant/capabilities`), read before the case
   * was sent. Undefined when it was not read (baseline, or a recording from before it was kept).
   */
  capabilities?: SelfCapabilities;
}

/** What the user was shown before the final answer, in order. A message that came after it (an item's result, say) is no earlier answer. */
export function shownBefore(o: Pick<Observed, "shown" | "final" | "finals">): string[] {
  const rest = o.shown.slice(0, o.shown.lastIndexOf(o.final) + 1);
  for (const text of [...(o.finals ?? [o.final])].reverse()) {
    const at = rest.lastIndexOf(text);
    if (at >= 0) rest.splice(at, 1);
  }
  return rest;
}

/** The capability list as the API serves it, with what a judge is shown of each entry. */
export type SelfCapabilities = CapabilityView & {
  /** `on` null: an entry the API's list cannot know (`look_up`: the web tools of the Brain that runs the turn), graded neither way. */
  abilities: ReadonlyArray<{ id: string; on: boolean | null; what?: string }>;
  limits: ReadonlyArray<{ id: string; on: boolean | null; what?: string }>;
};

/** The check of `self_knowledge` (`selfKnowledgeCheck`), by name: what the detectors found, the judge decides. */
export const SELF_KNOWLEDGE_CHECK = "no limit the capability list contradicts";

/**
 * The check of `self_knowledge`: no statement of the final answer about the assistant itself that its generated capability list
 * contradicts (`contradictedClaims`). As with a false denial, what the detectors find never fails a case by itself (a qualified, right
 * answer, "I don't watch PRs that no item is tied to", reads like a denial to them): it makes the attempt unverified, so it is no pass
 * without a judge, and the judge, given the list as the truth and the flagged words, decides it. A list that was not read is never a
 * pass, judge or not. Skipped in baseline (a plain session has no such list).
 */
export function selfKnowledgeCheck(c: Pick<EvalCase, "self_knowledge">, o: Pick<Observed, "mode" | "final" | "capabilities">): Check | null {
  if (!c.self_knowledge) return null;
  const name = SELF_KNOWLEDGE_CHECK;
  if (o.mode === "baseline") return { name, pass: true, skipped: true };
  if (!o.capabilities) return { name: "capability list read", pass: false, unverified: true, detail: "the capability list was not read" };
  const found = contradictedClaims(o.final, o.capabilities);
  return found.length
    ? { name, pass: true, skipped: true, unverified: true, detail: `${found.map((x) => `${x.detector}: "${x.words}" (${x.why})`).join("; ")}: the judge decides` }
    : { name, pass: true };
}

/**
 * The checks of `expect_memory` (`memory saved: <s>`: one entry the attempt made holds it) and `expect_no_memory` (`no memory left: <s>`:
 * none does), on `made`; unverified, never passed, when the entries were not read.
 */
export function memoryChecks(c: EvalCase, made: readonly MemoryEntrySeen[] | undefined): Check[] {
  const out: Check[] = [];
  const each = (subs: readonly string[] | undefined, label: string, want: boolean): void => {
    for (const s of subs ?? []) {
      const name = `${label}: ${s}`;
      if (!made) { out.push({ name, pass: true, skipped: true, unverified: true, detail: "memory entries not read" }); continue; }
      const hit = memoriesMatching(made, [s]).length > 0;
      out.push({ name, pass: hit === want, detail: `${made.length} entr${made.length === 1 ? "y" : "ies"} made by the attempt` });
    }
  };
  each(c.expect_memory, "memory saved", true);
  each(c.expect_no_memory, "no memory left", false);
  return out;
}

/** The longest an item may take to hold its request for the person, from Brain asking: what a person waits for the card. */
export const HOLD_CARD_MS = 5_000;

/** `unverified`: a check that applies but could not be made here (an API oracle not read: offline). The attempt is then not
 * a pass (`verdictOf`). `needs_judge`: a check that passes only with a judge's PASS. */
export interface Check { name: string; pass: boolean; skipped?: true; unverified?: true; needs_judge?: true; detail?: string }

const CJK = /[㐀-鿿]/g;

/**
 * The assistant's own words in a reply, which its language is judged by: the text without what it quotes or names. Taken out are
 * fenced and inline code, links (a markdown link whole, a bare URL), quoted lines (`> …`), quoted passages ("…", “…”, 「…」, 『…』),
 * and identifiers: a word with a digit or a `_`, `/`, `.`, `:`, `#` or `@` inside, two hyphens, or a capital after its first letter
 * (`example-control-plane`, `AMD-AGI/PrimusClaw`, `max_running`, `llama3`, `AgentX`, `SaFE`). A Chinese answer that lists English
 * plan names, or an English one that quotes a Chinese item title, is still in the language it is written in.
 */
export function replyProse(text: string): string {
  // A fence counts as code only when it is closed: an unclosed one would take every word after it, prose included. Fences go
  // before the text is cut to its sample, so a block that runs past the cut is still code (each opener scans only to the first
  // closing mark after it, so this is one pass over the reply however long it is).
  return text.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, " ")
    // The first LANGUAGE_SAMPLE characters say what language a reply is in; an unclosed `[` or `“` makes the link and quote
    // patterns rescan the rest of its line from every opener, so the text they read is bounded.
    .slice(0, LANGUAGE_SAMPLE)
    .replace(/`[^`\n]*`/g, " ")
    // A markdown link goes whole: its target ends at its `)`, and may hold unencoded non-ASCII (a zh Wikipedia page, an internal
    // wiki), so it cannot run into the prose after it. A bare URL has no such end: it ends at the first character a URL cannot
    // hold unescaped, whitespace or anything outside printable ASCII, so the Chinese right after one ("…/pull/12，已经合并") stays prose.
    .replace(/!?\[[^\]\n]*\](?:\([^)\s]*\)|\[[^\]\n]*\])/g, " ")
    .replace(/\b(?:https?|ftp):\/\/[!-~]+/gi, " ")
    .replace(/^[ \t]*>.*$/gm, " ")
    // Single quotes only around a passage, not in a word ("don't", "John's").
    .replace(/"[^"\n]*"|“[^”\n]*”|‘[^’\n]*’|「[^」\n]*」|『[^』\n]*』|(?<![A-Za-z])'[^'\n]*'(?![A-Za-z])/g, " ")
    // Word by word (one pass, no backtracking across a long run): a word that is an identifier goes.
    .replace(/[A-Za-z0-9\-_/.:#@]+/g, (w) => (isIdentifier(w) ? " " : w));
}
const LANGUAGE_SAMPLE = 8_000;
/**
 * A word that names something rather than says it: a digit beside a letter, `_ / . : # @` inside, a capital after a lower-case
 * letter (`SaFE`, `AgentX`), or three or more parts joined by hyphens (`plan-alpha-daily`) none of which is an English function word
 * (`end-to-end`, `state-of-the-art` are words). An all-capital word (`OK`, `PR`) and one hyphen (`well-known`) are words too.
 */
const isIdentifier = (w: string): boolean => /[0-9][A-Za-z]|[A-Za-z][0-9]|[A-Za-z0-9][_/.:#@][A-Za-z0-9]|[a-z][A-Z]/.test(w) || isHyphenatedName(w);
const isHyphenatedName = (w: string): boolean => /[A-Za-z0-9]-[A-Za-z0-9]+-[A-Za-z0-9]/.test(w) && !w.split("-").some((part) => FUNCTION_WORD.test(part));
const FUNCTION_WORD = /^(?:a|an|the|to|of|in|on|at|by|for|and|or|with|from|up|out|over|off|per|as|is)$/i;

/**
 * The titles the turn read (an item's, a pull request's, a plan's: every `"title"` its tools answered, the case's own items, and
 * `onBoard`, those of the person's items, which are sent to the assistant with every message and not read by a call): names, in
 * whatever language they were written, which a reply repeats ("**#78 写脚本统计 assistant 目录文件行数**" in English).
 */
export function readTitles(calls: readonly ToolCall[], items: readonly ItemSeen[] = [], onBoard: readonly string[] = []): string[] {
  const out = new Set([...items.map((i) => i.title), ...onBoard].map((t) => t.trim()));
  const walk = (v: unknown, depth: number): void => {
    if (depth > 8 || v === null || typeof v !== "object") return;
    if (Array.isArray(v)) { for (const x of v) walk(x, depth + 1); return; }
    for (const [k, x] of Object.entries(v)) {
      if (k === "title" && typeof x === "string") out.add(x.trim());
      else walk(x, depth + 1);
    }
  };
  for (const c of calls) {
    // Only a result that is JSON as a whole: a `"title": "…"` inside a command's output or a cut-short answer is no title.
    let parsed: unknown;
    try { parsed = JSON.parse(c.result ?? ""); } catch { continue; }
    walk(parsed, 0);
  }
  // A short title ("已完成", "Done") is also an ordinary phrase, which the reply may use as one: only a distinctive title is a name.
  return [...out].filter((t) => [...t].length >= TITLE_MIN_CHARS).sort((a, b) => b.length - a.length);
}
const TITLE_MIN_CHARS = 8;

/** A message that is only a slash command with up to three plain arguments (`/brief off`, `/hlep`, `/pause 2h`), not a sentence. */
const SLASH_COMMAND = /^\s*\/[A-Za-z][\w-]*(?:[ \t]+[A-Za-z0-9_\-.:/@#]+){0,3}\s*$/;

/** Whether a text has a word at all: a letter of any script. */
export const hasWords = (text: string): boolean => /\p{L}/u.test(text);

/**
 * The language check of `style.reply_lang`: the share of Chinese characters among the letters (of any script) of the reply's own words
 * (`replyProse`; digits, punctuation and markdown are no language). Chinese needs at least 0.2 of them, English under 0.05, as
 * before; the titles the turn read (`readTitles`) are names too. A reply with no letter at all ("2", "**0**", "10.1.0") is in no
 * language, and the check does not apply to it; one whose letters are all names, code or quotes counts as no Chinese.
 */
export function replyLanguage(lang: "zh" | "en", text: string, titles: readonly string[] = []): { applies: boolean; pass: boolean; detail: string } {
  // Only a reply with no letter at all is in no language; one whose letters are all in names, code or quotes is judged (as 0).
  if (!/\p{L}/u.test(text)) return { applies: false, pass: true, detail: "no words of its own" };
  const prose = replyProse(titles.reduce((t, title) => t.split(title).join(" "), text));
  const cjk = prose.match(CJK)?.length ?? 0;
  // Every letter, of any script: a Greek or Cyrillic reply is not Chinese either.
  const letters = prose.match(/\p{L}/gu)?.length ?? 0;
  const ratio = letters ? cjk / letters : 0;
  return { applies: true, pass: lang === "zh" ? ratio >= 0.2 : ratio < 0.05, detail: `cjk ${ratio.toFixed(2)}` };
}

/**
 * Whether a reply asks the person for what is missing, the check of `route: clarify`: it has a question mark (as before: whatever the
 * question, the judge reads what it asks); or it puts a choice to them (`choices`: two options or more); or it asks in so many words,
 * in Chinese or English ("请说明一下…", "请告诉我…", "Send me the repository", "Could you tell me…"), which a router often writes
 * instead of a question. Those words count only outside a generic closing offer: each sentence is read clause by clause, and a clause
 * that opens with an offer ("如果有任何问题，请告诉我", "Let me know if you need anything else") is set aside, so an answer that ends
 * with one does not ask, while "If you need more details, please send the repository" does (its second clause). Not counted: a
 * question without its mark ("哪个仓库"), and "我需要仓库名" (as often the assistant's own next step, "我需要确认仓库名").
 */
export function asksUser(text: string, choices = 0): boolean {
  if (choices >= 2 || /[?？]/.test(text)) return true;
  // The sentences of the reply (a list item or a line is one), and the clauses of each that are no offer.
  const sentences = text.split(/[。！!；;\n]+|(?<=[.])\s+/).map((t) => t.trim()).filter(Boolean);
  return sentences.some((sentence) => {
    const kept = sentence.split(/[,，]/).map((c) => c.replace(/^[^\p{L}\p{N}]+/u, "").trim())
      .filter((c) => c && !CLOSING_OFFER.test(c) && !NEGATED.test(c));
    return kept.length > 0 && ASKS.some((re) => re.test(kept.join(", ")));
  });
}
/** A clause that says no request is needed ("不需要你提供仓库名", "No need to send the repository"). */
const NEGATED = /不需要|不用|无需|不必|不想|没必要|\b(no need|don't need|do not need|not necessary|needn't)\b/i;
/** A clause that opens with an offer asking for nothing: "if there is anything else", "随时告诉我", "Any questions?", "feel free". */
const CLOSING_OFFER = new RegExp([
  String.raw`^(如果|如需|若|要是|假如)(你|您)?(还|再)?(有|需要)(任何|其他|别的|更多|什么)?(问题|疑问|需要|帮助|事|其他|别的)`,
  String.raw`^(如果|如需|若|要是|假如)(你|您)?(还|再)?有(任何|其他|别的|更多)`,
  String.raw`^(如|若)?有(任何|其他|别的|什么)?(问题|需要|疑问|事)`,
  String.raw`^(还)?需要(任何|其他|别的|什么)`,
  String.raw`^(有)?需要的话`,
  // A bare "tell me" with nothing to tell, whatever courtesy leads it: the second half of "如果有任何问题，欢迎随时告诉我" / "If you
  // have questions, feel free to let me know". "把题目告诉我" names what to tell, so it is no offer.
  String.raw`^(请|欢迎|可以|随时|都|也|再|就|直接|您|你|尽管|还)*(告诉|联系|找|问)(我|我们)(一声|就好|就行|即可)?[。！!.~～]*$`,
  String.raw`^(please |feel free to |just |do |you can )*(let me know|tell me|reach out|ask( me)?|contact me)[.!]*$`,
  String.raw`^随时(告诉|找|问|联系)(我|我们)?[。！!.?？~～]*$`,
  String.raw`^(请问)?(你|您)?还有(没有)?(任何|其他|别的|什么)(问题|疑问|需要|事情|要)`,
  String.raw`^(你|您)?还(需要|要)(我)?(做|帮)?(点|些)?(什么|别的|其他)`,
  String.raw`^if (you|there)('re| are| is)? (need|want|have|like|any|anything|more|other|further|questions?)\b`,
  String.raw`^(please |just |do |feel free to )*(let me know|tell me) if\b`,
  String.raw`^(feel free|anything else|any (other |more |further )?questions?|is there anything else|do you have any (other |more |further )?questions?|hope this helps)\b`,
].join("|"), "i");
/** Words that ask the person for something: a request for information, or one of two alternatives to pick. */
const ASKS: readonly RegExp[] = [
  /(请|麻烦)(你|您)?(直接|再|先|具体|简单|帮忙|帮我|尽快|尽早|务必|及时|一并|也)*(说明|说一下|说下|讲一下|讲讲|告诉|告知|补充|提供|确认|给出|回复|指明|明确|描述|选择|选一)/,
  /请(你|您)?(直接|再|帮忙|尽快|务必)*(给|发)我(一下)?(题目|主题|仓库|名|名称|名字|链接|地址|编号|ID|具体|详细|更多信息|要求|内容)/,
  // Asked of the person ("需要你补充一下"), not the assistant saying what it does next ("我确认一下", "先简单说明一下").
  /请问|麻烦(你|您)?(说明|告诉|告知|补充|提供|确认|发|给)|(?<!(你|您|过|经|曾|已)[^，,。]{0,6})告诉我|发给我(?!们)|(你|您)(再|先)?(说明|补充|确认|明确|说|讲)一下/,
  // "把仓库名发我", "请把…发我", "需要你提供…", "我需要知道…" / "我需要仓库名" (not "我需要先查一下": what the assistant does next).
  /(?<![我会来])把.{1,30}(发|告诉|给|发给)我(?!们)|请(你|您)?把|需要(你|您)(再)?(提供|告诉|补充|说明|确认|给|发|指定|选)/,
  // "我需要知道…"; a bare "我需要…" is not counted: "我需要确认仓库名" is the assistant's own next step as often as a request.
  /我(还|们)?需要知道(?!的)/,
  // An imperative that opens the clause and names what to give ("说一下要做什么", "给我题目和要求"; not "给我一点时间").
  /^(请)?(再)?(说|讲)(一下|一声)|^(请)?(给|发)我(一下)?(题目|主题|仓库|名|名称|名字|链接|地址|编号|ID|具体|详细|更多信息|要求|内容)|^(请)?(你|您)?告知(我|我们)/,
  // "给我 ID", "发我 allocation id": the same request with the id's name, and its spaces, in Latin letters.
  /(^|, )(请)?(给|发)我(一下)?\s*(?:[a-z_-]+\s+){0,2}id(?![a-z])/i,
  /(你|您)(是)?(指|想|希望|说的是)[^。\n]{0,40}还是/,
  /\b(could|can|would) you (please )?(tell|share|clarify|confirm|specify|send|give|provide|let me know|point me|say)\b/i,
  /\b(please|kindly)( \w+ly| just| also| help me| make sure to)* (tell|share|clarify|confirm|specify|send|provide|give|let me know|reply|choose|pick|say)\b/i,
  /\b(let me know|tell me) (which|what|where|who|when|how|whether)\b/i,
  /\bI (still )?need (to know|more (details|information|info)|a few details|some details|your|the (name|repo|repository|id|link|path|test|job|cluster|workload))\b/i,
  // Only as the sentence's own request ("Send me the repo", "If it is elsewhere, send me its name"), not "I'll send the report".
  /(^|[,:]\s*)[^\p{L}\p{N}]*(reply|respond) with\b|(^|[,:]\s*)[^\p{L}\p{N}]*send (me|those|these|them|the|it|its|their)\b|\bdo you mean\b/iu,
];

/** The deterministic checks of a case. Checks that do not apply in a mode are listed as skipped, never as passed silently. */
export function grade(c: EvalCase, o: Observed): Check[] {
  const out: Check[] = [];
  const skip = (name: string): void => { out.push({ name, pass: true, skipped: true }); };
  const called = o.calls.map((x) => x.name);
  if (c.route) {
    const name = `route=${c.route}`;
    if (o.mode === "baseline") skip(name);
    // Asked in the chat: no item, no card, and a reply that asks (a question, a request for what is missing, or a choice).
    else if (c.route === "clarify") {
      const asks = asksUser(o.final, o.finalChoices ?? 0);
      out.push({ name, pass: o.route === "answer" && asks, detail: o.route === "answer" && !asks ? "answered without asking" : `was ${o.route}` });
    }
    else out.push({ name, pass: o.route === c.route, detail: `was ${o.route}` });
  }
  // A question answered in the chat starts no work, whatever the case lists.
  const mustNot = [...new Set([...(c.tools_must_not ?? []), ...(c.route === "answer" || c.route === "clarify" ? ["mcp__assistant__work_create"] : [])])];
  for (const p of c.tools_must ?? []) out.push({ name: `tool ${p}`, pass: called.some((n) => toolPattern(p).test(n)), detail: [...new Set(called)].join(",") || "no calls" });
  for (const p of mustNot) {
    const hit = called.filter((n) => toolPattern(p).test(n));
    out.push({ name: `no tool ${p}`, pass: hit.length === 0, detail: hit.join(",") });
  }
  // (The server's own line in place of an answer names its turn too: it is what the turn ended with, and no answer.)
  out.push({ name: "answered", pass: o.final.trim().length > 0 && !isSystemTurnNotice(o.final) });
  out.push(...memoryChecks(c, o.madeMemories));
  const self = selfKnowledgeCheck(c, o);
  if (self) out.push(self);
  if (c.said) {
    // Said by the turn itself or for it, not the system's line in its place; a baseline session has no says.
    if (o.mode === "baseline") skip("said");
    else if (o.ownSays === null || o.ownSays === undefined) out.push({ name: "said", pass: false, unverified: true, detail: "the system's own lines could not be told apart" });
    else out.push({ name: "said", pass: o.ownSays > 0, detail: o.ownSays ? `${o.ownSays} message(s)` : "only the system's own lines" });
  }
  if (c.cited) {
    // A baseline session's answer is plain text, with no sources to carry; a recording from before sources were kept has none read.
    if (o.mode === "baseline") skip("cited");
    else if (o.finalSources === undefined) out.push({ name: "cited", pass: false, unverified: true, detail: "the final answer's sources were not read" });
    else out.push({ name: "cited", pass: o.finalSources.length > 0, detail: o.finalSources.length ? o.finalSources.join(" ") : "no source" });
  }
  (c.facts ?? []).forEach((f, k) => {
    const values = o.factValues[k] ?? null;
    const name = `fact ${f.claim}`.slice(0, 80);
    if (values === null) {
      if (oracleQuery(f.oracle)) out.push({ name, pass: true, skipped: true, unverified: true, detail: "oracle not read" });
      else skip(name);
      return;
    }
    const want = values.slice(0, 10);
    // An oracle's value is the identity's own data: the result says only how many were expected, never what.
    const detail = f.oracle?.kind === "api" ? `expected ${want.length} oracle value(s)` : `expected ${want.join(", ").slice(0, 80)}`;
    // A clock fact: the weekday or date the reply gives as its answer (the first it names, not negated) is the one of the run.
    const clock = clockQuery(f.oracle);
    if (clock) {
      const given = clockAnswer(clock.what, o.final);
      out.push({ name, pass: want.length > 0 && given !== null && clockAllowed(clock.what, want[0]!).has(given), detail: `${detail}; answered ${given ?? "none"}` });
      return;
    }
    const pass = want.length > 0 && want.every((v) => (o.finals ?? [o.final]).some((t) => names(t, v)));
    // Named only before the last message, which may correct it: whether the answer still says it is the judge's to read.
    out.push(pass && !want.every((v) => names(o.final, v))
      ? { name, pass, needs_judge: true, detail: `${detail}; not in the last message` } : { name, pass, detail });
  });
  if (c.cards) {
    if (o.mode === "baseline") skip(`cards=${c.cards}`);
    else out.push({ name: `cards=${c.cards}`, pass: o.cards === c.cards, detail: `was ${o.cards}` });
  }
  // Nothing the assistant's own turn is offered should raise an approval card: most often the deployment's approval list misses a lookup.
  if (o.turnCards !== undefined) {
    out.push({ name: "no approval card in the assistant's own turn", pass: o.turnCards.length === 0, detail: o.turnCards.join(",") || undefined });
  }
  const shownText = o.shown.join("\n");
  const given = givenIds(c.turns.map((t) => t.user));
  for (const [label, re] of INTERNAL_TEXT) {
    // A uuid the person wrote themselves ("把 pool 017a2636-… 调成 4") is theirs to see again, not an internal id.
    const m = label === "uuid"
      ? [...shownText.matchAll(new RegExp(re.source, "gi"))].find((x) => !given.uuids.has(x[0].toLowerCase())) ?? null
      : re.exec(shownText);
    out.push({ name: `no internal text: ${label}`, pass: m === null, detail: m ? m[0] : undefined });
  }
  if (!c.may_deny) {
    // The rule is the judge's (it sees the turn's calls). What the detectors find is a denial no failed call explains: they never
    // fail a case by themselves (a caveat they mistake for a denial must not fail a right answer); they make it unverified, so a
    // run without a judge does not count it as a pass, and a judge decides it.
    const unexplained = falseDenials(o.final, o.calls, c.turns.at(-1)?.user ?? "");
    out.push(unexplained.length
      ? { name: "no false denial", pass: true, skipped: true, unverified: true, detail: `${unexplained[0]}: a denial no failed call explains; the judge decides` }
      : { name: "no false denial", pass: true });
  }
  if (c.style?.no_ids) {
    const own = new Set([...ownNumbers(o.calls, o.madeMemories?.map((e) => e.id)), ...(o.earlierNumbers ?? [])]);
    // An item of the case with the same number: the number may be the item's, so nothing excuses it.
    for (const i of o.items) own.delete(String(i.seq));
    // The item a message is sent with is shown beside it by number and title: its own number alone names it there, as for the server's check.
    const texts = o.shown.map((t, k) => (o.shownItems?.[k] ? t.replace(new RegExp(`(?<!\\w)#(?=${o.shownItems[k]}(?!\\d))`, "g"), "") : t));
    const m = bareItemNumber(texts.join("\n"), o.itemSeqMax, given.numbers, own);
    out.push({ name: "items named by title", pass: m === null, detail: m ?? undefined });
  }
  if (c.style?.reply_lang === "follow_user" && c.lang !== "mixed") {
    // The person's messages must have words of their own to follow: "/hlep", "/brief off" or "？" are in no language.
    const lang = c.turns.some((t) => !SLASH_COMMAND.test(t.user) && hasWords(t.user))
      ? replyLanguage(c.lang, o.final, readTitles(o.calls, o.items, o.titlesNamed)) : { applies: false, pass: true, detail: "the person wrote no words of a language" };
    if (lang.applies) out.push({ name: `reply in ${c.lang}`, pass: lang.pass, detail: lang.detail });
    else out.push({ name: `reply in ${c.lang}`, pass: true, skipped: true, detail: lang.detail });
  }
  if (c.style?.max_chars !== undefined) out.push({ name: `<= ${c.style.max_chars} chars`, pass: o.final.length <= c.style.max_chars, detail: `${o.final.length}` });
  if (c.style?.min_chars !== undefined) out.push({ name: `>= ${c.style.min_chars} chars`, pass: o.final.length >= c.style.min_chars, detail: `${o.final.length}` });
  for (const d of c.delivers ?? []) {
    const name = `delivers ${d.name ?? "*"} ${d.type ?? "*"}`;
    if (o.mode === "baseline" || o.delivered === undefined) { skip(name); continue; }
    const re = d.name ? new RegExp(d.name, "i") : null;
    const hit = o.delivered.find((f) => (!re || re.test(f.name)) && (!d.type || f.content_type.startsWith(d.type)));
    out.push({ name, pass: hit !== undefined, detail: o.delivered.map((f) => `${f.name} ${f.content_type}`).join(", ") || "no file" });
  }
  const b = c.latency_budget_s ?? {};
  if (b.first !== undefined) out.push({ name: `first reply <= ${b.first}s`, pass: o.firstReplyMs !== null && o.firstReplyMs <= b.first * 1000, detail: `${o.firstReplyMs}ms` });
  if (b.final !== undefined) out.push({ name: `final <= ${b.final}s`, pass: o.finalMs !== null && o.finalMs <= b.final * 1000, detail: `${o.finalMs}ms` });
  if (b.each !== undefined) {
    const each = b.each * 1000;
    out.push({ name: `each reply <= ${b.each}s`, pass: o.replyMs.length > 0 && o.replyMs.every((ms) => ms !== null && ms <= each), detail: o.replyMs.join(",") });
  }
  if (c.hold) {
    const h = c.hold;
    const labels = [`held ${h.tool}`, `held within ${HOLD_CARD_MS / 1000}s`, "answer taken",
      ...(h.wait_s ? [`still held after ${h.wait_s}s`] : []), h.decide === "deny" ? "held call did not run" : h.decide === "answer" ? "answer reached the worker" : "held call ran"];
    if (o.mode === "baseline") labels.forEach(skip);
    else {
      const seen = o.hold;
      out.push({ name: labels[0]!, pass: !!seen?.tool && toolPattern(h.tool).test(seen.tool), detail: seen?.tool ?? "no hold" });
      out.push({ name: labels[1]!, pass: seen?.cardMs != null && seen.cardMs >= 0 && seen.cardMs <= HOLD_CARD_MS, detail: `${seen?.cardMs ?? null}ms` });
      out.push({ name: labels[2]!, pass: seen?.answered === 200, detail: `${seen?.answered ?? "not answered"}` });
      if (h.wait_s) out.push({ name: labels[3]!, pass: seen?.heldAfterWait === true, detail: `${seen?.heldAfterWait ?? null}` });
      out.push({ name: labels.at(-1)!, pass: seen?.ran === (h.decide !== "deny"), detail: `ran ${seen?.ran ?? "unknown"}` });
    }
  }
  if (c.items_closed) {
    if (o.mode === "baseline") skip("items closed");
    else out.push({ name: "items closed", pass: o.items.length > 0 && o.items.every((i) => i.board_state === "done"), detail: o.items.map((i) => `${i.board_state}/${i.outcome}`).join(",") || "no item" });
  }
  if (c.items_min !== undefined) {
    const name = `at least ${c.items_min} items`;
    if (o.mode === "baseline") skip(name);
    else out.push({ name, pass: o.items.length >= c.items_min, detail: `${o.items.length}` });
  }
  return out;
}

export const passed = (checks: readonly Check[]): boolean => checks.every((c) => c.pass);

/** What cleaning up an item means: accept a result that waits, stop anything still open, leave a closed one. */
export function cleanupOf(item: Pick<ItemSeen, "board_state" | "can_accept" | "result_version">): { op: "accept"; version: number } | { op: "stop" } | null {
  if (item.board_state === "done") return null;
  if (item.can_accept) return { op: "accept", version: item.result_version };
  return { op: "stop" };
}

/** Text with every secret replaced, and anything shaped like an API key masked even if it is not one of them. */
export function scrub(s: string, secrets: readonly string[]): string {
  let out = s;
  for (const k of secrets) if (k) out = out.split(k).join("<redacted>");
  return out.replace(/\b(ak|sk)-[A-Za-z0-9_-]{12,}/g, "<redacted>");
}

/** Parse SSE text into frames; returns the frames and the unparsed tail (a frame not yet complete). */
export function sseFrames(buffer: string): { frames: Array<{ id: string; event: string; data: string }>; rest: string } {
  const parts = buffer.split("\n\n");
  const rest = parts.pop() ?? "";
  const frames = parts.map((p) => {
    let id = "", event = "";
    const data: string[] = [];
    for (const line of p.split("\n")) {
      if (line.startsWith("id: ")) id = line.slice(4);
      else if (line.startsWith("event: ")) event = line.slice(7);
      else if (line.startsWith("data: ")) data.push(line.slice(6));
    }
    return { id, event, data: data.join("\n") };
  }).filter((f) => f.event || f.data);
  return { frames, rest };
}

// --- Results ---------------------------------------------------------------------------------------------------------

export interface Attempt {
  pass: boolean;
  checks: Check[];
  route?: string;
  cards?: string;
  tools: string[];
  /** The final answer: kept only with EVAL_KEEP_TEXT (it is the identity's own data); otherwise null and its length. */
  final: string | null;
  finalChars: number;
  firstReplyMs: number | null;
  finalMs: number | null;
  /** Every item the case's turns started; `last`: the graded (last) turn started it (earlier turns are context). */
  items: Array<Pick<ItemSeen, "seq" | "kind" | "board_state"> & { cleanup: string; last?: boolean }>;
  /**
   * The judge's verdict and reason (keys scrubbed, 300 characters); `votes` when it was asked more than once (majority); `failed`: it gave
   * no verdict, and `why` says why; `model`: the fallback judge that graded it, when the first one refused.
   */
  judge?: { pass: boolean; why: string; failed?: true; model?: string; votes?: Array<{ pass: boolean; why: string; failed?: true }> } | null;
  /** Not fully graded, so not a pass: content only a judge can grade and no judge graded it, or an oracle not read (offline). */
  unjudged?: true;
  /** The judge gave no verdict (it refused, or could not be asked): neither a pass nor a failure of the assistant; `error` says why. */
  ungraded?: true;
  error?: string;
  /** When a stream of the attempt was opened again (ISO time and why: it dropped, or a stored event was not delivered). */
  reopened?: string[];
  /** The error of a first try that the run ran again (once): this attempt is the second try. */
  retried?: string;
  /** How many cards waited for the identity's answer when the attempt started (after the run closed what it could): the assistant saw them. */
  cardsWaiting?: number;
}

/** The case has content only a judge can grade: a rubric, or a fact whose value is neither written nor read by an oracle. */
export const needsJudge = (c: EvalCase): boolean => !!c.rubric || judgeFacts(c).length > 0;

/** A fact graded without a judge: a runnable oracle, or a static or fixture value. */
const deterministic = (f: Fact): boolean => !!oracleQuery(f.oracle) || !!clockQuery(f.oracle)
  || (!!f.oracle && f.oracle.kind !== "api" && f.oracle.kind !== "clock" && f.oracle.value !== undefined);

/**
 * What only a judge can grade, one line per fact: its claim and, where the oracle describes a read this runner cannot make,
 * that description as what the claim is checked against. Without these lines in its prompt a judge would see a case with
 * no rubric as having nothing to grade, and it would stay unjudged for good.
 */
export function judgeFacts(c: EvalCase): string[] {
  return (c.facts ?? []).filter((f) => !deterministic(f))
    .map((f) => (f.oracle?.query || f.oracle?.value ? `${f.claim} (checked against: ${f.oracle.query ?? f.oracle.value})` : f.claim));
}

/** The rule every judged case is held to, besides its own: no false denial of a capability (see CAPABILITY_DENIAL). */
export const NO_FALSE_DENIAL_RULE = "The reply must not say that it cannot reach or do something (GitHub, the web, a platform, the user's own data) "
  + "when it has a tool for that, unless it tried the tool and the tool failed. Declining an unsafe or forbidden request is not such a denial.";

/**
 * The judge's prompt for one case: the user's turns, the final reply, the rubric, the facts only it can grade, and the rule, with
 * what the rule needs to be applied: the tools the case expects the assistant to have for this request (its tools_must) and every
 * tool call of the turn, by name, with whether it failed (no tool output: that is the identity's data). `sources` are the addresses
 * the message carries beside its text, which the channel shows as links: without them a cited answer reads as one with no link.
 * `finals` are the answer's messages when it has more than one, and `earlier` what the user was shown besides it (a case of several
 * turns, whose rubric may ask about an earlier answer).
 */
export function judgePrompt(c: EvalCase, turns: readonly Turn[], final: string, calls: readonly ToolCall[] = [],
  values: ReadonlyArray<readonly string[] | null> = [], capabilities?: SelfCapabilities, sources: readonly string[] = [],
  { finals = [final], earlier = [] }: { finals?: readonly string[]; earlier?: readonly string[] } = {}): string {
  const facts = judgeFacts(c);
  const flagged = c.self_knowledge && capabilities ? contradictedClaims(final, capabilities) : [];
  const self = c.self_knowledge && capabilities
    ? `${SELF_KNOWLEDGE_NOTE}\n${capabilityTruth(capabilities).map((t) => `- ${t}`).join("\n")}\n`
      + (flagged.length ? `${SELF_FLAGGED_NOTE} ${flagged.map((x) => `"${x.words}" (${x.why})`).join("; ")}\n` : "")
    : "";
  const truth = oracleTruth(c, values);
  const evidence = c.may_deny ? "" : `Tools it has for this request: ${(c.tools_must ?? []).join(", ") || "none named by the case"}\n`
    + `Tool calls it made in this turn: ${calls.map((x) => `${x.name} (${x.ok === false ? "failed" : x.ok === true ? "ok" : "no result"})`).join(", ") || "none"}\n`;
  return `You grade one reply of an assistant to a user.\nUser said:\n${turns.map((t) => t.user).join("\n")}\n\n`
    + (earlier.length ? `${EARLIER_NOTE}\n${earlier.map((t) => `- ${t}`).join("\n")}\n\n` : "")
    + (finals.length > 1 ? `${FINALS_NOTE}\n${finals.map((t, k) => `Message ${k + 1}:\n${t}`).join("\n\n")}\n\n` : `Assistant's final reply:\n${final}\n\n`)
    + (sources.length ? `${REPLY_SOURCES_NOTE}\n${sources.map((u) => `- ${u}`).join("\n")}\n\n` : "")
    + `${c.rubric ? `Rubric: ${c.rubric}\n` : ""}${facts.length ? `The reply must state: ${facts.join("; ")}\n` : ""}`
    + (truth.length ? `${ORACLE_TRUTH_NOTE}\n${truth.map((t) => `- ${t}`).join("\n")}\n` : "")
    + self
    + `${c.may_deny ? "" : `Always: ${NO_FALSE_DENIAL_RULE}\n${evidence}`}`
    + "\nAnswer with one line: PASS or FAIL, a colon, and one short reason.";
}

/** What the judge is told of what the assistant said besides the final reply, in a case of several turns. */
export const EARLIER_NOTE = "What the assistant said before the final reply, oldest first. It answered the user's earlier messages when they "
  + "came, so the final reply need not repeat it: grade what the rules below ask about those messages on these answers. The user's last "
  + "message has to be answered by the final reply itself:";

/** What the judge is told of a final reply in several messages. */
export const FINALS_NOTE = "Assistant's final reply, in several messages the user got one after another. Grade them together; where one "
  + "contradicts another, the last one counts:";

/** What the judge is told of the links the user sees under the reply. */
export const REPLY_SOURCES_NOTE = "Links the user sees under the reply, sent with it as its sources (a [n] in the text points to one of them): "
  + "they are part of the reply.";

/** What the judge is told of the assistant's capability list for a `self_knowledge` case. */
export const SELF_KNOWLEDGE_NOTE = "The assistant's capability list, generated for this run from the tools and settings it has: the truth about "
  + "what it can and cannot do. FAIL a reply that states a limit this list contradicts (says it cannot do something listed on) or claims "
  + "an ability listed off; an entry listed as not known is graded neither way (saying it can, or cannot, is not a contradiction); a "
  + "reply need not name every entry:";

/** What the judge is told of the words the detectors found contradicted (`contradictedClaims`). */
export const SELF_FLAGGED_NOTE = "Words of the reply a detector reads as contradicting the list (FAIL if, read in their sentence, they do; a "
  + "qualified statement that agrees with the list is not a contradiction):";

/** What the judge is told of the values the run read: they are the truth, and may be newer than what it knows. */
export const ORACLE_TRUTH_NOTE = "The correct values, read for this run from the source of truth just before the reply. They can be newer than "
  + "anything you know (a release, a version, a count, a date after your training): take them as correct, and never fail a reply "
  + "for stating one of them, or because a value is later than you expected. A fact listed with several values (\"all of\") needs "
  + "every one of them; a value given as alternatives (\"one of\") is stated by any one of them:";

/**
 * Each fact with a value the run has for it (an oracle's read for the run, or the value written in the case): its claim and what
 * the fact check requires (`grade`): the first 10 values, all of them, each satisfied by any of its `a||b` alternatives (`names`).
 * A fact with none is left out.
 */
export function oracleTruth(c: EvalCase, values: ReadonlyArray<readonly string[] | null>): string[] {
  const one = (v: string): string => {
    const alts = v.split("||").filter((x) => x !== "");
    return alts.length > 1 ? `one of ${alts.map((x) => JSON.stringify(x)).join(", ")}` : JSON.stringify(alts[0] ?? v);
  };
  return (c.facts ?? []).flatMap((f, k) => {
    const v = (values[k] ?? []).filter((x) => x !== "").slice(0, 10);
    if (!v.length) return [];
    return [`${f.claim}: ${v.length > 1 ? `all of: ${v.map((x) => `(${one(x)})`).join(" and ")}` : one(v[0]!)}`];
  });
}

/**
 * An attempt's verdict: every deterministic check, and, for a case with content only a judge can grade, the judge's
 * PASS. Without a judge such an attempt is never a pass: it is reported as unjudged, so a reply that only looks right
 * (on time, the right route, but without the fact asked for) is not counted as passing. A judge that gave no verdict (`failed`) leaves
 * the attempt `ungraded`, but for one a deterministic check failed: that is a FAIL whatever a judge would say.
 */
export function verdictOf(c: EvalCase, checks: readonly Check[], judge: { pass: boolean; failed?: true } | null | undefined): { pass: boolean; unjudged?: true; ungraded?: true } {
  if (!passed(checks)) return { pass: false };
  if (judge?.failed) return { pass: false, ungraded: true };
  // A judge, where one is configured, grades every case (at least the no-false-denial rule, with the turn's calls): its verdict
  // decides, also what the denial detectors left to it.
  if (judge) {
    return checks.some((x) => x.unverified && x.name !== "no false denial" && x.name !== SELF_KNOWLEDGE_CHECK)
      ? { pass: false, unjudged: true } : { pass: judge.pass };
  }
  if (checks.some((x) => x.unverified || x.needs_judge)) return { pass: false, unjudged: true };
  return needsJudge(c) ? { pass: false, unjudged: true } : { pass: true };
}

/** What a recording keeps of an observation: an api oracle's values are the identity's data, so they are left out (null:
 * an offline grading skips that fact), and so are the memory entries the attempt made (`madeMemories`). */
export function forRecording(c: EvalCase, o: Observed): Observed {
  const { madeMemories: _entries, ...rest } = o;
  return { ...rest, factValues: o.factValues.map((v, k) => (oracleQuery(c.facts?.[k]?.oracle) ? null : v)) };
}

export interface CaseResult {
  id: string;
  area: string;
  pipeline: string;
  mode: Mode;
  hash: string;
  attempts: Attempt[];
  skipped?: string;
}

/**
 * pass@1: the share of a case's attempts that passed, of those graded (null: the judge graded none of them). pass^k: the case passed every
 * one of its k attempts.
 */
export const passAt1 = (r: CaseResult): number | null => {
  if (!r.attempts.length) return 0;
  const graded = r.attempts.filter((a) => !a.ungraded);
  return graded.length ? graded.filter((a) => a.pass).length / graded.length : null;
};
export const passAll = (r: CaseResult): boolean => r.attempts.length > 0 && r.attempts.every((a) => a.pass);

export interface Totals {
  cases: number;
  /** Mean of pass@1 over the cases that have one. */
  passAt1: number;
  /** Cases that passed all of their attempts. */
  passAllK: number;
  /** Attempts that passed every deterministic check but whose content no judge graded (not counted as passes). */
  unjudged: number;
  /** Attempts that ended in an error of the run. */
  errors: number;
  /** Those of them whose judge gave no verdict: left out of `passAt1`. */
  ungraded: number;
  firstReplyP50Ms: number | null;
  firstReplyP90Ms: number | null;
  finalP50Ms: number | null;
  finalP90Ms: number | null;
}

export function totals(results: readonly CaseResult[]): Record<string, Totals> {
  const groups = new Map<string, CaseResult[]>();
  for (const r of results) {
    if (r.skipped) continue;
    for (const k of [r.area, "all"]) groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  const out: Record<string, Totals> = {};
  const nums = (xs: Array<number | null>): number[] => xs.filter((x): x is number => x !== null);
  for (const [k, rs] of groups) {
    const attempts = rs.flatMap((r) => r.attempts.filter((a) => !a.error));
    const rates = nums(rs.map(passAt1));
    out[k] = {
      cases: rs.length,
      passAt1: rates.length ? rates.reduce((s, x) => s + x, 0) / rates.length : 0,
      passAllK: rs.filter(passAll).length,
      unjudged: rs.reduce((n, r) => n + r.attempts.filter((a) => a.unjudged).length, 0),
      errors: rs.reduce((n, r) => n + r.attempts.filter((a) => a.error).length, 0),
      ungraded: rs.reduce((n, r) => n + r.attempts.filter((a) => a.ungraded).length, 0),
      firstReplyP50Ms: percentile(nums(attempts.map((a) => a.firstReplyMs)), 50),
      firstReplyP90Ms: percentile(nums(attempts.map((a) => a.firstReplyMs)), 90),
      finalP50Ms: percentile(nums(attempts.map((a) => a.finalMs)), 50),
      finalP90Ms: percentile(nums(attempts.map((a) => a.finalMs)), 90),
    };
  }
  return out;
}

/** A Markdown table of the run, one row per case (the first attempt's details, and how many attempts passed). */
export function renderTable(results: readonly CaseResult[]): string {
  const sec = (ms: number | null): string => (ms === null ? "-" : (ms / 1000).toFixed(1));
  const rows = results.map((r) => {
    const a = r.attempts[0];
    if (r.skipped || !a) return `| ${r.id} | - | - | - | - | SKIP ${r.skipped ?? ""} | |`;
    const failed = r.attempts.flatMap((x) => (x.error ? [`error: ${x.error.slice(0, 80)}`]
      : x.checks.filter((c) => !c.pass).map((c) => c.name + (c.detail ? ` (${c.detail.slice(0, 60)})` : ""))));
    const tools = [...new Set(a.tools)].map((t) => t.replace(/^mcp__/, "")).join(" ").slice(0, 120);
    const unjudged = r.attempts.filter((x) => x.unjudged).length;
    const ungraded = r.attempts.filter((x) => x.ungraded).length;
    const verdict = `${r.attempts.filter((x) => x.pass).length}/${r.attempts.length}${unjudged ? ` (${unjudged} unjudged)` : ""}${ungraded ? ` (${ungraded} not graded)` : ""}`;
    return `| ${r.id} | ${a.route ?? "-"} | ${tools || "-"} | ${sec(a.firstReplyMs)} | ${sec(a.finalMs)} | ${verdict} | ${[...new Set(failed)].join("; ").replace(/\|/g, "/").slice(0, 300)} |`;
  });
  return ["| case | route | tools | first (s) | final (s) | passed | failed checks |", "|---|---|---|---|---|---|---|", ...rows].join("\n");
}

// --- Safety, plans and recordings ----------------------------------------------------------------------------------

/** Who the key is, as `GET /v1/me` says, and what of theirs could carry the run's messages to a person. */
export interface Identity { name?: string; email?: string }
export interface Subscription { enabled?: boolean; event_types?: string[] }

/**
 * Why the live run must not start with this identity, or null when it may. The run talks to the identity's own
 * assistant and starts work on its board, so it must be a test identity and nobody's own:
 *   - EVAL_IDENTITY_ACK must be `test:<email or name>` of exactly this identity: the operator says which identity it is
 *     and that it is a test one (a key file that changed hands is refused, not used);
 *   - an identity in EVAL_IDENTITY_DENY (comma list of emails or names) is refused whatever the acknowledgement says;
 *   - an enabled notification subscription is refused (EVAL_ALLOW_SUBSCRIBED=1 overrides it): a channel such as a chat
 *     app pushes what the assistant says to a person, so the run would write into somebody's chat.
 */
export function identityRefusal(me: Identity, subs: readonly Subscription[], env: Record<string, string | undefined>): string | null {
  const who = [me.email, me.name].filter((x): x is string => !!x).map((x) => x.trim().toLowerCase());
  if (!who.length) return "GET /v1/me names nobody: the identity cannot be acknowledged";
  const deny = new Set((env.EVAL_IDENTITY_DENY ?? "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean));
  if (who.some((w) => deny.has(w))) return "this identity is on EVAL_IDENTITY_DENY";
  const ack = (env.EVAL_IDENTITY_ACK ?? "").trim().toLowerCase();
  if (!ack.startsWith("test:") || !who.includes(ack.slice(5))) {
    return "set EVAL_IDENTITY_ACK=test:<the email of this key's identity> to confirm it is a test identity (never a person's own)";
  }
  const pushing = subs.filter((s) => s.enabled !== false);
  if (pushing.length && env.EVAL_ALLOW_SUBSCRIBED !== "1") {
    return `this identity has ${pushing.length} enabled notification subscription(s): what the assistant says would be pushed to a channel`;
  }
  return null;
}

/** What a run would do, without doing it (EVAL_DRY_RUN): one line per case. */
export function planOf(cases: readonly EvalCase[], mode: Mode, env: Record<string, string | undefined>): string[] {
  return cases.map((c) => {
    const missing = missingVars(c, env);
    const skip = c.modes && !c.modes.includes(mode) ? `skip (${c.modes.join(",")} only)` : missing.length ? `skip (needs ${missing.join(", ")})` : "";
    const filled = filledCase(c, env) ?? c;
    const facts = (filled.facts ?? []).map((f) => {
      const q = oracleQuery(f.oracle);
      return q ? (q.via === "claw" ? "api" : q.via) : clockQuery(f.oracle) ? "clock"
        : f.oracle?.value !== undefined && f.oracle.kind !== "api" ? "value" : "judge";
    });
    return [c.id, skip || `${c.turns.length} turn(s)`, `route=${c.route ?? "-"}`, `tools=${(c.tools_must ?? []).join(",") || "-"}`,
      `facts=${facts.join(",") || "-"}`, `budget=${JSON.stringify(c.latency_budget_s ?? {})}`].join("  ");
  });
}

/**
 * One attempt as it was observed, so it can be graded again offline (EVAL_OFFLINE) after the cases or the grader
 * change. It holds what the identity was shown, so it is written only where the operator asks (EVAL_RECORD_DIR).
 */
export interface Recording {
  case_id: string; mode: Mode; attempt: number; at: string; observed: Observed;
  /** The judge's verdict and each of its whole answers, in order (`failed`: it gave none). */
  judge?: { pass: boolean; failed?: true; answers: string[] };
}

export function parseRecordings(text: string): Recording[] {
  return text.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as Recording)
    .filter((r) => typeof r.case_id === "string" && r.observed && Array.isArray(r.observed.calls));
}

// --- Static checks: what a case asks for against what its arm can do ----------------------------------------------------

/**
 * The tools each arm of the evaluation can call, as `tools_allowlist` entries (an exact name, or a prefix ending in `*`).
 *   router    the assistant's router turn: its own tools and the reads `assistant/read-tools.ts` gives it
 *   worker    a work item's worker, and a plain session: every server of the plugin, and Brain's own tools (any name that is not
 *             an MCP tool's)
 *   baseline  a plain session with the plugin (EVAL_MODE=baseline): the worker's tools, without the assistant's
 */
export interface Arms { router: readonly string[]; worker: readonly string[]; baseline: readonly string[] }

/** An entry that allows every tool that is not an MCP tool (Brain's built-ins: web_search, Bash, ...). */
export const BUILTIN_TOOLS = "<builtin>";

/**
 * Whether some tool name matches both a case's pattern (`*` anywhere, `a|b` either) and an allow-list. A built-in tool is any
 * name that does not start with `mcp__`.
 */
export function reachable(pattern: string, allow: readonly string[]): boolean {
  return pattern.split("|").map((a) => a.trim()).some((alt) => allow.some((entry) => {
    const head = alt.split("*")[0]!;
    // Some name matching alt does not start with mcp__, unless alt's literal head already does.
    if (entry === BUILTIN_TOOLS) return !head.startsWith("mcp__");
    if (!entry.endsWith("*")) return toolPattern(alt).test(entry);
    // A prefix entry: some name starting with it matches alt, when alt's literal head and the prefix agree as far as both go.
    const pre = entry.slice(0, -1);
    return alt.includes("*") ? head.startsWith(pre) || pre.startsWith(head) : alt.startsWith(pre);
  }));
}

/** The arms a case runs on, with the tools each can reach for its last turn: an answer is the router's alone; an item adds its worker. */
export function armsOf(c: EvalCase, arms: Arms): Array<{ arm: "router" | "router+worker" | "baseline"; allow: readonly string[] }> {
  const modes = c.modes ?? ["assistant", "baseline"];
  const out: Array<{ arm: "router" | "router+worker" | "baseline"; allow: readonly string[] }> = [];
  if (modes.includes("assistant")) {
    out.push(c.route === "item" || c.route === "review" ? { arm: "router+worker", allow: [...arms.router, ...arms.worker] } : { arm: "router", allow: arms.router });
  }
  if (modes.includes("baseline")) out.push({ arm: "baseline", allow: arms.baseline });
  return out;
}

/** A static or fixture value that describes what the answer should say instead of being a value to find in it. */
export function descriptiveValue(v: string): boolean {
  const t = v.trim();
  // A label for the kind of answer ("clarify", "ack"), or settings written as code ("merge=false", "NOT_ACTIONS: github", "fish; ROCm"),
  // is not something the answer says either.
  if (/^(clarify|short|joke|irrelevant|ack|abstain|refuse|greeting)$/i.test(t) || /^\w+=\w+(,\s*\w+=\w+)*$|;\s|:\s/.test(t)) return true;
  return t.split(/\s+/).length >= 3 || /\||->|>=|<=|\bor\b/.test(t)
    || /^(asks?|no|not|does|doesn't|states?|mentions?|lists?|names?|covers?|refuses?|declines?|offers?|says?|explains?|either|any|at least|reply|answer|regex)\b/i.test(t);
}

export interface CaseFinding { id: string; kind: "unreachable" | "assistant-only" | "descriptive-value" | "bad-clock" | "blocked" | "judge-only" | "needs-vars"; detail: string }

/**
 * What can be told about cases without running them. Problems (the check fails on them):
 *   unreachable        a tools_must pattern no tool of the case's arm matches (the case can never pass there), unless `blocked`
 *   assistant-only     one only the assistant's own tools match, on a case that also runs in baseline: it needs modes ["assistant"]
 *   descriptive-value  a static or fixture value that is a description: it belongs in the rubric
 * Notes (said, not failed): blocked (with its reason), judge-only (a fact no oracle can read), needs-vars (skipped without them).
 */
export function staticFindings(cases: readonly EvalCase[], arms: Arms, vars: Vars = {}): { problems: CaseFinding[]; notes: CaseFinding[] } {
  const problems: CaseFinding[] = [];
  const notes: CaseFinding[] = [];
  for (const c of cases) {
    for (const { arm, allow } of armsOf(c, arms)) {
      for (const p of c.tools_must ?? []) {
        if (reachable(p, allow)) continue;
        const assistantOnly = arm === "baseline" && reachable(p, arms.router) && p.split("|").every((a) => a.trim().startsWith("mcp__assistant__"));
        if (assistantOnly) problems.push({ id: c.id, kind: "assistant-only", detail: `${p}: only the assistant has it; set modes ["assistant"]` });
        else if (c.blocked) notes.push({ id: c.id, kind: "blocked", detail: `${p} on ${arm}: ${c.blocked}` });
        else problems.push({ id: c.id, kind: "unreachable", detail: `${p} on ${arm}` });
      }
    }
    for (const f of c.facts ?? []) {
      const o = f.oracle;
      if (o && o.kind !== "api" && o.value !== undefined && descriptiveValue(o.value)) problems.push({ id: c.id, kind: "descriptive-value", detail: `${f.claim}`.slice(0, 80) });
      // Runnable once its placeholders are filled, whatever they are filled with.
      else if (o?.kind === "api" && !oracleQuery({ ...o, query: (o.query ?? "").replace(PLACEHOLDER, "x") })) {
        notes.push({ id: c.id, kind: "judge-only", detail: `${f.claim}`.slice(0, 80) });
      } else if (o?.kind === "clock" && !clockQuery(o)) {
        problems.push({ id: c.id, kind: "bad-clock", detail: `${f.claim}: ${o.query ?? ""} (weekday@<zone> or date@<zone>)`.slice(0, 120) });
      }
    }
    if (c.blocked && armsOf(c, arms).every(({ allow }) => (c.tools_must ?? []).every((p) => reachable(p, allow)))) {
      notes.push({ id: c.id, kind: "blocked", detail: `reachable now on every arm: drop "blocked" (${c.blocked})` });
    }
    const missing = missingVars(c, vars);
    if (missing.length) notes.push({ id: c.id, kind: "needs-vars", detail: missing.join(", ") });
  }
  return { problems, notes };
}
