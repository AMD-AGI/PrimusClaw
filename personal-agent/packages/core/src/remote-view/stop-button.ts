// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The Stop of the session a chat is attached to, on its row in the agents card and the sessions card. `/stop` stops the assistant
 * and never the session, and a direct chat has no status card: there this button is the way to interrupt what was sent from the chat.
 * A terminal's row has it only while something sent from the chat is open there (`ChatState.runsOnlyItsOwn`).
 */
import type { Lang } from "../locales/lang.js";
import { remoteText } from "../locales/remote.js";
import { type RemoteButton, remoteButton } from "../remote/actions.js";
import type { StoppableSession } from "../remote/ports.js";

export function stopOnRow(
  sessionId: string,
  stop: StoppableSession | null | undefined,
  view: "agents" | "sessions",
  lang: Lang,
): RemoteButton[] {
  if (!stop) return [];
  const words = remoteText.in(lang);
  return [remoteButton(stop.terminal ? words.stopTerminal : words.stop, "stop", null, { session_id: sessionId, view })];
}
