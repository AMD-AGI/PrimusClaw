// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * An inbound Teams activity as core's `InboundEvent`: validated, then read into a message (the person's words, who
 * they mention, the links behind the words, the messages they quote) or a card press. Everything else Teams delivers
 * (typing, installs, conversation updates) is not an event core acts on.
 */
import { voteOf } from "../../feedback/vote.js";
import { inboundFiles } from "../../inbound/attachments.js";
import {
  err,
  ok,
  pyStr,
  silentLogger,
  type ConversationRef,
  type InboundAction,
  type InboundMessage,
  type InboundVote,
  type InvalidInput,
  type Logger,
  type Result,
  type UserRef,
} from "@primusclaw/personal-agent";
import { cardDataOf, cardKindOf, cardVerb, isCardClick } from "./actions.js";
import { forwardsInText, forwardsOf, logUnreadKinds, ownWords, type GraphFileSet } from "./forwards.js";
import { clientPlatform, conversationId, conversationKind, isPersonal, senderOf, tenantOf } from "./identity.js";
import { inboundLinksOf } from "./links.js";
import {
  addressedToBot,
  DEFAULT_BOT_NAME,
  isMentioned,
  isTargeted,
  mentionsOf,
  messageText,
  withoutTypedBotName,
} from "./mentions.js";
import { isBotQuote, logPlaceholderQuotes, quotesOf } from "./quotes.js";
import { parseActivity, partOf, truthy, type Activity } from "./schema.js";

/** The events a Teams activity can be. */
export type TeamsInboundEvent = InboundMessage | InboundAction | InboundVote;

/** The activity has no Entra identity behind it: nobody to act for. */
export interface NoSender {
  readonly kind: "no_sender";
}

export interface ToEventOptions {
  /** The bot's display name, for "@<name> ..." (the deployment's `Settings.botName`; default `BOT_NAME`). */
  readonly botName?: string;
  readonly logger?: Logger;
  /** What the person's Microsoft sign-in found for the files of the forwarded messages (`graph/files.ts`); none: they are not read. */
  readonly graph?: GraphFileSet;
}

/**
 * The conversation reference the outbound side posts back with (the Python worker's `reference_of`), keys in its
 * order; a field the activity lacks is null, as Python stored it. Stored for proactive messages, so it stays
 * byte-for-byte what the Python worker stored.
 */
export function wireReferenceOf(activity: Activity): Record<string, unknown> {
  const ref: Record<string, unknown> = {
    serviceUrl: activity.serviceUrl ?? null,
    conversation: activity.conversation ?? null,
    bot: activity.recipient ?? null,
    user: activity.from ?? null,
    activityId: activity.id ?? null,
  };
  if (truthy(activity.channelId)) ref["channelId"] = activity.channelId;
  if (truthy(activity.locale)) ref["locale"] = activity.locale;
  return ref;
}

function conversationRefOf(activity: Activity): ConversationRef {
  return {
    id: conversationId(activity),
    kind: conversationKind(activity),
    tenantId: tenantOf(activity),
    wire: wireReferenceOf(activity),
  };
}

type Base = Pick<InboundMessage, "id" | "sender" | "conversation" | "locale" | "clientPlatform">;

function base(activity: Activity, sender: UserRef): Base {
  return {
    id: pyStr(activity.id),
    sender,
    conversation: conversationRefOf(activity),
    locale: pyStr(activity.locale),
    clientPlatform: clientPlatform(activity),
  };
}

function messageOf(activity: Activity, sender: UserRef, options: ToEventOptions): InboundMessage {
  const logger = options.logger ?? silentLogger;
  const personal = isPersonal(activity);
  const found = quotesOf(activity);
  const attached = inboundFiles(activity);
  const forwarded = forwardsOf(activity, attached.files, logger, options.graph);
  logPlaceholderQuotes(activity, found, logger);
  logUnreadKinds(activity, logger);
  const bot = partOf(activity, "recipient");
  const botName = options.botName ?? DEFAULT_BOT_NAME;
  const said = withoutTypedBotName(
    forwarded.forwards.length && !forwardsInText(activity)
      ? ownWords(
          messageText(activity),
          forwarded.forwards,
          /<attachment\b/iu.test(pyStr(activity.text)),
          forwarded.annotated,
        )
      : messageText(activity),
    botName,
  );
  return {
    type: "message",
    ...base(activity, sender),
    text: said.text,
    mentioned: isMentioned(activity),
    targeted: isTargeted(activity),
    // (a name taken off the text, with its @ or without, is the person naming the bot: an attached chat keeps those words for the bot, so
    // "<name> /clear" is not sent bare as "/clear" to the agent while "@<name> /clear" stays with the bot)
    namesBotFirst: said.removed > 0 || addressedToBot(activity, botName),
    conversationName: personal ? "" : pyStr(partOf(activity, "conversation")["name"]),
    // (the offsets are in the text: where the name typed ahead stood is not there any more)
    mentions: mentionsOf(activity)
      .filter((m) => m.offset >= said.removed)
      .map((m) => ({ ...m, offset: m.offset - said.removed })),
    links: inboundLinksOf(activity),
    quotes: found.map((q) => ({
      author: q.sender,
      text: q.text,
      fromBot: isBotQuote(q, bot),
      sentAt: q.time,
      messageId: q.messageId,
      deleted: q.deleted,
      source: q.source,
    })),
    ...(forwarded.forwards.length ? { forwards: forwarded.forwards } : {}),
    files: forwarded.files,
    unreadableFiles: attached.unreadable,
    provenance: "typed",
  };
}

function actionOf(activity: Activity, sender: UserRef): InboundAction {
  return {
    type: "action",
    ...base(activity, sender),
    verb: cardKindOf(activity),
    data: cardDataOf(activity) ?? {},
    cardMessageId: pyStr(activity.replyToId),
    invoke: isCardClick(activity),
    clickVerb: cardVerb(activity),
  };
}

/**
 * What core acts on in `raw`: a message, a card press, or undefined for an activity that is neither. Refused when
 * `raw` is not an activity, or when no Entra identity is behind it.
 */
export function toInboundEvent(
  raw: unknown,
  options: ToEventOptions = {},
): Result<TeamsInboundEvent | undefined, InvalidInput | NoSender> {
  const parsed = parseActivity(raw);
  if (!parsed.ok) return parsed;
  const activity = parsed.value;
  const who = senderOf(activity);
  if (who === undefined) return err({ kind: "no_sender" });
  const sender: UserRef = {
    id: who.aadId,
    channelUserId: pyStr(partOf(activity, "from")["id"]),
    name: who.name,
    email: who.email,
  };
  if (isCardClick(activity) || (activity.type === "message" && cardKindOf(activity))) {
    return ok(actionOf(activity, sender));
  }
  const vote = voteOf(activity);
  if (vote !== undefined) {
    // (the answer the thumb is on: Teams names it as the invoke's replyToId; anything but a string names none, as in
    // Python's voted_message_id)
    const replyTo = activity["replyToId"];
    const messageId = typeof replyTo === "string" ? replyTo : "";
    return ok({ type: "vote", ...base(activity, sender), messageId, ...vote });
  }
  return ok(activity.type === "message" ? messageOf(activity, sender, options) : undefined);
}
