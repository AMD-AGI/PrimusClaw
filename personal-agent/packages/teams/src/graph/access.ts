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
import {
  forwardedFileRefs,
  isPersonal,
  parseActivity,
  type ForwardedFileRef,
  type GraphFileSet,
} from "../activity/inbound/index.js";
import { isObject, type JsonObject } from "../cards/json.js";
import { envelope, referenceOf, textActivity } from "../activity/outbound.js";
import type { GraphOwner } from "../inbound/attachments.js";
import type { Outbox } from "../outbound/outbox.js";
import { isUndelivered } from "../connector/errors.js";
import { signInActivity } from "./card.js";
import { GraphError } from "./client.js";
import type { LateEvents } from "./events.js";
import type { GraphFiles } from "./files.js";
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
/**
 * A message that waits for its sender's sign-in is kept this long, and for at most this many people at once (in memory only).
 * At that many a new sender is told and refused: no message whose card promised to go on with it is dropped for them.
 */
const HOLD_MS = 10 * 60_000;
const MAX_HELD = 1000;

export interface GraphAccessParts {
  readonly connection: string;
  readonly service: TokenService;
  /** Reads the files of forwarded messages as the person (`graph/files.ts`); also what the fetcher reads them through. */
  readonly files: GraphFiles;
  readonly events: LateEvents;
  readonly outbox: Outbox;
  readonly clock: Clock;
  readonly logger?: Logger;
}

/** What only exists once the worker is connected: where security events go, and the language a person is answered in. */
export interface GraphBinding {
  readonly securityEvent: (name: SecurityEventName, fields: Readonly<Record<string, LogValue>>) => void;
  readonly langOf: (userId: string, locale: string) => Lang;
}

/** What waits for a person's sign-in: a message held in time, one held too long (dropped), or nothing. */
type Waiting = "live" | "expired" | "none";

/** Handles a held message once its sender has signed in (the worker's inbound handler: the message is read as if it had just come). */
export type Resume = (body: JsonObject) => Promise<void>;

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
  /** Per person (the channel's user id), the message that waits for their sign-in: one each, the newest, in memory only. */
  private readonly held = new Map<string, { readonly body: JsonObject; readonly at: number }>();
  /** The people whose held message is being handled again: a sign-in needed again then is told, not asked for again. */
  private readonly resuming = new Set<string>();
  private resume: Resume | undefined;

  constructor(private readonly parts: GraphAccessParts) {
    this.logger = parts.logger ?? silentLogger;
  }

  /** What reads the files for the fetcher (`TeamsFileFetcher`). */
  get files(): GraphFiles {
    return this.parts.files;
  }

  attach(binding: GraphBinding, resume: Resume): void {
    this.binding = binding;
    this.resume = resume;
    this.parts.events.attach(binding.securityEvent);
  }

  async signOut(user: UserRef): Promise<boolean> {
    if (!user.channelUserId) return false;
    // (a message waiting for a sign-in is dropped when the person asks to sign out, not read after a later sign-in: also when the
    // service could not clear the sign-in, which is then said to them)
    this.held.delete(user.channelUserId);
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
    this.parts.events.emit("graph_signin", {
      aad_object_id: who.aadId,
      activity_id: who.activityId,
      outcome: signedIn ? "success" : "failure",
      ...(signedIn ? {} : { reason }),
    });
    if (signedIn) {
      const waiting = this.waiting(who.channelUserId);
      await this.confirm(body, who, waiting);
      await this.continueHeld(who, waiting);
    } else if (exchange && reason === "rejected") {
      await this.offerCard(body, who, false); // (single sign-in did not work: the button way is still open)
    } else {
      await this.say(body, who, (said) => (reason === "token_service" ? said.signInStatusUnknown : said.signInFailed));
    }
  }

  /**
   * The sign-in is said (once; the message that waits says it is being read, and one that waited too long says it is gone). A
   * confirmation that was not delivered is logged and does not stop the held message from being read: it waits for the sign-in,
   * not for the confirmation.
   */
  private async confirm(body: JsonObject, who: Who, waiting: Waiting): Promise<void> {
    // (every confirmation is recorded, the one that says the message is being read too: a duplicate of the invoke finds nothing waiting)
    const first = this.firstConfirmation(who);
    if (waiting === "none" && !first) return;
    try {
      await this.say(body, who, (said) =>
        waiting === "live" ? said.signedInReading : waiting === "expired" ? said.signedInExpired : said.signedIn,
      );
    } catch (error) {
      if (!isUndelivered(error)) throw error;
      this.logger.warn("the sign-in confirmation was not delivered", { error: error.name });
    }
  }

  /** What waits for this person's sign-in: a message held for less than `HOLD_MS` (`live`), one held longer (`expired`), or none. */
  private waiting(userId: string): Waiting {
    const held = this.held.get(userId);
    if (held === undefined) return "none";
    return this.parts.clock.monotonicMs() - held.at >= HOLD_MS ? "expired" : "live";
  }

  /** The forwarded messages of a message in a 1:1 chat that carried files (none: nothing for Graph to read). */
  fileRefs(body: JsonObject): ForwardedFileRef[] {
    const parsed = parseActivity(body);
    return parsed.ok && isPersonal(parsed.value) ? forwardedFileRefs(parsed.value) : [];
  }

  /**
   * What reading the files of `refs` as the sender gives (what `toInboundEvent` puts in the message), or `waiting`: they are
   * not signed in, so the card is posted and the message is held, and read automatically once they have signed in. A
   * message held already for the same person is replaced by this one.
   */
  async forwardedFiles(body: JsonObject, refs: readonly ForwardedFileRef[]): Promise<GraphFileSet | "waiting"> {
    const who = whoOf(body);
    const owner: GraphOwner = {
      channelUserId: who.channelUserId,
      channelId: who.channelId,
      aadId: who.aadId,
      activityId: who.activityId,
    };
    const resolved = await this.parts.files.resolve(owner, refs);
    if (resolved.kind === "files") return { owner, info: resolved.info };
    const unsigned = { owner, info: this.parts.files.unsigned(refs) };
    if (this.resuming.has(who.channelUserId)) return unsigned; // (the sign-in just done did not hold: told, not asked for again)
    if (!this.hold(who, body)) {
      // (as many people wait as are kept: this one is told, and the message goes on without its files; no card, as it could not be held)
      this.logger.warn("a message could not be held for a sign-in: too many wait");
      try {
        await this.say(body, who, (said) => said.holdFull);
      } catch (error) {
        if (!isUndelivered(error)) throw error;
        this.logger.warn("the notice that the message could not be held was not delivered", { error: error.name });
      }
      return unsigned;
    }
    try {
      // (a refused sign-in the service could not clear stays there: its card is not held back by the cooldown of one posted a moment ago)
      await this.offerCard(body, who, true, true, resolved.stays);
    } catch (error) {
      if (isUndelivered(error)) {
        // (the card could not be delivered: the message still waits for a sign-in, and is not marked handled, so that the one the
        // person makes by `/graph signin` reads it)
        this.logger.warn("the sign-in card was not delivered", { error: error.name });
        return "waiting";
      }
      if (!(error instanceof TokenServiceError)) throw error;
      this.held.delete(who.channelUserId);
      this.logger.warn("the sign-in could not be offered", { error: errorName(error), status: error.status });
      return unsigned;
    }
    return "waiting";
  }

  /**
   * Holds `body` for `who`, replacing the message they already wait with. False when as many people wait as `MAX_HELD` and this
   * one is not among them: nobody's message is dropped for them, except the oldest one, once it waited too long to be read anyway.
   */
  private hold(who: Who, body: JsonObject): boolean {
    const now = this.parts.clock.monotonicMs();
    if (!this.held.has(who.channelUserId) && this.held.size >= MAX_HELD) {
      const [oldest] = this.held.entries(); // (the Map keeps the oldest first)
      if (oldest === undefined || now - oldest[1].at < HOLD_MS) return false;
      this.held.delete(oldest[0]);
    }
    this.held.delete(who.channelUserId); // (re-inserted below: the Map keeps the oldest first)
    this.held.set(who.channelUserId, { body, at: now });
    return true;
  }

  /**
   * The person signed in: the message that waited for it is handled now, as if it had just come. `waiting` is what the person
   * was just told: one told "reading" is read, and one told it is gone is not.
   */
  private async continueHeld(who: Who, waiting: Waiting): Promise<void> {
    const held = this.held.get(who.channelUserId);
    this.held.delete(who.channelUserId);
    if (held === undefined || this.resume === undefined) return;
    if (waiting !== "live" && this.parts.clock.monotonicMs() - held.at >= HOLD_MS) return;
    this.resuming.add(who.channelUserId);
    try {
      await this.resume(held.body);
    } catch (error) {
      // (a failure the broker retries by delivering the sign-in invoke again: the message is still waiting then, unless a newer one is)
      if (!this.held.has(who.channelUserId)) this.held.set(who.channelUserId, held);
      throw error;
    } finally {
      this.resuming.delete(who.channelUserId);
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
      const held = await this.parts.service.token(who);
      if (held !== undefined && (await this.parts.files.accepted(held))) {
        await this.say(body, who, (said) => said.alreadySignedIn);
        return;
      }
      // (a sign-in the service holds that Graph refuses is not one: it is cleared if it can be, and a new one replaces it; one that
      // could not be cleared stays there, so the card is not held back by the cooldown of a card posted a moment ago)
      let stays = false;
      if (held !== undefined) {
        try {
          await this.parts.service.signOut(who);
          this.confirmed.delete(who.channelUserId);
        } catch {
          stays = true;
        }
      }
      await this.offerCard(body, who, true, false, stays);
    } catch (error) {
      if (!(error instanceof TokenServiceError || error instanceof GraphError)) throw error;
      this.logger.warn("the sign-in could not be offered", { error: errorName(error), status: error.status });
      // (Graph answered 403 to the token on /me: signed in, but the connection did not grant User.Read; not "could not reach")
      const missing = error instanceof GraphError && error.status === 403;
      await this.say(body, who, (said) => (missing ? said.signInMissingPermission : said.signInStatusUnknown));
    }
  }

  /**
   * The sign-in card (with single sign-in when the connection has it and `withExchange`). One card per person per cooldown,
   * unless `again`: a refused sign-in that stays at the service is replaced only by a new one.
   */
  private async offerCard(
    body: JsonObject,
    who: Who,
    withExchange: boolean,
    forFile = false,
    again = false,
  ): Promise<void> {
    const now = this.parts.clock.monotonicMs();
    const last = this.cards.get(who.channelUserId);
    if (!again && last !== undefined && now - last < CARD_COOLDOWN_MS) return;
    const bot = isObject(body["recipient"]) ? text(body["recipient"]["id"]) : "";
    const resource = await this.parts.service.signInResource({
      reference: referenceOf(body),
      botId: bot.replace(BOT_PREFIX, ""),
    });
    const said = this.said(who);
    const card = signInActivity(
      this.parts.connection,
      resource,
      { text: forFile ? said.cardTextFile : said.cardText, button: said.signInButton },
      withExchange,
    );
    if (card === undefined) {
      await this.say(body, who, (words) => words.signInStatusUnknown);
      return;
    }
    await this.parts.outbox.publish(envelope("send", referenceOf(body), card));
    // (the cooldown starts when the card was posted: one that could not be published holds nothing back, so a new request gets a card)
    this.cards.set(who.channelUserId, now);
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
