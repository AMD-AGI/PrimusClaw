// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The agents card (`/agents`): per machine its agents, per online agent a "New session" form (a folder from the roots it reported,
 * a subfolder to type, one button) and the conversations a terminal has open, then the user's sessions with Attach / Detach / Close
 * (`listSessions` says which; the rest is behind "Earlier sessions"). Every button carries {"primusclaw": "remote", "op": ...}; the
 * worker checks every click against Claw's own lists, never against the card.
 */
import type { AgentsInput } from "../remote/ports.js";
import type { Lang } from "../locales/lang.js";
import { remoteText } from "../locales/remote.js";
import { type RemoteButton, remoteButton } from "../remote/actions.js";
import { stopOnRow } from "./stop-button.js";
import { agentRoots, kindLabel, startsUnattended } from "../remote/agents.js";
import { type ApprovalInput, approvalInput } from "./machine-views.js";
import { type ConversationItem, conversationItems, moreButtons } from "./conversations-view.js";
import { resumableOf } from "../remote/conversations.js";
import { healthLines } from "../remote/health.js";
import { lit, neutral, plain } from "../remote/inert.js";
import { AGENT_BLOCKS_MAX, ROOT_MAX, SUBFOLDER_MAX } from "../remote/limits.js";
import {
  type ListedConversation,
  type ListedSession,
  type Listing,
  activityMark,
  byConnector,
  lastUsed,
  listSessions,
  moreWaiting,
  offlineSince,
} from "../remote/listing.js";
import { placeOf } from "../remote/lines.js";
import { type Agent, type Connector, agentById } from "../remote/model.js";

/** Where a new session starts: a choice of the roots the agent reported and a subfolder, or (none reported) the whole folder. */
export type StartFolder =
  | {
      readonly kind: "roots";
      readonly label: string;
      readonly roots: readonly { title: string; value: string }[];
      readonly subfolder: FolderInput;
    }
  | { readonly kind: "folder"; readonly input: FolderInput };

export interface FolderInput {
  readonly label: string;
  readonly placeholder: string;
  readonly maxLength: number;
}

/** One online agent's block. Input ids carry the slot: a card's inputs all come back with every button. */
export interface AgentBlock {
  readonly kind: "agent";
  readonly slot: number;
  /** `icon name`, inert. */
  readonly title: string;
  readonly unattendedNote: string | null;
  /** null for an agent of kind `attach`, which starts no conversation of its own. */
  readonly start: {
    readonly folder: StartFolder;
    readonly approval: ApprovalInput | null;
    readonly button: RemoteButton;
  } | null;
  readonly conversations: readonly ConversationItem[];
  /** An agent of kind `attach` with no conversation to list: none is open (else), or it cannot be told now. */
  readonly nothingOpen: string | null;
}

export interface SessionRow {
  readonly kind: "session";
  readonly number: number;
  readonly line: string;
  readonly buttons: readonly RemoteButton[];
}

export type AgentsItem =
  | { readonly kind: "lead"; readonly text: string }
  | { readonly kind: "machine"; readonly text: string; readonly separator: boolean }
  | { readonly kind: "versionNote"; readonly text: string }
  | { readonly kind: "problems"; readonly lines: readonly string[] }
  | { readonly kind: "subtle"; readonly text: string }
  | AgentBlock
  /** What of a machine is not listed: its earlier sessions, the hidden ones. */
  | { readonly kind: "more"; readonly buttons: readonly RemoteButton[] }
  | { readonly kind: "heading"; readonly text: string }
  | SessionRow
  | { readonly kind: "plain"; readonly text: string }
  | { readonly kind: "footer"; readonly text: string };

export interface AgentsView {
  readonly lang: Lang;
  /** false: the sessions part alone (`/agent sessions`). */
  readonly machines: boolean;
  readonly title: string;
  readonly items: readonly AgentsItem[];
  readonly actions: readonly RemoteButton[];
  /** The session ids it lists in order: the numbers of `/agent attach N`. */
  readonly listing: readonly string[];
}

function startOf(connector: Connector, agent: Agent, slot: number, lang: Lang): AgentBlock["start"] {
  if (agent.kind === "attach") return null;
  const words = remoteText.in(lang);
  const roots = agentRoots(agent);
  const folder: StartFolder =
    roots.length > 0
      ? {
          kind: "roots",
          label: words.folder,
          roots: roots.map((root) => ({ title: neutral(root, 100), value: root })),
          subfolder: { label: words.subfolder, placeholder: words.subfolderExample, maxLength: SUBFOLDER_MAX },
        }
      : { kind: "folder", input: { label: words.folderOnMachine, placeholder: "/home/me/repo", maxLength: ROOT_MAX } };
  const approval = approvalInput(agent, slot, lang);
  const button = remoteButton(words.newSession, "new", "positive", {
    connector_id: connector.connectorId,
    agent_id: agent.agentId,
    slot,
  });
  return { folder, approval, button };
}

/** Why an agent of kind `attach` lists no conversation. */
function nothingOpen(agent: Agent, listing: Listing, lang: Lang): string {
  const words = remoteText.in(lang);
  const refs = resumableOf(agent);
  if (listing.shown.some((s) => s.terminal && refs.some((e) => e.ref === s.entry?.ref)))
    return words.noOtherTerminalOpen;
  return refs.some((e) => e.state === "unknown") ? words.cannotTellOpen : words.noTerminalOpen;
}

function agentBlock(
  connector: Connector,
  agent: Agent,
  slot: number,
  input: AgentsInput,
  listing: Listing,
): AgentBlock {
  const lang = input.lang ?? "en";
  const { icon, label } = kindLabel(agent.kind);
  const ofAgent = (c: ListedConversation): boolean => c.connector === connector && c.agent === agent;
  const conversations = conversationItems(listing.open.filter(ofAgent), input.now, lang);
  const more = listing.openMore.filter(ofAgent).length;
  if (more > 0) conversations.push({ kind: "more", text: remoteText.in(lang).moreTerminals({ n: more }) });
  return {
    kind: "agent",
    slot,
    title: `${icon} ${lit(agent.name, 60) || label}`,
    unattendedNote: startsUnattended(agent) ? remoteText.in(lang).unattendedNote : null,
    start: startOf(connector, agent, slot, lang),
    conversations,
    nothingOpen: agent.kind === "attach" && conversations.length === 0 ? nothingOpen(agent, listing, lang) : null,
  };
}

/** What a machine's heading says: its name, online or since when it is offline, its connector's version and health. */
function machineHeading(connector: Connector, input: AgentsInput, separator: boolean): AgentsItem[] {
  const lang = input.lang ?? "en";
  const words = remoteText.in(lang);
  const state = connector.online ? words.online : offlineSince(connector, lang, input.zone);
  const text = words.machineLine({ name: lit(connector.name, 80), state });
  const items: AgentsItem[] = [{ kind: "machine", text, separator }];
  const note = input.setup.versionNote(connector, lang);
  if (note) items.push({ kind: "versionNote", text: note });
  const problems = healthLines(connector, lang);
  if (problems.length > 0) items.push({ kind: "problems", lines: problems });
  if (connector.agents.length === 0) items.push({ kind: "subtle", text: words.noAgentReported });
  return items;
}

/** The machines: an offline one says since when and lists nothing, as nothing on it can be used until it is back. */
function machineItems(input: AgentsInput, listing: Listing): AgentsItem[] {
  const lang = input.lang ?? "en";
  const words = remoteText.in(lang);
  const items: AgentsItem[] = [];
  let slot = 0;
  let more = 0;
  for (const connector of input.connectors) {
    items.push(...machineHeading(connector, input, slot > 0 || items.length > 0 || Boolean(input.lead)));
    if (!connector.online) continue;
    for (const agent of connector.agents) {
      if (connector.connectorId && slot < AGENT_BLOCKS_MAX) {
        items.push(agentBlock(connector, agent, slot, input, listing));
        slot += 1;
      } else more += 1;
    }
    const buttons = moreButtons(connector, listing, lang);
    if (buttons.length > 0) items.push({ kind: "more", buttons });
  }
  if (more)
    items.push({ kind: "subtle", text: more === 1 ? words.moreAgent({ n: more }) : words.moreAgents({ n: more }) });
  return items;
}

function sessionButtons({ session, terminal }: ListedSession, input: AgentsInput, lang: Lang): RemoteButton[] {
  const words = remoteText.in(lang);
  const sid = session.sessionId;
  // Leaving a conversation a terminal has open ends nothing there: one Disconnect. A session this chat made is left, or closed.
  const close = terminal
    ? remoteButton(words.disconnectTerminal, "close", "default", { session_id: sid })
    : remoteButton(words.close, "close", "destructive", { session_id: sid });
  if (sid !== input.attached) return [remoteButton(words.attach, "attach", "positive", { session_id: sid }), close];
  const stop = stopOnRow(sid, input.stop, "agents", lang);
  if (terminal) return [...stop, close];
  return [remoteButton(words.detach, "detach", null, { session_id: sid, view: "agents" }), ...stop, close];
}

/** A session's row: its name first, then (one with no terminal) whose it is, its folder and machine, and when it was last used or
 * that the chat is on it. */
function sessionRows(input: AgentsInput, shown: readonly ListedSession[]): SessionRow[] {
  const lang = input.lang ?? "en";
  const words = remoteText.in(lang);
  const machines = byConnector(input.connectors);
  return shown.map((listed, i) => {
    const { session, name, entry, terminal } = listed;
    const connector = machines.get(session.connectorId);
    const agent = agentById(connector, session.agentId);
    const what = [
      `${activityMark(entry, lang)}**${lit(name, 60) || words.newConversation}**`,
      terminal ? "" : plain(neutral(agent?.name, 60) || kindLabel(agent?.kind).label),
      placeOf(session.cwd, lit),
      plain(neutral(connector?.name, 40)),
    ];
    const facts = session.sessionId === input.attached ? words.attached : lastUsed(listed, input.now, lang);
    const line = words.sessionLine({ n: i + 1, what: what.filter(Boolean).join(" · "), facts });
    return { kind: "session", number: i + 1, line, buttons: sessionButtons(listed, input, lang) };
  });
}

/** The agents card as a view: what it says and what each button does. */
export function agentsView(input: AgentsInput): AgentsView {
  const lang = input.lang ?? "en";
  const machines = input.machines ?? true;
  const words = remoteText.in(lang);
  const listing = listSessions(input);
  const { shown } = listing;
  const items: AgentsItem[] = input.lead ? [{ kind: "lead", text: input.lead }] : [];
  if (machines) items.push(...machineItems(input, listing));
  if (shown.length > 0 && machines) items.push({ kind: "heading", text: `**${words.yourSessions}**` });
  items.push(...sessionRows(input, shown));
  const more = moreWaiting(listing, input).length;
  if (more > 0) items.push({ kind: "subtle", text: words.moreWaiting({ n: more }) });
  if (shown.length === 0 && !machines) items.push({ kind: "plain", text: words.noActiveSessions });
  if (machines) items.push({ kind: "footer", text: words.typingWorks });
  const actions = [remoteButton(machines ? words.refresh : words.allAgents, "list")];
  // (another machine is always one tap away: what `/agent pair` gives)
  if (machines) actions.push(remoteButton(words.connectNewMachine, "pair"));
  return {
    lang,
    machines,
    title: machines ? words.yourAgents : words.yourSessions,
    items,
    actions,
    listing: shown.map((s) => s.session.sessionId),
  };
}
