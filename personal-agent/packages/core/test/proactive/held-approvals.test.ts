// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A permission request that waits on a person in quiet hours, as in the 12-18 incident: Claw's push of a terminal's question reached
 * the worker at 23:05, inside the default window of 22:00-08:00, and was held. What becomes of it: the person writes while it is still
 * valid (released at once), quiet hours end while it is (released with the rest), or it ran out before either (one line says so, in
 * their language; it is never dropped without a word). Everything else held waits for quiet hours to end, as before.
 */
import assert from "node:assert/strict";
import { it } from "node:test";

import { advanceSeconds } from "../../../../test-support/store.js";
import { ALICE, at, event, shown, world } from "../../../../test-support/assistant/proactive-world.js";
import type { JsonObject } from "../../src/json.js";
import type { Conversation, OutMessage } from "../../src/ports/surface.js";
import type { ProactiveDeps } from "../../src/proactive/deps.js";
import { Proactive } from "../../src/proactive/proactive.js";
import { Release } from "../../src/proactive/release.js";

type World = ReturnType<typeof world>;

const WAITING =
  "autopilot-devpod 上终端里的 Claude Code 在等你批准：Bash rm -rf build。发 /agent attach rs-1 切过去处理。";

/** 23:05 in Shanghai, inside the default quiet window; the person last wrote at 21:00, long before the reply window. */
function night(): World {
  const w = world({ now: at(21) });
  w.store.prefs.setQuiet(ALICE, ["22:00", "08:00"]);
  advanceSeconds(w.clock, 125 * 60);
  assert.equal(w.proactive.muted(ALICE), "quiet");
  assert.equal(w.proactive.inReplyWindow(ALICE), false);
  return w;
}

/** What the person's own message does in the router before anything else: it is the last time they wrote. */
function writes(w: World): void {
  w.store.references.saveReference(ALICE, w.reference);
}

function iso(w: World, afterSeconds: number): string {
  return new Date((w.store.now() + afterSeconds) * 1000).toISOString();
}

/** A question a terminal asks, as Claw relays it, that waits `life` seconds from now. */
function terminalAsk(w: World, actionId: string, life: number): JsonObject {
  return {
    action_id: actionId,
    tool: "Bash",
    origin: "terminal",
    kind: "execute",
    input: { command: "rm -rf build" },
    options: [
      { optionId: "allow", name: "Yes", kind: "allow_once" },
      { optionId: "deny", name: "No", kind: "reject_once" },
    ],
    expires_at: iso(w, life),
  };
}

/** Claw's push that a terminal waits on the person (`needs_you` with the ask), the shape of the 12-18 one. */
function needsYou(w: World, actionId: string, life: number, extra: JsonObject = {}): JsonObject {
  const { machine, ask, ...rest } = extra;
  return {
    type: "assistant.say",
    event_id: `say-${actionId}`,
    text: WAITING,
    fallback: true,
    remote: {
      kind: "needs_you",
      session_id: "rs-1",
      machine: machine ?? "autopilot-devpod",
      agent: "claude-sessions",
      tool: "claude",
      ask: ask ?? terminalAsk(w, actionId, life),
    },
    ...rest,
  };
}

function resolved(actionId: string, by: string): JsonObject {
  return {
    type: "assistant.say",
    event_id: `resolved-${actionId}`,
    text: by === "terminal" ? "（这个请求已在终端里回答）" : "（这个请求不再等待回答）",
    fallback: true,
    remote: {
      kind: "resolved",
      session_id: "rs-1",
      machine: "autopilot-devpod",
      agent: "claude-sessions",
      resolved: { action_id: actionId, by },
    },
  };
}

/** A task's approval, valid `life` seconds from now. */
function taskApproval(w: World, id: string, life: number): JsonObject {
  return event("approval.requested", `ap-${id}`, {
    approval: { tool: "bash", tool_use_id: id, target: "make clean", expires_at: iso(w, life) },
  });
}

const push = (w: World, e: JsonObject) => w.proactive.handle(ALICE, w.reference, e);
const heldIds = (w: World): unknown[] => w.store.held.takeHeld(ALICE).map((e) => e["event_id"]);

it("a terminal's request held through the night that ran out is told in one line when quiet hours end, never dropped", async () => {
  const w = night();
  assert.equal(await push(w, needsYou(w, "act-1", 3600)), "held"); // (23:05; valid until 00:05)
  advanceSeconds(w.clock, 9 * 3600); // 08:05
  assert.equal(w.proactive.muted(ALICE), undefined);
  await w.release.releaseDue();
  assert.deepEqual(shown(w.surface.outbox), [
    "send 免打扰或暂停通知期间，autopilot-devpod 上的 Claude Code 请你确认一个操作，请求在送到你这里之前就过期了。如果终端里还停在确认框，请到终端里处理。",
  ]);
  assert.equal(w.store.remotePermissions.getRemotePermission("rs-1", "act-1"), null); // (no card: nothing to click on)
  assert.deepEqual(w.store.held.usersWithHeld(), []);
});

it("the line is in the person's language: their choice wins over the words of the push", async () => {
  const w = night();
  w.store.prefs.setLang(ALICE, "en", true);
  await push(w, needsYou(w, "act-1", 3600));
  advanceSeconds(w.clock, 9 * 3600);
  await w.release.releaseDue();
  assert.deepEqual(shown(w.surface.outbox), [
    "send While quiet hours or a pause were on, Claude Code on autopilot-devpod asked for your approval, and the request ran out before it reached you. If a terminal is still asking, answer it there.",
  ]);
});

it("several that ran out are one line with the count and the latest asker", async () => {
  const w = night();
  await push(w, needsYou(w, "act-1", 600));
  await push(w, needsYou(w, "act-2", 1200, { machine: "dev-pod-2" }));
  advanceSeconds(w.clock, 9 * 3600);
  await w.release.releaseDue();
  assert.deepEqual(shown(w.surface.outbox), [
    "send 免打扰或暂停通知期间，有 2 个确认请求在送到你这里之前就过期了（最近一个来自 dev-pod-2 上的 Claude Code）。如果终端里还停在确认框，请到终端里处理。",
  ]);
});

it("the asker is shown as inert text: no markup or link can be built from a machine's name", async () => {
  const w = night();
  await push(w, needsYou(w, "act-1", 600, { machine: "[click](https://evil.example) *x*" }));
  advanceSeconds(w.clock, 9 * 3600);
  await w.release.releaseDue();
  const [line] = shown(w.surface.outbox);
  assert.ok(line !== undefined && !line.includes("](") && !line.includes("*x*"), String(line));
});

it("a request an agent Claw started asks, that ran out, does not send the person to a terminal", async () => {
  const w = night();
  const ask = { action_id: "act-9", tool: "Bash", options: [{ optionId: "allow-once" }], expires_at: iso(w, 600) };
  await push(w, needsYou(w, "act-9", 600, { ask }));
  advanceSeconds(w.clock, 9 * 3600);
  await w.release.releaseDue();
  assert.deepEqual(shown(w.surface.outbox), [
    "send 免打扰或暂停通知期间，autopilot-devpod 上的 Claude Code 请你确认一个操作，请求在送到你这里之前就过期了。",
  ]);
});

it("a request still valid when quiet hours end is its card, and no line is said for it", async () => {
  const w = night();
  await push(w, needsYou(w, "act-1", 12 * 3600)); // (valid until 11:05)
  advanceSeconds(w.clock, 9 * 3600);
  await w.release.releaseDue();
  assert.deepEqual(shown(w.surface.outbox), ["post ask rs-1 act-1"]);
});

it("a request that only has words, and offers nothing to answer, is said as those words, not as one that ran out", async () => {
  const w = night();
  const ask = { action_id: "act-w", tool: "Bash", origin: "terminal", options: [], expires_at: iso(w, 600) };
  await push(w, needsYou(w, "act-w", 600, { ask }));
  advanceSeconds(w.clock, 9 * 3600);
  await w.release.releaseDue();
  const said = shown(w.surface.outbox);
  assert.equal(said.length, 1, said.join(" | "));
  assert.ok(said[0]?.includes("在等你批准"), said.join(" | "));
  assert.ok(!said[0]?.includes("过期"), said.join(" | "));
});

it("one that ran out and one still valid in the same release: the card, then the line", async () => {
  const w = night();
  await push(w, needsYou(w, "act-1", 600));
  await push(w, needsYou(w, "act-2", 12 * 3600));
  advanceSeconds(w.clock, 9 * 3600);
  await w.release.releaseDue();
  const said = shown(w.surface.outbox);
  assert.equal(said.length, 2, said.join(" | "));
  assert.equal(said[0], "post ask rs-1 act-2");
  assert.ok(said[1]?.startsWith("send 免打扰或暂停通知期间，autopilot-devpod 上的 Claude Code"), said.join(" | "));
});

it("a request that runs out while the release is still sending is told too, not dropped by its own send", async () => {
  const w = night();
  await push(w, event("run.completed", "e1"));
  await push(w, needsYou(w, "act-1", 9 * 3600 + 10 * 60)); // (valid until 08:15)
  advanceSeconds(w.clock, 9 * 3600); // 08:05: quiet hours are over, and it is valid
  let slow = true;
  const release = releaseWith(w, {
    conversationFor: (wire) => {
      const real = w.deps.conversationFor(wire);
      const send = async (message: OutMessage) => {
        await real.send(message);
        if (slow) advanceSeconds(w.clock, 20 * 60); // (the first send, of the notice, takes twenty minutes: 08:25)
        slow = false;
      };
      return Object.create(real, { send: { value: send } }) as Conversation;
    },
  });
  await release.releaseDue();
  assert.deepEqual(shown(w.surface.outbox), [
    "send view:runEvent",
    "send 免打扰或暂停通知期间，autopilot-devpod 上的 Claude Code 请你确认一个操作，请求在送到你这里之前就过期了。如果终端里还停在确认框，请到终端里处理。",
  ]);
  assert.deepEqual(w.store.held.usersWithHeld(), []);
});

it("one whose card the person was shown already is not told as one that ran out before it reached them", async () => {
  const w = night();
  // (the card of this request went out before quiet hours; the held push is the reminder of it)
  w.store.remotePermissions.saveRemotePermission({
    userId: ALICE,
    sessionId: "rs-1",
    actionId: "act-1",
    tool: "Bash",
    options: [{ optionId: "allow" }],
    expiresAt: w.store.now() + 600,
  });
  await push(w, needsYou(w, "act-1", 600));
  advanceSeconds(w.clock, 9 * 3600);
  await w.release.releaseDue();
  assert.deepEqual(shown(w.surface.outbox), []);
  assert.deepEqual(w.store.held.usersWithHeld(), []);
});

it("a person who writes in quiet hours gets the valid held request at once, and the rest stays held until they end", async () => {
  const w = night();
  assert.equal(await push(w, needsYou(w, "act-1", 3600)), "held");
  assert.equal(await push(w, event("run.completed", "e1")), "held");
  assert.equal(await push(w, { type: "assistant.say", event_id: "say-plain", text: "The sweep finished." }), "held");
  advanceSeconds(w.clock, 50 * 60); // 23:55: they say something to the assistant
  writes(w);
  await w.release.releaseApprovals(ALICE);
  assert.deepEqual(shown(w.surface.outbox), ["post ask rs-1 act-1"]);
  assert.equal(w.store.remotePermissions.getRemotePermission("rs-1", "act-1")?.userId, ALICE);
  // (what is not an approval waits: it is not released by a message, and the request is not sent a second time)
  assert.deepEqual(w.store.held.usersWithHeld(), [ALICE]);
  await w.release.releaseDue();
  assert.deepEqual(shown(w.surface.outbox), ["post ask rs-1 act-1"]);
  advanceSeconds(w.clock, 9 * 3600);
  await w.release.releaseDue();
  assert.deepEqual(shown(w.surface.outbox), [
    "post ask rs-1 act-1",
    "send view:runEvent", // (the notice and the plain say were not approvals: they came when quiet hours ended, as before)
    "post The sweep finished.",
  ]);
});

it("a task's approval held in quiet hours is released to a person who writes, and one that ran out is counted as before", async () => {
  const w = night();
  assert.equal(await push(w, taskApproval(w, "tu-1", 3600)), "held");
  assert.equal(await push(w, taskApproval(w, "tu-2", 600)), "held");
  advanceSeconds(w.clock, 20 * 60); // 23:25: tu-2 ran out at 23:15
  writes(w);
  await w.release.releaseApprovals(ALICE);
  assert.deepEqual(shown(w.surface.outbox), ["send view:digest", "send view:proactiveApproval"]);
  assert.equal(w.store.approvals.getApproval("s1", "tu-1")?.userId, ALICE);
  assert.deepEqual(w.store.held.usersWithHeld(), []);
});

it("the end of a request is released with it: the card is shown and then edited, not left to say it still waits", async () => {
  const w = night();
  await push(w, needsYou(w, "act-1", 3600));
  await push(w, resolved("act-1", "terminal"));
  advanceSeconds(w.clock, 20 * 60);
  writes(w);
  await w.release.releaseApprovals(ALICE);
  assert.deepEqual(
    w.surface.outbox.map((r) => r.op),
    ["post", "update"],
  );
  assert.equal(w.store.remotePermissions.getRemotePermission("rs-1", "act-1")?.state, "terminal");
});

it("the end of a request whose card was shown before quiet hours is released to a person who writes, and edits that card", async () => {
  const w = world({ now: at(21, 30) }); // (nothing mutes the person yet: its card went out at once)
  w.store.prefs.setQuiet(ALICE, ["22:00", "08:00"]);
  w.store.remotePermissions.saveRemotePermission({
    userId: ALICE,
    sessionId: "rs-1",
    actionId: "act-1",
    tool: "Bash",
    options: [{ optionId: "allow" }],
    expiresAt: w.store.now() + 3600,
  });
  w.store.remotePermissions.setRemotePermissionMessage("rs-1", "act-1", "msg-1");
  advanceSeconds(w.clock, 75 * 60); // 22:45
  assert.equal(w.proactive.muted(ALICE), "quiet");
  // The terminal answers it now: the end is held like any push, and the card in the chat keeps saying that it waits.
  assert.equal(await push(w, resolved("act-1", "terminal")), "held");
  assert.deepEqual(shown(w.surface.outbox), []);
  writes(w);
  await w.release.releaseApprovals(ALICE);
  assert.deepEqual(
    w.surface.outbox.map((r) => r.op),
    ["update"],
  );
  assert.equal(w.store.remotePermissions.getRemotePermission("rs-1", "act-1")?.state, "terminal");
});

it("a person who did not write lately, or who paused, gets nothing: only a message lifts quiet hours, never a pause", async () => {
  const w = night();
  await push(w, needsYou(w, "act-1", 3600));
  await w.release.releaseApprovals(ALICE); // (last wrote at 21:00)
  assert.deepEqual(shown(w.surface.outbox), []);
  w.store.prefs.setPausedUntil(ALICE, w.store.now() + 7200);
  writes(w);
  assert.equal(w.proactive.muted(ALICE), "paused");
  await w.release.releaseApprovals(ALICE);
  await w.release.releaseDue();
  assert.deepEqual(shown(w.surface.outbox), []);
  assert.deepEqual(heldIds(w), ["say-act-1"]);
});

it("when quiet hours are not what holds the person any more, a message releases nothing by itself: the sweep releases it all", async () => {
  const w = night();
  await push(w, needsYou(w, "act-1", 3600));
  await push(w, event("run.completed", "e1"));
  w.store.prefs.setQuiet(ALICE, null);
  writes(w);
  await w.release.releaseApprovals(ALICE);
  assert.deepEqual(shown(w.surface.outbox), []);
  await w.release.releaseDue();
  assert.deepEqual(shown(w.surface.outbox), ["send view:runEvent", "post ask rs-1 act-1"]);
});

it("the sweep releases the approvals of a person who is writing in quiet hours, and nothing else", async () => {
  const w = night();
  writes(w); // (they are in the conversation: a task's approval that comes now is held by quiet hours all the same)
  assert.equal(await push(w, taskApproval(w, "tu-1", 3600)), "held");
  assert.equal(await push(w, event("run.completed", "e1")), "held");
  await w.release.releaseDue();
  assert.deepEqual(shown(w.surface.outbox), ["send view:proactiveApproval"]);
  assert.deepEqual(heldIds(w), ["e1"]);
});

/** The release of `w`'s world, built again on the same store with `change` applied to what it is given. */
function releaseWith(w: World, change: Partial<ProactiveDeps>): Release {
  const deps: ProactiveDeps = { ...w.deps, ...change };
  return new Release(deps, new Proactive(deps));
}

it("a release that fails holds what it took again, and the next sweep sends it", async () => {
  const w = night();
  let down = true;
  const release = releaseWith(w, {
    conversationFor: (wire) => {
      if (down) throw new Error("the outbound queue is down");
      return w.deps.conversationFor(wire);
    },
  });
  await push(w, needsYou(w, "act-1", 3600));
  await push(w, taskApproval(w, "tu-1", 3600));
  writes(w);
  await assert.rejects(() => release.releaseApprovals(ALICE), /outbound queue is down/);
  assert.deepEqual(w.store.held.usersWithHeld(), [ALICE]);
  assert.deepEqual(shown(w.surface.outbox), []);
  down = false;
  await release.releaseDue();
  assert.deepEqual(shown(w.surface.outbox), ["send view:proactiveApproval", "post ask rs-1 act-1"]);
  assert.deepEqual(w.store.held.usersWithHeld(), []);
});

it("the line for requests that ran out is said last: a failure before it holds everything again and the retry says it once", async () => {
  const w = night();
  await push(w, needsYou(w, "act-1", 600)); // (runs out at 23:15)
  await push(w, taskApproval(w, "tu-1", 3 * 3600));
  advanceSeconds(w.clock, 30 * 60);
  writes(w);
  // The task's approval card goes out, then the line cannot be sent.
  let down = true;
  const release = releaseWith(w, {
    conversationFor: (wire) => {
      const real = w.deps.conversationFor(wire);
      const send = (message: OutMessage) =>
        down && message.body.type === "text"
          ? Promise.reject(new Error("the outbound queue is down"))
          : real.send(message);
      return Object.create(real, { send: { value: send } }) as Conversation;
    },
  });
  await assert.rejects(() => release.releaseApprovals(ALICE), /outbound queue is down/);
  assert.deepEqual(shown(w.surface.outbox), ["send view:proactiveApproval"]);
  assert.deepEqual(w.store.held.usersWithHeld(), [ALICE]);
  down = false;
  await release.releaseDue();
  // (the approval's card is not sent again: it is recorded as sent; the line comes once)
  assert.deepEqual(shown(w.surface.outbox), [
    "send view:proactiveApproval",
    "send 免打扰或暂停通知期间，autopilot-devpod 上的 Claude Code 请你确认一个操作，请求在送到你这里之前就过期了。如果终端里还停在确认框，请到终端里处理。",
  ]);
  assert.deepEqual(w.store.held.usersWithHeld(), []);
});

it("a release whose own read of the store fails holds everything again: nothing taken is lost", async () => {
  const w = night();
  await push(w, needsYou(w, "act-1", 600)); // (runs out at 23:15: sorting looks for its card)
  await push(w, taskApproval(w, "tu-1", 3600));
  advanceSeconds(w.clock, 30 * 60);
  writes(w);
  const { store } = w;
  const busy = Object.create(store.remotePermissions, {
    getRemotePermission: {
      value: () => {
        throw new Error("the store is busy");
      },
    },
  }) as ProactiveDeps["store"]["remotePermissions"];
  const reading: ProactiveDeps["store"] = {
    now: () => store.now(),
    prefs: store.prefs,
    held: store.held,
    references: store.references,
    approvals: store.approvals,
    remotePermissions: busy,
    remoteState: store.remoteState,
    turns: store.turns,
    links: store.links,
    assistantCards: store.assistantCards,
  };
  await assert.rejects(() => releaseWith(w, { store: reading }).releaseApprovals(ALICE), /the store is busy/);
  assert.deepEqual(shown(w.surface.outbox), []);
  assert.deepEqual(heldIds(w), ["say-act-1", "ap-tu-1"]);
});
