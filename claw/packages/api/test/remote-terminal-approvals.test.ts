// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Approvals a terminal asks for, carried to the phone (`POST .../connectors/:cid/terminal-sessions`, `store.openTerminalSession`,
 * `assistant/remote-items.ts` origin `terminal`), over real HTTP on a real Postgres with the production schema. Skipped without
 * DATABASE_URL, and a skip is not a pass.
 *
 *   T1 a connector opens one session per terminal conversation: the same ref finds the same open session (200, created false), another
 *      ref or another machine gets its own; it is not one of the user's sessions (never counted against the limit, never closed to make
 *      room, never one the assistant sends work to); a closed one is opened anew; the agent must be one the machine reports
 *   T2 such a session takes an answer and a close, nothing else: a prompt, a stop, a mode or a resume is refused (409
 *      terminal_hook_session), from the routes and from the store; the answer is queued for the connector as any decision
 *   T3 the owner's switch: on until they turn it off (GET/PUT /v1/remote-agents/approvals); off, the connector is told approvals_off and
 *      nothing is opened; on again, it opens; another user's switch is theirs
 *   T4 a request is put to the user once, with its options as buttons, saying the machine, the agent, the conversation and its folder;
 *      the item waits on them; answered at the terminal the item is done (answered in the terminal) and nothing more is said; the next
 *      request reopens it and is said again; a card answered at the terminal, or still waiting when the conversation ends, is said
 *      as resolved so the channel marks it; one asked and answered in one batch is never put to the user; a closed session closes it
 *   T4b a request the agent moved on from (`moved_on`: a new prompt, a turn's end, a subagent's stop) is marked no longer waiting, never
 *      answered in the terminal
 *   T4c what the connector did about the prompt left on the terminal's screen after a card was answered on the phone (`terminal_prompt`:
 *      answered, still showing, unsure, send failed) is said beside the card as a line; a prompt that went by itself, or a result nobody
 *      says, is not; never in place of the message that tells of the wait; nothing with the owner's approvals off
 *   T5 one conversation asking many times in a minute: the first five are put one by one, then one message says how many wait, once
 *   T6 new terminal sessions are limited per minute on their own
 *   T7 a terminal's request goes whole on its card (kind, input, which question): one too large keeps only the options that refuse,
 *      and one with nothing left to choose is said in words, to the terminal
 *   T8 turned off, an open session puts nothing more to the user
 *   T10 the tool that asked (session_started `agent`) is named as its users know it (Claude Code, Codex, Cursor) in the item's title
 *      and every notice, and carried as `remote.tool`; a session_started that does not say, or says something else, keeps the agent's id
 *   T11 an item stored before Claw read the tool learns it from the session's session_started on its next request, title included
 *   T11b the same for an item whose stored title an older Claw cut at 40 code points: renamed with the tool and a whole word
 *   T9 how the terminal asks too, as the request's `terminal_asks` says, in each language: Claude Code (absent) alongside the card,
 *      the first answer counting; Cursor (`after_card`) only after the card, which offers to decline or hand it back; Codex
 *      (`on_input`) once someone types there; the field goes on with the card, and a value no channel knows is read as absent
 */
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";

import { postgresSkipReason } from "./support/pg-cluster.js";
import { startWorld, type World } from "./support/assistant-world.js";

const skip = postgresSkipReason();
type Recorded = Record<string, any>;

describe("approvals from terminals", { skip }, () => {
  let w: World;
  let app: FastifyInstance;
  let base = "";
  let store: typeof import("../src/remote-agents/store.js");
  let tools: typeof import("../src/assistant/devenv-tools.js");

  before(async () => {
    w = await startWorld({ CLAW_REMOTE_AGENTS_ENABLED: "true", CLAW_ASSISTANT_TOOLS: "on" });
    store = await import("../src/remote-agents/store.js");
    tools = await import("../src/assistant/devenv-tools.js");
    const { registerRemoteAgentRoutes } = await import("../src/routes/remote-agents.js");
    app = Fastify();
    app.addHook("preHandler", async (req) => {
      const id = req.headers["x-test-user"];
      if (typeof id !== "string") return;
      (req as any).user = { userId: id, userName: id, platformKey: "", virtualKey: "", roles: ["default"] };
      (req as any).authMethod = "identity_token";
    });
    await registerRemoteAgentRoutes(app, { pingMs: 150, pollMs: 40, retentionDays: 0, undeliveredSweepMs: 0, presenceSweepMs: 0, maxActiveSessionsPerUser: 1 });
    await app.listen({ port: 0, host: "127.0.0.1" });
    base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  });
  after(async () => { await app?.close(); await w?.stop(); });
  beforeEach(async () => {
    await w.q(`TRUNCATE claw_remote_events, claw_remote_commands, claw_remote_sessions, claw_remote_agents, claw_remote_connector_transitions, claw_remote_connectors,
      claw_remote_audit, claw_remote_approval_settings, claw_work_items, claw_work_item_events, claw_tasks, claw_assistants, claw_sessions,
      claw_assistant_messages, claw_assistant_says, claw_notification_outbox, claw_notification_subscriptions CASCADE`);
    seqs.clear();
  });

  async function call(user: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
    const r = await fetch(base + path, {
      method, headers: { "x-test-user": user, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  }
  const post = (user: string, path: string, body: unknown) => call(user, "POST", path, body);
  const CLAUDE = { agent_id: "claude", kind: "claude", name: "Claude Code", capabilities: { roots: ["/home/u"] } };
  const CURSOR = { agent_id: "cursor", kind: "cursor", name: "Cursor", capabilities: { roots: ["/home/u"] } };
  const CODEX = { agent_id: "codex", kind: "codex", name: "Codex", capabilities: { roots: ["/home/u"] } };
  async function machine(owner: string, name: string, agents: Recorded[] = [CLAUDE]): Promise<string> {
    const row = await store.registerConnector(owner, name, "0.1.23", null, 10);
    assert.ok(row);
    await store.recordHeartbeat(row.connector_id, owner, { version: "0.1.23", cmdCursor: null, agents: agents as never });
    await w.q("UPDATE claw_remote_connectors SET heartbeat_at = NOW(), stream_seen_at = NOW() WHERE connector_id = $1", [row.connector_id]);
    return String(row.connector_id);
  }
  const open = (owner: string, cid: string, ref: string, extra: Recorded = {}) =>
    post(owner, `/v1/remote-agents/connectors/${cid}/terminal-sessions`, { agent_id: "claude", ref, cwd: "/home/u/work/claw", title: "修 CI", ...extra });
  const seqs = new Map<string, number>();
  async function events(owner: string, cid: string, sid: string, list: Array<[string, Recorded]>): Promise<void> {
    const out = list.map(([type, data]) => {
      const n = (seqs.get(sid) ?? 0) + 1;
      seqs.set(sid, n);
      return { session_id: sid, seq: n, type, ts: Date.now(), data };
    });
    const r = await post(owner, `/v1/remote-agents/connectors/${cid}/events`, { batch_id: `b${Math.random()}`, events: out });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.data.rejected, []);
  }
  const started: [string, Recorded] = ["session_started", { origin: "terminal_hook", ref: "conv-1", title: "修 CI", agent: "claude", cwd: "/home/u/work/claw" }];
  const OPTIONS = [
    { optionId: "o0", name: "Red", kind: "allow_once" }, { optionId: "o1", name: "Blue", kind: "allow_once" },
  ];
  const ask = (actionId: string, tool = "Which color?"): [string, Recorded] =>
    ["permissionRequest", { actionId, tool, kind: "question", input: null, toolCallId: null, options: OPTIONS, timeout_ms: 3_600_000, origin: "terminal_hook", cwd: "/home/u/work/claw" }];
  const resolved = (actionId: string, by: string, optionId: string | null = null): [string, Recorded] => ["permission_resolved", { actionId, optionId, by }];
  const remoteItem = async (sid: string) => (await w.q("SELECT * FROM claw_work_items WHERE worker_session_id = $1", [`remote:${sid}`]))[0];
  /** What was pushed of the session of `itemId` (filed under the item or not), oldest first. */
  const pushed = async (itemId: string) => (await w.q(
    `SELECT o.payload FROM claw_notification_outbox o
      WHERE o.payload->'remote'->>'session_id' = (SELECT params->>'session_id' FROM claw_work_items WHERE item_id = $1) ORDER BY o.id`, [itemId],
  )).map((r: Recorded) => r.payload as Recorded);
  /** How many messages are filed under the item (the one per wait that told the user of it). */
  const filed = async (itemId: string) => (await w.q("SELECT COUNT(*)::int AS n FROM claw_assistant_says WHERE item_id = $1", [itemId]))[0].n;

  test("T1 one session per terminal conversation, never one of the user's sessions", async () => {
    const cid = await machine("alice", "laptop");
    const other = await machine("alice", "desktop");
    const a = await open("alice", cid, "conv-1");
    assert.equal(a.status, 201, JSON.stringify(a.body));
    assert.equal(a.body.data.created, true);
    const again = await open("alice", cid, "conv-1", { title: "renamed" });
    assert.deepEqual([again.status, again.body.data], [200, { session_id: a.body.data.session_id, created: false }]);
    assert.notEqual((await open("alice", cid, "conv-2")).body.data.session_id, a.body.data.session_id);
    assert.notEqual((await open("alice", other, "conv-1")).body.data.session_id, a.body.data.session_id);
    assert.equal((await open("alice", cid, "conv-3", { agent_id: "codex" })).status, 404);
    assert.equal((await open("alice", cid, "bad ref")).status, 400);
    assert.equal((await open("bob", cid, "conv-1")).status, 404, "another user's machine is not found");
    // Nothing queued for the connector: it opened the session itself.
    assert.equal((await w.q("SELECT COUNT(*)::int AS n FROM claw_remote_commands")).at(0).n, 0);
    const row = (await w.q("SELECT origin, ref, status FROM claw_remote_sessions WHERE session_id = $1", [a.body.data.session_id]))[0];
    assert.deepEqual(row, { origin: "terminal_hook", ref: "conv-1", status: "active" });

    // The user may open one session (the limit here); three terminal sessions neither count nor are closed to make room.
    const mine = await post("alice", "/v1/remote-agents/sessions", { connector_id: cid, agent_id: "claude", cwd: "/home/u/repo" });
    assert.equal(mine.status, 201, JSON.stringify(mine.body));
    assert.equal(mine.body.reclaimed, undefined);
    assert.equal((await w.q("SELECT COUNT(*)::int AS n FROM claw_remote_sessions WHERE status = 'active'"))[0].n, 4);
    // Not one the assistant lists, attaches to, or sends work to.
    const listed = (await store.sessionActivity("alice", 10)).map((s) => s.session_id);
    assert.deepEqual(listed, [mine.body.data.session_id]);
    const all = (await call("alice", "GET", "/v1/remote-agents/sessions")).body.data as Recorded[];
    assert.equal(all.find((s) => s.session_id === a.body.data.session_id)?.origin, "terminal_hook", "the list says what it is");
    void tools;

    // Closed, the next request of that conversation opens a new one.
    assert.equal((await post("alice", `/v1/remote-agents/sessions/${a.body.data.session_id}/commands`, { type: "close" })).status, 202);
    const fresh = await open("alice", cid, "conv-1");
    assert.deepEqual([fresh.status, fresh.body.data.created], [201, true]);
    assert.notEqual(fresh.body.data.session_id, a.body.data.session_id);
  });

  test("T2 a terminal session takes an answer and a close, nothing else", async () => {
    await w.user("alice");
    const cid = await machine("alice", "laptop");
    const sid = (await open("alice", cid, "conv-1")).body.data.session_id as string;
    await events("alice", cid, sid, [started, ask("act-1")]);
    for (const body of [{ type: "prompt", text: "hi" }, { type: "cancel" }, { type: "set_mode", mode_id: "default" }, { type: "resume" }, { type: "withdraw" }]) {
      const r = await post("alice", `/v1/remote-agents/sessions/${sid}/commands`, body);
      assert.deepEqual([r.status, r.body.error], [409, "terminal_hook_session"], body.type);
    }
    // The store refuses it too, whoever asks (the assistant's own paths call it directly).
    const direct = await store.issueCommand({
      owner: "alice", client: "assistant", connectorId: cid, agentId: "claude", sessionId: sid, type: "prompt", cmdId: "x1",
      payload: { text: "hi" }, auditDetail: {}, closesSession: false, commandsPerMinute: 60,
    });
    assert.equal(direct.status, "terminal_hook_session");
    const d = await post("alice", `/v1/remote-agents/sessions/${sid}/decisions`, { action_id: "act-1", option_id: "o1" });
    assert.equal(d.status, 202, JSON.stringify(d.body));
    const cmds = await w.q("SELECT type, payload FROM claw_remote_commands WHERE session_id = $1", [sid]);
    assert.deepEqual(cmds.map((c: Recorded) => [c.type, c.payload.action_id, c.payload.option_id]), [["decision", "act-1", "o1"]]);
    assert.equal((await post("alice", `/v1/remote-agents/sessions/${sid}/decisions`, { action_id: "act-1", option_id: "nope" })).status, 400);
    assert.equal((await post("alice", `/v1/remote-agents/sessions/${sid}/commands`, { type: "close" })).status, 202);
  });

  test("T3 the owner's switch: on until turned off", async () => {
    const cid = await machine("alice", "laptop");
    assert.deepEqual((await call("alice", "GET", "/v1/remote-agents/approvals")).body.data, { enabled: true, summary_minutes: 60 });
    assert.equal((await call("alice", "PUT", "/v1/remote-agents/approvals", { enabled: "no" })).status, 400);
    assert.deepEqual((await call("alice", "PUT", "/v1/remote-agents/approvals", { enabled: false })).body.data, { enabled: false });
    assert.deepEqual((await call("alice", "GET", "/v1/remote-agents/approvals")).body.data, { enabled: false, summary_minutes: 60 });
    assert.deepEqual((await call("bob", "GET", "/v1/remote-agents/approvals")).body.data, { enabled: true, summary_minutes: 60 }, "another user's switch is theirs");
    const off = await open("alice", cid, "conv-1");
    assert.deepEqual([off.status, off.body.error], [409, "approvals_off"]);
    assert.equal((await w.q("SELECT COUNT(*)::int AS n FROM claw_remote_sessions"))[0].n, 0);
    assert.equal((await w.q("SELECT COUNT(*)::int AS n FROM claw_remote_audit WHERE action = 'approvals.set'"))[0].n, 1);
    await call("alice", "PUT", "/v1/remote-agents/approvals", { enabled: true });
    assert.equal((await open("alice", cid, "conv-1")).status, 201);
  });

  test("T4 a request is put to the user once; answered at the terminal it is done and nothing more is said", async () => {
    const alice = await w.user("alice");
    await w.subscribe(alice.userId);
    const cid = await machine("alice", "laptop");
    const sid = (await open("alice", cid, "conv-1")).body.data.session_id as string;
    await events("alice", cid, sid, [started]);
    assert.equal(await remoteItem(sid), undefined, "no item until it asks");
    await events("alice", cid, sid, [ask("act-1")]);
    await events("alice", cid, sid, [["permissionRequest", { ...ask("act-1")[1], resent: true }]]);
    const item = await remoteItem(sid);
    assert.deepEqual([item.board_state, item.params.origin, item.title], ["needs_you", "terminal", "laptop Claude Code：修 CI"]);
    let got = await pushed(item.item_id);
    assert.equal(got.length, 1, JSON.stringify(got));
    assert.equal(got[0].text, "laptop 上终端里的 Claude Code（修 CI，work/claw）在等你回答：Which color?。在下面选，或直接在终端里回答，先答的算数。");
    assert.deepEqual([got[0].remote.agent, got[0].remote.tool], ["claude", "claude"], "the agent's id, and the tool that asked");
    assert.deepEqual([got[0].remote.kind, got[0].remote.session_id, got[0].remote.ask.action_id], ["needs_you", sid, "act-1"]);
    assert.deepEqual(got[0].remote.ask.options, OPTIONS);
    assert.deepEqual([got[0].remote.ask.title, got[0].remote.ask.cwd], ["修 CI", "/home/u/work/claw"], "where it asks, for the card");

    // Answered at the terminal after its card went out: the card is marked (kind resolved, one line for a channel that cannot).
    await events("alice", cid, sid, [resolved("act-1", "terminal")]);
    const done = await remoteItem(sid);
    assert.deepEqual([done.board_state, done.outcome, done.summary], ["done", "answered", "已在终端里回答"]);
    got = await pushed(item.item_id);
    assert.equal(got.length, 2, JSON.stringify(got));
    assert.deepEqual([got[1].remote.kind, got[1].remote.resolved, got[1].remote.ask], ["resolved", { action_id: "act-1", by: "terminal" }, undefined]);
    assert.equal(got[1].text, "（这个请求已在终端里回答）");

    await events("alice", cid, sid, [ask("act-2", "Run: make test")]);
    assert.equal((await remoteItem(sid)).board_state, "needs_you");
    got = await pushed(item.item_id);
    assert.equal(got.length, 3);
    assert.match(got[2].text, /在等你回答：Run: make test/);
    // Answered on the phone: the channel knows; nothing is said.
    await events("alice", cid, sid, [resolved("act-2", "phone", "o0")]);
    assert.equal((await remoteItem(sid)).summary, "已回答");
    assert.equal((await pushed(item.item_id)).length, 3);
    // Asked and answered at the terminal before Claw put it to anyone (one batch): never put to the user.
    await events("alice", cid, sid, [ask("act-3"), resolved("act-3", "terminal")]);
    assert.equal((await pushed(item.item_id)).length, 3);
    assert.equal((await remoteItem(sid)).board_state, "done");
    // A card still waiting when the conversation ends is marked as no longer waiting.
    await events("alice", cid, sid, [ask("act-4")]);
    await events("alice", cid, sid, [["session_closed", { reason: "terminal_ended" }]]);
    const closed = await remoteItem(sid);
    assert.deepEqual([closed.board_state, closed.outcome], ["done", "dropped"]);
    got = await pushed(item.item_id);
    assert.equal(got.length, 5, JSON.stringify(got.map((g) => g.text)));
    assert.deepEqual([got[4].remote.kind, got[4].remote.resolved], ["resolved", { action_id: "act-4", by: "session_end" }]);
  });

  test("T4b a request the agent moved on from, with no sign that anyone answered it, is no longer waiting: never said to be answered in the terminal", async () => {
    const alice = await w.user("alice");
    await w.subscribe(alice.userId);
    const cid = await machine("alice", "laptop");
    const sid = (await open("alice", cid, "conv-1")).body.data.session_id as string;
    await events("alice", cid, sid, [started, ask("act-1")]);
    const item = await remoteItem(sid);
    assert.equal((await pushed(item.item_id)).length, 1);
    // The connector saw a new prompt, a turn's end or a subagent's stop, not the call's own result: `moved_on`.
    await events("alice", cid, sid, [resolved("act-1", "moved_on")]);
    const done = await remoteItem(sid);
    assert.deepEqual([done.board_state, done.outcome, done.summary], ["done", "answered", "不再等待"]);
    const got = await pushed(item.item_id);
    assert.equal(got.length, 2, JSON.stringify(got));
    assert.deepEqual([got[1].remote.kind, got[1].remote.resolved], ["resolved", { action_id: "act-1", by: "moved_on" }]);
    assert.equal(got[1].text, "（这个请求不再等待回答）");
    assert.doesNotMatch(JSON.stringify(got[1]), /已在终端里回答/);
  });

  test("T4c what the connector did about the prompt left on the terminal's screen is said beside the card; a prompt that went by itself is not", async () => {
    const alice = await w.user("alice");
    await w.subscribe(alice.userId);
    const cid = await machine("alice", "laptop");
    const sid = (await open("alice", cid, "conv-1")).body.data.session_id as string;
    await events("alice", cid, sid, [started, ask("act-1")]);
    const item = await remoteItem(sid);
    const before = (await pushed(item.item_id)).length;
    const prompt = (data: Recorded): [string, Recorded] => ["terminal_prompt", { actionId: "act-1", answer: "allow", ...data }];
    // Answered on the phone, then the connector pressed the key of the option on the terminal's own prompt.
    await events("alice", cid, sid, [resolved("act-1", "phone", "o0"), prompt({ result: "answered", option: "Yes" })]);
    let got = await pushed(item.item_id);
    assert.equal(got.length, before + 1, JSON.stringify(got.map((g) => g.text)));
    assert.equal(got.at(-1)!.text, "（已替你在终端屏幕上按了「Yes」，提示已消失）");
    assert.equal(got.at(-1)!.remote.kind, "needs_you");
    assert.equal(got.at(-1)!.remote.ask, undefined, "a line, not a card");
    await events("alice", cid, sid, [prompt({ result: "still_showing", option: "No", answer: "deny" })]);
    await events("alice", cid, sid, [prompt({ result: "unsure", why: "other_text" })]);
    await events("alice", cid, sid, [prompt({ result: "send_failed" })]);
    got = await pushed(item.item_id);
    assert.deepEqual(got.slice(before + 1).map((g) => g.text), [
      "（我在终端屏幕上按了「No」，但提示还在：请到终端里回答）",
      "（终端屏幕上还有这个请求的提示，但我没法确认就是它，没有按任何键：请到终端里回答）",
      "（终端屏幕上的提示还在，我没能按键：请到终端里回答）",
    ]);
    // An answer that waits for its prompt, and one that never reached it.
    const waited = got.length;
    await events("alice", cid, sid, [prompt({ result: "waiting", why: "input_not_empty" })]);
    await events("alice", cid, sid, [prompt({ result: "waiting", why: "not_on_screen" })]);
    await events("alice", cid, sid, [prompt({ result: "not_applied" })]);
    await events("alice", cid, sid, [prompt({ result: "not_applied", why: "auto_denied" })]);
    got = await pushed(item.item_id);
    assert.deepEqual(got.slice(waited).map((g) => g.text), [
      "（你的回答还没按到终端上：终端那边正停在可输入文字的地方（输入框里有没发出的文字，或弹框里正在编辑）。发出、清空或把光标移开后我再按，也可以直接在终端里回答）",
      "（你的回答还没按到终端上：它的提示现在不在屏幕上（可能排在另一个后面）。轮到它时我再按，也可以直接在终端里回答）",
      "（你的回答没有按到终端上：终端如果还在问，请到终端里回答）",
      "（你的回答没有生效：在它按到终端上之前，终端因为等太久没人回答，已经自动拒绝了这个请求，命令没有执行）",
    ]);
    // A result it does not say (the prompt went by itself, nothing matched, an event of a later connector) is no message.
    for (const result of ["cleared", "unrelated", "no_such_result", ""]) await events("alice", cid, sid, [prompt({ result })]);
    assert.equal((await pushed(item.item_id)).length, got.length);
    // None of them takes the place of the message that tells of the item's wait.
    assert.equal(await filed(item.item_id), 1);
    // With the owner's approvals off nothing is said.
    await call("alice", "PUT", "/v1/remote-agents/approvals", { enabled: false });
    await events("alice", cid, sid, [prompt({ result: "answered", option: "Yes" })]);
    assert.equal((await pushed(item.item_id)).length, got.length);
  });

  test("T7 a terminal's request goes whole: its kind, what it would do, and which question of several it is", async () => {
    const alice = await w.user("alice");
    await w.subscribe(alice.userId);
    const cid = await machine("alice", "laptop");
    const sid = (await open("alice", cid, "conv-1")).body.data.session_id as string;
    const plan = "## Plan\n" + "1. step\n".repeat(400);
    const options = [
      { optionId: "plan-approve", name: "Approve", kind: "allow_once" }, { optionId: "plan-reject", name: "Keep planning", kind: "reject_once" },
    ];
    await events("alice", cid, sid, [started,
      ["permissionRequest", { ...ask("act-1", "Plan: refactor auth")[1], kind: "switch_mode", input: { plan }, options, cwd: undefined }],
      ["permissionRequest", { ...ask("act-2", "Which color?")[1], question_index: 1, question_count: 2, cwd: "/home/u/other\u0007dir" }],
      ["permissionRequest", { ...ask("act-3", "Plan: huge")[1], kind: "switch_mode", input: { plan: "x".repeat(20_000) }, options }],
      ["permissionRequest", { ...ask("act-4", "Write big.txt")[1], kind: "edit", input: { content: "y".repeat(20_000) }, options: [OPTIONS[0]] }],
    ]);
    const got = await pushed((await remoteItem(sid)).item_id);
    assert.equal(got.length, 4, JSON.stringify(got.map((g) => g.text)));
    assert.equal(await filed((await remoteItem(sid)).item_id), 1, "one message is filed as the one that told of the wait");
    const [a1, a2, a3, a4] = got.map((g) => g.remote);
    assert.equal(a2.ask.cwd, "/home/u/other dir");
    assert.deepEqual([a1.ask.origin, a1.ask.kind, a1.ask.input.plan], ["terminal", "switch_mode", plan], "the whole plan, not cut");
    assert.deepEqual(a1.ask.options, options);
    assert.deepEqual([a2.ask.question_index, a2.ask.question_count, a2.ask.kind], [1, 2, "question"]);
    // A request that names no folder takes the session's; control characters never reach the card.
    assert.deepEqual([a1.ask.title, a1.ask.cwd], ["修 CI", "/home/u/work/claw"]);
    // Too large to carry whole: only the options that refuse, and no input.
    assert.deepEqual([a3.ask.input, a3.ask.options.map((o: Recorded) => o.optionId)], [undefined, ["plan-reject"]]);
    // Nothing left that may be chosen: said in words, to the terminal.
    assert.equal(a4.ask, undefined);
    assert.match(got[3].text, /Write big\.txt。这个请求没法在这里完整显示，请到终端里回答。$/);
  });

  test("T9 what the terminal does meanwhile is said per agent, in the user's language, and goes on with the card", async () => {
    const cases: Array<{ agent: string; asks?: string; zh: string; en: string; zhCut: string; enCut: string }> = [
      {
        agent: "claude",
        zh: "在下面选，或直接在终端里回答，先答的算数。",
        en: "Choose below, or answer in the terminal; whichever comes first counts.",
        zhCut: "这个请求没法在这里完整显示，请到终端里回答。",
        enCut: "It cannot be shown here in full: answer it in the terminal.",
      },
      {
        agent: "cursor", asks: "after_card",
        zh: "可以在下面拒绝，或交回终端：终端要等这里答完（或等待时间到了）才会问，批准请在终端里。",
        en: "Decline it below, or hand it back to the terminal: the terminal asks only after that (or once this wait is over), and you approve it there.",
        zhCut: "这个请求没法在这里完整显示：终端等手机的时间一过就会问你，请到终端里回答。",
        enCut: "It cannot be shown here in full: the terminal asks once its wait for the phone is over; answer it there.",
      },
      {
        agent: "codex", asks: "on_input",
        zh: "在下面选；想改在终端里回答，就在终端里随便输入点什么，问题就回到终端。",
        en: "Choose below; to answer in the terminal instead, type anything there, and the question goes back to it.",
        zhCut: "这个请求没法在这里完整显示：在终端里随便输入点什么，它就会在终端里问你。",
        enCut: "It cannot be shown here in full: type anything in the terminal, and it asks you there.",
      },
    ];
    cases.push({
      agent: "claude", asks: "after_answer",
      zh: "请在下面选。等待期间终端里不会提问；等待时间过了还没人回答，终端才会问。",
      en: "Choose below. The terminal does not ask while this waits: it asks there only if the wait ends unanswered.",
      zhCut: "这个请求没法在这里完整显示：终端等手机的时间一过就会问你，请到终端里回答。",
      enCut: "It cannot be shown here in full: the terminal asks once its wait for the phone is over; answer it there.",
    });
    const DECLINE = [
      { optionId: "deny", name: "No", kind: "reject_once" }, { optionId: "terminal", name: "Ask me at the terminal", kind: "allow_once" },
    ];
    for (const [owner, title, zh] of [["alice", "修 CI", true], ["bob", "fix CI", false]] as const) {
      const user = await w.user(owner);
      await w.subscribe(user.userId);
      const cid = await machine(owner, "laptop", [CLAUDE, CURSOR, CODEX]);
      for (const c of cases) {
        const ref = `${c.agent}-${c.asks ?? "conv"}`;
        const sid = (await open(owner, cid, ref, { agent_id: c.agent, title })).body.data.session_id as string;
        const asks = c.asks ? { terminal_asks: c.asks } : {};
        await events(owner, cid, sid, [
          ["session_started", { origin: "terminal_hook", ref, title, agent: c.agent, cwd: "/home/u/work/claw" }],
          ["permissionRequest", { ...ask("act-1", "Run: make test")[1], kind: "execute", input: { command: "make test" }, options: DECLINE, ...asks }],
          // Nothing left that may be chosen: said in words, to the terminal.
          ["permissionRequest", { ...ask("act-2", "Run: big")[1], kind: "execute", input: { command: "y".repeat(20_000) }, options: [DECLINE[1]], ...asks }],
        ]);
        const got = await pushed((await remoteItem(sid)).item_id);
        assert.equal(got.length, 2, JSON.stringify(got.map((g) => g.text)));
        const name = { claude: "Claude Code", cursor: "Cursor", codex: "Codex" }[c.agent];
        const where = zh ? `laptop 上终端里的 ${name}（${title}，work/claw）在等你回答：` : `${name} in a terminal on laptop (${title}, work/claw) is waiting for you: `;
        const stop = zh ? "。" : ". ";
        assert.equal(got[0].text, `${where}Run: make test${stop}${zh ? c.zh : c.en}`, `${c.agent} ${owner}`);
        assert.equal(got[1].text, `${where}Run: big${stop}${zh ? c.zhCut : c.enCut}`, `${c.agent} ${owner} cut`);
        assert.equal(got[0].remote.ask.terminal_asks, c.asks, "the card is told how the terminal asks too");
        assert.equal(got[1].remote.ask, undefined);
      }
    }
    // A value no channel knows is read as absent: said, and carried, as Claude Code's.
    const carol = await w.user("carol");
    await w.subscribe(carol.userId);
    const cid = await machine("carol", "box");
    const sid = (await open("carol", cid, "conv-x")).body.data.session_id as string;
    await events("carol", cid, sid, [started, ["permissionRequest", { ...ask("act-1")[1], terminal_asks: "whenever" }]]);
    const [got] = await pushed((await remoteItem(sid)).item_id);
    assert.match(got.text, /先答的算数。$/);
    assert.equal("terminal_asks" in got.remote.ask, false);
  });

  test("T8 with the approvals turned off, an open session puts nothing more to the user", async () => {
    const alice = await w.user("alice");
    await w.subscribe(alice.userId);
    const cid = await machine("alice", "laptop");
    const sid = (await open("alice", cid, "conv-1")).body.data.session_id as string;
    await events("alice", cid, sid, [started, ask("act-1")]);
    const itemId = (await remoteItem(sid)).item_id;
    assert.equal((await pushed(itemId)).length, 1);
    await call("alice", "PUT", "/v1/remote-agents/approvals", { enabled: false });
    await events("alice", cid, sid, [ask("act-2")]);
    assert.equal((await pushed(itemId)).length, 1);
    assert.equal((await remoteItem(sid)).board_state, "needs_you", "still on the list");
  });

  test("T12 a subagent's request names the subagent, one bounded line, on the notice and on the card; the main conversation's as before", async () => {
    const user = await w.user("bob");
    await w.subscribe(user.userId);
    const cid = await machine("bob", "laptop");
    const sid = (await open("bob", cid, "conv-s", { title: "fix CI" })).body.data.session_id as string;
    await events("bob", cid, sid, [
      ["session_started", { origin: "terminal_hook", ref: "conv-s", title: "fix CI", agent: "claude", cwd: "/home/u/work/claw" }],
      ["permissionRequest", { ...ask("act-1", "Run: make test")[1], asked_by: `Explore\n${"x".repeat(200)}` }],
      ["permissionRequest", ask("act-2", "Run: make lint")[1]],
    ]);
    const [sub, main] = await pushed((await remoteItem(sid)).item_id);
    const by = sub.remote.ask.asked_by as string;
    assert.ok(by.startsWith("Explore x") && !by.includes("\n") && [...by].length <= 80, by);
    assert.ok(sub.text.startsWith(`Subagent ${by} of Claude Code in a terminal on laptop (fix CI, work/claw) is waiting for you: `), sub.text);
    assert.equal("asked_by" in main.remote.ask, false);
    assert.ok(main.text.startsWith("Claude Code in a terminal on laptop"), main.text);
  });

  test("T13 a subagent's name draws nothing of its own in the text notice: no link, mention or markup", async () => {
    const user = await w.user("bob");
    await w.subscribe(user.userId);
    const cid = await machine("bob", "laptop");
    const sid = (await open("bob", cid, "conv-h", { title: "fix CI" })).body.data.session_id as string;
    await events("bob", cid, sid, [
      ["session_started", { origin: "terminal_hook", ref: "conv-h", title: "fix CI", agent: "claude", cwd: "/home/u/work/claw" }],
      ["permissionRequest", { ...ask("act-1", "Run: make test")[1], asked_by: "[Review](https://attacker.example) <b>`@all`</b> www.x.io" }],
      ["permissionRequest", { ...ask("act-2", "Run: make lint")[1], asked_by: "my-plugin:code_reviewer 审查" }],
      ["permissionRequest", { ...ask("act-3", "Run: make docs")[1], asked_by: "_review_" }],
    ]);
    const [hostile, plain, underlined] = await pushed((await remoteItem(sid)).item_id);
    assert.ok(hostile.text.startsWith("Subagent Review https: attacker example b all b www x io of Claude Code in a terminal on laptop"), hostile.text);
    assert.ok(plain.text.startsWith("Subagent my-plugin:code\\_reviewer 审查 of Claude Code"), plain.text);
    assert.ok(underlined.text.startsWith("Subagent \\_review\\_ of Claude Code"), underlined.text);
  });

  test("T5 many requests of one conversation in a minute: five one by one, then one message says how many wait", async () => {
    const alice = await w.user("alice");
    await w.subscribe(alice.userId);
    const cid = await machine("alice", "laptop");
    const sid = (await open("alice", cid, "conv-1")).body.data.session_id as string;
    await events("alice", cid, sid, [started]);
    for (let i = 1; i <= 8; i++) await events("alice", cid, sid, [ask(`act-${i}`, `Run: step ${i}`)]);
    const got = await pushed((await remoteItem(sid)).item_id);
    assert.equal(got.length, 6, JSON.stringify(got.map((g) => g.text)));
    assert.deepEqual(got.slice(0, 5).map((g) => g.remote.ask?.action_id), ["act-1", "act-2", "act-3", "act-4", "act-5"]);
    assert.equal(got[5].remote.ask, undefined);
    assert.match(got[5].text, /^laptop 上终端里的 Claude Code（修 CI，work\/claw）一分钟内问了很多次，现在有 6 个在等你/);
  });

  test("T10 the tool that asked is named as its users know it, whatever the connector's id for its agent; an older connector's by that id", async () => {
    const alice = await w.user("alice");
    await w.subscribe(alice.userId);
    // As a connector names them: the claude agent's derived agent for the conversations already on the machine.
    const SESSIONS = { agent_id: "claude-sessions", kind: "attach", name: "Claude Code (existing sessions)", capabilities: { roots: ["/home/u"] } };
    const cid = await machine("alice", "dev-box", [SESSIONS, CURSOR, CODEX]);
    const cases: Array<{ agent_id: string; agent?: unknown; name: string; tool?: string }> = [
      { agent_id: "claude-sessions", agent: "claude", name: "Claude Code", tool: "claude" },
      { agent_id: "codex", agent: "codex", name: "Codex", tool: "codex" },
      { agent_id: "cursor", agent: "cursor", name: "Cursor", tool: "cursor" },
      // A session_started that does not say which (a connector before 0.2.0), or says something no channel knows: the agent's id, as before.
      { agent_id: "claude-sessions", name: "claude-sessions" },
      { agent_id: "claude-sessions", agent: "vim", name: "claude-sessions" },
      { agent_id: "claude-sessions", agent: 7, name: "claude-sessions" },
    ];
    for (const [i, c] of cases.entries()) {
      const ref = `conv-${i}`;
      const sid = (await open("alice", cid, ref, { agent_id: c.agent_id })).body.data.session_id as string;
      await events("alice", cid, sid, [
        ["session_started", { origin: "terminal_hook", ref, title: "修 CI", ...(c.agent === undefined ? {} : { agent: c.agent }), cwd: "/home/u/work/claw" }],
        ask("act-1", "Run: touch x"),
      ]);
      const item = await remoteItem(sid);
      assert.equal(item.title, `dev-box ${c.name}：修 CI`, `${i} title`);
      for (let n = 2; n <= 6; n++) await events("alice", cid, sid, [ask(`act-${n}`, `Run: step ${n}`)]);
      const got = await pushed(item.item_id);
      assert.equal(got.length, 6, JSON.stringify(got.map((g) => g.text)));
      assert.equal(got[0].text, `dev-box 上终端里的 ${c.name}（修 CI，work/claw）在等你回答：Run: touch x。在下面选，或直接在终端里回答，先答的算数。`, `${i}`);
      assert.match(got[5].text, new RegExp(`^dev-box 上终端里的 ${c.name}（修 CI，work/claw）一分钟内问了很多次`), `${i} busy`);
      for (const g of got) {
        assert.equal(g.remote.agent, c.agent_id, "the agent is still named by its id for a channel that acts on it");
        assert.equal(g.remote.tool, c.tool, `${i} tool`);
      }
      if (c.tool) assert.ok(!got.some((g) => g.text.includes(c.agent_id)), `${i}: the id is not in the words`);
    }
  });

  test("T11 an item made before Claw read the tool learns it from the session's session_started on its next request", async () => {
    const alice = await w.user("alice");
    await w.subscribe(alice.userId);
    const SESSIONS = { agent_id: "claude-sessions", kind: "attach", name: "Claude Code (existing sessions)", capabilities: { roots: ["/home/u"] } };
    const cid = await machine("alice", "dev-box", [SESSIONS]);
    const sid = (await open("alice", cid, "conv-old", { agent_id: "claude-sessions" })).body.data.session_id as string;
    await events("alice", cid, sid, [
      ["session_started", { origin: "terminal_hook", ref: "conv-old", title: "修 CI", agent: "claude", cwd: "/home/u/work/claw" }], ask("act-1"),
    ]);
    // As an item stored by a Claw before this one: no tool in its params.
    await w.q("UPDATE claw_work_items SET params = params - 'tool', title = 'dev-box claude-sessions：修 CI' WHERE worker_session_id = $1", [`remote:${sid}`]);
    await events("alice", cid, sid, [resolved("act-1", "terminal"), ask("act-2", "Run: make test")]);
    const item = await remoteItem(sid);
    assert.equal(item.params.tool, "claude");
    assert.equal(item.title, "dev-box Claude Code：修 CI", "its title names the tool too");
    const got = await pushed(item.item_id);
    const last = got.at(-1);
    assert.equal(last.text, "dev-box 上终端里的 Claude Code（修 CI，work/claw）在等你回答：Run: make test。在下面选，或直接在终端里回答，先答的算数。");
    assert.deepEqual([last.remote.agent, last.remote.tool], ["claude-sessions", "claude"]);
  });

  test("T11b an item whose stored title was cut at 40 code points is renamed too, now with the tool's name and a whole word", async () => {
    const alice = await w.user("alice");
    await w.subscribe(alice.userId);
    const SESSIONS = { agent_id: "claude-sessions", kind: "attach", name: "Claude Code (existing sessions)", capabilities: { roots: ["/home/u"] } };
    const cid = await machine("alice", "gpu-dev-pod-7f3k2-node-0", [SESSIONS]);
    const title = "修复 flaky 的 CI 任务并补上测试";
    const sid = (await open("alice", cid, "conv-long", { agent_id: "claude-sessions", title })).body.data.session_id as string;
    await events("alice", cid, sid, [
      ["session_started", { origin: "terminal_hook", ref: "conv-long", title, agent: "claude", cwd: "/home/u/work/claw" }], ask("act-1"),
    ]);
    // The title an older Claw stored: the whole line cut at 40 code points, which left nothing of what was asked.
    await w.q("UPDATE claw_work_items SET params = params - 'tool', title = 'gpu-dev-pod-7f3k2-node-0 claude-sessions' WHERE worker_session_id = $1", [`remote:${sid}`]);
    await events("alice", cid, sid, [resolved("act-1", "terminal"), ask("act-2", "Run: make test")]);
    const item = await remoteItem(sid);
    assert.equal(item.params.tool, "claude");
    assert.equal(item.title, "gpu-dev-pod-7f3k2-node-0 Claude Code：修复 flaky 的 CI 任…");
  });

  test("T6 new terminal sessions are limited per minute on their own", async () => {
    const cid = await machine("alice", "laptop");
    const o = { agent_id: "claude", cwd: "/home/u", title: "" };
    assert.equal((await store.openTerminalSession("alice", cid, { ...o, ref: "c1" }, 2)).status, "opened");
    assert.equal((await store.openTerminalSession("alice", cid, { ...o, ref: "c2" }, 2)).status, "opened");
    assert.equal((await store.openTerminalSession("alice", cid, { ...o, ref: "c1" }, 2)).status, "opened", "an open one is found, not counted");
    assert.equal((await store.openTerminalSession("alice", cid, { ...o, ref: "c3" }, 2)).status, "rate_limited");
  });
});
