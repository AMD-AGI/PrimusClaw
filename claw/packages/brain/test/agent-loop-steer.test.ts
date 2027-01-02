// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The messages that the user sends while a run works (clients/steer.ts), through the real loop and a real HTTP answer of the API.
 * Only the model and the tools are stubbed.
 */
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { ExecuteRequest, Message, SteerMessage, ToolSchema } from "@claw/protocol";
import type { CheckpointState } from "../src/agent/index.js";
import { agentLoop, type LoopOptions } from "../src/agent/agent-loop.js";
import { SteerInbox } from "../src/clients/steer.js";

const TOOLS = [{ name: "read", description: "read", input_schema: { type: "object", properties: {} } }] as unknown as ToolSchema[];
const USE = { content: [{ type: "tool_use", id: "t1", name: "read", input: {} }], stopReason: "tool_use" };
const say = (text: string) => ({ content: [{ type: "text", text }], stopReason: "end_turn" });

let api: Server;
let waiting: SteerMessage[];
let status: number;
let asked: Array<[string | undefined, string | undefined]>;
let onAsked: () => void = () => {};

beforeEach(async () => {
  [waiting, status, asked] = [[], 200, []];
  api = createServer((req, res) => {
    asked.push([req.url, req.headers.authorization]);
    onAsked();
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, messages: waiting }));
  });
  await new Promise<void>((done) => api.listen(0, "127.0.0.1", done));
});
afterEach(() => { api.close(); });

const request = (over: Partial<ExecuteRequest> = {}) => ({
  session_id: "s-1", steerable: "person",
  run_lease: { url: `http://127.0.0.1:${(api.address() as AddressInfo).port}/v1/internal/tasks/run-1/lease`, token: "lease-token" }, ...over,
}) as ExecuteRequest;

/** Run the loop on these answers of the model. `onTurn` is called as the model is asked, with the number of the turn. */
async function run(turns: unknown[], onTurn: (turn: number) => void = () => {}, over: Partial<LoopOptions> = {}) {
  const shown: Message[][] = [];
  const events: Array<Record<string, any>> = [];
  const checkpoints: CheckpointState[] = [];
  const steer = SteerInbox.of(request());
  const result = await agentLoop([{ role: "user", content: "why is train-a pending?" }], TOOLS, {
    model: "m", apiUrl: "http://localhost:0", apiKey: "k", maxTurns: 10, sessionId: "s-1", userId: "u-1", steer,
    router: { route: async () => "pending", setHands: () => {}, spillToolResult: async () => null },
    onEvent: async (event: Record<string, unknown>) => { events.push(event); },
    onCheckpoint: async (state: CheckpointState) => { checkpoints.push(structuredClone(state)); },
    llmSession: {
      async streamTurn(messages: Message[]) {
        onTurn(shown.length);
        shown.push(structuredClone(messages));
        return { firstByteMs: 1, usage: { input_tokens: 1, output_tokens: 1, cache_create: 0, cache_read: 0 }, ...(turns[shown.length - 1] as object) };
      },
      complete: async () => "summary",
    },
    ...over,
  } as unknown as LoopOptions);
  return { result, shown, events, checkpoints, steer: steer! };
}
const last = (messages: Message[]) => String(messages.at(-1)!.content);

test("a message that comes during a tool call is shown to the model in its next turn, once, and is in the checkpoint", async () => {
  const note = { id: 7, content: "it needs 8 GPUs" };
  const { shown, checkpoints, steer, events } = await run([USE, USE, say("the quota is full")], (turn) => { if (turn === 0) waiting = [note]; });
  assert.match(last(shown[1]!), /^\[new message from the user\]: The user sent this while you were working[^]*\n\nit needs 8 GPUs$/);
  assert.equal(JSON.stringify(shown[2]).split("it needs 8 GPUs").length, 2);
  assert.deepEqual([steer.read, checkpoints[0]!.steered], [[note], [note]]);
  assert.ok(JSON.stringify(checkpoints[0]!.messages).includes("it needs 8 GPUs"));
  assert.deepEqual(events.filter((e) => e.event === "message_read").map((e) => e.ids), [[7]]);
  assert.deepEqual(asked[0], ["/v1/internal/tasks/run-1/steer", "Bearer lease-token"]);
});

test("a message that comes as the model answers is answered in the same run, after that answer", async () => {
  const { result, shown } = await run([say("train-a waits for quota"), say("train-b as well")], (turn) => {
    if (turn === 0) waiting = [{ id: 1, content: "and train-b?" }, { id: 2, content: "and train-c?" }];
  });
  assert.deepEqual(shown[1]!.slice(-2).map((m) => m.role), ["assistant", "user"]);
  assert.match(last(shown[1]!), /do not repeat it[^]*\n\nand train-b\?\n\nand train-c\?$/);
  assert.equal(result.finalText, "train-a waits for quota\ntrain-b as well");
});

test("a run that is resumed does not read again what its checkpoint holds, and reads what it does not", async () => {
  const [old, fresh] = [{ id: 1, content: "and train-b?" }, { id: 2, content: "and train-c?" }];
  waiting = [old, fresh];
  const steer = SteerInbox.of(request())!;
  steer.restore([old]);
  const resumeFrom = {
    messages: [{ role: "user", content: "and train-b?" }], turns_completed: 2, usage: { input_tokens: 0, output_tokens: 0, cache_create: 0, cache_read: 0, turns: 2 },
    text_parts: [], error_count: 0, tool_calls_by_name: {}, total_tool_calls: 0, elapsed_ms_before: 0, setup_commands: [], steered: [old],
  } as unknown as CheckpointState;
  const { shown } = await run([USE, say("done")], undefined, { steer, resumeFrom });
  assert.match(last(shown[1]!), /:\n\nand train-c\?$/);
  assert.deepEqual(steer.read, [old, fresh]);
});

test("a run goes on when the API does not answer, and reads the message after the next step", async () => {
  status = 503;
  waiting = [{ id: 1, content: "and train-b?" }];
  const { shown, steer } = await run([USE, USE, say("done")], (turn) => { if (turn === 1) status = 200; });
  assert.ok(!JSON.stringify(shown[1]).includes("train-b"));
  assert.match(last(shown[2]!), /and train-b\?$/);
  assert.equal(steer.read.length, 1);
});

test("no message is read when no turn is left to answer it, or when the run is stopped", async () => {
  waiting = [{ id: 1, content: "and train-b?" }];
  assert.deepEqual((await run([say("done")], undefined, { maxTurns: 1 })).steer.read, []);
  const stop = new AbortController();
  assert.deepEqual((await run([USE], () => stop.abort(), { signal: stop.signal })).steer.read, []);
  assert.deepEqual(asked, []);
});

test("only a turn that says so has an inbox, and a sub-agent has none", async () => {
  assert.equal(SteerInbox.of(request({ steerable: undefined })), undefined);
  assert.equal(SteerInbox.of(request({ run_lease: undefined })), undefined);
  waiting = [{ id: 1, content: "and train-b?" }];
  assert.deepEqual((await run([say("done")], undefined, { depth: 1 })).steer.read, []);
});

test("every message stays in front of the model, however many come", async () => {
  const notes = [1, 2, 3, 4, 5].map((id) => ({ id, content: `note ${id}.` }));
  const { shown } = await run([USE, USE, USE, USE, USE, say("done")], (turn) => { waiting = notes.slice(0, turn + 1); });
  for (const note of notes) assert.equal(JSON.stringify(shown.at(-1)).split(note.content).length, 2, note.content);
});

test("a message that the model was not shown before a stop is not read", async () => {
  // Stopped while the API answers, and once more after the answer, before the model is asked again.
  const fetching = new AbortController();
  waiting = [{ id: 1, content: "and train-b?" }];
  onAsked = () => fetching.abort();
  assert.deepEqual((await run([USE, say("done")], undefined, { signal: fetching.signal })).steer.read, []);
  onAsked = () => {};
  const later = new AbortController();
  const { steer, checkpoints } = await run([USE, say("done")], undefined, {
    signal: later.signal, onCheckpoint: async () => { later.abort(); },
  });
  assert.deepEqual([steer.read, checkpoints], [[], []]);
});

test("an answer that a message follows is in the checkpoint before the model goes on", async () => {
  const { checkpoints } = await run([say("train-a waits for quota"), say("train-b as well")], (turn) => {
    if (turn === 0) waiting = [{ id: 1, content: "and train-b?" }];
  });
  assert.equal(checkpoints.length, 1);
  assert.deepEqual([checkpoints[0]!.turns_completed, checkpoints[0]!.text_parts], [1, ["train-a waits for quota"]]);
  assert.match(last(checkpoints[0]!.messages), /and train-b\?$/);
});

test("no message is read when a sub-agent has used up the turns of the run", async () => {
  const turnPool = { left: 3, used: 0 };
  waiting = [{ id: 1, content: "and train-b?" }];
  const { steer } = await run([USE], undefined, {
    turnPool, router: { route: async () => { turnPool.left = 0; return "pending"; }, setHands: () => {}, spillToolResult: async () => null },
  } as unknown as Partial<LoopOptions>);
  assert.deepEqual(steer.read, []);
});

test("what a completion says about long messages is bounded, and the model is shown all of them", async () => {
  const long = [1, 2, 3].map((id) => ({ id, content: `${"x".repeat(300_000)} end ${id}` }));
  const { shown, steer } = await run([USE, say("done")], (turn) => { if (turn === 0) waiting = long; });
  assert.match(last(shown[1]!), /end 1[^]*end 2[^]*end 3$/);
  assert.deepEqual(steer.read.map((m) => m.id), [1, 2, 3]);
  assert.ok(JSON.stringify(steer.read).length < 100_000, String(JSON.stringify(steer.read).length));
});
