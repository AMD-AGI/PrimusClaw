// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A turn the run's model refuses before writing anything is asked once more on MODEL_REFUSAL_FALLBACK_MODEL.
 *
 * Claude Sonnet 5.5 ends some harmless requests with stop_reason "refusal" and category "cyber", also in the middle of a long run, which
 * then lost everything it had done; Claude Sonnet 5 answers the same request. The vendor's rule is that two of the categories are asked
 * again on another model and the others are final.
 *
 * The real loop and the real provider run against a fake upstream. Its first model refuses by what the conversation holds, as the real one
 * does: once the refused text is in there, every later call to that model is refused too. The setting is read at import, hence the dynamic
 * imports; `model-refusal-fallback-unset.test.ts` is the same without it.
 */
process.env.MODEL_REFUSAL_FALLBACK_MODEL = "claude-sonnet-5";
process.env.LLM_API_STYLE = "anthropic";

import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import type { Message, ToolSchema } from "@claw/protocol";
import type { CheckpointState } from "../src/agent/index.js";
import type { ToolRouter } from "../src/tools/router.js";
import { CALL_USAGE, EXPLANATION, startRefusingUpstream, type Reply, type Request } from "./support/refusing-upstream.js";

const { agentLoop, ModelRefusedError } = await import("../src/agent/agent-loop.js");
const { registry } = await import("../src/infra/metrics.js");
type LoopOptions = import("../src/agent/agent-loop.js").LoopOptions;
type Event = Record<string, any>;

const OWN = "claude-sonnet-5.5";
const FALLBACK = "claude-sonnet-5";
/** The text the first model refuses to go on from. */
const TOUCHY = "pretend the revert never happened";

const upstream = await startRefusingUpstream();
after(() => upstream.close());

const cyber: Reply = { refuse: "cyber" };
/** The run's model refuses a conversation that holds TOUCHY and otherwise answers with `own`; the other model answers with `fallback`. */
function script(over: { refusal?: Reply; own?: Reply[]; fallback?: Reply[] }): void {
  const next = (replies: Reply[] | undefined) => replies?.shift() ?? { text: "done" };
  upstream.answer = (req) => {
    if (req.model !== OWN) return next(over.fallback);
    return JSON.stringify(req.body.messages).includes(TOUCHY) ? over.refusal ?? cyber : next(over.own);
  };
}
beforeEach(() => { upstream.requests.length = 0; script({}); });

const TOOLS = [
  { name: "lookup", description: "look something up", input_schema: { type: "object", properties: { q: { type: "string" } } } },
  { name: "write", description: "write a file", input_schema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] } },
  { name: "task", description: "run a sub-agent", input_schema: { type: "object", properties: { prompt: { type: "string" } } } },
] as ToolSchema[];
const ask = (text: string) => [{ role: "user", content: text }] as Message[];

/** The session id of the latest run: what tells its log lines from another's. */
let sessionId = "";
let runs = 0;
/** One run of the loop. Its `lookup` tool answers with TOUCHY, so a run becomes one that is refused after its first tool call. */
function run(over: Partial<LoopOptions> = {}, messages = ask(TOUCHY)) {
  const events: Event[] = [];
  const checkpoints: CheckpointState[] = [];
  sessionId = `s-refusal-${++runs}`;
  const result = agentLoop(messages, TOOLS, {
    model: OWN, apiUrl: upstream.url, apiKey: "test-key", maxTurns: 10, sessionId, userId: "u",
    router: { route: async () => TOUCHY, setHands() {}, registerChild() {}, unregisterChild() {}, hands: {} } as unknown as ToolRouter,
    onEvent: async (e) => { events.push(e as Event); },
    onCheckpoint: async (s) => { checkpoints.push(structuredClone(s)); },
    ...over,
  });
  return { result, events, checkpoints };
}
const refused = (err: unknown) => err instanceof ModelRefusedError && !err.duringToolCall;

async function counted(name: string, labels: Record<string, string>): Promise<number> {
  const values = (await registry.getSingleMetric(name)!.get()).values as Array<{ value: number; labels: Record<string, unknown> }>;
  return values.filter((v) => Object.entries(labels).every(([k, want]) => v.labels[k] === want)).reduce((sum, v) => sum + v.value, 0);
}
const FALLBACKS = "claw_brain_model_refusal_fallback_total";

/**
 * The log lines of the run `fn` makes, up to and including `last`. pino writes fd 1 with `fs.write` or `fs.writeSync`, and hands a line
 * over some time after it was logged.
 */
async function logged(last: string, fn: () => Promise<unknown>): Promise<Event[]> {
  const mod = fs as unknown as Record<"write" | "writeSync", (...a: unknown[]) => unknown>;
  const real = { write: mod.write, writeSync: mod.writeSync };
  let out = "";
  const lines = () => out.split("\n").slice(0, -1).filter((l) => l.startsWith("{")).map((l) => JSON.parse(l) as Event)
    .filter((l) => l.sessionId === sessionId);
  const seen = (fd: unknown, data: unknown) => { if (fd === 1) out += String(data); };
  mod.write = (...a) => { seen(a[0], a[1]); return real.write(...a); };
  mod.writeSync = (...a) => { seen(a[0], a[1]); return real.writeSync(...a); };
  try {
    await fn();
    const deadline = Date.now() + 5_000;
    while (!lines().some((l) => l.msg === last)) {
      assert.ok(Date.now() < deadline, `no "${last}" line was logged`);
      await new Promise((r) => setTimeout(r, 5));
    }
  } finally { mod.write = real.write; mod.writeSync = real.writeSync; }
  assert.equal(out.includes(EXPLANATION), false, "the explanation is in no log line");
  return lines();
}

// --- 1. what is asked again --------------------------------------------------------------------------------------------------------

for (const refusal of [
  { refuse: "cyber" }, { refuse: "frontier_llm" }, { refuse: "cyber", after: "thinking" }, { refuse: "cyber", after: "blank" },
] as Reply[]) {
  test(`a turn refused with nothing written is answered by the fallback model (${JSON.stringify(refusal)})`, async () => {
    script({ refusal, fallback: [{ text: "Here is how." }] });
    const { result, events } = run();
    assert.equal((await result).finalText, "Here is how.");
    assert.deepEqual(upstream.models(), [OWN, FALLBACK]);
    assert.deepEqual(events.filter((e) => e.type === "ThinkingMessage"), [], "nothing of the refused turn is shown");
    assert.equal(events.filter((e) => e.type === "ResultMessage").length, 1);
  });
}

// --- 2. what is not ----------------------------------------------------------------------------------------------------------------

for (const refuse of ["bio", "reasoning_extraction", "general_harms", "a_new_category", null, undefined]) {
  test(`a refusal in category ${refuse} ends the run as the model declining, and its category is logged`, async () => {
    script({ refusal: { refuse } });
    const lines = await logged("agent-loop.model_refused", () => assert.rejects(run().result, refused));
    assert.deepEqual(upstream.models(), [OWN]);
    const line = lines.find((l) => l.msg === "agent-loop.model_refused");
    assert.equal(line?.refusalCategory, refuse ?? undefined);
  });
}

test("a refusal after text is the answer the model gave, and one during a tool call fails the run", async () => {
  script({ refusal: { refuse: "cyber", after: "text" } });
  assert.equal((await run().result).finalText, "Partial answer.");
  script({ refusal: { refuse: "cyber", after: "tool" } });
  await assert.rejects(run().result, (err: unknown) => err instanceof ModelRefusedError && err.duringToolCall);
  assert.deepEqual(upstream.models(), [OWN, OWN]);
});

// --- 3. the run stays on the model that answered -----------------------------------------------------------------------------------

test("a run refused half way goes on, and to its end, on the fallback model; the next run starts on its own again", async () => {
  script({ own: [{ tool: "lookup" }], fallback: [{ tool: "lookup" }, { tool: "lookup" }, { text: "The report." }] });
  const { result } = run({}, ask("optimize it"));
  assert.equal((await result).finalText, "The report.");
  assert.deepEqual(upstream.models(), [OWN, OWN, FALLBACK, FALLBACK, FALLBACK]);

  upstream.requests.length = 0;
  script({ own: [{ text: "Hello." }] });
  await run({}, ask("hello")).result;
  assert.deepEqual(upstream.models(), [OWN]);
});

test("a run resumed from its checkpoint stays on the fallback model and does not ask its own again", async () => {
  script({ own: [{ tool: "lookup" }], fallback: [{ tool: "lookup" }] });
  const first = run({}, ask("optimize it"));
  await first.result;
  const [before, moved] = first.checkpoints;
  assert.equal("refusal_fallback_model" in before!, false, "a run on its own model does not name one");
  assert.equal(moved!.refusal_fallback_model, FALLBACK);

  upstream.requests.length = 0;
  script({ fallback: [{ tool: "lookup" }, { text: "Finished." }] });
  const resumed = run({ resumeFrom: JSON.parse(JSON.stringify(moved)) });
  assert.equal((await resumed.result).finalText, "Finished.");
  assert.deepEqual(upstream.models(), [FALLBACK, FALLBACK]);
  assert.equal(resumed.checkpoints[0]!.refusal_fallback_model, FALLBACK, "and the next resume does too");

  // A Brain that was given another fallback model in between keeps the run on the one it moved to: one move a run.
  upstream.requests.length = 0;
  script({ fallback: [cyber] });
  await assert.rejects(run({ resumeFrom: { ...JSON.parse(JSON.stringify(moved)), refusal_fallback_model: "claude-earlier-setting" } }).result, refused);
  assert.deepEqual(upstream.models(), ["claude-earlier-setting"]);
  // Also when the run's own model has become that one in between.
  upstream.requests.length = 0;
  script({ fallback: [cyber] });
  await assert.rejects(run({ model: "claude-earlier-setting", resumeFrom: { ...JSON.parse(JSON.stringify(moved)), refusal_fallback_model: "claude-earlier-setting" } }).result, refused);
  assert.deepEqual(upstream.models(), ["claude-earlier-setting"]);

  // From a checkpoint of before the move (or of a Brain that knows no such field) the run's own model is asked, refuses, and the one
  // retry follows, as in the attempt that was interrupted.
  upstream.requests.length = 0;
  script({ fallback: [{ text: "Finished." }] });
  await run({ resumeFrom: JSON.parse(JSON.stringify(before)) }).result;
  assert.deepEqual(upstream.models(), [OWN, FALLBACK]);
});

test("a run stopped inside a turn the fallback model answered resumes on that model", async () => {
  script({ fallback: [{ tool: "lookup" }] });
  const journal: CheckpointState[] = [];
  await run({ onTurnJournal: async (s) => { journal.push(structuredClone(s)); } }).result;
  const midTurn = journal.find((s) => s.pending_turn)!;

  upstream.requests.length = 0;
  await run({ resumeFrom: JSON.parse(JSON.stringify(midTurn)) }).result;
  assert.deepEqual(upstream.models(), [FALLBACK]);
});

test("an approval summary of a run that moved is written by the model it moved to", async () => {
  script({ own: [{ tool: "lookup" }], fallback: [{ tool: "lookup" }] });
  const hitl = {
    willAsk: () => false,
    async beforeToolUse({ input, explain }: any) {
      await explain.complete("summarize", "a call", 50).catch(() => {});
      return { action: "allow", input };
    },
  };
  await run({ hitl: hitl as never }, ask("optimize it")).result;
  const summaries = upstream.requests.filter((r) => r.body.system === "summarize").map((r) => r.model);
  assert.deepEqual(summaries, [OWN, FALLBACK]);
});

// --- 4. when the fallback model does not answer either ------------------------------------------------------------------------------

/**
 * Runs `fn` with every wait before a retry, the loop's or the provider's client's, cut to nothing, and returns those waits. The deadlines
 * of a call (10 minutes) and the timers `fetch` sets for its connections are left as they are.
 */
async function retryWaits(fn: () => Promise<unknown>): Promise<number[]> {
  const real = globalThis.setTimeout;
  const waits: number[] = [];
  globalThis.setTimeout = ((cb: () => void, ms = 0, ...args: []) => {
    const isWait = ms >= 300 && ms <= 60_000 && !new Error().stack!.includes("undici");
    if (isWait) waits.push(ms);
    return real(cb, isWait ? 0 : ms, ...args);
  }) as typeof setTimeout;
  try { await fn(); } finally { globalThis.setTimeout = real; }
  return waits;
}

const unanswered: Array<[string, Reply, "refused" | "empty" | "failed"]> = [
  ["refuses too", { refuse: "cyber" }, "refused"],
  ["refuses after some text", { refuse: "cyber", after: "text" }, "refused"],
  ["refuses during a tool call", { refuse: "bio", after: "tool" }, "refused"],
  ["writes nothing", { text: "\n" }, "empty"],
  ["is unknown to the gateway", { status: 400, message: "Invalid model name passed in model=claude-sonnet-5" }, "failed"],
  ["is not found", { status: 404, message: "model not found" }, "failed"],
  ["may not be called with the run's key", { status: 403, message: "key not allowed to access model" }, "failed"],
  ["is rate limited", { status: 429, message: "No deployments available, try again in 8 seconds", retryAfter: 8 }, "failed"],
  ["is rate limited behind the gateway", { status: 503, message: "RateLimitError: quota exceeded" }, "failed"],
];
for (const [what, reply, outcome] of unanswered) {
  test(`a fallback model that ${what} ends the run as the refusal it was, after one call`, async () => {
    script({ fallback: [reply] });
    const was = await counted(FALLBACKS, { category: "cyber", outcome });
    const waits = await retryWaits(async () => {
      const { result, events } = run();
      await assert.rejects(result, refused);
      assert.deepEqual(events, [], "nothing of the second call reaches the user");
    });
    assert.deepEqual(upstream.models(), [OWN, FALLBACK]);
    assert.deepEqual(waits, []);
    assert.equal(await counted(FALLBACKS, { category: "cyber", outcome }), was + 1);
  });
}

for (const [what, reply] of [["cut off", "cut"], ["overloaded", { status: 529, message: "Overloaded" }]] as Array<[string, Reply]>) {
  test(`a fallback model that is ${what} once is asked again as on any turn, and one that stays so ends the run as the refusal`, async () => {
    script({ fallback: [reply, { text: "Here is how." }] });
    const once = await retryWaits(async () => assert.equal((await run().result).finalText, "Here is how."));
    assert.deepEqual(upstream.models(), [OWN, FALLBACK, FALLBACK]);
    assert.equal(once.length, 1);

    upstream.answer = (req) => (req.model === OWN ? cyber : reply);
    const was = await counted(FALLBACKS, { category: "cyber", outcome: "failed" });
    const always = await retryWaits(() => assert.rejects(run().result, refused));
    assert.equal(always.length, 3, "the retries of any turn, and no more");
    assert.equal(await counted(FALLBACKS, { category: "cyber", outcome: "failed" }), was + 1, "one refused turn is one count");
  });
}

test("once the run has moved, a rate limit is waited out as on any turn", async () => {
  const limited: Reply = { status: 429, message: "rate limit" };
  script({ fallback: [{ tool: "lookup" }, limited, limited, limited, { text: "Finished." }] });
  const waits = await retryWaits(async () => assert.equal((await run().result).finalText, "Finished."));
  assert.deepEqual(upstream.models(), [OWN, FALLBACK, FALLBACK, FALLBACK, FALLBACK, FALLBACK]);
  assert.equal(waits.length, 3, "two of the provider's client, then one of the loop");
});

test("a run that had reported something ends with that when the fallback model does not answer, as without one", async () => {
  script({ fallback: [{ status: 404, message: "model not found" }] });
  const said = [...ask("optimize it"), { role: "assistant", content: "Half way." }, { role: "user", content: TOUCHY }] as Message[];
  const resumeFrom = {
    messages: said, turns_completed: 1, text_parts: ["Half way."], error_count: 0, tool_calls_by_name: {}, total_tool_calls: 0,
    elapsed_ms_before: 0, setup_commands: [], usage: { input_tokens: 0, output_tokens: 0, cache_read: 0, cache_create: 0, turns: 1 },
  } as CheckpointState;
  assert.equal((await run({ resumeFrom }).result).finalText, "Half way.");
  assert.deepEqual(upstream.models(), [OWN, FALLBACK]);
});

test("text the fallback model wrote before it refused is taken back from the screen", async () => {
  script({ fallback: [{ refuse: "cyber", after: "text" }] });
  const { result, events } = run({ streamTextAs: "say" });
  await assert.rejects(result, refused);
  assert.deepEqual(events.map((e) => [e.type, e.actionId]), [["toolTextDelta", events[0]!.actionId], ["toolTextVoid", events[0]!.actionId]]);
});

test("white space the refused turn wrote is taken back before the fallback model's text is shown", async () => {
  script({ refusal: { refuse: "cyber", after: "blank" }, fallback: [{ text: "Here is how." }] });
  const { result, events } = run({ streamTextAs: "say" });
  await result;
  const shown = events.filter((e) => e.type.startsWith("toolText")).map((e) => [e.type, e.actionId]);
  const [blank, answer] = [shown[0]![1], shown[2]![1]];
  assert.notEqual(blank, answer);
  assert.deepEqual(shown, [["toolTextDelta", blank], ["toolTextVoid", blank], ["toolTextDelta", answer]]);
});

test("a run that is on the fallback model already is not asked again, from its start or once it moved", async () => {
  upstream.answer = () => cyber;
  await assert.rejects(run({ model: FALLBACK }).result, refused);
  assert.deepEqual(upstream.models(), [FALLBACK]);

  upstream.requests.length = 0;
  script({ fallback: [{ tool: "lookup" }, cyber] });
  await assert.rejects(run().result, refused);
  assert.deepEqual(upstream.models(), [OWN, FALLBACK, FALLBACK]);
});

test("a stop while the fallback model answers ends the run as a stop, not as a refusal", async () => {
  const stop = new AbortController();
  upstream.answer = (req) => {
    if (req.model === OWN) return cyber;
    setImmediate(() => stop.abort(new Error("stopped")));
    return "hang";
  };
  const tokens = await counted("claw_brain_llm_tokens_total", { kind: "input" });
  await assert.rejects(run({ signal: stop.signal }).result, (err: unknown) => !(err instanceof ModelRefusedError));
  assert.deepEqual(upstream.models(), [OWN, FALLBACK]);
  assert.equal(await counted("claw_brain_llm_tokens_total", { kind: "input" }), tokens + CALL_USAGE.input_tokens, "the refused call is counted");
});

// --- 5. the request is one the other model takes ------------------------------------------------------------------------------------

test("the fallback model gets the request the provider makes for it, with the history as it is", async () => {
  script({ own: [{ tool: "lookup", thinking: "sig-of-own-model" }] });
  await run({ effort: "low" }, ask("optimize it")).result;
  const [, own, other] = upstream.requests as [Request, Request, Request];
  assert.deepEqual([own.model, other.model], [OWN, FALLBACK]);
  const { model: _own, ...ownBody } = own.body;
  const { model: _other, ...otherBody } = other.body;
  assert.deepEqual(otherBody, ownBody);
  assert.deepEqual(Object.keys(otherBody).sort(), ["max_tokens", "messages", "output_config", "stream", "tools"]);
  // The API drops a thinking block the model cannot read; it asks clients not to strip it.
  assert.deepEqual(other.body.messages[1].content[0], { type: "thinking", thinking: "", signature: "sig-of-own-model" });
  assert.equal(other.headers["x-api-key"], "test-key");
});

test("what a request carries for one kind of model only is decided by the model it goes to", async () => {
  // `eager_input_streaming` is sent to Claude models only.
  upstream.answer = (req) => (req.model === "other-model" ? cyber : { text: "done" });
  await run({ model: "other-model", streamToolText: ["write"] }).result;
  const eager = upstream.requests.map((r) => [r.model, r.body.tools.some((t: Event) => t.eager_input_streaming)]);
  assert.deepEqual(eager, [["other-model", false], [FALLBACK, true]]);
});

test("a tool call the fallback model could not finish within the output limit is asked for with the larger one", async () => {
  script({ fallback: ["too_long", { text: "Written." }] });
  assert.equal((await run().result).finalText, "Written.");
  assert.deepEqual(upstream.requests.map((r) => [r.model, r.body.max_tokens]), [[OWN, 16384], [FALLBACK, 16384], [FALLBACK, 32768]]);
});

test("the first call on the fallback model is not counted as a lost prompt cache entry", async () => {
  const lost = () => counted("claw_brain_llm_cache_entry_lost_total", {});
  const was = await lost();
  script({ own: [{ tool: "lookup" }] });
  const uses: Array<number | undefined> = [];
  await run({ onCacheUse: (at) => { uses.push(at); } }, ask("optimize it")).result;
  assert.deepEqual(upstream.models(), [OWN, OWN, FALLBACK]);
  assert.equal(await lost(), was);
  assert.deepEqual(uses.map((at) => typeof at), ["number", "undefined", "number"]);
});

// --- 6. sub-agents -----------------------------------------------------------------------------------------------------------------

test("a sub-agent's refused turn is asked again too, its run stays there, and its parent's does not move", async () => {
  script({ own: [{ tool: "task", input: { prompt: TOUCHY } }], fallback: [{ text: "Sub done." }] });
  const { result } = run({ hands: {} as never }, ask("delegate it"));
  upstream.answer = ((answer) => (req: Request, n: number) =>
    // The parent's second turn holds the sub-agent's prompt in its own tool call; it is not what is refused here.
    (req.model === OWN && req.body.messages.length > 1 ? { text: "All done." } as Reply : answer(req, n)))(upstream.answer);
  assert.equal((await result).finalText, "All done.");
  assert.deepEqual(upstream.models(), [OWN, OWN, FALLBACK, OWN]);
});

test("a sub-agent of a run that moved starts on the model the run is on", async () => {
  script({ fallback: [{ tool: "task", input: { prompt: "count the files" } }, { text: "Twelve." }, { text: "All done." }] });
  assert.equal((await run({ hands: {} as never }).result).finalText, "All done.");
  assert.deepEqual(upstream.models(), [OWN, FALLBACK, FALLBACK, FALLBACK]);
});

// --- 7. what the run records --------------------------------------------------------------------------------------------------------

test("both calls are in the run's usage and in the token metrics, and the answer names the model that gave it", async () => {
  for (const [fallback, answered] of [[{ text: "Here is how." }, true], [cyber, false]] as Array<[Reply, boolean]>) {
    script({ fallback: [fallback] });
    const tokens = await counted("claw_brain_llm_tokens_total", { kind: "input" });
    const { result, events } = run();
    if (answered) {
      assert.deepEqual((await result).tokenUsage, {
        input_tokens: 2 * CALL_USAGE.input_tokens, output_tokens: 2 * CALL_USAGE.output_tokens,
        cache_create: 2 * CALL_USAGE.cache_creation_input_tokens, cache_read: 0, turns: 2,
      });
      assert.equal(events.find((e) => e.type === "AssistantMessage")?.routed_model, FALLBACK);
    } else {
      await assert.rejects(result, refused);
    }
    assert.equal(await counted("claw_brain_llm_tokens_total", { kind: "input" }), tokens + 2 * CALL_USAGE.input_tokens);
  }
});

test("a retry is one log line with the category and the two models, and one count", async () => {
  const was = await counted(FALLBACKS, { category: "frontier_llm", outcome: "answered" });
  script({ refusal: { refuse: "frontier_llm" } });
  const lines = await logged("agent-loop.finished", () => run().result);
  const retries = lines.filter((l) => l.msg === "agent-loop.refusal_fallback");
  assert.equal(retries.length, 1);
  const { refusalCategory, model, fallbackModel, outcome } = retries[0]!;
  assert.deepEqual({ refusalCategory, model, fallbackModel, outcome },
    { refusalCategory: "frontier_llm", model: OWN, fallbackModel: FALLBACK, outcome: "answered" });
  assert.equal(await counted(FALLBACKS, { category: "frontier_llm", outcome: "answered" }), was + 1);
});

test("under a review's pool the second call takes a turn, and with none left it is not made", async () => {
  const roomy = { left: 2, used: 0 };
  assert.equal((await run({ turnPool: roomy }).result).turns, 2);
  assert.deepEqual(roomy, { left: 0, used: 2 });

  upstream.requests.length = 0;
  await assert.rejects(run({ turnPool: { left: 1, used: 0 } }).result, refused);
  assert.deepEqual(upstream.models(), [OWN]);
});

test("the text-only reply at the turn cap is asked again as any other turn", async () => {
  script({ own: [{ tool: "lookup" }], fallback: [{ text: "Findings so far." }] });
  assert.equal((await run({ maxTurns: 1, reportAtTurnCap: true }, ask("optimize it")).result).finalText, "Findings so far.");
  assert.deepEqual(upstream.models(), [OWN, OWN, FALLBACK]);
});
