// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * What is behind "Earlier sessions" of one machine: the sessions nobody has used for a day, the terminals the list had no room for,
 * the conversations no process runs (Take over, Hide), those the connector cannot tell, and last the runs of a single prompt, which
 * never were a terminal's. Only the newest are listed (`CARD_ROWS_MAX`; terminals and sessions with an approval open before anything
 * else), and how many more there are. Then Hide these, the hidden ones, and back to the list.
 */
import type { SessionsInput } from "../remote/ports.js";
import type { Lang } from "../locales/lang.js";
import { remoteText } from "../locales/remote.js";
import { type RemoteButton, remoteButton } from "../remote/actions.js";
import { kindLabel } from "../remote/agents.js";
import { lit, neutral, plain } from "../remote/inert.js";
import {
  type ListedConversation,
  type ListedSession,
  fitting,
  lastUsed,
  listSessions,
  moreWaiting,
  usedAt,
} from "../remote/listing.js";
import { MARKS } from "../remote/marks.js";
import { type Connector, agentById, connectorById } from "../remote/model.js";
import {
  type ConversationItem,
  conversationHeading,
  conversationItems,
  hiddenCount,
  openButton,
} from "./conversations-view.js";

export interface EarlierView {
  readonly lang: Lang;
  readonly title: string;
  readonly lead: string;
  readonly items: readonly ConversationItem[];
  readonly actions: readonly RemoteButton[];
}

/** Where a tap on this card that did not attach the chat comes back to: this card. */
const here = (connector: Connector) => ({ view: "earlier", connector_id: connector.connectorId });

function sessionItems(connector: Connector, listed: ListedSession, input: SessionsInput): ConversationItem[] {
  const lang = input.lang ?? "en";
  const words = remoteText.in(lang);
  const { session, name } = listed;
  const agent = agentById(connector, session.agentId);
  const where = [
    plain(neutral(agent?.name, 60) || kindLabel(agent?.kind).label),
    lit(session.cwd, 80),
    lastUsed(listed, input.now, lang),
  ];
  const fields = { session_id: session.sessionId, ...here(connector) };
  const waits = input.waiting?.has(session.sessionId) === true;
  return [
    {
      kind: "conversation",
      title:
        (waits ? words.waitingApprovalMark({ mark: MARKS.needsYou }) : "") + (lit(name, 80) || words.newConversation),
      where: where.filter(Boolean).join(" · "),
    },
    {
      kind: "buttons",
      buttons: [
        remoteButton(words.attach, "attach", "positive", fields),
        remoteButton(words.close, "close", "destructive", fields),
      ],
    },
  ];
}

function conversationButtons(listed: ListedConversation, lang: Lang): RemoteButton[] {
  const words = remoteText.in(lang);
  const { connector, agent, entry } = listed;
  if (entry.state === "live") return [openButton(listed, lang, "earlier")];
  const hide = remoteButton(words.hide, "hide", null, { ref: entry.ref, ...here(connector) });
  if (entry.state !== "idle") return [hide];
  const fields = { agent_id: agent.agentId, resume: entry.ref, ...here(connector) };
  return [remoteButton(words.takeOver, "new", "positive", fields), hide];
}

/** One group of conversations under its label; nothing when it has none. */
function groupItems(
  label: string,
  group: readonly ListedConversation[],
  separator: boolean,
  now: number,
  lang: Lang,
): ConversationItem[] {
  if (group.length === 0) return [];
  const words = remoteText.in(lang);
  return [
    { kind: "group", text: label, separator },
    ...group.flatMap((listed): ConversationItem[] => [
      conversationHeading(listed.entry, now, lang),
      ...(listed.entry.state === "live" ? [{ kind: "note" as const, text: words.stillRunning }] : []),
      { kind: "buttons", buttons: conversationButtons(listed, lang) },
    ]),
  ];
}

/** The earlier sessions of the machine `connectorId`; null when it has none (any more), is offline, or is not the person's. */
export function earlierView(connectorId: string, input: SessionsInput): EarlierView | null {
  const lang = input.lang ?? "en";
  const words = remoteText.in(lang);
  const connector = connectorById(input.connectors, connectorId);
  const listing = listSessions(input);
  const { earlier, openMore } = listing;
  const all = [
    ...earlier.sessions.filter((s) => s.session.connectorId === connectorId),
    ...earlier.conversations.filter((c) => c.connector.connectorId === connectorId),
  ];
  if (connector === undefined || all.length === 0) return null;
  const terminals = new Set<ListedSession | ListedConversation>(openMore);
  const before = new Set<ListedSession | ListedConversation>([...openMore, ...moreWaiting(listing, input)]);
  const shown = new Set(fitting(all, (one) => usedAt(one) + (before.has(one) ? Number.MAX_SAFE_INTEGER / 2 : 0)));
  const sessions = earlier.sessions.filter((s) => shown.has(s));
  const conversations = earlier.conversations.filter((c) => shown.has(c) && !terminals.has(c));
  const open = conversationItems(
    openMore.filter((c) => shown.has(c)),
    input.now,
    lang,
    "earlier",
  );
  const items: ConversationItem[] = sessions.flatMap((s) => sessionItems(connector, s, input));
  if (open.length > 0) items.push({ kind: "group", text: words.terminalGroup, separator: items.length > 0 }, ...open);
  const groups: [string, (c: ListedConversation) => boolean][] = [
    [words.idleGroup, (c) => !c.entry.oneShot && c.entry.state === "idle"],
    [words.unknownGroup, (c) => !c.entry.oneShot && c.entry.state !== "idle"],
    [words.oneShotGroup, (c) => c.entry.oneShot === true],
  ];
  for (const [label, wanted] of groups)
    items.push(...groupItems(label, conversations.filter(wanted), items.length > 0, input.now, lang));
  if (all.length > shown.size) items.push({ kind: "more", text: words.olderSessions({ n: all.length - shown.size }) });
  const idle = conversations.filter((c) => c.entry.state === "idle").map((c) => c.entry.ref);
  const hidden = connector.agents.reduce((n, a) => n + hiddenCount(a), 0);
  if (hidden > 0) items.push({ kind: "more", text: words.hiddenCount({ n: hidden }) });
  const cid = connector.connectorId;
  const actions: RemoteButton[] = [];
  if (idle.length > 1) {
    // (it names the ones listed here: one a line, as a ref has no control character)
    const fields = { refs: idle.join("\n"), ...here(connector) };
    actions.push(remoteButton(words.hideThese({ n: idle.length }), "hide", null, fields));
  }
  if (hidden > 0) actions.push(remoteButton(words.showHidden, "hidden", null, { connector_id: cid }));
  actions.push(remoteButton(words.backToList, "list"));
  return {
    lang,
    title: words.earlierTitle({ machine: lit(connector.name, 80) }),
    lead: input.lead ?? "",
    items,
    actions,
  };
}
