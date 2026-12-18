// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A task that asks for an API key to be created is never a work item (`assistant/one-time-key.ts`), over a real Postgres through the
 * router's own tools. Skipped without DATABASE_URL, and a skip is not a pass.
 *
 *   OK1 which words ask for one: a request to create, generate, issue or apply for an API key in English or Chinese, or the tool's name;
 *       and which do not: listing, deleting, reading about, or a key named in passing
 *   OK2 work_create refuses such a task, for every user whatever their routing discipline, and creates nothing; work_send refuses
 *       such an instruction to an item that exists and sends nothing; any other task and instruction goes as before
 */
import assert from "node:assert/strict";
import test, { after, before, beforeEach, describe } from "node:test";

import { postgresSkipReason } from "./support/pg-cluster.js";
import { startWorld, type World } from "./support/assistant-world.js";

const skip = postgresSkipReason();
const { asksForOneTimeKey, ONE_TIME_KEY_REFUSAL } = await import("../src/assistant/one-time-key.js");

test("OK1 which words ask for an API key to be created", () => {
  for (const asks of [
    "Create an API key for my CI", "please generate a new API key", "make me an api-key", "issue an apikey for the bot",
    "I need a new API key", "use apikey_create to get one", "API key create", "帮我创建一个 API key", "生成 API 密钥", "申请一个访问密钥",
    "新建 api key", "Create\nan API key\nfor the job", "Request an API key", "Apply for an API key", "I want to apply for a new API key for CI",
    "please provision an API key", "set up an API key for the bot", "obtain an apikey", "申请 API key", "帮我获取一个访问密钥",
  ]) assert.equal(asksForOneTimeKey(asks), true, asks);
  for (const not of [
    "list my API keys", "delete the old API key", "how do I create a workload", "what does an API key look like", "my API key expired, where is it listed",
    "rotate the keys", "查看我的 API key", "删除这个 API key", "create a secret named api", "add the API key to the config file", "", "make a dataset; the key is in the config file name",
  ]) assert.equal(asksForOneTimeKey(not), false, not);
  // The request may sit among other words, within 40 characters of the key's name; not further away.
  assert.equal(asksForOneTimeKey("Create the workload, then, when it is up, an API key"), true);
  assert.equal(asksForOneTimeKey(`Create a workload.\n${"x".repeat(60)} the API key is mentioned later`), false);
  assert.equal(asksForOneTimeKey(`${"a ".repeat(50_000)}create`), false, "a long text with no key in it costs nothing noticeable");
});

describe("work items for an API key", { skip }, () => {
  let w: World;
  let alice: { userId: string; routerSid: string };

  before(async () => { w = await startWorld(); });
  after(async () => { await w?.stop(); });
  beforeEach(async () => {
    await w.q(`TRUNCATE claw_work_item_events, claw_work_items, claw_assistant_says, claw_pending_messages, claw_tasks, claw_assistants, claw_sessions CASCADE`);
    alice = await w.user("alice");
  });
  const items = async (): Promise<number> => (await w.q("SELECT COUNT(*)::int AS n FROM claw_work_items"))[0].n;
  const code = async (p: Promise<unknown>): Promise<{ code?: string; message?: string }> => {
    try { await p; } catch (err) { return err as { code?: string; message?: string }; }
    return assert.fail("accepted");
  };

  test("OK2 work_create and work_send refuse the task and the instruction, and the others go as before", async () => {
    const turn = await w.routerTurn(alice);
    for (const [title, brief] of [["API key", "Create an API key for me and tell me its value"], ["做个 key", "请帮我生成一个 API 密钥给 CI 用"], ["key", "call apikey_create"]]) {
      const refused = await code(w.mod.tools.workCreate(turn, { title, brief }));
      assert.equal(refused.code, "refused_key_creation");
      assert.equal(refused.message, ONE_TIME_KEY_REFUSAL);
    }
    assert.equal(await items(), 0, "no item was made");
    // The same words as a title alone.
    assert.equal((await code(w.mod.tools.workCreate(turn, { title: "Create an API key", brief: "for CI" }))).code, "refused_key_creation");
    // A task about keys that is not a request for one is an item.
    const ok = await w.mod.tools.workCreate(turn, { title: "List my API keys", brief: "list the user's API keys and their expiry" });
    assert.ok(ok.item_id);
    assert.equal(await items(), 1);
    // An instruction to an item that exists.
    const queued = async (): Promise<number> => (await w.q("SELECT COUNT(*)::int AS n FROM claw_pending_messages WHERE session_id = (SELECT worker_session_id FROM claw_work_items WHERE item_id = $1)", [ok.item_id]))[0].n;
    const before = await queued();
    const sendTurn = await w.routerTurn(alice);
    // A task for a seat is a task too: refused before anything about seats is looked at.
    const { seatWorkCreate } = await import("../src/assistant/seat-dispatch.js");
    const seat = await code(seatWorkCreate(sendTurn, { title: "Request an API key", brief: "for CI", target: "seat:abc" } as never));
    assert.equal(seat.code, "refused_key_creation");
    assert.equal(await items(), 1, "no item was made for a seat either");
    // A scheduled run, which would hold the key in its session.
    const { triggerCreateTool } = await import("../src/assistant/schedules.js");
    const scheduled = await code(triggerCreateTool(sendTurn, { name: "keys", prompt: "Every Monday generate a new API key for CI", schedule: "0 9 * * 1", timezone: "UTC" }));
    assert.equal(scheduled.code, "refused_key_creation");
    // An instruction for an agent on the user's own machine, and the card for it when it is pressed, and an errand for a seat.
    const { devenvSend, executeSend } = await import("../src/assistant/devenv-tools.js");
    const proposed = await code(devenvSend(sendTurn, { text: "Apply for an API key for the bot" } as never));
    assert.equal(proposed.code, "refused_key_creation");
    assert.equal((await w.q("SELECT COUNT(*)::int AS n FROM claw_assistant_confirmations"))[0].n, 0, "no card was put to the user");
    const pressed = await executeSend("alice", {} as never, "Request an API key", "card:test", "en");
    assert.deepEqual([pressed.ok, (pressed as { error?: string }).error, (pressed as { message?: string }).message], [false, "refused_key_creation", ONE_TIME_KEY_REFUSAL]);
    const sent = await code(w.mod.tools.workSend(sendTurn, { item_id: ok.item_id, text: "now also generate a new API key and show it" }));
    assert.equal(sent.code, "refused_key_creation");
    assert.equal(await queued(), before, "nothing was sent");
    // An item made before the guard, asked in the title or in its worker's first words: not carried on with "continue".
    const old = await w.createItem(alice, "Notes", "write the notes");
    await w.q("UPDATE claw_work_items SET title = 'Create an API key' WHERE item_id = $1", [old.itemId]);
    assert.equal((await code(w.mod.tools.workSend(sendTurn, { item_id: old.itemId, text: "continue" }))).code, "refused_key_creation", "by its title");
    const old2 = await w.createItem(alice, "More notes", "write more notes");
    const run = await w.openRun(old2.workerSid);
    await w.q("UPDATE claw_tasks SET prompt = 'Please generate a new API key for the bot' WHERE task_id = $1", [run.taskId]);
    await w.closeRun(run.taskId);
    assert.equal((await code(w.mod.tools.workSend(sendTurn, { item_id: old2.itemId, text: "continue" }))).code, "refused_key_creation", "by its first words");
    assert.equal((await w.mod.tools.workSend(sendTurn, { item_id: ok.item_id, text: "only those that expire this month" })).ok, true);
  });
});
