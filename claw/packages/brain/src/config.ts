// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import "dotenv/config";
import {
  DEFAULT_BRAIN_REGISTRY_TTL_MS,
  DEFAULT_SANDBOX_IDLE_REUSE_SECONDS,
  DEFAULT_RUN_LEASE_HEARTBEAT_MS,
  DEFAULT_RUN_LEASE_TTL_MS,
  DEFAULT_TASK_MAX_ACK_PENDING,
  DEFAULT_TASK_MAX_DELIVER,
  MIN_RENEWAL_INTERVAL_MS,
  resolveTaskDeliveryBudget,
  RUN_LEASE_HEARTBEATS_PER_TTL,
  TASK_LOCK_NAK_BASE_MS,
  TASK_LOCK_NAK_CEILING_NS,
} from "@claw/protocol";
import { readIntSetting, isSensitiveKey, type IntSettingBounds } from "@claw/utils";

// Re-exported so the budget and the poison threshold derived from it stay
// reachable from one import, the way they were when this file owned both.
export { resolveTaskDeliveryBudget };

/**
 * Read a setting, treating blank the same as unset.
 *
 * `||` rather than `??`, because a key is far more often blank than absent:
 * `start-all.sh` does `set -a; source .env`, so every entry `.env.example`
 * deliberately leaves empty is *exported as ""*. Under `??` the fallback only
 * covers `undefined`, so those arrive as empty strings and the documented
 * defaults never apply -- a blank `BRAIN_CHECKPOINTS_BUCKET` opened a KV
 * handle on a bucket named "" and killed the process at startup, while
 * `.env.example` promised the default.
 *
 * It is also what the siblings below already do: `envBool` returns its
 * fallback on a blank value, and `envInt` goes through `readIntSetting`, which
 * calls blank "an absent setting". The cost is that no setting here can be
 * configured *to* the empty string; none wants to be, and the alternative is
 * the three helpers disagreeing about what an empty `.env` line means.
 */
function env(key: string, fallback = ""): string {
  return process.env[key]?.trim() || fallback;
}

/**
 * Settings that were set and then ignored, for startup to report.
 *
 * Same reasoning as the API's copy: a refused value means somebody configured
 * something and the process is running on a default instead, which is worth
 * more noise than a setting nobody touched. Constants are evaluated before
 * there is a logger, so the reasons wait here for `validateStartupConfig()`.
 */
const settingProblems: string[] = [];

/** Why any configured value was refused, in the operator's terms. */
export function envSettingProblems(): readonly string[] {
  return settingProblems;
}

/**
 * Was this specific setting given a value that had to be refused?
 *
 * Most refusals are worth logging and surviving: a bad CLAIM_NEXT_IDLE_MS
 * costs a poll interval. A few decide how data is written, and running on a
 * default nobody chose is not a survivable answer for those -- see
 * `validateStartupConfig()`.
 */
export function envSettingRefused(key: string): boolean {
  return settingProblems.some((p) => p.startsWith(`${key}=`));
}

function envInt(key: string, fallback: number, bounds?: IntSettingBounds): number {
  const setting = readIntSetting(process.env[key], bounds);
  if (setting === null) return fallback;
  if ("problem" in setting) {
    settingProblems.push(`${key}=${env(key)} ${setting.problem}; using ${fallback}`);
    return fallback;
  }
  return setting.value;
}
function envBool(key: string, fallback = false): boolean {
  const v = env(key).toLowerCase();
  if (!v) return fallback;
  return ["true", "1", "yes"].includes(v);
}

// --- Deploy mode ---
// "safe": existing SaFE deployment (safe-workload provider + SaFE auth).
// "kubernetes": standalone run (agent-sandbox provider + BYOK, ENABLE_AUTH off).
export type DeployMode = "safe" | "kubernetes";
export const CLAW_DEPLOY_MODE: DeployMode =
  env("CLAW_DEPLOY_MODE", "safe") === "kubernetes" ? "kubernetes" : "safe";
export function isKubernetesMode(): boolean {
  return CLAW_DEPLOY_MODE === "kubernetes";
}

// --- Hands MCP ---
export const HANDS_MCP_URL = env("HANDS_MCP_URL");
// Shared secret used only for internal auth paths.
export const AUTH_INTERNAL_TOKEN = env("AUTH_INTERNAL_TOKEN");

/**
 * Whether this pod executes doorbell runs at all -- on the wire and through
 * claim-next alike. Covering only the wire would not be a switch: claim-next
 * runs from INTERNAL_BACKEND_URL and would take the row seconds later.
 *
 * Defaults true because a kill-switch that defaults to killed disables the
 * feature it guards. The API's identically-named flag is a different question
 * -- whether to publish doorbells -- and the chart renders the two per
 * deployment rather than through the shared Secret.
 */
export const RUN_DOORBELL_DISPATCH = envBool("RUN_DOORBELL_DISPATCH", true);

/** In-cluster API base used for claim-next when this pod is idle. */
export const INTERNAL_BACKEND_URL = env("INTERNAL_BACKEND_URL");

/** How often an idle, admissible pod asks for the next queued run. */
export const CLAIM_NEXT_IDLE_MS = envInt("CLAIM_NEXT_IDLE_MS", 2_000, { min: 250 });

// --- LLM ---
export const ANTHROPIC_BASE_URL = env("ANTHROPIC_BASE_URL");
export const ANTHROPIC_API_KEY = env("ANTHROPIC_AUTH_TOKEN") || env("ANTHROPIC_API_KEY");
// NOTE: OPENAI_BASE_URL/OPENAI_API_KEY below exist primarily to be forwarded
// into the sandbox env (BYOK agent-sandbox path + SaFE apiKey passthrough,
// see index.ts) so user code/CLIs running inside Hands can authenticate
// against an OpenAI-compatible endpoint. OPENAI_BASE_URL's fallback to
// ANTHROPIC_BASE_URL is intentional for THAT purpose. LLM_API_STYLE below
// uses its explicit env value first and only inspects raw base URL settings
// when that override is absent.
export const OPENAI_BASE_URL = env("OPENAI_BASE_URL") || env("ANTHROPIC_BASE_URL");
export const OPENAI_API_KEY = env("OPENAI_API_KEY") || env("ANTHROPIC_AUTH_TOKEN");
export const DEFAULT_MODEL = env("DEFAULT_MODEL", "claude-sonnet-4-20250514");

// --- LLM API style (Brain's own inference calls; see packages/brain/src/llm/) ---
export type LlmApiStyle = "anthropic" | "openai";

/** Resolve the deployment-wide LLM wire protocol with an explicit override. */
function resolveLlmApiStyle(): LlmApiStyle {
  const configured = env("LLM_API_STYLE");
  if (configured === "anthropic" || configured === "openai") return configured;
  if (configured) {
    throw new Error("LLM_API_STYLE must be either \"anthropic\" or \"openai\"");
  }
  return ANTHROPIC_BASE_URL ? "anthropic" : (env("OPENAI_BASE_URL") ? "openai" : "anthropic");
}

export const LLM_API_STYLE: LlmApiStyle = resolveLlmApiStyle();

// --- LLM key source ---
// "virtualKey" (default) is the caller's own gateway key. "platformKey" is proxy
// mode: SaFE's /api/v1/llm-proxy puts the user's LiteLLM virtual key on the request.
// CLAW_AUTH_PROVIDER=identity requires platformKey (IdentityVerifier leaves virtualKey empty).
export type LlmKeySource = "virtualKey" | "platformKey";
export const LLM_KEY_SOURCE: LlmKeySource =
  env("LLM_KEY_SOURCE", "virtualKey") === "platformKey" ? "platformKey" : "virtualKey";
export function usePlatformKeyForLlm(): boolean {
  return LLM_KEY_SOURCE === "platformKey";
}

// Where a user binds the model access key the gateway refused: named in the message of a turn that failed on it
// (`llm/model-key-text.ts`). The API reads the same setting for the assistant's notices, so one value is set on both. Blank: the
// message says where in words only.
export const MODEL_KEY_BINDING_URL = env("CLAW_ASSISTANT_KEY_BINDING_URL");

// --- SaFE Platform ---
export const SAFE_API_URL = env("SAFE_API_URL");
export const TOOLS_API_URL = `${SAFE_API_URL}/claw-api/v1/tools`;

// --- Sandbox ---
/**
 * Optional agent-sandbox-router base (no path suffix). When set, SafeWorkloadProvider.exec
 * uses this + `/v1/namespaces/...`; when empty, uses `${SAFE_API_URL}/sandbox` + same path
 * (public ingress).
 *
 * Names the managing (global) Router, which serves every workspace and forwards a
 * sandbox in another cluster to that cluster's Router.
 *
 * May list several bases, comma-separated, all fronting the same Router (for example one
 * per gateway node of a remote cluster). Requests go to the one that last answered and move
 * to the next only when a connection could not be opened, so a request is never sent twice.
 * Read it through `sandboxRouterBases()` -- the raw string is not a URL once it holds a list.
 */
export const SANDBOX_ROUTER_URL = env("SANDBOX_ROUTER_URL", "");
/**
 * The workspace for a sandbox that asks for no GPU (`gpu` absent or 0), when a
 * deployment keeps CPU-only sandboxes apart from GPU ones. Empty by default: every
 * sandbox then goes where it always did (the request's `workspace_id`, else
 * SANDBOX_NAMESPACE). A sandbox that asks for a GPU never goes here: it goes to
 * SANDBOX_NAMESPACE, which is then the GPU workspace. A request that names a
 * workspace of its own is still honoured, except that it cannot send a GPU request
 * to this workspace. See sandbox/workspace-select.ts.
 */
export const SANDBOX_CPU_NAMESPACE = env("SANDBOX_CPU_NAMESPACE");
/**
 * Reach Hands through the Router's port proxy instead of the sandbox's cluster DNS name.
 *
 * Off by default because the DNS name is the shorter path wherever it resolves, which is
 * every deployment whose sandboxes run in its own cluster. Turn it on when they run in
 * another cluster, where that name does not resolve and the Router is the only way in.
 * Has no effect without SANDBOX_ROUTER_URL.
 *
 * Routed Hands requests carry the per-sandbox Hands token in X-Hands-Token. A Router
 * running with `--enable-auth` also needs a SaFE key it accepts: with
 * SANDBOX_ROUTER_AUTH_ENABLED on, `Authorization` carries the sandbox owner's platform
 * key (see `rememberRouterCredential` in sandbox/sandbox-router.ts); with it off, such a
 * Router refuses them with 401 and the Hands health check fails loudly.
 */
export const SANDBOX_HANDS_VIA_ROUTER = envBool("SANDBOX_HANDS_VIA_ROUTER", false);

/**
 * Whether Brain reaches Hands through the Router's port proxy: the same answer
 * as `handsViaRouter()` in sandbox/sandbox-router.ts, read here because limits
 * defined in this file depend on it and that module imports this one.
 */
export function handsBehindRouterProxy(): boolean {
  return SANDBOX_HANDS_VIA_ROUTER && /[^\s,]/.test(SANDBOX_ROUTER_URL);
}
/**
 * Whether the sandbox Router runs with `--enable-auth`. It decides what an
 * application's session-level MCP carries as `token`: with auth on, the
 * `<SAFE_API_KEY>` placeholder (the Router authenticates the session owner);
 * with auth off, the run's MCP token. With it on, routed Hands requests also
 * present the sandbox owner's platform key to the Router. Must match the API's
 * setting.
 */
export const SANDBOX_ROUTER_AUTH_ENABLED = envBool("SANDBOX_ROUTER_AUTH_ENABLED", false);
export const SANDBOX_NAMESPACE = env("SANDBOX_NAMESPACE", "default");
export const SANDBOX_CLUSTER_ID = env("SANDBOX_CLUSTER_ID");

// --- agent-sandbox provider (kubernetes mode) ---
// Router base URL of PrimusClaw/Sandbox, e.g.
// http://agent-sandbox-router.agent-sandbox-system.svc.cluster.local:8080
export const AGENT_SANDBOX_ROUTER_URL = env("AGENT_SANDBOX_ROUTER_URL", "");
export const AGENT_SANDBOX_NAMESPACE = env("AGENT_SANDBOX_NAMESPACE", "default");
export const AGENT_SANDBOX_TEMPLATE = env("AGENT_SANDBOX_TEMPLATE", "primus-claw-hands");
// Base CodeInterpreter template file (ConfigMap-mounted YAML). renderTemplate
// clones it and overrides only fromImage/resources/gpu/name. Empty or unreadable
// → falls back to a minimal inline skeleton.
export const AGENT_SANDBOX_TEMPLATE_FILE = env("AGENT_SANDBOX_TEMPLATE_FILE", "");
/**
 * Pre-warmed sandbox pods the platform keeps ready. Applied by renderTemplate to
 * every rendered template, whichever base it was cloned from — the value used to
 * be a literal inside the inline fallback skeleton only, so a deployment that
 * mounted its own base ConfigMap had no way to reach it at all.
 *
 * Safe to raise now. It was pinned at 0 because the per-request environment
 * travelled only in the pod spec, and a pooled pod's spec is fixed before
 * anyone knows whose request it will take: the platform's claim path adopts a
 * running pod and can patch only labels, annotations and lifecycle onto it, so
 * `user_env`, `session_env`, the system env and the LLM keys were dropped.
 * Nothing failed visibly -- Hands came up, and the user's commands simply ran
 * without the environment they had configured. Bootstrap now hands that
 * environment over itself, after the request is known, and verifies the Hands
 * it started actually consumed it (see sandbox/bootstrap.ts), so a pooled pod
 * ends up with the same environment a purpose-built one would have.
 *
 * Raising it is still a cost decision rather than a free win: pooled pods are
 * real pods, idle, and the pool is per rendered template -- so a deployment
 * with many distinct images or resource shapes keeps a pool for each.
 */
export const AGENT_SANDBOX_WARM_POOL_SIZE = Math.max(
  0,
  envInt("AGENT_SANDBOX_WARM_POOL_SIZE", 0),
);

const GO_DURATION_UNIT_NS: Record<string, bigint> = {
  ns: 1n,
  us: 1_000n, "µs": 1_000n, "μs": 1_000n,
  ms: 1_000_000n,
  s: 1_000_000_000n,
  m: 60_000_000_000n,
  h: 3_600_000_000_000n,
};
const INT64_MAX = (1n << 63n) - 1n;
// Go does this arithmetic in uint64, and every one of its overflow guards
// compares against 1<<63 rather than int64's maximum -- the headroom that lets
// `-9223372036854775808ns` parse. Ported as the same bound and not the tighter
// one, because the fraction accumulator's limit is not only a range check: it
// decides where `leadingFraction` stops scaling, and so which (value, scale)
// pair the fractional term is computed from. INT64_MAX there makes a fraction
// beginning 9223372036854775808 stop one digit earlier than Go stops, and the
// two terms are then equal only by a float64 coincidence. The final result is
// still held to INT64_MAX, at the end, exactly where Go holds it.
const UINT64_HALF = 1n << 63n;
const UINT64_MASK = (1n << 64n) - 1n;

const isDigit = (c: string): boolean => c >= "0" && c <= "9";

/**
 * A Go duration in whole nanoseconds, or null if `time.ParseDuration` would not
 * give a positive one.
 *
 * Ported from `time.ParseDuration` and its `leadingInt`/`leadingFraction`
 * helpers in the Go standard library (src/time/format.go):
 *   Copyright 2010 The Go Authors. All rights reserved.
 *   Use of this source code is governed by a BSD-3-Clause license,
 *   reproduced at LICENSES/BSD-3-Clause.txt.
 * The bounds, the overflow guards, the uint64 arithmetic and the order the
 * checks run in are that algorithm rather than an independent reading of it,
 * so the attribution covers the shape and not only the idea. `goDurationNs`
 * and `goDurationSeconds` are the derived part of this file; everything else
 * here is AMD-authored under the repository's MIT (see REUSE.toml).
 *
 * A port of Go's parser rather than a regex that resembles it, because both
 * directions of "close enough" are failures with no symptom. Too permissive and
 * the Workload Manager drops the value in silence while the operator reads it
 * back from the Deployment and believes it took. Too strict and a legal setting
 * is refused -- Go accepts `+1s`, `.5s`, `1.s`, and `us`/`µs`/`μs` alike, and a
 * hand-rolled check rejected all four.
 *
 * And it must not throw. It runs at module load, so an exception here is a Brain
 * that will not start over an environment variable: an earlier version reached
 * `BigInt(NaN)` on a fraction long enough to make `scale` infinite -- 309 digits
 * did it -- and a RangeError at import is a crash loop, not a config error.
 *
 * Faithful in the parts that decide the answer: `leadingFraction` stops
 * accumulating when it would overflow but stops scaling too, which is why Go
 * reads 309 nines as 1s rather than as anything smaller; the fractional term is
 * computed in float64 and truncated per segment, which is why `0.6ns` is zero
 * and `0.6ns0.6ns` is zero twice; every multiply is overflow-checked before it
 * happens; and the running total is a uint64 that wraps rather than a number
 * that grows. Every case in test/go-duration.test.ts is an answer captured from
 * `time.ParseDuration` itself.
 *
 * Zero and negative come back as null. Both parse in Go, and neither is a value
 * worth sending: the Workload Manager applies an override only when positive.
 */
export function goDurationNs(input: string): bigint | null {
  try {
    let s = input;
    if (s === "") return null;
    if (s[0] === "+" || s[0] === "-") {
      // Signed is legal; negative is not a lifetime, and "-0s" is still zero.
      if (s[0] === "-") return null;
      s = s.slice(1);
    }
    if (s === "" || s === "0") return null;

    let total = 0n;
    while (s !== "") {
      if (!(s[0] === "." || isDigit(s[0]))) return null;

      // leadingInt: bails at 1<<63, not at INT64_MAX.
      const beforeInt = s.length;
      let v = 0n;
      while (s !== "" && isDigit(s[0])) {
        if (v > UINT64_HALF / 10n) return null;
        v = v * 10n + BigInt(s.charCodeAt(0) - 48);
        if (v > UINT64_HALF) return null;
        s = s.slice(1);
      }
      const sawInt = beforeInt !== s.length;

      // leadingFraction: stops accumulating AND stops scaling on overflow, which
      // is the behaviour that keeps a very long fraction finite. The outer guard
      // is INT64_MAX/10 and the inner one is 1<<63 -- they are different bounds
      // in Go too, and the inner one is what decides the final digit.
      let frac = 0n;
      let scale = 1;
      let sawFrac = false;
      if (s !== "" && s[0] === ".") {
        s = s.slice(1);
        const beforeFrac = s.length;
        let overflowed = false;
        while (s !== "" && isDigit(s[0])) {
          const digit = BigInt(s.charCodeAt(0) - 48);
          s = s.slice(1);
          if (overflowed) continue;
          if (frac > INT64_MAX / 10n) { overflowed = true; continue; }
          const next = frac * 10n + digit;
          if (next > UINT64_HALF) { overflowed = true; continue; }
          frac = next;
          scale *= 10;
        }
        sawFrac = beforeFrac !== s.length;
      }
      if (!sawInt && !sawFrac) return null;

      // The unit is everything up to the next digit or dot.
      let i = 0;
      while (i < s.length && !(s[i] === "." || isDigit(s[i]))) i++;
      if (i === 0) return null;
      const unitNs = GO_DURATION_UNIT_NS[s.slice(0, i)];
      s = s.slice(i);
      if (unitNs === undefined) return null;

      if (v > UINT64_HALF / unitNs) return null;
      v *= unitNs;
      if (frac > 0n) {
        const term = Math.trunc(Number(frac) * (Number(unitNs) / scale));
        if (!Number.isFinite(term)) return null;
        v += BigInt(term);
        if (v > UINT64_HALF) return null;
      }

      // Go adds into a uint64 and only then asks whether it went too far, so a
      // sum that goes far enough wraps past the question: two terms of exactly
      // 1<<63 land on 0, not on an error, and `...ns...ns1ns` is 1ns to Go.
      // Rejecting it here would be the safer answer to a string nobody means,
      // but "safer than Go" is the drift this parser exists to not have -- the
      // Workload Manager is the one that decides, and it decides in uint64.
      total = (total + v) & UINT64_MASK;
      if (total > UINT64_HALF) return null;
    }
    // Go's own last word: everything above runs to 1<<63, and a positive result
    // is then held to what an int64 can carry. Without this the relaxed bounds
    // above would let 1<<63 itself through as a duration Go refuses.
    if (total > INT64_MAX) return null;
    return total > 0n ? total : null;
  } catch {
    // Belt and braces. Nothing above should throw, and a config value is not
    // worth a crash loop if something does.
    return null;
  }
}

/**
 * A Go duration in whole seconds, for a backend that counts in seconds.
 *
 * Truncated, with a floor of one second. Truncation is right above the floor --
 * 1.5s of lifetime is 1s, not 2 -- and the floor is there because truncating a
 * sub-second value to zero would be read by SaFE as "no timeout at all", the
 * exact opposite of the shortest possible one.
 */
export function goDurationSeconds(ns: bigint): number {
  return Math.max(1, Number(ns / 1_000_000_000n));
}

/**
 * Idle timeout recorded on sandboxes this Brain creates, as a Go duration.
 *
 * Recorded, and nothing more. It reaches the create so the Sandbox carries the
 * value an operator asked for, and lands on
 * `runtime.agent-sandbox.io/idle-timeout` -- an annotation whose only reader
 * was the control plane's sandbox idle GC, which no longer exists. The idle
 * deadline it used to set is now Brain's own: SANDBOX_IDLE_REUSE_SECONDS,
 * measured from the first confirmed-empty EnvD jobs roster rather than from an
 * activity stamp that traffic through the Router pushed back.
 *
 * Kept rather than deleted because the value is still worth carrying on the
 * object -- an operator asking "what lifetime was this built with" has
 * somewhere to read it -- and because removing a setting silently is the
 * failure this file reports elsewhere. Startup says it does nothing.
 *
 * AGENT_SANDBOX_MAX_SESSION_DURATION is the lifetime that is still enforced.
 */
function resolveAgentSandboxSessionTimeout(): string {
  const configured = env("AGENT_SANDBOX_SESSION_TIMEOUT");
  if (!configured) return "";
  if (goDurationNs(configured) === null) {
    settingProblems.push(
      `AGENT_SANDBOX_SESSION_TIMEOUT=${configured} is not a positive Go duration `
        + `(e.g. "90m", "2h30m"); leaving the template's own value`,
    );
    return "";
  }
  // Forwarded and inert. It still travels to the create so the value an
  // operator asked for is recorded on the Sandbox, but nothing acts on it in
  // either deploy mode: safe-workload never had an idle timeout to map it
  // onto, and the controller that read the annotation in kubernetes mode --
  // the sandbox idle GC -- is gone. Idle reclaim is Brain's now, on
  // SANDBOX_IDLE_REUSE_SECONDS, driven by EnvD's jobs roster rather than by an
  // activity stamp anything can refresh.
  //
  // Reported wherever it is set, rather than only where it never applied: a
  // lifetime that silently does nothing is found from a sandbox that outlived
  // what the operator thought they had configured.
  settingProblems.push(
    `AGENT_SANDBOX_SESSION_TIMEOUT=${configured} is recorded on the sandbox and `
      + "enforced by nothing: idle reclaim is Brain's, on "
      + "SANDBOX_IDLE_REUSE_SECONDS, read from EnvD's jobs roster. "
      + "AGENT_SANDBOX_MAX_SESSION_DURATION is the lifetime that still applies",
  );
  return configured;
}
export const AGENT_SANDBOX_SESSION_TIMEOUT = resolveAgentSandboxSessionTimeout();

/**
 * Absolute lifetime for sandboxes this Brain creates, as a Go duration.
 *
 * The other end of the same clamp as AGENT_SANDBOX_SESSION_TIMEOUT, and the one
 * nothing can talk its way out of: the idle timeout is a deadline the sandbox
 * pushes back every time something touches it, while this one is written onto
 * the CR as an absolute ShutdownTime and enforced by a controller that reads no
 * store and takes no heartbeat. Keeping a sandbox alive past it is not possible
 * from Brain's side at all -- not by pinging, not by holding work open.
 *
 * The platform puts no ceiling on it ("no hard cap -- longer values pass through
 * as-is") and takes it per template or per request, so the 24h every sandbox
 * gets here is not a platform limit. It is a literal in this file's inline
 * fallback skeleton, which is to say it was unreachable for a deployment that
 * mounted its own base ConfigMap and unreachable per request for anyone --
 * exactly the gap AGENT_SANDBOX_SESSION_TIMEOUT closed for the idle side, left
 * open on the line below it.
 *
 * Empty leaves whatever the base template says, so nothing changes until a
 * deployment opts in. Raise it only for work that genuinely runs that long: it
 * is a ceiling on leaked sandboxes too, and the thing that bounds what a lost
 * activity record can cost.
 */
function resolveAgentSandboxMaxSessionDuration(): string {
  const configured = env("AGENT_SANDBOX_MAX_SESSION_DURATION");
  if (!configured) return "";
  if (goDurationNs(configured) === null) {
    settingProblems.push(
      `AGENT_SANDBOX_MAX_SESSION_DURATION=${configured} is not a positive Go `
        + `duration (e.g. "48h", "36h30m"); leaving the template's own value`,
    );
    return "";
  }
  return configured;
}
export const AGENT_SANDBOX_MAX_SESSION_DURATION = resolveAgentSandboxMaxSessionDuration();

/**
 * The same ceiling in whole seconds, for the backend that wants it that way.
 *
 * safe-workload's `timeout` is seconds, and it answers the same question
 * `maxSessionDuration` does -- do not let this run forever -- so the value has
 * to reach both providers, and converting it here rather than in each one is
 * what keeps them from drifting into two nearly-identical parsers.
 *
 * Near-equivalent, not identical: `maxSessionDuration` becomes an absolute
 * ShutdownTime from creation, while SaFE counts `timeout` from
 * `Status.StartTime` and explicitly excludes queue time, so a workload that
 * waited an hour to be dispatched gets that hour on top. Close enough to carry
 * one setting; not close enough to describe as one guarantee.
 *
 * Null when unset or refused, which leaves each provider on its own default.
 */
export const AGENT_SANDBOX_MAX_SESSION_SECONDS: number | null = (() => {
  const ns = AGENT_SANDBOX_MAX_SESSION_DURATION
    ? goDurationNs(AGENT_SANDBOX_MAX_SESSION_DURATION)
    : null;
  return ns === null ? null : goDurationSeconds(ns);
})();

// A setting that quietly does nothing is worse than one that is refused, and
// this one does nothing on the default deployment mode: SaFE's Workload has no
// idle timeout to map it onto -- `timeout` runs whether or not anyone is using
// the sandbox, and `ttlSecondsAfterFinished` is cleanup after it ends. Said at
// startup so it is read once by the person who set it, rather than discovered
// from a sandbox that was reclaimed on a schedule they thought they had changed.
export const MULTI_NODE_DEFAULT_TIMEOUT_SECONDS = envInt(
  "MULTI_NODE_DEFAULT_TIMEOUT_SECONDS",
  24 * 60 * 60,
);
// Multi-node runs hand their cluster topology to the sandbox as a file named by
// TOPOLOGY_HANDOFF_FILE. While this is true the same facts are also set as the
// older HYPERLOOM_MN_EXT_* / INFERENCE_OPTIMIZER_MN_BACKEND /
// INFERENCE_OPTIMIZER_NODES variables, so a reader that has not moved to the
// file keeps working. Default true for this release. DO NOT set it to false
// until every reader has migrated to the file: with it off, SAFE_API_URL is
// already removed and the HYPERLOOM_MN_EXT_* variables are not set, so a reader
// that does not yet read the file (the released one does not) loses multi-node.
// Remove the flag together with the legacy variables once readers have moved.
export const LEGACY_TOPOLOGY_ENV = envBool("LEGACY_TOPOLOGY_ENV", true);
export const SANDBOX_DEFAULT_TIMEOUT_SECONDS = envInt(
  "SANDBOX_DEFAULT_TIMEOUT_SECONDS",
  24 * 60 * 60,
);
// SaFE workload queue priority (higher = scheduled first). The neutral public
// default avoids claiming a platform's highest rank; deployments may opt in.
export const SANDBOX_WORKLOAD_PRIORITY = envInt("SANDBOX_WORKLOAD_PRIORITY", 0);
export const CLAW_DEPLOY_ROOT = env("CLAW_DEPLOY_ROOT", "");
// POD_NAMESPACE is injected by the K8s downward API (brain-deployment.yaml).
// Used to namespace shared-storage assets so dev/prod can share the same
// CLAW_DEPLOY_ROOT root mount without overwriting each other's hands-binary.
// Resolves to "${CLAW_DEPLOY_ROOT}/<NAMESPACE>/hands-binary" in cluster, and
// "${CLAW_DEPLOY_ROOT}/hands-binary" when POD_NAMESPACE is empty (local dev).
export const POD_NAMESPACE = env("POD_NAMESPACE", "");
export const LOCAL_MODE_HANDS_BINARY = CLAW_DEPLOY_ROOT
  ? POD_NAMESPACE
    ? `${CLAW_DEPLOY_ROOT}/${POD_NAMESPACE}/hands-binary`
    : `${CLAW_DEPLOY_ROOT}/hands-binary`
  : "";

// --- Brain-bundled asset fallback (when CLAW_DEPLOY_ROOT is unavailable) ---
// Sandbox bootstrap downloads hands-binary from this URL when shared storage
// is unavailable. Defaults to the in-cluster brain ClusterIP service so the
// request load-balances across all brain pods (rolling-update safe; no pod-IP
// staleness). Override BRAIN_HTTP_URL for non-K8s setups (e.g. local dev).
export const BRAIN_HTTP_URL = env(
  "BRAIN_HTTP_URL",
  POD_NAMESPACE
    ? `http://primus-claw-brain.${POD_NAMESPACE}.svc.cluster.local:${envInt("EXECUTOR_PORT", 8100)}`
    : "",
);
export const BRAIN_BUNDLED_HANDS_BINARY = env("BRAIN_BUNDLED_HANDS_BINARY", "/app/hands-binary");

// --- Session workspace root ---
// Engines build per-session paths under this root (e.g.
// `${BRAIN_SESSION_ROOT}/users/<uid>/sessions/<sid>`). Defaults to
// "/workspace", matching the SaFE sandbox layout where that path is the
// only writable mount. For local dev (where Brain runs on the host and
// /workspace is not writable), point at a local path, e.g.
// BRAIN_SESSION_ROOT=/tmp/claw-workspace/brain.
export const BRAIN_SESSION_ROOT = env("BRAIN_SESSION_ROOT", "/workspace");

// --- S3 ---
export const S3_ACCESS_KEY = env("S3_ACCESS_KEY");
export const S3_SECRET_KEY = env("S3_SECRET_KEY");
export const S3_BUCKET = env("S3_BUCKET", "claw");
export const S3_PLUGINS_BUCKET = env("S3_PLUGINS_BUCKET", "plugins");
export const S3_REGION = env("S3_REGION", "us");
export const S3_ENDPOINT = env("S3_ENDPOINT");
// S3_API_ENDPOINT: override that forces S3 SDK traffic at a specific S3 API
// endpoint. Falls back to S3_ENDPOINT when unset. Mirrors the api-side
// config so brain's plugin download path can opt into the correct API
// host/port when S3_ENDPOINT was (mis)configured at a non-API URL (e.g.
// the MinIO Console port) without mutating S3_ENDPOINT.
export const S3_API_ENDPOINT = env("S3_API_ENDPOINT") || S3_ENDPOINT;
// S3_SANDBOX_ENDPOINT: the S3 API endpoint as a sandbox reaches it. Workspace
// sync hands the sandbox presigned URLs, and a presigned URL names its host:
// when sandboxes run somewhere the in-cluster API endpoint does not resolve
// (another cluster), every upload and restore fails with "Unable to connect".
// Only the presigned URLs use it; Brain's own S3 calls keep S3_API_ENDPOINT.
// Falls back to S3_API_ENDPOINT.
export const S3_SANDBOX_ENDPOINT = env("S3_SANDBOX_ENDPOINT") || S3_API_ENDPOINT;
export const S3_FORCE_PATH_STYLE = envBool("S3_FORCE_PATH_STYLE", true);
/**
 * Ceiling on deletions per prune round -- see prunePlan for why a large stale
 * set is trimmed rather than refused. A value below one is refused and reported
 * at startup, and the default is used instead, so that neither a mistyped value
 * nor a deliberate zero resolves to a ceiling that prunes nothing for ever. A
 * zero reads as "switch the prune off", which is not what a ceiling is -- and
 * the sync cannot tell that from a prune with nothing to do, so what it produces
 * is objects accumulating in silence.
 */
export const S3_PRUNE_MAX_OBJECTS = envInt("S3_PRUNE_MAX_OBJECTS", 5000, { min: 1 });

// --- NATS ---
export const NATS_URL = env("NATS_URL", "nats://localhost:4222");
// NATS account-based isolation: each dev/env connects with its own NATS
// account credentials; stream/subject names are stable.
export const NATS_USER = env("NATS_USER");
export const NATS_PASSWORD = env("NATS_PASSWORD");

// --- Task consumer redelivery budget ---
// Resolved from @claw/protocol, which the API resolves from too. These are the
// values brain *expects* the shared durable to carry, not values brain writes:
// it verifies the durable against them on start and refuses to run below them.
// See task-consumer.ts for why one writer and N verifiers, and why the
// resolution cannot be mirrored per package.
const taskDeliveryBudget = resolveTaskDeliveryBudget(
  envInt("TASK_MAX_DELIVER", DEFAULT_TASK_MAX_DELIVER),
);
export const TASK_MAX_DELIVER = taskDeliveryBudget.maxDeliver;
export const TASK_POISON_DELIVERY_COUNT = taskDeliveryBudget.poisonDeliveryCount;

/**
 * Ceiling on messages delivered but not yet acked, for the whole `brain-workers`
 * durable rather than per pod.
 *
 * This bounds how many deliveries are outstanding, not how many tasks run.
 * Execution is capped per pod by tasks/execution-gate.ts, which holds the
 * delivery loop at MAX_CONCURRENT; this value has to leave room above that cap,
 * because `consume({ max_messages })` is a prefetch window that refills when a
 * message *arrives* rather than when one finishes, so a pod can hold delivered
 * messages it is not yet running.
 *
 * It has to cover two sets at once, and the old MAX_CONCURRENT * 3 left no
 * room for the second:
 *
 *   - Tasks executing across every replica. The 3 was the replica count, so
 *     that expression was exactly brain.replicas * MAX_CONCURRENT -- a
 *     deliberate fleet execution cap carrying zero slack.
 *   - Tasks nak'd and waiting on a lock. NATS counts a nak'd message as
 *     outstanding for the whole redelivery delay, now up to
 *     TASK_LOCK_NAK_MAX_MS instead of the old flat 3s, so a handful of tasks
 *     queued behind long-running siblings would exhaust the ceiling and stop
 *     delivery to every replica at once -- trading one dropped task for a
 *     fleet-wide stall.
 *
 * The waiting set is dominated by DAG fan-out, since siblings under one
 * dag_root_task_id share a lock key by design; chat contention is normally
 * only the seconds between exec_complete and the lock release, because a
 * message arriving while its session is running is parked in
 * claw_pending_messages by the API and never reaches this stream.
 *
 * Tunable rather than fixed because the right value follows the deployment's
 * replica count and widest fan-out, neither of which this process can see.
 * Raise it before widening either: undersized, the failure is a fleet-wide
 * stall. Oversized is now bounded rather than unbounded — the spare slots buy
 * prefetch and nak backoff room, not extra sandboxes, since the per-pod gate
 * decides what actually runs.
 */
export const TASK_MAX_ACK_PENDING = envInt(
  "TASK_MAX_ACK_PENDING",
  DEFAULT_TASK_MAX_ACK_PENDING,
);

// Backoff for redeliveries caused by lock contention rather than by failure:
// the task is healthy, another handler simply holds its lock. Each such
// redelivery still spends one of TASK_MAX_DELIVER, so the old flat 3s nak
// burned the entire budget in ~30s and dropped tasks queued behind a sibling
// that had hours left to run. Doubling from base to ceiling spreads the
// budget the poison guard actually allows (deliveries 1..TASK_POISON_DELIVERY_COUNT-1)
// over ~80min, or ~60min once jitter is at its floor -- sized against the queue
// the workspace gate creates, where several runs on one session wait on one
// directory rather than running at once.
//
// Fixed rather than configurable: a base of 0 would nak immediately and burn
// the whole redelivery budget in milliseconds, which is precisely the silent
// drop this backoff exists to prevent. There is no operational reason to tune
// these independently of TASK_MAX_DELIVER, and making them env-driven only
// created a way to switch the mechanism off by accident.
//
// Both ends of the curve come from the protocol package rather than being
// written here, because two other numbers are computed from them: the stream's
// retention, which has to keep a message long enough to survive every
// delivery's ack window plus every nak's backoff, and the point at which a
// redelivery blocked by a dead worker's lock can first take the run over, which
// is what the lease reaper has to stay behind. Either one raised here alone
// would silently invalidate a derivation made elsewhere.
export { TASK_LOCK_NAK_BASE_MS };
export const TASK_LOCK_NAK_MAX_MS = TASK_LOCK_NAK_CEILING_NS / 1_000_000;

// --- Identity ---
export const BRAIN_ID = env("BRAIN_ID", "brain-default");
// Brain image version tag, injected by Deployment env BRAIN_VERSION.
// Used for version-aware cooperative drain: Brain compares own version
// against brain.min_version in NATS KV and self-drains if outdated.
export const BRAIN_VERSION = env("BRAIN_VERSION", "");
// TTL for task checkpoint KV entries (ms) in the BRAIN_CHECKPOINTS bucket
// (Plan Y v2). Sized at 24h to cover: the window a message can still be
// redelivered into (resolveTaskStreamMaxAgeNs, which derives it from the
// delivery budget and is not restated here because retuning the budget moves
// it), brain rolling-update window (terminationGracePeriodSeconds=300s +
// new pod startup), plus a wide safety margin for incident-driven manual
// redelivery. The bucket itself enforces max_age=TTL at the stream level
// so expired payloads are garbage-collected automatically; the writer
// still checks code-side `checkpointed_at` to guard against attaching
// stale state during edge cases (drift between NATS and brain clocks).
export const CHECKPOINT_TTL_MS = envInt("CHECKPOINT_TTL_MS", 24 * 60 * 60 * 1000);
/**
 * Which checkpoint format to WRITE. Readers always accept both.
 *
 * Defaults to 3 so that shipping the v4 reader is not the same event as
 * starting to write v4. Roll out the reader first and let it reach every pod;
 * a v4 checkpoint that lands on a pod which cannot read it resumes from turn
 * zero, and during a rolling update that is exactly what would happen.
 *
 * There is no version that writes conversations verbatim in the clear: 3 keeps
 * the redactor, 4 seals. The gap between them is closed on purpose, because a
 * soak period spent writing unredacted plaintext to this bucket would be worse
 * than the bug being fixed.
 */
// 3 and 4 are the only two formats there are, so this is an enumeration, not
// a quantity: `3.5` is not a slightly-off 3 and a blank is not a considered
// choice of 3. Truncating one or defaulting the other lands the pod on
// redacted plaintext while the values file reads as though sealing was asked
// for -- which is the whole failure this setting is checked for. Refuse both,
// so `envSettingRefused()` sees them and startup stops. See
// validateStartupConfig() in index.ts.
export const CHECKPOINT_WRITE_VERSION = envInt("CHECKPOINT_WRITE_VERSION", 3, {
  min: 3,
  max: 4,
  wholeNumbersOnly: true,
  blankIsRefused: true,
});
/**
 * base64 of 32 raw bytes, sealing the v4 conversation core.
 *
 * Its own key and its own Secret, not derived from USER_ENV_ENCRYPTION_KEY:
 * reading a checkpoint for debugging would otherwise require the user-env
 * vault master key, whose entire point is that not even the API hands back its
 * plaintext. Mounted only by the Brain -- the reaper deletes directories and
 * has no business being able to decrypt a conversation.
 */
export const BRAIN_CHECKPOINT_KEY = env("BRAIN_CHECKPOINT_KEY");
// Read once, then taken out of the environment: nothing else reads it from
// process.env, and a key that is not there cannot be named by an MCP
// placeholder (clients/mcp-config.ts) even in a defaults file that lists it.
delete process.env.BRAIN_CHECKPOINT_KEY;
export const SESSION_ID = env("SESSION_ID");
export const USER_ID = env("USER_ID", "default");

// --- Brain Checkpoint (Plan Y v2) ---
// KV bucket names; isolated by purpose:
//   BRAIN_REGISTRY    short-lived coordination keys (lock.<sid>, hands.<sid>,
//                     deleted.<sid>), 5min TTL, replicas=3.
//   BRAIN_CHECKPOINTS task state payloads, 24h TTL, replicas=3, 16MB max
//                     value, s2 compression.
// Names are env-overridable for parallel test environments; the api package
// is the authority that actually creates/updates these buckets (see
// api/src/infra/nats.ts ensureKvBucket). brain only reads/writes via KV handle.
export const BRAIN_REGISTRY_BUCKET = env("BRAIN_REGISTRY_BUCKET", "BRAIN_REGISTRY");
export const BRAIN_CHECKPOINTS_BUCKET = env("BRAIN_CHECKPOINTS_BUCKET", "BRAIN_CHECKPOINTS");
// System-level env distribution bucket. Mirrors api/src/infra/nats.ts SYSTEM_ENV_BUCKET.
// API publishes the decrypted global env map here; brain attaches read-only and
// watches it (brain never holds the master key). See system-env-design.md §5.2.
export const SYSTEM_ENV_BUCKET = env("SYSTEM_ENV_BUCKET", "SYSTEM_ENV");

// Per-bucket KV stream config. The registry's TTL comes from the protocol
// package because it is not only a bucket setting: `lock.<key>` lives in this
// bucket, so this is also how long a dead worker's claim on a session outlives
// it, and the lease reaper on the API side derives its own grace from that. The
// two packages read the same default and the same env var, which is what stops
// one of them being tuned into disagreeing with the other.
//
// The replica counts fall back to NATS_REPLICAS, the API package's variable of
// the same name, so one setting covers both processes: a single-node dev server
// otherwise needs one variable per bucket, and JetStream refuses replicas>1 in
// non-clustered mode (err 10074) for every one that gets missed.
export const NATS_REPLICAS = envInt("NATS_REPLICAS", 3, { min: 1 });
export const BRAIN_REGISTRY_REPLICAS = envInt("BRAIN_REGISTRY_REPLICAS", NATS_REPLICAS);
// Keep the shared protocol default. Raising this alone (without the API that
// creates the bucket) leaves Brain writing under a TTL the store does not
// honour; raising it also inflates PING/IDLE phase budgets (TTL fractions) and
// can push keepaliveSweepCeilingSec above SANDBOX_KEEPALIVE_SWEEP_SPAN_SEC.
// Span may exceed TTL when mid-sweep renewals cover every hands key the walk
// still holds: ping targets, idle-expiry survivors, and within-window parks.
export const BRAIN_REGISTRY_TTL_MS = envInt(
  "BRAIN_REGISTRY_TTL_MS",
  DEFAULT_BRAIN_REGISTRY_TTL_MS,
);

/**
 * How often a running task proves it still holds its `lock.<key>`.
 *
 * Named here rather than left as a literal in the keepalive that applies it,
 * because task-lock reads it too: how long a run may go without a successful
 * renewal before standing down is the bucket TTL less one of these, and the two
 * numbers have to come from the same place to stay one relation.
 *
 * Bounded below because this is an interval and not a switch: an operator
 * reading it as "off" gets a pod that spends itself on NATS instead of one that
 * stops renewing. How far above the floor it must stay to keep the lock
 * exclusive is a relation with the bucket TTL, checked at startup by
 * validateStartupConfig.
 */
export const LOCK_REFRESH_INTERVAL_MS = envInt(
  "LOCK_REFRESH_INTERVAL_MS",
  10_000,
  { min: MIN_RENEWAL_INTERVAL_MS },
);

/**
 * How long a run's `lock.<key>` may go unrenewed before a brain that has been
 * handed the same run by the API may take the lock over.
 *
 * A brain lost with its node is never restarted under its pod name, so the
 * previous-incarnation hand-back cannot happen, and without this its runs
 * waited for the entry to age out of the registry bucket (BRAIN_REGISTRY_TTL_MS,
 * five minutes) on top of the API's reaper grace: eleven minutes as
 * measured. The takeover needs both halves to agree that the holder is gone:
 * the API requeued the run only after the holder's lease went unrenewed for its
 * TTL plus DOORBELL_DEAD_LEASE_GRACE_SEC, and this pod finds the lock -- for
 * that very run -- not rewritten for this long, about six missed renewals at
 * the default interval. A live holder that is merely cut off from NATS keeps
 * renewing its lease over HTTP, so the API never hands its run out; one cut
 * off from the API keeps renewing its lock, so this pod never takes it.
 *
 * The API's requeue must not come before this, or the first claim finds the
 * lock still too fresh and has to defer; the API's defaults (lease 45 s,
 * heartbeat 15 s, grace 30 s) requeue no earlier than 60 s after the last
 * renewal the holder could have made. Zero turns the takeover off.
 */
export const TASK_LOCK_DEAD_HOLDER_MS = envInt("TASK_LOCK_DEAD_HOLDER_MS", 60_000, { min: 0 });

/**
 * Deletion tombstones live apart from the registry because the two want
 * opposite TTLs: `lock.<key>` should expire quickly so a dead worker's claim is
 * released, while a tombstone has to outlive everything that could still ask
 * about the session it marks -- a task the queue can still redeliver, and every
 * event still held on the API's event stream. API owns the bucket's configuration;
 * this is the name brain attaches to, and reading an absent bucket is not an
 * error here -- the registry copy still answers during a rolling upgrade.
 *
 * A literal rather than an override, mirroring api/src/infra/nats.ts the way the other
 * bucket names do. An override could only ever point brain at a bucket the API
 * does not create or write, and brain would then fall back to the registry copy
 * and its five minutes -- reopening the window this bucket exists to close, with
 * nothing failing to say so.
 */
export const BRAIN_TOMBSTONES_BUCKET = "BRAIN_TOMBSTONES";

/**
 * What decides whether two runs may proceed at once.
 *
 * "workspace" keys the gate on the files the run declares it writes, which is
 * the question that actually matters. "session" is the historical proxy: a
 * chat run serialised per session, a DAG node per graph root, and the two
 * schemes did not see each other -- so a chat turn and a DAG task on one
 * session overlapped, as did two DAG roots over one session, both of them
 * writing one directory.
 *
 * Keyed on the workspace, those cases queue. That is a throughput change as
 * well as a correctness one, which is why the old behaviour is still one
 * value away.
 *
 * Anything other than "session" is the new behaviour, so a typo cannot silently
 * restore the overlap this fixes. The raw value is kept so startup can say the
 * setting was not understood.
 */
export type RunGateKey = "workspace" | "session";
export const RUN_GATE_KEY_CONFIGURED = env("RUN_GATE_KEY", "workspace");
export const RUN_GATE_KEY: RunGateKey =
  RUN_GATE_KEY_CONFIGURED === "session" ? "session" : "workspace";

/**
 * How often a run renews its row's lease, and how long each renewal is good
 * for. The ratio matters more than either number: at three heartbeats per
 * lease, two can be lost to a slow API or a GC pause without the run being
 * declared dead, and a worker that really is gone is noticed within the TTL
 * rather than at the end of the queue's redelivery budget.
 *
 * The defaults live in the protocol package because the API derives the reaper's
 * grace from the lease it is judging: a TTL only this process can see is a TTL
 * the reaper can disagree with, and it disagrees by closing live runs.
 *
 * Neither may be small. A heartbeat under a round trip is a lease POST issued
 * before the last one answered, for every run on the pod, and a TTL that short
 * has expired by about the time the row is written. Zero is how an operator
 * reaches either state on purpose, but neither failure needs zero, and the ratio
 * between them that validateStartupConfig checks stops neither. A heartbeat of
 * a millisecond it cannot see at all: three of those fit inside any TTL there
 * is. A TTL that small it does see, since three heartbeats of any ordinary size
 * do not fit inside one -- but seeing is all it does. It logs, the value takes
 * effect, every lease this pod writes carries it, and the API reads the same
 * variable to derive how long after a lapse its reaper may call the run dead.
 * So the floor lives on each setting, where a refused value is reported and the
 * default is kept: the heartbeat gets the renewal floor above, and the TTL gets
 * that floor times the renewals it has to cover -- the smallest TTL worth
 * writing is the one a lease renewed as fast as it may be renewed can still
 * prove liveness inside.
 */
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

/**
 * Defer sandbox creation until a tool asks for one. Most chat turns answer
 * from the conversation and never touch a file or run a command, and paying a
 * pod start for those is the single largest fixed cost in a short session.
 * Runs that are about the sandbox — script mode, multi-node, anything resuming
 * from a checkpoint — still provision up front regardless of this setting.
 * Set to 0 to go back to opening one for every run, which is the behaviour to
 * fall back to if a sandbox-dependent path turns out to have been missed.
 */
export const BRAIN_LAZY_SANDBOX = envBool("BRAIN_LAZY_SANDBOX", true);

/**
 * Honour `ExecuteRequest.sandbox_prestart`: a run the API marks as one that
 * will use its sandbox (an assistant's worker turn) starts opening it when the
 * run starts, so the pod comes up while the first model call is running instead
 * of after it. A run that never asks for it after all gives it back at its end
 * like any other: a ready sandbox is parked for the session's next message, and
 * one still being created is reclaimed. Only a lazily opened run is affected,
 * and only one whose tool list has a sandbox tool. Set to 0 to open every such
 * sandbox on the first tool call again.
 */
export const BRAIN_SANDBOX_PRESTART = envBool("BRAIN_SANDBOX_PRESTART", true);

// Post-task idle reclaim window. After GET /api/jobs is empty and the
// workload is Running, Brain waits this long from quiescedAt then CAS-es
// ready→closing and destroyHands. Operators set SANDBOX_IDLE_REUSE_SECONDS
// (default 900). Values below 1s are refused and this default is used.
export const SANDBOX_IDLE_REUSE_MS = envInt(
  "SANDBOX_IDLE_REUSE_SECONDS", DEFAULT_SANDBOX_IDLE_REUSE_SECONDS, { min: 1 },
) * 1000;
// The setting used to be named for milliseconds. A deployment still carrying
// the old name is not reading the default it thinks it is -- the new name is
// in seconds, so even a copied value would mean something else -- and a
// sandbox lifetime that silently reverts to 15 minutes is the kind of change
// that is found from a reclaimed sandbox rather than from a config review.
if (env("SANDBOX_IDLE_REUSE_MS")) {
  settingProblems.push(
    "SANDBOX_IDLE_REUSE_MS is no longer read: the setting is now "
      + "SANDBOX_IDLE_REUSE_SECONDS and it is in seconds, not milliseconds",
  );
}
// Confirmation before the jobs probe may destroy a sandbox. An empty roster
// ("idle: 0 user processes") or a changed EnvD/Pod identity must be observed on
// this many consecutive sweeps -- persisted on the hands record, so it holds
// across Brain replicas -- before idle reclaim acts on it. Any contrary
// observation (a positive count, a failed probe) restarts the count. A blank or
// invalid value takes the default; 1 restores single-observation reclaim.
export const SANDBOX_RECLAIM_CONFIRM_SWEEPS = envInt(
  "SANDBOX_RECLAIM_CONFIRM_SWEEPS", 3, { min: 1, max: 100 },
);
// Quiet window after a failed jobs probe (EOF, HTTP error, timeout, tracking
// lost) or a positive process count, during which the jobs probe never
// authorises a destroy. A data-path blip is followed by a roster that can read
// empty or come from a restarted EnvD; this is how long that reading is
// distrusted. 0 disables the window. Blank takes the default (300).
export const SANDBOX_RECLAIM_QUIET_MS = envInt(
  "SANDBOX_RECLAIM_QUIET_SECONDS", 300, { min: 0, max: 24 * 3600 },
) * 1000;
// Mirror of CHECKPOINT_TTL_MS; kept as a distinct symbol so call-sites that
// attach to the BRAIN_CHECKPOINTS bucket read the bucket-scoped constant
// (matches BRAIN_REGISTRY_TTL_MS naming).
export const BRAIN_CHECKPOINTS_TTL_MS = envInt(
  "BRAIN_CHECKPOINTS_TTL_MS",
  24 * 60 * 60 * 1000,
);
export const BRAIN_CHECKPOINTS_REPLICAS = envInt("BRAIN_CHECKPOINTS_REPLICAS", NATS_REPLICAS);
// DAG_HANDLES is the one bucket brain creates itself, and it was opened with
// `js.views.kv(BUCKET)` and no options, so it took the JetStream default of a
// single replica and kept it: one server owning the handles that every
// `sandbox.use` resolves through. The same single point of failure that took
// task dispatch down, one bucket over.
export const DAG_HANDLES_REPLICAS = envInt("DAG_HANDLES_REPLICAS", NATS_REPLICAS, { min: 1 });
export const BRAIN_CHECKPOINTS_MAX_VALUE_BYTES = envInt(
  "BRAIN_CHECKPOINTS_MAX_VALUE_BYTES",
  16 * 1024 * 1024,
);
export const BRAIN_CHECKPOINTS_COMPRESSION = envBool("BRAIN_CHECKPOINTS_COMPRESSION", true);

// Checkpoint write cadence for agent-loop onCheckpoint.
// CHECKPOINT_TURN_INTERVAL=1 means "every turn"; CHECKPOINT_MAX_WALL_GAP_MS
// is a wall-clock fallback that only fires at turn boundaries (it does NOT
// preempt an in-progress tool call). See checkpoint-architecture-redesign §5.4.
export const CHECKPOINT_TURN_INTERVAL = envInt("CHECKPOINT_TURN_INTERVAL", 1);
export const CHECKPOINT_MAX_WALL_GAP_MS = envInt("CHECKPOINT_MAX_WALL_GAP_MS", 60_000);

// --- Workspace sync (Plan Y v2) ---
// Sandbox rsyncs /workspace under this shared root on each checkpoint and
// SIGTERM. Empty disables shared-filesystem persistence; S3 remains available.
export const WORKSPACE_PERSIST_BASE = env("WORKSPACE_PERSIST_BASE", "");
export const WORKSPACE_SYNC_INTERVAL_MS = envInt("WORKSPACE_SYNC_INTERVAL_MS", 60_000);
export const WORKSPACE_SYNC_GRACE_MS = envInt("WORKSPACE_SYNC_GRACE_MS", 30_000);
export const WORKSPACE_SYNC_NORMAL_SLOTS = envInt("WORKSPACE_SYNC_NORMAL_SLOTS", 4);
export const WORKSPACE_SIGTERM_PRIORITY_SLOTS = envInt("WORKSPACE_SIGTERM_PRIORITY_SLOTS", 4);
export const WORKSPACE_RESTORE_TIMEOUT_MS = envInt("WORKSPACE_RESTORE_TIMEOUT_MS", 120_000);

// A workspace snapshot carries each repository's `.git` (so unpushed commits
// survive a sandbox that is reclaimed and rebuilt from it), unless that one
// directory is over either bound: then it is left out whole, the user is told, and
// the copy saved of it before is kept (workspace/git-dirs.ts). Bytes bound what Hands has to hold in memory to upload
// a pack; files bound what each sync pays, since the upload is one PUT per file.
// WORKSPACE_GIT_MAX_BYTES=0 stops carrying `.git` at all, the old behaviour.
//
// The same two bounds again across all of a workspace's repositories together
// (WORKSPACE_GIT_TOTAL_MAX_*): a tree of dozens of small clones is within the
// per-repository bounds one by one and still adds tens of thousands of PUTs. When
// the sum is over, whole repositories are dropped, largest first.
export const WORKSPACE_GIT_MAX_BYTES = envInt("WORKSPACE_GIT_MAX_BYTES", 300 * 1024 * 1024, { min: 0 });
export const WORKSPACE_GIT_MAX_FILES = envInt("WORKSPACE_GIT_MAX_FILES", 2000, { min: 1 });
export const WORKSPACE_GIT_TOTAL_MAX_BYTES = envInt("WORKSPACE_GIT_TOTAL_MAX_BYTES", 1024 * 1024 * 1024, { min: 1 });
export const WORKSPACE_GIT_TOTAL_MAX_FILES = envInt("WORKSPACE_GIT_TOTAL_MAX_FILES", 10_000, { min: 1 });
// How long the sandbox gets to measure those repositories before the sync goes on
// without a measurement (the previous copy of each repository is then kept, not
// dropped). Sized like the listing it sits beside, not like a liveness probe: the
// walk is over the whole workspace. A SIGTERM sync is capped lower in git-dirs.ts,
// because its budget (below) has no room for it.
export const WORKSPACE_GIT_PROBE_TIMEOUT_SEC = envInt("WORKSPACE_GIT_PROBE_TIMEOUT_SEC", 60, { min: 1 });

// SIGTERM-time wait budget for an in-flight workspace_sync to drain
// before the SIGTERM catch block issues its own final writeKvCheckpoint.
// Sized so the full SIGTERM budget breakdown (15s pending-sync drain +
// 60s priority workspace sync (its git measurement is capped at 10s of that) +
// 3s event + 15s transcript ≈ 93s) fits
// inside the brain-deployment.yaml terminationGracePeriodSeconds (300s).
// See checkpoint-architecture-redesign.md §5.3.
export const SIGTERM_PENDING_SYNC_WAIT_MS = envInt(
  "SIGTERM_PENDING_SYNC_WAIT_MS",
  15_000,
);

// --- Hands MCP call timeouts (Plan Y v2, §5.5.2 + §6.3.2) ---
// Used by withHandsTimeout() in clients/hands.ts to put a hard ceiling on
// MCP RPCs from the brain side. Without this, a wedged Hands sandbox can
// silently hang a workspace sync / restore for the full SIGTERM grace
// window, eating the entire 99s checkpoint budget.
//   - DEFAULT  short / latency-sensitive ops (probe, read meta.json)
//   - RSYNC    workspace sync rsync commands (large fs copy)
//   - PROBE    sandbox liveness probe; must be short enough that resume
//              tolerates a few seconds of NTP drift but quick enough to
//              fall through to recreate when the sandbox is really gone.
export const HANDS_CALL_DEFAULT_TIMEOUT_MS = envInt("HANDS_CALL_DEFAULT_TIMEOUT_MS", 60 * 1000);
export const HANDS_CALL_RSYNC_TIMEOUT_MS = envInt("HANDS_CALL_RSYNC_TIMEOUT_MS", 5 * 60 * 1000);
export const PROBE_SANDBOX_TIMEOUT_MS = envInt("PROBE_SANDBOX_TIMEOUT_MS", 5 * 1000);
// Ceiling on closing a hands transport. Best-effort cleanup on a path that must
// not stall -- the run's finally block -- so it is short, and short of the
// others above because nothing downstream acts on the result.
export const HANDS_CLOSE_TIMEOUT_MS = envInt("HANDS_CLOSE_TIMEOUT_MS", 5 * 1000);

// Backstop for an UNREADABLE sandbox status only — NOT a ceiling on how long a
// healthy queued workload may wait (the name predates that change; the env key
// is kept for on-line compatibility). A readable Pending (HTTP 2xx with a phase)
// keeps being polled (a long scheduling wait at capacity is normal and must not
// fail on its own — that ceiling is SANDBOX_PENDING_TIMEOUT_SECONDS below), so
// this timer only starts mattering when SaFE stops returning a readable status:
// persistent 5xx, fetch failures, or a 2xx with an unparseable / phase-less
// body. When it fires the poll ends terminally as sandbox_status_unreadable.
// Set to 0 to disable the backstop entirely (wait forever even when unreadable)
// — NOTE this removes the only safety net, so a permanently-unreachable SaFE
// leaves the session stuck in launching with the keepalive holding the worker
// slot; prefer leaving it at the 1h default.
//
// The key + default are byte-identical to main but the MEANING changed (it used
// to be the absolute provisioning ceiling). A site that tuned it under the old
// meaning is warned at boot (index.ts validateStartupConfig →
// startup.sandbox_poll_timeout_semantics_changed) so the reinterpretation is not
// silent; the queue/Pending wait is now SANDBOX_PENDING_TIMEOUT_SECONDS below.
export const SANDBOX_POLL_TIMEOUT_MS = envInt("SANDBOX_POLL_TIMEOUT_MS", 60 * 60 * 1000);

// Maximum duration of a SINGLE continuous Pending wait (one queue episode)
// before we give up — NOT cumulative across episodes: the message is failed
// terminally with reason `sandbox_pending_timeout` (never retried) and the SaFE
// workload is reaped. Measured ONLY while phase=Pending and the clock RESETS
// whenever the workload leaves Pending, so a workload that is dispatched and
// then re-queued starts a fresh window. Once dispatched, SaFE's own workload
// timeout governs the rest of provisioning (image pull, container start) and the
// run, so a sandbox that is already scheduled and pulling a large image is never
// killed as "pending". Governs BOTH
// single-node (SafeWorkloadProvider) and multi-node clusters. Independent of the
// unreadable backstop above (which only fires when SaFE stops answering). Set to
// 0 to queue forever. Stored in ms; configured in seconds like the sibling above.
// The sandbox a run opens (SafeWorkloadProvider, not hosted applications or
// multi-node clusters) also uses it, on a clock of its own, for a dispatched
// workload while the platform reports a node being added for it
// (`TriggeredScaleUp`), or says capacity can come (an account at the scheduler's
// per-user limit, a node being given back); see WorkloadWaitOptions.scaleUpTimeoutMs.
// For that sandbox the ceiling is also bounded by the run: a request that names its
// own timeout waits at most that timeout less SANDBOX_MIN_RUN_SECONDS (see
// `capacityWaitTimeoutMs` in sandbox/safe-workload-provider.ts).
//
// Task and DAG runs carry a renewable API-side lease, so this Pending ceiling
// does not have to fit under BRAIN_TASK_TIMEOUT_SEC. That timeout now covers
// only a row that never receives its first lease renewal; once Brain is alive,
// the lease is its liveness signal and this setting remains provisioning policy.
export const SANDBOX_PENDING_TIMEOUT_MS = envInt("SANDBOX_PENDING_TIMEOUT_SECONDS", 3 * 60 * 60) * 1000;

// How much of a request's own timeout is kept for the run when its sandbox has to
// wait for capacity. A request that names a timeout (`timeout`, in seconds) waits
// for capacity -- queued, a node being added, or an autoscaler that says capacity
// can come -- for at most that timeout less this much, and never past
// SANDBOX_PENDING_TIMEOUT_SECONDS above; a timeout shorter than twice this keeps
// half of it for the run. A request with no timeout waits on the ceiling above alone.
//
// Why the request bounds it: the queue is not free time for the run. SaFE starts a
// sandbox's lifetime (the request's timeout plus an hour to stop in) when it
// admits the workload, so a wait after admission comes out of the run's own time,
// and a caller that gave the run a timeout gives up on it once that timeout has
// passed, whether or not the sandbox ever started. Waiting longer than that buys a
// sandbox nobody will use. Stored in seconds.
export const SANDBOX_MIN_RUN_SECONDS = envInt("SANDBOX_MIN_RUN_SECONDS", 60 * 60, { min: 0 });

// Maximum duration of a SINGLE continuous "dispatched but not ready" wait: the
// workload has left Pending (it was scheduled) and is still short of ready --
// pulling an image, starting a container, or stuck in a state that will never
// resolve, such as an image that cannot be pulled. The message is failed
// terminally with reason `sandbox_start_timeout` and the workload is reclaimed.
//
// Why a ceiling rather than reading the cause: SaFE's workload detail reports
// container state only for pods that have already terminated, so a container
// waiting on a failed image pull is indistinguishable, from the API, from one
// that is still pulling. Without this the wait ended only at the workload's own
// timeout, hours later, with the user's Stop doing nothing (it is also honoured
// now, see waitForWorkloadReady). The clock RESETS if the workload falls back to
// Pending. For the sandbox a run opens it also does not run while the platform
// reports a node being added for it (`TriggeredScaleUp`): that wait is on
// SANDBOX_PENDING_TIMEOUT_SECONDS. Multi-node clusters keep their own start ceiling
// (MULTI_NODE_START_TIMEOUT_SECONDS) throughout. Set it above the slowest legitimate image pull for the deployment.
// 0 waits indefinitely. Stored in ms; configured in seconds like the siblings.
export const SANDBOX_START_TIMEOUT_MS = envInt("SANDBOX_START_TIMEOUT_SECONDS", 15 * 60) * 1000;

// Maximum duration a sandbox the platform has ADMITTED may sit with nothing having
// taken its pod -- no node has acknowledged it -- no node being added for it, and
// no capacity coming for it, before the message fails terminally with reason `sandbox_unschedulable`, the
// workload is stopped, and the model is told to report it rather than open
// another. That is what a sandbox that no node will run looks like (every node
// cordoned, down or tainted for other workloads): waiting longer does not change
// it, and the user is otherwise left on a progress bar for the whole of the start
// ceiling above (15 minutes by default, 3 hours if the platform still reports it
// Pending), twice over if the model retries.
//
// The platform writes a message on every pod it could not place ("0/7 nodes are
// available ...", "pod didn't trigger scale-up ..."). That message says why the
// pod is stuck; it is not progress, so it does not exempt the wait. Progress is a
// scale-up the platform reports as triggered (`TriggeredScaleUp`), or a message
// that changes: either restarts the clock. The platform keeps only its newest
// scheduling event on the workload and the scheduler repeats its own after the
// autoscaler's one, so a scale-up that was reported stays in force through the
// scheduler's account that follows it, and ends only when the autoscaler says it
// will not add a node (`NotTriggerScaleUp`), the platform withdraws its message
// or a pod is taken.
//
// Counted from the first read that shows the pod untaken and cleared the moment
// anything takes it, so it measures an absence of progress and never the time a
// healthy start (image pull, container boot) takes; that keeps its own, longer
// ceiling above. It does NOT cover a workload still in the platform's queue (a
// queue moves, and for a GPU sandbox can be hours), nor an admitted one with a
// node being added (which can take longer than this), nor an admitted one the
// autoscaler will not add a node for yet for a reason that ends on its own (every
// account it buys nodes as is at the scheduler's per-user limit, a node is still
// being given back, the pool is at its limit and releases an idle node, a purchase
// in backoff; the list is CAPACITY_WAIT_PHRASES in sandbox/workload-stall.ts), the
// normal state of a burst GPU pool: all three are waits for capacity
// and run on SANDBOX_PENDING_TIMEOUT_SECONDS, whichever phase the platform reports
// (a sandbox being given a node is often NotReady already; that wait is clocked
// from the first read of the scale-up), never on SANDBOX_START_TIMEOUT_SECONDS;
// the user is told why they are waiting. When the
// autoscaler refuses (`NotTriggerScaleUp`) for a reason no wait settles (no pool
// serves the workspace, the pod fits no node of a pool, more nodes at once than a
// pool may hold), this limit applies, and the reason it gives is passed on, with
// its identifiers taken out. A cluster whose nodes scale up without the
// platform saying so should raise this or set 0. Applies to the sandbox a run
// opens, not to hosted applications or multi-node clusters.
// Stored in ms; configured in seconds like the siblings. Default 5 minutes. 0
// disables it (the previous behaviour: only the ceilings above end the wait).
export const SANDBOX_UNSCHEDULABLE_TIMEOUT_MS = envInt("SANDBOX_UNSCHEDULABLE_TIMEOUT_SECONDS", 5 * 60) * 1000;

// The same ceiling for a multi-node GPU cluster, off by default. A cluster's
// start is routinely longer than a single sandbox's -- large GPU images, and an
// Infera cluster is not ready until every role pod is up while the workload
// already reads Running -- and giving up on one DELETEs the cluster, so a
// ceiling sized for a sandbox would delete healthy clusters. Set it only above
// the slowest legitimate cluster start. 0 waits indefinitely.
export const MULTI_NODE_START_TIMEOUT_MS = envInt("MULTI_NODE_START_TIMEOUT_SECONDS", 0) * 1000;

// How long a PENDING `hands.<sid>` entry may sit there with nobody running for
// it before the sweeper treats it as abandoned, stops its workload and deletes
// the entry. Configured in seconds like the ceiling above, stored in ms. Set
// <=0 to disable the collection entirely (the pre-collector behaviour: a
// pending entry is then never reclaimed by the sweeper).
//
// This is NOT the in-task ceiling above and does not duplicate it. That one is
// spent by a run that is present: it watches its own workload queue and fails
// the message at `sandbox_pending_timeout`. This one is the net under the run
// that is NOT present -- a pod killed between minting a workload and reaping
// it, leaving an entry that no longer has an owner to time it out. Which is why
// it is guarded by the run lease rather than by being longer than the ceiling:
// a run still queueing at 2h50m holds its lease, so the guard skips it and its
// own 3h ceiling is what ends it.
//
// The trade in the number. GPU queueing here is unbounded -- SANDBOX_POLL_TIMEOUT_MS
// is an hour, SANDBOX_PENDING_TIMEOUT_SECONDS three, and a busy cluster can sit
// a workload behind others for longer than either -- so too SHORT a horizon
// stops a sandbox that is legitimately still queued for a run that will use it,
// and the user sees provisioning fail for no reason they can act on. Too LONG
// and the leak stays open: the entry is the only record of workloadId +
// platformKey, so until something collects it the workload runs to its own
// absolute timeout, SANDBOX_DEFAULT_TIMEOUT_SECONDS, 24 hours of GPUs on a
// workload nobody is waiting for. Two hours sits past any queue wait we have
// actually measured and an order of magnitude under the 24h fallback.
//
// A reclaim here logs at ERROR, not warn. Nothing reaches this line in normal
// operation: a run that ends, retries or crashes with its pod alive reaps its
// own pending entry, so an entry that got here means a brain died between
// minting a workload and recording it, or a reap failed silently. That is an
// operator's problem to see, not a number to collect quietly.
export const SANDBOX_PENDING_ABANDONED_AFTER_MS =
  envInt("SANDBOX_PENDING_ABANDONED_AFTER_SECONDS", 2 * 60 * 60) * 1000;

// Hands /health readiness poll AFTER the sandbox reaches Running and the
// hands-binary bootstrap has been kicked off. Total budget ≈ TRIES * INTERVAL.
// Default raised to 40 * 3s = 120s (was a hardcoded 20 * 3s = 60s): non-Claw
// sandboxes download the ~90MB hands-binary from Brain on cold start, and under
// concurrent bring-up that download + process start can exceed 60s, which
// previously tripped a spurious `sandbox_health_failed`.
export const HANDS_HEALTH_MAX_TRIES = envInt("HANDS_HEALTH_MAX_TRIES", 40);
export const HANDS_HEALTH_INTERVAL_MS = envInt("HANDS_HEALTH_INTERVAL_MS", 3000);
// Timeout for the `start_hands` bootstrap step (download + launch + the
// env-file wait). 150s rather than 120s so a 90MB download still has ~90s
// after the 30s consumption guard and the TERM/KILL settle; 120s left the
// download only ~88s, which a concurrent cold start does not always make.
export const HANDS_BOOTSTRAP_START_TIMEOUT = env("HANDS_BOOTSTRAP_START_TIMEOUT", "150s");
/**
 * How long a source waits for its Hands to read and delete the environment
 * file before calling that Hands too old to know about it.
 *
 * On the same scale as the health budget above and for the same reason: what
 * has to fit inside it is not the read but everything before it, and a cold
 * page-in of the binary off a shared mount is the slow part. Too short is the
 * expensive direction -- it kills a healthy Hands, and since every source
 * carries the same check, a mount slow enough to trip it trips all of them and
 * the sandbox never starts. Waiting costs nothing on a working source, which
 * exits the loop on the first check that finds the file gone.
 */
export const HANDS_ENV_FILE_WAIT_SEC = envInt("HANDS_ENV_FILE_WAIT_SEC", 30, { min: 1 });

// Forwarded verbatim; bootstrap must not choose an isolation posture for the deployment.
export const HANDS_CHILD_ISOLATION_ENV = [
  "HANDS_CHILD_UID_MIN", "HANDS_CHILD_UID_MAX", "HANDS_CHILD_ISOLATION",
] as const;

// --- Server ---
export const EXECUTOR_HOST = env("EXECUTOR_HOST", "0.0.0.0");
export const EXECUTOR_PORT = envInt("EXECUTOR_PORT", 8100);

// --- Agent Loop ---
// Tasks this pod runs at once. Two things read it: the prefetch window
// (`consume({ max_messages })`) and the execution gate that holds the delivery
// loop (tasks/execution-gate.ts). Before the gate existed only the first did,
// which made this a request-ahead hint rather than a limit.
export const MAX_CONCURRENT = envInt("MAX_CONCURRENT", 3, { min: 1 });

/**
 * How often a pod tells the server that a delivery it holds is still being
 * worked on.
 *
 * Has to be well inside the consumer's ack_wait, since each beat restarts
 * that timer and a missed one is the only way the server learns this pod is
 * gone. Ten seconds against a two-minute ack_wait leaves eleven chances to
 * miss before anything is redelivered.
 *
 * Bounded below by the same floor as the lease renewals: a beat is a publish to
 * the server for every delivery this pod holds, so a gap under a round trip is
 * the busy loop that floor exists to exclude, and the ack_wait ratio cannot
 * catch it -- anything well inside ack_wait includes a millisecond.
 */
export const DELIVERY_HEARTBEAT_MS = envInt(
  "DELIVERY_HEARTBEAT_MS",
  10_000,
  { min: MIN_RENEWAL_INTERVAL_MS },
);

/**
 * Beats a delivery must be able to miss before the server gives up on it.
 *
 * The same three as the lease heartbeat, and for the same reason: one beat
 * inside ack_wait means a single slow tick redelivers a task that is running
 * fine, and a task that keeps being redelivered runs out of its delivery budget
 * and is written off as poisoned. Checked at startup by validateStartupConfig.
 */
export const DELIVERY_HEARTBEATS_PER_ACK_WAIT = 3;

/**
 * Runs that may be resident on this pod at once, executing or parked.
 *
 * A run parked on an approval or a background command gives its execution
 * slot back but keeps its sandbox, so this is the ceiling that stands between
 * "the queue keeps moving while runs wait" and "the node runs out of memory
 * because forty runs are all waiting for someone to click approve".
 *
 * Twice MAX_CONCURRENT says a pod will hold as many waiting runs as running
 * ones. That is a guess -- the right number depends on how much of a run is
 * spent waiting, which is the thing the phase metrics are being collected to
 * find out. Setting it equal to MAX_CONCURRENT restores the old behaviour of
 * one run per slot, waiting or not. Setting it below that is refused here:
 * the gate constructor would otherwise throw at import and CrashLoop the pod.
 */
export const MAX_RESIDENT = envInt("MAX_RESIDENT", MAX_CONCURRENT * 2, { min: MAX_CONCURRENT });
export const MAX_TURNS = envInt("MAX_TURNS", 2000);
export const CALLBACK_BASE_DELAY_MS = envInt("CALLBACK_BASE_DELAY_MS", 500);
export const CALLBACK_MAX_DELAY_MS = envInt("CALLBACK_MAX_DELAY_MS", 30000);

// --- Sandbox keepalive (SaFE Workload Manager inactivity protection) ---
// Periodically `exec` a no-op inside each active Hands sandbox to refresh
// lastActivity so SaFE doesn't GC the pod mid-LLM-call. Set <=0 to disable.
export const SANDBOX_KEEPALIVE_INTERVAL_SEC = envInt("SANDBOX_KEEPALIVE_INTERVAL_SEC", 60);
// How long a new sandbox waits for the fleet count to become readable again
// before admission refuses it. A sweep that could not read the fleet whole
// marks the roster stale until the next one reads it clean, which is at most
// one keepalive interval away; refusing at once turned that interval into a
// failed task. Default: one interval plus 15s. 0 refuses at once.
export const SANDBOX_ADMISSION_STALE_WAIT_MS = envInt(
  "SANDBOX_ADMISSION_STALE_WAIT_MS", (Math.max(0, SANDBOX_KEEPALIVE_INTERVAL_SEC) + 15) * 1000, { min: 0 },
);
// Consecutive ping failures after which a sandbox is auto-evicted (destroy the
// sandbox; the in-flight task is NOT aborted -- that would cancel DAG siblings
// sharing the session, so a task parked in an MCP call to this sandbox unblocks
// only when its transport does). Set <=0 to DISABLE eviction entirely:
// keepalive then pings forever and never aborts/destroys a sandbox on ping
// failures, so a transient control-plane outage cannot tear down a healthy
// long-running sandbox. Default 0 (disabled).
export const SANDBOX_KEEPALIVE_FAIL_LIMIT = envInt("SANDBOX_KEEPALIVE_FAIL_LIMIT", 0);
// N_max for the proven keepalive refresh-gap bound; invalid or absent refuses startup.
export const SANDBOX_KEEPALIVE_TARGET_CEILING = env("SANDBOX_KEEPALIVE_TARGET_CEILING");
// Counted inside the ceiling so recovered targets can be admitted before service.
export const SANDBOX_KEEPALIVE_RECONCILE_RESERVE = env("SANDBOX_KEEPALIVE_RECONCILE_RESERVE");
// Deployment-declared because not every provider exposes its idle deadline.
export const SANDBOX_KEEPALIVE_IDLE_DEADLINE_SEC = env("SANDBOX_KEEPALIVE_IDLE_DEADLINE_SEC");
// Has to stay above `keepaliveSweepCeilingSec()`, which sums every phase that
// awaits per-target work: the retention read, the idle expiry that probes and
// then stops each handle, the ping phase, and the failure handling. The gap
// between two refreshes of one handle and the admission reclaim horizon are
// both derived from this number, so one declared below the sweep's own worst
// case makes both of them short in the unsafe direction. Mid-sweep renewals
// refresh ping targets, idle-expiry survivors, and within-window parks when
// this span exceeds BRAIN_REGISTRY_TTL_MS.
export const SANDBOX_KEEPALIVE_SWEEP_SPAN_SEC = envInt("SANDBOX_KEEPALIVE_SWEEP_SPAN_SEC", 660, { min: 1 });
// After a retryable task exit, keep the READY sandbox alive only briefly while
// NATS redelivers the message. If no new attempt starts before this grace
// expires, sandbox-keepalive stops the orphaned workload instead of pinging
// forever.
export const RETRY_PENDING_KEEPALIVE_GRACE_SEC = envInt("RETRY_PENDING_KEEPALIVE_GRACE_SEC", 420);
// Periodic stale-Hands sweeper: after this many consecutive failed /health
// checks (sweeper runs ~every 5 min) a sandbox is stopped + its KV entry
// deleted. Set <=0 to DISABLE sweeper eviction entirely — health-checks still
// run and log, but a sandbox is never auto-stopped on transient health
// failures (parity with SANDBOX_KEEPALIVE_FAIL_LIMIT). Default 0 (disabled).
export const SANDBOX_SWEEPER_EVICT_AFTER_FAILURES = envInt("SANDBOX_SWEEPER_EVICT_AFTER_FAILURES", 0);
// Enables the periodic multi-node sweeper that reclaims GPU clusters left after
// a session delete (`keepalive === false` and `sessionDeleted === true` on
// `hands.<sid>`). Ordinary idle parks cascade from destroyHands instead; this
// path covers session-delete parks where no next message will reclaim. Set <=0
// to disable the sweeper. The numeric magnitude is not an idle wait: eligibility
// no longer compares wall-clock idle age.
export const MULTI_NODE_IDLE_RECLAIM_MS = envInt("MULTI_NODE_IDLE_RECLAIM_MS", 5 * 60 * 1000);
// How often that sweep runs. Configurable because it carries a hard constraint:
// it MUST stay below BRAIN_REGISTRY_TTL_MS.
//
// A handle parked by a session delete is the only route left to that session's GPU
// clusters, and how long it survives is not uniform. A parked READY handle is
// re-put by every keepalive tick -- collectTargets refreshes idle entries rather
// than pinging them -- so it lasts until SANDBOX_IDLE_REUSE_MS. A parked PENDING
// handle gets no refresh, since that path takes only READY entries, and neither
// does anything when keepalive is switched off. Those two live exactly one bucket
// TTL, so the sweep has to come round inside that or the entry expires unseen and
// the whole fallback is gone, silently, leaving the clusters to the workload's own
// timeout. The shortest lifetime is what this has to fit under, not the longest.
// Left at the same value as the TTL the margin would be zero; the default is
// deliberately well under it. validateStartupConfig checks the inequality at boot,
// because a deployment that tunes the TTL down has no other way to find out.
export const MULTI_NODE_SWEEPER_INTERVAL_MS = envInt(
  "MULTI_NODE_SWEEPER_INTERVAL_MS",
  2 * 60 * 1000,
);

// --- Sub-agent budgets (ported from Claw V1) ---
// SUB_AGENT_MAX_TURNS: upper bound on turns inside a sub-agent. 0 disables
// the `task` tool entirely (sub-agents unavailable).
export const SUB_AGENT_MAX_TURNS = envInt("SUB_AGENT_MAX_TURNS", 0);
export const SUB_AGENT_MAX_CONCURRENT = envInt("SUB_AGENT_MAX_CONCURRENT", 4, { min: 1, max: 16 });
export const SUB_AGENT_MAX_DEPTH = envInt("SUB_AGENT_MAX_DEPTH", 1);
// SUB_AGENT_MODELS: the models a `task` call may name for its sub-agent, besides
// the run's own (comma-separated; empty: a sub-agent always runs on the run's
// model, and `task` offers no choice). SUB_AGENT_EXPLORE_MODEL: what an
// `explore` or `readonly` sub-agent runs on when the call names none -- a
// cheaper model for reading and searching; empty: the run's model. It is one of
// SUB_AGENT_MODELS by construction (added to the list when absent), so the
// default is never a model the call itself could not have named.
export const SUB_AGENT_EXPLORE_MODEL = env("SUB_AGENT_EXPLORE_MODEL").trim();
export const SUB_AGENT_MODELS: ReadonlyArray<string> = [...new Set([
  ...env("SUB_AGENT_MODELS").split(",").map((m) => m.trim()).filter(Boolean),
  ...(SUB_AGENT_EXPLORE_MODEL ? [SUB_AGENT_EXPLORE_MODEL] : []),
])];
// Block sub-agent dispatches whose prompt is dominated by skill-file reads.
// The dispatch is rejected with an error message instructing the agent to
// use the direct `read` tool. Mitigates a recurring pattern where Opus
// wraps multi-file skill reads in explore sub-agents, paying 4-7 LLM turns
// per dispatch + final_text truncation that triggers re-dispatches
// (validated regression: a session took 14 min vs ~2 min via direct read).
// Disable by setting BRAIN_BLOCK_SKILL_SUBAGENTS=false if it bites.
export const BRAIN_BLOCK_SKILL_SUBAGENTS = envBool("BRAIN_BLOCK_SKILL_SUBAGENTS", true);

// --- In-flight sandbox rebuild (agent-loop recovery) ---
// When the Hands MCP client surfaces N consecutive network errors within a
// single task, the loop destroys the dead workload and creates a fresh one,
// then resumes the LLM interaction. Prevents the LLM from burning turns on
// inevitable tool failures after a sandbox dies mid-task.
export const SANDBOX_REBUILD_THRESHOLD = envInt("SANDBOX_REBUILD_THRESHOLD", 3);
export const SANDBOX_REBUILD_MAX_PER_TASK = envInt("SANDBOX_REBUILD_MAX_PER_TASK", 3);

/**
 * Recoveries per task that did not replace the sandbox, before the loop stops
 * trying.
 *
 * Separate budget from SANDBOX_REBUILD_MAX_PER_TASK because the two bound
 * different risks. A rebuild is expensive and destructive, so three per task is
 * generous; renewing a transport is neither, but repeating it forever against a
 * sandbox that never comes back is how a run burns its whole turn budget while
 * reporting progress. The counter resets whenever a sandbox tool call
 * subsequently succeeds, so a long run that blips occasionally is unaffected --
 * only repetition without progress reaches the cap.
 */
export const SANDBOX_RECOVERY_MAX_PER_TASK = envInt("SANDBOX_RECOVERY_MAX_PER_TASK", 3);

/**
 * Whether a container that is alive with a dead Hands may have Hands started
 * again in place, instead of being destroyed and rebuilt.
 *
 * On by default because the alternative loses the contents of a live container:
 * a Hyperloom or GPU job holding that pod dies with it, and the MCP server
 * being gone says nothing about that job. Restarting in place is also far
 * cheaper -- the binary is already in the container from the first bootstrap.
 * Turn it off to get the old behaviour of rebuilding whenever MCP cannot be
 * reached -- but only where a rebuild is on the table at all, which is a task
 * attaching to the session. A task already running against a container the
 * probe confirms is alive never replaces it, switch off or on: that trade
 * destroys work that is still running in order to repair a tool server, so
 * the run reports the failure and ends instead.
 */
export const SANDBOX_HANDS_RESTART_ENABLED = envBool("SANDBOX_HANDS_RESTART_ENABLED", true);

/**
 * Health poll after restarting Hands in place: 10 * 2s = 20s.
 *
 * Much shorter than the 120s the create path allows, because the two wait for
 * different things. A cold sandbox may be downloading a 90MB binary; a restart
 * runs one that is already in the container, so anything beyond a few seconds
 * means it is not coming up, and this poll sits on the tool-batch path where a
 * two-minute stall would cost more than the rebuild it is trying to avoid.
 */
// At least one: zero tries SIGKILLs a live Hands and then never asks whether
// the replacement came up, which reports failure for every restart that works.
export const SANDBOX_HANDS_RESTART_MAX_TRIES = envInt(
  "SANDBOX_HANDS_RESTART_MAX_TRIES", 10, { min: 1 },
);
export const SANDBOX_HANDS_RESTART_INTERVAL_MS = envInt(
  "SANDBOX_HANDS_RESTART_INTERVAL_MS", 2000, { min: 1 },
);
/**
 * Wall clock for kill + bootstrap only. Health polling is separate
 * (SANDBOX_HANDS_RESTART_MAX_TRIES * INTERVAL).
 *
 * Longer than the 8s probe: this path has to start a process, not just run
 * `true`. Shorter than the create-path 150s bootstrap: the binary is already
 * in the container, and this sits on the tool-batch path.
 */
export const SANDBOX_HANDS_RESTART_EXEC_DEADLINE_MS = envInt(
  "SANDBOX_HANDS_RESTART_EXEC_DEADLINE_MS",
  45_000,
  // Below a second there is no room for the kill to land before the deadline
  // fires, so every restart is abandoned and none can succeed.
  { min: 1_000 },
);

// --- Conversation compaction trigger ---
// Auto-compaction collapses old turns into a summary when a single turn's
// cumulative input_tokens crosses this threshold. AMD's LiteLLM gateway
// publishes claude-opus-4-7 with max_input_tokens=1_000_000 (verified live:
// a single 560K-input request completed end-to-end without truncation).
//
// Default of 850K leaves ~150K headroom for the *fallback* path: if the
// summarizer call itself fails, the loop continues with the un-compacted
// history, so the next turn must still fit under 1M after appending the
// current turn's assistant + tool_results (~30K) and the next user input.
// The compaction summarizer call is independently safe because it
// truncates middleText to 600K chars (~170K tokens) before sending.
//
// Set to 120000 (legacy 200K-window default) via env if the deployment
// later switches to a model whose effective context is back at 200K.
export const COMPACTION_TRIGGER_INPUT_TOKENS = envInt("COMPACTION_TRIGGER_INPUT_TOKENS", 850_000);

// --- Prompt cache ---
/**
 * Lifetime of the cache entries Brain writes, "5m" or "1h".
 *
 * "1h" by default because of what this deployment's agents actually do between
 * requests. The babysitter tasks that motivated this run `sleep 300` inside a
 * single tool call, so the gap between the request that emits the sleep and
 * the one that reads its result is over five minutes every cycle -- the one
 * request in three that a 5-minute entry cannot survive, and the most
 * expensive one, since it is the full conversation that gets re-written rather
 * than read. Measured against the live gateway: a 1h marker writes a real
 * `ephemeral_1h` entry, needs no beta header, is not silently downgraded to
 * 5m, and is still readable seven minutes later. The 2x write premium buys
 * roughly 9x against today's cost where 5m buys about 2x.
 *
 * "5m" is the escape hatch if a gateway ever starts refusing the ttl field.
 */
export type PromptCacheTtl = "5m" | "1h";
function resolvePromptCacheTtl(): PromptCacheTtl {
  const configured = env("LLM_CACHE_TTL");
  if (configured === "5m" || configured === "1h") return configured;
  if (configured) {
    settingProblems.push(`LLM_CACHE_TTL=${configured} is not "5m" or "1h"; using 1h`);
  }
  return "1h";
}
export const LLM_CACHE_TTL: PromptCacheTtl = resolvePromptCacheTtl();

/**
 * Response headers to carry into the cache-loss log, lowercased, comma-separated.
 *
 * `claw_brain_llm_cache_entry_lost_total` can say a read was lost and cannot say
 * which upstream lost it. Every deployment reaches the model through something
 * -- a gateway, a proxy, a cloud API front door -- and when a cache entry does
 * not come back, the first question is whether the turn that wrote it and the
 * turn that missed it were served by the same backend. Nothing in the request
 * can answer that; only the response can.
 *
 * An allowlist rather than a header name baked in, because the header that
 * identifies a backend is a property of the deployment, not of Claw: it is
 * `x-litellm-model-id` behind one proxy, a gateway request id behind
 * another, a plain `request-id` when talking to the provider directly.
 *
 * An allowlist rather than capturing everything, because response headers carry
 * credentials -- echoed authorization, set-cookie -- and this value is logged.
 * Naming what you want is the difference between a diagnostic and a leak.
 *
 * Empty by default: off, no capture, no allocation, no log field.
 */
/**
 * Header names an operator may ask to have captured off an LLM response.
 *
 * Two kinds of entry are rejected outright rather than filtered quietly at
 * request time, because both are configuration mistakes and both are worse
 * than they look:
 *
 * A name that is not a valid HTTP token makes `Headers.get()` throw. That call
 * happens inside the fetch wrapper, after the response has already arrived, so
 * a typo here does not degrade a diagnostic -- it turns every successful LLM
 * request into a failure.
 *
 * A name that carries a credential turns the diagnostic into the leak it was
 * written to avoid. The captured value is logged, and `authorization` is
 * usually echoed straight back by a gateway. Naming what you want is the whole
 * safety property of an allowlist, and it is not a property if the list may
 * name the Authorization header.
 *
 * Failing at boot rather than dropping the bad entry: a silently ignored name
 * looks exactly like a gateway that does not send that header, so the operator
 * debugs the gateway instead of their own typo.
 */
const HTTP_TOKEN_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
/**
 * Names that carry a credential but do not read as one word-by-word, so
 * `isSensitiveKey` cannot see them: `cookie` is in its word list, but
 * `authorization` as a whole header name and the various `www-authenticate`
 * spellings are header-specific.
 *
 * The word-level predicate does the rest, and doing it that way is the point:
 * a fixed list only ever rejects the names someone thought of, and
 * `x-client-secret`, `x-access-token` and `x-goog-api-key` are exactly the
 * ones that get thought of second. Sharing the predicate with the redactor
 * also means a credential word added for one is added for both.
 */
const CREDENTIAL_HEADERS: ReadonlySet<string> = new Set([
  "authorization", "proxy-authorization", "www-authenticate", "proxy-authenticate",
  "x-amz-security-token", "x-csrf-token", "x-xsrf-token",
]);

export function assertDiagnosableHeaderName(name: string): void {
  if (!HTTP_TOKEN_RE.test(name)) {
    throw new Error(
      `LLM_DEBUG_RESPONSE_HEADERS contains ${JSON.stringify(name)}, which is not a valid `
      + `HTTP header name. Reading it would throw on every response.`,
    );
  }
  // Header names are case-insensitive on the wire, so the list has to be
  // compared case-insensitively too. The env parse lowercases before calling
  // here, which hid it: this predicate is exported and is the thing a caller
  // reaches for, and `WWW-Authenticate` walked straight past a set that only
  // holds `www-authenticate`. isSensitiveKey lowercases on its own, which is
  // why the names it covers were never exposed to this.
  const lowered = name.toLowerCase();
  if (CREDENTIAL_HEADERS.has(lowered) || isSensitiveKey(name)) {
    throw new Error(
      `LLM_DEBUG_RESPONSE_HEADERS names ${JSON.stringify(name)}, which carries a credential. `
      + `Captured headers are logged; pick a header that identifies the upstream instead.`,
    );
  }
}

export const LLM_DEBUG_RESPONSE_HEADERS: ReadonlyArray<string> = (() => {
  const names = env("LLM_DEBUG_RESPONSE_HEADERS")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  for (const name of names) assertDiagnosableHeaderName(name);
  return names;
})();


/**
 * Turns off client-side cache breakpoints entirely.
 *
 * The provider already disables itself for the rest of a session when the
 * gateway rejects a marker, so this is not the first line of defence -- it is
 * the one an operator can reach without a code change when the failure is
 * something the latch does not recognise. Rolling restart, not a live flip:
 * every constant in this file is read once at import.
 */
export const PROMPT_CACHE_ENABLED = envBool("PROMPT_CACHE_ENABLED", true);

/**
 * What is behind an OpenAI-shaped endpoint, stated by the operator.
 *
 * Two dialects share one slot on that wire. A gateway forwarding to Anthropic
 * models reads `cache_control` inside a content part; genuine OpenAI reads
 * `prompt_cache_breakpoint` and caches automatically besides. Sending the
 * wrong one is not symmetric with sending none, so this is not guessed.
 *
 * And it cannot be guessed from the URL, which is the whole reason it is a
 * setting: OPENAI_BASE_URL falls back to ANTHROPIC_BASE_URL above, so on this
 * very deployment both backends can present the same string.
 *
 * Default "native" because that is the safe half of a wrong guess. Wrong
 * toward native costs money on a gateway that would have honoured markers --
 * visible immediately in claw_brain_llm_cache_turns_total{state="miss"}.
 * Wrong toward anthropic puts an unrecognised key in the body of every request
 * to a real OpenAI endpoint, and an endpoint that rejects it fails the run.
 * Losing money loudly beats failing quietly.
 *
 * Read only when LLM_API_STYLE is "openai"; the Anthropic path declares its
 * backend by being that path. Refused values land in settingProblems rather
 * than throwing, unlike LLM_API_STYLE: a wrong wire protocol fails every
 * request, so dying is honest there, but a mistyped cost knob must not be able
 * to stop a pod from booting.
 */
export type LlmCacheStyle = "off" | "anthropic" | "native";
function resolveLlmCacheStyle(): LlmCacheStyle {
  const configured = env("LLM_CACHE_STYLE");
  if (configured === "off" || configured === "anthropic" || configured === "native") return configured;
  if (configured) {
    settingProblems.push(`LLM_CACHE_STYLE=${configured} is not "off", "anthropic" or "native"; using off`);
  }
  // Off by default. Markers on this wire are a claim about an endpoint that
  // cannot be interrogated, and a wrong claim is REFUSED rather than merely
  // uncached -- so a default that sends something spends a failed request and
  // a probe on the first markable turn of every session, on every deployment
  // that never chose a dialect. A log line that fires once per session cannot
  // report a regression.
  return "off";
}
export const LLM_CACHE_STYLE: LlmCacheStyle = resolveLlmCacheStyle();

/**
 * True when the deployment has said the OpenAI-shaped endpoint reads Anthropic
 * cache markers, i.e. when Brain should place `cache_control` on that wire.
 */
export const OPENAI_CACHE_MARKERS =
  LLM_API_STYLE === "openai" && PROMPT_CACHE_ENABLED && LLM_CACHE_STYLE !== "off";

/**
 * The OPENAI_BASE_URL fallback fired: the deployment selected the OpenAI wire
 * protocol and never set a URL for it, so chat/completions is pointed at
 * whatever ANTHROPIC_BASE_URL names -- in this fleet, a gateway serving
 * Anthropic models. That is the configuration in which leaving
 * LLM_CACHE_STYLE at "native" silently pays full price on every request, so it
 * is worth saying out loud at boot rather than discovering on a bill.
 */
export function openAiBaseUrlFellBack(): boolean {
  return LLM_API_STYLE === "openai" && !env("OPENAI_BASE_URL") && Boolean(ANTHROPIC_BASE_URL);
}


// --- MCP connections (clients/mcp-pool.ts) ---
// Keep a run's MCP connections open after it ends and reuse them for the same user's next turn, keyed by the user, the
// server's name and its whole spec (credentials included): two users never share one. false: every turn opens and closes its own.
export const MCP_POOL_ENABLED = envBool("MCP_POOL_ENABLED", true);
// A pooled connection nobody used for this long is closed.
export const MCP_POOL_IDLE_MS = envInt("MCP_POOL_IDLE_MS", 600_000, { min: 1_000 });
// How long a turn waits for its MCP servers (connected side by side) before the model is called. A server not ready by
// then is left out of that turn, said to the model, logged as mcp_client.connect_deferred, and keeps connecting for the
// next turn. 0: wait for every server however long it takes.
export const MCP_CONNECT_BUDGET_MS = envInt("MCP_CONNECT_BUDGET_MS", 2_000, { min: 0 });
// How long a turn waits for a server it cannot work without (`connectPlatformMcp`'s `required`, `requiredMcpServers`): the review
// tools of a review session, whose turn has nothing else to do, and Claw's own assistant server, through which alone an assistant
// turn speaks to the user. A cold connection can take longer than MCP_CONNECT_BUDGET_MS, and a review run
// without its tools ends having done nothing. Never shorter than MCP_CONNECT_BUDGET_MS. 0: wait for it however long it takes.
export const MCP_REQUIRED_CONNECT_BUDGET_MS = envInt("MCP_REQUIRED_CONNECT_BUDGET_MS", 30_000, { min: 0 });

// --- LLM streaming timeouts (SSE-style response body) ---
// Aligned to LiteLLM gateway's read=600s to avoid client-side aborts that
// the upstream proxy would still consider in-flight. Long prefill on big
// prompts (>500K tokens) can legitimately take 90s+ before the first
// SSE event arrives — the previous 90s idle cap killed those streams
// prematurely and surfaced as STREAM_TRUNCATED stop_reason=null.
export const STREAM_FIRST_BYTE_TIMEOUT_MS = envInt("STREAM_FIRST_BYTE_TIMEOUT_MS", 600_000);
// Max idle gap between two consecutive stream chunks after the first byte.
// Reset on every chunk received. While a tool call's input is being written the
// API sends nothing until the call is whole (llm/anthropic-provider.ts), so a
// tool block gets the larger of this and STREAM_FIRST_BYTE_TIMEOUT_MS.
export const STREAM_IDLE_TIMEOUT_MS = envInt("STREAM_IDLE_TIMEOUT_MS", 600_000);

// --- fetch retry timeouts (three-layer guard used by infra/retry.ts) ---
// Headers:  connect + send + first byte of response headers.
// BodyIdle: after headers, max silence between streamed body chunks.
// Total:    absolute wall-clock upper bound for the whole request.
// All three are aligned to LiteLLM gateway's 600s read/write/pool budget.
export const FETCH_HEADERS_TIMEOUT_MS = envInt("FETCH_HEADERS_TIMEOUT_MS", 600_000);
export const FETCH_BODY_IDLE_TIMEOUT_MS = envInt("FETCH_BODY_IDLE_TIMEOUT_MS", 600_000);
export const FETCH_TOTAL_TIMEOUT_MS = envInt("FETCH_TOTAL_TIMEOUT_MS", 600_000);

// --- Web Search ---
export type WebSearchProviderType = "anthropic" | "tavily" | "brave" | "serper" | "duckduckgo" | "disabled";
export const WEB_SEARCH_PROVIDER = env("WEB_SEARCH_PROVIDER", "disabled") as WebSearchProviderType;
export const WEB_SEARCH_FALLBACK = env("WEB_SEARCH_FALLBACK", "");
export const WEB_SEARCH_MAX_USES = envInt("WEB_SEARCH_MAX_USES", 8);
export const TAVILY_API_KEY = env("TAVILY_API_KEY");
export const BRAVE_API_KEY = env("BRAVE_API_KEY");
export const SERPER_API_KEY = env("SERPER_API_KEY");
// The search key is the Brain's alone: read once and taken out of the
// environment for the reason BRAIN_CHECKPOINT_KEY is, so no `<NAME>`
// placeholder in an MCP config can expand it and no child process inherits it.
delete process.env.TAVILY_API_KEY;
delete process.env.BRAVE_API_KEY;
delete process.env.SERPER_API_KEY;
export const WEB_SEARCH_MODEL = env("WEB_SEARCH_MODEL", "");
export const WEB_SEARCH_FORCE_TOOL = envBool("WEB_SEARCH_FORCE_TOOL", true);
export const WEB_SEARCH_DOMAIN_DENYLIST = env("WEB_SEARCH_DOMAIN_DENYLIST", "");

// --- Web Fetch ---
export const WEB_FETCH_ENABLED = envBool("WEB_FETCH_ENABLED", false);

/**
 * Brain's built-in web tools on this deployment, each on its own: web_search with a search provider, web_fetch with WEB_FETCH_ENABLED.
 * The tools a turn is offered (`tools/router.ts`) and the ones Brain names to Claw's assistant server (`clients/mcp.ts`, so that what
 * the assistant says it can look up is what it has) are both this list.
 */
export function builtinWebTools(provider: string = WEB_SEARCH_PROVIDER, fetch: boolean = WEB_FETCH_ENABLED): string[] {
  return [...(provider !== "disabled" ? ["web_search"] : []), ...(fetch ? ["web_fetch"] : [])];
}
export const BUILTIN_WEB_TOOLS: readonly string[] = builtinWebTools();
export const WEB_FETCH_MAX_BYTES = envInt("WEB_FETCH_MAX_BYTES", 10 * 1024 * 1024);
export const WEB_FETCH_MAX_OUTPUT_CHARS = envInt("WEB_FETCH_MAX_OUTPUT_CHARS", 50_000);
export const WEB_FETCH_DOMAIN_DENYLIST = env("WEB_FETCH_DOMAIN_DENYLIST", "");
export const WEB_FETCH_TIMEOUT_MS = envInt("WEB_FETCH_TIMEOUT_MS", 60_000);
export const WEB_FETCH_SUMMARIZE = envBool("WEB_FETCH_SUMMARIZE", true);
export const WEB_FETCH_SUMMARIZE_MODEL = env("WEB_FETCH_SUMMARIZE_MODEL", "claude-3-5-haiku-latest");
// The model that judges a research report's citations before it is delivered (`tools/cite-check.ts`). Blank (the default): the one
// that summarizes fetched pages, WEB_FETCH_SUMMARIZE_MODEL. A judge that is too strict marks supported findings unverified.
export const CITE_CHECK_MODEL = env("CITE_CHECK_MODEL", "");
export const WEB_FETCH_CACHE_TTL_MS = envInt("WEB_FETCH_CACHE_TTL_MS", 15 * 60 * 1000);
export const WEB_FETCH_CACHE_MAX_BYTES = envInt("WEB_FETCH_CACHE_MAX_BYTES", 50 * 1024 * 1024);

// --- Workspace per-message immutable archive ---
// /workspace itself is ALWAYS synced to S3 at the end of each completed task
// (top-level layout under `users/<uid>/sessions/<sid>/`) — it's the round-trip
// counterpart of syncWorkspaceFromS3 used during sandbox rehydrate, so it must
// run unconditionally for artifact persistence and cross-sandbox continuity.
//
// This flag only gates the additional per-message immutable archive: after the
// sync, server-side CopyObject the top-level keys into `claw-<messageId>/`
// for historical traceability. Zero body transfer (S3 metadata op) but it
// duplicates storage — disabled by default since most deployments don't need
// historical snapshots. The SIGTERM checkpoint path is independent of this
// flag (it serves recovery, not user-facing artifacts).
export const BRAIN_WORKSPACE_SNAPSHOT_ENABLED = envBool("BRAIN_WORKSPACE_SNAPSHOT_ENABLED", false);

// --- Todo Write ---
export const TODO_WRITE_ENABLED = envBool("TODO_WRITE_ENABLED", true);

// --- Deliver File ---
// `deliver_file`: the agent hands a workspace file to the user as a download
// (tools/deliver-file.ts). The cap is what Hands reads into memory to upload it.
// Off by default in kubernetes mode: the download answers only an interactive sign-in
// (a SaFE cookie or an identity-provider token), and a BYOK key is not one because the
// sandbox holds the same key. Turn it on there when users sign in with identity tokens.
export const DELIVER_FILE_ENABLED = envBool("DELIVER_FILE_ENABLED", !isKubernetesMode());
export const DELIVER_FILE_MAX_BYTES = envInt("DELIVER_FILE_MAX_BYTES", 100 * 1024 * 1024, { min: 1 });

// --- Plan Mode ---
export const EXIT_PLAN_MODE_ENABLED = envBool("EXIT_PLAN_MODE_ENABLED", true);

// --- Ask User Question ---
export const ASK_USER_QUESTION_ENABLED = envBool("ASK_USER_QUESTION_ENABLED", false);
export const ASK_USER_QUESTION_TIMEOUT_MS = envInt("ASK_USER_QUESTION_TIMEOUT_MS", 600_000);

// --- A2A client (the a2a_call tool) ---
// Off by default: the tool is not offered to the model and a call is refused. The peers it may
// reach are the operator's A2A_AGENTS (clients/a2a.ts); this switch is the operator's decision that
// this deployment calls other agents at all.
export const A2A_CLIENT_ENABLED = envBool("A2A_CLIENT_ENABLED", false);
// A streamed call gives up waiting (without failing the peer's task) after this long with no event,
// and after A2A_STREAM_MAX_MS in all, or when the run's own budget is nearly spent, whichever is first.
export const A2A_STREAM_IDLE_TIMEOUT_MS = envInt("A2A_STREAM_IDLE_TIMEOUT_MS", 120_000, { min: 1_000, max: 3_600_000 });
export const A2A_STREAM_MAX_MS = envInt("A2A_STREAM_MAX_MS", 600_000, { min: 1_000, max: 7_200_000 });

// --- Background Shell ---
export const BG_SHELL_ENABLED = envBool("BG_SHELL_ENABLED", false);
/**
 * Background work that finishes in an idle sandbox (no turn running) wakes the
 * session: the keepalive sweep, which already watches that sandbox's jobs, asks
 * the API for a turn that reports the result (api sessions/wake.ts). Off by
 * default: each wake is a model turn the user did not send.
 */
export const BACKGROUND_WORK_WAKE_ENABLED = envBool("BACKGROUND_WORK_WAKE_ENABLED", false);

/**
 * The foreground command ceiling, for describing the bash tool to the model.
 *
 * Enforcement is in Hands, which is where the process actually runs, so the
 * schema and the sandbox have to state one number. That number is this setting
 * held under the MCP hard cap by `toolTimeoutCeilingSec`, and the held one is
 * what travels to Hands as `BASH_MAX_TIMEOUT_SEC`: forwarding the setting
 * itself left the schema promising 3540s against a sandbox honouring 36000.
 * It travels with the rest of the sandbox env for the same reason
 * `BG_SHELL_ENABLED` does: two sides disagreeing about a limit is worse than
 * either value on its own.
 *
 * 120s is the right ceiling only where long work has another route. That route
 * is `run_in_background` plus `wait`, which BG_SHELL_ENABLED turns off, and with
 * it off a 120s ceiling means no command over two minutes can run at all -- most
 * builds, most test suites, every training run. So the default follows the
 * escape hatch rather than standing alone: 120s where the hatch exists, and the
 * ten hours this replaces where it does not. An operator who sets the variable
 * gets exactly that number either way.
 *
 * The 120s is not an arbitrary two minutes. It is the foreground ceiling in the
 * handover constraint the Hands-side comment derives -- ceiling <= checkpoint
 * and sync budget < graceful shutdown, 300s in the chart -- which is what makes
 * "every foreground command the previous owner started has ended" true when a
 * run moves to another replica. With the escape hatch off, the ten-hour ceiling
 * does not satisfy it: the window in which two replicas can both be driving one
 * workspace is as wide as the ceiling. That is the trade the hatch buys, and it
 * is why the chart documents the pairing beside the feature flag.
 *
 * The short ceiling is 100s, not 120s, because one foreground command is one
 * HTTP request to Hands whose reply is written only when the command ends, and
 * the sandbox Router's port proxy gives up on response headers at 120s with a
 * 502 "sandbox service unreachable on port 9100". A command granted 120s met
 * that limit before its own: the agent was told its sandbox was unreachable,
 * lost the output, and the command went on running with nothing able to reach
 * it. For the same reason the long ceiling does not apply where Hands is
 * reached through that proxy (SANDBOX_HANDS_VIA_ROUTER): no command there can
 * outlive 120s whatever it is granted, so granting more only turns a timeout
 * the agent can read into a 502 it cannot. A `wait` has to fit under the same
 * limit.
 */
export const BASH_FOREGROUND_MAX_SEC = envInt(
  "BASH_MAX_TIMEOUT_SEC",
  BG_SHELL_ENABLED || handsBehindRouterProxy() ? 100 : 36_000,
  // A ceiling of zero or less is not "no limit". At zero the RPC deadline this
  // now builds collapses to the transport slack alone, one minute for every
  // command whatever it asked for; below minus the slack it goes negative,
  // which the MCP client treats as already expired. Refused so a typo shows up
  // at startup instead of as every bash call failing on its first tick.
  { min: 1 },
);

/**
 * How long a drain (SIGTERM) lets a tool call that is already in flight finish
 * before it is cut, in milliseconds.
 *
 * The handover argument above ("every foreground command the previous owner
 * started has ended") was only true by killing the command: the drain aborted
 * every run at once, Hands killed the command with its request, and the run
 * resumed on another replica told the call was interrupted. The model then said
 * so in the chat and ran the command again -- one legacy chat turn
 * was cut twice by one brain rollout and ran its command three times. Letting
 * the call finish puts its real result in the turn journal, and the resumed run
 * answers it from there, so the model never learns of the restart.
 *
 * The foreground ceiling plus 20 s of transport slack, held at 180 s: with the
 * SIGTERM path's own budget (about 93 s, SIGTERM_PENDING_SYNC_WAIT_MS) it fits
 * inside the chart's 300 s terminationGracePeriodSeconds. A call that is still
 * running then is cut as before. Zero restores the old behaviour.
 */
export const SIGTERM_TOOL_GRACE_MS = envInt(
  "SIGTERM_TOOL_GRACE_MS",
  Math.min((BASH_FOREGROUND_MAX_SEC + 20) * 1000, 180_000),
  // (180 s at most: with the SIGTERM path's own ~93 s and the preStop, more would outlast the 300 s grace)
  { min: 0, max: 180_000 },
);

/**
 * The default the model is told about, mirroring Hands' BASH_DEFAULT_TIMEOUT_SEC.
 *
 * Separate from the ceiling because the two only coincide at 100s: once the
 * ceiling is the ten-hour one, a schema that reports it as the default invites
 * every command to be planned as if it had ten hours.
 *
 * 100s rather than 120s for the reason the ceiling gives: a command left to the
 * default must be answered before a 120s response-header timeout in front of
 * Hands cuts the request.
 */
export const BASH_FOREGROUND_DEFAULT_SEC = envInt("BASH_DEFAULT_TIMEOUT_SEC", 100);

// Shared with Hands so the reap grace and the client deadline cannot diverge.
export const BG_SHELL_REAP_GRACE_MS = envInt(
  "BG_SHELL_REAP_GRACE_MS", 2_000, { min: 250, max: 60_000 },
);

/**
 * The ceiling on one `wait` call, mirroring Hands' WAIT_MAX_SEC.
 *
 * Not bound by the foreground ceiling's argument: a wait is not doing
 * anything, so abandoning one costs nothing and leaves nothing half-written.
 * What bounds it instead is the request that carries it (below).
 *
 * Brain needs the number because it builds the RPC deadline for the call, and
 * Hands clamps a larger `timeout_sec` to this without saying so. A deadline
 * built from the unclamped argument would leave the run waiting long after the
 * wait it is waiting on has returned. It travels to Hands with the sandbox env
 * for the same reason `BASH_MAX_TIMEOUT_SEC` does -- and, like it, only reaches
 * a sandbox created after the change: a reused one is still running the Hands
 * it was started with, so for a while the two sides do disagree, with Brain's
 * copy deciding only the deadline and the older Hands deciding the clamp.
 *
 * Refused below 1 for the same reason the foreground ceiling is: a wait whose
 * deadline is the transport slack alone is a wait that cannot wait.
 *
 * The default is under two minutes, not the half-hour it once was, because a
 * wait is answered by one HTTP request whose reply is written only when the
 * wait ends, and a proxy in front of Hands may cut a request that has sent
 * nothing for that long: the sandbox Router's port proxy gives up on response
 * headers at 120s. A 180s wait failed at exactly 120s as "sandbox service
 * unreachable", and the agent tore down a job that was running fine. Brain's
 * own deadline is built from this number and is never the shorter one, so the
 * ceiling has to sit under the proxy's limit; a longer wait is a series of
 * calls. Raise it only where nothing between Brain and Hands has such a limit.
 */
export const WAIT_MAX_SEC = envInt("WAIT_MAX_SEC", 100, { min: 1 });

/**
 * The default a `wait` that names no timeout gets, mirroring Hands'
 * WAIT_DEFAULT_SEC.
 *
 * Here for the same reason `BASH_DEFAULT_TIMEOUT_SEC` is: the schema states the
 * default as well as the cap, and stating one Hands does not use is how a model
 * comes to plan around a wait length nothing enforces. It travels with the rest
 * of the sandbox env so the number the schema names is the number that applies.
 */
// Equal to the ceiling by default: a default above it would be clamped on every call.
export const WAIT_DEFAULT_SEC = envInt("WAIT_DEFAULT_SEC", 100, { min: 1 });

// --- HITL ---
export const HITL_ENABLED = envBool("HITL_ENABLED", false);
export const HITL_AUTO_ALLOW = env("HITL_AUTO_ALLOW", "read,glob,grep,ls,load_skill,todo_write,web_search,save_memory,update_memory,recall_memory,forget_memory");
export const HITL_DECISION_TIMEOUT_MS = envInt("HITL_DECISION_TIMEOUT_MS", 300_000);
export const HITL_DECISION_DEFAULT = env("HITL_DECISION_DEFAULT", "allow");
/**
 * The plain-language summary added to a permissionRequest (agent/approval-explain.ts):
 * one short model call (on the run's own model unless HITL_SUMMARY_MODEL names another;
 * see below), never longer than this budget. On a
 * timeout or an error the request goes out without it; approval itself is unaffected.
 */
export const HITL_SUMMARY_ENABLED = envBool("HITL_SUMMARY_ENABLED", true);
export const HITL_SUMMARY_TIMEOUT_MS = envInt("HITL_SUMMARY_TIMEOUT_MS", 2_000, { min: 200, max: 10_000 });
/**
 * The model that writes that summary. Empty (the default) means the run's own model, as before.
 * A reasoning model with unbounded thinking cannot answer inside the budget, so a deployment names
 * a small, fast one here. The call still authenticates with the key the run itself uses (the
 * asking user's own key, or the platform key in proxy mode), so the tokens are billed exactly as
 * the run's are. A model that key may not call (401/403/404) leaves the card without a summary;
 * it never switches key.
 */
export const HITL_SUMMARY_MODEL = env("HITL_SUMMARY_MODEL", "").trim();
/**
 * Deployment-wide bash approval rules, a JSON list (see agent/bash-approval.ts).
 * Unset means none; set but unparsable holds every bash command.
 */
export const BASH_APPROVAL_RULES = process.env.BASH_APPROVAL_RULES;
/**
 * The built-in rules that hold GitHub writes made from the shell (agent/bash-approval-defaults.ts),
 * on unless set to false. They add to BASH_APPROVAL_RULES and to a plugin's rules, never replace them.
 */
export const BASH_APPROVAL_DEFAULTS_ENABLED = envBool("BASH_APPROVAL_DEFAULTS_ENABLED", true);

// --- Rules ---
export const RULES_ENABLED = envBool("RULES_ENABLED", false);
export const RULES_DIR = env("RULES_DIR", "/app/rules");

// --- Platform defaults ---
// Deployment-level skills and MCP servers mounted into every chat. The file is
// JSON ({"skills":[{"tool_id":N,"name"?:"x"}],"mcp_servers":{...}}); unset or
// unreadable means the feature is off and chats are built exactly as before.
export const PLATFORM_DEFAULTS_FILE = env("PLATFORM_DEFAULTS_FILE");
// Comma-separated hosts a marketplace tool's or a plugin's MCP server must name
// for its `<SAFE_API_KEY>` to expand to the caller's platform key, besides the
// origins the defaults file's own servers send `<SAFE_API_KEY>` to. Those servers
// are written by third parties at any URL; anywhere else the key expands to "".
export const MCP_PLATFORM_KEY_ALLOWED_HOSTS: ReadonlySet<string> = new Set(
  env("MCP_PLATFORM_KEY_ALLOWED_HOSTS").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean),
);
// Whether the file's `skills` apply. Off: only its MCP servers are mounted.
export const PROGRESSIVE_SKILLS_ENABLED = envBool("PROGRESSIVE_SKILLS_ENABLED", false);
// Where a turn's skill and MCP server hints go. Off (default): after the user's message, in the execution policy's
// placeholders, as always. On: in the system message, so the user's message is the last thing the model reads and the
// hints are part of the cached prefix. Affects every session; switch it on only after an evaluation shows no regression.
export const SKILL_HINTS_IN_SYSTEM = envBool("SKILL_HINTS_IN_SYSTEM", false);
// A canary for SKILL_HINTS_IN_SYSTEM: comma-separated user ids whose turns put the hints in the system message while the
// flag is off for everyone else, so the change can be measured on one identity on a live deployment before it is switched
// on for all. Empty (default): nobody. With SKILL_HINTS_IN_SYSTEM on it changes nothing.
export const SKILL_HINTS_IN_SYSTEM_USERS: ReadonlySet<string> = new Set(
  env("SKILL_HINTS_IN_SYSTEM_USERS").split(",").map((u) => u.trim()).filter(Boolean),
);
/** Whether this user's turn puts the skill and MCP hints in the system message: the flag, or the user is in the canary list. */
export function skillHintsInSystemFor(userId: string | undefined): boolean {
  return SKILL_HINTS_IN_SYSTEM || (!!userId && SKILL_HINTS_IN_SYSTEM_USERS.has(userId));
}
// Budget for the downloaded skill files (plugin skills and marketplace tool_ids
// skills) Brain keeps in memory between turns, so a skill version is fetched once
// per process instead of once per turn (see tools/skill-cache.ts). Counted as
// content bytes plus a fixed price per file and per skill. 0 turns it off.
export const SKILL_CACHE_MAX_BYTES = envInt("SKILL_CACHE_MAX_BYTES", 64 * 1024 * 1024, { min: 0 });
export const SAFETY_PREAMBLE_ENABLED = envBool("SAFETY_PREAMBLE_ENABLED", true);
