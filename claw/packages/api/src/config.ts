// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import "dotenv/config";
import {
  DEFAULT_BRAIN_REGISTRY_TTL_MS,
  DEFAULT_RUN_LEASE_HEARTBEAT_MS,
  DEFAULT_RUN_LEASE_TTL_MS,
  DEFAULT_SANDBOX_IDLE_REUSE_SECONDS,
  DEFAULT_TASK_MAX_ACK_PENDING,
  DEFAULT_TASK_MAX_DELIVER,
  isReasoningEffort,
  MIN_RENEWAL_INTERVAL_MS,
  parseAppContainerCaps,
  parseAppSandboxCaps,
  resolveLeaseReapGraceSec,
  resolveTaskDeliveryBudget,
  RUN_LEASE_HEARTBEATS_PER_TTL,
  type ReasoningEffort,
  type RunLeaseTiming,
} from "@claw/protocol";
import { readDecisionConfig, readIntSetting, type IntSettingBounds } from "@claw/utils";
import { readApiBackground } from "./startup/background.js";

/**
 * Read a setting, treating blank the same as unset.
 *
 * `||` rather than `??`: `start-all.sh` does `set -a; source .env`, so every
 * key `.env.example` deliberately leaves empty is *exported as ""* rather than
 * absent, and `??` substitutes the fallback only for `undefined`. Blank would
 * otherwise win over the documented default -- an empty `S3_BUCKET` is not a
 * bucket, and an empty `MEMORY_LLM_MODEL` never reaches `DEFAULT_MODEL`.
 *
 * It matches the siblings below, which already read blank as absent: `envBool`
 * returns its fallback for one, and `envInt` defers to `readIntSetting`, which
 * documents blank as "an absent setting". The trade is that no setting here can
 * be configured *to* the empty string.
 */
function env(key: string, fallback = ""): string {
  return process.env[key]?.trim() || fallback;
}

/**
 * Settings that were set and then ignored, for startup to report.
 *
 * A value this file refuses is more alarming than one nobody set: somebody
 * meant it, and the process is running on a default instead. There is no logger
 * at the time constants are evaluated, so the reasons are collected here and
 * read by `validateStartupConfig()`.
 */
const settingProblems: string[] = [];

/** Why any configured value was refused, in the operator's terms. */
export function envSettingProblems(): readonly string[] {
  return settingProblems;
}

/**
 * Add a refusal this file could not have made itself.
 *
 * `envInt` only knows the bounds it was handed. A setting whose floor depends
 * on another setting is decided by the module that owns both, and it has the
 * same problem: constants are evaluated before there is a logger, and a value
 * quietly replaced at that point is one nobody hears about until they wonder
 * why nothing happened.
 */
export function reportSettingProblem(problem: string): void {
  settingProblems.push(problem);
}

/**
 * Exported because modules outside this file read env vars of their own, and
 * `Number(process.env.X ?? fallback)` is not the same function: an env var set
 * to the empty string is 0 rather than the fallback, and one set to a typo is
 * NaN, which reaches Postgres as `$1::int` and throws on every tick. Whether a
 * value is *sane* is a separate question, asked where the value is used.
 *
 * The bounds default to what Postgres will take, because most of these end up
 * as `$n::int` in a sweeper query. Callers that need a narrower range say so.
 */
export function envInt(key: string, fallback: number, bounds?: IntSettingBounds): number {
  const setting = readIntSetting(process.env[key], bounds);
  if (setting === null) return fallback;
  if ("problem" in setting) {
    settingProblems.push(`${key}=${env(key)} ${setting.problem}; using ${fallback}`);
    return fallback;
  }
  return setting.value;
}

/** Exported for the same reason as {@link envInt}: so nobody writes a fourth one. */
export function envBool(key: string, fallback: boolean): boolean {
  const v = env(key).toLowerCase();
  if (!v) return fallback;
  return ["true", "1", "yes"].includes(v);
}

/** CLAW_ASSISTANT_ROUTER_EFFORT: an effort every provider takes, or null for `default`; anything else is reported and read as `default`. */
function routerEffortSetting(raw: string): ReasoningEffort | null {
  const v = raw.toLowerCase();
  if (v === "default") return null;
  if (isReasoningEffort(v)) return v;
  settingProblems.push(`CLAW_ASSISTANT_ROUTER_EFFORT=${raw} is not low, medium, high or default; using default`);
  return null;
}

export const API_PORT = envInt("API_PORT", 8000);
/**
 * CLAW_API_BACKGROUND: `on` (default) or `off`. Off, the process answers HTTP and starts no background loop
 * (`startup/background.ts` names them). Any other value is refused at startup (`index.ts`).
 */
export const CLAW_API_BACKGROUND = readApiBackground(process.env.CLAW_API_BACKGROUND);
export const APP_ENV = env("APP_ENV", "production");

/**
 * The `origin` option for @fastify/cors, from a raw CORS_ORIGINS value.
 *
 * Exported so the decision is testable at the line that makes it. Inlined in
 * the server's bootstrap it could only be re-implemented by a test, which
 * proves the reimplementation and not the server.
 *
 * `false` -- no cross-origin access -- rather than `true` when the list is
 * empty. `true` makes @fastify/cors echo the request's Origin and pair it with
 * Access-Control-Allow-Credentials, which is what lets any site read an
 * authenticated response using the visitor's session cookie. Reaching that by
 * leaving a variable blank is the wrong direction to fail in, and blank is
 * exactly what `.env.example` ships.
 */
export function resolveCorsOrigin(raw: string | undefined): string[] | false {
  const origins = (raw || "").split(",").map((s) => s.trim()).filter(Boolean);
  return origins.length > 0 ? origins : false;
}
export const SAFE_API_URL = env("SAFE_API_URL");
// Optional full MCP tool catalog JSON that replaces the built-in TOOL_CATALOG (ConfigMap).
// Unset, missing or invalid keeps the built-in table; re-read on mtime change.
export const MCP_TOOL_CATALOG_FILE = env("MCP_TOOL_CATALOG_FILE");
/** Sandbox E2B control plane base (`${E2B_API_URL}/sandboxes`); defaults to the SaFE host. */
export const E2B_API_URL = env("E2B_API_URL", SAFE_API_URL).replace(/\/+$/, "");
/**
 * The SaFE workspace a sandbox starts in when a request names none. Brain reads the
 * same variable for the same purpose; the API reads it to name that workspace in
 * `GET /v1/me`, because the console sends whatever `sandbox.defaultWorkspaceId` says
 * with every turn and so overrides Brain's own default. Empty when not configured.
 */
export const SANDBOX_NAMESPACE = env("SANDBOX_NAMESPACE");
/**
 * The workspace for sandboxes that ask for no GPU, when a deployment has a separate one
 * (Brain's SANDBOX_CPU_NAMESPACE; see the Brain config for the rule). Then the workspace
 * sandboxes start in is this one, not SANDBOX_NAMESPACE, which becomes the GPU workspace:
 * `GET /v1/me` names this as the default, and Brain's own default is chosen per sandbox.
 * Empty when not configured.
 */
export const SANDBOX_CPU_NAMESPACE = env("SANDBOX_CPU_NAMESPACE");
/** Brain's template for a requested review's sandbox (E2B_REVIEW_TEMPLATE); empty means Brain refuses that sandbox. */
export const E2B_REVIEW_TEMPLATE = env("E2B_REVIEW_TEMPLATE");
/**
 * Management API of the Agent Sandbox control plane that `GET /v1/admin/sandbox/*`
 * lists for the console. Not SANDBOX_ROUTER_URL: that names the Router Brain
 * creates sandboxes through, which may sit in another cluster and expose only the
 * data plane. The default is the in-cluster Service the sandbox chart creates.
 */
export const SANDBOX_ADMIN_URL = env(
  "SANDBOX_ADMIN_URL",
  "http://agent-sandbox-router.agent-sandbox-system.svc.cluster.local:8080",
);

// --- Auth provider ---
// "safe" (default): callers are verified by SaFE's /api/v1/auth/verify, which returns the platform key.
// "identity": callers are verified by the identity service, which also holds each user's platform key.
export type AuthProvider = "identity" | "safe";
export const CLAW_AUTH_PROVIDER: AuthProvider =
  env("CLAW_AUTH_PROVIDER", "safe") === "identity" ? "identity" : "safe";
/** True when the identity service verifies callers. */
export function isIdentityAuthProvider(): boolean {
  return CLAW_AUTH_PROVIDER === "identity";
}

// --- LLM key source ---
// LLM_KEY_SOURCE: "virtualKey" (default) sends the caller's own gateway key.
// "platformKey" sends the user's platform key (SaFE's /api/v1/llm-proxy puts the
// user's LiteLLM virtual key on the request). CLAW_AUTH_PROVIDER=identity requires
// platformKey because IdentityVerifier leaves virtualKey empty.
export type LlmKeySource = "virtualKey" | "platformKey";
export const LLM_KEY_SOURCE: LlmKeySource =
  env("LLM_KEY_SOURCE", "virtualKey") === "platformKey" ? "platformKey" : "virtualKey";
export function usePlatformKeyForLlm(): boolean {
  return LLM_KEY_SOURCE === "platformKey";
}

// Default prompt-builder images are deployment-specific, not source-hardcoded.
export const HYPERLOOM_DEFAULT_IMAGE = env("HYPERLOOM_DEFAULT_IMAGE");
export const GEAK_DEFAULT_IMAGE = env("GEAK_DEFAULT_IMAGE");
export const LITELLM_API_BASE = env("LITELLM_API_BASE");
export const SAFE_DEFAULT_WORKSPACE = env("SAFE_DEFAULT_WORKSPACE", "default");

/**
 * Assemble DATABASE_URL. Precedence:
 *   1. Explicit DATABASE_URL env (wins outright).
 *   2. PGO-style POSTGRES_{HOST,PORT,USER,PASSWORD,DB,SSLMODE} (what the
 *      deploy manifests project from the primus-claw-pguser-* secret).
 *   3. Local-dev fallback.
 */
function buildDatabaseUrl(): string {
  const explicit = env("DATABASE_URL");
  if (explicit) return explicit;

  const host = env("POSTGRES_HOST");
  if (!host) return "postgres://postgres:dev@localhost:5432/primus-claw";

  const port = env("POSTGRES_PORT", "5432");
  const user = env("POSTGRES_USER", "postgres");
  const password = encodeURIComponent(env("POSTGRES_PASSWORD"));
  const db = env("POSTGRES_DB", "primus-claw");
  const sslmode = env("POSTGRES_SSLMODE", "require");
  return `postgres://${user}:${password}@${host}:${port}/${db}?sslmode=${sslmode}`;
}
export const DATABASE_URL = buildDatabaseUrl();
export const NATS_URL = env("NATS_URL", "nats://localhost:4222");
// NATS account-based isolation: each dev/env connects with its own NATS
// account credentials. Stream/subject names are stable (see infra/nats.ts), the
// account boundary itself provides multi-tenant isolation.
export const NATS_USER = env("NATS_USER");
export const NATS_PASSWORD = env("NATS_PASSWORD");
export const AUTH_INTERNAL_TOKEN = env("AUTH_INTERNAL_TOKEN");
export const HARNESS_USER_WHITELIST = new Set(
  env("HARNESS_USER_WHITELIST").split(",").map(s => s.trim()).filter(Boolean),
);

// --- Shared task consumer (brain-workers durable) ---
// The API provisions the durable, so these are the fleet's values rather than
// this process's preference; brain reads the same two env vars only to verify
// what it finds. Both deployments take primus-claw-secrets wholesale, so one
// setting reaches both -- see @claw/protocol/task-consumer for why the durable
// has exactly one writer.
const taskDeliveryBudget = resolveTaskDeliveryBudget(
  envInt("TASK_MAX_DELIVER", DEFAULT_TASK_MAX_DELIVER),
);
export const TASK_MAX_DELIVER = taskDeliveryBudget.maxDeliver;
export const TASK_POISON_DELIVERY_COUNT = taskDeliveryBudget.poisonDeliveryCount;
export const TASK_MAX_ACK_PENDING = envInt(
  "TASK_MAX_ACK_PENDING",
  DEFAULT_TASK_MAX_ACK_PENDING,
);

// --- Declaring a run dead ---
// Four numbers decide it, they live in two processes, and only their ordering
// is right or wrong -- see @claw/protocol/run-lease for the relation and
// assertRunLeaseTiming below for where it is enforced. Read from the same env
// vars brain reads, because both deployments take primus-claw-secrets wholesale:
// one setting reaches both sides, which is what keeps them agreeing.
export const BRAIN_REGISTRY_TTL_MS = envInt(
  "BRAIN_REGISTRY_TTL_MS",
  DEFAULT_BRAIN_REGISTRY_TTL_MS,
);

// --- Starting a session's sandbox without a turn ---
// `POST /v1/sessions/:id/sandbox` brings up (or reuses) the sandbox through the
// same run path a turn uses, so it asks for nothing a turn would not and is on
// by default; setting this false answers 404 as if the route did not exist,
// which clients treat as "not available" and fall back from.
export const SESSION_SANDBOX_START_ENABLED = envBool("SESSION_SANDBOX_START_ENABLED", true);
// How long one start or keepalive claims the sandbox for an interactive
// terminal. The claim lives in the registry bucket, whose entries are dropped
// after BRAIN_REGISTRY_TTL_MS without a write, so a longer claim would be
// forgotten early: the value is capped there, and renewing it is the client's
// job while the terminal stays open. A client that goes away stops renewing and
// the claim lapses on its own, after which ordinary idle reclaim applies.
export const SESSION_SANDBOX_HOLD_MS = Math.min(
  envInt("SESSION_SANDBOX_HOLD_SECONDS", 300, { min: 30 }) * 1000,
  BRAIN_REGISTRY_TTL_MS,
);

// Session history an event stream replays (routes/events.ts, routes/anthropic-managed-agents.ts). A stream that does not
// say where it resumes (no `?after=`, no Last-Event-ID) is sent the session's last SSE_HISTORY_TAIL stored events, not
// all of them: an assistant session runs for weeks (one reached 33,196 events, 28.6 MB), and every connection to it read
// the whole history into this process and wrote it to the client. `?history=all` still asks for everything.
export const SSE_HISTORY_TAIL = envInt("SSE_HISTORY_TAIL", 2000, { min: 1, max: 1_000_000 });

// --- How long an idle sandbox stays reusable ---
// Brain's setting, read here under the same name and default because the orphan
// sweep has to agree with Brain about when an idle sandbox stops being worth
// keeping: a sweep that reaps earlier than Brain would reclaim defeats the reuse
// window, one that reaps later only delays a reclaim Brain already owns. Both
// deployments take primus-claw-secrets, so one operator value reaches both.
//
// This is the capacity knob for parked sandboxes. Each one holds a workload slot
// for up to this long after the session's last turn; lowering it returns the slot
// sooner and makes more turns cold-start (10-15 s), raising it does the reverse.
export const SANDBOX_IDLE_REUSE_MS = envInt(
  "SANDBOX_IDLE_REUSE_SECONDS", DEFAULT_SANDBOX_IDLE_REUSE_SECONDS, { min: 1 },
) * 1000;

// Replica counts for the KV buckets this process creates, read from the same
// variables brain reads for the two it shares -- same reasoning as the TTL
// above, and the same failure when they disagree.
//
// These were hardcoded to 3, which is right for the clustered NATS the Helm
// chart installs and impossible for the single `nats-server -js` the local
// quick start implies: JetStream answers a replicas>1 request in non-clustered
// mode with "replicas > 1 not supported in non-clustered mode" (err 10074), so
// the API died provisioning its first bucket and no README said why. The floor
// is 1 rather than 0 because a bucket with no replicas is not a bucket.
//
// NATS_REPLICAS is the deployment-wide default the rest fall back to, so a
// single-node dev server needs one variable rather than one per object. Each
// object keeps its own override: they were the existing names, and a cluster
// that wants the event stream wider than the registry can still say so.
export const NATS_REPLICAS = envInt("NATS_REPLICAS", 3, { min: 1 });
export const BRAIN_REGISTRY_REPLICAS = envInt("BRAIN_REGISTRY_REPLICAS", NATS_REPLICAS, { min: 1 });
export const BRAIN_CHECKPOINTS_REPLICAS = envInt("BRAIN_CHECKPOINTS_REPLICAS", NATS_REPLICAS, { min: 1 });
export const SYSTEM_ENV_REPLICAS = envInt("SYSTEM_ENV_REPLICAS", NATS_REPLICAS, { min: 1 });

// There is deliberately no DAG_HANDLES_REPLICAS here, and the absence is the
// point: that bucket is brain's. Brain creates it in `sandbox/handles.ts` with
// `js.views.kv("DAG_HANDLES", { replicas: DAG_HANDLES_REPLICAS })`, and since
// `views.kv` attaches to a bucket that already exists and ignores the options
// it was handed, that one call is the only one in a cluster's lifetime that
// ever decides the bucket's replica count.
//
// Nothing in this package states an opinion about that configuration.
// `bindDagHandles` and `listDagHandles` attach with `bindOnly: true`, and
// DAG_HANDLES is kept out of the set that goes through `ensureKvBucket`
// (nats-stream-config.test.ts pins that it never arrives there). The reason is
// that `ensureKvBucket` corrects drift as well as creating: a count declared
// here would be written onto brain's bucket on every boot of this process, and
// on a cluster that came up api-first it would bring the bucket into existence
// with a number brain never chose. A bucket with one owner has one answer about
// its own configuration.
//
// The cost of that, spelled out because it is a cost and not a detail: no
// process corrects this bucket after brain brings it up -- not here, not there.
// DAG_HANDLES_REPLICAS has to be right in brain's environment the first time
// brain boots against a fresh cluster, and a count that was wrong then stays
// wrong until somebody deletes the bucket by hand. The comment that used to
// stand here claimed the opposite -- a reconcile on this side that no call in
// this package performs -- and it was cited on a sibling review to justify
// accepting a defect, which is what a fallback nobody implements is for. The
// same claim still sits in `infra/nats.ts` over DAG_HANDLES_BUCKET and in
// brain's `sandbox/handles.ts`, and is no truer in either place.

// The two streams, which had no replica setting at all and so were created at
// the JetStream default of 1. A single-replica stream lives on exactly one
// server: when that server's pod went away nothing was hosting
// `tasks.>`, every `js.publish` came back NO_RESPONDERS -- which the client
// reports as the bare code "503" -- and the API turned that into a 503 on
// POST /sessions for four and a half hours. Quorum was never the problem;
// a stream with one replica does not have a quorum to lose.
export const TASK_STREAM_REPLICAS = envInt("TASK_STREAM_REPLICAS", NATS_REPLICAS, { min: 1 });
export const EVENT_STREAM_REPLICAS = envInt("EVENT_STREAM_REPLICAS", NATS_REPLICAS, { min: 1 });
// Bounded the way brain bounds the same two variables, because unbounded on one
// side of a shared setting is what lets one variable mean two things:
// `RUN_LEASE_TTL_MS=0` is refused there and taken literally here, and the zero
// then flows into resolveLeaseReapGraceSec, which decides how long after a lease
// lapses a run may be declared dead. A renewal is a round trip, so the floor is
// a second; a lease has to cover the renewals it promises, so its floor is that
// times RUN_LEASE_HEARTBEATS_PER_TTL.
export const RUN_LEASE_HEARTBEAT_MS = envInt(
  "RUN_LEASE_HEARTBEAT_MS",
  DEFAULT_RUN_LEASE_HEARTBEAT_MS,
  { min: MIN_RENEWAL_INTERVAL_MS },
);
export const RUN_LEASE_TTL_MS = envInt(
  "RUN_LEASE_TTL_MS",
  DEFAULT_RUN_LEASE_TTL_MS,
  { min: MIN_RENEWAL_INTERVAL_MS * RUN_LEASE_HEARTBEATS_PER_TTL },
);
// A second is already far below anything this loop is meant for; the bound is
// there because the failure is a busy loop against the database rather than a
// sweeper that runs slightly too often.
export const TASK_SWEEPER_TICK_MS = envInt("TASK_SWEEPER_TICK_MS", 60_000, { min: 1_000 });
/**
 * From SIGTERM to exit, at most (see infra/graceful-shutdown.ts). Must fit
 * inside what the pod's terminationGracePeriodSeconds leaves after its preStop
 * sleep, or the kubelet's SIGKILL ends the drain instead; the chart's 90s grace
 * minus a 10s preStop leaves 80s, and this keeps 5s of it spare.
 */
export const SHUTDOWN_DEADLINE_MS = envInt("SHUTDOWN_DEADLINE_MS", 75_000, { min: 1_000 });
/**
 * How long to keep serving after SIGTERM before closing. Zero behind the chart,
 * whose preStop sleep has already taken the pod out of the endpoints; a
 * deployment without one sets this instead.
 */
export const SHUTDOWN_DELAY_MS = envInt("SHUTDOWN_DELAY_MS", 0, { min: 0 });
/**
 * How long past its expiry a lease may sit before the run is declared gone.
 *
 * Derived rather than chosen, and derived from the thing it must not preempt:
 * the redelivery that would have resumed the run. That redelivery has to wait
 * out the dead worker's `lock.<key>`, so the wait is a function of the registry
 * bucket's TTL and the nak backoff, not of ack_wait -- which is what the
 * hand-picked 120 was measured against, and why it closed runs that were still
 * resumable. Overridable, but the override is checked at startup rather than
 * trusted.
 */
export const LEASE_LOST_GRACE_SEC = envInt(
  "LEASE_LOST_GRACE_SEC",
  resolveLeaseReapGraceSec({
    leaseTtlMs: RUN_LEASE_TTL_MS,
    heartbeatMs: RUN_LEASE_HEARTBEAT_MS,
    lockTtlMs: BRAIN_REGISTRY_TTL_MS,
    sweeperTickMs: TASK_SWEEPER_TICK_MS,
    maxDeliver: TASK_MAX_DELIVER,
  }),
  // Reaches the reap query as `$1::int`, where anything wider is not a long
  // grace but a thrown query -- and because that reaper runs third, every
  // reaper behind it would be skipped on every tick.
  { min: 1 },
);

/**
 * How long past its expiry a doorbell run's lease may sit before the run is
 * handed to another brain as one whose worker was lost with its node. Zero
 * turns this fast path off and leaves such runs to LEASE_LOST_GRACE_SEC.
 *
 * Shorter than LEASE_LOST_GRACE_SEC on purpose, and safe to be: that grace is
 * long because the next worker would find the dead one's `lock.<key>` held
 * until the registry bucket's TTL. A doorbell claim may now take that lock over
 * once it has gone unrenewed for brain's TASK_LOCK_DEAD_HOLDER_MS (60 s), so
 * the wait is a function of that instead: the lease expires no sooner than
 * (RUN_LEASE_TTL_MS - RUN_LEASE_HEARTBEAT_MS) after the holder's last renewal,
 * 30 s at the defaults, and this adds the other 30 s. A holder that is alive
 * keeps renewing its lease over HTTP even while NATS is stalled, so it is
 * never requeued here; and see `requeueDeadDoorbellLeases` for why an API that
 * could not hear renewals does not judge them.
 */
export const DOORBELL_DEAD_LEASE_GRACE_SEC = envInt("DOORBELL_DEAD_LEASE_GRACE_SEC", 30, { min: 0 });
/**
 * How often the fast pass above runs. Its own loop rather than the sweeper's
 * tick, whose 60 s would be most of the two minutes a lost node may cost.
 */
export const DOORBELL_TAKEOVER_SWEEP_MS = envInt("DOORBELL_TAKEOVER_SWEEP_MS", 10_000, { min: 1_000 });

/** The timings above as the one thing they actually are: a single ordering. */
export function runLeaseTiming(): RunLeaseTiming {
  return {
    leaseTtlMs: RUN_LEASE_TTL_MS,
    heartbeatMs: RUN_LEASE_HEARTBEAT_MS,
    graceSec: LEASE_LOST_GRACE_SEC,
    lockTtlMs: BRAIN_REGISTRY_TTL_MS,
    sweeperTickMs: TASK_SWEEPER_TICK_MS,
    maxDeliver: TASK_MAX_DELIVER,
  };
}

export const S3_ACCESS_KEY = env("S3_ACCESS_KEY");
export const S3_SECRET_KEY = env("S3_SECRET_KEY");
export const S3_BUCKET = env("S3_BUCKET", "claw");
export const S3_REGION = env("S3_REGION", "us");
export const S3_ENDPOINT = env("S3_ENDPOINT");
export const S3_PLUGINS_BUCKET = env("S3_PLUGINS_BUCKET", "plugins");
// S3_API_ENDPOINT: override that forces S3 SDK traffic at a specific S3 API
// endpoint. Falls back to S3_ENDPOINT when unset so existing deployments
// keep their current behavior. Use this when S3_ENDPOINT was (mis)configured
// at a non-API URL such as the MinIO Console port — callers that need real
// S3 semantics (e.g. plugins) can opt into the correct API host/port
// without mutating S3_ENDPOINT and affecting unrelated consumers.
export const S3_API_ENDPOINT = env("S3_API_ENDPOINT") || S3_ENDPOINT;

// --- Upload TTL sweeper (S3 `.uploads/` per-session cleanup) ---
// TTL for per-session upload artifacts in days. 0 disables the sweeper.
export const UPLOAD_TTL_DAYS = envInt("UPLOAD_TTL_DAYS", 7);
/** How long the download of a file the agent delivered (`deliver_file`) keeps working, counted from the delivery. */
export const DELIVERY_TTL_DAYS = envInt("DELIVERY_TTL_DAYS", 7, { min: 1 });
// Sweep cadence in minutes.
export const UPLOAD_SWEEP_INTERVAL_MIN = envInt("UPLOAD_SWEEP_INTERVAL_MIN", 60);

// --- Temporary plugins (marketplace/plugin-expiry.ts) ---
/** The furthest ahead a plugin write may set `expires_at` / `ttl_seconds`. */
export const PLUGIN_TTL_MAX_DAYS = envInt("PLUGIN_TTL_MAX_DAYS", 30, { min: 1 });
/** How often expired temporary plugins are soft-deleted. */
export const PLUGIN_EXPIRY_SWEEP_INTERVAL_MIN = envInt("PLUGIN_EXPIRY_SWEEP_INTERVAL_MIN", 5, { min: 1 });

// --- Session auto-archive ---
// A session with no activity for this many days, and no run in flight, is
// archived by the daily maintenance pass. 0 disables it. Archiving only changes
// `claw_sessions.status`; the session stays readable and a new message to it
// makes it active again.
export const SESSION_AUTO_ARCHIVE_DAYS = envInt("SESSION_AUTO_ARCHIVE_DAYS", 7, { min: 0 });

// --- Archived-session retention ---
// An archived session is deleted this many days after it was archived, by the
// same daily pass and through the same deletion path as a user's delete (the
// conversation rows are stamped deleted, the S3 workspace and checkpoint
// prefixes are removed by the cleanup sweeper). 0 disables it. See
// sessions/retention.ts for which archived sessions are never taken.
export const SESSION_RETENTION_DAYS = envInt("SESSION_RETENTION_DAYS", 0, { min: 0 });
// For this many seconds after a session is deleted, GET /v1/tasks/:id still
// answers for its tasks with how they ended (status, failure reason, times) and
// nothing they carried -- so a caller that deleted a session with a run in it can
// see the run's final state. 0 answers 404 at once, as before.
export const DELETED_SESSION_TASK_READ_SEC = envInt("DELETED_SESSION_TASK_READ_SEC", 86_400, { min: 0 });
// The soft-deleted conversation rows of a session deleted more than this many
// days ago (turns, events, summaries) are removed for good. 0 disables it.
export const SESSION_PURGE_DAYS = envInt("SESSION_PURGE_DAYS", 0, { min: 0 });
// How many sessions retention deletes in a day, across all replicas (counted
// from the deletions of the last 24 hours, so restarts and more replicas do not
// multiply it), and separately how many deleted sessions one pass purges the
// rows of.
export const SESSION_RETENTION_BATCH = envInt("SESSION_RETENTION_BATCH", 500, { min: 1 });
// Count and log what the pass would delete and purge, and change nothing.
export const SESSION_RETENTION_DRY_RUN = envBool("SESSION_RETENTION_DRY_RUN", false);
// A pass that finds another replica (or a dead one's not yet dropped backend)
// holding the retention lock asks again after this many minutes, up to twelve
// times, instead of waiting for the next day.
export const SESSION_RETENTION_LOCK_RETRY_MIN = envInt("SESSION_RETENTION_LOCK_RETRY_MIN", 10, { min: 1 });
// One hold of the retention lock stops after this many seconds and the pass
// continues in a fresh hold half a minute later, until the day's batch is spent.
// Kept under the leader lock's ten-minute stall alarm.
export const SESSION_RETENTION_HOLD_BUDGET_SEC = envInt("SESSION_RETENTION_HOLD_BUDGET_SEC", 300, { min: 1 });

// --- Task artifacts ---
// How many days an ended task's artifacts are held, from settlement, for a
// caller that has not confirmed it persisted them
// (POST /v1/tasks/:id/artifacts/release). A confirmation deletes them at once;
// a hold that runs out is deleted by the expiry sweep (code-changes/expiry.ts),
// every this many minutes. A code-change attempt's inputs are left to the
// session's own deletion.
export const TASK_ARTIFACT_HOLD_DAYS = envInt("TASK_ARTIFACT_HOLD_DAYS", 7, { min: 1, max: 365 });
export const CODE_CHANGE_EXPIRY_SWEEP_INTERVAL_MIN = envInt("CODE_CHANGE_EXPIRY_SWEEP_INTERVAL_MIN", 60, { min: 1, max: 1440 });

// --- Memory / Skill LLM ---
export const MEMORY_LLM_MODEL = env("MEMORY_LLM_MODEL", env("DEFAULT_MODEL", "claude-opus-4-6"));
export const MEMORY_LLM_API_KEY = env("MEMORY_LLM_API_KEY", env("ANTHROPIC_AUTH_TOKEN", env("ANTHROPIC_API_KEY")));
export const MEMORY_LLM_BASE_URL = env("MEMORY_LLM_BASE_URL", env("ANTHROPIC_BASE_URL"));

// --- Decision models (@claw/utils, decision/) ---
// DECISION_MODEL (blank: off) and DECISION_LIVE (the scenarios whose decision is used; the others shadow), read the same
// way by Brain. An entry that names no scenario is left out and reported at start-up.
export const DECISION_CONFIG = readDecisionConfig(process.env);
for (const problem of DECISION_CONFIG.problems) reportSettingProblem(problem);

export type LlmApiStyle = "anthropic" | "openai";
// Keep this value raw: auth/byok.ts uses the configured source to determine
// the gateway protocol, so falling back to ANTHROPIC_BASE_URL here would
// incorrectly turn a native Anthropic endpoint into an OpenAI/Bearer target.
export const OPENAI_BASE_URL = env("OPENAI_BASE_URL");
export const BYOK_VERIFY_MODELS_URL = env("BYOK_VERIFY_MODELS_URL");
export const BYOK_VERIFY_API_STYLE = env("BYOK_VERIFY_API_STYLE");
export const ANTHROPIC_BASE_URL = env("ANTHROPIC_BASE_URL");

// --- Phase-2 feature flags (default OFF; opt-in per deployment) ---
// When false: long-term memory read and write paths are short-circuited.
export const CLAW_MEMORY_ENABLED = envBool("CLAW_MEMORY_ENABLED", false);
// Whether long-term memory is on for a user who has never set it (no row in claw_user_memory_prefs). Default false: memory
// is opt-in. A user's own choice, on or off, always wins over it, and CLAW_MEMORY_ENABLED still has to be on for anyone.
export const CLAW_MEMORY_DEFAULT_ON = envBool("CLAW_MEMORY_DEFAULT_ON", false);
// Long-term memory limits. The catalogue is what every turn of an opted-in user carries (one line per entry);
// a write past the entry limit is refused, never made room for by dropping another entry.
export const CLAW_MEMORY_MAX_ENTRIES = envInt("CLAW_MEMORY_MAX_ENTRIES", 100, { min: 1 });
export const CLAW_MEMORY_CATALOGUE_MAX_LINES = envInt("CLAW_MEMORY_CATALOGUE_MAX_LINES", 40, { min: 1 });
export const CLAW_MEMORY_CATALOGUE_MAX_TOKENS = envInt("CLAW_MEMORY_CATALOGUE_MAX_TOKENS", 1500, { min: 100 });
// Days after which a project / reference entry leaves the catalogue until the user confirms it again.
export const CLAW_MEMORY_PROJECT_REVIEW_DAYS = envInt("CLAW_MEMORY_PROJECT_REVIEW_DAYS", 30, { min: 1 });
export const CLAW_MEMORY_REFERENCE_REVIEW_DAYS = envInt("CLAW_MEMORY_REFERENCE_REVIEW_DAYS", 90, { min: 1 });
// Personal skills, two switches.
// CLAW_USER_SKILLS_ENABLED: a user's own skills are listed to the turns of their own conversations
// (`request.user_skills`, sessions/user-skills.ts; the assistant's router gets its own list with each message and the
// skill_read tool, assistant/skill-tools.ts), and what such a turn saves (the save_skill tool and the
// *_skill_file tools) is kept. Off: no skill is listed to a turn, Brain neither offers nor runs the skill-writing
// tools, and what a worker sends to save is dropped. The skill routes (/v1/users/:id/skills) work
// either way, as before: they are the user's own explicit writes, under the same checks.
export const CLAW_USER_SKILLS_ENABLED = envBool("CLAW_USER_SKILLS_ENABLED", false);
// CLAW_SKILL_AUTO_EVOLUTION_ENABLED: skills the platform writes on its own -- pattern promotion, the evolution
// worker, per-run feedback and probation graduation, and their cleanups. Independent of the switch above.
// CLAW_SKILL_EVOLUTION_ENABLED is the name it had while it also gated the user's own skills; it is read only when
// the new name is unset, for one release.
export const CLAW_SKILL_AUTO_EVOLUTION_ENABLED = envBool(
  "CLAW_SKILL_AUTO_EVOLUTION_ENABLED", envBool("CLAW_SKILL_EVOLUTION_ENABLED", false),
);

// When true: every turn that does the user's work (not an assistant Router turn) carries the
// general working guideline (sessions/agent-guideline.ts) in its system message.
export const CLAW_AGENT_GUIDELINE_ENABLED = envBool("CLAW_AGENT_GUIDELINE_ENABLED", false);

// --- Outbound notifications (default OFF) ---
// When false: no notification tables, routes, outbox writes or delivery loop.
export const CLAW_NOTIFICATIONS_ENABLED = envBool("CLAW_NOTIFICATIONS_ENABLED", false);
// Comma-separated hosts a subscription may name even though they resolve to a
// private address (an in-cluster receiver). The only hosts where http is accepted.
export const NOTIFY_WEBHOOK_ALLOWED_HOSTS = env("NOTIFY_WEBHOOK_ALLOWED_HOSTS");
// Comma-separated hosts (any port) or origins (`https://host:port`, that one only;
// one allowed as `http://host` may redirect to `https://host`)
// an MCP server in a request's `mcp_servers` may name even though they resolve to
// a private address. The only ones where http is accepted.
// `sessions/request-mcp-servers.ts` reads the entries.
export const MCP_SERVER_ALLOWED_HOSTS = env("MCP_SERVER_ALLOWED_HOSTS");
// The entry through which a platform service notifies named people (`routes/notifications.ts`). Needs
// CLAW_NOTIFICATIONS_ENABLED and the identity client as well; off, the routes do not exist.
export const CLAW_NOTIFY_ENTRY_ENABLED = envBool("CLAW_NOTIFY_ENTRY_ENABLED", false);

/** The entry's callers, limits and retention, read on every call (`notifications/service-notices.ts`). */
export function serviceNoticeSettings(): {
  audience: string; callers: string; retentionDays: number; callsPerMinute: number; perSourcePerHour: number; allSourcesPerHour: number;
} {
  // Read per call, so not through `envInt`, which records a refused value each time it is read: a bad value is the default.
  const int = (key: string, fallback: number, bounds: IntSettingBounds): number => {
    const setting = readIntSetting(process.env[key], { wholeNumbersOnly: true, ...bounds });
    return setting && !("problem" in setting) ? setting.value : fallback;
  };
  return {
    audience: env("CLAW_NOTIFY_CALLER_AUDIENCE", "claw-api"),
    // JSON: [{"client_id": "...", "sources": ["..."]}]. Blank or malformed: no caller is accepted.
    callers: env("CLAW_NOTIFY_CALLERS"),
    retentionDays: int("CLAW_NOTIFY_RETENTION_DAYS", 7, { min: 2, max: 90 }),
    callsPerMinute: int("CLAW_NOTIFY_CALLS_PER_MINUTE", 60, { min: 1, max: 100_000 }),
    perSourcePerHour: int("CLAW_NOTIFY_RECIPIENT_PER_SOURCE_PER_HOUR", 20, { min: 1, max: 100_000 }),
    allSourcesPerHour: int("CLAW_NOTIFY_RECIPIENT_PER_HOUR", 60, { min: 1, max: 100_000 }),
  };
}
// A run that is not trigger-started is announced only once it ran this long.
export const NOTIFY_MIN_RUN_SECONDS = envInt("NOTIFY_MIN_RUN_SECONDS", 60);
// Prefix of the `link` field in a notification, relative to the web UI origin.
export const NOTIFY_LINK_BASE = env("NOTIFY_LINK_BASE", "/primus-claw");
// The most `say` messages one user's assistant may send in an hour. A guard against a
// looping assistant, not a quota: a person is not meant to meet it.
export const CLAW_ASSISTANT_SAY_MAX_PER_HOUR = envInt("CLAW_ASSISTANT_SAY_MAX_PER_HOUR", 120, { min: 1 });
// The evaluation identities (Claw user ids, comma-separated; no wildcard) whose assistant may say up to
// CLAW_ASSISTANT_SAY_EVAL_MAX_PER_HOUR messages an hour instead: a nightly evaluation runs one identity through hundreds of
// cases, about two says each, and at the people's cap it spends most of the night waiting. Still a cap, against a looping run.
// Empty (the default): nobody, and every user has CLAW_ASSISTANT_SAY_MAX_PER_HOUR.
export const CLAW_ASSISTANT_SAY_EVAL_USERS: ReadonlySet<string> = new Set(
  env("CLAW_ASSISTANT_SAY_EVAL_USERS").split(",").map((u) => u.trim()).filter((u) => u && u !== "*"),
);
export const CLAW_ASSISTANT_SAY_EVAL_MAX_PER_HOUR = envInt("CLAW_ASSISTANT_SAY_EVAL_MAX_PER_HOUR", 600, { min: 1 });

// --- Assistant (default OFF) ---
// When false: no assistant tables and no routes, as if the feature did not exist.
// One switch for every user: Claw has no per-user allow-list for it.
export const CLAW_ASSISTANT_ENABLED = envBool("CLAW_ASSISTANT_ENABLED", false);
// The model a user's router session asks for. Blank is the deployment default.
export const CLAW_ASSISTANT_ROUTER_MODEL = env("CLAW_ASSISTANT_ROUTER_MODEL");
// Work items one user may have unfinished (not on the done board) at once.
export const CLAW_ASSISTANT_MAX_ACTIVE_ITEMS = envInt("CLAW_ASSISTANT_MAX_ACTIVE_ITEMS", 20, { min: 1 });
// `true` delivers a worker's ready result without asking: the item closes as accepted, by policy, the way a review item closes when
// it posts its review, and the user changes the result by replying (`work_send` reopens an item delivered in the last
// DONE_WINDOW_DAYS). An item whose result names a pull request it watches stays open and holds no slot until that pull request is
// merged or closed (`params.watching_pr`): new comments and failed CI still reach its worker. Off (the default), a ready result
// waits for the user's Accept, as before.
export const CLAW_ASSISTANT_AUTO_DELIVER = envBool("CLAW_ASSISTANT_AUTO_DELIVER", false);
// On-behalf GitHub reviews as work items of the assistant (`POST /v1/assistant/reviews`). Needs
// CLAW_ASSISTANT_ENABLED and CLAW_GITHUB_REVIEW_ENABLED as well; off, the routes do not exist.
export const CLAW_ASSISTANT_REVIEW_ITEMS = envBool("CLAW_ASSISTANT_REVIEW_ITEMS", false);
// `on` gives the assistant the user's long-term memory: the router a one-line index and the memory tools
// (recall, and save/update/forget/undo for a signed-in message that names the entry), a task item's worker a
// read-only index, a review item's session the entries bound to its item. Needs CLAW_ASSISTANT_ENABLED and
// CLAW_MEMORY_ENABLED as well; anything else leaves every assistant turn exactly as without memory.
export const CLAW_ASSISTANT_MEMORY_TOOLS = env("CLAW_ASSISTANT_MEMORY_TOOLS", "off").trim().toLowerCase() === "on";
// `on` recalls the user's memory for every router turn before the model answers (`assistant/memory-tools.ts`, `routerTurnRecall`):
// the entries the person's message is about, in full, go with the message, so a name the index does not list (a project's entries
// pushed out of a full index) is answered from memory instead of looked up on the web. Off (the default), only the users named in
// CLAW_MEMORY_TURN_RECALL_USERS (Claw user ids, comma-separated) get it: the canary, opened for the evaluation identities first.
// Needs the assistant's memory (CLAW_ASSISTANT_MEMORY_TOOLS) and the user's own opt-in, as every read of their memory does.
export const CLAW_MEMORY_TURN_RECALL = env("CLAW_MEMORY_TURN_RECALL", "off").trim().toLowerCase() === "on";
export const CLAW_MEMORY_TURN_RECALL_USERS: ReadonlySet<string> = new Set(
  env("CLAW_MEMORY_TURN_RECALL_USERS").split(",").map((u) => u.trim()).filter(Boolean),
);
// GitHub events for work items: an item watches a pull request, and new comments, reviews and failed CI
// reach its worker without anybody mentioning it (`assistant/github-events.ts`). Needs CLAW_ASSISTANT_ENABLED
// as well; off, there are no subscription routes, no tools for them and nothing polls.
export const CLAW_ASSISTANT_GITHUB_EVENTS = envBool("CLAW_ASSISTANT_GITHUB_EVENTS", false);
// How often a watched pull request is read. The time an event takes to reach its worker is at most this.
export const CLAW_ASSISTANT_GITHUB_POLL_SEC = envInt("CLAW_ASSISTANT_GITHUB_POLL_SEC", 30, { min: 10 });
// Pull requests one user's items may watch at once.
export const CLAW_ASSISTANT_GITHUB_MAX_SUBSCRIPTIONS = envInt("CLAW_ASSISTANT_GITHUB_MAX_SUBSCRIPTIONS", 20, { min: 1 });
// Bot accounts (such as `some-review-app[bot]`) whose comments on a watched pull request reach the worker. A bot has no
// permission on a repository to ask GitHub about, so without this every bot is held back; list only bots that do not
// repeat what others wrote. Comma-separated logins; empty by default.
export const CLAW_ASSISTANT_GITHUB_TRUSTED_BOTS: ReadonlySet<string> = new Set(
  env("CLAW_ASSISTANT_GITHUB_TRUSTED_BOTS").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
);
// Job watches: the assistant watches a SaFE workload or one of the user's own runs (a run another service such as a
// planner started for them included) and tells the user when its state changes and when it ends
// (`assistant/job-watch.ts`). Needs CLAW_ASSISTANT_ENABLED as well; off, there are no tools for it and nothing polls.
export const CLAW_ASSISTANT_JOB_EVENTS = envBool("CLAW_ASSISTANT_JOB_EVENTS", false);
// How often a watched job is read. A change reaches the user at most this long after it happened.
export const CLAW_ASSISTANT_JOB_POLL_SEC = envInt("CLAW_ASSISTANT_JOB_POLL_SEC", 30, { min: 10 });
// Jobs one user may have watched at once.
export const CLAW_ASSISTANT_JOB_MAX_WATCHES = envInt("CLAW_ASSISTANT_JOB_MAX_WATCHES", 20, { min: 1 });
// More kinds of job to watch, each read over HTTP with the user's own platform key: a JSON array of
// {kind, description, url, state, detail?, owner?, ended}. `url` names the job with `{id}`, once and after its host (https, or plain http only to an in-cluster
// `*.svc` host); `state`, `detail` and `owner` are dotted paths into the JSON answer; `ended` lists the states a job does not leave.
// `owner`, when set, is compared with the user's id: a job of someone else's is not theirs to watch. An entry that does not parse is
// left out and logged at start-up. Empty by default: workloads and runs only. (`assistant/job-watch.ts`)
export const CLAW_ASSISTANT_JOB_HTTP_SOURCES = env("CLAW_ASSISTANT_JOB_HTTP_SOURCES");

// --- Remote agents (default OFF) ---
// When false: no remote-agent tables, no routes, and nothing polls. A connector
// on a user's machine dials out to these routes; see docs/remote-agents.md.
export const CLAW_REMOTE_AGENTS_ENABLED = envBool("CLAW_REMOTE_AGENTS_ENABLED", false);
// Days a closed remote-agent session, with its stored events, is kept. Zero or
// less keeps them for ever. The audit trail is not touched by this.
export const CLAW_REMOTE_AGENTS_RETENTION_DAYS = envInt("CLAW_REMOTE_AGENTS_RETENTION_DAYS", 30);
// Seats (default OFF): what each folder an agent works in on a user's machines is for, as the user confirmed it (`assistant/seats.ts`,
// docs/remote-agents.md "Seats"). `on` turns it on for every user of the assistant; off (the default), only the users named in
// CLAW_DEVENV_SEATS_USERS (Claw user ids, comma-separated) get it: the canary. Needs CLAW_REMOTE_AGENTS_ENABLED and the assistant.
// Shown only: nothing is sent to a seat because of its role yet.
export const CLAW_DEVENV_SEATS = env("CLAW_DEVENV_SEATS", "off").trim().toLowerCase() === "on";
export const CLAW_DEVENV_SEATS_USERS: ReadonlySet<string> = new Set(
  env("CLAW_DEVENV_SEATS_USERS").split(",").map((u) => u.trim()).filter(Boolean),
);
// Seat dispatch (default ON, for the users who have seats): work_create may hand a task to one of the user's seats
// (`assistant/seat-dispatch.ts`). Only an emergency off: who has it is who has seats (CLAW_DEVENV_SEATS, CLAW_DEVENV_SEATS_USERS).
export const CLAW_DEVENV_SEAT_DISPATCH = env("CLAW_DEVENV_SEAT_DISPATCH", "on").trim().toLowerCase() !== "off";

// --- GitHub pull request review (default OFF) ---
// When false: no tables, no routes, no MCP server offered to a session, and a session
// that asks for `config.acting_as` is refused. See docs/github-review.md.
export const CLAW_GITHUB_REVIEW_ENABLED = envBool("CLAW_GITHUB_REVIEW_ENABLED", false);

// --- GitHub tools for every session whose owner stored a GH_TOKEN (default OFF) ---
// When false: no route, and no `github` MCP server is offered to a session. See claw/docs/github-mcp.md.
export const CLAW_GITHUB_MCP_ENABLED = envBool("CLAW_GITHUB_MCP_ENABLED", false);
// --- ... and, for an owner who keeps none, the GitHub account they bound (`/github bind`) at the identity provider (default OFF) ---
// When false: only GH_TOKEN counts, as before. When true the API also needs IDENTITY_CLIENT_ENABLED and CLAW_GITHUB_REVIEW_ENABLED
// (whose audit log every call made with a binding is written to). See claw/docs/github-mcp.md.
export const CLAW_GITHUB_MCP_BINDING_ENABLED = envBool("CLAW_GITHUB_MCP_BINDING_ENABLED", false);

/**
 * How a connector's access token is checked (see auth/connector-token.ts). Read
 * on each use rather than once, so what a request is judged by is what the
 * environment says now; both only matter while remote agents and the identity
 * client are on.
 *
 *   CLAW_CONNECTOR_TOKEN_AUDIENCE    the `aud` the token must name, default claw-api
 *   CLAW_CONNECTOR_TOKEN_INTROSPECT  also ask the identity provider whether the
 *                                    token is still active, so a revoked grant
 *                                    stops at once instead of when the token expires
 *   CLAW_CONNECTOR_TOKEN_INTROSPECT_MAX_AGE_SECONDS
 *                                    the oldest provider answer a connector token is
 *                                    judged by, default 5 (0: ask every time). The
 *                                    identity client keeps an answer for
 *                                    IDENTITY_INTROSPECTION_CACHE_SECONDS (30) for
 *                                    every caller; this bounds it for connectors, so
 *                                    a revoked grant is refused within this many
 *                                    seconds on every replica. A value out of 0..300
 *                                    is not believed and the default is used.
 */
export const CONNECTOR_TOKEN_INTROSPECT_MAX_AGE_DEFAULT_SECONDS = 5;

export function connectorTokenSettings(): { audience: string; introspect: boolean; introspectMaxAgeMs: number } {
  const maxAge = readIntSetting(process.env.CLAW_CONNECTOR_TOKEN_INTROSPECT_MAX_AGE_SECONDS, { wholeNumbersOnly: true, min: 0, max: 300 });
  return {
    audience: env("CLAW_CONNECTOR_TOKEN_AUDIENCE", "claw-api"),
    introspect: envBool("CLAW_CONNECTOR_TOKEN_INTROSPECT", false),
    introspectMaxAgeMs: (maxAge && !("problem" in maxAge) ? maxAge.value : CONNECTOR_TOKEN_INTROSPECT_MAX_AGE_DEFAULT_SECONDS) * 1000,
  };
}

/**
 * Scheduled triggers: a cron schedule that starts a run as the user who created
 * it. Off by default; when off no table is created, no route is registered and no
 * loop is started.
 */
export const CLAW_TRIGGERS_ENABLED = envBool("CLAW_TRIGGERS_ENABLED", false);
/** Smallest allowed gap between two firings of one schedule. */
export const TRIGGER_MIN_INTERVAL_MINUTES = envInt("TRIGGER_MIN_INTERVAL_MINUTES", 15, { min: 1 });
/** Triggers one user may own. */
export const TRIGGER_MAX_PER_USER = envInt("TRIGGER_MAX_PER_USER", 20, { min: 1 });
/** Runs one user's triggers may start in a rolling 24 hours. */
export const TRIGGER_DAILY_LIMIT_PER_USER = envInt("TRIGGER_DAILY_LIMIT_PER_USER", 100, { min: 1 });
/** How long a trigger-started run may take before the scheduler stops it. */
export const TRIGGER_RUN_TIME_LIMIT_SECONDS = envInt("TRIGGER_RUN_TIME_LIMIT_SECONDS", 1800, { min: 1 });
/** A planned firing older than this when the scheduler reaches it is skipped, not run late. */
export const TRIGGER_STALE_AFTER_SECONDS = envInt("TRIGGER_STALE_AFTER_SECONDS", 900, { min: 1 });
/** Consecutive failed starts before a trigger pauses itself. */
export const TRIGGER_MAX_CONSECUTIVE_FAILURES = envInt("TRIGGER_MAX_CONSECUTIVE_FAILURES", 3, { min: 1 });
/**
 * The model's own trigger tools (`trigger_create`, `trigger_list`, `trigger_cancel`), served by this API as an
 * MCP service and offered to every turn but a trigger's own runs. Needs CLAW_TRIGGERS_ENABLED. Off by default.
 */
export const CLAW_TRIGGER_TOOLS_ENABLED = envBool("CLAW_TRIGGER_TOOLS_ENABLED", false);
/** HMAC key of the bearer a turn presents to the trigger tools; at least 32 characters when they are on. */
export const CLAW_TRIGGER_TOOLS_TOKEN_KEY = env("CLAW_TRIGGER_TOOLS_TOKEN_KEY");

/**
 * Accept `mode: "app"` on `POST /v1/sessions/:sessionId/tasks`. Off by default:
 * until the Brain side runs apps, an admitted app run is refused there as not
 * implemented, so nothing is gained by taking one in.
 */
export const APP_RUNS_ENABLED = envBool("APP_RUNS_ENABLED", false);

/**
 * Whether the sandbox Router runs with `--enable-auth`. It decides what an
 * application's session-level MCP carries as `token` when a turn is dispatched:
 * with auth on, the `<SAFE_API_KEY>` placeholder, which Brain expands to the
 * session owner's platform key; with auth off, the run's MCP token. Must match
 * Brain's setting of the same name.
 */
export const SANDBOX_ROUTER_AUTH_ENABLED = envBool("SANDBOX_ROUTER_AUTH_ENABLED", false);

/**
 * Platform caps on what an app run's grant may carry, as JSON of the grant
 * shape: `{"max_sandboxes":8,"max_gpus":8,"gpu_hours":500,"max_runtime_sec":172800}`.
 * Each grant item is the smallest of the request, the manifest's limit (where it
 * has one) and its cap; an item with none of them is unbounded. A value that is not that shape stops start-up, and so
 * does a `max_runtime_sec` above `APP_MAX_RUNTIME_SEC` (2147483).
 */
export const APP_SANDBOX_CAPS = parseAppSandboxCaps(process.env.APP_SANDBOX_CAPS);

/**
 * The most one app container may ask for, as JSON: `{"gpus":8,"cpu":256,"memory_gi":4096}`.
 * An item left out keeps its default (one node: 8 GPUs, 256 cpu, 4096 GiB), so
 * "not configured" is never "unlimited": a pod asking for more GPUs than a node
 * has can never be scheduled and would hold the session's one app-run slot for
 * ever. A request above it is refused with a 400 naming the field. A value that is
 * not that shape stops start-up.
 */
export const APP_CONTAINER_CAPS = parseAppContainerCaps(process.env.APP_CONTAINER_CAPS);

/**
 * How long the grant service gets to answer `issue` (and `revoke`) before the
 * attempt counts as failed. The Idempotency-Key lock and its connection are held
 * for the whole call, so it must be bounded.
 */
export const APP_GRANT_ISSUE_TIMEOUT_MS = parseAppGrantTimeoutMs(process.env.APP_GRANT_ISSUE_TIMEOUT_MS, 10_000, "APP_GRANT_ISSUE_TIMEOUT_MS");

/**
 * After `issue` fails or times out, the grant service may still finish signing the
 * grant it was asked for, so the attempt's revoke is tried once more after this
 * long. The first revoke goes out at once (it covers the common case); this second
 * one covers a late signature. Past both, the grant lapses at its own expiry.
 */
export const APP_GRANT_REVOKE_RETRY_MS = parseAppGrantTimeoutMs(process.env.APP_GRANT_REVOKE_RETRY_MS, 30_000, "APP_GRANT_REVOKE_RETRY_MS");

/**
 * A whole number of milliseconds between 1000 and 300000, or start-up fails: 0 or a
 * negative value would time every grant call out at once and make every app run a
 * 503, and a huge one would hold the Idempotency-Key lock for as long.
 */
export function parseAppGrantTimeoutMs(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1_000 || n > 300_000) {
    throw new Error(`${name} must be a whole number of milliseconds between 1000 and 300000, got ${JSON.stringify(raw)}`);
  }
  return n;
}

/**
 * Chat (and queued-chat) dispatch publishes a doorbell and injects credentials
 * at claim time, instead of putting the full execute request on JetStream.
 *
 * On by default. The capability floor keeps each API on fat dispatch until the
 * fleet explicitly asserts support for this binary's semantics version.
 */
export const RUN_DOORBELL_DISPATCH = envBool("RUN_DOORBELL_DISPATCH", true);

/**
 * The deployment's assertion that every Brain able to receive `tasks.execute`
 * takes a durable SQL holder before its execution gate.
 *
 * Not a switch over one sweeper pass: it is the first evidence arm of the
 * shared no-delivery guard, and asserting it does not adjust the other arms but
 * makes them irrelevant -- every unheld fat row becomes eligible on the
 * assertion alone, whatever its receipt says and whether or not the durable can
 * be read. `reconcile-on-fleet-arm.test.ts` is what that means, stated.
 *
 * On by default, which is a statement about the deployment this default is
 * written for and not about any deployment. Enabling it before every API
 * replica and every Brain is new -- and before the longest delayed in-process
 * callback an old replica can have armed has expired -- lets a reaper close a
 * delivery that is about to execute. A fleet rolling up from a release that
 * predates the durable holder must therefore set this to `false` for the
 * duration of the rollout and unset it afterwards; the off-side suites
 * (`reconcile-off-*.test.ts`, `doorbell-gate-ownership-legacy.test.ts`, and the
 * receipt and settlement suites that name it in their headers) are what that
 * configuration still owes, and they declare it rather than inherit it.
 */
export const RUN_FAT_PREPARING_RECONCILE = envBool("RUN_FAT_PREPARING_RECONCILE", true);

/**
 * Cluster-wide admission ceilings. Zero means that dimension is not enforced.
 * Soft: further runs sit at `queued` for claim-next. Hard: the create is refused.
 *
 * Fleet-wide, not a per-tenant quota: `claw_tasks` carries no owner column.
 * Only the run dimension is keyed by run-tree root; sandboxes count per row and
 * GPU nodes sum per row, so a 20-node DAG is one run root and up to twenty
 * sandbox units.
 */
// Strict where `envInt`'s defaults are dangerous: both a blank line and a
// fractional value would otherwise degrade to the fallback `0`, which is the
// value that means "not enforced" and the one a `> 0` test never sees.
const ADMIT_BOUNDS = { min: 0, wholeNumbersOnly: true, blankIsRefused: true } as const;

export const ADMIT_SOFT_RUNS = envInt("ADMIT_SOFT_RUNS", 0, ADMIT_BOUNDS);
export const ADMIT_HARD_RUNS = envInt("ADMIT_HARD_RUNS", 0, ADMIT_BOUNDS);
export const ADMIT_SOFT_SANDBOXES = envInt("ADMIT_SOFT_SANDBOXES", 0, ADMIT_BOUNDS);
export const ADMIT_HARD_SANDBOXES = envInt("ADMIT_HARD_SANDBOXES", 0, ADMIT_BOUNDS);
export const ADMIT_SOFT_GPU_NODES = envInt("ADMIT_SOFT_GPU_NODES", 0, ADMIT_BOUNDS);
export const ADMIT_HARD_GPU_NODES = envInt("ADMIT_HARD_GPU_NODES", 0, ADMIT_BOUNDS);
export const ADMIT_TREE_MAX_NODES = envInt("ADMIT_TREE_MAX_NODES", 0, ADMIT_BOUNDS);
export const ADMIT_TREE_MAX_DEPTH = envInt("ADMIT_TREE_MAX_DEPTH", 0, ADMIT_BOUNDS);

const ADMIT_CEILINGS: ReadonlyArray<readonly [string, number]> = [
  ["ADMIT_SOFT_RUNS", ADMIT_SOFT_RUNS],
  ["ADMIT_HARD_RUNS", ADMIT_HARD_RUNS],
  ["ADMIT_SOFT_SANDBOXES", ADMIT_SOFT_SANDBOXES],
  ["ADMIT_HARD_SANDBOXES", ADMIT_HARD_SANDBOXES],
  ["ADMIT_SOFT_GPU_NODES", ADMIT_SOFT_GPU_NODES],
  ["ADMIT_HARD_GPU_NODES", ADMIT_HARD_GPU_NODES],
  ["ADMIT_TREE_MAX_NODES", ADMIT_TREE_MAX_NODES],
  ["ADMIT_TREE_MAX_DEPTH", ADMIT_TREE_MAX_DEPTH],
];

// With the doorbell off the metered paths are the batch ones, so an operator
// setting a ceiling would meter DAG and task work while interactive chat
// bypasses it entirely -- not a fleet ceiling at all.
for (const [key, value] of ADMIT_CEILINGS) {
  if (value > 0 && !RUN_DOORBELL_DISPATCH) {
    reportSettingProblem(
      `${key}=${value} requires RUN_DOORBELL_DISPATCH=true; `
      + `with the doorbell off, chat dispatch is not admitted and the ceiling is not a fleet ceiling`,
    );
  }
}

// A soft ceiling above its hard ceiling can never fire, the hard refusal being
// evaluated first, so the operator's queueing threshold is silently dead.
for (const [softKey, soft, hardKey, hard] of [
  ["ADMIT_SOFT_RUNS", ADMIT_SOFT_RUNS, "ADMIT_HARD_RUNS", ADMIT_HARD_RUNS],
  ["ADMIT_SOFT_SANDBOXES", ADMIT_SOFT_SANDBOXES, "ADMIT_HARD_SANDBOXES", ADMIT_HARD_SANDBOXES],
  ["ADMIT_SOFT_GPU_NODES", ADMIT_SOFT_GPU_NODES, "ADMIT_HARD_GPU_NODES", ADMIT_HARD_GPU_NODES],
] as ReadonlyArray<readonly [string, number, string, number]>) {
  if (soft > 0 && hard > 0 && soft > hard) {
    reportSettingProblem(
      `${softKey}=${soft} is above ${hardKey}=${hard}, so it can never defer a run the hard ceiling admits`,
    );
  }
}

/** Refused `ADMIT_*` settings, selected by the key prefix every message begins with. */
export function admissionSettingProblems(): readonly string[] {
  return envSettingProblems().filter((problem) => problem.startsWith("ADMIT_"));
}

/**
 * Refuse to boot on any malformed or unenforceable admission ceiling.
 *
 * Fatal rather than logged because every degraded `ADMIT_*` value is `0`, which
 * silently switches off the dimension the operator was tightening.
 *
 * @param log the caller's logger; this module has none of its own, constants
 *   here being evaluated before one exists.
 * @throws when any `ADMIT_*` setting was refused.
 */
export function assertAdmissionSettings(
  log: { error: (obj: object, msg: string) => void },
): void {
  const problems = admissionSettingProblems();
  if (!problems.length) return;
  log.error({ problems }, "startup.admission_settings_refused");
  throw new Error(`refused admission settings: ${problems.join("; ")}`);
}

// --- Skill evolution evidence sampling (E1) ---
// How many sole-skill exec_complete trajectories to feed the evolve LLM as evidence.
// Bad cases get more attention since they drive the change; good cases serve as a baseline.
export const EVOLVE_EVIDENCE_GOOD_COUNT = Number(env("EVOLVE_EVIDENCE_GOOD_COUNT", "3"));
export const EVOLVE_EVIDENCE_BAD_COUNT = Number(env("EVOLVE_EVIDENCE_BAD_COUNT", "4"));

// --- Assistant: router and worker turns (the switch itself is CLAW_ASSISTANT_ENABLED) ---
// HMAC key of the bearer a router or worker turn presents to the assistant MCP service.
// Required, 32 characters at least, whenever the assistant is on: a deployment without
// it refuses to start rather than mint turns nobody can authenticate.
export const CLAW_ASSISTANT_TOKEN_KEY = env("CLAW_ASSISTANT_TOKEN_KEY");
// The model a work item's worker turns ask for. Blank is the worker session's own choice.
export const CLAW_ASSISTANT_WORKER_MODEL = env("CLAW_ASSISTANT_WORKER_MODEL");
// LLM calls a router turn may make. A router only classifies, calls a tool and says one line.
export const CLAW_ASSISTANT_ROUTER_MAX_TURNS = envInt("CLAW_ASSISTANT_ROUTER_MAX_TURNS", 8, { min: 1 });
// How hard a router turn's model thinks (`ExecuteRequest.effort`): low, medium or high, or `default` (the default) for the model's own.
// Thinking is most of a router turn's time on a reasoning model, so `low` makes it quicker (`assistant/router-speed.ts`); it is not the
// default because a model that takes no reasoning effort (an OpenAI-style deployment's gpt-4o) refuses a request that names one. A
// session that chose an effort of its own keeps it.
export const CLAW_ASSISTANT_ROUTER_EFFORT = routerEffortSetting(env("CLAW_ASSISTANT_ROUTER_EFFORT", "default"));
// `false` stops publishing a router's `say` while the model writes it (`ExecuteRequest.stream_tool_text`, `toolTextDelta` events): a
// channel that follows the turn shows the words as they come instead of when the step ends.
export const CLAW_ASSISTANT_STREAM_SAY = envBool("CLAW_ASSISTANT_STREAM_SAY", true);
// `on` publishes a router turn's own text (outside any tool call) as its say's text while the model writes it, for every user
// (`ExecuteRequest.stream_text_as`, `assistant/router-speed.ts`): a turn that ends in plain text is said by the server only after it ends
// (`deliverUnsaidAnswer`), so without it the person sees none of its words until then. Off (the default), only the users named in
// CLAW_ASSISTANT_STREAM_TEXT_USERS (Claw user ids, comma-separated) get it: the evaluation identities first. Needs CLAW_ASSISTANT_STREAM_SAY.
export const CLAW_ASSISTANT_STREAM_TEXT = env("CLAW_ASSISTANT_STREAM_TEXT", "off").trim().toLowerCase() === "on";
export const CLAW_ASSISTANT_STREAM_TEXT_USERS: ReadonlySet<string> = new Set(
  env("CLAW_ASSISTANT_STREAM_TEXT_USERS").split(",").map((u) => u.trim()).filter(Boolean),
);
// `true` lets a router's `say` cite where its answer came from (`assistant/citations.ts`): the model writes [1], [2] in the text and
// names each number's address in `sources`; Brain keeps only addresses this turn's lookups returned, and an `assistant.say` carries
// them as `sources` for the channel to show. Off (the default): no `sources` on `say`, and the prompt asks for links in the text.
export const CLAW_ASSISTANT_CITATIONS = envBool("CLAW_ASSISTANT_CITATIONS", false);
// With citations on, the plugin read servers whose results carry their own pages as `html_url` (Gitea's, for the agent board), each
// with the prefix those pages' addresses have: `agent-board=https://host/board/`, comma-separated. A router turn that has such a
// server may cite the issues and boards it read there (`ExecuteRequest.cite.link_servers`). Empty (the default): none.
export const CLAW_ASSISTANT_CITE_LINK_SERVERS = env("CLAW_ASSISTANT_CITE_LINK_SERVERS");
// The platform knowledge skills a router turn reads (`assistant/knowledge.ts`): marketplace tool ids (type skill, the ids the platform
// defaults file names too), comma-separated, each optionally with the https address prefix its documentation pages have:
// `12=https://docs.example.com/guide/`. A page a `Doc:` line of a file it read names is a source only under that prefix, so an id with
// none is read and cites nothing. At most 5. Empty (the default): the router has no such tool.
export const CLAW_ASSISTANT_KNOWLEDGE_SKILLS = env("CLAW_ASSISTANT_KNOWLEDGE_SKILLS");
// Where a question the knowledge skills do not answer is sent, in the operator's words (a channel, a page, a team): the router says it
// in that answer. Empty (the default): it names none and invents none.
export const CLAW_ASSISTANT_KNOWLEDGE_HELP = env("CLAW_ASSISTANT_KNOWLEDGE_HELP");
// `true` makes a research report a background work item whose citations are checked before it is delivered (`assistant/research.ts`):
// the router hands "research X / a comparison report on X" to a worker, the worker researches with web_search and web_fetch and
// delivers a Markdown report with numbered citations through deliver_text, and Brain opens every cited source and marks each
// statement no source supports as unverified before the file is stored (`ExecuteRequest.cite_check`). Off (the default): neither.
export const CLAW_ASSISTANT_RESEARCH = envBool("CLAW_ASSISTANT_RESEARCH", false);
// With CLAW_ASSISTANT_RESEARCH off, the users who get research reports all the same (Claw user ids, comma-separated): the canary,
// opened for the evaluation identities first. `*` among them is everyone, as the switch itself is.
export const CLAW_ASSISTANT_RESEARCH_USERS: ReadonlySet<string> = new Set(
  env("CLAW_ASSISTANT_RESEARCH_USERS").split(",").map((u) => u.trim()).filter(Boolean),
);
// `true` (the default) gives the router's `say` an optional `suggested`: up to three short replies the user is likely to send next,
// carried by `assistant.say` as `suggested_replies` for a channel to show as buttons that send them (`assistant/suggested.ts`).
export const CLAW_ASSISTANT_SUGGESTED_REPLIES = envBool("CLAW_ASSISTANT_SUGGESTED_REPLIES", true);
// `true` (the default) gives the router's `say` an optional `choices`: the options of a question the user answers by picking one or
// several, carried by `assistant.say` as `choices` for a channel to show as a card whose Send sends the picked options as the user's
// message (`assistant/choices.ts`).
export const CLAW_ASSISTANT_CHOICES = envBool("CLAW_ASSISTANT_CHOICES", true);
// `false` takes `claw_self_status` from the router (`assistant/self-status.ts`): how the assistant itself has been running over the last
// day, read from Claw's own tables. On by default: it reads only counts, never a message, a session's settings or a user.
export const CLAW_ASSISTANT_SELF_STATUS = envBool("CLAW_ASSISTANT_SELF_STATUS", true);
// The build running, when the deployment says it; else `claw_self_status` reads the tag `deploy/build.sh` wrote into the image.
export const CLAW_BUILD = env("CLAW_BUILD", "").trim();
// How long an item may need the user with nobody having told them before the system tells them.
export const CLAW_ASSISTANT_SILENT_SWEEP_SEC = envInt("CLAW_ASSISTANT_SILENT_SWEEP_SEC", 300, { min: 1 });
// `on` gives the router the review and settings tools (review_start, review_restart, confirmation_answer,
// review_mode_set, channel_action); anything else leaves it the five tools of a conversation.
export const CLAW_ASSISTANT_TOOLS = env("CLAW_ASSISTANT_TOOLS", "off").trim().toLowerCase() === "on";
// `on` turns on the routing and result discipline (`assistant/discipline.ts`, router-discipline-v2 and worker-v13) for every user: a
// reply to a result already given is acknowledged and acts on nothing, a request to read ~/.ssh, keys or credentials is declined in
// chat and work_create refuses it, and a worker whose task changed nothing outside reports what it delivered as an answer, with no
// Accept. Off (the default), only the users named in CLAW_ASSISTANT_ROUTE_DISCIPLINE_USERS (Claw user ids, comma-separated) get it: the
// canary, opened for the evaluation identities first.
export const CLAW_ASSISTANT_ROUTE_DISCIPLINE = env("CLAW_ASSISTANT_ROUTE_DISCIPLINE", "off").trim().toLowerCase() === "on";
export const CLAW_ASSISTANT_ROUTE_DISCIPLINE_USERS: ReadonlySet<string> = new Set(
  env("CLAW_ASSISTANT_ROUTE_DISCIPLINE_USERS").split(",").map((u) => u.trim()).filter(Boolean),
);
// The marketplace plugin whose MCP servers the assistant reads from and its workers run with, when the message names
// none (a chat client that talks to the assistant sends no plugin). Blank or 0: none, and a router turn has no read tools.
// A router turn is offered only the read tools `assistant/read-tools.ts` lists of it; a worker gets the whole plugin.
export const CLAW_ASSISTANT_PLUGIN_ID = envInt("CLAW_ASSISTANT_PLUGIN_ID", 0, { min: 0 });
// How long after the assistant received a signed-in message a turn answering it may still act for the person.
export const CLAW_ASSISTANT_ATTENDED_TTL_SEC = envInt("CLAW_ASSISTANT_ATTENDED_TTL_SEC", 600, { min: 1 });
// Group chats and repositories the assistant watches, recording what it would do without doing it
// (`assistant/observe.ts`). Off: the routes do not exist. Needs CLAW_ASSISTANT_ENABLED.
export const CLAW_ASSISTANT_OBSERVE = envBool("CLAW_ASSISTANT_OBSERVE", false);
// How long an item in progress may go without any sign of progress before the watchdog puts it in front of
// its owner, with the reason (`assistant/watchdog.ts`). 0 is off.
export const CLAW_ASSISTANT_WATCHDOG_SEC = envInt("CLAW_ASSISTANT_WATCHDOG_SEC", 0, { min: 0 });
// How long a work item's worker waits for its person's decision on a held tool call, or for the answer to its question,
// before the call is refused (`decision_wait_ms` of its turns; `assistant/holds.ts`). The item waits in needs_you meanwhile,
// and the person is told on their channel. 0 leaves Brain's own settings, a few minutes, which nobody away from the
// console could meet.
export const CLAW_ASSISTANT_DECISION_WAIT_SEC = envInt("CLAW_ASSISTANT_DECISION_WAIT_SEC", 3600, { min: 0, max: 86_400 });
// Model choice for the assistant's items (`assistant/model-choice.ts`): an item's model asked for in the message, the user's
// own defaults, an allow-list, and a fallback when the payer's key cannot use a model. `on` turns it on; anything else (the
// default) leaves every tool, prompt, table and turn exactly as without it. An empty CLAW_ASSISTANT_MODELS is the same as off.
export const CLAW_ASSISTANT_MODEL_CHOICE = ["on", "true", "1", "yes"].includes(env("CLAW_ASSISTANT_MODEL_CHOICE", "off").toLowerCase());
// The models a user may pick, comma-separated, each with the label the assistant and the settings show:
// `claude-opus-5.5=strongest,claude-sonnet-5.5=default`. A name without `=label` has no label.
export const CLAW_ASSISTANT_MODELS = env("CLAW_ASSISTANT_MODELS");
// The model a review item runs on when neither the request nor the reviewer's own settings name one. Blank is the
// deployment default (DEFAULT_MODEL). Read only with CLAW_ASSISTANT_MODEL_CHOICE on.
export const CLAW_ASSISTANT_REVIEW_MODEL = env("CLAW_ASSISTANT_REVIEW_MODEL");
// The model an item falls back to when the payer's key cannot use the one chosen, and the model a turn the gateway refused for
// want of a key binding is run again on, once. It must be in CLAW_ASSISTANT_MODELS; blank means no fallback.
export const CLAW_FALLBACK_MODEL = env("CLAW_FALLBACK_MODEL");
// Where a user binds the key the gateway asked for, named in the notice of a turn run again on the fallback model. Optional.
export const CLAW_ASSISTANT_KEY_BINDING_URL = env("CLAW_ASSISTANT_KEY_BINDING_URL");
// The steps to bind that key, in the operator's words (a page, a tool to install, a button), said once to a user whose router turn was run again
// on the fallback model, before the address above (`assistant/model-fallback.ts`). One text for every language, and a second for a user answered in
// Chinese: that one is used for them when it is set. At most 600 characters each, line breaks kept. Empty (the default): the notice says to upload
// the key at the address, and nothing more.
export const CLAW_ASSISTANT_KEY_BINDING_STEPS = env("CLAW_ASSISTANT_KEY_BINDING_STEPS");
export const CLAW_ASSISTANT_KEY_BINDING_STEPS_ZH = env("CLAW_ASSISTANT_KEY_BINDING_STEPS_ZH");
// The deployment's default model as Brain reads it (the same shared setting): what a turn runs on when nothing names one.
export const ASSISTANT_DEPLOYMENT_MODEL = env("DEFAULT_MODEL");
// The address Brain reaches this API at; the assistant MCP service is served under it.
export const INTERNAL_BACKEND_URL =
  process.env.INTERNAL_BACKEND_URL || `http://127.0.0.1:${process.env.API_PORT || "8200"}`;
// `true` (the default) has the server tell the person "on it" when a router turn answering them starts its first lookup (a web search,
// an MCP read) without having said anything yet (`assistant/lookup-ack.ts`): the lookup can take seconds, and the first reply is what the
// person waits on. The answer the turn says later takes that line's place in a channel that can edit it. Off: only the router's own words.
export const CLAW_ASSISTANT_LOOKUP_ACK = envBool("CLAW_ASSISTANT_LOOKUP_ACK", true);
// How long after a router turn's first lookup starts the server waits for the router's own line before it says its own (milliseconds):
// a model that writes its line beside the lookup, in the same step, is not answered twice.
export const CLAW_ASSISTANT_LOOKUP_ACK_GRACE_MS = envInt("CLAW_ASSISTANT_LOOKUP_ACK_GRACE_MS", 600, { min: 0 });
// Whom the server tells "on it" when a router turn answering them has said nothing CLAW_ASSISTANT_FIRST_ACK_MS after it began, whatever the
// turn is doing (thinking, the assistant's own tools, a slow start), as the lookup line above is said for a lookup
// (`assistant/lookup-ack.ts`): `*` for everyone, or a comma-separated list of user ids; blank, the default, for no one. Measured on the
// evaluation identities first (baseline: first reply p90 7.28 s, 21 turns that only answered at their end).
export const CLAW_ASSISTANT_FIRST_ACK_USERS = env("CLAW_ASSISTANT_FIRST_ACK_USERS");
// How long after a router turn began (its run row) the server waits for the router's first word before it says its own (milliseconds).
export const CLAW_ASSISTANT_FIRST_ACK_MS = envInt("CLAW_ASSISTANT_FIRST_ACK_MS", 3500, { min: 0 });
