// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Which chats are followed between turns (`follower.ts`): an attached chat has its reader unless a turn or a short watch is
 * reading its session (the one that ends starts it again). Nothing follows a chat whose person unlinked until it attaches again,
 * and no reader outlives the key it reads with.
 */
import { RemoteTurnState } from "../turn-state.js";
import { personOf, isGroupKey } from "../chat-key.js";
import type { RemoteContext } from "../context.js";
import type { StatusBoard } from "../board.js";
import type { ChatState } from "../state.js";
import { errorName } from "../../errors.js";
import { Follower } from "./follower.js";
import { RETRACT_RETRY_MS, RETRY_MS, STOP_WAIT_MS, type FollowTimings } from "./timings.js";
import type { RemoteState } from "../../ports/store/remote.js";
import type { ToolUpdate } from "../events.js";

/** How the follower says a session's end and shows a permission request (the domain's own sentences and cards). */
export interface FollowHooks {
  describeEnd(chatKey: string, connectorId: string, reason: string): Promise<string>;
  showPermission(
    chatKey: string,
    sessionId: string,
    request: Readonly<Record<string, unknown>>,
    to: import("../../ports/surface.js").Conversation,
  ): Promise<void>;
  /** The machine refused a message of the chat's that no turn is read for (it was sent before the chat left the session and came back). */
  messageRefused(chatKey: string, sessionId: string, cmdSeq: number, reason: string): Promise<void>;
}

export class FollowControl {
  constructor(
    private readonly ctx: RemoteContext,
    private readonly state: ChatState,
    private readonly board: StatusBoard,
    private readonly hooks: FollowHooks,
  ) {}

  /** An attached chat hears its session between turns: what the session says shows there by itself. */
  get follows(): boolean {
    return this.ctx.settings.enabled && this.ctx.settings.follow;
  }

  /**
   * Make sure an attached chat has its reader, unless a turn or a short watch is reading the session. `active`: the agent was seen
   * at work just now, so the session's Stop reaches it before its next event. `steps`, `asks`: the steps still running and the
   * permission requests still waiting at that moment.
   */
  ensure(chatKey: string, active = false, steps: readonly ToolUpdate[] = [], asks: readonly string[] = []): void {
    const chats = this.state.chats;
    if (!this.follows || chats.unlinked.has(chatKey)) return;
    const attached = this.state.attached(chatKey);
    if (attached === null) {
      this.drop(chatKey);
      return;
    }
    if (chats.turns.has(chatKey) || chats.watching(chatKey)) return;
    const current = chats.followers.get(chatKey);
    if (current?.alive === true && current.sessionId === attached.sessionId) return;
    this.drop(chatKey);
    const follower = new Follower(chatKey, attached.sessionId ?? "", {
      clock: this.ctx.clock,
      logger: this.ctx.logger,
      timings: this.timingsOf(chatKey, attached),
      reach: this.ctx.reach,
      remoteState: this.ctx.remoteState,
      references: this.ctx.references,
      echoes: chats.echoesOf(chatKey),
      permissions: this.ctx.permissions,
      conversationFor: (reference) => this.ctx.conversationFor(reference),
      showPermission: (key, sid, request, to) => this.hooks.showPermission(key, sid, request, to),
      lang: () => this.state.lang(chatKey),
      typed: () => {
        const attached = this.state.attached(chatKey);
        return attached !== null && this.state.typesIntoTerminal(chatKey, attached);
      },
      direct: () => this.state.direct(chatKey),
      botName: this.ctx.settings.botName,
      describeEnd: (reason) => this.hooks.describeEnd(chatKey, attached.connectorId, reason),
      window: (text, final) => Promise.resolve(this.board.windowSaid(chatKey, text, final)),
      windowSettled: () => this.board.windowSettled(chatKey),
      stream: (key, sid, after, signal) => this.ctx.claw.stream(key, sid, after, signal),
      // (a group binding's chat key reads with its binder's credential)
      credential: () => this.ctx.credentialFor(personOf(chatKey)),
      newTurn: () =>
        new RemoteTurnState(this.ctx.errors, undefined, (seq, refused) => {
          const sid = attached.sessionId ?? "";
          chats.promptEnded(sid, seq);
          if (refused !== null) void this.hooks.messageRefused(chatKey, sid, seq, refused);
        }),
    });
    chats.followers.set(chatKey, follower);
    follower.start(active, steps, asks);
  }

  /** The chat has left its session (or something else is about to read it): the reader goes, with what it had not said. */
  drop(chatKey: string): void {
    const follower = this.state.chats.followers.get(chatKey);
    this.state.chats.followers.delete(chatKey);
    follower?.drop();
  }

  /** Stop the reader before a message goes to the agent, with what it has read delivered: the one stopped, null for none. */
  async stop(chatKey: string): Promise<Follower | null> {
    const follower = this.state.chats.followers.get(chatKey);
    this.state.chats.followers.delete(chatKey);
    if (follower?.alive !== true) return null;
    await follower.stop(true);
    return follower;
  }

  /**
   * A conversation open in a terminal, watched or typed into: what is typed there is answered there, with no turn of the phone's to
   * end it, so its reply is told after a few quiet seconds, as a watch's is. With the half-minute of a session of the phone's own it
   * came after the person had left (a guide re-check: nothing within 20 s, although the card says replies show up here).
   * Read each time they are used: a worker that restarted learns only after its reader started whether the session is a terminal's
   * (`resume`).
   */
  private timingsOf(chatKey: string, attached: RemoteState): FollowTimings {
    const pick = (): FollowTimings =>
      this.state.watches(chatKey, attached) || this.state.typesIntoTerminal(chatKey, attached)
        ? this.ctx.settings.watchTimings
        : this.ctx.settings.timings;
    return {
      get quietMs() {
        return pick().quietMs;
      },
      get toolQuietMs() {
        return pick().toolQuietMs;
      },
      get gapMs() {
        return pick().gapMs;
      },
      get maxAgeMs() {
        return pick().maxAgeMs;
      },
      get reconnectMs() {
        return pick().reconnectMs;
      },
      get retryMs() {
        return pick().retryMs ?? RETRY_MS;
      },
      get stopWaitMs() {
        return pick().stopWaitMs ?? STOP_WAIT_MS;
      },
      get retractRetryMs() {
        return pick().retractRetryMs ?? RETRACT_RETRY_MS;
      },
    };
  }

  /** The chat leaves its session. */
  detach(chatKey: string): void {
    this.drop(chatKey);
    this.ctx.remoteState.detachRemote(chatKey);
  }

  /** Follow every chat that is attached: a worker that starts delivers what its agents said while it was away, once. */
  resume(): void {
    for (const chatKey of this.ctx.remoteState.remoteAttachedUsers()) {
      if (this.state.directOn(chatKey)) this.chatIsWindow(chatKey);
      this.ensure(chatKey);
      void this.learn(chatKey);
    }
  }

  /** What this process forgot in a restart: whether the chat's session only watches or types into a terminal (its timings). */
  private async learn(chatKey: string): Promise<void> {
    const attached = this.state.attached(chatKey);
    try {
      const key = attached === null ? null : await this.ctx.credentialFor(personOf(chatKey));
      if (attached !== null && key) await this.state.knownWatch(chatKey, key, attached);
    } catch (error) {
      this.ctx.logger.info("whether a resumed session is a terminal's could not be read", { error: errorName(error) });
    }
  }

  shutdown(): void {
    for (const chatKey of [...this.state.chats.followers.keys()]) this.drop(chatKey);
  }

  /**
   * PA_DIRECT_CHAT is on for this person: an attachment that still has the session card as its window is moved to the chat,
   * here and in the store, so nothing reads it as a card any more (the card itself is left where it is).
   */
  chatIsWindow(chatKey: string): void {
    const attached = this.state.attached(chatKey);
    if (attached?.window === "card") {
      this.ctx.remoteState.setRemoteWindow(chatKey, "chat");
      this.board.cancelWindowEdit(chatKey);
    }
  }

  /** The chats of a person: their 1:1 chat and every group chat they bound to a session. */
  chatsOf(person: string): string[] {
    return [
      person,
      ...this.ctx.remoteState.remoteAttachedUsers().filter((k) => isGroupKey(k) && personOf(k) === person),
    ];
  }
}
