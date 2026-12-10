// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";

import { RecordingLogger } from "../../../../test-support/recording-logger.js";
import { FakeClock } from "../../../../test-support/clock.js";
import { SystemOneClient, type Questions } from "../../src/github/system-one.js";

const QUESTIONS: Questions = new Map([
  ["asks", { type: "noul", instructions: "Is it a request?" }],
  ["who", { type: "choice", instructions: "Who?", criteria: { person_1: "Mei", none: "nobody" } }],
]);
const GOOD = {
  answers: {
    asks: { type: "noul", noul: 0.98 },
    who: { type: "choice", choice: "person_1", confidence: 0.9, probabilities: { person_1: 0.93, none: 0.07 } },
  },
  usage: { input_tokens: 412, output_tokens: 0 },
};

function client(respond: (init: RequestInit | undefined) => Promise<Response>, timeoutMs?: number) {
  const logger = new RecordingLogger();
  const seen: { url: string; init: RequestInit | undefined }[] = [];
  const clock = new FakeClock();
  const systemOne = new SystemOneClient({
    baseUrl: "https://llm.example.invalid/llm-proxy/v1/",
    model: "decider",
    logger,
    clock,
    fetch: async (url, init) => {
      seen.push({ url, init });
      await clock.advance(25); // (the call takes 25 ms of this clock)
      return respond(init);
    },
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
  return { systemOne, logger, seen };
}

test("a whole answer is read, and the call is logged without the text or a question", async () => {
  const { systemOne, logger, seen } = client(() => Promise.resolve(Response.json(GOOD)));
  const answered = await systemOne.ask("key-EXAMPLE", "review_intent", "please review my secret plan", QUESTIONS);
  assert.equal(seen[0]?.url, "https://llm.example.invalid/llm-proxy/v1/systemone");
  const init = seen[0].init;
  assert.deepEqual(init?.headers, { "Content-Type": "application/json", Authorization: "Bearer key-EXAMPLE" });
  assert.deepEqual(JSON.parse(typeof init.body === "string" ? init.body : "{}"), {
    model: "decider",
    state: "please review my secret plan",
    questions: {
      asks: { type: "noul", instructions: "Is it a request?" },
      who: { type: "choice", instructions: "Who?", criteria: { person_1: "Mei", none: "nobody" } },
    },
  });
  assert.equal(answered?.yes("asks"), 0.98);
  assert.deepEqual(answered.pick("who"), { option: "person_1", p: 0.93 });
  assert.equal(answered.yes("never_asked"), 0);
  assert.deepEqual(answered.pick("never_asked"), { option: "", p: 0 });
  assert.deepEqual(logger.lines, [
    {
      level: "info",
      message: "a model read a request",
      fields: {
        source: "decision",
        scenario: "review_intent",
        model: "decider",
        outcome: "ok",
        latency_ms: 25,
        input_tokens: 412,
        output_tokens: 0,
        questions: 2,
      },
    },
  ]);
  assert.ok(
    !logger.dump().includes("secret plan") && !logger.dump().includes("Who?") && !logger.dump().includes("key-"),
  );
});

const answers = (changes: Record<string, unknown>) => ({ ...GOOD, answers: { ...GOOD.answers, ...changes } });
const choice = (probabilities: Record<string, number>, picked = "person_1") => ({
  who: { type: "choice", choice: picked, probabilities },
});

for (const [name, respond, outcome] of [
  ["401", () => Promise.resolve(new Response("", { status: 401 })), "refused"],
  ["403", () => Promise.resolve(new Response("", { status: 403 })), "refused"],
  ["429", () => Promise.resolve(new Response("", { status: 429 })), "rate_limited"],
  ["500", () => Promise.resolve(new Response("", { status: 503 })), "upstream"],
  ["400", () => Promise.resolve(new Response("", { status: 400 })), "rejected"],
  ["network", () => Promise.reject(new TypeError("fetch failed")), "unreachable"],
  ["not json", () => Promise.resolve(new Response("nope")), "malformed"],
  ["not an object", () => Promise.resolve(Response.json([1])), "malformed"],
  ["no answers", () => Promise.resolve(Response.json({ answers: {} })), "malformed"],
  [
    "a question unanswered",
    () => Promise.resolve(Response.json({ answers: { asks: GOOD.answers.asks } })),
    "malformed",
  ],
  [
    "the wrong type",
    () => Promise.resolve(Response.json(answers({ asks: { type: "choice", noul: 0.9 } }))),
    "malformed",
  ],
  [
    "a probability past 1",
    () => Promise.resolve(Response.json(answers({ asks: { type: "noul", noul: 1.4 } }))),
    "malformed",
  ],
  [
    "a probability below 0",
    () => Promise.resolve(Response.json(answers({ asks: { type: "noul", noul: -0.1 } }))),
    "malformed",
  ],
  ["no probability", () => Promise.resolve(Response.json(answers({ asks: { type: "noul" } }))), "malformed"],
  [
    "an option that was not offered",
    () => Promise.resolve(Response.json(answers(choice({ person_1: 0.5, none: 0.5 }, "person_9")))),
    "malformed",
  ],
  [
    "probabilities that do not sum to 1",
    () => Promise.resolve(Response.json(answers(choice({ person_1: 0.6, none: 0.1 })))),
    "malformed",
  ],
  [
    "an option with no probability",
    () => Promise.resolve(Response.json(answers(choice({ person_1: 1 })))),
    "malformed",
  ],
  [
    "a probability for an option that was not offered",
    () => Promise.resolve(Response.json(answers(choice({ person_1: 0.9, none: 0.1, extra: 1 })))),
    "malformed",
  ],
  [
    "a choice that is not the most probable option",
    () => Promise.resolve(Response.json(answers(choice({ person_1: 0.3, none: 0.7 })))),
    "malformed",
  ],
  [
    "probabilities outside 0 to 1 that sum to 1",
    () => Promise.resolve(Response.json(answers(choice({ person_1: 1.5, none: -0.5 })))),
    "malformed",
  ],
] as const) {
  test(`${name}: no answer, one log line saying why`, async () => {
    const { systemOne, logger } = client(respond);
    assert.equal(await systemOne.ask("k", "review_mode", "text", QUESTIONS), undefined);
    assert.deepEqual(
      logger.lines.map((l) => [l.message, l.fields.outcome]),
      [["a model read a request", outcome]],
    );
  });
}

test("an answer that cannot be used still costs the tokens the service counted", async () => {
  const { systemOne, logger } = client(() =>
    Promise.resolve(Response.json(answers({ asks: { type: "noul", noul: 1.4 } }))),
  );
  assert.equal(await systemOne.ask("k", "review_mode", "text", QUESTIONS), undefined);
  assert.deepEqual([logger.lines[0]?.fields.outcome, logger.lines[0]?.fields.input_tokens], ["malformed", 412]);
});

test("a call that is not answered in time is given up", async () => {
  const { systemOne, logger } = client(
    (init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(init.signal?.reason as Error);
        });
      }),
    20,
  );
  assert.equal(await systemOne.ask("k", "review_answer", "text", QUESTIONS), undefined);
  assert.equal(logger.lines[0]?.fields.outcome, "timeout");
});

test("what the service says about usage does not decide whether an answer is read", async () => {
  const odd = { ...GOOD, usage: "a lot" };
  const { systemOne, logger } = client(() => Promise.resolve(Response.json(odd)));
  assert.equal((await systemOne.ask("k", "review_mode", "text", QUESTIONS))?.yes("asks"), 0.98);
  assert.equal(logger.lines[0]?.fields.input_tokens, 0);
});
