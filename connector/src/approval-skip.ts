// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Which Claude Code sessions the approval hooks leave alone: those with nobody at the terminal to be asked. Such a session
 * behaves as if the hooks were not installed (the hook prints nothing and exits at once), so nothing of it reaches the phone.
 *
 * Measured with Claude Code 2.1.322, from what a hook is handed (its stdin and its environment):
 *  - `claude -p`, and `claude` with its stdin piped in (which Claude Code runs as `-p`): `CLAUDE_CODE_ENTRYPOINT=sdk-cli` and
 *    `CLAUDE_CODE_SESSION_ATTENDED=0`, also when the shell that started it exported `cli` and `1` (Claude Code sets both itself).
 *    These sessions do raise `PermissionRequest`.
 *  - A session the connector's own ACP adapter runs: `sdk-cli` (measured on 2.1.314, terminals.ts); its questions already come
 *    to the phone through the connector's own cards.
 *  - A terminal session: `cli` and `1`, in every permission mode.
 *  - `--dangerously-skip-permissions` (or `--permission-mode bypassPermissions`, or shift+tab into it): no question about a
 *    command or an edit, except the hard prompts, which block the session until someone answers: a safety check (an `rm -rf` on a
 *    variable path that may be empty, `circuitBreaker: "dangerousRemoval"`, `classifierApprovable: false`) and `AskUserQuestion`.
 *    Both raise `PermissionRequest` with `permission_mode: "bypassPermissions"` (measured on 2.1.332, in the terminal), and Claude
 *    Code honours the hook's allow, deny or `updatedInput.answers` for them as for any prompt (a card is answered as usual). So they
 *    are carded: nobody watching is exactly when a blocked session needs the phone. Claude Code itself blocks a safety-check dialog
 *    after about two minutes ("to avoid holding up an unattended session", measured on 2.1.332); a card still open then is withdrawn
 *    as timed out (`autoDeniedCalls`). `dontAsk` never asks at all.
 *  - Neither stdin nor the parent's terminal tells anything: a hook's stdin is always a pipe, and the shell Claude Code starts it
 *    from has no controlling terminal, in a terminal session as much as in `-p`.
 *
 * What cannot be told apart from a person (a script that drives an interactive `claude` in tmux, for one) is left out with
 * `CLAW_APPROVAL_HOOKS=off` in its environment; the hooks inherit it from the `claude` they run under.
 *
 * Codex (`--agent codex`, measured on 0.153.4) sets neither variable, so for Codex the opt-out, the permission mode and
 * `CLAW_CONNECTOR_AGENT` apply here: its events carry `permission_mode` too (`bypassPermissions` under
 * `--dangerously-bypass-approvals-and-sandbox` or approval policy `never`, `default` otherwise; Codex's hard prompts in that mode
 * were not measured, so for Codex bypass stays left alone), and a session the connector runs
 * (codex-acp) has `CLAW_CONNECTOR_AGENT` in its environment (adapter.ts). That Codex has a person at its terminal is told by the hook itself
 * (approval-hook.ts): only the TUI (`originator: "codex-tui"`, so never `codex exec` or codex-acp), only a terminal device.
 *
 * One request is neither carded nor left to the terminal: a subagent's in bypass mode ({@link refusedAtOnce}). Whoever runs a
 * session in that mode does not watch it for prompts, and the call of an agent the Agent tool started waits until somebody
 * answers, so the hook refuses it at once and tells the agent what to do instead ({@link SUBAGENT_REFUSAL}).
 *
 * Imports nothing: the hook program is a bundle of its own that Claude Code waits for.
 */

/** The opt-out: set to one of these (any case), the hooks pass nothing on. */
export const OPT_OUT_ENV = "CLAW_APPROVAL_HOOKS";
const OFF = new Set(["off", "0", "false", "no", "disable", "disabled"]);

/** Claude Code's permission modes in which it asks nothing a hook could put on a card: `dontAsk` refuses instead of asking. */
const CLAUDE_NEVER_ASKS: ReadonlySet<string> = new Set(["dontAsk"]);
/** Codex's: `bypassPermissions` is its approval policy `never` or full access; its hard prompts there are unmeasured, so it stays out. */
const CODEX_NEVER_ASKS: ReadonlySet<string> = new Set(["bypassPermissions", "dontAsk"]);

/** Whether a session of `agent` in permission mode `mode` is one nobody is asked in (so the hook leaves it alone). */
export function neverAsksIn(agent: "claude" | "codex", mode: string): boolean {
  return (agent === "codex" ? CODEX_NEVER_ASKS : CLAUDE_NEVER_ASKS).has(mode);
}

export function optedOut(env: Record<string, string | undefined>): boolean {
  return OFF.has((env[OPT_OUT_ENV] ?? "").trim().toLowerCase());
}

/** The tools whose prompt is the question itself: only a person can answer them, whatever the permission mode. */
const ASKS_A_PERSON: ReadonlySet<string> = new Set(["AskUserQuestion", "ExitPlanMode"]);

/**
 * Whether Claude Code's permission request `event` is one to refuse at once: a subagent's (it carries `agent_id`, the main
 * conversation's does not) in a session in bypass mode, for anything but a question to a person. Measured on 2.1.355 for an
 * agent the Agent tool started and a workflow's: both carry the two fields, get the refusal at once and go on, with no dialog left
 * (one can show for the moment the hook takes to start).
 */
export function refusedAtOnce(event: Record<string, unknown>): boolean {
  return typeof event.agent_id === "string" && event.agent_id !== "" && event.permission_mode === "bypassPermissions"
    && !(typeof event.tool_name === "string" && ASKS_A_PERSON.has(event.tool_name));
}

/**
 * What the refused agent reads: the step that needs a person stays undone, and what may be sent again. It is an instruction, not a
 * lock: in bypass mode Claude Code itself runs a removal whose paths are written out without asking anybody.
 */
export const SUBAGENT_REFUSAL = "Claude Code wants a person to confirm this call, and a subagent has nobody to ask, so it was refused at once "
  + "and none of it ran. The step that needs a person stays undone: say so in your result, so that a person can decide it. You may send again: "
  + "the other parts of the call, each as a call of its own (each is checked again, and one that is refused too stays undone); a script file "
  + "the call was only writing, with the Write tool, but do not run it to do what was refused; and a removal of nothing but what you created "
  + "yourself in this task, in a call of its own, without `bash -c`, with every path written out in full (no variables, command substitutions "
  + "or wildcards). Never do what was refused in another way (a script, another command or language), and do not send it a third time.";

/**
 * How Claude Code begins the result of a call it denied by itself because nobody answered its safety-check dialog (measured on 2.1.354
 * and 2.1.355: two minutes after the request, for a workflow's agent; seen for a main conversation too). It runs no `PermissionDenied` and no `PostToolUseFailure` for
 * it, only `PostToolBatch`, whose `tool_calls` carry this text.
 */
export const SAFETY_DENIAL_RE = /^Permission for this [a-z ]+ was denied by a built-in Claude Code safety check\b/;

/**
 * The calls of a `PostToolBatch` event's `tool_calls` that Claude Code denied that way, each with only what names it and the start of
 * its result: the batch carries every call's whole output, which the connector has no use for.
 */
export function autoDeniedCalls(calls: unknown): Array<{ tool_name: string; tool_input: unknown; tool_response: string; tool_use_id?: string }> {
  if (!Array.isArray(calls)) return [];
  return calls.flatMap((c: unknown) => {
    const { tool_name, tool_input, tool_response, tool_use_id } = (typeof c === "object" && c !== null ? c : {}) as Record<string, unknown>;
    return typeof tool_name === "string" && typeof tool_response === "string" && SAFETY_DENIAL_RE.test(tool_response)
      ? [{ tool_name, tool_input, tool_response: tool_response.slice(0, 200), ...(typeof tool_use_id === "string" ? { tool_use_id } : {}) }] : [];
  });
}

/**
 * Why the hook leaves this session alone, or null to pass the event on. `event` is what Claude Code handed the hook; only the
 * permission request itself is held to its mode (an event that only says the terminal answered is still passed on, so a card
 * already out is withdrawn when the person switches modes meanwhile).
 */
export function skipReason(
  env: Record<string, string | undefined>, event: Record<string, unknown> | null, mode: "ask" | "settled", agent: "claude" | "codex" = "claude",
): string | null {
  if (optedOut(env)) return "opted_out";
  if (agent === "claude" && env.CLAUDE_CODE_ENTRYPOINT !== "cli") return "not_a_terminal";
  if (agent === "claude" && env.CLAUDE_CODE_SESSION_ATTENDED === "0") return "unattended";
  if (agent === "codex" && env.CLAW_CONNECTOR_AGENT) return "connector_session";
  if (mode === "ask" && event && typeof event.permission_mode === "string" && neverAsksIn(agent, event.permission_mode)) return "unattended_mode";
  return null;
}
