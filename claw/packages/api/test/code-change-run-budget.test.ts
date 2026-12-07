// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A code-change attempt's run is given its own time limit as its budget.
 *
 *   B1 both dispatch branches open the attempt's run with `max_runtime_sec` as its budget; a fat run carries the
 *      deadline that stamped to Brain, which a doorbell run reads at claim
 *   B2 a session that is not an attempt declares no budget and sends no deadline
 */
import test, { after, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { Harness } from "./scenario-harness.js";

process.env.TASK_DISPATCH_STAGE_TIMEOUT_MS = "500";
process.env.CLAW_DEPLOY_MODE = "kubernetes";
process.env.LLM_KEY_SOURCE = "virtualKey";

const { db, MarketplaceDb } = await import("../src/infra/db.js");
const { dispatchTaskToBrain, sessionDispatchPorts } = await import("../src/sessions/dispatch.js");
const { startHarness, seedSession } = await import("./scenario-harness.js");
const { openDoorbellBarrier, closedDoorbellBarrier } = await import("./doorbell-barrier-stub.js");

const OWNER = "u-owner";
const SESSION = "s-1";
const DEADLINE = "2026-01-01T00:15:00.000Z";
const ATTEMPT = {
  change_id: "change-1", attempt: 1, spec_digest: "d".repeat(64),
  spec: { limits: { max_runtime_sec: 900 } },
};

let h: Harness;
let pgQuery: typeof db.query;
const originalSessionPorts = { ...sessionDispatchPorts };
const originalResource = MarketplaceDb.resourceFirstByType;

before(async () => {
  h = await startHarness();
  pgQuery = db.query;
});
beforeEach(async () => {
  db.query = pgQuery;
  Object.assign(sessionDispatchPorts, originalSessionPorts);
  MarketplaceDb.resourceFirstByType = (async () => null) as typeof MarketplaceDb.resourceFirstByType;
  await h.reset();
});
after(async () => {
  db.query = pgQuery;
  Object.assign(sessionDispatchPorts, originalSessionPorts);
  MarketplaceDb.resourceFirstByType = originalResource;
  await h?.close();
});

async function dispatch(doorbell: boolean, config: Record<string, unknown>) {
  db.query = pgQuery;
  await h.reset();
  await seedSession(h, SESSION, { userId: OWNER });
  await h.sql("UPDATE claw_sessions SET config = $1::jsonb WHERE session_id = $2", [JSON.stringify(config), SESSION]);
  const published: string[] = [];
  const opened: Array<Record<string, unknown>> = [];
  db.query = (async (text: string, params: unknown[] = []) => {
    if (/FROM claw_workspace_refs r/.test(text)) {
      return { rows: [{ workspace_id: "workspace-1", storage_prefix: "files/", writer_run_id: null }], rowCount: 1 };
    }
    return /^\s*(INSERT|UPDATE|DELETE)/i.test(text) || /FROM claw_sessions/.test(text)
      ? pgQuery(text, params)
      : { rows: [], rowCount: 0 };
  }) as typeof db.query;
  sessionDispatchPorts.doorbellDispatch = doorbell ? openDoorbellBarrier : closedDoorbellBarrier;
  sessionDispatchPorts.admit = async () => ({ kind: "admit" });
  sessionDispatchPorts.publishSse = () => {};
  sessionDispatchPorts.openChatRun = (async (args: Record<string, unknown>) => {
    opened.push(args);
    return { taskId: "run-1", deadlineAt: DEADLINE };
  }) as typeof sessionDispatchPorts.openChatRun;
  sessionDispatchPorts.publishTask = async (_subject: string, payload: string) => {
    published.push(payload);
    return published.length;
  };
  sessionDispatchPorts.failChatRunDispatch = async () => "closed";
  sessionDispatchPorts.recordPublishState = async () => {};
  sessionDispatchPorts.recordDispatchSeq = async () => {};
  sessionDispatchPorts.noteRefusedPublish = async () => {};
  const result = await dispatchTaskToBrain(
    {
      sessionId: SESSION, userId: OWNER, user: null, content: "change it", messageType: "text",
      toolIds: [], pluginId: undefined, requestImage: undefined, requestResource: undefined,
      requestTimeout: undefined, workspaceId: undefined, mcpServers: undefined,
      capturedUserEnvSnapshot: {}, capturedSessionEnv: {},
    },
    async () => assert.fail("unexpected rollback"),
  );
  assert.equal(result.kind, "dispatched");
  assert.equal(opened.length, 1);
  return { opened: opened[0]!, published: published.map((p) => JSON.parse(p) as Record<string, unknown>) };
}

test("B1 both dispatch branches open the attempt's run with its time limit as its budget", async () => {
  const fat = await dispatch(false, { code_change: ATTEMPT });
  assert.equal(fat.opened.budgetSec, 900);
  assert.equal(fat.published.length, 1);
  assert.equal(fat.published[0]!.deadline_at, DEADLINE, "a fat run is not claimed, so Brain has its deadline from the message");

  const doorbell = await dispatch(true, { code_change: ATTEMPT });
  assert.equal(doorbell.opened.budgetSec, 900);
});

test("B2 a session that is not an attempt declares no budget and sends no deadline", async () => {
  const fat = await dispatch(false, {});
  assert.equal(fat.opened.budgetSec, undefined);
  assert.equal(fat.published[0]!.deadline_at, undefined);
  const recorded = await dispatch(false, { code_change: { ...ATTEMPT, run_id: "run-0" } });
  assert.equal(recorded.opened.budgetSec, undefined, "a later turn of an attempt's session is not the attempt's run");
});
