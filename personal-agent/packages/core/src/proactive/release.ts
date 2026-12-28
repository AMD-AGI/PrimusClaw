// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * What was held, sent when the person can be reached again, and approval cards recorded and never sent (teams_agent/proactive.py
 * `release_due`, `release`, `resend_unsent_approvals`). Held notices go as one digest card (one alone goes as itself), held
 * approvals still in time as live cards, the assistant's messages and a remote agent's one by one (the newest few). A permission
 * request of an agent that ran out while it was held is said in one line, not dropped. A person who writes in quiet hours is in the
 * conversation: what asks for their approval is released at once (`releaseApprovals`), the rest when quiet hours end.
 */
import type { RemoteNotice } from "../assistant/events.js";
import { errorName } from "../errors.js";
import type { JsonObject } from "../json.js";
import { answerLang } from "../language/detect.js";
import type { ServiceNoticeReleaseState } from "../protocol.js";
import { proactiveLines } from "../locales/proactive-lines.js";
import { clientLocaleOf, noRequestScope } from "../ports/request-scope.js";
import { isRecipientBlocked, type Conversation } from "../ports/surface.js";
import { lit } from "../remote/inert.js";
import { ASSISTANT_SAID_TYPES, SERVICE_NOTICE } from "../subscriptions/event-types.js";
import type { ProactiveDeps } from "./deps.js";
import { EXPIRES_KEY, REMOTE_SAID, approvalEvent } from "./events.js";
import type { Proactive } from "./proactive.js";

/** Held assistant messages sent one by one when the person can be reached; the older ones are one line. */
export const ASSISTANT_RELEASE_MAX = 10;
/** Held remote agent messages sent one by one; the older ones are one line. */
export const REMOTE_RELEASE_MAX = 5;

/** A permission request an agent pushed that ran out while it was held, with what the push says of it. */
interface Lapsed {
  readonly event: JsonObject;
  readonly remote: RemoteNotice;
}

interface Sorted {
  readonly said: JsonObject[];
  /** The permission requests among the assistant's messages that ran out while held: no card, one line for all of them. */
  readonly lapsed: Lapsed[];
  readonly remote: JsonObject[];
  readonly live: JsonObject[];
  readonly expired: number;
  readonly notices: JsonObject[];
  /** Notices of platform services: each sent as itself, and Claw told it was sent. */
  readonly services: JsonObject[];
}

export class Release {
  constructor(
    private readonly deps: ProactiveDeps,
    private readonly proactive: Proactive,
  ) {}

  /**
   * Deliver what was held for every person who may be reached now, and for one who is in the conversation in quiet hours, what asks
   * for their approval. Run on a timer; one person's failure does not stop the rest.
   */
  async releaseDue(): Promise<void> {
    for (const userId of this.deps.store.held.usersWithHeld()) {
      try {
        if (this.proactive.muted(userId) === undefined) await this.release(userId);
        else await this.releaseApprovals(userId);
      } catch (error) {
        this.deps.logger.error("releasing held notices failed", { error: errorName(error) });
      }
    }
  }

  /**
   * Send what was held for this person; on a failure unfinished notices are held again for the next sweep, and the error goes on
   * (not when the person has blocked the bot: `blocked`).
   */
  async release(userId: string): Promise<void> {
    const { store } = this.deps;
    const reference = store.references.getReference(userId);
    const events = store.held.takeHeld(userId);
    if (!events.length || reference === null) return; // (nobody to send to: unlinked, or never chatted)
    await this.deliver(userId, reference, events);
  }

  /**
   * A person who wrote a moment ago is in the conversation, which lifts quiet hours for what waits on them (`reachable`; never an
   * explicit /pause): what asks for their approval, and what ends such a request, is sent now and the rest stays held until quiet
   * hours end. Nothing is sent when quiet hours are not what holds them, or they did not write lately. A failure holds what was
   * taken again, and the error goes on.
   */
  async releaseApprovals(userId: string): Promise<void> {
    const { store } = this.deps;
    if (this.proactive.muted(userId) !== "quiet" || !this.proactive.inReplyWindow(userId)) return;
    const reference = store.references.getReference(userId);
    if (reference === null) return;
    const events = store.held.takeHeldWhere(userId, approvalEvent);
    if (events.length) await this.deliver(userId, reference, events);
  }

  private async deliver(userId: string, reference: JsonObject, events: readonly JsonObject[]): Promise<void> {
    // A later send in the batch can fail or find the bot blocked. Neither changes an earlier notice's outcome.
    const finished = new Set<JsonObject>();
    try {
      // (sorting reads the store too: a read that fails here holds everything again, like a send that fails)
      await this.sendAll(userId, reference, this.sort(events), finished);
    } catch (error) {
      const remaining = events.filter((event) => !finished.has(event));
      if (isRecipientBlocked(error)) return this.blocked(userId, remaining);
      for (const event of remaining) this.deps.store.held.holdEvent(userId, event);
      throw error;
    }
  }

  /**
   * The person has blocked the bot: what was due has had its one try and is not held again (every sweep would send it). Claw
   * is told of each service notice; one already reported as sent or muted is no longer held there, and stays as reported.
   */
  private async blocked(userId: string, events: readonly JsonObject[]): Promise<void> {
    this.deps.logger.info("held notices were not delivered: the person has blocked the bot", { count: events.length });
    for (const event of events) {
      if (event["type"] === SERVICE_NOTICE) await this.report(userId, event, "blocked");
    }
  }

  private sort(events: readonly JsonObject[]): Sorted {
    const now = this.deps.store.now();
    const says = events.filter((e) => typeof e["type"] === "string" && ASSISTANT_SAID_TYPES.includes(e["type"]));
    const lapsed = says.flatMap((event) => {
      const remote = this.proactive.deliveries.expiredAsk(event);
      return remote === undefined ? [] : [{ event, remote }];
    });
    const said = says.filter((e) => !lapsed.some((l) => l.event === e));
    const remote = events.filter((e) => e["type"] === REMOTE_SAID);
    const services = events.filter((e) => e["type"] === SERVICE_NOTICE);
    const others = events.filter((e) => !says.includes(e) && !remote.includes(e) && !services.includes(e));
    const approvals = others.filter((e) => e["type"] === "approval.requested");
    return {
      said,
      lapsed,
      remote,
      services,
      live: approvals.filter((e) => Number(e[EXPIRES_KEY]) > now),
      expired: approvals.filter((e) => Number(e[EXPIRES_KEY]) <= now).length,
      // (answered in the chat while it was held: not shown again)
      notices: others.filter(
        (e) => e["type"] !== "approval.requested" && this.proactive.answeredInChat(e, now) !== "delivered",
      ),
    };
  }

  private async sendAll(
    userId: string,
    reference: JsonObject,
    sorted: Sorted,
    finished: Set<JsonObject>,
  ): Promise<void> {
    const { deliveries } = this.proactive;
    const conversation = this.deps.conversationFor(reference);
    const lines = proactiveLines.in("en");
    const [only] = sorted.notices;
    if (sorted.notices.length === 1 && only !== undefined && !sorted.expired) {
      await deliveries.send(userId, reference, only);
    } else if (sorted.notices.length || sorted.expired) {
      await this.digest(conversation, sorted);
    }
    for (const event of sorted.live) await deliveries.send(userId, reference, event);
    for (const event of sorted.services) {
      // (a source muted while its notice was held: not shown, and Claw is told so)
      const muted = this.proactive.sourceMuted(userId, event);
      if (!muted) await deliveries.send(userId, reference, event);
      finished.add(event);
      await this.report(userId, event, muted ? "muted" : "delivered");
    }
    if (sorted.said.length > ASSISTANT_RELEASE_MAX) {
      await say(conversation, lines.olderSaid({ n: sorted.said.length - ASSISTANT_RELEASE_MAX }));
    }
    const late = await this.sendSaid(userId, reference, sorted.said);
    if (sorted.remote.length > REMOTE_RELEASE_MAX) {
      await say(conversation, lines.olderRemote({ n: sorted.remote.length - REMOTE_RELEASE_MAX }));
    }
    for (const event of sorted.remote.slice(-REMOTE_RELEASE_MAX)) await deliveries.send(userId, reference, event);
    // (last: when a send above fails, unfinished events are held again and this line is not said twice by the retry)
    const lapsed = [...sorted.lapsed, ...late];
    if (lapsed.length) await say(conversation, this.ranOutLine(userId, lapsed));
  }

  /**
   * Send the newest ASSISTANT_RELEASE_MAX of the assistant's held messages, and give back the permission requests among them that
   * were valid when the release began and ran out while it was sending: they have no card, and are told with the others.
   */
  private async sendSaid(userId: string, reference: JsonObject, said: readonly JsonObject[]): Promise<Lapsed[]> {
    const { deliveries } = this.proactive;
    const late: Lapsed[] = [];
    for (const event of said.slice(-ASSISTANT_RELEASE_MAX)) {
      if (await deliveries.send(userId, reference, event)) continue;
      const remote = deliveries.expiredAsk(event);
      if (remote !== undefined) late.push({ event, remote });
    }
    return late;
  }

  /**
   * One line for the permission requests that ran out while held, in the person's language: how many, who asked last, and, when one
   * was a terminal's, that the terminal may still be asking and is where to answer it.
   */
  private ranOutLine(userId: string, lapsed: readonly Lapsed[]): string {
    const lang = answerLang(
      this.deps.store.prefs.getPrefs(userId).lang,
      clientLocaleOf(this.deps.requestScope ?? noRequestScope),
      ...lapsed.map((l) => l.event["text"]),
    );
    const words = proactiveLines.in(lang);
    const latest = lapsed.at(-1)?.remote;
    const agent = lit(latest?.agent || "Claude Code", 40);
    const host = lit(latest?.machine ?? "", 60);
    const who = host ? words.askerOn({ agent, host }) : agent;
    const head = lapsed.length === 1 ? words.ranOutOne({ who }) : words.ranOutMany({ n: lapsed.length, who });
    return lapsed.some((l) => l.remote.ask?.["origin"] === "terminal") ? head + words.ranOutTerminal : head;
  }

  /** Claw keeps the person's state of a held notice as held until told; a failure to tell it is logged, never a failed release. */
  private async report(userId: string, event: JsonObject, state: ServiceNoticeReleaseState): Promise<void> {
    const id = event["notification_id"];
    if (typeof id !== "string" || !id || this.deps.reportNoticeState === undefined) return;
    try {
      const owner = event["user_id"];
      await this.deps.reportNoticeState(userId, id, state, typeof owner === "string" ? owner : undefined);
    } catch (error) {
      this.deps.logger.warn("Claw was not told what became of a held notice", { error: errorName(error) });
    }
  }

  private async digest(conversation: Conversation, sorted: Sorted): Promise<void> {
    const events = sorted.notices.map((e) => this.deps.publicEvent(this.proactive.deliveries.namedByPrompt(e)));
    const model = { events, expiredApprovals: sorted.expired, publicBaseUrl: this.deps.publicBaseUrl };
    await conversation.send({ body: { type: "view", view: { name: "digest", model }, fallbackText: "" } });
  }

  /**
   * Send again every approval card that was recorded and never reached the chat (its worker died between recording it and the
   * send). Quiet hours do not apply: a card is recorded only once it was due. At least once: a second copy is answered "already
   * answered". Returns how many were sent.
   */
  async resendUnsentApprovals(): Promise<number> {
    const { store, logger } = this.deps;
    let sent = 0;
    for (const card of store.approvals.claimUnsentApprovals()) {
      logger.info("sending an approval card again: it was recorded and never sent", {
        session: card.sessionId,
        toolUse: card.toolUseId,
      });
      try {
        await this.deps.deliverStored(card.envelope);
      } catch (error) {
        store.approvals.approvalSendFailed(card.sessionId, card.toolUseId); // (recorded, unsent: the next sweep tries again)
        if (cancelled(error)) throw error; // (the worker is stopping: the sweep ends here)
        logger.warn("sending an approval card again failed; the next sweep tries again", { error: errorName(error) });
        continue;
      }
      store.approvals.approvalSent(card.sessionId, card.toolUseId);
      sent += 1;
    }
    return sent;
  }
}

function say(conversation: Conversation, text: string): Promise<void> {
  return conversation.send({ body: { type: "text", text } });
}

/** The sweep was cancelled (an abort), as against one card failing to send. */
function cancelled(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}
