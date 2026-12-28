// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

// A button press that arrives twice (a double tap, or a client that sent it twice), on the real remote agents behind the router, in
// a 1:1 chat that is the agent's window: one new card or text, the pressed card gone, one session. And attaching is idempotent by
// itself, however it is asked for: what the chat is attached to already is kept, with nothing said twice.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { FakeCommand, FakeRemote } from "../../../../../test-support/remote-fake.js";
import { ALICE, Script, USER_A } from "../../../../../test-support/remote-world.js";
import { TWO_AGENTS } from "../../remote/e2e/helpers.js";
import { ATTACH_AGENT, CAPS, type Json, attachCaps, tap } from "../../remote/e2e/menu.js";
import { message } from "../world.js";
import { type Routed, routed } from "./remote-routed.js";

/** A press this long after the same one was handled is meant (`Presses`). */
const LATER_MS = 1_500;
const DIRECT = { remote: { direct: true, botName: "Clawy" } } as const;
const CONNECT = "Connect (the terminal keeps working)";
const NOW_GOES_TO = "→ Your messages now go to dev-pod · 🤖 Claude Code (existing sessions) (`/home/me/work/term`)";

/** A connector whose conversation is open in a terminal that runs what it is sent without asking. */
class InTerminal extends Script {
  /** While set, the connector says nothing of the session it was asked to open. */
  constructor(private readonly held?: Promise<void>) {
    super();
  }

  protected override async handle(srv: FakeRemote, cmd: FakeCommand): Promise<void> {
    if (cmd.type !== "session.new") return super.handle(srv, cmd);
    const started = (): Promise<number> =>
      srv.emit(cmd.session_id, "session_started", {
        acp_session_id: "r-live",
        attached: true,
        live_terminal: true,
        input: "terminal",
        modes: [],
        currentMode: null,
        terminal_mode: "bypassPermissions",
        unattended: true,
      });
    if (this.held === undefined) await started();
    else void this.held.then(started);
  }
}

/** The person's machine: conversations its connector offers, `r-live` open in a terminal it types into. */
function machine(w: Routed, script: Script = new InTerminal()): string {
  const caps = attachCaps(w.rw.test.clock.epochMs() / 1000, { change: { terminal_input: true } });
  const live = (caps["claude-attach"]?.["resumable"] as Json[])[1];
  if (live) live["input"] = "terminal";
  w.rw.server.onCommand = script.hook;
  return w.rw.server.addConnector(ALICE, "dev-pod", ATTACH_AGENT, { caps });
}

/** The card of `/agents`, as the person was sent it. */
async function list(w: Routed): Promise<Json> {
  await w.say("/agents");
  const card = w.rw.cards().at(-1);
  assert.ok(card);
  return card;
}

/** One press as the channel delivers it: an id of its own each time. */
const press = (w: Routed, data: Json, card = "card-1"): Promise<void> =>
  w.r.router.handle(w.rw.asTeamsSendsIt(data, USER_A, card));

/** What went to the chat since `from`: each new card or text, and each message taken away. */
function since(w: Routed, from: number): { posted: string[]; deleted: string[] } {
  const ops = w.rw.operations().slice(from);
  return {
    posted: ops.filter((o) => o.op === "send" || o.op === "post").map((o) => o.text || "<card>"),
    deleted: ops.filter((o) => o.op === "delete").map((o) => o.id),
  };
}

const startsOf = (w: Routed): unknown[] => w.rw.server.commandsOf("session.new").map((c) => c.body["resume_ref"]);
const activeSessions = (w: Routed): number =>
  [...w.rw.server.sessions.values()].filter((s) => s.status === "active").length;

for (const how of ["one after the other", "the second while the first is being handled"] as const) {
  const twice = async (w: Routed, data: Json): Promise<void> => {
    if (how === "one after the other") {
      await press(w, data);
      await press(w, data);
    } else await Promise.all([press(w, data), press(w, data)]);
    await w.rw.idle();
  };

  test(`Refresh, Earlier sessions and Hide that arrive twice give one new list and leave none behind: ${how}`, () =>
    routed(async (w) => {
      machine(w);
      let card = await list(w);
      for (const button of ["Refresh", "Earlier sessions (2)", "Hide"]) {
        const from = w.rw.operations().length;
        await twice(w, tap(card, button));
        card = w.rw.cards().at(-1) ?? {}; // (Hide is on the card of the earlier ones)
        assert.deepEqual(since(w, from), { posted: ["<card>"], deleted: ["card-1"] }, button);
        await w.rw.test.clock.advance(LATER_MS);
      }
    }, DIRECT));

  test(`Connect that arrives twice opens one session and says once where messages go: ${how}`, () =>
    routed(async (w) => {
      machine(w);
      const card = await list(w);
      const from = w.rw.operations().length;
      await twice(w, tap(card, CONNECT));
      assert.deepEqual(startsOf(w), ["r-live"]);
      assert.equal(activeSessions(w), 1);
      const { posted, deleted } = since(w, from);
      assert.equal(posted.length, 1, posted.join(" | "));
      const text = posted[0] ?? "";
      assert.ok(text.startsWith(NOW_GOES_TO), text);
      // (one warning that nothing asks first: the terminal's own, not that and the agent's)
      assert.equal(text.split("⚠️").length, 2, text);
      assert.ok(text.includes("This terminal is in bypass permissions mode"), text);
      assert.deepEqual(deleted, ["card-1"]);
    }, DIRECT));
}

test("a list pressed again after its result has come is refreshed again", () =>
  routed(async (w) => {
    machine(w);
    const card = await list(w);
    const from = w.rw.operations().length;
    await press(w, tap(card, "Refresh"));
    const next = w.rw.operations().at(-2);
    assert.ok(next?.op === "post" && next.card);
    await press(w, tap(next.card, "Refresh"), next.id); // (at once: it is another card)
    await w.rw.test.clock.advance(LATER_MS);
    await press(w, tap(card, "Refresh")); // (the first card, still on a phone that did not redraw)
    assert.deepEqual(since(w, from), {
      posted: ["<card>", "<card>", "<card>"],
      deleted: ["card-1", next.id, "card-1"],
    });
  }, DIRECT));

for (const [how, again] of [
  ["Connect on another copy of the list", (w: Routed, card: Json) => press(w, tap(card, CONNECT), "card-2")],
  ["/agent attach with the conversation's ref", (w: Routed) => w.say("/agent attach r-live")],
  ["Attach on its session", (w: Routed) => press(w, sessionTap(w, "attach"), "card-2")],
  ["/agent attach with its session's id", (w: Routed) => w.say(`/agent attach ${w.attachedSession() ?? ""}`)],
] as const) {
  test(`asked for again, what the chat is attached to is kept: no command, one short line: ${how}`, () =>
    routed(async (w) => {
      machine(w);
      const card = await list(w);
      await press(w, tap(card, CONNECT));
      await w.rw.idle();
      const sid = w.attachedSession();
      const from = w.rw.operations().length;
      const commands = w.rw.server.commands.length;
      await w.rw.test.clock.advance(60_000);
      await again(w, card);
      await w.rw.idle();
      assert.equal(w.attachedSession(), sid);
      assert.deepEqual(w.rw.server.commands.slice(commands), []);
      const { posted, deleted } = since(w, from);
      assert.deepEqual(posted, ["This chat is already connected to dev-pod · 🤖 Claude Code (existing sessions)."]);
      assert.deepEqual(deleted, how.startsWith("/agent") ? [] : ["card-2"]);
    }, DIRECT));
}

/** The data of a button for the attached session, as a list from before it was attached carries it. */
function sessionTap(w: Routed, op: string): Json {
  return { primusclaw: "remote", op, session_id: w.attachedSession() ?? "" };
}

test("asked for again while it is being opened, it is opened once, and only its outcome is said", () =>
  routed(async (w) => {
    let open = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      open = resolve;
    });
    machine(w, new InTerminal(held));
    const card = await list(w);
    const from = w.rw.operations().length;
    await Promise.all([
      press(w, tap(card, CONNECT)),
      press(w, tap(card, CONNECT), "card-2"),
      w.r.router.handle(message("/agent attach r-live")),
    ]);
    assert.deepEqual(since(w, from), { posted: [], deleted: ["card-1", "card-2"] });
    open();
    await w.rw.idle();
    assert.deepEqual(startsOf(w), ["r-live"]);
    const { posted } = since(w, from);
    assert.equal(posted.length, 1, posted.join(" | "));
    assert.ok(posted[0]?.startsWith(NOW_GOES_TO), posted[0]);
  }, DIRECT));

/** A connector that says `words` (events of the session) for a conversation it is asked to open. */
class Says extends Script {
  constructor(private readonly words: readonly (readonly [string, Json])[]) {
    super();
  }

  protected override async handle(srv: FakeRemote, cmd: FakeCommand): Promise<void> {
    if (cmd.type !== "session.new") return super.handle(srv, cmd);
    for (const [type, body] of this.words) await srv.emit(cmd.session_id, type, body);
  }
}

test("a conversation that takes long to join is said to be on its way, once, then where messages go", () =>
  routed(
    async (w) => {
      let open = (): void => undefined;
      const held = new Promise<void>((resolve) => {
        open = resolve;
      });
      machine(w, new InTerminal(held));
      const card = await list(w);
      const from = w.rw.operations().length;
      await press(w, tap(card, CONNECT));
      await w.rw.until(() => since(w, from).posted.length > 0);
      assert.deepEqual(since(w, from).posted, [
        "Connecting to 🤖 Claude Code (existing sessions) on dev-pod (`/home/me/work/term`)… I will say here when it is connected.",
      ]);
      open();
      await w.rw.idle();
      const { posted } = since(w, from);
      assert.equal(posted.length, 2, posted.join(" | "));
      assert.ok(posted[1]?.startsWith(NOW_GOES_TO), posted[1]);
    },
    { remote: { ...DIRECT.remote, watchSeconds: { start: 1, mode: 1 } } },
  ));

test("a conversation that never reports in is not opened again while the machine may still open it, and that is said", () =>
  routed(
    async (w) => {
      machine(w, new Says([]));
      const card = await list(w);
      await press(w, tap(card, CONNECT));
      await w.rw.idle();
      const from = w.rw.operations().length;
      await press(w, tap(card, CONNECT), "card-2");
      await w.rw.idle();
      assert.deepEqual(startsOf(w), ["r-live"]);
      assert.deepEqual(since(w, from), {
        posted: ["The agent has not reported in yet. You can send your message anyway, or `/agent detach`."],
        deleted: ["card-2"],
      });
    },
    { remote: { ...DIRECT.remote, watchSeconds: { start: 0.2, mode: 0.2 } } },
  ));

test("a conversation that could not be opened is asked for again by the next press", () =>
  routed(async (w) => {
    machine(w, new Says([["session_closed", { reason: "cwd_not_found" }]]));
    const card = await list(w);
    const from = w.rw.operations().length;
    await press(w, tap(card, CONNECT));
    await press(w, tap(card, CONNECT));
    await w.rw.idle();
    const { posted } = since(w, from);
    assert.equal(posted.length, 1, posted.join(" | "));
    assert.ok(posted[0]?.endsWith("Your messages still go to Clawy."), posted[0]);
    assert.equal(w.attachedSession(), null);
    w.rw.server.onCommand = new InTerminal().hook;
    await press(w, tap(card, CONNECT), "card-2");
    await w.rw.idle();
    assert.deepEqual(startsOf(w), ["r-live", "r-live"]);
    assert.ok(w.rw.last().startsWith(NOW_GOES_TO), w.rw.last());
  }, DIRECT));

test("a conversation that can only be watched is said to be, in one message", () =>
  routed(async (w) => {
    machine(w, new Says([["session_started", { acp_session_id: "r-live", attached: true, read_only: true }]]));
    const card = await list(w);
    const from = w.rw.operations().length;
    await press(w, tap(card, CONNECT));
    await w.rw.idle();
    assert.deepEqual(since(w, from).posted, [
      "🤖 Claude Code (existing sessions) on dev-pod is open in a terminal: you can watch it here, but not write to it. " +
        "To write from here, open the conversation in tmux, then send /agents and tap Connect (the terminal keeps working).",
    ]);
  }, DIRECT));

/** From now on the first message the chat is sent once a session was asked for is lost: the channel fails it. */
function losesFirstWord(w: Routed): { lost: () => number } {
  const { surface, server } = w.rw;
  const real = surface.conversation.bind(surface);
  let lost = 0;
  const lose = (): boolean => lost === 0 && server.commandsOf("session.new").length > 0 && ++lost === 1;
  surface.conversation = (ref) => {
    const chat = real(ref);
    const { send, post } = { send: chat.send.bind(chat), post: chat.post.bind(chat) };
    chat.send = (m) => (lose() ? Promise.reject(new Error("the channel is away")) : send(m));
    chat.post = (m) => (lose() ? Promise.reject(new Error("the channel is away")) : post(m));
    return chat;
  };
  return { lost: () => lost };
}

for (const direct of [true, false])
  test(`New session that arrives twice opens one, also when the chat could not be told of it (direct: ${String(direct)})`, () =>
    routed(
      async (w) => {
        w.rw.server.onCommand = new Script().hook;
        w.rw.server.addConnector(ALICE, "dev-pod", TWO_AGENTS, { caps: CAPS });
        const card = await list(w);
        const channel = losesFirstWord(w);
        await press(w, tap(card, "New session"));
        await press(w, tap(card, "New session"));
        await w.rw.idle();
        assert.equal(channel.lost(), 1);
        assert.equal(startsOf(w).length, 1);
        assert.equal(activeSessions(w), 1);
        assert.notEqual(w.attachedSession(), null);
      },
      direct ? DIRECT : {},
    ));

test("`/agent new` delivered again after the chat could not be told of its session opens no second one", () =>
  routed(async (w) => {
    w.rw.server.onCommand = new Script().hook;
    w.rw.server.addConnector(ALICE, "dev-pod", TWO_AGENTS, { caps: CAPS });
    const channel = losesFirstWord(w);
    const typed = message("/agent new claude /home/me/work");
    for (let i = 0; i < 2; i++) await w.r.router.handle(typed).catch(() => undefined); // (a failed event is delivered again)
    await w.rw.idle();
    assert.equal(channel.lost(), 1);
    assert.equal(startsOf(w).length, 1);
  }, DIRECT));
