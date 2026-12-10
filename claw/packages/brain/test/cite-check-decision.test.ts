// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The decision model as a citation judge (`tools/web/cite-check-ports.ts`): one yes/no question per statement of a page. The
 * decision endpoint, the model judge and the pages are fakes; the ports, the check and the decision runtime are the real code.
 *
 *   CD1 a statement is asked about with its whole line and its source count exactly when `judgePrompt` shows them, and the
 *       request goes out with the run's own key to the run's own base URL
 *   CD2 yes at or above the threshold is supported, below it not supported, statement by statement and in order
 *   CD3 a refusal, an upstream error, an answer that does not fit the questions or a connection that fails: null, not a throw
 *   CD4 DECISION_MODEL blank: the model judge alone, and nothing is sent to the decision endpoint or recorded
 *   CD5 shadow: the model's verdicts are the judge's; whether the decision model agreed is recorded for an answered judgement, the
 *       model judge's time and tokens are recorded beside the decision model's, and a failure on either side records no comparison
 *   CD6 shadow: a decision call that never answers does not make the judge wait, and a defect in the shadow itself neither reaches it nor leaves a rejection unhandled
 *   CD7 shadow: the text a report is delivered as is the same, byte for byte, whatever the decision model answers, fails to
 *       answer or hangs on; live: the decision model's verdicts are what the report is rewritten by, and a failure is not checked
 */
import test from "node:test";
import assert from "node:assert/strict";
import { DecisionError, DecisionRuntime, readDecisionConfig, type DecisionCallRecord } from "@claw/utils";
import { checkReport, judgePrompt } from "../src/tools/cite-check.js";
import { CITE_CHECK_SUPPORT_MIN, decisionJudge, decisionRequest, webCiteCheckPorts } from "../src/tools/web/cite-check-ports.js";

const A = "https://docs.example.org/vllm";
const B = "https://docs.example.org/sglang";
const RUN = { apiKey: "EXAMPLE-RUN-KEY", apiUrl: "https://example.invalid/gateway" };
const SHADOW = { DECISION_MODEL: "decision-model" };
const LIVE = { DECISION_MODEL: "decision-model", DECISION_LIVE: "cite_check" };
const SIGNAL = new AbortController().signal;

const PAGES: Record<string, string> = { [A]: "vLLM runs on mi300x.", [B]: "We publish rocmimages; fp8 works." };
const REPORT = [
  "# Engines on MI300X", "",
  "vLLM supports MI300X {mi300x} [1]. SGLang ships ROCm images {rocmimages} [2].",
  "- vLLM is faster than everything {fastest} [1]",
  "- SGLang serves FP8 {fp8} [2]",
  "", "## Sources",
  `[1]: vLLM on ROCm — ${A}`,
  `[2] [SGLang on AMD](${B})`,
].join("\n");

/** What a statement written `{key}` is judged by: true when its page holds the key. */
const keyed = (statement: string, page: string): boolean => page.includes(statement.match(/\{(\w+)\}/)?.[1] ?? "\0");

/** The model judge's fake: answers a `judgePrompt` with a JSON array, as the existing judge is asked to. */
function modelAnswer(user: string): string {
  const page = user.match(/<page>\n([\s\S]*?)\n<\/page>/)?.[1] ?? "";
  const statements = [...user.matchAll(/^\d+\. (.*)$/gm)].map((m) => m[1]);
  return JSON.stringify(statements.map((s) => keyed(s, page)));
}

type Wire = { model: string; state: string; questions: Record<string, { type: string; instructions: string }> };
type Answer = (statement: string, page: string) => number;

/** A decision endpoint's body for `wire`: the probability of yes `answer` gives for each statement. */
function decisionBody(wire: Wire, answer: Answer): Response {
  const answers = Object.fromEntries(Object.entries(wire.questions).map(([id, q]) => {
    const statement = q.instructions.match(/^Statement: (.*)$/m)?.[1] ?? "";
    return [id, { type: "noul", noul: answer(statement, wire.state) }];
  }));
  return new Response(JSON.stringify({ answers, usage: { input_tokens: 4000, output_tokens: 0 } }), { status: 200 });
}

const agreeing: Answer = (statement, page) => (keyed(statement, page) ? 0.97 : 0.03);
const opposite: Answer = (statement, page) => (keyed(statement, page) ? 0.03 : 0.97);

function harness(env: Record<string, string>, endpoint: (init: RequestInit) => Promise<Response> | Response) {
  const sent: Array<{ url: string; init: RequestInit; wire: Wire }> = [];
  const calls: DecisionCallRecord[] = [];
  const compared: Array<[string, string, boolean]> = [];
  const modelAsked: Array<{ model: string; messages: Array<{ content: string }> }> = [];
  const runtime = new DecisionRuntime({
    config: readDecisionConfig(env),
    metrics: { onCall: (c) => calls.push(c), onShadowCompared: (s, m, agreed) => compared.push([s, m, agreed]) },
    logger: { info() {}, warn() {} },
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      sent.push({ url: String(url), init: init ?? {}, wire: JSON.parse(String(init?.body)) as Wire });
      return endpoint(init ?? {});
    }) as typeof fetch,
  });
  const ctx = {
    ...RUN,
    anthropic: { messages: { create: async (body: { model: string; messages: Array<{ content: string }> }) => {
      modelAsked.push(body);
      return { content: [{ type: "text", text: modelAnswer(body.messages[0].content) }], usage: { input_tokens: 700, output_tokens: 9 } };
    } } },
    sessionCost: { addUsage() {} },
  };
  const pages = {
    execute: async (input: { url: string }) => (PAGES[input.url] === undefined ? "Error: not found" : `URL: ${input.url}\n---\n${PAGES[input.url]}`),
  };
  return { runtime, ctx, ports: webCiteCheckPorts(pages as never, ctx as never, runtime)!, sent, calls, compared, modelAsked };
}

/** An endpoint that answers every call with `answer`. */
const answering = (answer: Answer) => (init: RequestInit): Response => decisionBody(JSON.parse(String(init.body)) as Wire, answer);

/** An endpoint whose calls stay unanswered until released. */
function holding(): { endpoint: (init: RequestInit) => Promise<Response>; pending(): number; releaseAll(answer: Answer): void } {
  const waiting: Array<{ resolve: (r: Response) => void; wire: Wire }> = [];
  return {
    pending: () => waiting.length,
    endpoint: (init) => new Promise((resolve) => { waiting.push({ resolve, wire: JSON.parse(String(init.body)) as Wire }); }),
    releaseAll: (answer) => waiting.splice(0).forEach(({ resolve, wire }) => resolve(decisionBody(wire, answer))),
  };
}

async function turns(count = 30): Promise<void> {
  for (let turn = 0; turn < count; turn++) await new Promise((resolve) => setImmediate(resolve));
}

const INPUT = { url: A, page: PAGES[A], claims: ["vLLM supports MI300X {mi300x}", "vLLM is faster than everything {fastest}"] };

test("CD1 a question carries the statement, its line and its source count as judgePrompt gives them; the call goes out with the run's key", async () => {
  const cases = [
    { claim: "alpha {a}", context: "alpha {a}", count: 1, line: false, several: false },
    { claim: "alpha {a}", context: "the whole line: alpha {a} and more", count: 1, line: true, several: false },
    { claim: "alpha {a}", context: "", count: 3, line: false, several: true },
    { claim: "alpha {a}", context: "the whole line: alpha {a} and more", count: 2, line: true, several: true },
  ];
  for (const c of cases) {
    const input = { url: A, page: "the page", claims: [c.claim], contexts: [c.context], sourceCounts: [c.count] };
    const { instructions, type } = decisionRequest(input).questions.s1;
    const { user } = judgePrompt(A, "the page", [c.claim], [c.context], [c.count]);
    assert.equal(type, "noul");
    assert.equal(Object.keys(decisionRequest(input).questions.s1).sort().join(), "instructions,type", "no criteria: the gateway refuses them on a yes/no question");
    const expected = `Statement: alpha {a}`
      + (c.line ? `\nIts line in the report: ${c.context}` : "")
      + (c.several ? `\nIt cites ${c.count} sources; this page need support only its own part.` : "");
    const [question, ...rest] = instructions.split("\n");
    assert.match(question, /^Does the page support this statement\? It does when .* It does not when /);
    assert.equal(rest.join("\n"), expected);
    assert.equal(user.includes("(its line: "), c.line, "the line is shown in judgePrompt in the same cases");
    assert.equal(user.includes(`(cites ${c.count} sources; this page need support only its own part)`), c.several, "so is the count");
  }
  const request = decisionRequest({ ...INPUT, claims: ["first", "second", "third"] });
  assert.equal(request.state, `Page address: ${A}\n<page>\n${PAGES[A]}\n</page>`);
  assert.deepEqual(Object.keys(request.questions), ["s1", "s2", "s3"], "one question per statement, named by position");

  const h = harness(LIVE, answering(agreeing));
  await h.ports.judge({ ...INPUT, claims: ["a {mi300x}", "b {nope}"], contexts: ["a {mi300x}", "line of b {nope}"] }, SIGNAL);
  assert.equal(h.sent.length, 1, "one call for the whole batch");
  assert.equal(h.sent[0].url, "https://example.invalid/gateway/v1/systemone");
  assert.equal((h.sent[0].init.headers as Record<string, string>).Authorization, "Bearer EXAMPLE-RUN-KEY");
  assert.equal(h.sent[0].wire.model, "decision-model");
  assert.deepEqual(Object.keys(h.sent[0].wire.questions), ["s1", "s2"]);
  assert.match(h.sent[0].wire.questions.s2.instructions, /\nStatement: b \{nope\}\nIts line in the report: line of b \{nope\}$/);
});

test("CD2 yes at or above the threshold is supported, below it is not, statement by statement", async () => {
  assert.equal(CITE_CHECK_SUPPORT_MIN, 0.5);
  const byClaim: Record<string, number> = { first: 0.97, second: 0.03, third: 0.5, fourth: 0.4999, fifth: 0.9 };
  const h = harness(LIVE, answering((statement) => byClaim[statement]));
  const verdicts = await h.ports.judge({ url: A, page: "p", claims: Object.keys(byClaim) }, SIGNAL);
  assert.deepEqual(verdicts, [true, false, true, false, true], "in order of the statements");
  assert.deepEqual(h.calls.map((c) => [c.path, c.outcome, c.inputTokens]), [["decision", "ok", 4000]]);
});

const FAILURES: Array<[string, Parameters<typeof harness>[1]]> = [
  ["a refusal of the key", () => new Response("no", { status: 401 })],
  ["an upstream error", () => new Response("no", { status: 500 })],
  ["a rate limit", () => new Response("no", { status: 429 })],
  ["an answer that is not JSON", () => new Response("<html>", { status: 200 })],
  ["an answer that misses a question", () => new Response(JSON.stringify({ answers: { s1: { type: "noul", noul: 0.9 } } }), { status: 200 })],
  ["a probability that is no probability", () => new Response(JSON.stringify({ answers: { s1: { type: "noul", noul: 1.5 }, s2: { type: "noul", noul: 0.1 } } }), { status: 200 })],
  ["a connection that fails", () => { throw new TypeError("fetch failed"); }],
];
for (const [what, endpoint] of FAILURES) {
  test(`CD3 ${what}: the judge gives null`, async () => {
    const h = harness(LIVE, endpoint);
    assert.equal(await h.ports.judge(INPUT, SIGNAL), null);
    assert.equal(await decisionJudge(h.runtime, h.ctx as never, INPUT), null);
    assert.ok(h.calls.length >= 2 && h.calls.every((c) => c.path === "decision" && c.outcome !== "ok"), "counted as failed calls");
  });
}

test("CD3 a defect that is not the decision model's is not hidden as a failure to answer", async () => {
  const h = harness({}, answering(agreeing));
  await assert.rejects(decisionJudge(h.runtime, h.ctx as never, INPUT), (err: unknown) => err instanceof Error && !(err instanceof DecisionError));
});

test("CD4 DECISION_MODEL blank: the model judge alone; nothing is sent to the decision endpoint or recorded", async () => {
  for (const env of [{}, { DECISION_LIVE: "cite_check" }, { DECISION_MODEL: " " }]) {
    const h = harness(env, answering(agreeing));
    assert.deepEqual(await h.ports.judge(INPUT, SIGNAL), [true, false]);
    await turns();
    assert.deepEqual([h.modelAsked.length, h.sent.length, h.calls, h.compared], [1, 0, [], []], JSON.stringify(env));
  }
});

test("CD5 shadow: the model's verdicts are the judge's, agreement is recorded, and so is what the model judge took", async () => {
  const h = harness(SHADOW, answering(agreeing));
  assert.deepEqual(await h.ports.judge(INPUT, SIGNAL), [true, false]);
  await turns();
  assert.equal(h.modelAsked.length, 1);
  assert.equal(h.sent.length, 1);
  assert.deepEqual(h.compared, [["cite_check", "decision-model", true]]);
  assert.deepEqual(h.calls.filter((c) => c.path === "legacy").map((c) => [c.model, c.inputTokens, c.outputTokens, c.outcome]), [[h.modelAsked[0].model, 700, 9, "ok"]]);
  assert.deepEqual(h.calls.filter((c) => c.path === "decision").map((c) => [c.outcome, c.inputTokens]), [["ok", 4000]]);

  const other = harness(SHADOW, answering(opposite));
  assert.deepEqual(await other.ports.judge(INPUT, SIGNAL), [true, false], "a decision model that disagrees changes nothing");
  await turns();
  assert.deepEqual(other.compared, [["cite_check", "decision-model", false]]);

  for (const [, endpoint] of FAILURES) {
    const failing = harness(SHADOW, endpoint);
    assert.deepEqual(await failing.ports.judge(INPUT, SIGNAL), [true, false]);
    await turns();
    assert.deepEqual(failing.compared, [], "a decision call that failed is not a disagreement");
  }
});

test("CD5 shadow: a model judge that gave no answer is not compared, and stays no answer", async () => {
  const h = harness(SHADOW, answering(agreeing));
  h.ctx.anthropic.messages.create = async () => ({ content: [{ type: "text", text: "I cannot say" }], usage: { input_tokens: 5, output_tokens: 2 } });
  assert.equal(await h.ports.judge(INPUT, SIGNAL), null);
  await turns();
  assert.deepEqual([h.sent.length, h.compared], [1, []]);
  h.ctx.anthropic.messages.create = async () => { throw new Error("model unavailable"); };
  await assert.rejects(h.ports.judge(INPUT, SIGNAL), /model unavailable/);
  await turns();
  assert.deepEqual(h.compared, []);
});

test("CD6 shadow: a decision call that never answers does not make the judge wait, and is recorded when it does", async () => {
  const hold = holding();
  const h = harness(SHADOW, hold.endpoint);
  const outcome = await Promise.race([h.ports.judge(INPUT, SIGNAL), turns(20).then(() => "waited")]);
  assert.deepEqual(outcome, [true, false]);
  assert.equal(hold.pending(), 1, "the decision call is under way");
  assert.deepEqual(h.compared, []);
  hold.releaseAll(agreeing);
  await turns();
  assert.deepEqual(h.compared, [["cite_check", "decision-model", true]]);
});

test("CD6 shadow: a defect in the shadow itself never reaches the judge, and leaves no rejection unhandled", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  try {
    const h = harness(SHADOW, answering(agreeing));
    h.runtime.shadow = () => { throw new Error("boom"); };
    assert.deepEqual(await h.ports.judge(INPUT, SIGNAL), [true, false]);
    h.ctx.anthropic.messages.create = async () => { throw new Error("model unavailable"); };
    await assert.rejects(h.ports.judge(INPUT, SIGNAL), /model unavailable/, "the model judge's own failure is still the judge's");
    await turns();
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

async function delivered(env: Record<string, string>, endpoint: Parameters<typeof harness>[1]) {
  const h = harness(env, endpoint);
  const result = await checkReport(REPORT, h.ports);
  await turns();
  return { result, h };
}

test("CD7 shadow: the delivered text is the same, byte for byte, whatever the decision model does", async () => {
  const off = await delivered({}, answering(agreeing));
  assert.equal(off.h.sent.length, 0);
  assert.deepEqual([off.result.claims, off.result.supported, off.result.unverified], [4, 3, 1], "the baseline is a real check");
  assert.match(off.result.text, /faster than everything \{fastest\} \(unverified\)/);

  const behaviours: Array<[string, Parameters<typeof harness>[1]]> = [
    ["agrees", answering(agreeing)],
    ["says the opposite", answering(opposite)],
    ["says yes to everything", answering(() => 0.99)],
    ["refuses", () => new Response("no", { status: 401 })],
    ["breaks", () => new Response("<html>", { status: 200 })],
  ];
  for (const [what, endpoint] of behaviours) {
    const shadowed = await delivered(SHADOW, endpoint);
    assert.equal(shadowed.result.text, off.result.text, `shadow, decision model ${what}`);
    assert.deepEqual(shadowed.result, off.result);
    assert.ok(shadowed.h.sent.length >= 1, "the decision model was asked");
  }

  const hold = holding();
  const hung = await delivered(SHADOW, hold.endpoint);
  assert.equal(hung.result.text, off.result.text, "shadow, decision model never answers");
  assert.ok(hold.pending() >= 1);
  hold.releaseAll(agreeing);
  await turns();
  assert.ok(hung.h.compared.length >= 1 && hung.h.compared.every(([, , agreed]) => agreed));

  const compared = (await delivered(SHADOW, answering(opposite))).h.compared;
  assert.ok(compared.length >= 1 && compared.every(([, , agreed]) => !agreed), "a disagreeing model is recorded as one");
});

test("CD7 live: the decision model's verdicts rewrite the report, and a failure leaves its statements not checked", async () => {
  const off = await delivered({}, answering(agreeing));
  const same = await delivered(LIVE, answering(agreeing));
  assert.equal(same.result.text, off.result.text, "a decision model that agrees gives the text the model judge gives");
  assert.equal(same.h.modelAsked.length, 0, "the model judge is not asked");

  const flipped = await delivered(LIVE, answering(opposite));
  assert.notEqual(flipped.result.text, off.result.text);
  assert.match(flipped.result.text, /faster than everything \{fastest\} \[1\]/, "its yes keeps the number");
  assert.match(flipped.result.text, /vLLM supports MI300X \{mi300x\} \(unverified\)/, "its no marks the statement");

  const failed = await delivered(LIVE, () => new Response("no", { status: 401 }));
  assert.equal(failed.result.unchecked, 4);
  assert.match(failed.result.text, /\(not checked\)/);
  assert.equal(failed.h.modelAsked.length, 0);
});
