// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The task ids a stream for `rootId` belongs to: the root and the tasks of its
 * DAG. A task outside any DAG (a single task, an app run) has no DAG rows, so
 * the root itself must be in the set or none of its events is forwarded.
 */
export function taskStreamIds(rootId: string, items: ReadonlyArray<{ task_id: string }>): Set<string> {
  return new Set([rootId, ...items.map((it) => it.task_id)]);
}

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

/** The largest backlog a stalled reader of a task stream may leave in this process before its stream is cut. */
export const TASK_STREAM_MAX_BACKLOG = 4 * 1024 * 1024;

/** The part of a response the task stream writes to. */
export interface TaskStreamSink {
  write(chunk: string): unknown;
  readonly writableLength: number;
  destroy(): unknown;
}

/**
 * Write one frame; false, with the stream destroyed, once a reader that stopped reading has left more than
 * `maxBacklog` bytes queued in this process. The stream has no cursor: the reader reconnects and starts from a new
 * snapshot.
 */
export function writeTaskStreamFrame(out: TaskStreamSink, frame: string, maxBacklog: number): boolean {
  out.write(frame);
  if (out.writableLength <= maxBacklog) return true;
  out.destroy();
  return false;
}
