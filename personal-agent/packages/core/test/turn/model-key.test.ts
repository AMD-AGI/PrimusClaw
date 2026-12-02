// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A turn Claw ended because the model gateway refused the person's own key (the failure codes `model_key_invalid` and
 * `model_key_missing`, in the `failure_reason` of the turn's `ResultMessage`): the person is told what to do about their key, in
 * their language, instead of "The task ran into an error". The public build has no refusal policy (a deployment's plugin reads the
 * gateway's words); the code is Claw's own and needs none. Where a policy recognises the words, it keeps its own wording.
 */

import assert from "node:assert/strict";
import { it } from "node:test";

import type { SseEvent } from "../../src/claw/model.js";
import type { ModelRefusalPolicy } from "../../src/plugins/model-refusal-policy.js";
import { runTurn } from "../../src/turn/engine/run-turn.js";
import { TurnState } from "../../src/turn/turn-state.js";
import { fakeRefusals, LINK, RAW401 } from "./fake-refusals.js";
import { play, type Run } from "./play.js";
import { Bus, ev, type Script, ScriptedClaw, textOf, world } from "./world.js";
import { Timeline } from "./timeline.js";

const REPORT = "Did something go wrong? You can tell the PrimusClaw team.";

/** What Brain tells the user in its own words (its language by their message): not what Teams says. */
const BRAIN_SAID =
  "The model access key bound to your account in the LLM gateway was refused, so the model could not be called. Update it.";

const INVALID_EN =
  "The model access key bound to your account in the LLM gateway was refused, so I could not call the model.\n\n" +
  "Update it in the LLM gateway settings in SaFE, then ask me again.";
const MISSING_EN =
  "No model access key is bound to your account in the LLM gateway, so I could not call a model for you.\n\n" +
  "Add one in the LLM gateway settings in SaFE, then ask me again.";
const INVALID_ZH =
  "你在 LLM 网关中绑定的模型访问 Key 被拒绝了（无效或已过期），我暂时无法调用模型。\n\n" +
  "请到 SaFE 的 LLM 网关设置中更新，然后再问我一次。";

/** What Claw streams for a turn Brain ended with a failure code: the user's sentence as the answer, then the failed end naming why. */
function failedWith(reason: string | undefined, text = BRAIN_SAID, messageId = "m1"): SseEvent[] {
  return [
    ev("AssistantMessage", messageId, { data: { content: [{ type: "text", text }] } }),
    ev("ResultMessage", messageId, reason === undefined ? {} : { failure_reason: reason }),
    ev("statusUpdate", messageId, { agentStatus: "failed" }),
  ];
}

const at0 = (events: SseEvent[]): Script => events.map((e) => [0, e] as const);

function turnOf(events: SseEvent[], text: string, refusals?: ModelRefusalPolicy): Promise<Run> {
  return play(at0(events), {
    request: { key: "ak-alice", text },
    ...(refusals ? { refusals } : {}),
    hooks: { reportMessage: () => ({ body: { type: "text", text: REPORT } }) },
  });
}

function said(run: Run): string[] {
  return run.bus.sent
    .filter((s) => (s.operation === "send" || s.operation === "update") && s.kind === "message")
    .map((s) => textOf(s.message))
    .filter((t) => t);
}

const last = (run: Run): string => said(run).at(-1) ?? "";

it("a turn whose key the gateway refused is told what to do not that it errored", async () => {
  const run = await turnOf(failedWith("model_key_invalid"), "what projects do we have?");
  assert.equal(last(run), INVALID_EN);
  assert.ok(!said(run).join(" ").includes("ran into an error"));
  assert.ok(!said(run).includes(REPORT), "nothing to report: the person cures it");
  const lastMessage = run.bus.sent.filter((s) => s.operation !== "delete" && s.kind === "message").at(-1)?.message;
  assert.ok(!lastMessage?.feedback, "no thumbs under a message that is not an answer");
});

it("a user with no key bound is told so", async () => {
  const run = await turnOf(failedWith("model_key_missing"), "what projects do we have?");
  assert.equal(last(run), MISSING_EN);
  assert.ok(!said(run).join(" ").includes("ran into an error"));
});

it("the text is in the language of the person not of the text brain wrote", async () => {
  const zh = await turnOf(failedWith("model_key_invalid"), "你好，我们现在有哪些项目？");
  assert.equal(last(zh), INVALID_ZH);
  // Brain wrote Chinese for a message that was English there (its own pick): the person's language here is the chat's.
  const en = await turnOf(
    failedWith("model_key_invalid", "模型调用被拒绝：请更新后重试。"),
    "what projects do we have?",
  );
  assert.equal(last(en), INVALID_EN);
});

it("every other failure keeps its handling", async () => {
  // The code of any other failure changes nothing: the same stream without it is told the same way.
  const texts = [
    '401 {"error":{"message":"Invalid API key"}}', // a raw error: cut off, and the task is told as failed
    "The model provider was overloaded and did not recover after retries. Please retry in a moment.", // Brain's own sentence
  ];
  for (const reason of ["agent_error", "upstream_overloaded", "upstream_timeout", "sandbox_create_failed"]) {
    for (const text of texts) {
      const withCode = said(await turnOf(failedWith(reason, text), "hello"));
      const without = said(await turnOf(failedWith(undefined, text), "hello"));
      assert.deepEqual(withCode, without, `${reason}: ${text.slice(0, 30)}`);
      assert.ok(!withCode.join(" ").includes("model access key"), reason);
    }
  }
  const raw = await turnOf(failedWith("agent_error", texts[0] ?? ""), "hello");
  assert.ok(said(raw).join(" ").includes("ran into an error and did not finish"));
  assert.ok(!raw.bus.everything().includes("Invalid API key"), "a raw error is never the answer");
});

it("a turn claw says succeeded is an answer whatever its code field holds", async () => {
  const answer = "That is the code Claw gives a refused key: model_key_invalid.";
  const run = await play(
    at0([
      ev("AssistantMessage", "m1", { data: { content: [{ type: "text", text: answer }] } }),
      ev("ResultMessage", "m1", { data: { subtype: "success" }, failure_reason: "model_key_invalid" }),
    ]),
    { request: { key: "ak-alice", text: "what code is a refused key?" } },
  );
  assert.equal(last(run), answer);
});

it("a refusal the policy recognises by its words keeps the policy's own words, read first", async () => {
  // An older Claw (or any producer that does not classify) carries the gateway's words, with no code beside them.
  const run = await turnOf(failedWith(undefined, `${RAW401}\nRetrying.`), "hello", fakeRefusals);
  assert.ok(last(run).includes(LINK) && last(run).includes("not uploaded your model key"), last(run));
  // And when the code is there too: the policy reads the words first.
  const both = await turnOf(failedWith("model_key_invalid", `${RAW401}\nRetrying.`), "hello", fakeRefusals);
  assert.equal(last(both), last(run));
});

it("a policy that does not see the words still speaks for the code, in its own wording", async () => {
  // Brain's sentence is the answer now, so the policy's patterns find nothing in it: Claw's code names the refusal.
  const invalid = await turnOf(failedWith("model_key_invalid", BRAIN_SAID), "hello", fakeRefusals);
  assert.equal(
    last(invalid),
    `The model key you uploaded is invalid or expired.\n\nPlease upload a valid one here:\n${LINK}\n\nThen ask me again.`,
  );
  const missing = await turnOf(failedWith("model_key_missing", BRAIN_SAID), "你好，我们现在有哪些项目？", fakeRefusals);
  assert.equal(
    last(missing),
    `你还没有上传模型 Key，所以我暂时无法为你调用模型。\n\n请先在这里上传：\n${LINK}\n\n上传之后再问我一次。`,
  );
});

it("a policy with no wording for the refusal leaves it to the catalog", async () => {
  const silent = { classify: () => undefined, guidance: () => "", fallbackLead: () => "" };
  assert.equal(last(await turnOf(failedWith("model_key_invalid", BRAIN_SAID), "hello", silent)), INVALID_EN);
  assert.equal(last(await turnOf(failedWith("model_key_missing", BRAIN_SAID), "hello", silent)), MISSING_EN);
});

it("the turn state reads the code of a failed end and nothing before it", () => {
  const state = new TurnState("m1");
  for (const event of failedWith("model_key_missing").slice(0, 1)) state.feed(event);
  assert.equal(state.failureReason, "");
  for (const event of failedWith("model_key_missing").slice(1)) state.feed(event);
  assert.equal(state.failed, true);
  assert.equal(state.failureReason, "model_key_missing");
  const other = new TurnState("m1");
  for (const event of failedWith(undefined)) other.feed(event);
  assert.equal(other.failureReason, "");
  const wrong = new TurnState("m1");
  wrong.feed(ev("ResultMessage", "m1", { failure_reason: 7 }));
  assert.equal(wrong.failureReason, "");
});

// --- a fallback model --------------------------------------------------------------------------------------------------

const LEAD_INVALID =
  "Your model access key in the LLM gateway was refused, so a backup model answered. " +
  "Update it in the LLM gateway settings in SaFE to get yours back.";

/** One chat whose every message has its own turn (m2, m3, ...), with a fallback model set. */
class Claw extends ScriptedClaw {
  sends = 0;
  override async sendMessage(
    key: string,
    sessionId: string,
    text: string,
    options?: Parameters<ScriptedClaw["sendMessage"]>[3],
  ): Promise<string | null> {
    await super.sendMessage(key, sessionId, text, options);
    this.sends += 1;
    return `m${String(this.sends + 1)}`;
  }
}

async function withFallback(script: Script, refusals?: ModelRefusalPolicy): Promise<{ claw: Claw; said: string[] }> {
  const clock = new Timeline();
  const bus = new Bus(clock);
  const claw = new Claw(clock, script);
  const w = world(clock, bus, claw, {
    request: { key: "ak-alice", text: "what projects do we have?", model: "model-main", fallbackModel: "model-backup" },
    ...(refusals ? { refusals } : {}),
  });
  await clock.pump(runTurn(w.ctx, { onSession: () => {}, stopRequested: () => false }));
  await clock.drain();
  return {
    claw,
    said: bus.sent
      .filter((s) => (s.operation === "send" || s.operation === "update") && s.kind === "message")
      .map((s) => textOf(s.message))
      .filter((t) => t),
  };
}

it("a refused key runs again on the fallback model by the code and the answer says why", async () => {
  const { claw, said: texts } = await withFallback([
    ...at0(failedWith("model_key_invalid")),
    ...at0([
      ev("AssistantMessage", "m2", { data: { content: [{ type: "text", text: "Here are the projects." }] } }),
      ev("ResultMessage", "m2", { final_text: "Here are the projects.", data: { subtype: "success" } }),
    ]),
  ]);
  assert.equal(
    claw.calls
      .filter((c) => c[0] === "set_model")
      .map((c) => c[3])
      .join(","),
    "model-backup,model-main",
    "the session moves to the fallback for the one turn and back",
  );
  assert.equal(texts.at(-1), `${LEAD_INVALID}\n\nHere are the projects.`);
  assert.ok(!texts.join(" ").includes("ran into an error"));
});

it("when the fallback is refused too the person is told to fix the key", async () => {
  const { said: texts } = await withFallback([
    ...at0(failedWith("model_key_invalid")),
    ...at0(failedWith("model_key_invalid", BRAIN_SAID, "m2")),
  ]);
  assert.equal(texts.at(-1), INVALID_EN);
});

it("a policy's own line leads the answer the fallback model gave for a refusal it read by the code", async () => {
  const { said: texts } = await withFallback(
    [
      ...at0(failedWith("model_key_invalid")),
      ...at0([
        ev("AssistantMessage", "m2", { data: { content: [{ type: "text", text: "Here are the projects." }] } }),
        ev("ResultMessage", "m2", { final_text: "Here are the projects.", data: { subtype: "success" } }),
      ]),
    ],
    fakeRefusals,
  );
  assert.equal(
    texts.at(-1),
    `Your model key is invalid or expired, so a backup model answered. Upload a valid one to get yours back: ${LINK}\n\nHere are the projects.`,
  );
});
