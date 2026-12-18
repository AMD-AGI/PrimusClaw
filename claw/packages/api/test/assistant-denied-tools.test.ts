// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The tools no assistant session has (`assistant/denied-tools.ts`, `ExecuteRequest.tools_denied`), over a real Postgres through the
 * paths production runs: a router turn's and a worker turn's request finished by `applySessionRoleToTask`, and the router's own tools.
 * Skipped without DATABASE_URL, and a skip is not a pass. Brain's side is `brain/test/tools-denied.test.ts`.
 *
 *   DT1 a router turn and a worker turn are denied the tool that makes an API key, with the text a call is answered with (the
 *       console, never a chat); what the request already denied is kept, and cannot change or empty the assistant's own denial
 *   DT2 a session that is no assistant's is given no denial
 *   DT3 nothing reads the user's words for it: a task that mentions an API key (a bug in code that reads one, a header, a request to
 *       make one) is an ordinary item, and an item whose title or words mention one can be sent more
 */
import assert from "node:assert/strict";
import test, { after, before, beforeEach, describe } from "node:test";

import { postgresSkipReason } from "./support/pg-cluster.js";
import { startWorld, type World } from "./support/assistant-world.js";

const skip = postgresSkipReason();
const { API_KEY_CREATE_REFUSAL, ASSISTANT_DENIED_TOOLS, withAssistantDeniedTools } = await import("../src/assistant/denied-tools.js");

test("DT0 the denial is the tool that makes a key, by its full name, with a text that points to the console", () => {
  assert.deepEqual(Object.keys(ASSISTANT_DENIED_TOOLS), ["mcp__safe__apikey_create"]);
  assert.equal(ASSISTANT_DENIED_TOOLS.mcp__safe__apikey_create, API_KEY_CREATE_REFUSAL);
  assert.match(API_KEY_CREATE_REFUSAL, /create it themselves on the platform's own page for API keys \(the console\), and never to paste a key into a chat/);
  assert.deepEqual(withAssistantDeniedTools(undefined), ASSISTANT_DENIED_TOOLS);
  assert.deepEqual(withAssistantDeniedTools(["mcp__x__y"]), ASSISTANT_DENIED_TOOLS, "a list is not the map");
  assert.deepEqual(withAssistantDeniedTools({ mcp__x__y: "no" }), { ...ASSISTANT_DENIED_TOOLS, mcp__x__y: "no" });
  // What a request already denies is kept, but it cannot change or empty the assistant's own denial of a tool.
  assert.equal(withAssistantDeniedTools({ mcp__safe__apikey_create: "its own text" }).mcp__safe__apikey_create, API_KEY_CREATE_REFUSAL);
  assert.equal(withAssistantDeniedTools({ mcp__safe__apikey_create: "" }).mcp__safe__apikey_create, API_KEY_CREATE_REFUSAL);
});

describe("assistant: tools no assistant session has", { skip }, () => {
  let w: World;
  let alice: { userId: string; routerSid: string };

  before(async () => { w = await startWorld(); });
  after(async () => { await w?.stop(); });
  beforeEach(async () => {
    await w.q(`TRUNCATE claw_work_item_events, claw_work_items, claw_assistant_says, claw_pending_messages, claw_tasks, claw_assistants, claw_sessions CASCADE`);
    alice = await w.user("alice");
  });

  test("DT1 the router's request and a worker's carry the denial", async () => {
    const turn = await w.routerTurn(alice);
    const router: Record<string, any> = { task_id: turn.task_id, message_id: turn.mid, prompt: "给我创建一个 API key" };
    await w.mod.role.applySessionRoleToTask(router, alice.routerSid);
    assert.deepEqual(router.tools_denied, ASSISTANT_DENIED_TOOLS);
    await w.closeRun(turn.task_id);

    const item = await w.createItem(alice, "Notes", "write the notes");
    const run = await w.openRun(item.workerSid);
    const worker: Record<string, any> = { task_id: run.taskId, message_id: run.messageId, prompt: "write the notes" };
    await w.mod.role.applySessionRoleToTask(worker, item.workerSid);
    assert.deepEqual(worker.tools_denied, ASSISTANT_DENIED_TOOLS, "the worker is denied it too: it is the worker that would make the key");
    await w.closeRun(run.taskId);

    // What the request already denied is kept; for the assistant's own tool its text stays, whatever the request gave.
    const run2 = await w.openRun(item.workerSid);
    const other: Record<string, any> = {
      task_id: run2.taskId, message_id: run2.messageId, prompt: "x", tools_denied: { mcp__other__thing: "no", mcp__safe__apikey_create: "its own text" },
    };
    await w.mod.role.applySessionRoleToTask(other, item.workerSid);
    assert.deepEqual(other.tools_denied, { mcp__other__thing: "no", mcp__safe__apikey_create: API_KEY_CREATE_REFUSAL });
  });

  test("DT2 a session that is no assistant's is given no denial", async () => {
    const task: Record<string, any> = { task_id: "t-1", message_id: "m-1", prompt: "make an API key" };
    await w.mod.role.applySessionRoleToTask(task, "an-ordinary-session");
    assert.equal(task.tools_denied, undefined);
  });

  test("DT3 nothing reads the user's words: tasks that mention an API key are ordinary, and so is one that is carried on", async () => {
    const turn = await w.routerTurn(alice);
    const made: Array<{ item_id: string }> = [];
    for (const [title, brief] of [
      ["Fix the 401", "Fix the bug: requests fail with 401 when the API key header is missing"],
      ["修复密钥读取", "修复 API 密钥 读取逻辑，获取 环境变量失败时报错"],
      ["Rename a function", "Rename create_api_key_header to build_api_key_header, and request a review of the change"],
      ["Make a key", "Create an API key for the bot"],
      ["申请", "帮我申请一个 api key"],
    ]) made.push(await w.mod.tools.workCreate(turn, { title, brief }) as { item_id: string });
    assert.equal(made.length, 5, "every one is an item: no tool of the router reads its words");
    const items = (await w.q("SELECT COUNT(*)::int AS n FROM claw_work_items"))[0].n;
    assert.equal(items, 5);
    // Carried on with more words, whatever the item's title says.
    const sendTurn = await w.routerTurn(alice);
    assert.equal((await w.mod.tools.workSend(sendTurn, { item_id: made[3].item_id, text: "continue, and request a review" })).ok, true);
    assert.equal((await w.mod.tools.workSend(sendTurn, { item_id: made[0].item_id, text: "get the logs of the failed request" })).ok, true);
  });
});
