// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import { agentLoop, type TurnPool } from "./agent-loop.js";
import { fitShellSchemas, ToolRouter, INHERIT_MODEL, type WebToolServices } from "../tools/router.js";
import type { HandsClient } from "../clients/hands.js";
import type { HookRunner } from "./hooks.js";
import type { Message, ReasoningEffort, ToolSchema, EventCallback } from "@claw/protocol";
import type { RunIdentity } from "../tasks/run-identity.js";
import { filterToolSchemas, type ToolAllowlist } from "../tools/allowlist.js";
import type { CiteCheck } from "../tools/cite-check.js";
import { MEMORY_TOOLS } from "../tools/memory-tools.js";
import { SUB_AGENT_EXPLORE_MODEL, SUB_AGENT_MODELS } from "../config.js";
import { modelRefusalStatus } from "./summary-completer.js";
import { metrics } from "../infra/metrics.js";
import pino from "pino";
import { randomUUID } from "node:crypto";

const logger = pino({ name: "sub-agent" });

/**
 * Permission profiles. Each profile is a *whitelist* of tool base names the
 * sub-agent may see. The final list is always intersected with the parent's
 * schemas and has the global DENY_LIST applied (so sub-agents cannot write
 * to global knowledge or recurse into new sub-agents).
 *
 * "generalPurpose" deliberately does NOT include `task` — recursion depth is
 * controlled centrally in agentLoop via the `depth` option.
 */
export const SUBAGENT_TYPES = ["explore", "readonly", "shell", "generalPurpose"] as const;
export type SubagentType = typeof SUBAGENT_TYPES[number];

const PROFILE_ALLOW: Record<SubagentType, string[] | "all"> = {
  explore:         ["read", "grep", "glob", "ls", "bash", "load_skill"],
  readonly:        ["read", "grep", "glob", "ls", "load_skill"],
  shell:           ["bash"],
  generalPurpose:  "all",
};

/**
 * Tools sub-agents never get, regardless of profile. They are either
 * Brain↔Hands plumbing (upload/download) or break isolation (the memory tools
 * and save_skill write to global knowledge; task would allow uncontrolled
 * recursion beyond SUB_AGENT_MAX_DEPTH).
 */
const DENY_LIST = new Set([
  ...MEMORY_TOOLS,
  "save_skill",
  "task",
  "upload_to_s3",
  "download_from_s3",
  // Handing a file to the user is the main agent's to do: a sub-agent's events are folded away from the chat.
  "deliver_file",
]);

/** The profiles that only read and search: the ones a lighter default model is for. */
const READING_PROFILES = new Set<SubagentType>(["explore", "readonly"]);

/**
 * The model a `task` call's sub-agent runs on: the one the call names when the
 * deployment offers it (SUB_AGENT_MODELS), the run's own for INHERIT_MODEL,
 * else the reading default for a reading profile, else the run's own. A name
 * the deployment does not offer is refused rather than replaced, so the model
 * learns its choice did not happen.
 *
 * `fallback` is set only when the model is the reading default the call never
 * asked for: the gateway checks model access per key, so a key that cannot
 * reach the default must still get the sub-agent it got before, on the run's
 * own model.
 */
export function pickSubagentModel(
  requested: unknown,
  type: SubagentType,
  runModel: string,
  offered: ReadonlyArray<string> = SUB_AGENT_MODELS,
  readingDefault: string = SUB_AGENT_EXPLORE_MODEL,
): { model: string; fallback?: string } | { error: string } {
  if (requested === undefined || requested === null || requested === "") {
    if (READING_PROFILES.has(type) && readingDefault && readingDefault !== runModel) {
      return { model: readingDefault, fallback: runModel };
    }
    return { model: runModel };
  }
  if (requested === INHERIT_MODEL) return { model: runModel };
  if (typeof requested === "string" && (requested === runModel || offered.includes(requested))) {
    return { model: requested };
  }
  const choices = [...new Set([runModel, ...offered, INHERIT_MODEL])].join(", ");
  return { error: `Error: model ${JSON.stringify(String(requested)).slice(0, 80)} is not offered for sub-agents; choose one of: ${choices}, or omit it.` };
}

export interface RunSubagentOptions {
  /** Sub-agent identity, used for event tagging and log correlation. */
  subagentId?: string;
  description: string;
  prompt: string;
  subagentType?: SubagentType;
  /** Optional explicit tool whitelist (further narrows the profile). */
  allowedTools?: string[];

  // Wiring from the parent context.
  parentSchemas: ToolSchema[];
  hands: HandsClient;
  platformMcpClients?: Map<string, { sandbox?: boolean; tools?: ReadonlySet<string>; callTool: (name: string, args: Record<string, unknown>) => Promise<string> }>;
  /** Shared collector of Agent Sandbox environment values for this run. */
  sandboxValues?: import("../events/sandbox-values.js").SandboxValues;
  /** The names of the run's configured MCP servers, connected or not: all of them, and the Agent Sandbox's. */
  mcpServerNames?: { all: string[]; sandbox: string[] };
  /** The parent's approval gate: a sub-agent must not be a way around it. */
  hitl?: import("./hitl.js").HitlController;
  onEvent: EventCallback;
  signal?: AbortSignal;
  /** Parent agent-loop's ToolRouter. When supplied, the sub-agent's router is
   *  registered as a child so the parent's in-flight sandbox rebuild
   *  (`router.setHands(newHands)`) cascades to this sub too — otherwise an
   *  in-flight sub would keep using a dead HandsClient after the parent
   *  swapped its sandbox. */
  parentRouter?: { registerChild: (c: ToolRouter) => void; unregisterChild: (c: ToolRouter) => void };

  // LLM config (inherited from parent engine).
  model: string;
  /**
   * The model to run on instead when the gateway refuses `model` for this key
   * before the sub-agent has run a tool (pickSubagentModel's `fallback`).
   */
  fallbackModel?: string;
  effort?: ReasoningEffort;
  rollingCacheTtl?: "5m";
  apiUrl: string;
  apiKey: string;
  maxTurns: number;
  userId?: string;
  sessionId?: string;
  /** Depth of this sub-agent. The agent-loop decides whether `task` is exposed
   *  in the child's tools based on this value vs SUB_AGENT_MAX_DEPTH. */
  depth: number;
  /** Parent's HookRunner, forwarded so PreToolUse/PostToolUse fire in subs too. */
  hooks?: HookRunner;
  runIdentity?: RunIdentity;
  /** Web tool services from the parent, shared across sub-agents. */
  webToolServices?: WebToolServices;
  /**
   * The parent run's `tools_allowlist`. The parent's schemas are normally narrowed
   * by it already; applying it here as well keeps a sub-agent inside the list for
   * a caller that hands over schemas which were not, and it is forwarded to the
   * sub-agent's own loop for the calls that loop handles itself.
   */
  toolAllowlist?: ToolAllowlist | null;
  /** The parent run's `cite_check` (`tools/cite-check.ts`), forwarded so a sub-agent is no way around it. */
  citeCheck?: CiteCheck | null;
  /** The parent run's shared turn budget (`LoopOptions.turnPool`), forwarded so the sub-agent's turns are taken from it. */
  turnPool?: TurnPool;
}

export interface SubagentResult {
  subagent_id: string;
  subagent_type: SubagentType;
  finalText: string;
  turns: number;
  input_tokens: number;
  output_tokens: number;
  cache_read: number;
  cache_create: number;
  tool_calls: number;
  error_calls: number;
  elapsed_ms: number;
}

/**
 * Pick the effective tool schemas for this sub-agent: the parent's, narrowed by
 * the run's tools_allowlist first so that nothing below can widen them again.
 */
export function filterSchemas(
  parentSchemas: ToolSchema[],
  profile: SubagentType,
  explicitAllow?: string[],
  runAllowlist?: ToolAllowlist | null,
): ToolSchema[] {
  const profileAllow = PROFILE_ALLOW[profile];
  return fitShellSchemas(filterToolSchemas(parentSchemas, runAllowlist).filter((s) => {
    const name = s.name;
    // Universal deny.
    if (DENY_LIST.has(name)) return false;
    // If an explicit list is given, restrict to it.
    if (explicitAllow && !explicitAllow.includes(name)) return false;
    // Apply the profile. MCP tools (mcp__*) are always allowed under the
    // profile's semantic — they're namespaced and generally side-effect-
    // bounded by their own servers.
    if (profileAllow === "all") return true;
    if (name.startsWith("mcp__")) return true;
    return profileAllow.includes(name);
  }));
}

/**
 * Run a sub-agent: fresh messages, own budget, bubbled events tagged with
 * subagent_id so the frontend can indent / collapse them.
 *
 * Contract with the parent:
 *   - Returns only the final text as the tool result (alongside stats for the
 *     parent's own tool_stats rollup).
 *   - Shares the Hands sandbox (same /workspace) — writes are visible to the
 *     parent.
 *   - Does NOT share LLM conversation context — sub sees only `prompt`.
 */
export async function runSubagent(opts: RunSubagentOptions): Promise<SubagentResult> {
  const subagentId = opts.subagentId || `sub-${randomUUID().slice(0, 8)}`;
  const type: SubagentType = opts.subagentType && SUBAGENT_TYPES.includes(opts.subagentType)
    ? opts.subagentType
    : "generalPurpose";

  const schemas = filterSchemas(opts.parentSchemas, type, opts.allowedTools, opts.toolAllowlist);
  // Empty toolset → give the LLM a heads-up; don't hard-fail.
  if (!schemas.length) {
    logger.warn({ subagentId, type }, "sub-agent.no_tools_left");
  }

  const startedAt = Date.now();

  // Event bubbling: tag every event with subagent metadata before forwarding.
  let toolsRan = false;
  const bubble: EventCallback = async (evt) => {
    if (evt.type === "toolUsed") toolsRan = true;
    await opts.onEvent({
      ...evt,
      subagent_id: subagentId,
      subagent_type: type,
      subagent_depth: opts.depth,
    });
  };

  await bubble({
    type: "subagentStart",
    description: opts.description,
    prompt: opts.prompt.slice(0, 2000),
    tool_names: schemas.map((s) => s.name),
  });

  // Fresh tool router scoped to the allowed schemas. Since filterSchemas
  // already enforces DENY_LIST, route() will also refuse any leaked call.
  const router = new ToolRouter(opts.hands, opts.platformMcpClients || new Map(), opts.webToolServices);
  // A report a sub-agent delivers is checked as its parent's would be.
  router.citeCheck = opts.citeCheck ?? null;
  // Monkey-patch route() to enforce the sub-agent's whitelist even if the
  // LLM tries to call a tool outside the declared schemas.
  const allowedSet = new Set(schemas.map((s) => s.name));
  const origRoute = router.route.bind(router);
  router.route = async (
    name: string,
    input: Record<string, unknown>,
    signal?: AbortSignal,
  ) => {
    if (DENY_LIST.has(name) || !allowedSet.has(name)) {
      throw new Error(`sub-agent (${type}) denied tool: ${name}`);
    }
    return origRoute(name, input, signal);
  };

  // Subscribe to parent rebuilds: when the parent agent-loop swaps its hands,
  // this child router gets the same swap so in-flight sub tool calls hit the
  // new sandbox. Cleanup on completion to avoid keeping references alive.
  opts.parentRouter?.registerChild(router);

  const runOn = (model: string) => agentLoop([{ role: "user", content: opts.prompt } as Message], schemas, {
    model,
    effort: opts.effort,
    rollingCacheTtl: opts.rollingCacheTtl,
    apiUrl: opts.apiUrl,
    apiKey: opts.apiKey,
    maxTurns: opts.maxTurns,
    router,
    platformMcpClients: opts.platformMcpClients,
    sandboxValues: opts.sandboxValues,
    mcpServerNames: opts.mcpServerNames,
    onEvent: bubble,
    signal: opts.signal,
    userId: opts.userId,
    sessionId: opts.sessionId,
    // Sub-agents forbid further nesting (enforced by agent-loop via depth).
    depth: opts.depth,
    hooks: opts.hooks,
    hitl: opts.hitl,
    // Forwarded, never re-derived: these waits belong to the parent's run.
    runIdentity: opts.runIdentity,
    toolAllowlist: opts.toolAllowlist,
    ...(opts.turnPool ? { turnPool: opts.turnPool } : {}),
  });

  let result;
  let failed = false;
  try {
    try {
      result = await runOn(opts.model);
    } catch (err) {
      const status = modelRefusalStatus(err);
      const fallback = opts.fallbackModel;
      // Only before any tool ran: past that point a second run would repeat work.
      if (!fallback || fallback === opts.model || status === undefined || toolsRan || opts.signal?.aborted) throw err;
      logger.warn({ subagentId, type, model: opts.model, fallback, status }, "sub-agent.default_model_refused");
      metrics.onSubagentDefaultModelRefused(status);
      result = await runOn(fallback);
    }
  } catch (err: any) {
    failed = true;
    result = {
      finalText: `Sub-agent failed: ${err?.message || String(err)}`,
      turns: 0,
      tokenUsage: { input_tokens: 0, output_tokens: 0, cache_read: 0, cache_create: 0, turns: 0 },
      errorCount: 1,
      toolStats: { total_calls: 0, error_calls: 1, by_tool: {} },
      elapsedMs: Date.now() - startedAt,
    };
  } finally {
    opts.parentRouter?.unregisterChild(router);
  }

  await bubble({
    type: "subagentEnd",
    failed,
    turns: result.turns,
    final_text: result.finalText.slice(0, 2000),
    tool_stats: result.toolStats,
    token_usage: result.tokenUsage,
    elapsed_ms: result.elapsedMs,
  });

  return {
    subagent_id: subagentId,
    subagent_type: type,
    finalText: result.finalText,
    turns: result.turns,
    input_tokens: result.tokenUsage.input_tokens,
    output_tokens: result.tokenUsage.output_tokens,
    cache_read: result.tokenUsage.cache_read,
    cache_create: result.tokenUsage.cache_create,
    tool_calls: result.toolStats.total_calls,
    error_calls: result.toolStats.error_calls,
    elapsed_ms: result.elapsedMs,
  };
}
