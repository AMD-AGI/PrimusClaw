// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import {
  err,
  ok,
  own,
  type Conversation,
  type ConversationRef,
  type DeleteUnsupported,
  type Envelope,
  type FetchedFile,
  type FileRefused,
  type InboundFile,
  type LiveStream,
  type MessageId,
  type OutMessage,
  type RosterMember,
  type Result,
  type StreamRefused,
  type Surface,
  type SurfaceCaps,
  type UpdateOptions,
} from "@primusclaw/personal-agent";

/** One thing a conversation was asked to do, in order. */
export type Recorded =
  | { readonly op: "typing"; readonly conversation: string }
  | { readonly op: "send"; readonly conversation: string; readonly message: OutMessage }
  | { readonly op: "post"; readonly conversation: string; readonly message: OutMessage; readonly id: MessageId }
  | { readonly op: "update"; readonly conversation: string; readonly id: MessageId; readonly message: OutMessage }
  | { readonly op: "delete"; readonly conversation: string; readonly id: MessageId }
  | {
      readonly op: "stream.open";
      readonly conversation: string;
      readonly replyTo: MessageId;
      readonly text: string;
      readonly id: MessageId;
    }
  | { readonly op: "stream.inform"; readonly conversation: string; readonly text: string }
  | { readonly op: "stream.emit"; readonly conversation: string; readonly text: string }
  | { readonly op: "stream.finish"; readonly conversation: string; readonly message: OutMessage };

/** The channel the fakes are by default: Teams' name and limits, so what core says and keys reads as on Teams. */
export const FAKE_CHANNEL = {
  channel: "teams",
  name: "Microsoft Teams",
  shortName: "Teams",
  citationsMax: 20,
  suggestionsMax: 3,
  streamSeconds: 600,
} as const;

/** Another channel, for tests that core says and keys what the channel's caps give it (not Teams' words). */
export const OTHER_CHANNEL = {
  channel: "chatapp",
  name: "Chat App",
  shortName: "ChatApp",
  citationsMax: 5,
  suggestionsMax: 2,
  streamSeconds: 300,
} as const;

export const ALL_CAPS: SurfaceCaps = {
  ...FAKE_CHANNEL,
  streaming: true,
  messageIds: true,
  edit: true,
  delete: true,
  views: true,
  citations: true,
  suggestions: true,
};

export interface FakeSurfaceOptions {
  readonly caps?: Partial<SurfaceCaps>;
  /** Rosters `members` returns, by conversation id; any other conversation cannot be listed (undefined). */
  readonly rosters?: Readonly<Record<string, readonly RosterMember[]>>;
  /** Awaited by every `update` before it is recorded: a test holds edits "in flight" with it (default: none). */
  readonly beforeUpdate?: () => Promise<void>;
  /** The people `openPersonal` can open a 1:1 with, by directory id ("u1" opens "personal:u1"); others give undefined. */
  readonly reachable?: readonly string[];
  /** Files `fetchFile` returns, by name; any other file is refused as "unreachable". */
  readonly files?: Readonly<Record<string, { readonly mediaType: string; readonly bytes: Uint8Array }>>;
}

/**
 * A Surface that records every outbound operation instead of posting it (`outbox`), for tests of core. Message ids
 * are "m1", "m2", ... in posting order. What the channel cannot do (`caps`) is refused the way a channel refuses it.
 * A stream enforces the one rule every channel has: its text only grows.
 */
export class FakeSurface implements Surface {
  readonly caps: SurfaceCaps;
  readonly outbox: Recorded[] = [];
  private readonly files: NonNullable<FakeSurfaceOptions["files"]>;
  private readonly rosters: NonNullable<FakeSurfaceOptions["rosters"]>;
  private readonly reachable: ReadonlySet<string>;
  /** @internal */
  readonly beforeUpdate: (() => Promise<void>) | undefined;
  private nextId = 1;

  constructor(options: FakeSurfaceOptions = {}) {
    this.caps = { ...ALL_CAPS, ...options.caps };
    this.files = options.files ?? {};
    this.rosters = options.rosters ?? {};
    this.reachable = new Set(options.reachable ?? []);
    this.beforeUpdate = options.beforeUpdate;
  }

  openPersonal(
    via: ConversationRef,
    user: { readonly channelUserId: string; readonly userId: string },
  ): Promise<Conversation | undefined> {
    if (!this.reachable.has(user.userId)) return Promise.resolve(undefined);
    const id = `personal:${user.userId}`;
    return Promise.resolve(
      this.conversation({ id, kind: "personal", tenantId: via.tenantId, wire: { conversation: { id } } }),
    );
  }

  members(conversation: ConversationRef): Promise<readonly RosterMember[] | undefined> {
    return Promise.resolve(own(this.rosters, conversation.id));
  }

  conversation(ref: ConversationRef): Conversation {
    return new FakeConversation(this, ref);
  }

  fetchFile(file: InboundFile): Promise<Result<FetchedFile, FileRefused>> {
    const found = own(this.files, file.name);
    return Promise.resolve(
      found === undefined ? err({ kind: "file_refused", reason: "unreachable" }) : ok({ name: file.name, ...found }),
    );
  }

  /** @internal */
  record(entry: Recorded): void {
    this.outbox.push(entry);
  }

  /** @internal */
  newId(): MessageId {
    return `m${String(this.nextId++)}`;
  }

  /** The recorded operations of one conversation. */
  of(conversationId: string): Recorded[] {
    return this.outbox.filter((r) => r.conversation === conversationId);
  }
}

class FakeConversation implements Conversation {
  readonly edited = new Set<MessageId>();

  constructor(
    private readonly surface: FakeSurface,
    readonly ref: ConversationRef,
  ) {}

  get caps(): SurfaceCaps {
    return this.surface.caps;
  }

  /** As Teams reads it: the reference's `activityId`. */
  get replyTo(): MessageId {
    const id = this.ref.wire["activityId"];
    return typeof id === "string" ? id : "";
  }

  markSettled(id: MessageId): void {
    this.edited.add(id);
  }

  typing(): Promise<void> {
    this.surface.record({ op: "typing", conversation: this.ref.id });
    return Promise.resolve();
  }

  send(message: OutMessage): Promise<void> {
    this.surface.record({ op: "send", conversation: this.ref.id, message });
    return Promise.resolve();
  }

  post(message: OutMessage): Promise<MessageId | undefined> {
    const id = this.surface.newId();
    this.surface.record({ op: "post", conversation: this.ref.id, message, id });
    return Promise.resolve(this.surface.caps.messageIds ? id : undefined);
  }

  /** The fake's envelope: the operation, the conversation and the message as JSON (what a store would keep). */
  outgoing(message: OutMessage): Envelope {
    return { operation: "send", conversation: this.ref.id, message: JSON.parse(JSON.stringify(message)) as Envelope };
  }

  /** Records a delivered envelope as the send it stands for (as a queued send: no id). */
  deliver(envelope: Envelope): Promise<MessageId | undefined> {
    if (envelope["operation"] !== "send" || envelope["conversation"] !== this.ref.id) {
      return Promise.reject(new Error("FakeConversation.deliver: not an envelope of this conversation"));
    }
    this.surface.record({
      op: "send",
      conversation: this.ref.id,
      message: envelope["message"] as unknown as OutMessage,
    });
    return Promise.resolve(undefined);
  }

  /**
   * Refused (rejects) when the channel cannot edit. With a signal: aborted before the edit is sent (before the call, or
   * while `beforeUpdate` holds it), the edit is not recorded and the promise rejects with the signal's reason. Without
   * a `beforeUpdate` hook the edit is recorded at the call, so the outbox keeps the order of the calls.
   */
  update(id: MessageId, message: OutMessage, options: UpdateOptions = {}): Promise<void> {
    const { signal } = options;
    if (!this.surface.caps.edit) return Promise.reject(new Error("FakeConversation.update: this channel cannot edit"));
    if (signal?.aborted === true) return Promise.reject(signal.reason as Error);
    this.edited.add(id);
    const record = (): void => {
      signal?.throwIfAborted();
      this.surface.record({ op: "update", conversation: this.ref.id, id, message });
    };
    const hold = this.surface.beforeUpdate;
    if (hold === undefined) {
      record();
      return Promise.resolve();
    }
    if (signal === undefined) return hold().then(record);
    // Aborted while held: reject at once, and the edit is not recorded when the hold ends.
    const aborted = new Promise<never>((_, reject) => {
      signal.addEventListener(
        "abort",
        () => {
          reject(signal.reason as Error);
        },
        { once: true },
      );
    });
    return Promise.race([hold().then(record), aborted]);
  }

  /** Records the message's last edit once more, unless it was deleted since. */
  redraw(id: MessageId): Promise<void> {
    const last = this.surface
      .of(this.ref.id)
      .filter((r) => "id" in r && r.id === id)
      .at(-1);
    if (last?.op === "update") this.surface.record({ ...last });
    return Promise.resolve();
  }

  delete(id: MessageId): Promise<Result<void, DeleteUnsupported>> {
    if (!this.surface.caps.delete) {
      return Promise.resolve(err({ kind: "delete_unsupported", reason: "this channel cannot delete" }));
    }
    this.surface.record({ op: "delete", conversation: this.ref.id, id });
    return Promise.resolve(ok(undefined));
  }

  openStream(replyTo: MessageId, status: string): Promise<Result<LiveStream, StreamRefused>> {
    if (!this.surface.caps.streaming) {
      return Promise.resolve(err(refused("this channel cannot stream")));
    }
    // The stream's message takes the next message id, as a channel answers the first stream request with one.
    const id = this.surface.newId();
    this.surface.record({ op: "stream.open", conversation: this.ref.id, replyTo, text: status, id });
    return Promise.resolve(ok(new FakeStream(this.surface, this.ref.id, id)));
  }
}

function refused(reason: string): StreamRefused {
  return { kind: "stream_refused", reason, status: 0, code: "" };
}

class FakeStream implements LiveStream {
  private text = "";
  private closed = false;

  constructor(
    private readonly surface: FakeSurface,
    private readonly conversation: string,
    readonly id: MessageId,
  ) {}

  inform(text: string): Promise<Result<void, StreamRefused>> {
    if (this.closed) return Promise.resolve(err(refused("stream closed")));
    this.surface.record({ op: "stream.inform", conversation: this.conversation, text });
    return Promise.resolve(ok(undefined));
  }

  emit(text: string): Promise<Result<void, StreamRefused>> {
    if (this.closed) return Promise.resolve(err(refused("stream closed")));
    if (!text.startsWith(this.text)) return Promise.resolve(err(refused("stream text must only grow")));
    this.text = text;
    this.surface.record({ op: "stream.emit", conversation: this.conversation, text });
    return Promise.resolve(ok(undefined));
  }

  finish(message: OutMessage): Promise<Result<void, StreamRefused>> {
    if (this.closed) return Promise.resolve(err(refused("stream closed")));
    this.closed = true;
    this.surface.record({ op: "stream.finish", conversation: this.conversation, message });
    return Promise.resolve(ok(undefined));
  }
}

/** A conversation reference for tests. */
export function testConversation(id = "conv-1", kind: ConversationRef["kind"] = "personal"): ConversationRef {
  return { id, kind, tenantId: "tenant-1", wire: { conversation: { id } } };
}
