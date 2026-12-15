// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The finding check made by a decision model (decision-finding-check.ts), beside the language model's (finding-check.ts).
 *
 *   D  the check alone: the request it makes, what fits, what each answer withdraws, and that it fails and falls back as it should
 *   S  through gh_review_submit: live, shadow and off, with the scenario's mode and a decision endpoint that answers as the test says
 */
import assert from "node:assert/strict";
import test, { after, afterEach, describe } from "node:test";
import {
  DecisionError, DecisionRuntime, readDecisionConfig,
  type DecisionAnswer, type DecisionFailureReason, type DecisionRequest, type DecisionResult,
} from "@claw/utils";
import { planDecisionFindingCheck, runDecisionFindingCheck, sameFindingOutcome } from "../src/github-review/decision-finding-check.js";
import type { Finding } from "../src/github-review/finding-check.js";
import { HEAD } from "./support/fake-github.js";
import { PR, closeShared, reviewEnv, type ReviewEnv } from "./support/review-env.js";

const B = (path: string, line: number, body: string): Finding => ({ path, line, body, blocking: true });
const N = (path: string, line: number | null, body: string): Finding => ({ path, line, body, blocking: false });
const FILES = [{ path: "src/app.ts", patch: "@@ -1,2 +1,3 @@\n a\n+b\n c" }];

const VERDICT = ["keep", "wrong", "not_introduced", "no_failure", "duplicate"];
const GRADE = ["fix", "likely", "unlikely"];
type Pick = readonly [option: string, probability: number];
/** What the endpoint answers of one finding (`b0` is the first blocking finding, `n0` the first note); a finding left out is kept and graded fix. */
type Rule = { verdict?: Pick; grade?: Pick };

/** A choice that gives `dominant` the probability `p` and shares the rest of the options equally. */
function choice(options: string[], [dominant, p]: Pick): DecisionAnswer {
  const rest = (1 - p) / (options.length - 1);
  return { type: "choice", choice: dominant, probabilities: Object.fromEntries(options.map((o) => [o, o === dominant ? p : rest])) };
}

function answers(request: DecisionRequest, rules: Record<string, Rule> = {}): Record<string, DecisionAnswer> {
  return Object.fromEntries(Object.keys(request.questions).map((key) => {
    const at = key.indexOf("_");
    const rule = rules[key.slice(at + 1).split("-")[0] as string] ?? {};
    return [key, key.startsWith("verdict_") ? choice(VERDICT, rule.verdict ?? ["keep", 0.95]) : choice(GRADE, rule.grade ?? ["fix", 0.95])];
  }));
}

const result = (request: DecisionRequest, rules?: Record<string, Rule>): DecisionResult => ({ answers: answers(request, rules), inputTokens: 100, outputTokens: 10 });

/** A diff of about `chars` characters of code, or of Chinese when `wide`. */
const CODE_LINE = "+  const result = await service.handle(request, options.timeout, options.retries);\n";
const WIDE_LINE = "+这是一行中文字符串，用来测试。\n";
const diffOf = (chars: number, wide = false): string => `@@ -1,1 +1,2 @@\n${(wide ? WIDE_LINE : CODE_LINE).repeat(Math.ceil(chars / (wide ? WIDE_LINE : CODE_LINE).length))}`;
/** Text that is dense in tokens: lock file lines with a hash on each, and one long number. */
const lockLines = (n: number): string => Array.from({ length: n }, (_, i) => `+      "integrity": "sha512-${"Ab3dE9fGh1Jk7LmN5pQr".repeat(4).slice(i % 7)}${"x9Y2".repeat(2)}==",\n`).join("");

const FIVE = [B("src/app.ts", 2, "blocking one"), N("src/app.ts", 3, "note one"), N("src/app.ts", 3, "note two"), N("src/app.ts", null, "note three"), N("src/app.ts", 1, "note four")];

function plan(findings: Finding[] = FIVE, files = FILES) {
  const made = planDecisionFindingCheck({ intent: "Adds b.", files, findings });
  assert.ok(made, "the request fits");
  return made;
}

describe("D the decision check", () => {
  test("D1 the request: the state is the intent, the diff and the findings; two choices per finding, each option described; ids drawn for each call", () => {
    const findings = [B("src/app.ts", 2, "FINDING-ONE"), N("src/app.ts", null, "FINDING-TWO")];
    const first = planDecisionFindingCheck({ intent: "INTENT-TEXT {{diff}}", files: [{ path: "src/app.ts", patch: "@@ -1 +1 @@\n+DIFF-TEXT" }], findings });
    const second = planDecisionFindingCheck({ intent: "x", files: FILES, findings });
    assert.ok(first && second);
    const state = first.request.state as string;
    assert.match(state, /^<intent>\nINTENT-TEXT \{\{diff\}\}\n<\/intent>\n\n<change>\ndiff --git a\/src\/app\.ts b\/src\/app\.ts\n@@ -1 \+1 @@\n\+DIFF-TEXT\n\n<\/change>\n\n<findings>/);
    assert.match(state, /"body": "FINDING-ONE"[\s\S]*"body": "FINDING-TWO"/);
    const keys = Object.keys(first.request.questions);
    assert.equal(keys.length, 4);
    assert.match(keys[0] as string, /^verdict_b0-[0-9a-f]{6}$/);
    assert.match(keys[1] as string, /^grade_b0-[0-9a-f]{6}$/);
    assert.match(keys[2] as string, /^verdict_n0-[0-9a-f]{6}$/);
    assert.notEqual(keys[0], Object.keys(second.request.questions)[0], "text written in advance cannot name a finding");
    for (const key of keys) {
      const id = key.slice(key.indexOf("_") + 1);
      assert.ok(state.includes(`"id": "${id}"`), "the state lists the finding the question names");
      const q = first.request.questions[key];
      assert.equal(q?.type, "choice");
      assert.match(q?.instructions ?? "", new RegExp(`finding ${id} `));
      const options = Object.entries(q?.criteria ?? {});
      assert.deepEqual(options.map(([name]) => name), key.startsWith("verdict_") ? VERDICT : GRADE);
      for (const [name, description] of options) assert.ok(typeof description === "string" && description.length > 20, `option ${name} has a description`);
    }
    // What the author wrote is data in the state: none of it is in a question.
    const asked = JSON.stringify(first.request.questions);
    for (const written of ["INTENT-TEXT", "DIFF-TEXT", "FINDING-ONE", "FINDING-TWO"]) assert.equal(asked.includes(written), false, written);
  });

  test("D2 what fits: the whole change with its findings within the budget; past it, a change over the diff cap or wide text, nothing is cut", () => {
    const fits = (patch: string, findings = [N("src/app.ts", 1, "x")]): boolean => planDecisionFindingCheck({ intent: "", files: [{ path: "src/app.ts", patch }], findings }) !== null;
    assert.equal(fits(diffOf(70_000)), true);
    assert.equal(fits(diffOf(85_000)), false);
    assert.equal(fits(diffOf(20_000, true)), true, "Chinese text counts a token a character");
    assert.equal(fits(diffOf(30_000, true)), false);
    // Text that is dense in tokens is sized as it is: a hash or a long number counts a token a character, where code counts about a third.
    assert.equal(fits(`@@ -1 +1,300 @@\n${lockLines(300)}`), false);
    assert.equal(fits(`@@ -1 +1,300 @@\n${lockLines(120)}`), true);
    assert.equal(fits(`@@ -1 +1 @@\n+${"7".repeat(20_000)}`), true);
    assert.equal(fits(`@@ -1 +1 @@\n+${"7".repeat(30_000)}`), false);
    // Questions count too: many findings fill what a small diff leaves.
    assert.equal(fits(diffOf(1_000), Array.from({ length: 30 }, (_, i) => N("src/app.ts", 1, `finding ${i}`))), true);
    assert.equal(fits(diffOf(1_000), Array.from({ length: 70 }, (_, i) => N("src/app.ts", 1, `finding ${i}`))), false);
    // A change past the cap on what the language model reads is not sent cut: the first file is left out, and with it everything after.
    const past = [{ path: "big.ts", patch: "+".repeat(250_000) }, { path: "src/app.ts", patch: "@@ -1 +1 @@\n+a" }];
    assert.equal(planDecisionFindingCheck({ intent: "", files: past, findings: [N("src/app.ts", 1, "x")] }), null);
  });

  test("D3 each reason withdraws a note the answer is sure of, with its own fixed sentence, and a grade of unlikely does too", () => {
    const because: Array<[string, string, string]> = [
      ["wrong", "wrong", "A decision model judged that the change contradicts the central claim of this finding."],
      ["not_introduced", "not_introduced", "A decision model judged that the problem was already there before this change."],
      ["no_failure", "no_failure", "A decision model judged that this finding names no wrong outcome."],
      ["duplicate", "duplicate", "A decision model judged that this finding repeats an earlier one."],
    ];
    for (const [option, reason, analysis] of because) {
      const p = plan();
      const out = p.read(result(p.request, { n0: { verdict: [option, 0.95] }, n2: { verdict: [option, 0.95] } }));
      assert.equal(out.ran, true);
      assert.deepEqual(out.withdrawn, [
        { path: "src/app.ts", line: 3, blocking: false, reason, analysis }, { path: "src/app.ts", line: null, blocking: false, reason, analysis },
      ], option);
      assert.deepEqual(out.nonBlocking.map((f) => f.body), ["note two", "note four"]);
      assert.deepEqual(out.blocking.map((f) => f.body), ["blocking one"]);
    }
    const p = plan();
    const out = p.read(result(p.request, { n1: { grade: ["unlikely", 0.95] } }));
    assert.deepEqual(out.withdrawn, [{
      path: "src/app.ts", line: 3, blocking: false, reason: "not_worth_noting",
      analysis: "A decision model judged that the author is unlikely to change the code because of this finding.",
    }]);
    assert.deepEqual(out.nonBlocking.map((f) => f.body), ["note one", "note three", "note four"]);
  });

  test("D4 a note is withdrawn only at 0.9 and above; a doubtful finding is kept, and graded as one to act on", () => {
    for (const option of ["wrong", "not_introduced", "no_failure", "duplicate"]) {
      const p = plan();
      assert.equal(p.read(result(p.request, { n0: { verdict: [option, 0.9] } })).withdrawn.length, 1, `${option} at 0.9`);
      assert.equal(p.read(result(p.request, { n0: { verdict: [option, 0.89] } })).withdrawn.length, 0, `${option} at 0.89`);
    }
    const p = plan();
    assert.equal(p.read(result(p.request, { n0: { grade: ["unlikely", 0.9] } })).withdrawn.length, 1);
    const unsure = p.read(result(p.request, { n0: { grade: ["unlikely", 0.89] }, b0: { grade: ["unlikely", 0.6] } }));
    assert.deepEqual(unsure.withdrawn, []);
    assert.equal(unsure.nonBlocking.length, 4);
    // Of the grades that are not sure, the likelier one: here "likely", which a blocking finding is told of as secondary.
    const likely = p.read(result(p.request, { b0: { grade: ["likely", 0.5] } }));
    assert.deepEqual(likely.doubted.map((d) => d.reason), ["secondary"]);
    assert.equal(p.read(result(p.request, { b0: { grade: ["fix", 0.5] } })).doubted.length, 0);
  });

  test("D5 a blocking finding is never withdrawn: whatever the answer, it is posted as written and the doubt is reported, in the fixed sentence", () => {
    const p = plan();
    const out = p.read(result(p.request, { b0: { verdict: ["wrong", 0.99], grade: ["unlikely", 0.99] } }));
    assert.deepEqual(out.blocking.map((f) => f.body), ["blocking one"]);
    assert.deepEqual(out.withdrawn, []);
    assert.deepEqual(out.doubted, [{ path: "src/app.ts", line: 2, blocking: true, reason: "wrong", analysis: "A decision model judged that the change contradicts the central claim of this finding." }]);
    const graded = p.read(result(p.request, { b0: { grade: ["unlikely", 0.99] } }));
    assert.deepEqual(graded.doubted.map((d) => [d.reason, d.analysis]), [["not_worth_noting", "A decision model judged that the author is unlikely to change the code because of this finding."]]);
    assert.equal(graded.blocking.length, 1);
  });

  test("D6 a finding the answers say nothing of is kept as written", () => {
    const p = plan();
    const wrong = Object.fromEntries(Object.entries(answers(p.request, { n0: { verdict: ["wrong", 0.99] } })).filter(([key]) => !key.startsWith("grade_")));
    const out = p.read({ answers: wrong, inputTokens: 0, outputTokens: 0 });
    assert.equal(out.withdrawn.length, 0);
    assert.equal(out.nonBlocking.length, 4);
  });

  test("D7 a failed call keeps every finding as written and says why; a plain error does too", async () => {
    const p = plan();
    for (const reason of ["timeout", "auth", "rate_limit", "upstream", "format"] as DecisionFailureReason[]) {
      const out = await runDecisionFindingCheck(p, FIVE, async () => { throw new DecisionError(reason, "failed"); });
      assert.deepEqual([out.ran, out.error], [false, `decision_${reason}`]);
      assert.deepEqual([out.blocking, out.nonBlocking, out.withdrawn, out.doubted], [[FIVE[0]], FIVE.slice(1), [], []]);
    }
    const plain = await runDecisionFindingCheck(p, FIVE, async () => { throw new Error("boom"); });
    assert.deepEqual([plain.ran, plain.error], [false, "decision_error"]);
    // Refused for its size, which the estimate can miss: not a failure of the check, the language model makes it. Another status is a failure.
    for (const status of [413, 422]) assert.equal(await runDecisionFindingCheck(p, FIVE, async () => { throw new DecisionError("upstream", "refused", status); }), "too_large", String(status));
    for (const status of [400, 500, 504, undefined]) {
      const out = await runDecisionFindingCheck(p, FIVE, async () => { throw new DecisionError("upstream", "failed", status); });
      assert.deepEqual([out.ran, out.error], [false, "decision_upstream"], String(status));
    }
  });

  test("D8 more than half of the findings withdrawn is left to the language model; exactly half is not", async () => {
    const p = plan();
    const withdrawing = (...ids: string[]) => async (request: DecisionRequest) => result(request, Object.fromEntries(ids.map((id) => [id, { verdict: ["wrong", 0.95] } satisfies Rule])));
    assert.equal(await runDecisionFindingCheck(p, FIVE, withdrawing("n0", "n1", "n2")), "mostly_withdrawn");
    assert.equal((await runDecisionFindingCheck(p, FIVE, withdrawing("n0", "n1")))?.withdrawn.length, 2);
    const four = FIVE.slice(0, 4);
    assert.equal((await runDecisionFindingCheck(plan(four), four, withdrawing("n0", "n1")))?.withdrawn.length, 2, "two of four is half, not more");
    assert.equal(await runDecisionFindingCheck(plan(four), four, withdrawing("n0", "n1", "n2")), "mostly_withdrawn");
    // Findings that are blocking count in the whole: one blocking and two notes withdrawn is two of three.
    const three = [B("src/app.ts", 2, "b"), N("src/app.ts", 3, "n"), N("src/app.ts", 4, "m")];
    const q = plan(three);
    assert.equal(await runDecisionFindingCheck(q, three, withdrawing("n0", "n1")), "mostly_withdrawn");
    assert.equal((await runDecisionFindingCheck(q, three, withdrawing("n0")))?.withdrawn.length, 1);
    // A blocking finding the model doubts is not a withdrawal.
    assert.equal((await runDecisionFindingCheck(q, three, withdrawing("b0", "n0")))?.withdrawn.length, 1);
  });

  test("D9 two outcomes agree when the same notes are kept and the same blocking findings doubted, whatever the reasons", () => {
    const p = plan();
    const base = p.read(result(p.request, { n0: { verdict: ["wrong", 0.95] }, b0: { verdict: ["wrong", 0.95] } }));
    const reasons = p.read(result(p.request, { n0: { verdict: ["duplicate", 0.95] }, b0: { verdict: ["not_introduced", 0.95] } }));
    assert.equal(sameFindingOutcome(base, reasons), true);
    assert.equal(sameFindingOutcome(base, p.read(result(p.request, { b0: { verdict: ["wrong", 0.95] } }))), false, "a note kept");
    assert.equal(sameFindingOutcome(base, p.read(result(p.request, { n0: { verdict: ["wrong", 0.95] } }))), false, "a doubt less");
  });
});

/** A decision endpoint the test serves answers from, with the runtime that asks it and what the runtime reported. */
function endpoint(mode: "live" | "shadow", rules: Record<string, Rule> = {}, over: { model?: string; status?: number; hold?: Promise<void> } = {}) {
  const sent: Array<{ authorization: string; request: DecisionRequest }> = [];
  const calls: Array<{ path: string; outcome: string }> = [];
  const compared: boolean[] = [];
  const runtime = new DecisionRuntime({
    config: readDecisionConfig({ DECISION_MODEL: over.model ?? "decision-model", DECISION_LIVE: mode === "live" ? "finding_check" : "" }),
    metrics: { onCall: (c) => calls.push({ path: c.path, outcome: c.outcome }), onShadowCompared: (_s, _m, agreed) => compared.push(agreed) },
    logger: { info() {}, warn() {} },
    fetch: (async (_url: string, init: RequestInit) => {
      const request = JSON.parse(String(init.body)) as DecisionRequest;
      sent.push({ authorization: String((init.headers as Record<string, string>).Authorization), request });
      await over.hold;
      if (over.status) return new Response("{}", { status: over.status });
      return new Response(JSON.stringify({ answers: answers(request, rules), usage: { input_tokens: 900, output_tokens: 20 } }), { status: 200 });
    }) as unknown as typeof fetch,
  });
  const decisions = { runtime, target: (userId: string) => ({ baseUrl: "https://example.invalid/v1", apiKey: `key-of-${userId}` }) };
  return { decisions, sent, calls, compared };
}

const settle = async (until: () => boolean): Promise<void> => {
  for (let turn = 0; turn < 200 && !until(); turn++) await new Promise((resolve) => setImmediate(resolve));
};

describe("S through gh_review_submit", () => {
  let e: ReviewEnv;
  afterEach(async () => { await e?.close(); });
  after(closeShared);
  const LOW = { level: "low", reason: "an ordinary change" };
  const ALL = [{ path: "src/app.ts", status: "reviewed" }];
  const FINDINGS = {
    event: "REQUEST_CHANGES", comments: [{ path: "src/app.ts", line: 3, body: "c is never checked" }],
    non_blocking: [{ path: "src/app.ts", line: 4, body: "d can be empty" }, { path: "src/app.ts", line: null, body: "rename it" }],
  };
  const submit = () => e.service.submitReview(e.actor, { pr: PR, head_sha: HEAD, body: "Read all of it.", risk_judgement: LOW, coverage: ALL, ...FINDINGS });
  const posted = () => e.gh.writes.filter((w) => w.path === "/repos/AMD-AGI/demo/pulls/7/reviews");
  const logged: Array<Record<string, unknown>> = [];

  /** The language model's check: it keeps every finding, and counts its calls. */
  const llm = { calls: 0, reply: (prompt: string): string => {
    const id = (k: string) => new RegExp(`"id": "(${k}-[0-9a-f]{6})"`).exec(prompt)?.[1];
    return `\`\`\`json\n${JSON.stringify({ findings: [id("b0"), id("n0"), id("n1")].map((i) => ({ id: i, verdict: "keep", grade: "fix" })) })}\n\`\`\`\n`;
  } };
  const start = async (decisions: ReturnType<typeof endpoint>["decisions"] | undefined, complete: (prompt: string) => string = llm.reply) => {
    llm.calls = 0;
    logged.length = 0;
    e = await reviewEnv({}, { coverage: "strict", deps: {
      completeFindingCheck: async ({ prompt }) => { llm.calls++; return complete(prompt); }, decisions,
      logger: { info: (fields, message) => { if (message === "github_review.finding_check") logged.push(fields); } },
    } });
  };

  test("S1 live: the decision model's answer is the check, the language model is not asked, and a withdrawn note says why in the fixed sentence", async () => {
    const d = endpoint("live", { n1: { verdict: ["not_introduced", 0.95] } });
    await start(d.decisions);
    const o = await submit();
    assert.equal(o.isError, false, o.text);
    assert.equal(llm.calls, 0);
    assert.equal(d.sent.length, 1);
    assert.equal(d.sent[0]?.authorization, "Bearer key-of-u-alice", "on behalf of the person who asked for the review");
    assert.match(d.sent[0]?.request.state as string, /<intent>\nFix the thing/);
    assert.match(posted()[0]?.body.body, /^Read all of it\.\n\n\*\*Non-blocking suggestions and open questions\*\*\n- `src\/app\.ts:4`: d can be empty\n\n---\nReviewed by/);
    assert.doesNotMatch(posted()[0]?.body.body, /rename it/);
    const fc = o.body.finding_check as Record<string, any>;
    assert.equal(fc.ran, true);
    assert.deepEqual(fc.withdrawn_notes, [{ path: "src/app.ts", line: null, reason: "not_introduced", why: "A decision model judged that the problem was already there before this change." }]);
    assert.deepEqual([fc.posted_blocking, fc.posted_notes], [1, 1]);
    assert.deepEqual(logged.map((l) => [l.via, l.ran, l.withdrawn]), [["decision", true, 1]]);
  });

  test("S2 live: the decision model never withdraws a blocking finding: it is posted inline and the doubt is reported", async () => {
    const d = endpoint("live", { b0: { verdict: ["wrong", 0.99] } });
    await start(d.decisions);
    const o = await submit();
    assert.equal(o.isError, false, o.text);
    assert.equal(posted()[0]?.body.event, "REQUEST_CHANGES");
    assert.deepEqual(posted()[0]?.body.comments, [{ path: "src/app.ts", line: 3, side: "RIGHT", body: "c is never checked" }]);
    assert.deepEqual((o.body.finding_check as any).doubted_blocking.map((x: any) => [x.line, x.reason]), [[3, "wrong"]]);
  });

  test("S3 live: a failed call posts the review as written, says the check did not run, and does not ask the language model", async () => {
    for (const [status, why] of [[401, "decision_auth"], [429, "decision_rate_limit"], [500, "decision_upstream"]] as const) {
      const d = endpoint("live", {}, { status });
      await start(d.decisions);
      const o = await submit();
      assert.equal(o.isError, false, o.text);
      assert.equal(llm.calls, 0);
      const fc = o.body.finding_check as Record<string, any>;
      assert.deepEqual([fc.ran, fc.error], [false, why]);
      assert.match(posted()[0]?.body.body, /- `src\/app\.ts:4`: d can be empty\n- `src\/app\.ts`: rename it/);
      assert.equal(posted()[0]?.body.comments.length, 1);
      await e.close();
    }
  });

  test("S4 live: a pull request over the budget is checked by the language model, and the decision model is not asked", async () => {
    const d = endpoint("live");
    await start(d.decisions);
    const hunk = `\n@@ -100,2 +120,1500 @@\n x\n y\n${Array.from({ length: 1500 }, () => `+${"a".repeat(79)}`).join("\n")}`;
    const [file] = e.gh.files;
    assert.ok(file?.patch);
    file.patch += hunk;
    const o = await submit();
    assert.equal(o.isError, false, o.text);
    assert.equal(d.sent.length, 0);
    assert.equal(llm.calls, 1);
    assert.equal((o.body.finding_check as any).ran, true);
    assert.deepEqual(logged.map((l) => [l.via, l.decision_fallback]), [["llm", "over_budget"]]);
  });

  test("S5 live: when the decision model would withdraw more than half of the findings, the language model checks them all", async () => {
    const d = endpoint("live", { n0: { verdict: ["wrong", 0.95] }, n1: { verdict: ["no_failure", 0.95] } });
    await start(d.decisions);
    const o = await submit();
    assert.equal(o.isError, false, o.text);
    assert.equal(d.sent.length, 1);
    assert.equal(llm.calls, 1);
    // The language model kept both notes, and what it said is what was posted.
    assert.match(posted()[0]?.body.body, /- `src\/app\.ts:4`: d can be empty\n- `src\/app\.ts`: rename it/);
    assert.deepEqual((o.body.finding_check as any).withdrawn_notes, []);
    assert.deepEqual(logged.map((l) => [l.via, l.decision_fallback]), [["llm", "mostly_withdrawn"]]);
  });

  test("S5b live: a request the endpoint refuses for its size is checked by the language model, which a failure of another kind is not", async () => {
    for (const status of [413, 422]) {
      const d = endpoint("live", {}, { status });
      await start(d.decisions);
      const o = await submit();
      assert.equal(o.isError, false, o.text);
      assert.equal(d.sent.length, 1);
      assert.equal(llm.calls, 1);
      assert.equal((o.body.finding_check as any).ran, true);
      assert.equal((o.body.finding_check as any).error, undefined);
      assert.deepEqual(logged.map((l) => [l.via, l.decision_fallback]), [["llm", "too_large"]]);
      assert.deepEqual(d.calls, [{ path: "decision", outcome: "upstream" }]);
      await e.close();
    }
  });

  test("S6 shadow: what is posted and what the result says are the same as with the decision models off, whatever the decision model answers", async () => {
    await start(undefined);
    const off = await submit();
    const offPosted = JSON.stringify(posted().map((w) => w.body));
    await e.close();
    for (const rules of [{}, { n0: { verdict: ["wrong", 0.95] }, n1: { verdict: ["no_failure", 0.95] }, b0: { verdict: ["wrong", 0.99] } }] as Array<Record<string, Rule>>) {
      const d = endpoint("shadow", rules);
      await start(d.decisions);
      const on = await submit();
      assert.equal(JSON.stringify(on.body), JSON.stringify(off.body));
      assert.equal(JSON.stringify(posted().map((w) => w.body)), offPosted);
      assert.equal(llm.calls, 1, "the language model's check stays in effect");
      await settle(() => d.compared.length > 0);
      assert.equal(d.sent.length, 1);
      assert.deepEqual(d.compared, [Object.keys(rules).length === 0], "compared with the language model's, which kept everything");
      assert.deepEqual(d.calls, [{ path: "decision", outcome: "ok" }]);
      assert.deepEqual(logged.map((l) => l.via), ["llm"]);
      await e.close();
    }
  });

  test("S7 shadow: a decision call that does not answer delays nothing, and is compared when it does", async () => {
    let release = (): void => {};
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const d = endpoint("shadow", {}, { hold });
    await start(d.decisions);
    const waited = await Promise.race([submit(), new Promise<"too slow">((resolve) => setTimeout(() => resolve("too slow"), 5_000).unref())]);
    assert.notEqual(waited, "too slow", "the review does not wait for the decision call");
    assert.equal((waited as Awaited<ReturnType<typeof submit>>).isError, false);
    assert.equal(d.sent.length, 1);
    assert.deepEqual(d.compared, []);
    release();
    await settle(() => d.compared.length > 0);
    assert.deepEqual(d.compared, [true]);
  });

  test("S8 shadow: a failed decision call, or a language model check that did not run, leaves nothing to compare", async () => {
    for (const status of [503, 413]) {
      const failing = endpoint("shadow", {}, { status });
      await start(failing.decisions);
      assert.equal((await submit()).isError, false);
      await settle(() => failing.calls.length > 0);
      assert.deepEqual(failing.calls.map((c) => c.outcome), ["upstream"]);
      assert.deepEqual(failing.compared, []);
      assert.equal(llm.calls, 1);
      await e.close();
    }

    const d = endpoint("shadow");
    await start(d.decisions, () => { throw new Error("LLM 529: overloaded"); });
    const o = await submit();
    assert.equal(o.isError, false, o.text);
    assert.equal((o.body.finding_check as any).ran, false);
    await settle(() => d.calls.length > 0);
    await settle(() => false);
    assert.deepEqual(d.compared, []);
  });

  test("S9 shadow: a pull request over the budget is not asked of the decision model", async () => {
    const d = endpoint("shadow");
    await start(d.decisions);
    const [file] = e.gh.files;
    assert.ok(file?.patch);
    file.patch += `\n@@ -100,2 +120,1500 @@\n x\n y\n${Array.from({ length: 1500 }, () => `+${"a".repeat(79)}`).join("\n")}`;
    assert.equal((await submit()).isError, false);
    await settle(() => false);
    assert.equal(d.sent.length, 0);
    assert.equal(llm.calls, 1);
  });

  test("S10 off: with no decision model set, or no decision models wired, nothing is asked of one", async () => {
    const blank = endpoint("live", {}, { model: "" });
    await start(blank.decisions);
    assert.equal((await submit()).isError, false);
    assert.equal(blank.sent.length, 0);
    assert.equal(llm.calls, 1);
    await e.close();
    await start(undefined);
    assert.equal((await submit()).isError, false);
    assert.equal(llm.calls, 1);
    assert.deepEqual(logged.map((l) => [l.via, l.decision_fallback]), [["llm", undefined]]);
  });
});
