// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

// A chat attached to a conversation open in a terminal shows what is typed there. When Claude Code puts a prompt back into the
// terminal's box (the person pressed Esc before anything came of it) and the person sends an edited one, the terminal shows one
// prompt: the chat takes the first away and shows the second, in order, and never takes away a prompt the agent went on with.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { FakeCommand, FakeRemote } from "../../../../../test-support/remote-fake.js";
import {
  ALICE,
  type Operation,
  type RemoteWorld,
  Script,
  TEST_TIMINGS,
  remoteWorld,
} from "../../../../../test-support/remote-world.js";
import { AAD } from "./helpers.js";
import { ATTACH_AGENT, type Json, agentsCard, attachCaps, press } from "./menu.js";

const CONNECT = { en: "Connect (the terminal keeps working)", zh: "连上（终端照常用）" };
const nowOf = (w: RemoteWorld): number => w.test.clock.epochMs() / 1000;

/** The caps of a connector that types into the terminal of the conversation it holds open (`r-live`). */
function typingCaps(w: RemoteWorld): Record<string, Json> {
  const caps = attachCaps(nowOf(w), { change: { terminal_input: true } });
  const live = ((caps["claude-attach"]?.["resumable"] ?? []) as Json[])[1];
  if (live) live["input"] = "terminal";
  return caps;
}

/** A connector for a conversation a terminal has open: it says so when the chat attaches, and the test says the rest. */
class Terminal extends Script {
  protected override async handle(srv: FakeRemote, cmd: FakeCommand): Promise<void> {
    if (cmd.type !== "session.new") return super.handle(srv, cmd);
    await srv.emit(cmd.session_id, "session_started", {
      acp_session_id: "acp-1",
      attached: true,
      live_terminal: true,
      input: "terminal",
      modes: [],
      currentMode: null,
    });
  }
}

async function attached(
  w: RemoteWorld,
  lang: "en" | "zh" = "en",
  script = new Terminal(),
): Promise<{ sid: string; says: (kind: string, update: Json) => Promise<void> }> {
  w.server.addConnector(ALICE, "dev-pod", ATTACH_AGENT, { caps: typingCaps(w) });
  w.server.onCommand = script.hook;
  await press(w, await agentsCard(w), CONNECT[lang]);
  await w.idle();
  const sid = w.test.store.remoteState.attachedRemote(AAD)?.sessionId ?? "";
  assert.ok(sid, w.said().join("\n"));
  return {
    sid,
    says: async (kind, update) => {
      await w.server.emit(sid, kind, { update });
    },
  };
}

/** What a terminal's connector sends for a prompt typed there (`messageId`: the entry's id in the transcript), and for one taken back. */
const typedAt = (text: string, messageId?: string): Json => ({
  sessionUpdate: "user_message_chunk",
  content: { type: "text", text },
  ...(messageId === undefined ? {} : { messageId }),
});
const reply = (text: string): Json => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

const isTyped = (o: Operation): boolean => o.text.includes("Typed in the terminal");
const posts = (w: RemoteWorld): Operation[] => w.operations().filter((o) => o.op === "post" && isTyped(o));
/** The prompts the chat shows now: posted and not deleted. */
const shown = (w: RemoteWorld): string[] => {
  const gone = new Set(
    w
      .operations()
      .filter((o) => o.op === "delete")
      .map((o) => o.id),
  );
  return posts(w)
    .filter((o) => !gone.has(o.id))
    .map((o) => o.text);
};
/** The deletions of messages that showed a typed prompt (the status card the attach replaces is deleted too, and is no prompt). */
const deletes = (w: RemoteWorld): Operation[] => {
  const prompts = new Set(posts(w).map((o) => o.id));
  return w.operations().filter((o) => o.op === "delete" && prompts.has(o.id));
};

test("Esc before output then an edited prompt: the first prompt is taken out of the chat, the second shows, and the reply follows it", () =>
  remoteWorld(async (w) => {
    const { says } = await attached(w);
    await says("user_message_chunk", typedAt("run the linter", "u-1"));
    await w.until(() => posts(w).length === 1);
    const first = posts(w)[0];
    assert.ok(first);
    assert.ok(first.text.includes("run the linter"), first.text);
    // (Claude Code put it back into the box; the person edits and sends it again)
    await says("user_message_retracted", { messageId: "u-1" });
    await w.until(() => deletes(w).length === 1);
    await says("user_message_chunk", typedAt("run the linter and the tests", "u-2"));
    await says("agent_message_chunk", reply("Lint is clean."));
    await w.until(() => w.said().some((t) => t.includes("Lint is clean.")));
    assert.deepEqual(
      deletes(w).map((o) => o.id),
      [first.id],
      "the message that showed the first prompt, and nothing else",
    );
    const shownNow = shown(w);
    assert.equal(shownNow.length, 1, shownNow.join(" | "));
    assert.ok(shownNow[0]?.includes("run the linter and the tests"));
    // order: the first prompt, its removal, the second prompt, then its reply
    const prompts = new Set(posts(w).map((o) => o.id));
    const said = w
      .operations()
      .map((o) =>
        o.op === "delete"
          ? prompts.has(o.id)
            ? "delete"
            : ""
          : o.text.includes("Lint is clean.")
            ? "reply"
            : isTyped(o)
              ? `typed ${o.text.includes("and the tests") ? "2" : "1"}`
              : "",
      );
    assert.deepEqual(said.filter(Boolean), ["typed 1", "delete", "typed 2", "reply"]);
    // the reply reads as the answer to what was typed there
    assert.ok(
      w
        .said()
        .find((t) => t.includes("Lint is clean."))
        ?.includes("replying to what was typed in the terminal"),
      w.said().join(" | "),
    );
  }));

test("a prompt the agent went on with is kept, and so is the one typed after it: no retraction arrives for it", () =>
  remoteWorld(async (w) => {
    const { says } = await attached(w);
    await says("user_message_chunk", typedAt("count to 400", "u-1"));
    await says("agent_message_chunk", reply("1 2 3 4 5"));
    await w.until(() => w.said().some((t) => t.includes("1 2 3 4 5")));
    // (Esc after part of the answer: the terminal keeps the prompt on the screen and the connector sends no retraction)
    await says("user_message_chunk", typedAt("now say done", "u-2"));
    await says("agent_message_chunk", reply("Done."));
    await w.until(() => w.said().some((t) => t.includes("Done.")));
    assert.equal(shown(w).length, 2, shown(w).join(" | "));
    assert.deepEqual(deletes(w), []);
  }));

test("a prompt typed at the terminal and left alone is shown once and stays, with or without an id", () =>
  remoteWorld(async (w) => {
    const { says } = await attached(w);
    await says("user_message_chunk", typedAt("run the linter", "u-1"));
    await says("user_message_chunk", typedAt("and an old connector's prompt, which names no id"));
    await says("agent_message_chunk", reply("Lint is clean."));
    await w.until(() => w.said().some((t) => t.includes("Lint is clean.")));
    assert.equal(w.said().filter((t) => t.includes("Typed in the terminal")).length, 2);
    assert.deepEqual(deletes(w), []);
  }));

test("a retraction for a prompt the chat never showed takes nothing away and does not stop the chat following", () =>
  remoteWorld(async (w) => {
    const { says } = await attached(w);
    await says("user_message_retracted", { messageId: "never-shown" });
    await says("user_message_retracted", {});
    await says("user_message_chunk", typedAt("run the linter", "u-1"));
    await w.until(() => posts(w).length === 1);
    assert.deepEqual(deletes(w), []);
  }));

test("a prompt typed while the person could not be woken was never posted: its retraction takes nothing away, and the one after it shows", () =>
  remoteWorld(async (w) => {
    const { says } = await attached(w);
    w.reachable = false;
    await says("user_message_chunk", typedAt("run the linter", "u-1"));
    await says("user_message_retracted", { messageId: "u-1" });
    await w.idle();
    w.reachable = true;
    await says("user_message_chunk", typedAt("run the linter and the tests", "u-2"));
    await w.until(() => posts(w).length === 1);
    assert.deepEqual(deletes(w), []);
    assert.ok(shown(w)[0]?.includes("and the tests"));
  }));

for (const lang of ["en", "zh"] as const) {
  test(`a chat that refuses the delete edits the prompt away to a line that says so (${lang})`, () =>
    remoteWorld(async (w) => {
      w.setLang(AAD, lang);
      const { says } = await attached(w, lang);
      await says("user_message_chunk", typedAt("run the linter", "u-1"));
      await w.until(() => w.operations().some((o) => o.op === "post" && o.text.includes("run the linter")));
      const first = w.operations().find((o) => o.op === "post" && o.text.includes("run the linter"));
      assert.ok(first);
      (w.surface.caps as { delete: boolean }).delete = false; // (Teams refuses the delete)
      await says("user_message_retracted", { messageId: "u-1" });
      await w.until(() => w.operations().some((o) => o.op === "update" && o.id === first.id));
      const edit = w.operations().find((o) => o.op === "update" && o.id === first.id);
      assert.ok(edit);
      assert.ok(edit.text.includes(lang === "zh" ? "终端里已撤回" : "Taken back in the terminal"), edit.text);
      assert.ok(!edit.text.includes("run the linter"), "the words of the prompt are gone");
    }));
}

test("a prompt shown as several messages (one for each block of text in it, ten here) is taken away whole", () =>
  remoteWorld(async (w) => {
    const { says } = await attached(w);
    for (let i = 0; i < 10; i++) await says("user_message_chunk", typedAt(`block ${String(i)} of the prompt`, "u-1"));
    await w.until(() => posts(w).length === 10);
    await says("user_message_retracted", { messageId: "u-1" });
    await w.until(() => deletes(w).length === 10);
    assert.deepEqual(shown(w), []);
  }));

test("a refusal that passes is tried again at once: the second try takes the message away", () =>
  remoteWorld(async (w) => {
    w.settings.watchTimings = { ...TEST_TIMINGS, retractRetryMs: 10 }; // (what follows a terminal's conversation)
    const { says } = await attached(w);
    await says("user_message_chunk", typedAt("run the linter", "u-1"));
    await w.until(() => posts(w).length === 1);
    const first = posts(w)[0];
    assert.ok(first);
    (w.surface.caps as { delete: boolean }).delete = false; // (Teams refuses the delete: the message is edited down to a line)
    let refusals = 0;
    w.refuse = (message) => JSON.stringify(message).includes("Taken back in the terminal") && ++refusals <= 1;
    await says("user_message_retracted", { messageId: "u-1" });
    await w.until(() => w.operations().some((o) => o.op === "update" && o.id === first.id));
    assert.equal(refusals, 2, "refused once, then taken away by the second try");
  }));

test("a message that stays after every try is tried again at the next events of the session, and taken away once the chat is back", () =>
  remoteWorld(async (w) => {
    w.settings.watchTimings = { ...TEST_TIMINGS, retractRetryMs: 10 };
    const { says } = await attached(w);
    await says("user_message_chunk", typedAt("run the linter", "u-1"));
    await w.until(() => posts(w).length === 1);
    const first = posts(w)[0];
    assert.ok(first);
    (w.surface.caps as { delete: boolean }).delete = false;
    let refusals = 0;
    w.refuse = (message) => JSON.stringify(message).includes("Taken back in the terminal") && ++refusals > 0;
    await says("user_message_retracted", { messageId: "u-1" });
    await w.until(() => refusals === 3);
    assert.equal(w.operations().filter((o) => o.op === "update" && o.id === first.id).length, 0, "no try got through");
    // (the chat is back; nothing is said about the prompt again, only the session goes on)
    w.refuse = null;
    await says("user_message_chunk", typedAt("run the tests"));
    await w.until(() => w.operations().some((o) => o.op === "update" && o.id === first.id));
    // (taken away once: later events do not touch it again)
    const edits = w.operations().filter((o) => o.op === "update" && o.id === first.id).length;
    await says("user_message_chunk", typedAt("and the build"));
    await w.until(() => w.said().some((t) => t.includes("and the build")));
    assert.equal(w.operations().filter((o) => o.op === "update" && o.id === first.id).length, edits);
  }));

test("a retraction event also tries again the messages of earlier prompts that stay", () =>
  remoteWorld(async (w) => {
    w.settings.watchTimings = { ...TEST_TIMINGS, retractRetryMs: 10 };
    const { says } = await attached(w);
    await says("user_message_chunk", typedAt("run the linter", "u-1"));
    await w.until(() => posts(w).length === 1);
    const first = posts(w)[0];
    assert.ok(first);
    (w.surface.caps as { delete: boolean }).delete = false;
    let refusals = 0;
    w.refuse = (message) => JSON.stringify(message).includes("Taken back in the terminal") && ++refusals > 0;
    await says("user_message_retracted", { messageId: "u-1" });
    await w.until(() => refusals === 3);
    w.refuse = null;
    // (the next event is another prompt's retraction, one the chat never showed: it is the event that tries the first again)
    await says("user_message_retracted", { messageId: "u-2" });
    await w.until(() => w.operations().some((o) => o.op === "update" && o.id === first.id));
  }));

test("a message the chat keeps refusing is given up after a few events, not tried for ever", () =>
  remoteWorld(async (w) => {
    w.settings.watchTimings = { ...TEST_TIMINGS, retractRetryMs: 10 };
    const { says } = await attached(w);
    await says("user_message_chunk", typedAt("run the linter", "u-1"));
    await w.until(() => posts(w).length === 1);
    (w.surface.caps as { delete: boolean }).delete = false;
    let refusals = 0;
    w.refuse = (message) => JSON.stringify(message).includes("Taken back in the terminal") && ++refusals > 0;
    await says("user_message_retracted", { messageId: "u-1" });
    await w.until(() => refusals === 3);
    for (let i = 0; i < 8; i++) await says("user_message_chunk", typedAt(`event ${String(i)}`));
    await w.until(() => w.said().some((t) => t.includes("event 7")));
    assert.equal(refusals, 3 + 5, "the three tries at once, then one at each of five events, then no more");
  }));

test("a prompt the terminal takes back while a message of the chat's own runs is taken away at once, by the reader of that turn", () =>
  remoteWorld(async (w) => {
    const script = new Terminal();
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let ended: Promise<void> = Promise.resolve();
    script.onPrompt = (srv, sid) => {
      // (the command is answered at once, and the turn runs until the test lets it end)
      ended = gate.then(async () => {
        await srv.say(sid, "Ran it.");
        await srv.end(sid, "end_turn");
      });
      return Promise.resolve();
    };
    const { says } = await attached(w, "en", script);
    await says("user_message_chunk", typedAt("run the linter", "u-1"));
    await w.until(() => posts(w).length === 1);
    const first = posts(w)[0];
    assert.ok(first);
    const turns = (w.remote as unknown as { chats: { turns: Map<string, unknown> } }).chats.turns;
    const sent = w.say("and run the tests"); // (the chat's own message: a turn reads the session now, not the follower)
    try {
      await w.until(() => turns.has(AAD));
      await says("user_message_retracted", { messageId: "u-1" });
      await w.until(() => deletes(w).length === 1);
      assert.deepEqual(
        deletes(w).map((o) => o.id),
        [first.id],
      );
    } finally {
      release();
    }
    await ended;
    await sent;
  }));

test("a take-back that failed in a turn's reader is tried again at the next events of that turn", () =>
  remoteWorld(async (w) => {
    const script = new Terminal();
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let ended: Promise<void> = Promise.resolve();
    script.onPrompt = (srv, sid) => {
      ended = gate.then(async () => {
        await srv.end(sid, "end_turn");
      });
      return Promise.resolve();
    };
    const { says } = await attached(w, "en", script);
    await says("user_message_chunk", typedAt("run the linter", "u-1"));
    await w.until(() => posts(w).length === 1);
    const first = posts(w)[0];
    assert.ok(first);
    (w.surface.caps as { delete: boolean }).delete = false; // (Teams refuses the delete: the message is edited down to a line)
    let refusals = 0;
    w.refuse = (message) => JSON.stringify(message).includes("Taken back in the terminal") && ++refusals > 0;
    const turns = (w.remote as unknown as { chats: { turns: Map<string, unknown> } }).chats.turns;
    const sent = w.say("and run the tests");
    try {
      await w.until(() => turns.has(AAD));
      await says("user_message_retracted", { messageId: "u-1" });
      await w.until(() => refusals === 1); // (the turn's reader tries once)
      w.refuse = null; // (the chat is back; the turn goes on)
      await says("user_message_chunk", typedAt("and the build"));
      await w.until(() => w.operations().some((o) => o.op === "update" && o.id === first.id));
    } finally {
      release();
    }
    await ended;
    await sent;
  }));

test("a take-back that never comes back in a turn's reader does not hold the turn: leaving the session lets it go", () =>
  remoteWorld(async (w) => {
    const script = new Terminal();
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let ended: Promise<void> = Promise.resolve();
    script.onPrompt = (srv, sid) => {
      ended = gate.then(async () => {
        await srv.end(sid, "cancelled");
      });
      return Promise.resolve();
    };
    const { says } = await attached(w, "en", script);
    await says("user_message_chunk", typedAt("run the linter", "u-1"));
    await w.until(() => posts(w).length === 1);
    (w.surface.caps as { delete: boolean }).delete = false; // (Teams refuses the delete: the message is edited down to a line)
    let hung = 0;
    w.hang = (message) => JSON.stringify(message).includes("Taken back in the terminal") && ++hung > 0; // (and the edit is never answered)
    const turns = (w.remote as unknown as { chats: { turns: Map<string, unknown> } }).chats.turns;
    const sent = w.say("and run the tests");
    try {
      await w.until(() => turns.has(AAD));
      await says("user_message_retracted", { messageId: "u-1" });
      await w.until(() => hung === 1); // (the turn's reader waits for the edit)
      await w.say("/agent detach");
      await w.until(() => !turns.has(AAD)); // (the turn is let go although the edit never came back)
    } finally {
      release();
    }
    await ended;
    await sent;
  }));

test("a session that ends gets the last try at a message of a prompt the terminal took back", () =>
  remoteWorld(async (w) => {
    w.settings.watchTimings = { ...TEST_TIMINGS, retractRetryMs: 10 };
    const { sid, says } = await attached(w);
    await says("user_message_chunk", typedAt("run the linter", "u-1"));
    await w.until(() => posts(w).length === 1);
    const first = posts(w)[0];
    assert.ok(first);
    (w.surface.caps as { delete: boolean }).delete = false;
    let refusals = 0;
    w.refuse = (message) => JSON.stringify(message).includes("Taken back in the terminal") && ++refusals > 0;
    await says("user_message_retracted", { messageId: "u-1" });
    await w.until(() => refusals === 3);
    // (the chat is back, and the next event is the end of the session)
    w.refuse = null;
    await w.server.emit(sid, "session_closed", { reason: "the connector was stopped" });
    await w.until(() => w.operations().some((o) => o.op === "update" && o.id === first.id));
  }));

test("a channel that cannot delete (it queues its sends) shows a typed prompt as before: sent, with no wait for an id", () =>
  remoteWorld(async (w) => {
    (w.surface.caps as { delete: boolean }).delete = false;
    const { says } = await attached(w);
    await says("user_message_chunk", typedAt("run the linter", "u-1"));
    await w.until(() => w.said().some((t) => t.includes("Typed in the terminal")));
    assert.deepEqual(posts(w), [], "no message was posted for its id");
    await says("user_message_retracted", { messageId: "u-1" });
    await w.idle();
    assert.equal(w.operations().filter((o) => o.op === "update" && o.text.includes("Taken back")).length, 0);
    assert.deepEqual(deletes(w), []);
  }));
