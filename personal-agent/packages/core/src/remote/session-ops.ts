// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/** What a chat does to the session it is attached to: leave it, switch its mode, close it; and what the status card says of it. */
import { ClawError } from "../claw/errors.js";
import type { Lang } from "../locales/lang.js";
import { remoteAgentText } from "../locales/remote-agents.js";
import { remoteText } from "../locales/remote.js";
import type { RemoteState } from "../ports/store/remote.js";
import type { Conversation } from "../ports/surface.js";
import { startsUnattended, withdraws } from "./agents.js";
import { messageKey } from "./chats.js";
import type { StatusPhase } from "./lines.js";
import { neutral } from "../text/neutral.js";
import type { Shown, StatusBoard } from "./board.js";
import type { RemoteContext } from "./context.js";
import type { Provider } from "./ended.js";
import type { AttachHooks } from "./sessions.js";
import type { FollowControl } from "./follow/control.js";
import { copiesOf } from "./listing.js";
import { type Lists, RemoteOff } from "./lists.js";
import { type Agent, type Session, agentById, connectorById } from "./model.js";
import { failureText, saidIn } from "./refusals.js";
import { type ChatState, isTransport } from "./state.js";
import type { TurnRunner } from "./turns/runner.js";
import { MODE_ID_MAX } from "./watches.js";

const MODE_ID = /^[\p{L}\p{N}._:-]+$/u;

export class SessionOps {
  constructor(
    private readonly ctx: RemoteContext,
    private readonly state: ChatState,
    private readonly board: StatusBoard,
    private readonly lists: Lists,
    private readonly follow: FollowControl,
    private readonly runner: TurnRunner,
    private readonly show: (
      chatKey: string,
      sid: string,
      request: Readonly<Record<string, unknown>>,
      to: Conversation,
    ) => Promise<void>,
  ) {}

  /**
   * What follows an attachment once it is shown. Output after the last `turn_end` is a turn only when this chat sent a prompt that
   * has not ended (the connector never ends what the agent goes on with by itself): that output is the follower's. A permission
   * nobody answered gets its card.
   */
  attachHooks(chatKey: string, key: string, provider: Provider, to: Conversation): AttachHooks {
    return {
      followUp: async ({ sessionId, tail, working, sent }) => {
        if (working && sent) {
          this.ctx.remoteState.setRemoteTurn(chatKey, sessionId, true);
          const state = this.state.attached(chatKey);
          if (state) this.runner.start({ chatKey, key, provider, to, state, replyTo: undefined });
        }
        for (const request of tail.pending) await this.show(chatKey, sessionId, request, to);
        const alone = working && !sent; // (not while a turn is being shown: its end starts the reader)
        this.follow.ensure(chatKey, alone, alone ? tail.steps : [], alone ? tail.asked : []);
      },
    };
  }

  /**
   * Back to the assistant while a turn of this chat's runs (or its message waits for the terminal): the chat stops reading it and
   * nothing is sent to the machine, so a turn running in a terminal goes on there untouched (Stop is what interrupts). A message
   * still waiting for the terminal is taken back where the connector can do that without stopping anything. The sentence for the
   * person ('' when no turn of theirs was running).
   */
  async letGoOfTurn(chatKey: string, key: string, state: RemoteState): Promise<string> {
    const turn = this.state.chats.turns.get(chatKey);
    if (turn === undefined && !state.turnOpen) return "";
    const waiting = turn?.waitsForTerminal ?? false;
    const sent = this.state.chats.messagesRead(chatKey);
    this.runner.cancel(chatKey); // (its reader stops; nothing more of the turn is shown here)
    if (state.sessionId) this.ctx.remoteState.setRemoteTurn(chatKey, state.sessionId, false);
    const words = remoteText.in(this.state.lang(chatKey));
    if (waiting) {
      if (!(await this.withdraw(key, state))) return words.leftQueued;
      // (what the chat was told of them, that they go in when they can, is not true any more)
      for (const seq of sent) await this.runner.receipts.drop(chatKey, messageKey(state.sessionId, seq));
      return words.leftWithdrawn;
    }
    return this.state.typesIntoTerminal(chatKey, state) ? words.leftRunningTerminal : words.leftRunning;
  }

  /** Take back the messages that wait for the session's terminal, where its connector says it can. False when it cannot or did not. */
  private async withdraw(key: string, state: RemoteState): Promise<boolean> {
    if (!withdraws(await this.agentOf(key, state))) return false;
    try {
      await this.ctx.claw.command(key, state.sessionId ?? "", { type: "withdraw" });
    } catch (error) {
      if (!(error instanceof ClawError) && !isTransport(error)) throw error;
      this.ctx.logger.info("a waiting message could not be taken back");
      return false;
    }
    return true;
  }

  /** The chat leaves its session for good (it is closed, or its machine went): nothing reads it any more. */
  leave(chatKey: string): void {
    this.runner.cancel(chatKey);
    const watcher = this.state.chats.watchers.get(chatKey);
    this.state.chats.watchers.delete(chatKey);
    watcher?.cancel();
    this.follow.detach(chatKey);
  }

  /** The agent (as its machine reports it now) a chat is attached to; null when it cannot be read: what depends on it is not shown. */
  async agentOf(key: string, state: RemoteState): Promise<Agent | null> {
    try {
      const { connectors } = await this.lists.machines(key);
      return agentById(connectorById(connectors, state.connectorId), state.agentId) ?? null;
    } catch (error) {
      if (!(error instanceof RemoteOff) && !(error instanceof ClawError) && !isTransport(error)) throw error;
      this.ctx.logger.info("could not read the agent behind an attached chat");
      return null;
    }
  }

  /**
   * The chat's status card, with a note when the session runs without asking for approval (what the agent's machine reports about
   * its mode, while the session itself has not said).
   */
  async rowCard(
    chatKey: string,
    key: string,
    state: RemoteState,
    lead = "",
    agent?: Agent,
    phase?: StatusPhase,
  ): Promise<Shown> {
    let unattended = state.unattended;
    if (unattended === null) {
      const found = agent ?? (await this.agentOf(key, state));
      unattended = found !== null && startsUnattended(found);
    }
    return this.board.statusOf(chatKey, state, phase ?? this.state.phase(chatKey), lead, unattended);
  }

  /** Why `mode` cannot be asked for on this session, or null when it may be. */
  modeRefusal(chatKey: string, state: RemoteState, mode: string, lang: Lang): string | null {
    const words = remoteAgentText.in("en");
    if (!(mode.length > 0 && mode.length <= MODE_ID_MAX) || !MODE_ID.test(mode)) return words.notAModeId;
    if (state.modes.length > 0 && !state.modes.includes(mode)) {
      const have = state.modes.map((m) => `\`${neutral(m, MODE_ID_MAX)}\``).join(", ");
      return words.notOffered({ mode: neutral(mode, MODE_ID_MAX), have });
    }
    if (this.state.chats.turns.has(chatKey)) return saidIn(lang, "stopFirst");
    return null;
  }

  /**
   * Close session `target` (one of the person's `sessions`): whether it was, and the sentence (from a list, a new session is named
   * by its folder and `number`, the number the list showed it under). The session this chat is attached to is left behind with it. One on a
   * terminal's conversation is only disconnected, with every other session on that conversation: the terminal goes on, whatever
   * runs there, so nothing has to stop first.
   */
  async close(
    chatKey: string,
    key: string,
    target: string,
    known: { readonly sessions: readonly Session[]; readonly number?: number },
  ): Promise<{ done: boolean; text: string }> {
    const lang = this.state.lang(chatKey);
    const names = this.ctx.sessionNames.remoteSessionNames(chatKey);
    const targets = [target, ...copiesOf(target, known.sessions, names)];
    const state = this.state.attached(chatKey);
    const mine = state !== null && targets.includes(state.sessionId ?? "");
    const session = known.sessions.find((s) => s.sessionId === target);
    const over = session !== undefined && session.status !== "active"; // (an old card's: closed already, there is only the chat to leave)
    let left = "";
    if (mine) {
      if (this.state.typesIntoTerminal(chatKey, state)) left = await this.letGoOfTurn(chatKey, key, state);
      else if (this.state.chats.turns.has(chatKey)) return { done: false, text: saidIn(lang, "stopFirst") };
    }
    try {
      if (!over) await this.ctx.claw.command(key, target, { type: "close" });
    } catch (error) {
      return { done: false, text: this.notClosed(error, chatKey, left) };
    }
    if (mine) this.leave(chatKey); // (before the others are closed: its reader would tell of the end that was asked for here)
    for (const copy of targets.slice(1)) await this.closeCopy(key, copy);
    const said = this.closedText(lang, names.get(target), session, known.number);
    if (!mine) return { done: true, text: said };
    const back = remoteAgentText.in(lang).closedBack({ bot: this.ctx.settings.botName });
    return { done: true, text: said + back + (left && lang === "en" ? " " : "") + left };
  }

  /**
   * The session could not be closed, after its turn was let go of (`left` says what became of that). The error is thrown on, but
   * where messages that waited were taken back: they are gone all the same, and that is said with why it failed.
   */
  private notClosed(error: unknown, chatKey: string, left: string): string {
    const lang = this.state.lang(chatKey);
    if (left) this.follow.ensure(chatKey, true); // (still attached: the turn that was let go of is heard again)
    if (left !== remoteText.in(lang).leftWithdrawn) throw error;
    if (error instanceof ClawError)
      return `${failureText(error, this.ctx.errors, this.ctx.clock.epochMs() / 1000, lang)} ${left}`;
    if (isTransport(error)) return `${saidIn(lang, "unreachable")} ${left}`;
    throw error;
  }

  /** What {@link close} says it did: disconnected from the terminal's conversation the session had `joined`, or closed the session. */
  private closedText(
    lang: Lang,
    joined: { readonly title: string; readonly conversationRef: string } | undefined,
    session: Session | undefined,
    number: number | undefined,
  ): string {
    const words = remoteAgentText.in(lang);
    if (joined?.conversationRef)
      return words.disconnectedFrom({ name: neutral(joined.title, 80) || remoteText.in(lang).untitled });
    if (session !== undefined && session.status !== "active") return words.closedAlready;
    const folder = number === undefined ? "" : (session?.cwd ?? "");
    const where = folder ? words.closedIn({ folder: neutral(folder, 300) }) : "";
    return number ? words.closedNumber({ number, where }) : words.closedSession({ where });
  }

  /** Close another session on a conversation that was just disconnected: one that cannot be closed is left. */
  private async closeCopy(key: string, sessionId: string): Promise<void> {
    try {
      await this.ctx.claw.command(key, sessionId, { type: "close" });
    } catch (error) {
      if (!(error instanceof ClawError) && !isTransport(error)) throw error;
      this.ctx.logger.info("another session on the same conversation could not be closed");
    }
  }
}
