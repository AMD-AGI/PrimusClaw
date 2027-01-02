// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A message that the running turn reads (`messageType: "steer"`).
 *
 * It waits in `claw_pending_messages` like every message to a running session. A turn that a steer message started asks for the waiting
 * ones between two of its steps, and its completion names those the model was shown, which then leave the queue. What a turn has not named
 * stays queued and becomes the next turn, whatever became of the turn: nothing is claimed while it runs, so nothing has to be given back.
 */
import { STEERED_FIELD, type SteerMessage } from "@claw/protocol";
import { parseChannelContext } from "../assistant/inbound.js";
import { isReadOnlyCredential } from "../auth/read-only-credential.js";
import { db, type StatementRunner } from "../infra/db.js";

/** Whose messages a turn reads: those that run on the same kind of credential as the turn itself. */
export type SteerableBy = "person" | "read_only";

/** What the `steerable` field of a turn says, for the credential it runs on. */
export const steerableBy = (platformKey: unknown): SteerableBy => (isReadOnlyCredential(platformKey) ? "read_only" : "person");

/**
 * The messages that wait for the running turn of this run, oldest first: of its session, its user and its kind of credential. Without the
 * one that started the run, whose row stays until the dispatch has seen it on the stream.
 */
export async function steerMessagesFor(taskId: string): Promise<SteerMessage[]> {
  const rows = (await db.query(
    `SELECT p.id, p.content, p.files,
            p.steer AND t.input->>'steerable' = CASE WHEN p.read_only THEN 'read_only' ELSE 'person' END AS for_turn
       FROM claw_tasks t JOIN claw_pending_messages p ON p.session_id = t.session_id AND p.user_id = t.metadata->>'user_id'
      WHERE t.task_id = $1 AND t.status NOT IN ('completed', 'failed', 'cancelled') AND p.dispatch_task_id IS DISTINCT FROM t.task_id
      ORDER BY p.created_at, p.id`,
    [taskId],
  )).rows as Array<{ id: number; content: string; files: unknown; for_turn: boolean | null }>;
  const messages: SteerMessage[] = [];
  for (const row of rows) {
    // A turn is shown images, and given the other files in its sandbox, only when it starts. What is behind such a message waits with it,
    // so that the order holds.
    if (parseChannelContext({ files: row.files }).files.length) break;
    if (row.for_turn) messages.push({ id: Number(row.id), content: row.content });
  }
  return messages;
}

/** The messages a completion says its turn has read. */
export function steeredOf(event: Record<string, unknown>): SteerMessage[] {
  const named = event[STEERED_FIELD];
  return (Array.isArray(named) ? named : []).filter((m): m is SteerMessage => Number.isSafeInteger(m?.id) && typeof m?.content === "string");
}

/**
 * Take the messages that a turn has read off the queue of its session. Returns the completion with their whole text: it carries the start
 * of a long one, which is all that is left of a message that was taken off before.
 */
export async function settleSteered(sessionId: string, event: Record<string, unknown>): Promise<Record<string, unknown>> {
  const read = steeredOf(event);
  if (!read.length) return event;
  const rows = (await db.query(
    "DELETE FROM claw_pending_messages WHERE session_id = $1 AND steer AND id = ANY($2::int[]) RETURNING id, content",
    [sessionId, read.map((m) => m.id)],
  )).rows as Array<{ id: number; content: string }>;
  const whole = new Map(rows.map((row) => [Number(row.id), row.content]));
  return { ...event, [STEERED_FIELD]: read.map((m) => ({ id: m.id, content: whole.get(m.id) ?? m.content })) };
}

/**
 * Take the steer messages that a user has waiting on a session off its queue, for a stop that asks for it. Only those: a message of
 * another type waits for its own turn by what its sender chose, and the server queues messages in the user's name as well.
 */
export async function dropQueued(sessionId: string, userId: string): Promise<number> {
  return (await db.query(
    "DELETE FROM claw_pending_messages WHERE session_id = $1 AND user_id = $2 AND steer", [sessionId, userId],
  )).rowCount ?? 0;
}

/**
 * Whether a message that a drain is about to start a run for is still queued. Asked in the transaction that opens the run, and holds the
 * row until it commits: a message dropped before that starts no run, and one dropped after it has a run that the stop finds.
 */
export async function holdQueued(tx: StatementRunner, pendingId: unknown): Promise<boolean> {
  return (await tx.query("SELECT 1 FROM claw_pending_messages WHERE id = $1 FOR UPDATE", [pendingId])).rows.length > 0;
}
