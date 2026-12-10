// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The files of a message the person forwarded, read with the person's own Microsoft access. Two steps, each with the sign-in
 * asked of the token service at that moment (nothing is kept between them):
 *
 *  - `resolve`, before the router reads the message: for each forwarded message that carried files, Graph is asked for the
 *    original (Chat.Read) and each placeholder is matched, by its attachment id, to the file it stood for. A file whose type
 *    is not on the allowlist is refused here, by name, and never fetched. A person who is not signed in, or whose token Graph
 *    refuses, is answered `signin`: the message waits for the sign-in.
 *  - `request` / `explain` / `read`, when core fetches a file (`TeamsFileFetcher`): the address that reads the file through
 *    Graph's shares (Files.Read.All) with a token fetched now, the reason in the person's words when it is refused, and the
 *    security events. The size cap and the redirects are the downloader's.
 *
 * Every Graph request is a GET. What reaches an event or a log line is ids, an outcome, a reason and a status: never a token,
 * a file's name or its content.
 */
import type { LogValue, SecurityEventName } from "@primusclaw/personal-agent";
import type { ForwardedFileRef, GraphFileInfo } from "../activity/inbound/forwards.js";
import { NotFetched, TooLarge } from "../inbound/download.js";
import type { GraphOwner } from "../inbound/attachments.js";
import { refusedType } from "../inbound/types.js";
import { GraphError, type GraphAttachment, type GraphClient } from "./client.js";
import type { LateEvents } from "./events.js";
import { TokenServiceError, type TokenService } from "./token-service.js";

/** The most forwarded messages one message has read from Graph; the rest are said not to be passed on. */
export const MAX_MESSAGES_READ = 5;
/** The longest address of a file read through Graph's shares. */
const LINK_CHARS = 2048;

/** `signin`: they must sign in first; `stays`: the sign-in Graph refused could not be cleared at the token service (it is still there). */
export type Resolved =
  | { readonly kind: "signin"; readonly stays: boolean }
  | { readonly kind: "files"; readonly info: ReadonlyMap<string, GraphFileInfo> };

type Original =
  | { readonly kind: "attachments"; readonly list: readonly GraphAttachment[] }
  | { readonly kind: "signin"; readonly stays: boolean }
  | { readonly kind: "refused"; readonly reason: string };

/** What the fetcher asks of the Graph reader (`TeamsFileFetcher`). */
export interface GraphFileTransport {
  /** The address and the headers that read the file as its owner, with a token fetched now; throws NotFetched. */
  request(handle: GraphHandle): Promise<{ url: string; headers: Record<string, string> }>;
  /** The reason a read that failed is told in, and the event it is recorded as. A sign-in Graph refused is cleared first. */
  explain(handle: GraphHandle, error: NotFetched): Promise<string>;
  /** A file was read. */
  read(handle: GraphHandle): void;
}

/** A `graph` file's handle: where it is (its link) and whose access reads it. */
export interface GraphHandle {
  readonly url: string;
  readonly owner: GraphOwner;
}

export interface GraphFilesParts {
  readonly service: TokenService;
  readonly client: GraphClient;
  readonly events: LateEvents;
}

const WORDS = {
  unreachable: "Microsoft's sign-in service could not be reached just now",
  graphUnavailable: "Microsoft could not be reached just now",
  noMessage: "Teams did not say which message it came from",
  tooMany: `only ${String(MAX_MESSAGES_READ)} forwarded messages are read at once`,
  noOriginal: "you cannot open the message it was forwarded from",
  notAFile: "the message it came from does not carry it as a file",
  expired: "your Microsoft sign-in has expired: send /graph signin",
  notSignedIn: "you are not signed in to Microsoft: send /graph signin",
  noAccess: "you have no access to that file",
};

function isLink(link: string): boolean {
  return link.startsWith("https://") && link.length <= LINK_CHARS;
}

export class GraphFiles implements GraphFileTransport {
  private refused: ((owner: GraphOwner) => void) | undefined;

  constructor(private readonly parts: GraphFilesParts) {}

  /** Told each time Graph refused a person's sign-in (after it was cleared at the token service, or could not be). */
  onRefused(listener: (owner: GraphOwner) => void): void {
    this.refused = listener;
  }

  /** A sign-in Graph refused: cleared at the token service if it can be (false: it could not), and made known to the listener. */
  private async clearRefused(owner: GraphOwner): Promise<boolean> {
    const cleared = await this.parts.service.signOut(owner).then(
      () => true,
      () => false,
    );
    this.refused?.(owner);
    return cleared;
  }

  private event(name: SecurityEventName, owner: GraphOwner, fields: Readonly<Record<string, LogValue>>): void {
    this.parts.events.emit(name, { aad_object_id: owner.aadId, activity_id: owner.activityId, ...fields });
  }

  private denied(owner: GraphOwner, reason: string, status?: number): void {
    this.event("graph_access_denied", owner, { reason, ...(status === undefined ? {} : { status }) });
  }

  /** Every placeholder of `refs` refused, with `reason`. */
  private refuseAll(refs: readonly ForwardedFileRef[], reason: string): Resolved {
    const info = new Map<string, GraphFileInfo>();
    for (const ref of refs) this.refuse(ref, reason, info);
    return { kind: "files", info };
  }

  /** Whether Graph accepts the person's token (a sign-in the token service still holds can be one Graph refuses). */
  accepted(token: string): Promise<boolean> {
    return this.parts.client.accepts(token);
  }

  /** Every placeholder of `refs` as it stands for a person who is not signed in. */
  unsigned(refs: readonly ForwardedFileRef[]): ReadonlyMap<string, GraphFileInfo> {
    const info = new Map<string, GraphFileInfo>();
    for (const ref of refs) this.refuse(ref, WORDS.notSignedIn, info);
    return info;
  }

  /** What each placeholder of `refs` is, read as `owner`; `signin` when they must sign in first. */
  async resolve(owner: GraphOwner, refs: readonly ForwardedFileRef[]): Promise<Resolved> {
    let token: string | undefined;
    try {
      token = await this.parts.service.token(owner);
    } catch (error) {
      if (!(error instanceof TokenServiceError)) throw error;
      return this.refuseAll(refs, WORDS.unreachable); // (could not look: not the same as signed out)
    }
    if (token === undefined) {
      this.denied(owner, "not_signed_in");
      return { kind: "signin", stays: false };
    }
    const info = new Map<string, GraphFileInfo>();
    let reads = 0;
    for (const ref of refs) {
      if (ref.ids.every((id) => info.has(id))) continue; // (the same message said twice)
      if (!ref.chatId || !ref.messageId) {
        this.refuse(ref, WORDS.noMessage, info);
        continue;
      }
      if (reads >= MAX_MESSAGES_READ) {
        this.refuse(ref, WORDS.tooMany, info);
        continue;
      }
      reads += 1;
      const original = await this.original(owner, token, ref);
      if (original.kind === "signin") return { kind: "signin", stays: original.stays };
      if (original.kind === "refused") this.refuse(ref, original.reason, info);
      else for (const id of ref.ids) info.set(id, this.describe(owner, original.list, id));
    }
    return { kind: "files", info };
  }

  private refuse(ref: ForwardedFileRef, reason: string, info: Map<string, GraphFileInfo>): void {
    for (const id of ref.ids) info.set(id, { kind: "refused", name: "", reason });
  }

  /**
   * The original's attachments; `signin` when Graph refused the person's token (it is cleared, so the next sign-in is clean;
   * `stays` when the token service could not clear it); or why the original could not be read.
   */
  private async original(owner: GraphOwner, token: string, ref: ForwardedFileRef): Promise<Original> {
    try {
      return { kind: "attachments", list: await this.parts.client.attachments(token, ref.chatId, ref.messageId) };
    } catch (error) {
      if (!(error instanceof GraphError)) throw error;
      if (error.kind === "unauthorized") {
        this.denied(owner, "expired", error.status);
        return { kind: "signin", stays: !(await this.clearRefused(owner)) };
      }
      if (error.kind !== "no_access") return { kind: "refused", reason: WORDS.graphUnavailable };
      this.denied(owner, "no_access", error.status);
      return { kind: "refused", reason: WORDS.noOriginal };
    }
  }

  /** The file one placeholder stood for among the original's attachments, or why it is not passed on. */
  private describe(owner: GraphOwner, attachments: readonly GraphAttachment[], id: string): GraphFileInfo {
    const found = attachments.find((attachment) => attachment.id === id);
    if (found === undefined || found.contentType.toLowerCase() !== "reference" || !isLink(found.contentUrl)) {
      return { kind: "refused", name: found?.name ?? "", reason: WORDS.notAFile };
    }
    const why = refusedType({ name: found.name, type: "", handle: { kind: "graph" } });
    if (why) {
      this.event("graph_file_read", owner, { outcome: "failure", reason: "type_not_allowed" });
      return { kind: "refused", name: found.name, reason: why };
    }
    return { kind: "file", name: found.name, url: found.contentUrl };
  }

  async request(handle: GraphHandle): Promise<{ url: string; headers: Record<string, string> }> {
    let token: string | undefined;
    try {
      token = await this.parts.service.token(handle.owner); // (asked now, at each use: nothing is kept)
    } catch (error) {
      if (!(error instanceof TokenServiceError)) throw error;
      throw new NotFetched(WORDS.unreachable);
    }
    if (token === undefined) {
      this.denied(handle.owner, "not_signed_in");
      throw new NotFetched(WORDS.notSignedIn);
    }
    return { url: this.parts.client.contentUrl(handle.url), headers: { Authorization: `Bearer ${token}` } };
  }

  async explain(handle: GraphHandle, error: NotFetched): Promise<string> {
    const { owner } = handle;
    if (error.status === 401) {
      this.denied(owner, "expired", 401);
      await this.clearRefused(owner); // (so `/graph signin` starts a new sign-in, not "already signed in")
      return WORDS.expired;
    }
    if (error.status === 403 || error.status === 404) {
      this.denied(owner, "no_access", error.status);
      return WORDS.noAccess;
    }
    const reason = error instanceof TooLarge ? "too_large" : "other";
    this.event("graph_file_read", owner, {
      outcome: "failure",
      reason,
      ...(error.status ? { status: error.status } : {}),
    });
    return error.message;
  }

  read(handle: GraphHandle): void {
    this.event("graph_file_read", handle.owner, { outcome: "success", count: 1 });
  }
}
