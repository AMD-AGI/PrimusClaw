// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The expiry sweep: deletes the artifacts of tasks whose hold ran out without
 * a release (TASK_ARTIFACT_HOLD_DAYS), every
 * CODE_CHANGE_EXPIRY_SWEEP_INTERVAL_MIN minutes.
 *
 * A row moves from `held` to `expired` only after its artifacts (for a code
 * change its patch, result and verification files) are deleted, so a
 * deletion that fails leaves it held and
 * the next pass tries it again. Deleting is idempotent and the move is a
 * compare-and-swap, so a pass that repeats another's work changes nothing; the
 * leader lock only keeps replicas from listing the same prefixes. Input files
 * are not touched: they go with the session.
 *
 * Each pass first writes the task row of an attempt a replica from before
 * claw_task_artifacts started during a rolling release (`adoptAttemptTasks`),
 * then settles the attempts whose run ended and that no caller has read, so
 * their hold starts, and runs out, without one.
 */
import pino from "pino";
import { CODE_CHANGE_EXPIRY_SWEEP_INTERVAL_MIN } from "../config.js";
import { LEADER_LOCK_IDS, withLeaderLock, type LeaderLease } from "../infra/leader-lock.js";
import { readRunViews } from "../runs/routes.js";
import { defaultTaskArtifactStore, sweepExpiredHolds } from "../task-artifacts/routes.js";
import { defaultDeps, settleFromRun, type CodeChangeDeps } from "./routes.js";
import { adoptAttemptTasks, getChange, listUnsettledAttempts } from "./store.js";

const logger = pino({ name: "code-change-expiry" });

/** The most unsettled attempts one pass takes; the rest wait for the next. */
export const CODE_CHANGE_EXPIRY_BATCH = 200;

/** The runs by id, as `GET /v1/runs/:runId` renders them. */
export type RunReader = (ids: string[]) => Promise<Array<{ run_id: string }>>;

/**
 * Settle the attempts whose run has ended and that nobody has read, without
 * the lock. Settling is written once, so a caller's read racing this agrees
 * with it. Returns how many were settled.
 */
export async function settleUnreadAttempts(
  deps: Pick<CodeChangeDeps, "store"> = defaultDeps,
  lease?: LeaderLease,
  readRuns: RunReader = readRunViews,
): Promise<number> {
  const adopted = await adoptAttemptTasks();
  if (adopted > 0) logger.warn({ adopted }, "code_change_expiry.task_rows_adopted");
  const rows = await listUnsettledAttempts(CODE_CHANGE_EXPIRY_BATCH);
  if (rows.length === 0) return 0;
  const views = new Map((await readRuns(rows.map((r) => r.run_id!))).map((v) => [v.run_id, v]));
  let settled = 0;
  for (const row of rows) {
    if (lease?.lost()) break;
    const view = views.get(row.run_id!);
    const change = view ? await getChange(row.owner_user_id, row.change_id) : null;
    if (!view || !change) continue;
    try {
      if ((await settleFromRun(change, row, view, deps)).outcome !== null) settled += 1;
    } catch (err) {
      logger.warn({ err, changeId: row.change_id, attempt: row.attempt }, "code_change_expiry.settle_failed");
    }
  }
  return settled;
}

export async function runExpirySweepPass(): Promise<void> {
  try {
    const outcome = await withLeaderLock(LEADER_LOCK_IDS.codeChangeExpiry, "code_change_expiry", async (lease) => {
      const settled = await settleUnreadAttempts(defaultDeps, lease);
      return { settled, ...(await sweepExpiredHolds(defaultTaskArtifactStore, lease)) };
    });
    if (outcome.ran && (outcome.result.found > 0 || outcome.result.settled > 0)) logger.info(outcome.result, "code_change_expiry.done");
  } catch (err) {
    logger.error({ err }, "code_change_expiry.failed");
  }
}

export function startCodeChangeExpirySweep(): void {
  const periodMs = CODE_CHANGE_EXPIRY_SWEEP_INTERVAL_MIN * 60 * 1000;
  setTimeout(() => {
    void runExpirySweepPass();
    setInterval(() => void runExpirySweepPass(), periodMs);
  }, 45_000);
  logger.info({ intervalMin: CODE_CHANGE_EXPIRY_SWEEP_INTERVAL_MIN }, "code_change_expiry.started");
}
