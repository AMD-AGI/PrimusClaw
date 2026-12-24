// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The command the approval hooks run (approvals.ts), Claude Code's:
 *   `approval-hook.js ask|settled --dir <Claude config dir> --socket <connector socket> --managed-by claw-connector`
 * Codex's:
 *   `approval-hook.js ask|settled --agent codex [--idle <s>] --dir <CODEX_HOME> --socket <connector socket> --managed-by claw-connector`
 * and Cursor's (cursor-approvals.ts):
 *   `approval-hook.js ask|settled --agent cursor --hold <seconds> --dir <Cursor config dir> --socket <connector socket> --managed-by claw-connector`
 *
 * `ask` (the `PermissionRequest` hook) hands the request to the running connector and prints the owner's decision, if one
 * comes; `settled` (the events that follow an answer: a call's result, a batch with a call Claude Code denied by itself, a new prompt,
 * the end of a turn, of a subagent or of the session; run in the background) only tells the connector, event as Claude Code sent it, `agent_id` of a subagent included. On the end of a turn
 * (`Stop`, `StopFailure`) it also names the terminal the session runs in (`tty`), whose last input tells the connector whether
 * anyone is at it. Only a session with a
 * person at its terminal is handed on (approval-skip.ts): not `claude -p`, not one the connector itself runs (it already asks
 * through its own cards), not a session in `dontAsk` mode (it asks nothing), and nothing at all with `CLAW_APPROVAL_HOOKS=off`
 * (the opt-out holds for Codex too, and so does the bypass mode: for Claude Code the hard prompts that bypass mode still raises, a
 * safety check or a question, are handed on, except a subagent's, below).
 *
 * A subagent's request in a Claude Code session in bypass mode is not handed on at all (approval-skip.ts, `refusedAtOnce`): this
 * prints a `deny` that tells the agent what to do instead, so no card is made and no dialog is left waiting (one can show for the
 * moment this program takes to start), and then sends the connector `refused` (which session, tool and agent, not the call) for its
 * audit, if one is listening.
 *
 * Claude Code (the default): for the main conversation's request Claude Code shows its own dialog while this waits, and stops this
 * with SIGTERM when the person at the terminal interrupts the turn; so it does for a workflow agent's. For the request of a
 * subagent the Agent tool started it shows the dialog only once this has exited without a decision (measured on 2.1.354), so the
 * connector, where it can answer that dialog on the screen, replies at once with no decision (approvals.ts, a released request);
 * where it cannot, this waits and the terminal shows the dialog only afterwards.
 *
 * Codex (`--agent codex`, measured on 0.153.4): Codex runs this before it shows its own prompt, and shows that prompt only once
 * this has exited without a decision. So the question goes to the phone only when the session is the `codex` TUI (the
 * transcript's `session_meta` says `originator: "codex-tui"`; anything else, `codex exec` or codex-acp that the connector runs,
 * is left alone) and nobody has typed in its terminal for `--idle` seconds (default 30; the terminal device's access time, which the
 * kernel moves on input, at most 8 s late, as `w` reads it). While the card waits, typing anything in that terminal gives the
 * question back to it: this exits without a decision and Codex shows its prompt. Esc stops the turn, and Codex kills this.
 * Of the unattended signals (approval-skip.ts) Codex has the opt-out, the permission mode and `CLAW_CONNECTOR_AGENT`.
 *
 * For Cursor only a session of the Cursor Agent CLI started by hand is handed on (`CURSOR_INVOKED_AS` is set by the CLI's
 * launcher; a session the connector itself runs has `CLAW_CONNECTOR_AGENT`; `CLAW_APPROVAL_HOOKS=off` opts out too). Its `ask` prints `{"permission":"deny",...}` when
 * the owner turned the call down from the phone, and nothing otherwise, which lets Cursor go on as it would have (measured:
 * an empty answer is not a refusal).
 *
 * It imports nothing of the connector but the small helpers in approval-skip.ts and codex-terminal.ts, and never gets in the
 * way: no connector, a connector that does not answer, no terminal to watch (Codex), anything unexpected, and it prints nothing
 * and exits 0, which leaves the question to the terminal. When it goes away (stopped by Claude Code or Codex, or given back to
 * the terminal) the connector sees the socket close and withdraws the card.
 */
import net from "node:net";
import { autoDeniedCalls, optedOut, refusedAtOnce, skipReason, SUBAGENT_REFUSAL } from "./approval-skip.js";
import { codexTuiTranscript, lastInputMs, terminalOf } from "./codex-terminal.js";

const CONNECT_MS = 300;
const STDIN_MS = 2000;
const MAX_STDIN = 2 * 1024 * 1024;
/** A finished batch carries the whole output of every call in it, of which only a denial is sent on. */
const MAX_BATCH_STDIN = 64 * 1024 * 1024;
const DEFAULT_IDLE_S = 30;
const WATCH_MS = 1000;

function readStdin(max: number): Promise<string> {
  return new Promise((resolve) => {
    let buf = "";
    const done = () => { clearTimeout(timer); resolve(buf); };
    const timer = setTimeout(done, STDIN_MS);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c: string) => { if (buf.length < max) buf += c; });
    process.stdin.on("end", done);
    process.stdin.on("error", done);
  });
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

/** Tell the connector something it only records: nothing is waited for past the write, and no connector is no error. */
function note(socket: string, msg: Record<string, unknown>): Promise<void> {
  return new Promise((resolve) => {
    const sock = net.createConnection(socket);
    const done = () => { clearTimeout(timer); sock.destroy(); resolve(); };
    const timer = setTimeout(done, CONNECT_MS);
    sock.on("error", done);
    sock.on("connect", () => sock.end(`${JSON.stringify(msg)}\n`, done));
  });
}

async function main(): Promise<void> {
  const mode = process.argv[2];
  const dir = arg("--dir");
  const socket = arg("--socket");
  if ((mode !== "ask" && mode !== "settled") || !dir || !socket) {
    process.stderr.write("usage: approval-hook ask|settled [--agent codex [--idle <s>] | --agent cursor --hold <seconds>] --dir <config dir> --socket <path>\n");
    return;
  }
  const agentArg = arg("--agent");
  const agent = agentArg === "cursor" ? "cursor" : agentArg === "codex" ? "codex" : "claude";
  // Decided from the environment before stdin is read, where it can be: an unattended session costs nothing.
  if (agent !== "cursor" && skipReason(process.env, null, mode, agent) !== null) return;
  if (agent === "cursor" && (optedOut(process.env) || !process.env.CURSOR_INVOKED_AS || process.env.CLAW_CONNECTOR_AGENT)) return;
  const holdS = Number(arg("--hold"));
  const max = mode === "settled" && agent === "claude" ? MAX_BATCH_STDIN : MAX_STDIN;
  const text = await readStdin(max);
  if (text.length >= max) return;
  let event: unknown;
  try { event = JSON.parse(text); } catch { return; }
  if (typeof event !== "object" || event === null || Array.isArray(event)) return;
  if (agent !== "cursor" && skipReason(process.env, event as Record<string, unknown>, mode, agent) !== null) return;

  if (agent === "claude" && mode === "ask" && refusedAtOnce(event as Record<string, unknown>)) {
    const out = JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: SUBAGENT_REFUSAL } } });
    await new Promise<void>((resolve) => process.stdout.write(out, () => resolve()));
    const { session_id, tool_name, agent_id, agent_type } = event as Record<string, unknown>;
    await note(socket, { v: 1, type: "refused", dir, event: { session_id, tool_name, agent_id, agent_type } });
    return;
  }

  // Of a finished batch of calls only those Claude Code denied by itself say anything: any other batch is not sent at all.
  if (mode === "settled" && (event as { hook_event_name?: unknown }).hook_event_name === "PostToolBatch") {
    const denied = autoDeniedCalls((event as { tool_calls?: unknown }).tool_calls);
    if (!denied.length) return;
    event = { ...event, tool_calls: denied };
  } else if (text.length >= MAX_STDIN) return;

  // Codex: only the TUI, only a terminal nobody is typing in, and only until someone does.
  let tty: string | null = null;
  let since = 0;
  if (agent === "codex" && mode === "ask") {
    if (!codexTuiTranscript((event as { transcript_path?: unknown }).transcript_path)) return;
    tty = terminalOf(process.ppid);
    const last = tty ? lastInputMs(tty) : null;
    if (!tty || last === null) return;
    const idle = Number(arg("--idle") ?? DEFAULT_IDLE_S);
    if (Date.now() - last < (Number.isFinite(idle) && idle >= 0 ? idle : DEFAULT_IDLE_S) * 1000) return;
    since = last;
  }

  // The end of a turn (Claude Code's `Stop` or `StopFailure`, Codex's `Stop`): the terminal it runs in, so the connector can tell
  // whether anyone is at it before it tells the owner the turn ended (approvals.ts). Codex: only the TUI, as for its questions.
  let endTty: string | null = null;
  const hookEvent = (event as { hook_event_name?: unknown }).hook_event_name;
  if (mode === "settled" && agent !== "cursor" && (hookEvent === "Stop" || hookEvent === "StopFailure")) {
    if (agent === "codex" && !codexTuiTranscript((event as { transcript_path?: unknown }).transcript_path)) return;
    endTty = terminalOf(process.ppid);
  }

  const reply = await new Promise<string>((resolve) => {
    let buf = "";
    let watch: NodeJS.Timeout | undefined;
    const sock = net.createConnection(socket);
    const connectTimer = setTimeout(() => { sock.destroy(); resolve(""); }, CONNECT_MS);
    sock.setEncoding("utf8");
    sock.on("connect", () => {
      clearTimeout(connectTimer);
      const msg = agent === "cursor"
        ? { v: 1, type: mode, agent, dir, event, ...(mode === "ask" && Number.isFinite(holdS) && holdS > 0 ? { hold_ms: Math.round(holdS * 1000) } : {}) }
        // (a Claude Code question also names this process: the connector finds the terminal pane that runs it, to answer the prompt on its
        // screen when the card is answered, terminal-answer.ts)
        : { v: 1, type: mode, dir, ...(agent === "codex" ? { agent } : {}), ...(endTty ? { tty: endTty } : {}), ...(mode === "ask" && agent === "claude" ? { pid: process.pid } : {}), event };
      sock.write(`${JSON.stringify(msg)}\n`);
      if (mode === "settled") sock.end();
      // Someone typed in the terminal: the question is theirs there. Closing the socket withdraws the card.
      if (tty) watch = setInterval(() => { const t = lastInputMs(tty!); if (t === null || t > since) { sock.destroy(); resolve(""); } }, WATCH_MS);
    });
    sock.on("data", (c: string) => { if (buf.length < MAX_STDIN) buf += c; });
    sock.on("error", () => { clearTimeout(connectTimer); clearInterval(watch); resolve(""); });
    sock.on("close", () => { clearTimeout(connectTimer); clearInterval(watch); resolve(buf); });
    // Interrupted at the terminal: the connector sees the socket close.
    const leave = () => { sock.destroy(); process.exit(0); };
    process.once("SIGTERM", leave);
    process.once("SIGHUP", leave);
    process.once("SIGINT", leave);
  });
  if (mode !== "ask") return;
  const line = reply.split("\n")[0] ?? "";
  if (!line) return;
  let r: unknown;
  try { r = JSON.parse(line); } catch { return; }
  let decision = typeof r === "object" && r !== null ? (r as { decision?: unknown }).decision : null;
  if (typeof decision !== "object" || decision === null) return;
  if (agent === "cursor") {
    // Only a refusal is ever printed for Cursor: an `allow` would change nothing there, and nothing printed lets Cursor ask.
    const d = decision as { permission?: unknown; user_message?: unknown; agent_message?: unknown };
    if (d.permission !== "deny") return;
    const out = JSON.stringify({ permission: "deny", user_message: String(d.user_message ?? ""), agent_message: String(d.agent_message ?? "") });
    await new Promise<void>((resolve) => process.stdout.write(out, () => resolve()));
    return;
  }
  const behavior = (decision as { behavior?: unknown }).behavior;
  if (behavior !== "allow" && behavior !== "deny") return;
  // Codex fails a hook that returns anything but `behavior` and `message`.
  if (agent === "codex") {
    const message = (decision as { message?: unknown }).message;
    decision = { behavior, ...(behavior === "deny" && typeof message === "string" ? { message } : {}) };
  }
  const out = JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision } });
  // Written in full before the exit below (stdout is asynchronous on some platforms).
  await new Promise<void>((resolve) => process.stdout.write(out, () => resolve()));
}

main().then(() => process.exit(0), (e) => {
  process.stderr.write(`approval-hook: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(0);
});
