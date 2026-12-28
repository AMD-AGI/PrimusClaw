// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The conversations of a machine as the cards list them: those a terminal has open now (shared, never taken from it: Connect or
 * Watch only), and, behind "Earlier sessions", those no process runs (Take over) and those the connector cannot tell. One a session
 * of the chat is on is that session's row, not listed here (`listSessions`).
 */
import type { Lang } from "../locales/lang.js";
import { remoteText } from "../locales/remote.js";
import { type RemoteButton, remoteButton } from "../remote/actions.js";
import { canTypeIntoTerminals, typesInto, watchesLive } from "../remote/agents.js";
import type { Conversation } from "../remote/conversations.js";
import { lit } from "../remote/inert.js";
import { type ListedConversation, type Listing, activityMark } from "../remote/listing.js";
import type { Agent, Connector } from "../remote/model.js";
import { agoEpoch } from "../remote/time.js";

export type ConversationItem =
  /** Its title (inert, or "Untitled") and, under it, its folder and how long ago. */
  | { readonly kind: "conversation"; readonly title: string; readonly where: string }
  /** A small subtle line right under the conversation. */
  | { readonly kind: "note"; readonly text: string }
  | { readonly kind: "buttons"; readonly buttons: readonly RemoteButton[] }
  /** The label of a group, with a separator above it when something is listed before it. */
  | { readonly kind: "group"; readonly text: string; readonly separator: boolean }
  | { readonly kind: "more"; readonly text: string };

/** The line under a conversation open in a terminal: what connecting to it does, and when the phone can only watch, why and
 * what to change. */
export function shareNote(agent: Agent, entry: Conversation, lang: Lang): string {
  const words = remoteText.in(lang);
  if (typesInto(agent, entry)) return words.shareNoteTyped;
  return canTypeIntoTerminals(agent) ? words.shareNoteNoTmux : words.shareNoteOld;
}

/** The one button a conversation open in a terminal offers: connect, when what is sent is typed into that terminal; else watch. */
export function shareButton(
  agent: Agent,
  entry: Conversation,
  lang: Lang,
): { title: string; style: "positive" | null } {
  const words = remoteText.in(lang);
  if (entry.oneShot) return { title: words.watchRun, style: null };
  return typesInto(agent, entry)
    ? { title: words.shareConnect, style: "positive" }
    : { title: words.shareWatch, style: null };
}

/** A conversation's title, under what its terminal is doing, and where it is. */
export function conversationHeading(entry: Conversation, now: number, lang: Lang): ConversationItem {
  const when = agoEpoch(now, entry.updatedAt, lang);
  return {
    kind: "conversation",
    title: activityMark(entry, lang) + (lit(entry.title, 80) || remoteText.in(lang).untitled),
    where: lit(entry.cwd, 80) + (when ? ` · ${when}` : ""),
  };
}

/** The button that shares a conversation open in a terminal: back to the session this chat left on it, else a new one. `view`: the
 * card a tap that does not go through comes back to. */
export function openButton(listed: ListedConversation, lang: Lang, view?: string): RemoteButton {
  const { connector, agent, entry, left } = listed;
  const { title, style } = shareButton(agent, entry, lang);
  const from = view ? { view, connector_id: connector.connectorId } : {};
  return left
    ? remoteButton(title, "attach", style, { session_id: left, ...from })
    : remoteButton(title, "new", style, {
        connector_id: connector.connectorId,
        agent_id: agent.agentId,
        resume: entry.ref,
        ...from,
      });
}

/** Conversations of an online machine that a terminal has open. What connecting does is said once, under the first it is true of.
 * `view`: as `openButton` has it. */
export function conversationItems(
  open: readonly ListedConversation[],
  now: number,
  lang: Lang,
  view?: string,
): ConversationItem[] {
  const words = remoteText.in(lang);
  const items: ConversationItem[] = [];
  let said = "";
  for (const listed of open) {
    const { agent, entry } = listed;
    items.push(conversationHeading(entry, now, lang));
    if (!watchesLive(agent)) {
      items.push({ kind: "note", text: words.exitItFirst });
      continue;
    }
    const note = (typesInto(agent, entry) ? "⌨ " : "👁 ") + shareNote(agent, entry, lang);
    if (note !== said) items.push({ kind: "note", text: note });
    said = note;
    items.push({ kind: "buttons", buttons: [openButton(listed, lang, view)] });
  }
  return items;
}

/** How many of an agent's conversations its owner hid here (Claw leaves them out of the list and counts them), or 0. */
export function hiddenCount(agent: Agent): number {
  const count = agent.capabilities["hidden_count"];
  return typeof count === "number" && Number.isInteger(count) && count > 0 ? count : 0;
}

/** Under a machine's agents: how to see what is not listed there, its earlier sessions and the ones its owner hid. */
export function moreButtons(connector: Connector, listing: Listing, lang: Lang): RemoteButton[] {
  const words = remoteText.in(lang);
  const cid = connector.connectorId;
  const { sessions, conversations } = listing.earlier;
  const n =
    sessions.filter((s) => s.session.connectorId === cid).length +
    conversations.filter((c) => c.connector.connectorId === cid).length;
  const buttons = n > 0 ? [remoteButton(words.earlierSessions({ n }), "earlier", null, { connector_id: cid })] : [];
  if (connector.agents.some((a) => hiddenCount(a) > 0))
    buttons.push(remoteButton(words.showHidden, "hidden", null, { connector_id: cid }));
  return buttons;
}
