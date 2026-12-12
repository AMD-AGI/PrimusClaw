// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Microsoft Graph, read-only, as a person who signed in: one chat message's attachments, and the address that reads a
 * SharePoint or OneDrive file by its link. Every request is a GET, and the person's token goes to `graph.microsoft.com`
 * alone (a redirect to another host drops it: `download`). An answer is said by its status, never by its body.
 */
import { z } from "zod";
import type { Clock, Logger } from "@primusclaw/personal-agent";
import { download, NotFetched, type FetchLike } from "../inbound/download.js";

const GRAPH = "https://graph.microsoft.com/v1.0";
/** The longest message answer read. */
const MESSAGE_BYTES = 1024 * 1024;

/** Why Graph did not give what was asked: the person's token was refused, they may not read it, or Graph could not be reached. */
export class GraphError extends Error {
  override name = "GraphError";
  constructor(
    readonly kind: "unauthorized" | "no_access" | "unavailable",
    readonly status: number,
  ) {
    super(`Microsoft Graph answered ${String(status)}`);
  }
}

/** One attachment of a chat message, as Graph names it. */
export interface GraphAttachment {
  readonly id: string;
  readonly contentType: string;
  readonly contentUrl: string;
  readonly name: string;
}

const messageAnswer = z.object({
  attachments: z
    .array(
      z.object({
        id: z.string(),
        contentType: z.string().nullish(),
        contentUrl: z.string().nullish(),
        name: z.string().nullish(),
      }),
    )
    .default([]),
});

export interface GraphClientParts {
  readonly fetch: FetchLike;
  readonly clock: Clock;
  readonly logger: Logger;
}

export class GraphClient {
  constructor(private readonly parts: GraphClientParts) {}

  /** The attachments of the message `messageId` of the chat `chatId`, read with `token`. Throws GraphError. */
  async attachments(token: string, chatId: string, messageId: string): Promise<GraphAttachment[]> {
    const url = `${GRAPH}/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}`;
    let bytes: Uint8Array;
    try {
      ({ bytes } = await download(
        url,
        { Authorization: `Bearer ${token}`, Accept: "application/json" },
        {
          ...this.parts,
          maxBytes: MESSAGE_BYTES,
          source: "Microsoft Graph",
        },
      ));
    } catch (error) {
      if (!(error instanceof NotFetched)) throw error;
      throw new GraphError(kindOf(error.status), error.status);
    }
    const parsed = messageAnswer.safeParse(parseJson(bytes));
    if (!parsed.success) throw new GraphError("unavailable", 200);
    return parsed.data.attachments.map((a) => ({
      id: a.id,
      contentType: a.contentType ?? "",
      contentUrl: a.contentUrl ?? "",
      name: a.name ?? "",
    }));
  }

  /** Whether Graph accepts `token` (`GET /me`, delegated User.Read): false when it refuses it; throws GraphError when it cannot say. */
  async accepts(token: string): Promise<boolean> {
    try {
      await download(
        `${GRAPH}/me?$select=id`,
        { Authorization: `Bearer ${token}`, Accept: "application/json" },
        { ...this.parts, maxBytes: MESSAGE_BYTES, source: "Microsoft Graph" },
      );
      return true;
    } catch (error) {
      if (!(error instanceof NotFetched)) throw error;
      if (error.status === 401) return false;
      throw new GraphError(kindOf(error.status), error.status);
    }
  }

  /** The address that reads the content of the file `link` (a SharePoint or OneDrive address) names: Graph's shares. */
  contentUrl(link: string): string {
    return `${GRAPH}/shares/u!${Buffer.from(link).toString("base64url")}/driveItem/content`;
  }
}

function kindOf(status: number): GraphError["kind"] {
  if (status === 401) return "unauthorized";
  return status === 403 || status === 404 ? "no_access" : "unavailable";
}

function parseJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
}
