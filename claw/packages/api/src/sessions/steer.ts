// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A message that the running turn reads (`messageType: "steer"`).
 *
 * It waits in `claw_pending_messages` like every message to a running session. A turn that a steer message started asks for the waiting
 * ones between two of its steps, and its completion names those it has read, which then leave the queue. What a turn has not named stays
 * queued and becomes the next turn, whatever became of the turn: nothing is claimed while it runs, so nothing has to be given back.
 */
import { STEERED_FIELD, type SteerMessage } from "@claw/protocol";
import { promptImagesOf, workerFilesNote } from "../assistant/files.js";
import { parseChannelContext } from "../assistant/inbound.js";
import { isReadOnlyCredential } from "../auth/read-only-credential.js";
import { db } from "../infra/db.js";

/** Whose messages a turn reads: those that run on the same kind of credential as the turn itself. */
export type SteerableBy = "person" | "read_only";

/** What the `steerable` field of a turn says, for the credential it runs on. */
export const steerableBy = (platformKey: unknown): SteerableBy => (isReadOnlyCredential(platformKey) ? "read_only" : "person");

/** The messages that wait for the running turn of this run, oldest first: of its session, its user and its kind of credential. */
export async function steerMessagesFor(taskId: string): Promise<SteerMessage[]> {
  const rows = (await db.query(
    `SELECT p.id, p.content, p.files
       FROM claw_tasks t JOIN claw_pending_messages p ON p.session_id = t.session_id AND p.user_id = t.metadata->>'user_id'
      WHERE t.task_id = $1 AND t.status NOT IN ('completed', 'failed', 'cancelled') AND p.steer
        AND t.input->>'steerable' = CASE WHEN p.read_only THEN 'read_only' ELSE 'person' END
      ORDER BY p.created_at, p.id`,
    [taskId],
  )).rows as Array<{ id: number; content: string; files: unknown }>;
  const messages: SteerMessage[] = [];
  for (const row of rows) {
    const files = parseChannelContext({ files: row.files }).files;
    // Images are shown to a model only at the start of a turn. The messages behind one wait with it, so that their order holds.
    if (promptImagesOf(files).length) break;
    messages.push({ id: Number(row.id), content: row.content + workerFilesNote(files) });
  }
  return messages;
}

/** The messages a completion says its turn has read. */
export function steeredOf(event: Record<string, unknown>): SteerMessage[] {
  const named = event[STEERED_FIELD];
  return (Array.isArray(named) ? named : []).filter((m): m is SteerMessage => Number.isSafeInteger(m?.id) && typeof m?.content === "string");
}

/** Take the messages that a turn has read off the queue of its session. */
export async function dropSteered(sessionId: string, messages: SteerMessage[]): Promise<void> {
  if (!messages.length) return;
  await db.query(
    "DELETE FROM claw_pending_messages WHERE session_id = $1 AND steer AND id = ANY($2::int[])", [sessionId, messages.map((m) => m.id)],
  );
}

/** Take the messages that a user has waiting on a session off its queue, for a stop that asks for it. */
export async function dropQueued(sessionId: string, userId: string): Promise<number> {
  return (await db.query("DELETE FROM claw_pending_messages WHERE session_id = $1 AND user_id = $2", [sessionId, userId])).rowCount ?? 0;
}
