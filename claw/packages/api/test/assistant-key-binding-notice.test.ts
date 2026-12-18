// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * What a user is told when their router turn was run again on the fallback model because their key has no model binding, or the one
 * bound is refused (`assistant/model-fallback.ts`), without a database: the words (`notice`) and which notice is said once (`reminderKey`).
 * The turns and what is stored are `assistant-model-choice.test.ts` (F5 to F7).
 *
 *   KB1 the router's reminder: why, which model answered, that binding is done once; then the deployment's steps and the address, the
 *       address alone, or nothing; the Chinese steps only for a user answered in Chinese, and only when written
 *   KB2 the steps are the operator's words cut to BINDING_STEPS_MAX characters, line breaks kept; an item's notice is not changed by them
 *   KB3 the router's notice is one per user and kind of refusal; an item's is one per run
 */
import assert from "node:assert/strict";
import test from "node:test";

const { notice, reminderKey, BINDING_STEPS_MAX } = await import("../src/assistant/model-fallback.js");

const ROUTER = { kind: "router" as const, ownerId: "alice" };
const ITEM = { kind: "task" as const, ownerId: "alice", itemId: "item-1", seq: 7 };
const URL_ = "https://console.example.com/llm-gateway";
const none = { url: "", steps: "", stepsZh: "" };

test("KB1 the router's reminder says why, which model answered and that binding is done once, then how", () => {
  const en = (b: object, refusal: "missing" | "invalid" = "missing", from: string | null = "model-a") => notice(ROUTER, refusal, from, "model-b", "hello", { ...none, ...b });
  const zh = (b: object, refusal: "missing" | "invalid" = "missing", from: string | null = "model-a") => notice(ROUTER, refusal, from, "model-b", "你好", { ...none, ...b });
  const lead = "Your key has no APIM key bound, so model-a could not answer; model-b handled this message instead, and its answers may differ. Bind it once; this reminder is not normally repeated.";
  assert.equal(en({}), lead, "no address and no steps: nothing to say how");
  assert.equal(en({ url: URL_ }), `${lead}\nUpload an APIM key to use model-a:\n${URL_}`, "the address alone, as before");
  assert.equal(en({ steps: "1. Install the suite.\n2. Paste the key." }), `${lead}\nTo bind it:\n1. Install the suite.\n2. Paste the key.`);
  assert.equal(en({ url: URL_, steps: "1. Install the suite." }), `${lead}\nTo bind it:\n1. Install the suite.\n${URL_}`);
  assert.equal(en({ url: URL_ }, "invalid"), "The APIM key bound to your key is invalid or expired, so model-a could not answer; model-b handled this message instead, and its answers may differ. Bind it once; this reminder is not normally repeated."
    + `\nUpload a valid APIM key to use model-a:\n${URL_}`);
  assert.match(en({}, "missing", null), /so the default model could not answer/);

  const zhLead = "你的 key 还没有绑定 APIM Key，用不了 model-a，这条消息改用 model-b 处理，回答质量可能有差别。绑定一次就好，这条提示一般不会重复。";
  assert.equal(zh({}), zhLead);
  assert.equal(zh({ url: URL_ }), `${zhLead}\n上传 APIM Key 后即可使用 model-a：\n${URL_}`);
  assert.equal(zh({ url: URL_, steps: "1. Install the suite." }), `${zhLead}\n绑定步骤：\n1. Install the suite.\n${URL_}`, "no Chinese steps written: the plain ones");
  assert.equal(zh({ url: URL_, steps: "1. Install the suite.", stepsZh: "1. 安装套件。" }), `${zhLead}\n绑定步骤：\n1. 安装套件。\n${URL_}`);
  assert.equal(en({ url: URL_, steps: "1. Install the suite.", stepsZh: "1. 安装套件。" }), `${lead}\nTo bind it:\n1. Install the suite.\n${URL_}`, "the Chinese steps are never said to a user answered in English");
  assert.equal(zh({ stepsZh: "   " }), zhLead, "blank steps are none");
  assert.match(zh({}, "invalid"), /^你绑定的 APIM Key 无效或已过期，用不了 model-a，这条消息改用 model-b 处理/);
});

test("KB2 the steps are the operator's words, cut to BINDING_STEPS_MAX characters with their line breaks; an item's notice does not carry them", () => {
  assert.equal(BINDING_STEPS_MAX, 600);
  const long = `${"步".repeat(BINDING_STEPS_MAX)}额外`;
  const said = notice(ROUTER, "missing", "model-a", "model-b", "hello", { url: "", steps: `  ${long}\n`, stepsZh: "" });
  assert.ok(said.endsWith(`To bind it:\n${"步".repeat(BINDING_STEPS_MAX)}`), "cut, and trimmed");
  assert.equal(notice(ITEM, "missing", "model-a", "model-b", "build it", { url: URL_, steps: "1. Install.", stepsZh: "" }),
    `#7 was refused on model-a: your key has no APIM key bound. It runs again on model-b. Upload an APIM key, then ask again to use model-a:\n${URL_}`);
  assert.equal(notice(ITEM, "invalid", "model-a", "model-b", "构建它", { url: "", steps: "1. Install.", stepsZh: "" }),
    "#7 用 model-a 时被拒：你绑定的 APIM Key 无效或已过期。已改用 model-b 重新运行。");
});

test("KB3 the router's notice is one per user and kind of refusal, whatever the session or the message; an item's is one per run", () => {
  assert.equal(reminderKey(ROUTER, "missing", "s1", "m1"), reminderKey(ROUTER, "missing", "s2", "m2"));
  assert.notEqual(reminderKey(ROUTER, "missing", "s1", "m1"), reminderKey(ROUTER, "invalid", "s1", "m1"));
  assert.notEqual(reminderKey(ITEM, "missing", "s1", "m1"), reminderKey(ITEM, "missing", "s1", "m2"));
  assert.notEqual(reminderKey(ITEM, "missing", "s1", "m1"), reminderKey(ITEM, "missing", "s2", "m1"));
  assert.notEqual(reminderKey(ITEM, "missing", "s1", "m1"), reminderKey(ROUTER, "missing", "s1", "m1"));
  // A reminder that reached nobody for a day is said again under the next generation's key (`freshReminderKey`); the first is the plain one.
  assert.equal(reminderKey(ROUTER, "missing", "s1", "m1", 0), reminderKey(ROUTER, "missing", "s1", "m1"));
  assert.notEqual(reminderKey(ROUTER, "missing", "s1", "m1", 1), reminderKey(ROUTER, "missing", "s1", "m1", 0));
  assert.notEqual(reminderKey(ROUTER, "missing", "s1", "m1", 1), reminderKey(ROUTER, "missing", "s1", "m1", 2));
  assert.equal(reminderKey(ITEM, "missing", "s1", "m1", 3), reminderKey(ITEM, "missing", "s1", "m1"), "an item's notice has no generations");
});
