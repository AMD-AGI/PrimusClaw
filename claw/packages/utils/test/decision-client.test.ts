// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The System One client: what goes on the wire, and every way a call can end. Each failure has its own reason and the
 * retry rule is pinned from both sides: a 502, a 503 and a connection lost before any answer are tried once more, nothing else is.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { callSystemOne, systemOneUrl, DECISION_TIMEOUT_MS } from "../src/decision/client.js";
import { DecisionError, type DecisionRequest } from "../src/decision/types.js";
import { QUESTIONS, REQUEST, TARGET, goodBody, hangsUntilAborted, json, scripted, until } from "./decision-fake.js";

const call = (fetch: typeof globalThis.fetch, extra: { timeoutMs?: number } = {}) =>
  callSystemOne({ target: TARGET, model: "decision-model", request: REQUEST, fetch, ...extra });

async function failure(promise: Promise<unknown>): Promise<DecisionError> {
  const err = await promise.then(() => null, (e: unknown) => e);
  assert.ok(err instanceof DecisionError, `expected a DecisionError, got ${String(err)}`);
  return err;
}

function without(path: string[], value?: unknown): Record<string, unknown> {
  const body = goodBody() as Record<string, any>;
  let at = body;
  for (const key of path.slice(0, -1)) at = at[key];
  const last = path[path.length - 1] as string;
  if (value === undefined) delete at[last];
  else at[last] = value;
  return body;
}

test("the endpoint is built from a base with or without its /v1", () => {
  assert.equal(systemOneUrl("https://example.invalid"), "https://example.invalid/v1/systemone");
  assert.equal(systemOneUrl("https://example.invalid/"), "https://example.invalid/v1/systemone");
  assert.equal(systemOneUrl("https://example.invalid/v1"), "https://example.invalid/v1/systemone");
  assert.equal(systemOneUrl("https://example.invalid/v1///"), "https://example.invalid/v1/systemone");
  assert.equal(systemOneUrl("https://example.invalid/api/v1/llm-proxy"), "https://example.invalid/api/v1/llm-proxy/v1/systemone");
  assert.equal(systemOneUrl("https://example.invalid/v10"), "https://example.invalid/v10/v1/systemone");
});

test("the request is the model, the state and the questions, with the caller's key", async () => {
  const fake = scripted(() => json(200, goodBody()));
  await call(fake.fetch);
  assert.equal(fake.calls.length, 1);
  const [{ url, init }] = fake.calls as [{ url: string; init: RequestInit }];
  assert.equal(url, "https://example.invalid/v1/systemone");
  assert.equal(init.method, "POST");
  assert.equal(init.redirect, "manual", "a credential is not handed to the host a redirect names");
  assert.deepEqual(init.headers, { "Content-Type": "application/json", Authorization: "Bearer EXAMPLE-KEY" });
  assert.deepEqual(JSON.parse(String(init.body)), { model: "decision-model", state: REQUEST.state, questions: QUESTIONS });
});

test("a good answer is returned for every question, with its token counts", async () => {
  const result = await call(scripted(() => json(200, goodBody())).fetch);
  assert.deepEqual(result, {
    answers: {
      merge: { type: "noul", yes: 0.9 },
      team: { type: "choice", choice: "engineering", probabilities: { billing: 0.2, engineering: 0.8 } },
      severity: { type: "score", score: 1.2, probabilities: { "0": 0.1, "1": 0.6, "2": 0.3 } },
    },
    inputTokens: 120,
    outputTokens: 3,
  });
});

test("a response without usage still answers, with zero tokens", async () => {
  const result = await call(scripted(() => json(200, without(["usage"]))).fetch);
  assert.deepEqual([result.inputTokens, result.outputTokens], [0, 0]);
});

test("a call that does not finish in time fails with timeout and is not tried again", { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fake = scripted(hangsUntilAborted);
  const pending = failure(call(fake.fetch));
  t.mock.timers.tick(DECISION_TIMEOUT_MS);
  const err = await pending;
  assert.equal(err.reason, "timeout");
  assert.equal(fake.calls.length, 1);
});

test("the deadline covers the retry too: a slow second attempt does not get a second deadline", { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fake = scripted(() => json(503, {}), hangsUntilAborted);
  const pending = failure(call(fake.fetch, { timeoutMs: 1000 }));
  await until(() => fake.calls.length === 2);
  t.mock.timers.tick(1000);
  assert.equal((await pending).reason, "timeout");
});

test("a refused credential is auth, with its status, and is not retried", async () => {
  for (const status of [401, 403]) {
    const fake = scripted(() => json(status, { error: "no" }));
    const err = await failure(call(fake.fetch));
    assert.deepEqual([err.reason, err.status, fake.calls.length], ["auth", status, 1]);
  }
});

test("no key or no base is auth, and nothing is sent", async () => {
  for (const target of [{ ...TARGET, apiKey: "" }, { ...TARGET, baseUrl: "" }]) {
    const fake = scripted(() => json(200, goodBody()));
    const err = await failure(callSystemOne({ target, model: "decision-model", request: REQUEST, fetch: fake.fetch }));
    assert.equal(err.reason, "auth");
    assert.equal(fake.calls.length, 0);
  }
});

test("a rate limit is rate_limit and is not retried", async () => {
  const fake = scripted(() => json(429, {}), () => json(200, goodBody()));
  const err = await failure(call(fake.fetch));
  assert.deepEqual([err.reason, err.status, fake.calls.length], ["rate_limit", 429, 1]);
});

test("a 502 or a 503 is tried once more, and a good second answer is returned", async () => {
  for (const status of [502, 503]) {
    const fake = scripted(() => json(status, {}), () => json(200, goodBody()));
    const result = await call(fake.fetch);
    assert.deepEqual([status, fake.calls.length, result.inputTokens], [status, 2, 120]);
  }
});

test("a 502 or a 503 twice is upstream after exactly two attempts, with the second one's status", async () => {
  const fake = scripted(() => json(502, {}), () => json(503, {}), () => json(200, goodBody()));
  const err = await failure(call(fake.fetch));
  assert.deepEqual([err.reason, err.status, fake.calls.length], ["upstream", 503, 2]);
});

test("a 504 and every other 5xx are upstream and are not retried: the backend may still be computing", async () => {
  for (const status of [500, 501, 504, 599]) {
    const fake = scripted(() => json(status, {}), () => json(200, goodBody()));
    const err = await failure(call(fake.fetch));
    assert.deepEqual([status, err.reason, err.status, fake.calls.length], [status, "upstream", status, 1]);
  }
});

test("the body of an answer that is not used is released unread", { timeout: 5000 }, async () => {
  const withWatchedBody = (status: number) => {
    const seen = { read: false, released: false };
    const body = new ReadableStream<Uint8Array>({ pull() { seen.read = true; }, cancel() { seen.released = true; } }, { highWaterMark: 0 });
    return { seen, response: new Response(body, { status }) };
  };
  const retried = withWatchedBody(503);
  await call(scripted(() => retried.response, () => json(200, goodBody())).fetch);
  assert.deepEqual(retried.seen, { read: false, released: true }, "a 503 that is retried");
  for (const status of [504, 422]) {
    const refused = withWatchedBody(status);
    await failure(call(scripted(() => refused.response).fetch));
    assert.deepEqual(refused.seen, { read: false, released: true }, `a ${status} that is returned`);
  }
});

test("an answer whose body fails to arrive is upstream and is not retried: the backend did answer", async () => {
  const broken = () => new Response(new ReadableStream({ start(controller) { controller.error(new TypeError("terminated")); } }), { status: 200 });
  const fake = scripted(broken, () => json(200, goodBody()));
  const err = await failure(call(fake.fetch));
  assert.deepEqual([err.reason, fake.calls.length], ["upstream", 1]);
});

test("a lost connection is tried once more, and twice is upstream", async () => {
  const lost = (): never => { throw new TypeError("fetch failed"); };
  const recovered = scripted(lost, () => json(200, goodBody()));
  assert.equal((await call(recovered.fetch)).inputTokens, 120);
  assert.equal(recovered.calls.length, 2);

  const gone = scripted(lost, lost, () => json(200, goodBody()));
  const err = await failure(call(gone.fetch));
  assert.deepEqual([err.reason, gone.calls.length], ["upstream", 2]);
});

function listen(handler: Parameters<typeof createServer>[1]): Promise<{ server: Server; url: string }> {
  return new Promise((resolve) => {
    const server = createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({ server, url: `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}` });
    });
  });
}

test("a redirect is upstream: it is not followed with the credential and the request is not sent again", { timeout: 5000 }, async () => {
  let elsewhere = 0;
  let asked = 0;
  const other = await listen((_req, res) => { elsewhere++; res.writeHead(200).end("{}"); });
  const origin = await listen((req, res) => {
    asked++;
    req.resume();
    res.writeHead(307, { Location: `${other.url}/v1/systemone` }).end();
  });
  try {
    const err = await failure(callSystemOne({ target: { ...TARGET, baseUrl: origin.url }, model: "decision-model", request: REQUEST }));
    assert.deepEqual([err.reason, err.status, asked, elsewhere], ["upstream", 307, 1, 0]);
  } finally {
    origin.server.close();
    other.server.close();
  }
});

test("another 4xx is upstream and is not retried", async () => {
  for (const status of [400, 404, 422]) {
    const fake = scripted(() => json(status, {}), () => json(200, goodBody()));
    const err = await failure(call(fake.fetch));
    assert.deepEqual([err.reason, err.status, fake.calls.length], ["upstream", status, 1]);
  }
});

test("an answer that does not fit its question is format, and is not retried", async () => {
  const wrong: Record<string, Record<string, unknown>> = {
    "a question with no answer": without(["answers", "team"]),
    "no answers at all": without(["answers"]),
    "a noul above 1": without(["answers", "merge", "noul"], 1.2),
    "a noul that is not a number": without(["answers", "merge", "noul"], "0.9"),
    "a choice that was not offered": without(["answers", "team", "choice"], "sales"),
    "a probability for an option not asked": without(["answers", "team", "probabilities"], { billing: 0.2, engineering: 0.7, sales: 0.1 }),
    "an option left without a probability": without(["answers", "team", "probabilities"], { engineering: 1 }),
    "the chosen option left without a probability": without(["answers", "team", "probabilities"], { billing: 1 }),
    "a choice that is not the most probable option": without(["answers", "team", "choice"], "billing"),
    "a score level left without a probability": without(["answers", "severity", "probabilities"], { "0": 0.4, "1": 0.6 }),
    "a score that is not the mean of its probabilities": without(["answers", "severity", "score"], 0.2),
    "an answer with no type": without(["answers", "merge", "type"]),
    "an answer of the wrong type": without(["answers", "merge", "type"], "score"),
    "a probability below 0": without(["answers", "team", "probabilities"], { billing: -0.2, engineering: 1.2 }),
    "probabilities that sum to more than 1": without(["answers", "team", "probabilities"], { billing: 0.6, engineering: 0.8 }),
    "probabilities that sum to less than 1": without(["answers", "team", "probabilities"], { billing: 0.2, engineering: 0.3 }),
    "no probabilities": without(["answers", "team", "probabilities"]),
    "a score above the top level": without(["answers", "severity", "score"], 2.5),
    "score probabilities for a level that is not there": without(["answers", "severity", "probabilities"], { "0": 0.5, "1": 0.2, "3": 0.3 }),
    "an answer of another type": without(["answers", "merge"], { type: "choice", choice: "engineering", probabilities: { engineering: 1 } }),
  };
  for (const [what, body] of Object.entries(wrong)) {
    const fake = scripted(() => json(200, body), () => json(200, goodBody()));
    const err = await failure(call(fake.fetch));
    assert.deepEqual([what, err.reason, fake.calls.length], [what, "format", 1]);
  }
});

test("an answer that is not JSON, not an object or too large is format", async () => {
  for (const body of ["not json", "[]", "null", "x".repeat(1024 * 1024 + 1)]) {
    const err = await failure(call(scripted(() => json(200, body)).fetch));
    assert.equal(err.reason, "format", `${body.slice(0, 8)}: ${err.message}`);
  }
});

test("an option or a question named __proto__ keeps its own entry and does not replace a prototype", async () => {
  const questions = JSON.parse(
    '{"__proto__": {"type": "choice", "criteria": {"__proto__": "The first", "other": "The second"}}}',
  ) as DecisionRequest["questions"];
  const body = '{"answers": {"__proto__": {"type": "choice", "choice": "__proto__", "probabilities": {"__proto__": 0.7, "other": 0.3}}}}';
  const result = await callSystemOne({
    target: TARGET, model: "decision-model", request: { state: "a state", questions }, fetch: scripted(() => json(200, body)).fetch,
  });
  const answer = result.answers["__proto__"];
  assert.ok(Object.hasOwn(result.answers, "__proto__"), "the answer is stored under its own key");
  assert.equal(answer?.type, "choice");
  if (answer?.type !== "choice") return;
  assert.deepEqual(Object.keys(answer.probabilities), ["__proto__", "other"]);
  assert.deepEqual([answer.probabilities["__proto__"], answer.probabilities.other, answer.choice], [0.7, 0.3, "__proto__"]);
});

test("an answer is named by its position, never by the id the caller chose", async () => {
  const request = { state: "a state", questions: { "ID-WITH-TEXT-OF-THE-STATE": { type: "noul", instructions: "Is it so?" } } } as const;
  for (const body of [{ answers: {} }, { answers: { "ID-WITH-TEXT-OF-THE-STATE": { type: "noul", noul: 7 } } }]) {
    const err = await failure(callSystemOne({ target: TARGET, model: "decision-model", request, fetch: scripted(() => json(200, body)).fetch }));
    assert.equal(err.reason, "format");
    assert.ok(!err.message.includes("ID-WITH-TEXT"), err.message);
    assert.match(err.message, /answer 1 /);
  }
});

test("the error carries a status at most: what the upstream said, which may quote the state, is not in it", async () => {
  const echoed = "SECRET-STATE-TEXT";
  for (const step of [() => json(422, { detail: [{ input: echoed }] }), () => json(200, `{"answers": "${echoed}"`)]) {
    const err = await failure(call(scripted(step).fetch));
    assert.ok(!JSON.stringify([err.message, err.status, err.reason]).includes(echoed));
  }
});
