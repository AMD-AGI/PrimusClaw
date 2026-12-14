// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import { test, after, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createSingleTask, isCreateRefusal } from "../src/tasks/dag-expander.js";
import { getTask, listTasksByDag } from "../src/tasks/db.js";
import { TASK_STREAM_MAX_BACKLOG, taskStreamForwards, taskStreamIds, writeTaskStreamFrame } from "../src/tasks/task-event-filter.js";
import { startHarness, type Harness } from "./scenario-harness.js";

let harness: Harness;
before(async () => { harness = await startHarness(); });
beforeEach(async () => { await harness.reset(); });
after(async () => { await harness.close(); });

const appEvent = (appTaskId: string, extra: Record<string, unknown>) => ({
  type: "appEvent", app_task_id: appTaskId, epoch: 0, event: { specversion: "1.0", id: "1", source: "s", type: "t" }, ...extra,
});

/** The ids the route computes for a task, from the same reads it makes. */
async function streamIdsFor(taskId: string): Promise<{ rootId: string; ids: Set<string> }> {
  const row = await getTask(taskId);
  assert.ok(row, "the task row exists");
  const rootId = row.dag_root_task_id ?? row.task_id;
  return { rootId, ids: taskStreamIds(rootId, await listTasksByDag(rootId)) };
}

test("an app run's events reach its own task stream", async () => {
  const created = await createSingleTask({ session_id: "s-stream", mode: "app", input: {} });
  assert.ok(!isCreateRefusal(created), "the app task is created");
  const taskId = (created as { task_id: string }).task_id;
  const { rootId, ids } = await streamIdsFor(taskId);
  assert.equal(taskStreamForwards(appEvent(taskId, { task_id: taskId }), rootId, ids), true);
  assert.equal(
    taskStreamForwards(appEvent(taskId, {}), rootId, ids), false,
    "an event from a Brain that does not send task_id names no task and is not forwarded",
  );
  assert.equal(taskStreamForwards(appEvent("tsk_other", { task_id: "tsk_other" }), rootId, ids), false);
});

test("every task outside a DAG, not only an app run, gets its own events on its stream", async () => {
  const created = await createSingleTask({ session_id: "s-stream", input: {} });
  assert.ok(!isCreateRefusal(created), "the task is created");
  const taskId = (created as { task_id: string }).task_id;
  const { rootId, ids } = await streamIdsFor(taskId);
  assert.equal(taskStreamForwards({ type: "exec_complete", task_id: taskId }, rootId, ids), true);
  assert.equal(taskStreamForwards({ type: "exec_complete", task_id: "tsk_other" }, rootId, ids), false);
});

test("a frame is written while the reader keeps up; past the backlog the stream is destroyed", () => {
  const sink = { written: [] as string[], writableLength: 0, destroyed: false, write(c: string) { this.written.push(c); this.writableLength += c.length; }, destroy() { this.destroyed = true; } };
  assert.equal(writeTaskStreamFrame(sink, "a".repeat(10), 16), true);
  assert.equal(sink.destroyed, false);
  assert.equal(writeTaskStreamFrame(sink, "b".repeat(10), 16), false);
  assert.equal(sink.destroyed, true);
  assert.equal(TASK_STREAM_MAX_BACKLOG, 4 * 1024 * 1024);
});

test("task, message and root ids of a DAG are forwarded; another root is not", () => {
  const ids = taskStreamIds("root", [{ task_id: "root" }, { task_id: "child" }]);
  assert.equal(taskStreamForwards({ type: "x", task_id: "child" }, "root", ids), true);
  assert.equal(taskStreamForwards({ type: "x", message_id: "child" }, "root", ids), true);
  assert.equal(taskStreamForwards({ type: "x", dag_root_task_id: "root" }, "root", ids), true);
  assert.equal(taskStreamForwards({ type: "x", dag_root_task_id: "other", task_id: "child" }, "root", ids), false);
  assert.equal(taskStreamForwards({ type: "x", task_id: "unrelated" }, "root", ids), false);
});
