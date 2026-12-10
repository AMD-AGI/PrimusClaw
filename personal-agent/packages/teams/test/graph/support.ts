// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Fakes for the Microsoft sign-in tests: the bot's token, a Bot Framework token service that answers over a fake `fetch`
 * (sign-ins it holds, magic codes and exchangeable tokens it knows, a mode where it is down), an outbox that records what is
 * posted, and the activities Teams sends (a message, a sign-in invoke).
 */
import type { Lang, LogValue, SecurityEventName } from "@primusclaw/personal-agent";

import type { JsonObject } from "../../src/cards/json.js";
import type { TokenSource } from "../../src/connector/tokens/cached.js";
import type { Outbox, TeamsEnvelope } from "../../src/outbound/outbox.js";
import type { GraphBinding } from "../../src/graph/access.js";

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
        this.signedIn.delete(user);
        return method === "DELETE" ? this.json(200, {}) : this.json(405, {});
      case "/api/botsignin/GetSignInResource":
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
