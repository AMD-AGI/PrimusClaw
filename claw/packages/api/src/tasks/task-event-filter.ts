// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Which events of a session's stream `GET /v1/tasks/:taskId/events` forwards for
 * one task tree: an event that names a task, a message or a DAG root of the tree,
 * and nothing that names another tree or none at all.
 */
export function taskStreamForwards(evt: Record<string, unknown>, rootId: string, taskIds: ReadonlySet<string>): boolean {
  const evtTaskId = typeof evt.task_id === "string" ? evt.task_id : undefined;
  const evtMessageId = typeof evt.message_id === "string" ? evt.message_id : undefined;
  const evtRootId = typeof evt.dag_root_task_id === "string" ? evt.dag_root_task_id : undefined;
  if (
    (evtRootId && evtRootId !== rootId) ||
    (evtTaskId && !taskIds.has(evtTaskId)) ||
    (evtMessageId && !taskIds.has(evtMessageId))
  ) {
    return false;
  }
  return Boolean(evtRootId || evtTaskId || evtMessageId);
}
