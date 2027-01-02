// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import { redactStoredText } from "@claw/utils";
import { db } from "../infra/db.js";
import { steeredOf } from "../sessions/steer.js";
import { estimateTokens } from "../shared/tokens.js";

async function readTurnTools(sessionId: string, messageId: string | null) {
  let rows: Array<{ data: Record<string, unknown> }>;
  if (messageId) {
    rows = (await db.query(
      `SELECT data FROM claw_session_events
        WHERE session_id = $1 AND deleted_at IS NULL AND data->>'message_id' = $2
        ORDER BY id`,
      [sessionId, messageId],
    )).rows;
  } else {
    const lastCompleteId = (await db.query(
      "SELECT id FROM claw_session_events WHERE session_id = $1 AND deleted_at IS NULL AND event = 'exec_complete' ORDER BY id DESC LIMIT 1 OFFSET 1",
      [sessionId],
    )).rows[0]?.id || 0;
    rows = (await db.query(
      "SELECT data FROM claw_session_events WHERE session_id = $1 AND deleted_at IS NULL AND id > $2 ORDER BY id",
      [sessionId, lastCompleteId],
    )).rows;
  }
  const events = rows.map((row) => row.data);
  const toolCalls = events.filter((event) => event.type === "toolUsed" && event.status === "start");
  // A call that failed or was refused ("error") answered the model too: its text is the tool_result the turn is rebuilt with.
  const toolResults = events
    .filter((event) => event.type === "toolUsed" && (event.status === "success" || event.status === "error"))
    .map(({ full_output: _fullOutput, ...event }) => event);
  return { toolCalls, toolResults };
}

/** Persist a completion, allowing a real answer to replace only a sweeper placeholder. */
/**
 * Turn indices are allocated by reading MAX and inserting one past it, so two
 * holders that both read the same MAX both write the same indices -- and that
 * cannot be repaired afterwards, because nothing renumbers `turn_index`. The
 * caller holds an advisory lock on a SEPARATE connection, so `stillHeld` is
 * asked here, immediately in front of the read, rather than only before the
 * call: everything between the two -- another statement's round trip, a pool
 * wait -- is time the lock can be released in. It narrows the window to the
 * read itself; closing it entirely means allocating on the lock's own
 * connection, so that a released lock fails the statement instead of running it.
 */
/** The hold was gone before the turns were allocated; the caller must not go on. */
export class CompletionLockLost extends Error {
  constructor() {
    super("completion lock was released before the turns were allocated");
    this.name = "CompletionLockLost";
  }
}

export async function isSandboxOnlyRun(sessionId: string, messageId: string): Promise<boolean> {
  const r = await db.query(
    `SELECT 1 FROM claw_tasks
      WHERE session_id = $1 AND metadata->>'message_id' = $2
        AND input->>'sandbox_only' = 'true'
      LIMIT 1`,
    [sessionId, messageId],
  );
  return (r.rows?.length ?? 0) > 0;
}

/**
 * What the user said in this turn. Brain echoes the prompt of the request it ran in the completion event, and that
 * request can be longer than the message: the assistant adds its reply-language line to the request after the run
 * row is opened (`assistant/role-profile.ts`). Taken from the event, that line would be stored as part of the user's
 * turn and handed back to the model as history. The run row holds the message as the user sent it, which is also
 * what the doorbell claim builds its history from; the event's copy is for a run with no row.
 */
async function userWords(sessionId: string, messageId: string | null, eventPrompt: string): Promise<string> {
  if (!messageId) return eventPrompt;
  const row = (await db.query(
    `SELECT prompt FROM claw_tasks
      WHERE session_id = $1 AND metadata->>'message_id' = $2 AND prompt IS NOT NULL
      LIMIT 1`,
    [sessionId, messageId],
  )).rows[0] as { prompt: string } | undefined;
  return row?.prompt ? row.prompt : eventPrompt;
}

export async function recordCompletionTurns(
  sessionId: string,
  event: Record<string, unknown>,
  messageId: string | null,
  stillHeld?: () => boolean,
): Promise<void> {
  const { final_text, failed, prompt, interrupted, failure_reason } = event as any;
  if (!final_text && !interrupted && !failed) return;
  // A sandbox-only run (see `DispatchInput.sandboxOnly`) is not a conversation
  // turn on any outcome: a failure or a Stop would otherwise write a user turn
  // carrying the synthetic prompt and an assistant turn "[Task failed: ...]",
  // and the next real message would hand both to the model as history. Read
  // from the run row, not from the event, so the placeholder a sweeper writes
  // for a reaped run is covered as well. A row that cannot be read is not a
  // sandbox-only run: the read throws, and the redelivery redoes it.
  if (messageId && await isSandboxOnlyRun(sessionId, messageId)) return;
  // Thrown, not returned. A plain return is indistinguishable from "saved",
  // and the caller goes on to dispatch the next queued message with a history
  // this turn is missing from -- a payload no later write can correct, because
  // the task has already been published. The throw is what the lock-loss
  // contract already expects: the body does not finish, `processed_at` stays
  // NULL, and the redelivery redoes the whole completion under a lock that is
  // really held.
  if (stillHeld && !stillHeld()) throw new CompletionLockLost();

  const lastIdx = (await db.query(
    "SELECT COALESCE(MAX(turn_index), 0) as max FROM claw_conversation_turns WHERE session_id = $1 AND deleted_at IS NULL",
    [sessionId],
  )).rows[0].max;
  // What is stored is masked (`redactStoredText`): these rows are the history later turns are handed, never this turn's prompt. The
  // tool calls and results are read from the session's stored events, which the consumer masked as it wrote them.
  if (prompt) {
    // With what the user sent while the turn ran, which the answer covers as well.
    const steered = steeredOf(event);
    const words = [await userWords(sessionId, messageId, prompt), ...steered.map((m) => m.content)];
    const said = redactStoredText(words.join("\n\n")).text;
    await db.query(
      "INSERT INTO claw_conversation_turns (session_id, turn_index, role, content, token_count, message_id) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING",
      [sessionId, lastIdx + 1, "user", said, estimateTokens(said), messageId],
    );
    // The sweeper's placeholder for a turn whose worker was thought lost has the prompt alone. The longer text is the whole one: a
    // completion that is handled again has only the start of a long message.
    if (steered.length && messageId) {
      await db.query(
        `WITH repaired AS (
           UPDATE claw_conversation_turns SET content = $3, token_count = $4
            WHERE session_id = $1 AND message_id = $2 AND role = 'user' AND deleted_at IS NULL AND length(content) < length($3)
           RETURNING turn_index
         )
         DELETE FROM claw_session_summaries s USING repaired r WHERE s.session_id = $1 AND s.summarized_up_to > r.turn_index`,
        [sessionId, messageId, said, estimateTokens(said)],
      );
    }
  }

  const { toolCalls, toolResults } = await readTurnTools(sessionId, messageId);
  const assistantContent = redactStoredText(final_text
    || (interrupted ? "[Interrupted by user]" : "")
    || (failed ? `[Task failed: ${failure_reason || "unknown"}]` : "")).text;
  // Called under withCompletionLock; summary publication takes the same lock.
  await db.query(
    `WITH written AS (
       INSERT INTO claw_conversation_turns (
         session_id, turn_index, role, content, tool_calls, tool_results,
         token_count, message_id, is_placeholder
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (session_id, message_id, role)
         WHERE message_id IS NOT NULL AND deleted_at IS NULL
       DO UPDATE SET content = EXCLUDED.content,
                     tool_calls = EXCLUDED.tool_calls,
                     tool_results = EXCLUDED.tool_results,
                     token_count = EXCLUDED.token_count,
                     is_placeholder = FALSE
         WHERE claw_conversation_turns.is_placeholder AND NOT EXCLUDED.is_placeholder
       RETURNING turn_index
     ), invalidated AS (
       DELETE FROM claw_session_summaries s USING written w
        WHERE s.session_id = $1 AND s.summarized_up_to > w.turn_index
     )
     SELECT turn_index FROM written`,
    [sessionId, lastIdx + 2, "assistant", assistantContent, JSON.stringify(toolCalls),
      JSON.stringify(toolResults), estimateTokens(assistantContent), messageId,
      event.completion_source === "sweeper"],
  );
}
