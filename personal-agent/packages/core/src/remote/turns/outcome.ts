// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * How a remote turn ended, as the person is told it: the agent's answer (its last piece of text), and lines of ours after it (a
 * failure with a reference, the session's end, a stop at a limit, a turn the connector could not complete). A turn that ended with
 * no words of the agent's is never said as "Done" when a line of ours says otherwise.
 */
import type { Lang } from "../../locales/lang.js";
import { remoteAgentText } from "../../locales/remote-agents.js";
import { answerParts } from "../answer.js";
import {
  CONNECTOR_RESTARTED,
  DELIVERY_UNCONFIRMED,
  NOT_DELIVERED,
  isStopReason,
  recoveredLine,
  stopNote,
} from "../lines.js";
import { neutral } from "../../text/neutral.js";
import { isCode } from "../connector/reasons.js";
import { saidIn, withReason } from "../refusals.js";

/** What the turn's fold says of its end. */
export interface TurnEnd {
  readonly answer: string;
  readonly stopReason: string;
  readonly note: string | null;
  readonly closed: string | null;
  /** The person asked to stop it. */
  readonly stopRequested: boolean;
  /** An earlier message's end says what there is to say of this one: it went into that turn, or a restart cut both. */
  readonly folded?: boolean;
  /** The connection to the session was closed under a message its terminal has: the turn goes on there, neither failed nor cancelled. */
  readonly goesOn?: boolean;
  /** The answer is all the turn wrote, not only its last text. */
  readonly wholeReply?: boolean;
}

/** What says a turn's end in words: the session's end, a connector's code, a raw error withheld. */
export interface EndSayers {
  readonly label: string;
  readonly host: string;
  readonly lang: Lang;
  /** The chat's messages are typed into a terminal. */
  readonly typed?: boolean;
  splitErrorTail(text: string): { readonly kept: string; readonly tail: string };
  /** Log the raw error of a failed call and return its reference. */
  withhold(error: string): string;
  sessionEnded(reason: string): Promise<string>;
  turnIncomplete(code: string): Promise<string>;
  /** The answer's parts under the agent's head, in a chat that is its window (`signer.ts`). */
  sign?: (parts: string[]) => string[];
}

export interface TurnOutcome {
  /** The messages of the answer, the lines of ours on the last. */
  readonly parts: string[];
  /** The lines of ours ('' none). */
  readonly tail: string;
  /** The agent wrote something. */
  readonly ai: boolean;
}

async function notesOf(end: TurnEnd, say: EndSayers, told: string): Promise<string[]> {
  const notes = told ? [told] : [];
  const reason = end.stopReason;
  if (end.closed !== null) notes.push(await say.sessionEnded(end.closed));
  else if (end.goesOn === true) {
    // (of several messages, the first says so)
    if (!end.folded) notes.push(remoteAgentText.in(say.lang).terminalGoesOn);
  } else if (reason === "error" && end.note === CONNECTOR_RESTARTED) {
    // The connector restarted and ended this turn: the session is back. Of several messages in a terminal, the first says so.
    if (!end.folded) notes.push(recoveredLine(say.label, say.host, say.lang, true, false, say.typed));
  } else if (isStopReason(reason) && reason !== "cancelled") notes.push(stopNote(reason, say.lang));
  else if (!["end_turn", "cancelled", ""].includes(reason)) {
    if (end.note && isCode(end.note)) notes.push(await say.turnIncomplete(end.note));
    else notes.push(withReason(remoteAgentText.in(say.lang).turnEnded({ reason: neutral(reason, 40) }), end.note));
  }
  return notes;
}

/** The messages the end of a turn is said with, before the lines of ours (`told`: one of them says the failed call). */
function partsOf(end: TurnEnd, say: EndSayers, answer: string, tail: string, told: boolean): string[] {
  if (answer) {
    const parts = answerParts(answer, say.lang, end.wholeReply);
    return say.sign ? say.sign(parts) : parts;
  }
  // (the note alone says so: a session that closed under the turn did not finish it)
  if (told || end.note === NOT_DELIVERED || end.note === DELIVERY_UNCONFIRMED || end.closed !== null) return [];
  // (an earlier message's end says it: nothing to say of this one)
  if (end.folded === true && !tail) return [];
  if (end.stopRequested || end.stopReason === "cancelled") return [saidIn(say.lang, "stopped")];
  // (a turn that did not complete, or stopped at a limit, with no words: never "Done")
  return tail ? [] : answerParts("", say.lang);
}

/** The answer and the lines of ours, as the person is told the end of the turn. */
export async function turnOutcome(end: TurnEnd, say: EndSayers): Promise<TurnOutcome> {
  let answer = end.answer;
  let told = "";
  if (end.stopReason === "error") {
    // the raw error of a failed call is no answer: cut off and logged, the agent's words stay
    const split = say.splitErrorTail(answer);
    answer = split.kept;
    if (split.tail) told = remoteAgentText.in(say.lang).turnFailed({ ref: say.withhold(split.tail) });
  }
  const tail = (await notesOf(end, say, told)).join("\n\n");
  let parts = partsOf(end, say, answer, tail, told !== "");
  if (tail) parts = parts.length > 0 ? [...parts.slice(0, -1), `${parts.at(-1) ?? ""}\n\n${tail}`] : [tail];
  return { parts, tail, ai: Boolean(answer) };
}
