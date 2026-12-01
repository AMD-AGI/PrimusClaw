// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Direct delivery to the Bot Connector, and nothing behind it.
 *
 * - Order: one conversation's sends are serialised in this process, first come first sent, and a retry holds the line.
 * - A send that is not confirmed as delivered (token unavailable, retries or the overall deadline used up, a refusal by Teams, an
 *   address the policy refuses, which fails before any request is made) is logged, counted (`stats.undelivered`) and thrown to the caller, like any other failed send. It is
 *   not handed to another path, and it leaves no state behind: the next send to the conversation goes direct again.
 * - At least once: a request that timed out or was answered with a 5xx may have reached Teams; the retry can then post
 *   the message twice.
 * - A typing indicator that is not confirmed as delivered is dropped: nobody waits for one. A delete that is not confirmed as delivered throws
 *   DeleteUnsupportedError.
 *
 * Secrets and bodies are never logged: one line per send with the operation, status and latency, and the target
 * conversation's id and the activity's kind (`outboundLogFields`).
 */
import { pyStr, silentLogger, type Clock, type Logger } from "@primusclaw/personal-agent";
import { plainDecorations } from "../activity/decorations.js";
import { isObject, type JsonObject } from "../cards/json.js";
import {
  ConversationNotOpenedError,
  DeleteUnsupportedError,
  StreamRefusedError,
  type ConnectorMember,
  type Delivered,
  type DirectOutbox,
  type PublishOptions,
  type TeamsEnvelope,
} from "../outbound/outbox.js";
import { DeadlineError, isUndelivered, TokenError, UnaddressableError, UndeliverableError } from "./errors.js";
import { outboundLogFields } from "../outbound/log-fields.js";
import { DEFAULT_CONNECTOR_HOSTS, type ServiceUrlPolicy } from "./hosts.js";
import { Lanes } from "./lanes.js";
import { DEFAULT_LIMITS, type ConnectorLimits } from "./limits.js";
import { buildCreateConversation, buildListMembers, buildRequest, type ConnectorRequest } from "./request.js";
import { memberList } from "./response.js";
import { ConnectorClient, type Answer, type Sleep } from "./retry.js";
import { raceAbort, reasonOf, startTimer } from "./timer.js";
import type { TokenSource } from "./tokens/cached.js";

/** What is counted of the sends: the ones that were not confirmed as delivered. */
export interface ConnectorStats {
  /** A send, reply or update that was not confirmed as delivered and was thrown to the caller. */
  undelivered(): void;
}

export interface ConnectorOutboxOptions {
  /** The bot's token source (IMDS, federated or an app registration's secret); it also fetches what a user attached. */
  readonly tokens: TokenSource;
  readonly clock: Clock;
  readonly fetch?: typeof fetch;
  /** The backoff wait; default `clock.sleep`. */
  readonly sleep?: Sleep;
  readonly logger?: Logger;
  /** Where the bot's token may go; default Microsoft's Bot Connector hosts (the release gate injects its own). */
  readonly policy?: ServiceUrlPolicy;
  /** The activity without its reply-style extras, for a second try after a 400 (default `plainDecorations`). */
  readonly plain?: (activity: JsonObject) => JsonObject | undefined;
  readonly limits?: Partial<ConnectorLimits>;
  /** Where the sends that were not confirmed as delivered are counted; none: they are only logged. */
  readonly stats?: ConnectorStats;
}

/** What one envelope is, for the log and the lanes. */
interface Described {
  readonly operation: string;
  readonly kind: string;
  readonly key: string;
  /** For the log: the target conversation's id ("-" when there is none) and the activity's kind ("card", "message", ...). */
  readonly conversation: string;
  readonly content: string;
}

function describe(envelope: JsonObject): Described {
  const activity = isObject(envelope["activity"]) ? envelope["activity"] : {};
  const reference = isObject(envelope["reference"]) ? envelope["reference"] : {};
  const conversation = isObject(reference["conversation"]) ? reference["conversation"] : {};
  return {
    operation: pyStr(envelope["operation"]) || "send",
    kind: pyStr(activity["type"]) || "message",
    key: pyStr(conversation["id"]),
    ...outboundLogFields(envelope),
  };
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw reasonOf(signal);
}

export class ConnectorOutbox implements DirectOutbox {
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly policy: ServiceUrlPolicy;
  private readonly plain: (activity: JsonObject) => JsonObject | undefined;
  private readonly limits: ConnectorLimits;
  private readonly client: ConnectorClient;
  private readonly lanes = new Lanes();

  constructor(private readonly options: ConnectorOutboxOptions) {
    this.clock = options.clock;
    this.logger = options.logger ?? silentLogger;
    this.policy = options.policy ?? DEFAULT_CONNECTOR_HOSTS;
    this.plain = options.plain ?? plainDecorations;
    this.limits = { ...DEFAULT_LIMITS, ...options.limits };
    const clock = options.clock;
    this.client = new ConnectorClient({
      tokens: options.tokens,
      fetch: options.fetch ?? globalThis.fetch,
      clock,
      sleep: options.sleep ?? ((ms, signal) => clock.sleep(ms, signal)),
      logger: this.logger,
      limits: this.limits,
    });
  }

  /** The bot's token source, which also fetches what a user attached. */
  get tokens(): TokenSource {
    return this.options.tokens;
  }

  /** How many conversations hold or wait for their line just now (0 once every send is over). */
  get lanesInUse(): number {
    return this.lanes.size;
  }

  /**
   * Deliver one envelope to Teams. Delivered: Teams has it. undefined: a typing indicator that could not be sent was
   * dropped (nobody waits for one). A send that is not confirmed as delivered rejects with the reason (UndeliverableError, or
   * UnaddressableError for an address the policy refuses, before any request is made). An aborted `options.signal` sends nothing more and rejects
   * with its reason: no retry.
   */
  async publish(envelope: TeamsEnvelope, options: PublishOptions = {}): Promise<Delivered | undefined> {
    const described = describe(envelope);
    const started = this.clock.monotonicMs();
    const answer = await this.lanes.hold(
      described.key,
      async (): Promise<Answer | Delivered | undefined> => {
        throwIfAborted(options.signal);
        return this.direct(envelope, described, started, options);
      },
      options.signal,
    );
    if (answer === undefined || !("status" in answer)) return answer;
    this.logger.info("direct send delivered", {
      operation: described.operation,
      kind: described.kind,
      status: answer.status,
      attempts: answer.attempts,
      tookMs: this.clock.monotonicMs() - started,
      activityId: answer.id ?? "-",
      conversation: described.conversation,
      content: described.content,
    });
    return { activityId: answer.id };
  }

  private async direct(
    envelope: TeamsEnvelope,
    described: Described,
    started: number,
    options: PublishOptions,
  ): Promise<Answer | Delivered | undefined> {
    let current = envelope;
    try {
      try {
        return await this.deliver(current, described.kind === "typing", options.signal);
      } catch (error) {
        const plain = this.plainRetry(error, current);
        if (plain === undefined) throw error;
        // Teams refused the activity with its reply-style extras (the AI label's root entity, citations, suggested
        // replies): the same message once more without them, so the user still gets it.
        this.logger.warn("direct send refused, sending it again without the AI label and suggested replies", {
          operation: described.operation,
          kind: described.kind,
          reason: (error as Error).message,
          conversation: described.conversation,
          content: described.content,
        });
        current = plain;
        return await this.deliver(current, false, options.signal);
      }
    } catch (error) {
      throwIfAborted(options.signal);
      return this.notDelivered(error, described, started);
    }
  }

  private plainRetry(error: unknown, envelope: TeamsEnvelope): TeamsEnvelope | undefined {
    if (!(error instanceof UndeliverableError) || error.status !== 400) return undefined;
    const activity = envelope.activity;
    const plain = isObject(activity) ? this.plain(activity) : undefined;
    return plain === undefined ? undefined : { ...envelope, activity: plain };
  }

  /** A send that was not confirmed as delivered: logged, counted and thrown (a typing indicator is dropped, a delete has its own error). */
  private notDelivered(error: unknown, described: Described, started: number): Delivered | undefined {
    if (!isUndelivered(error)) throw error;
    const { operation, kind, conversation, content } = described;
    const fields = {
      operation,
      kind,
      reason: error.message,
      attempts: error instanceof UndeliverableError ? error.attempts : 0,
      tookMs: this.clock.monotonicMs() - started,
      conversation,
      content,
    };
    if (operation === "delete") {
      this.logger.warn("direct delete not delivered", fields);
      throw new DeleteUnsupportedError(`Teams did not take the delete (${error.message})`, { cause: error });
    }
    if (kind === "typing") {
      // not worth a retry: nobody waits for a typing indicator
      this.logger.warn("direct typing dropped", fields);
      return undefined;
    }
    this.logger.warn("direct send not delivered", fields);
    this.options.stats?.undelivered();
    throw error;
  }

  /** The whole of one send is bounded: a server that answers slowly, or a token source that hangs, cannot hold the line. */
  private async deliver(envelope: TeamsEnvelope, typing: boolean, signal: AbortSignal | undefined): Promise<Answer> {
    const { limits } = this;
    const progress = { attempts: 0 };
    const budget = typing ? limits.typingTimeoutMs : limits.sendDeadlineMs;
    const timer = startTimer(this.clock, budget, "the overall deadline passed", signal);
    try {
      const request = buildRequest(envelope, this.policy);
      return await raceAbort(
        timer.signal,
        this.client.execute(request, {
          maxAttempts: typing ? 1 : limits.maxAttempts,
          timeoutMs: typing ? limits.typingTimeoutMs : limits.requestTimeoutMs,
          budgetMs: limits.sendDeadlineMs,
          deadline: timer.signal,
          cancel: signal,
          progress,
        }),
      );
    } catch (error) {
      throwIfAborted(signal);
      if (error instanceof DeadlineError) {
        throw new UndeliverableError("the overall deadline passed", { attempts: progress.attempts });
      }
      throw error;
    } finally {
      timer.dispose();
    }
  }

  /**
   * One request of a Teams stream: sent once, in the conversation's order (a retry would break the stream's
   * one-request-a-second limit). Throws StreamRefusedError when the request is
   * not confirmed as delivered (refused by Teams or by the address policy, or not answered in time).
   */
  async publishStream(envelope: TeamsEnvelope, options: PublishOptions = {}): Promise<Delivered> {
    const described = describe(envelope);
    const { kind, key } = described;
    const { signal } = options;
    const started = this.clock.monotonicMs();
    const answer = await this.lanes.hold(
      key,
      async () => {
        throwIfAborted(signal);
        try {
          const request = buildRequestLazily(envelope, this.policy);
          return await this.once(request, this.limits.requestTimeoutMs, 1, "send", signal);
        } catch (error) {
          throwIfAborted(signal); // (dropped: the caller's reason, not a refusal)
          throw this.streamRefused(error, described, started);
        }
      },
      signal,
    );
    this.logger.info("direct stream delivered", {
      kind,
      status: answer.status,
      tookMs: this.clock.monotonicMs() - started,
      activityId: answer.id ?? "-",
      conversation: described.conversation,
      content: described.content,
    });
    return { activityId: answer.id };
  }

  private streamRefused(error: unknown, described: Described, started: number): unknown {
    const tookMs = this.clock.monotonicMs() - started;
    const { kind, conversation, content } = described;
    if (error instanceof UndeliverableError) {
      this.logger.warn("direct stream refused", { kind, reason: error.message, tookMs, conversation, content });
      return new StreamRefusedError(error.message, error.status, error.code);
    }
    if (error instanceof DeadlineError || error instanceof UnaddressableError) {
      this.logger.warn("direct stream not sent", { kind, reason: error.name, tookMs, conversation, content });
      return new StreamRefusedError(error.name);
    }
    return error;
  }

  /**
   * `request` (built inside the deadline) with up to `attempts` tries under one overall deadline: the stream's
   * (`send`, the send deadline) or createConversation's (`open`). Throws UndeliverableError or DeadlineError.
   */
  private async once(
    request: () => ConnectorRequest,
    timeoutMs: number,
    attempts: number,
    budget: "send" | "open",
    cancel?: AbortSignal,
  ): Promise<Answer> {
    const budgetMs = budget === "send" ? this.limits.sendDeadlineMs : this.limits.openDeadlineMs;
    const timer = startTimer(this.clock, budgetMs, "the overall deadline passed", cancel);
    try {
      const built = request();
      const progress = { attempts: 0 };
      const options = { maxAttempts: attempts, timeoutMs, budgetMs, deadline: timer.signal, cancel, progress };
      return await raceAbort(timer.signal, this.client.execute(built, options));
    } finally {
      timer.dispose();
    }
  }

  /**
   * The bot's 1:1 conversation with `userId` (a `29:` id from a group activity), created if it does not exist yet.
   * Throws ConversationNotOpenedError, with the status Teams answered (never a body).
   */
  async openPersonal(serviceUrl: string, userId: string, tenantId: string, botId: string): Promise<string> {
    const started = this.clock.monotonicMs();
    const { limits, policy } = this;
    let answer: Answer;
    try {
      const request = buildCreateConversation(serviceUrl, userId, tenantId, botId, policy);
      answer = await this.once(() => request, limits.openRequestTimeoutMs, limits.openAttempts, "open");
    } catch (error) {
      throw this.notOpened(error, started);
    }
    if (!answer.id) {
      this.logger.warn("direct createConversation answered without a conversation id", { status: answer.status });
      throw new ConversationNotOpenedError(`status ${String(answer.status)} without a conversation id`);
    }
    this.logger.info("direct createConversation delivered", {
      status: answer.status,
      attempts: answer.attempts,
      tookMs: this.clock.monotonicMs() - started,
    });
    return answer.id;
  }

  private notOpened(error: unknown, started: number): unknown {
    if (error instanceof UnaddressableError) {
      this.logger.warn("direct createConversation not attempted", { reason: error.message });
      return new ConversationNotOpenedError(error.message, { cause: error });
    }
    if (!(error instanceof UndeliverableError || error instanceof DeadlineError)) return error;
    const reason = error instanceof UndeliverableError ? error.message : "the overall deadline passed";
    this.logger.warn("direct createConversation failed", { reason, tookMs: this.clock.monotonicMs() - started });
    return new ConversationNotOpenedError(reason, { cause: error });
  }

  /**
   * The members of a group chat the bot is in, each as the Bot Connector gives it. One request and one retry on a
   * rejected token. Throws UnaddressableError for an address the policy refuses and UndeliverableError when Teams did
   * not answer.
   */
  async listMembers(serviceUrl: string, conversationId: string): Promise<ConnectorMember[]> {
    const request = buildListMembers(serviceUrl, conversationId, this.policy);
    for (let refreshed = false; ; refreshed = true) {
      let token: string;
      try {
        token = await this.options.tokens.get();
      } catch (error) {
        if (error instanceof TokenError) throw new UndeliverableError(`token: ${error.message}`, { cause: error });
        throw error;
      }
      const exchange = await this.client.send(request, token, this.limits.openRequestTimeoutMs);
      if ("network" in exchange) throw new UndeliverableError(exchange.network);
      if (exchange.status === 401 && !refreshed) {
        this.options.tokens.invalidate(token);
        continue;
      }
      if (exchange.status !== 200) throw new UndeliverableError(`status ${String(exchange.status)}`);
      const members = memberList(exchange.text);
      if (members === undefined) throw new UndeliverableError("the member list is not JSON");
      return members;
    }
  }

  /** Closes the token source. */
  async close(): Promise<void> {
    await this.options.tokens.close();
  }
}

function buildRequestLazily(envelope: JsonObject, policy: ServiceUrlPolicy): () => ConnectorRequest {
  return () => buildRequest(envelope, policy);
}
