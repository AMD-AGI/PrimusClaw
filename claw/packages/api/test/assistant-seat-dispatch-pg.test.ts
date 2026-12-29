// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Handing tasks to seats (`assistant/seat-dispatch.ts`, the errand items of `remote-items.ts`) on a real Postgres with the production
 * schema. Skipped without DATABASE_URL, and a skip is not a pass.
 *
 *   D1  a seat is a target only by its seat_id: an alias or a machine name is no seat; a turn answering no message of the user's hands
 *       nothing over, not even as a card; a list too long is no target
 *   D2  what goes without a card: a suggested seat is a card every time; a confirmed one the first time, and directly after that card
 *       was pressed; "confirm each" puts the card back; a key-sent message, a turn that read a machine's words, and an unattended
 *       agent are cards (and pressing the unattended one never makes it direct)
 *   D3  several seats are a choice card with options; a press must name one of them (else 400, nothing sent), a card without options
 *       takes none, a typed approval does not answer it, and the seat picked is the one sent to
 *   D4  one task at a time per seat: the rest queue in order with their place, at most three; the next goes when the running one ends;
 *       a queued task stopped leaves the queue
 *   D5  a conversation open in a terminal whose turn is running is not typed into; the connector's report that the turn ended sends the
 *       task at once (the heartbeat, not the sweep), whatever the transcript's last write; no quiet time of ten minutes
 *   D6  a task waiting for its machine fails after a day, said once, and the router hears of it
 *   D7  a task's events and the session's own item never mix
 *   D8  a permission request is a needs_you notice naming the item and seat; a parked one is said once more, once
 *   D9  an older connector's approval timeout fails the task, saying how to send it again
 *   D10 a task running over an hour is said once an hour, with its latest step
 *   D11 a task's end wakes the router (no notice of its own); its failure is an error notice too
 *   D12 the prompt asks for parking only from a connector that can park
 *   D13 off: no seat target, and the router's seat section says seats are only shown
 *   D19 the sandbox picked on a choice card when it cannot start: nothing written for it, the task dropped, no task left in progress
 *   D20 one more instruction to a finished task, on a seat that asks first: the task is unchanged until the card is pressed; a no, a
 *       lapse and the sweep keep its result; a yes opens it again and sends; a second card pressed after that sends nothing
 *   D21 a finished task opened again whose instruction cannot be sent (its seat's queue full) is put back as it ended
 *   D22 the same words sent to a task twice in one router turn (at once, or one after the other) go once: one command to a running
 *       task, one reopening of a finished one, one card, one place in the queue; the second call answers that they were already sent;
 *       the next turn sends them again
 *   D23 a follow-up whose command went but whose noting failed is noted when the call fails, and the call made again sends nothing more;
 *       one the machine collected before it could be noted is noted all the same
 *   D24 two different instructions at once to a finished task: it is opened once, and both reach the machine
 *   D25 calls to one task waiting for each other hold no main-pool connection while they wait (the lock is on the lock pool); a task
 *       opened again by another call after this one read it is not opened over it (refused, nothing sent, the words free again), nor
 *       when that call's lock connection dropped before it sent; one left opened and unsent by a call that ended goes again later
 *   D26 a turn the seat's agent takes by itself after a task ended (a command it put in the background finished): the seat is busy
 *       while it runs; its end (`agent_initiated`) frees the seat, the queue goes on, and its answer is said once as a late word of
 *       that task (never of the next one); from an older connector, which never ends it, the seat is free once it has been quiet
 *   D27 an instruction queued behind a turn under way, or sent while the agent is on a turn of its own, is the seat's work until its own
 *       end names it, however quiet it is: its prompt is on record before the end of the turn it waited behind, and may be further
 *       back than the events a reading takes
 *   D30 a task whose turn has ended frees its seat at once, before the connector's next heartbeat acknowledges its prompt: the next
 *       task is sent, not queued; one that waited goes on that end (not at the sweep); a prompt not yet collected and not ended is work
 *   D31 one session, one seat: a task for a seat takes over that seat's own conversation (never a new session in its folder: one asked
 *       for is refused), and the
 *       next goes into the session that holds it; two seats of one folder queue apart; a conversation its machine no longer has fails
 *       the task, said plainly, and the seat is gone (refused) until its machine lists it again
 *   D32 a seat whose conversation a session open through Claw held, once closed where no agent of its machine takes a conversation over,
 *       is gone, and the task waiting in its queue fails, said
 *   D33 the same when the seat's agent is no longer offered by its machine: while its session is open the seat is unsupported (no_agent);
 *       once that session closes nothing can resume the conversation, so the seat is gone and its queued task fails
 *   D34 a terminal at its prompt gets a task at once, though its transcript was written a moment ago (no quiet time is waited for)
 *   D35 nothing is typed into a turn that is running in a terminal: working, waiting for the user, or when its state is not reported;
 *       the sweep leaves it queued
 *   D35c a task one drain takes out of the queue while another drain has picked it is not put back
 *   D35d a drain that read a task as queued cannot write it back after another drain failed it
 *   D36 a terminal's queue goes one task at a time, in order, each on the report that frees the seat, and holds at three
 *   D37 a conversation that runs nowhere is taken over at once, though its transcript was written a second ago
 *   D38 a drain that finds the seat's lock held (another replica) looks again soon, so the freeing heartbeat is not lost
 *   D39 a seat that already took one task into its terminal holds a session of Claw's that shows the conversation: a turn the person
 *       then runs in that terminal is not ended in that session (the connector ends only the turns it typed), so the terminal's own
 *       report is what says it is over: the next task goes on the heartbeat that says idle, into that same session, not five quiet
 *       minutes later
 *   D40 while a person's turn runs in that terminal the seat is in_terminal and nothing is typed, as the report says (working,
 *       waiting, not said)
 *   D41 a task sent into that session is the seat's work until its own end, whatever the terminal reports; its end frees the seat
 *   D42 a change of the reason a task waits (and its first wait) is written to its history, with what the terminal reported; the same
 *       reason again is not
 *   D43 the user says not to wait: the task is typed into its terminal now, whatever its turn is doing (Claude Code queues it there), once
 *       per turn; nothing is typed into a terminal that can only be watched, for a task that waits for something else, behind another
 *       task of the seat, or from a turn that is not the user's own
 *   D44 a task queued for a terminal over half an hour with no write to its transcript in that time is said once, in the user's language,
 *       by Claw itself; not when the transcript is being written, nor when the person at the terminal is asked something
 *   D44g the stuck-terminal line says nothing is known of a terminal that reports nothing, never that it can only be watched
 *   D44f a stuck task whose terminal is at its prompt (nothing runs there, the user has no free slot) offers to try, never to queue it
 *       behind a turn
 *   D44e a stuck task for a terminal that can only be watched is told so, never as waiting for its turn to end
 *   D44h a task behind another of its seat's queue is not offered a send now (its status, the stuck line): only the head is
 *   D44d the stuck-terminal line is decided under the seat's lock: not while another call works on the seat, and then once
 *   D45 the router's item list says how long a task has queued, what its terminal reports and whether it can be typed into
 *   D46 send now for a seat whose session already holds its terminal's conversation: typed in through that session while a person's
 *       turn runs there, never into a new session
 *   D43c a send now that cannot start the task (the user has no free slot) types nothing and is never told as typed
 *   D43d a send now for a seat that is working on a task of Claw's is refused (seat_busy): nothing typed, the task stays queued
 *   D43e what a send now that typed nothing tells the router names the reason the task waits for now
 *   D43g a send now whose command went but whose noting failed once: noted under the seat's lock by the repair, answered as sent, and nothing is sent again
 *   D43h the same when the repair fails too: the call made again sends the same command (into the session it first went to), which is noted then
 *   D43i the same, when the turn ended before the command was noted: the end is read when it is, and the task is answered
 *   D43l a repaired send is answered as sent whether the task still runs or its turn already ended, and not while it still waits
 *   D43k a stop that comes while the failed send is being repaired waits for the seat's lock, finds the command noted, and cancels it
 *   D43j a stop of a task whose command was queued but never noted (the repair failed too) cancels it, by the id it was sent with
 *   D48 the sweep reads the end of a turn that its task missed (the pass that should have applied it failed), once the task has been quiet
 *       for a minute
 *   D47 a machine that went offline reports nothing now: its task's status in the router's list says the machine is offline (not what
 *       its terminal last said) and no terminal facts are attached
 *   D47b nothing is said of a stuck terminal by a sweep that reads its seat as offline
 */
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";

import { postgresSkipReason } from "./support/pg-cluster.js";
import { startWorld, type Claims, type World } from "./support/assistant-world.js";

const skip = postgresSkipReason();
type Recorded = Record<string, any>;

describe("seat dispatch", { skip }, () => {
  let w: World;
  let app: FastifyInstance;
  let base = "";
  let store: typeof import("../src/remote-agents/store.js");
  let seats: typeof import("../src/assistant/seats.js");
  let dispatch: typeof import("../src/assistant/seat-dispatch.js");
  let schedules: typeof import("../src/assistant/schedules.js");
  let tools: typeof import("../src/assistant/tools.js");
  let inbound: typeof import("../src/assistant/inbound.js");
  let prompts: typeof import("../src/assistant/prompts.js");
  let role: typeof import("../src/assistant/role-profile.js");
  let protocol: typeof import("@claw/protocol");

  before(async () => {
    w = await startWorld({
      CLAW_REMOTE_AGENTS_ENABLED: "true", CLAW_ASSISTANT_TOOLS: "on", CLAW_ASSISTANT_ATTENDED_TTL_SEC: "600",
      CLAW_TRIGGERS_ENABLED: "true", CLAW_TRIGGER_TOOLS_ENABLED: "true", CLAW_TRIGGER_TOOLS_TOKEN_KEY: "trigger-tools-test-key-0123456789abcdef",
      CLAW_DEVENV_SEATS_USERS: "alice",
    });
    store = await import("../src/remote-agents/store.js");
    seats = await import("../src/assistant/seats.js");
    dispatch = await import("../src/assistant/seat-dispatch.js");
    schedules = await import("../src/assistant/schedules.js");
    tools = await import("../src/assistant/tools.js");
    inbound = await import("../src/assistant/inbound.js");
    prompts = await import("../src/assistant/prompts.js");
    role = await import("../src/assistant/role-profile.js");
    protocol = await import("@claw/protocol");
    const { registerRemoteAgentRoutes } = await import("../src/routes/remote-agents.js");
    app = Fastify();
    app.addHook("preHandler", async (req) => {
      const id = req.headers["x-test-user"];
      if (typeof id !== "string") return;
      (req as any).user = { userId: id, userName: id, platformKey: "", virtualKey: "", roles: ["default"] };
      (req as any).authMethod = "identity_token";
    });
    await registerRemoteAgentRoutes(app, { pingMs: 150, pollMs: 40, retentionDays: 0, undeliveredSweepMs: 0, presenceSweepMs: 0, deliverySweepMs: 0, seatSweepMs: 0 });
    const { registerAssistantProactiveRoutes } = await import("../src/routes/assistant-proactive.js");
    await registerAssistantProactiveRoutes(app, true, true, false, false);
    await app.listen({ port: 0, host: "127.0.0.1" });
    base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  });
  after(async () => {
    await app?.close();
    await w?.stop();
  });
  beforeEach(async () => {
    seats.seatDispatchSettings.on = true;
    await w.q(`TRUNCATE claw_devenv_seats, claw_remote_workspaces, claw_remote_events, claw_remote_commands, claw_remote_sessions, claw_remote_agents,
      claw_remote_connector_transitions, claw_remote_connectors, claw_remote_hidden, claw_remote_audit, claw_work_items, claw_work_item_events, claw_tasks,
      claw_assistants, claw_sessions, claw_assistant_messages, claw_assistant_says, claw_assistant_confirmations, claw_notification_outbox,
      claw_notification_subscriptions, claw_pending_messages CASCADE`);
  });

  async function http(method: string, user: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
    const r = await fetch(base + path, {
      method, headers: { "x-test-user": user, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  }
  const claude = (caps: Recorded = {}): Recorded => ({
    agent_id: "claude", kind: "claude", name: "Claude Code",
    capabilities: { roots: ["/home/u"], answer_only: true, ask_mode: "default", read_only_modes: ["plan"], unattended: false, ...caps },
  });
  async function machine(owner: string, name: string, agents: Recorded[] = [claude()]): Promise<string> {
    const row = await store.registerConnector(owner, name, "0.3.2", null, 10);
    assert.ok(row);
    await beat(owner, String(row.connector_id), agents);
    return String(row.connector_id);
  }
  async function beat(owner: string, cid: string, agents: Recorded[] = [claude()]): Promise<void> {
    const hb = protocol.parseHeartbeat({ version: "0.3.2", agents });
    assert.ok(hb.ok, JSON.stringify(hb));
    await store.recordHeartbeat(cid, owner, hb.value);
    await w.q("UPDATE claw_remote_connectors SET heartbeat_at = NOW(), stream_seen_at = NOW() WHERE connector_id = $1", [cid]);
  }
  async function chatSession(owner: string, cid: string, cwd: string): Promise<string> {
    const r = await http("POST", owner, "/v1/remote-agents/sessions", { connector_id: cid, agent_id: "claude", cwd });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    await w.q("DELETE FROM claw_remote_commands WHERE session_id = $1", [r.body.data.session_id]);
    return r.body.data.session_id;
  }
  /** A seat of alice's at `cwd` (with a session open there), as the user confirmed it, or as asked. */
  async function seat(cid: string, cwd: string, set: Recorded = { alias: null, role: "负责发布", role_state: "confirmed" }): Promise<{ seatId: string; sid: string }> {
    const sid = await chatSession("alice", cid, cwd);
    await seats.syncSeats("alice");
    const row = (await w.q("SELECT seat_id FROM claw_devenv_seats WHERE owner_user_id = 'alice' AND cwd = $1", [cwd]))[0];
    const cols = Object.keys(set);
    if (cols.length) {
      await w.q(`UPDATE claw_devenv_seats SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(", ")} WHERE seat_id = $1`, [row.seat_id, ...cols.map((c) => set[c])]);
    }
    return { seatId: String(row.seat_id), sid };
  }
  const seqs = new Map<string, number>();
  async function events(owner: string, cid: string, sid: string, list: Array<[string, Recorded]>): Promise<void> {
    const out = list.map(([type, data]) => {
      const n = (seqs.get(sid) ?? 0) + 1;
      seqs.set(sid, n);
      return { session_id: sid, seq: n, type, ts: Date.now(), data };
    });
    const r = await http("POST", owner, `/v1/remote-agents/connectors/${cid}/events`, { batch_id: `b${Math.random()}`, events: out });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }
  const chunk = (text: string): [string, Recorded] => ["agent_message_chunk", { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } }];
  async function userTurn(u: { routerSid: string; userId: string }, content: string, attended = true): Promise<Claims> {
    const turn = await w.routerTurn(u);
    await w.q(
      `INSERT INTO claw_assistant_messages (session_id, message_id, user_id, user_name, content, attended_via, channel_context, received_at)
       VALUES ($1, $2, $3, 'Alice A', $4, $5::jsonb, $6::jsonb, NOW())`,
      [u.routerSid, turn.mid, u.userId, content, attended ? JSON.stringify({ kind: "person" }) : null,
        JSON.stringify(inbound.parseChannelContext({ channel: "teams", channel_message_id: `m-${turn.mid}` }))],
    );
    return turn;
  }
  const refusal = async (p: Promise<unknown>): Promise<{ code: string; data?: Recorded }> => {
    try { await p; } catch (err) { return { code: String((err as { code?: string }).code ?? (err as Error).message), data: (err as { data?: Recorded }).data }; }
    assert.fail("not refused");
  };
  const press = (id: unknown, decision: "allow" | "deny" = "allow", choice?: string) =>
    schedules.decideConfirmation({ userId: "alice", confirmationId: String(id), decision, via: "button", ...(choice !== undefined ? { choice } : {}) });
  const create = (turn: Claims, target: unknown, title = "发布 1.2.1", brief = "按发布流程发 1.2.1", extra: Recorded = {}) =>
    dispatch.seatWorkCreate(turn, { title, brief, target, ...extra });
  /** The prompts queued for the machine, and the newest one's number. */
  const prompted = async (cid: string) => w.q(
    "SELECT cmd_seq, session_id::text AS session_id, payload FROM claw_remote_commands WHERE connector_id = $1 AND type = 'prompt' ORDER BY cmd_seq", [cid],
  );
  /** The connector collected everything queued (as its heartbeat acknowledges it). */
  const collect = async (cid: string) => store.pruneCommands((t, p) => w.h.app.db.db.query(t, p), cid, 1_000_000_000);
  const item = async (id: unknown) => (await w.q("SELECT * FROM claw_work_items WHERE item_id = $1", [String(id)]))[0];
  const notices = async () => (await w.q(
    `SELECT o.payload FROM claw_notification_outbox o JOIN claw_assistant_says s ON s.say_id::text = o.event_id WHERE s.user_id = 'alice' ORDER BY o.id`,
  )).map((r) => r.payload as Recorded).filter((p) => p.remote);
  const wakes = async (routerSid: string) => (await w.pending(routerSid)).map((m: Recorded) => String(m.content));
  /** A conversation open in a terminal the connector types into: what its turn is doing (none: the connector does not say) and when its transcript was last written. */
  const TERMINAL_REF = "11111111-1111-4111-8111-111111111111";
  const terminal = (updatedAgo: number, activity?: string): Recorded => ({
    agent_id: "claude-sessions", kind: "attach", name: "Claude Code (existing sessions)",
    capabilities: { terminal_input: true, watch_live: true, resumable: [{
      ref: TERMINAL_REF, title: "rel", cwd: "/home/u/rel", updated_at: Math.floor(Date.now() / 1000) - updatedAgo, state: "live",
      ...(activity ? { activity } : {}), input: "terminal",
    }] },
  });
  /** The connector's heartbeat as it arrives, through the route (which is what lets a waiting task go at once). */
  const beatRoute = async (cid: string, agents: Recorded[]): Promise<void> => {
    const r = await http("POST", "alice", `/v1/remote-agents/connectors/${cid}/heartbeat`, { version: "0.3.2", agents });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  };
  /** Wait on a condition (never a fixed sleep) and fail with what was last read. */
  async function until<T>(what: string, read: () => Promise<T>, ok: (v: T) => boolean, ms = 8000): Promise<T> {
    const end = Date.now() + ms;
    let v = await read();
    while (!ok(v)) {
      if (Date.now() > end) assert.fail(`${what}: ${JSON.stringify(v)}`);
      await new Promise((r) => setTimeout(r, 25));
      v = await read();
    }
    return v;
  }
  /** A confirmed seat of the terminal's conversation (the seat sync made it from what the connector lists). */
  async function terminalSeat(cid: string): Promise<string> {
    await seats.syncSeats("alice");
    const row = (await w.q("SELECT seat_id FROM claw_devenv_seats WHERE cwd = '/home/u/rel'"))[0];
    await w.q("UPDATE claw_devenv_seats SET alias = '发布台', role = '负责发布', role_state = 'confirmed', dispatch_mode = 'auto' WHERE seat_id = $1", [row.seat_id]);
    return String(row.seat_id);
  }
  /** The commands that put a task into the terminal's conversation (`session.new` with its resume_ref), as the machine would collect them. */
  const typedInto = async (cid: string) => (await w.q(
    "SELECT payload FROM claw_remote_commands WHERE connector_id = $1 AND type = 'session.new' ORDER BY cmd_seq", [cid],
  )).filter((r) => r.payload?.resume_ref === TERMINAL_REF);

  test("D1 only a seat_id is a target; a turn answering no message of the user's hands nothing over; a list too long is none", async () => {
    const alice = await w.user("alice");
    const cid = await machine("alice", "devbox");
    const { seatId } = await seat(cid, "/home/u/rel", { alias: "发布台", role: "负责发布", role_state: "confirmed", dispatch_mode: "auto" });
    const turn = await userTurn(alice, "把发布交给发布台");
    for (const t of ["发布台", "seat:发布台", "devbox", "seat:devbox"]) {
      assert.equal((await refusal(create(turn, t))).code, "seat_not_found", t);
    }
    assert.equal((await refusal(create(turn, ["sandbox", `seat:${seatId}`, "seat:a", "seat:b", "seat:c", "seat:d"]))).code, "invalid_target");
    assert.equal((await w.q("SELECT COUNT(*)::int AS n FROM claw_work_items"))[0].n, 0, "nothing was made");
    // A wake (no message of the user's): refused, and no card either.
    const wake = await w.routerTurn(alice);
    assert.equal((await refusal(create(wake, `seat:${seatId}`))).code, "not_from_user");
    assert.equal((await w.q("SELECT COUNT(*)::int AS n FROM claw_assistant_confirmations"))[0].n, 0);
    assert.deepEqual(await prompted(cid), []);
  });

  test("D2 a suggested seat is a card every time; a confirmed one the first time, then directly; confirm_each brings the card back", async () => {
    const alice = await w.user("alice");
    const cid = await machine("alice", "devbox");
    const sug = await seat(cid, "/home/u/docs", { role_state: "suggested" });
    for (let i = 0; i < 2; i += 1) {
      const out = await create(await userTurn(alice, "整理文档"), `seat:${sug.seatId}`, `整理文档 ${i}`);
      assert.deepEqual([out.dispatch, out.why_card], ["card", "suggested"], JSON.stringify(out));
    }
    assert.deepEqual(await prompted(cid), [], "nothing is sent for a card");
    const rel = await seat(cid, "/home/u/rel", { alias: "发布台", role: "负责发布", role_state: "confirmed" });
    const first = await create(await userTurn(alice, "让发布台发 1.2.1"), `seat:${rel.seatId}`);
    assert.deepEqual([first.dispatch, first.why_card, first.alias], ["card", "first_dispatch", "发布台"]);
    assert.equal((await item(first.item_id)).params.queued, "card");
    const pressed = await press(first.confirmation_id);
    assert.equal(pressed.status, "done", JSON.stringify(pressed));
    assert.equal(pressed.result?.dispatch, "sent", JSON.stringify(pressed));
    const p1 = await prompted(cid);
    assert.equal(p1.length, 1);
    assert.equal(p1[0].session_id, rel.sid, "into the seat's own idle session");
    assert.match(String(p1[0].payload.text), /^（你的助手 代你交代的任务，事项 #\d+，就在当前这个会话里做：“发布台”是它的别名。完成时用一段话总结：结果、改了什么、还剩什么。）\n\n按发布流程发 1.2.1$/);
    const s1 = (await w.q("SELECT dispatch_mode, auto_since FROM claw_devenv_seats WHERE seat_id = $1", [rel.seatId]))[0];
    assert.equal(s1.dispatch_mode, "auto");
    assert.ok(s1.auto_since);
    // Its turn ends: from now on a task goes to it directly.
    await collect(cid);
    await events("alice", cid, rel.sid, [chunk("done"), ["turn_end", { stopReason: "end_turn", cmd_seq: Number(p1[0].cmd_seq) }]]);
    const direct = await create(await userTurn(alice, "让发布台再发 1.2.2"), `seat:${rel.seatId}`, "发布 1.2.2");
    assert.equal(direct.dispatch, "sent", JSON.stringify(direct));
    await collect(cid);
    // A message that came with a key, and a turn that read a machine's words: cards.
    await events("alice", cid, rel.sid, [["turn_end", { stopReason: "end_turn", cmd_seq: Number((await w.q("SELECT (data->>'cmd_seq')::int AS s FROM claw_remote_events WHERE type = 'user_prompt' ORDER BY id DESC LIMIT 1"))[0].s) }]]);
    const keyed = await create(await userTurn(alice, "再发一次", false), `seat:${rel.seatId}`, "发布 1.2.3");
    assert.deepEqual([keyed.dispatch, keyed.why_card], ["card", "not_attended"]);
    const reader = await userTurn(alice, "看看机器然后发");
    await inbound.markUntrustedRead((t, p) => w.h.app.db.db.query(t, p), reader.sid, reader.mid);
    const read = await create(reader, `seat:${rel.seatId}`, "发布 1.2.4");
    assert.deepEqual([read.dispatch, read.why_card], ["card", "read_untrusted"]);
    // "每次都确认": a card again, at once, with no card for the setting itself.
    const set = await seats.seatSet(await userTurn(alice, "发布台每次都确认"), { seat: rel.seatId, confirm_each: true });
    assert.equal(set.confirm_each, true, JSON.stringify(set));
    const each = await create(await userTurn(alice, "让发布台发 1.2.5"), `seat:${rel.seatId}`, "发布 1.2.5");
    assert.deepEqual([each.dispatch, each.why_card], ["card", "confirm_each"]);
    // An unattended agent: a card, and pressing it never makes the seat direct.
    const cid2 = await machine("alice", "ci-box", [claude({ unattended: true })]);
    const bot = await seat(cid2, "/home/u/bot", { alias: "bot", role: "跑 CI", role_state: "confirmed" });
    const unat = await create(await userTurn(alice, "让 bot 跑一下"), `seat:${bot.seatId}`, "跑 CI");
    assert.deepEqual([unat.dispatch, unat.why_card], ["card", "first_dispatch"]);
    assert.equal((await press(unat.confirmation_id)).status, "done");
    assert.equal((await w.q("SELECT dispatch_mode FROM claw_devenv_seats WHERE seat_id = $1", [bot.seatId]))[0].dispatch_mode, "card");
    const card = (await w.q("SELECT params FROM claw_assistant_confirmations WHERE confirmation_id = $1", [unat.confirmation_id]))[0];
    assert.equal(card.params.why_card, "first_dispatch");
    // A card made while the agent asked, pressed after it turned unattended: nothing is sent, and the task is dropped.
    const cid3 = await machine("alice", "gpu-box");
    const gpu = await seat(cid3, "/home/u/gpu", { alias: "gpu", role: "跑训练", role_state: "confirmed" });
    const before = await create(await userTurn(alice, "让 gpu 跑"), `seat:${gpu.seatId}`, "跑训练");
    await beat("alice", cid3, [claude({ unattended: true })]);
    const late = await press(before.confirmation_id);
    assert.deepEqual([late.status, late.result?.error], ["failed", "seat_unattended"], JSON.stringify(late));
    assert.deepEqual(await prompted(cid3), []);
    assert.equal((await item(before.item_id)).outcome, "dropped");
  });

  test("D3 several seats are a choice card: a press must name one of its options, and that seat is the one sent to", async () => {
    const alice = await w.user("alice");
    await w.subscribe("alice");
    const cid = await machine("alice", "devbox");
    const a = await seat(cid, "/home/u/hl-ci", { alias: "hl-ci", role: "Hyperloom CI", role_state: "confirmed" });
    const b = await seat(cid, "/home/u/hl-ci2", { alias: "hl-ci2", role: "Hyperloom CI 2", role_state: "confirmed" });
    const out = await create(await userTurn(alice, "修一下 Hyperloom CI"), [`seat:${a.seatId}`, `seat:${b.seatId}`, "sandbox"], "修 CI");
    assert.deepEqual([out.dispatch, out.why_card], ["card", "choice"], JSON.stringify(out));
    assert.deepEqual(out.choices, [a.seatId, b.seatId, "sandbox"]);
    const say = (await w.q("SELECT o.payload FROM claw_notification_outbox o ORDER BY o.id DESC LIMIT 1"))[0].payload;
    assert.equal(say.confirm_write.kind, "seat_dispatch");
    assert.deepEqual(say.confirm_write.options.map((o: Recorded) => [o.id, o.label]), [[a.seatId, "hl-ci"], [b.seatId, "hl-ci2"], ["sandbox", "沙箱"]]);
    assert.equal(say.confirm_write.options[0].detail, "/home/u/hl-ci");
    // No choice, a choice it did not offer: 400 at the route, and nothing sent.
    const id = String(out.confirmation_id);
    for (const body of [{ decision: "allow" }, { decision: "allow", choice: "seat_nope" }]) {
      const r = await http("POST", "alice", `/v1/assistant/confirmations/${id}/decision`, body);
      assert.deepEqual([r.status, r.body.error], [400, "invalid_choice"], JSON.stringify(r.body));
    }
    assert.deepEqual(await prompted(cid), []);
    assert.equal((await w.q("SELECT status FROM claw_assistant_confirmations WHERE confirmation_id = $1", [id]))[0].status, "pending");
    // A card without options takes no choice.
    const single = await create(await userTurn(alice, "让 hl-ci 修"), `seat:${a.seatId}`, "修 CI 单");
    const r1 = await http("POST", "alice", `/v1/assistant/confirmations/${single.confirmation_id}/decision`, { decision: "allow", choice: a.seatId });
    assert.deepEqual([r1.status, r1.body.error], [400, "invalid_choice"]);
    // A typed approval does not answer a choice card.
    const typed = await userTurn(alice, `批准 #${out.ref}`);
    assert.equal((await refusal(schedules.scheduleConfirmationAnswer(typed, { decision: "allow" }))).code, "choice_card");
    // The second seat picked: sent there, and the item is that seat's.
    const r2 = await http("POST", "alice", `/v1/assistant/confirmations/${id}/decision`, { decision: "allow", choice: b.seatId });
    assert.equal(r2.status, 200, JSON.stringify(r2.body));
    assert.equal(r2.body.data.status, "done", JSON.stringify(r2.body));
    const sent = await prompted(cid);
    assert.deepEqual(sent.map((s) => s.session_id), [b.sid]);
    const it = await item(out.item_id);
    assert.deepEqual([it.params.seat_id, it.params.alias, it.params.queued], [b.seatId, "hl-ci2", undefined]);
    // The sandbox picked on another: the task becomes a worker's item under its own number.
    const other = await create(await userTurn(alice, "再修一个"), [`seat:${a.seatId}`, "sandbox"], "修 CI 沙箱");
    const toSandbox = await press(other.confirmation_id, "allow", "sandbox");
    assert.equal(toSandbox.status, "done", JSON.stringify(toSandbox));
    const sb = await item(other.item_id);
    assert.deepEqual([sb.kind, sb.seq], ["task", other.seq]);
    assert.equal((await w.pending(sb.worker_session_id)).length, 1);
    // Denied: dropped, nothing sent.
    const denied = await create(await userTurn(alice, "第三个"), [`seat:${a.seatId}`, `seat:${b.seatId}`], "修 CI 3");
    assert.equal((await press(denied.confirmation_id, "deny")).status, "denied");
    assert.deepEqual([(await item(denied.item_id)).board_state, (await item(denied.item_id)).outcome], ["done", "dropped"]);
  });

  test("D4 one task at a time per seat: the rest queue in order with their place, three at most; the next goes when the running one ends", async () => {
    const alice = await w.user("alice");
    const cid = await machine("alice", "devbox");
    const rel = await seat(cid, "/home/u/rel", { alias: "发布台", role: "负责发布", role_state: "confirmed", dispatch_mode: "auto" });
    const first = await create(await userTurn(alice, "发布 1"), `seat:${rel.seatId}`, "任务 1");
    assert.equal(first.dispatch, "sent");
    await collect(cid);
    const queued: Recorded[] = [];
    for (let i = 2; i <= 4; i += 1) queued.push(await create(await userTurn(alice, `发布 ${i}`), `seat:${rel.seatId}`, `任务 ${i}`));
    assert.deepEqual(queued.map((q) => [q.dispatch, q.queued_reason, q.position]), [["queued", "seat_busy", 2], ["queued", "seat_busy", 3], ["queued", "seat_busy", 4]]);
    assert.deepEqual(queued[2]!.ahead, [first.seq, queued[0]!.seq, queued[1]!.seq]);
    const full = await refusal(create(await userTurn(alice, "发布 5"), `seat:${rel.seatId}`, "任务 5"));
    assert.equal(full.code, "seat_queue_full");
    assert.deepEqual(full.data?.choices.slice(0, 2), ["wait", "sandbox"]);
    const roster = await seats.rosterOf("alice");
    assert.deepEqual([roster[0]!.state, roster[0]!.queue_len], ["working", 3]);
    // The second, stopped, leaves the queue; nothing was ever sent for it.
    await tools.workStop(await userTurn(alice, "第二个不要了"), { item_id: String(queued[0]!.item_id), reason: "not needed" });
    assert.equal((await item(queued[0]!.item_id)).outcome, "stopped");
    // The first ends: the third goes, into the same session.
    const sent1 = Number((await w.q("SELECT (data->>'cmd_seq')::int AS s FROM claw_remote_events WHERE type = 'user_prompt' ORDER BY id DESC LIMIT 1"))[0].s);
    await events("alice", cid, rel.sid, [chunk("ok"), ["turn_end", { stopReason: "end_turn", cmd_seq: sent1 }]]);
    assert.equal((await item(first.item_id)).board_state, "done");
    const next = await item(queued[1]!.item_id);
    assert.equal(next.params.queued, undefined, JSON.stringify(next.params));
    assert.equal(next.params.session_id, rel.sid);
    assert.equal((await item(queued[2]!.item_id)).params.queued, "seat_busy");
  });

  test("D5 a terminal whose turn is running is not typed into; the connector's report that it ended sends the task at once, with no sweep", async () => {
    const alice = await w.user("alice");
    await w.subscribe("alice");
    const cid = await machine("alice", "devbox", [claude(), terminal(5, "working")]);
    const seatId = await terminalSeat(cid);
    const out = await create(await userTurn(alice, "发布"), `seat:${seatId}`);
    assert.deepEqual([out.dispatch, out.queued_reason], ["queued", "in_terminal"], JSON.stringify(out));
    assert.equal((await seats.rosterOf("alice")).find((s) => s.seat_id === seatId)!.state, "in_terminal");
    // The sweep does not send into the running turn.
    await dispatch.runErrandSweep("alice");
    assert.equal((await item(out.item_id)).params.queued, "in_terminal");
    assert.equal((await typedInto(cid)).length, 0, "nothing typed while the turn runs");
    // Its turn ends (the connector's next heartbeat says idle; the transcript was written a second ago, by that very turn): the task goes
    // on that heartbeat, not ten minutes later and not at the next sweep.
    await beatRoute(cid, [claude(), terminal(1, "idle")]);
    const it0 = await until("the task leaves the queue", () => item(out.item_id), (r) => r.params.queued === undefined);
    assert.ok(it0.params.session_id, JSON.stringify(it0.params));
    const [opened] = await typedInto(cid);
    assert.equal(opened?.payload?.resume_ref, TERMINAL_REF, JSON.stringify(opened));
    const it = await item(out.item_id);
    // The conversation left the machine before its connector opened it: the start is refused, and the seat is gone. (The prompt behind
    // the start is then answered `unknown_session` too, in the same batch: the task has failed already, and is told so once.)
    await events("alice", cid, String(it.params.session_id), [["session_closed", { reason: "unknown_session" }], ["session_closed", { reason: "unknown_session" }]]);
    const ended = await item(out.item_id);
    assert.equal(ended.last_report_kind, "failed");
    assert.match(String(ended.summary), /不存在/, JSON.stringify(ended));
    const toldD5 = (await notices()).filter((n) => n.remote.item_seq === ended.seq).map((n) => n.text);
    assert.equal(toldD5.length, 1, JSON.stringify(toldD5));
    assert.match(toldD5[0]!, /不存在/);
    assert.equal((await seats.rosterOf("alice")).find((s) => s.seat_id === seatId)!.state, "gone");
  });

  test("D34 a terminal at its prompt gets a task at once, though its transcript was written a moment ago", async () => {
    const alice = await w.user("alice");
    const cid = await machine("alice", "devbox", [claude(), terminal(1, "idle")]);
    const seatId = await terminalSeat(cid);
    const out = await create(await userTurn(alice, "发布"), `seat:${seatId}`);
    assert.equal(out.dispatch, "sent", JSON.stringify(out));
    const [opened] = await typedInto(cid);
    assert.equal(opened?.payload?.resume_ref, TERMINAL_REF, JSON.stringify(opened));
    assert.equal((await item(out.item_id)).params.queued, undefined);
    // The pure reading of what the connector reports: a turn running or waiting, or not said, is busy at any age; at its prompt it is free.
    const { terminalBusy } = seats;
    const live = (activity?: string, updatedAgo = 0) => ({ state: "live", ...(activity ? { activity } : {}), updated_at: Math.floor(Date.now() / 1000) - updatedAgo });
    assert.deepEqual(
      [live("idle", 0), live("idle", 5), live("idle", 3600), live("working", 3600), live("waiting", 3600), live(undefined, 3600), { ...live("idle"), state: "idle" }].map((r) => terminalBusy(r)),
      [false, false, false, true, true, true, false],
    );
  });

  test("D35 nothing is typed into a turn running in a terminal: working, waiting for the user, or its state not reported", async () => {
    const alice = await w.user("alice");
    const cid = await machine("alice", "devbox", [claude(), terminal(1, "working")]);
    const seatId = await terminalSeat(cid);
    for (const activity of ["working", "waiting", undefined]) {
      await beatRoute(cid, [claude(), terminal(1, activity)]);
      const out = await create(await userTurn(alice, `发布 ${activity ?? "?"}`), `seat:${seatId}`, `任务 ${activity ?? "?"}`);
      assert.deepEqual([out.dispatch, out.queued_reason], ["queued", "in_terminal"], `${activity}: ${JSON.stringify(out)}`);
      await dispatch.runErrandSweep("alice");
      await dispatch.drainAfterHeartbeat("alice");
      assert.equal((await item(out.item_id)).params.queued, "in_terminal", String(activity));
      assert.equal((await seats.rosterOf("alice")).find((x) => x.seat_id === seatId)!.state, "in_terminal", String(activity));
      await tools.workStop(await userTurn(alice, "不要了"), { item_id: String(out.item_id), reason: "not needed" });
    }
    assert.equal((await typedInto(cid)).length, 0, "no task went into a turn that was running");
    assert.deepEqual(await prompted(cid), []);
  });

  test("D35b a queued task too long to send fails and is said, and the one behind it goes", async () => {
    const alice = await w.user("alice");
    const cid = await machine("alice", "devbox", [claude(), terminal(1, "working")]);
    const seatId = await terminalSeat(cid);
    const long = await create(await userTurn(alice, "第 1 件"), `seat:${seatId}`, "任务 1", "做第 1 件");
    const next = await create(await userTurn(alice, "第 2 件"), `seat:${seatId}`, "任务 2", "做第 2 件");
    // As one queued by an earlier version, whose opening line was shorter.
    await w.q("UPDATE claw_work_items SET params = params || jsonb_build_object('brief', $2::text) WHERE item_id = $1",
      [long.item_id, "x".repeat(protocol.REMOTE_AGENT_LIMITS.maxPromptBytes - 150)]);
    await beatRoute(cid, [claude(), terminal(1, "idle")]);
    await dispatch.runErrandSweep("alice");
    const failed = await until("the long one fails", () => item(long.item_id), (r) => r.last_report_kind === "failed");
    assert.deepEqual([failed.board_state, failed.params.queued], ["needs_you", undefined]);
    await dispatch.runErrandSweep("alice");
    await until("the next one goes", () => item(next.item_id), (r) => r.params.queued === undefined);
    const went = await prompted(cid);
    assert.equal(went.length, 1);
    assert.match(String(went[0]!.payload.text), /做第 2 件$/);
  });

  /** A task at the head of its seat's queue that can never be sent, and one behind it; the seat's terminal is at its prompt. */
  async function tooLongAtHead(): Promise<{ cid: string; long: Recorded; next: Recorded }> {
    const alice = await w.user("alice");
    const cid = await machine("alice", "devbox", [claude(), terminal(1, "working")]);
    const seatId = await terminalSeat(cid);
    const long = await create(await userTurn(alice, "第 1 件"), `seat:${seatId}`, "任务 1", "做第 1 件");
    const next = await create(await userTurn(alice, "第 2 件"), `seat:${seatId}`, "任务 2", "做第 2 件");
    await w.q("UPDATE claw_work_items SET params = params || jsonb_build_object('brief', $2::text) WHERE item_id = $1",
      [long.item_id, "x".repeat(protocol.REMOTE_AGENT_LIMITS.maxPromptBytes - 150)]);
    await beat("alice", cid, [claude(), terminal(1, "idle")]);
    return { cid, long, next };
  }
  const settled = (): { promise: Promise<void>; done: () => void } => {
    let done = (): void => undefined;
    const promise = new Promise<void>((r) => { done = r; });
    return { promise, done };
  };

  test("D35c a task one drain takes out of the queue while another drain has picked it is not put back", async (t) => {
    const { cid, long, next } = await tooLongAtHead();
    // The first drain has picked the task at the head of the queue. Before it takes the seat's lock, a second one takes that task out of
    // the queue, and has not yet written that it failed when the first goes on.
    const db = w.h.app.db.db;
    const query = db.query;
    const out = settled();
    const report = settled();
    let second: Promise<number> | null = null;
    let left = false;
    t.after(() => { db.query = query; report.done(); });
    db.query = (async (text: string, params?: unknown[]) => {
      if (left && text === "SELECT session_id FROM claw_assistants WHERE user_id = $1") {
        out.done();
        await report.promise;
      }
      const res = await query(text, params);
      if (text.includes("params - 'queued' - 'queued_at' - 'queue_expires_at'")) left = true;
      if (!second && text.includes("ORDER BY params->>'queued_at', seq LIMIT 1")) {
        second = dispatch.drainSeatsOf("alice", []);
        await out.promise;
      }
      return res;
    }) as typeof query;
    await dispatch.drainSeatsOf("alice", []);
    assert.equal((await item(long.item_id)).params.queued, undefined, "not put back into the queue");
    report.done();
    await second;
    db.query = query;
    const failed = await item(long.item_id);
    assert.deepEqual([failed.board_state, failed.last_report_kind, failed.params.queued], ["needs_you", "failed", undefined]);
    await dispatch.drainSeatsOf("alice", []);
    assert.equal((await item(next.item_id)).params.queued, undefined);
    const went = await prompted(cid);
    assert.equal(went.length, 1);
    assert.match(String(went[0]!.payload.text), /做第 2 件$/);
  });

  test("D35d a drain that read a task as queued cannot write it back after another drain failed it", async (t) => {
    const { cid, long } = await tooLongAtHead();
    // As the first drain takes the task out of the queue, a second one looks at the seat. If it could read the task as queued now, it
    // would go on once the task has left the queue and its seat is busy again, and make it wait for the seat.
    const db = w.h.app.db.db;
    const query = db.query;
    const has = settled();
    const go = settled();
    let second: Promise<number> | null = null;
    let reads = 0;
    t.after(() => { db.query = query; go.done(); });
    db.query = (async (text: string, params?: unknown[]) => {
      if (!second && text.includes("params - 'queued' - 'queued_at' - 'queue_expires_at'")) {
        second = dispatch.drainSeatsOf("alice", []);
        await Promise.race([has.promise, second]);
        const res = await query(text, params);
        await beat("alice", cid, [claude(), terminal(1, "working")]);
        go.done();
        return res;
      }
      const res = await query(text, params);
      // Its second read of the task is the one under the seat's lock.
      if (second && text.startsWith("SELECT item_id, seq, generation, board_state, params FROM claw_work_items") && (reads += 1) === 2) {
        has.done();
        await go.promise;
      }
      return res;
    }) as typeof query;
    await dispatch.drainSeatsOf("alice", []);
    await second;
    db.query = query;
    const failed = await item(long.item_id);
    assert.deepEqual([failed.board_state, failed.last_report_kind, failed.params.queued], ["needs_you", "failed", undefined]);
  });

  test("D36 a terminal's queue goes one task at a time, in order, each on the report that frees the seat, and holds at three", async () => {
    const alice = await w.user("alice");
    const cid = await machine("alice", "devbox", [claude(), terminal(1, "working")]);
    const seatId = await terminalSeat(cid);
    const made: Recorded[] = [];
    for (let i = 1; i <= 3; i += 1) made.push(await create(await userTurn(alice, `第 ${i} 件`), `seat:${seatId}`, `任务 ${i}`, `做第 ${i} 件`));
    assert.deepEqual(made.map((m) => [m.dispatch, m.queued_reason, m.position]), [["queued", "in_terminal", 1], ["queued", "in_terminal", 2], ["queued", "in_terminal", 3]]);
    const full = await refusal(create(await userTurn(alice, "第 4 件"), `seat:${seatId}`, "任务 4", "做第 4 件"));
    assert.equal(full.code, "seat_queue_full");
    const texts: string[] = [];
    // A pass that looked while the task before it ran says that the seat is busy, one that looked at the terminal says that: it waits either way.
    const waits = async (later: Recorded, why: string) => assert.match(String((await item(later.item_id)).params.queued), /^(in_terminal|seat_busy)$/, `${why} #${later.seq}`);
    for (const [i, m] of made.entries()) {
      // The terminal's turn ends: the one at the head goes, the others stay where they are.
      await beatRoute(cid, [claude(), terminal(1, "idle")]);
      const sent = await until(`task ${i + 1} goes`, () => item(m.item_id), (r) => r.params.queued === undefined);
      for (const later of made.slice(i + 1)) await waits(later, "behind");
      const went = await prompted(cid);
      assert.equal(went.length, 1, "one went, not two");
      texts.push(String(went[0]!.payload.text));
      // The terminal runs it; its end reaches Claw before the terminal says it is at its prompt: the next one still waits for that.
      await beatRoute(cid, [claude(), terminal(1, "working")]);
      await collect(cid);
      await events("alice", cid, String(sent.params.session_id), [chunk(`第 ${i + 1} 件好了`), ["turn_end", { stopReason: "end_turn", cmd_seq: Number(sent.params.open_cmd_seqs[0]) }]]);
      assert.equal((await item(m.item_id)).board_state, "done");
      for (const later of made.slice(i + 1)) await waits(later, "still behind");
    }
    assert.equal(texts.length, 3);
    texts.forEach((t, i) => assert.ok(t.endsWith(`做第 ${i + 1} 件`), `in order: ${t}`));
  });

  test("D37 a conversation that runs nowhere is taken over at once, though its terminal has just exited and its transcript was written a second ago", async () => {
    const alice = await w.user("alice");
    const ref = "5eb00000-0000-4000-8000-000000000037";
    const conversations: Recorded = {
      agent_id: "claude-sessions", kind: "attach", name: "Claude Code (existing sessions)",
      capabilities: { roots: ["/home/u"], answer_only: true, ask_mode: "default", read_only_modes: ["plan"], unattended: false, takeover: true, watch_live: true,
        resumable: [{ ref, title: "rel", cwd: "/home/u/rel", updated_at: Math.floor(Date.now() / 1000) - 1, state: "idle" }] },
    };
    const cid = await machine("alice", "devbox", [claude(), conversations]);
    await seats.syncSeats("alice");
    const seatId = String((await w.q("SELECT seat_id FROM claw_devenv_seats WHERE conversation_ref = $1", [ref]))[0].seat_id);
    await w.q("UPDATE claw_devenv_seats SET alias = '发布台', role = '负责发布', role_state = 'confirmed', dispatch_mode = 'auto' WHERE seat_id = $1", [seatId]);
    const out = await create(await userTurn(alice, "发布"), `seat:${seatId}`);
    assert.equal(out.dispatch, "sent", JSON.stringify(out));
    // Claw sends the takeover now; the connector waits for the transcript's own quiet (`recentWriteMs`) before it starts the agent.
    const [opened] = await w.q("SELECT payload FROM claw_remote_commands WHERE connector_id = $1 AND type = 'session.new'", [cid]);
    assert.equal(opened?.payload?.resume_ref, ref, JSON.stringify(opened));
  });

  test("D38 a drain that finds the seat's lock held by another call looks again soon: the heartbeat that frees the seat is not lost", async () => {
    const alice = await w.user("alice");
    const cid = await machine("alice", "devbox", [claude(), terminal(30, "working")]);
    const seatId = await terminalSeat(cid);
    const out = await create(await userTurn(alice, "发布"), `seat:${seatId}`);
    assert.equal(out.dispatch, "queued", JSON.stringify(out));
    // Another replica holds the seat's lock (it read the terminal as busy, and is about to put its own read back); this one's heartbeat
    // says idle and its drain is shut out.
    const { db } = await import("../src/infra/db.js");
    const holder = await db.pool.connect();
    try {
      await holder.query("SELECT pg_advisory_lock(hashtext($1))", [`claw-seat-dispatch:${seatId}`]);
      await beatRoute(cid, [claude(), terminal(30, "idle")]);
      await dispatch.drainAfterHeartbeat("alice");
      assert.equal((await item(out.item_id)).params.queued, "in_terminal", "shut out: nothing sent");
    } finally {
      await holder.query("SELECT pg_advisory_unlock(hashtext($1))", [`claw-seat-dispatch:${seatId}`]).catch(() => undefined);
      holder.release();
    }
    // No heartbeat and no sweep after this: the look the shut-out drain asked for sends it.
    await until("the task goes", () => item(out.item_id), (r) => r.params.queued === undefined);
  });

  /** What a connector sends for the conversation a person's terminal turn is on: the turn's own lines, and no end of it. */
  const personsTurn = (said: string): Array<[string, Recorded]> => [
    ["user_message_chunk", { update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: said } } }],
    ["tool_call", { update: { sessionUpdate: "tool_call", toolCallId: "t-person", title: "Run sleep 60", status: "pending" } }],
    ["tool_call_update", { update: { sessionUpdate: "tool_call_update", toolCallId: "t-person", status: "completed" } }],
    chunk("the person's turn is answered"),
  ];

  /**
   * A seat of the terminal's conversation whose first task has been typed into the terminal and has ended: the connector opened a session
   * of Claw's for it that shows the conversation (typed into, not read-only), and it is the seat's from then on.
   */
  async function seatHoldingTerminal(alice: { routerSid: string; userId: string }): Promise<{ cid: string; seatId: string; sid: string }> {
    const cid = await machine("alice", "devbox", [claude(), terminal(1, "idle")]);
    const seatId = await terminalSeat(cid);
    const first = await create(await userTurn(alice, "发布 1"), `seat:${seatId}`, "任务 1", "做第 1 件");
    assert.equal(first.dispatch, "sent", JSON.stringify(first));
    const started = await item(first.item_id);
    const sid = String(started.params.session_id);
    await events("alice", cid, sid, [
      ["session_started", { acp_session_id: TERMINAL_REF, agent_id: "claude-sessions", kind: "attach", cwd: "/home/u/rel", attached: true, live_terminal: true, input: "terminal", modes: [], currentMode: null }],
      chunk("第 1 件好了"), ["turn_end", { stopReason: "end_turn", cmd_seq: Number(started.params.open_cmd_seqs[0]) }],
    ]);
    await collect(cid);
    assert.equal((await item(first.item_id)).board_state, "done");
    assert.equal((await w.q("SELECT current_session_id::text AS sid FROM claw_devenv_seats WHERE seat_id = $1", [seatId]))[0].sid, sid);
    assert.equal((await seats.rosterOf("alice")).find((s) => s.seat_id === seatId)!.state, "idle", "its own task ended: the seat is free");
    return { cid, seatId, sid };
  }

  test("D39 a seat whose session already holds its terminal's conversation: the turn a person runs there ends on the terminal's report, and the waiting task goes then", async () => {
    const alice = await w.user("alice");
    const { cid, seatId, sid } = await seatHoldingTerminal(alice);
    // A person starts a turn in that terminal: the connector reports it working, and shows the turn in the session as it happens.
    await beatRoute(cid, [claude(), terminal(1, "working")]);
    await events("alice", cid, sid, personsTurn("跑一下 sleep 60").slice(0, 2));
    const second = await create(await userTurn(alice, "发布 2"), `seat:${seatId}`, "任务 2", "做第 2 件");
    assert.equal(second.dispatch, "queued", JSON.stringify(second));
    assert.deepEqual(await prompted(cid), [], "nothing typed into the person's turn");
    // Their turn ends. The terminal says idle at once; nothing ends the turn in the session (a person's turn is no prompt of Claw's):
    // the task goes on that heartbeat, into the session the seat holds.
    await events("alice", cid, sid, personsTurn("跑一下 sleep 60").slice(2));
    await beatRoute(cid, [claude(), terminal(1, "idle")]);
    const sent = await until("the second task leaves the queue", () => item(second.item_id), (r) => r.params.queued === undefined);
    const went = await prompted(cid);
    assert.equal(went.length, 1, JSON.stringify(sent.params));
    assert.equal(went[0]!.session_id, sid, "into the session that holds the conversation, not a new one");
    assert.ok(String(went[0]!.payload.text).endsWith("做第 2 件"), String(went[0]!.payload.text));
    assert.equal((await typedInto(cid)).length, 0, "no second session was opened for the conversation (the first start was collected)");
  });

  test("D40 while a person's turn runs in the terminal of a seat that holds its session, the seat is in_terminal and nothing is typed, as the report says: working, waiting, or not said", async () => {
    const alice = await w.user("alice");
    const { cid, seatId, sid } = await seatHoldingTerminal(alice);
    await events("alice", cid, sid, personsTurn("跑一下 sleep 60"));
    for (const activity of ["working", "waiting", undefined]) {
      await beatRoute(cid, [claude(), terminal(1, activity)]);
      const out = await create(await userTurn(alice, `发布 ${activity ?? "?"}`), `seat:${seatId}`, `任务 ${activity ?? "?"}`);
      assert.deepEqual([out.dispatch, out.queued_reason], ["queued", "in_terminal"], `${activity}: ${JSON.stringify(out)}`);
      await dispatch.runErrandSweep("alice");
      await dispatch.drainAfterHeartbeat("alice");
      assert.equal((await item(out.item_id)).params.queued, "in_terminal", String(activity));
      assert.equal((await seats.rosterOf("alice")).find((x) => x.seat_id === seatId)!.state, "in_terminal", String(activity));
      await tools.workStop(await userTurn(alice, "不要了"), { item_id: String(out.item_id), reason: "not needed" });
    }
    assert.deepEqual(await prompted(cid), [], "no task went into a turn that was running");
  });

  test("D41 a task sent into the session that holds the terminal's conversation is the seat's work until its own end, whatever the terminal reports; its end frees the seat for the next", async () => {
    const alice = await w.user("alice");
    const { cid, seatId, sid } = await seatHoldingTerminal(alice);
    // A person's turn came and went, as D39 has it; the terminal is at its prompt.
    await events("alice", cid, sid, personsTurn("跑一下 sleep 60"));
    const second = await create(await userTurn(alice, "发布 2"), `seat:${seatId}`, "任务 2", "做第 2 件");
    assert.equal(second.dispatch, "sent", JSON.stringify(second));
    const [typed] = await prompted(cid);
    assert.equal(typed?.session_id, sid, "into the session that holds the conversation");
    // Its prompt is not collected yet, then collected with no end: the seat is busy by Claw's own task, though the terminal still says idle.
    const third = await create(await userTurn(alice, "发布 3"), `seat:${seatId}`, "任务 3", "做第 3 件");
    assert.deepEqual([third.dispatch, third.queued_reason], ["queued", "seat_busy"], JSON.stringify(third));
    await collect(cid);
    await beatRoute(cid, [claude(), terminal(1, "idle")]);
    await dispatch.runErrandSweep("alice");
    assert.equal((await item(third.item_id)).params.queued, "seat_busy", "the second task has not ended");
    assert.equal((await seats.rosterOf("alice")).find((x) => x.seat_id === seatId)!.state, "working");
    // Its end, as the connector reports the turn it typed: the seat is free at once, and the third task goes into the same session.
    const running = await item(second.item_id);
    await events("alice", cid, sid, [chunk("第 2 件好了"), ["turn_end", { stopReason: "end_turn", cmd_seq: Number(running.params.open_cmd_seqs[0]) }]]);
    const sent = await until("the third task leaves the queue", () => item(third.item_id), (r) => r.params.queued === undefined);
    const went = await prompted(cid);
    assert.equal(went.length, 1, JSON.stringify(sent.params));
    assert.equal(went[0]!.session_id, sid);
  });

  test("D6 a task waiting for its machine fails after a day, said once, and the router hears of it", async () => {
    const alice = await w.user("alice");
    await w.subscribe("alice");
    const cid = await machine("alice", "laptop");
    const s = await seat(cid, "/home/u/notes", { alias: "notes", role: "笔记", role_state: "confirmed", dispatch_mode: "auto" });
    await w.q("UPDATE claw_remote_connectors SET heartbeat_at = NOW() - interval '2 hours', stream_seen_at = NULL WHERE connector_id = $1", [cid]);
    const out = await create(await userTurn(alice, "让 notes 整理"), `seat:${s.seatId}`, "整理笔记");
    assert.deepEqual([out.dispatch, out.queued_reason], ["queued", "machine_offline"]);
    const exp = Date.parse((await item(out.item_id)).params.queue_expires_at);
    assert.ok(Math.abs(exp - (Date.now() + 24 * 3600_000)) < 60_000);
    await dispatch.runErrandSweep("alice");
    assert.equal((await item(out.item_id)).params.queued, "machine_offline", "still waiting within the day");
    await w.q("UPDATE claw_work_items SET params = params || '{\"queue_expires_at\": \"2020-01-01T00:00:00Z\"}'::jsonb WHERE item_id = $1", [out.item_id]);
    await dispatch.runErrandSweep("alice");
    await dispatch.runErrandSweep("alice");
    const it = await item(out.item_id);
    assert.deepEqual([it.board_state, it.last_report_kind, it.params.queued], ["needs_you", "failed", undefined]);
    const told = (await notices()).filter((n) => n.remote.item_seq === out.seq);
    assert.equal(told.length, 1, JSON.stringify(told));
    assert.equal(told[0]!.remote.kind, "error");
    assert.match(told[0]!.text, /机器 24 小时没上线/);
    assert.ok((await wakes(alice.routerSid)).some((m) => m.includes(`#${out.seq}`)), "the router is woken");
  });

  test("D7 a task's events and the session's own item never mix", async () => {
    const alice = await w.user("alice");
    const cid = await machine("alice", "devbox");
    const s = await seat(cid, "/home/u/rel", { alias: "发布台", role: "负责发布", role_state: "confirmed", dispatch_mode: "auto" });
    const out = await create(await userTurn(alice, "发布"), `seat:${s.seatId}`);
    assert.equal(out.dispatch, "sent");
    const errandSeq = Number((await prompted(cid))[0].cmd_seq);
    await collect(cid);
    // The user types into the attached chat: the session's own item.
    const typed = await http("POST", "alice", `/v1/remote-agents/sessions/${s.sid}/commands`, { type: "prompt", text: "顺便看下日志" });
    assert.equal(typed.status, 202, JSON.stringify(typed.body));
    const chatSeq = Number((await prompted(cid))[0].cmd_seq);
    const own = async () => (await w.q("SELECT * FROM claw_work_items WHERE worker_session_id = $1", [`remote:${s.sid}`]))[0];
    assert.equal((await own()).board_state, "in_progress");
    await events("alice", cid, s.sid, [chunk("released"), ["turn_end", { stopReason: "end_turn", cmd_seq: errandSeq }]]);
    assert.equal((await item(out.item_id)).board_state, "done", "the task ends with its own turn");
    assert.equal((await own()).board_state, "in_progress", "the session's item is untouched");
    await events("alice", cid, s.sid, [["permissionRequest", { actionId: "a1", tool: "tail log", options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }], cmd_seq: chatSeq }]]);
    assert.equal((await own()).board_state, "needs_you");
    assert.equal((await item(out.item_id)).board_state, "done");
    await events("alice", cid, s.sid, [["permission_resolved", { actionId: "a1", by: "phone" }], chunk("log ok"), ["turn_end", { stopReason: "end_turn", cmd_seq: chatSeq }]]);
    assert.equal((await own()).board_state, "done");
    const errand = await item(out.item_id);
    assert.equal(errand.outcome, "answered");
    assert.match(errand.summary, /released/);
  });

  test("D8 a permission request is a needs_you notice naming the item and seat; a parked one is said once more, once", async () => {
    const alice = await w.user("alice");
    await w.subscribe("alice");
    const cid = await machine("alice", "devbox", [claude({ permission_park: true })]);
    const s = await seat(cid, "/home/u/rel", { alias: "发布台", role: "负责发布", role_state: "confirmed", dispatch_mode: "auto" });
    const out = await create(await userTurn(alice, "发布"), `seat:${s.seatId}`);
    const seq = Number((await prompted(cid))[0].cmd_seq);
    await collect(cid);
    const req = ["permissionRequest", { actionId: "act-1", tool: "git push", kind: "execute", options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }], timeout_ms: 600_000, cmd_seq: seq }] as [string, Recorded];
    await events("alice", cid, s.sid, [req]);
    let told = await notices();
    assert.equal(told.length, 1, JSON.stringify(told));
    assert.deepEqual([told[0]!.remote.kind, told[0]!.remote.item_seq, told[0]!.remote.seat], ["needs_you", out.seq, { seat_id: s.seatId, alias: "发布台" }]);
    assert.equal(told[0]!.remote.ask.action_id, "act-1");
    assert.match(told[0]!.text, new RegExp(`^#${out.seq} 发布台 在等你批准：git push`));
    assert.equal((await item(out.item_id)).board_state, "needs_you");
    const until = new Date(Date.now() + 24 * 3600_000).toISOString();
    await events("alice", cid, s.sid, [["permission_parked", { actionId: "act-1", cmd_seq: seq, parked_until: until }]]);
    await events("alice", cid, s.sid, [["permission_parked", { actionId: "act-1", cmd_seq: seq, parked_until: until }]]);
    told = await notices();
    assert.equal(told.length, 2, JSON.stringify(told.map((t) => t.text)));
    assert.deepEqual([told[1]!.remote.kind, told[1]!.remote.ask.parked, told[1]!.remote.ask.expires_at], ["needs_you", true, until]);
    assert.match(told[1]!.text, /还在等你批准/);
    assert.equal((await item(out.item_id)).board_state, "needs_you", "still waiting for the user");
    await events("alice", cid, s.sid, [["permission_resolved", { actionId: "act-1", by: "phone" }]]);
    assert.equal((await item(out.item_id)).board_state, "in_progress");
    // A park that ends unanswered fails it.
    await events("alice", cid, s.sid, [["permissionRequest", { ...req[1], actionId: "act-2" }], ["permission_resolved", { actionId: "act-2", by: "park_expired", cmd_seq: seq }]]);
    const it = await item(out.item_id);
    assert.deepEqual([it.board_state, it.last_report_kind], ["needs_you", "failed"]);
  });

  test("D9 an older connector's approval timeout fails the task, saying how to send it again", async () => {
    const alice = await w.user("alice");
    await w.subscribe("alice");
    const cid = await machine("alice", "devbox");
    const s = await seat(cid, "/home/u/rel", { alias: "发布台", role: "负责发布", role_state: "confirmed", dispatch_mode: "auto" });
    const out = await create(await userTurn(alice, "发布"), `seat:${s.seatId}`);
    assert.equal((await prompted(cid))[0].payload.park_permissions, undefined, "no parking asked of a connector that cannot");
    await collect(cid);
    // (0.3.1 and older: no cmd_seq on a permission request)
    await events("alice", cid, s.sid, [["permissionRequest", { actionId: "x", tool: "rm build", options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }] }],
      ["permission_resolved", { actionId: "x", by: "timeout" }]]);
    const it = await item(out.item_id);
    assert.deepEqual([it.board_state, it.last_report_kind], ["needs_you", "failed"]);
    const err = (await notices()).find((n) => n.remote.kind === "error");
    assert.ok(err, "an error notice");
    assert.match(err!.text, new RegExp(`^#${out.seq} 发布台 没有做完：因审批超时停了。回复“继续”重发`));
    assert.ok((await wakes(alice.routerSid)).some((m) => m.includes(`#${out.seq}`)));
    // The turn then ends on the machine (the agent was refused); "继续": sent again into its seat, the same item.
    await events("alice", cid, s.sid, [["turn_end", { stopReason: "end_turn" }]]);
    assert.deepEqual([(await item(out.item_id)).board_state, (await item(out.item_id)).last_report_kind], ["needs_you", "failed"], "a late end changes nothing");
    const again = await tools.workSend(await userTurn(alice, "继续"), { item_id: String(out.item_id), text: "继续" }) as Recorded;
    assert.equal(again.dispatch, "sent", JSON.stringify(again));
    assert.equal((await item(out.item_id)).board_state, "in_progress");
  });

  test("D10 a task running over an hour is said once an hour, with its latest step", async () => {
    const alice = await w.user("alice");
    await w.subscribe("alice");
    const cid = await machine("alice", "devbox");
    const s = await seat(cid, "/home/u/rel", { alias: "发布台", role: "负责发布", role_state: "confirmed", dispatch_mode: "auto" });
    const out = await create(await userTurn(alice, "发布"), `seat:${s.seatId}`);
    await collect(cid);
    const plan = (done: number): [string, Recorded] => ["plan", { update: { sessionUpdate: "plan", entries: [
      { content: "build", status: done > 0 ? "completed" : "in_progress" }, { content: "tag\u0007 release", status: done > 1 ? "completed" : "pending" }, { content: "publish", status: "pending" },
    ] } }];
    await events("alice", cid, s.sid, [plan(1)]);
    assert.deepEqual((await item(out.item_id)).params.progress.current, "tag release");
    await dispatch.runErrandSweep("alice");
    assert.equal((await notices()).filter((n) => n.remote.kind === "progress").length, 0, "nothing within the first hour");
    await w.q("UPDATE claw_work_items SET params = params || jsonb_build_object('dispatched_at', (NOW() - interval '2 hours 5 minutes')::text) WHERE item_id = $1", [out.item_id]);
    await dispatch.runErrandSweep("alice");
    await dispatch.runErrandSweep("alice");
    let progress = (await notices()).filter((n) => n.remote.kind === "progress");
    assert.equal(progress.length, 1);
    assert.equal(progress[0]!.text, `#${out.seq} 发布台 已进行 2 小时：“tag release”（1/3）`);
    await events("alice", cid, s.sid, [plan(2)]);
    await w.q("UPDATE claw_work_items SET params = params || jsonb_build_object('dispatched_at', (NOW() - interval '3 hours 1 minute')::text) WHERE item_id = $1", [out.item_id]);
    await dispatch.runErrandSweep("alice");
    progress = (await notices()).filter((n) => n.remote.kind === "progress");
    assert.equal(progress.length, 2);
    assert.equal(progress[1]!.text, `#${out.seq} 发布台 已进行 3 小时：“publish”（2/3）`);
    // In the item list, as quoted data.
    const line = prompts.formatManifestLine((await role.routerManifest("alice")).find((m) => m.itemId === out.item_id)!);
    assert.match(line, /step: "publish" \(2\/3\)/);
  });

  test("D11 a task's end wakes the router and says nothing of its own; a failure is an error notice too", async () => {
    const alice = await w.user("alice");
    await w.subscribe("alice");
    const cid = await machine("alice", "devbox");
    const s = await seat(cid, "/home/u/rel", { alias: "发布台", role: "负责发布", role_state: "confirmed", dispatch_mode: "auto" });
    const out = await create(await userTurn(alice, "发布"), `seat:${s.seatId}`);
    const seq = Number((await prompted(cid))[0].cmd_seq);
    await collect(cid);
    await events("alice", cid, s.sid, [chunk("发布完成：1.2.1 已打 tag。"), ["turn_end", { stopReason: "end_turn", cmd_seq: seq }]]);
    await events("alice", cid, s.sid, [["turn_end", { stopReason: "end_turn", cmd_seq: seq }]]);
    const it = await item(out.item_id);
    assert.deepEqual([it.board_state, it.outcome, it.last_report_kind], ["done", "answered", "answer"]);
    assert.equal(it.params.report_due, undefined);
    assert.deepEqual(await notices(), [], "no done notice: the router says it");
    const woke = await wakes(alice.routerSid);
    assert.equal(woke.filter((m) => m.includes(`#${out.seq}`)).length, 1, JSON.stringify(woke));
    assert.match(woke[0]!, /发布完成/);
    // A failed turn: an error notice, and the router is woken too.
    const two = await create(await userTurn(alice, "再发"), `seat:${s.seatId}`, "发布 2");
    const seq2 = Number((await prompted(cid))[0].cmd_seq);
    await collect(cid);
    await events("alice", cid, s.sid, [["turn_end", { stopReason: "error", error: "rate_limit", cmd_seq: seq2 }]]);
    const errs = (await notices()).filter((n) => n.remote.kind === "error");
    assert.equal(errs.length, 1);
    assert.equal(errs[0]!.remote.item_seq, two.seq);
    // Stopped in its terminal: closed as stopped, said by nobody.
    const three = await create(await userTurn(alice, "第三次"), `seat:${s.seatId}`, "发布 3");
    const seq3 = Number((await prompted(cid))[0].cmd_seq);
    await collect(cid);
    await events("alice", cid, s.sid, [["turn_end", { stopReason: "cancelled", cmd_seq: seq3 }]]);
    const t3 = await item(three.item_id);
    assert.deepEqual([t3.board_state, t3.outcome, t3.summary], ["done", "stopped", "在终端里停止"]);
    assert.equal((await notices()).length, 1);
  });

  test("D14 asks across seats: five a minute one by one, then one line; a machine offline over an hour under a task is said once", async () => {
    const alice = await w.user("alice");
    await w.subscribe("alice");
    const cid = await machine("alice", "devbox");
    const made: Array<{ sid: string; seq: number; cmd: number; item: string }> = [];
    for (let i = 0; i < 7; i += 1) {
      const s = await seat(cid, `/home/u/w${i}`, { alias: `w${i}`, role: "工作", role_state: "confirmed", dispatch_mode: "auto" });
      const out = await create(await userTurn(alice, `任务 ${i}`), `seat:${s.seatId}`, `任务 ${i}`);
      assert.equal(out.dispatch, "sent", JSON.stringify(out));
      made.push({ sid: s.sid, seq: Number(out.seq), cmd: Number((await prompted(cid)).at(-1)!.cmd_seq), item: String(out.item_id) });
    }
    await collect(cid);
    for (const [i, m] of made.entries()) {
      await events("alice", cid, m.sid, [["permissionRequest", { actionId: `a${i}`, tool: `step ${i}`, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }], cmd_seq: m.cmd }]]);
    }
    const told = (await notices()).filter((n) => n.remote.kind === "needs_you");
    assert.equal(told.filter((n) => n.remote.ask).length, 5, "five asks one by one");
    const lines = told.filter((n) => !n.remote.ask);
    assert.equal(lines.length, 1, JSON.stringify(told.map((t) => t.text)));
    assert.match(lines[0]!.text, /个交给工位的事项在等你批准/);
    for (const m of made) assert.equal((await item(m.item)).board_state, "needs_you", "every one waits for the user all the same");
    // The machine goes away for over an hour: said once, not every sweep, and no hourly line while it is away.
    await w.q("UPDATE claw_remote_connectors SET heartbeat_at = NOW() - interval '2 hours', stream_seen_at = NULL WHERE connector_id = $1", [cid]);
    await w.q("UPDATE claw_work_items SET params = params || jsonb_build_object('dispatched_at', (NOW() - interval '3 hours')::text) WHERE item_id = $1", [made[0]!.item]);
    await dispatch.runErrandSweep("alice");
    await dispatch.runErrandSweep("alice");
    const away = (await notices()).filter((n) => n.remote.item_seq === made[0]!.seq && n.remote.kind === "progress");
    assert.equal(away.length, 1, JSON.stringify(away.map((a) => a.text)));
    assert.match(away[0]!.text, /离线超过 1 小时/);
  });

  test("D15 what was let through is checked again as a task leaves the queue; a card says whether its press makes the seat direct", async () => {
    const alice = await w.user("alice");
    await w.subscribe("alice");
    const cid = await machine("alice", "devbox");
    const s = await seat(cid, "/home/u/rel", { alias: "发布台", role: "负责发布", role_state: "confirmed", dispatch_mode: "auto" });
    const first = await create(await userTurn(alice, "发布 1"), `seat:${s.seatId}`, "任务 1");
    const seq1 = Number((await prompted(cid))[0].cmd_seq);
    await collect(cid);
    const second = await create(await userTurn(alice, "发布 2"), `seat:${s.seatId}`, "任务 2");
    assert.equal(second.dispatch, "queued");
    // The user asks for a card each time while it waits: it is not sent when the seat frees, and they are told how to send it.
    await seats.seatSet(await userTurn(alice, "发布台每次都确认"), { seat: s.seatId, confirm_each: true });
    await events("alice", cid, s.sid, [["turn_end", { stopReason: "end_turn", cmd_seq: seq1 }]]);
    assert.deepEqual(await prompted(cid), [], "nothing sent");
    const it = await item(second.item_id);
    assert.deepEqual([it.board_state, it.last_report_kind, it.params.queued], ["needs_you", "failed", undefined]);
    assert.match((await notices()).find((n) => n.remote.item_seq === second.seq)!.text, /要先确认/);
    assert.equal((await item(first.item_id)).board_state, "done");
    // A card made while the agent ran unattended says nothing of going direct; pressed once it asks again, it sends but makes nothing direct.
    const cid2 = await machine("alice", "ci-box", [claude({ unattended: true })]);
    const bot = await seat(cid2, "/home/u/bot", { alias: "bot", role: "跑 CI", role_state: "confirmed" });
    const card = await create(await userTurn(alice, "让 bot 跑"), `seat:${bot.seatId}`, "跑 CI");
    await beat("alice", cid2, [claude()]);
    assert.equal((await press(card.confirmation_id)).status, "done");
    assert.equal((await prompted(cid2)).length, 1);
    assert.equal((await w.q("SELECT dispatch_mode FROM claw_devenv_seats WHERE seat_id = $1", [bot.seatId]))[0].dispatch_mode, "card");
  });

  test("D16 two tasks with one title are two tasks; a cancel that ends nothing is no task's end; an instruction right after an end loses neither answer", async () => {
    const alice = await w.user("alice");
    const cid = await machine("alice", "devbox");
    const s = await seat(cid, "/home/u/rel", { alias: "发布台", role: "负责发布", role_state: "confirmed", dispatch_mode: "auto" });
    const a = await create(await userTurn(alice, "修测试 A"), `seat:${s.seatId}`, "修测试", "修 A 的测试");
    const seqA = Number((await prompted(cid))[0].cmd_seq);
    const b = await create(await userTurn(alice, "修测试 B"), `seat:${s.seatId}`, "修测试", "修 B 的测试");
    assert.notEqual(a.item_id, b.item_id);
    assert.equal(b.dispatch, "queued");
    await collect(cid);
    // The end a cancel brings when nothing ran names no prompt (cmd_seq: null): no task's.
    await events("alice", cid, s.sid, [["turn_end", { stopReason: "cancelled", cmd_seq: null }]]);
    assert.deepEqual((await item(a.item_id)).params.open_cmd_seqs, [seqA]);
    assert.equal((await item(a.item_id)).board_state, "in_progress");
    // Its end applied but not yet reported, and one more instruction lands then: the first answer is reported, the item opened again.
    await w.q("UPDATE claw_work_items SET params = params || jsonb_build_object('open_cmd_seqs', '[]'::jsonb, 'report_due', jsonb_build_object('kind', 'answer', 'summary', '第一段回答', 'generation', generation)) WHERE item_id = $1", [a.item_id]);
    const gen = Number((await item(a.item_id)).generation);
    const tools = await import("../src/assistant/devenv-tools.js");
    const sent = await tools.executeSend("alice", {
      connector_id: cid, machine: "devbox", agent_id: "claude", agent_name: null, session_id: s.sid, resume_ref: null, cwd: "/home/u/rel", label: "x",
    }, "再补一个用例", "errand-test-followup", "zh", undefined, { errandItemId: String(a.item_id), queueBehind: true });
    assert.equal(sent.ok, true, JSON.stringify(sent));
    const after = await item(a.item_id);
    assert.deepEqual([after.board_state, Number(after.generation), after.params.report_due], ["in_progress", gen + 1, undefined]);
    assert.ok((await wakes(alice.routerSid)).some((m) => m.includes("第一段回答")), "the first answer reached the router");
    const seqF = Number((await prompted(cid)).at(-1)!.cmd_seq);
    await collect(cid);
    await events("alice", cid, s.sid, [chunk("第二段回答"), ["turn_end", { stopReason: "end_turn", cmd_seq: seqF }]]);
    assert.equal((await item(a.item_id)).board_state, "done");
    assert.ok((await wakes(alice.routerSid)).some((m) => m.includes("第二段回答")), "and the second");
  });

  test("D16b a task tells its agent that the alias is the session it runs in, and says nothing of one the seat does not have", async () => {
    const { errandText } = await import("../src/assistant/remote-items.js");
    assert.match(errandText(7, "run it on docs", "en", "docs"), /^\(A task .*, item #7, to do in this very session: "docs" is its alias\. When you finish, .*\)\n\nrun it on docs$/);
    assert.match(errandText(7, "run it", "en", null), /^\(A task .*, item #7\. When you finish, /);
    assert.match(errandText(7, "跑一下", "zh", null), /^（你的助手 代你交代的任务，事项 #7。完成时/);
    const room = protocol.REMOTE_AGENT_LIMITS.maxPromptBytes - Buffer.byteLength(errandText(2_147_483_647, "", "zh", "\u{20000}".repeat(16)));
    assert.deepEqual([dispatch.errandFits("x".repeat(room), "zh"), dispatch.errandFits("x".repeat(room + 1), "zh")], [true, false], "the longest alias and the highest number still fit");
  });

  test("D17 one more instruction to a running task passes the same gate: a card once the seat asks for one, sent when pressed", async () => {
    const alice = await w.user("alice");
    const cid = await machine("alice", "devbox");
    const s = await seat(cid, "/home/u/rel", { alias: "发布台", role: "负责发布", role_state: "confirmed", dispatch_mode: "auto" });
    const out = await create(await userTurn(alice, "发布"), `seat:${s.seatId}`);
    await collect(cid);
    const direct = await tools.workSend(await userTurn(alice, "顺便更新 changelog"), { item_id: String(out.item_id), text: "顺便更新 changelog" }) as Recorded;
    assert.equal(direct.dispatch, "sent", JSON.stringify(direct));
    assert.match(String((await prompted(cid)).at(-1)!.payload.text), /会话里做：“发布台”是它的别名。.*\n\n顺便更新 changelog$/, "an instruction sent later names the session too");
    assert.equal((await item(out.item_id)).params.open_cmd_seqs.length, 2, "queued behind the turn under way, the task's own");
    await collect(cid);
    await seats.seatSet(await userTurn(alice, "发布台每次都确认"), { seat: s.seatId, confirm_each: true });
    const carded = await tools.workSend(await userTurn(alice, "再打个 tag"), { item_id: String(out.item_id), text: "再打个 tag" }) as Recorded;
    assert.deepEqual([carded.dispatch, carded.why_card], ["card", "confirm_each"]);
    assert.deepEqual(await prompted(cid), [], "nothing sent for the card");
    const pressed = await press(carded.confirmation_id);
    assert.equal(pressed.result?.dispatch, "sent", JSON.stringify(pressed));
    assert.equal((await item(out.item_id)).params.open_cmd_seqs.length, 3);
    // A wake hands nothing more over.
    assert.equal((await refusal(tools.workSend(await w.routerTurn(alice), { item_id: String(out.item_id), text: "x" }))).code, "not_from_user");
  });

  test("D18 an end reported as the next instruction lands, with a router that cannot be woken, is still said to the user", async () => {
    const alice = await w.user("alice");
    const cid = await machine("alice", "devbox");
    const s = await seat(cid, "/home/u/rel", { alias: "发布台", role: "负责发布", role_state: "confirmed", dispatch_mode: "auto" });
    const out = await create(await userTurn(alice, "发布"), `seat:${s.seatId}`);
    await collect(cid);
    await w.q("UPDATE claw_work_items SET params = params || jsonb_build_object('open_cmd_seqs', '[]'::jsonb, 'report_due', jsonb_build_object('kind', 'answer', 'summary', '发布完成', 'generation', generation)) WHERE item_id = $1", [out.item_id]);
    // The router session holds no credentials now (made again after a delete, before the user's next message): its wake is refused.
    await w.q("UPDATE claw_sessions SET config = '{}'::jsonb WHERE session_id = $1", [alice.routerSid]);
    const tools = await import("../src/assistant/devenv-tools.js");
    const sent = await tools.executeSend("alice", {
      connector_id: cid, machine: "devbox", agent_id: "claude", agent_name: null, session_id: s.sid, resume_ref: null, cwd: "/home/u/rel", label: "x",
    }, "再补一个", "errand-test-unwoken", "zh", undefined, { errandItemId: String(out.item_id), queueBehind: true });
    assert.equal(sent.ok, true, JSON.stringify(sent));
    const said = await w.q("SELECT text FROM claw_assistant_says WHERE user_id = 'alice' AND item_id = $1", [out.item_id]);
    assert.ok(said.some((r) => String(r.text).includes("发布完成")), JSON.stringify(said));
    assert.equal((await item(out.item_id)).board_state, "in_progress");
  });

  test("D18 an end reported as the next instruction lands, after the user deleted their assistant session, is still said to the user", async () => {
    const alice = await w.user("alice");
    const cid = await machine("alice", "devbox");
    const s = await seat(cid, "/home/u/rel", { alias: "发布台", role: "负责发布", role_state: "confirmed", dispatch_mode: "auto" });
    const out = await create(await userTurn(alice, "发布"), `seat:${s.seatId}`);
    await collect(cid);
    await w.q("UPDATE claw_work_items SET params = params || jsonb_build_object('open_cmd_seqs', '[]'::jsonb, 'report_due', jsonb_build_object('kind', 'answer', 'summary', '发布完成', 'generation', generation)) WHERE item_id = $1", [out.item_id]);
    // The user deleted the assistant's session: nobody would read it, and no sweep says a seat task's answer later.
    await w.q("UPDATE claw_sessions SET deleted_at = NOW() WHERE session_id = $1", [alice.routerSid]);
    const tools = await import("../src/assistant/devenv-tools.js");
    const sent = await tools.executeSend("alice", {
      connector_id: cid, machine: "devbox", agent_id: "claude", agent_name: null, session_id: s.sid, resume_ref: null, cwd: "/home/u/rel", label: "x",
    }, "再补一个", "errand-test-deleted", "zh", undefined, { errandItemId: String(out.item_id), queueBehind: true });
    assert.equal(sent.ok, true, JSON.stringify(sent));
    const now = (await w.q("SELECT session_id FROM claw_assistants WHERE user_id = 'alice'"))[0]?.session_id;
    assert.ok(now && now !== alice.routerSid, "the assistant has a session again");
    const said = await w.q("SELECT text FROM claw_assistant_says WHERE user_id = 'alice' AND item_id = $1", [out.item_id]);
    const woke = await w.q("SELECT content FROM claw_pending_messages WHERE session_id = $1", [now]);
    assert.ok(said.some((r) => String(r.text).includes("发布完成")) || woke.some((r) => String(r.content).includes("发布完成")),
      JSON.stringify({ said, woke }));
    assert.equal((await item(out.item_id)).board_state, "in_progress");
  });

  test("D18 a failed end reported as the next instruction lands, after the user deleted their assistant session, is still said", async () => {
    const alice = await w.user("alice");
    const cid = await machine("alice", "devbox");
    const s = await seat(cid, "/home/u/rel", { alias: "发布台", role: "负责发布", role_state: "confirmed", dispatch_mode: "auto" });
    const out = await create(await userTurn(alice, "发布"), `seat:${s.seatId}`);
    await collect(cid);
    await w.q("UPDATE claw_work_items SET params = params || jsonb_build_object('open_cmd_seqs', '[]'::jsonb, 'report_due', jsonb_build_object('kind', 'failed', 'summary', '机器拒绝了这条指令', 'generation', generation)) WHERE item_id = $1", [out.item_id]);
    await w.q("UPDATE claw_sessions SET deleted_at = NOW() WHERE session_id = $1", [alice.routerSid]);
    const tools = await import("../src/assistant/devenv-tools.js");
    const sent = await tools.executeSend("alice", {
      connector_id: cid, machine: "devbox", agent_id: "claude", agent_name: null, session_id: s.sid, resume_ref: null, cwd: "/home/u/rel", label: "x",
    }, "再试一次", "errand-test-deleted-failed", "zh", undefined, { errandItemId: String(out.item_id), queueBehind: true });
    assert.equal(sent.ok, true, JSON.stringify(sent));
    const now = (await w.q("SELECT session_id FROM claw_assistants WHERE user_id = 'alice'"))[0]?.session_id;
    assert.ok(now && now !== alice.routerSid, "the assistant has a session again");
    const said = await w.q("SELECT text FROM claw_assistant_says WHERE user_id = 'alice' AND text LIKE '%机器拒绝了这条指令%'");
    assert.equal(said.length, 1, JSON.stringify(said));
  });

  test("D19 the sandbox picked when it cannot start: nothing is written for it, the task is dropped, no task is left in progress", async () => {
    const alice = await w.user("alice");
    const cid = await machine("alice", "devbox");
    const a = await seat(cid, "/home/u/hl-ci", { alias: "hl-ci", role: "Hyperloom CI", role_state: "confirmed" });
    const out = await create(await userTurn(alice, "修一下 CI"), [`seat:${a.seatId}`, "sandbox"], "修 CI 沙箱");
    assert.equal(out.dispatch, "card", JSON.stringify(out));
    // No key of the user's reached Claw: the worker's first message cannot be queued.
    await w.q("UPDATE claw_sessions SET config = config - 'platform_key' - 'llm_api_key' - '_server_managed_credentials' WHERE session_id = $1", [alice.routerSid]);
    const sessionsBefore = (await w.q("SELECT COUNT(*)::int AS n FROM claw_sessions"))[0].n;
    const pressed = await press(out.confirmation_id, "allow", "sandbox");
    assert.deepEqual([pressed.status, pressed.result?.error], ["failed", "no_credentials"], JSON.stringify(pressed));
    const it = await item(out.item_id);
    assert.deepEqual([it.kind, it.board_state, it.outcome], ["remote", "done", "dropped"], "not left as a task in progress");
    assert.equal(it.params.brief, "按发布流程发 1.2.1", "its brief is kept");
    assert.equal((await w.q("SELECT COUNT(*)::int AS n FROM claw_sessions"))[0].n, sessionsBefore, "no worker session was made");
    assert.equal((await w.q("SELECT COUNT(*)::int AS n FROM claw_work_items WHERE board_state <> 'done'"))[0].n, 0, "no item holds a slot");
  });

  /** A task of the seat's that ran and finished with an answer. */
  async function finished(alice: { routerSid: string; userId: string }, cid: string, s: { seatId: string; sid: string }, title: string): Promise<Recorded> {
    const out = await create(await userTurn(alice, title), `seat:${s.seatId}`, title);
    assert.equal(out.dispatch, "sent", JSON.stringify(out));
    const seq = Number((await prompted(cid)).at(-1)!.cmd_seq);
    await collect(cid);
    await events("alice", cid, s.sid, [chunk(`${title} 完成了`), ["turn_end", { stopReason: "end_turn", cmd_seq: seq }]]);
    const it = await item(out.item_id);
    assert.equal(it.board_state, "done", JSON.stringify(it));
    return it;
  }
  const ended = (it: Recorded) => [it.board_state, it.outcome, it.summary, String(it.closed_at), Number(it.generation), it.params.brief];

  test("D20 one more instruction to a finished task on a seat that asks first: nothing changes until the card is pressed; a no or a lapse keeps its result", async () => {
    const alice = await w.user("alice");
    const cid = await machine("alice", "devbox");
    const s = await seat(cid, "/home/u/rel", { alias: "发布台", role: "负责发布", role_state: "confirmed", dispatch_mode: "auto" });
    const done = await finished(alice, cid, s, "发布 1.2.1");
    const was = ended(done);
    await seats.seatSet(await userTurn(alice, "发布台每次都确认"), { seat: s.seatId, confirm_each: true });
    const carded = await tools.workSend(await userTurn(alice, "再打个 tag"), { item_id: String(done.item_id), text: "再打个 tag" }) as Recorded;
    assert.deepEqual([carded.dispatch, carded.why_card], ["card", "confirm_each"], JSON.stringify(carded));
    assert.deepEqual(ended(await item(done.item_id)), was, "the card alone changes nothing");
    // No: the finished task stays as it was, its answer and all.
    const no = await press(carded.confirmation_id, "deny");
    assert.equal(no.status, "denied", JSON.stringify(no));
    assert.deepEqual(ended(await item(done.item_id)), was);
    assert.notEqual((await item(done.item_id)).outcome, "dropped");
    // A card left to lapse, and the sweep after it: still as it was.
    const lapsing = await tools.workSend(await userTurn(alice, "再打个 tag 吧"), { item_id: String(done.item_id), text: "再打个 tag 吧" }) as Recorded;
    await w.q("UPDATE claw_assistant_confirmations SET expires_at = NOW() - INTERVAL '1 second' WHERE confirmation_id = $1", [lapsing.confirmation_id]);
    assert.equal((await press(lapsing.confirmation_id)).status, "expired");
    await dispatch.runErrandSweep("alice");
    assert.deepEqual(ended(await item(done.item_id)), was);
    assert.deepEqual(await prompted(cid), [], "nothing more was sent");
    // Two cards for it: the first pressed opens it again and sends; the second, pressed after, is for a task that changed.
    const one = await tools.workSend(await userTurn(alice, "打 tag v1"), { item_id: String(done.item_id), text: "打 tag v1" }) as Recorded;
    const two = await tools.workSend(await userTurn(alice, "打 tag v2"), { item_id: String(done.item_id), text: "打 tag v2" }) as Recorded;
    const yes = await press(one.confirmation_id);
    assert.deepEqual([yes.status, yes.result?.dispatch], ["done", "sent"], JSON.stringify(yes));
    const open = await item(done.item_id);
    assert.deepEqual([open.board_state, open.outcome, Number(open.generation), open.params.brief, open.params.approved], ["in_progress", null, was[4] as number + 1, "打 tag v1", "card"]);
    const sent = await prompted(cid);
    assert.equal(sent.length, 1);
    assert.match(String(sent[0].payload.text), /打 tag v1$/);
    const stale = await press(two.confirmation_id);
    assert.deepEqual([stale.status, stale.result?.error], ["failed", "item_changed"], JSON.stringify(stale));
    assert.equal((await prompted(cid)).length, 1, "the second card sent nothing");
  });

  test("D21 a finished task opened again whose instruction cannot be sent is put back as it ended", async () => {
    const alice = await w.user("alice");
    const cid = await machine("alice", "devbox");
    const s = await seat(cid, "/home/u/rel", { alias: "发布台", role: "负责发布", role_state: "confirmed", dispatch_mode: "auto" });
    const done = await finished(alice, cid, s, "发布 1.2.1");
    const was = ended(done);
    // The seat busy with one task and three waiting: its queue is full.
    assert.equal((await create(await userTurn(alice, "任务 1"), `seat:${s.seatId}`, "任务 1")).dispatch, "sent");
    for (let i = 2; i <= 4; i += 1) assert.equal((await create(await userTurn(alice, `任务 ${i}`), `seat:${s.seatId}`, `任务 ${i}`)).dispatch, "queued");
    const full = await refusal(tools.workSend(await userTurn(alice, "再打个 tag"), { item_id: String(done.item_id), text: "再打个 tag" }));
    assert.equal(full.code, "seat_queue_full");
    const back = await item(done.item_id);
    assert.deepEqual(ended(back).filter((_, i) => i !== 4), was.filter((_, i) => i !== 4), "its end, answer and brief are back");
    assert.equal(back.params.queued, undefined);
  });

  test("D22 the same words to a task twice in one turn go once, and the second call says they were already sent", async () => {
    const alice = await w.user("alice");
    const cid = await machine("alice", "devbox");
    const s = await seat(cid, "/home/u/rel", { alias: "发布台", role: "负责发布", role_state: "confirmed", dispatch_mode: "auto" });
    const send = (turn: Claims, id: unknown, text: string) => tools.workSend(turn, { item_id: String(id), text }) as Promise<Recorded>;
    // Running: two calls at once, then a third after them, in one turn: one command to the machine.
    const out = await create(await userTurn(alice, "发布"), `seat:${s.seatId}`);
    await collect(cid);
    const turn = await userTurn(alice, "顺便更新 changelog");
    const both = await Promise.all([send(turn, out.item_id, "顺便更新 changelog"), send(turn, out.item_id, "顺便更新  changelog ")]);
    assert.deepEqual(both.map((r) => r.dispatch).sort(), ["already_sent", "sent"], JSON.stringify(both));
    assert.equal((await send(turn, out.item_id, "顺便更新 changelog")).dispatch, "already_sent");
    assert.equal((await prompted(cid)).length, 1, "one command reached the machine");
    assert.equal((await item(out.item_id)).params.open_cmd_seqs.length, 2);
    // Other words in the same turn, and the same words in the next turn, are sent.
    assert.equal((await send(turn, out.item_id, "再跑一次测试")).dispatch, "sent");
    assert.equal((await send(await userTurn(alice, "顺便更新 changelog"), out.item_id, "顺便更新 changelog")).dispatch, "sent");
    assert.equal((await prompted(cid)).length, 3);

    // Finished: opened again once and sent once.
    const cid2 = await machine("alice", "devbox2");
    const s2 = await seat(cid2, "/home/u/docs", { alias: "文档台", role: "负责文档", role_state: "confirmed", dispatch_mode: "auto" });
    const done = await finished(alice, cid2, s2, "整理文档");
    const gen = Number(done.generation);
    const again = await userTurn(alice, "再补一节");
    const reopened = await Promise.all([send(again, done.item_id, "再补一节"), send(again, done.item_id, "再补一节")]);
    assert.deepEqual(reopened.map((r) => r.dispatch).sort(), ["already_sent", "sent"], JSON.stringify(reopened));
    const open = await item(done.item_id);
    assert.deepEqual([open.board_state, Number(open.generation), open.params.open_cmd_seqs.length], ["in_progress", gen + 1, 1]);
    // Once it runs again, the same words later in that turn are not a follow-up either.
    assert.equal((await send(again, done.item_id, "再补一节")).dispatch, "already_sent");
    assert.equal((await prompted(cid2)).length, 1, "the finished task's machine got one command");

    // A seat that asks first: one card, and pressing it sends once.
    await collect(cid);
    await seats.seatSet(await userTurn(alice, "发布台每次都确认"), { seat: s.seatId, confirm_each: true });
    const carded = await userTurn(alice, "再打个 tag");
    const cards = await Promise.all([send(carded, out.item_id, "再打个 tag"), send(carded, out.item_id, "再打个 tag")]);
    assert.deepEqual(cards.map((r) => r.dispatch).sort(), ["already_sent", "card"], JSON.stringify(cards));
    assert.equal((await w.q("SELECT COUNT(*)::int AS n FROM claw_assistant_confirmations WHERE kind = 'seat_dispatch' AND status = 'pending'"))[0].n, 1, "one card");
    const pressed = await press(cards.find((r) => r.dispatch === "card")!.confirmation_id);
    assert.equal(pressed.result?.dispatch, "sent", JSON.stringify(pressed));
    assert.equal((await prompted(cid)).length, 1, "one command for the card");

    // Queued (its seat busy): one place in the queue, and the second call is told it was sent, not that the task has not started.
    const cid3 = await machine("alice", "devbox3");
    const s3 = await seat(cid3, "/home/u/ops", { alias: "运维台", role: "负责运维", role_state: "confirmed", dispatch_mode: "auto" });
    const old = await finished(alice, cid3, s3, "清理日志");
    assert.equal((await create(await userTurn(alice, "扩容"), `seat:${s3.seatId}`, "扩容")).dispatch, "sent");
    const busy = await userTurn(alice, "再清理一次");
    const first = await send(busy, old.item_id, "再清理一次");
    assert.equal(first.dispatch, "queued", JSON.stringify(first));
    assert.equal((await send(busy, old.item_id, "再清理一次")).dispatch, "already_sent");
    assert.equal((await w.q("SELECT COUNT(*)::int AS n FROM claw_work_items WHERE params->>'seat_id' = $1 AND params ? 'queued'", [s3.seatId]))[0].n, 1);
  });

  test("D22 the same words twice at once to a finished task that cannot go: both calls are refused, neither says it was sent", async () => {
    const alice = await w.user("alice");
    const cid = await machine("alice", "devbox");
    const s = await seat(cid, "/home/u/rel", { alias: "发布台", role: "负责发布", role_state: "confirmed", dispatch_mode: "auto" });
    const done = await finished(alice, cid, s, "发布 1.2.1");
    assert.equal((await create(await userTurn(alice, "任务 1"), `seat:${s.seatId}`, "任务 1")).dispatch, "sent");
    for (let i = 2; i <= 4; i += 1) assert.equal((await create(await userTurn(alice, `任务 ${i}`), `seat:${s.seatId}`, `任务 ${i}`)).dispatch, "queued");
    const turn = await userTurn(alice, "再打个 tag");
    const both = await Promise.allSettled([0, 1].map(() => tools.workSend(turn, { item_id: String(done.item_id), text: "再打个 tag" })));
    assert.deepEqual(both.map((r) => r.status === "rejected" ? (r.reason as { code?: string }).code : (r.value as Recorded).dispatch), ["seat_queue_full", "seat_queue_full"]);
  });

  test("D24 two different instructions at once to a finished task: it is opened once, and both reach the machine", async () => {
    const alice = await w.user("alice");
    const cid = await machine("alice", "devbox");
    const s = await seat(cid, "/home/u/docs", { alias: "文档台", role: "负责文档", role_state: "confirmed", dispatch_mode: "auto" });
    const done = await finished(alice, cid, s, "整理文档");
    const gen = Number(done.generation);
    const turn = await userTurn(alice, "补一节安装，再补一节升级");
    const both = await Promise.all(["补一节安装", "补一节升级"].map((text) => tools.workSend(turn, { item_id: String(done.item_id), text }) as Promise<Recorded>));
    assert.deepEqual(both.map((r) => r.dispatch), ["sent", "sent"], JSON.stringify(both));
    const open = await item(done.item_id);
    assert.deepEqual([open.board_state, Number(open.generation), open.params.open_cmd_seqs.length], ["in_progress", gen + 1, 2]);
    const sent = await prompted(cid);
    assert.equal(sent.length, 2, "two commands reached the machine");
    const texts = JSON.stringify(sent);
    for (const text of ["补一节安装", "补一节升级"]) assert.ok(texts.includes(text), `${text} went: ${texts}`);
  });

  test("D23 a follow-up whose command went but whose noting failed: noted then, and the same call again sends nothing more", async () => {
    const alice = await w.user("alice");
    const cid = await machine("alice", "devbox");
    const s = await seat(cid, "/home/u/rel", { alias: "发布台", role: "负责发布", role_state: "confirmed", dispatch_mode: "auto" });
    const out = await create(await userTurn(alice, "发布"), `seat:${s.seatId}`);
    await collect(cid);
    // The task's noting fails once, after the command's own commit.
    await w.q("CREATE SEQUENCE IF NOT EXISTS d23_fail");
    await w.q(`CREATE OR REPLACE FUNCTION d23_fail_once() RETURNS trigger AS $$
      BEGIN IF NEW.source = 'remote' AND NEW.kind = 'progress' AND nextval('d23_fail') = 1 THEN RAISE EXCEPTION 'd23 injected'; END IF; RETURN NEW; END
      $$ LANGUAGE plpgsql`);
    await w.q("CREATE TRIGGER d23_fail BEFORE INSERT ON claw_work_item_events FOR EACH ROW EXECUTE FUNCTION d23_fail_once()");
    try {
      const turn = await userTurn(alice, "顺便更新 changelog");
      await assert.rejects(tools.workSend(turn, { item_id: String(out.item_id), text: "顺便更新 changelog" }), /d23 injected/);
      const sent = await prompted(cid);
      assert.equal(sent.length, 1, "its command went");
      assert.ok((await item(out.item_id)).params.open_cmd_seqs.map(Number).includes(Number(sent[0].cmd_seq)), "and is the task's now");
      assert.equal(((await tools.workSend(turn, { item_id: String(out.item_id), text: "顺便更新 changelog" })) as Recorded).dispatch, "already_sent");
      assert.equal((await prompted(cid)).length, 1, "nothing more was sent");
    } finally {
      await w.q("DROP TRIGGER IF EXISTS d23_fail ON claw_work_item_events");
      await w.q("DROP FUNCTION IF EXISTS d23_fail_once()");
      await w.q("DROP SEQUENCE IF EXISTS d23_fail");
    }
  });

  test("D23 a follow-up the machine collected before its noting could be repaired is still noted, by its prompt event", async () => {
    const alice = await w.user("alice");
    const cid = await machine("alice", "devbox");
    const s = await seat(cid, "/home/u/rel", { alias: "发布台", role: "负责发布", role_state: "confirmed", dispatch_mode: "auto" });
    const out = await create(await userTurn(alice, "发布"), `seat:${s.seatId}`);
    await collect(cid);
    // The noting fails twice: once as it is sent, once more as the failed call repairs it.
    await w.q("CREATE SEQUENCE IF NOT EXISTS d23b_fail");
    await w.q(`CREATE OR REPLACE FUNCTION d23b_fail_twice() RETURNS trigger AS $$
      BEGIN IF NEW.source = 'remote' AND NEW.kind = 'progress' AND nextval('d23b_fail') <= 2 THEN RAISE EXCEPTION 'd23b injected'; END IF; RETURN NEW; END
      $$ LANGUAGE plpgsql`);
    await w.q("CREATE TRIGGER d23b_fail BEFORE INSERT ON claw_work_item_events FOR EACH ROW EXECUTE FUNCTION d23b_fail_twice()");
    let seq = 0;
    try {
      const turn = await userTurn(alice, "顺便更新 changelog");
      await assert.rejects(tools.workSend(turn, { item_id: String(out.item_id), text: "顺便更新 changelog" }), /d23b injected/);
      const sent = await prompted(cid);
      assert.equal(sent.length, 1, "its command went");
      seq = Number(sent[0].cmd_seq);
      assert.ok(!(await item(out.item_id)).params.open_cmd_seqs.map(Number).includes(seq), "and is not noted yet");
    } finally {
      await w.q("DROP TRIGGER IF EXISTS d23b_fail ON claw_work_item_events");
      await w.q("DROP FUNCTION IF EXISTS d23b_fail_twice()");
      await w.q("DROP SEQUENCE IF EXISTS d23b_fail");
    }
    // The machine collects it (the queue forgets it); the repair still finds its number.
    await collect(cid);
    assert.equal((await prompted(cid)).length, 0);
    const cmdId = String((await w.q(
      "SELECT detail->>'cmd_id' AS id FROM claw_remote_audit WHERE action = 'command.issued' AND detail->>'type' = 'prompt' ORDER BY id DESC LIMIT 1",
    ))[0].id).replace(/^k:/, "");
    await dispatch.noteIssuedPrompt("alice", String(out.item_id), cmdId);
    assert.ok((await item(out.item_id)).params.open_cmd_seqs.map(Number).includes(seq), "noted after the machine collected it");
  });

  /**
   * The server's own account of one advisory lock taken as `pg_advisory_lock(hashtext(key))`: who holds it and how many wait on it.
   * `pg_locks` is server-wide, and every test file of a shard runs at once on one server, each in a database of its own
   * (`support/pg-cluster.ts`): a count of "advisory locks" or "holders other than mine" also counts the leader and sweep locks of the
   * files running beside this one. The lock is named by its key, in this database: nothing outside it is counted.
   */
  async function advisoryLock(key: string): Promise<{ holders: number[]; waiting: number }> {
    const rows = await w.q(
      `SELECT pid, granted FROM pg_locks
        WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND ((classid::bigint << 32) | objid::bigint) = hashtext($1)::bigint`, [key]);
    return { holders: rows.filter((r: Recorded) => r.granted).map((r: Recorded) => Number(r.pid)), waiting: rows.filter((r: Recorded) => !r.granted).length };
  }
  /** Until `n` calls wait for the lock named by `key`. */
  async function waitForWaiters(key: string, n: number): Promise<void> {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const { waiting } = await advisoryLock(key);
      if (waiting >= n) return;
      assert.ok(Date.now() < deadline, `only ${waiting} of ${n} calls reached the lock ${key}`);
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  test("D25 calls to one task waiting for each other hold no main-pool connection while they wait", async () => {
    const { db } = await import("../src/infra/db.js");
    const alice = await w.user("alice");
    const cid = await machine("alice", "devbox");
    const s = await seat(cid, "/home/u/rel", { alias: "发布台", role: "负责发布", role_state: "confirmed", dispatch_mode: "auto" });
    const out = await create(await userTurn(alice, "发布"), `seat:${s.seatId}`);
    await collect(cid);
    const turn = await userTurn(alice, "顺便更新 changelog");
    // Someone holds the task's lock: every call waits for it.
    const holder = await db.lockPool.connect();
    const key = `claw-seat-work-send:${String(out.item_id)}`;
    await holder.query("SELECT pg_advisory_lock(hashtext($1))", [key]);
    const n = 6;
    let calls: Array<Promise<Recorded>> = [];
    try {
      calls = Array.from({ length: n }, () => tools.workSend(turn, { item_id: String(out.item_id), text: "顺便更新 changelog" }) as Promise<Recorded>);
      for (const c of calls) c.catch(() => undefined);
      await waitForWaiters(key, n);
      assert.equal(db.pool.totalCount - db.pool.idleCount, 0, "no main-pool connection is held by a call waiting for the lock");
    } finally {
      await holder.query("SELECT pg_advisory_unlock(hashtext($1))", [key]);
      holder.release();
    }
    const done = await Promise.all(calls);
    assert.deepEqual(done.map((r) => r.dispatch).sort(), [...Array(n - 1).fill("already_sent"), "sent"].sort(), JSON.stringify(done));
    assert.equal((await prompted(cid)).length, 1, "one command reached the machine");
  });

  test("D25 a finished task opened again by another call after this one read it: refused, nothing sent, and the words go when said again", async () => {
    const alice = await w.user("alice");
    const cid = await machine("alice", "devbox");
    const s = await seat(cid, "/home/u/docs", { alias: "文档台", role: "负责文档", role_state: "confirmed", dispatch_mode: "auto" });
    const done = await finished(alice, cid, s, "整理文档");
    // Between this call's read and its reopening, the task moves to a new generation (as another call reopening it would).
    await w.q("CREATE SEQUENCE IF NOT EXISTS d25_gen");
    await w.q(`CREATE OR REPLACE FUNCTION d25_bump_once() RETURNS trigger AS $$
      BEGIN IF NEW.params ? 'turn_sends' AND NOT (OLD.params ? 'turn_sends') AND nextval('d25_gen') = 1 THEN NEW.generation := OLD.generation + 1; END IF;
      RETURN NEW; END $$ LANGUAGE plpgsql`);
    await w.q("CREATE TRIGGER d25_gen BEFORE UPDATE ON claw_work_items FOR EACH ROW EXECUTE FUNCTION d25_bump_once()");
    const turn = await userTurn(alice, "补一节安装");
    try {
      assert.equal((await refusal(tools.workSend(turn, { item_id: String(done.item_id), text: "补一节安装" }))).code, "item_changed");
    } finally {
      await w.q("DROP TRIGGER IF EXISTS d25_gen ON claw_work_items");
      await w.q("DROP FUNCTION IF EXISTS d25_bump_once()");
      await w.q("DROP SEQUENCE IF EXISTS d25_gen");
    }
    assert.equal((await prompted(cid)).length, 0, "nothing was sent");
    assert.equal((await item(done.item_id)).board_state, "done", "and it was not opened again");
    assert.equal(((await tools.workSend(turn, { item_id: String(done.item_id), text: "补一节安装" })) as Recorded).dispatch, "sent");
  });

  test("D25 a call whose lock connection drops between reopening a finished task and sending it: a second call does not open it over the first", async () => {
    const { db } = await import("../src/infra/db.js");
    const alice = await w.user("alice");
    const cid = await machine("alice", "devbox");
    const s = await seat(cid, "/home/u/docs", { alias: "文档台", role: "负责文档", role_state: "confirmed", dispatch_mode: "auto" });
    const done = await finished(alice, cid, s, "整理文档");
    const gen = Number(done.generation);
    const turn = await userTurn(alice, "补一节安装，再补一节升级");
    const sendKey = `claw-seat-work-send:${String(done.item_id)}`;
    // The seat's lock is held: the first call opens the task again and then waits to send it.
    const holder = await db.pool.connect();
    const seatKey = `claw-seat-dispatch:${s.seatId}`;
    await holder.query("SELECT pg_advisory_lock(hashtext($1))", [seatKey]);
    let a: Promise<Recorded> | undefined;
    let b: Promise<{ code: string }> | undefined;
    try {
      a = tools.workSend(turn, { item_id: String(done.item_id), text: "补一节安装" }) as Promise<Recorded>;
      a.catch(() => undefined);
      await waitForWaiters(seatKey, 1);
      const open = await item(done.item_id);
      assert.deepEqual([open.board_state, Number(open.generation)], ["in_progress", gen + 1], "the first call opened it again");
      b = refusal(tools.workSend(turn, { item_id: String(done.item_id), text: "补一节升级" }));
      b.catch(() => undefined);
      await waitForWaiters(sendKey, 1);
      // The first call's lock connection drops: the server lets the second call in.
      const { holders } = await advisoryLock(sendKey);
      assert.equal(holders.length, 1, `the task's lock is held by the first call alone: ${JSON.stringify(holders)}`);
      await w.q("SELECT pg_terminate_backend($1)", [holders[0]]);
      assert.equal((await b).code, "item_changed", "the second call is refused rather than opening it over the first");
    } finally {
      await holder.query("SELECT pg_advisory_unlock(hashtext($1))", [seatKey]);
      holder.release();
    }
    assert.equal((await a).dispatch, "sent");
    const sent = await prompted(cid);
    assert.equal(sent.length, 1, JSON.stringify(sent));
    assert.ok(JSON.stringify(sent).includes("补一节安装"), "the first call's instruction is the one that went");
    const after = await item(done.item_id);
    assert.deepEqual([Number(after.generation), after.params.brief], [gen + 1, "补一节安装"]);
  });

  test("D25 a task another call sent after this one read it (same generation, now running): not opened over it", async () => {
    const alice = await w.user("alice");
    const cid = await machine("alice", "devbox");
    const s = await seat(cid, "/home/u/docs", { alias: "文档台", role: "负责文档", role_state: "confirmed", dispatch_mode: "auto" });
    const done = await finished(alice, cid, s, "整理文档");
    // Between this call's read and its reopening, the task starts running (as the first call's send, recorded meanwhile, would leave it).
    await w.q("CREATE SEQUENCE IF NOT EXISTS d25_run");
    await w.q(`CREATE OR REPLACE FUNCTION d25_run_once() RETURNS trigger AS $$
      BEGIN IF NEW.params ? 'turn_sends' AND NOT (OLD.params ? 'turn_sends') AND nextval('d25_run') = 1 THEN
        NEW.board_state := 'in_progress'; NEW.params := NEW.params || '{"open_cmd_seqs": [999]}'::jsonb; END IF;
      RETURN NEW; END $$ LANGUAGE plpgsql`);
    await w.q("CREATE TRIGGER d25_run BEFORE UPDATE ON claw_work_items FOR EACH ROW EXECUTE FUNCTION d25_run_once()");
    try {
      const turn = await userTurn(alice, "补一节安装");
      assert.equal((await refusal(tools.workSend(turn, { item_id: String(done.item_id), text: "补一节安装" }))).code, "item_changed");
    } finally {
      await w.q("DROP TRIGGER IF EXISTS d25_run ON claw_work_items");
      await w.q("DROP FUNCTION IF EXISTS d25_run_once()");
      await w.q("DROP SEQUENCE IF EXISTS d25_run");
    }
    assert.equal((await prompted(cid)).length, 0, "nothing was sent");
    const after = await item(done.item_id);
    assert.deepEqual([Number(after.generation), after.params.open_cmd_seqs], [Number(done.generation), [999]], "its command is still the task's");
  });

  test("D25 a task left opened again and unsent by a call that ended is opened again once that is stale", async () => {
    const alice = await w.user("alice");
    const cid = await machine("alice", "devbox");
    const s = await seat(cid, "/home/u/docs", { alias: "文档台", role: "负责文档", role_state: "confirmed", dispatch_mode: "auto" });
    const done = await finished(alice, cid, s, "整理文档");
    // As a reopening whose process went away before sending would leave it, three minutes ago.
    await w.q(`UPDATE claw_work_items SET board_state = 'in_progress', outcome = NULL, closed_at = NULL, generation = generation + 1,
                 params = (params - 'dispatched_at') || jsonb_build_object('open_cmd_seqs', '[]'::jsonb, 'reopened_at', NOW() - interval '3 minutes')
               WHERE item_id = $1`, [String(done.item_id)]);
    const out = (await tools.workSend(await userTurn(alice, "补一节安装"), { item_id: String(done.item_id), text: "补一节安装" })) as Recorded;
    assert.equal(out.dispatch, "sent", JSON.stringify(out));
    assert.equal((await prompted(cid)).length, 1);
  });

  test("D26 a turn the agent takes by itself after a task: busy while it runs, its end frees the seat and is said as a late word of that task", async () => {
    const alice = await w.user("alice");
    await w.subscribe("alice");
    const cid = await machine("alice", "devbox");
    const s = await seat(cid, "/home/u/rel", { alias: "发布台", role: "负责发布", role_state: "confirmed", dispatch_mode: "auto" });
    const long = await create(await userTurn(alice, "跑 sleep 60"), `seat:${s.seatId}`, "跑 sleep 60");
    assert.equal(long.dispatch, "sent");
    const seq = Number((await prompted(cid))[0].cmd_seq);
    await collect(cid);
    await events("alice", cid, s.sid, [chunk("已放到后台运行，完成后会告诉你。"), ["turn_end", { stopReason: "end_turn", cmd_id: "x", cmd_seq: seq }]]);
    assert.equal((await item(long.item_id)).board_state, "done");
    // The command finishes and the agent answers it, on its own.
    await events("alice", cid, s.sid, [
      ["tool_call_update", { update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" } }], chunk("long-0357A978"),
    ]);
    assert.equal((await seats.rosterOf("alice"))[0]!.state, "working");
    const second = await create(await userTurn(alice, "再跑 echo"), `seat:${s.seatId}`, "跑 echo");
    assert.deepEqual([second.dispatch, second.queued_reason], ["queued", "seat_busy"]);
    // Its end (connector 0.3.3 on): the seat is free and the queued task goes; the answer is the long task's, said once.
    const end: [string, Recorded] = ["turn_end", { stopReason: "end_turn", cmd_id: null, cmd_seq: null, agent_initiated: true, ended_by: "result" }];
    await events("alice", cid, s.sid, [["usage_update", { update: { sessionUpdate: "usage_update", used: 1, size: 2, cost: { amount: 0.01, currency: "USD" } } }], end]);
    const sent = await item(second.item_id);
    assert.equal(sent.params.queued, undefined, JSON.stringify(sent.params));
    assert.equal(sent.params.session_id, s.sid);
    const late = (await notices()).filter((n) => n.remote.item_seq === long.seq);
    assert.equal(late.length, 1, JSON.stringify(await notices()));
    assert.equal(late[0]!.remote.kind, "done");
    assert.match(late[0]!.text, /long-0357A978/);
    assert.doesNotMatch(late[0]!.text, /已放到后台/, "only what it said in that turn");
    const it = await item(long.item_id);
    assert.deepEqual([it.board_state, it.outcome, it.summary], ["done", "answered", "long-0357A978"]);
    assert.equal(it.params.agent_turn_seen_in[s.sid] > 0, true);
    // The next task's prompt is out; another own turn of the agent's now (its prompt took it over) is still the long task's word.
    await collect(cid);
    await events("alice", cid, s.sid, [chunk("又补一句"), ["turn_end", { stopReason: "end_turn", cmd_id: null, cmd_seq: null, agent_initiated: true }]]);
    assert.equal((await notices()).filter((n) => n.remote.item_seq === long.seq).length, 2);
    assert.equal((await notices()).filter((n) => n.remote.item_seq === second.seq).length, 0);
    const two = await item(second.item_id);
    assert.deepEqual([two.board_state, two.params.open_cmd_seqs.length], ["in_progress", 1], "the next task's turn is not ended by it");
    // Posted again (a retry): nothing said twice.
    await events("alice", cid, s.sid, [chunk("ok")]);
    assert.equal((await notices()).filter((n) => n.remote.item_seq === long.seq).length, 2);
    // A prompt typed into a chat attached to the session (no task's): the agent's own turn after it is nobody's task, and not said here.
    const said = (await notices()).length;
    const summary = (await item(long.item_id)).summary;
    await w.q(`INSERT INTO claw_remote_events (session_id, seq, type, occurred_at, data) VALUES ($1, $2, 'user_prompt', NOW(), $3::jsonb)`,
      [s.sid, store.userPromptSeq(900), JSON.stringify({ text: "跑个后台", cmd_id: "k:chat-1", cmd_seq: 900, client: "web", by: "claw" })]);
    await events("alice", cid, s.sid, [chunk("后台跑着"), ["turn_end", { stopReason: "end_turn", cmd_id: "k:chat-1", cmd_seq: 900 }],
      chunk("chat-bg-done"), ["turn_end", { stopReason: "end_turn", cmd_id: null, cmd_seq: null, agent_initiated: true }]]);
    assert.equal((await notices()).length, said, JSON.stringify((await notices()).slice(said)));
    assert.equal((await item(long.item_id)).summary, summary);
  });

  test("D26 an older connector never ends the agent's own turn: once it has been quiet, the seat is free and the sweep sends what waits", async () => {
    const alice = await w.user("alice");
    const cid = await machine("alice", "devbox");
    const s = await seat(cid, "/home/u/rel", { alias: "发布台", role: "负责发布", role_state: "confirmed", dispatch_mode: "auto" });
    const long = await create(await userTurn(alice, "跑 sleep 60"), `seat:${s.seatId}`, "跑 sleep 60");
    const seq = Number((await prompted(cid))[0].cmd_seq);
    await collect(cid);
    await events("alice", cid, s.sid, [chunk("已放到后台"), ["turn_end", { stopReason: "end_turn", cmd_id: "x", cmd_seq: seq }], chunk("long-0357A978")]);
    const second = await create(await userTurn(alice, "再跑 echo"), `seat:${s.seatId}`, "跑 echo");
    assert.equal(second.dispatch, "queued");
    await dispatch.runErrandSweep("alice");
    assert.equal((await item(second.item_id)).params.queued, "seat_busy", "still fresh: still busy");
    const { AGENT_TURN_QUIET_MS } = await import("../src/assistant/devenv-tools.js");
    await w.q("UPDATE claw_remote_events SET occurred_at = NOW() - make_interval(secs => $2::float8) WHERE session_id = $1 AND type <> 'user_prompt'",
      [s.sid, AGENT_TURN_QUIET_MS / 1000 + 60]);
    assert.equal((await seats.rosterOf("alice"))[0]!.state, "queued");
    await dispatch.runErrandSweep("alice");
    const sent = await item(second.item_id);
    assert.equal(sent.params.queued, undefined, JSON.stringify(sent.params));
    assert.equal((await item(long.item_id)).board_state, "done");
  });

  test("D27 a prompt is the seat's work until its own end, though recorded before the end of the turn it waited behind", async () => {
    const alice = await w.user("alice");
    const cid = await machine("alice", "devbox");
    const s = await seat(cid, "/home/u/rel", { alias: "发布台", role: "负责发布", role_state: "confirmed", dispatch_mode: "auto" });
    const { AGENT_TURN_QUIET_MS } = await import("../src/assistant/devenv-tools.js");
    const devenv = await import("../src/assistant/devenv-tools.js");
    /** How the session reads (what devenv_list, the seat's state and the send guard go by). */
    const reads = async () => devenv.readActivity((await store.sessionActivity("alice", 50)).find((r) => r.session_id === s.sid)!).state;
    const age = () => w.q("UPDATE claw_remote_events SET occurred_at = NOW() - make_interval(secs => $2::float8) WHERE session_id = $1",
      [s.sid, AGENT_TURN_QUIET_MS / 1000 + 60]);
    const out = await create(await userTurn(alice, "发布"), `seat:${s.seatId}`);
    const seqA = Number((await prompted(cid))[0].cmd_seq);
    await collect(cid);
    await events("alice", cid, s.sid, [chunk("开始发布")]);
    // One more instruction while that turn runs: queued behind it, so its prompt is on record before that turn's end.
    const more = await tools.workSend(await userTurn(alice, "顺便更新 changelog"), { item_id: String(out.item_id), text: "顺便更新 changelog" }) as Recorded;
    assert.equal(more.dispatch, "sent", JSON.stringify(more));
    const seqB = Number((await prompted(cid)).at(-1)!.cmd_seq);
    await collect(cid);
    // That turn goes on for long after: the instruction's prompt is further back than the events a reading takes.
    await w.q(`INSERT INTO claw_remote_events (session_id, seq, type, occurred_at, data)
               SELECT $1, 100000 + n, 'tool_call_update', NOW(), '{"update": {"sessionUpdate": "tool_call_update", "toolCallId": "a1"}}'::jsonb
                 FROM generate_series(1, $2::int) n`, [s.sid, store.ACTIVITY_EVENTS + 20]);
    await events("alice", cid, s.sid, [["turn_end", { stopReason: "end_turn", cmd_id: "x", cmd_seq: seqA }],
      ["tool_call", { update: { sessionUpdate: "tool_call", toolCallId: "b1", title: "make release" } }]]);
    await age();
    assert.equal(await reads(), "working", "its build, quiet for long: still the instruction's turn");
    assert.equal((await seats.rosterOf("alice"))[0]!.state, "working");
    await events("alice", cid, s.sid, [["turn_end", { stopReason: "end_turn", cmd_id: "y", cmd_seq: seqB }], chunk("后台任务完成")]);
    // A prompt that comes while the agent is on a turn of its own (sent to the session from a chat): the connector ends that turn
    // (naming no prompt) after it was recorded, then runs it.
    const again = await devenv.executeSend("alice", {
      connector_id: cid, machine: "devbox", agent_id: "claude", agent_name: null, session_id: s.sid, resume_ref: null, cwd: "/home/u/rel", label: "x",
    }, "再打个 tag", "chat-tag", "zh", undefined, { queueBehind: true });
    assert.equal(again.ok, true, JSON.stringify(again));
    const seqC = Number((await prompted(cid)).at(-1)!.cmd_seq);
    await collect(cid);
    await events("alice", cid, s.sid, [["turn_end", { stopReason: "end_turn", cmd_id: null, cmd_seq: null, agent_initiated: true, ended_by: "prompt" }],
      ["tool_call", { update: { sessionUpdate: "tool_call", toolCallId: "c1", title: "git push --tags" } }]]);
    await age();
    assert.equal(await reads(), "working", "the instruction's turn, not the agent's own");
    assert.equal((await seats.rosterOf("alice"))[0]!.state, "working");
    await events("alice", cid, s.sid, [["turn_end", { stopReason: "end_turn", cmd_id: "z", cmd_seq: seqC }], chunk("又补一句")]);
    await age();
    assert.equal(await reads(), "idle", "every instruction ended: the agent's own turn, quiet, is over");
  });

  test("D28 the agent's own turn after a task that was opened again while that turn ran is said as that task's, not lost past an older task", async () => {
    const alice = await w.user("alice");
    await w.subscribe("alice");
    const cid = await machine("alice", "devbox");
    const s = await seat(cid, "/home/u/rel", { alias: "发布台", role: "负责发布", role_state: "confirmed", dispatch_mode: "auto" });
    const a = await finished(alice, cid, s, "整理文档");
    const b = await finished(alice, cid, s, "跑 sleep 60");
    assert.equal(a.params.dispatched_at !== undefined, true, "the older task keeps when it was sent");
    // B's background command finishes and the agent answers it on its own; meanwhile B is opened again and waits for the seat.
    await events("alice", cid, s.sid, [chunk("late-B-7F3A")]);
    const again = await tools.workSend(await userTurn(alice, "再看一下结果"), { item_id: String(b.item_id), text: "再看一下结果" }) as Recorded;
    assert.deepEqual([again.dispatch, again.queued_reason], ["queued", "seat_busy"], JSON.stringify(again));
    assert.equal((await item(b.item_id)).params.dispatched_at, undefined);
    await events("alice", cid, s.sid, [["turn_end", { stopReason: "end_turn", cmd_id: null, cmd_seq: null, agent_initiated: true, ended_by: "result" }]]);
    const late = (await notices()).filter((n) => /late-B-7F3A/.test(n.text));
    assert.equal(late.length, 1, JSON.stringify(await notices()));
    assert.equal(late[0]!.remote.item_seq, b.seq);
    assert.equal((await notices()).filter((n) => n.remote.item_seq === a.seq && /late-B/.test(n.text)).length, 0);
    // Posted again: said once.
    await events("alice", cid, s.sid, [chunk("ok")]);
    assert.equal((await notices()).filter((n) => /late-B-7F3A/.test(n.text)).length, 1);
  });

  test("D28 the agent's own turn after a task that has moved to a new session since is still said as that task's", async () => {
    const alice = await w.user("alice");
    await w.subscribe("alice");
    const cid = await machine("alice", "devbox");
    const s = await seat(cid, "/home/u/rel", { alias: "发布台", role: "负责发布", role_state: "confirmed", dispatch_mode: "auto" });
    await finished(alice, cid, s, "整理文档");
    const b = await finished(alice, cid, s, "跑 sleep 60");
    await events("alice", cid, s.sid, [chunk("late-B-91C2")]);
    // (As a task opened again in a new session of its own is, once sent there.)
    await w.q("UPDATE claw_work_items SET params = params || jsonb_build_object('session_id', gen_random_uuid()::text) WHERE item_id = $1", [b.item_id]);
    await events("alice", cid, s.sid, [["turn_end", { stopReason: "end_turn", cmd_id: null, cmd_seq: null, agent_initiated: true, ended_by: "result" }]]);
    const late = (await notices()).filter((n) => /late-B-91C2/.test(n.text));
    assert.equal(late.length, 1, JSON.stringify(await notices()));
    assert.equal(late[0]!.remote.item_seq, b.seq);
    await events("alice", cid, s.sid, [chunk("ok")]);
    assert.equal((await notices()).filter((n) => /late-B-91C2/.test(n.text)).length, 1, "said once");
  });

  test("D28 the agent's own turn after the only task of its session, moved to a new session since, is still said once", async () => {
    const alice = await w.user("alice");
    await w.subscribe("alice");
    const cid = await machine("alice", "devbox");
    const s = await seat(cid, "/home/u/rel", { alias: "发布台", role: "负责发布", role_state: "confirmed", dispatch_mode: "auto" });
    const b = await finished(alice, cid, s, "跑 sleep 60");
    await events("alice", cid, s.sid, [chunk("late-only-5D1E")]);
    await w.q("UPDATE claw_work_items SET params = params || jsonb_build_object('session_id', gen_random_uuid()::text) WHERE item_id = $1", [b.item_id]);
    await events("alice", cid, s.sid, [["turn_end", { stopReason: "end_turn", cmd_id: null, cmd_seq: null, agent_initiated: true, ended_by: "result" }]]);
    const late = (await notices()).filter((n) => /late-only-5D1E/.test(n.text));
    assert.equal(late.length, 1, JSON.stringify(await notices()));
    assert.equal(late[0]!.remote.item_seq, b.seq);
    await events("alice", cid, s.sid, [chunk("ok")]);
    assert.equal((await notices()).filter((n) => /late-only-5D1E/.test(n.text)).length, 1, "said once");
    assert.equal((await w.q("SELECT COUNT(*)::int AS n FROM claw_work_item_events WHERE item_id = $1 AND result->>'agent_initiated' = 'true'", [b.item_id]))[0].n, 1);
  });

  test("D28 a moved task's late turn after many turns of nobody's task on a session with no task left on it is still read", async () => {
    const alice = await w.user("alice");
    await w.subscribe("alice");
    const cid = await machine("alice", "devbox");
    const s = await seat(cid, "/home/u/rel", { alias: "发布台", role: "负责发布", role_state: "confirmed", dispatch_mode: "auto" });
    const b = await finished(alice, cid, s, "跑 sleep 60");
    const bPrompt = (await w.q("SELECT data FROM claw_remote_events WHERE session_id = $1 AND type = 'user_prompt' ORDER BY id DESC LIMIT 1", [s.sid]))[0].data;
    await w.q("UPDATE claw_work_items SET params = params || jsonb_build_object('session_id', gen_random_uuid()::text) WHERE item_id = $1", [b.item_id]);
    // Recorded with no pass in between (as from one late batch): a chat's prompt and many turns of the agent's own after it, then the
    // task's prompt once more, its end, and the agent's own turn after that.
    const own = { stopReason: "end_turn", cmd_id: null, cmd_seq: null, agent_initiated: true };
    const raw: Array<[number, string, Recorded]> = [
      [store.userPromptSeq(900), "user_prompt", { text: "chat", cmd_id: "k:chat-9", cmd_seq: 900, client: "web", by: "claw" }],
      [200000, "turn_end", { stopReason: "end_turn", cmd_id: "k:chat-9", cmd_seq: 900 }],
      ...Array.from({ length: 25 }, (_, i): [number, string, Recorded] => [200001 + i, "turn_end", own]),
      [store.userPromptSeq(901), "user_prompt", { ...bPrompt, cmd_seq: 901 }],
      [200100, "turn_end", { stopReason: "end_turn", cmd_id: bPrompt.cmd_id, cmd_seq: 901 }],
      [200101, "agent_message_chunk", { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "late-many-A0B1" } } }],
      [200102, "turn_end", own],
    ];
    for (const [seq, type, data] of raw) {
      await w.q("INSERT INTO claw_remote_events (session_id, seq, type, occurred_at, data) VALUES ($1, $2, $3, NOW(), $4::jsonb)", [s.sid, seq, type, JSON.stringify(data)]);
    }
    await events("alice", cid, s.sid, [chunk("ok")]);
    await events("alice", cid, s.sid, [chunk("ok")]);
    const late = (await notices()).filter((n) => /late-many-A0B1/.test(n.text));
    assert.equal(late.length, 1, JSON.stringify(await notices()));
    assert.equal(late[0]!.remote.item_seq, b.seq);
  });

  test("D28 a turn read under a cursor kept as before, by a task that moved on since, is not kept or said again", async () => {
    const alice = await w.user("alice");
    await w.subscribe("alice");
    const cid = await machine("alice", "devbox");
    const s = await seat(cid, "/home/u/rel", { alias: "发布台", role: "负责发布", role_state: "confirmed", dispatch_mode: "auto" });
    const b = await finished(alice, cid, s, "跑 sleep 60");
    await events("alice", cid, s.sid, [chunk("late-legacy-3C9D"),
      ["turn_end", { stopReason: "end_turn", cmd_id: null, cmd_seq: null, agent_initiated: true, ended_by: "result" }]]);
    const kept = async () => (await w.q("SELECT COUNT(*)::int AS n FROM claw_work_item_events WHERE item_id = $1 AND result->>'agent_initiated' = 'true'", [b.item_id]))[0].n;
    assert.equal(await kept(), 1);
    // Its cursor as an older server kept it, and the task moved to a new session since.
    await w.q(`UPDATE claw_work_items SET params = (params - 'agent_turn_seen_in')
                 || jsonb_build_object('agent_turn_seen', (params->'agent_turn_seen_in'->>$2)::bigint, 'session_id', gen_random_uuid()::text)
               WHERE item_id = $1`, [b.item_id, s.sid]);
    await events("alice", cid, s.sid, [chunk("ok")]);
    assert.equal(await kept(), 1, "not kept twice");
    assert.equal((await notices()).filter((n) => /late-legacy-3C9D/.test(n.text)).length, 1);
  });

  test("D29 the agent's own turn with a command still running keeps the seat busy past the quiet; once the command is done, quiet frees it", async () => {
    const alice = await w.user("alice");
    const cid = await machine("alice", "devbox");
    const s = await seat(cid, "/home/u/rel", { alias: "发布台", role: "负责发布", role_state: "confirmed", dispatch_mode: "auto" });
    await finished(alice, cid, s, "跑 sleep 60");
    await events("alice", cid, s.sid, [["tool_call", { update: { sessionUpdate: "tool_call", toolCallId: "bg1", title: "make test", status: "pending" } }]]);
    const { AGENT_TURN_QUIET_MS } = await import("../src/assistant/devenv-tools.js");
    const age = () => w.q("UPDATE claw_remote_events SET occurred_at = NOW() - make_interval(secs => $2::float8) WHERE session_id = $1 AND type <> 'user_prompt'",
      [s.sid, AGENT_TURN_QUIET_MS / 1000 + 60]);
    await age();
    assert.equal((await seats.rosterOf("alice"))[0]!.state, "working", "its command still runs");
    await events("alice", cid, s.sid, [["tool_call_update", { update: { sessionUpdate: "tool_call_update", toolCallId: "bg1", status: "completed" } }]]);
    await age();
    assert.notEqual((await seats.rosterOf("alice"))[0]!.state, "working");
  });

  test("D30 a task whose turn ended frees its seat before the heartbeat acknowledges its prompt: the next is sent, a waiting one goes on that end", async () => {
    const alice = await w.user("alice");
    const cid = await machine("alice", "devbox");
    const s = await seat(cid, "/home/u/rel", { alias: "发布台", role: "负责发布", role_state: "confirmed", dispatch_mode: "auto" });
    const lastPrompt = async () => Number((await prompted(cid)).at(-1)!.cmd_seq);
    // The first task is sent; its prompt is on record and not yet acknowledged (no heartbeat since): the seat is working.
    const first = await create(await userTurn(alice, "发布 1"), `seat:${s.seatId}`, "任务 1");
    assert.equal(first.dispatch, "sent", JSON.stringify(first));
    assert.equal((await seats.rosterOf("alice"))[0]!.state, "working", "a prompt neither collected nor ended is work");
    // Its turn ends a few seconds later, before the connector's next heartbeat: the seat is free, and a task asked now goes at once.
    await events("alice", cid, s.sid, [chunk("ok"), ["turn_end", { stopReason: "end_turn", cmd_seq: await lastPrompt() }]]);
    assert.equal((await item(first.item_id)).board_state, "done");
    assert.equal((await prompted(cid)).length, 1, "still unacknowledged");
    assert.equal((await seats.rosterOf("alice"))[0]!.state, "idle");
    const second = await create(await userTurn(alice, "发布 2"), `seat:${s.seatId}`, "任务 2");
    assert.equal(second.dispatch, "sent", JSON.stringify(second));
    // A third waits behind the second; the second's end (still before any heartbeat) sends it on that event, not at the sweep.
    const third = await create(await userTurn(alice, "发布 3"), `seat:${s.seatId}`, "任务 3");
    assert.deepEqual([third.dispatch, third.queued_reason], ["queued", "seat_busy"], JSON.stringify(third));
    await events("alice", cid, s.sid, [chunk("ok"), ["turn_end", { stopReason: "end_turn", cmd_seq: await lastPrompt() }]]);
    const next = await item(third.item_id);
    assert.equal(next.params.queued, undefined, JSON.stringify(next.params));
    assert.ok(next.params.dispatched_at, "sent on the end of the task before it");
    assert.equal((await prompted(cid)).length, 3);
  });

  test("D12 the prompt asks for parking only from a connector that can park", async () => {
    const alice = await w.user("alice");
    const cid = await machine("alice", "devbox", [claude({ permission_park: true })]);
    const s = await seat(cid, "/home/u/rel", { alias: "发布台", role: "负责发布", role_state: "confirmed", dispatch_mode: "auto" });
    await create(await userTurn(alice, "发布"), `seat:${s.seatId}`);
    assert.equal((await prompted(cid))[0].payload.park_permissions, true);
  });

  test("D13 off: no seat target, and the router's seat section says seats are only shown", async () => {
    const alice = await w.user("alice");
    const cid = await machine("alice", "devbox");
    const s = await seat(cid, "/home/u/rel");
    seats.seatDispatchSettings.on = false;
    assert.equal((await refusal(create(await userTurn(alice, "发布"), `seat:${s.seatId}`))).code, "not_enabled");
    assert.match(prompts.renderRouterSeatsSection(), /Seats are only shown for now/);
    assert.doesNotMatch(prompts.renderRouterSeatsSection(), /Dispatching work/);
    // With dispatch the "only shown" rule is left out; the dispatch section is its own (role-profile.ts appends both).
    assert.doesNotMatch(prompts.renderRouterSeatsSection({ dispatch: true }), /only shown/);
    assert.doesNotMatch(prompts.renderRouterSeatsSection({ dispatch: true }), /Dispatching work/);
    const d = prompts.renderRouterDispatchSection();
    // It comes before the development environments section's devenv_send rule, follows a seat's task with work_send, and an offline
    // seat's task waits for its machine (contract §3.6) rather than being refused.
    assert.match(d, /take precedence over the development environments section/);
    assert.match(d, /followed with work_send, never devenv_send/);
    assert.match(d, /offline: a task for it waits in its queue until its machine is back/);
    assert.doesNotMatch(d, /offline\/unsupported cannot take work/);
    assert.match(prompts.renderRouterDevenvSection({ actions: true, send: true }), /"task handed to seat" is not one of these: another instruction for it is work_send/);
  });
  test("D31 one session, one seat: a task resumes that seat's conversation; two seats of a folder queue apart; a conversation gone is said, and its seat takes no more", async () => {
    // A seat is one session. Six sessions in one folder are six seats, and a task for one goes to that conversation.
    const alice = await w.user("alice");
    await w.subscribe("alice");
    const ref = (i: number) => `5eb00000-0000-4000-8000-${String(i).padStart(12, "0")}`;
    const t = Math.floor(Date.now() / 1000);
    const listed = (refs: number[]) => refs.map((i) => ({ ref: ref(i), title: `s${i}`, cwd: "/home/u/w", updated_at: t - 3600 - i, state: "idle" }));
    const conversations = (refs: number[]): Recorded => ({
      agent_id: "claude-sessions", kind: "attach", name: "Claude Code (existing sessions)",
      capabilities: { roots: ["/home/u"], answer_only: true, ask_mode: "default", read_only_modes: ["plan"], unattended: false, takeover: true, watch_live: true, resumable: listed(refs) },
    });
    const cid = await machine("alice", "devbox", [claude(), conversations([1, 2, 3])]);
    await seats.syncSeats("alice");
    const seatIs = async (i: number) => String((await w.q("SELECT seat_id FROM claw_devenv_seats WHERE conversation_ref = $1", [ref(i)]))[0].seat_id);
    const [s1, s2, s3] = [await seatIs(1), await seatIs(2), await seatIs(3)];
    assert.equal(new Set([s1, s2, s3]).size, 3, "three sessions in one folder: three seats");
    await w.q("UPDATE claw_devenv_seats SET role = '负责发布', role_state = 'confirmed', dispatch_mode = 'auto' WHERE owner_user_id = 'alice'");
    const opened = async () => (await w.q(
      "SELECT session_id::text AS session_id, payload FROM claw_remote_commands WHERE connector_id = $1 AND type = 'session.new' ORDER BY cmd_seq", [cid],
    ));
    // A new session asked for a seat that is one session: refused, nothing made or sent (it would be another conversation than the seat).
    assert.equal((await refusal(create(await userTurn(alice, "让 s1 新开一个会话发布"), `seat:${s1}`, "发布 new", "发布", { new_session: true }))).code, "seat_new_session");
    assert.equal((await w.q("SELECT COUNT(*)::int AS n FROM claw_work_items WHERE user_id = 'alice'"))[0].n, 0);
    // A task for seat 1: its own conversation is taken over (never a new session in the folder).
    const a = await create(await userTurn(alice, "让 s1 发布"), `seat:${s1}`, "发布 a");
    assert.equal(a.dispatch, "sent", JSON.stringify(a));
    let news = await opened();
    assert.deepEqual(news.map((n) => [n.payload.agent_id, n.payload.resume_ref, n.payload.cwd]), [["claude-sessions", ref(1), "/home/u/w"]]);
    const sidA = String((await item(a.item_id)).params.session_id);
    // Seat 2 of the same folder is not busy because seat 1 is: its task goes at once, to its own conversation.
    const b = await create(await userTurn(alice, "让 s2 看一下"), `seat:${s2}`, "检查 b");
    assert.equal(b.dispatch, "sent", JSON.stringify(b));
    news = await opened();
    assert.deepEqual(news.map((n) => n.payload.resume_ref), [ref(1), ref(2)]);
    // A second task for seat 1 waits in seat 1's queue, behind its own first.
    const a2 = await create(await userTurn(alice, "s1 再发一次"), `seat:${s1}`, "发布 a2");
    assert.deepEqual([a2.dispatch, a2.queued_reason, a2.position], ["queued", "seat_busy", 2], JSON.stringify(a2));
    // Its first ends: the next goes into the session that holds its conversation now, not into another one.
    const seqA = Number((await prompted(cid)).find((p) => p.session_id === sidA)!.cmd_seq);
    await collect(cid);
    await events("alice", cid, sidA, [["session_started", { acp_session_id: ref(1), agent_id: "claude-sessions", kind: "attach", cwd: "/home/u/w", attached: true, currentMode: "default", unattended: false }],
      chunk("released"), ["turn_end", { stopReason: "end_turn", cmd_seq: seqA }]]);
    await seats.syncSeats("alice");
    await dispatch.runErrandSweep("alice");
    const next = await item(a2.item_id);
    assert.equal(next.params.queued, undefined, JSON.stringify(next.params));
    assert.equal(next.params.session_id, sidA, "into the session that holds seat 1's conversation");
    assert.equal((await opened()).length, 0, "no new session (the ones before were collected)");
    assert.deepEqual((await seats.rosterOf("alice")).filter((x) => x.seat_id === s1).map((x) => x.sessions), [[sidA]]);
    // The machine no longer knows that session (closed or cleaned up there): only that session closed. Seat 1's conversation is still
    // on the machine, so the seat is not gone and nobody is told it was deleted.
    await events("alice", cid, sidA, [["session_closed", { reason: "unknown_session" }]]);
    const closed = await item(a2.item_id);
    assert.equal(closed.last_report_kind, "failed", JSON.stringify(closed));
    const toldA2 = (await notices()).filter((n) => n.remote.item_seq === a2.seq).map((n) => n.text).join("\n");
    assert.match(toldA2, /它的会话关闭了/);
    assert.doesNotMatch(toldA2, /不存在/);
    assert.equal((await w.q("SELECT gone_at FROM claw_devenv_seats WHERE seat_id = $1", [s1]))[0].gone_at, null, "seat 1 is not gone");
    // Seat 3's conversation was deleted on the machine: the task that went to take it over is refused there, and that is said plainly.
    const c = await create(await userTurn(alice, "让 s3 整理"), `seat:${s3}`, "整理 c");
    assert.equal(c.dispatch, "sent");
    const sidC = String((await item(c.item_id)).params.session_id);
    await events("alice", cid, sidC, [["session_closed", { reason: "unknown_session" }]]);
    const failed = await item(c.item_id);
    assert.equal(failed.last_report_kind, "failed", JSON.stringify(failed));
    const told = (await notices()).filter((n) => n.remote.item_seq === c.seq);
    assert.match(told.map((n) => n.text).join("\n"), /这个工位的会话在机器上已经不存在了/);
    assert.equal((await seats.rosterOf("alice")).find((x) => x.seat_id === s3)!.state, "gone");
    const refused = await refusal(create(await userTurn(alice, "让 s3 再整理"), `seat:${s3}`, "整理 c2"));
    assert.equal(refused.code, "seat_gone");
    // Listed again by its machine later (it was there after all): it takes tasks again.
    await w.q("UPDATE claw_devenv_seats SET gone_at = NOW() - interval '1 minute' WHERE seat_id = $1", [s3]);
    await beat("alice", cid, [claude(), conversations([1, 2, 3])]);
    await seats.syncSeats("alice");
    assert.notEqual((await seats.rosterOf("alice")).find((x) => x.seat_id === s3)!.state, "gone");
    // A takeover refused for another reason (another session holds that conversation): its prompt, reaching a session the machine
    // never started, is answered `unknown_session` too; that says nothing about the conversation, and the seat is not gone.
    const d = await create(await userTurn(alice, "让 s3 再整理一次"), `seat:${s3}`, "整理 d");
    assert.equal(d.dispatch, "sent", JSON.stringify(d));
    const sidD = String((await item(d.item_id)).params.session_id);
    assert.notEqual(sidD, sidC);
    await events("alice", cid, sidD, [["session_closed", { reason: "already_attached" }], ["session_closed", { reason: "unknown_session" }]]);
    assert.equal((await item(d.item_id)).last_report_kind, "failed");
    assert.doesNotMatch((await notices()).filter((n) => n.remote.item_seq === d.seq).map((n) => n.text).join("\n"), /不存在/);
    assert.notEqual((await seats.rosterOf("alice")).find((x) => x.seat_id === s3)!.state, "gone");
  });

  test("D32 a seat whose conversation a session open through Claw held, closed where no agent takes it over: gone, said, and its queued task fails", async () => {
    const alice = await w.user("alice");
    await w.subscribe("alice");
    const cid = await machine("alice", "devbox");
    const s = await seat(cid, "/home/u/rel", { alias: "发布台", role: "负责发布", role_state: "confirmed", dispatch_mode: "auto" });
    await events("alice", cid, s.sid, [["session_started", { acp_session_id: "5ec00000-0000-4000-8000-000000000001", agent_id: "claude", currentMode: "default", unattended: false }]]);
    await seats.syncSeats("alice");
    const row = (await w.q("SELECT seat_id, conversation_ref, current_session_id::text AS sid FROM claw_devenv_seats WHERE owner_user_id = 'alice'"));
    assert.deepEqual(row.map((r) => [r.seat_id, r.conversation_ref, r.sid]), [[s.seatId, "5ec00000-0000-4000-8000-000000000001", s.sid]], "the folder's seat is its session's conversation now");
    // Busy, a task queues; the session closes; no agent on the machine takes a conversation over: the seat is gone.
    const first = await create(await userTurn(alice, "发布"), `seat:${s.seatId}`, "发布 1");
    assert.equal(first.dispatch, "sent");
    const queued = await create(await userTurn(alice, "再发布"), `seat:${s.seatId}`, "发布 2");
    assert.equal(queued.dispatch, "queued");
    await http("POST", "alice", `/v1/remote-agents/sessions/${s.sid}/commands`, { type: "close" });
    await events("alice", cid, s.sid, [["session_closed", { reason: "closed" }]]);
    await seats.syncSeats("alice");
    assert.equal((await seats.rosterOf("alice"))[0]!.state, "gone");
    await dispatch.runErrandSweep("alice");
    const it = await item(queued.item_id);
    assert.deepEqual([it.last_report_kind, it.params.queued], ["failed", undefined], JSON.stringify(it));
    assert.match((await notices()).filter((n) => n.remote.item_seq === queued.seq).map((n) => n.text).join("\n"), /closed and no agent on its machine can take it over/);
  });

  test("D33 a seat whose agent its machine no longer offers: unsupported while its session is open, gone once that session closes", async () => {
    const alice = await w.user("alice");
    await w.subscribe("alice");
    const cid = await machine("alice", "devbox");
    const s = await seat(cid, "/home/u/rel", { alias: "发布台", role: "负责发布", role_state: "confirmed", dispatch_mode: "auto" });
    await events("alice", cid, s.sid, [["session_started", { acp_session_id: "5ec00000-0000-4000-8000-000000000002", agent_id: "claude", currentMode: "default", unattended: false }]]);
    await seats.syncSeats("alice");
    const first = await create(await userTurn(alice, "发布"), `seat:${s.seatId}`, "发布 1");
    assert.equal(first.dispatch, "sent");
    const queued = await create(await userTurn(alice, "再发布"), `seat:${s.seatId}`, "发布 2");
    assert.equal(queued.dispatch, "queued");
    // The machine stops offering the agent; its session is still open, so the conversation is live: unsupported, not gone.
    await beat("alice", cid, []);
    await seats.syncSeats("alice");
    const open = (await seats.seatsLive("alice")).get(s.seatId)!;
    assert.deepEqual([open.base, open.unsupported], ["unsupported", "no_agent"]);
    // The session closes: nothing on the machine can resume the conversation any more.
    await http("POST", "alice", `/v1/remote-agents/sessions/${s.sid}/commands`, { type: "close" });
    await events("alice", cid, s.sid, [["session_closed", { reason: "closed" }]]);
    await seats.syncSeats("alice");
    const closed = (await seats.seatsLive("alice")).get(s.seatId)!;
    assert.deepEqual([closed.base, closed.unsupported], ["gone", "conversation_closed"]);
    assert.equal((await seats.rosterOf("alice"))[0]!.state, "gone");
    await dispatch.runErrandSweep("alice");
    const it = await item(queued.item_id);
    assert.deepEqual([it.last_report_kind, it.params.queued], ["failed", undefined], JSON.stringify(it));
    assert.match((await notices()).filter((n) => n.remote.item_seq === queued.seq).map((n) => n.text).join("\n"), /closed and no agent on its machine can take it over/);
  });
  /** The conversation's terminal as the connector reports it when its pane cannot be typed into (a watch-only terminal). */
  const watchOnly = (updatedAgo: number, activity?: string): Recorded => {
    const t = terminal(updatedAgo, activity);
    delete (t.capabilities.resumable[0] as Recorded).input;
    t.capabilities.terminal_input = false;
    return t;
  };

  /** Run `fn` while no other call is working on the seat (its lock held), so a write of the test is not overwritten by a drain already under way. */
  async function holdingSeat(seatId: string, fn: () => Promise<void>): Promise<void> {
    const { db } = await import("../src/infra/db.js");
    const holder = await db.pool.connect();
    try {
      await holder.query("SELECT pg_advisory_lock(hashtext($1))", [`claw-seat-dispatch:${seatId}`]);
      await fn();
    } finally {
      await holder.query("SELECT pg_advisory_unlock(hashtext($1))", [`claw-seat-dispatch:${seatId}`]).catch(() => undefined);
      holder.release();
    }
  }

  test("D42 a change of the reason a task waits is written to its history with what the terminal reported; the same reason again is not", async () => {
    const alice = await w.user("alice");
    const cid = await machine("alice", "devbox", [claude(), terminal(60, "working")]);
    const seatId = await terminalSeat(cid);
    const out = await create(await userTurn(alice, "发布"), `seat:${seatId}`);
    assert.deepEqual([out.dispatch, out.queued_reason], ["queued", "in_terminal"], JSON.stringify(out));
    const history = async () => (await w.q("SELECT kind, source, generation, summary, result FROM claw_work_item_events WHERE item_id = $1 AND kind = 'queued' ORDER BY id", [out.item_id]));
    let h = await history();
    assert.equal(h.length, 1, JSON.stringify(h));
    assert.equal(h[0]!.source, "remote");
    assert.equal(h[0]!.result.reason, "in_terminal");
    assert.equal(h[0]!.result.previous, null);
    assert.equal(h[0]!.result.terminal.activity, "working");
    assert.equal(h[0]!.result.terminal.typed, true);
    assert.ok(Math.abs(Date.parse(h[0]!.result.terminal.last_write) - (Date.now() - 60_000)) < 5_000, JSON.stringify(h[0]!.result));
    assert.match(String(h[0]!.summary), /in_terminal/);
    // The same reason, looked at again and again: nothing more is written.
    for (let i = 0; i < 3; i += 1) { await dispatch.runErrandSweep("alice"); await dispatch.drainAfterHeartbeat("alice"); }
    assert.equal((await history()).length, 1);
    // Its machine goes away: the reason changes, and that is written with what it was.
    await w.q("UPDATE claw_remote_connectors SET heartbeat_at = NOW() - interval '2 hours', stream_seen_at = NULL WHERE connector_id = $1", [cid]);
    await dispatch.runErrandSweep("alice");
    h = await history();
    assert.equal(h.length, 2, JSON.stringify(h));
    assert.equal(h[1]!.result.reason, "machine_offline");
    assert.equal(h[1]!.result.previous, "in_terminal");
    assert.equal(h[1]!.result.terminal, null, "an offline machine reports nothing now: no terminal facts are recorded");
    await dispatch.runErrandSweep("alice");
    assert.equal((await history()).length, 2, "offline again: the same reason");
    // It is back and the terminal is at its prompt: the task goes, with no further queue event.
    await w.q("UPDATE claw_remote_connectors SET stream_seen_at = NOW() WHERE connector_id = $1", [cid]);
    await beatRoute(cid, [claude(), terminal(1, "idle")]);
    await until("the task goes", () => item(out.item_id), (r) => r.params.queued === undefined);
    assert.equal((await history()).length, 2);
  });

  test("D43 the user says not to wait: the task is typed into its terminal now, whatever its turn is doing, once per turn", async () => {
    const alice = await w.user("alice");
    const cid = await machine("alice", "devbox", [claude(), terminal(1, "working")]);
    const seatId = await terminalSeat(cid);
    const out = await create(await userTurn(alice, "发布"), `seat:${seatId}`, "发布 1.2.1", "按发布流程发 1.2.1");
    assert.deepEqual([out.dispatch, out.queued_reason], ["queued", "in_terminal"], JSON.stringify(out));
    assert.equal((await typedInto(cid)).length, 0, "nothing goes while the turn runs, as before");
    const turn = await userTurn(alice, "不用等了，现在就发");
    const sent = await tools.workSend(turn, { item_id: String(out.item_id), send_now: true });
    assert.equal(sent.dispatch, "sent", JSON.stringify(sent));
    assert.match(String(sent.note), /^Handed to the connector to type into that seat's terminal now: Claude Code starts it at once when no turn runs there, else queues it behind the turn running there\. If it cannot be typed in/, String(sent.note));
    const typed = await typedInto(cid);
    assert.equal(typed.length, 1, "typed into the terminal's conversation");
    const prompts_ = await prompted(cid);
    assert.equal(prompts_.length, 1);
    assert.match(String(prompts_[0]!.payload.text), /^（你的助手 代你交代的任务，事项 #\d+，就在当前这个会话里做：“发布台”是它的别名。完成时用一段话总结：结果、改了什么、还剩什么。）\n\n按发布流程发 1.2.1$/);
    const it = await item(out.item_id);
    assert.equal(it.params.queued, undefined, "no longer waiting");
    assert.equal(it.params.open_cmd_seqs.length, 1, "its end will be read as the task's");
    assert.equal(it.board_state, "in_progress");
    // The same call again in the same turn sends nothing more.
    const again = await tools.workSend(turn, { item_id: String(out.item_id), send_now: true });
    assert.equal(again.dispatch, "already_sent", JSON.stringify(again));
    assert.match(String(again.note), /^Already handed to the connector in this turn/);
    assert.equal((await prompted(cid)).length, 1);
    assert.equal((await typedInto(cid)).length, 1);
    // A task that waits for nothing (this one is running) is not "sent now".
    assert.equal((await refusal(tools.workSend(await userTurn(alice, "现在发"), { item_id: String(out.item_id), send_now: true }))).code, "not_waiting_for_terminal");
  });

  test("D43b nothing is typed now into a terminal that can only be watched, behind another task of the seat, or from a turn that is not the user's", async () => {
    const alice = await w.user("alice");
    const cid = await machine("alice", "devbox", [claude(), watchOnly(1, "working")]);
    const seatId = await terminalSeat(cid);
    const first = await create(await userTurn(alice, "任务一"), `seat:${seatId}`, "任务一", "做一");
    assert.equal(first.queued_reason, "in_terminal", JSON.stringify(first));
    const code = async (turn: Promise<Claims> | Claims, id: unknown) => (await refusal(tools.workSend(await turn, { item_id: String(id), send_now: true }))).code;
    assert.equal(await code(userTurn(alice, "现在发"), first.item_id), "terminal_not_typable");
    assert.deepEqual([(await typedInto(cid)).length, (await prompted(cid)).length], [0, 0]);
    assert.equal((await item(first.item_id)).params.queued, "in_terminal", "it still waits");
    // A terminal that is typed into: a message that came with a key, and a report's turn, may not do it.
    await beatRoute(cid, [claude(), terminal(1, "working")]);
    assert.equal(await code(userTurn(alice, "现在发", false), first.item_id), "not_attended");
    assert.equal(await code(w.routerTurn(alice), first.item_id), "not_from_user");
    assert.deepEqual([(await typedInto(cid)).length, (await prompted(cid)).length], [0, 0]);
    // A terminal that can only be watched and asks a question: it is not typed into, whatever it reports.
    await beatRoute(cid, [claude(), watchOnly(1, "waiting")]);
    assert.equal(await code(userTurn(alice, "现在发"), first.item_id), "terminal_not_typable");
    await beatRoute(cid, [claude(), terminal(1, "working")]);
    // A terminal that asks the person at it a question: nothing is typed over it.
    await beatRoute(cid, [claude(), terminal(1, "waiting")]);
    assert.equal(await code(userTurn(alice, "现在发"), first.item_id), "terminal_waiting_for_person");
    assert.deepEqual([(await typedInto(cid)).length, (await prompted(cid)).length], [0, 0]);
    await beatRoute(cid, [claude(), terminal(1, "working")]);
    // Behind another task: the one ahead goes first (naming it), never overtaken.
    const second = await create(await userTurn(alice, "任务二"), `seat:${seatId}`, "任务二", "做二");
    assert.equal(second.position, 2, JSON.stringify(second));
    assert.equal(await code(userTurn(alice, "第二个也现在发"), second.item_id), "queue_ahead");
    assert.deepEqual([(await typedInto(cid)).length, (await prompted(cid)).length], [0, 0]);
    // The head goes now; then the second is the head of what is left.
    assert.equal((await tools.workSend(await userTurn(alice, "现在发"), { item_id: String(first.item_id), send_now: true })).dispatch, "sent");
    assert.equal((await prompted(cid)).length, 1);
    // An item that is not there.
    const bad = await refusal(tools.workSend(await userTurn(alice, "现在发"), { item_id: "no-such-item", send_now: true }));
    assert.equal(bad.code, "invalid_item_ref");
  });

  test("D44 a task queued for a terminal over half an hour with no transcript write is said once, by Claw, without being asked", async () => {
    const alice = await w.user("alice");
    await w.subscribe("alice");
    const MIN = 60_000;
    const cid = await machine("alice", "devbox", [claude(), terminal(2 * 3600, "working")]);
    const seatId = await terminalSeat(cid);
    const out = await create(await userTurn(alice, "发布"), `seat:${seatId}`, "发布 1.2.1");
    assert.equal(out.queued_reason, "in_terminal");
    const stale = () => notices().then((ns) => ns.filter((n) => n.remote.item_seq === out.seq && /看起来不对/.test(String(n.text))));
    const at = (min: number) => Date.now() + min * MIN;
    // Inside the first half hour: nothing is said.
    await dispatch.runErrandSweep("alice", at(20));
    assert.equal((await stale()).length, 0);
    // Over half an hour, the transcript untouched for two hours: said once, in the user's language, with the numbers and the way out.
    await dispatch.runErrandSweep("alice", at(31));
    await dispatch.runErrandSweep("alice", at(32));
    const told = await stale();
    assert.equal(told.length, 1, JSON.stringify(await notices()));
    assert.equal(told[0]!.remote.kind, "progress");
    assert.match(String(told[0]!.text), new RegExp(`#${out.seq} 发布台 已排队 3[12] 分钟，状态看起来不对`));
    assert.match(String(told[0]!.text), /终端显示它在运行一个回合/);
    assert.match(String(told[0]!.text), /对话记录最后一次写入是 2 小时前/);
    assert.match(String(told[0]!.text), /要现在就把它打进终端吗？回复“现在发”，Claude Code 会把它排在终端当前这一轮后面；如果你手上未完成的事项已满，它会继续排着。/);
    assert.doesNotMatch(String(told[0]!.text), /结束|关闭|关掉/);
    assert.ok((await item(out.item_id)).params.queue_suspect_told_at, "marked as told");
    await dispatch.runErrandSweep("alice", at(120));
    assert.equal((await stale()).length, 1, "not again");
  });

  test("D44b not said when the transcript is being written, or when the person at the terminal is asked something", async () => {
    const alice = await w.user("alice");
    await w.subscribe("alice");
    const MIN = 60_000;
    const cid = await machine("alice", "devbox", [claude(), terminal(-40 * 60, "working")]);   // written 40 minutes from now
    const seatId = await terminalSeat(cid);
    const busy = await create(await userTurn(alice, "任务一"), `seat:${seatId}`, "任务一");
    assert.equal(busy.queued_reason, "in_terminal");
    await dispatch.runErrandSweep("alice", Date.now() + 45 * MIN);
    assert.equal((await notices()).filter((n) => /看起来不对/.test(String(n.text))).length, 0, "its transcript was written 5 minutes before the sweep");
    // Waiting for the person at that terminal for hours: that is what it is, not a wrong status.
    await beatRoute(cid, [claude(), terminal(5 * 3600, "waiting")]);
    await dispatch.runErrandSweep("alice", Date.now() + 90 * MIN);
    assert.equal((await notices()).filter((n) => /看起来不对/.test(String(n.text))).length, 0);
    assert.equal((await item(busy.item_id)).params.queue_suspect_told_at, undefined);
    // Queued for hours (behind another task of Claw's), but waiting for this terminal only for 5 minutes: not stuck yet. Then 31 minutes.
    await holdingSeat(seatId, async () => {
      await w.q("UPDATE claw_work_items SET params = params || jsonb_build_object('queued_at', (NOW() - interval '3 hours')::text, 'queued_reason_at', (NOW() - interval '5 minutes')::text) WHERE item_id = $1", [busy.item_id]);
    });
    await beatRoute(cid, [claude(), terminal(5 * 3600, "working")]);
    await dispatch.runErrandSweep("alice");
    assert.equal((await notices()).filter((n) => /看起来不对/.test(String(n.text))).length, 0, "only 5 minutes of waiting for this terminal");
    await holdingSeat(seatId, async () => {
      await w.q("UPDATE claw_work_items SET params = params || jsonb_build_object('queued_reason_at', (NOW() - interval '31 minutes')::text) WHERE item_id = $1", [busy.item_id]);
    });
    // (A heartbeat's drain may still hold the seat: a sweep that finds it so leaves it to the next one.)
    const stuck = await until("the line is said", async () => {
      await dispatch.runErrandSweep("alice");
      return (await notices()).filter((n) => /看起来不对/.test(String(n.text)));
    }, (n) => n.length >= 1);
    assert.equal(stuck.length, 1, JSON.stringify(stuck));
    assert.match(String(stuck[0]!.text), /已排队 3 小时，状态看起来不对/, "said how long it has queued in all");
  });

  test("D45 the router's item list says how long a task has queued, what its terminal reports and whether it can be typed into", async () => {
    const alice = await w.user("alice");
    const cid = await machine("alice", "devbox", [claude(), terminal(3 * 3600, "working")]);
    const seatId = await terminalSeat(cid);
    const out = await create(await userTurn(alice, "发布"), `seat:${seatId}`, "发布 1.2.1");
    assert.equal(out.queued_reason, "in_terminal");
    await w.q("UPDATE claw_work_items SET params = params || jsonb_build_object('queued_at', (NOW() - interval '49 hours')::text, 'queued_reason_at', (NOW() - interval '49 hours')::text) WHERE item_id = $1", [out.item_id]);
    const listed = (await role.routerManifest("alice")).find((m) => m.itemId === out.item_id)!;
    assert.deepEqual([listed.remote?.errand?.terminal?.activity, listed.remote?.errand?.terminal?.typed], ["working", true], JSON.stringify(listed.remote));
    const line = prompts.formatManifestLine(listed);
    assert.match(line, /status: queued 49 h: /, line);
    assert.match(line, /terminal reports it is working on a turn/, line);
    assert.match(line, /transcript was last written 3 h ago/, line);
    assert.match(line, /can be typed into it now/, line);
    assert.match(line, /status looks wrong/i, line);
    assert.doesNotMatch(line, /end that|close the terminal|when it is closed/i, line);
    // A watch-only terminal.
    await beatRoute(cid, [claude(), watchOnly(60, "working")]);
    const watched = prompts.formatManifestLine((await role.routerManifest("alice")).find((m) => m.itemId === out.item_id)!);
    assert.match(watched, /cannot be typed into/, watched);
    assert.doesNotMatch(watched, /send_now/, watched);
  });
  test("D46 send now for a seat whose session holds its terminal's conversation: typed in through that session while a person's turn runs, not into a new one", async () => {
    const alice = await w.user("alice");
    const { cid, seatId, sid } = await seatHoldingTerminal(alice);
    await beatRoute(cid, [claude(), terminal(1, "working")]);
    await events("alice", cid, sid, personsTurn("跑一下 sleep 60").slice(0, 2));
    const second = await create(await userTurn(alice, "发布 2"), `seat:${seatId}`, "任务 2", "做第 2 件");
    assert.deepEqual([second.dispatch, second.queued_reason], ["queued", "in_terminal"], JSON.stringify(second));
    assert.deepEqual(await prompted(cid), [], "nothing typed while the person's turn runs, as before");
    const sent = await tools.workSend(await userTurn(alice, "不用等，直接发"), { item_id: String(second.item_id), send_now: true });
    assert.equal(sent.dispatch, "sent", JSON.stringify(sent));
    const went = await prompted(cid);
    assert.equal(went.length, 1);
    assert.equal(went[0]!.session_id, sid, "into the session that holds the conversation");
    assert.ok(String(went[0]!.payload.text).endsWith("做第 2 件"), String(went[0]!.payload.text));
    assert.equal((await typedInto(cid)).length, 0, "no second session was opened for the conversation");
    const it = await item(second.item_id);
    assert.equal(it.params.queued, undefined);
    assert.equal(it.params.open_cmd_seqs.length, 1);
  });
  test("D47 a machine that went offline reports nothing now: its task's status says the machine is offline, and no terminal facts are attached", async () => {
    const alice = await w.user("alice");
    const cid = await machine("alice", "devbox", [claude(), terminal(5 * 3600, "working")]);
    const seatId = await terminalSeat(cid);
    const out = await create(await userTurn(alice, "发布"), `seat:${seatId}`, "发布 1.2.1");
    assert.equal(out.queued_reason, "in_terminal");
    await w.q("UPDATE claw_work_items SET params = params || jsonb_build_object('queued_at', (NOW() - interval '40 minutes')::text) WHERE item_id = $1", [out.item_id]);
    // Its machine drops, before anything has refreshed the reason the task waits for (another replica holds the seat: this drain is shut out).
    await w.q("UPDATE claw_remote_connectors SET heartbeat_at = NOW() - interval '2 hours', stream_seen_at = NULL WHERE connector_id = $1", [cid]);
    const { db } = await import("../src/infra/db.js");
    const holder = await db.pool.connect();
    try {
      await holder.query("SELECT pg_advisory_lock(hashtext($1))", [`claw-seat-dispatch:${seatId}`]);
      const listed = (await role.routerManifest("alice")).find((m) => m.itemId === out.item_id)!;
      assert.equal(listed.remote?.errand?.terminal, undefined, JSON.stringify(listed.remote));
      const line = prompts.formatManifestLine(listed);
      assert.match(line, /status: queued 4\d min: its seat's machine is offline/, line);
      assert.doesNotMatch(line, /working|typed into|looks wrong/i, line);
    } finally {
      await holder.query("SELECT pg_advisory_unlock(hashtext($1))", [`claw-seat-dispatch:${seatId}`]).catch(() => undefined);
      holder.release();
    }
  });
  test("D43c a send now that cannot start the task types nothing and says it stays queued", async () => {
    const alice = await w.user("alice");
    const cid = await machine("alice", "devbox", [claude(), terminal(1, "working")]);
    const seatId = await terminalSeat(cid);
    const out = await create(await userTurn(alice, "发布"), `seat:${seatId}`, "发布 1.2.1");
    assert.equal(out.queued_reason, "in_terminal");
    // The user has as many unfinished items as they may have: nothing more starts until one ends.
    const { insertWorkItem } = await import("../src/assistant/work-items.js");
    const { db } = await import("../src/infra/db.js");
    const { randomUUID } = await import("node:crypto");
    for (let i = 0; i < 20; i += 1) {
      const made = await insertWorkItem({ query: (t, p) => db.query(t, p) }, { userId: "alice", title: `item ${i}`, workerSessionId: randomUUID() });
      if (!made.ok) assert.fail(`item ${i}: ${made.error}`);
    }
    const sent = await tools.workSend(await userTurn(alice, "不用等，现在就发"), { item_id: String(out.item_id), send_now: true });
    assert.equal(sent.dispatch, "queued", JSON.stringify(sent));
    assert.match(String(sent.note), /Nothing was typed in/);
    assert.deepEqual([(await typedInto(cid)).length, (await prompted(cid)).length], [0, 0]);
    assert.equal((await item(out.item_id)).params.queued, "in_terminal", "still waiting");
  });
  test("D47b nothing is said of a stuck terminal by a sweep that reads its seat as offline", async () => {
    const alice = await w.user("alice");
    await w.subscribe("alice");
    const MIN = 60_000;
    const cid = await machine("alice", "devbox", [claude(), terminal(5 * 3600, "working")]);
    const seatId = await terminalSeat(cid);
    const out = await create(await userTurn(alice, "发布"), `seat:${seatId}`, "发布 1.2.1");
    assert.equal(out.queued_reason, "in_terminal");
    await holdingSeat(seatId, async () => {
      await w.q("UPDATE claw_work_items SET params = params || jsonb_build_object('queued_at', (NOW() - interval '40 minutes')::text, 'queued_reason_at', (NOW() - interval '40 minutes')::text) WHERE item_id = $1", [out.item_id]);
    });
    const stuck = () => notices().then((ns) => ns.filter((n) => /看起来不对/.test(String(n.text))));
    // Read as offline (no heartbeat within the window it is given): no terminal reports, so nothing is said of one.
    await dispatch.runErrandSweep("alice", Date.now() + MIN, 1);
    assert.equal((await stuck()).length, 0);
    assert.equal((await item(out.item_id)).params.queue_suspect_told_at, undefined);
    // Read as online, the same task is said to look stuck, once. (A drain that met a held seat looks again a second later, and a sweep that
    // finds it at work on the seat leaves the line to the next sweep: so it is swept until the line is there, and once more.)
    for (const until = Date.now() + 10_000; !(await stuck()).length && Date.now() < until; await new Promise((r) => setTimeout(r, 50))) {
      await dispatch.runErrandSweep("alice", Date.now() + MIN);
    }
    await dispatch.runErrandSweep("alice", Date.now() + MIN);
    assert.equal((await stuck()).length, 1);
  });

  test("D44d the stuck-terminal line is decided under the seat's lock: nothing while another call works on the seat, then once", async () => {
    const alice = await w.user("alice");
    await w.subscribe("alice");
    const MIN = 60_000;
    const cid = await machine("alice", "devbox", [claude(), terminal(5 * 3600, "working")]);
    const seatId = await terminalSeat(cid);
    const out = await create(await userTurn(alice, "发布"), `seat:${seatId}`, "发布 1.2.1");
    assert.equal(out.queued_reason, "in_terminal");
    const stuck = () => notices().then((ns) => ns.filter((n) => /看起来不对/.test(String(n.text))));
    const at = Date.now() + 31 * MIN;
    // Another call (a drain on a heartbeat, a send) is working on the seat: it may be sending this very task, so nothing is said now.
    await holdingSeat(seatId, async () => {
      await dispatch.runErrandSweep("alice", at);
      assert.equal((await stuck()).length, 0, "the seat is being worked on");
      assert.equal((await item(out.item_id)).params.queue_suspect_told_at, undefined, "and nothing is marked as told");
    });
    // The seat is free again and the task still waits for its terminal: said, once.
    await dispatch.runErrandSweep("alice", at);
    await dispatch.runErrandSweep("alice", at + MIN);
    assert.equal((await stuck()).length, 1);
  });

  test("D43d a send now for a seat that is working on a task of Claw's is refused: nothing typed, the task stays queued", async () => {
    const alice = await w.user("alice");
    const { cid, seatId } = await seatHoldingTerminal(alice);
    const running = await create(await userTurn(alice, "发布 A"), `seat:${seatId}`, "任务 A", "做 A");
    assert.equal(running.dispatch, "sent", JSON.stringify(running));
    const waiting = await create(await userTurn(alice, "发布 B"), `seat:${seatId}`, "任务 B", "做 B");
    assert.deepEqual([waiting.dispatch, waiting.queued_reason], ["queued", "seat_busy"], JSON.stringify(waiting));
    // Its reason still reads "terminal" (the terminal had been busy a moment ago and no drain has looked since): the seat itself is busy now.
    // (a drain that found the seat's lock held looks again a second later and corrects the reason: then it is set, and asked, once more)
    const waitsForTerminal = () => holdingSeat(seatId, async () => {
      await w.q("UPDATE claw_work_items SET params = params || '{\"queued\": \"in_terminal\"}'::jsonb WHERE item_id = $1", [waiting.item_id]);
    });
    await waitsForTerminal();
    const before = (await prompted(cid)).length;
    // Its status says the seat is busy (not that text can be typed into the terminal now), as the tool then refuses.
    const status = prompts.formatManifestLine((await role.routerManifest("alice")).find((m) => m.itemId === waiting.item_id)!);
    assert.match(status, /status: queued [^:]*: its seat is busy; it goes when the seat is free/, status);
    assert.doesNotMatch(status, /send_now/, status);
    const sendNow = async () => (await refusal(tools.workSend(await userTurn(alice, "不用等了，现在发"), { item_id: String(waiting.item_id), send_now: true }))).code;
    let code = await sendNow();
    for (let i = 0; i < 5 && code === "not_waiting_for_terminal"; i++) {
      assert.equal((await item(waiting.item_id)).params.queued, "seat_busy", "only a drain's correction makes it say so");
      await waitsForTerminal();
      code = await sendNow();
    }
    assert.equal(code, "seat_busy");
    assert.equal((await prompted(cid)).length, before, "nothing was typed");
    assert.ok(["in_terminal", "seat_busy"].includes(String((await item(waiting.item_id)).params.queued)), "and it still waits");
  });
  test("D44e a stuck task for a terminal that can only be watched is told so, never as waiting for its turn to end", async () => {
    const alice = await w.user("alice");
    await w.subscribe("alice");
    const MIN = 60_000;
    const cid = await machine("alice", "devbox", [claude(), watchOnly(5 * 3600, "idle")]);
    const seatId = await terminalSeat(cid);
    const out = await create(await userTurn(alice, "发布"), `seat:${seatId}`, "发布 1.2.1");
    assert.equal(out.queued_reason, "in_terminal", JSON.stringify(out));
    await dispatch.runErrandSweep("alice", Date.now() + 31 * MIN);
    const told = (await notices()).filter((n) => /看起来不对/.test(String(n.text)));
    assert.equal(told.length, 1, JSON.stringify(await notices()));
    assert.match(String(told[0]!.text), /终端显示它空闲，在等输入/);
    assert.match(String(told[0]!.text), /那个终端只能看、不能打字，所以只要那个对话还开在那个终端里，它就发不出去/);
    assert.doesNotMatch(String(told[0]!.text), /现在发|跑完|结束|关闭/);
    // The same facts in the router's list.
    const line = prompts.formatManifestLine((await role.routerManifest("alice")).find((m) => m.itemId === out.item_id)!, new Date(Date.now() + 31 * MIN));
    assert.match(line, /terminal reports it is at its prompt/, line);
    assert.match(line, /stays queued for as long as that conversation is open in that terminal/, line);
    assert.doesNotMatch(line, /send_now/, line);
  });

  test("D43e what a send now that typed nothing tells the router names the reason the task waits for now", () => {
    assert.match(dispatch.notTypedNote("in_terminal"), /^Nothing was typed in: the task stays queued \(the user has too many active items for it to start now\)\./);
    assert.match(dispatch.notTypedNote("seat_busy"), /\(its seat became busy\)/);
    assert.match(dispatch.notTypedNote("machine_offline"), /\(its seat's machine went offline\)/);
    for (const r of ["in_terminal", "seat_busy", "machine_offline"] as const) assert.match(dispatch.notTypedNote(r), /never that it was typed in/);
  });
  test("D44f a stuck task whose terminal is at its prompt offers to try typing it in, and never says it is queued behind a turn", async () => {
    const alice = await w.user("alice");
    await w.subscribe("alice");
    const MIN = 60_000;
    const cid = await machine("alice", "devbox", [claude(), terminal(5 * 3600, "working")]);
    const seatId = await terminalSeat(cid);
    const out = await create(await userTurn(alice, "发布"), `seat:${seatId}`, "发布 1.2.1");
    assert.equal(out.queued_reason, "in_terminal");
    // The user has as many unfinished items as they may have: the terminal turns idle, and the task still cannot start.
    const { insertWorkItem } = await import("../src/assistant/work-items.js");
    const { db } = await import("../src/infra/db.js");
    const { randomUUID } = await import("node:crypto");
    for (let i = 0; i < 20; i += 1) {
      const made = await insertWorkItem({ query: (t, p) => db.query(t, p) }, { userId: "alice", title: `item ${i}`, workerSessionId: randomUUID() });
      if (!made.ok) assert.fail(`item ${i}: ${made.error}`);
    }
    await beatRoute(cid, [claude(), terminal(5 * 3600, "idle")]);
    await dispatch.drainAfterHeartbeat("alice");
    assert.equal((await item(out.item_id)).params.queued, "in_terminal", "no free slot: it stays queued");
    // (The heartbeat's own drain may still hold the seat: a sweep that finds it so leaves it to the next one.)
    const at = Date.now() + 31 * MIN;
    const told = await until("the line is said", async () => {
      await dispatch.runErrandSweep("alice", at);
      return (await notices()).filter((n) => /看起来不对/.test(String(n.text)));
    }, (n) => n.length >= 1);
    assert.equal(told.length, 1, JSON.stringify(await notices()));
    assert.match(String(told[0]!.text), /终端显示它空闲，在等输入/);
    assert.match(String(told[0]!.text), /要现在就试着把它打进终端吗？回复“现在发”；如果你手上未完成的事项已满，它会继续排着。/);
    assert.doesNotMatch(String(told[0]!.text), /当前这一轮/);
  });
  test("D44g the stuck-terminal line says nothing is known of a terminal that reports nothing, never that it can only be watched", async () => {
    const { errandNotice } = await import("../src/assistant/remote-items.js");
    const zh = errandNotice("queue_suspect", { lang: "zh", alias: "发布台" }, 7, "", { queuedMs: 40 * 60_000, terminal: undefined, nowMs: Date.now() });
    assert.match(zh, /^#7 发布台 已排队 40 分钟，状态看起来不对：终端显示它没有报告在做什么，没有收到对话记录的写入时间。现在没有收到那个终端的报告，不确定能不能打字；/);
    assert.doesNotMatch(zh, /只能看/);
    const en = errandNotice("queue_suspect", { lang: "en", alias: "release" }, 7, "", { queuedMs: 40 * 60_000, terminal: undefined, nowMs: Date.now() });
    assert.match(en, /Claw has no report from that terminal now, so it is not known whether it can be typed into/);
    assert.doesNotMatch(en, /can only be watched/);
    // A terminal that can be typed into and reports nothing of its turn offers to try, and says nothing of a turn running there.
    const unknown = errandNotice("queue_suspect", { lang: "zh", alias: "发布台" }, 7, "", { queuedMs: 40 * 60_000, terminal: { activity: "unknown", typed: true, last_write: null }, nowMs: Date.now() });
    assert.match(unknown, /要现在就试着把它打进终端吗？回复“现在发”；如果你手上未完成的事项已满，它会继续排着。/);
    assert.doesNotMatch(unknown, /当前这一轮/);
    const unknownEn = errandNotice("queue_suspect", { lang: "en", alias: "release" }, 7, "", { queuedMs: 40 * 60_000, terminal: { activity: "unknown", typed: true, last_write: null }, nowMs: Date.now() });
    assert.match(unknownEn, /Want me to try typing it into the terminal now\?/);
    assert.doesNotMatch(unknownEn, /behind the turn/);
    // A terminal that reports it can only be watched says so.
    const watched = errandNotice("queue_suspect", { lang: "en", alias: "release" }, 7, "", { queuedMs: 40 * 60_000, terminal: { activity: "working", typed: false, last_write: null }, nowMs: Date.now() });
    assert.match(watched, /can only be watched, not typed into/);
  });
  /** A trigger that fails the first `n` noting writes of a seat task (`progress` events of source `remote`), after the command's own commit. */
  async function failNoting(name: string, n: number): Promise<() => Promise<void>> {
    await w.q(`CREATE SEQUENCE IF NOT EXISTS ${name}_seq`);
    await w.q(`CREATE OR REPLACE FUNCTION ${name}_fn() RETURNS trigger AS $$
      BEGIN IF NEW.source = 'remote' AND NEW.kind = 'progress' AND nextval('${name}_seq') <= ${n} THEN RAISE EXCEPTION '${name} injected'; END IF; RETURN NEW; END
      $$ LANGUAGE plpgsql`);
    await w.q(`CREATE TRIGGER ${name}_trg BEFORE INSERT ON claw_work_item_events FOR EACH ROW EXECUTE FUNCTION ${name}_fn()`);
    return async () => {
      await w.q(`DROP TRIGGER IF EXISTS ${name}_trg ON claw_work_item_events`);
      await w.q(`DROP FUNCTION IF EXISTS ${name}_fn()`);
      await w.q(`DROP SEQUENCE IF EXISTS ${name}_seq`);
    };
  }

  /** A seat of the terminal's conversation with a task waiting for its working terminal, and the user's message that says not to wait. */
  async function waitingTask(alice: { routerSid: string; userId: string }): Promise<{ cid: string; out: Recorded; turn: Claims }> {
    const cid = await machine("alice", "devbox", [claude(), terminal(1, "working")]);
    const seatId = await terminalSeat(cid);
    const out = await create(await userTurn(alice, "发布"), `seat:${seatId}`, "发布 1.2.1", "按发布流程发 1.2.1");
    assert.equal(out.queued_reason, "in_terminal");
    return { cid, out, turn: await userTurn(alice, "不用等，现在发") };
  }

  test("D43g a send now whose command went but whose noting failed once: noted under the seat's lock by the repair, answered as sent, and nothing is sent again", async () => {
    const alice = await w.user("alice");
    const { cid, out, turn } = await waitingTask(alice);
    const undo = await failNoting("d43g", 1);
    try {
      const sent = await tools.workSend(turn, { item_id: String(out.item_id), send_now: true });
      assert.equal(sent.dispatch, "sent", JSON.stringify(sent));
      assert.equal((await prompted(cid)).length, 1, "its command went");
      const it = await item(out.item_id);
      assert.deepEqual([it.params.queued, it.params.open_cmd_seqs.length], [undefined, 1], `noted by the repair: ${JSON.stringify(it.params)}`);
      // The same call again in this turn sends nothing more.
      const again = await tools.workSend(turn, { item_id: String(out.item_id), send_now: true });
      assert.equal(again.dispatch, "already_sent", JSON.stringify(again));
      assert.deepEqual([(await prompted(cid)).length, (await typedInto(cid)).length], [1, 1]);
    } finally { await undo(); }
  });

  test("D43h the same when the repair fails too: the call made again sends the same command into the session it first went to, which is noted then", async () => {
    const alice = await w.user("alice");
    const { cid, out, turn } = await waitingTask(alice);
    const undo = await failNoting("d43h", 2);
    try {
      await assert.rejects(tools.workSend(turn, { item_id: String(out.item_id), send_now: true }), /d43h injected/);
      assert.equal((await prompted(cid)).length, 1, "its command went");
      const stale = await item(out.item_id);
      assert.deepEqual([stale.params.queued, stale.params.open_cmd_seqs.length], ["in_terminal", 0], "and is not noted: the task still reads as queued");
      const again = await tools.workSend(turn, { item_id: String(out.item_id), send_now: true });
      assert.equal(again.dispatch, "sent", JSON.stringify(again));
      assert.deepEqual([(await prompted(cid)).length, (await typedInto(cid)).length], [1, 1], "the same command, and no second session for the terminal's conversation");
      const it = await item(out.item_id);
      assert.deepEqual([it.params.queued, it.params.open_cmd_seqs.length], [undefined, 1]);
    } finally { await undo(); }
  });

  test("D43i the same, when the turn ended before the command was noted: the end is read when it is noted, and the task is answered", async () => {
    const alice = await w.user("alice");
    await w.subscribe("alice");
    const { cid, out, turn } = await waitingTask(alice);
    const undo = await failNoting("d43i", 2);
    try {
      await assert.rejects(tools.workSend(turn, { item_id: String(out.item_id), send_now: true }), /d43i injected/);
      const [went] = await prompted(cid);
      assert.ok(went, "its command went");
      // The terminal runs it and ends the turn before anything noted the command: the task does not read that session's events yet.
      await collect(cid);
      await events("alice", cid, String(went!.session_id), [chunk("1.2.1 发好了"), ["turn_end", { stopReason: "end_turn", cmd_seq: Number(went!.cmd_seq) }]]);
      assert.equal((await item(out.item_id)).board_state, "in_progress", "the end went by unread");
      const again = await tools.workSend(turn, { item_id: String(out.item_id), send_now: true });
      assert.equal(again.dispatch, "sent", JSON.stringify(again));
      const done = await until("the task is answered", () => item(out.item_id), (r) => r.board_state === "done");
      assert.equal(done.outcome, "answered");
      assert.equal((await prompted(cid)).length, 0, "nothing more was sent (the first was collected)");
    } finally { await undo(); }
  });
  test("D43k a stop that comes while the failed send is being repaired waits for the seat's lock, finds the command noted, and cancels it", async () => {
    const alice = await w.user("alice");
    const { cid, out, turn } = await waitingTask(alice);
    const { db } = await import("../src/infra/db.js");
    const gate = await db.pool.connect();
    // The first noting of the task fails; the repair's noting then waits at a gate the test holds, so the stop can be sent while it does.
    await w.q("CREATE SEQUENCE IF NOT EXISTS d43k_seq");
    await w.q(`CREATE OR REPLACE FUNCTION d43k_fn() RETURNS trigger AS $$
      DECLARE n bigint;
      BEGIN
        IF NEW.source = 'remote' AND NEW.kind = 'progress' THEN
          n := nextval('d43k_seq');
          IF n = 1 THEN RAISE EXCEPTION 'd43k injected'; END IF;
          IF n = 2 THEN PERFORM pg_advisory_lock(7431); PERFORM pg_advisory_unlock(7431); END IF;
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`);
    await w.q("CREATE TRIGGER d43k_trg BEFORE INSERT ON claw_work_item_events FOR EACH ROW EXECUTE FUNCTION d43k_fn()");
    const waiting = async () => Number((await w.q(
      "SELECT COUNT(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())",
    ))[0].n);
    try {
      await gate.query("SELECT pg_advisory_lock(7431)");
      const sending = tools.workSend(turn, { item_id: String(out.item_id), send_now: true });
      sending.catch(() => undefined);
      await until("the repair waits at the gate", waiting, (n) => n >= 1);
      assert.equal((await prompted(cid)).length, 1, "the command went");
      const stopping = tools.workStop(await userTurn(alice, "不要了"), { item_id: String(out.item_id), reason: "not needed" });
      stopping.catch(() => undefined);
      await until("the stop waits for the seat's lock", waiting, (n) => n >= 2);
      const early = await Promise.race([stopping.then(() => "stopped"), new Promise((r) => setTimeout(() => r("waiting"), 300))]);
      assert.equal(early, "waiting", "the stop cannot come between the queued command and its noting");
      await gate.query("SELECT pg_advisory_unlock(7431)");
      assert.equal(((await sending) as Recorded).dispatch, "sent", "the repair noted it, so the send is answered as sent");
      await stopping;
      const it = await item(out.item_id);
      assert.deepEqual([it.board_state, it.outcome], ["done", "stopped"], "stopped, and not opened again by the repair");
      assert.equal((await w.q("SELECT 1 FROM claw_remote_commands WHERE connector_id = $1 AND type = 'cancel'", [cid])).length, 1,
        "the stop found the command noted, and cancelled it");
    } finally {
      await gate.query("SELECT pg_advisory_unlock_all()").catch(() => undefined);
      gate.release();
      await w.q("DROP TRIGGER IF EXISTS d43k_trg ON claw_work_item_events");
      await w.q("DROP FUNCTION IF EXISTS d43k_fn()");
      await w.q("DROP SEQUENCE IF EXISTS d43k_seq");
    }
  });
  test("D43j a stop of a task whose command was queued but never noted cancels it, by the id it was sent with", async () => {
    const alice = await w.user("alice");
    const { cid, out, turn } = await waitingTask(alice);
    const undo = await failNoting("d43j", 2);
    try {
      await assert.rejects(tools.workSend(turn, { item_id: String(out.item_id), send_now: true }), /d43j injected/);
      assert.equal((await prompted(cid)).length, 1, "its command went");
      const stale = await item(out.item_id);
      assert.deepEqual([stale.params.queued, stale.params.open_cmd_seqs.length], ["in_terminal", 0], "and is not noted");
      assert.match(String(stale.params.sending_cmd), /^errand:/, "the id it was sent with is kept");
      const cancels = async () => (await w.q("SELECT 1 FROM claw_remote_commands WHERE connector_id = $1 AND type = 'cancel'", [cid])).length;
      assert.equal(await cancels(), 0);
      await tools.workStop(await userTurn(alice, "不要了"), { item_id: String(out.item_id), reason: "not needed" });
      assert.deepEqual([(await item(out.item_id)).board_state, (await item(out.item_id)).outcome], ["done", "stopped"]);
      assert.equal(await cancels(), 1, "the stop found the command it was not told of, and cancelled it");
    } finally { await undo(); }
  });

  test("D48 the sweep reads the end of a turn that its task missed, once the task has been quiet for a minute", async () => {
    const alice = await w.user("alice");
    await w.subscribe("alice");
    const cid = await machine("alice", "devbox", [claude(), terminal(1, "idle")]);
    const seatId = await terminalSeat(cid);
    const out = await create(await userTurn(alice, "发布"), `seat:${seatId}`, "发布 1.2.1", "按发布流程发 1.2.1");
    assert.equal(out.dispatch, "sent", JSON.stringify(out));
    const running = await item(out.item_id);
    const [went] = await prompted(cid);
    assert.ok(went);
    await collect(cid);
    // The pass that applies the end fails once (the task's row cannot take the end it records): the post is acknowledged, the pass rolls
    // back, and the task still reads as running with its cursor before the end.
    await w.q("CREATE SEQUENCE IF NOT EXISTS d48_seq");
    await w.q(`CREATE OR REPLACE FUNCTION d48_fn() RETURNS trigger AS $$
      BEGIN IF NEW.params ? 'report_due' AND nextval('d48_seq') = 1 THEN RAISE EXCEPTION 'd48 injected'; END IF; RETURN NEW; END
      $$ LANGUAGE plpgsql`);
    await w.q("CREATE TRIGGER d48_trg BEFORE UPDATE ON claw_work_items FOR EACH ROW EXECUTE FUNCTION d48_fn()");
    try {
      await events("alice", cid, String(running.params.session_id), [chunk("1.2.1 发好了"), ["turn_end", { stopReason: "end_turn", cmd_seq: Number(went!.cmd_seq) }]]);
      assert.equal((await item(out.item_id)).board_state, "in_progress", "the end was not applied");
      // Quiet for under a minute: left to the next post. Quiet for longer: the sweep reads it.
      await dispatch.runErrandSweep("alice");
      assert.equal((await item(out.item_id)).board_state, "in_progress", "not yet");
      await holdingSeat(seatId, async () => { await w.q("UPDATE claw_work_items SET updated_at = NOW() - interval '2 minutes' WHERE item_id = $1", [out.item_id]); });
      await dispatch.runErrandSweep("alice");
      const done = await until("the end is read", () => item(out.item_id), (r) => r.board_state === "done");
      assert.equal(done.outcome, "answered");
    } finally {
      await w.q("DROP TRIGGER IF EXISTS d48_trg ON claw_work_items");
      await w.q("DROP FUNCTION IF EXISTS d48_fn()");
      await w.q("DROP SEQUENCE IF EXISTS d48_seq");
    }
  });
  test("D43l a repaired send is answered as sent whether the task still runs or its turn already ended, and not while it still waits", () => {
    const sid = "5ec00000-0000-4000-8000-000000000043";
    assert.equal(dispatch.notedSession({ queued: undefined, session_id: sid }), sid, "noted, running or ended");
    assert.equal(dispatch.notedSession({ queued: "in_terminal", session_id: "" }), null, "never noted: still waiting");
    assert.equal(dispatch.notedSession({ queued: "in_terminal", session_id: sid }), null, "waiting again");
    assert.equal(dispatch.notedSession({ queued: undefined, session_id: "" }), null, "no session");
    assert.equal(dispatch.notedSession(undefined), null);
  });
  test("D44h a task behind another of its seat's queue is not offered a send now, by its status or the stuck line: only the head is", async () => {
    const alice = await w.user("alice");
    await w.subscribe("alice");
    const MIN = 60_000;
    const cid = await machine("alice", "devbox", [claude(), terminal(5 * 3600, "working")]);
    const seatId = await terminalSeat(cid);
    const first = await create(await userTurn(alice, "任务一"), `seat:${seatId}`, "任务一", "做一");
    const second = await create(await userTurn(alice, "任务二"), `seat:${seatId}`, "任务二", "做二");
    assert.deepEqual([first.queued_reason, second.queued_reason, second.position], ["in_terminal", "in_terminal", 2], JSON.stringify(second));
    const listed = (await role.routerManifest("alice"));
    const headLine = prompts.formatManifestLine(listed.find((m) => m.itemId === first.item_id)!, new Date(Date.now() + 31 * MIN));
    const secondLine = prompts.formatManifestLine(listed.find((m) => m.itemId === second.item_id)!, new Date(Date.now() + 31 * MIN));
    assert.match(headLine, /can be typed into it now: work_send with send_now/, headLine);
    assert.match(secondLine, new RegExp(`it waits behind #${first.seq} of that seat, which go first`), secondLine);
    assert.doesNotMatch(secondLine, /send_now types the task in|looks wrong/, secondLine);
    // Over half an hour, the transcript untouched: the head is said to look stuck, and the one behind it is not.
    await dispatch.runErrandSweep("alice", Date.now() + 31 * MIN);
    const told = (await notices()).filter((n) => /看起来不对/.test(String(n.text)));
    assert.deepEqual(told.map((n) => n.remote.item_seq), [first.seq], JSON.stringify(told));
  });
});
