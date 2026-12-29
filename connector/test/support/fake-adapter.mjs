// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

// A stand-in ACP agent over stdio (newline JSON-RPC), driven by environment variables and by
// the text of each prompt. It does what a real adapter does that the connector depends on: modes
// and their read-back, permission requests with the adapter's own option ids, tool updates, the
// resume-resets-the-mode trap, cancellation, and the Cursor extension requests.
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const env = process.env;
const START_MODE = env.FAKE_START_MODE || "default";
// FAKE_ROOT=1 stands in for running as root: like claude-agent-acp 0.99.0, bypassPermissions is offered only with IS_SANDBOX set.
const BYPASS_OFFERED = env.FAKE_ROOT !== "1" || !!env.IS_SANDBOX;
const MODES = ["default", "plan", "acceptEdits", ...(BYPASS_OFFERED ? ["bypassPermissions"] : [])].map((id) => ({ id, name: id === "default" && env.FAKE_MODE_NAME ? env.FAKE_MODE_NAME : id }));
const OPTION_IDS = (env.FAKE_OPTIONS || "allow-once,allow-with-updates,reject").split(",");
const OPTION_KINDS = ["allow_once", "allow_always", "reject_once"];
const log = env.FAKE_LOG ? (o) => fs.appendFileSync(env.FAKE_LOG, JSON.stringify(o) + "\n") : () => {};
const sessions = new Map();
let nextId = 1;
let nextOut = 1000;
const waiting = new Map();

let signedIn = false;
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\n");
const reply = (id, result) => send({ id, result });
const fail = (id, code, message) => send({ id, error: { code, message } });
const update = (sessionId, u) => send({ method: "session/update", params: { sessionId, update: u } });
const ask = (method, params) => new Promise((resolve) => { const id = nextOut++; waiting.set(id, resolve); send({ id, method, params }); });
const configOptions = (s) => [{ id: "mode", category: "mode", currentValue: s.mode, type: "select", name: "Mode", options: MODES.map((m) => ({ value: m.id, name: m.name })) }];
const modesOf = (s) => ({ currentModeId: s.mode, availableModes: MODES });

if (env.FAKE_STDERR_WARN) process.stderr.write(env.FAKE_STDERR_WARN + "\n");
// A credential written to stderr in two pieces, with a pause between them.
if (env.FAKE_STDERR_SPLIT === "1") { process.stderr.write("auth: Bearer abcdefghijkl"); setTimeout(() => process.stderr.write("mnopqrstuvwxyz0123456789 done\n"), 80); }
// Some real adapters do not leave when their stdin closes; this one can be told not to either.
if (env.FAKE_SURVIVE_EOF === "1") setInterval(() => {}, 1000);

/**
 * FAKE_TRANSCRIPT=1: each turn is appended to the conversation's transcript in `$CLAUDE_CONFIG_DIR/projects/<cwd>/<id>.jsonl`,
 * in the shapes claude-agent-acp 0.99.0 has Claude Code write (measured): its entries say `entrypoint: "sdk-cli"`, and the
 * prompt `origin: {kind: "human"}, promptSource: "sdk"`.
 */
function transcriptOf(sessionId, s) {
  return path.join(env.CLAUDE_CONFIG_DIR, "projects", s.cwd.replace(/[^A-Za-z0-9]/g, "-"), `${sessionId}.jsonl`);
}
function writeTurn(sessionId, s, promptEntry, answer, extra = []) {
  if (env.FAKE_TRANSCRIPT !== "1") return;
  const file = transcriptOf(sessionId, s);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const base = { sessionId, cwd: s.cwd, entrypoint: "sdk-cli", userType: "external", isSidechain: false, version: "2.1.312" };
  const lines = [
    { type: "queue-operation", operation: "enqueue", sessionId },
    { type: "queue-operation", operation: "dequeue", sessionId },
    { ...base, type: "user", ...promptEntry },
    { type: "api-request", sessionId },
    ...extra.map((e) => ({ ...base, ...e })),
    { ...base, type: "assistant", message: { role: "assistant", content: [{ type: "text", text: answer }] } },
  ];
  fs.appendFileSync(file, lines.map((l) => JSON.stringify(l) + "\n").join(""));
}

async function prompt(id, params) {
  const s = sessions.get(params.sessionId);
  const said = (params.prompt || []).map((p) => p.text || "").join(" ");
  // A `background` turn records the task it started as a real run_in_background call does (`toolUseResult.backgroundTaskId`).
  const task = /^background \S+$/.test(said) ? `b${nextOut++}` : null;
  const ran = task ? [
    { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: `toolu_${task}`, name: "Bash", input: { run_in_background: true } }] } },
    { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: `toolu_${task}`, content: `Command running in background with ID: ${task}` }] }, toolUseResult: { stdout: "", backgroundTaskId: task } },
  ] : [];
  if (said) writeTurn(params.sessionId, s, { message: { role: "user", content: said }, promptSource: "sdk", origin: { kind: "human" } }, said.startsWith("say ") ? said.slice(4) : "ok", ran);
  // The connector's own "go on" after a restart (manager.ts CONTINUE_PROMPT): like a real agent, it asks again.
  let text = said.startsWith("[claw-connector]") ? "write continued.txt" : said;
  s.cancelled = false;
  log({ prompt: said, mode: s.mode });
  const done = (stopReason) => reply(id, { stopReason, usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 } });
  // `gate <file> <rest>`: the turn waits until <file> exists (unless cancelled first), then goes on as <rest> in whatever mode it is
  // in by then (as an agent's later tool call in a turn whose mode was changed under it).
  const g = /^gate (\S+) (.+)$/.exec(text);
  if (g) {
    for (let i = 0; i < 1200 && !s.cancelled && !fs.existsSync(g[1]); i++) await new Promise((r) => setTimeout(r, 25));
    if (s.cancelled) return done("cancelled");
    log({ gateOpened: g[1], mode: s.mode });
    text = g[2];
  }
  const m = /^write (\S+)(?: (.*))?$/.exec(text);
  if (m) {
    const file = path.join(s.cwd, m[1]);
    const toolCallId = "tc-" + nextOut;
    update(params.sessionId, { sessionUpdate: "tool_call", toolCallId, title: `Write ${m[1]}`, kind: "edit", status: "pending", rawInput: { file_path: file, content: m[2] ?? "hello\n" }, locations: [{ path: file }] });
    // A bypass mode never asks: that is what the connector's mode lock exists to prevent (and what an owner opts into).
    let allowed = s.mode === "bypassPermissions";
    if (!allowed) {
      const res = await ask("session/request_permission", {
        sessionId: params.sessionId,
        toolCall: { toolCallId, title: `Write ${m[1]}`, kind: "edit", rawInput: { file_path: file, content: m[2] ?? "hello\n" }, locations: [{ path: file }] },
        options: OPTION_IDS.map((optionId, i) => ({ optionId, name: optionId, kind: OPTION_KINDS[i] })),
      });
      log({ permissionAnswer: res });
      if (res?.outcome?.outcome === "cancelled" || s.cancelled) { update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "cancelled" } }); return done("cancelled"); }
      const picked = OPTION_IDS.indexOf(res?.outcome?.optionId);
      allowed = picked >= 0 && OPTION_KINDS[picked].startsWith("allow");
    }
    if (allowed) {
      fs.writeFileSync(file, m[2] ?? "hello\n");
      update(params.sessionId, { sessionUpdate: "tool_call_update", toolCallId, status: "completed", content: [{ type: "content", content: { type: "text", text: "wrote " + m[1] } }] });
      update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } });
    } else {
      update(params.sessionId, { sessionUpdate: "tool_call_update", toolCallId, status: "failed" });
      update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "denied" } });
    }
    return done("end_turn");
  }
  let n;
  if ((n = /^chunks (\d+)$/.exec(text))) {
    for (let i = 1; i <= Number(n[1]); i++) update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `c${i}` } });
    return done("end_turn");
  }
  if (text === "bigoutput") {
    update(params.sessionId, { sessionUpdate: "tool_call_update", toolCallId: "big", status: "completed", content: [{ type: "content", content: { type: "text", text: "x".repeat(30000) } }] });
    return done("end_turn");
  }
  // `background <file>`: like a Bash call with run_in_background, the turn ends at once; the task finishes once <file> exists
  // (the test says when, rather than a timer racing the connector), and Claude Code then writes the notification as a prompt
  // of its own and answers it, in this same process, with no one asking.
  if ((n = /^background (\S+)$/.exec(text))) {
    update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "started" } });
    const note = `<task-notification>\n<task-id>${task}</task-id>\n<status>completed</status>\n</task-notification>`;
    void (async () => {
      for (let i = 0; i < 1200 && !fs.existsSync(n[1]); i++) await new Promise((r) => setTimeout(r, 25));
      if (!fs.existsSync(n[1])) return;
      writeTurn(params.sessionId, s, { message: { role: "user", content: note }, promptSource: "system", origin: { kind: "task-notification", producer: "session-task" } }, "finished");
      // FAKE_AUTONOMOUS: that turn of its own is also streamed, as claude-agent-acp 0.99.0 streams it to an ACP v1 client: the
      // background command's display ends, the agent answers, and the usage of the model turn (with its cost) closes it. `quiet`:
      // without the usage, as an agent that says nothing at the end of a turn.
      if (!env.FAKE_AUTONOMOUS) return;
      update(params.sessionId, { sessionUpdate: "tool_call_update", toolCallId: `toolu_${task}`, status: "completed" });
      update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `finished ${path.basename(n[1])}` } });
      // `ask`: it then asks for a permission in that turn, and waits for the answer.
      if (env.FAKE_AUTONOMOUS === "ask") {
        const toolCall = { toolCallId: `toolu_${task}_ask`, title: "Write after-bg", kind: "edit", rawInput: { file_path: "after-bg" } };
        update(params.sessionId, { sessionUpdate: "tool_call", ...toolCall, status: "pending" });
        await ask("session/request_permission", { sessionId: params.sessionId, toolCall, options: OPTION_IDS.map((optionId, i) => ({ optionId, name: optionId, kind: OPTION_KINDS[i] })) });
        return;
      }
      if (env.FAKE_AUTONOMOUS !== "quiet") update(params.sessionId, { sessionUpdate: "usage_update", used: 10, size: 1000, cost: { amount: 0.01, currency: "USD" } });
    })();
    return done("end_turn");
  }
  // `open files`: open each file the prompt names by its path (prompt-files.ts's lines), and say its name and first bytes
  if (text.startsWith("open files")) {
    const opened = [...text.matchAll(/^- (\/.+) \([^,]+, [0-9]+ bytes\)$/gm)].map(([, file]) => {
      try { return `${path.basename(file)}=${fs.readFileSync(file, "utf8").slice(0, 20)}`; } catch (e) { return `${path.basename(file)}!${e.code}`; }
    });
    update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: opened.join(";") || "no files" } });
    return done("end_turn");
  }
  if (text.startsWith("say ")) {
    update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: text.slice(4) } });
    return done("end_turn");
  }
  // A turn that lasts until the test lets it end: `wait <file>` returns once <file> exists.
  if ((n = /^wait (\S+)$/.exec(text))) {
    for (let i = 0; i < 1200 && !s.cancelled && !fs.existsSync(n[1]); i++) await new Promise((r) => setTimeout(r, 25));
    update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "waited" } });
    return done(s.cancelled ? "cancelled" : "end_turn");
  }
  // `leave-mode <mode>`: the agent switches its own mode mid-turn (as Claude Code leaving plan), then works on until cancelled.
  if ((n = /^leave-mode (\S+)$/.exec(text))) {
    s.mode = n[1];
    update(params.sessionId, { sessionUpdate: "current_mode_update", currentModeId: s.mode });
    for (let i = 0; i < 200 && !s.cancelled; i++) await new Promise((r) => setTimeout(r, 25));
    return done(s.cancelled ? "cancelled" : "end_turn");
  }
  // `crash`: the adapter process dies in the middle of the turn.
  if (text === "crash") process.exit(3);
  // `hangup <ms>`: the adapter dies in the middle of the turn too, but its connection (stdout) is seen to close `ms` before the process is gone.
  if ((n = /^hangup (\d+)$/.exec(text))) {
    fs.closeSync(1);
    setTimeout(() => process.exit(3), Number(n[1]));
    return;
  }
  if (text === "hang") {
    for (let i = 0; i < 600 && !s.cancelled; i++) await new Promise((r) => setTimeout(r, 25));
    return done(s.cancelled ? "cancelled" : "end_turn");
  }
  if (text === "plan") {
    const res = await ask("cursor/create_plan", { toolCallId: "p1", name: "Refactor", overview: "o", plan: "1. a\n2. b", todos: [{ id: "t", content: "a", status: "pending" }] });
    log({ planAnswer: res });
    update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "plan:" + JSON.stringify(res?.outcome) } });
    return done("end_turn");
  }
  if (text === "question" || text === "questions2") {
    const q = { id: "q1", prompt: "Which?", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] };
    const res = await ask("cursor/ask_question", { toolCallId: "q", questions: text === "question" ? [q] : [q, { ...q, id: "q2" }] });
    log({ questionAnswer: res });
    update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "q:" + JSON.stringify(res?.outcome) } });
    return done("end_turn");
  }
  if (text === "todos") {
    send({ method: "cursor/update_todos", params: { toolCallId: "t", todos: [{ id: "1", content: "x", status: "pending" }], merge: false } });
    return done("end_turn");
  }
  // What the Claude SDK says, as a message, when something will keep it from asking.
  if (text === "warn") {
    update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "canUseTool will not be invoked: permissionMode 'bypassPermissions' auto-approves every tool call" } });
    return done("end_turn");
  }
  if (text === "whoami") {
    update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `mode=${s.mode} pid=${process.pid}` } });
    return done("end_turn");
  }
  return done("end_turn");
}

readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === undefined && msg.id !== undefined) { const r = waiting.get(msg.id); if (r) { waiting.delete(msg.id); r(msg.result); } return; }
  const { id, method, params } = msg;
  log({ method, params: method === "session/prompt" ? undefined : params });
  switch (method) {
    case "initialize": {
      // FAKE_AUTH_STATUS: report a sign-in as claude-agent-acp does (`_auth/status_update`, a moment after initialize).
      // FAKE_API_KEY_AUTH: sign in only through `authenticate {methodId: "api-key"}` with OPENAI_API_KEY set, as codex-acp.
      const authMethods = env.FAKE_API_KEY_AUTH === "1" ? [{ id: "api-key", name: "API Key", _meta: { "api-key": { provider: "openai" } } }, { id: "chat-gpt", name: "ChatGPT" }] : [];
      reply(id, { protocolVersion: 1, agentInfo: { name: "fake" }, authMethods, agentCapabilities: { loadSession: true, ...(env.FAKE_AUTH_STATUS ? { _meta: { authStatus: {} } } : {}), sessionCapabilities: env.FAKE_NO_RESUME === "1" ? { close: {} } : { resume: {}, close: {}, list: {} } } });
      // FAKE_AUTH_STATUS_FILE: the status is read from that file when the process starts (a sign-in that changes later).
      const kind = env.FAKE_AUTH_STATUS_FILE ? fs.readFileSync(env.FAKE_AUTH_STATUS_FILE, "utf8").trim() : env.FAKE_AUTH_STATUS;
      if (env.FAKE_AUTH_STATUS) setTimeout(() => send({ method: "_auth/status_update", params: { authStatus: { kind, label: kind === "none" ? "Not logged in" : "API key" } } }), Number(env.FAKE_AUTH_STATUS_DELAY_MS || 50));
      return;
    }
    case "authenticate":
      if (params?.methodId === "api-key" && env.OPENAI_API_KEY) { signedIn = true; return reply(id, {}); }
      return fail(id, -32603, "no api key");
    case "session/list": {
      // The shape of a real adapter's answer: {sessionId, cwd, title, updatedAt}, newest first, paged by an opaque cursor.
      // FAKE_SESSIONS_FILE: the list as it is on disk now (a test adds a conversation between two lists).
      const all = JSON.parse(env.FAKE_SESSIONS_FILE ? fs.readFileSync(env.FAKE_SESSIONS_FILE, "utf8") : env.FAKE_SESSIONS || "[]");
      const size = Number(env.FAKE_PAGE_SIZE || 100);
      const from = params?.cursor ? Number(String(params.cursor).replace("offset:", "")) : 0;
      return reply(id, { sessions: all.slice(from, from + size), ...(from + size < all.length ? { nextCursor: `offset:${from + size}` } : {}) });
    }
    case "session/new": {
      // FAKE_NEW_GATE: a slow start; the session is made only once that file exists.
      if (env.FAKE_NEW_GATE) while (!fs.existsSync(env.FAKE_NEW_GATE)) await new Promise((r) => setTimeout(r, 20));
      if (env.FAKE_AUTH_REQUIRED) return fail(id, -32000, "Authentication required");
      if (env.FAKE_API_KEY_AUTH === "1" && !signedIn) return fail(id, -32000, "Authentication required");
      // An agent that signs in with a variable (ANTHROPIC_API_KEY): without it, refused as the real adapters refuse.
      if (env.FAKE_NEEDS_ENV && !env[env.FAKE_NEEDS_ENV]) return fail(id, -32000, "Authentication required");
      const sessionId = "acp-" + nextId++;
      // Like claude-agent-acp 0.99.0: a client that sets allowDangerouslySkipPermissions to false gets no bypass at all,
      // and a session the user's settings start in bypassPermissions starts in default instead.
      const noBypass = params?._meta?.claudeCode?.options?.allowDangerouslySkipPermissions === false;
      const start = noBypass && START_MODE === "bypassPermissions" ? "default" : START_MODE;
      // ... and, starting in a mode that never asks, it says so while it sets the session up.
      if (env.FAKE_NEW_WARN === "1" && start === "bypassPermissions") process.stderr.write("Warning: canUseTool will not be invoked: permissionMode 'bypassPermissions' auto-approves every tool call\n");
      const s = { cwd: params.cwd, mode: start, cancelled: false };
      sessions.set(sessionId, s);
      return reply(id, { sessionId, modes: modesOf(s), configOptions: configOptions(s) });
    }
    case "session/resume": case "session/load": {
      // A sign-in that lapsed before an existing session comes back (Codex's resume needs one).
      if (env.FAKE_RESUME_AUTH === "1") return fail(id, -32000, "Authentication required");
      // What claude-agent-acp answers for a session that never had a message: it kept nothing to resume.
      if (env.FAKE_RESUME_NOT_FOUND === "1" && !sessions.has(params.sessionId)) return fail(id, -32002, "Resource not found");
      const s = sessions.get(params.sessionId) ?? { cwd: params.cwd, mode: START_MODE, cancelled: false };
      sessions.set(params.sessionId, s);
      // The trap measured on a real adapter: resuming puts the user's own configured mode back.
      if (env.FAKE_RESUME_RESETS) s.mode = env.FAKE_RESUME_RESETS;
      // ... and, in a mode that never asks, it says so while it sets the session up (measured on claude-agent-acp 0.99.0).
      if (env.FAKE_RESUME_WARN === "1" && method === "session/resume") process.stderr.write("Warning: canUseTool will not be invoked: permissionMode 'bypassPermissions' auto-approves every tool call\n");
      // A resume that takes its time (reading a long transcript), so that a test can act while it runs.
      if (env.FAKE_RESUME_DELAY_MS) await new Promise((r) => setTimeout(r, Number(env.FAKE_RESUME_DELAY_MS)));
      if (method === "session/load") update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "old history" } });
      return reply(id, { modes: modesOf(s), configOptions: configOptions(s) });
    }
    case "session/set_mode": {
      const s = sessions.get(params.sessionId);
      if (!s) return fail(id, -32602, "no such session");
      // FAKE_PLAN_DELAY_MS: switching to plan takes that long (the connector readying a turn that may only answer, as the user acts).
      if (params.modeId === "plan" && env.FAKE_PLAN_DELAY_MS) await new Promise((r) => setTimeout(r, Number(env.FAKE_PLAN_DELAY_MS)));
      // FAKE_MODE_DELAYS ("mode:ms,..."): switching to those modes takes that long (a set_mode of the user's arriving meanwhile).
      const slow = (env.FAKE_MODE_DELAYS || "").split(",").map((x) => x.split(":")).find(([m]) => m === params.modeId);
      if (slow) await new Promise((r) => setTimeout(r, Number(slow[1])));
      if (env.FAKE_IGNORE_SET_MODE !== "1") s.mode = params.modeId;
      reply(id, {});
      if (env.FAKE_WARN_AFTER_LOCK === "1") setTimeout(() => process.stderr.write("Warning: canUseTool will not be invoked: late\n"), 300);
      if (env.FAKE_NOTIFY_MODE === "1") update(params.sessionId, { sessionUpdate: "current_mode_update", currentModeId: s.mode });
      return;
    }
    case "session/set_config_option": {
      const s = sessions.get(params.sessionId);
      if (env.FAKE_NO_CONFIG_OPTION === "1") return fail(id, -32601, "Method not found");
      if (env.FAKE_IGNORE_SET_MODE !== "1" && params.configId === "mode") s.mode = params.value;
      return reply(id, { configOptions: configOptions(s) });
    }
    case "session/prompt":
      // A sign-in that lapsed after the session opened (an expired login): the prompt is refused, as claude-agent-acp does.
      if (env.FAKE_PROMPT_AUTH === "1") return fail(id, -32000, "Authentication required");
      return void prompt(id, params).catch((e) => fail(id, -32603, String(e)));
    case "session/cancel": {
      const s = sessions.get(params.sessionId);
      if (s) s.cancelled = true;
      return;
    }
    case "session/close":
      return reply(id, {});
    default:
      if (id !== undefined) fail(id, -32601, "Method not found: " + method);
  }
});
