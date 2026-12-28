// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The machines, agents and sessions of a user as lists: `/agents` and `/agent sessions` as text, which sessions and conversations
 * the cards list first and which only behind "Earlier sessions" (`listSessions`), and the facts a card shows.
 */
import { pyRstrip } from "../text/py-text.js";
import type { Lang } from "../locales/lang.js";
import { remoteText } from "../locales/remote.js";
import { kindLabel } from "./agents.js";
import { type Conversation, type ConversationState, inTerminal, needsYou, resumableOf } from "./conversations.js";
import { healthLines } from "./health.js";
import { lit, neutral } from "./inert.js";
import { MARKS } from "./marks.js";
import { CARD_ROWS_MAX, QUIET_SESSION_SECONDS, SESSION_CARD_MAX, SESSIONS_SHOWN, WAITING_FOR_MAX } from "./limits.js";
import type { Agent, Connector, Session } from "./model.js";
import type { ConnectorSetupWords } from "./setup.js";
import { ago, agoEpoch, parseIsoSeconds, stamp } from "./time.js";

/** How an offline machine is shown: when it was last seen, in the person's time zone (`last_seen_at`, else its last heartbeat). */
export function offlineSince(connector: Connector, lang: Lang = "en", zone = "UTC"): string {
  const at = parseIsoSeconds(connector.lastSeenAt || connector.heartbeatAt);
  const words = remoteText.in(lang);
  return at === null ? words.offline : words.offlineSince({ stamp: stamp(at, zone) });
}

/** Sessions newest first (by `updated_at` as Claw wrote it), the order kept among equals. */
export function newestFirst(sessions: readonly Session[]): Session[] {
  const key = (s: Session): string => s.updatedAt;
  return [...sessions].sort((a, b) => (key(a) < key(b) ? 1 : key(a) > key(b) ? -1 : 0));
}

/** The active sessions (a closed one can be neither attached nor closed). */
export function activeSessions(sessions: readonly Session[]): Session[] {
  return sessions.filter((s) => s.status === "active" && s.sessionId !== "");
}

/** The connectors by id. */
export function byConnector(connectors: readonly Connector[]): Map<string, Connector> {
  return new Map(connectors.map((c) => [c.connectorId, c]));
}

/** What says which sessions and conversations a card lists. */
export interface Listable {
  readonly connectors: readonly Connector[];
  readonly sessions: readonly Session[];
  /** The session the chat is attached to. */
  readonly attached: string | null;
  readonly now: number;
  /** Session id -> (title, the ref of the terminal conversation it joined, "" for none) of the sessions this chat started. */
  readonly names?: ReadonlyMap<string, { readonly title: string; readonly ref: string }>;
  /** Session id -> the machine's conversation id of this chat's own sessions. */
  readonly own?: ReadonlyMap<string, string>;
  /** Session ids with an approval card open. */
  readonly waiting?: ReadonlySet<string>;
}

/** A session as the cards list it. */
export interface ListedSession {
  readonly session: Session;
  /** What it is called: its conversation's title as the machine says it now, else what this chat knew it by; "" for neither. */
  readonly name: string;
  /** Its conversation, as the machine reports it now (null: not reported). */
  readonly entry: Conversation | null;
  /** It is on a conversation of a terminal's: leaving it ends nothing there. */
  readonly terminal: boolean;
}

/** One agent's conversation, on the machine and agent it is listed under. */
export interface ListedConversation {
  readonly connector: Connector;
  readonly agent: Agent;
  readonly entry: Conversation;
  /** This chat's session on it, which it left without disconnecting: Connect goes back to that one. */
  readonly left: string | undefined;
}

export interface Listing {
  /** "Your sessions": the one the chat is attached to, then the newest. */
  readonly shown: readonly ListedSession[];
  /** What a terminal has open now and this chat is not attached to: those that wait for their person, then the newest. */
  readonly open: readonly ListedConversation[];
  /** The ones of them a card has no room for: they are behind "Earlier sessions". */
  readonly openMore: readonly ListedConversation[];
  /** Behind "Earlier sessions": sessions nobody has used for a day, and the conversations `open` has not. */
  readonly earlier: {
    readonly sessions: readonly ListedSession[];
    readonly conversations: readonly ListedConversation[];
  };
}

/** Of two reports of one conversation, the lower says more of it. */
const SAYS: Readonly<Record<ConversationState, number>> = { live: 1, attached: 2, idle: 3, unknown: 4 };
const says = (entry: Conversation): number => (entry.input === "terminal" ? 0 : SAYS[entry.state]);

/** Every conversation the online machines report, once: two agents, or machines, that share a directory both report it, and it is
 * listed where its terminal can be typed into, else where it is open. */
function reported(connectors: readonly Connector[]): Map<string, ListedConversation> {
  const found = new Map<string, ListedConversation>();
  for (const connector of connectors.filter((c) => c.online)) {
    for (const agent of connector.agents) {
      for (const entry of resumableOf(agent)) {
        const known = found.get(entry.ref);
        if (!known || says(entry) < says(known.entry))
          found.set(entry.ref, { connector, agent, entry, left: undefined });
      }
    }
  }
  return found;
}

/** A session as the cards list it, with the conversation it is on and the terminal's one it joined, "" where this chat knows of none. */
function rowOf(
  session: Session,
  from: Listable,
  all: ReadonlyMap<string, ListedConversation>,
): { row: ListedSession; conversation: string; joined: string } {
  const { title, ref: joined } = from.names?.get(session.sessionId) ?? { title: "", ref: "" };
  const conversation = joined || (from.own?.get(session.sessionId) ?? "");
  const entry = all.get(conversation)?.entry ?? null;
  const terminal = joined !== "" && (entry === null || entry.state === "unknown" || inTerminal(entry));
  return { row: { session, name: (joined ? entry?.title : "") || title, entry, terminal }, conversation, joined };
}

/** The session Connect goes back to; another one is needed where this one only watches and the terminal can be typed into now. */
function goesBackTo(session: Session, entry: Conversation): string | undefined {
  return session.readOnly === true && entry.input === "terminal" ? undefined : session.sessionId;
}

/**
 * What the cards list, each session and conversation once. First, what the person can use now: the session the chat is attached
 * to, the ones used today, and the conversations a terminal has open. Behind "Earlier sessions", what is over but can be taken up
 * again. Nowhere: a closed session, one of a machine that is not connected any more, a second session on the same conversation,
 * and (until it is back) one of an offline machine.
 */
export function listSessions(from: Listable): Listing {
  const all = reported(from.connectors);
  const machines = byConnector(from.connectors);
  const mustShow = (s: Session): boolean => s.sessionId === from.attached || (from.waiting?.has(s.sessionId) ?? false);
  const online = (s: Session): boolean => machines.get(s.connectorId)?.online === true;
  const usable = newestFirst(activeSessions(from.sessions)).filter((s) => machines.has(s.connectorId));
  const waiting = usable.filter((s) => s.sessionId !== from.attached && mustShow(s));
  const ordered = [
    ...usable.filter((s) => s.sessionId === from.attached),
    ...waiting.filter(online),
    ...waiting.filter((s) => !online(s)),
    ...usable.filter((s) => !mustShow(s) && online(s)),
  ];
  const shown: ListedSession[] = [];
  const quiet: ListedSession[] = [];
  const listed = new Set<string>();
  const left = new Map<string, string | undefined>();
  for (const session of ordered) {
    const { row, conversation, joined } = rowOf(session, from, all);
    if (joined && (listed.has(joined) || left.has(joined))) continue;
    if (joined && !mustShow(session) && row.entry !== null && inTerminal(row.entry)) {
      left.set(joined, goesBackTo(session, row.entry)); // (listed with the terminals: it is one)
      continue;
    }
    if (conversation) listed.add(conversation);
    const first = mustShow(session)
      ? shown.length < CARD_ROWS_MAX
      : shown.length < SESSION_CARD_MAX && !isQuiet(session, from.now);
    (first ? shown : quiet).push(row);
  }
  const offered = [...all.values()]
    .filter((c) => c.entry.state !== "attached" && !listed.has(c.entry.ref))
    .map((c) => ({ ...c, left: left.get(c.entry.ref) }));
  const inTerminals = offered.filter((c) => inTerminal(c.entry));
  // (sessions that take more than their own rows, for their open approvals, leave fewer to the terminals)
  const room = Math.min(CARD_ROWS_MAX, CARD_ROWS_MAX + SESSION_CARD_MAX - shown.length);
  const open = fitting(inTerminals, (c) => (needsYou(c.entry) ? Number.MAX_VALUE : usedAt(c)), room);
  const openMore = inTerminals.filter((c) => !open.includes(c));
  return {
    shown,
    open,
    openMore,
    earlier: { sessions: quiet, conversations: offered.filter((c) => !open.includes(c)) },
  };
}

/** Of `listing`'s earlier sessions, the ones with an approval open: there are too many for the first view. (An offline machine has no
 * "Earlier sessions", and takes no answer.) */
export function moreWaiting(listing: Listing, from: Listable): ListedSession[] {
  const machines = byConnector(from.connectors);
  return listing.earlier.sessions.filter(
    ({ session: s }) => from.waiting?.has(s.sessionId) === true && machines.get(s.connectorId)?.online === true,
  );
}

/** Of `rows`, the `room` with the highest `rank`, in the order they came. */
export function fitting<T>(rows: readonly T[], rank: (row: T) => number, room = CARD_ROWS_MAX): T[] {
  const best = new Set([...rows].sort((a, b) => rank(b) - rank(a)).slice(0, room));
  return rows.filter((row) => best.has(row));
}

/** When a listed session or conversation was last used, in seconds since the epoch; 0 when nothing says. */
export function usedAt(listed: ListedSession | ListedConversation): number {
  if ("connector" in listed) return listed.entry.updatedAt ?? 0;
  const inItsTerminal = listed.terminal ? (listed.entry?.updatedAt ?? null) : null;
  return inItsTerminal ?? parseIsoSeconds(listed.session.updatedAt) ?? 0;
}

function isQuiet(session: Session, now: number): boolean {
  const at = parseIsoSeconds(session.updatedAt);
  return at !== null && now - at > QUIET_SESSION_SECONDS;
}

/** The other active sessions on the conversation session `target` is on: disconnecting from it disconnects them too. */
export function copiesOf(
  target: string,
  sessions: readonly Session[],
  names: ReadonlyMap<string, { readonly conversationRef: string }>,
): string[] {
  const ref = names.get(target)?.conversationRef;
  if (!ref) return [];
  return activeSessions(sessions)
    .map((s) => s.sessionId)
    .filter((sid) => sid !== target && names.get(sid)?.conversationRef === ref);
}

export interface SessionFacts {
  /** `icon name` of its agent. */
  readonly who: string;
  /** The machine's name. */
  readonly host: string;
  /** `attached, active, 2 h ago`. */
  readonly facts: string;
}

const SESSION_STATUS = { active: "statusActive", closed: "statusClosed" } as const;

/** Who, where and how one session of a listing is. A status Claw has no words for here is shown as it came, made inert. */
export function sessionFacts(
  session: Session,
  connectors: ReadonlyMap<string, Connector>,
  attached: string | null,
  now: number,
  lang: Lang = "en",
): SessionFacts {
  const words = remoteText.in(lang);
  const connector = connectors.get(session.connectorId);
  const agent = connector?.agents.find((a) => a.agentId === session.agentId);
  const { icon, label } = kindLabel(agent?.kind);
  const status = session.status;
  const facts = [
    Object.hasOwn(SESSION_STATUS, status)
      ? words[SESSION_STATUS[status as keyof typeof SESSION_STATUS]]
      : neutral(status, 40),
    ago(now, session.updatedAt, lang),
  ];
  if (session.sessionId === attached) facts.unshift(words.attached);
  return {
    who: `${icon} ${neutral(agent?.name, 40) || label}`,
    host: neutral(connector?.name, 40) || words.aMachine,
    facts: facts.filter((f) => f).join(words.factsSep),
  };
}

/** `/agents` as text. With no machine: the exact commands that connect one (markdown, for a rich message). */
export function agentsText(connectors: readonly Connector[], setup: ConnectorSetupWords, lang: Lang = "en"): string {
  if (connectors.length === 0) return setup.connectMarkdown(lang);
  const words = remoteText.in(lang);
  const blocks = [`**${words.yourAgents}**`];
  for (const connector of connectors) {
    const state = connector.online ? `\u{1f7e2} ${words.online}` : offlineSince(connector, lang);
    const lines = [words.machineLine({ name: neutral(connector.name, 80), state })];
    const note = setup.versionNote(connector, lang);
    if (note) lines.push(note);
    for (const agent of connector.agents) {
      const { icon, label } = kindLabel(agent.kind);
      lines.push(`- ${icon} ${neutral(agent.name, 60) || label} (\`${neutral(agent.agentId, 64)}\`)`);
    }
    if (lines.length === 1) lines.push(`- ${words.noAgentReported}`);
    lines.push(...healthLines(connector, lang).map((line) => `- ${line}`));
    blocks.push(lines.join("\n"));
  }
  blocks.push(words.startOneText + setup.offlineHint(lang));
  return blocks.join("\n\n");
}

/** The message, and the session ids in the order shown: the newest sessions first, numbered for `/agent attach N`. */
export function sessionsText(
  sessions: readonly Session[],
  connectors: readonly Connector[],
  attached: string | null,
  now: number,
  lang: Lang = "en",
): { text: string; listing: string[] } {
  const words = remoteText.in(lang);
  const shown = newestFirst(sessions).slice(0, SESSIONS_SHOWN);
  if (shown.length === 0) return { text: words.noSessionsText, listing: [] };
  const index = byConnector(connectors);
  const lines = [`**${words.yourSessions}**`];
  shown.forEach((session, i) => {
    const { who, host, facts } = sessionFacts(session, index, attached, now, lang);
    lines.push(words.sessionLineText({ n: i + 1, who, host, cwd: neutral(session.cwd, 80), facts }));
  });
  lines.push(words.goBackText);
  return { text: lines.join("\n\n"), listing: shown.map((s) => s.sessionId) };
}

/** What a conversation's terminal is doing, to stand before its name: waiting for you (with what for), working; "" for neither. */
export function activityMark(entry: Conversation | null, lang: Lang): string {
  const words = remoteText.in(lang);
  if (entry !== null && needsYou(entry)) {
    const why = lit(entry.waitingFor, WAITING_FOR_MAX);
    return words.waitingForYouMark({ mark: MARKS.needsYou }) + (why ? words.waitingWhy({ why }) : "") + " · ";
  }
  return entry?.activity === "working" ? words.workingMark({ mark: MARKS.working }) : "";
}

/** One conversation of the machine's own: what its terminal is doing first, then its title, folder and last activity. */
export function conversationLine(entry: Conversation, now: number, lang: Lang): string {
  const when = agoEpoch(now, entry.updatedAt, lang);
  const title = lit(entry.title, 80) || remoteText.in(lang).untitled;
  return `${activityMark(entry, lang)}${title} · ${lit(entry.cwd, 60)}` + (when ? ` · ${when}` : "");
}

/** How long ago a listed session was last used: its terminal's conversation, as the machine says it, else the session itself. */
export function lastUsed(listed: ListedSession, now: number, lang: Lang): string {
  const at = listed.terminal ? (listed.entry?.updatedAt ?? null) : null;
  return at === null ? ago(now, listed.session.updatedAt, lang) : agoEpoch(now, at, lang);
}

/** The console has a page per remote session, and the list of them, under this path. */
export const SESSION_PAGE_PATH = "/primus-claw/agent-sessions";

/** The console page of one session (or of the list, with no id); "" with no base (the worker was not told where it is). */
export function sessionPageUrl(base: string, sessionId = ""): string {
  if (!base) return "";
  const sid = /^[0-9a-fA-F-]{8,64}$/.test(sessionId) ? sessionId : "";
  return `${pyRstrip(base, "/")}${SESSION_PAGE_PATH}` + (sid ? `/${sid}` : "");
}
