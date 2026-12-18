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

import {
  applyGroupChange,
  toInboundEvent,
  type GroupContextChanges,
  type TeamsInboundEvent,
} from "../activity/inbound/index.js";
import type { JsonObject } from "../cards/json.js";
import type { GraphAccess } from "../graph/access.js";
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
  /** The Microsoft sign-in (TEAMS_GRAPH_ENABLED): its invokes and `/graph` messages are its own, read before the router. None: they are not. */
  readonly graph?: GraphAccess;
  /** Whether an activity was processed already (the router asks the store itself; a message the worker answers without it is asked here). */
  readonly processed?: (activityId: string) => boolean;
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
    if (await answeredHere(parts, body, logger)) return;
    if (body["type"] !== "message" && body["type"] !== "invoke") {
      if (parts.groupContext !== undefined) applyGroupChange(body, parts.groupContext, (a) => editedText(a, parts));
      return;
    }
    const event = toInboundEvent(body, { botName: parts.botName, logger });
    if (!event.ok) {
      logger.warn("an inbound activity was not read", { why: event.error.kind });
      return;
    }
    const value = event.value;
    if (value === undefined || (await graphCommand(parts, value, body, logger))) return;
    const read = await withForwardedFiles(parts, value, body, logger);
    if (read !== undefined) await undeliveredIsFinal(() => parts.route(read), logger, read.id, parts.markProcessed);
  };
}

/**
 * The message as the router reads it: with the sign-in on, the files of the messages a person forwarded in their 1:1 chat are
 * read as them first (`GraphAccess.forwardedFiles`). Undefined: the message waits for their sign-in (its card is posted, or the
 * reply was not delivered), and the router is not given it yet; it is handled again once they have signed in.
 */
async function withForwardedFiles(
  parts: InboundParts,
  value: TeamsInboundEvent,
  body: JsonObject,
  logger: Logger,
): Promise<TeamsInboundEvent | undefined> {
  const graph = parts.graph;
  const refs = graph === undefined || value.type !== "message" ? [] : graph.fileRefs(body);
  if (graph === undefined || refs.length === 0 || (value.id && parts.processed?.(value.id) === true)) return value;
  let set: Awaited<ReturnType<GraphAccess["forwardedFiles"]>> | undefined;
  await undeliveredIsFinal(
    async () => {
      set = await graph.forwardedFiles(body, refs);
    },
    logger,
    value.id,
    parts.markProcessed,
  );
  if (set === undefined || set === "waiting") return undefined;
  const read = toInboundEvent(body, { botName: parts.botName, logger, graph: set });
  return read.ok ? read.value : undefined;
}

/** What the worker answers itself and never routes: a delivery ack, the delivery probe, a sign-in invoke (true: it was one). */
async function answeredHere(parts: InboundParts, body: JsonObject, logger: Logger): Promise<boolean> {
  if (body["type"] === DELIVERED) {
    const activityId = text(body["activity_id"]);
    parts.acks.resolve(text(body["ack"]), activityId || undefined);
    return true;
  }
  if (DeliveryProbe.is(body)) {
    await parts.probe?.answer(body);
    return true;
  }
  const graph = parts.graph;
  if (graph?.takesInvoke(body) !== true) return false;
  await undeliveredIsFinal(() => graph.onInvoke(body), logger, undefined);
  return true;
}

/** `/graph` said to the bot: answered by the sign-in (once per activity), not by the router (true: it was one). */
async function graphCommand(
  parts: InboundParts,
  value: TeamsInboundEvent,
  body: JsonObject,
  logger: Logger,
): Promise<boolean> {
  const graph = parts.graph;
  if (graph === undefined || value.type !== "message" || !graph.isCommand(value)) return false;
  if (value.id && parts.processed?.(value.id) === true) return true;
  await undeliveredIsFinal(() => graph.onCommand(value, body), logger, undefined);
  if (value.id) parts.markProcessed?.(value.id);
  return true;
}

/**
 * `work`, whose reply that was not confirmed as delivered ends it without failing the message (see `inboundHandler`): logged, and
 * the activity marked processed when it has an id and the caller can mark it.
 */
async function undeliveredIsFinal(
  work: () => Promise<void>,
  logger: Logger,
  activityId: string | undefined,
  mark?: (activityId: string) => void,
): Promise<void> {
  try {
    await work();
  } catch (error) {
    if (!isUndelivered(error)) throw error;
    logger.warn("a reply to an inbound message was not delivered; the message is completed, not redelivered", {
      error: error.name,
    });
    if (activityId) mark?.(activityId);
  }
}

/** An edited group message's words as a message's are read (the bot's mention taken out); undefined: not a person's. */
function editedText(activity: Readonly<Record<string, unknown>>, parts: InboundParts): string | undefined {
  const event = toInboundEvent({ ...activity, type: "message" }, { botName: parts.botName });
  return event.ok && event.value?.type === "message" ? event.value.text : undefined;
}
