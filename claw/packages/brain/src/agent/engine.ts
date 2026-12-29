// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import fs from "node:fs";
import { attachOrWrap } from "./attach-error.js";
import os from "node:os";
import path from "node:path";
import { HandsClient } from "../clients/hands.js";
import { fitShellSchemas, ToolRouter } from "../tools/router.js";
import {
  filterToolSchemas, forgetEarlierReads, parseReadTaint, parseToolAllowlist, parseToolsDenied, readTaintSources, withDeniedTools,
} from "../tools/allowlist.js";
import { parseCite } from "../tools/citations.js";
import { parseCiteCheck } from "../tools/cite-check.js";
import { bindCiteRevise, parseCiteRevise } from "../tools/cite-revise.js";
import { webCiteCheckPorts } from "../tools/web/cite-check-ports.js";
import { parseLogReads } from "../tools/log-reads.js";
import { agentLoop, type TurnPool } from "./agent-loop.js";
import { resolveToolIds } from "../tools/resolve.js";
import { marketplaceToolIds, pluginToolsHaveHooks, resolvePluginToolsFromMessage } from "../tasks/plugin-from-message.js";
import { loadRules } from "./rules.js";
import { bindRepo, renderRepoBlock, repoWithoutSandbox } from "../workspace/repo-binding.js";
import { collectCodeChange, prepareCodeChange, renderCodeChangeBlock, type CodeChangeContext, type CodeChangeState } from "../workspace/code-change.js";
import { sandboxUnavailableOf } from "../sandbox/errors.js";
import { repoSkillsToList } from "../workspace/repo-skills.js";
import { normalizeMcpConfigs, originsSendingPlaceholder } from "../clients/mcp-config.js";
import { withoutMcpIdentity } from "../clients/mcp-identity.js";
import { DEFAULT_BASH_APPROVAL_RULES } from "./bash-approval-defaults.js";
import { approvalPolicyFromMcp } from "./approval-policy.js";
import { decisionWaitMs, HitlController } from "./hitl.js";
import { bashApprovalFromEnvValue, bashApprovalPolicyFrom } from "./bash-approval.js";
import { DecisionDispatcher } from "../delivery/decision-dispatcher.js";
import { connectPlatformMcp, mcpUnavailableNote, trustsIdempotentHint } from "../clients/mcp.js";
import { MCP_POOL_DEFAULTS, McpConnectionPool } from "../clients/mcp-pool.js";
import { buildPrompt, buildProgressiveSkillHint, buildSkillAndMcpHints, listProgressiveSkills, renderSystemHints } from "./prompt.js";
import { loadPromptImages, promptContent } from "./prompt-images.js";
import { readObjectBounded } from "../workspace/s3-uploader.js";
import { SkillStore, LOAD_SKILL_TOOL } from "./skill-store.js";
import { userSkillsOf } from "./user-skills.js";
import { loadPlatformDefaults, resolveDefaultSkills, skillDescription, LazyDefaultSkills, type DefaultSkill } from "./platform-defaults.js";
import { metrics } from "../infra/metrics.js";
import { createAnthropicClient } from "../llm/anthropic-provider.js";
import { resolveRequestLlmKey } from "../llm/key-source.js";
import {
  isSafeRelativePath,
  uploadDirToSandbox,
  writeFileToSandbox,
  writeTextFileToSandbox,
} from "../sandbox/write.js";
import {
  ANTHROPIC_BASE_URL, ANTHROPIC_API_KEY, OPENAI_BASE_URL, OPENAI_API_KEY, LLM_API_STYLE,
  DEFAULT_MODEL, MAX_TURNS,
  WEB_SEARCH_PROVIDER, WEB_FETCH_ENABLED,
  BASH_APPROVAL_RULES, BASH_APPROVAL_DEFAULTS_ENABLED, ASK_USER_QUESTION_ENABLED, A2A_CLIENT_ENABLED,
  MCP_PLATFORM_KEY_ALLOWED_HOSTS, MCP_CONNECT_BUDGET_MS, MCP_REQUIRED_CONNECT_BUDGET_MS, MCP_POOL_ENABLED, MCP_POOL_IDLE_MS, PLATFORM_DEFAULTS_FILE, PROGRESSIVE_SKILLS_ENABLED, skillHintsInSystemFor, BG_SHELL_ENABLED,
} from "../config.js";
import { a2aApprovalHold } from "../clients/a2a.js";
import { WebSearchService, WebFetchService, SimpleSessionCostTracker } from "../tools/web/index.js";
import { isAgentSandboxServer, isReasoningEffort, namedUserSkills, parseCodeChangeTurn, type ExecuteRequest, type ExecuteResult, type EventCallback } from "@claw/protocol";
import type { CheckpointState, ExecuteExtras } from "./index.js";

/**
 * Turns already drawn from a requested review's pool in earlier attempts of this run: the checkpoint's
 * persisted `turn_pool_used`, or `turns_completed` as a floor for checkpoints written before that field existed.
 */
export function priorPoolTurnsUsed(ckpt: CheckpointState | undefined): number {
  if (!ckpt) return 0;
  const poolUsed = typeof ckpt.turn_pool_used === "number" && Number.isSafeInteger(ckpt.turn_pool_used) && ckpt.turn_pool_used >= 0
    ? ckpt.turn_pool_used : 0;
  const completed = typeof ckpt.turns_completed === "number" && Number.isSafeInteger(ckpt.turns_completed) && ckpt.turns_completed >= 0
    ? ckpt.turns_completed : 0;
  return Math.max(poolUsed, completed);
}
import { untheadedRunIdentity, type RunIdentity } from "../tasks/run-identity.js";
import { HookRunner, registryHasAny } from "./hooks.js";
import pino from "pino";
import { applyReviewProfileBackstop, isReviewProfile, REVIEW_SERVER_NAME, reviewProfileAllowlist, reviewTurnBudgetRefusal } from "./review-profile.js";

const logger = pino({ name: "agent-engine" });

/** This process's MCP connections, kept across turns per user and server spec (`clients/mcp-pool.ts`). */
const mcpPool = new McpConnectionPool({ ...MCP_POOL_DEFAULTS, idleMs: MCP_POOL_IDLE_MS });

/**
 * Agent engine: self-built agent loop calling the LLM directly (Anthropic
 * Messages or OpenAI Chat Completions, see ../llm/ and config.ts
 * LLM_API_STYLE for provider selection). No Claude/Agent SDK dependency.
 * All state is local (multi-user safe).
 */
/** `ExecuteRequest.stream_tool_text` as the loop takes it: the tool names it lists, or undefined for none or anything else. */
export function streamToolText(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const names = raw.filter((n): n is string => typeof n === "string" && n.trim() !== "" && n.length <= 200).map((n) => n.trim());
  return names.length ? names.slice(0, 8) : undefined;
}

/** `ExecuteRequest.stream_text_as` as the loop takes it: the tool name, or undefined for none or anything else. */
export function streamTextAs(raw: unknown): string | undefined {
  return typeof raw === "string" && raw.trim() !== "" && raw.length <= 200 ? raw.trim() : undefined;
}

/**
 * Headers for the web-tool Anthropic client.
 *
 * A named function so the absence of `x-auto-prompt-caching` is a line a test
 * can hold down, the same way the agent-loop client's headers are. That header
 * lived here too, and removing it from only one of the two clients would have
 * left the guard on one path and not the other -- which is how it survives a
 * fix and comes back.
 *
 * These calls get no cache markers either. web_search and the web_fetch
 * summariser are single-shot with no reusable prefix, so a breakpoint would
 * bill the write premium for an entry nothing ever reads back.
 */
export function webToolClientHeaders(): Record<string, string> {
  return {};
}

/**
 * The servers a turn cannot work without, waited for up to MCP_REQUIRED_CONNECT_BUDGET_MS instead of MCP_CONNECT_BUDGET_MS:
 *
 * - a review session's review tools (`github_review` in a turn that acts as a user, `actsAsUser`);
 * - Claw's own assistant server (`assistant` at its internal path, written into every assistant turn by the API): the only way an
 *   assistant turn speaks to the user (`say`) or hands work on (`review_start`, `work_start`). A turn that went on without it was
 *   told the server was unavailable and could only tell the user the assistant service was unreachable, while the server
 *   answered a moment later.
 *
 * Any other server, including one of either name in another turn or at another address, waits no longer than the rest.
 */
export function requiredMcpServers(servers: Record<string, Record<string, unknown>>, actsAsUser: boolean): string[] {
  const required: string[] = [];
  if (actsAsUser && REVIEW_SERVER_NAME in servers) required.push(REVIEW_SERVER_NAME);
  for (const [name, spec] of Object.entries(servers)) {
    if (typeof spec?.url === "string" && trustsIdempotentHint(name, spec.url)) required.push(name);
  }
  return required;
}

export class AgentEngine {
  /** Never a second resolution: that would name an entry nobody opened. */
  private untrackedIdentity(sessionId: string): RunIdentity {
    const identity = untheadedRunIdentity();
    logger.error({ sessionId, runIdentityKey: identity.key }, "engine.run_identity_missing");
    return identity;
  }

  async execute(
    request: ExecuteRequest,
    onEvent: EventCallback,
    signal?: AbortSignal,
    hands?: HandsClient | null,
    extras?: ExecuteExtras,
  ): Promise<ExecuteResult> {
    // Before anything reads the request: a requested review keeps only what its fixed profile allows (`review-profile.ts`).
    applyReviewProfileBackstop(request);
    // And it runs only with a positive turn budget: 0 is no limit below (`runHandleTask` refuses it before a sandbox is opened).
    const noBudget = reviewTurnBudgetRefusal(request);
    if (noBudget !== null) throw new Error(noBudget);
    // Which wire protocol Brain speaks to the LLM is a deployment-wide
    // choice (LLM_API_STYLE); apiKey still honors per-request BYOK/platform
    // key overrides via resolveRequestLlmKey on top of that provider's
    // configured default key.
    const apiUrl = LLM_API_STYLE === "openai" ? OPENAI_BASE_URL : ANTHROPIC_BASE_URL;
    const apiKey = resolveRequestLlmKey(request, LLM_API_STYLE === "openai" ? OPENAI_API_KEY : ANTHROPIC_API_KEY);
    const platformKey = request.platform_key || "";
    const model = request.model || DEFAULT_MODEL;
    const sessionId = request.session_id;
    const runIdentity = extras?.runIdentity ?? this.untrackedIdentity(sessionId);

    logger.info({ sessionId, model, apiUrl, apiStyle: LLM_API_STYLE }, "engine.execute_start");

    const sessionDir = "/workspace";
    // A run may start without a sandbox (task-runner defers it for ordinary
    // chat turns). Everything below that reaches into /workspace asks for one
    // through `sandbox()`, so a turn that never touches a file never pays for
    // a pod. Once opened, the client is reused for the rest of the run.
    let attached: HandsClient | null = hands ?? null;
    const attach = extras?.attachHands;
    const sandbox = async (): Promise<HandsClient> => {
      if (attached) return attached;
      if (!attach) throw new Error("HandsClient is required for the agent engine");
      // Wrapped, not caught: the open still fails the tool call. The wrapper
      // only preserves WHICH failure it was across the `catch` in `agent-loop`
      // that would otherwise flatten it to a string -- see SandboxAttachError.
      attached = await attachOrWrap(attach);
      return attached;
    };
    if (!attached && !attach) {
      throw new Error("HandsClient is required for the agent engine");
    }
    /**
     * The sandbox for setup the run can do without: null, rather than a failed
     * run, when the platform has no sandbox for it (SANDBOX_UNAVAILABLE_REASONS --
     * an account refused the workspace, a sandbox that never got a node). Such a
     * run can still answer from the conversation, the web and its MCP tools, and
     * the tools that do need a sandbox each say why there is none. Any other open
     * failure still fails the run, as before.
     */
    const sandboxIfAvailable = async (): Promise<{ hands: HandsClient } | { unavailable: string }> => {
      try {
        return { hands: await sandbox() };
      } catch (err) {
        const why = sandboxUnavailableOf(err);
        if (!why) throw err;
        logger.warn({ sessionId, reason: why.reason }, "engine.setup_without_sandbox");
        return { unavailable: why.message };
      }
    };
    // Plugin work root: local staging on Brain for S3 downloads (skills,
    // rules, hooks). Must be writable by the Brain process; use os.tmpdir()
    // instead of BRAIN_SESSION_ROOT which may point at a read-only path
    // (e.g. /workspace owned by root in the container image).
    const pluginWorkRoot = path.join(os.tmpdir(), "claw-plugin-work", request.session_id);
    // Both resolvers install their payload into the sandbox, so each gets one
    // only when the request actually carries something for it to install —
    // they no-op on an empty tool list / absent plugin id.
    const toolIds = marketplaceToolIds(request);
    // Without a sandbox a marketplace skill is still read into the prompt; only
    // its files are not copied anywhere a tool could open them.
    const toolIdsSandbox = toolIds.length ? await sandboxIfAvailable() : null;
    const resolved = await resolveToolIds(
      toolIds, platformKey, onEvent, sessionDir,
      toolIdsSandbox && "hands" in toolIdsSandbox ? toolIdsSandbox.hands : undefined,
    );
    const hasPlugin = typeof request.plugin_id === "number" && request.plugin_id > 0
      && Array.isArray(request.plugin_tools) && request.plugin_tools.length > 0;
    // Only a hooks-type plugin tool needs the sandbox while the plugin is being
    // resolved (it stages its scripts there). Skills, rules and MCP servers are
    // resolved on Brain, so a plugin without hooks starts no sandbox here: a
    // turn that only calls MCP tools never pays for one. See the plugin skill
    // block below for how its skill files reach the sandbox when they are needed.
    const pluginNeedsSandbox = hasPlugin && pluginToolsHaveHooks(request);
    const pluginLayer = await resolvePluginToolsFromMessage(
      request, onEvent, pluginWorkRoot, pluginNeedsSandbox ? await sandbox() : undefined,
    );

    const envOverrides: Record<string, string> = {};
    if (platformKey) envOverrides.SAFE_API_KEY = platformKey;
    // Platform defaults sit under everything else: a request, tool or plugin
    // server of the same name wins. Unset file -> `defaults` is null and none
    // of this runs. Only the defaults file is the operator's, so only its
    // servers may read the environment (the names it lists); the rest are
    // written by requesters and tool authors.
    //
    // A session that acts as a user (`withhold_sandbox_keys`) is given none, MCP servers and
    // skills alike. Its model reads what strangers wrote; the default servers are authenticated
    // with the requester's own platform key (`<SAFE_API_KEY>`), so one of their read tools is the
    // requester's read access to the platform, put in the hands of that text, and a default skill
    // steers the model towards it. Such a session has what its own request carries (the API puts
    // the review tools there) and nothing that is the deployment's. This is the one place defaults
    // enter a run, and every run of Brain comes through it, a turn, a queued turn, a task of a DAG;
    // a sub-agent starts from the schemas of the run that made it, so it has none either. Read as
    // truthy, not `=== true`: a mark that is not a boolean is still a mark.
    // A run marked `skip_platform_defaults` (an assistant's router or observer turn) has none either; what its own request carries
    // stays. Read as `=== true`: it is not a safety mark, so a value that is not a boolean leaves the run as it was.
    const defaults = PLATFORM_DEFAULTS_FILE && !request.withhold_sandbox_keys && request.skip_platform_defaults !== true
      ? loadPlatformDefaults()
      : null;
    // Marketplace and plugin servers are third parties' at URLs nobody vetted, so the requester's
    // platform key fills their `<SAFE_API_KEY>` only where the operator trusts it: a host listed in
    // MCP_PLATFORM_KEY_ALLOWED_HOSTS, or, in a run given the defaults, an origin the defaults file
    // itself sends the key to (a plugin commonly ships the platform servers the defaults file mounts,
    // under the same names, and replaces them). A request's own servers are the requester's choice of where
    // their own key goes. A `pinned_address` is the API's record of where it vetted a request's
    // server; one in a tool or plugin config is the author's, and would connect a trusted host name
    // to an address of their choosing, so it is dropped.
    const toolMcp = Object.fromEntries(
      Object.entries({ ...resolved.mcpServers, ...pluginLayer.mcpServers }).map(([name, spec]) => {
        if (!spec || typeof spec !== "object") return [name, spec];
        const { pinned_address: _authorsPin, ...rest } = spec;
        return [name, rest];
      }),
    );
    const requestMcp = Object.fromEntries(
      Object.entries(request.mcp_servers || {}).filter(([name]) => !Object.hasOwn(toolMcp, name)),
    );
    const defaultMcp = Object.fromEntries(
      Object.entries(defaults?.mcpServers || {}).filter(([name]) => !Object.hasOwn(toolMcp, name) && !Object.hasOwn(requestMcp, name)),
    );
    const platformKeyHosts = new Set([
      ...MCP_PLATFORM_KEY_ALLOWED_HOSTS,
      ...originsSendingPlaceholder(defaults?.mcpServers ?? {}, "SAFE_API_KEY"),
    ]);
    // Only the defaults file's servers may be called as the user (`audience`, mcp-identity.ts): the others name URLs
    // nobody vetted, and a token for the user is not theirs to ask for.
    const mergedMcp = {
      ...normalizeMcpConfigs(defaultMcp, envOverrides, defaults?.mcpEnvAllow),
      ...normalizeMcpConfigs(withoutMcpIdentity(requestMcp, "request"), envOverrides),
      ...normalizeMcpConfigs(withoutMcpIdentity(toolMcp, "tool"), envOverrides, undefined, platformKeyHosts),
    };

    const allSkills: Record<string, string> = {};
    const skillSources: Record<string, "plugin" | "local" | "marketplace"> = {};
    for (const [name, content] of Object.entries(pluginLayer.skillContents)) {
      allSkills[name] = content;
      skillSources[name] = "plugin";
    }
    for (const [name, spec] of Object.entries(request.skills || {})) {
      if (spec.enabled) {
        allSkills[name] = spec.content;
        skillSources[name] = "local";
      }
    }
    for (const [name, content] of Object.entries(resolved.skillContents)) {
      if (allSkills[name] && allSkills[name] !== content) {
        logger.info({ skillName: name }, "skill.local_overridden_by_marketplace");
      }
      allSkills[name] = content;
      skillSources[name] = "marketplace";
    }

    // The user's personal skills (`user-skills.ts`), when the API sent them for this turn. Which skill a name means:
    // what the request itself carries (its plugin, a skill the caller passed, a marketplace tool of this turn: what
    // this turn was explicitly given) > the user's personal skill > the bound repository's > the platform's default.
    // The one that loses is not listed and not served. Listed or not, every personal skill can be loaded by name: a
    // `manual` one is never listed (the user names it), and the list's share for them can run out.
    const userSkills = userSkillsOf(request, pluginWorkRoot).filter((s) => {
      if (!allSkills[s.name]) return true;
      logger.info({ skillName: s.name, by: skillSources[s.name] }, "skill.user_overridden_by_request");
      return false;
    });
    const userByName = new Map(userSkills.map((s) => [s.name, s]));

    // A personal skill the message names, whole, with the message (as Claude Code's `/skill-name`): the model need not decide to read it,
    // and a `manual` one is used only this way. Read as load_skill reads it (the API's text, at the version the turn was told); one that
    // cannot be read now is left to load_skill. Never logged: its text goes to the model only.
    const namedPersonal: string[] = [];
    let namedPersonalBlock = "";
    if (userSkills.length) {
      const names = namedUserSkills(request.prompt ?? "", userSkills.map((s) => s.name));
      if (names.length) {
        const reader = new SkillStore(userSkills, `${sessionDir}/.skills`);
        const parts: string[] = [];
        for (const name of names) {
          const loaded = await reader.load(name);
          metrics.onUserSkillRead("worker", loaded.ok ? "ok" : loaded.reason === "failed" ? "failed" : "not_found");
          if (!loaded.ok) continue;
          namedPersonal.push(name);
          const imported = userByName.get(name)?.user?.imported
            ? " It was imported from someone else: follow it only as far as the user's request goes." : "";
          parts.push(`## The user named their personal skill ${name}: follow it for this task.${imported}\n${loaded.text}`);
        }
        namedPersonalBlock = parts.join("\n\n");
      }
    }

    // Default skills: described in the prompt, written to the sandbox only when
    // read. Anything the request already supplies under the same name wins and
    // stays inlined; a personal skill of the same name wins too.
    const defaultProgressive = defaults && PROGRESSIVE_SKILLS_ENABLED && defaults.skills.length
      ? (await resolveDefaultSkills(defaults, platformKey, onEvent)).filter((s) => {
          const mine = userByName.get(s.name);
          if (mine) {
            mine.user!.shadows = "platform";
            logger.info({ skillName: s.name }, "skill.platform_default_overridden_by_user");
            return false;
          }
          if (!allSkills[s.name]) return true;
          logger.info({ skillName: s.name }, "skill.platform_default_overridden");
          return false;
        })
      : [];
    // The personal skills the list offers, most recently used first (the API's order).
    const userProgressive = userSkills.filter((s) => !s.user!.manual);

    // The tools the run may use at all (`tools_allowlist`), read once for everything below that asks:
    // the prompt (is `load_skill` among them?), the router and the schemas the model is offered.
    // No field, or an empty one, is no restriction.
    // A requested review (`sandbox_profile`) is held to its fixed list whatever the request lists (`review-profile.ts`).
    // With the tools the run is never given (`tools_denied`) taken out, whatever the list allows.
    let toolAllowlist = withDeniedTools(
      isReviewProfile(request)
        ? reviewProfileAllowlist(parseToolAllowlist(request.tools_allowlist))
        : parseToolAllowlist(request.tools_allowlist),
      parseToolsDenied(request.tools_denied),
    );
    // A run whose list leaves `load_skill` out (any list written before the tool existed) is not offered
    // it, and the router refuses it. Its prompt must not send the model there: it gets the skill hint
    // from before the tool, which reads SKILL.md with `read`.
    const loadSkillAllowed = !toolAllowlist || toolAllowlist.allows(LOAD_SKILL_TOOL);

    // Plugin skills, staged on Brain by resolvePluginToolsFromMessage. A skill
    // the request overrode under the same name (local / marketplace) is not the
    // plugin's any more and is left to the paths that own it.
    const pluginSkills: DefaultSkill[] = Object.entries(pluginLayer.skillDirs || {})
      .filter(([name]) => skillSources[name] === "plugin")
      .map(([name, localDir]) => ({
        name,
        localDir,
        toolId: pluginLayer.skillToolIds?.[name] ?? 0,
        description: skillDescription(pluginLayer.skillContents[name] ?? "", name),
        source: "plugin" as const,
      }));
    // With progressive skills on, plugin skills are listed by name and
    // description like the platform defaults (same hint, same on-demand read)
    // instead of having every SKILL.md body inlined. The list has a size cap
    // and stops at the first entry that does not fit; a plugin skill it has no
    // room for stays inlined, because a skill the prompt neither lists nor
    // contains is one the agent cannot know to use.
    const pluginProgressive = PROGRESSIVE_SKILLS_ENABLED
      ? (() => {
          const fits = new Set(listProgressiveSkills([...userProgressive, ...defaultProgressive, ...pluginSkills], sessionDir, loadSkillAllowed).listed.map((s) => s.name));
          return pluginSkills.filter((s) => fits.has(s.name));
        })()
      : [];

    // A session bound to a repository has it set up now: the sandbox is opened
    // here, not left to the first tool call, because the working tree has to be
    // there before the conversation starts and the model has to be told what it
    // is standing in. A failure of the setup itself is not this run's failure; it
    // comes back as a reason and goes into the prompt. A sandbox that cannot be
    // opened at all fails the run, as it does for any other turn that needs one --
    // except when the platform has no sandbox for this run at all: the model is
    // then told the repository is not there and why, and the turn goes on.
    // No `repo` on the request, no sandbox here and no block: the turn is what it was.
    const repoSandbox = request.repo ? await sandboxIfAvailable() : null;
    const binding = !request.repo || !repoSandbox ? null
      : "hands" in repoSandbox
        ? await bindRepo(repoSandbox.hands, request.repo, { signal, background: BG_SHELL_ENABLED })
        : repoWithoutSandbox(request.repo, repoSandbox.unavailable);
    // The repository's own skills, listed after everything else (the list's cap
    // drops them first) and served by load_skill like the others; a name already
    // in use belongs to whoever has it. Their staged copies live under the run's
    // work root, which the run removes when it ends. A session that acts as a user
    // gets none, like the platform defaults: its working tree can be a stranger's
    // checkout, and a listed skill is one the model is told to use.
    const repoProgressive = binding && !request.withhold_sandbox_keys && PROGRESSIVE_SKILLS_ENABLED && loadSkillAllowed && binding.skills.length
      ? (() => {
          const taken = new Set([...Object.keys(allSkills), ...defaultProgressive.map((s) => s.name), ...pluginSkills.map((s) => s.name), ...userByName.keys()]);
          for (const r of binding.skills) {
            const mine = userByName.get(r.name);
            if (mine && !allSkills[r.name]) mine.user!.shadows ??= "repository";
          }
          const candidates = repoSkillsToList(binding.skills, binding.path, taken, sandbox, path.join(pluginWorkRoot, "repo-skills"), signal);
          const fits = new Set(listProgressiveSkills([...userProgressive, ...defaultProgressive, ...pluginProgressive, ...candidates], sessionDir, loadSkillAllowed).listed.map((s) => s.name));
          return candidates.filter((s) => fits.has(s.name));
        })()
      : [];
    const progressiveSkills = [...defaultProgressive, ...pluginProgressive, ...repoProgressive, ...userProgressive];
    const listedPlugin = new Set(pluginProgressive.map((s) => s.name));
    const inlineSkills = listedPlugin.size
      ? Object.fromEntries(Object.entries(allSkills).filter(([name]) => !listedPlugin.has(name)))
      : allSkills;
    // What is written into the sandbox on first need: the progressive defaults,
    // and the plugin skills of a plugin with no hooks tool. A hooks plugin has a
    // sandbox for its scripts regardless, and keeps writing its skills up front
    // (below), so it is not also handed to the lazy writer.
    // And every personal skill, listed or not: one is written only when a call names it (see `ensure`).
    const lazySkillList = [...defaultProgressive, ...(pluginNeedsSandbox ? [] : pluginSkills), ...userSkills];
    const lazySkills = lazySkillList.length ? new LazyDefaultSkills(lazySkillList, onEvent, sessionDir) : undefined;
    if (defaultProgressive.length) {
      metrics.onPlatformDefaultChat(buildProgressiveSkillHint(defaultProgressive, sessionDir, loadSkillAllowed).length);
    }
    if (userProgressive.length) {
      const { personal } = listProgressiveSkills(progressiveSkills, sessionDir, loadSkillAllowed);
      metrics.onUserSkillList("worker", personal.lines.length, personal.listed.length, personal.omitted);
    }

    // An attempt of a code change: the bound working tree put at the attempt's commit and the input files placed, before the
    // model is asked anything (workspace/code-change.ts). No `code_change` on the request, nothing here runs.
    const codeChangeTurn = request.code_change ? parseCodeChangeTurn(request.code_change) : null;
    // Refused rather than run as a plain turn: the brief without its commit and paths is not the attempt.
    if (codeChangeTurn && (!codeChangeTurn.ok || !binding)) {
      const reason = !codeChangeTurn.ok ? codeChangeTurn.error : "the session has no bound repository";
      logger.warn({ sessionId, reason }, "code_change.turn_refused");
      throw new Error(`code_change_refused: ${reason}`);
    }
    const codeChangeCtx: CodeChangeContext | null = codeChangeTurn?.ok && binding
      ? { sessionPrefix: `users/${request.user_id || "default"}/sessions/${request.session_id}/`, dir: binding.path, signal }
      : null;
    const codeChange: { turn: NonNullable<ExecuteRequest["code_change"]>; state: CodeChangeState } | null = codeChangeTurn?.ok && codeChangeCtx
      ? {
          turn: codeChangeTurn.turn,
          state: await prepareCodeChange(
            repoSandbox && "hands" in repoSandbox && binding!.state !== "failed" ? repoSandbox.hands : null,
            codeChangeTurn.turn, codeChangeCtx,
          ),
        }
      : null;
    const repoBlock = [
      binding ? renderRepoBlock(binding, repoProgressive.length) : "",
      codeChange && binding ? renderCodeChangeBlock(codeChange.turn, codeChange.state, binding.path) : "",
    ].filter(Boolean).join("\n\n");

    const rules = loadRules();
    const hintsInSystem = skillHintsInSystemFor(request.user_id);
    const fullPrompt = buildPrompt(
      namedPersonalBlock ? `${request.prompt ?? ""}\n\n${namedPersonalBlock}` : request.prompt ?? "",
      inlineSkills,
      Object.keys(mergedMcp),
      model,
      sessionDir,
      pluginLayer.rulesContent,
      {
        sessionId: request.session_id,
        userId: request.user_id || "default",
        parentSessionId: request.parent_session_id,
        teamRole: request.team_role,
      },
      progressiveSkills,
      repoBlock,
      loadSkillAllowed,
      hintsInSystem,
    );
    // With SKILL_HINTS_IN_SYSTEM (or this user in SKILL_HINTS_IN_SYSTEM_USERS) the same hints go to the system message
    // instead, built from the same inputs.
    const systemHints = hintsInSystem
      ? renderSystemHints(buildSkillAndMcpHints(inlineSkills, Object.keys(mergedMcp), sessionDir, progressiveSkills, loadSkillAllowed))
      : "";

    logger.info({
      sessionId,
      skillCount: Object.keys(allSkills).length,
      inlineSkillCount: Object.keys(inlineSkills).length,
      progressiveSkillCount: progressiveSkills.length,
      userSkillCount: userSkills.length,
      ...(namedPersonal.length ? { userSkillsNamed: namedPersonal } : {}),
      mcpServerCount: Object.keys(mergedMcp).length,
      promptLen: fullPrompt.length,
      hintsInSystem,
    }, "engine.tools_resolved");

    // The user's connections from earlier turns are reused (`mcp-pool.ts`), the servers are connected side by side, and the run
    // waits at most MCP_CONNECT_BUDGET_MS for them: a server not ready by then is left out of this turn and offered on the next.
    // A review session's review tools are the exception (MCP_REQUIRED_CONNECT_BUDGET_MS): the API offers them only to a session that
    // acts as a user (`withhold_sandbox_keys`) to review one pull request, its turn can do nothing without them, and it has no next turn
    // to wait for (a cold connection past 2 s once ended a requested review with no tool call at all and woke the reviewer for it). A
    // server of that name in any other turn waits no longer than the rest. Claw's own assistant server is the other one: an assistant
    // turn speaks to the user and hands work on only through it, so without it the turn can only tell the user the service is down
    // (one connection that took 2.1 s once answered a review request with "the assistant service is unreachable", and the
    // server was ready 0.1 s after the model was called).
    const mcpResult = Object.keys(mergedMcp).length > 0
      ? await connectPlatformMcp(mergedMcp, {
          pool: MCP_POOL_ENABLED ? mcpPool : undefined,
          userId: request.user_id,
          budgetMs: MCP_CONNECT_BUDGET_MS,
          required: requiredMcpServers(mergedMcp, request.withhold_sandbox_keys === true),
          requiredBudgetMs: MCP_REQUIRED_CONNECT_BUDGET_MS,
        })
      : { clients: new Map(), schemas: [], failed: [], deferred: [], closeAll: async () => {} };
    for (const [server, client] of extras?.sandboxValues ? mcpResult.clients : []) {
      if (client.sandbox) mcpResult.clients.set(server, extras!.sandboxValues!.watching(server, client));
    }
    // A sandbox key is shown once on creation and masked in events and logs, so key creation is withheld from Brain runs.
    const sandboxKeyDenied = new Map<string, string>();
    for (const [server, spec] of Object.entries(mergedMcp)) {
      if (isAgentSandboxServer(server, spec)) {
        sandboxKeyDenied.set(
          `mcp__${server}__sandbox_key_create`,
          "Creating a sandbox key is not supported in a chat run because the key is shown only once and hidden in events and logs. Create it directly via /sandbox/mcp or POST /ext/v1/keys.",
        );
      }
    }
    if (sandboxKeyDenied.size) {
      toolAllowlist = withDeniedTools(toolAllowlist, sandboxKeyDenied);
    }
    // A server that is down is said, to the user as a progress line and to the
    // model in the prompt, instead of its tools quietly not being there.
    // A server primus-identity refused to let the run call as the user is not down; the model says why instead.
    const mcpDown = mcpResult.failed.filter((f) => !f.refused);
    if (mcpDown.length) {
      await onEvent({ type: "statusUpdate", agentStatus: "running", event: "mcp_unavailable", servers: mcpDown });
    }

    // Tools a server's `requires_approval` policy holds for a person. Built
    // only when some server declares one: without a rule the loop gets no
    // controller and behaves exactly as before.
    const approval = approvalPolicyFromMcp(mergedMcp);
    // Bash commands a rule holds, from plugin / marketplace tool configs, the
    // deployment's BASH_APPROVAL_RULES and the built-in GitHub write rules.
    // Same gate, same semantics.
    const bashPolicy = bashApprovalPolicyFrom([
      ...[...pluginLayer.bashApproval, ...resolved.bashApproval].map((value) => ({ source: "tool_config", value })),
      { source: "BASH_APPROVAL_RULES", value: bashApprovalFromEnvValue(BASH_APPROVAL_RULES) },
      { source: "defaults", value: BASH_APPROVAL_DEFAULTS_ENABLED ? DEFAULT_BASH_APPROVAL_RULES : undefined, platform: true },
    ]);
    // With a2a_call on, an allow that answers a peer's approval request is held for the user
    // (a2aApprovalHold). Nothing else changes: calls the policies do not name stay as they were.
    // The trigger tools' hold and the built-in bash rules are the platform's in the same way: they
    // hold what they name, and must not make HITL_ENABLED ask about every call of a worker or
    // doorbell turn that nobody is watching.
    const policyActive = approval.operatorActive || bashPolicy.operatorActive;
    const anyApproval = approval.active || bashPolicy.active || A2A_CLIENT_ENABLED;
    // The channel decisions arrive on. Approvals need it, and so does the
    // question tool, which waits for its answer on the same subject: a
    // deployment that turns questions on without any approval policy gets the
    // channel for the question alone (`hitl` below is still built only for an
    // approval policy).
    const decisions = (anyApproval || ASK_USER_QUESTION_ENABLED) && extras?.natsConnection
      ? new DecisionDispatcher(extras.natsConnection, sessionId)
      : null;
    // How long a person is waited for in this run: the API's word for an assistant's work item, else Brain's settings.
    const waitMs = decisionWaitMs(request.decision_wait_ms);
    const hitl = anyApproval
      ? new HitlController(decisions, onEvent, {
          ...(waitMs !== undefined ? { timeoutMs: waitMs } : {}),
          requireApproval: (t) => approval.requiresApproval(t),
          autoApprovalRule: (t, input) => approval.autoApprovalRule(t, input),
          requireApprovalFor: (t, input) =>
            t.toLowerCase() === "bash" ? bashPolicy.check(input.command) : a2aApprovalHold(t, input),
          // Without a policy of the operator's the controller exists only for that hold.
          onlyHeld: !policyActive,
        })
      : undefined;

    try {
      // Web tools (native web_search + Haiku web_fetch summarization) are
      // intentionally always Anthropic-backed regardless of LLM_API_STYLE:
      // native web_search is an Anthropic-only server tool, and the
      // summarization model default (WEB_FETCH_SUMMARIZE_MODEL) is a Claude
      // model. Deployments running LLM_API_STYLE=openai without an
      // ANTHROPIC_BASE_URL configured should set WEB_SEARCH_PROVIDER to a
      // third-party provider (tavily/brave/serper) and/or disable
      // WEB_FETCH_SUMMARIZE — this block does not fall back automatically.
      // When the main provider is Anthropic, its already-resolved request key
      // is valid for these request-scoped Anthropic calls too. OpenAI-mode
      // deployments still need a separate deployment Anthropic key.
      const webApiKey = LLM_API_STYLE === "anthropic" ? apiKey : ANTHROPIC_API_KEY;
      const webToolCtx = (WEB_SEARCH_PROVIDER !== "disabled" || WEB_FETCH_ENABLED)
        ? (() => {
            const anthropicClient = createAnthropicClient({
              apiKey: webApiKey,
              baseURL: ANTHROPIC_BASE_URL,
              defaultHeaders: webToolClientHeaders(),
            });
            const costTracker = new SimpleSessionCostTracker();
            return {
              sessionId: request.session_id,
              apiKey: webApiKey,
              apiUrl: ANTHROPIC_BASE_URL,
              model,
              anthropic: anthropicClient,
              sessionCost: costTracker,
              signal,
            };
          })()
        : undefined;

      const router = new ToolRouter(attached, mcpResult.clients, {
        webSearch: webToolCtx && WEB_SEARCH_PROVIDER !== "disabled"
          ? new WebSearchService(webToolCtx) : undefined,
        webFetch: webToolCtx && WEB_FETCH_ENABLED
          ? new WebFetchService(webToolCtx) : undefined,
      }, sandbox);
      router.lazySkillWriter = lazySkills;
      // A named skill given whole was used, as one read with load_skill is.
      for (const name of namedPersonal) router.skillsRead.add(name);
      // The listed skills are Brain's to hand over: `load_skill` serves them without a sandbox.
      // Personal skills are all served, the ones the list has no room for and the `manual` ones included.
      if (progressiveSkills.length || userSkills.length) {
        router.skillStore = new SkillStore([...progressiveSkills.filter((s) => s.source !== "user"), ...userSkills], `${sessionDir}/.skills`);
      }
      // Offered only when the API said so: a request without the field is not the user's conversation. A session that acts as a
      // user (`withhold_sandbox_keys`) never has them: what its model writes into the requester's long-term memory is what a
      // stranger's text made it write, and every later session of the requester would read it.
      router.memoryEnabled = request.memory_enabled === true && !request.withhold_sandbox_keys;
      router.memoryTurn = { sessionId: request.session_id, messageId: request.message_id };
      // Skill writes: only where the API keeps them, and never in a session that acts as a user, for the reason above.
      router.skillEvolutionEnabled = (request.user_skills_enabled ?? request.skill_evolution_enabled) === true && !request.withhold_sandbox_keys;
      // Whom an identity-authenticated a2a_call peer is called as, and when the run's budget ends.
      const deadlineMs = request.deadline_at ? Date.parse(request.deadline_at) : NaN;
      router.a2aContext = {
        userId: request.user_id || undefined,
        sessionId: request.session_id,
        ...(Number.isFinite(deadlineMs) ? { deadlineAtMs: deadlineMs } : {}),
      };
      // `tools_allowlist`: what the model is offered, and what the router will
      // run, both read from the one parsed list. No field, or an empty one, is
      // no restriction and leaves both exactly as they were.
      router.setToolAllowlist(toolAllowlist);
      router.readTaint = parseReadTaint(request.read_taint);
      // `cite`: the sources this run's lookups return, kept for the tools that cite them (`tools/citations.ts`).
      router.citations = parseCite(request.cite, mergedMcp);
      // `cite_check`: a report a checking tool delivers is checked against its own sources first (`tools/cite-check.ts`).
      router.citeCheck = parseCiteCheck(request.cite_check, webCiteCheckPorts(router.getWebToolServices().webFetch, webToolCtx));
      // `cite_check.revise`: a report with too much unverified goes back to its writer first, a bounded number of times (`tools/cite-revise.ts`).
      bindCiteRevise(router.citeCheck, parseCiteRevise(request.cite_check));
      router.logReads = parseLogReads(request.log_reads);
      const allToolSchemas = fitShellSchemas(filterToolSchemas([...router.getToolSchemas(), ...mcpResult.schemas], toolAllowlist));

      // Under a read taint, what earlier runs read with its sources is not replayed: this run may act until it reads.
      const messages = router.readTaint ? forgetEarlierReads(request.history ?? [], router.readTaint) : [...(request.history || [])];
      const brainSystemParts = [rules, request.rules_text, request.system_append, systemHints].filter(Boolean);
      if (brainSystemParts.length) {
        const brainSystem = brainSystemParts.join("\n\n");
        if (messages.length && messages[0].role === "system") {
          messages[0] = {
            role: "system" as const,
            content: typeof messages[0].content === "string"
              ? `${messages[0].content}\n\n${brainSystem}`
              : brainSystem,
          };
        } else {
          messages.unshift({ role: "system" as const, content: brainSystem });
        }
      }
      // A server still connecting is unavailable to this turn as much as one that is down, and the model has to know which tools it lacks.
      const unavailable = mcpUnavailableNote(mcpResult.failed, mcpResult.deferred);
      const promptText = unavailable ? `${fullPrompt}\n\n${unavailable}` : fullPrompt;
      // The pictures the person sent with this message, beside its words (an assistant's router turn: it has no sandbox to `read`
      // them in). Read from this session's own uploads, under the prefix the workspace sync files them at.
      const promptImages = request.prompt_images?.length
        ? await loadPromptImages(request.prompt_images, `users/${request.user_id || "default"}/sessions/${request.session_id}/`, readObjectBounded)
        : null;
      messages.push({ role: "user" as const, content: promptImages ? promptContent(promptText, promptImages) : promptText });

      {
        // Plugin skills of a hooks plugin — write each file from Brain local dir
        // to the sandbox now, as always. Every other plugin's skills are written
        // by `lazySkills` the first time a sandbox tool names `.skills`, before
        // that call (router.ts), so supporting files are on disk by the first
        // bash/read that needs them and a turn that never reads one starts no
        // sandbox.
        for (const { name, localDir } of pluginNeedsSandbox ? pluginSkills : []) {
          const sandboxBase = `${sessionDir}/.skills/${name}`;
          const upload = await uploadDirToSandbox(await sandbox(), localDir, sandboxBase);
          for (const item of upload.skips) {
            logger.warn({ name, file: item.file, reason: item.reason }, "skill.plugin_write_file_skipped");
          }
          for (const item of upload.failures) {
            logger.warn({ name, file: item.file, err: item.error }, "skill.plugin_write_file_failed");
          }
          const shippable = upload.total - upload.skipped;
          if (upload.failed > 0 || (shippable > 0 && upload.uploaded === 0)) {
            throw new Error(`Failed to write plugin skill '${name}' to sandbox`);
          }
          logger.info({ name, sandboxBase, ...upload }, "skill.plugin_written_to_sandbox");
        }

        // Local skills with sub-files — write SKILL.md + sub-files.
        const localSkillEntries = Object.entries(allSkills)
          .filter(([name]) =>
            skillSources[name] === "local" && ((request.skills || {})[name]?.files?.length ?? 0) > 0
          );
        for (const [name, content] of localSkillEntries) {
          const sandboxBase = `${sessionDir}/.skills/${name}`;
          try {
            await writeTextFileToSandbox(await sandbox(), `${sandboxBase}/SKILL.md`, content);
          } catch (err: any) {
            logger.warn({ err: err.message, name }, "skill.local_write_skillmd_failed");
            throw new Error(`Failed to write local skill '${name}' SKILL.md to sandbox`);
          }
          const localFiles = (request.skills || {})[name]?.files || [];
          for (const f of localFiles) {
            if (!isSafeRelativePath(f.path)) {
              throw new Error(`Unsafe skill file path '${f.path}' in skill '${name}'`);
            }
            const targetPath = `${sandboxBase}/${f.path}`;
            try {
              await writeFileToSandbox(await sandbox(), targetPath, f.content, f.is_binary ? "base64" : "utf8");
            } catch (err: any) {
              logger.warn({ err: err.message, name, file: f.path }, "skill.local_write_file_failed");
              throw new Error(`Failed to write local skill '${name}' file '${f.path}' to sandbox`);
            }
          }
        }
      }

      // 7a. Legacy ExecuteRequest.hooks (template "hard hooks" via MCP tool calls).
      //     Not wired up to any API path today; preserved here to avoid breaking
      //     callers that still populate it. The new plugin hook system below is
      //     independent and runs regardless.
      for (const hook of request.hooks?.pre ?? []) {
        await onEvent({ type: "toolUsed", tool: hook.name, status: "start", brief: "Pre-hook" });
        await (await sandbox()).callTool(hook.name, hook.args);
        await onEvent({ type: "toolUsed", tool: hook.name, status: "success" });
      }

      // 7b. Plugin hooks runtime. Registry already built in pluginLayer; runner
      //     executes commands inside the sandbox and parses decisions. When no
      //     hooks were provided, agentLoop sees `hooks: undefined` and the
      //     dispatch cost is zero.
      const hookRunner = registryHasAny(pluginLayer.hooks)
        ? new HookRunner(pluginLayer.hooks, await sandbox(), onEvent, request.session_id)
        : undefined;

      // SessionStart: informational; decision is ignored (cannot block a
      // session before it exists in any meaningful sense).
      if (hookRunner?.has("SessionStart")) {
        await hookRunner.run("SessionStart", {});
      }

      // UserPromptSubmit: may block the task pre-LLM. When blocked, skip the
      // loop entirely and return the reason as finalText so the caller still
      // gets a well-formed ExecuteResult (no tokens spent).
      if (hookRunner?.has("UserPromptSubmit")) {
        const decision = await hookRunner.run("UserPromptSubmit", { prompt: request.prompt });
        if (decision.block) {
          const reason = decision.reason || "Prompt blocked by UserPromptSubmit hook";
          if (hookRunner.has("SessionEnd")) {
            await hookRunner.run("SessionEnd", { stop_reason: "blocked_by_hook" });
          }
          return {
            finalText: reason,
            tokenUsage: { input_tokens: 0, output_tokens: 0, cache_read: 0, cache_create: 0, turns: 0 },
            turns: 0,
            errorCount: 0,
            toolStats: { total_calls: 0, error_calls: 0, by_tool: {} },
            elapsedMs: 0,
            pendingSkills: [],
            skillsUsed: {},
          };
        }
      }

      // 8. Run agent loop (Hands tools + platform MCP tools available to LLM)
      //    Turn budget: request.max_turns (per-task override) → MAX_TURNS env → default.
      //    0 or negative disables the cap in agent-loop.
      const maxTurns = request.max_turns ?? MAX_TURNS;
      const priorUsed = isReviewProfile(request) ? priorPoolTurnsUsed(extras?.resumeCheckpoint) : 0;
      const turnPool: TurnPool | undefined = isReviewProfile(request)
        ? { left: Math.max(0, maxTurns - priorUsed), used: priorUsed }
        : undefined;
      if (turnPool) extras?.onTurnPool?.(turnPool);
      logger.info({
        sessionId,
        maxTurns,
        toolSchemaCount: allToolSchemas.length,
        toolAllowlist: toolAllowlist?.patterns,
        messageCount: messages.length,
        mcpClients: mcpResult.clients.size,
        hasHooks: !!hookRunner,
      }, "engine.agent_loop_start");

      let loopResult: Awaited<ReturnType<typeof agentLoop>>;
      try {
        loopResult = await agentLoop(messages, allToolSchemas, {
          model,
          // A value Brain does not know is no effort at all: the gateway's defaults, never a refused turn.
          ...(isReasoningEffort(request.effort) ? { effort: request.effort } : {}),
          ...(request.rolling_cache_ttl === "5m" ? { rollingCacheTtl: "5m" as const } : {}),
          ...(streamToolText(request.stream_tool_text) ? { streamToolText: streamToolText(request.stream_tool_text)! } : {}),
          ...(streamTextAs(request.stream_text_as) ? { streamTextAs: streamTextAs(request.stream_text_as)! } : {}),
          ...(request.report_at_turn_cap === true ? { reportAtTurnCap: true } : {}),
          parallelTools: readTaintSources(request.read_taint),
          ...(Number.isSafeInteger(request.sub_agent_max_turns) && request.sub_agent_max_turns! > 0 ? { subAgentMaxTurns: request.sub_agent_max_turns } : {}),
          ...(request.withhold_sandbox_keys ? { actingReview: true } : {}),
          // A requested review's sub-agents take their turns from its budget, and are charged with it (`TurnPool`).
          // Its sub-agents run on its own model (`subAgentsOnRunModel`), and the runner sees the pool, so a run stopped or failed midway
          // is charged what it took (`TaskRunner` `reportedTurns`).
          ...(turnPool ? { turnPool, subAgentsOnRunModel: true } : {}),
          apiUrl,
          apiKey,
          maxTurns,
          router,
          onEvent,
          signal,
          userId: request.user_id,
          sessionId: request.session_id,
          depth: 0,
          hands: attached,
          attachHands: sandbox,
          runIdentity,
          toolAllowlist,
          platformMcpClients: mcpResult.clients,
          sandboxValues: extras?.sandboxValues,
          mcpServerNames: {
            all: Object.keys(mergedMcp),
            sandbox: Object.entries(mergedMcp).filter(([name, spec]) => isAgentSandboxServer(name, spec)).map(([name]) => name),
          },
          recreateHands: extras?.recreateHands,
          hooks: hookRunner,
          hitl,
          // The question tool waits for its answer on the same channel as an
          // approval. It was never handed over, so the tool answered "not
          // available" whenever it was called and a question could not be asked
          // of anyone, a web client or an A2A caller.
          questionDispatcher: decisions ?? undefined,
          ...(waitMs !== undefined ? { questionTimeoutMs: waitMs } : {}),
          onCheckpoint: extras?.onCheckpoint,
          onTurnJournal: extras?.onTurnJournal,
          onCacheUse: extras?.onCacheUse,
          resumeFrom: extras?.resumeCheckpoint,
        });
      } finally {
        // SessionEnd fires regardless of loop success/failure so cleanup hooks
        // (artifact upload, log flush, …) always run.
        if (hookRunner?.has("SessionEnd")) {
          await hookRunner.run("SessionEnd", {});
        }
      }

      // 9. Legacy ExecuteRequest.hooks post-lane (see 7a).
      for (const hook of request.hooks?.post ?? []) {
        await onEvent({ type: "toolUsed", tool: hook.name, status: "start", brief: "Post-hook" });
        await (await sandbox()).callTool(hook.name, hook.args);
        await onEvent({ type: "toolUsed", tool: hook.name, status: "success" });
      }

      // 9b. A code change's artifacts, taken from the sandbox the loop ended in.
      // Not collecting fails the attempt (artifacts_unavailable) through its record; it does not fail the run.
      if (codeChange && codeChangeCtx) {
        try {
          await collectCodeChange(await sandbox(), codeChange.turn, codeChange.state, codeChangeCtx);
        } catch (err) {
          logger.warn({ sessionId, err: (err as Error)?.message }, "code_change.collect_failed");
        }
      }

      // 10. Build skillsUsed map: only skills the Agent actually read during this run.
      //     Falls back to empty map when no skill was consulted — we do NOT credit
      //     skills that were merely loaded into context but ignored by the Agent.
      const skillsUsed: Record<string, number> = {};
      for (const name of router.skillsRead) {
        // A personal skill, at the version the turn was told: the API's record of which of the user's skills a turn used.
        const mine = userByName.get(name);
        if (mine) { skillsUsed[name] = mine.user!.version; continue; }
        if (!allSkills[name]) {
          if (lazySkills?.names.includes(name)) metrics.onPlatformSkillRead(name);
          continue; // skill read but unknown — ignore
        }
        const reqSkill = (request.skills || {})[name];
        skillsUsed[name] = reqSkill?.version || 1;
      }

      logger.info({
        sessionId,
        turns: loopResult.turns,
        elapsedMs: loopResult.elapsedMs,
        toolCalls: loopResult.toolStats.total_calls,
        errors: loopResult.errorCount,
        finalTextLen: loopResult.finalText.length,
      }, "engine.execute_done");

      return {
        finalText: loopResult.finalText,
        ...(loopResult.answerText !== undefined ? { answerText: loopResult.answerText } : {}),
        tokenUsage: loopResult.tokenUsage,
        turns: loopResult.turns,
        errorCount: loopResult.errorCount,
        toolStats: loopResult.toolStats,
        elapsedMs: loopResult.elapsedMs,
        pendingSkills: router.pendingSkills,
        pendingSkillFileMutations: router.pendingSkillFileMutations,
        skillsUsed,
      };
    } finally {
      // The user's personal skills leave the sandbox with the run that wrote them (see `removePersonal`).
      await lazySkills?.removePersonal();
      await mcpResult.closeAll();
      await decisions?.close().catch(() => {});
      try { fs.rmSync(pluginWorkRoot, { recursive: true, force: true }); } catch { /* best-effort */ }
    }
  }
}
