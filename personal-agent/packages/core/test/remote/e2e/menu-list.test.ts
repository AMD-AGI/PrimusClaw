// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

// What the lists show first: what the person can use now, each once and by its name. The rest is behind "Earlier sessions".
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { ALICE, type RemoteWorld, Script, remoteWorld } from "../../../../../test-support/remote-world.js";
import type { FakeCommand, FakeRemote } from "../../../../../test-support/remote-fake.js";
import { AAD, seen } from "./helpers.js";
import { type Json, Watching, agentsCard, buttonsIn, dataOf, press, starts, tap, textsIn, titles } from "./menu.js";

const CONNECT = "Connect (the terminal keeps working)";
const DISCONNECT = "Disconnect (the terminal keeps it)";
const HOUR = 3600;
const DAY = 86_400;

/** The two agents a machine's connector reports for one Claude Code: the one that starts sessions, the one that lists its own. */
const AGENTS = [
  ["claude", "claude", "Claude Code (dev pod, /home/me/work)"],
  ["claude-sessions", "attach", "Claude Code (dev pod, /home/me/work) (existing sessions)"],
] as const;

const nowOf = (w: RemoteWorld): number => w.test.clock.epochMs() / 1000;

/** A conversation a terminal has open, whose terminal can be typed into. */
const open = (w: RemoteWorld, ref: string, title: string, ago: number, more: Json = {}): Json => ({
  ref,
  title,
  cwd: "/home/me",
  updated_at: nowOf(w) - ago,
  state: "live",
  input: "terminal",
  activity: "idle",
  ...more,
});

/** One whose process has ended. */
const ended = (w: RemoteWorld, ref: string, title: string, ago: number, more: Json = {}): Json => ({
  ref,
  title,
  cwd: "/home/me",
  updated_at: nowOf(w) - ago,
  state: "idle",
  ...more,
});

/** Four terminals open, between them what ran and ended: one prompt from a script, a conversation of last week. */
const conversations = (w: RemoteWorld): Json[] => [
  open(w, "ref-api", "api", 5, { activity: "working" }),
  open(w, "ref-infra", "infra", 30),
  ended(w, "ref-script", "Read the notes in the inbox and answer them", 60),
  open(w, "ref-mesh", "mesh", 2400),
  ended(w, "ref-weekly", "weekly report", 5 * DAY),
  open(w, "ref-search", "search", 43 * HOUR),
];

function machine(w: RemoteWorld, name: string, resumable: Json[], options: { online?: boolean; seen?: string } = {}) {
  const claude = {
    roots: ["/home/me/work"],
    modes: ["default", "bypassPermissions"],
    ask_mode: "bypassPermissions",
    unattended: true,
    unattended_allowed: true,
  };
  return w.server.addConnector(ALICE, name, AGENTS, {
    online: options.online ?? true,
    lastSeenAt: options.seen ?? null,
    version: "0.3.20",
    caps: { claude, "claude-sessions": { watch_live: true, terminal_input: true, takeover: true, resumable } },
  });
}

/** A session of this chat's from before: on conversation `ref` of the machine's (none: one the chat started). */
function joined(w: RemoteWorld, cid: string, ref: string, title: string, options: Json = {}): string {
  const agent = ref ? "claude-sessions" : "claude";
  const sid = w.server.addSession(ALICE, cid, agent, { cwd: "/home/me", ...options });
  w.test.store.remoteSessionNames.nameRemoteSession(AAD, sid, { title, conversationRef: ref });
  return sid;
}

/** A connector that types what it is sent into the terminal that has the conversation open; a turn there does not end. */
class Terminal extends Script {
  protected override async handle(srv: FakeRemote, cmd: FakeCommand): Promise<void> {
    if (cmd.type !== "session.new") return;
    const ref = cmd.body["resume_ref"];
    await srv.emit(cmd.session_id, "session_started", {
      acp_session_id: typeof ref === "string" ? ref : "acp-1",
      attached: true,
      live_terminal: true,
      input: "terminal",
      modes: [],
      currentMode: null,
    });
  }
}

/** How often the card says `words`. */
const count = (card: Json, words: string): number => textsIn(card).join("\n").split(words).length - 1;
const connects = (card: Json): unknown[] =>
  buttonsIn(card)
    .filter((b) => b["title"] === CONNECT)
    .map((b) => dataOf(b)["resume"] ?? dataOf(b)["session_id"]);
const lastCard = (w: RemoteWorld): Json => {
  const card = w.cards().at(-1);
  assert.ok(card);
  return card;
};
const attachedTo = (w: RemoteWorld): string => w.test.store.remoteState.attachedRemote(AAD)?.sessionId ?? "";

for (const how of ["/agents", "/agent sessions"]) {
  test(`${how} lists each conversation a terminal has open, once and by its name, and nothing that is over`, () =>
    remoteWorld(async (w) => {
      const cid = machine(w, "dev-pod", conversations(w));
      const left = joined(w, cid, "ref-mesh", "mesh"); // (left without disconnecting)
      joined(w, cid, "ref-mesh", "mesh"); // (a second one on the same terminal)
      joined(w, cid, "", "", { updatedAt: seen(50 * DAY) }); // (started here weeks ago)
      const gone = machine(w, "old-laptop", [open(w, "ref-old", "gone with its machine", 10)]);
      joined(w, gone, "ref-old", "gone with its machine");
      w.server.connector(gone).revoked = true;
      await w.say(how);
      const card = lastCard(w);
      const texts = textsIn(card).join("\n");
      for (const name of ["api", "infra", "mesh", "search"])
        assert.equal(textsIn(card).filter((t) => t.includes(name) && !t.includes("dev pod")).length, 1, texts);
      assert.deepEqual(connects(card), ["ref-api", "ref-infra", left, "ref-search"]);
      assert.match(texts, /Working · api/u);
      for (const over of ["Read the notes", "weekly report", "gone with its machine", "New conversation", "days ago"])
        assert.equal(count(card, over), 0, `${over} in ${texts}`);
      assert.deepEqual(
        titles(card).filter((t) => ["Take over", "Hide", "Attach", "Switch to it", "Close", DISCONNECT].includes(t)),
        [],
      );
      assert.ok(titles(card).includes("Earlier sessions (3)"), titles(card).join(", "));
      assert.equal(count(card, "once connected, what you send here is typed"), 1, "what connecting does is said once"); // (not under every one)
    }));
}

test("a machine that is down says since when, in the person's time zone, and lists nothing", () =>
  remoteWorld(async (w) => {
    machine(w, "dev-pod", [open(w, "ref-api", "api", 5)]);
    const down = machine(w, "gpu-pod", [open(w, "ref-gpu", "training", 5)], {
      online: false,
      seen: "2026-12-27T20:42:11Z",
    });
    joined(w, down, "", "tuning");
    for (const how of ["/agents", "/agent sessions"]) {
      await w.say(how);
      const texts = textsIn(lastCard(w));
      assert.ok(texts.includes("**gpu-pod** (offline, last seen 12-28 04:42)"), texts.join("\n"));
      assert.equal(texts.filter((t) => /training|tuning/u.test(t)).length, 0, texts.join("\n"));
    }
  }));

test("the conversation the chat is connected to is listed once, by its name, with the one way to leave it", () =>
  remoteWorld(async (w) => {
    machine(w, "dev-pod", conversations(w));
    w.server.onCommand = new Terminal().hook;
    await press(w, await agentsCard(w), CONNECT);
    const card = await agentsCard(w);
    const rows = textsIn(card).filter((t) => t.includes("api"));
    assert.deepEqual(rows, ["1. ⏳ Working · **api** · me · dev-pod (attached)"]);
    assert.deepEqual(connects(card), ["ref-infra", "ref-mesh", "ref-search"]);
    assert.deepEqual(
      buttonsIn(card)
        .filter((b) => dataOf(b)["session_id"] === attachedTo(w))
        .map((b) => b["title"]),
      [DISCONNECT], // (its terminal works on a turn of its own: `stop-card.test.ts`)
    );
    await w.say("/agent sessions");
    const sessions = textsIn(lastCard(w)).filter((t) => t.includes("api"));
    assert.deepEqual(sessions, ["1. ⏳ Working · **api** · /home/me · just now (current)"]);
    assert.deepEqual(connects(lastCard(w)), ["ref-infra", "ref-mesh", "ref-search"]);
  }));

test("Disconnect while the terminal is at work leaves it at work and the list is there again; a second press says so", () =>
  remoteWorld(
    async (w) => {
      const cid = machine(w, "dev-pod", conversations(w));
      w.server.onCommand = new Terminal().hook;
      await press(w, await agentsCard(w), CONNECT);
      const sid = attachedTo(w);
      const copy = joined(w, cid, "ref-api", "api"); // (another session of this chat's on the same terminal)
      await w.send("run the tests");
      await w.until(() => w.server.commandsOf("prompt").length === 1);
      await w.send("/agents");
      const list = lastCard(w);
      await w.click(tap(list, DISCONNECT));
      assert.equal(attachedTo(w), "");
      assert.deepEqual(w.server.commandsOf("cancel"), [], "the terminal is not interrupted");
      assert.deepEqual(
        w.server.commandsOf("close").map((c) => c.session_id),
        [sid, copy],
      );
      const after = lastCard(w);
      const lead = textsIn(after).find((t) => t.startsWith("Disconnected from")) ?? "";
      assert.match(lead, /^Disconnected from “api”\./u, textsIn(after).join("\n"));
      assert.match(lead, /goes on in the terminal/u);
      assert.deepEqual(connects(after), ["ref-api", "ref-infra", "ref-mesh", "ref-search"]);

      const closes = w.server.commandsOf("close").length;
      await w.click(tap(list, DISCONNECT)); // (the old card)
      assert.ok(textsIn(lastCard(w)).some((t) => t.startsWith("Disconnected from “api”.")));
      assert.equal(w.server.commandsOf("close").length, closes);
    },
    { direct: true },
  ));

test("Disconnect with other sessions on the same terminal says once that it is disconnected, and not that a session ended", () =>
  remoteWorld(
    async (w) => {
      const cid = machine(w, "dev-pod", conversations(w));
      const terminal = new Terminal();
      w.server.onCommand = terminal.hook;
      await press(w, await agentsCard(w), CONNECT);
      const sid = attachedTo(w);
      const copy = joined(w, cid, "ref-api", "api");
      await w.say("/agents");
      const before = w.surface.outbox.length;
      w.server.onCommand = async (srv, cmd) => {
        if (cmd.type !== "close") return terminal.hook(srv, cmd);
        // (the machine closes the first one, and says so, while the other is being closed)
        if (cmd.session_id === copy) await sleep(300);
        else void sleep(50).then(() => srv.emit(cmd.session_id, "session_closed", { reason: "closed" }));
      };
      await w.click(tap(lastCard(w), DISCONNECT));
      await w.idle();
      assert.deepEqual(
        w.server.commandsOf("close").map((c) => c.session_id),
        [sid, copy],
      );
      const told = w.surface.outbox.slice(before).flatMap((r) => ("message" in r ? [r.message.body] : []));
      assert.deepEqual(
        told.filter((b) => b.type !== "view"),
        [],
        "the list says it, and nothing else",
      );
      assert.ok(textsIn(lastCard(w)).some((t) => t.startsWith("Disconnected from “api”.")));
    },
    { direct: true },
  ));

test("a Disconnect that Claw does not take leaves the chat connected, still hearing the terminal", () =>
  remoteWorld(
    async (w) => {
      machine(w, "dev-pod", conversations(w));
      w.server.onCommand = new Terminal().hook;
      await press(w, await agentsCard(w), CONNECT);
      const sid = attachedTo(w);
      await w.send("run the tests");
      await w.until(() => w.server.commandsOf("prompt").length === 1);
      await w.send("/agents");
      w.server.failOn("POST", `/sessions/${sid}/commands`, 503);
      await w.click(tap(lastCard(w), DISCONNECT));
      assert.equal(attachedTo(w), sid);
      assert.equal(count(lastCard(w), "Disconnected"), 0);
      w.server.fail.clear();
      await w.server.say(sid, "All 40 tests passed.");
      await w.server.end(sid);
      await w.until(() => w.said().some((t) => t.includes("All 40 tests passed.")));
    },
    { direct: true },
  ));

test("the way back after leaving is to the same terminal, by its name", () =>
  remoteWorld(
    async (w) => {
      const cid = machine(w, "dev-pod", conversations(w));
      joined(w, cid, "ref-mesh", "mesh"); // (another one left open here before)
      w.server.onCommand = new Terminal().hook;
      await press(w, await agentsCard(w), CONNECT, { nth: 1 });
      const sid = attachedTo(w);
      await w.say("/agent detach");
      const said = w.surface.outbox.at(-1);
      const replies = said !== undefined && "message" in said ? (said.message.suggestions ?? []) : [];
      assert.deepEqual(replies, [{ title: "Back to infra", value: "/agent attach ref-infra" }]);
      await w.say(replies[0]?.value ?? "");
      assert.equal(attachedTo(w), sid);

      // once disconnected, it is that conversation again, not the last one that ended
      await w.say("/agents");
      await w.click(tap(lastCard(w), DISCONNECT));
      await w.say("/agent attach ref-infra");
      assert.equal(starts(w).at(-1)?.["resume_ref"], "ref-infra");
      assert.notEqual(attachedTo(w), "");
    },
    { direct: true },
  ));

test("Earlier sessions: what is over can be taken up again, hidden and shown again, and the card is itself again after each", () =>
  remoteWorld(async (w) => {
    const cid = machine(w, "dev-pod", conversations(w));
    const quiet = joined(w, cid, "", "fix the parser", { updatedAt: seen(50 * DAY) });
    w.server.onCommand = new Script().hook;
    const list = await agentsCard(w);
    assert.equal(textsIn(list).filter((t) => t.includes("fix the parser")).length, 0);
    let card = await press(w, list, "Earlier sessions (3)");
    let texts = textsIn(card);
    assert.equal(texts[0], "🗂️ Earlier sessions on dev-pod");
    for (const name of ["fix the parser", "Read the notes in the inbox and answer them", "weekly report"])
      assert.equal(texts.filter((t) => t === name).length, 1, texts.join("\n"));
    assert.deepEqual(titles(card), [
      ...["Attach", "Close"],
      ...["Take over", "Hide", "Take over", "Hide"],
      ...["Hide these 2 earlier conversations", "Back to the list"],
    ]);

    card = await press(w, card, "Hide");
    texts = textsIn(card);
    assert.equal(texts[0], "🗂️ Earlier sessions on dev-pod", "the card it was pressed on is there again");
    assert.equal(count(card, "Read the notes"), 0);
    assert.ok(titles(card).includes("Show hidden sessions"));
    const old = card;
    card = await press(w, card, "Close");
    assert.equal(w.server.session(quiet).status, "closed");
    assert.equal(count(card, "fix the parser"), 0);
    card = await press(w, card, "Hide"); // (the last one: nothing earlier is left, so it is the list)
    assert.ok(
      textsIn(card).some((t) => t.includes("Your agents")),
      textsIn(card).join("\n"),
    );
    assert.equal(titles(card).filter((t) => t.startsWith("Earlier sessions")).length, 0);

    // presses on the card from before: each is answered with what is so now
    card = await press(w, old, "Take over");
    assert.ok(
      textsIn(card).some((t) => t.includes("not on the agent's list any more")),
      textsIn(card).join("\n"),
    );
    card = await press(w, old, "Close");
    assert.ok(
      textsIn(card).some((t) => t.includes("closed already")),
      textsIn(card).join("\n"),
    );

    card = await press(w, card, "Show hidden sessions");
    await press(w, card, "Unhide all");
    card = await press(w, await agentsCard(w), "Earlier sessions (2)");
    await press(w, card, "Take over", { nth: 1 });
    assert.equal(starts(w).at(-1)?.["resume_ref"], "ref-weekly");

    // the machine goes down under the card
    w.server.connector(cid).online = false;
    card = await press(w, old, "Back to the list");
    assert.equal(titles(card).filter((t) => t.startsWith("Earlier sessions")).length, 0);
  }));

test("a run of one prompt that is still going is not a terminal's: it is behind Earlier sessions, and says it is running", () =>
  remoteWorld(async (w) => {
    machine(w, "dev-pod", [
      open(w, "ref-api", "api", 5),
      open(w, "ref-script", "Read the notes", 1, { one_shot: true, input: null, activity: "working" }),
      ended(w, "ref-before", "Write the summary", 60, { one_shot: true }),
    ]);
    const card = await agentsCard(w);
    assert.deepEqual(connects(card), ["ref-api"]);
    assert.equal(count(card, "Read the notes") + count(card, "Write the summary"), 0);
    const earlier = await press(w, card, "Earlier sessions (2)");
    const texts = textsIn(earlier);
    assert.ok(texts.includes("Runs of a single prompt (no terminal):"), texts.join("\n"));
    assert.ok(texts.includes("still running"), texts.join("\n"));
    // (and the agent's name never means one of them)
    w.server.onCommand = new Terminal().hook;
    await w.say("/agent attach dev-pod/claude-sessions");
    assert.equal(starts(w).at(-1)?.["resume_ref"], "ref-api");
  }));

test("when the machine cannot tell what is open, the card says so and offers nothing to connect to", () =>
  remoteWorld(async (w) => {
    machine(w, "dev-pod", [
      ended(w, "ref-a", "api", 5, { state: "unknown" }),
      ended(w, "ref-b", "infra", 5, { state: "unknown" }),
    ]);
    const card = await agentsCard(w);
    assert.equal(count(card, "Cannot tell right now"), 1, textsIn(card).join("\n"));
    assert.equal(count(card, "infra"), 0);
    const earlier = await press(w, card, "Earlier sessions (2)");
    assert.deepEqual(titles(earlier), ["Hide", "Hide", "Back to the list"]);
  }));

/** What each request to hide asks for, from now on. */
function hides(w: RemoteWorld): Json[] {
  const asked: Json[] = [];
  const answer = w.server.setHidden.bind(w.server);
  w.server.setHidden = (user, cid, body) => {
    asked.push(body);
    return answer(user, cid, body);
  };
  return asked;
}

test("Earlier sessions lists the newest that fit in a card and how many more there are, and Hide these hides those", () =>
  remoteWorld(async (w) => {
    const agents = ["a", "b", "c"].map((id) => [id, "attach", `Claude Code ${id}`] as const);
    const caps = Object.fromEntries(
      ["a", "b", "c"].map((id, i) => {
        const rows = Array.from({ length: 12 }, (_, n) =>
          ended(w, `ref-${id}${String(n)}`, `${id}${String(n)}`, 3 * DAY + n * 60 + i),
        );
        return [id, { watch_live: true, resumable: rows }];
      }),
    );
    const cid = w.server.addConnector(ALICE, "dev-pod", agents, { version: "0.3.21", caps });
    for (let n = 0; n < 15; n += 1) {
      const sid = w.server.addSession(ALICE, cid, "a", { cwd: "/home/me", updatedAt: seen((n < 3 ? 2 : 50) * DAY) });
      w.test.store.remoteSessionNames.nameRemoteSession(AAD, sid, { title: `s${String(n)}`, conversationRef: "" });
    }
    let card = await press(w, await agentsCard(w), "Earlier sessions (51)");
    const listed = textsIn(card).filter((t) => /^[abcs]\d+$/u.test(t));
    const newest = ["a0", "a1", "a2", "a3", "b0", "b1", "b2", "b3", "c0", "c1", "c2", "c3"];
    assert.deepEqual([...listed].sort(), [...newest, "s0", "s1", "s2"]);
    assert.ok(textsIn(card).includes("36 older sessions not shown."), textsIn(card).join("\n"));

    const asked = hides(w);
    card = await press(w, card, "Hide these 12 earlier conversations");
    assert.deepEqual(asked, [{ refs: newest.map((t) => `ref-${t}`), hidden: true }]);
    assert.equal(count(card, "Hid 12 conversations"), 1);
    assert.equal(textsIn(card)[0], "🗂️ Earlier sessions on dev-pod", "the next ones are listed");
    assert.ok(textsIn(card).includes("a4") && !textsIn(card).includes("a3"), textsIn(card).join("\n"));
  }));

test("Hide these leaves alone what its card did not list, and what a terminal has opened since", () =>
  remoteWorld(async (w) => {
    const [shared, back, over, last] = ["ref-shared", "ref-back", "ref-over", "ref-last"];
    // two agents report the directory; the first cannot see that a terminal has a conversation open
    const rows = [
      ended(w, shared, "api", 60),
      ended(w, back, "mesh", 60),
      ended(w, over, "infra", 60),
      ended(w, last, "docs", 60),
    ];
    const second = [open(w, shared, "api", 60), ended(w, over, "infra", 60)];
    const agents = [
      ["claude-sessions", "attach", "Claude Code"],
      ["other-sessions", "attach", "Claude Code (other)"],
    ] as const;
    const caps = { watch_live: true, terminal_input: true };
    const cid = w.server.addConnector(ALICE, "dev-pod", agents, {
      version: "0.3.21",
      caps: { "claude-sessions": { ...caps, resumable: rows }, "other-sessions": { ...caps, resumable: second } },
    });
    joined(w, cid, back, "mesh"); // (its terminal is gone, the session on it is listed first)
    const card = await press(w, await agentsCard(w), "Earlier sessions (2)");
    const before = titles(card).find((t) => t.startsWith("Hide these")) ?? "";
    assert.equal(before, "Hide these 2 earlier conversations");
    second.push(open(w, last, "docs", 1)); // (somebody opens it before the press)
    const asked = hides(w);
    await press(w, card, before);
    assert.deepEqual(asked, [{ refs: [over], hidden: true }]);
  }));

for (const how of ["/agents", "/agent sessions"]) {
  test(`${how} lists the newest terminals that fit in a card, the ones that wait for their person first of all`, () =>
    remoteWorld(async (w) => {
      for (const m of ["a", "b", "c"]) {
        const rows = Array.from({ length: 12 }, (_, n) => open(w, `ref-${m}${String(n)}`, `${m}${String(n)}`, n * 60));
        if (m === "c") rows[11] = { ...rows[11], activity: "waiting" };
        machine(w, `pod-${m}`, rows);
      }
      await w.say(how);
      const card = lastCard(w);
      const five = (m: string): string[] => [0, 1, 2, 3, 4].map((n) => `ref-${m}${String(n)}`);
      assert.deepEqual(
        [...connects(card)].sort(),
        [...five("a"), ...five("b"), ...five("c").slice(0, 4), "ref-c11"].sort(),
      );
      const more = "7 more open in a terminal: under Earlier sessions.";
      assert.equal(count(card, more), 3, textsIn(card).join("\n"));
      assert.equal(count(card, "No terminal session is open") + count(card, "No session"), 0);
      assert.equal(titles(card).filter((t) => t === "Earlier sessions (7)").length, 3, titles(card).join("\n"));
    }));
}

test("a terminal the list has no room for is under Earlier sessions, before what no terminal has open, and connects from there", () =>
  remoteWorld(async (w) => {
    const some = (from: number, to: number, one: (n: number) => Json) =>
      Array.from({ length: to - from }, (_, n) => one(from + n));
    const terminal = (n: number): Json => open(w, `ref-t${String(n)}`, `t${String(n)}`, 3 * DAY + n * 60);
    const old = (n: number): Json => ended(w, `ref-e${String(n)}`, `e${String(n)}`, 60 + n);
    const rows = { a: some(0, 12, terminal), b: [...some(12, 17, terminal), ...some(0, 7, old)], c: some(7, 19, old) };
    const agents = ["a", "b", "c"].map((id) => [id, "attach", `Claude Code ${id}`] as const);
    const caps = Object.fromEntries(
      Object.entries(rows).map(([id, resumable]) => [id, { watch_live: true, terminal_input: true, resumable }]),
    );
    w.server.addConnector(ALICE, "dev-pod", agents, { version: "0.3.21", caps });
    const list = await agentsCard(w);
    assert.equal(count(list, "2 more open in a terminal: under Earlier sessions."), 1, textsIn(list).join("\n"));
    const card = await press(w, list, "Earlier sessions (21)");
    const said = textsIn(card);
    assert.deepEqual(connects(card), ["ref-t15", "ref-t16"]);
    assert.ok(said.indexOf("Also open in a terminal:") < said.indexOf("t15"), said.join("\n"));
    assert.ok(said.indexOf("t16") < said.findIndex((t) => t.startsWith("Earlier conversations")), said.join("\n"));
    assert.equal(count(card, "Not sure whether still open"), 0);
    assert.equal(count(card, "6 older sessions not shown."), 1, said.join("\n"));
    const asked = hides(w);
    const hide = titles(card).find((t) => t.startsWith("Hide these")) ?? "";
    assert.equal(hide, "Hide these 13 earlier conversations");
    const next = await press(w, card, hide);
    assert.deepEqual(
      (asked[0]?.["refs"] as string[]).filter((r) => r.startsWith("ref-t")),
      [],
    );
    await press(w, next, CONNECT, { settle: false });
    assert.equal(starts(w).at(-1)?.["resume_ref"], "ref-t15");
  }));

for (const direct of [true, false]) {
  test(`a run of one prompt is watched, and nothing sends the person to a terminal it does not have: ${direct ? "the chat is its window" : "a status card"}`, () =>
    remoteWorld(
      async (w) => {
        const run = open(w, "ref-script", "Read the notes", 1, { one_shot: true, input: null, activity: "working" });
        machine(w, "dev-pod", [run]);
        w.server.onCommand = new Watching().hook;
        const card = await press(w, await agentsCard(w), "Earlier sessions (1)");
        assert.deepEqual(titles(card), ["Watch only", "Back to the list"]);
        await w.click(tap(card, "Watch only"));
        await w.idle();
        assert.equal(starts(w).at(-1)?.["resume_ref"], "ref-script");
        if (direct) assert.match(w.last(), /is running a single prompt: you can watch it here/u);
        await w.say("and the log too");
        assert.match(w.last(), /^It is a run of a single prompt .*; your message was not sent\./u);
        assert.deepEqual(w.server.commandsOf("prompt"), []);
        assert.doesNotMatch(w.said().join("\n"), /tmux|open in a terminal/u);
      },
      { direct },
    ));
}

test("an agent's name does not mean a run of one prompt, also when that is all it has", () =>
  remoteWorld(async (w) => {
    machine(w, "dev-pod", [open(w, "ref-script", "Read the notes", 1, { one_shot: true, input: null })]);
    await w.say("/agent attach dev-pod/claude-sessions");
    assert.deepEqual(starts(w), []);
    assert.match(w.last(), /has no session yet/u);
  }));
