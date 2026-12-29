// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The router's tools that act for the person: start or restart a review, answer a held write, set the review mode, and
 * have a channel run one of its own settings. Offered only with `CLAW_ASSISTANT_TOOLS=on`.
 *
 * What a model says is never what lets these act. Each one asks two things of the database, in code:
 *
 *  - the person is behind this turn: the turn answers a message the route recorded as carried by an identity-provider
 *    token (`inbound.ts`), received at most `CLAW_ASSISTANT_ATTENDED_TTL_SEC` ago. A turn a worker's report started has
 *    no such message, and neither has one sent with a key, which any sandbox of the user holds;
 *  - what it names was named by the person: a pull request's number is in their message (a follow-up that names none takes it from
 *    the message of theirs before it, `requestFollowedUp`), a reviewer is them or someone
 *    the channel listed beside the message with a Claw user id, a repository or a model is in the message (or, for a
 *    repository, one the channel or their recent reviews use). Text from reports or recalled items is not their message.
 *
 * Two acts are never read from a sentence at all, since a misreading there merges a pull request or changes a setting: letting a
 * held write through needs the person's message to be the exact command `批准 #<ref>` / `approve #<ref>` naming it (or the card's
 * button), and a channel action runs at once only when the message is its command typed whole; otherwise it is put to the person
 * as that command with a button, and runs only when they press it. So `merge=true` on a review this router starts or restarts does
 * not merge by itself for a person whose review mode is `high_risk_confirm`: the review's session holds its merge for their confirmation
 * (`config.merge_needs_confirmation`), which only that command or the card's button gives. A person who chose `fully_auto` asked for
 * merges nobody confirms, and their own sentence is enough: the review merges once it approves, held only by what
 * holds any of their reviews (the repository's own requirements, CI, open threads, an earlier hold of the same commit), and only while they keep that mode
 * (`config.started_by_assistant`). A review of someone else's account is not started here: it is handed to the person's channel
 * (`handOffReview`), which starts it as a review asked of that person, merging as their own review setting says.
 *
 * Everything past that is the review's own gates, which these call rather than repeat: creating, stopping and restarting
 * a review item is `review-items.ts`; answering a held write is the decision route's own `decideConfirmation`
 * (`github-review/mcp.ts`), whose `decide` checks the head commit and every gate again.
 */
import pino from "pino";
import { IDENTITY_TOKEN_METHOD } from "../auth/identity-token.js";
import type { UserInfo } from "../auth/models.js";
import { readTrustedSessionCredentials } from "../auth/session-credentials.js";
import { CLAW_GITHUB_REVIEW_ENABLED } from "../config.js";
import { parsePrRef, type PrRef } from "../github-review/github.js";
import { readGithubReviewSettings } from "../github-review/settings.js";
import { decideConfirmation, githubReviewService } from "../github-review/mcp.js";
import { DEFAULT_REVIEW_MODE, getReviewMode, setReviewMode, type DecidedVia } from "../github-review/store.js";
import { db, inTransaction, type Querier } from "../infra/db.js";
import { deterministicEventId, enqueue, kickDelivery } from "../notifications/outbox.js";
import { recordActionConfirm } from "./outbound.js";
import { confirmationRef } from "./prompts.js";
import { REVIEW_HANDOFF_ACTION, type AssistantActionPayload, type AssistantReviewHandoff } from "../notifications/assistant-events.js";
import {
  CONTEXT_STRING_MAX, decidedViaOf, parseChannelContext, turnMessage, type AttendedVia, type ChannelPerson, type TurnMessage,
} from "./inbound.js";
import {
  parseRestartRequest, parseReviewRequest, recordReviewHandoff, REQUESTER_NOTE_MAX_CHARS, restartReview, ReviewItemRefused,
  reviewItemsEnabled, REVIEWS_STARTED_AT_ONCE, startReviews,
} from "./review-items.js";
import type { AssistantTokenClaims } from "./token.js";
import { commandLanguageOf, typedCommand } from "./typed-commands.js";
import { assertLiveRun, attendedTurn, ToolRefused } from "./tools.js";
import { attachRefOf, ownAttachRef } from "./devenv-tools.js";
import { resolveWorkItemNow } from "./work-items.js";
import { modelChoiceOn } from "./model-choice.js";
import { voidStreamedSay } from "./router-speed.js";
import { dropHeldSays } from "./say-hold.js";
import { pullStates, type PullState } from "./pr-state.js";
import { routeToSurface } from "../notifications/surfaces.js";

export { confirmationRef };

const logger = pino({ name: "assistant-review-tools" });

/**
 * Which message a review_start answers, as the messages table keys it (`claw_assistant_messages`, primary key session and message id):
 * a message id alone (`claw-<ms>`) is unique only within its session.
 */
export function requestKey(claims: Pick<AssistantTokenClaims, "sid" | "mid">): string {
  return `${claims.sid}/${claims.mid}`;
}

/**
 * The user's own reviews of every one of `prs` that a turn answering message `messageKey` (`requestKey`) started (`request_message`), or null when any
 * is missing. One transaction starts all of a call's reviews, so it is all or none.
 */
export async function startedFor(userId: string, messageKey: string, prs: readonly PrRef[]): Promise<Array<{ item_id: string; seq: number; pr: string }> | null> {
  const rows = (await db.query(
    `SELECT item_id, seq, params->'pr'->>'owner' AS owner, params->'pr'->>'repo' AS repo, params->'pr'->>'number' AS number
       FROM claw_work_items
      WHERE user_id = $1 AND kind = 'review' AND params->>'request_message' = $2
      ORDER BY created_at DESC`,
    [userId, messageKey],
  )).rows as Array<{ item_id: string; seq: number; owner: string; repo: string; number: string }>;
  const out: Array<{ item_id: string; seq: number; pr: string }> = [];
  for (const pr of prs) {
    const hit = rows.find((r) => r.owner.toLowerCase() === pr.owner.toLowerCase() && r.repo.toLowerCase() === pr.repo.toLowerCase()
      && r.number === String(pr.number));
    if (!hit) return null;
    out.push({ item_id: hit.item_id, seq: Number(hit.seq), pr: `${pr.owner}/${pr.repo}#${pr.number}` });
  }
  return out;
}

/** The ways out of this module, so a test can stand in for what lies beyond the HTTP boundary of each. */
export const reviewToolPorts = {
  startedFor,
  startReviews,
  restartReview,
  /** The decision route's own function (`decideConfirmation`), with the process's review service, not a copy of it. */
  decide: (userId: string, id: string, decision: "allow" | "deny", via: DecidedVia | null, guard?: (q: Querier) => Promise<void>) =>
    decideConfirmation(githubReviewService(), db, userId, id, decision, via, guard),
  kick: (): Promise<void> => kickDelivery(),
  /** Where each pull request a review request names stands on GitHub (open, merged, closed), read as the person (`pr-state.ts`). */
  pullStates: (userId: string, sessionId: string, prs: readonly PrRef[]): Promise<PullState[]> => pullStates(userId, sessionId, prs),
  /** Takes back what the turn streamed of a say (`router-speed.ts`). */
  voidStreamedSay: (sessionId: string, messageId: string | undefined, reason: string): Promise<void> =>
    voidStreamedSay(sessionId, messageId, reason),
};

/**
 * One review_start may name as many pull requests as one request for reviews (`MAX_REVIEWS_PER_REQUEST`): the first ten start, the rest
 * wait for a slot. A literal, since review-items.js may not be initialised yet when this module is (they import each other); a test holds
 * the two equal.
 */
export const MAX_PRS = 30;
/** At most this many people are offered when the message names no reviewer alone. */
const MAX_REVIEWER_CANDIDATES = 5;
/** How long after the person's request their answer naming the reviewer (`确认 <name>`), or a follow-up, is still about it. */
const REQUEST_WINDOW = "10 minutes";
/** How many of their messages may stand between a request and the reply or the follow-up that is about it. */
const MESSAGES_SKIPPED_MAX = 5;
const ACTION_ARGS_MAX = 200;
/** How far back a repository the user reviewed in counts as one they meant when they give only a number. */
const RECENT_REPO_WINDOW = "7 days";
export const LOOSER_MODE = "fully_auto";
export const REVIEW_MODES_SETTABLE = ["high_risk_confirm"] as const;

function requireRouter(claims: AssistantTokenClaims): void {
  if (claims.role !== "router") throw new ToolRefused("not_allowed", `this tool is for the router, not the ${claims.role}`);
}

/** The review tools need the reviews: a deployment without them has no confirmations, modes or review items to act on. */
function requireReviews(items = false): void {
  if (!CLAW_GITHUB_REVIEW_ENABLED || (items && !reviewItemsEnabled())) {
    throw new ToolRefused("reviews_off", "reviews cannot be started from the assistant on this deployment: tell the user");
  }
}

/**
 * The requester as the review service asks of a signed-in caller (`startReviews`): the person's message stands for the sign-in,
 * so the service classifies it exactly as it would the request (an identity-provider token; a service's only if it is still
 * an allowed one), and the review session gets the credentials the requester's own messages gave their assistant.
 */
async function requesterSignedIn(q: Querier, routerSid: string, userId: string, message: TurnMessage, via: AttendedVia): Promise<{
  user: UserInfo; method: string;
}> {
  const router = (await q("SELECT config FROM claw_sessions WHERE session_id = $1", [routerSid])).rows[0] as { config: unknown } | undefined;
  const creds = readTrustedSessionCredentials(router?.config);
  return {
    user: {
      userId, userName: message.userName ?? userId, roles: [], platformKey: creds.platformKey, virtualKey: creds.llmApiKey,
      ...(via.kind === "service" ? { delegation: { clientId: via.client_id, actorSub: via.act_sub } } : {}),
    },
    method: IDENTITY_TOKEN_METHOD,
  };
}

/**
 * What the review service asks again in the transaction that writes: the turn is still live and still answers the person's
 * fresh, signed-in message (`attendedTurn`). A turn the person interrupted while the service checked GitHub writes nothing.
 */
function stillActing(claims: AssistantTokenClaims, userId: string): (q: Querier) => Promise<void> {
  return async (q) => {
    if ((await attendedTurn(q, claims)).userId !== userId) throw new ToolRefused("turn_not_live", "the session changed hands");
  };
}

/** The review service's answer, as the tool's: its code, words and data, so the router reads what the interface said. */
async function asTool<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof ReviewItemRefused) throw new ToolRefused(err.code, err.message, err.data);
    throw err;
  }
}


// --- Grounding: pure, so the evaluation and the tests ask the same question the tools do ------------------------

const lower = (s: string): string => s.toLowerCase();

/** Whether the number stands on its own in the text: `224`, `#224`, `224可以合入`, a pull request URL; not `1224` or `2240`. */
export function mentionsNumber(text: string, n: number): boolean {
  return new RegExp(`(?<![0-9])${n}(?![0-9])`).test(text);
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Whether the repository is one the person meant: named in the message, or, when the message names none, the one repository
 * it can only be: the channel's own, or else the one they reviewed in lately. Two candidates and a bare number name neither.
 */
export function repoGrounded(text: string, pr: Pick<PrRef, "owner" | "repo">, channelRepos: readonly string[], recentRepos: readonly string[]): boolean {
  const full = lower(`${pr.owner}/${pr.repo}`);
  const t = lower(text);
  // The whole name, not the start of a longer one: `PrimusClaw` is not named by `PrimusClaw-fork`, `PrimusClaw.old` or `PrimusClaw..old`.
  // A bare name counts unless it is written under an owner (`other/PrimusClaw` names another owner's repository).
  const whole = (name: string, before: string) =>
    new RegExp(`(?<![${before}])${escapeRe(name)}(?![a-z0-9_-]|\\.+[a-z0-9_-])`).test(t);
  if (whole(full, "a-z0-9_.-") || whole(lower(pr.repo), "a-z0-9_./-")) return true;
  const candidates = new Set((channelRepos.length ? channelRepos : recentRepos).map(lower));
  return candidates.size === 1 && candidates.has(full);
}

/**
 * Whether the text points at a work item by its number: `#12`, not `#123`, not `repo#12`, and not `PR #12` or
 * `pull request #12` (a pull request, whatever item has that number).
 */
export function mentionsItem(text: string, seq: number): boolean {
  // What comes before each `#` is read backwards from it, as a lookbehind, so a long message is read once and not once per `#`. Only
  // the pull-request word is read case aside (`(?i:`), not the number.
  const pullRequestWord = String.raw`(?i:\bprs?|\bpull(?:\s+request)?|拉取请求|合并请求)[\s:：]*#`;
  return new RegExp(`(?<![A-Za-z0-9_.-])#(?<!${pullRequestWord})${seq}(?![0-9])`).test(text);
}

/**
 * Whether a model was asked for by name: one of the words that make its id (`opus` of `claude-opus-4-8`, `sonnet`, `gpt`)
 * is in the message. Version digits and one-letter parts say nothing on their own.
 */
export function modelGrounded(text: string, model: string): boolean {
  const t = lower(text);
  return lower(model).split(/[^a-z0-9]+/).some((part) => /^[a-z][a-z0-9]{2,}$/.test(part) && t.includes(part));
}

const HAN = /\p{Script=Han}/u;

/** The words of a text, lower-cased, where they stand: runs of letters and digits, a run of Chinese apart from the letters around it. */
const WORD = /\p{Script=Han}+|(?:(?!\p{Script=Han})[\p{L}\p{N}])+/gu;
/** What may stand between words written as one name: spaces and the marks names and addresses are written with ("Quinn, Reed", "reed.quinn"). */
const NAME_GAP = /^[\s,.\uFF0C\u3001\u00B7_@'\u2019-]*$/u;
/** A name of up to this many words is matched in any order of them; a longer one as written and reversed. */
const NAME_ORDERS_MAX_WORDS = 4;

const flat = (s: string): string => lower(s).replace(/[^\p{L}\p{N}]+/gu, "");

function orders(words: string[]): string[][] {
  if (words.length > NAME_ORDERS_MAX_WORDS) return [words, [...words].reverse()];
  if (words.length <= 1) return [words];
  return words.flatMap((w, i) => orders([...words.slice(0, i), ...words.slice(i + 1)]).map((rest) => [w, ...rest]));
}

/**
 * Every way a message may name this person, flattened (lower case, no spaces or marks): each word of their name, and its words run
 * together in any order ("Quinn, Reed": `quinn`, `reed`, `quinnreed`, `reedquinn`), with or without a bracketed part; their user id; their email
 * and the part of it before the `@` ("reed.quinn": `reedquinn`); and each alias the channel gave. Two letters at least, three for an address's
 * local part.
 */
export function personHandles(p: ChannelPerson): string[] {
  const out = new Set<string>();
  const add = (s: string, min = 2): void => {
    const f = flat(s);
    if (f.length >= min) out.add(f);
  };
  for (const variant of new Set([p.name, p.name.replace(/[(（[【][^)）\]】]*[)）\]】]/gu, " ")])) {
    const words = [...lower(variant).matchAll(WORD)].map((m) => m[0]);
    for (const w of words) add(w);
    for (const o of orders(words)) add(o.join(""));
  }
  for (const h of [p.user_id ?? "", p.email ?? "", ...(p.aliases ?? [])]) {
    add(h);
    if (h.includes("@")) add(h.split("@")[0], 3);
  }
  return [...out];
}

/**
 * Where in the text a handle (`personHandles`) is written, as [start, end) spans of the lower-cased text. A Chinese one anywhere, since
 * a Chinese name runs into the words around it ("请赵子安帮我"); any other only as whole words, written as one ("quinnreed") or with spaces
 * or marks between them ("Quinn, Reed", "reed.quinn"), so `Reed` is not named by `Reedy`, nor by `quinnreed`, and Latin letters next to Chinese
 * still stand on their own ("请Quinn, Reed帮我").
 */
function handleSpans(x: ReadText, h: string, max = Infinity): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  if (/^\p{Script=Han}+$/u.test(h)) {
    for (let i = x.t.indexOf(h); i >= 0 && out.length < max; i = x.t.indexOf(h, i + 1)) out.push([i, i + h.length]);
    return out;
  }
  // Where the handle is spelled by whole words (`ReadText.runs`): it starts where a word does and ends where one does. After a place
  // that does not, the search goes on from the next word's start, the first place another could.
  for (let i = x.runs.indexOf(h); i >= 0 && out.length < max;) {
    const first = x.startAt[i];
    const last = x.endAt[i + h.length];
    if (first >= 0 && last >= 0) out.push([x.words[first].a, x.words[last].b]);
    const next = x.nextStart[i + 1];
    i = next < 0 ? -1 : x.runs.indexOf(h, next);
  }
  return out;
}

/**
 * A lower-cased text read for names: its words (`WORD`) where they stand, and `runs`, the words that only name marks (`NAME_GAP`)
 * separate run together, each such run apart from the next by a space, which no handle has; `startAt` / `endAt` give the word that
 * starts / ends at each place of `runs` (-1 for none). A handle is then found by the platform's own search, not word by word.
 */
interface ReadText {
  t: string; words: Array<{ a: number; b: number }>; runs: string; startAt: Int32Array; endAt: Int32Array;
  /** The first place at or after each place of `runs` where a word starts (-1 for none). */
  nextStart: Int32Array;
}

function readText(t: string): ReadText {
  const words: Array<{ w: string; a: number; b: number }> = [];
  for (const m of t.matchAll(WORD)) words.push({ w: m[0], a: m.index, b: m.index + m[0].length });
  const parts: string[] = [];
  const at: number[] = [];
  let len = 0;
  words.forEach((w, k) => {
    if (k > 0 && !NAME_GAP.test(t.slice(words[k - 1].b, w.a))) {
      parts.push(" ");
      len += 1;
    }
    at.push(len);
    parts.push(w.w);
    len += w.w.length;
  });
  const startAt = new Int32Array(len + 1).fill(-1);
  const endAt = new Int32Array(len + 1).fill(-1);
  words.forEach((w, k) => {
    startAt[at[k]] = k;
    endAt[at[k] + w.w.length] = k;
  });
  const nextStart = new Int32Array(len + 2).fill(-1);
  for (let i = len; i >= 0; i--) nextStart[i] = startAt[i] >= 0 ? i : nextStart[i + 1];
  return { t, words, runs: parts.join(""), startAt, endAt, nextStart };
}

/**
 * The longest message read for a reviewer's name. A request is a line or two; a longer message names nobody by itself (it is not cut,
 * which could leave a shorter listed name where a longer one was written), and the person is offered the short reply that picks them.
 * Reading a message costs each listed person's every handle, so this bounds what one message can make the process do.
 */
export const NAMES_TEXT_MAX = 8 * 1024;
/**
 * The most places one handle is looked at in a message. A handle of another person's written more often than this is taken to stand
 * around every place a shorter one does (so that one names nobody: the safe answer), and only the first places of the person's own count.
 */
const NAME_PLACES_MAX = 50;

/**
 * Whether the person's own message names this person by something that is theirs alone among the people the channel listed: one of
 * their handles (`personHandles`: their name in any order of its words, run together or not, a part of it, their user id, their email
 * or the part of it before the `@`, an alias the channel gave), each only when no one else listed has the same (so two people called
 * Erin Stone, or two who share `Reed`, are told apart only by what differs), and only where it is not part of another listed person's
 * longer handle (`赵子安` in `赵子安娜`, `Erin Stone` in `Erin Stone Wu`). Being listed beside the message is the channel's say that the
 * person is there; this is the person's say that it is them. A message longer than `NAMES_TEXT_MAX` names nobody.
 */
export function reviewerNamed(text: string, person: ChannelPerson & { user_id: string }, people: readonly ChannelPerson[]): boolean {
  if (text.length > NAMES_TEXT_MAX) return false;
  const x = readText(lower(text));
  const theirs = [...new Set(people.filter((p) => p !== person && p.user_id !== person.user_id).flatMap(personHandles))];
  const taken = new Set(theirs);
  // Where another person's longer handle stands is found once for the text, at most `NAME_PLACES_MAX` places (null past that: around
  // every place), not once for each place a shorter one stands.
  const where = new Map<string, Array<[number, number]> | null>();
  const placesOf = (o: string): Array<[number, number]> | null => {
    if (!where.has(o)) {
      const places = handleSpans(x, o, NAME_PLACES_MAX + 1);
      where.set(o, places.length > NAME_PLACES_MAX ? null : places);
    }
    return where.get(o) ?? null;
  };
  return personHandles(person).some((h) => {
    if (taken.has(h)) return false;
    const spans = handleSpans(x, h, NAME_PLACES_MAX);
    if (!spans.length) return false;
    const longer = theirs.filter((o) => o.length > h.length && o.includes(h));
    return spans.some(([a, b]) => !longer.some((o) => {
      const places = placesOf(o);
      return places === null || places.some(([c, d]) => c <= a && b <= d);
    }));
  });
}

/**
 * The listed people with a Claw user id whom the message may mean: any of their handles is written in it, theirs alone or not (`reed`
 * of two people), or, when it writes none (or is longer than `NAMES_TEXT_MAX`), everyone listed. Who to offer the person to pick from when
 * their message names nobody alone.
 */
export function reviewerCandidates(
  text: string, people: readonly ChannelPerson[], requester: string,
): Array<ChannelPerson & { user_id: string }> {
  const linked = people.filter((p): p is ChannelPerson & { user_id: string } => !!p.user_id && p.user_id !== requester);
  if (text.length > NAMES_TEXT_MAX) return linked.slice(0, MAX_REVIEWER_CANDIDATES);
  const x = readText(lower(text));
  // Each handle is looked for once, however many listed people have it.
  const seen = new Map<string, boolean>();
  const written = linked.filter((p) => personHandles(p).some((h) => {
    let found = seen.get(h);
    if (found === undefined) seen.set(h, found = handleSpans(x, h, 1).length > 0);
    return found;
  }));
  return (written.length ? written : linked).slice(0, MAX_REVIEWER_CANDIDATES);
}

/**
 * The longest a reply (`reviewerReply`) can be: the word, then a name and one handle in brackets, each at most `CONTEXT_STRING_MAX`
 * long as the channel lists them, with room for spacing. A longer message is not one, and is not read further.
 */
const REPLY_MAX_CHARS = "confirm".length + 2 * CONTEXT_STRING_MAX + 32;
/** Matched against the trimmed message. What separates the word from the name is never also the name's first character, so no input backtracks. */
const REPLY = /^(?:确认|確認|confirm)[\s:：,，]*([^\s:：,，][^\n]*)$/iu;
/** A handle in brackets at the end of a reply's name; what comes before it is the name. */
const REPLY_TAG = /[(（]([^()（）]+)[)）]$/u;

/** The word a reply that picks the reviewer starts with: `确认` in a Chinese message, `confirm` otherwise. */
const replyWord = (text: string): string => (HAN.test(text) ? "确认" : "confirm");

/**
 * Whether the message is, whole, the person's answer to which reviewer they meant: `确认` or `confirm`, then nothing but one listed person's
 * name or handle, and, in brackets after it, at most one more handle of the same person (`确认 Erin Stone (estone2)`): the shape of a reply
 * `reviewerReply` offers. A sentence that merely starts with the word ("确认下，请 Quinn, Reed 帮我 review #304") is not one, nor is a message
 * longer than any reply can be (`REPLY_MAX_CHARS`), which is not read at all: this runs on the person's message and on several earlier ones.
 */
export function isReviewerReply(text: string, people: readonly ChannelPerson[]): boolean {
  if (text.length > REPLY_MAX_CHARS) return false;
  const m = REPLY.exec(text.trim());
  if (!m) return false;
  const tagged = REPLY_TAG.exec(m[1]);
  const [name, tag] = tagged ? [m[1].slice(0, tagged.index).trimEnd(), tagged[1]] : [m[1], ""];
  return people.some((p) => {
    if (!p.user_id) return false;
    const handles = new Set(personHandles(p));
    return handles.has(flat(name)) && (!tag || handles.has(flat(tag)));
  });
}

/**
 * The exact reply that picks this person among those listed: `确认 <name>` when their name is theirs alone (`reviewerNamed`), otherwise
 * the name with the first handle of theirs that tells them apart, in brackets: their address's local part, an alias, their address,
 * their user id (`确认 Erin Stone (estone2)`), so two people with one name, or with the same words in another order, can each be picked.
 */
export function reviewerReply(text: string, person: ChannelPerson & { user_id: string }, people: readonly ChannelPerson[]): string {
  const plain = `${replyWord(text)} ${person.name}`;
  if (reviewerNamed(plain, person, people)) return plain;
  for (const h of [person.email?.split("@")[0], ...(person.aliases ?? []), person.email]) {
    if (h && reviewerNamed(`${plain} (${h})`, person, people)) return `${plain} (${h})`;
  }
  return `${plain} (${person.user_id})`;
}

const isAlnum = (c: number): boolean => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isOwnerChar = (c: number): boolean => isAlnum(c) || c === 45; // [A-Za-z0-9-]
const isRepoChar = (c: number): boolean => isOwnerChar(c) || c === 95 || c === 46; // [A-Za-z0-9_.-]
const isDigit = (c: number): boolean => c >= 48 && c <= 57;

/**
 * The pull requests the text names in full (`owner/repo#N`, or a pull request URL), lower-cased: what
 * `/([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9_.-]+)(?:#|\/pull\/)(\d{1,9})(?![0-9])/g` finds, read in one pass so that a long message
 * costs its length and not its length squared. An owner runs to the end of its characters wherever it starts in them, and so does
 * a repository, so a place that names nothing tells the scan to go on after the owner's characters, not from the next character.
 */
export function fullRefsIn(text: string): string[] {
  const out: string[] = [];
  const n = text.length;
  let i = 0;
  while (i < n) {
    if (!isAlnum(text.charCodeAt(i))) {
      i++;
      continue;
    }
    let slash = i + 1;
    while (slash < n && isOwnerChar(text.charCodeAt(slash))) slash++;
    if (text.charCodeAt(slash) !== 47 /* / */) {
      i = slash;
      continue;
    }
    let end = slash + 1;
    while (end < n && isRepoChar(text.charCodeAt(end))) end++;
    let digits = -1;
    if (end > slash + 1) {
      if (text.charCodeAt(end) === 35 /* # */) digits = end + 1;
      else if (text.startsWith("/pull/", end)) digits = end + 6;
    }
    if (digits >= 0) {
      // 1 to 9 digits, and no tenth: reading ten is enough to tell.
      let stop = digits;
      while (stop < n && stop - digits < 10 && isDigit(text.charCodeAt(stop))) stop++;
      if (stop > digits && stop - digits <= 9) {
        out.push(`${text.slice(i, slash)}/${text.slice(slash + 1, end)}#${text.slice(digits, stop)}`.toLowerCase());
        i = stop;
        continue;
      }
    }
    i = slash;
  }
  return out;
}

/**
 * Whether the message names this pull request: its number stands on its own there, and when the message writes that number
 * in full with a repository (`a/b#224`, a URL), it is this repository's. Two repositories and two numbers cannot be paired
 * the other way round.
 */
export function prGrounded(text: string, pr: PrRef): boolean {
  if (!mentionsNumber(text, pr.number)) return false;
  const full = fullRefsIn(text).filter((r) => r.endsWith(`#${pr.number}`));
  return full.length === 0 || full.includes(`${pr.owner}/${pr.repo}#${pr.number}`.toLowerCase());
}

/**
 * The marks that open and that close a quotation: by Unicode's classes, every quotation mark and every bracket there is, but for the plain
 * round, square and curly brackets, which people put around their own words and links.
 */
const OPENS_QUOTE = /[\p{Pi}❛❝]|(?![([{（［｛])\p{Ps}/u;
const CLOSES_QUOTE = /[\p{Pf}❜❞]|(?![)\]}）］｝])\p{Pe}/u;
/** Marks that open and close alike. Backticks too: what stands in them is copied from somewhere. */
const QUOTE_EITHER_WAY = new Set(["\"", "＂", "`", "'", "＇"]);
const LATIN = /\p{Script=Latin}/u;
const LATIN_OR_DIGIT = /[\p{Script=Latin}\p{N}]/u;

/**
 * The message without what stands in quotation marks (there the person tells what someone wrote, or a title), over lines too. An apostrophe
 * in or after a word (`don't`, `the users' own`) is no mark. A quotation that is not closed runs to the end.
 */
export function withoutQuotations(message: string): string {
  const chars = [...message];
  let out = "";
  let same: string | null = null;   // the mark that ends the quotation, when it began with one of QUOTE_EITHER_WAY
  let depth = 0;                    // else how many marks are open
  chars.forEach((c, i) => {
    const [before, after] = [chars[i - 1] ?? "", chars[i + 1] ?? ""];
    const apostrophe = c === "'" || c === "’" || c === "＇";
    const inWord = apostrophe && LATIN_OR_DIGIT.test(before) && LATIN.test(after);
    if (same) {
      if (c === same && !(apostrophe && LATIN_OR_DIGIT.test(after))) same = null;
    } else if (depth > 0) {
      if (OPENS_QUOTE.test(c)) depth++;
      else if (CLOSES_QUOTE.test(c) && !inWord) depth--;
    } else if (inWord || (apostrophe && LATIN_OR_DIGIT.test(before))) {
      out += c;
    } else if (QUOTE_EITHER_WAY.has(c)) {
      same = c; out += " ";
    } else if (OPENS_QUOTE.test(c) || CLOSES_QUOTE.test(c)) {   // (some languages open with the mark that closes in others: ”so”)
      depth = 1; out += " ";
    } else {
      out += c;
    }
  });
  return out;
}

/** What may follow a pull request's number in a sentence that asks of it. A word that is not here may be what the number counts. */
const AFTER_NUMBER = "(?:and|then|in|as|by|for|with|without|please|pls|now|again|first|only|but|if|when|before|after|today|tomorrow|asap|thanks)\\b"
  + "|[和与及并或再先后就只不没通可能请帮麻谢如然给用让由在的了吧呢吗啊这两看审合是有]";

/**
 * Whether a message asks of this pull request, and not only has its number somewhere (in a date, a count): it writes it in full, or the
 * number comes after its repository's name or a word for a review, a merge or a pull request (`审 304 和 305`, `PR 304`), or before one
 * (`304 可以合`). A number with neither `#` nor `PR` before it may only be followed by the end, a sign or a word of `AFTER_NUMBER`: any other
 * word may be what it counts (`review 304 merge commits`), so it asks of nothing. Neither does what stands in quotation marks (`withoutQuotations`). What a
 * follow-up that names no pull request takes from the message before it is held to this. Every gap is bounded, so a long message is read
 * once.
 */
export function asksOfPull(message: string, pr: PrRef): boolean {
  const text = withoutQuotations(message);
  if (fullRefsIn(text).includes(`${pr.owner}/${pr.repo}#${pr.number}`.toLowerCase())) return true;
  const gap = "(?:[\\s:：]|一下|下|的){0,8}";
  const joint = "(?:[\\s,，、&]|和|and){1,4}";
  const others = `(?:#?[0-9]{1,9}${joint}){0,30}`;
  const repo = `(?<![a-z0-9_./-])(?:${escapeRe(pr.owner)}/)?${escapeRe(pr.repo)}`;
  const ask = "(?:\\bprs?|\\bpull requests?|\\breview|\\bmerge|拉取请求|合并请求|审[查完]?|合[并入]?|看{1,2})";
  const whole = "(?![0-9]|[-./:][0-9]|\\s{0,3}合并(?:提交|请求))";
  // The last number of a list is what a word after the list counts (`304 and 305 files`).
  const alone = `${whole}(?=(?:${joint}#?[0-9]{1,9}(?![0-9])){0,30}[^\\S\\n]{0,8}(?:$|\\n|(?:[^\\p{L}\\p{N}\\s%-]|${AFTER_NUMBER})(?!\\s{0,3}#?[0-9])))`;
  const after = `(?:${repo}|${ask}${gap}(?:${repo})?)${gap}${others}(?:#${pr.number}${whole}|${pr.number}${alone})|(?:\\bpr|\\bpull request|拉取请求|合并请求)${gap}${pr.number}${whole}(?![a-z%])`;
  const before = `(?<![0-9]|[0-9][-./:])${pr.number}${whole}\\s{0,3}(?:可以|能|请|直接)?\\s{0,3}[审合]|#${pr.number}\\s{0,3}(?:review|merge)\\b`;
  return new RegExp(`${after}|${before}`, "iu").test(text);
}

/** The pull requests a call names, parsed, or the refusal for the first that is not one. */
export function parsePrs(prs: unknown): PrRef[] {
  if (!Array.isArray(prs) || prs.length === 0) throw new ToolRefused("invalid_arguments", "prs needs at least one pull request, as owner/repo#number or its URL");
  if (prs.length > MAX_PRS) {
    throw new ToolRefused("too_many_prs", `at most ${MAX_PRS} pull requests in one call (the first ${REVIEWS_STARTED_AT_ONCE} start, the rest wait for a slot): start the first ${MAX_PRS} the user named and tell them to send the others once some have started`);
  }
  const out: PrRef[] = [];
  for (const raw of prs) {
    const ref = parsePrRef(raw);
    if (!ref) throw new ToolRefused("invalid_arguments", `${String(raw).slice(0, 100)} is not owner/repo#number or a pull request URL`);
    out.push(ref);
  }
  return out;
}

async function recentReviewRepos(q: Querier, userId: string): Promise<string[]> {
  const rows = (await q(
    `SELECT DISTINCT (params->'pr'->>'owner') || '/' || (params->'pr'->>'repo') AS repo
       FROM claw_work_items WHERE user_id = $1 AND kind = 'review' AND created_at > NOW() - $2::interval`,
    [userId, RECENT_REPO_WINDOW],
  )).rows as Array<{ repo: string | null }>;
  return rows.map((r) => r.repo).filter((r): r is string => !!r);
}

function refuseUngrounded(code: string, message: string): never {
  throw new ToolRefused(code, message);
}

type EarlierMessage = Pick<TurnMessage, "content" | "context" | "readUntrusted">;

/** The person's own signed-in messages just before this one in this session, newest first, sent at most `REQUEST_WINDOW` earlier. */
async function messagesBefore(q: Querier, sessionId: string, userId: string, message: TurnMessage): Promise<EarlierMessage[]> {
  const rows = (await q(
    `SELECT content, channel_context, untrusted_read_at IS NOT NULL AS read_untrusted FROM claw_assistant_messages
      WHERE session_id = $1 AND user_id = $2 AND message_id <> $3 AND attended_via IS NOT NULL
        AND received_at <= $4 AND received_at > $4::timestamptz - $5::interval
      ORDER BY received_at DESC LIMIT $6`,
    [sessionId, userId, message.messageId, message.receivedAt, REQUEST_WINDOW, MESSAGES_SKIPPED_MAX + 1],
  )).rows as Array<{ content: string; channel_context: unknown; read_untrusted: boolean }>;
  return rows.map((r) => ({ content: r.content, context: parseChannelContext(r.channel_context), readUntrusted: r.read_untrusted }));
}

/**
 * The request a reviewer's name answers (`确认 <name>`): the person's own last message before it (`messagesBefore`) that is not
 * itself such a reply (`isReviewerReply`, so a second reply after one that picked nobody still answers the request). Null when there is none.
 */
async function requestAnswered(q: Querier, sessionId: string, userId: string, message: TurnMessage): Promise<string | null> {
  return (await messagesBefore(q, sessionId, userId, message)).find((m) => !isReviewerReply(m.content, m.context.people))?.content ?? null;
}

/** A number in any script: without one, a message names no pull request. */
const NUMBER = /\p{N}/u;
/** A line of someone else's words in a message: a channel puts what the person quotes or forwards in it, each line after `>`. */
const QUOTED_LINE = /^[ \t]*>/m;

/**
 * The request a message that names no pull request follows up ("just review it, don't merge"): the person's own last message before it
 * (`messagesBefore`) that has a number, replies (`确认 <name>`) aside. Null when `text`, the message, has a number itself (that is then
 * what it names), quotes someone, was posted for the person (`via`), or is such a reply (`requestAnswered`). Null too when that earlier
 * message, or any of theirs since, is not the person's own words alone (it quotes someone, or was posted for them) or its turn read
 * untrusted text, which the router still sees now: no older message is taken instead.
 */
async function requestFollowedUp(
  q: Querier, sessionId: string, userId: string, message: TurnMessage, text: string,
): Promise<EarlierMessage | null> {
  if (message.context.via || NUMBER.test(text) || QUOTED_LINE.test(text) || isReviewerReply(text, message.context.people)) return null;
  const earlier = await messagesBefore(q, sessionId, userId, message);
  const at = earlier.findIndex((m) => NUMBER.test(m.content) && !isReviewerReply(m.content, m.context.people));
  const ownWords = (m: EarlierMessage) => !QUOTED_LINE.test(m.content) && !m.context.via && !m.readUntrusted;
  return at >= 0 && earlier.slice(0, at + 1).every(ownWords) ? earlier[at]! : null;
}

/**
 * The message names no listed person alone as the reviewer: nothing starts, and the router asks which person, offering each one the
 * message may mean as the exact short reply that picks them (`确认 <name>`), never a sentence to type again.
 */
function refuseWhichReviewer(code: string, text: string, people: readonly ChannelPerson[], requester: string): never {
  const candidates = reviewerCandidates(text, people, requester)
    .map((p) => ({ user_id: p.user_id, name: p.name, reply: reviewerReply(text, p, people) }));
  const how = "Say in one short line that nothing has started and ask which person they mean. Do not describe what was checked or say that a name was not recognised, and never ask them to write their request again";
  throw new ToolRefused(code, candidates.length
    ? `${how}: offer each person under data.candidates by its exact reply (data.candidates[].reply), which the user can send as it is. When they send one, call review_start again with the same prs and merge, and that person's user_id as reviewer.`
    : `${how}: tell them they can answer with just ${replyWord(text)} <name>. When they do, call review_start again with the same prs and merge, and the user_id People then lists for that name.`,
  { candidates });
}

/**
 * The refusals for a turn that cannot act for the person (their message came with a key, or is too old): a merged pull request the
 * message names is said before them too, since saying it acts for nobody.
 */
const CANNOT_ACT: ReadonlySet<string> = new Set(["not_attended", "attendance_expired"]);

/**
 * Who asked, when this turn answers a message of theirs that names every one of `prs` (number and repository), else null: a worker's
 * report answers no message, and a pull request the message does not name is never looked up.
 */
async function askerNaming(claims: AssistantTokenClaims, prs: readonly PrRef[]): Promise<string | null> {
  return inTransaction(async (q) => {
    const { userId } = await assertLiveRun(q, claims);
    const message = await turnMessage(q, claims.sid, claims.mid);
    if (!message) return null;
    const recent = await recentReviewRepos(q, userId);
    return prs.every((pr) => prGrounded(message.content, pr) && repoGrounded(message.content, pr, message.context.repos, recent)) ? userId : null;
  });
}

/** The refusals about who reviews: a merged pull request is said before any of them. */
const ABOUT_THE_REVIEWER: ReadonlySet<string> = new Set([
  "reviewer_not_named", "reviewer_not_in_message", "reviewer_not_linked", "acting_as_credentials_required",
]);

/**
 * Nothing is started, handed over or asked about for a pull request that is already merged, or closed without a merge: the person is
 * told when it merged and its merge commit (or when it was closed) instead (`pr-state.ts`). Only pull requests the message grounded
 * reach here. The router reads the same with `pr_state` before it calls review_start; this is what holds when it did not.
 */
async function refuseMerged(userId: string, sessionId: string, prs: readonly PrRef[]): Promise<void> {
  const states = await reviewToolPorts.pullStates(userId, sessionId, prs);
  const merged = states.filter((s): s is Extract<PullState, { state: "merged" }> => s.state === "merged").map(({ state: _s, ...m }) => m);
  const closed = states.filter((s): s is Extract<PullState, { state: "closed" }> => s.state === "closed").map(({ state: _s, ...c }) => c);
  const missing = states.filter((s) => s.state === "not_found").map((s) => s.pr);
  if (!merged.length && !closed.length && !missing.length) return;
  const open = prs.length - merged.length - closed.length - missing.length;
  const are = (n: number) => (n === 1 ? "is" : "are");
  const said = [
    ...(merged.length ? [`${merged.map((m) => m.pr).join(", ")} ${are(merged.length)} already merged on GitHub (data.merged: when, the merge commit)`] : []),
    ...(closed.length ? [`${closed.map((c) => c.pr).join(", ")} ${are(closed.length)} closed on GitHub without a merge (data.closed: when)`] : []),
    ...(missing.length ? [`${missing.join(", ")} ${missing.length === 1 ? "does" : "do"} not exist on GitHub (data.not_found: its repository has no pull request of that number)`] : []),
  ];
  throw new ToolRefused(
    merged.length ? "already_merged" : closed.length ? "already_closed" : "not_found",
    `${said.join("; ")}, so nothing was started or handed over. `
      + "Tell the user each one is already merged, with merged_at and the short merge commit, closed, with when, or does not exist, with its number, and that no review was asked for; ask nothing about the reviewer. "
      + (open ? `The other ${open} ${are(open)} open: say that only those would be reviewed, and call review_start with only them if the user's message still asks for it.` : "Offer the next step: nothing more is needed, or a review after the merge if they want one."),
    { ...(merged.length ? { merged } : {}), ...(closed.length ? { closed } : {}), ...(missing.length ? { not_found: missing } : {}) },
  );
}

/**
 * `pr_state`: where each pull request stands on GitHub (open, merged with when and its merge commit, closed with when), read as the
 * person and only read. The router calls it before review_start, so a request about a pull request that is merged or closed is
 * answered without any write being asked for. It returns no text anyone wrote on the pull request, so a turn
 * that read it may still act for the person.
 */
export async function prState(claims: AssistantTokenClaims, args: { prs: unknown }): Promise<Record<string, unknown>> {
  requireRouter(claims);
  const prs = parsePrs(args.prs);
  const userId = await inTransaction(async (q) => (await assertLiveRun(q, claims)).userId);
  const states = await reviewToolPorts.pullStates(userId, claims.sid, prs);
  const unread = states.filter((s) => s.state === "unknown").length;
  const missing = states.filter((s) => s.state === "not_found").length;
  const notes = [
    ...(missing ? [`${missing} ${missing === 1 ? "does" : "do"} not exist (state not_found: GitHub read the repository and it has no pull request of that number): tell the user so, with the number they wrote, and start nothing for ${missing === 1 ? "it" : "them"}.`] : []),
    ...(unread ? [`${unread} could not be read on GitHub (state unknown): for those, call review_start as before, which reads them again.`] : []),
  ];
  return { ok: true, prs: states, ...(notes.length ? { note: notes.join(" ") } : {}) };
}

// --- Tools ------------------------------------------------------------------------------------------------------

export async function reviewStart(
  claims: AssistantTokenClaims,
  args: { prs: unknown; reviewer?: string; merge: boolean; model?: string; effort?: string },
): Promise<Record<string, unknown>> {
  requireRouter(claims);
  requireReviews(true);
  const prs = parsePrs(args.prs);
  if (typeof args.merge !== "boolean") throw new ToolRefused("invalid_arguments", "merge must be true or false: true only when the user clearly asked to merge");
  // Asked here, so a refusal costs the review service nothing.
  let grounded: string | null = null;
  const ready = await inTransaction(async (q) => {
    const { userId, message, via } = await attendedTurn(q, claims);
    // `确认 <name>` answers the question which reviewer the person meant, for a review by someone else: the pull requests (and the model)
    // are those of the request it answers, the person's message just before it; who reviews is read from the answer.
    const forOther = !!args.reviewer && args.reviewer !== userId;
    // Only a message that is such a reply, whole, and does not itself name every pull request.
    const answered = forOther && isReviewerReply(message.content, message.context.people)
      && !prs.every((pr) => prGrounded(message.content, pr)) ? await requestAnswered(q, claims.sid, userId, message) : null;
    const said = answered ?? message.content;
    // A follow-up that names no pull request: those of the request before it, whose repository or model it may name itself.
    const before = await requestFollowedUp(q, claims.sid, userId, message, said);
    const asked = before ? `${before.content}\n${said}` : said;
    const channelRepos = (before ?? message).context.repos;
    const recent = await recentReviewRepos(q, userId);
    for (const pr of prs) {
      if (!prGrounded(asked, pr) || (before && !asksOfPull(before.content, pr))) {
        refuseUngrounded("pr_not_in_message", `${pr.owner}/${pr.repo}#${pr.number} is not what the user's message names: start only the pull requests they named`);
      }
      if (!repoGrounded(asked, pr, channelRepos, recent)) {
        refuseUngrounded("repo_not_grounded", `the user did not name ${pr.owner}/${pr.repo}: ask them which repository`);
      }
    }
    // Every pull request is one the person named: from here on, one already merged is said before anything is asked or started.
    grounded = userId;
    // With model choice on, the model is checked against the allow-list and the payer's key instead (`model-choice.ts`): "use the fast
    // one" names a model without its name, and the quota spent is the user's own.
    if (args.model && !modelChoiceOn() && !modelGrounded(answered ? `${asked}\n${message.content}` : asked, args.model)) {
      refuseUngrounded("model_not_in_message", "the user did not ask for that model: leave model out unless they named one");
    }
    const signedIn = await requesterSignedIn(q, claims.sid, userId, message, via);
    const note = asked;
    if (!args.reviewer || args.reviewer === userId) return { userId, signedIn, note, actingAs: userId, actingAsName: undefined };
    const reviewer = lower(args.reviewer);
    const people = message.context.people;
    const person = people.find((p): p is ChannelPerson & { user_id: string } => p.user_id === args.reviewer);
    if (person && reviewerNamed(message.content, person, people)) {
      // A review as someone else runs on their account: the person's message must name them, not only the channel list them.
      return { userId, signedIn, note, actingAs: args.reviewer, actingAsName: person.name };
    }
    const named = !person && people.some((p) => !p.user_id && (lower(p.name) === reviewer || (p.email !== undefined && lower(p.email) === reviewer)));
    if (named) refuseUngrounded("reviewer_not_linked", "that person has not linked their account, so nobody can review as them: tell the user");
    // Where the chat cannot be handed the review, no answer to that question could start it.
    if (!handoffMessageId(message)) throw new ToolRefused("acting_as_credentials_required", askTheReviewAgent());
    return refuseWhichReviewer(person ? "reviewer_not_named" : "reviewer_not_in_message", message.content, people, userId);
  }).catch(async (err: unknown) => {
    if (grounded && err instanceof ToolRefused && ABOUT_THE_REVIEWER.has(err.code)) await refuseMerged(grounded, claims.sid, prs);
    if (err instanceof ToolRefused && CANNOT_ACT.has(err.code)) {
      const asker = await askerNaming(claims, prs).catch(() => null);
      if (asker) await refuseMerged(asker, claims.sid, prs);
    }
    throw err;
  });
  // Sent again (Brain resends a call whose answer was lost, `idempotentHint`): what the first call started is the answer, even when it
  // has already finished or merged, which the one-open-review-per-pull-request rule alone would not catch.
  if (ready.actingAs === ready.userId) {
    const started = await reviewToolPorts.startedFor(ready.userId, requestKey(claims), prs);
    if (started) {
      logger.info({ items: started.map((i) => i.item_id) }, "assistant.review_start_repeated");
      return { ok: true, items: started, repeated: "these reviews were already started for this message (by an earlier call whose answer was lost): nothing new was started" };
    }
  }
  await refuseMerged(ready.userId, claims.sid, prs);
  // A review asked of someone else runs on their own credentials, which only the channel that carried the message can bring. When it
  // said it can be handed one, it is: the channel starts it as the reviewer and tells the person how it went. Otherwise it is refused
  // below, as before (`asRequesterOfOther`).
  if (ready.actingAs !== ready.userId) {
    const handed = await handOffReview(claims, prs, { userId: ready.actingAs, name: ready.actingAsName ?? "" }, args.merge, ready.note);
    if (handed) return { ...handed, ...(args.model || args.effort ? { set_aside: [...(args.model ? ["model"] : []), ...(args.effort ? ["effort"] : [])] } : {}) };
  }
  // The body `POST /v1/assistant/reviews` would have been sent, read by the same parser: the same checks either way.
  // `merge=true` is the router's reading of a sentence: the review's session merges only once the acting user confirms that very merge
  // (`mergeNeedsConfirmation`, held by the review tools; the card's button or `批准 #<ref>`), unless they chose fully automatic merges.
  const mergeNeedsConfirmation = await assistantMergeNeedsConfirmation(ready.userId, ready.actingAs);
  const items = await asTool(async () => asRequesterOfOther(ready.actingAs !== ready.userId, () => reviewToolPorts.startReviews(ready.signedIn.user, ready.signedIn.method, {
    ...parseReviewRequest({
      prs: prs.map((p) => ({ owner: p.owner, repo: p.repo, number: p.number })),
      ...(ready.actingAs !== ready.userId ? { acting_as: ready.actingAs } : {}),
      ...(ready.actingAsName ? { acting_as_name: ready.actingAsName } : {}),
      ...(args.model ? { model: args.model } : {}), ...(args.effort ? { effort: args.effort } : {}),
      review_only: !args.merge,
    }),
    mergeNeedsConfirmation,
    requestMessageId: requestKey(claims),
  }, stillActing(claims, ready.userId))));
  return { ok: true, items: items.map(withMergeRule), ...(args.merge ? { merge: mergeNote(mergeNeedsConfirmation) } : {}) };
}

/**
 * Whether a merge of a review the router starts or restarts as `actingAs`, for `userId`, waits for the acting user's own confirmation: not
 * for a review of their own account while their review mode is `fully_auto` (under fully_auto the person's sentence is
 * enough), always otherwise. Read now, when the review starts; the review keeps it until it is restarted.
 */
export async function assistantMergeNeedsConfirmation(userId: string, actingAs: string): Promise<boolean> {
  if (actingAs !== userId) return true;
  return (await getReviewMode(db, userId)).mode !== LOOSER_MODE;
}

/** A started review as the router is told of it: whether its merge waits for the user, said either way. */
function withMergeRule<T extends { review_only?: boolean; merge_needs_confirmation?: true }>(item: T): T & { merge_needs_confirmation?: boolean } {
  return item.review_only === false ? { ...item, merge_needs_confirmation: item.merge_needs_confirmation === true } : item;
}

/** What the router tells the user of how a review it started or restarted with merge=true merges. */
export function mergeNote(mergeNeedsConfirmation: boolean): string {
  return mergeNeedsConfirmation
    ? "merge_needs_confirmation is true: nothing merges by itself. Once the review approves, the user is asked to confirm the merge (the button on its card, or approve #<ref>, 批准 #<ref> in Chinese). Never say it will be merged automatically."
    : "merge_needs_confirmation is false (the user's review mode is fully_auto): once the review approves, it merges without asking the user. What holds any of their merges still holds it: what the repository itself requires (its required checks and rules, a confirmation it asks for), failed CI, open review threads, and an earlier approval or merge of the same commit that waits for the user or that they refused. In Chinese say 审过就会直接合入（仓库自身要求的检查仍然生效）. Never promise them they will be asked to confirm it, nor that nothing can hold it: if a merge is held after all, it is listed under Waiting for you.";
}

/**
 * The person's subscriptions that run a channel's actions, on the surface the turn's message came from (`routeToSurface`): an
 * action names that message (`channel_message_id`), which only the channel it came from can act on.
 */
async function actionSubscriptions(
  q: Querier, userId: string, claims: Pick<AssistantTokenClaims, "sid" | "mid">,
): Promise<Array<{ subscription_id: string }>> {
  const subs = (await q(
    `SELECT subscription_id, surface FROM claw_notification_subscriptions
      WHERE owner_user_id = $1 AND enabled AND 'assistant.action' = ANY(event_types)`,
    [userId],
  )).rows as Array<{ subscription_id: string; surface: string }>;
  return routeToSurface(q, userId, subs, { sessionId: claims.sid, messageId: claims.mid });
}

/** The channel's id of the message, when its channel said it can be handed a review of someone else (`channel_context.handoffs`). */
function handoffMessageId(message: TurnMessage): string | undefined {
  return message.context.handoffs.includes("review_for_other") ? message.context.channel_message_id : undefined;
}

/**
 * Hand a review asked of someone else to the channel that carried the person's message (`assistant.action` with `review`), when that
 * message declared it can be handed one (`channel_context.handoffs`) and one of the person's channels takes actions. The grounding is
 * done by the caller, against the recorded message (the reviewer is someone the channel listed and the message names, each pull request
 * one the message names), and a recorded message does not change; what can change, that the turn is still live and answers the person's
 * fresh, signed-in message (`attendedTurn`), is asked again here, in the transaction that queues the event. Null when it cannot be
 * handed over: the caller refuses it as it always did.
 *
 * The handoff is written down (`recordReviewHandoff`) with the event, and its id travels in the payload (`review.handoff_id`) for the
 * channel to echo. `POST /v1/assistant/reviews` reads that record, not the channel's body: such a review never merges when the router did
 * not read a merge, and is started from one handoff once. When it may merge, it merges as the reviewer's own review setting says, as a
 * review the person asked of them in the chat would (a reviewer who chose to confirm high-risk writes is asked; one who chose fully
 * automatic merges is not). Whether the reviewer lets anyone act for them, and every other gate of the review, are the review service's,
 * when the channel asks it.
 */
async function handOffReview(
  claims: AssistantTokenClaims, prs: PrRef[], reviewer: { userId: string; name: string }, merge: boolean, note: string,
): Promise<Record<string, unknown> | null> {
  const queued = await inTransaction(async (q) => {
    const { userId, message } = await attendedTurn(q, claims);
    const channelMessageId = handoffMessageId(message);
    if (!channelMessageId) return null;
    const subs = await actionSubscriptions(q, userId, claims);
    if (!subs.length) return null;
    // One handoff per message, reviewer, pull requests and merge: a replayed call queues nothing more.
    const key = [reviewer.userId, merge ? "merge" : "review", ...prs.map((p) => `${p.owner}/${p.repo}#${p.number}`.toLowerCase()).sort()].join("\u0000");
    const eventId = deterministicEventId("assistant.review_handoff", claims.mid, key);
    // Sent for the person by their coordinator (`channel_context.via`): the review's stages are not pushed to them, and the record says so
    // for the item that is started from it (`params.origin`).
    const origin = message.context.via;
    await recordReviewHandoff(q, { handoffId: eventId, userId, reviewerUserId: reviewer.userId, prs, merge, messageId: claims.mid, ...(origin ? { origin } : {}) });
    // What the turn said before this, held until it ended (`say-hold.ts`), does not go out on its own: the channel's answer is the
    // one message, and it carries these words (`held_says`), so nothing the person asked besides the review is lost.
    const held = await dropHeldSays(q, claims.mid);
    if (held.length) logger.info({ eventId, held: held.length }, "assistant.held_says_joined_to_handoff");
    const review: AssistantReviewHandoff = {
      handoff_id: eventId,
      reviewer: { user_id: reviewer.userId, name: reviewer.name },
      prs: prs.map((p) => ({ owner: p.owner, repo: p.repo, number: p.number })),
      merge,
      requester_note: note.slice(0, REQUESTER_NOTE_MAX_CHARS),
      ...(origin ? { origin } : {}),
      ...(held.length ? { held_says: held } : {}),
    };
    const payload: AssistantActionPayload = {
      type: "assistant.action", event_id: eventId, occurred_at: new Date().toISOString(), user_id: userId,
      message_id: claims.mid, channel_message_id: channelMessageId, action: { name: REVIEW_HANDOFF_ACTION, args: "" }, review,
    };
    await enqueue(eventId, subs, payload, q);
    return { eventId };
  });
  if (!queued) return null;
  logger.info({ eventId: queued.eventId, prs: prs.length }, "assistant.review_handed_off");
  // Whatever this turn streamed of a say, or streams from now on, is not said: the channel's answer stands in its place.
  await reviewToolPorts.voidStreamedSay(claims.sid, claims.mid, "handed_off");
  void reviewToolPorts.kick().catch((err) => logger.error({ err }, "assistant.review_handoff_kick_failed"));
  // What the router may tell the person of it: nothing. The channel answers their message about this review itself, in one message, once
  // it has started it or knows why not: which pull requests, on which model, and how the merge is made, which only the started review
  // knows (`CreatedReview.merge_needs_confirmation`). A word from the router beside it would be a second answer, written before any of
  // that is known, so this turn's `say` is refused from here on (`turnHandedOffReview`).
  return {
    ok: true, handed_off: true, event_id: queued.eventId, reviewer: reviewer.name || reviewer.userId,
    prs: prs.map((p) => `${p.owner}/${p.repo}#${p.number}`), merge,
    note: `nothing has started yet. The user's chat starts this review as ${reviewer.name || "that person"}, and answers the user's message about it itself, in one message: whether it started, which model it runs on, and how the merge is made. Do not tell the user anything about this review: end the turn without say (any say in this turn is refused now).`,
  };
}

/**
 * A review asked of someone else runs on that person's own credentials (their delegated token and their own key), which only the
 * asking service brings with the request (`POST /v1/assistant/reviews`, `x-acting-as-token` / `x-acting-as-api-key`). The assistant
 * holds the requester's keys, never the reviewer's, so the review service refuses such a review from here
 * (`acting_as_credentials_required`) before it looks at anything else. That is deliberate: the refusal stays, and the router is told
 * what the user can do instead, which is to ask the deployment's review agent (`CLAW_GITHUB_REVIEW_AGENT_NAME`, the name its reviews
 * are signed with), whose service brings the reviewer's credentials. The platform names no client of its own (`docs/github-review.md`).
 */
export function askTheReviewAgent(): string {
  const agent = readGithubReviewSettings().agentName;
  return `a review as someone else runs on that person's own GitHub credentials, which this assistant cannot carry: nothing was started. Tell the user to ask ${agent} for it (mention ${agent} in the pull request or the chat, naming the reviewer), or to start the review as themselves`;
}

async function asRequesterOfOther<T>(forOther: boolean, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (forOther && err instanceof ReviewItemRefused && err.code === "acting_as_credentials_required") {
      throw new ReviewItemRefused(err.status, err.code, askTheReviewAgent(), err.data);
    }
    throw err;
  }
}

/** The user's review items the router could mean, newest first: the open ones and those closed in the last day. */
type ReviewRow = { item_id: string; seq: number; params: Record<string, any> };

async function reviewItemsOf(q: Querier, userId: string): Promise<ReviewRow[]> {
  return (await q(
    `SELECT item_id, seq, params FROM claw_work_items
      WHERE user_id = $1 AND kind = 'review' AND (board_state <> 'done' OR closed_at > NOW() - INTERVAL '1 day')
      ORDER BY seq DESC`,
    [userId],
  )).rows as ReviewRow[];
}

/**
 * Whether the person's message points at this review: its pull request (with the repository when another of their reviews
 * shares the number), its item number, or it is the only review they have.
 */
function pointsAtReview(message: TurnMessage, reviews: ReviewRow[], item: ReviewRow): boolean {
  const pr = item.params?.pr as PrRef | undefined;
  const number = Number(pr?.number);
  // A number shared by reviews in two repositories names neither, unless the repository is named too.
  const sharing = reviews.filter((r) => Number(r.params?.pr?.number) === number).length;
  const byNumber = !!pr && prGrounded(message.content, pr)
    && (sharing === 1 || repoGrounded(message.content, pr, message.context.repos, []));
  // `#N` where N is also the number of a pull request under review is that pull request, not item #N.
  const bySeq = mentionsItem(message.content, item.seq) && !reviews.some((r) => Number(r.params?.pr?.number) === item.seq);
  // The only review is the one meant when the message names no other: "stop it" is that review, "stop PR #12" is not
  // when it reviews #500, whatever its item number.
  return byNumber || bySeq || (reviews.length === 1 && !!pr && !namesOtherTarget(message.content, pr, item.seq));
}

/**
 * Whether a message that names nothing itself follows up a request about this review ("don't merge it" just after "审 304"): the same
 * earlier message, under the same rules, as for a review that has not started (`requestFollowedUp`, `asksOfPull`).
 */
async function followsUpReview(q: Querier, sessionId: string, userId: string, message: TurnMessage, reviews: ReviewRow[], item: ReviewRow): Promise<boolean> {
  const pr = item.params?.pr as PrRef | undefined;
  const before = pr ? await requestFollowedUp(q, sessionId, userId, message, message.content) : null;
  if (!pr || !before || !asksOfPull(before.content, pr)) return false;
  return pointsAtReview({ ...message, content: `${before.content}\n${message.content}`, context: before.context }, reviews, item);
}

/**
 * Whether the text names a pull request or an item other than this review's: a `#N`, a `PR N` / `pull request N`, or an
 * `owner/repo#N` / URL that is neither its pull request nor its item number.
 */
export function namesOtherTarget(text: string, pr: PrRef, seq: number): boolean {
  const number = Number(pr.number);
  for (const m of text.matchAll(/(?<![A-Za-z0-9_.-])#(\d{1,9})(?![0-9])/g)) {
    if (Number(m[1]) !== number && Number(m[1]) !== seq) return true;
  }
  for (const m of text.matchAll(/(?:\bprs?|\bpull(?:\s+request)?|拉取请求|合并请求)[\s:：#]*(\d{1,9})(?![0-9])/gi)) {
    if (Number(m[1]) !== number) return true;
  }
  const own = `${pr.owner}/${pr.repo}#${number}`.toLowerCase();
  return fullRefsIn(text).some((r) => r !== own);
}

/**
 * The refusal `work_stop` gives a review the person's message does not point at. Stopping a review denies what waits in it
 * for their answer, so which one is their say, as it is for a restart.
 */
export async function requireReviewNamed(q: Querier, userId: string, message: TurnMessage, itemId: string): Promise<void> {
  const reviews = await reviewItemsOf(q, userId);
  const item = reviews.find((r) => r.item_id === itemId);
  if (!item || !pointsAtReview(message, reviews, item)) {
    refuseUngrounded("item_not_in_message", "the user did not say which review to stop: ask them (the pull request number is enough)");
  }
}

export async function reviewRestart(
  claims: AssistantTokenClaims, args: { item_id: string; model?: string; merge?: boolean; effort?: string },
): Promise<Record<string, unknown>> {
  requireRouter(claims);
  requireReviews(true);
  const chosen = await inTransaction(async (q) => {
    const { userId, message, via } = await attendedTurn(q, claims);
    const named = await resolveWorkItemNow(userId, args.item_id);
    if (!named.ok) throw new ToolRefused(named.error, named.message);
    const reviews = await reviewItemsOf(q, userId);
    const item = reviews.find((r) => r.item_id === named.item.item_id);
    if (!item) throw new ToolRefused("not_a_review_item", "that item is not a review: only a review can be restarted");
    if (!pointsAtReview(message, reviews, item) && !(await followsUpReview(q, claims.sid, userId, message, reviews, item))) {
      refuseUngrounded("item_not_in_message", "the user did not say which review: ask them (the pull request number is enough)");
    }
    if (args.model && !modelChoiceOn() && !modelGrounded(message.content, args.model)) {
      refuseUngrounded("model_not_in_message", "the user did not ask for that model: leave model out to keep the one it had");
    }
    const actingAs = typeof item.params?.acting_as === "string" ? item.params.acting_as : userId;
    return { userId, itemId: item.item_id, actingAs, signedIn: await requesterSignedIn(q, claims.sid, userId, message, via) };
  });
  // As at a start, resolved again from the acting user's review mode now: whatever the router passed for merge, the restarted review merges
  // only on the acting user's confirmation unless they chose fully automatic merges. (Only the owner restarts an item, and the owner is the
  // acting user.)
  const mergeNeedsConfirmation = await assistantMergeNeedsConfirmation(chosen.userId, chosen.actingAs);
  const restarted = await asTool(async () => reviewToolPorts.restartReview(chosen.signedIn.user, chosen.signedIn.method, chosen.itemId, {
    ...parseRestartRequest({
      ...(args.model ? { model: args.model } : {}), ...(args.effort ? { effort: args.effort } : {}),
      ...(typeof args.merge === "boolean" ? { review_only: !args.merge } : {}),
    }),
    mergeNeedsConfirmation,
  }, stillActing(claims, chosen.userId)));
  const item = restarted.item ? withMergeRule(restarted.item) : restarted.item;
  return { ok: true, ...restarted, item, ...(item?.review_only === false ? { merge: mergeNote(mergeNeedsConfirmation) } : {}) };
}

interface PendingConfirmation { id: string; repo: string; pr: number; kind: string; created_at: Date; expires_at: Date }

/** What still waits for this user's own answer, as the acting user. */
export async function pendingConfirmationsFor(q: Querier, userId: string): Promise<PendingConfirmation[]> {
  return (await q(
    `SELECT confirmation_id AS id, repo, pr, kind, created_at, expires_at FROM claw_github_confirmations
      WHERE actor_user_id = $1 AND status = 'pending' AND expires_at > NOW() ORDER BY created_at`,
    [userId],
  )).rows as PendingConfirmation[];
}

/** The confirmations that waited for this user's answer at the moment their message arrived, whatever became of them since. */
async function waitingWhenWritten(q: Querier, userId: string, at: Date): Promise<string[]> {
  return ((await q(
    `SELECT confirmation_id AS id FROM claw_github_confirmations
      WHERE actor_user_id = $1 AND created_at <= $2 AND expires_at > $2 AND (decided_at IS NULL OR decided_at > $2)`,
    [userId, at],
  )).rows as Array<{ id: string }>).map((r) => String(r.id));
}

/**
 * The confirmation a message lets through, when the message is nothing but an approval command: `批准 #a3f9c2` or
 * `approve #a3f9c2` (the short id the user was shown, or the whole id), in any case, with any spacing, a full-width `＃`,
 * and at most some closing punctuation. `null` for every other message: a yes in the person's own words lets nothing
 * through (it can be misread, and the router reads what workers wrote beside it); the card's button still does.
 */
export function approvalCommand(text: string): string | null {
  // The closing spaces and punctuation are matched one way only (`\s*[.。!！]*\s*` would let spaces go to either `\s*`, and trying
  // every split costs a long run of spaces its length squared).
  const m = /^\s*(?:批准|approve)\s*[#＃]\s*([0-9a-f]{6}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s*(?:[.。!！]+\s*)?$/i.exec(text);
  return m ? m[1].toLowerCase() : null;
}

/** Whether `ref` (from {@link approvalCommand}) is this confirmation's short id or its whole id. */
const refersTo = (ref: string, id: string): boolean => ref === id.toLowerCase() || ref === confirmationRef(id);

export async function confirmationAnswer(
  claims: AssistantTokenClaims, args: { decision: "allow" | "deny"; confirmation_id?: string; pr?: string },
): Promise<Record<string, unknown>> {
  requireRouter(claims);
  requireReviews();
  if (args.decision !== "allow" && args.decision !== "deny") throw new ToolRefused("invalid_arguments", "decision must be allow or deny");
  const chosen = await inTransaction(async (q) => {
    const { userId, message, via } = await attendedTurn(q, claims);
    const pending = await pendingConfirmationsFor(q, userId);
    if (!pending.length) throw new ToolRefused("no_pending_confirmation", "nothing waits for the user's answer");
    // (each command in the language of the user's message, as the router repeats it to them: `typed-commands.ts`)
    const lang = await commandLanguageOf(message.content, undefined, message.context.reply_language ?? null);
    const replies = pending.map((c) => `${typedCommand("approve", confirmationRef(c.id), lang)} for ${c.repo}#${c.pr}`).join("; ");
    let pick: PendingConfirmation | undefined;
    if (args.decision === "allow") {
      // Saying yes is one exact command carrying the id of the write the person was shown (`approvalCommand`), or the card's
      // button (the decision route). Never how a model, or a word list, reads a sentence: the router reads what workers wrote
      // beside the message, and a misread yes merges.
      const ref = approvalCommand(message.content);
      if (!ref) {
        refuseUngrounded("not_an_approval_command", `the user's message is not an approval command, so nothing is let through: tell them to reply exactly that (${replies}) or press the button on its card`);
      }
      // What the command names is read against what waited when the user wrote: a write held since is one they have not seen
      // (a new head, a new hold), and a short ref two writes shared then named neither, whatever has become of one of them.
      const namedThen = (await waitingWhenWritten(q, userId, message.receivedAt)).filter((id) => refersTo(ref, id));
      if (namedThen.length > 1) refuseUngrounded("which_confirmation", "that short id fitted more than one waiting write: ask the user to press the button on its card");
      if (!namedThen.length) {
        if (pending.some((c) => refersTo(ref, c.id))) {
          refuseUngrounded("confirmation_after_message", `the write with the id #${ref} was held after the user's message: tell them, and let them answer it`);
        }
        refuseUngrounded("confirmation_not_found", `no write waiting for the user has the id #${ref}: what waits is ${replies}`);
      }
      pick = pending.find((c) => c.id === namedThen[0]);
      if (!pick) refuseUngrounded("confirmation_not_found", `the write with the id #${ref} no longer waits (answered or expired): what waits is ${replies}`);
      // The router's arguments may only agree with the command: they never choose another write.
      const ref2 = args.pr ? parsePrRef(args.pr) : null;
      const prNumber = ref2?.number ?? (args.pr ? Number(String(args.pr).replace(/^#/, "")) : pick.pr);
      if ((args.confirmation_id && args.confirmation_id !== pick.id) || prNumber !== pick.pr
          || (ref2 && lower(`${ref2.owner}/${ref2.repo}`) !== lower(pick.repo))) {
        refuseUngrounded("confirmation_not_in_message", `the user's command names the write on ${pick.repo}#${pick.pr}, not the one asked for`);
      }
    } else {
      if (args.confirmation_id) {
        pick = pending.find((c) => c.id === args.confirmation_id);
      } else if (args.pr) {
        const ref = parsePrRef(args.pr);
        const n = ref?.number ?? Number(String(args.pr).replace(/^#/, ""));
        const matches = pending.filter((c) => c.pr === n && (!ref || lower(c.repo) === lower(`${ref.owner}/${ref.repo}`)));
        pick = matches.length === 1 ? matches[0] : undefined;
        if (matches.length > 1) throw new ToolRefused("which_confirmation", "more than one write waits on that pull request: pass confirmation_id");
      } else if (pending.length === 1) {
        pick = pending[0];
      } else {
        throw new ToolRefused("which_confirmation", "more than one write waits for the user: ask which pull request");
      }
      if (!pick) throw new ToolRefused("confirmation_not_found", "no write of that pull request waits for the user");
    }
    return { userId, via, id: pick.id, repo: pick.repo, pr: pick.pr };
  });
  const answer = await reviewToolPorts.decide(chosen.userId, chosen.id, args.decision, decidedViaOf(chosen.via), stillActing(claims, chosen.userId));
  if (answer.http >= 400) {
    const body = answer.body as { error?: string };
    throw new ToolRefused(String(body.error ?? "decision_refused"), "the decision was not taken");
  }
  return { ok: true, confirmation_id: chosen.id, pr: `${chosen.repo}#${chosen.pr}`, ...answer.body };
}

export async function reviewModeSet(claims: AssistantTokenClaims, args: { mode: string }): Promise<Record<string, unknown>> {
  requireRouter(claims);
  requireReviews();
  // Turning confirmations off is never the assistant's to do: one misreading would let every later merge through
  // unasked. It is a setting the person changes themselves.
  if (args.mode === LOOSER_MODE) {
    throw new ToolRefused("needs_the_person", "turning confirmations off is done by the user in their settings, not by the assistant: tell them where");
  }
  if (!(REVIEW_MODES_SETTABLE as readonly string[]).includes(args.mode)) {
    throw new ToolRefused("invalid_arguments", `mode must be one of ${REVIEW_MODES_SETTABLE.join(", ")}`);
  }
  return inTransaction(async (q) => {
    const { userId, via } = await attendedTurn(q, claims);
    const store = { query: (text: string, params?: unknown[]) => q(text, params) };
    const before = await getReviewMode(store, userId);
    const saved = await setReviewMode(store, userId, args.mode as "high_risk_confirm");
    logger.info({ userId, from: before.mode, to: saved.mode, via: via.kind }, "assistant.review_mode_set");
    return { ok: true, review_mode: saved.mode, was: before.mode };
  });
}

/** What the user is shown and may type to run an action: `/name args`. */
export const actionCommand = (name: string, args: string): string => `/${name}${args ? ` ${args}` : ""}`;

const squash = (s: string): string => s.replace(/\s+/g, "").toLowerCase();

/**
 * Whether the person's message is this action's command, typed whole: the message is `/name` and what follows it (`/brief off`,
 * `/brief10:0`), nothing else, and what follows is the arguments the call carries, spacing and case aside. Only then does the
 * action run at once; anything else, however plainly it seems to ask, is shown to the person as the command, to run with a press.
 */
export function typedActionCommand(text: string, name: string, args: string): boolean {
  const m = new RegExp(`^\\s*/${escapeRe(name)}(?![a-z_-])([^\\n]*)$`, "i").exec(text.trim());
  return !!m && squash(m[1]) === squash(args);
}

export async function channelAction(claims: AssistantTokenClaims, args: { name: string; args?: string }): Promise<Record<string, unknown>> {
  requireRouter(claims);
  const name = String(args.name ?? "").trim().replace(/^\/+/, "");
  const actionArgs = String(args.args ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!name) throw new ToolRefused("invalid_arguments", "name the action, as the channel listed it");
  // A handoff's name is Claw's, not a channel command: an action under that name would reach the channel without what a handoff carries.
  if (lower(name) === REVIEW_HANDOFF_ACTION) {
    throw new ToolRefused("action_reserved", `${REVIEW_HANDOFF_ACTION} is not a channel action: a review by someone else is asked with review_start`);
  }
  if (actionArgs.length > ACTION_ARGS_MAX) throw new ToolRefused("invalid_arguments", `args is at most ${ACTION_ARGS_MAX} characters`);
  const command = actionCommand(name, actionArgs);
  const attachRef = attachRefOf(name, actionArgs);
  const sent = await inTransaction(async (q) => {
    let turn: Awaited<ReturnType<typeof attendedTurn>>;
    // Whether this is a turn that has read untrusted text (a development environment list, `devenv-tools.ts`) putting the attach
    // command of one of the user's own sessions to them: the one thing such a turn may still do, and only as a button.
    let untrustedAttach = false;
    try {
      turn = await attendedTurn(q, claims);
    } catch (err) {
      if (!(err instanceof ToolRefused && err.code === "read_untrusted" && attachRef)) throw err;
      turn = await attendedTurn(q, claims, { readUntrustedOk: true });
      if (!(await ownAttachRef(turn.userId, attachRef))) throw err;
      untrustedAttach = true;
    }
    const { userId, message } = turn;
    // Only what the channel that carried this message said it can do: Claw knows no channel's commands.
    const offered = message.context.actions.find((a) => a.name.replace(/^\/+/, "") === name);
    if (!offered) {
      throw new ToolRefused("action_not_offered", "the channel did not list that action with this message: tell the user what to type instead");
    }
    if (!message.context.channel_message_id) {
      throw new ToolRefused("no_channel", "this message did not come through a channel that runs actions");
    }
    // Listed is what the channel can do; asked is what the person wants. Only the command typed whole runs at once: the router
    // reads what workers wrote beside the message, so how it read a sentence never changes a setting. Anything else is put to
    // the person as the exact command, with a button, and runs only when they press it (or type it).
    if (untrustedAttach || !typedActionCommand(message.content, name, actionArgs)) {
      const zh = /\p{Script=Han}/u.test(message.content);
      const confirm = await recordActionConfirm(q, {
        userId, sessionId: claims.sid, key: `${claims.mid}\u0000${name}\u0000${actionArgs}`,
        text: zh ? `要执行 ${command} 吗？点下面的按钮执行，或直接回复 ${command}。` : `Run ${command}? Press the button below to run it, or reply ${command}.`,
        action: { name, args: actionArgs, message_id: claims.mid, channel_message_id: message.context.channel_message_id },
      });
      if (confirm && confirm.subscribers === 0) {
        throw new ToolRefused("no_channel", `no channel of the user can show a button now: tell them to type ${command} themselves`);
      }
      return { confirm };
    }
    const eventId = deterministicEventId("assistant.action", claims.mid, `${name}\u0000${actionArgs}`);
    const payload: AssistantActionPayload = {
      type: "assistant.action", event_id: eventId, occurred_at: new Date().toISOString(), user_id: userId,
      message_id: claims.mid, channel_message_id: message.context.channel_message_id, action: { name, args: actionArgs },
    };
    const subs = await actionSubscriptions(q, userId, claims);
    if (!subs.length) throw new ToolRefused("no_channel", "no channel of the user runs actions now: tell them the setting cannot be changed from here");
    await enqueue(eventId, subs, payload, q);
    return { eventId };
  });
  if ("confirm" in sent) {
    // `null`: the same call was made before in this turn, and its button is already in front of the user.
    if (sent.confirm) await sent.confirm.announce();
    return {
      ok: true, ran: false, command, ...(sent.confirm ? { say_id: sent.confirm.sayId } : {}),
      note: `nothing has run: the user was shown ${command} with a button, and it runs only when they press it (or type it). Do not say it is done.`,
    };
  }
  void reviewToolPorts.kick().catch((err) => logger.error({ err }, "assistant.action_kick_failed"));
  return { ok: true, ran: true, event_id: sent.eventId, action: name, args: actionArgs, note: "the channel runs it as if the user typed it; it reports the result itself" };
}

/** What the router is shown about reviews beside the item list, for one turn. Nothing when the turn answers no message. */
export async function reviewContextFor(userId: string, sessionId: string, messageId: string): Promise<{
  confirmations: PendingConfirmation[]; reviewMode: string; message: TurnMessage | null;
}> {
  const q: Querier = (text, params) => db.query(text, params);
  const message = await turnMessage(q, sessionId, messageId);
  if (!CLAW_GITHUB_REVIEW_ENABLED) return { confirmations: [], reviewMode: DEFAULT_REVIEW_MODE, message };
  const [confirmations, mode] = await Promise.all([pendingConfirmationsFor(q, userId), getReviewMode(db, userId)]);
  return { confirmations, reviewMode: mode.mode, message };
}
