// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/** The lists of a person with many machines, terminals and old sessions are cards Teams takes (it refuses a message above about 28 KB). */
import assert from "node:assert/strict";
import { test } from "node:test";

import { remoteView } from "@primusclaw/personal-agent";

import { type CardMessage } from "../../src/cards/kit.js";
import { agentsCard, earlierCard, sessionsCard } from "../../src/views/remote/index.js";
import { TERMINAL_CARD_SAFE_BYTES } from "../../src/views/remote/permission-cards.js";
import { SETUP, agent, connector, session } from "./fixtures.js";

const NOW = 1_761_700_000;
const HOUR = 3600;
const TITLE = "把较早的会话列表限制在一张卡片能放下的大小里，并说明还有多少个会话没有列出来，再检查第一张列表";
const FOLDER = "/home/robin/work/projects/personal-agent/packages/core/src/remote-view";
const id = (kind: number, n: number): string => `2f6c0b8e-8f6e-4c5e-9d0${String(kind)}-${String(n).padStart(12, "0")}`;

/** A machine: per Claude Code one agent that starts sessions and one that lists twelve conversations, all in `state`. */
function machine(m: number, claudes: number, state: "live" | "idle") {
  const lists = (a: number) => ({
    watch_live: true,
    terminal_input: true,
    hidden_count: 2,
    resumable: Array.from({ length: 12 }, (_, n) => ({
      ref: id(1, m * 1000 + a * 100 + n),
      title: `${String(n)} ${TITLE}`,
      cwd: FOLDER,
      updated_at: NOW - n * HOUR,
      state,
      ...(state === "live" ? { input: "terminal", activity: "working" } : {}),
    })),
  });
  const starts = { roots: [FOLDER, "/data/exp"], unattended: true, unattended_allowed: true, ask_mode: "default" };
  const named = (a: number) => `Claude Code (dev pod, /home/robin/work/${String(a)})`;
  return connector({
    connectorId: id(2, m),
    name: `robin-dev-pod-${String(m)}`,
    online: true,
    version: "0.3.21",
    agents: Array.from({ length: claudes }, (_, a) => [
      agent({ agentId: `claude-${String(a)}`, kind: "claude", name: named(a), capabilities: starts }),
      agent({
        agentId: `claude-${String(a)}-sessions`,
        kind: "attach",
        name: `${named(a)} (existing sessions)`,
        capabilities: lists(a),
      }),
    ]).flat(),
  });
}

const owned = (count: number, updatedAt: string) => {
  const sessions = Array.from({ length: count }, (_, n) =>
    session({
      sessionId: id(3, n),
      connectorId: id(2, 0),
      agentId: "claude-0",
      cwd: FOLDER,
      status: "active",
      updatedAt,
    }),
  );
  return { sessions, names: new Map(sessions.map((s) => [s.sessionId, { title: TITLE, ref: "" }])) };
};

const bytes = (card: CardMessage): number => new TextEncoder().encode(JSON.stringify(card)).length;
const fits = (card: CardMessage, what: string): void => {
  assert.ok(bytes(card) < TERMINAL_CARD_SAFE_BYTES, `${what}: ${String(bytes(card))} bytes`);
};
const common = { attached: null, now: NOW, lang: "zh" as const, setup: SETUP };

test("Earlier sessions with 36 conversations and 15 old sessions is a card Teams takes", () => {
  const old = owned(15, "2025-10-20T05:00:00Z");
  const view = remoteView.earlierView(id(2, 0), { ...common, ...old, connectors: [machine(0, 3, "idle")] });
  assert.ok(view);
  fits(earlierCard(view), "the earlier sessions");
});

test("Earlier sessions with 21 more terminals open than the list has room for is a card Teams takes", () => {
  const old = owned(15, "2025-10-20T05:00:00Z");
  const view = remoteView.earlierView(id(2, 0), { ...common, ...old, connectors: [machine(0, 3, "live")] });
  assert.ok(view);
  assert.equal(view.items.filter((i) => i.kind === "conversation").length, 15);
  fits(earlierCard(view), "the terminals under Earlier sessions");
});

test("the lists of three machines with twelve terminals open on each, and five sessions, are cards Teams takes", () => {
  const connectors = [0, 1, 2].map((m) => machine(m, 1, "live"));
  const input = { ...common, ...owned(5, new Date((NOW - HOUR) * 1000).toISOString()), connectors };
  fits(agentsCard(remoteView.agentsView(input)), "/agents");
  fits(sessionsCard(remoteView.sessionsView(input)), "/agent sessions");
});

test("with more sessions waiting for an approval than a card takes, the lists say how many more there are, and Earlier sessions lists them first", () => {
  const waits = owned(18, new Date((NOW - HOUR) * 1000).toISOString());
  const old = owned(20, "2025-10-20T05:00:00Z").sessions.slice(18);
  const input = {
    ...common,
    ...waits,
    sessions: [...old, ...waits.sessions],
    waiting: new Set(waits.sessions.map((s) => s.sessionId)),
    connectors: [0, 1, 2].map((m) => machine(m, 1, "live")),
  };
  const more = "还有 3 个等你批准的会话，在“较早的会话”里。";
  const agents = remoteView.agentsView(input);
  const sessions = remoteView.sessionsView(input);
  for (const view of [agents, sessions]) {
    assert.equal(view.listing.length, 15);
    assert.equal(JSON.stringify(view.items).split(more).length - 1, 1);
  }
  assert.ok(sessions.items.some((i) => i.kind === "badge" && i.text.includes("18")));
  fits(agentsCard(agents), "/agents");
  fits(sessionsCard(sessions), "/agent sessions");
  const earlier = remoteView.earlierView(id(2, 0), input);
  assert.ok(earlier);
  const marked = earlier.items.filter((i) => i.kind === "conversation" && i.title.includes("等你批准"));
  assert.equal(marked.length, 3);
  fits(earlierCard(earlier), "the earlier sessions");
});
