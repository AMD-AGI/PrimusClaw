// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Replaying a turn that had to wait.
 *
 * The immediate dispatch path has had tests since it got a row (see
 * chat-run-rows.test.ts); the replay path had none, because it lived inside an
 * event handler that wants a NATS connection, a marketplace, an LLM and a
 * skill store before it reaches the interesting part. What went untested was
 * not the payload -- it is the same payload -- but the ordering: which of the
 * row, the binding, the publish and the queue delete happens when, and what is
 * left behind when the step after the next one throws.
 *
 * Coverage:
 *   P1 the row exists before the message does
 *   P2 the lease and row identity travel with the turn
 *   P3 the turn names the files it writes, and says it was required to
 *   P3b a replayed turn is published under the same id, so the stream sees one
 *   P3c two sessions sharing a message id are two turns, not one
 *   P4 an unbindable turn is refused before anything is opened for it
 *   P5 a refusal that does not clear is abandoned, visibly, and stops retrying
 *   P5b a queue row that has already gone is not replayed and not retried
 *   P5c the abandoned turn is one the user can see end, and the queue moves on
 *   P5d one attempt below the bound is still a retry
 *   P5e a counter that cannot be read retries rather than abandons
 *   P5f a refusal with no run row keeps the message queued
 *   P5g a counter that never answers still stops eventually
 *   P5h a refusal whose run row never opens stops at the second ceiling
 *   P6 the queue row survives a failed publish
 *   P6b a publish that only timed out keeps its row, because it may have landed
 *   P7 a published turn clears the queue row, then marks the session running
 *   P8 a row that could not be opened does not publish
 *   P9 a turn that cannot be serialised is a publish that certainly failed
 *   P10 a doorbell replay publishes a wakeup, not the execute request
 *   P11 a queued doorbell replay does not publish, and still clears the pending row
 *   P12 a hard admission refusal abandons the pending row
 *   P13 a refused turn names the row it terminalized
 */
import test, { afterEach } from "node:test";
import assert from "node:assert/strict";

import { db } from "../src/infra/db.js";
import { registry } from "../src/infra/metrics.js";
import {
  dispatchPendingMessage,
  pendingDispatchPorts,
} from "../src/tasks/pending-dispatch.js";
import { doorbellDedupId, RUN_DOORBELL_KIND } from "@claw/protocol";
import { openDoorbellBarrier } from "./doorbell-barrier-stub.js";

import { randomBytes } from "node:crypto";
import { initUserEnvCrypto } from "../src/crypto/user-env.js";

const originalQuery = db.query;
// Doorbell closed unless a test opens it. These cases are about fat dispatch,
// and they used to reach it by inheriting a default that was off -- so the day
// dispatch shipped on, every one of them silently changed which branch it
// exercised. Saying it here keeps each test's subject its own to declare; the
// doorbell cases below still override this port explicitly.
const originalPorts = { ...pendingDispatchPorts, doorbellDispatch: () => null };
Object.assign(pendingDispatchPorts, originalPorts);

afterEach(() => {
  db.query = originalQuery;
  Object.assign(pendingDispatchPorts, originalPorts);
});

async function dispatchedMessages(outcome: "ok" | "error"): Promise<number> {
  const text = await registry.metrics();
  const line = text.split("\n").find((sample) =>
    sample.startsWith("claw_api_message_dispatched_total{")
    && sample.includes(`outcome="${outcome}"`));
  return line ? Number(line.slice(line.lastIndexOf(" ") + 1)) : 0;
}

interface Recorder {
  calls: string[];
  sql: Array<{ text: string; params: unknown[] }>;
  published: Array<{ subject: string; task: Record<string, unknown>; msgId: string }>;
  failed: Array<{ runId: string | null; reason: string; failureReason?: string }>;
  opened: Array<Record<string, unknown>>;
  events: Array<Record<string, unknown>>;
}

/**
 * Wire up every collaborator to record instead of act.
 *
 * `calls` is a single ordered list across all of them, because the ordering
 * between the row, the publish and the delete is the whole subject here and
 * per-collaborator counters cannot express it.
 */
function harness(opts: {
  run?: { taskId: string; workspaceId?: string; lease: { url: string; token: string } } | null;
  publishThrows?: Error;
  /** What the workspace lookup answers; absent means it could not be bound. */
  bound?: string;
  /** What the attempt counter on the queue row has reached, once counted. */
  bindAttempts?: number;
  /** What the counting statement itself does, when it does not answer. */
  countThrows?: Error;
  /** What the queue row's delete does, when the database refuses it. */
  deleteThrows?: Error;
  /** Whether this message already has a completion event at all, processed or not. */
  completionPublished?: boolean;
  /** What publishing the refusal's events does, when the stream is gone. */
  publishEventThrows?: Error;
} = {}): Recorder {
  const rec: Recorder = {
    calls: [], sql: [], published: [], failed: [], opened: [], events: [],
  };
  const run = opts.run === undefined
    ? { taskId: "ktsk_1", workspaceId: "kws_1", lease: { url: "http://api/lease", token: "t0ken" } }
    : opts.run;

  pendingDispatchPorts.holdQueued = async () => true;
  pendingDispatchPorts.openChatRun = (async (args: Record<string, unknown>) => {
    rec.calls.push("open");
    rec.opened.push(args);
    return run;
  }) as unknown as typeof pendingDispatchPorts.openChatRun;

  pendingDispatchPorts.publishSessionEvent = (async (
    _sessionId: string, event: Record<string, unknown>,
  ) => {
    rec.calls.push("event");
    rec.events.push(event);
    if (opts.publishEventThrows) throw opts.publishEventThrows;
  }) as unknown as typeof pendingDispatchPorts.publishSessionEvent;

  pendingDispatchPorts.bindWorkspace = (async () => {
    rec.calls.push("lookup");
    return "bound" in opts ? opts.bound : "kws_1";
  }) as typeof pendingDispatchPorts.bindWorkspace;

  pendingDispatchPorts.requireWorkspaceBinding = ((workspaceId?: string) => {
    rec.calls.push("bind");
    if (!workspaceId) throw new Error("workspace_binding_required");
    return workspaceId;
  }) as typeof pendingDispatchPorts.requireWorkspaceBinding;

  pendingDispatchPorts.publish = (async (subject: string, payload: string, msgId: string) => {
    rec.calls.push("publish");
    if (opts.publishThrows) throw opts.publishThrows;
    rec.published.push({ subject, task: JSON.parse(payload), msgId });
    // A stream sequence, because the row records which message carries it and
    // a stub answering nothing would hide that write.
    return rec.published.length;
  }) as typeof pendingDispatchPorts.publish;

  pendingDispatchPorts.failChatRunDispatch = (async (
    runId: string | null, reason: string, failureReason?: string,
  ) => {
    rec.calls.push("fail");
    rec.failed.push({ runId, reason, ...(failureReason ? { failureReason } : {}) });
  }) as typeof pendingDispatchPorts.failChatRunDispatch;

  db.query = (async (text: string, params: unknown[] = []) => {
    if (/bind_attempts = bind_attempts \+ 1/.test(text)) {
      rec.calls.push("count-attempt");
      rec.sql.push({ text, params });
      if (opts.countThrows) throw opts.countThrows;
      return opts.bindAttempts === undefined
        ? { rows: [], rowCount: 0 }
        : { rows: [{ bind_attempts: opts.bindAttempts }], rowCount: 1 };
    }
    if (/SET dispatch_task_id = COALESCE/.test(text)) {
      // A queue row that is present and carries no identity yet. No row back
      // means another drain has taken the message, which is a different case.
      rec.calls.push("reserve-handoff");
      rec.sql.push({ text, params });
      return { rows: [{ dispatch_task_id: params[1] }], rowCount: 1 };
    }
    // Matched on the reach expression rather than on the leading column list,
    // and ahead of the completion probe below rather than after it. The
    // classification is one statement that asks about the run row AND about a
    // recorded completion for that row's message, so it both selects through a
    // table alias and mentions `claw_session_events` -- either of which would
    // have sent it to the wrong arm of this labeller and answered it with the
    // wrong stub row. The single entry the sequences below still expect is the
    // assertion that it stayed one statement.
    if (/AS reached/.test(text)) {
      rec.calls.push("inspect-handoff");
      rec.sql.push({ text, params });
      return { rows: [], rowCount: 0 };
    }
    if (/FROM claw_session_events/.test(text)) {
      rec.calls.push("completion-probe");
      rec.sql.push({ text, params });
      return { rows: opts.completionPublished ? [{ "?column?": 1 }] : [], rowCount: opts.completionPublished ? 1 : 0 };
    }
    if (/SET dispatch_task_id = NULL/.test(text)) {
      rec.calls.push("clear-handoff");
      rec.sql.push({ text, params });
      return { rows: [{ id: params[0] }], rowCount: 1 };
    }
    const isDelete = /DELETE/.test(text);
    const step = /dispatch_compensation/.test(text)
      ? "arm-publish"
      : /dispatch_seq/.test(text) ? "record-seq" : "mark-running";
    rec.calls.push(isDelete ? "delete-pending" : step);
    rec.sql.push({ text, params });
    if (isDelete && opts.deleteThrows) throw opts.deleteThrows;
    return { rows: [], rowCount: 1 };
  }) as typeof db.query;

  return rec;
}

/** A publish error the server sent back, as opposed to one that timed out. */
function refusal(message: string): Error {
  return Object.assign(new Error(message), { code: "503" });
}

function input(overrides: Record<string, unknown> = {}) {
  return {
    sessionId: "s-1",
    pendingId: 42,
    userId: "u-1",
    messageId: "claw-1700000000000",
    prompt: "carry on",
    workspaceId: "kws_1",
    task: { session_id: "s-1", prompt: "carry on" } as Record<string, unknown>,
    ...overrides,
  };
}

test("P1 the row exists before the message does", async () => {
  const rec = harness();
  await dispatchPendingMessage(input());
  assert.ok(
    rec.calls.indexOf("open") < rec.calls.indexOf("publish"),
    "a publish that beats the row leaves a run nothing can reclaim",
  );
  assert.ok(
    rec.calls.indexOf("bind") < rec.calls.indexOf("open"),
    "and a row that beats the binding is a row per retry of a refusal that may never clear",
  );
});

test("P2 the lease and row identity travel with the turn", async () => {
  const rec = harness();
  await dispatchPendingMessage(input());
  assert.equal(rec.opened[0].dispatch, "fat");
  assert.deepEqual(rec.published[0].task.run_lease, { url: "http://api/lease", token: "t0ken" });
  assert.equal(rec.published[0].task.task_id, "ktsk_1");
});

test("P3 the turn names the files it writes, and says it was required to", async () => {
  const rec = harness();
  await dispatchPendingMessage(input());
  const sent = rec.published[0].task;
  assert.equal(sent.files_workspace_id, "kws_1");
  assert.equal(
    sent.files_workspace_required, true,
    "without the flag a Brain that cannot bind treats this like an old-API message and runs it anyway",
  );
});

test("P3b the turn is published under the queue row's id, so a replay is one turn", async () => {
  // The drain is not atomic: publishing is followed by the queue delete, and a
  // failure after the publish brings the whole handler back with the queue row
  // still there. Published anonymously, the second attempt is a second task --
  // the transcript's uniqueness recognises it afterwards, which is after the
  // model has run twice and its tools have done whatever they do, twice.
  const rec = harness();
  const messageId = "claw-pending-42";
  await dispatchPendingMessage(input({ messageId }));
  await dispatchPendingMessage(input({ messageId }));

  const expected = doorbellDedupId("s-1", messageId);
  assert.deepEqual(
    rec.published.map((p) => p.msgId), [expected, expected],
    "both attempts have to claim the same identity for the stream to see one",
  );
});

test("P3c two sessions sharing a message id are two turns, not one", async () => {
  // The duplicate window is a property of the whole stream and the chat message
  // id is a bare millisecond stamp, so the raw id makes the second session's
  // turn a duplicate of the first: admitted, given a row, and never woken.
  const rec = harness();
  const messageId = "claw-1700000000000";
  await dispatchPendingMessage(input({ messageId, sessionId: "s-1" }));
  await dispatchPendingMessage(input({ messageId, sessionId: "s-2" }));

  const [first, second] = rec.published.map((p) => p.msgId);
  assert.notEqual(first, second);
});

test("P4 an unbindable turn is refused before anything is opened for it", async () => {
  // A run whose files are not named falls back to the session gate key, where two
  // runs over one directory delete each other's work -- so the refusal is right.
  // What it must not do is leave the run half-begun: the refusal goes back to a
  // consumer that naks and comes again, and anything written on the way to it is
  // written once per attempt.
  const rec = harness({ bound: undefined, bindAttempts: 1 });

  await assert.rejects(
    () => dispatchPendingMessage(input()),
    /workspace_binding_required/,
  );

  assert.deepEqual(rec.calls, ["lookup", "bind", "count-attempt"]);
  assert.equal(rec.published.length, 0, "an unbound run must not reach the queue");
  assert.deepEqual(rec.failed, [], "there is no row yet, so there is nothing to fail");
  assert.ok(!rec.calls.includes("delete-pending"), "and the message is still queued for the retry");
});

test("P5 a refusal that does not clear is abandoned, visibly, and stops retrying", async () => {
  // Retrying for ever is not patience here: the failure comes back through a
  // consumer with no delivery ceiling, and each pass re-runs the completion
  // handler's memory insert and profile call as well. Past the bound the message
  // is dropped -- so it has to leave a record of having been dropped, filed under
  // the reason the DAG path uses for the same refusal.
  const rec = harness({ bound: undefined, bindAttempts: 6, run: { taskId: "ktsk_9", lease: { url: "u", token: "t" } } });

  const result = await dispatchPendingMessage(input());

  assert.deepEqual(result, { runId: null }, "the caller must not be asked to retry this");
  assert.deepEqual(rec.failed, [{
    runId: "ktsk_9",
    reason: "workspace_binding_required",
    failureReason: "workspace_bind_failed",
  }]);
  assert.ok(
    rec.calls.includes("delete-pending"),
    "left queued, the next completion event on this session picks it up again ahead of newer messages",
  );
  assert.deepEqual(
    rec.sql[0].params, [42],
    "the row counted has to be the row being replayed, or the bound is counted against someone else",
  );
  assert.equal(
    rec.opened[0].recordWorkspaceUse, false,
    "the binding was just refused, so asking the same database for it again buys nothing",
  );
});

test("P5c the abandoned turn is one the user can see end", async () => {
  // The queued message's own turn is only written when that turn completes, so
  // without a completion the message the user sent leaves no trace anywhere
  // they can read -- no reply, no error, nothing. The completion is also what
  // drives the drain: the queue behind this message moves on the next
  // exec_complete for the session and on nothing else.
  const rec = harness({ bound: undefined, bindAttempts: 6 });

  await dispatchPendingMessage(input());

  const types = rec.events.map((e) => e.type);
  assert.deepEqual(types, ["AssistantMessage", "ResultMessage", "exec_complete"]);
  const complete = rec.events[2];
  assert.equal(complete.failed, true);
  assert.equal(complete.failure_reason, "workspace_bind_failed");
  assert.equal(
    complete.prompt, "carry on",
    "the completion writes the user's turn, so it has to carry what they said",
  );
  assert.ok(
    rec.calls.indexOf("event") < rec.calls.indexOf("delete-pending"),
    "publishing can throw, and the other order deletes the queue row and closes the run "
    + "with no completion behind them: the turn is never written, so the message the user "
    + "sent is gone from everywhere they can read and from the queue that would retry it",
  );
});

test("P5d one attempt below the bound is still a retry", async () => {
  // The boundary is the whole value of the counter: one off in either
  // direction is either a message dropped on the first database hiccup or the
  // unbounded loop it was added to stop.
  const rec = harness({ bound: undefined, bindAttempts: 5 });

  await assert.rejects(() => dispatchPendingMessage(input()), /workspace_binding_required/);

  assert.deepEqual(rec.failed, [], "nothing is given up on yet");
  assert.ok(!rec.calls.includes("delete-pending"), "and the message is still queued");
  assert.deepEqual(rec.events, [], "a turn that will be retried has not ended");
});

test("P5e a counter that cannot be read retries rather than abandons", async () => {
  // The column arrives by a migration that is allowed to fail, so a deployment
  // can reach this line without it. Raising here would escape into a consumer
  // that naks every ten seconds for ever -- the exact loop the counter exists
  // to stop, and unconditional for every refused binding.
  const rec = harness({ bound: undefined, countThrows: new Error("column bind_attempts does not exist") });

  await assert.rejects(() => dispatchPendingMessage(input()), /workspace_binding_required/);

  assert.deepEqual(rec.failed, [], "an uncountable attempt cannot be the last one");
  assert.ok(!rec.calls.includes("delete-pending"));
});

test("P5f a refusal with no run row keeps the message queued", async () => {
  // The run row is the only record the refusal leaves that anyone queries.
  // Deleting the queue row without one drops the user's message with a log
  // line as the sole trace -- and an unhealthy database, which is the usual
  // reason a binding is refused at all, is exactly when the insert fails too.
  const rec = harness({ bound: undefined, bindAttempts: 6, run: null });

  await assert.rejects(() => dispatchPendingMessage(input()), /workspace_binding_required/);

  assert.ok(
    !rec.calls.includes("delete-pending"),
    "the message has to survive for the next redelivery to try again",
  );
  assert.deepEqual(rec.failed, [], "there is no row to record the reason on");
  assert.deepEqual(rec.events, [], "and no turn was ended, because none was recorded");
});

test("P5g a counter that never answers still stops eventually", async () => {
  // The retry P5e asks for costs a redelivery that nobody limits, and the
  // handler it comes back into re-runs the completion from the top -- the turn
  // record, the memory write, the profile update, the summary and memory
  // extraction that call an LLM. Unbounded, that is the loop the counter was
  // added to stop, running on the one path the counter cannot see.
  const rec = harness({
    bound: undefined,
    countThrows: new Error("canceling statement due to statement timeout"),
  });
  const pendingId = 7001;

  // Twice the ordinary bound, so the message gets the retries it is owed first.
  for (let i = 0; i < 11; i++) {
    await assert.rejects(() => dispatchPendingMessage(input({ pendingId })));
  }
  assert.deepEqual(rec.events, [], "nothing has been given up on yet");

  const result = await dispatchPendingMessage(input({ pendingId }));

  assert.deepEqual(result, { runId: null }, "the caller must not be asked to retry this");
  assert.deepEqual(
    rec.events.map((e) => e.type), ["AssistantMessage", "ResultMessage", "exec_complete"],
    "and the turn ends where the user can see it, like any other abandonment",
  );
  assert.ok(rec.calls.includes("delete-pending"));
});

test("P5h a refusal whose run row never opens stops at the second ceiling", async () => {
  // P5f is right to keep the message queued: the run row is the record an
  // operator queries, and a database that cannot write one is one that may be
  // able to a moment later. It cannot be right for ever, though -- the same
  // unbounded redelivery is behind it -- so past the second ceiling the turn is
  // ended on the log line and the session events alone.
  const rec = harness({ bound: undefined, bindAttempts: 12, run: null });

  const result = await dispatchPendingMessage(input({ pendingId: 7002 }));

  assert.deepEqual(result, { runId: null });
  assert.deepEqual(rec.failed, [], "there was no row to record the reason on");
  assert.deepEqual(
    rec.events.map((e) => e.type), ["AssistantMessage", "ResultMessage", "exec_complete"],
    "the user still sees the turn end, which is the trace that matters most",
  );
  assert.ok(rec.calls.includes("delete-pending"), "and the queue stops replaying it");
});

test("P5i a delete refused after the events is recorded rather than raised", async () => {
  // Raising it multiplies. The nak brings this message back to the same row, and
  // the exec_complete just published brings a drain of the session to that row
  // as well, so every round leaves two successors for as long as the database
  // refuses the delete. By this point the refusal is already recorded -- the
  // turn is written and the run row is terminal -- so the caller is told to
  // stop, and the row is left for one drain to refuse again cheaply.
  const rec = harness({
    bound: undefined, bindAttempts: 6, deleteThrows: new Error("deadlock detected"),
  });

  const result = await dispatchPendingMessage(input({ pendingId: 7003 }));

  assert.deepEqual(result, { runId: null }, "asking for the message again is the amplification");
  assert.deepEqual(
    rec.events.map((e) => e.type), ["AssistantMessage", "ResultMessage", "exec_complete"],
    "and the user's trace of the turn is unaffected by the row that would not go",
  );
  assert.ok(rec.calls.includes("delete-pending"), "the delete is attempted, and its failure kept");
});

test("P5b a queue row that has already gone is not replayed and not retried", async () => {
  // Another drain took it. Counting the attempt returns no row, and asking for
  // another attempt would only find the same absence ten seconds later.
  const rec = harness({ bound: undefined });

  assert.deepEqual(await dispatchPendingMessage(input()), { runId: null });
  assert.deepEqual(rec.failed, []);
  assert.ok(!rec.calls.includes("open"), "there is nothing left to open a run for");
});

test("P6 the queue row survives a failed publish", async () => {
  // Delete-then-publish loses the message outright when NATS is down, which is
  // the failure this ordering exists to prevent: the retry has to find the row
  // still there.
  const rec = harness({ publishThrows: refusal("no responders") });
  const before = await dispatchedMessages("error");
  await assert.rejects(() => dispatchPendingMessage(input()), /no responders/);
  assert.equal(await dispatchedMessages("error") - before, 1);
  assert.ok(
    !rec.calls.includes("delete-pending"),
    "the queue row was deleted for a message that never went out",
  );
  assert.deepEqual(rec.failed, [{ runId: "ktsk_1", reason: "no responders" }]);
});

test("P6b a publish that only timed out keeps its row", async () => {
  // A publish is a request and a reply, so a timeout says the reply is missing,
  // not the message. The retry republishes under the same id and the stream
  // drops it as a duplicate -- meaning the first copy is the one that runs, and
  // it runs against this row. Failed here, that worker is refused on its first
  // heartbeat and the turn is lost rather than merely repeated.
  const rec = harness({ publishThrows: new Error("TIMEOUT") });
  await assert.rejects(() => dispatchPendingMessage(input()), /TIMEOUT/);
  assert.deepEqual(
    rec.failed, [],
    "a row whose turn may be running cannot be marked failed",
  );
  assert.ok(
    !rec.calls.includes("delete-pending"),
    "and the queue row stays, because the retry is what makes the duplicate id work",
  );
});

test("P7 a published turn clears the queue row, then marks the session running", async () => {
  const rec = harness();
  const before = await dispatchedMessages("ok");
  const result = await dispatchPendingMessage(input());

  assert.deepEqual(
    rec.calls,
    // The receipt saying a message may exist is durable before the publish
    // that may create one; the sequence naming that message lands after it.
    // No clear between the reservation and the open: the row this branch
    // opens *is* the reserved one, so the identity stands until the delete.
    [
      "lookup", "bind", "reserve-handoff", "inspect-handoff",
      "open", "arm-publish", "publish", "record-seq",
      "delete-pending", "mark-running",
    ],
  );
  assert.equal(result.runId, "ktsk_1");
  assert.equal(await dispatchedMessages("ok") - before, 1);
  // Found by what the statement is, not by how many precede it: the receipt
  // and sequence writes sit between them.
  const deleted = rec.sql.find((q) => /DELETE FROM claw_pending_messages/.test(q.text));
  // Parameterised since the write moved behind `applySessionGateTransition`;
  // the status is params[2] rather than a literal.
  const gate = rec.sql.find((q) =>
    /UPDATE claw_sessions/.test(q.text) && /agent_gate_message_id = \$2/.test(q.text));
  assert.deepEqual(deleted?.params, [42], "the row deleted is the one that was replayed");
  assert.ok(gate, "the session is marked running");
  assert.equal(gate!.params[2], "running");
  assert.match(
    gate!.text, /deleted_at IS NULL/,
    "a session deleted mid-replay must not be resurrected as running",
  );
});

test("P8 a row that could not be opened does not publish", async () => {
  // Publishing without a row leaves a session running with no lease and no
  // deadline -- a worse failure than retrying. The queue row stays, so the
  // outer nak can try the insert again.
  const rec = harness({ run: null });

  await assert.rejects(
    () => dispatchPendingMessage(input()),
    (err: Error) => err.message === "chat_run.open_failed",
  );

  assert.equal(rec.published.length, 0, "an untracked message is worse than a retry");
  assert.ok(!rec.calls.includes("delete-pending"), "the queue row stays for the retry");
  assert.deepEqual(
    rec.calls,
    ["lookup", "bind", "reserve-handoff", "inspect-handoff", "open"],
  );
});

test("P9 a turn that cannot be serialised is a publish that certainly failed", async () => {
  // The flag means "this may have reached the server", and serialising happens
  // strictly before anything is sent. Set before the JSON.stringify, a payload
  // that would not serialise read as publish uncertainty: the row was left for
  // a redelivery that would find no message on the stream and nothing to close
  // it with, so it sat open until the lease reaper eventually noticed.
  const rec = harness();
  const circular: Record<string, unknown> = { session_id: "s-1" };
  circular.self = circular;

  await assert.rejects(() => dispatchPendingMessage(input({ task: circular })));

  assert.ok(!rec.calls.includes("publish"), "nothing was sent, and nothing could have been");
  assert.deepEqual(
    rec.failed.map((f) => f.runId), ["ktsk_1"],
    "so the row is closed here, where there is still something that can close it",
  );
});

function enableDoorbellCrypto(): void {
  process.env.USER_ENV_ENCRYPTION_KEY = randomBytes(32).toString("base64");
  initUserEnvCrypto();
  pendingDispatchPorts.doorbellDispatch = openDoorbellBarrier;
}

test("P10 a doorbell replay publishes a wakeup, not the execute request", async () => {
  enableDoorbellCrypto();
  pendingDispatchPorts.admit = async () => ({ kind: "admit" });
  const rec = harness();
  await dispatchPendingMessage(input({
    task: { session_id: "s-1", prompt: "carry on", llm_api_key: "sk-live" },
  }));

  assert.equal(rec.opened[0].status, "queued");
  assert.equal(rec.opened[0].issueLease, false);
  assert.equal(rec.published.length, 1);
  assert.equal(rec.published[0].task.kind, RUN_DOORBELL_KIND);
  assert.equal("llm_api_key" in rec.published[0].task, false);
  assert.ok(rec.calls.includes("delete-pending"));
});

test("P11 a queued doorbell replay does not publish, and still clears the pending row", async () => {
  enableDoorbellCrypto();
  pendingDispatchPorts.admit = async () => ({ kind: "queue", position: 2 });
  const rec = harness();
  const result = await dispatchPendingMessage(input());
  assert.equal(result.runId, "ktsk_1");
  assert.equal(rec.published.length, 0);
  assert.ok(rec.calls.includes("delete-pending"));
  assert.ok(rec.calls.includes("mark-running"));
});

test("P12 a hard admission refusal abandons the pending row", async () => {
  pendingDispatchPorts.doorbellDispatch = openDoorbellBarrier;
  pendingDispatchPorts.admit = async () => ({ kind: "reject", reason: "runs_hard_limit" });
  const rec = harness();
  const result = await dispatchPendingMessage(input());
  assert.equal(result.runId, null);
  assert.equal(rec.published.length, 0);
  assert.ok(!rec.calls.includes("open"), "admission reject must not open a bind-abandon row");
  assert.ok(rec.calls.includes("event"), "the user has to see the turn end");
  assert.ok(rec.calls.includes("delete-pending"));
  assert.ok(rec.events.some((e) => e.type === "exec_complete" && e.failure_reason === "runs_hard_limit"));
});


test("P12b the same refusal holds when the capability gate is shut", async () => {
  // The fallback. `beginDoorbellDispatch` declines for an operator revocation
  // and for a KV watch that merely died, and this branch opened and published
  // without consulting admission at all -- so a transient watch failure
  // disabled every configured ceiling for exactly the turns a full fleet most
  // needs to meter: a message is pending because its session was already busy.
  pendingDispatchPorts.admit = async () => ({ kind: "reject", reason: "runs_hard_limit" });
  const rec = harness();

  const result = await dispatchPendingMessage(input());

  assert.equal(result.runId, null, "a shut gate is slower, never a way past the ceiling");
  assert.equal(rec.published.length, 0);
  assert.ok(!rec.calls.includes("open"), "and nothing is written for a run that was refused");
  assert.ok(rec.calls.includes("delete-pending"), "the queue row does not retry a hard refusal");
  assert.ok(rec.events.some((e) => e.type === "exec_complete" && e.failure_reason === "runs_hard_limit"));
});

test("P12c a shut gate still dispatches the turn the ceiling admits", async () => {
  // The positive control. Without it P12b holds just as well against a fat
  // branch that refuses every pending replay once the gate is shut.
  pendingDispatchPorts.admit = async () => ({ kind: "admit" });
  const rec = harness();

  const result = await dispatchPendingMessage(input());

  assert.equal(result.runId, "ktsk_1");
  assert.equal(rec.published.length, 1, "the fat fallback still publishes what it admitted");
});

test("P12d a soft queue on the fat fallback publishes rather than parking the row", async () => {
  // Deliberately not P11's deferral, and asserted so it cannot be "fixed" into
  // one: deferring leaves the row at `queued` for a claimer, and no claimer
  // takes a fat row -- `peekNextQueued` and `reapExpiredQueuedRuns` both filter
  // `metadata->>'dispatch' = 'doorbell'`. It would be run by nobody and reaped
  // by nobody, with the session's gate shut behind it.
  pendingDispatchPorts.admit = async () => ({ kind: "queue", position: 2 });
  const rec = harness();

  const result = await dispatchPendingMessage(input());

  assert.equal(result.runId, "ktsk_1", "the turn runs; it is not parked where nothing runs it");
  assert.equal(rec.published.length, 1);
});

test("P12e a fat pending run persists the topology admission counts it by", async () => {
  // `usageFor` sums `input->'topology'->'nodes'` over live rows. With no spec
  // the column is `{}`, so a fat GPU run counted zero nodes against every
  // later decision for the whole time it executed.
  pendingDispatchPorts.admit = async () => ({ kind: "admit" });
  const rec = harness();

  await dispatchPendingMessage({
    ...input(),
    task: { ...input().task, topology: { nodes: 4, backend: "rayjob" }, llm_api_key: "sk-secret" },
  } as Parameters<typeof dispatchPendingMessage>[0]);

  const spec = rec.opened[0]?.spec as Record<string, unknown> | undefined;
  assert.deepEqual(spec?.topology, { nodes: 4, backend: "rayjob" }, "the figure admission reads");
  assert.equal(spec?.dispatch, "fat", "and the row names the path that opened it");
  assert.ok(!("llm_api_key" in (spec ?? {})), "nothing rehydrates a fat row, so no secret is stored");
});

test("P12f a refusal names itself on the gate so its own completion drains the queue", async () => {
  // The refusal publishes a completion, and `releaseSessionGateIfLastRun`
  // matches that completion's message against the marker once ownership is
  // enforced. Against a null marker it matches nothing, so the release returns
  // false and `handleComplete` skips the drain -- the next parked message waits
  // for an event that never comes, and the session is left `failed`, which is
  // not a state `drainOrphanedPendingMessages` picks up either.
  //
  // Conditional, so a drain racing a turn that already holds the gate does not
  // rename it: that is the same defect moved onto a run that is executing.
  pendingDispatchPorts.admit = async () => ({ kind: "reject", reason: "runs_hard_limit" });
  const rec = harness();

  await dispatchPendingMessage(input());

  const take = rec.sql.find((s) =>
    /UPDATE claw_sessions/.test(s.text) && /agent_gate_message_id = \$2/.test(s.text));
  assert.ok(take, "the refusal claims the gate before it publishes");
  assert.match(
    take.text, /agent_gate_message_id IS NULL/,
    "and only where no turn is named already",
  );
  assert.equal(take.params[1], input().messageId, "under the refused message's own name");
});

test("P12g but not when this message already has a completion the consumer will discard", async () => {
  // The gate a refusal takes is released by the completion it publishes, and
  // `completionAlreadyProcessed` keys on (session, message) -- so a second
  // refusal of the same message publishes an event the consumer discards. A
  // gate taken under it has no releaser left, and the session sits `running`
  // with every later message queued behind it.
  //
  // The state is reachable from one swallowed delete: the first refusal's
  // completion reopens the session, and the drain finds the row still queued.
  const rec = harness({ completionPublished: true });
  pendingDispatchPorts.admit = async () => ({ kind: "reject", reason: "runs_hard_limit" });

  await dispatchPendingMessage(input());

  const take = rec.sql.find((s) =>
    /UPDATE claw_sessions/.test(s.text) && /agent_gate_message_id = \$2/.test(s.text));
  assert.equal(take, undefined, "no gate is taken for a refusal nothing will release");
  assert.ok(rec.calls.includes("delete-pending"), "and the queue row is still cleared");
});

test("P12h a refusal that cannot publish gives back the gate it took", async () => {
  // Taking the gate is a promise that something hands it back. When the publish
  // throws there is no completion at all, so the promise has to be kept here:
  // otherwise the message stays queued behind a gate held under its own name,
  // and the completion that opened the session can no longer match it either.
  const rec = harness({ publishEventThrows: new Error("nats down") });
  pendingDispatchPorts.admit = async () => ({ kind: "reject", reason: "runs_hard_limit" });

  await assert.rejects(() => dispatchPendingMessage(input()), /nats down/);

  const release = rec.sql.find((s) =>
    /UPDATE claw_sessions/.test(s.text) && /agent_gate_message_id = NULL/.test(s.text));
  assert.ok(release, "the gate it took is handed back");
  assert.match(
    release.text, /agent_gate_message_id IS NOT DISTINCT FROM \$3/,
    "and only while it still names this turn",
  );
  assert.equal(
    release.params[3], false,
    "with the backstop escape off, so it cannot open a gate it does not hold",
  );
  assert.equal(release.params[2], input().messageId, "the turn it names is this one");
});

test("P13 a refused turn names the row it terminalized", async () => {
  // The refusal's `exec_complete` is what the consumer routes on. Without the
  // row's id, a message-scoped terminal event can be read as belonging to a
  // sibling row that carries holder evidence.
  const rec = harness({ bound: undefined, bindAttempts: 6 });

  await dispatchPendingMessage(input());

  assert.deepEqual(
    rec.events.map((e) => e.task_id), ["ktsk_1", "ktsk_1", "ktsk_1"],
    "every event of the turn names it, not only the completion",
  );
  assert.equal(rec.failed[0].runId, "ktsk_1", "and it is the row this refusal closed");
});

test("P7b the gate the replay takes names the turn that took it", async () => {
  // A gate held under nobody's name is one no run-scoped release can open: the
  // completion of this very turn compares the marker against its own message
  // id, matches nothing, and leaves the session busy for ever.
  const rec = harness();
  await dispatchPendingMessage(input({ messageId: "claw-1700000000042" }));

  // Written through `applySessionGateTransition`, so the status is a parameter
  // rather than a literal. The property is unchanged and still the point: one
  // statement sets both, so no window holds the status without the marker.
  const gate = rec.sql.find((q) =>
    /UPDATE claw_sessions/.test(q.text) && /agent_gate_message_id = \$2/.test(q.text));
  assert.ok(gate, "the session is marked running");
  assert.match(
    gate!.text, /SET agent_status = \$3, agent_gate_message_id = \$2/,
    "the flip and the marker are one statement, so no window holds one without the other",
  );
  assert.equal(gate!.params[2], "running", "and the status it writes is running");
  assert.deepEqual(
    gate!.params.slice(0, 2), ["s-1", "claw-1700000000042"],
    "the gate is taken under the id of the turn that was just published",
  );
});

/** The publish-state receipts written on the run row, in the order they were written. */
function publishStates(rec: Recorder): unknown[] {
  // Matched on the write's own path rather than on the word: the handoff
  // inspection reads the same receipt to tell a row that never published from
  // one that owns the turn, and a filter on `dispatch_compensation` alone
  // counts that read as a write of `undefined`.
  return rec.sql
    .filter((q) => /\{dispatch_compensation,publish\}/.test(q.text))
    .map((q) => q.params[1]);
}

test("P6c a publish the server refused leaves the row denying any message exists", async () => {
  // The receipt, not just the row: `attempted` is what every reconciler reads
  // as "a message may be on the stream", and a publish the server itself
  // refused has to withdraw that admission here, where the failure is still
  // known to be certain.
  const rec = harness({ publishThrows: refusal("no responders") });

  await assert.rejects(() => dispatchPendingMessage(input()), /no responders/);

  assert.deepEqual(
    publishStates(rec), ["attempted", "refused"],
    "left at attempted, the reapers have no proof the row is orphaned and never close it",
  );
});

test("P6d a publish that only timed out leaves the row admitting a message may exist", async () => {
  // The other half of the same guard: a timeout says the reply is missing, not
  // the message, so withdrawing the admission here would have the row deny a
  // turn that is already executing against it.
  const rec = harness({ publishThrows: new Error("TIMEOUT") });

  await assert.rejects(() => dispatchPendingMessage(input()), /TIMEOUT/);

  assert.deepEqual(
    publishStates(rec), ["attempted"],
    "a refused receipt over an uncertain publish is a row that denies its own live turn",
  );
});
