// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * What a read-only service (auth/read-only-service.ts) may ask of A2A.
 *
 * It starts tasks in the contexts it created, reads tasks and cancels those of its own contexts. It answers no task and registers no
 * webhook. Its messages carry the servers and tools that a message to one of its sessions does.
 */
import type { UserInfo } from "../auth/models.js";
import { READ_ONLY_SERVICE_KEY, readOnlyServiceOfSession, readOnlyToolsProblem } from "../auth/read-only-service.js";
import { keylessTurnRefusal } from "../auth/session-credentials.js";
import { db } from "../infra/db.js";
import { loadRunForCaller } from "./a2a-store.js";
import { A2A_METHODS } from "./a2a-types.js";

const SENDS: ReadonlySet<string> = new Set([A2A_METHODS.SendMessage, A2A_METHODS.SendStreamingMessage]);
const READS: ReadonlySet<string> = new Set([A2A_METHODS.GetTask, A2A_METHODS.ListTasks, A2A_METHODS.SubscribeToTask]);
const METADATA_FIELDS: ReadonlySet<string> = new Set(["mcp_servers", "tools_allowlist"]);

/** `forbidden` is a request the service may never make; any other is one whose params are wrong. */
export interface ReadOnlyA2aRefusal { forbidden: boolean; reason: string; message: string }

/** The refusal of a context that the service did not create. */
export const FOREIGN_CONTEXT = {
  reason: "read_only_session_required", message: "message.contextId names a context that this read-only service did not create",
} as const;

const forbid = (reason: string, message: string): ReadOnlyA2aRefusal => ({ forbidden: true, reason, message });

/** Whether the caller has the context, and `service` did not create it. A send asks again when it takes the context (routes/a2a.ts). */
async function isForeignContext(service: string, callerId: string, contextId: string): Promise<boolean> {
  const row = (await db.query(
    `SELECT config->>$3 AS service FROM claw_sessions
      WHERE a2a_caller_id = $1 AND context_id = $2 AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1`,
    [callerId, contextId, READ_ONLY_SERVICE_KEY],
  )).rows[0] as { service: string | null } | undefined;
  return row !== undefined && row.service !== service;
}

/** Why a request of the read-only service `service` is refused, or null when it may go on. */
export async function readOnlyA2aRefusal(
  service: string, user: UserInfo | null, method: string, params: Record<string, unknown>, callerId: string,
): Promise<ReadOnlyA2aRefusal | null> {
  if (READS.has(method)) return null;
  if (method === A2A_METHODS.CancelTask) {
    const run = typeof params.id === "string" ? await loadRunForCaller(params.id, callerId) : null;
    // A task that is not the caller's is answered as not found by the method itself.
    return !run || await readOnlyServiceOfSession(run.sessionId) === service
      ? null : forbid("read_only_session_required", "a read-only service cancels only the tasks of the contexts it created");
  }
  if (!SENDS.has(method)) return forbid("read_only_service", `${method} is not available to a read-only service`);

  const { message, configuration, metadata } = params as {
    message?: { taskId?: unknown; contextId?: unknown }; configuration?: { taskPushNotificationConfig?: unknown }; metadata?: Record<string, unknown> | null;
  };
  if (message?.taskId) return forbid("read_only_service", "a read-only service does not answer a task: message.taskId is not available to it");
  if (configuration?.taskPushNotificationConfig !== undefined) {
    return forbid("read_only_service", "push notifications are not available to a read-only service");
  }
  const field = Object.keys(metadata ?? {}).find((k) => !METADATA_FIELDS.has(k));
  if (field !== undefined) {
    return { forbidden: false, reason: "read_only_field_not_available", message: `metadata.${field} is not available to a read-only service` };
  }
  const tools = readOnlyToolsProblem(metadata ?? {});
  if (tools) return { forbidden: false, reason: tools.error, message: tools.message };
  const keyless = keylessTurnRefusal(user);
  if (keyless) return forbid(keyless.error, keyless.message);
  return typeof message?.contextId === "string" && await isForeignContext(service, callerId, message.contextId)
    ? forbid(FOREIGN_CONTEXT.reason, FOREIGN_CONTEXT.message) : null;
}
