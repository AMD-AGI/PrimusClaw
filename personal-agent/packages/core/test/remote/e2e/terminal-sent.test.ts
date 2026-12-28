// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

// What a person reads in the chat after each message they send to a session whose messages are typed into a terminal: one text per
// message, at once, that says where the message is now (in the terminal, still waiting for it, or not sent and why), and what a
// detach or a closed connection says of messages the terminal already has.
//
// The connector here is the test's: each prompt is only recorded, and the test sends the events the real one sends. One before 0.3.21
// says that the terminal has a message (`held: "terminal"`) of the first of its open messages only, so one sent behind others came
// with no event at all; since then it is said of each (connector/src/session.ts `tellThere`).
import assert from "node:assert/strict";
import { test } from "node:test";

import type { FakeCommand, FakeRemote } from "../../../../../test-support/remote-fake.js";
import type { Recorded } from "../../../../../test-support/surface.js";
import { type RemoteWorld, type WorldOptions, remoteWorld } from "../../../../../test-support/remote-world.js";
import { AAD } from "./helpers.js";
import { type Json, agentsCard, press, textsIn, titles } from "./menu.js";
import { type At, attachedToTerminal, connect, connectSecond, quiet } from "./terminal.js";

/** The message is in the terminal. */
const THERE = "已送进终端，agent 做完手上这一步就会读到。";
/** Someone's half-typed text is in the terminal's box. */
const WAITS = "暂时送不进终端（输入框忙），能送时会自动送进去。";
const DISCONNECT = "断开（终端照常用）";
/** The one line that says where the chat's messages go now. */
const CONNECTED = "→ 现在发给 dev-pod";
/** Words that say a message waits in a queue: never of one the terminal already has. */
const QUEUED = /排队|排在|第 \d 条/u;

const CHAT: WorldOptions = { direct: true, streaming: true };

const wordsOf = (r: Recorded): string => {
  if (!("message" in r)) return "";
  const { body } = r.message;
  return body.type === "text" ? body.text : body.type === "rich" ? body.markdown : "";
};

/** What the chat shows now, top to bottom, from the operation `from` on: edits in place, deleted messages gone, cards left out. */
function shown(w: RemoteWorld, from = 0): string[] {
  const chat: { id: string; text: string }[] = [];
  for (const r of w.surface.outbox.slice(from)) {
    if (r.op === "delete") {
      const at = chat.findIndex((m) => m.id === r.id);
      if (at >= 0) chat.splice(at, 1);
    } else if (r.op === "update") {
      const kept = chat.find((m) => m.id === r.id);
      if (kept) kept.text = wordsOf(r);
    } else if (wordsOf(r)) chat.push({ id: "id" in r ? r.id : "", text: wordsOf(r) });
  }
  return chat.map((m) => m.text);
}

/** Sends one message and says what the chat shows of it once things are quiet. */
async function sendAndRead(w: RemoteWorld, at: At, text: string): Promise<string[]> {
  const before = w.surface.outbox.length;
  const n = at.script.prompts.length;
  await w.send(text);
  await w.until(() => at.script.prompts.length === n + 1);
  await quiet();
  return shown(w, before);
}

const running = (id: string, about: string): Json => ({
  update: {
    sessionUpdate: "tool_call",
    toolCallId: id,
    title: `Bash: ${about}`,
    status: "in_progress",
    rawInput: { command: "make test", description: about },
    _meta: { claudeCode: { toolName: "Bash" } },
  },
});
const done = (id: string): Json => ({
  update: { sessionUpdate: "tool_call_update", toolCallId: id, status: "completed" },
});

const endOf = (seq: number, more: Json = {}): Json => ({ stopReason: "end_turn", cmd_seq: seq, ...more });

test("each message sent while the terminal works is said once, at once, to be in the terminal, and never to be queued", () =>
  remoteWorld(async (w) => {
    const at = await attachedToTerminal(w);
    await w.send("查一下昨天的构建");
    await w.until(() => at.script.prompts.length === 1);
    await at.emit("tool_call", running("t1", "看构建日志"));
    for (const text of ["顺便看一下测试", "?", "好了吗"]) {
      const said = await sendAndRead(w, at, text);
      assert.deepEqual(said, [THERE], text);
      assert.doesNotMatch(said.join("\n"), QUEUED);
    }
    for (let i = 0; i < 4; i += 1) await at.emit("turn_end", endOf(at.seq(i), i > 0 ? { folded: true } : {}));
    await w.idle();
  }, CHAT));

test("a message sent after the chat left the session and came back, with earlier ones still in the terminal, is not met with silence", () =>
  remoteWorld(async (w) => {
    const at = await attachedToTerminal(w);
    for (const [i, text] of ["查一下昨天的构建", "顺便看一下测试", "?"].entries()) {
      await w.send(text);
      await w.until(() => at.script.prompts.length === i + 1);
    }
    await at.emit("tool_call", running("t1", "看构建日志"));
    await w.say("/agent detach");
    await connect(w);
    assert.equal(w.test.store.remoteState.attachedRemote(AAD)?.sessionId, at.sid, w.said().join("\n"));
    // (the three before it are still open there: the connector says nothing of this one)
    assert.deepEqual(await sendAndRead(w, at, "?"), [THERE]);
    // ... nor when nothing runs that moment: the agent thinks between two steps
    await at.emit("tool_call_update", done("t1"));
    assert.deepEqual(await sendAndRead(w, at, "还在吗"), [THERE]);
    for (let i = 0; i < 5; i += 1) await at.emit("turn_end", endOf(at.seq(i), i > 0 ? { folded: true } : {}));
    await w.idle();
  }, CHAT));

for (const streaming of [true, false])
  for (const tools of [false, true]) {
    const how = `${streaming ? "streaming" : "progress messages"}${tools ? ", a step before each" : ""}`;
    test(`the answer of a message from before the chat left, and that of the one sent after it came back, are a paragraph each (${how})`, () =>
      remoteWorld(
        async (w) => {
          const at = await attachedToTerminal(w);
          const step = async (id: string, about: string): Promise<void> => {
            if (!tools) return;
            await at.emit("tool_call", running(id, about));
            await at.emit("tool_call_update", done(id));
          };
          await w.send("查一下昨天的构建");
          await w.until(() => at.script.prompts.length === 1);
          await w.say("/agent detach");
          await connect(w);
          const before = w.surface.outbox.length;
          await w.send("顺便看一下测试");
          await w.until(() => at.script.prompts.length === 2);
          await quiet();
          await step("t1", "看构建日志");
          await w.server.say(at.sid, "构建没问题。");
          await at.emit("turn_end", endOf(at.seq(0)));
          await step("t2", "跑测试");
          await w.server.say(at.sid, "测试也通过。");
          await at.emit("turn_end", endOf(at.seq(1)));
          await w.idle();
          assert.ok(w.answer().endsWith("<br><br>构建没问题。<br><br>测试也通过。"), w.answer());
          const texts = w.surface.outbox.slice(before).map((r) => ("text" in r ? r.text : wordsOf(r)));
          assert.doesNotMatch(texts.join("\n"), /构建没问题。测试/u); // (nor while it ran)
        },
        { direct: true, streaming },
      ));
  }

for (const streaming of [true, false]) {
  test(`after the chat left and came back, the turn that takes the next message in is answered whole (${streaming ? "streaming" : "progress messages"})`, () =>
    remoteWorld(
      async (w) => {
        const at = await attachedToTerminal(w);
        await w.send("查一下昨天的构建");
        await w.until(() => at.script.prompts.length === 1);
        await w.say("/agent detach");
        await connect(w);
        await w.send("顺便看一下测试");
        await w.until(() => at.script.prompts.length === 2);
        await quiet();
        await w.server.say(at.sid, "测试也通过。");
        await at.emit("tool_call", running("t1", "看构建日志"));
        await at.emit("tool_call_update", done("t1"));
        await w.server.say(at.sid, "构建没问题。");
        // (one turn for both: the machine says that all of it is the reply, at the end of the first message)
        await at.emit("turn_end", endOf(at.seq(0), { whole_reply: true }));
        await at.emit("turn_end", endOf(at.seq(1), { folded: true }));
        await w.idle();
        assert.ok(w.answer().endsWith("测试也通过。<br><br>构建没问题。"), w.answer());
      },
      { direct: true, streaming },
    ));
}

test("a message to a terminal that is idle has its answer's bubble for a sign: no text besides, before it nor after earlier ones ended", () =>
  remoteWorld(async (w) => {
    const at = await attachedToTerminal(w);
    for (const [i, text] of ["查一下昨天的构建", "再查一次"].entries()) {
      assert.deepEqual(await sendAndRead(w, at, text), [], text);
      await w.server.say(at.sid, "都通过了。");
      await at.emit("turn_end", endOf(at.seq(i)));
      await w.idle();
    }
  }, CHAT));

test("a message the terminal's own running turn takes in is said once to be there, whatever order the machine says it in", () =>
  remoteWorld(async (w) => {
    const at = await attachedToTerminal(w);
    const wait = (i: number, more: Json = {}) =>
      at.emit("terminal_input_queued", { reason: "terminal_working", cmd_seq: at.seq(i), queued: 1, ...more });
    const before = w.surface.outbox.length;
    await w.send("顺便看一下测试");
    await w.until(() => at.script.prompts.length === 1);
    await wait(0, { held: "terminal" });
    await w.until(() => shown(w, before).includes(THERE));
    await wait(0, { held: "terminal" });
    await quiet();
    assert.deepEqual(shown(w, before), [THERE]);
    await w.server.say(at.sid, "通过了。");
    await at.emit("turn_end", endOf(at.seq(0)));
    await w.idle();
    // (the busy terminal draws the paste late, then takes it: the same message says so, no second one)
    const next = w.surface.outbox.length;
    await w.send("再跑一次");
    await w.until(() => at.script.prompts.length === 2);
    await wait(1);
    await w.until(() => shown(w, next).length === 1);
    assert.deepEqual(shown(w, next), ["暂时送不进终端（会话正忙），能送时会自动送进去。"]);
    await wait(1, { held: "terminal" });
    await w.until(() => shown(w, next).includes(THERE));
    assert.deepEqual(shown(w, next), [THERE]);
    await at.emit("turn_end", endOf(at.seq(1)));
    await w.idle();
  }, CHAT));

test("a message sent behind another that cannot be typed now says why, in one text that changes when it is in the terminal", () =>
  remoteWorld(async (w) => {
    const at = await attachedToTerminal(w);
    const wait = (i: number) =>
      at.emit("terminal_input_queued", { reason: "terminal_typing", cmd_seq: at.seq(i), queued: 1 });
    await w.send("查一下昨天的构建");
    await w.until(() => at.script.prompts.length === 1);
    await at.emit("tool_call", running("t1", "看构建日志"));
    const before = w.surface.outbox.length;
    assert.deepEqual(await sendAndRead(w, at, "顺便看一下测试"), [THERE]);
    await wait(1);
    await w.until(() => shown(w, before).includes(WAITS));
    assert.deepEqual(shown(w, before), [WAITS]);
    // (the running turn is not the one that waits: its small text goes on saying its step)
    const informed = w.surface.outbox.slice(before).flatMap((r) => (r.op === "stream.inform" ? [r.text] : []));
    assert.ok(!informed.some((t) => t.includes("输入框忙")), informed.join(" | "));
    await w.server.say(at.sid, "构建没问题。");
    await at.emit("turn_end", endOf(at.seq(0)));
    await at.emit("terminal_input_queued", {
      reason: "terminal_working",
      cmd_seq: at.seq(1),
      queued: 1,
      held: "terminal",
    });
    await w.until(() => shown(w, before).includes(THERE));
    assert.equal(shown(w, before).filter((t) => t === THERE || t === WAITS).length, 1);
    await w.server.say(at.sid, "测试也通过。");
    await at.emit("turn_end", endOf(at.seq(1)));
    await w.idle();
  }, CHAT));

test("messages with the same number on two machines have a text each: the later one is said too, and the older text stays as it is", () =>
  remoteWorld(async (w) => {
    const first = await attachedToTerminal(w);
    await w.send("查一下昨天的构建");
    await w.until(() => first.script.prompts.length === 1);
    const before = w.surface.outbox.length;
    assert.deepEqual(await sendAndRead(w, first, "顺便看一下测试"), [THERE]);
    await w.say("/agent detach");
    const second = await connectSecond(w, first);
    await w.send("看一下这台的磁盘");
    await w.until(() => first.script.prompts.length === 3);
    assert.deepEqual(await sendAndRead(w, second, "也看下内存"), [THERE]);
    assert.equal(second.seq(3), first.seq(1)); // (each machine's messages are counted from 1)
    await second.emit("terminal_input_queued", { reason: "terminal_typing", cmd_seq: second.seq(3), queued: 1 });
    await w.until(() => shown(w, before).includes(WAITS));
    assert.deepEqual(
      shown(w, before).filter((t) => t === THERE || t === WAITS),
      [THERE, WAITS],
    );
    for (const i of [2, 3]) await second.emit("turn_end", endOf(second.seq(i)));
    await w.idle();
  }, CHAT));

test("a message sent while the one before it still waits for the terminal is said to wait as well", () =>
  remoteWorld(async (w) => {
    const at = await attachedToTerminal(w);
    const asked = (more: Json) =>
      at.emit("terminal_input_queued", { reason: "terminal_dialog", cmd_seq: at.seq(0), queued: 1, ...more });
    const before = w.surface.outbox.length;
    await w.send("查一下昨天的构建");
    await w.until(() => at.script.prompts.length === 1);
    await asked({ dialog: "Run this?" });
    await w.until(() => shown(w, before).some((t) => t.includes("Run this?")));
    assert.deepEqual(await sendAndRead(w, at, "顺便看一下测试"), [
      "暂时送不进终端（前一条还在等），能送时会自动送进去。",
    ]);
    // (the question answered: the first message's text says it is in, and what the terminal asked is not left standing)
    await asked({ reason: "terminal_working", held: "terminal" });
    await w.until(() => shown(w, before).includes(THERE));
    assert.ok(!shown(w, before).some((t) => t.includes("Run this?")), shown(w, before).join("\n"));
    await at.emit("terminal_input_queued", {
      reason: "terminal_working",
      cmd_seq: at.seq(1),
      queued: 1,
      held: "terminal",
    });
    await w.until(() => shown(w, before).filter((t) => t === THERE).length === 2);
    assert.ok(!shown(w, before).some((t) => t.includes("前一条还在等")), shown(w, before).join("\n"));
    await at.emit("turn_end", endOf(at.seq(0)));
    await at.emit("turn_end", endOf(at.seq(1), { folded: true }));
    await w.idle();
    assert.equal(shown(w, before).filter((t) => t === THERE).length, 2);
  }, CHAT));

test("a machine that never says the second message went in: once it is answered, nothing goes on saying it waits", () =>
  remoteWorld(async (w) => {
    const at = await attachedToTerminal(w);
    const before = w.surface.outbox.length;
    await w.send("查一下昨天的构建");
    await w.until(() => at.script.prompts.length === 1);
    await at.emit("terminal_input_queued", { reason: "terminal_working", cmd_seq: at.seq(0), queued: 1 });
    await w.until(() => shown(w, before).some((t) => t.startsWith("暂时送不进终端")));
    const waits = "暂时送不进终端（前一条还在等），能送时会自动送进去。";
    assert.deepEqual(await sendAndRead(w, at, "顺便看一下测试"), [waits]);
    await w.server.say(at.sid, "构建没问题。");
    await at.emit("turn_end", endOf(at.seq(0)));
    await w.server.say(at.sid, "测试也通过。");
    await at.emit("turn_end", endOf(at.seq(1)));
    await w.idle();
    const said = shown(w, before);
    assert.ok(!said.some((t) => t.startsWith("暂时送不进终端")), said.join("\n"));
    assert.ok(
      said.some((t) => t.includes("测试也通过。")),
      said.join("\n"),
    );
  }, CHAT));

test("a message the machine refuses says why in the one text there is of it, before its send was answered and after", () =>
  remoteWorld(async (w) => {
    const at = await attachedToTerminal(w);
    const refuse = (srv: FakeRemote, cmd: FakeCommand, seq: number) =>
      srv.emit(cmd.session_id, "command_rejected", { type: "prompt", reason: "terminal_gone", cmd_seq: seq });
    await w.send("查一下昨天的构建");
    await w.until(() => at.script.prompts.length === 1);
    await at.emit("tool_call", running("t1", "看构建日志"));
    const why = "有一条消息没发成：";
    const before = w.surface.outbox.length;
    assert.deepEqual(await sendAndRead(w, at, "顺便看一下测试"), [THERE]);
    await refuse(w.server, at.script.prompts[1] as FakeCommand, at.seq(1));
    await w.until(() => shown(w, before).some((t) => t.startsWith(why)));
    assert.equal(shown(w, before).length, 1, shown(w, before).join("\n"));
    at.script.atOnce = async (srv, cmd, seq) => {
      await refuse(srv, cmd, seq);
      await quiet(); // (the refusal is read while the send is still on its way)
    };
    const early = await sendAndRead(w, at, "?");
    assert.equal(early.length, 1, early.join("\n"));
    assert.ok(early[0]?.startsWith(why), early.join("\n"));
    await at.emit("turn_end", endOf(at.seq(0)));
    await w.idle();
  }, CHAT));

test("a message refused after the chat came back to the session is said so once, whether its turn is read or none is", () =>
  remoteWorld(async (w) => {
    const at = await attachedToTerminal(w);
    const refuse = (i: number) =>
      at.emit("command_rejected", { type: "prompt", reason: "terminal_busy", cmd_seq: at.seq(i) });
    await w.send("查一下昨天的构建");
    await w.until(() => at.script.prompts.length === 1);
    const before = w.surface.outbox.length;
    assert.deepEqual(await sendAndRead(w, at, "顺便看一下测试"), [THERE]);
    await w.say("/agent detach");
    await connect(w);
    // (no turn is read now: the session is only followed)
    await refuse(1);
    await w.until(() => shown(w, before).some((t) => t.startsWith("有一条消息没发成：")));
    assert.ok(!shown(w, before).includes(THERE), shown(w, before).join("\n"));
    // the next one is refused while its own turn is read: that turn's end says so, and nothing else does
    const next = w.surface.outbox.length;
    assert.deepEqual(await sendAndRead(w, at, "?"), [THERE]);
    await refuse(2);
    await w.idle();
    await quiet();
    assert.equal(shown(w, next).length, 1, shown(w, next).join("\n"));
    assert.doesNotMatch(shown(w, next).join("\n"), /已送进终端/u);
    await at.emit("turn_end", endOf(at.seq(0)));
  }, CHAT));

test("a message whose turn is over before its send was answered leaves nothing open: the next one to the idle terminal is not said to join work", () =>
  remoteWorld(async (w) => {
    const at = await attachedToTerminal(w);
    at.script.atOnce = (srv, cmd, seq) => srv.emit(cmd.session_id, "turn_end", endOf(seq));
    await w.say("查一下昨天的构建");
    at.script.atOnce = null;
    assert.deepEqual(await sendAndRead(w, at, "再查一次"), []);
    await at.emit("turn_end", endOf(at.seq(1)));
    await w.idle();
  }, CHAT));

test("a message whose end is read while the chat waits for the answer to a mode switch is over too", () =>
  remoteWorld(async (w) => {
    const at = await attachedToTerminal(w);
    await w.send("查一下昨天的构建");
    await w.until(() => at.script.prompts.length === 1);
    await w.say("/agent detach");
    await connect(w);
    await w.send("/agent mode plan");
    await at.emit("turn_end", endOf(at.seq(0)));
    await at.emit("command_rejected", { type: "set_mode", reason: "terminal_session" });
    await w.idle();
    // (nothing runs in the terminal now: the answer's bubble is the sign)
    assert.deepEqual(await sendAndRead(w, at, "再查一次"), []);
    await at.emit("turn_end", endOf(at.seq(1)));
    await w.idle();
  }, CHAT));

test("a text that cannot be changed is said anew, and the one that is not true any more goes", () =>
  remoteWorld(async (w) => {
    const at = await attachedToTerminal(w);
    await w.send("查一下昨天的构建");
    await w.until(() => at.script.prompts.length === 1);
    const before = w.surface.outbox.length;
    assert.deepEqual(await sendAndRead(w, at, "顺便看一下测试"), [THERE]);
    const refused = Promise.reject(new Error("Teams said no"));
    refused.catch(() => undefined);
    w.gate = refused; // (every edit fails)
    await at.emit("terminal_input_queued", { reason: "terminal_typing", cmd_seq: at.seq(1), queued: 1 });
    await w.until(() => shown(w, before).includes(WAITS));
    await quiet();
    w.gate = null;
    assert.deepEqual(shown(w, before), [WAITS]);
    for (const i of [0, 1]) await at.emit("turn_end", endOf(at.seq(i)));
    await w.idle();
  }, CHAT));

test("a text the chat does not take, or cannot change, fails neither the message nor what is said of it next", () =>
  remoteWorld(async (w) => {
    const at = await attachedToTerminal(w);
    const wait = (i: number) =>
      at.emit("terminal_input_queued", { reason: "terminal_typing", cmd_seq: at.seq(i), queued: 1 });
    await w.send("查一下昨天的构建");
    await w.until(() => at.script.prompts.length === 1);
    w.refuse = (message) => message.body.type === "text" && message.body.text === THERE;
    const before = w.surface.outbox.length;
    assert.deepEqual(await sendAndRead(w, at, "顺便看一下测试"), []);
    w.refuse = null;
    await wait(1); // (nothing to change: said anew)
    await w.until(() => shown(w, before).includes(WAITS));
    await w.server.say(at.sid, "构建没问题。");
    await at.emit("turn_end", endOf(at.seq(0)));
    await w.server.say(at.sid, "测试也通过。");
    await at.emit("turn_end", endOf(at.seq(1)));
    await w.idle();
    assert.match(w.said().join("\n"), /测试也通过。/u);
  }, CHAT));

test("a message that comes while the chat is still being told of the one before is one behind it, and each answer is shown once", () =>
  remoteWorld(async (w) => {
    const at = await attachedToTerminal(w);
    await at.emit("tool_call", running("t1", "看构建日志")); // (the terminal's own work: the first message is told where it is)
    await quiet();
    let release = (): void => undefined;
    const told = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held = 0;
    w.slow = (m) => (m.body.type === "text" && m.body.text === THERE && (held += 1) === 1 ? told : null);
    const before = w.surface.outbox.length;
    const first = w.send("查一下昨天的构建");
    await w.until(() => held === 1);
    const second = w.send("顺便看一下测试");
    await w.until(() => at.script.prompts.length === 2);
    await quiet();
    release();
    await Promise.all([first, second]);
    await quiet();
    assert.deepEqual(shown(w, before), [THERE, THERE]);
    await w.server.say(at.sid, "构建没问题。");
    await at.emit("turn_end", endOf(at.seq(0)));
    await w.server.say(at.sid, "测试也通过。");
    await at.emit("turn_end", endOf(at.seq(1)));
    await w.idle();
    const all = w.said().join("\n");
    for (const answer of ["构建没问题。", "测试也通过。"]) assert.equal(all.split(answer).length - 1, 1, all);
  }, CHAT));

test("the message past what the terminal takes says it was not sent, and does not call the others queued", () =>
  remoteWorld(async (w) => {
    const at = await attachedToTerminal(w);
    for (let i = 0; i < 6; i += 1) {
      await w.send(`第 ${String(i)} 件事`);
      await w.until(() => at.script.prompts.length === i + 1);
    }
    const before = w.surface.outbox.length;
    await w.send("再加一件");
    await quiet();
    assert.deepEqual(shown(w, before), ["终端里已有 5 条消息还没处理，这条没有发出去。等 agent 处理掉几条后再发。"]);
    assert.equal(at.script.prompts.length, 6);
    for (let i = 0; i < 6; i += 1) await at.emit("turn_end", endOf(at.seq(i), i > 0 ? { folded: true } : {}));
    await w.idle();
  }, CHAT));

test("leaving the session while the terminal works says the turn goes on there: nothing is said interrupted or taken back", () =>
  remoteWorld(async (w) => {
    const at = await attachedToTerminal(w);
    await w.send("查一下昨天的构建");
    await w.until(() => at.script.prompts.length === 1);
    await at.emit("terminal_input_queued", {
      reason: "terminal_working",
      cmd_seq: at.seq(0),
      queued: 1,
      held: "terminal",
    });
    await w.until(() => shown(w).includes(THERE));
    const before = w.surface.outbox.length;
    await w.say("/agent detach");
    await quiet();
    const said = shown(w, before);
    assert.doesNotMatch(said.join("\n"), /已中断|撤回|没打进终端|排队/u);
    assert.ok(said.includes("不再在这里显示进展。"), said.join("\n"));
    assert.match(w.said().join("\n"), /这一轮还在终端里接着跑，没有被打断/u);
    assert.deepEqual(w.server.commandsOf("withdraw"), []);
    // (and nothing more of that turn shows, whatever the machine still says)
    const after = w.surface.outbox.length;
    await at.emit("tool_call", running("t1", "看构建日志"));
    await at.emit("turn_end", endOf(at.seq(0)));
    await quiet();
    assert.deepEqual(w.surface.outbox.slice(after), []);
  }, CHAT));

test("leaving the session while the messages wait for the terminal takes them back, and no text goes on saying they will go in", () =>
  remoteWorld(async (w) => {
    const at = await attachedToTerminal(w);
    const before = w.surface.outbox.length;
    await w.send("查一下昨天的构建");
    await w.until(() => at.script.prompts.length === 1);
    await at.emit("terminal_input_queued", { reason: "terminal_working", cmd_seq: at.seq(0), queued: 1 });
    await w.until(() => shown(w, before).some((t) => t.includes("能送时会自动送进去")));
    assert.deepEqual(await sendAndRead(w, at, "顺便看一下测试"), [
      "暂时送不进终端（前一条还在等），能送时会自动送进去。",
    ]);
    await w.say("/agent detach");
    await quiet();
    assert.equal(w.server.commandsOf("withdraw").length, 1);
    assert.match(shown(w, before).join("\n"), /已撤回，不会再发出/u);
    assert.doesNotMatch(shown(w, before).join("\n"), /能送时会自动送进去/u);
  }, CHAT));

test("a waiting message that could not be taken back keeps its text: it still goes into the terminal", () =>
  remoteWorld(async (w) => {
    const at = await attachedToTerminal(w);
    const before = w.surface.outbox.length;
    await w.send("查一下昨天的构建");
    await w.until(() => at.script.prompts.length === 1);
    await at.emit("terminal_input_queued", { reason: "terminal_working", cmd_seq: at.seq(0), queued: 1 });
    await w.until(() => shown(w, before).some((t) => t.includes("能送时会自动送进去")));
    w.server.failOn("POST", `/sessions/${at.sid}/commands`, 503);
    await w.say("/agent detach");
    await quiet();
    assert.match(shown(w, before).join("\n"), /断开后它仍会在终端空闲时打进去/u);
    assert.match(shown(w, before).join("\n"), /能送时会自动送进去/u);
  }, CHAT));

test("a Disconnect that fails after the waiting message was taken back says that it was", () =>
  remoteWorld(async (w) => {
    const at = await attachedToTerminal(w);
    const list = await agentsCard(w);
    const before = w.surface.outbox.length;
    await w.send("查一下昨天的构建");
    await w.until(() => at.script.prompts.length === 1);
    await at.emit("terminal_input_queued", { reason: "terminal_working", cmd_seq: at.seq(0), queued: 1 });
    await w.until(() => shown(w, before).some((t) => t.includes("能送时会自动送进去")));
    const { hook } = at.script;
    w.server.onCommand = async (srv, cmd) => {
      await hook(srv, cmd);
      if (cmd.type === "withdraw") w.server.failOn("POST", `/sessions/${at.sid}/commands`, 503);
    };
    await press(w, list, DISCONNECT, { settle: false }); // (still connected: it is read on)
    await quiet();
    assert.equal(w.server.commandsOf("withdraw").length, 1);
    assert.equal(w.test.store.remoteState.attachedRemote(AAD)?.sessionId, at.sid);
    assert.match(textsIn(w.cards().at(-1) ?? {}).join("\n"), /已撤回，不会再发出/u);
  }, CHAT));

/** A chat that connects again and writes before the machine has said that the session is open: `report` says it. */
async function sentBeforeOpen(w: RemoteWorld): Promise<{ first: At; before: number; report: () => Promise<void> }> {
  const first = await attachedToTerminal(w);
  await press(w, await agentsCard(w), DISCONNECT);
  let report = (): Promise<void> => Promise.resolve();
  w.server.onCommand = async (srv, cmd) => {
    if (cmd.type === "session.new") report = () => first.script.hook(srv, cmd);
    else await first.script.hook(srv, cmd);
  };
  const before = w.surface.outbox.length;
  await press(w, await agentsCard(w), "连上（终端照常用）", { settle: false });
  await w.send("查一下昨天的构建");
  await w.until(() => first.script.prompts.length === 1);
  await quiet();
  return { first, before, report };
}

test("a message sent before the session could not be opened after all is told that once", () =>
  remoteWorld(async (w) => {
    const { before } = await sentBeforeOpen(w);
    const sid = w.test.store.remoteState.attachedRemote(AAD)?.sessionId ?? "";
    await w.server.emit(sid, "session_closed", { reason: "terminal_gone" });
    await w.idle();
    await quiet();
    assert.equal(w.test.store.remoteState.attachedRemote(AAD), null);
    const said = shown(w, before);
    assert.equal(said.length, 1, said.join("\n"));
    assert.match(said[0] ?? "", /^会话已结束：/u);
  }, CHAT));

test("a message sent before the terminal's session was reported open: the chat is still told once that it is connected, and knows the terminal", () =>
  remoteWorld(async (w) => {
    const { first, before, report } = await sentBeforeOpen(w);
    const connected = (): number => shown(w, before).filter((t) => t.startsWith(CONNECTED)).length;
    assert.equal(connected(), 0, shown(w, before).join("\n"));
    await report();
    await w.until(() => connected() > 0);
    const sid = w.test.store.remoteState.attachedRemote(AAD)?.sessionId ?? "";
    const seq = (i: number): number => w.server.seqOf(first.script.prompts[i] as FakeCommand);
    await w.server.emit(sid, "tool_call", running("t1", "看构建日志"));
    assert.deepEqual(await sendAndRead(w, first, "顺便看一下测试"), [THERE]);
    for (const text of ["构建没问题。", "测试也通过。"].entries()) {
      await w.server.say(sid, text[1]);
      await w.server.emit(sid, "turn_end", endOf(seq(text[0])));
    }
    await w.idle();
    // (what the first message's turn answered stands below the line that says where the messages go)
    const said = shown(w, before);
    assert.equal(connected(), 1, said.join("\n"));
    const place = (what: string): number => said.findIndex((t) => t.includes(what));
    assert.ok(place("构建没问题。") > place(CONNECTED), said.join("\n"));
    assert.ok(!titles(await agentsCard(w)).some((t) => t.startsWith("停止")), "nothing of the chat's runs there");
    const from = w.surface.outbox.length;
    await w.server.emit(sid, "tool_call", running("t2", "收尾"));
    await press(w, await agentsCard(w), DISCONNECT);
    assert.equal(w.test.store.remoteState.attachedRemote(AAD), null, shown(w, from).join("\n"));
  }, CHAT));

test("messages the terminal already has are not said to have failed when the connection to the session is closed: said once for all", () =>
  remoteWorld(async (w) => {
    const at = await attachedToTerminal(w);
    await w.send("查一下昨天的构建");
    await w.until(() => at.script.prompts.length === 1);
    await at.emit("tool_call", running("t1", "看构建日志"));
    for (const text of ["顺便看一下测试", "?"]) await sendAndRead(w, at, text);
    const before = w.surface.outbox.length;
    for (let i = 0; i < 3; i += 1)
      await at.emit("turn_end", { stopReason: "error", error: "session_closed", cmd_seq: at.seq(i) });
    await w.idle();
    await quiet();
    const said = shown(w, before);
    assert.doesNotMatch(said.join("\n"), /没有完成|失败|取消|中断/u);
    const once = "和这个会话的连接已关闭。消息已经在终端里，agent 会在那里接着做。";
    assert.equal(said.filter((t) => t.includes(once)).length, 1, said.join("\n"));
    assert.ok(!said.some((t) => /^完成/u.test(t)), said.join("\n"));
  }, CHAT));

test("a message the machine never typed before the session was closed is still said to have failed", () =>
  remoteWorld(async (w) => {
    const at = await attachedToTerminal(w);
    await w.send("查一下昨天的构建");
    await w.until(() => at.script.prompts.length === 1);
    const before = w.surface.outbox.length;
    await at.emit("command_rejected", { type: "prompt", reason: "session_closed", cmd_seq: at.seq(0) });
    await w.idle();
    assert.match(shown(w, before).join("\n"), /会话已经关了/u);
    assert.doesNotMatch(shown(w, before).join("\n"), /已经在终端里/u);
  }, CHAT));
