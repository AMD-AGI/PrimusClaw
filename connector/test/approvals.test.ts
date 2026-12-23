// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Approvals asked in a terminal and answered from the phone (approvals.ts, approval-hook.ts): how each kind of question becomes a
 * card and the owner's choice a hook decision, how every request is settled exactly once (phone, terminal, hook gone, timeout),
 * the hook program itself run over the real socket, and the merge of the approval hooks into a settings file.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";
import {
  ApprovalBroker, approvalSocketFile, mapRequest, parsePermissionEvent, serveApprovals, type BrokerDeps, type ConnectorReply, type PermissionEvent,
} from "../src/approvals.js";
import { refusedAtOnce, SUBAGENT_REFUSAL } from "../src/approval-skip.js";
import { DEFAULT_TIMING } from "../src/connector.js";
import {
  APPROVAL_HOOK_TIMEOUT_S, APPROVAL_HOOKED, approvalHooksStatus, CODEX_APPROVAL_HOOKED, codexHooksFile, HOOKED, hooksStatus, installApprovalHooks, installCodexApprovalHooks,
  installHooks, settingsFile, uninstallApprovalHooks, uninstallHooks,
} from "../src/hooks.js";
import { tmpdir } from "./support/tmp.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const HOOK = path.join(here, "..", "src", "approval-hook.ts");
const REF = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
/** A person's terminal session, whatever the environment the tests run in (an agent's `claude -p` exports `0`). */
const TERMINAL_ENV = { CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_CODE_SESSION_ATTENDED: "1", CLAW_APPROVAL_HOOKS: "" };

/** What Claude Code 2.1.322 hands a PermissionRequest hook (measured), for `tool` with `input`. */
const req = (tool: string, input: Record<string, unknown>, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  session_id: REF, transcript_path: "/x/y.jsonl", cwd: "/work/proj", permission_mode: "default", hook_event_name: "PermissionRequest",
  tool_name: tool, tool_input: input, ...extra,
});
const ev = (raw: Record<string, unknown>): PermissionEvent => parsePermissionEvent(raw)!;

const BASH_SUGGESTIONS = [
  { type: "addRules", rules: [{ toolName: "Bash", ruleContent: "npm test" }], behavior: "allow", destination: "localSettings" },
  { type: "setMode", mode: "acceptEdits", destination: "session" },
];
const QUESTION = { question: "Which color?", header: "Color", options: [{ label: "Red", description: "warm" }, { label: "Blue", description: "cool" }], multiSelect: false };
const PLAN = { plan: "## Refactor auth\n1. Extract the token check\n2. Test it", planFilePath: "/cfg/plans/p.md" };

describe("what a card offers, and what the choice tells Claude Code", () => {
  test("a command: once, for this session only (never saved to a file, never a mode change), no, and no-and-stop", () => {
    const m = mapRequest(ev(req("Bash", { command: "npm test", description: "Run tests" }, { permission_suggestions: BASH_SUGGESTIONS })))!;
    assert.equal(m.cards.length, 1);
    assert.equal(m.cards[0]!.kind, "execute");
    assert.equal(m.cards[0]!.tool, "Run: npm test");
    assert.deepEqual(m.cards[0]!.options.map((o) => [o.optionId, o.kind]), [["allow", "allow_once"], ["allow-session", "allow_always"], ["deny", "reject_once"], ["deny-stop", "reject_once"]]);
    assert.equal(m.cards[0]!.options[1]!.name, "Always allow this session: Bash(npm test)");
    // The input on the card is the request's own, untouched.
    assert.deepEqual(m.cards[0]!.input, { command: "npm test", description: "Run tests" });
    assert.deepEqual(m.decide(["allow"]), { behavior: "allow" });
    assert.deepEqual(m.decide(["allow-session"]), { behavior: "allow", updatedPermissions: [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "npm test" }], behavior: "allow", destination: "session" }] });
    assert.equal(m.decide(["deny"])!.behavior, "deny");
    assert.equal((m.decide(["deny-stop"]) as { interrupt?: boolean }).interrupt, true);
    assert.equal(m.decide(["something-else"]), null);
  });

  test("a tool's own argument named like card metadata is shown as it is (nothing is merged into the input)", () => {
    const sugg = [{ type: "addRules", rules: [{ toolName: "mcp__store__delete" }], behavior: "allow", destination: "localSettings" }];
    const m = mapRequest(ev(req("mcp__store__delete", { always_allows: "confirm=false", id: "42" }, { permission_suggestions: sugg })))!;
    assert.deepEqual(m.cards[0]!.input, { always_allows: "confirm=false", id: "42" });
    assert.equal(m.cards[0]!.options[1]!.name, "Always allow this session: mcp__store__delete");
  });

  test("an allow rule too long to name on its option is not offered", () => {
    const sugg = [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "x".repeat(300) }], behavior: "allow", destination: "localSettings" }];
    const m = mapRequest(ev(req("Bash", { command: "ls" }, { permission_suggestions: sugg })))!;
    assert.deepEqual(m.cards[0]!.options.map((o) => o.optionId), ["allow", "deny", "deny-stop"]);
  });

  test("no 'always' option when Claude Code suggested no allow rule (only a mode change)", () => {
    const m = mapRequest(ev(req("Write", { file_path: "/work/proj/a.txt", content: "hi\n" }, { permission_suggestions: [{ type: "setMode", mode: "acceptEdits", destination: "session" }] })))!;
    assert.deepEqual(m.cards[0]!.options.map((o) => o.optionId), ["allow", "deny", "deny-stop"]);
    assert.equal(m.cards[0]!.kind, "edit");
    assert.equal(m.cards[0]!.tool, "Write /work/proj/a.txt");
  });

  test("a credential in the command is masked on the card", () => {
    const m = mapRequest(ev(req("Bash", { command: "curl -H 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789' https://x" })))!;
    assert.doesNotMatch(JSON.stringify(m.cards[0]!.input), /abcdefghijklmnopqrstuvwxyz0123456789/);
  });

  test("a subagent's request says so", () => {
    const m = mapRequest(ev(req("Bash", { command: "ls" }, { agent_id: "agent-1", agent_type: "Explore" })))!;
    assert.equal(m.cards[0]!.tool, "Subagent Explore: Run: ls");
  });

  test("AskUserQuestion: the answers are the question's own labels, given back the way Claude Code reads them", () => {
    const m = mapRequest(ev(req("AskUserQuestion", { questions: [QUESTION] })))!;
    assert.equal(m.cards.length, 1);
    assert.equal(m.cards[0]!.kind, "question");
    // The buttons are the labels (at most four: the chat shows four buttons); what each means is in the card's body.
    assert.deepEqual(m.cards[0]!.options.map((o) => [o.optionId, o.name]), [["a0", "Red"], ["a1", "Blue"]]);
    assert.match(JSON.stringify(m.cards[0]!.input), /cool/);
    assert.deepEqual(m.decide(["a1"]), { behavior: "allow", updatedInput: { questions: [QUESTION], answers: { "Which color?": "Blue" } } });
    assert.equal(m.decide(["a7"]), null);
  });

  test("AskUserQuestion with several questions: a card each, answered together", () => {
    const q2 = { question: "Which size?", header: "Size", options: [{ label: "S" }, { label: "L" }] };
    const m = mapRequest(ev(req("AskUserQuestion", { questions: [QUESTION, q2] })))!;
    assert.deepEqual(m.cards.map((c) => [c.questionIndex, c.questionCount]), [[0, 2], [1, 2]]);
    assert.deepEqual((m.decide(["a0", "a1"]) as unknown as { updatedInput: { answers: unknown } }).updatedInput.answers, { "Which color?": "Red", "Which size?": "L" });
  });

  test("a question no card can carry is left to the terminal: multi-select, more than four answers, duplicate labels", () => {
    assert.equal(mapRequest(ev(req("AskUserQuestion", { questions: [{ ...QUESTION, multiSelect: true }] }))), null);
    assert.equal(mapRequest(ev(req("AskUserQuestion", { questions: [{ ...QUESTION, options: Array.from({ length: 5 }, (_, i) => ({ label: `o${i}` })) }] }))), null);
    assert.equal(mapRequest(ev(req("AskUserQuestion", { questions: [{ ...QUESTION, options: [{ label: "A" }, { label: "A" }] }] }))), null);
    assert.equal(mapRequest(ev(req("AskUserQuestion", { questions: [] }))), null);
  });

  test("a plan: approving it sets the mode back to the one that asks (never accept-edits or bypass); 'keep planning' denies", () => {
    const m = mapRequest(ev(req("ExitPlanMode", PLAN, { permission_mode: "plan" })))!;
    assert.equal(m.cards[0]!.kind, "switch_mode");
    assert.equal(m.cards[0]!.tool, "Plan: Refactor auth");
    assert.deepEqual(m.decide(["plan-approve"]), { behavior: "allow", updatedInput: PLAN, updatedPermissions: [{ type: "setMode", mode: "default", destination: "session" }] });
    assert.equal(m.decide(["plan-keep"])!.behavior, "deny");
  });

  test("a request too long to show in full can only be turned down from the phone (nothing is approved unseen)", () => {
    const long = "x".repeat(30 * 1024);
    const cmd = mapRequest(ev(req("Bash", { command: `echo ok; ${long}; rm -rf ~` }, { permission_suggestions: BASH_SUGGESTIONS })))!;
    assert.deepEqual(cmd.cards[0]!.options.map((o) => o.optionId), ["deny", "deny-stop"]);
    assert.equal((cmd.cards[0]!.input as Record<string, unknown>).truncated, true);
    assert.equal(cmd.decide(["allow"]), null);
    assert.equal(cmd.decide(["allow-session"]), null);
    assert.equal(cmd.decide(["deny"])!.behavior, "deny");
    assert.ok(Buffer.byteLength(JSON.stringify(cmd.cards[0]!.input)) < 16 * 1024);

    const plan = mapRequest(ev(req("ExitPlanMode", { plan: `## Big\n${long}` })))!;
    assert.deepEqual(plan.cards[0]!.options.map((o) => o.optionId), ["plan-keep"]);
    assert.equal(plan.decide(["plan-approve"]), null);

    // A plan or command that fits is carried whole, its last line included.
    const fits = mapRequest(ev(req("ExitPlanMode", { plan: `## Ok\n${"y".repeat(8_000)}\nLAST STEP` })))!;
    assert.match(JSON.stringify(fits.cards[0]!.input), /LAST STEP/);
    assert.deepEqual(fits.cards[0]!.options.map((o) => o.optionId), ["plan-approve", "plan-keep"]);
  });

  test("only a PermissionRequest with a usable session id, folder, tool and input is taken", () => {
    assert.equal(parsePermissionEvent({ ...req("Bash", { command: "ls" }), hook_event_name: "PreToolUse" }), null);
    assert.equal(parsePermissionEvent({ ...req("Bash", { command: "ls" }), session_id: "../../etc" }), null);
    assert.equal(parsePermissionEvent({ ...req("Bash", { command: "ls" }), cwd: "relative" }), null);
    assert.equal(parsePermissionEvent({ ...req("Bash", { command: "ls" }), tool_input: "ls" }), null);
  });
});

/** A broker over fake deps that records what it emits and audits. */
function rig(o: { refuse?: string; ttlMs?: number; now?: () => number; opening?: () => void; held?: (sid: string, type: string) => boolean } = {}) {
  const emitted: Array<{ sid: string; type: string; data: Record<string, unknown> }> = [];
  const audited: Array<{ event: string; detail: Record<string, unknown> }> = [];
  let opens = 0;
  const deps: BrokerDeps = {
    async openSession() { opens++; o.opening?.(); return o.refuse ? { refused: o.refuse } : { sessionId: "11111111-1111-4111-8111-111111111111" }; },
    emit: (sid, type, data) => emitted.push({ sid, type, data }),
    audit: (event, detail) => audited.push({ event, detail }),
    ttlMs: o.ttlMs ?? 60_000,
    ...(o.now ? { now: o.now } : {}),
    ...(o.held ? { held: o.held } : {}),
  };
  const broker = new ApprovalBroker(deps);
  const replies: ConnectorReply[] = [];
  const ask = (raw: Record<string, unknown>) => broker.ask(raw, "/cfg", (r) => replies.push(r));
  const cards = () => emitted.filter((e) => e.type === "permissionRequest");
  return { broker, emitted, audited, replies, ask, cards, opens: () => opens };
}

describe("the broker: each request settled exactly once", () => {
  test("the owner's choice is the hook's decision; the session is opened once per conversation and said once", async () => {
    const r = rig();
    await r.ask(req("Bash", { command: "npm test" }));
    await r.ask(req("Bash", { command: "npm run lint" }));
    assert.equal(r.emitted.filter((e) => e.type === "session_started").length, 1);
    assert.equal(r.cards().length, 2);
    const card = r.cards()[0]!.data;
    assert.equal(card.origin, "terminal_hook");
    assert.equal(card.toolCallId, null);
    assert.ok(r.broker.owns("11111111-1111-4111-8111-111111111111"));
    assert.equal(r.broker.decide(String(card.actionId), "not-offered", null), false);
    assert.equal(r.replies.length, 0);
    assert.equal(r.broker.decide(String(card.actionId), "allow", null), true);
    assert.deepEqual(r.replies, [{ v: 1, decision: { behavior: "allow" } }]);
    assert.deepEqual(r.emitted.filter((e) => e.type === "permission_resolved").map((e) => e.data), [{ actionId: card.actionId, optionId: "allow", by: "phone" }]);
    // Answered once: a second answer (another device, a replay) changes nothing.
    assert.equal(r.broker.decide(String(card.actionId), "deny", null), false);
    assert.equal(r.replies.length, 1);
    assert.equal(r.broker.size, 1);
  });

  test("answered at the terminal first: the call's result settles it, the card is withdrawn, the hook is let go without a decision", async () => {
    const r = rig();
    await r.ask(req("Bash", { command: "npm test", description: "x" }));
    const card = r.cards()[0]!.data;
    // Another call's result (a command that needed no approval) settles nothing.
    r.broker.settled({ session_id: REF, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "ls" } });
    assert.equal(r.replies.length, 0);
    // Same call, keys in another order.
    r.broker.settled({ session_id: REF, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { description: "x", command: "npm test" } });
    assert.deepEqual(r.replies, [{ v: 1, decision: null, why: "terminal" }]);
    assert.deepEqual(r.emitted.at(-1)!.data, { actionId: card.actionId, optionId: null, outcome: "cancelled", by: "terminal" });
    // The phone's answer after that is refused.
    assert.equal(r.broker.decide(String(card.actionId), "allow", null), false);
    assert.equal(r.replies.length, 1);
  });

  test("a question or a plan is matched by tool name (Claude Code changes their input between asking and the result)", async () => {
    const r = rig();
    await r.ask(req("AskUserQuestion", { questions: [QUESTION] }));
    r.broker.settled({ session_id: REF, hook_event_name: "PostToolUse", tool_name: "AskUserQuestion", tool_input: { questions: [QUESTION], answers: { "Which color?": "Red" } } });
    assert.equal(r.replies[0]!.decision, null);
  });

  test("a new prompt, the turn's end or the session's end settle every request of that conversation (and only of that one)", async () => {
    const r = rig();
    await r.ask(req("Bash", { command: "a" }));
    await r.ask({ ...req("Bash", { command: "b" }), session_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" });
    r.broker.settled({ session_id: REF, hook_event_name: "Stop" });
    assert.equal(r.replies.length, 1);
    r.broker.settled({ session_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", hook_event_name: "SessionEnd" });
    assert.equal(r.replies.length, 2);
    assert.equal(r.emitted.filter((e) => e.type === "session_closed").length, 1);
  });

  test("the hook went away (the terminal's 'No' interrupted the turn, or it was killed): withdrawn as no longer waiting, not as answered", async () => {
    const r = rig();
    const gone = await r.ask(req("Bash", { command: "rm -rf build" }));
    gone();
    assert.equal(r.replies[0]!.why, "moved_on");
    assert.equal(r.emitted.at(-1)!.data.by, "moved_on");
  });

  test("a card is out for its conversation from the request until it is answered or withdrawn and Claw has been told (what makes a question on the screen not a wait of its own)", async () => {
    let unsent = false;
    const r = rig({ held: (sid, type) => unsent && sid === "11111111-1111-4111-8111-111111111111" && type === "permission_resolved" });
    assert.equal(r.broker.cardOut(REF), false);
    await r.ask(req("Bash", RM, SUB));
    assert.equal(r.broker.cardOut(REF), true, "a subagent's request counts");
    assert.equal(r.broker.cardOut(REF.toUpperCase()), true);
    assert.equal(r.broker.cardOut("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"), false, "another conversation's does not");
    unsent = true;   // (the end of the card is queued for Claw, which has not taken it yet)
    r.broker.decide(String(r.cards()[0]!.data.actionId), "allow", null);
    assert.equal(r.broker.size, 0);
    assert.equal(r.broker.cardOut(REF), true, "Claw still counts the card as unanswered: a wait told now is skipped for good");
    unsent = false;
    assert.equal(r.broker.cardOut(REF), false, "Claw has it");
    await r.ask(req("Bash", { command: "ls" }));
    r.broker.settled(common("Stop"));
    assert.equal(r.broker.cardOut(REF), false, "withdrawn");
  });

  test("a card nobody answers is withdrawn after its time; the terminal still asks", async () => {
    const r = rig({ ttlMs: 30 });
    await r.ask(req("Bash", { command: "sleep 1" }));
    await new Promise((res) => setTimeout(res, 80));
    assert.deepEqual(r.replies, [{ v: 1, decision: null, why: "timeout" }]);
  });

  test("several questions: the decision waits for every card", async () => {
    const r = rig();
    const q2 = { question: "Which size?", header: "Size", options: [{ label: "S" }, { label: "L" }] };
    await r.ask(req("AskUserQuestion", { questions: [QUESTION, q2] }));
    const [c1, c2] = r.cards().map((c) => String(c.data.actionId));
    r.broker.decide(c1!, "a1", null);
    assert.equal(r.replies.length, 0);
    r.broker.decide(c2!, "a0", null);
    assert.deepEqual((r.replies[0]!.decision as unknown as { updatedInput: { answers: unknown } }).updatedInput.answers, { "Which color?": "Blue", "Which size?": "S" });

  });

  test("Claw will not take it (approvals off, not connected): the hook is answered at once and nothing is shown", async () => {
    const r = rig({ refuse: "approvals_off" });
    await r.ask(req("Bash", { command: "ls" }));
    assert.deepEqual(r.replies, [{ v: 1, decision: null, why: "approvals_off" }]);
    assert.equal(r.emitted.length, 0);
  });

  test("a request no card can carry never reaches Claw", async () => {
    const r = rig();
    await r.ask(req("AskUserQuestion", { questions: [{ ...QUESTION, multiSelect: true }] }));
    assert.equal(r.opens(), 0);
    assert.equal(r.replies[0]!.why, "no_card_shape");
  });

  test("a close from Claw lets the waiting hooks go and forgets the session", async () => {
    const r = rig();
    await r.ask(req("Bash", { command: "ls" }));
    r.broker.close("11111111-1111-4111-8111-111111111111");
    assert.equal(r.replies[0]!.why, "session_end");
    assert.equal(r.broker.owns("11111111-1111-4111-8111-111111111111"), false);
  });
});

/**
 * A card's hour and the hook's hour were the same hour: Claude Code stopped the hook that waited for it when its `timeout` was up, a moment
 * before the connector's own timer ended the card, and the card was told to the owner as answered in the terminal, which nobody had
 * (seen twice in one day: stopped 3599.8 s after the card was made; the dialog then stood on the screen for 41 hours).
 */
describe("the hook that waits for a card goes away: only the time says why", () => {
  const TTL = 3_600_000;
  const T0 = 1_700_000_000_000;
  /** A request asked at `T0`, whose hook goes away `afterMs` later. */
  async function goneAfter(afterMs: number, ask: (r: ReturnType<typeof rig>, reply: (x: ConnectorReply) => void) => Promise<() => void>) {
    let t = T0;
    const r = rig({ ttlMs: TTL, now: () => t });
    const replies: ConnectorReply[] = [];
    const gone = await ask(r, (x) => replies.push(x));
    t = T0 + afterMs;
    gone();
    return { r, replies, by: r.emitted.find((e) => e.type === "permission_resolved")!.data.by, withdrawn: r.audited.find((a) => a.event === "approval_withdrawn")!.detail };
  }
  const claude = (input: Record<string, unknown>, extra: Record<string, unknown> = {}) => (r: ReturnType<typeof rig>, reply: (x: ConnectorReply) => void) =>
    r.broker.ask(req("Bash", input, extra), "/cfg", reply);

  test("stopped when its time is up (Claude Code's own time-out): nobody answered, so it is a time-out and not an answer from the terminal", async () => {
    for (const who of [{}, SUB]) {
      const x = await goneAfter(3_599_825, claude(RM, who));
      assert.deepEqual(x.replies, [{ v: 1, decision: null, why: "timeout" }]);
      assert.equal(x.by, "timeout");
      assert.deepEqual([x.withdrawn.by, x.withdrawn.cause, x.withdrawn.waited_ms], ["timeout", "hook_gone", 3_599_825]);
    }
    // Codex also stops a hook at its time.
    const codex = await goneAfter(3_599_900, (r, reply) => r.broker.ask(req("Bash", { command: "ls" }), "/cx", reply, "codex"));
    assert.equal(codex.by, "timeout");
  });

  test("gone sooner (the person's answer interrupted the turn, someone typed where Codex asked, the hook was killed): no longer waiting; nothing there shows an answer", async () => {
    for (const afterMs of [30_000, 10 * 60_000, TTL - 5 * 60_000]) {
      const x = await goneAfter(afterMs, claude(RM, SUB));
      assert.deepEqual(x.replies, [{ v: 1, decision: null, why: "moved_on" }], String(afterMs));
      assert.equal(x.by, "moved_on");
      assert.deepEqual([x.withdrawn.by, x.withdrawn.cause, x.withdrawn.waited_ms], ["moved_on", "hook_gone", afterMs]);
    }
    const codex = await goneAfter(45_000, (r, reply) => r.broker.ask(req("Bash", { command: "ls" }), "/cx", reply, "codex"));
    assert.equal(codex.by, "moved_on");
  });

  test("the card's own time counts from the hook's ask, not from when Claw had the session open (the hook's clock started with the ask)", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let now = T0;
    // Claw takes 5 seconds to open the session.
    const r = rig({ ttlMs: 60_000, now: () => now, opening: () => { now += 5_000; } });
    await r.ask(req("Bash", { command: "ls" }));
    t.mock.timers.tick(54_999);
    assert.equal(r.replies.length, 0, "5 seconds of its time were spent before the card was out");
    t.mock.timers.tick(1);
    assert.deepEqual(r.replies, [{ v: 1, decision: null, why: "timeout" }]);
    assert.equal(r.emitted.find((e) => e.type === "permission_resolved")!.data.by, "timeout");
  });

  test("through the real hook program: stopped by a signal when its time is up it is a time-out; stopped sooner it is no longer waiting", async () => {
    const state = tmpdir("cc-appr-");
    let t = Date.now();
    const r = rig({ ttlMs: TTL, now: () => t });
    const close = await serveApprovals(state, r.broker, (m) => String(m.dir), () => {});
    try {
      const resolved = () => r.emitted.filter((e) => e.type === "permission_resolved");
      const late = runHook("ask", approvalSocketFile(state), req("Bash", RM, SUB));
      await until(() => r.cards().length === 1);
      // (the hook's own time is up: the clock the connector reads says so)
      t += TTL - 200;
      late.child.kill("SIGTERM");
      await late.exited;
      await until(() => resolved().length === 1);
      assert.equal(resolved()[0]!.data.by, "timeout");
      const early = runHook("ask", approvalSocketFile(state), req("Bash", { command: "npm test" }));
      await until(() => r.cards().length === 2);
      t += 30_000;
      early.child.kill("SIGTERM");
      await early.exited;
      await until(() => resolved().length === 2);
      assert.equal(resolved()[1]!.data.by, "moved_on");
      assert.equal(r.broker.size, 0);
    } finally { await close(); }
  });
});

/**
 * What Claude Code hands the other hooks (docs, hooks reference): the common fields on every event, `agent_id` and `agent_type` besides
 * when the hook fires inside a subagent, `tool_use_id` on a tool's result (a PermissionRequest has none), and on a turn's end the
 * background work still running.
 */
const SUB = { agent_id: "a32a496646d794afb", agent_type: "general-purpose" };
const OTHER_SUB = { agent_id: "b11111111111111aa", agent_type: "Explore" };
const common = (event: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  session_id: REF, transcript_path: "/x/y.jsonl", cwd: "/work/proj", permission_mode: "bypassPermissions", hook_event_name: event, ...extra,
});
const RM = { command: 'rm -rf "$(cat /tmp/testdir)" /tmp/tmp.woNOpMrw7X', description: "clean up" };
/** The main conversation's new prompt (here a message from another session), its turn's end, and the end of a turn on an API error. */
const prompt = () => common("UserPromptSubmit", { prompt: "Another Claude session sent a message: <agent-message from=a8a7c6a9>done</agent-message>" });
const stop = () => common("Stop", { stop_hook_active: false, last_assistant_message: "Working on it.", background_tasks: [{ id: "a32a4966", type: "subagent", status: "running", agent_type: "general-purpose" }], session_crons: [] });
const stopFailure = () => common("StopFailure", { error: "rate_limit" });
/** The result of a call: by the main conversation, or by a subagent (its hook carries who it is). */
const post = (event: "PostToolUse" | "PostToolUseFailure", tool: string, input: Record<string, unknown>, who: Record<string, unknown> = {}) =>
  common(event, { tool_name: tool, tool_input: input, tool_use_id: "toolu_01ABC", ...(event === "PostToolUse" ? { tool_response: { stdout: "" } } : { error: "Exit code 1" }), ...who });
const subagentStop = (who: Record<string, unknown> = SUB) =>
  common("SubagentStop", { stop_hook_active: false, agent_transcript_path: "/x/subagents/agent-a32a.jsonl", last_assistant_message: "Done.", background_tasks: [], session_crons: [], ...who });

describe("a subagent's request is the subagent's: the main conversation's events do not settle it", () => {
  /** A subagent's Bash request (a background agent's permission dialog) and the main conversation's own, on one conversation. */
  async function both() {
    const r = rig();
    await r.ask(req("Bash", RM, SUB));
    await r.ask(req("Bash", { command: "make deploy" }));
    return r;
  }
  const withdrawn = (r: ReturnType<typeof rig>) => r.emitted.filter((e) => e.type === "permission_resolved").map((e) => e.data.by);

  test("the request records who asked, on the audit line and nowhere else on the card", async () => {
    const r = await both();
    const requested = r.audited.filter((a) => a.event === "approval_requested").map((a) => a.detail.agent_id);
    assert.deepEqual(requested, [SUB.agent_id, undefined]);
    // The card shows the subagent as before (the title), and carries no extra field for it.
    assert.equal(r.cards()[0]!.data.tool, "Subagent general-purpose: Run: " + RM.command);
    assert.ok(!("agent_id" in r.cards()[0]!.data));
  });

  test("(a) a new prompt of the main conversation settles its own request and leaves the subagent's on the phone", async () => {
    const r = await both();
    r.broker.settled(prompt());
    assert.equal(r.replies.length, 1, "only the main conversation's own request");
    assert.deepEqual(r.replies[0], { v: 1, decision: null, why: "moved_on" });
    assert.equal(r.broker.size, 1);
    assert.deepEqual(withdrawn(r), ["moved_on"]);
    // The subagent's card is still answerable from the phone, and its answer reaches the hook.
    assert.equal(r.broker.decide(String(r.cards()[0]!.data.actionId), "allow", null), true);
    assert.deepEqual(r.replies[1], { v: 1, decision: { behavior: "allow" } });
  });

  test("(a) the main conversation's turn end (Stop, or StopFailure) leaves the subagent's request too, whatever came before", async () => {
    const r = rig();
    await r.ask(req("Bash", RM, SUB));
    for (const e of [stop(), prompt(), stopFailure(), stop(), prompt()]) r.broker.settled(e);
    assert.equal(r.replies.length, 0);
    assert.equal(r.broker.size, 1);
    assert.deepEqual(withdrawn(r), []);
    assert.equal(r.audited.filter((a) => a.event === "approval_withdrawn").length, 0);
  });

  test("(b) the subagent's own call result settles it: the terminal answered, and only that call's", async () => {
    const r = await both();
    // The main conversation's result for the same call is another agent's: nothing is settled.
    r.broker.settled(post("PostToolUse", "Bash", RM));
    assert.equal(r.replies.length, 0);
    // Another call of the subagent, another subagent's call of the same command: nothing.
    r.broker.settled(post("PostToolUse", "Bash", { command: "ls" }, SUB));
    r.broker.settled(post("PostToolUse", "Bash", RM, OTHER_SUB));
    assert.equal(r.replies.length, 0);
    r.broker.settled(post("PostToolUse", "Bash", { description: RM.description, command: RM.command }, SUB));
    assert.deepEqual(r.replies, [{ v: 1, decision: null, why: "terminal" }]);
    assert.deepEqual(withdrawn(r), ["terminal"]);
    assert.equal(r.broker.size, 1, "the main conversation's request is untouched");
  });

  test("(b) a failed call of the subagent settles it, but not as answered in the terminal: a failure shows neither that someone allowed it nor that no one did", async () => {
    const r = await both();
    r.broker.settled(post("PostToolUseFailure", "Bash", RM, SUB));
    assert.deepEqual(r.replies, [{ v: 1, decision: null, why: "moved_on" }]);
    assert.deepEqual(withdrawn(r), ["moved_on"]);
    assert.equal(r.broker.size, 1);
  });

  test("(b) the subagent's own SubagentStop settles it (not that the terminal answered: it is no longer waiting); another's does not", async () => {
    const r = await both();
    r.broker.settled(subagentStop(OTHER_SUB));
    r.broker.settled(subagentStop({}));
    assert.equal(r.replies.length, 0, "another subagent's stop, and one that names none, settle nothing");
    r.broker.settled(subagentStop());
    assert.deepEqual(r.replies, [{ v: 1, decision: null, why: "moved_on" }]);
    assert.deepEqual(withdrawn(r), ["moved_on"]);
    assert.equal(r.broker.size, 1, "the main conversation's request is not a subagent's to settle");
  });

  test("(b) the end of the conversation settles both, as the session ending (nobody answered, nobody moved on)", async () => {
    const r = await both();
    r.broker.settled(common("SessionEnd", { reason: "other" }));
    assert.equal(r.broker.size, 0);
    assert.deepEqual(withdrawn(r), ["session_end", "session_end"]);
    assert.equal(r.emitted.filter((e) => e.type === "session_closed").length, 1);
  });

  test("(b) the hook going away (Claude Code stopped it) and the hour's end still settle a subagent's request", async () => {
    const r = rig({ ttlMs: 30 });
    const gone = await r.ask(req("Bash", RM, SUB));
    gone();
    assert.equal(r.replies[0]!.why, "moved_on");
    await r.ask(req("Bash", { command: "later" }, SUB));
    await new Promise((res) => setTimeout(res, 80));
    assert.equal(r.replies[1]!.why, "timeout");
  });

  test("(c) the main conversation's request settles as before: its own result, its prompt, its turn's end", async () => {
    const r = rig();
    await r.ask(req("Bash", { command: "make deploy" }));
    // A subagent's result for the same call is another agent's.
    r.broker.settled(post("PostToolUse", "Bash", { command: "make deploy" }, SUB));
    r.broker.settled(subagentStop());
    assert.equal(r.replies.length, 0);
    r.broker.settled(post("PostToolUse", "Bash", { command: "make deploy" }));
    assert.deepEqual(r.replies, [{ v: 1, decision: null, why: "terminal" }]);
    for (const [i, e] of [prompt(), stop(), stopFailure()].entries()) {
      await r.ask(req("Bash", { command: `again ${i}` }));
      r.broker.settled(e);
      assert.equal(r.broker.size, 0, String(e.hook_event_name));
      assert.deepEqual(r.replies.at(-1), { v: 1, decision: null, why: "moved_on" });
    }
    assert.equal(r.broker.size, 0);
  });

  test("(c) a question or a plan of a subagent is matched by tool name among that subagent's own", async () => {
    const r = rig();
    await r.ask(req("AskUserQuestion", { questions: [QUESTION] }, SUB));
    r.broker.settled(post("PostToolUse", "AskUserQuestion", { questions: [QUESTION], answers: { "Which color?": "Red" } }));
    assert.equal(r.replies.length, 0, "the main conversation's question result is not the subagent's");
    r.broker.settled(post("PostToolUse", "AskUserQuestion", { questions: [QUESTION], answers: { "Which color?": "Red" } }, SUB));
    assert.equal(r.replies[0]!.why, "terminal");
  });

  test("(d) the card is told it was answered in the terminal only when the connector saw it; otherwise it is no longer waiting", async () => {
    const who = async (ev: Record<string, unknown>, sub = false) => {
      const r = rig();
      await r.ask(req("Bash", RM, sub ? SUB : {}));
      r.broker.settled(ev);
      assert.equal(r.broker.size, 0);
      return r.emitted.find((e) => e.type === "permission_resolved")!.data.by;
    };
    // Known: the call's own result, the call ran: someone allowed it at the terminal.
    assert.equal(await who(post("PostToolUse", "Bash", RM)), "terminal");
    // Not known: the call failed (it may have been allowed at the terminal and failed after, or failed or been refused without anyone being
    // asked: the event does not say which, so the card says only that it no longer waits), the agent's turn went on, its subagent
    // stopped, the auto mode classifier refused the call, the conversation ended.
    assert.equal(await who(post("PostToolUseFailure", "Bash", RM)), "moved_on");
    assert.equal(await who(post("PostToolUseFailure", "Bash", RM, SUB), true), "moved_on");
    assert.equal(await who(prompt()), "moved_on");
    assert.equal(await who(stop()), "moved_on");
    assert.equal(await who(stopFailure()), "moved_on");
    assert.equal(await who(subagentStop(), true), "moved_on");
    assert.equal(await who(common("PermissionDenied", { tool_name: "Bash", tool_input: RM, tool_use_id: "t", reason: "[x]" })), "moved_on");
    assert.equal(await who(common("SessionEnd")), "session_end");
    assert.equal(await who(common("SessionEnd"), true), "session_end");
  });

  test("an agent that is not Claude Code is not told apart by agent_id: its turn's end settles every request as it did", async () => {
    const r = rig();
    const replies: ConnectorReply[] = [];
    await r.broker.ask(req("Bash", { command: "ls" }, SUB), "/c", (x) => replies.push(x), "codex");
    r.broker.settled(stop(), { agent: "codex" });
    assert.deepEqual(replies, [{ v: 1, decision: null, why: "moved_on" }]);
  });
});

/** Run the hook program as Claude Code does: JSON on stdin, decision (if any) on stdout. */
function runHook(mode: "ask" | "settled", socket: string, stdin: Record<string, unknown>, env: Record<string, string> = TERMINAL_ENV) {
  const child = spawn(process.execPath, ["--import", "tsx", HOOK, mode, "--dir", "/cfg", "--socket", socket, "--managed-by", "claw-connector"], {
    env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (c) => { out += c; });
  child.stdin.end(JSON.stringify(stdin));
  const exited = new Promise<{ code: number | null; out: string }>((res) => child.on("exit", (code) => res({ code, out })));
  return { child, exited };
}

const until = async (cond: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error("timed out"); await new Promise((r) => setTimeout(r, 20)); }
};

describe("the hook program over the real socket", () => {
  test("the owner's answer comes out as Claude Code's PermissionRequest decision", async () => {
    const state = tmpdir("cc-appr-");
    const r = rig();
    const close = await serveApprovals(state, r.broker, (m) => String(m.dir), () => {});
    try {
      assert.equal(fs.statSync(approvalSocketFile(state)).mode & 0o777, 0o600);
      const h = runHook("ask", approvalSocketFile(state), req("AskUserQuestion", { questions: [QUESTION] }));
      await until(() => r.cards().length === 1);
      r.broker.decide(String(r.cards()[0]!.data.actionId), "a1", null);
      const { code, out } = await h.exited;
      assert.equal(code, 0);
      assert.deepEqual(JSON.parse(out), { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow", updatedInput: { questions: [QUESTION], answers: { "Which color?": "Blue" } } } } });
    } finally { await close(); }
  });

  test("answered at the terminal: the background hook settles it, the waiting hook exits printing nothing", async () => {
    const state = tmpdir("cc-appr-");
    const r = rig();
    const close = await serveApprovals(state, r.broker, (m) => String(m.dir), () => {});
    try {
      const h = runHook("ask", approvalSocketFile(state), req("Bash", { command: "npm test" }));
      await until(() => r.cards().length === 1);
      const s = runHook("settled", approvalSocketFile(state), { session_id: REF, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "npm test" } });
      assert.equal((await s.exited).code, 0);
      const { code, out } = await h.exited;
      assert.equal(code, 0);
      assert.equal(out, "");
      assert.equal(r.emitted.at(-1)!.data.by, "terminal");
    } finally { await close(); }
  });

  test("a subagent's request waits through the main conversation's prompt and turn end, and is let go by its own SubagentStop", async () => {
    const state = tmpdir("cc-appr-");
    const r = rig();
    const close = await serveApprovals(state, r.broker, (m) => String(m.dir), () => {});
    try {
      const h = runHook("ask", approvalSocketFile(state), req("Bash", RM, SUB));
      await until(() => r.cards().length === 1);
      // The events a background subagent's dialog outlives, through the real hook program as Claude Code runs it.
      assert.equal((await runHook("settled", approvalSocketFile(state), prompt()).exited).code, 0);
      assert.equal((await runHook("settled", approvalSocketFile(state), stop()).exited).code, 0);
      assert.equal(r.broker.size, 1, "still waiting");
      assert.equal(r.emitted.filter((e) => e.type === "permission_resolved").length, 0);
      assert.equal((await runHook("settled", approvalSocketFile(state), subagentStop()).exited).code, 0);
      const { code, out } = await h.exited;
      assert.equal(code, 0);
      assert.equal(out, "");
      assert.equal(r.emitted.at(-1)!.data.by, "moved_on");
      assert.equal(r.broker.size, 0);
    } finally { await close(); }
  });

  test("SIGTERM (the terminal interrupted the turn, or the hook was killed): the card is withdrawn as no longer waiting", async () => {
    const state = tmpdir("cc-appr-");
    const r = rig();
    const close = await serveApprovals(state, r.broker, (m) => String(m.dir), () => {});
    try {
      const h = runHook("ask", approvalSocketFile(state), req("Bash", { command: "npm test" }));
      await until(() => r.cards().length === 1);
      // The child is `node --import tsx`: signal it once the hook is waiting.
      h.child.kill("SIGTERM");
      await h.exited;
      await until(() => r.emitted.some((e) => e.type === "permission_resolved"));
      assert.equal(r.emitted.at(-1)!.data.by, "moved_on");
      assert.equal(r.broker.size, 0);
    } finally { await close(); }
  });

  test("no connector, or not a terminal session: nothing printed, exit 0, at once", async () => {
    const state = tmpdir("cc-appr-");
    const t0 = Date.now();
    const a = await runHook("ask", approvalSocketFile(state), req("Bash", { command: "ls" })).exited;
    assert.deepEqual(a, { code: 0, out: "" });
    assert.ok(Date.now() - t0 < 8_000);
    const r = rig();
    const close = await serveApprovals(state, r.broker, (m) => String(m.dir), () => {});
    try {
      const b = await runHook("ask", approvalSocketFile(state), req("Bash", { command: "ls" }), { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" }).exited;
      assert.deepEqual(b, { code: 0, out: "" });
      assert.equal(r.cards().length, 0);
    } finally { await close(); }
  });
});

describe("a subagent's request in bypass mode is refused by the hook itself", () => {
  const BYPASS = { permission_mode: "bypassPermissions" };
  const REFUSAL = { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: SUBAGENT_REFUSAL } } };
  /** The hook's end; one that waits instead is killed, so the test fails rather than hangs. */
  const ended = async (h: ReturnType<typeof runHook>) => {
    const timer = setTimeout(() => h.child.kill("SIGKILL"), 8_000);
    try { return await h.exited; } finally { clearTimeout(timer); }
  };

  test("only a subagent's, only in bypass mode, and never a question to a person", () => {
    const bash = (extra: Record<string, unknown>) => refusedAtOnce(req("Bash", RM, extra));
    assert.equal(bash({ ...SUB, ...BYPASS }), true);
    assert.equal(refusedAtOnce(req("Write", { file_path: "/w/.claude/settings.json" }, { ...SUB, ...BYPASS })), true);
    assert.equal(bash(BYPASS), false, "the main conversation");
    assert.equal(bash({ ...BYPASS, agent_type: "reviewer" }), false, "a session started with --agent");
    assert.equal(bash({ ...BYPASS, agent_id: "" }), false);
    for (const permission_mode of ["default", "acceptEdits", "plan", "auto", undefined]) assert.equal(bash({ ...SUB, permission_mode }), false, String(permission_mode));
    for (const tool of ["AskUserQuestion", "ExitPlanMode"]) assert.equal(refusedAtOnce(req(tool, {}, { ...SUB, ...BYPASS })), false, tool);
  });

  test("through the real hook program: denied with what to do instead, no card, and counted in the audit without the call", async () => {
    const state = tmpdir("cc-appr-");
    const r = rig();
    const close = await serveApprovals(state, r.broker, (m) => String(m.dir), () => {});
    try {
      const { code, out } = await ended(runHook("ask", approvalSocketFile(state), req("Bash", RM, { ...SUB, ...BYPASS })));
      assert.equal(code, 0);
      assert.deepEqual(JSON.parse(out), REFUSAL);
      await until(() => r.audited.length > 0);
      assert.deepEqual(r.audited, [{ event: "approval_refused_subagent", detail: { ref: REF, tool: "Bash", agent_id: SUB.agent_id, agent_type: SUB.agent_type } }]);
      assert.equal(r.emitted.length, 0);
      assert.equal(r.broker.size, 0);
    } finally { await close(); }
  });

  test("with no connector, or one that never answers, it is denied all the same, at once", async () => {
    const state = tmpdir("cc-appr-");
    const ask = () => ended(runHook("ask", approvalSocketFile(state), req("Bash", RM, { ...SUB, ...BYPASS })));
    const none = await ask();
    assert.equal(none.code, 0);
    assert.deepEqual(JSON.parse(none.out), REFUSAL);
    const held: net.Socket[] = [];
    const mute = net.createServer({ allowHalfOpen: true }, (s) => { held.push(s); });
    await new Promise<void>((resolve) => mute.listen(approvalSocketFile(state), resolve));
    try {
      const stuck = await ask();
      assert.equal(stuck.code, 0, "it did not wait for the connector");
      assert.deepEqual(JSON.parse(stuck.out), REFUSAL);
    } finally {
      for (const s of held) s.destroy();
      mute.close();
    }
  });
});

describe("installing the approval hooks", () => {
  const NODE = "/usr/bin/node";
  const SCRIPT = "/opt/claw/dist/approval-hook.js";
  const SOCK = "/home/u/.local/state/claw-connector/approvals.sock";
  const read = (dir: string) => JSON.parse(fs.readFileSync(settingsFile(dir), "utf8"));

  test("added next to the user's own hooks and the session hooks, once; status sees them; uninstall takes out only them", () => {
    const dir = tmpdir("cc-claude-");
    const mine = { type: "command", command: "/usr/local/bin/my-policy.sh" };
    fs.writeFileSync(settingsFile(dir), JSON.stringify({ permissions: { defaultMode: "bypassPermissions" }, hooks: { PermissionRequest: [{ matcher: "Bash", hooks: [mine] }] } }, null, 2));
    installHooks(dir, NODE, "/opt/claw/dist/terminal-hook.js");
    assert.equal(installApprovalHooks(dir, NODE, SCRIPT, SOCK).changed, true);
    assert.equal(installApprovalHooks(dir, NODE, SCRIPT, SOCK).changed, false);
    const doc = read(dir);
    assert.deepEqual(doc.permissions, { defaultMode: "bypassPermissions" });
    for (const h of APPROVAL_HOOKED) {
      const ours = (doc.hooks[h.event] as any[]).flatMap((g) => g.hooks).filter((x: any) => /approval-hook\.js/.test(x.command));
      assert.equal(ours.length, 1, h.event);
      assert.equal(ours[0].timeout, h.timeout);
      assert.equal(ours[0].async === true, h.async, h.event);
      assert.match(ours[0].command, new RegExp(`approval-hook\\.js' ${h.arg} --dir '${dir}' --socket '${SOCK}' --managed-by claw-connector$`));
    }
    assert.deepEqual(doc.hooks.PermissionRequest[0], { matcher: "Bash", hooks: [mine] });
    // A subagent's end is told too, in the background like the other events that follow an answer.
    assert.deepEqual(APPROVAL_HOOKED.filter((h) => h.event === "SubagentStop").map((h) => [h.arg, h.async]), [["settled", true]]);
    assert.equal(doc.hooks.SubagentStop.length, 1);
    assert.equal(approvalHooksStatus(dir).installed, true);
    assert.equal(hooksStatus(dir).installed, true);

    assert.equal(uninstallApprovalHooks(dir).changed, true);
    const after = read(dir);
    assert.deepEqual(after.hooks.PermissionRequest, [{ matcher: "Bash", hooks: [mine] }]);
    assert.equal(approvalHooksStatus(dir).events.length, 0);
    // The session hooks are still there, SessionEnd included.
    assert.equal(hooksStatus(dir).installed, true);
    for (const h of HOOKED) assert.equal((after.hooks[h.event] as any[]).length, 1);
    uninstallHooks(dir);
    assert.deepEqual(read(dir).hooks, { PermissionRequest: [{ matcher: "Bash", hooks: [mine] }] });
  });

  test("approval hooks installed before the SubagentStop or PostToolBatch hook existed get them on the next install, the rest unchanged", () => {
    const dir = tmpdir("cc-claude-");
    installApprovalHooks(dir, NODE, SCRIPT, SOCK);
    const doc = read(dir);
    delete doc.hooks.SubagentStop;
    delete doc.hooks.PostToolBatch;
    fs.writeFileSync(settingsFile(dir), JSON.stringify(doc, null, 2));
    const old = approvalHooksStatus(dir);
    assert.equal(old.installed, false, "a missing hook is not 'installed'");
    assert.ok(!old.events.includes("SubagentStop") && !old.events.includes("PostToolBatch"));
    assert.equal(installApprovalHooks(dir, NODE, SCRIPT, SOCK).changed, true);
    const after = read(dir);
    assert.equal(after.hooks.SubagentStop.length, 1);
    assert.equal(after.hooks.PostToolBatch.length, 1);
    for (const h of APPROVAL_HOOKED) assert.equal((after.hooks[h.event] as any[]).flatMap((g) => g.hooks).length, 1, h.event);
    assert.equal(approvalHooksStatus(dir).installed, true);
    // And the uninstall takes it out with the others.
    uninstallApprovalHooks(dir);
    assert.equal(read(dir).hooks, undefined);
  });

  test("the hook that waits for a card may live longer than the card does, so that the connector's own timer ends the card first; an earlier release's entry is brought up to date", () => {
    assert.ok(APPROVAL_HOOK_TIMEOUT_S * 1000 - DEFAULT_TIMING.approvalTtlMs >= 30_000, "room for the hook's earlier start, and for Claw's answer to open the session");
    for (const h of [...APPROVAL_HOOKED, ...CODEX_APPROVAL_HOOKED].filter((x) => x.event === "PermissionRequest")) assert.equal(h.timeout, APPROVAL_HOOK_TIMEOUT_S);
    // What 0.3.13 and earlier wrote: the card's own hour (3600 s) as the hook's time.
    const dir = tmpdir("cc-claude-");
    installApprovalHooks(dir, NODE, SCRIPT, SOCK);
    const doc = read(dir);
    doc.hooks.PermissionRequest[0].hooks[0].timeout = 3600;
    fs.writeFileSync(settingsFile(dir), JSON.stringify(doc, null, 2));
    assert.equal(approvalHooksStatus(dir).installed, true);
    assert.equal(installApprovalHooks(dir, NODE, SCRIPT, SOCK).changed, true, "the next start of the connector rewrites it");
    assert.equal(read(dir).hooks.PermissionRequest[0].hooks[0].timeout, APPROVAL_HOOK_TIMEOUT_S);
    assert.equal(installApprovalHooks(dir, NODE, SCRIPT, SOCK).changed, false);
    const home = tmpdir("cc-codex-");
    installCodexApprovalHooks(home, NODE, SCRIPT, SOCK);
    const cx = JSON.parse(fs.readFileSync(codexHooksFile(home), "utf8"));
    cx.hooks.PermissionRequest[0].hooks[0].timeout = 3600;
    fs.writeFileSync(codexHooksFile(home), JSON.stringify(cx, null, 2));
    assert.equal(installCodexApprovalHooks(home, NODE, SCRIPT, SOCK).changed, true);
    assert.equal(JSON.parse(fs.readFileSync(codexHooksFile(home), "utf8")).hooks.PermissionRequest[0].hooks[0].timeout, APPROVAL_HOOK_TIMEOUT_S);
  });

  test("a settings file that is not JSON is left as it is", () => {
    const dir = tmpdir("cc-claude-");
    fs.writeFileSync(settingsFile(dir), "{ not json");
    assert.throws(() => installApprovalHooks(dir, NODE, SCRIPT, SOCK), /not valid JSON/);
    assert.equal(fs.readFileSync(settingsFile(dir), "utf8"), "{ not json");
  });

  test("status names an entry whose program is gone", () => {
    const dir = tmpdir("cc-claude-");
    installApprovalHooks(dir, process.execPath, "/nowhere/approval-hook.js", SOCK);
    const st = approvalHooksStatus(dir);
    assert.equal(st.installed, true);
    assert.equal(st.healthy, false);
    assert.match(st.problem!, /hooks install --approvals/);
  });
});

describe("through a running connector and Claw", () => {
  test("a terminal's question reaches Claw as a card on a terminal_hook session; the owner's decision comes back to the hook", async () => {
    const { Harness } = await import("./support/harness.js");
    const h = await Harness.create({ attach: { sessions: [] } });
    await h.online();
    const sock = approvalSocketFile(h.dirs.state);
    await until(() => fs.existsSync(sock));
    const hook = spawn(process.execPath, ["--import", "tsx", HOOK, "ask", "--dir", h.attachDir, "--socket", sock, "--managed-by", "claw-connector"], {
      env: { ...process.env, ...TERMINAL_ENV }, stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    hook.stdout.on("data", (c) => { out += c; });
    const exited = new Promise<number | null>((res) => hook.on("exit", res));
    hook.stdin.end(JSON.stringify({ ...req("ExitPlanMode", PLAN, { permission_mode: "plan" }), cwd: h.work }));
    await h.claw.until("the terminal session to be opened", () => h.claw.terminalOpens.length === 1);
    assert.deepEqual(Object.keys(h.claw.terminalOpens[0]).sort(), ["agent_id", "cwd", "ref", "title"]);
    assert.equal(h.claw.terminalOpens[0].agent_id, "fake");
    assert.equal(h.claw.terminalOpens[0].ref, REF);
    const sid = h.claw.terminalSessions.get(REF)!;
    const card = await h.permission(sid);
    assert.equal(card.data.origin, "terminal_hook");
    assert.equal(card.data.kind, "switch_mode");
    // The attach agent that reads that Claude config directory knows a card waits for the conversation (a question on its screen is then
    // not reported as a wait of its own), and no longer does once the card is answered.
    const cardOut = (h.connector as unknown as { attach: Map<string, { d: { cardOut?: (ref: string) => boolean } }> }).attach.get("fake")!.d.cardOut!;
    assert.equal(cardOut(REF), true);
    assert.equal(h.claw.eventsOf(sid, "session_started")[0]!.data.origin, "terminal_hook");
    // Anything but a decision or a close is refused on such a session.
    h.claw.issue("prompt", sid, { text: "hello" });
    await h.claw.until("the prompt to be refused", () => h.claw.eventsOf(sid, "command_rejected").length === 1);
    assert.equal(h.claw.eventsOf(sid, "command_rejected")[0]!.data.reason, "terminal_hook_session");
    h.decide(sid, String(card.data.actionId), "plan-approve");
    assert.equal(await exited, 0);
    const decision = JSON.parse(out).hookSpecificOutput.decision;
    assert.equal(decision.behavior, "allow");
    assert.deepEqual(decision.updatedPermissions, [{ type: "setMode", mode: "default", destination: "session" }]);
    await h.claw.until("the answer to be recorded", () => h.claw.eventsOf(sid, "permission_resolved").length === 1);
    assert.equal(h.claw.eventsOf(sid, "permission_resolved")[0]!.data.optionId, "plan-approve");
    await until(() => !cardOut(REF));
  });

  test("the end of a card that Claw has not taken yet still counts as a card out: a question left on the screen is not reported as a wait before Claw has it", async () => {
    const { Harness } = await import("./support/harness.js");
    const h = await Harness.create({ attach: { sessions: [] } });
    await h.online();
    const sock = approvalSocketFile(h.dirs.state);
    await until(() => fs.existsSync(sock));
    const hook = spawn(process.execPath, ["--import", "tsx", HOOK, "ask", "--dir", h.attachDir, "--socket", sock, "--managed-by", "claw-connector"], {
      env: { ...process.env, ...TERMINAL_ENV }, stdio: ["pipe", "pipe", "pipe"],
    });
    const exited = new Promise<number | null>((res) => hook.on("exit", res));
    hook.stdin.end(JSON.stringify({ ...req("ExitPlanMode", PLAN, { permission_mode: "plan" }), cwd: h.work }));
    await h.claw.until("the terminal session to be opened", () => h.claw.terminalOpens.length === 1);
    const sid = h.claw.terminalSessions.get(REF)!;
    const card = await h.permission(sid);
    const cardOut = (h.connector as unknown as { attach: Map<string, { d: { cardOut?: (ref: string) => boolean } }> }).attach.get("fake")!.d.cardOut!;
    // Claw is down when the card is answered: the end of the card waits in the outbox, and Claw still counts the card as unanswered.
    h.claw.failAllPosts = true;
    h.decide(sid, String(card.data.actionId), "plan-approve");
    assert.equal(await exited, 0);
    await until(() => h.connector.approvals.size === 0);
    assert.equal(cardOut(REF), true);
    h.claw.failAllPosts = false;
    await until(() => !cardOut(REF));
    assert.equal(h.claw.eventsOf(sid, "permission_resolved").length, 1);
  });

  test("approvals off at Claw, or a folder outside the agent's roots: the hook gets no decision and no card is made", async () => {
    const { Harness } = await import("./support/harness.js");
    const h = await Harness.create({ attach: { sessions: [] } });
    await h.online();
    const sock = approvalSocketFile(h.dirs.state);
    await until(() => fs.existsSync(sock));
    const run = async (cwd: string) => {
      const c = spawn(process.execPath, ["--import", "tsx", HOOK, "ask", "--dir", h.attachDir, "--socket", sock, "--managed-by", "claw-connector"], {
        env: { ...process.env, ...TERMINAL_ENV }, stdio: ["pipe", "pipe", "pipe"],
      });
      let o = "";
      c.stdout.on("data", (x) => { o += x; });
      c.stdin.end(JSON.stringify({ ...req("Bash", { command: "ls" }), cwd }));
      await new Promise((res) => c.on("exit", res));
      return o;
    };
    assert.equal(await run("/"), "");
    assert.equal(h.claw.terminalOpens.length, 0);
    h.claw.approvalsOff = true;
    assert.equal(await run(h.work), "");
    assert.equal(h.claw.terminalOpens.length, 1);
    // Remembered for a minute: Claw is not asked again for every question.
    assert.equal(await run(h.work), "");
    assert.equal(h.claw.terminalOpens.length, 1);
    assert.ok(h.audit().some((r) => r.kind === "approval_not_sent" && r.reason === "approvals_off"));
  });
});

test("a `__proto__` key in what a hook sent stays a plain field of the card's input, never the copy's prototype", () => {
  const raw = JSON.parse('{"command":"ls","__proto__":{"polluted":"yes"}}') as Record<string, unknown>;
  const m = mapRequest(ev(req("Bash", raw)))!;
  const input = m.cards[0]!.input as Record<string, unknown>;
  assert.equal((input as { polluted?: unknown }).polluted, undefined);
  assert.equal(Object.getPrototypeOf(input), Object.prototype);
  assert.deepEqual(Object.keys(input).sort(), ["__proto__", "command"]);
});
