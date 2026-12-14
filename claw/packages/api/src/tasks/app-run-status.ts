// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * What a caller reads about an app run (`mode: "app"`) beside the task's own
 * fields: the state of the run's sandbox, and, once the run has ended, how it
 * ended, as stable fields.
 *
 * Both are read from the run's `claw_app_runs` row, which the Brain driving the
 * run writes at every move it makes (see brain `apps/app-runner.ts`), so they say
 * what the run is doing rather than what the task row was told when it started.
 * The task row reads `running` from the moment a Brain accepts the run, while its
 * sandbox may still be queued for capacity or pulling a large image; and the
 * task's `failure_reason` is prose for a person, whose wording may change.
 *
 * The answer is `app` on `GET /v1/tasks/:id` and on every run of `GET /v1/runs`:
 *
 *   {
 *     "sandbox": { "state": "pending" | "running" | "ended", "workload_id": string, "since": ISO time | null },
 *     "restarts": int,
 *     "crash_restarts": int,
 *     "platform_losses": int,
 *     "last_exit": null | { "returncode": int | null, "at": ISO time, "cause": AppRunExitCause },
 *     "outcome": null | { "cause": AppRunCause, "returncode": int | null, "final": bool, "error": string | null },
 *     "manifest_digest": "sha256:<hex>" | null,
 *     "cleanup": null | "confirmed" | "unconfirmed"
 *   }
 *
 * `restarts` and `last_exit` are there while the run is alive: an application that
 * keeps crashing is restarted by the Brain, and its task reads `running` throughout.
 */
import { digestOf } from "@claw/protocol";
import { redactSecrets } from "@claw/utils";
import { db } from "../infra/db.js";

/** The sandbox's state as {@link AppRunStatus.sandbox} reports it. */
export const APP_SANDBOX_STATES = ["pending", "running", "ended"] as const;
export type AppSandboxState = typeof APP_SANDBOX_STATES[number];

/**
 * Why an app run ended. A closed list: a value outside it is never sent. See
 * `docs/run-api.md` ("App runs") for what each one means.
 */
export const APP_RUN_CAUSES = [
  "exited",
  "restarts_exhausted",
  "start_failed",
  "deadline",
  "cancelled",
  "task_closed",
  "no_exit_record",
  "sandbox_rejected",
  "sandbox_create_failed",
  "sandbox_unschedulable",
  "sandbox_start_timeout",
  "sandbox_failed",
] as const;
export type AppRunCause = typeof APP_RUN_CAUSES[number];

/** The longest `error` sent, in characters. */
export const APP_RUN_ERROR_MAX = 300;

export interface AppRunOutcomeView {
  cause: AppRunCause;
  /** The application's return code from `exit.json`; null when it wrote none or the run ended another way. */
  returncode: number | null;
  /** `exit.json` `final`: the application said it was done. False for every other ending. */
  final: boolean;
  /**
   * The application's own `exit.json` `error`, or, for a `sandbox_*` cause, what the
   * platform said about the sandbox it did not provide. Secrets masked, one line, at
   * most {@link APP_RUN_ERROR_MAX} characters; null when there is nothing.
   */
  error: string | null;
}

/**
 * What last stopped the application, or the run, as {@link AppRunLastExitView.cause}
 * reports it. A closed list: a `last_exit` with any other cause is not shown.
 */
export const APP_RUN_EXIT_CAUSES = [
  "exited",
  "start_failed",
  "sandbox_lost",
  "restarts_exhausted",
  "deadline",
  "cancelled",
  "task_closed",
] as const;
export type AppRunExitCause = typeof APP_RUN_EXIT_CAUSES[number];

/** The Brain's `last_exit.cause` (brain `AppLastExit`) as {@link AppRunExitCause}. */
const EXIT_CAUSE_OF: Readonly<Record<string, AppRunExitCause>> = {
  exit: "exited",
  start_failed: "start_failed",
  sandbox_lost: "sandbox_lost",
  restarts_exhausted: "restarts_exhausted",
  deadline: "deadline",
  cancelled: "cancelled",
  row_terminal: "task_closed",
};

export interface AppRunLastExitView {
  /** The return code the application wrote in its `exit.json`; null when it wrote none, or it did not exit on its own. */
  returncode: number | null;
  /** When the Brain saw it (ISO time). */
  at: string;
  cause: AppRunExitCause;
}

export interface AppRunStatus {
  sandbox: {
    state: AppSandboxState;
    /** The run's current (or, once ended, last) sandbox workload; `""` before one was created. */
    workload_id: string;
    /** When the sandbox entered `state`; null for a run created before this was recorded. */
    since: string | null;
  };
  /**
   * Every time the run's application was started again: {@link crash_restarts} plus
   * {@link platform_losses}.
   */
  restarts: number;
  /**
   * Restarts for the application's own failure, the ones counted against the
   * manifest's `restart.max_restarts`: an exit without `final`, a launch that kept
   * failing, or a sandbox lost for a reason that is the application's.
   */
  crash_restarts: number;
  /**
   * Sandboxes the platform took away (its node lost, no node to run on) that were
   * replaced with a new one. Not counted against `restart.max_restarts`.
   */
  platform_losses: number;
  /** The last time the application stopped (or the run was stopped); null until then. */
  last_exit: AppRunLastExitView | null;
  /** How the run ended; null until it has. */
  outcome: AppRunOutcomeView | null;
  /**
   * `digestOf` the manifest the run was admitted with, as stored: the plugin's, with the launch's overrides applied and a
   * secret override's value replaced by the run's placeholder. Stored at admission; for a run admitted before that, the
   * digest of its stored manifest. Null only when no manifest can be read.
   */
  manifest_digest: string | null;
  /**
   * Whether the run's sandboxes were seen stopped as it ended; null until it has.
   * Independent of {@link outcome}. See {@link appRunCleanupOf}.
   */
  cleanup: AppRunCleanup | null;
}

export type AppRunCleanup = "confirmed" | "unconfirmed";

/**
 * `confirmed` only when the Brain's `stop_sandbox` finishing step finished: every live
 * sandbox of the run (none, for a run that never got one) was stopped. `unconfirmed`
 * for every other ended run: the step was given up on after its last attempt, or the
 * row does not say (ended by a Brain that did not record abandoned steps, or closed
 * without the finishing steps). Null while the run has not ended.
 */
export function appRunCleanupOf(state: string, lastExit: Record<string, unknown> | null): AppRunCleanup | null {
  if (state !== "ended") return null;
  const done = lastExit?.finish_done;
  const abandoned = lastExit?.finish_abandoned;
  if (!Array.isArray(done) || !done.includes("stop_sandbox") || !Array.isArray(abandoned)) return "unconfirmed";
  return abandoned.includes("stop_sandbox") ? "unconfirmed" : "confirmed";
}

/**
 * The sandbox state a run's state means, as SQL over the run's next `state`
 * (`next`, a SQL expression) and its row as it was (`r`).
 *
 *   provisioning                    -> pending (no sandbox yet, or one not yet Running)
 *   starting, running, restarting   -> running (the Brain saw the sandbox Running)
 *   finishing                       -> ended when the move says the sandbox was lost
 *                                      (`gone`, `last_exit.sandbox_gone`); otherwise
 *                                      what it was: a run cancelled while its sandbox
 *                                      was queued never had one running
 *   ended                           -> ended (the finish stopped the sandbox)
 *
 * The move out of provisioning is made exactly when the Brain's sandbox `ensure`
 * returns, which is when SaFE reports the workload Running.
 */
export function sandboxStateSql(next: string, gone = "FALSE"): string {
  return `(CASE ${next}
             WHEN 'provisioning' THEN 'pending'
             WHEN 'ended' THEN 'ended'
             WHEN 'finishing' THEN CASE WHEN ${gone} THEN 'ended' ELSE COALESCE(r.sandbox_state, ${LEGACY_SANDBOX_STATE_SQL}) END
             ELSE 'running' END)`;
}

/** For a row written before `sandbox_state` was: what its run state says. */
const LEGACY_SANDBOX_STATE_SQL = "(CASE r.state WHEN 'provisioning' THEN 'pending' WHEN 'ended' THEN 'ended' ELSE 'running' END)";

function sandboxStateOf(stored: string | null, runState: string): AppSandboxState {
  // An ended run's sandbox is ended whatever is stored: a row moved while the database
  // lacked the sandbox columns (see patchAppRun) keeps the value it was created with.
  if (runState === "ended") return "ended";
  if (stored === "pending" || stored === "running" || stored === "ended") return stored;
  return runState === "provisioning" ? "pending" : runState === "ended" ? "ended" : "running";
}

/** The provisioning codes (brain `sandbox/errors.ts`) a sandbox the platform did not provide is reported under. */
const SANDBOX_CAUSE_OF: Readonly<Record<string, AppRunCause>> = {
  sandbox_rejected: "sandbox_rejected",
  sandbox_workspace_forbidden: "sandbox_rejected",
  sandbox_workspace_not_allowed: "sandbox_rejected",
  sandbox_placement_invalid: "sandbox_rejected",
  sandbox_quota_exceeded: "sandbox_rejected",
  sandbox_create_failed: "sandbox_create_failed",
  sandbox_unschedulable: "sandbox_unschedulable",
  sandbox_pending_timeout: "sandbox_unschedulable",
  sandbox_start_timeout: "sandbox_start_timeout",
};

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v : null);

/**
 * `cause` from the run's `last_exit` (brain `AppLastExit`) as the run ended.
 *
 * `sandbox_reason` is set by the Brain while the run has no sandbox because the
 * platform did not provide one (refused the create, never scheduled it, ...),
 * and cleared once a sandbox is running. A run that ended on its restart budget
 * with that set ended because it never got a sandbox, and says which way; one
 * that reached its deadline while every create was failing says
 * `sandbox_create_failed`, as a task run does.
 */
export function appRunCauseOf(lastExit: Record<string, unknown> | null): AppRunCause {
  if (!lastExit) return "no_exit_record";
  const sandboxReason = str(lastExit.sandbox_reason);
  switch (lastExit.cause) {
    case "exit": return "exited";
    case "cancelled": return "cancelled";
    case "row_terminal": return "task_closed";
    case "start_failed": return "start_failed";
    case "deadline": return sandboxReason === "sandbox_create_failed" ? "sandbox_create_failed" : "deadline";
    case "restarts_exhausted":
    case "sandbox_lost":
      if (sandboxReason) return SANDBOX_CAUSE_OF[sandboxReason] ?? "sandbox_failed";
      return "restarts_exhausted";
    default: return "no_exit_record";
  }
}

/** Masked, on one line, then cut: masking first, so a cut never leaves part of a secret behind. */
export function appRunErrorText(raw: unknown): string | null {
  const text = str(raw);
  if (text === null) return null;
  const masked = redactSecrets(text).text.replace(/(Bearer\s+)[^\s"',;]+/gi, "$1<redacted>");
  // eslint-disable-next-line no-control-regex
  const line = masked.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!line) return null;
  return line.length > APP_RUN_ERROR_MAX ? `${line.slice(0, APP_RUN_ERROR_MAX - 1)}…` : line;
}

/** The outcome of an ended run; null while it is not ended. */
export function appRunOutcomeOf(state: string, lastExit: Record<string, unknown> | null): AppRunOutcomeView | null {
  if (state !== "ended") return null;
  const cause = appRunCauseOf(lastExit);
  const rc = lastExit?.returncode;
  return {
    cause,
    returncode: typeof rc === "number" && Number.isInteger(rc) ? rc : null,
    final: lastExit?.final === true,
    error: appRunErrorText(cause.startsWith("sandbox_") ? lastExit?.sandbox_message : lastExit?.error),
  };
}

/**
 * The run's `last_exit` as {@link AppRunStatus.last_exit}: its cause, when, and the
 * application's return code. Free text on the row (`error`, `stop_reason`, the
 * platform's words) is never part of it.
 *
 * Null when the application has not stopped yet. The one record the Brain writes
 * before that is the carrier of a sandbox create that keeps failing (cause
 * `sandbox_lost` with neither a restart nor a platform loss counted; every other
 * `sandbox_lost` the Brain writes counts one of them): the run has had no sandbox,
 * so nothing has stopped.
 */
export function appRunLastExitOf(lastExit: Record<string, unknown> | null, restarts: number): AppRunLastExitView | null {
  if (!lastExit) return null;
  const cause = typeof lastExit.cause === "string" ? EXIT_CAUSE_OF[lastExit.cause] : undefined;
  if (!cause) return null;
  const losses = lastExit.platform_losses;
  if (cause === "sandbox_lost" && restarts === 0 && !(typeof losses === "number" && losses > 0)) return null;
  const at = typeof lastExit.at === "string" ? Date.parse(lastExit.at) : NaN;
  if (!Number.isFinite(at)) return null;
  const rc = lastExit.returncode;
  return {
    returncode: typeof rc === "number" && Number.isInteger(rc) ? rc : null,
    at: new Date(at).toISOString(),
    cause,
  };
}

interface StatusRow {
  task_id: string;
  state: string;
  restarts: number | string | null;
  last_exit: Record<string, unknown> | null;
  sandbox_workload_id: string | null;
  sandbox_state: string | null;
  sandbox_since: Date | string | null;
  manifest_digest?: string | null;
  /** The stored manifest, read only for a row with no `manifest_digest`. */
  manifest_undigested?: unknown;
}

function manifestDigestOf(row: StatusRow): string | null {
  if (typeof row.manifest_digest === "string" && row.manifest_digest !== "") return row.manifest_digest;
  if (row.manifest_undigested === null || typeof row.manifest_undigested !== "object") return null;
  return digestOf(row.manifest_undigested);
}

/** A count as stored (an int column, or a number in `last_exit`); 0 for anything that is not a positive whole number. */
function count(v: unknown): number {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : 0;
}

export function appRunStatusOf(row: StatusRow): AppRunStatus {
  const since = row.sandbox_since instanceof Date ? row.sandbox_since.toISOString() : row.sandbox_since ?? null;
  const counted = count(row.restarts);
  // The Brain writes the count as a number; nothing else in `last_exit` is read as one.
  const lossesRaw = row.last_exit?.platform_losses;
  const losses = typeof lossesRaw === "number" ? count(lossesRaw) : 0;
  return {
    sandbox: {
      state: sandboxStateOf(row.sandbox_state, row.state),
      workload_id: row.sandbox_workload_id ?? "",
      since,
    },
    restarts: counted + losses,
    crash_restarts: counted,
    platform_losses: losses,
    last_exit: appRunLastExitOf(row.last_exit, counted),
    outcome: appRunOutcomeOf(row.state, row.last_exit),
    manifest_digest: manifestDigestOf(row),
    cleanup: appRunCleanupOf(row.state, row.last_exit),
  };
}

/**
 * The status of each of `taskIds` that is an app run, by task id. Asks nothing when
 * the list is empty, so a deployment without app runs (and possibly without the
 * table) is never touched by it.
 */
export async function readAppRunStatuses(taskIds: readonly string[]): Promise<Map<string, AppRunStatus>> {
  const out = new Map<string, AppRunStatus>();
  if (taskIds.length === 0) return out;
  for (const row of await statusRows(taskIds)) out.set(row.task_id, appRunStatusOf(row));
  return out;
}

const STATUS_SQL = (laterColumns: string) =>
  `SELECT task_id, state, restarts, last_exit, sandbox_workload_id, ${laterColumns}
     FROM claw_app_runs WHERE task_id = ANY($1::text[])`;

/**
 * The rows, on any database the API starts on. With APP_RUNS_ENABLED off the schema
 * guard only warns about a missing app-run column or table, and a read of a task or
 * a run must not fail on it: without the sandbox columns the state is read from the
 * run's (as for a row written before them), without the digest column the manifest
 * is digested, and without the table there is no status.
 */
async function statusRows(taskIds: readonly string[]): Promise<StatusRow[]> {
  const params = [[...taskIds]];
  try {
    return (await db.query(STATUS_SQL(
      "sandbox_state, sandbox_since, manifest_digest, CASE WHEN manifest_digest IS NULL THEN manifest END AS manifest_undigested",
    ), params)).rows as StatusRow[];
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (code === "42P01") return [];
    if (code !== "42703") throw err;
    return (await db.query(STATUS_SQL(
      "NULL::text AS sandbox_state, NULL::timestamptz AS sandbox_since, NULL::text AS manifest_digest, manifest AS manifest_undigested",
    ), params)).rows as StatusRow[];
  }
}
