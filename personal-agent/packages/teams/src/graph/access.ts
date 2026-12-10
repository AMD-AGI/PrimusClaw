// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A person's Microsoft sign-in in a Teams chat, through the Bot Framework token service (`TokenService`). It is asked for in
 * a 1:1 chat (`/graph signin`: the sign-in card), finished by Teams' own invokes (`signin/verifyState` with the magic code,
 * `signin/tokenExchange` for single sign-in), and revoked by `/graph signout` and `/unlink` (`DelegatedAccess.signOut`).
 * Nothing here keeps a token: a sign-in that finished is only known to the token service.
 *
 * These are the worker's own, read before the router: a `/graph` message and a sign-in invoke never reach it.
 */
import {
  errorName,
  graphText,
  silentLogger,
  type Clock,
  type DelegatedAccess,
  type InboundMessage,
  type Lang,
  type Logger,
  type LogValue,
  type SecurityEventName,
  type UserRef,
} from "@primusclaw/personal-agent";
import { isObject, type JsonObject } from "../cards/json.js";
import { envelope, referenceOf, textActivity } from "../activity/outbound.js";
import type { Outbox } from "../outbound/outbox.js";
import { signInActivity } from "./card.js";
import { TokenServiceError, type ServiceUser, type TokenService } from "./token-service.js";

/** The invokes Teams sends when a sign-in finishes. */
export const SIGN_IN_INVOKES: ReadonlySet<string> = new Set(["signin/verifyState", "signin/tokenExchange"]);

const COMMAND = /^\/graph(?:\s+(signin|signout))?\s*$/iu;
/** What the sign-in page's magic code looks like (a few digits); anything else is not redeemed. */
const MAGIC_CODE = /^[A-Za-z0-9]{1,32}$/u;
/** A person gets one sign-in card per this long: a second request inside it is answered with the first card still open. */
const CARD_COOLDOWN_MS = 10_000;
/** A finished sign-in is confirmed once: Teams may send its invoke more than once (a client each). */
const CONFIRM_ONCE_MS = 60_000;
const BOT_PREFIX = /^28:/u;

export interface GraphAccessParts {
  readonly connection: string;
  readonly service: TokenService;
  readonly outbox: Outbox;
  readonly clock: Clock;
  readonly logger?: Logger;
}

/** What only exists once the worker is connected: where security events go, and the language a person is answered in. */
export interface GraphBinding {
  readonly securityEvent: (name: SecurityEventName, fields: Readonly<Record<string, LogValue>>) => void;
  readonly langOf: (userId: string, locale: string) => Lang;
}

/** Who an activity is from, as the token service and the security events name them. */
interface Who extends ServiceUser {
  readonly aadId: string;
  readonly locale: string;
  readonly activityId: string;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function whoOf(body: JsonObject): Who {
  const from = isObject(body["from"]) ? body["from"] : {};
  return {
    channelUserId: text(from["id"]),
    channelId: text(body["channelId"]) || "msteams",
    aadId: text(from["aadObjectId"]),
    locale: text(body["locale"]),
    activityId: text(body["id"]),
  };
}

export class GraphAccess implements DelegatedAccess {
  private binding: GraphBinding | undefined;
  private readonly logger: Logger;
  private readonly cards = new Map<string, number>();
  private readonly confirmed = new Map<string, number>();

  constructor(private readonly parts: GraphAccessParts) {
    this.logger = parts.logger ?? silentLogger;
  }

  attach(binding: GraphBinding): void {
    this.binding = binding;
  }

  async signOut(user: UserRef): Promise<boolean> {
    if (!user.channelUserId) return false;
    try {
      await this.parts.service.signOut({ channelUserId: user.channelUserId, channelId: "msteams" });
    } catch (error) {
      this.logger.warn("a Microsoft sign-in could not be cleared", { error: errorName(error) });
      return false;
    }
    this.cards.delete(user.channelUserId);
    this.confirmed.delete(user.channelUserId);
    return true;
  }

  /** Whether `body` is a sign-in invoke (finished by `onInvoke`). */
  takesInvoke(body: JsonObject): boolean {
    return body["type"] === "invoke" && SIGN_IN_INVOKES.has(text(body["name"]));
  }

  /**
   * A sign-in finished in Teams: the person's token is read from the token service (the code redeemed, or the single sign-in
   * token exchanged), the outcome is recorded as a security event and said to the person. A duplicate invoke for a person who
   * is signed in by now is not an error and not said twice.
   */
  async onInvoke(body: JsonObject): Promise<void> {
    const who = whoOf(body);
    const value = isObject(body["value"]) ? body["value"] : {};
    const exchange = body["name"] === "signin/tokenExchange";
    let signedIn = false;
    let reason: "rejected" | "token_service" = "rejected";
    try {
      const offered = text(exchange ? value["token"] : value["state"]);
      if (exchange ? offered !== "" : MAGIC_CODE.test(offered)) {
        const got = exchange
          ? await this.parts.service.exchange(who, offered)
          : await this.parts.service.token(who, offered);
        signedIn = got !== undefined;
      }
      // (a duplicate of an invoke that already signed the person in finds the sign-in at the service)
      signedIn ||= (await this.parts.service.token(who)) !== undefined;
    } catch (error) {
      reason = "token_service";
      this.logger.warn("a Microsoft sign-in could not be finished", { error: errorName(error) });
    }
    this.binding?.securityEvent("graph_signin", {
      aad_object_id: who.aadId,
      activity_id: who.activityId,
      outcome: signedIn ? "success" : "failure",
      ...(signedIn ? {} : { reason }),
    });
    if (signedIn) {
      if (this.firstConfirmation(who)) await this.say(body, who, (said) => said.signedIn);
    } else if (exchange && reason === "rejected") {
      await this.offerCard(body, who, false); // (single sign-in did not work: the button way is still open)
    } else {
      await this.say(body, who, (said) => (reason === "token_service" ? said.signInStatusUnknown : said.signInFailed));
    }
  }

  /**
   * Whether the message is `/graph`, `/graph signin` or `/graph signout`, said to the bot (in a 1:1 chat, or in a group chat
   * with the bot @mentioned or picked under `/`: what a group only gets is where to ask): answered by `onCommand`.
   */
  isCommand(message: InboundMessage): boolean {
    const toBot =
      message.conversation.kind === "personal" ||
      (message.conversation.kind === "group" && (message.mentioned || message.targeted));
    return toBot && COMMAND.test(message.text.trim());
  }

  /** Answer a message `isCommand` took: a sign-in card, a sign-out, or, in a group, where to ask. */
  async onCommand(message: InboundMessage, body: JsonObject): Promise<void> {
    const match = COMMAND.exec(message.text.trim());
    const who = whoOf(body);
    if (message.conversation.kind !== "personal") {
      await this.say(body, who, (said) => said.inOneToOne);
    } else if ((match?.[1] ?? "signin").toLowerCase() === "signout") {
      const cleared = await this.signOut(message.sender);
      await this.say(body, who, (said) => (cleared ? said.signedOut : said.signOutFailed));
    } else {
      await this.requestSignIn(body, who);
    }
  }

  private async requestSignIn(body: JsonObject, who: Who): Promise<void> {
    try {
      if ((await this.parts.service.token(who)) !== undefined) {
        await this.say(body, who, (said) => said.alreadySignedIn);
        return;
      }
      await this.offerCard(body, who, true);
    } catch (error) {
      if (!(error instanceof TokenServiceError)) throw error;
      this.logger.warn("the sign-in could not be offered", { error: errorName(error), status: error.status });
      await this.say(body, who, (said) => said.signInStatusUnknown);
    }
  }

  /** The sign-in card (with single sign-in when the connection has it and `withExchange`). One card per person per cooldown. */
  private async offerCard(body: JsonObject, who: Who, withExchange: boolean): Promise<void> {
    const now = this.parts.clock.monotonicMs();
    const last = this.cards.get(who.channelUserId);
    if (last !== undefined && now - last < CARD_COOLDOWN_MS) return;
    const bot = isObject(body["recipient"]) ? text(body["recipient"]["id"]) : "";
    const resource = await this.parts.service.signInResource({
      reference: referenceOf(body),
      botId: bot.replace(BOT_PREFIX, ""),
    });
    const said = this.said(who);
    const card = signInActivity(
      this.parts.connection,
      resource,
      { text: said.cardText, button: said.signInButton },
      withExchange,
    );
    if (card === undefined) {
      await this.say(body, who, (words) => words.signInStatusUnknown);
      return;
    }
    this.cards.set(who.channelUserId, now);
    await this.parts.outbox.publish(envelope("send", referenceOf(body), card));
  }

  private firstConfirmation(who: Who): boolean {
    const now = this.parts.clock.monotonicMs();
    const last = this.confirmed.get(who.channelUserId);
    if (last !== undefined && now - last < CONFIRM_ONCE_MS) return false;
    this.confirmed.set(who.channelUserId, now);
    return true;
  }

  private said(who: Who): ReturnType<typeof graphText.in> {
    return graphText.in(this.binding?.langOf(who.aadId, who.locale) ?? "en");
  }

  private async say(
    body: JsonObject,
    who: Who,
    pick: (said: ReturnType<typeof graphText.in>) => string,
  ): Promise<void> {
    await this.parts.outbox.publish(envelope("send", referenceOf(body), textActivity(pick(this.said(who)))));
  }
}
