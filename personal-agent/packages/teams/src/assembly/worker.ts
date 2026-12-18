// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The worker on Teams (`BuildWorker`): runtime's worker assembly with the Teams surface. What is Teams' own is here:
 * its settings (OUTBOUND_MODE, BOT_*, SERVICEBUS_*, the reply style), secrets from Azure Key Vault, how it reaches Teams
 * (the Bot Connector directly, or with OUTBOUND_MODE=servicebus the outbound queue), its `TeamsSurface` with the Adaptive Card renderers, the inbound queue's
 * consumer, and the release gate's test entry (its routes on the loopback instead of the queue).
 */
import {
  langOf,
  NOTE,
  redactText,
  type ConversationKind,
  type ConversationRef,
  type JsonObject,
  type Logger,
} from "@primusclaw/personal-agent";
import { cryptoRandom } from "@primusclaw/personal-agent-runtime";
import {
  assembleWorker,
  type BuildWorker,
  type ConfiguredSurface,
  type ConnectContext,
  type OpenedSurface,
  type ReplyStyle,
  type SurfaceAdapter,
  type SurfaceDeps,
  type SurfaceShape,
  type WorkerEnv,
} from "@primusclaw/personal-agent-runtime/worker";

import { toInboundEvent } from "../activity/inbound/to-event.js";
import { activityOfReference } from "../activity/outbound.js";
import { teamsMasker } from "../activity/redact-activity.js";
import { restoreConversationRef } from "../activity/reference.js";
import { isObject, type JsonObject as WireJson } from "../cards/json.js";
import { teamsSettingsFromEnv, type TeamsSettings } from "../config/env.js";
import type { ConnectorStats } from "../connector/outbox.js";
import { streamsIn, type Style } from "../config/style.js";
import { gateEntryFromEnv, LOOPBACK, type GateEntry } from "../gate/entry-env.js";
import { gateRoutes } from "../gate/routes.js";
import { GraphAccess } from "../graph/access.js";
import { GraphClient } from "../graph/client.js";
import { LateEvents } from "../graph/events.js";
import { GraphFiles } from "../graph/files.js";
import { TokenService } from "../graph/token-service.js";
import { TeamsFileFetcher } from "../inbound/fetcher.js";
import { AckRegistry } from "../messenger/acks.js";
import { teamsVersion } from "../observability/build-info.js";
import { DeliveryProbe } from "../probe/probe.js";
import { InboundConsumer } from "../servicebus/consumer.js";
import type { BusClient } from "../servicebus/client.js";
import { TeamsSurface } from "../surface.js";
import { RENDERERS } from "../views/index.js";
import { inboundHandler } from "./inbound.js";
import {
  busClients,
  busConnections,
  directOutbound,
  gateOutbound,
  queueOutbound,
  StartupError,
  workerCredential,
  type Outbound,
} from "./outbound.js";
import { loadSecrets } from "./secrets.js";

/** The Teams style's reading of a conversation kind (`style.streams_in`'s conversation types). */
export function conversationTypeOf(kind: string): string {
  if (kind === "personal") return "personal";
  return kind === "group" ? "groupChat" : "channel";
}

/** The switches of the Teams reply style the features read. */
export function replyStyle(style: Style): ReplyStyle {
  return {
    streamText: style.streamText,
    assistantReceipt: style.assistantReceipt,
    assistantProgress: style.assistantProgress,
    assistantStreamSay: style.assistantStreamSay,
    ownThumbsMobile: style.ownThumbsMobile,
    suggestedReplies: style.suggestedReplies,
    citations: style.citations,
    streamsIn: (kind: ConversationKind) => streamsIn(style, conversationTypeOf(kind)),
  };
}

/** A stored reference as the surface posts to it; one that names no conversation still gets one (its send then fails). */
export function refOf(reference: JsonObject): ConversationRef {
  const restored = restoreConversationRef(reference);
  if (restored !== undefined) return restored;
  const conversation = reference["conversation"];
  const type = isObject(conversation) ? conversation["conversationType"] : undefined;
  return { id: "", kind: type === "groupChat" ? "group" : "personal", tenantId: "", wire: reference };
}

/** The Teams fields a followed review keeps to open the reviewer's chat again (Python: service_url, tenant, bot_id). */
export function followWire(asked: ConversationRef): Readonly<Record<string, string>> {
  const wire = asked.wire as JsonObject;
  const bot = wire["bot"];
  const botId = typeof bot === "object" && bot !== null && !Array.isArray(bot) ? (bot as JsonObject)["id"] : undefined;
  const serviceUrl = wire["serviceUrl"];
  return {
    service_url: typeof serviceUrl === "string" ? serviceUrl : "",
    tenant: asked.tenantId,
    bot_id: typeof botId === "string" ? botId : "",
  };
}

/** What the features read of Teams besides its port. */
export function teamsShape(teams: Pick<TeamsSettings, "style" | "installHintUrl">): SurfaceShape {
  return {
    style: replyStyle(teams.style),
    installHintUrl: teams.installHintUrl,
    restoreRef: (stored) => restoreConversationRef(stored),
    refOf,
    followWire,
    surfaceId: "teams",
    channelName: "Teams",
    version: teamsVersion(),
  };
}

/**
 * `text` as the activity Teams would have sent for the person's own message `messageId` in a stored conversation, read as
 * core's event (what a plugin's `handleAsTyped` hands the router); undefined when it cannot be read.
 */
export function teamsTypedEvent(botName: string, logger: Logger): OpenedSurface["typedEvent"] {
  return (conversation, messageId, text) => {
    const activity: WireJson = { ...activityOfReference(conversation.wire as WireJson, messageId), text };
    const read = toInboundEvent(activity, { botName, logger });
    return read.ok ? read.value : undefined;
  };
}

export interface Transport {
  readonly outbound: Outbound;
  readonly inbound: BusClient | undefined;
}

/** The two ends of the worker's transport: how it posts to Teams, and the inbound queue it reads (none for the gate). */
export function transport(
  teams: TeamsSettings,
  gate: GateEntry | undefined,
  deps: SurfaceDeps,
  stats: ConnectorStats,
  makeClient?: Parameters<typeof busClients>[1],
): Transport {
  if (gate !== undefined) return { outbound: gateOutbound(gate, deps, stats), inbound: undefined };
  const credential = workerCredential(teams, deps);
  const [inbound, out] = busClients(busConnections(teams, credential), makeClient);
  // (one path, never two: the outbound queue's client exists only in OUTBOUND_MODE=servicebus)
  return {
    outbound: out === undefined ? directOutbound(teams, deps, stats) : queueOutbound(teams, out, deps),
    inbound,
  };
}

/**
 * The Microsoft sign-in (TEAMS_GRAPH_ENABLED), undefined when it is off: the token service is asked with the bot's own token, which
 * only direct mode holds (the settings refuse the sign-in in any other).
 */
export function graphOf(teams: TeamsSettings, outbound: Outbound, deps: SurfaceDeps): GraphAccess | undefined {
  const { graph } = teams;
  if (graph === undefined) return undefined;
  if (outbound.tokens === undefined)
    throw new StartupError("TEAMS_GRAPH_ENABLED needs the bot's token (OUTBOUND_MODE=direct)");
  const service = new TokenService({
    url: graph.tokenServiceUrl,
    connection: graph.connection,
    bot: outbound.tokens,
    fetch: (url, init) => deps.fetch(url, init),
    clock: deps.clock,
  });
  const events = new LateEvents();
  const client = new GraphClient({
    fetch: (url, init) => deps.fetch(url, init),
    clock: deps.clock,
    logger: deps.logger,
  });
  return new GraphAccess({
    connection: graph.connection,
    service,
    files: new GraphFiles({ service, client, events }),
    events,
    outbox: outbound.outbox,
    clock: deps.clock,
    logger: deps.logger,
  });
}

function surfaceOf(
  teams: TeamsSettings,
  outbound: Outbound,
  gate: GateEntry | undefined,
  deps: SurfaceDeps,
  graph: GraphAccess | undefined,
) {
  const acks = new AckRegistry(deps.clock, deps.logger);
  const surface = new TeamsSurface({
    mode: teams.outboundMode === "direct" || gate !== undefined ? "direct" : "queue",
    outbox: outbound.outbox,
    acks,
    clock: deps.clock,
    random: cryptoRandom,
    style: teams.style,
    renderers: RENDERERS,
    masker: teamsMasker((text) => redactText(text), NOTE),
    files: new TeamsFileFetcher({
      fetch: (url, init) => deps.fetch(url, init),
      clock: deps.clock,
      tokens: outbound.tokens,
      hosts: outbound.policy,
      plainPrefix: gate?.filesPrefix ?? "",
      graph: graph?.files,
      logger: deps.logger,
    }),
    ...(graph === undefined ? {} : { delegated: graph }),
    logger: deps.logger,
  });
  return { acks, surface };
}

function connect(
  teams: TeamsSettings,
  parts: {
    readonly botName: string;
    readonly acks: AckRegistry;
    readonly inbound: BusClient | undefined;
    readonly gate: GateEntry | undefined;
    readonly probe: DeliveryProbe;
    readonly graph: GraphAccess | undefined;
  },
  context: ConnectContext,
) {
  const { botName, acks, inbound, gate, probe, graph } = parts;
  const handle = inboundHandler({
    acks,
    route: context.route,
    botName,
    logger: context.logger,
    groupContext: context.groupContext,
    probe,
    ...(graph === undefined ? {} : { graph }),
    processed: (activityId) => context.store.idempotency.seen(activityId),
    markProcessed: (activityId) => {
      context.store.idempotency.markProcessed(activityId);
    },
  });
  graph?.attach(
    {
      securityEvent: context.securityEvent,
      langOf: (userId, locale) => langOf(context.store, userId, locale),
    },
    handle,
  );
  const source =
    inbound === undefined
      ? undefined
      : new InboundConsumer({
          client: inbound,
          queue: teams.bus.inboundQueue,
          handle,
          receivers: teams.bus.receiverCount,
          clock: context.clock,
          logger: context.logger,
          stats: {
            processed: (lag, ms, ok) => {
              context.metrics.processed(lag ?? null, ms, ok);
            },
            rearmed: () => {
              context.metrics.inboundRearmed?.();
            },
          },
        });
  const routes =
    gate === undefined
      ? []
      : gateRoutes({
          handle,
          links: context.store.links,
          members: context.store.members,
          notifySubs: context.store.notifySubs,
          sessions: context.store.sessions,
          exchange: context.exchange,
          subscriptions: context.gate.subscriptions,
          madeSessions: context.gate.madeSessions,
          logger: context.logger,
        });
  return { routes, source };
}

function opened(teams: TeamsSettings, botName: string, gate: GateEntry | undefined, deps: SurfaceDeps): OpenedSurface {
  // (the metrics exist once the worker connects, before the first message is handled: nothing is sent, so counted, sooner)
  let metrics: ConnectContext["metrics"] | undefined;
  const { outbound, inbound } = transport(teams, gate, deps, {
    undelivered: () => {
      metrics?.outboundUndelivered?.();
    },
  });
  const graph = graphOf(teams, outbound, deps);
  const { acks, surface } = surfaceOf(teams, outbound, gate, deps, graph);
  let probe: DeliveryProbe | undefined;
  return {
    surface,
    typedEvent: teamsTypedEvent(botName, deps.logger),
    connect: (context) => {
      metrics = context.metrics;
      probe = new DeliveryProbe({
        outbox: outbound.queue,
        // (no queue and no relay in direct mode: the probe covers the inbound hops; the gate answers none)
        inboundOnly: gate === undefined && outbound.queue === undefined,
        acks,
        clock: context.clock,
        logger: context.logger,
        stats: {
          probed: (feedbackMs, replyMs) => {
            context.metrics.probed?.(feedbackMs, replyMs);
          },
        },
      });
      return connect(teams, { botName, acks, inbound, gate, probe, graph }, context);
    },
    closes: [() => probe?.close(), () => outbound.close(), () => inbound?.close()],
  };
}

/**
 * The Teams surface: the release gate's test entry is read first (TEAMS_GATE_ENTRY), the secrets come from where
 * SECRETS_SOURCE says (the environment or Azure Key Vault), and the Teams settings are read after core's.
 */
export function teamsSurface(): SurfaceAdapter {
  return {
    name: "teams",
    prepare(env: WorkerEnv) {
      const gate = gateEntryFromEnv(env);
      return {
        loadSecrets: (_names, deps) => loadSecrets(env, deps),
        configure(settings): ConfiguredSurface {
          const teams = teamsSettingsFromEnv(env, { queues: gate === undefined });
          return {
            host: gate === undefined ? "0.0.0.0" : LOOPBACK,
            shape: teamsShape(teams),
            open: (deps) => opened(teams, settings.botName, gate, deps),
          };
        },
      };
    },
  };
}

export const buildWorker: BuildWorker = (env, plugins, options = {}) =>
  assembleWorker(teamsSurface(), env, plugins, options);
