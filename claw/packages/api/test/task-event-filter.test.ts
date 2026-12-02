// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import { test } from "node:test";
import assert from "node:assert/strict";
import { taskStreamForwards } from "../src/tasks/task-event-filter.js";

const APP_TASK = "tsk_app_1";
const tree = new Set([APP_TASK]);
const appEvent = (extra: Record<string, unknown>) => ({
  type: "appEvent", app_task_id: APP_TASK, epoch: 0, event: { specversion: "1.0", id: "1", source: "s", type: "t" }, ...extra,
});

test("an app event that carries its run's task_id reaches that task's stream", () => {
  assert.equal(taskStreamForwards(appEvent({ task_id: APP_TASK }), APP_TASK, tree), true);
});

test("an app event of another run is not forwarded", () => {
  assert.equal(taskStreamForwards(appEvent({ app_task_id: "tsk_other", task_id: "tsk_other" }), APP_TASK, tree), false);
});

test("an event that names no task, message or root is not forwarded", () => {
  assert.equal(taskStreamForwards(appEvent({}), APP_TASK, tree), false);
});

test("task, message and root ids of the tree are forwarded; another root is not", () => {
  const dag = new Set(["root", "child"]);
  assert.equal(taskStreamForwards({ type: "x", task_id: "child" }, "root", dag), true);
  assert.equal(taskStreamForwards({ type: "x", message_id: "child" }, "root", dag), true);
  assert.equal(taskStreamForwards({ type: "x", dag_root_task_id: "root" }, "root", dag), true);
  assert.equal(taskStreamForwards({ type: "x", dag_root_task_id: "other", task_id: "child" }, "root", dag), false);
});
