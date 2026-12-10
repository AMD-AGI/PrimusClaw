// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Fakes for the Microsoft sign-in tests: the bot's token, a Bot Framework token service that answers over a fake `fetch`
 * (sign-ins it holds, magic codes and exchangeable tokens it knows, a mode where it is down), an outbox that records what is
 * posted, and the activities Teams sends (a message, a sign-in invoke).
 */
import type { InboundEvent, Lang, LogValue, SecurityEventName } from "@primusclaw/personal-agent";

import { inboundHandler } from "../../src/assembly/inbound.js";
import type { JsonObject } from "../../src/cards/json.js";
import type { TokenSource } from "../../src/connector/tokens/cached.js";
import { GraphAccess, type GraphBinding } from "../../src/graph/access.js";
import { GraphClient } from "../../src/graph/client.js";
import { LateEvents } from "../../src/graph/events.js";
import { GraphFiles } from "../../src/graph/files.js";
import { TokenService } from "../../src/graph/token-service.js";
import { TeamsFileFetcher } from "../../src/inbound/fetcher.js";
import { AckRegistry } from "../../src/messenger/acks.js";
import type { Outbox, TeamsEnvelope } from "../../src/outbound/outbox.js";
import { FakeClock } from "../../../../test-support/index.js";

export const AAD = "9f1c2e3d-0000-4000-8000-000000000abc";
export const TEAMS_USER = "29:user-one";
export const BOT_TOKEN = "bot-token-for-the-fake-service";
export const SERVICE = "https://token.botframework.com";
export const CONNECTION = "graph-connection";

export class FakeBotToken implements TokenSource {
  readonly invalidated: string[] = [];
  get(): Promise<string> {
    return Promise.resolve(BOT_TOKEN);
  }
  invalidate(token: string): void {
    this.invalidated.push(token);
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
}

export interface Seen {
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly auth: string;
  readonly body: unknown;
}

/** What the fake service holds and how it answers. Tokens are made up per sign-in and never repeat. */
export class FakeTokenService {
  readonly seen: Seen[] = [];
  /** channel user id -> the Graph token the service holds for them. */
  readonly signedIn = new Map<string, string>();
  /** magic code -> channel user id it signs in. */
  readonly codes = new Map<string, string>();
  /** single sign-in token -> channel user id it signs in. */
  readonly exchangeable = new Map<string, string>();
  down = false;
  forceStatus = 0;
  /** A sign-out the service cannot do (it answers 500 and keeps the sign-in). */
  failSignOut = false;
  /** A sign-in card the service cannot make (GetSignInResource answers 500). */
  failResource = false;
  signInLink = "https://login.example.com/signin?state=abc";
  withExchangeResource = true;
  private issued = 0;

  readonly fetch = (url: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    if (this.down) return Promise.reject(new TypeError("fetch failed"));
    const target = new URL(url instanceof Request ? url.url : url);
    const headers = new Headers(init.headers);
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    this.seen.push({
      method: String(init.method),
      path: target.pathname,
      query: target.searchParams,
      auth: headers.get("authorization") ?? "",
      body,
    });
    return Promise.resolve(this.answer(String(init.method), target, body));
  };

  private json(status: number, value: unknown): Response {
    return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
  }

  private mint(user: string): string {
    this.issued += 1;
    const token = `graph-token-${String(this.issued)}`;
    this.signedIn.set(user, token);
    return token;
  }

  private answer(method: string, url: URL, body: unknown): Response {
    if (this.forceStatus) return new Response("", { status: this.forceStatus });
    const user = url.searchParams.get("userId") ?? "";
    switch (url.pathname) {
      case "/api/usertoken/GetToken": {
        const code = url.searchParams.get("code");
        if (code !== null) {
          if (this.codes.get(code) !== user) return this.json(404, { error: "no" });
          this.codes.delete(code);
          return this.json(200, { token: this.mint(user), connectionName: CONNECTION });
        }
        const held = this.signedIn.get(user);
        return held === undefined ? this.json(404, { error: "no" }) : this.json(200, { token: held });
      }
      case "/api/usertoken/exchange": {
        const offered = String((body as { token?: unknown }).token);
        if (this.exchangeable.get(offered) !== user) return this.json(412, {});
        this.exchangeable.delete(offered);
        return this.json(200, { token: this.mint(user) });
      }
      case "/api/usertoken/SignOut":
        if (this.failSignOut) return this.json(500, {});
        this.signedIn.delete(user);
        return method === "DELETE" ? this.json(200, {}) : this.json(405, {});
      case "/api/botsignin/GetSignInResource":
        if (this.failResource) return this.json(500, {});
        return this.json(200, {
          signInLink: this.signInLink,
          tokenExchangeResource: this.withExchangeResource
            ? { id: "exchange-id", uri: "api://example/app", providerId: "provider" }
            : null,
        });
      default:
        return this.json(404, {});
    }
  }
}

export class RecordingOutbox implements Outbox {
  readonly sent: TeamsEnvelope[] = [];
  fail: Error | undefined;
  publish(envelope: TeamsEnvelope): Promise<undefined> {
    if (this.fail !== undefined) return Promise.reject(this.fail);
    this.sent.push(envelope);
    return Promise.resolve(undefined);
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
  /** The texts posted, in order. */
  get texts(): string[] {
    return this.sent.map((e) => {
      const text = e.activity["text"];
      return typeof text === "string" ? text : "";
    });
  }
  /** The OAuth cards posted (their content). */
  get cards(): JsonObject[] {
    return this.sent.flatMap((e) => {
      const attachments = e.activity["attachments"];
      return Array.isArray(attachments)
        ? attachments.flatMap((a) =>
            typeof a === "object" && a !== null && !Array.isArray(a) ? [a["content"] as JsonObject] : [],
          )
        : [];
    });
  }
}

export interface RecordedEvent {
  readonly name: SecurityEventName;
  readonly fields: Readonly<Record<string, LogValue>>;
}

/** What the worker binds once connected: security events recorded, and the person's language ("zh" for a zh locale). */
export function binding(events: RecordedEvent[]): GraphBinding {
  return {
    securityEvent: (name, fields) => {
      events.push({ name, fields });
    },
    langOf: (_userId, locale): Lang => (locale.startsWith("zh") ? "zh" : "en"),
  };
}

const SERVICE_URL = "https://smba.trafficmanager.net/amer/";

/** A message of the person in their 1:1 chat with the bot, as Teams delivers it. */
export function dm(text: string, extra: JsonObject = {}): JsonObject {
  return {
    type: "message",
    id: "1793695000001",
    serviceUrl: SERVICE_URL,
    channelId: "msteams",
    from: { id: TEAMS_USER, name: "Lin Mei", aadObjectId: AAD },
    conversation: { conversationType: "personal", tenantId: "tenant-1", id: "a:1xYz" },
    recipient: { id: "28:bot-app-id", name: "PrimusClaw Assistant" },
    locale: "en-US",
    text,
    attachments: [],
    entities: [],
    channelData: { tenant: { id: "tenant-1" } },
    ...extra,
  };
}

/** The same in a group chat; `mention` @mentions the bot. */
export function grp(text: string, mention: boolean): JsonObject {
  const base = dm(text);
  return {
    ...base,
    conversation: { conversationType: "groupChat", tenantId: "tenant-1", id: "19:group@thread.v2" },
    entities: mention
      ? [
          {
            type: "mention",
            text: "<at>PrimusClaw Assistant</at>",
            mentioned: { id: "28:bot-app-id", name: "PrimusClaw Assistant" },
          },
        ]
      : [],
  };
}

/** A sign-in invoke Teams sends when the sign-in finished. */
export function signInInvoke(name: "signin/verifyState" | "signin/tokenExchange", value: JsonObject): JsonObject {
  return { ...dm(""), type: "invoke", id: "1793695000002", name, value };
}

// --- Microsoft Graph and the file host, as the forwarded-file tests need them -----------------------------------------

export const GRAPH_HOST = "graph.microsoft.com";
export const FILE_HOST = "files.sharepoint.example";
export const CHAT = "19:original-chat@thread.v2";
export const ORIGINAL = "1793694000000";
export const ATT = "att-guid-1";
export const DOC_LINK = "https://contoso.sharepoint.example/sites/team/Shared%20Documents/plan.docx";

export interface FakeFile {
  /** What the share's content address answers (200 with `bytes` after a redirect to the file host, unless `status` says). */
  bytes: Uint8Array;
  status?: number;
}

/** What Graph holds: a person's valid tokens, the original messages (their attachments, or a refusal), and the files. */
export class FakeGraph {
  readonly seen: { method: string; url: string; auth: string }[] = [];
  /** The tokens Graph accepts. A token the token service holds that is not in here is an expired one: 401. */
  readonly valid = new Set<string>();
  /** `<chat>/<message>` -> the attachments of that message, or the status Graph refuses it with. */
  readonly messages = new Map<string, { attachments: JsonObject[] } | { status: number }>();
  /** A file's link -> what reading it gives. */
  readonly files = new Map<string, FakeFile>();
  /** What `GET /me` answers for a token Graph accepts. */
  meStatus = 200;

  readonly fetch = (url: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const target = new URL(url instanceof Request ? url.url : url);
    const auth = new Headers(init.headers).get("authorization") ?? "";
    this.seen.push({ method: String(init.method), url: target.href, auth });
    return Promise.resolve(this.answer(String(init.method), target, auth));
  };

  private answer(method: string, target: URL, auth: string): Response {
    if (method !== "GET") return new Response("", { status: 405 });
    if (target.hostname === FILE_HOST) return this.download(target, auth);
    if (!this.valid.has(auth.replace(/^Bearer /u, ""))) return new Response("", { status: 401 });
    if (target.pathname === "/v1.0/me") return new Response(JSON.stringify({ id: "me" }), { status: this.meStatus });
    const message = /^\/v1\.0\/chats\/([^/]+)\/messages\/([^/]+)$/u.exec(target.pathname);
    if (message !== null) return this.message(`${decodeURIComponent(message[1] ?? "")}/${message[2] ?? ""}`);
    const share = /^\/v1\.0\/shares\/u!([^/]+)\/driveItem\/content$/u.exec(target.pathname);
    return share === null
      ? new Response("", { status: 404 })
      : this.share(Buffer.from(share[1] ?? "", "base64url").toString("utf8"));
  }

  private share(link: string): Response {
    const file = this.files.get(link);
    if (file === undefined) return new Response("", { status: 404 });
    if (file.status !== undefined) return new Response("", { status: file.status });
    return new Response(null, {
      status: 302,
      headers: { location: `https://${FILE_HOST}/dl/${encodeURIComponent(link)}` },
    });
  }

  private message(key: string): Response {
    const held = this.messages.get(key);
    if (held === undefined) return new Response("", { status: 404 });
    if ("status" in held) return new Response("", { status: held.status });
    return new Response(JSON.stringify({ id: "x", attachments: held.attachments }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }

  private download(target: URL, auth: string): Response {
    // (the pre-authorised address of the file: the person's token must not have followed the redirect here)
    if (auth !== "") return new Response("token followed the redirect", { status: 400 });
    const link = decodeURIComponent(target.pathname.replace("/dl/", ""));
    const file = this.files.get(link);
    return file === undefined
      ? new Response("", { status: 404 })
      : new Response(Buffer.from(file.bytes), { status: 200, headers: { "content-type": "application/octet-stream" } });
  }
}

/** A reference attachment of a Graph message, as Graph lists a file shared into a chat. */
export function referenceAttachment(id: string, name: string, link: string = DOC_LINK): JsonObject {
  return { id, contentType: "reference", contentUrl: link, name };
}

/** A forwardedMessageReference attachment of a message that forwards `ORIGINAL`, whose HTML holds one file placeholder. */
export function forwardedFile(placeholder: string = ATT, extra: JsonObject = {}): JsonObject {
  return {
    id: ORIGINAL,
    contentType: "forwardedMessageReference",
    contentUrl: null,
    content: JSON.stringify({
      originalMessageId: ORIGINAL,
      originalMessageContent: `<p>the plan</p><attachment id="${placeholder}"></attachment>`,
      originalConversationId: CHAT,
      originalSentDateTime: "2026-12-09T08:00:00.000+00:00",
      originalMessageSender: { user: { id: "aad-dave", displayName: "Dave Kerr" } },
      ...extra,
    }),
    name: null,
    thumbnailUrl: null,
  };
}

/** Everything one tests drives: the worker's inbound entry with the sign-in on (or off), the fakes behind it, and what it did. */
export function rig(options: { graph?: boolean; maxFileBytes?: number; routeFails?: number } = {}) {
  const clock = new FakeClock();
  const fake = new FakeTokenService();
  const graphApi = new FakeGraph();
  const outbox = new RecordingOutbox();
  const events: RecordedEvent[] = [];
  const routed: InboundEvent[] = [];
  const processed = new Set<string>();
  let routeFails = options.routeFails ?? 0;
  const send = (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const host = new URL(url instanceof Request ? url.url : url).hostname;
    return host === "token.botframework.com" ? fake.fetch(url, init) : graphApi.fetch(url, init);
  };
  const service = new TokenService({
    url: SERVICE,
    connection: CONNECTION,
    bot: new FakeBotToken(),
    fetch: (url, init) => send(url, init),
    clock,
  });
  const lateEvents = new LateEvents();
  const logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    child: () => logger,
  };
  const client = new GraphClient({ fetch: (url, init) => send(url, init), clock, logger });
  const files = new GraphFiles({ service, client, events: lateEvents });
  const graph = new GraphAccess({ connection: CONNECTION, service, files, events: lateEvents, outbox, clock });
  const fetcher = new TeamsFileFetcher({
    fetch: (url, init) => send(url, init),
    clock,
    graph: files,
    ...(options.maxFileBytes === undefined ? {} : { maxFileBytes: options.maxFileBytes }),
  });
  const handle = inboundHandler({
    acks: new AckRegistry(clock),
    route: (event) => {
      if (routeFails > 0) {
        routeFails -= 1;
        return Promise.reject(new Error("a transient failure"));
      }
      routed.push(event);
      return Promise.resolve();
    },
    botName: "PrimusClaw Assistant",
    ...(options.graph === false ? {} : { graph }),
    processed: (id) => processed.has(id),
    markProcessed: (id) => {
      processed.add(id);
    },
  });
  graph.attach(binding(events), handle);
  return { clock, fake, graphApi, outbox, events, routed, handle, graph, processed, fetcher };
}
