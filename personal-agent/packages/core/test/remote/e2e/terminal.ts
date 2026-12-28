// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

// A chat attached to a conversation open in a terminal, for the tests of what the person reads there. The connector is the test's:
// each prompt is only recorded, and the test sends the events the real one sends, when it wants.
import type { Recorded } from "../../../../../test-support/surface.js";
import assert from "node:assert/strict";

import type { FakeCommand, FakeRemote } from "../../../../../test-support/remote-fake.js";
import { ALICE, type RemoteWorld, Script } from "../../../../../test-support/remote-world.js";
import { AAD } from "./helpers.js";
import { ATTACH_AGENT, type Json, agentsCard, attachCaps, buttonsIn, dataOf, press } from "./menu.js";

export const quiet = (ms = 150): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A connector that types into the terminal of the conversation it holds open, and can take back what it has not typed. */
function typingCaps(w: RemoteWorld): Record<string, Json> {
  const caps = attachCaps(w.test.clock.epochMs() / 1000, { change: { terminal_input: true, withdraw: true } });
  const live = ((caps["claude-attach"]?.["resumable"] ?? []) as Json[])[1];
  if (live) live["input"] = "terminal";
  return caps;
}

export class Terminal extends Script {
  readonly prompts: FakeCommand[] = [];
  /** What the machine does with a prompt before Claw has answered its send. */
  atOnce: ((srv: FakeRemote, cmd: FakeCommand, seq: number) => Promise<unknown>) | null = null;

  protected override async handle(srv: FakeRemote, cmd: FakeCommand): Promise<void> {
    if (cmd.type === "prompt") {
      this.prompts.push(cmd);
      await this.atOnce?.(srv, cmd, srv.seqOf(cmd));
    }
    if (cmd.type !== "session.new") return;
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

/** The stream's own closing before the chat's limit (minutes) does not come within a test: the other waits stay virtual. */
function neverPastAMinute(w: RemoteWorld): void {
  const virtual = w.virtual.sleep.bind(w.virtual);
  w.virtual.sleep = (ms, signal) =>
    ms > 60_000
      ? new Promise<void>((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            reject(signal.reason as Error);
          });
        })
      : virtual(ms, signal);
}

export interface At {
  readonly sid: string;
  readonly script: Terminal;
  readonly emit: (type: string, data: Json) => Promise<number>;
  /** Claw's number of the prompt sent as number `i` (from 0). */
  readonly seq: (i: number) => number;
}

/** Connects the (Chinese) chat to the conversation the terminal has open, from the list; left before, to the session it left. */
export async function connect(w: RemoteWorld): Promise<void> {
  await press(w, await agentsCard(w), "连上（终端照常用）");
}

/** What a test does with the session the chat is attached to now. */
function atOf(w: RemoteWorld, script: Terminal): At {
  const sid = w.test.store.remoteState.attachedRemote(AAD)?.sessionId ?? "";
  assert.ok(sid, w.said().join("\n"));
  return {
    sid,
    script,
    emit: (type, data) => w.server.emit(sid, type, data),
    seq: (i) => w.server.seqOf(script.prompts[i] as FakeCommand),
  };
}

/** The person's second machine, with a terminal of its own: the chat, which has left `at`, connects to that one. */
export async function connectSecond(w: RemoteWorld, at: At): Promise<At> {
  const caps = typingCaps(w);
  for (const row of (caps["claude-attach"]?.["resumable"] ?? []) as Json[]) row["ref"] = `laptop-${String(row["ref"])}`;
  const cid = w.server.addConnector(ALICE, "laptop", ATTACH_AGENT, { caps });
  const there = buttonsIn(await agentsCard(w)).find(
    (b) => b["title"] === "连上（终端照常用）" && dataOf(b)["connector_id"] === cid,
  );
  assert.ok(there);
  await w.click(dataOf(there));
  await w.idle();
  return atOf(w, at.script);
}

/** A chat (in Chinese) attached to a conversation open in a terminal. */
export async function attachedToTerminal(w: RemoteWorld): Promise<At> {
  neverPastAMinute(w);
  w.setLang(AAD, "zh");
  const script = new Terminal();
  w.server.addConnector(ALICE, "dev-pod", ATTACH_AGENT, { caps: typingCaps(w) });
  w.server.onCommand = script.hook;
  await connect(w);
  await w.idle();
  return atOf(w, script);
}

export const wordsOf = (r: Recorded): string => {
  if (!("message" in r)) return "";
  const { body } = r.message;
  return body.type === "text" ? body.text : body.type === "rich" ? body.markdown : "";
};

/** What the chat shows now, top to bottom, from the operation `from` on: edits in place, deleted messages gone, cards left out. */
export function shown(w: RemoteWorld, from = 0): string[] {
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
