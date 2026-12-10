// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import {
  BOT_NAME,
  ConfigError,
  DEFAULT_MAX_CONCURRENT_TASKS,
  DEFAULT_MESSAGE_LIMIT,
  DEFAULT_MESSAGE_WINDOW_SECONDS,
  DEFAULT_GROUP_CONTEXT,
  DECISION_SCENARIOS,
  decimalBigInt,
  LIMIT_ENV_PREFIX,
  parseLimits,
  type AssistantSettings,
  type DecisionScenario,
  type ExchangeSettings,
  type GithubReviewSettings,
  type GroupContextSettings,
  type SecretName,
  type Settings,
  type SecretsSourceName,
} from "@primusclaw/personal-agent";
import { DEFAULT_CLIENT_LABEL } from "../claw/client.js";
import { type Env, EnvReader, pyRepr, withoutTrailingSlash } from "./env.js";
import { SECRET_SETTING_NAMES, secretsSourceOf } from "./secrets.js";

/** The public client id of the GitHub CLI: an OAuth app most organizations already allow; its device flow needs no secret. */
export const GITHUB_CLI_CLIENT_ID = "178c6fc778ccc68e1d6a";
/** The default of ASSISTANT_REPLY_WINDOW_SECONDS. */
export const ASSISTANT_REPLY_WINDOW_SECONDS = 30 * 60;
/** The most messages PA_GROUP_CONTEXT_MESSAGES may keep per group chat. */
export const MAX_GROUP_CONTEXT_MESSAGES = 200;

/** What a setting reads its secrets from: the values a source loaded, and which source that was. */
interface Secrets {
  readonly values: ReadonlyMap<SecretName, string>;
  readonly source: SecretsSourceName;
}

/**
 * The worker's channel-neutral settings from the environment (the Python worker's `Settings.from_env`, without the
 * Teams fields). `secrets` are what the deployment's SecretSource loaded; a name it holds is taken from there and never
 * from the environment, and with SECRETS_SOURCE=keyvault a secret it does not hold stops the worker. Every malformed
 * value stops it too (ConfigError), with the message the Python worker gave.
 */
export function readSettings(env: Env, secrets: ReadonlyMap<SecretName, string> = new Map()): Settings {
  const read = new EnvReader(env);
  const store: Secrets = { values: secrets, source: secretsSourceOf(env) };
  const publicBaseUrl = withoutTrailingSlash(read.required("PUBLIC_BASE_URL"));
  const exchange = exchangeSettings(read, store, publicBaseUrl);
  const listenPort = read.int("PORT", "8080");
  const metricsPort = read.positiveInt("METRICS_PORT", 9090);
  if (metricsPort === listenPort) {
    throw new ConfigError(`METRICS_PORT must differ from PORT (${String(listenPort)})`);
  }
  return {
    dbPath: read.raw("PA_DB_PATH", "/data/state.db"),
    encryptionKeys: secret(read, store, "TEAMS_ENCRYPTION_KEYS")
      .split(",")
      .map((k) => k.trim())
      .filter((k) => k !== ""),
    clawApiUrl: withoutTrailingSlash(read.required("CLAW_API_URL")),
    safeApiUrl: withoutTrailingSlash(read.required("SAFE_API_URL")),
    publicBaseUrl,
    listenPort,
    metricsPort,
    botName: read.text("PERSONAL_AGENT_BOT_NAME") || BOT_NAME,
    claw: {
      pluginId: read.optionalInt("CLAW_PLUGIN_ID"),
      ruleToolId: read.optionalInt("CLAW_RULE_TOOL_ID"),
      clientLabel: read.text("CLAW_CLIENT_LABEL") || DEFAULT_CLIENT_LABEL,
    },
    exchange,
    models: {
      chat: read.text("PERSONAL_AGENT_MODEL"),
      fallback: read.text("PERSONAL_AGENT_FALLBACK_MODEL"),
      review: read.text("PERSONAL_AGENT_REVIEW_MODEL"),
    },
    githubReview: githubReviewSettings(read, publicBaseUrl),
    assistant: assistantSettings(read),
    clawEventsGone: read.isOn("PA_CLAW_EVENTS_GONE"),
    directChat: directChat(read),
    onBehalfUsers: new Set(read.list("PA_ON_BEHALF_USERS")),
    observeUsers: new Set(read.list("PA_OBSERVE_USERS", true)),
    groupContext: groupContextSettings(read),
    sensitiveLimits: limitsOf(read),
    linkLimits: {
      perUser: read.positiveInt("PA_LINK_MAX_FAILURES_PER_USER", 5),
      global: read.positiveInt("PA_LINK_MAX_FAILURES_GLOBAL", 100),
      windowSeconds: read.positiveInt("PA_LINK_ATTEMPT_WINDOW_SECONDS", 600),
    },
    userLimits: {
      messageLimit: read.positiveInt("PA_USER_MESSAGE_LIMIT", DEFAULT_MESSAGE_LIMIT),
      messageWindowSeconds: read.positiveInt("PA_USER_MESSAGE_WINDOW_SECONDS", DEFAULT_MESSAGE_WINDOW_SECONDS),
      maxConcurrentTasks: read.positiveInt("PA_USER_MAX_CONCURRENT_TASKS", DEFAULT_MAX_CONCURRENT_TASKS),
    },
    secretsSource: store.source,
  };
}

/** The recent messages of a group chat kept as background (0 messages: off). */
function groupContextSettings(read: EnvReader): GroupContextSettings {
  const messages = read.int("PA_GROUP_CONTEXT_MESSAGES", String(DEFAULT_GROUP_CONTEXT.messages));
  if (messages < 0 || messages > MAX_GROUP_CONTEXT_MESSAGES) {
    throw new ConfigError(
      `${read.source("PA_GROUP_CONTEXT_MESSAGES")} must be between 0 and ${String(MAX_GROUP_CONTEXT_MESSAGES)}, not ${String(messages)}`,
    );
  }
  return {
    messages,
    maxAgeSeconds: read.positiveInt("PA_GROUP_CONTEXT_HOURS", DEFAULT_GROUP_CONTEXT.maxAgeSeconds / 3600) * 3600,
    messageChars: read.positiveInt("PA_GROUP_CONTEXT_CHARS", DEFAULT_GROUP_CONTEXT.messageChars),
    granted: read.raw("PA_GROUP_CONTEXT_GRANTED") === "1",
  };
}

/** A secret: what the source loaded, else (SECRETS_SOURCE=env only) the environment's value. */
function secret(read: EnvReader, store: Secrets, name: SecretName): string {
  const loaded = store.values.get(name);
  if (loaded !== undefined) return loaded;
  if (store.source === "keyvault") {
    // never the environment's value: it may be the stale one the vault replaced
    throw new ConfigError(`SECRETS_SOURCE=keyvault but ${name} was not read from the vault`);
  }
  return read.required(SECRET_SETTING_NAMES[name]);
}

function exchangeSettings(read: EnvReader, store: Secrets, publicBaseUrl: string): ExchangeSettings {
  const enabled = read.isOn("PA_EXCHANGE_ENABLED");
  const forChat = read.isOn("PA_EXCHANGE_FOR_CHAT");
  if (read.isOn("PA_GITHUB_REVIEW_ENABLED") && !enabled) {
    throw new ConfigError(`${read.source("PA_GITHUB_REVIEW_ENABLED")} needs ${read.source("PA_EXCHANGE_ENABLED")}`);
  }
  if (forChat && !enabled) {
    throw new ConfigError(`${read.source("PA_EXCHANGE_FOR_CHAT")} needs ${read.source("PA_EXCHANGE_ENABLED")}`);
  }
  return {
    enabled,
    tokenUrl: enabled ? read.raw("PA_EXCHANGE_TOKEN_URL", `${publicBaseUrl}/oauth/token`) : "",
    clientId: enabled ? read.required("PA_EXCHANGE_CLIENT_ID") : "",
    clientSecret: enabled ? secret(read, store, "TEAMS_EXCHANGE_CLIENT_SECRET") : "",
    issuer: read.raw("PA_EXCHANGE_ISSUER", "teams.microsoft.com"),
    audience: read.raw("PA_EXCHANGE_AUDIENCE", "claw-api"),
    scope: read.raw("PA_EXCHANGE_SCOPE", "claw.api"),
    bindingRequestUrl: enabled
      ? read.raw("PA_EXCHANGE_BINDING_REQUEST_URL", `${publicBaseUrl}/oauth/binding-requests`)
      : "",
    forChat,
  };
}

/** The review for a colleague; the exchange's own check refuses it without the exchange. */
function githubReviewSettings(read: EnvReader, publicBaseUrl: string): GithubReviewSettings {
  const enabled = read.isOn("PA_GITHUB_REVIEW_ENABLED");
  const owners = read.list("PA_GITHUB_REVIEW_OWNERS");
  if (enabled && owners.length === 0) {
    throw new ConfigError(
      `${read.source("PA_GITHUB_REVIEW_ENABLED")} needs ${read.source("PA_GITHUB_REVIEW_OWNERS")} (the GitHub owners whose pull requests are taken)`,
    );
  }
  const intentModel = enabled ? read.text("PA_REVIEW_INTENT_MODEL") || read.text("PERSONAL_AGENT_MODEL") : "";
  return {
    enabled,
    owners,
    intentModel,
    decisionModel: intentModel ? read.text("PA_DECISION_MODEL") : "",
    decisionLive: decisionLive(read),
    credentialUrl: enabled
      ? withoutTrailingSlash(read.raw("PA_GITHUB_CREDENTIAL_URL", `${publicBaseUrl}/oauth/external-credentials`))
      : "",
    clientId: read.text("PA_GITHUB_CLIENT_ID", GITHUB_CLI_CLIENT_ID) || GITHUB_CLI_CLIENT_ID,
  };
}

/** PA_DECISION_LIVE: scenario names, each one the decision model can decide; a name it does not know stops the worker. */
function decisionLive(read: EnvReader): DecisionScenario[] {
  const names = read.list("PA_DECISION_LIVE", true);
  const known: readonly string[] = DECISION_SCENARIOS;
  const unknown = names.find((name) => !known.includes(name));
  if (unknown !== undefined) {
    throw new ConfigError(
      `${read.source("PA_DECISION_LIVE")} names ${pyRepr(unknown)}, which is none of ${DECISION_SCENARIOS.join(", ")}`,
    );
  }
  return DECISION_SCENARIOS.filter((scenario) => names.includes(scenario));
}

function assistantSettings(read: EnvReader): AssistantSettings {
  const window = read.text("ASSISTANT_REPLY_WINDOW_SECONDS");
  // Python's `raw.isdigit() and int(raw) > 0`: decimal digits of any script
  const seconds = window === "" ? undefined : decimalBigInt(window);
  if (window !== "" && (seconds === undefined || seconds <= 0n)) {
    throw new ConfigError(`ASSISTANT_REPLY_WINDOW_SECONDS must be a positive number of seconds, not ${pyRepr(window)}`);
  }
  const enabled = read.isOn("ASSISTANT_ENABLED");
  const users = new Set(read.list("ASSISTANT_USERS", true));
  const { everybody, understandingUsers } = understandingOf(read, users);
  if ((everybody || understandingUsers.size > 0) && !enabled) {
    throw new ConfigError(`${read.source("PA_ASSISTANT_UNDERSTANDING")} needs ASSISTANT_ENABLED`);
  }
  if (users.size > 0 && [...understandingUsers].some((u) => !users.has(u))) {
    throw new ConfigError(
      `${read.source("PA_ASSISTANT_UNDERSTANDING_USERS")} names people who are not in ASSISTANT_USERS`,
    );
  }
  return {
    enabled,
    users,
    replyWindowSeconds: seconds === undefined ? ASSISTANT_REPLY_WINDOW_SECONDS : Number(seconds),
    understandingAll: everybody,
    understandingUsers,
  };
}

/**
 * Whom the assistant reads first (PA_ASSISTANT_UNDERSTANDING): with the switch on, nobody named and the assistant on for everybody
 * (no ASSISTANT_USERS), or "*" in the list, everybody the assistant is on for (`everybody`: a flag, so no list of every id is
 * needed). Otherwise the people named, else ASSISTANT_USERS; nobody with the switch off.
 */
function understandingOf(
  read: EnvReader,
  users: ReadonlySet<string>,
): { readonly everybody: boolean; readonly understandingUsers: ReadonlySet<string> } {
  if (!read.switch("PA_ASSISTANT_UNDERSTANDING", false)) return { everybody: false, understandingUsers: new Set() };
  const listed = new Set(read.list("PA_ASSISTANT_UNDERSTANDING_USERS", true));
  if (listed.has("*") || (listed.size === 0 && users.size === 0))
    return { everybody: true, understandingUsers: new Set() };
  return { everybody: false, understandingUsers: listed.size > 0 ? listed : users };
}

function directChat(read: EnvReader): Settings["directChat"] {
  return {
    enabled: read.switch("PA_DIRECT_CHAT", false),
    users: new Set(read.list("PA_DIRECT_CHAT_USERS", true)),
  };
}

/** PA_LIMIT_<OPERATION> (or the older TEAMS_LIMIT_<OPERATION>); a malformed one stops the worker with the message the guardrails give. */
function limitsOf(read: EnvReader): Settings["sensitiveLimits"] {
  try {
    return parseLimits((name) => read.raw(name), {
      prefix: LIMIT_ENV_PREFIX,
      source: (name) => read.source(name),
    });
  } catch (err) {
    if (err instanceof ConfigError) throw err;
    throw new ConfigError(err instanceof Error ? err.message : String(err));
  }
}
