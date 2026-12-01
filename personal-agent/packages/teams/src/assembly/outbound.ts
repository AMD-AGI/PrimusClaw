// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * How this worker reaches Teams, as its settings say, by one path and never two: by default the outbound queue alone, for a
 * relay to post; with OUTBOUND_MODE=direct the Bot Connector, with the bot's token from IMDS, by workload identity
 * federation or with an app registration's client secret, and no queue behind it (a send that is not confirmed as
 * delivered fails); in the release gate's test entry the gate's recording connector alone, with a made-up token and no
 * queue at all.
 */
import { readFileSync } from "node:fs";

import type { Clock, Logger } from "@primusclaw/personal-agent";
import { silentLogger, turn } from "@primusclaw/personal-agent";
import { StartupError } from "@primusclaw/personal-agent-runtime/worker";

import { FederatedCredential, readWorkerKey } from "../azure/workload-identity.js";
import type { TeamsSettings } from "../config/env.js";
import { DEFAULT_CONNECTOR_HOSTS, onlyConnector, type ServiceUrlPolicy } from "../connector/hosts.js";
import { ConnectorOutbox, type ConnectorStats } from "../connector/outbox.js";
import type { TokenSource } from "../connector/tokens/cached.js";
import { ClientSecretTokenProvider } from "../connector/tokens/client-secret.js";
import { FederatedTokenProvider } from "../connector/tokens/federated.js";
import { ImdsTokenProvider } from "../connector/tokens/imds.js";
import type { GateEntry } from "../gate/entry-env.js";
import { GateToken } from "../gate/gate-token.js";
import type { Outbox } from "../outbound/outbox.js";
import { azureBusClient, type BusClient, type BusConnection } from "../servicebus/client.js";
import { RECEIVE_DEADLINE_MS, SESSION_HOLD_MS, SETTLE_DEADLINE_MS } from "../servicebus/consumer.js";
import { ServiceBusOutbox } from "../servicebus/outbox.js";

/**
 * The work a handler does around the turn it follows (TURN_DEADLINE_SECONDS): the Claw calls before the turn is submitted
 * and the replies sent after it ends, with room to spare. Part of the lock renewal, so that work never outlives the lock.
 */
export const HANDLER_MARGIN_MS = 10 * 60_000;

/**
 * The longest a session's lock is renewed for, from its accept: past the consumer's hold of a session (SESSION_HOLD_MS),
 * the wait for one more message (RECEIVE_DEADLINE_MS), a handler that runs as long as the chat follows a turn
 * (TURN_DEADLINE_SECONDS) plus the work around it (HANDLER_MARGIN_MS), and the settlement after it (SETTLE_DEADLINE_MS),
 * so the lock never lapses while a message is in hand: a lapsed lock makes the broker hand the message to another
 * receiver, and the request runs twice. A closed session releases its lock at once, and a worker that dies loses it
 * after the queue's lock duration: this bound only caps the renewal of a live worker.
 */
export const LOCK_RENEWAL_MS =
  SESSION_HOLD_MS + RECEIVE_DEADLINE_MS + turn.TURN_DEADLINE_SECONDS * 1000 + HANDLER_MARGIN_MS + SETTLE_DEADLINE_MS;

export interface AssemblyDeps {
  readonly clock: Clock;
  readonly logger?: Logger;
  readonly fetch?: typeof fetch;
  /** Reads a key file (default: the file system). */
  readonly readFile?: (path: string) => Buffer;
}

export { StartupError };

/** The bot's token in direct mode (BOT_TOKEN_SOURCE). A federated key that cannot be read stops the worker here, at start. */
export function botTokenSource(settings: TeamsSettings, deps: AssemblyDeps): TokenSource {
  const { bot } = settings;
  const logger = deps.logger ?? silentLogger;
  const base = { clock: deps.clock, logger, ...(deps.fetch ? { fetch: deps.fetch } : {}) };
  if (bot.clientSecretIgnored) {
    logger.warn("BOT_CLIENT_SECRET is set but not used: BOT_TOKEN_SOURCE names another source", {
      tokenSource: bot.tokenSource,
    });
  }
  if (bot.tokenSource === "secret") {
    // (the settings checked all three: the provider cannot refuse them)
    const provider = new ClientSecretTokenProvider({
      ...base,
      clientId: bot.clientId,
      tenantId: bot.tenantId,
      clientSecret: bot.clientSecret,
    });
    logger.info("bot token source: secret", { clientId: bot.clientId, tenantId: bot.tenantId });
    return provider;
  }
  if (bot.tokenSource !== "federated") {
    logger.info("bot token source: imds", { clientId: bot.msiClientId });
    return new ImdsTokenProvider(bot.msiClientId, base);
  }
  let keyPem: Buffer;
  try {
    keyPem = (deps.readFile ?? readFileSync)(bot.assertionKeyFile);
  } catch (error) {
    const code = error instanceof Error && "code" in error ? String(error.code) : "error";
    throw new StartupError(`BOT_ASSERTION_KEY_FILE cannot be read (${code})`, { cause: error });
  }
  try {
    const provider = new FederatedTokenProvider({
      ...base,
      clientId: bot.msiClientId,
      tenantId: bot.tenantId,
      keyPem,
      issuer: bot.assertionIssuer,
      subject: bot.assertionSubject,
    });
    logger.info("bot token source: federated", { clientId: bot.msiClientId, tenantId: bot.tenantId });
    return provider;
  } catch (error) {
    throw new StartupError(`BOT_ASSERTION_KEY_FILE: ${error instanceof Error ? error.message : "unusable"}`, {
      cause: error,
    });
  }
}

/** The worker identity's credential (one for both queues and the vault), when the settings name the identity. */
export function workerCredential(settings: TeamsSettings, deps: AssemblyDeps): FederatedCredential | undefined {
  const identity = settings.workerIdentity;
  if (identity === undefined) return undefined;
  return new FederatedCredential(identity, readWorkerKey(identity, deps.readFile), {
    clock: deps.clock,
    ...(deps.logger ? { logger: deps.logger } : {}),
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
  });
}

/**
 * (inbound, outbound): the worker identity on the namespace when SERVICEBUS_NAMESPACE is set, else the connection strings.
 * Direct mode has no outbound queue: its outbound connection is none.
 */
export function busConnections(
  settings: TeamsSettings,
  credential: FederatedCredential | undefined,
): readonly [BusConnection, BusConnection | undefined] {
  const { bus } = settings;
  const direct = settings.outboundMode === "direct";
  if (!bus.namespace) return [bus.listenConnectionString, direct ? undefined : bus.sendConnectionString];
  if (credential === undefined) throw new StartupError("SERVICEBUS_NAMESPACE needs the worker identity");
  const identity: BusConnection = { namespace: bus.namespace, credential };
  return [identity, direct ? undefined : identity];
}

export interface Outbound {
  readonly outbox: Outbox;
  /** The bot's token, which also fetches a pasted image (direct mode and the gate only). */
  readonly tokens: TokenSource | undefined;
  /** Where the bot's token may go. */
  readonly policy: ServiceUrlPolicy;
  /** The outbound queue itself (OUTBOUND_MODE=servicebus only: the delivery probe's answer goes through the relay). */
  readonly queue?: Outbox;
  close(): Promise<void>;
}

/** The release gate's test entry: the recording connector and nothing else (Microsoft's hosts included). */
export function gateOutbound(gate: GateEntry, deps: AssemblyDeps, stats?: ConnectorStats): Outbound {
  const tokens = new GateToken(gate.runId);
  const policy = onlyConnector(gate.connectorUrl);
  (deps.logger ?? silentLogger).warn("release gate test entry: outbound to the recording connector only; no queue", {
    runId: gate.runId,
  });
  const outbox = new ConnectorOutbox({
    tokens,
    clock: deps.clock,
    policy,
    ...(stats ? { stats } : {}),
    ...(deps.logger ? { logger: deps.logger } : {}),
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
  });
  return { outbox, tokens, policy, close: () => outbox.close() };
}

/** The default (OUTBOUND_MODE=servicebus): every send goes to the outbound queue, which a relay posts to Teams. */
export function queueOutbound(settings: TeamsSettings, outbound: BusClient, deps: AssemblyDeps): Outbound {
  const queue = new ServiceBusOutbox(outbound, settings.bus.outboundQueue, deps.clock, deps.logger);
  return { outbox: queue, queue, tokens: undefined, policy: DEFAULT_CONNECTOR_HOSTS, close: () => queue.close() };
}

/** OUTBOUND_MODE=direct: the worker posts to the Bot Connector itself. There is no queue behind it, and nothing is handed to one. */
export function directOutbound(settings: TeamsSettings, deps: AssemblyDeps, stats?: ConnectorStats): Outbound {
  (deps.logger ?? silentLogger).info(
    "outbound mode: direct to the Bot Connector (no queue: a send that is not confirmed as delivered fails)",
  );
  const tokens = botTokenSource(settings, deps);
  const outbox = new ConnectorOutbox({
    tokens,
    clock: deps.clock,
    ...(stats ? { stats } : {}),
    ...(deps.logger ? { logger: deps.logger } : {}),
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
  });
  return { outbox, tokens, policy: DEFAULT_CONNECTOR_HOSTS, close: () => outbox.close() };
}

/** The SDK clients of the queues: the inbound one, and the outbound one when there is an outbound queue. */
export function busClients(
  connections: readonly [BusConnection, BusConnection | undefined],
  makeClient: (connection: BusConnection, lockRenewalMs: number) => BusClient = azureBusClient,
): readonly [BusClient, BusClient | undefined] {
  const [inbound, outbound] = connections;
  return [
    makeClient(inbound, LOCK_RENEWAL_MS),
    outbound === undefined ? undefined : makeClient(outbound, LOCK_RENEWAL_MS),
  ];
}
