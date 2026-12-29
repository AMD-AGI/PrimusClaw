// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The sessions card: per machine (an offline one says since when) and per agent, the user's sessions with "Switch to it" (the one
 * the chat is on says so) and Close, or Disconnect for a terminal's, then the conversations a terminal has open and how each is
 * shared (`listSessions` says which; the rest is behind "Earlier sessions"). Whatever needs the user comes first and says so: a
 * session with an approval card open (`waiting`) and a conversation whose terminal waits for its person; a line under the title
 * counts them.
 */
import type { SessionsInput } from "../remote/ports.js";
import type { Lang } from "../locales/lang.js";
import { remoteText } from "../locales/remote.js";
import { type RemoteButton, remoteButton } from "../remote/actions.js";
import { stopOnRow } from "./stop-button.js";
import { kindLabel, watchesLive } from "../remote/agents.js";
import { needsYou } from "../remote/conversations.js";
import { moreButtons, openButton, shareNote } from "./conversations-view.js";
import { lit } from "../remote/inert.js";
import {
  type ListedConversation,
  type ListedSession,
  type Listing,
  activityMark,
  conversationLine,
  lastUsed,
  listSessions,
  moreWaiting,
  offlineSince,
} from "../remote/listing.js";
import { MARKS } from "../remote/marks.js";
import type { Agent, Connector } from "../remote/model.js";
import type { ConnectSteps } from "../remote/setup.js";

export type AgentRow =
  /** A session of the user's, numbered (`row-session-N`), and its buttons. */
  | {
      readonly kind: "session";
      readonly number: number;
      readonly line: string;
      readonly buttons: readonly RemoteButton[];
    }
  /** A conversation a terminal has open (`row-conv-N`, N counted over the whole card). */
  | { readonly kind: "conversation"; readonly rowId: number; readonly line: string }
  | { readonly kind: "buttons"; readonly buttons: readonly RemoteButton[] }
  | { readonly kind: "note"; readonly text: string };

export type SessionsItem =
  | { readonly kind: "lead"; readonly text: string }
  | { readonly kind: "badge"; readonly text: string }
  | { readonly kind: "machine"; readonly text: string; readonly online: boolean }
  | { readonly kind: "versionNote"; readonly text: string }
  | { readonly kind: "subtle"; readonly text: string }
  /** One agent (`row-agent-N`): its title and rows. */
  | { readonly kind: "agent"; readonly rowId: number; readonly title: string; readonly rows: readonly AgentRow[] }
  /** What of a machine is not listed: its earlier sessions, the hidden ones. */
  | { readonly kind: "more"; readonly buttons: readonly RemoteButton[] }
  | { readonly kind: "connect"; readonly steps: ConnectSteps };

export interface SessionsView {
  readonly lang: Lang;
  readonly title: string;
  readonly items: readonly SessionsItem[];
  readonly actions: readonly RemoteButton[];
  /** The active session ids in the order shown: the numbers of `/agent attach N`. */
  readonly listing: readonly string[];
}

/** Element ids are positions (names joined by "-" can collide): one counter per kind over the whole card. */
interface Counters {
  listing: string[];
  conversations: number;
  agents: number;
}

/** What needs the user among what is listed: an approval card open, or a terminal that waits for them. */
function needCount(listing: Listing, waiting: ReadonlySet<string>): number {
  const sessions = listing.shown.filter(
    (s) => waiting.has(s.session.sessionId) || (s.entry !== null && s.terminal && needsYou(s.entry)),
  );
  return sessions.length + listing.open.filter((c) => needsYou(c.entry)).length;
}

function sessionRow(listed: ListedSession, number: number, input: SessionsInput): AgentRow {
  const lang = input.lang ?? "en";
  const words = remoteText.in(lang);
  const { session, name, entry, terminal } = listed;
  const sid = session.sessionId;
  const mark =
    input.waiting?.has(sid) === true
      ? words.waitingApprovalMark({ mark: MARKS.needsYou })
      : activityMark(terminal ? entry : null, lang);
  const what = [
    `**${lit(name, 60) || words.newConversation}**`,
    lit(session.cwd, 80),
    lastUsed(listed, input.now, lang),
  ];
  const line = `${String(number)}. ${mark}${what.filter(Boolean).join(" · ")}`;
  const close = terminal
    ? remoteButton(words.disconnectTerminal, "close", "default", { session_id: sid, view: "sessions" })
    : remoteButton(words.close, "close", "destructive", { session_id: sid, view: "sessions" });
  const current = sid === input.attached; // (no switching to it: it is the one; closing it is still one tap)
  return {
    kind: "session",
    number,
    line: current ? line + words.current : line,
    buttons: current
      ? [...stopOnRow(sid, input.stop, "sessions", lang), close]
      : [remoteButton(words.switchToIt, "attach", "positive", { session_id: sid, view: "sessions" }), close],
  };
}

function conversationRows(listed: ListedConversation, input: SessionsInput, rowId: number, said: string): AgentRow[] {
  const lang = input.lang ?? "en";
  const { agent, entry } = listed;
  const row: AgentRow = { kind: "conversation", rowId, line: conversationLine(entry, input.now, lang) };
  if (!watchesLive(agent)) return [row, { kind: "note", text: remoteText.in(lang).terminalOnly }];
  // shared with the phone: typed into, or watched; never taken from the terminal (what that does is said once, under the first)
  const note = shareNote(agent, entry, lang);
  return [
    row,
    ...(note === said ? [] : [{ kind: "note" as const, text: note }]),
    { kind: "buttons", buttons: [openButton(listed, lang, "sessions")] },
  ];
}

/** One agent with what it lists, or null when that is nothing. */
function agentItem(
  connector: Connector,
  agent: Agent,
  listing: Listing,
  input: SessionsInput,
  counters: Counters,
): SessionsItem | null {
  const lang = input.lang ?? "en";
  const waiting = input.waiting ?? new Set<string>();
  const { icon, label } = kindLabel(agent.kind);
  const mine = listing.shown
    .filter(({ session: s }) => s.connectorId === connector.connectorId && s.agentId === agent.agentId)
    .sort((a, b) => Number(!waiting.has(a.session.sessionId)) - Number(!waiting.has(b.session.sessionId)));
  const rows = mine.map((listed) => {
    counters.listing.push(listed.session.sessionId);
    return sessionRow(listed, counters.listing.length, input);
  });
  const unlisted = moreWaiting(listing, input).filter(
    ({ session: s }) => s.connectorId === connector.connectorId && s.agentId === agent.agentId,
  );
  if (unlisted.length > 0) rows.push({ kind: "note", text: remoteText.in(lang).moreWaiting({ n: unlisted.length }) });
  // (stable: waiting first, else newest)
  const ofAgent = (c: ListedConversation): boolean => c.connector === connector && c.agent === agent;
  const open = listing.open.filter(ofAgent).sort((a, b) => Number(!needsYou(a.entry)) - Number(!needsYou(b.entry)));
  let said = "";
  for (const listed of open) {
    counters.conversations += 1;
    rows.push(...conversationRows(listed, input, counters.conversations, said));
    said = shareNote(agent, listed.entry, lang);
  }
  const more = listing.openMore.filter(ofAgent).length;
  if (more > 0) rows.push({ kind: "note", text: remoteText.in(lang).moreTerminals({ n: more }) });
  if (rows.length === 0) return null;
  counters.agents += 1;
  return { kind: "agent", rowId: counters.agents, title: `${icon} ${lit(agent.name, 60) || label}`, rows };
}

function machineItems(
  connector: Connector,
  listing: Listing,
  input: SessionsInput,
  counters: Counters,
): SessionsItem[] {
  const lang = input.lang ?? "en";
  const words = remoteText.in(lang);
  const online = connector.online;
  const state = online ? words.online : offlineSince(connector, lang, input.zone);
  const text = words.machineLine({ name: lit(connector.name, 80), state });
  const items: SessionsItem[] = [{ kind: "machine", text, online }];
  const note = input.setup.versionNote(connector, lang);
  if (note) items.push({ kind: "versionNote", text: note });
  const agents = connector.agents.flatMap((agent) => agentItem(connector, agent, listing, input, counters) ?? []);
  items.push(...agents);
  if (!online) return items; // (nothing on it can be used until it is back: only the session the chat is on is listed)
  if (connector.agents.length === 0) items.push({ kind: "subtle", text: words.noAgentReportedShort });
  else if (agents.length === 0) items.push({ kind: "subtle", text: words.noSession });
  const buttons = moreButtons(connector, listing, lang);
  if (buttons.length > 0) items.push({ kind: "more", buttons });
  return items;
}

/** The sessions card as a view. */
export function sessionsView(input: SessionsInput): SessionsView {
  const lang = input.lang ?? "en";
  const words = remoteText.in(lang);
  const items: SessionsItem[] = input.lead ? [{ kind: "lead", text: input.lead }] : [];
  const listing = listSessions(input);
  const need = needCount(listing, input.waiting ?? new Set<string>()) + moreWaiting(listing, input).length;
  if (need) items.push({ kind: "badge", text: words.nWaiting({ mark: MARKS.needsYou, n: need }) });
  const counters: Counters = { listing: [], conversations: 0, agents: 0 };
  for (const connector of input.connectors) items.push(...machineItems(connector, listing, input, counters));
  if (input.connectors.length === 0) items.push({ kind: "connect", steps: input.setup.connectSteps(lang) });
  const actions = [remoteButton(words.refresh, "switch", null, { session_id: input.attached ?? "" })];
  if (input.attached) actions.unshift(remoteButton(words.backButton, "row", null, { session_id: input.attached }));
  return { lang, title: words.yourSessions, items, actions, listing: counters.listing };
}
