// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  type DecisionScenario,
  type IntentReader,
  type ListedMention,
  type ListedPerson,
  type RequestFacts,
} from "@primusclaw/personal-agent";

import { answersOf, type Asked, type Script } from "../../../../test-support/decision-script.js";
import { RecordingLogger } from "../../../../test-support/recording-logger.js";
import { DecisionIntentReader, intentReaderOf } from "../../src/github/decision-reader.js";
import { GatewayIntentReader } from "../../src/github/intent-reader.js";
import { SystemOneClient } from "../../src/github/system-one.js";

const PR = "AMD-AGI/Hyperloom#12";
const TEXT = `请 ⟦0⟧ 帮我 review 合入 ${PR}`;
const MENTIONS: ListedMention[] = [{ marker: "⟦0⟧", id: "29:mei", name: "Mei Lin" }];
const MEI: ListedPerson = { reviewer: "29:mei", name: "Mei Lin", marker: "⟦0⟧" };
const WEILEI: ListedPerson = { reviewer: "weilei", name: "Wei Lei", marker: "" };
/** What the model that writes JSON reads: the reading the decision model is compared with, or falls back to. */
const WRITTEN = { intent: "review_merge", reviewer: "29:mei", prs: [PR], model: "" };

/** The model the code cannot read: what `RequestFacts.model` says with undefined. */
const UNREADABLE = "unreadable";
const facts = (
  people: readonly ListedPerson[] | undefined | "fails",
  pulls: readonly string[] = [PR],
  model = "",
): RequestFacts => ({
  pulls,
  model: model === UNREADABLE ? undefined : model,
  people: () => (people === "fails" ? Promise.reject(new Error("no roster")) : Promise.resolve(people)),
});

interface RigOptions {
  readonly live?: readonly DecisionScenario[];
  readonly script?: Script;
  /** What the gateway does with the call instead of answering the script. */
  readonly respond?: (answered: Response) => Promise<Response>;
  readonly written?: Record<string, unknown> | undefined;
}

function rig(options: RigOptions = {}) {
  const logger = new RecordingLogger();
  const decisions: Asked[] = [];
  const written: string[] = [];
  const respond = options.respond ?? ((response: Response) => Promise.resolve(response));
  const client = new SystemOneClient({
    baseUrl: "https://llm.example.invalid/v1",
    model: "decider",
    logger,
    fetch: (_url, init) => {
      const asked = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Asked;
      decisions.push(asked);
      return respond(Response.json({ answers: answersOf(asked, options.script ?? {}), usage: { input_tokens: 90 } }));
    },
  });
  const reading = (name: string) => () => {
    written.push(name);
    return Promise.resolve("written" in options ? options.written : WRITTEN);
  };
  const current: IntentReader = { read: reading("intent"), readMode: reading("mode"), readAnswer: reading("answer") };
  const reader = new DecisionIntentReader({ client, current, live: new Set(options.live ?? []), logger });
  return { reader, decisions, written, logger };
}

const LIVE: readonly DecisionScenario[] = ["review_intent", "review_mode", "review_answer"];
const CONFIDENT: Script = { asks_review: 0.99, asks_merge: 0.99, pull_1: 0.99, reviewer: ["person_1", 0.95] };
const intentOf = (r: ReturnType<typeof rig>, text = TEXT, f: RequestFacts | undefined = facts([MEI])) =>
  r.reader.read("key-EXAMPLE", text, MENTIONS, "Chat App", f);

test("live: a confident reading is the decision model's, and the model that writes JSON is not asked", async () => {
  const r = rig({ live: LIVE, script: CONFIDENT });
  assert.deepEqual(await intentOf(r), { intent: "review_merge", reviewer: "29:mei", prs: [PR], model: "" });
  assert.deepEqual(r.written, []);
  const [asked] = r.decisions;
  assert.equal(r.decisions.length, 1); // (one request: the questions about one text)
  assert.equal(asked?.state, TEXT);
  assert.deepEqual(Object.keys(asked.questions), ["asks_review", "asks_merge", "pull_1", "reviewer"]);
  assert.deepEqual(asked.questions.reviewer?.criteria, {
    person_1: "⟦0⟧, Mei Lin",
    none: "nobody is named to do it",
  });
});

// (the boundaries are pinned as numbers: a threshold moved by calibration is a change to these tests, which review sees)
for (const [name, merge, intent] of [
  ["at the threshold", 0.97, "review_merge"],
  ["just under it", 0.969, "review"],
  ["as sure as a review needs", 0.9, "review"],
  ["unsure", 0.5, "review"],
  ["not at all", 0, "review"],
  ["certain", 1, "review_merge"],
] as const) {
  test(`live: a merge needs more than a review does, anything less is a review only (${name})`, async () => {
    const r = rig({ live: LIVE, script: { ...CONFIDENT, asks_review: 0.9, asks_merge: merge } });
    assert.equal((await intentOf(r))?.intent, intent);
    assert.deepEqual(r.written, []);
  });
}

test("live: a review only is not read as a merge (the no-@ form, a person written by name)", async () => {
  const r = rig({ live: LIVE, script: { ...CONFIDENT, asks_merge: 0.4 } });
  const text = `请 weilei 帮我 review ${PR}`;
  assert.deepEqual(await r.reader.read("k", text, [], "Chat App", facts([WEILEI])), {
    intent: "review",
    reviewer: "weilei",
    prs: [PR],
    model: "",
  });
  assert.deepEqual(r.decisions[0]?.questions.reviewer?.criteria, {
    person_1: 'Wei Lei, written in the message as "weilei"',
    none: "nobody is named to do it",
  });
});

for (const [name, review, outcome] of [
  ["a review", 0.9, { intent: "review" }],
  ["not quite sure", 0.89, undefined],
  ["in the middle", 0.5, undefined],
  ["not quite sure it is not", 0.11, undefined],
  ["not one", 0.1, { intent: "none" }],
  ["chat", 0, { intent: "none" }],
] as const) {
  test(`live: whether it asks for a review is read only where the model is sure (${name})`, async () => {
    const r = rig({ live: LIVE, script: { ...CONFIDENT, asks_review: review, asks_merge: 0 } });
    const reading = await intentOf(r);
    if (outcome === undefined) {
      assert.deepEqual(reading, WRITTEN);
      assert.deepEqual(r.written, ["intent"]);
    } else {
      assert.equal(reading?.intent, outcome.intent);
      assert.deepEqual(r.written, []);
    }
  });
}

const CONFIDENT_ENTRIES = (count: number) => [
  ...Object.entries(CONFIDENT),
  ...Array.from({ length: count }, (_, i) => [`pull_${String(i + 1)}`, 0.99] as const),
];
const PRS = [PR, "AMD-AGI/Hyperloom#13", "AMD-AGI/Hyperloom#14"];

test("live: the pull requests are those of the message the request is about, each asked of the decision model", async () => {
  const r = rig({ live: LIVE, script: { ...CONFIDENT, pull_1: 0.99, pull_2: 0.02, pull_3: 0.95 } });
  const reading = await intentOf(r, TEXT, facts([MEI], PRS));
  assert.deepEqual(reading?.prs, [PR, "AMD-AGI/Hyperloom#14"]); // (#13 is named in passing)
  assert.deepEqual(r.written, []);
  const asked = r.decisions[0]?.questions;
  assert.deepEqual(Object.keys(asked ?? {}), ["asks_review", "asks_merge", "pull_1", "pull_2", "pull_3", "reviewer"]);
  assert.ok(
    asked?.pull_2?.instructions?.startsWith("Is AMD-AGI/Hyperloom#13 a pull request the sender wants reviewed?"),
  );
});

for (const [name, about, outcome] of [
  ["sure", 0.9, "decided"],
  ["not quite sure it is", 0.89, "other"],
  ["in the middle", 0.5, "other"],
  ["not quite sure it is not", 0.11, "other"],
  ["sure it is not", 0.1, "decided"],
] as const) {
  test(`live: a pull request is the request's only where the model is sure, and left out only where it is sure (${name})`, async () => {
    const r = rig({ live: LIVE, script: { ...CONFIDENT, pull_1: 0.99, pull_2: about } });
    const reading = await intentOf(r, TEXT, facts([MEI], [PR, PRS[1] ?? ""]));
    assert.deepEqual(r.written, outcome === "decided" ? [] : ["intent"]);
    if (outcome === "decided") assert.deepEqual(reading?.prs, about === 0.9 ? [PR, PRS[1]] : [PR]);
  });
}

test("live: a request none of whose pull requests is clearly the one it is about is left to the other model", async () => {
  const r = rig({ live: LIVE, script: { ...CONFIDENT, pull_1: 0.02 } });
  assert.deepEqual(await intentOf(r), WRITTEN);
  assert.deepEqual(r.written, ["intent"]);
});

test("live: more pull requests than the limit are left to the other model, a message that is no request is not", async () => {
  const many = Array.from({ length: 11 }, (_, i) => `AMD-AGI/Hyperloom#${String(i + 20)}`);
  const request = rig({ live: LIVE, script: CONFIDENT });
  assert.deepEqual(await intentOf(request, TEXT, facts([MEI], many)), WRITTEN);
  assert.deepEqual(request.written, ["intent"]);
  assert.deepEqual(Object.keys(request.decisions[0]?.questions ?? {}), ["asks_review", "asks_merge", "reviewer"]);
  const chat = rig({ live: LIVE, script: { asks_review: 0 } });
  assert.deepEqual(await intentOf(chat, TEXT, facts([MEI], many)), { intent: "none" });
  assert.deepEqual(chat.written, []);
  const ten = rig({ live: LIVE, script: Object.fromEntries(CONFIDENT_ENTRIES(10)) });
  assert.deepEqual((await intentOf(ten, TEXT, facts([MEI], many.slice(0, 10))))?.prs, many.slice(0, 10));
});

test("live: a reviewer chosen with too little probability is left to the model that writes JSON", async () => {
  const unsure = rig({ live: LIVE, script: { ...CONFIDENT, reviewer: ["person_1", 0.79] } });
  assert.deepEqual(await intentOf(unsure), WRITTEN);
  assert.deepEqual(unsure.written, ["intent"]);
  const sure = rig({ live: LIVE, script: { ...CONFIDENT, reviewer: ["person_1", 0.8] } });
  assert.equal((await intentOf(sure))?.reviewer, "29:mei");
  const nobody = rig({ live: LIVE, script: { ...CONFIDENT, reviewer: ["none", 0.97] } });
  assert.equal((await intentOf(nobody))?.reviewer, "");
});

test("live: it is the model that writes JSON that reads when the code found no one or several to choose among", async () => {
  for (const people of [[], [MEI, WEILEI]]) {
    const r = rig({ live: LIVE, script: CONFIDENT });
    assert.deepEqual(await intentOf(r, TEXT, facts(people)), WRITTEN);
    assert.deepEqual(r.written, ["intent"]);
    assert.deepEqual(Object.keys(r.decisions[0]?.questions ?? {}), ["asks_review", "asks_merge", "pull_1"]);
  }
  const unread = rig({ live: LIVE, script: CONFIDENT });
  assert.deepEqual(await intentOf(unread, TEXT, facts(undefined)), WRITTEN); // (the same words fit several members)
  assert.deepEqual(unread.written, ["intent"]);
});

test("live: a message that is not a request needs no reviewer: no one named is not a reason to ask the other model", async () => {
  const r = rig({ live: LIVE, script: { asks_review: 0.02 } });
  assert.deepEqual(await intentOf(r, `see ${PR}`, facts([])), { intent: "none" });
  assert.deepEqual(r.written, []);
});

test("live: the model is the one the code read from the asker's own words", async () => {
  const named = rig({ live: LIVE, script: CONFIDENT });
  assert.equal((await intentOf(named, TEXT, facts([MEI], [PR], "claude-opus-5.5")))?.model, "claude-opus-5.5");
  const none = rig({ live: LIVE, script: CONFIDENT });
  assert.equal((await intentOf(none, TEXT, facts([MEI])))?.model, "");
});

test("live: a model written in a way the code cannot read is left to the other model", async () => {
  const r = rig({ live: LIVE, script: CONFIDENT });
  assert.deepEqual(await intentOf(r, TEXT, facts([MEI], [PR], UNREADABLE)), WRITTEN);
  assert.deepEqual(r.written, ["intent"]);
});

test("live: without what the code read, the other model reads and no decision is asked for", async () => {
  const r = rig({ live: LIVE, script: CONFIDENT });
  assert.deepEqual(await r.reader.read("k", TEXT, MENTIONS, "Chat App"), WRITTEN);
  assert.deepEqual(r.decisions, []);
});

for (const [name, respond] of [
  ["a 401", () => Promise.resolve(new Response("", { status: 401 }))],
  ["a 429", () => Promise.resolve(new Response("", { status: 429 }))],
  ["a 502", () => Promise.resolve(new Response("", { status: 502 }))],
  ["a refused connection", () => Promise.reject(new TypeError("fetch failed"))],
  ["an answer in no format", () => Promise.resolve(Response.json({ answers: { asks_review: { type: "noul" } } }))],
  ["an answer that is not JSON", () => Promise.resolve(new Response("busy"))],
] as const) {
  test(`live: ${name} is no decision, and the model that writes JSON reads the request`, async () => {
    const r = rig({ live: LIVE, script: CONFIDENT, respond });
    assert.deepEqual(await intentOf(r), WRITTEN);
    assert.deepEqual(r.written, ["intent"]);
    const mode = await r.reader.readMode("k", "改成全自动", "Chat App");
    const answer = await r.reader.readAnswer("k", "确认 #12", [], "Chat App");
    assert.deepEqual([mode, answer], [WRITTEN, WRITTEN]);
    assert.deepEqual(r.written, ["intent", "mode", "answer"]);
  });
}

test("live: a decision that cannot be made (the names could not be listed) is no decision either", async () => {
  const r = rig({ live: LIVE, script: CONFIDENT });
  assert.deepEqual(await intentOf(r, TEXT, facts("fails")), WRITTEN);
  assert.deepEqual(
    r.logger.lines.filter((l) => l.level === "warn").map((l) => [l.message, l.fields.scenario]),
    [["a decision model's reading could not be made", "review_intent"]],
  );
});

for (const [name, option, p, reading] of [
  ["fully automatic", "fully_auto", 0.9, { intent: "set_review_mode", mode: "fully_auto" }],
  ["high risk", "high_risk_confirm", 0.9, { intent: "set_review_mode", mode: "high_risk_confirm" }],
  ["show", "show", 0.8, { intent: "show_review_mode", mode: "" }],
  ["none", "none", 0.95, { intent: "none", mode: "" }],
  ["a setting chosen with too little probability", "fully_auto", 0.79, WRITTEN],
] as const) {
  test(`live: a message about the confirmation setting (${name})`, async () => {
    const r = rig({ live: LIVE, script: { setting: [option, p] } });
    assert.deepEqual(await r.reader.readMode("k", "改成全自动合入", "Chat App"), reading);
    assert.deepEqual(r.written, reading === WRITTEN ? ["mode"] : []);
  });
}

for (const [name, p, reading] of [
  ["an answer", 0.95, { intent: "answer" }],
  ["not quite sure it is one", 0.94, WRITTEN],
  ["in the middle", 0.5, WRITTEN],
  ["not quite sure it is not", 0.06, WRITTEN],
  ["not an answer", 0.05, { intent: "none" }],
] as const) {
  test(`live: whether a message answers what waits needs more for yes than for no (${name})`, async () => {
    const r = rig({ live: LIVE, script: { is_answer: p } });
    const pending = [{ pull_request: PR, waits: "merge" }];
    assert.deepEqual(await r.reader.readAnswer("k", "确认", pending, "Chat App"), reading);
    assert.equal(r.decisions[0]?.state, `Message: 确认\nWaiting for this person:\n- ${PR}: merge`);
    assert.deepEqual(r.written, reading === WRITTEN ? ["answer"] : []);
  });
}

test("shadow: the model that writes JSON reads as before, and the decision model's reading is counted beside it", async () => {
  const r = rig({ script: CONFIDENT });
  assert.deepEqual(await intentOf(r), WRITTEN);
  await until(() => r.logger.lines.some((l) => l.message.includes("compared")));
  assert.deepEqual(r.written, ["intent"]);
  const compared = r.logger.lines.filter(
    (l) => l.message === "a decision model's reading was compared with the model's",
  );
  assert.deepEqual(
    compared.map((l) => l.fields),
    [{ scenario: "review_intent", agree: true, agreed: 1, disagreed: 0 }],
  );
  // (what is logged is counts and names: never the message, a question or the key)
  assert.ok(!["Hyperloom", "合入", "Who does", "key-EXAMPLE"].some((text) => r.logger.dump().includes(text)));
});

const LINK = "https://github.com/AMD-AGI/Hyperloom/pull/12";
const OTHER = "AMD-AGI/Hyperloom#13";
// (the decision model takes #12 of the two pull requests the message names, never #13)
const TWO: Script = { ...CONFIDENT, pull_1: 0.99, pull_2: 0.02 };
for (const [name, written, agree] of [
  ["the same pull request as a link", { ...WRITTEN, prs: [LINK] }, true],
  ["the same pull request as a bare number", { ...WRITTEN, prs: ["12"] }, true],
  ["the same pull request with a hash", { ...WRITTEN, prs: ["#12"] }, true],
  ["a pull request more that the message names", { ...WRITTEN, prs: [PR, OTHER] }, false],
  ["a pull request less", { ...WRITTEN, prs: [OTHER] }, false],
  [
    "a pull request the message does not name, which the request check drops",
    { ...WRITTEN, prs: [PR, "AMD-AGI/Hyperloom#99"] },
    true,
  ],
  ["another model", { ...WRITTEN, model: "claude-opus-5.5" }, false],
  ["another reviewer", { ...WRITTEN, reviewer: "29:other" }, false],
  ["the same reviewer by name", { ...WRITTEN, reviewer: "Mei Lin" }, true],
  ["a second reviewer the other model sees", { ...WRITTEN, reviewers: ["29:mei", "29:w"] }, false],
  ["the same reviewer written twice", { ...WRITTEN, reviewers: ["29:mei", "Mei Lin"] }, true],
  [
    "a reviewer that acts other than the one it lists",
    { ...WRITTEN, reviewer: "29:other", reviewers: ["29:mei"] },
    false,
  ],
  ["a reviewer that acts and a list that differ the other way", { ...WRITTEN, reviewers: ["29:other"] }, false],
] as const) {
  test(`shadow: the readings agree only where who, the pull requests and the model are the same (${name})`, async () => {
    const r = rig({ script: TWO, written });
    await intentOf(r, TEXT, facts([MEI], [PR, OTHER]));
    await until(() => r.logger.lines.some((l) => l.message.includes("compared")));
    assert.equal(r.logger.lines.find((l) => l.message.includes("compared"))?.fields.agree, agree);
  });
}

test("shadow: a disagreement is counted, and the counts go on from call to call", async () => {
  const r = rig({ script: { ...CONFIDENT, asks_merge: 0.2 } }); // (the model that writes JSON reads a merge; this one a review)
  await intentOf(r);
  await intentOf(r);
  await until(() => r.logger.lines.filter((l) => l.message.includes("compared")).length === 2);
  assert.deepEqual(
    r.logger.lines.filter((l) => l.message.includes("compared")).map((l) => [l.fields.agree, l.fields.disagreed]),
    [
      [false, 1],
      [false, 2],
    ],
  );
});

test("shadow: a decision still pending does not hold the person's turn", { timeout: 5000 }, async () => {
  let release: (response: Response) => void = () => undefined;
  const pending = new Promise<Response>((resolve) => {
    release = resolve;
  });
  const r = rig({ script: CONFIDENT, respond: () => pending });
  const reading = await intentOf(r); // (this returns while the decision model has not answered)
  assert.deepEqual(reading, WRITTEN);
  assert.equal(r.decisions.length, 1);
  assert.equal(r.logger.lines.filter((l) => l.message.includes("compared")).length, 0);
  release(Response.json({ answers: answersOf(r.decisions[0] as Asked, CONFIDENT) }));
  await until(() => r.logger.lines.some((l) => l.message.includes("compared")));
  assert.equal(r.logger.lines.at(-1)?.fields.agree, true);
});

test("shadow: a decision that fails, or cannot be made, changes nothing the person sees", async () => {
  const down = rig({ script: CONFIDENT, respond: () => Promise.reject(new TypeError("fetch failed")) });
  assert.deepEqual(await intentOf(down), WRITTEN);
  assert.deepEqual(await down.reader.readMode("k", "text", "Chat App"), WRITTEN);
  const names = rig({ script: CONFIDENT });
  assert.deepEqual(await intentOf(names, TEXT, facts("fails")), WRITTEN);
  await until(() => names.logger.lines.some((l) => l.level === "warn"));
  await until(() => down.logger.lines.some((l) => l.fields.outcome === "unreachable"));
  assert.ok(![...down.logger.lines, ...names.logger.lines].some((l) => l.message.includes("compared")));
});

test("shadow: a model that writes JSON that fails fails for the person as it did, and no comparison is made", async () => {
  const r = rig({ script: CONFIDENT });
  const failing: IntentReader = {
    read: () => Promise.reject(new Error("gateway down")),
    readMode: () => Promise.resolve(undefined),
    readAnswer: () => Promise.resolve(undefined),
  };
  const reader = new DecisionIntentReader({
    client: new SystemOneClient({
      baseUrl: "https://llm.example.invalid/v1",
      model: "decider",
      logger: r.logger,
      fetch: () => Promise.resolve(Response.json({ answers: answersOf({ state: "", questions: {} }, {}) })),
    }),
    current: failing,
    live: new Set(),
    logger: r.logger,
  });
  await assert.rejects(reader.read("k", TEXT, MENTIONS, "Chat App"), /gateway down/);
  await until(() => r.logger.lines.some((l) => l.level === "warn"));
  assert.deepEqual(
    r.logger.lines.filter((l) => l.level === "warn").map((l) => [l.message, l.fields.scenario, l.fields.error]),
    [["a decision model's reading could not be compared", "review_intent", "Error"]],
  );
});

test("shadow: a model that writes JSON that gave no JSON says nothing of the decision model", async () => {
  const r = rig({ script: CONFIDENT, written: { intent: null } });
  assert.deepEqual(await intentOf(r), { intent: null });
  await until(() => r.logger.lines.some((l) => l.message === "a model read a request"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(!r.logger.lines.some((l) => l.message.includes("compared")));
});

test("shadow: with no reading from the model that writes JSON there is nothing to compare", async () => {
  const r = rig({ script: CONFIDENT, written: undefined });
  assert.equal(await intentOf(r), undefined);
  await until(() => r.logger.lines.some((l) => l.message === "a model read a request"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(!r.logger.lines.some((l) => l.message.includes("compared")));
});

test("each reading is live or shadow by itself", async () => {
  const r = rig({ live: ["review_mode"], script: { ...CONFIDENT, setting: ["show", 0.9] } });
  assert.deepEqual(await r.reader.readMode("k", "我的设置是什么", "Chat App"), {
    intent: "show_review_mode",
    mode: "",
  });
  assert.deepEqual(await intentOf(r), WRITTEN); // (review_intent is not in the list: shadow)
  assert.deepEqual(r.written, ["intent"]);
});

const MODELS = { intentModel: "small", decisionModel: "decider", decisionLive: [] as const };

function gateway(logger: RecordingLogger) {
  const urls: string[] = [];
  const fetch = (url: string, init?: RequestInit) => {
    urls.push(url);
    return Promise.resolve(
      url.endsWith("/systemone")
        ? Response.json({
            answers: answersOf(JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Asked, {}),
          })
        : Response.json({
            choices: [{ message: { content: '{"intent": "none"}' } }],
            usage: { prompt_tokens: 311, completion_tokens: 12 },
          }),
    );
  };
  const config = { baseUrl: "https://llm.example.invalid/v1", botName: "Robin", logger, fetch };
  return { urls, config };
}

test("without PA_DECISION_MODEL the model that writes JSON reads alone: no decision is asked for, nothing new is logged", async () => {
  const logger = new RecordingLogger();
  const { urls, config } = gateway(logger);
  for (const decisionModel of [undefined, ""]) {
    const reader = intentReaderOf({
      ...config,
      review: { intentModel: "small", ...(decisionModel === undefined ? {} : { decisionModel }) },
    });
    assert.equal(reader?.constructor, GatewayIntentReader);
    assert.deepEqual(await reader.read("k", TEXT, MENTIONS, "Chat App", facts([MEI])), { intent: "none" });
    await reader.readMode("k", "text", "Chat App");
    await reader.readAnswer("k", "text", [], "Chat App");
  }
  assert.equal(urls.filter((u) => u.endsWith("/systemone")).length, 0);
  assert.equal(urls.length, 6);
  assert.deepEqual(logger.lines, []);
});

test("with PA_DECISION_MODEL every reading is asked of the decision model too, and what each model took is logged alike", async () => {
  const logger = new RecordingLogger();
  const { urls, config } = gateway(logger);
  const reader = intentReaderOf({ ...config, review: MODELS });
  assert.equal(reader?.constructor, DecisionIntentReader);
  await reader.read("k", TEXT, MENTIONS, "Chat App", facts([MEI]));
  await until(() => logger.lines.filter((l) => l.message === "a model read a request").length === 2);
  assert.deepEqual(urls.map((u) => u.split("/v1/")[1]).sort(), ["chat/completions", "systemone"]);
  const calls = logger.lines.filter((l) => l.message === "a model read a request").map((l) => l.fields);
  const byModel = (source: string) => calls.find((c) => c.source === source);
  assert.deepEqual(
    [
      byModel("model")?.model,
      byModel("model")?.input_tokens,
      byModel("model")?.output_tokens,
      byModel("model")?.scenario,
    ],
    ["small", 311, 12, "review_intent"],
  );
  assert.deepEqual(
    [byModel("decision")?.model, byModel("decision")?.questions, byModel("decision")?.scenario],
    ["decider", 4, "review_intent"],
  );
  for (const call of calls) assert.ok(typeof call.latency_ms === "number" && typeof call.input_tokens === "number");
});

test("with no model to read requests the rules read them, whatever the decision model is", () => {
  const { config } = gateway(new RecordingLogger());
  assert.equal(intentReaderOf({ ...config, review: { intentModel: "", decisionModel: "decider" } }), undefined);
});

/** Waits (by turns of the event loop, never by time) for something that happens off the caller's path. */
async function until(done: () => boolean): Promise<void> {
  for (let turn = 0; turn < 500 && !done(); turn += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(done(), "it did not happen");
}
