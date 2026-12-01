// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * One inbound queue message (or a body the gate's test entry posted), as the Python worker's `Agent.handle` took it: a
 * `primusclaw.delivered` ack from the relay settles the post that waits for it; a `primusclaw.probe` is the delivery probe's
 * (`probe/probe.ts`); a message or an invoke becomes core's
 * event and goes to the router; anything else is not for the worker. An activity that cannot be read is logged by its kind
 * of failure and dropped (a redelivery cannot make it readable).
 */
import type { InboundEvent, Logger } from "@primusclaw/personal-agent";
import { silentLogger } from "@primusclaw/personal-agent";

import { applyGroupChange, toInboundEvent, type GroupContextChanges } from "../activity/inbound/index.js";
import type { JsonObject } from "../cards/json.js";
import type { AckRegistry } from "../messenger/acks.js";
import { isUndelivered } from "../connector/errors.js";
import { DeliveryProbe } from "../probe/probe.js";

export const DELIVERED = "primusclaw.delivered";

export interface InboundParts {
  readonly acks: AckRegistry;
  readonly route: (event: InboundEvent) => Promise<void>;
  readonly botName: string;
  readonly logger?: Logger;
  /** The recent messages kept of group chats: a removal, delete or edit in a group changes them (none: nothing kept). */
  readonly groupContext?: GroupContextChanges;
  /** Answers the delivery probe (`primusclaw.probe`); none: a probe is dropped unanswered. */
  readonly probe?: DeliveryProbe;
  /**
   * Marks an activity processed: the router does it only after its handler succeeded, so a message completed after a reply
   * that was not confirmed as delivered is marked here, and a second copy of the activity (the ingress may queue one twice) is dropped.
   */
  readonly markProcessed?: (activityId: string) => void;
}

/** Python's `str(body.get(key) or "")` of an ack's field. */
function text(value: unknown): string {
  if (typeof value === "string") return value;
  return typeof value === "number" && value !== 0 ? String(value) : "";
}

/**
 * The handler of one inbound body. A reply that was not confirmed as delivered (`isUndelivered`: already logged and counted where it was sent,
 * after any retries its failure allows) ends the handling of the message but does not fail it: the consumer completes it, and the
 * activity is marked processed (by its id, when it has one). A redelivery, or a second copy of the activity, would run again what the handler did before
 * the send (a setting it changed, a turn it started), and the send has been tried as far as its failure allows. Any other failure still fails
 * the handler, so the broker redelivers the message.
 */
export function inboundHandler(parts: InboundParts): (body: JsonObject) => Promise<void> {
  const logger = parts.logger ?? silentLogger;
  return async (body) => {
    if (body["type"] === DELIVERED) {
      const activityId = text(body["activity_id"]);
      parts.acks.resolve(text(body["ack"]), activityId || undefined);
      return;
    }
    if (DeliveryProbe.is(body)) {
      await parts.probe?.answer(body);
      return;
    }
    if (body["type"] !== "message" && body["type"] !== "invoke") {
      if (parts.groupContext !== undefined) applyGroupChange(body, parts.groupContext, (a) => editedText(a, parts));
      return;
    }
    const event = toInboundEvent(body, { botName: parts.botName, logger });
    if (!event.ok) {
      logger.warn("an inbound activity was not read", { why: event.error.kind });
      return;
    }
    if (event.value === undefined) return;
    try {
      await parts.route(event.value);
    } catch (error) {
      if (!isUndelivered(error)) throw error;
      logger.warn("a reply to an inbound message was not delivered; the message is completed, not redelivered", {
        error: error.name,
      });
      if (event.value.id) parts.markProcessed?.(event.value.id);
    }
  };
}

/** An edited group message's words as a message's are read (the bot's mention taken out); undefined: not a person's. */
function editedText(activity: Readonly<Record<string, unknown>>, parts: InboundParts): string | undefined {
  const event = toInboundEvent({ ...activity, type: "message" }, { botName: parts.botName });
  return event.ok && event.value?.type === "message" ? event.value.text : undefined;
}
