// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The AppRunner: runs a hosted application as a task of mode `app`
 * (hosted-app design §5.3.2).
 *
 * `reconcile()` is the whole machine. Called every few seconds under the run's
 * lease, it reads the run's row, looks at the sandbox and the process, and makes
 * at most one move. It keeps nothing that matters in memory: the state, the
 * restart count, the state directory and the sandbox id are in `claw_app_runs`,
 * so a Brain that takes the run over runs the same `reconcile()` and carries on.
 *
 *   provisioning -> starting -> running -> finishing -> ended
 *                       ^           |
 *                       +-restarting+      (process exited without `final`)
 *   a lost sandbox, in any state, goes back to provisioning, unless `exit.json` (read
 *   through a small reader sandbox) says the app already ended; it counts as a restart
 *   only when the application's own container failed ({@link platformLoss})
 *
 * Three rules carry the safety of it, each of them in one place:
 *
 *  - The restart decision reads `exit.json` `final` and nothing else
 *    ({@link AppRunner.onProcessExit}). `final: true` ends the run, whatever the
 *    return code, and is never restarted; a missing `final` restarts while
 *    `restarts < max_restarts` and ends the run as failed after that. A read that
 *    could not be made is not "no `final`": the tick ends and tries again.
 *  - A restart is always counted before it is acted on, and the count is bounded
 *    by `max_restarts` on every road into provisioning or restarting
 *    ({@link AppRunner.countedRestart}). A sandbox the platform took away (its node
 *    lost, the site out of nodes) is not the application failing and does not spend
 *    `max_restarts` (a manifest with `max_restarts` 0 is still never started again);
 *    those losses have their own, larger bound
 *    ({@link PLATFORM_LOSSES_MAX}), so a site that never comes back still ends the run.
 *  - A second process is never started beside a live one: ticks do not overlap,
 *    the probe runs before every start, and the start command checks again inside
 *    the sandbox ({@link startCommand}).
 *
 * Ending from outside the machine (hosted-app design §5.3.2, "any state -> finishing"):
 * a cancel, a deleted session and a run past `limits.max_runtime_sec` all go to
 * `finishing`, whose step 1 sends SIGTERM to the application and waits up to
 * `stop_grace_sec` for it to exit, so an application that writes `final` within
 * the grace keeps its own result. The wait spans ticks and its start is on the
 * row (`last_exit.stop_at`), as is every finished step (`last_exit.finish_done`):
 * a Brain that takes a finishing run over carries on instead of starting over.
 *
 * Seams for work that is not in this change are the optional members of
 * {@link AppRunnerSeams}: event tailing and MCP registration.
 */
import pino from "pino";
import { APP_MANIFEST_DEFAULTS, APP_MAX_STOP_GRACE_SEC, type AppManifestV1, type AppSandboxRole, type SandboxSpecCreate } from "@claw/protocol";
import type {
  SandboxExecOptions, SandboxExecResult, SandboxInstance, SandboxStatus,
} from "../sandbox/provider.js";
import { oneLineText, provisionTerminalOf } from "../sandbox/errors.js";
import { classifySandboxFailure } from "../sandbox/reaper.js";
import type { AppSandbox, AppSandboxEnsureOptions, AppSandboxRun } from "./app-sandbox.js";
import { appStartEnv } from "./app-sandbox.js";
import {
  AppRunWriteRefused, runClosedForUser,
  type AppLastExit, type AppRunPatch, type AppRunRecord, type AppRunState, type AppRunStore,
} from "./app-run-store.js";
import {
  BOOTSTRAP_FILE_MODES, EXIT_ABSENT, INPUT_FILE, INPUT_FILE_MODES, LOG_FILE, STATE_DIR_NO_USER_DATA, USER_DATA_DIR_NOT_CREATED, buildAppEnv,
  needsUserDataPath, USER_ID_CARRIER,
  expandStateDirCommand, generationTag, isUsableStateDir, killCommand, parseProbe, probeCommand, readExitCodeCommand, readExitCommand, scrub, secretValuesOf, startCommand,
  stopCommand, unservedSecretOverrides, writeFileCommand,
  type FileModes, type ProbeVerdict,
} from "./app-env.js";

const logger = pino({ name: "app-runner" });

export const RECONCILE_INTERVAL_MS = 5_000;
/** How often a running app's grant is looked up again. Takeover still checks on its first tick. */
export const GRANT_INSPECT_INTERVAL_MS = 60_000;
/** How long the `ended` announcement is waited for before the run goes on without it. */
export const STATUS_PUBLISH_TIMEOUT_MS = 5_000;
const EXEC_TIMEOUT = "30s";
/** Consecutive failed launches in one sandbox before it counts as the application failing. */
const START_FAILURES_BEFORE_RESTART = 3;
/** Consecutive unreadable `exit.json` reads before it is taken as having no `final`. */
const UNPARSEABLE_EXIT_READS = 3;
/** Consecutive failed looks at shared storage after a lost sandbox before the loss is counted without one. */
const LOST_SANDBOX_LOOKS = 3;
/**
 * Sandboxes the platform may take from one run before the run gives up on it.
 *
 * Losses the platform causes are not the application's restarts: a site outage
 * that downs node after node (134 of 219 nodes down, then none usable)
 * moved one app about six times in an hour and spent its whole `max_restarts`
 * without the application ever failing. This bound is only there so a run whose
 * sandbox can never be kept (a site that does not come back, no deadline set) still
 * ends. A wait for a node that runs out is one loss, and that wait is long (the
 * start ceiling, 15 minutes, or the queue ceiling), so 24 covers hours of outage.
 */
export const PLATFORM_LOSSES_MAX = 24;

/**
 * The provisioning and sandbox endings that say the platform could not give the
 * run a sandbox or keep it: no node took it, the queue or start ceiling ran out,
 * SaFE could not be read, the workload vanished or ended with no failure of its
 * container named. Everything else (a container that failed, envd exiting, the
 * sandbox's own TTL, a container that exited before ready) may be the
 * application or its image, and still counts against `max_restarts`.
 */
const PLATFORM_LOSS_REASONS: ReadonlySet<string> = new Set([
  "sandbox_unschedulable",
  "sandbox_pending_timeout",
  "sandbox_start_timeout",
  "sandbox_status_unreadable",
  "sandbox_gone",
  "sandbox_workload_terminal",
]);

/**
 * Whether a lost sandbox was the platform's doing rather than the application's.
 * `reason` is the stable sandbox reason (absent from SaFE reads as `sandbox_gone`, a
 * terminal workload with no reason as `sandbox_workload_terminal`); `disrupted` is
 * SaFE saying a disruption (node lost, eviction, preemption) took the pod away,
 * which wins over whatever the container's exit looked like.
 */
export function platformLoss(reason: string | undefined, disrupted = false): boolean {
  if (disrupted) return true;
  return PLATFORM_LOSS_REASONS.has(reason ?? "sandbox_workload_terminal");
}
/** Attempts at each finishing step before it is given up on, so a run is never held open for ever. */
const FINISH_STEP_ATTEMPTS = 5;
/** Consecutive failed ticks, with the store or SaFE unreachable, before finishNow gives up. */
const FINISH_NOW_MAX_FAILURES = 60;
const TEXT_MAX = 300;
/** Hard ceiling on the SIGTERM grace (the API's deadline backstop waits it out too). */
export const MAX_STOP_GRACE_SEC = APP_MAX_STOP_GRACE_SEC;
/**
 * The SIGTERM grace of a run whose session was deleted, whatever the manifest asks for.
 *
 * The grace is there so an application can write its own `final` result, and a
 * deleted session has nobody left to read one: its task is closed and hidden the
 * moment the delete commits. What the full grace (900 s by default) bought instead
 * was fifteen minutes of a live grant and its GPU sandboxes after the delete,
 * as measured. Short enough that the holder finishes inside the lease it
 * still has -- the API renews no lease on a task the delete has closed, and the
 * last renewal can be one heartbeat old -- so the finish does not wait for the
 * sweeper to hand it to another Brain.
 */
export const SESSION_DELETED_STOP_GRACE_SEC = 15;

// ---------------------------------------------------------------------------
// Ports
// ---------------------------------------------------------------------------

/** What the grant hooks are told about a run. */
export interface AppGrantRun {
  runId: string;
  sessionId: string;
  grantId: string | null;
  manifest: AppManifestV1;
  userId?: string;
  platformKey?: string;
  workspaceId?: string | null;
  limits?: Record<string, unknown> | null;
  expiresAt?: string | null;
  /** The sandbox spec admission stored, including the resolved image. */
  sandboxSpec?: SandboxSpecCreate | null;
  /** The lease epoch this worker holds, quoted when the API signs. */
  claimCount?: number;
}

/** What a grant adds to the application's environment. */
export interface AppGrantEnv {
  keys?: Partial<Record<AppSandboxRole, string>>;
  limits?: Record<string, unknown>;
  /** Injected under the fixed name `E2B_API_URL`. */
  e2bApiUrl?: string;
  /** Injected under the fixed name `E2B_SANDBOX_URL`. */
  e2bSandboxUrl?: string;
}

/**
 * Grant hook points (sandbox-layering #4). `env` runs at `starting`, `revoke`
 * at `finishing` step 3; both default to doing nothing. `issue` is the API's, at
 * run creation. The runner does not mint a grant id. When `inspect` says the
 * execution copy is gone and the grant was not revoked, `reissue` signs the
 * same id and the application is started again so the new keys are injected.
 * `revoke` is called
 * once per run end, and once more only if a Brain dies between the call and the
 * write that records it, so an implementation must tolerate a repeat.
 *
 * `extend` asks the grant to last until `expiresAt` (ISO time, later than the
 * grant's current expiry) and answers the time it actually granted, which may
 * be earlier than asked. It is called by {@link AppRunner.extendGrant}, never
 * for a revoked grant or a time that is not later than the current one.
 */
export interface AppGrantRunHooks {
  env(run: AppGrantRun): Promise<AppGrantEnv>;
  revoke(run: AppGrantRun): Promise<void>;
  extend(run: AppGrantRun, expiresAt: string): Promise<{ expiresAt: string }>;
  /** Whether the execution copy is still there. Absent means the runner does not check. */
  inspect?(run: AppGrantRun): Promise<"active" | "missing" | "revoked">;
  /** Sign the same grant id again after the execution copy is gone. Returns the new keys. */
  reissue?(run: AppGrantRun): Promise<{ keys: Partial<Record<AppSandboxRole, string>>; expiresAt: string }>;
}

export const noopAppGrant: AppGrantRunHooks = {
  env: async () => ({}),
  revoke: async () => undefined,
  extend: async (_run, expiresAt) => ({ expiresAt }),
};

/** What a seam is told. `instance` is null before a sandbox exists. */
export interface AppRunContext {
  record: AppRunRecord;
  instance: SandboxInstance | null;
  /** The run's store, at the epoch this worker holds the run at. */
  store: AppRunStore;
  /** The submitter's platform key: what the sandbox Router authenticates, when it does. */
  platformKey: string;
  /**
   * `text` with the run's secret values replaced; for anything that reads what the application wrote.
   * Absent until the secrets have loaded: a seam that needs it waits for it.
   */
  scrub?(text: string): string;
}

/**
 * Work that belongs to other changes, named here so each has one place to plug
 * in. None is required.
 */
export interface AppRunnerSeams {
  /** While running: read new events (C2-09). */
  tailEvents?(ctx: AppRunContext): Promise<void>;
  /** While running: register the application's MCP once it answers (C2-10). */
  registerMcp?(ctx: AppRunContext): Promise<void>;
  /** Finishing step 2: read the events that are left (C2-09). */
  drainEvents?(ctx: AppRunContext): Promise<void>;
  /** Finishing step 4: unregister the session-level MCP (C2-10). */
  unregisterMcp?(ctx: AppRunContext): Promise<void>;
  /** The run's state moved (5.7: published as `appStatus`). Best effort: a failure is logged and the machine goes on. */
  stateChanged?(record: AppRunRecord): Promise<void>;
}

/** The sandbox, as the runner uses it. The real one is {@link realAppSandbox}. */
export interface AppSandboxOps {
  /** An existing live sandbox of the run, or a new one, Running; records its id. */
  ensure(run: AppSandboxRun, opts?: AppSandboxEnsureOptions): Promise<AppSandbox>;
  /**
   * A new small sandbox with no accelerator, in the run's workspace, made only to read the run's
   * state directory (shared storage) after the run's own sandbox is gone. Never adopted as the
   * run's sandbox; the caller stops it.
   */
  reader(run: AppSandboxRun, opts?: AppSandboxEnsureOptions): Promise<AppSandbox>;
  instance(run: Pick<AppSandboxRun, "workspaceId" | "platformKey" | "sandboxSpec">, workloadId: string): SandboxInstance;
  status(inst: SandboxInstance): Promise<SandboxStatus>;
  exec(inst: SandboxInstance, command: string, timeout: string, opts?: SandboxExecOptions): Promise<SandboxExecResult>;
  stop(inst: SandboxInstance): Promise<void>;
  /** Ids of the run's live sandboxes by label, in the run's workspace, including one never recorded on the row. */
  liveIds(run: Pick<AppSandboxRun, "runId" | "workspaceId" | "sandboxSpec">, platformKey: string): Promise<string[]>;
  nodeName(workloadId: string, platformKey: string): Promise<string | null>;
  /**
   * The mount paths of the run's workspace's hostpath volumes, in the workspace's
   * order: where a `USER_DATA_PATH` SaFE did not set is derived from (see
   * `userDataPathPrelude`). Throws when the workspace could not be read for a
   * reason that may pass, which is retried; no roots, with `unreadable` saying why,
   * when the run owner's key is refused it. Absent means nothing is ever derived.
   */
  userDataRoots?(run: Pick<AppSandboxRun, "workspaceId" | "sandboxSpec">, platformKey: string): Promise<UserDataRoots>;
}

/** What {@link AppSandboxOps.userDataRoots} answers. */
export interface UserDataRoots {
  roots: string[];
  /** Why the workspace's volumes are not known, e.g. "HTTP 403"; absent when they were read. */
  unreadable?: string;
}

export interface AppRunnerDeps {
  store: AppRunStore;
  sandbox: AppSandboxOps;
  grant?: AppGrantRunHooks;
  seams?: AppRunnerSeams;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  tickMs?: number;
  statusTimeoutMs?: number;
  /** Epoch quoted to the API when it signs an extend or a reissue. */
  claimCount?: number;
  /**
   * Whether the run's session was deleted. Read only while finishing a run that
   * was ended from outside; a check that cannot answer says false, which is the
   * ordinary cancel. Absent means never deleted.
   */
  sessionDeleted?: (sessionId: string) => Promise<boolean>;
  /** The session's placement (`ExecuteRequest.placement`): node labels the run's sandboxes require. Absent: none. */
  nodeLabels?: Record<string, string>;
}

export interface AppRunOutcome {
  success: boolean;
  /** Short, free of secrets; goes into the run's failure reason. */
  reason: string;
  /** For the run's `captures` (5.3.2 finishing step 6): `session_dir` and `stop_reason`. */
  captures?: Record<string, string>;
}

/** The application ended the run as failed. Terminal: the run's row already says `ended`. */
export class AppRunFailedError extends Error {
  constructor(reason: string, readonly captures?: Record<string, string>) {
    super(reason);
    this.name = "AppRunFailedError";
  }
}

/** The state directory could not be expanded in the sandbox: a configuration fault, not a transient one. */
class StateDirError extends Error {}

/**
 * The run's failure reason when the sandbox has no user data directory and none
 * can be derived. Shown to the user, so it says what is missing.
 */
export const NO_USER_DATA_DIR_REASON =
  "the sandbox has no user data directory: USER_DATA_PATH is unset, and no hostpath volume of the workspace "
  + "is mounted in it to derive {mountPath}/users/{USER_ID} from";
/** The run's failure reason when the workspace's volumes could not be read to derive one from. */
export function workspaceUnreadableReason(why: string): string {
  return `the sandbox has no user data directory: USER_DATA_PATH is unset, and the workspace's volumes could not be read (${why}) `
    + "to derive {mountPath}/users/{USER_ID} from";
}
/** The run's failure reason when the derived user data directory could not be created. */
export const USER_DATA_DIR_NOT_CREATED_REASON =
  "the sandbox has no user data directory: USER_DATA_PATH is unset, and {mountPath}/users/{USER_ID} could not be created";

/**
 * The state directory needs `$USER_DATA_PATH` and the sandbox has none it can
 * use. Every sandbox of the same workspace answers the same, so no restart can help.
 */
class NoUserDataDirError extends StateDirError {}

export type TickResult = { done: false } | { done: true; outcome: AppRunOutcome };

export type AppRunResult =
  | { kind: "ended"; outcome: AppRunOutcome }
  /** The signal fired; the caller decides whether to {@link AppRunner.finishNow}. */
  | { kind: "aborted" }
  /** Another worker holds the run now. */
  | { kind: "superseded" };

type ExitRead =
  | { kind: "absent" }
  | { kind: "unreadable" }
  | { kind: "exit"; final: boolean; returncode: number | null; stop_reason?: string; error?: string };

const clip = (s: string): string => (s.length > TEXT_MAX ? `${s.slice(0, TEXT_MAX)}...` : s);

/** Succeeded means `exit.json` said `final` with return code 0, and nothing less. */
export function outcomeOf(exit: AppLastExit | null, stateDir: string | null = null): AppRunOutcome {
  const captures: Record<string, string> = {};
  if (stateDir) captures.session_dir = stateDir;
  const stop = exit?.stop_reason ?? (exit && exit.cause !== "exit" ? exit.cause : undefined);
  if (stop) captures.stop_reason = clip(stop);
  const withCaptures = Object.keys(captures).length > 0 ? { captures } : {};
  if (exit?.final === true && exit.returncode === 0) return { success: true, reason: "app finished", ...withCaptures };
  if (!exit) return { success: false, reason: "app run ended without an exit record", ...withCaptures };
  const detail = exit.cause === "exit"
    ? `app exited final with return code ${exit.returncode ?? "unknown"}`
    : `app run ended: ${exit.cause.replace(/_/g, " ")}`;
  let reason = exit.stop_reason ? `${detail} (${clip(exit.stop_reason)})` : detail;
  // Restarts run out for lost sandboxes and failed starts too; only a command that exited is said to have.
  if (exit.cause === "restarts_exhausted" && exit.last_cause === "exit") {
    const code = exit.returncode ?? exit.process_exit_code;
    // With no status recorded (the whole group killed, the container restarted) it is not said that the command exited.
    reason += (code === undefined
      ? "; no exit status was recorded for the last attempt"
      : `; the app's command exited with code ${code} on its last attempt`)
      + (stateDir ? `, see ${stateDir}/${LOG_FILE}` : "");
  }
  return { success: false, reason, ...withCaptures };
}

/** The runner was told to let go of the run (lease released, drain): it must not write or start anything more. */
class RunnerHalted extends Error {
  constructor() { super("app runner halted"); this.name = "RunnerHalted"; }
}

/** What a finishing step returns to say "not yet": the step is retried on the next tick. */
const STEP_PENDING = Symbol("step_pending");

/** Seconds to wait before restart number `restarts` (1-based): backoff_sec[min(n - 1, length - 1)]. */
export function backoffMs(manifest: AppManifestV1, restarts: number): number {
  const list = manifest.restart?.backoff_sec ?? [];
  if (list.length === 0) return 0;
  return list[Math.min(Math.max(restarts - 1, 0), list.length - 1)]! * 1000;
}

const maxRestarts = (m: AppManifestV1): number => m.restart?.max_restarts ?? 0;

export interface GrantExtension {
  extended: boolean;
  /** The expiry now stored, when extended. */
  expiresAt?: string;
  /** Why not, when not extended; no hook was called for `revoked`, `no_grant`, `no_expiry`, `finishing` and `not_later`. */
  reason?: "revoked" | "no_grant" | "no_expiry" | "finishing" | "not_later" | "failed";
}

export class AppRunner {
  private rec!: AppRunRecord;
  private inflight: Promise<TickResult> | null = null;
  private startFailures = 0;
  private unparseableExits = 0;
  private failedLossLooks = 0;
  /** See {@link AppRunner.userDataRoots}; null until read. */
  private roots: UserDataRoots | null = null;
  private readonly finishAttempts = new Map<string, number>();
  private readonly finishDone = new Set<string>();
  private readonly finishConfirmed = new Set<string>();
  /** Set when the signal given to `run` fires; cleared by `finishNow`, which ends the run on purpose. */
  private halted = false;
  /**
   * The signal given to `run`, and whether its abort ends the run; what a sandbox
   * `ensure` is interrupted by. Cleared by `finishNow`, whose own `ensure` (the
   * one that reads `final` from shared storage) must not be cut short by the
   * stop it is carrying out.
   */
  private ensureStop: AppSandboxEnsureOptions = {};
  /**
   * Seeded with the platform key, which is a constructor argument and needs no
   * read: it is in the set from the first moment, whatever the store does.
   */
  private secrets: string[];
  private secretsLoaded = false;
  private readonly grant: AppGrantRunHooks;
  private readonly seams: AppRunnerSeams;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly tickMs: number;
  private readonly claimCount: number;
  /** Fake-clock time before which a grant that was already seen is not looked up again. */
  private grantInspectAfter = 0;
  /** Latched once the session is seen deleted: a deletion is never undone. */
  private sessionGone = false;

  constructor(
    private readonly runId: string,
    private readonly platformKey: string,
    private readonly deps: AppRunnerDeps,
  ) {
    this.secrets = secretValuesOf({ mcpToken: "", grantKeys: {}, platformKey });
    this.grant = deps.grant ?? noopAppGrant;
    this.seams = deps.seams ?? {};
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? defaultSleep;
    this.tickMs = deps.tickMs ?? RECONCILE_INTERVAL_MS;
    this.claimCount = deps.claimCount ?? 0;
  }

  // ---- driving ------------------------------------------------------------

  /**
   * Reconcile until the run ends, the signal fires, or another worker takes the
   * run. When the signal fires (the lease is being released, the Brain is
   * draining) the runner stops for good: a tick still in flight may finish the
   * call it is in, but it writes nothing to the row and starts nothing, so the
   * Brain that takes the run over is the only one moving it.
   *
   * A tick waiting for its sandbox is not left to finish that wait: the signal
   * reaches the sandbox `ensure`, which sends no create once it has fired and
   * stops waiting at once. `reclaimOnAbort` is read when the abort is seen and
   * says what happens to a workload whose wait was cut short: true (a cancel, the
   * deadline, a terminal row) stops it; false (a drain, a lost lease) leaves it
   * for the Brain that takes the run over. Absent means true. Without this the
   * wait ran on until the workload was Running -- minutes for a queued one --
   * while the run's lease ran out under `finishNow`, which waits for the tick,
   * and the stop that followed was refused and never made.
   */
  async run(signal: AbortSignal, opts: { reclaimOnAbort?: () => boolean } = {}): Promise<AppRunResult> {
    this.halted = signal.aborted;
    this.ensureStop = { signal, ...(opts.reclaimOnAbort ? { reclaimOnAbort: opts.reclaimOnAbort } : {}) };
    const halt = (): void => { this.halted = true; };
    signal.addEventListener("abort", halt, { once: true });
    try {
      while (!signal.aborted) {
        try {
          const tick = await abortable(this.reconcile(), signal);
          if (tick === ABORTED) break;
          if (tick.done) return { kind: "ended", outcome: tick.outcome };
        } catch (err) {
          if (err instanceof RunnerHalted) break;
          if (err instanceof AppRunWriteRefused && err.superseded) return { kind: "superseded" };
          this.warnTickFailure(err);
        }
        await this.sleep(this.tickMs, signal);
      }
      return { kind: "aborted" };
    } finally {
      signal.removeEventListener("abort", halt);
    }
  }

  /**
   * One reconciliation. Ticks never overlap: a call made while one is running
   * gets that tick's answer, so two callers cannot both decide to start the app.
   */
  reconcile(): Promise<TickResult> {
    if (this.inflight) return this.inflight;
    const tick = this.tick().finally(() => { this.inflight = null; });
    this.inflight = tick;
    return tick;
  }

  /**
   * Extend the run's grant to `expiresAt`, for the run's own deadline having
   * been extended. Nothing in the app-run path moves that deadline today
   * (`limits.max_runtime_sec` counts from creation), so no caller exists yet:
   * whoever adds one calls this, and the run's own extension must not wait on
   * or fail with it (this never throws).
   *
   * Refused without calling the hook when the grant is revoked, the run is
   * finishing or ended, the grant has no expiry, `expiresAt` is
   * not a time, or it is not later than the stored expiry. A hook that throws,
   * answers something that is not a later time, or a row write that fails,
   * leaves the stored expiry as it was and is logged as a warning.
   */
  async extendGrant(expiresAt: string): Promise<GrantExtension> {
    const kept = (reason: GrantExtension["reason"]): GrantExtension => ({ extended: false, reason });
    let rec: AppRunRecord;
    try {
      rec = await this.deps.store.load(this.runId);
    } catch (err) {
      logger.warn({ runId: this.runId, err: this.safeText(err) }, "app_run.grant_extend_failed");
      return kept("failed");
    }
    const asked = Date.parse(expiresAt);
    if (rec.grant_revoked_at) return kept("revoked");
    if (!rec.grant_id) return kept("no_grant");
    // A run that is winding up has revoked (or is about to revoke) its grant: it is
    // never extended, whether or not the row has recorded the revoke yet.
    if (rec.state === "finishing" || rec.state === "ended") return kept("finishing");
    // No expiry means the grant does not lapse: any finite time would shorten it.
    if (!rec.grant_expires_at) return kept("no_expiry");
    const current = Date.parse(rec.grant_expires_at);
    if (!Number.isFinite(asked) || !(asked > current)) return kept("not_later");
    const run: AppGrantRun = this.grantRun(rec);
    try {
      const granted = await this.grant.extend(run, expiresAt);
      const at = Date.parse(granted?.expiresAt);
      if (!Number.isFinite(at) || !(at > current)) {
        logger.warn({ runId: this.runId, grantId: rec.grant_id }, "app_run.grant_extend_not_later");
        return kept("failed");
      }
      await this.deps.store.patch(this.runId, { grant_expires_at: granted.expiresAt });
      return { extended: true, expiresAt: granted.expiresAt };
    } catch (err) {
      logger.warn({ runId: this.runId, grantId: rec.grant_id, err: this.safeText(err) }, "app_run.grant_extend_failed");
      return kept("failed");
    }
  }

  /**
   * End the run now, from outside the machine: a cancel, the deadline, or a run
   * row that went terminal. Moves the row to `finishing` and drives the finishing
   * steps to `ended`, which for a cancel includes SIGTERM and the
   * `stop_grace_sec` wait (the ticks here are what poll it).
   *
   * Throws {@link AppRunWriteRefused} when another worker holds the run: this
   * one must not go on finishing what it no longer owns.
   */
  async finishNow(cause: "cancelled" | "deadline" | "row_terminal"): Promise<AppRunOutcome> {
    // A tick the caller stopped waiting for may still be running; it finishes
    // first, or its write could land on top of the one below.
    await this.inflight?.catch(() => undefined);
    this.halted = false;
    this.ensureStop = {};
    this.rec = await this.deps.store.load(this.runId);
    if (this.rec.state !== "finishing" && this.rec.state !== "ended") {
      await this.commit({ state: "finishing", last_exit: { at: this.iso(), cause, final: false, ...this.sandboxFailure() } });
    }
    for (let failures = 0; ; ) {
      try {
        const tick = await this.reconcile();
        if (tick.done) return tick.outcome;
        failures = 0;
      } catch (err) {
        // Another worker holds the run now: there is nothing left here to finish,
        // and retrying a write that cannot succeed only holds the caller.
        if (err instanceof AppRunWriteRefused && err.superseded) throw err;
        if (++failures >= FINISH_NOW_MAX_FAILURES) throw err;
        this.warnTickFailure(err);
      }
      await this.sleep(this.tickMs);
    }
  }

  /**
   * Close the run's row as ended without running the finishing steps, for a run
   * that cannot be driven at all (no platform key to reach SaFE with). Nothing
   * is stopped: the caller says so. A refusal (another worker holds the run, or it
   * already ended) is returned as false, not thrown.
   */
  async markEnded(error: string): Promise<boolean> {
    try {
      await this.commit({ state: "ended", last_exit: { at: this.iso(), cause: "start_failed", final: false, error: clip(error) } });
      return true;
    } catch (err) {
      if (err instanceof AppRunWriteRefused) return false;
      throw err;
    }
  }

  // ---- the machine --------------------------------------------------------

  private async tick(): Promise<TickResult> {
    if (this.halted) throw new RunnerHalted();
    this.rec = await this.deps.store.load(this.runId);
    await this.loadSecrets();
    if (this.pastDeadline()) {
      // Any state but the last two: the same road a cancel takes, so the
      // application gets its SIGTERM and its grace, and the grant is revoked.
      await this.move({ state: "finishing", last_exit: { at: this.iso(), cause: "deadline", final: false, ...this.sandboxFailure() } }, this.rec.state);
      return { done: false };
    }
    const held = await this.ensureGrantCopy();
    if (held) return held;
    switch (this.rec.state) {
      case "provisioning": return this.inProvisioning();
      case "starting": return this.inStarting();
      case "running": return this.inRunning();
      case "restarting": return this.inRestarting();
      case "finishing": return this.inFinishing();
      case "ended": return { done: true, outcome: outcomeOf(this.rec.last_exit, this.rec.state_dir) };
    }
  }

  /**
   * Keep the execution copy of the grant. A live copy is left alone, and looked
   * up again only every {@link GRANT_INSPECT_INTERVAL_MS} once the app is running.
   * A missing one is signed again under the same id, and the new keys and the
   * restart mark are written together. The application is then started again
   * without spending a restart and without treating its exit as final.
   * A revoked grant is not signed.
   */
  private async ensureGrantCopy(): Promise<TickResult | null> {
    if (this.rec.state === "finishing" || this.rec.state === "ended") return null;
    if (this.rec.last_exit?.grant_restart === true) return this.driveGrantRestart();
    if (!this.grant.inspect || !this.grant.reissue || !this.rec.grant_id || this.rec.grant_revoked_at) return null;
    if (this.grantInspectAfter > this.now()) return null;
    let presence: "active" | "missing" | "revoked";
    try {
      presence = await this.grant.inspect(this.grantRun());
    } catch (err) {
      this.grantInspectAfter = this.now() + GRANT_INSPECT_INTERVAL_MS;
      logger.warn({ runId: this.runId, grantId: this.rec.grant_id, err: this.safeText(err) }, "app_run.grant_inspect_failed");
      return null;
    }
    if (presence !== "missing") {
      if (presence === "active" && (this.rec.state === "running" || this.rec.state === "restarting")) {
        this.grantInspectAfter = this.now() + GRANT_INSPECT_INTERVAL_MS;
      }
      return null;
    }
    try {
      const issued = await this.grant.reissue(this.grantRun());
      const last = this.rec.last_exit ?? { at: this.iso(), cause: "exit" as const, final: false };
      await this.move({ grant_keys: issued.keys, last_exit: { ...last, grant_restart: true } });
      this.secretsLoaded = false;
    } catch (err) {
      this.grantInspectAfter = this.now() + GRANT_INSPECT_INTERVAL_MS;
      logger.warn({ runId: this.runId, grantId: this.rec.grant_id, err: this.safeText(err) }, "app_run.grant_reissue_failed");
      return null;
    }
    return this.driveGrantRestart();
  }

  /**
   * Stop the application after a re-issue, then start it again on the same
   * generation budget. The stop is not an application failure: `final` in the
   * exit record is the application's answer to SIGTERM, not a completed run.
   * A sandbox that is already gone is handled by the ordinary lost-sandbox road.
   */
  private async driveGrantRestart(): Promise<TickResult | null> {
    const inst = this.instance();
    const stateDir = this.rec.state_dir;
    if (!inst || !stateDir || this.rec.state === "provisioning") {
      await this.clearGrantRestart();
      return null;
    }
    if (await this.sandboxGone(inst)) {
      await this.clearGrantRestart();
      return null;
    }
    let verdict = await this.probe(inst, stateDir);
    if (verdict === "alive") {
      const sentAt = Date.parse(this.rec.last_exit?.stop_at ?? "");
      if (!Number.isFinite(sentAt)) {
        await this.sendTerm(inst, stateDir);
        await this.move({ last_exit: { ...this.rec.last_exit!, stop_at: this.iso(), grant_restart: true } });
      } else if (this.now() >= sentAt + this.stopGraceMs()) {
        await this.deps.sandbox.exec(inst, killCommand(stateDir, this.tag()), EXEC_TIMEOUT, { untracked: true });
      }
      verdict = await this.probe(inst, stateDir);
    }
    if (verdict !== "dead" && verdict !== "none") return { done: false };
    return this.launch(inst, stateDir, { replace: true });
  }

  /** True when SaFE says the workload is terminal or absent. An unreadable status is not gone. */
  private async sandboxGone(inst: SandboxInstance): Promise<boolean> {
    try {
      const status = await this.deps.sandbox.status(inst);
      return status.state === "terminal" || status.state === "absent";
    } catch {
      return false;
    }
  }

  private stopGraceMs(): number {
    return Math.min(this.rec.manifest.stop_grace_sec ?? APP_MANIFEST_DEFAULTS.stop_grace_sec, MAX_STOP_GRACE_SEC) * 1000;
  }

  /** Drop the re-issue mark so the ordinary restart path can move the run. */
  private async clearGrantRestart(): Promise<void> {
    if (this.rec.last_exit?.grant_restart !== true) return;
    const last: AppLastExit = { ...this.rec.last_exit };
    delete last.grant_restart;
    delete last.stop_at;
    await this.move({ last_exit: last });
  }

  /** The grant hooks' view of the current row, including what a re-issue needs. */
  private grantRun(rec: AppRunRecord = this.rec): AppGrantRun {
    const run: AppGrantRun = {
      runId: this.runId,
      sessionId: rec.session_id,
      grantId: rec.grant_id,
      manifest: rec.manifest,
    };
    if (rec.user_id) run.userId = rec.user_id;
    if (this.platformKey) run.platformKey = this.platformKey;
    if (rec.workspace_id) run.workspaceId = rec.workspace_id;
    if (rec.grant_limits) run.limits = rec.grant_limits;
    if (rec.grant_expires_at) run.expiresAt = rec.grant_expires_at;
    if (rec.sandbox_spec) run.sandboxSpec = rec.sandbox_spec;
    if (this.claimCount > 0) run.claimCount = this.claimCount;
    return run;
  }

  /**
   * The run's time limit counts from its creation, so a takeover keeps the same
   * deadline. The limit is the one admitted (the smaller of the manifest's and the
   * request's grant, the task's `deadline_at`), or the manifest's for a run that has
   * none recorded.
   */
  private pastDeadline(): boolean {
    if (this.rec.state === "finishing" || this.rec.state === "ended") return false;
    const max = this.rec.max_runtime_sec ?? this.rec.manifest.limits?.max_runtime_sec;
    if (typeof max !== "number" || !(max > 0)) return false;
    const created = Date.parse(this.rec.created_at);
    return Number.isFinite(created) && this.now() >= created + max * 1000;
  }

  /**
   * The run's secret values, for scrubbing what this worker logs and stores. Not
   * only at launch: a worker that takes over a run already running, or restarts,
   * never launches, and would print an application's error text unscrubbed. A
   * failure is not fatal (the tick goes on, the next one asks again).
   */
  private async loadSecrets(): Promise<void> {
    if (this.secretsLoaded) return;
    try {
      const stored = await this.deps.store.secrets(this.runId);
      // A set that lacks the values the manifest's placeholders stand for is not complete: it is not marked loaded, so no text of the
      // application goes out as if it were scrubbed, until an API that serves them answers.
      const unserved = unservedSecretOverrides(this.rec.manifest.env, stored.override_env, this.runId);
      if (unserved.length > 0) throw new Error(`no value served for the secret override(s) ${unserved.join(", ")}`);
      this.secrets = secretValuesOf({
        mcpToken: stored.mcp_token, grantKeys: stored.grant_keys ?? {}, overrideEnv: stored.override_env ?? undefined, platformKey: this.platformKey,
      });
      this.secretsLoaded = true;
    } catch (err) {
      logger.warn({ runId: this.runId, err: clip(scrub(err instanceof Error ? err.message : String(err), this.secrets)) }, "app_run.secrets_unavailable_for_scrub");
    }
  }

  private async inProvisioning(): Promise<TickResult> {
    // A run its user has cancelled, or whose session is gone, gets no sandbox:
    // whatever stopped it is about to finish it, and a sandbox made now would be
    // one more thing to stop -- or, on a Brain that took the run over, the only
    // thing left running.
    if (await this.closedBeforeCreate()) return { done: false };
    let sandbox: AppSandbox;
    try {
      sandbox = await this.deps.sandbox.ensure(this.sandboxRun(), this.ensureStop);
    } catch (err) {
      // A workload that ended while it was being created is a lost sandbox; any
      // other failure (SaFE unreachable) is transient and the next tick retries,
      // which cannot duplicate a sandbox because ensure adopts a live one.
      const terminal = provisionTerminalOf(err);
      // A wait the run's own stop cut short is not a sandbox the platform failed to
      // give: it is never counted (with no restart left that would end the run as
      // `restarts_exhausted` before the cancel or deadline that stopped it is written).
      // The stop is what finishes the run (`finishNow`).
      if (terminal?.reason === "sandbox_wait_interrupted") throw err;
      if (terminal) {
        logger.warn({ runId: this.runId, reason: terminal.reason }, "app_run.sandbox_not_provisioned");
        return this.countedRestart(
          "sandbox_lost", undefined, platformLoss(terminal.reason), this.sandboxFailureOf(terminal.reason, terminal.message),
        );
      }
      // A create the platform failed (a 5xx, no answer) is retried on the next tick
      // and never counted; it is recorded, so a run that reaches its deadline still
      // waiting says that is why. Recorded once, not on every failing tick.
      const message = err instanceof Error ? err.message : String(err);
      if (classifySandboxFailure(message) === "sandbox_create_failed" && this.rec.last_exit?.sandbox_reason !== "sandbox_create_failed") {
        const last = this.rec.last_exit ?? { at: this.iso(), cause: "sandbox_lost" as const, final: false };
        await this.move({ last_exit: { ...last, ...this.sandboxFailureOf("sandbox_create_failed", message) } }, "provisioning");
      }
      throw err;
    }
    // The sandbox is Running: whatever kept the run from one before is over.
    const last = this.rec.last_exit;
    const cleared = last && (last.sandbox_reason !== undefined || last.sandbox_message !== undefined)
      ? { last_exit: withoutSandboxFailure(last) } : {};
    await this.move({ state: "starting", sandbox_workload_id: sandbox.workloadId, ...cleared }, "provisioning");
    return { done: false };
  }

  /** The provisioning failure to record on `last_exit`: the code and what the platform said, scrubbed and bounded. */
  private sandboxFailureOf(reason: string, message: unknown): Pick<AppLastExit, "sandbox_reason" | "sandbox_message"> {
    const said = oneLineText(this.scrubbed(String(message ?? "")), TEXT_MAX);
    return { sandbox_reason: reason, ...(said ? { sandbox_message: said } : {}) };
  }

  /** The provisioning failure on the row, carried into an ending made while the run is still waiting for a sandbox. */
  private sandboxFailure(): Pick<AppLastExit, "sandbox_reason" | "sandbox_message"> {
    const last = this.rec?.last_exit;
    if (this.rec?.state !== "provisioning" || !last?.sandbox_reason) return {};
    return { sandbox_reason: last.sandbox_reason, ...(last.sandbox_message ? { sandbox_message: last.sandbox_message } : {}) };
  }

  private async inStarting(): Promise<TickResult> {
    const lost = await this.sandboxLost();
    if (lost) return lost;
    const inst = this.instance()!;
    let stateDir: string;
    try {
      stateDir = await this.ensureStateDir(inst);
    } catch (err) {
      // No user data directory is a property of the workspace, not of this attempt:
      // the run ends now, saying so, rather than spend its restarts and their backoff
      // on asking again (measured: nine refusals, then a backoff that held
      // the task in executing, with no error, until it was cancelled).
      if (err instanceof NoUserDataDirError) return this.endWithoutUserDataDir(err.message);
      // Any other directory that cannot be expanded is counted like a launch that
      // keeps failing, so the run reaches the restart bound and ends instead of
      // sitting in starting for ever. A transport failure (the exec itself) is not
      // this, and is retried.
      if (err instanceof StateDirError) return this.onStartFailure(err);
      throw err;
    }
    const verdict = await this.probe(inst, stateDir);
    if (verdict === "alive") {
      this.startFailures = 0;
      await this.move({ state: "running" }, "starting");
    } else if (verdict === "dead") {
      return this.onProcessExit(inst, stateDir);
    } else if (verdict === "none") {
      return this.launch(inst, stateDir);
    }
    return { done: false };
  }

  private async inRunning(): Promise<TickResult> {
    const lost = await this.sandboxLost();
    if (lost) return lost;
    const inst = this.instance()!;
    const stateDir = this.rec.state_dir;
    if (!stateDir) {
      await this.move({ state: "starting" }, "running");
      return { done: false };
    }
    const verdict = await this.probe(inst, stateDir);
    if (verdict === "dead") return this.onProcessExit(inst, stateDir);
    if (verdict === "none") {
      // Nothing was started for this generation: back to starting, which starts it.
      await this.move({ state: "starting" }, "running");
      return { done: false };
    }
    if (verdict === "alive") await this.runningSeams(this.seamContext(inst));
    return { done: false };
  }

  private async inRestarting(): Promise<TickResult> {
    const lost = await this.sandboxLost();
    if (lost) return lost;
    const exitedAt = Date.parse(this.rec.last_exit?.at ?? "");
    const wait = backoffMs(this.rec.manifest, this.rec.restarts);
    if (Number.isFinite(exitedAt) && this.now() < exitedAt + wait) return { done: false };
    await this.move({ state: "starting" }, "restarting");
    return { done: false };
  }

  // ---- starting -----------------------------------------------------------

  /** Expand `state_dir` inside the sandbox once and keep the result on the row. */
  private async ensureStateDir(inst: SandboxInstance): Promise<string> {
    if (this.rec.state_dir) return this.rec.state_dir;
    const { roots, unreadable } = await this.userDataRoots();
    const r = await this.deps.sandbox.exec(
      inst, expandStateDirCommand(this.rec.manifest.state_dir, this.runId, roots), EXEC_TIMEOUT, { untracked: true },
    );
    if (r.exitCode === STATE_DIR_NO_USER_DATA) {
      throw new NoUserDataDirError(unreadable ? workspaceUnreadableReason(unreadable) : NO_USER_DATA_DIR_REASON);
    }
    if (r.exitCode === USER_DATA_DIR_NOT_CREATED) throw new NoUserDataDirError(USER_DATA_DIR_NOT_CREATED_REASON);
    const dir = r.stdout.trim();
    if (r.exitCode !== 0 || !isUsableStateDir(dir)) {
      throw new StateDirError(`state_dir could not be expanded in the sandbox (exit ${r.exitCode})`);
    }
    this.rec = await this.deps.store.patch(this.runId, { state_dir: dir });
    return dir;
  }

  private async probe(inst: SandboxInstance, stateDir: string): Promise<ProbeVerdict | "unknown"> {
    try {
      const r = await this.deps.sandbox.exec(inst, probeCommand(stateDir, this.tag()), EXEC_TIMEOUT, { untracked: true });
      // Anything but a clear answer is "unknown", which changes nothing: "could
      // not look" is never read as "dead" (a restart) or "none" (a second start).
      return r.exitCode === 0 ? (parseProbe(r.stdout) ?? "unknown") : "unknown";
    } catch (err) {
      logger.warn({ runId: this.runId, err: this.safeText(err) }, "app_run.probe_failed");
      return "unknown";
    }
  }

  private async launch(inst: SandboxInstance, stateDir: string, opts?: { replace?: boolean }): Promise<TickResult> {
    // A run whose application already finished must not be started again. This
    // is how a sandbox lost right after `final` ends the run instead of
    // repeating it: the state directory outlives the sandbox.
    // A grant re-issue is the exception: the exit record is the application's
    // answer to the SIGTERM that was sent so the new keys could be injected.
    if (!opts?.replace) {
      const prior = await this.readExit(inst, stateDir);
      if (prior.kind === "unreadable") return { done: false };
      if (prior.kind === "exit" && prior.final) return this.finishFromExit(prior);
      if (this.rec.last_exit?.recovery === true) {
        // The budget was spent when the sandbox went, and nothing final is there:
        // the run ends as the failure it was already going to be.
        await this.move({ state: "finishing", last_exit: { at: this.iso(), cause: "restarts_exhausted", final: false } });
        return { done: false };
      }
    }

    // The environment comes from the platform (the API's secrets, the grant
    // service, SaFE): a failure there is the platform's, not the application's. It
    // is thrown, so the tick fails and the next one tries again, and it never
    // counts toward the restart budget.
    const env = await this.applicationEnv(stateDir);
    const { roots } = await this.userDataRoots();
    try {
      this.assertActive();
      await this.writeFiles(inst, stateDir, roots);
      this.assertActive();
      await this.startApplication(inst, stateDir, env, roots);
    } catch (err) {
      if (err instanceof RunnerHalted) throw err;
      if (opts?.replace) {
        logger.warn({ runId: this.runId, err: this.safeText(err) }, "app_run.grant_restart_failed");
        return { done: false };
      }
      if (err instanceof NoUserDataDirError) return this.endWithoutUserDataDir(err.message);
      return this.onStartFailure(err);
    }
    this.startFailures = 0;
    if (opts?.replace) await this.clearGrantRestart();
    logger.info({ runId: this.runId, workloadId: this.rec.sandbox_workload_id, restarts: this.rec.restarts }, "app_run.started");
    return { done: false };
  }

  /** `input.json`, the bootstrap file, and (in the start command) the events directory. */
  private async writeFiles(inst: SandboxInstance, stateDir: string, roots: readonly string[]): Promise<void> {
    const put = async (rel: string, content: Buffer, modes: FileModes): Promise<void> => {
      this.assertActive();
      const r = await this.deps.sandbox.exec(
        inst, writeFileCommand(`${stateDir}/${rel}`, modes, roots), EXEC_TIMEOUT,
        { untracked: true, env: { CLAW_FILE_B64: content.toString("base64") } },
      );
      // Exit 5 comes only from the derivation, which is there only when roots are.
      if (r.exitCode === USER_DATA_DIR_NOT_CREATED && roots.length > 0) throw new NoUserDataDirError(USER_DATA_DIR_NOT_CREATED_REASON);
      if (r.exitCode !== 0) throw new Error(`writing ${rel} failed (exit ${r.exitCode})`);
    };
    await put(INPUT_FILE, Buffer.from(JSON.stringify(this.rec.input), "utf8"), INPUT_FILE_MODES);
    const bootstrap = this.rec.manifest.bootstrap;
    if (bootstrap) await put(bootstrap.file, Buffer.from(bootstrap.content_b64, "base64"), BOOTSTRAP_FILE_MODES);
  }

  private async startApplication(
    inst: SandboxInstance, stateDir: string, env: Record<string, string>, roots: readonly string[],
  ): Promise<void> {
    // The lookups above can outlast the signal; a runner told to let go starts nothing.
    this.assertActive();
    // Credentials ride with the start command, never in the workload (see
    // appSandboxEnv): the spec's own, and the model credential laid last.
    const startEnv = appStartEnv(this.rec.sandbox_spec, env, this.platformKey);
    // The derivation reads USER_ID, which must be the sandbox's own (SaFE's, as the state
    // directory was expanded with), never one the manifest's env lays over it: that would
    // point the application at another user's directory. The application's own USER_ID
    // rides under another name and is restored after the derivation (startCommand).
    if (roots.length > 0 && startEnv.USER_ID !== undefined) {
      startEnv[USER_ID_CARRIER] = startEnv.USER_ID;
      delete startEnv.USER_ID;
    }
    const r = await this.deps.sandbox.exec(
      inst, startCommand(this.rec.manifest, stateDir, this.tag(), roots), EXEC_TIMEOUT, { env: startEnv },
    );
    if (r.exitCode === USER_DATA_DIR_NOT_CREATED && roots.length > 0) throw new NoUserDataDirError(USER_DATA_DIR_NOT_CREATED_REASON);
    if (r.exitCode !== 0) throw new Error(`start command failed (exit ${r.exitCode}): ${clip(this.scrubbed(r.stderr))}`);
  }

  private async applicationEnv(stateDir: string): Promise<Record<string, string>> {
    const rec = this.rec;
    const run: AppGrantRun = this.grantRun(rec);
    const [stored, granted, nodeName] = await Promise.all([
      this.deps.store.secrets(this.runId),
      this.grant.env(run),
      this.deps.sandbox.nodeName(rec.sandbox_workload_id!, this.platformKey).catch(() => null),
    ]);
    // A secret override's placeholder in the manifest with no value to put over it: an API that does not serve them (a replica of
    // an older release), or a row that lost them. Not started with the placeholder as the credential; the tick fails and the next
    // one asks again, like any other failure of what the platform hands over, and it does not count toward the restart budget.
    const unserved = unservedSecretOverrides(rec.manifest.env, stored.override_env, this.runId);
    if (unserved.length > 0) throw new Error(`no value served for the secret override(s) ${unserved.join(", ")}`);
    const sources = {
      runId: this.runId,
      sessionId: rec.session_id,
      createdAt: rec.created_at,
      manifest: rec.manifest,
      stateDir,
      mcpToken: stored.mcp_token,
      grantKeys: { ...(stored.grant_keys ?? {}), ...(granted.keys ?? {}) },
      overrideEnv: stored.override_env ?? undefined,
      grantLimits: granted.limits ?? rec.grant_limits,
      sandboxTemplates: rec.grant_templates,
      nodeName,
      e2bApiUrl: granted.e2bApiUrl,
      e2bSandboxUrl: granted.e2bSandboxUrl,
    };
    this.secrets = secretValuesOf({ ...sources, platformKey: this.platformKey });
    this.secretsLoaded = true;
    if (!nodeName) logger.warn({ runId: this.runId }, "app_run.node_name_unavailable");
    return buildAppEnv(sources);
  }

  /**
   * The sandbox has no user data directory: the run is finishing, as failed, with
   * the reason the user is shown. Nothing was started, so nothing is signalled;
   * finishing stops the sandbox and revokes the grant as for any other end.
   */
  private async endWithoutUserDataDir(reason: string): Promise<TickResult> {
    logger.warn({ runId: this.runId, workloadId: this.rec.sandbox_workload_id, reason }, "app_run.no_user_data_dir");
    await this.move({
      state: "finishing",
      last_exit: { at: this.iso(), cause: "start_failed", final: false, stop_reason: reason },
    }, "starting");
    return { done: false };
  }

  /**
   * Where a `USER_DATA_PATH` SaFE did not set is derived from, read once per
   * worker, and only for an application that uses the variable: any other gets no
   * roots, so its commands are exactly what they were, and SaFE is not asked. A
   * read that fails throws, so the tick fails and the next one asks again:
   * "could not read the workspace" is not "it has no volume".
   */
  private async userDataRoots(): Promise<UserDataRoots> {
    if (this.roots) return this.roots;
    const read = this.deps.sandbox.userDataRoots;
    this.roots = read && needsUserDataPath(this.rec.manifest) ? await read(this.sandboxRun(), this.platformKey) : { roots: [] };
    return this.roots;
  }

  /** A launch that keeps failing is the application failing: it takes the restart road. */
  private async onStartFailure(err: unknown): Promise<TickResult> {
    this.startFailures += 1;
    logger.warn({ runId: this.runId, attempt: this.startFailures, err: this.safeText(err) }, "app_run.start_failed");
    if (this.startFailures < START_FAILURES_BEFORE_RESTART) return { done: false };
    this.startFailures = 0;
    return this.countedRestart("start_failed");
  }

  // ---- exits and restarts -------------------------------------------------

  private async readExit(inst: SandboxInstance, stateDir: string): Promise<ExitRead> {
    let r: SandboxExecResult;
    try {
      r = await this.deps.sandbox.exec(inst, readExitCommand(stateDir), EXEC_TIMEOUT, { untracked: true });
    } catch (err) {
      logger.warn({ runId: this.runId, err: this.safeText(err) }, "app_run.exit_read_failed");
      return { kind: "unreadable" };
    }
    if (r.exitCode === EXIT_ABSENT) return { kind: "absent" };
    if (r.exitCode !== 0) return { kind: "unreadable" };
    const parsed = parseExit(r.stdout);
    if (parsed) { this.unparseableExits = 0; return parsed; }
    // A half-written file reads as garbage for a moment; a file that stays
    // garbage is, in the end, an exit without `final`.
    this.unparseableExits += 1;
    if (this.unparseableExits < UNPARSEABLE_EXIT_READS) return { kind: "unreadable" };
    this.unparseableExits = 0;
    return { kind: "absent" };
  }

  /**
   * The process is gone. THE restart decision: `exit.json` `final` and nothing else.
   */
  private async onProcessExit(inst: SandboxInstance, stateDir: string): Promise<TickResult> {
    const exit = await this.readExit(inst, stateDir);
    if (exit.kind === "unreadable") return { done: false };
    if (exit.kind === "exit" && exit.final) return this.finishFromExit(exit);
    // The application's own return code comes first; the shell's record stands in for a file that gives none.
    const last: AppLastExit = {
      ...(exit.kind === "exit" ? this.exitRecord(exit, "exit") : { at: this.iso(), cause: "exit" as const, final: false }),
      ...(exit.kind === "exit" && exit.returncode !== null ? {} : await this.readExitCode(inst, stateDir)),
    };
    return this.countedRestart("exit", last);
  }

  /** Best effort: a status that cannot be read is left unknown and does not hold the restart. */
  private async readExitCode(inst: SandboxInstance, stateDir: string): Promise<Pick<AppLastExit, "process_exit_code">> {
    try {
      const r = await this.deps.sandbox.exec(inst, readExitCodeCommand(stateDir), EXEC_TIMEOUT, { untracked: true });
      const text = r.stdout.trim();
      return r.exitCode === 0 && /^\d{1,3}$/.test(text) ? { process_exit_code: Number(text) } : {};
    } catch (err) {
      logger.warn({ runId: this.runId, err: this.safeText(err) }, "app_run.exit_code_read_failed");
      return {};
    }
  }

  private async finishFromExit(exit: Extract<ExitRead, { kind: "exit" }>, sandboxGone = false): Promise<TickResult> {
    await this.move({ state: "finishing", last_exit: { ...this.exitRecord(exit, "exit"), ...(sandboxGone ? { sandbox_gone: true as const } : {}) } });
    return { done: false };
  }

  /**
   * The one road to `restarting` or back to `provisioning`: counted, and bounded
   * by `max_restarts`. At the bound the run is finishing, as failed -- after one
   * look for a `final` that a lost sandbox may have hidden.
   *
   * `platform` (a sandbox the platform took away, see {@link platformLoss}) goes
   * back to provisioning without spending `max_restarts`, for a manifest that
   * allows restarts at all (one with `max_restarts` 0 ends, as before): it is counted in
   * `last_exit.platform_losses` instead, bounded by {@link PLATFORM_LOSSES_MAX}. The
   * count is carried on every later `last_exit` this road writes, so a takeover
   * keeps it.
   */
  private async countedRestart(
    cause: "exit" | "sandbox_lost" | "start_failed",
    last?: AppLastExit,
    platform = false,
    sandboxFailure: Pick<AppLastExit, "sandbox_reason" | "sandbox_message"> = {},
  ): Promise<TickResult> {
    const rec = this.rec;
    const losses = rec.last_exit?.platform_losses ?? 0;
    const lastExit: AppLastExit = {
      ...(last ?? { at: this.iso(), cause, final: false }),
      ...(losses > 0 ? { platform_losses: losses } : {}),
      ...sandboxFailure,
    };
    // A sandbox lost after it was Running (not a provisioning that failed): a run that
    // ends on it has no sandbox left, and says so on the move to finishing.
    const gone = cause === "sandbox_lost" && rec.state !== "provisioning" ? { sandbox_gone: true as const } : {};
    // A manifest that allows no restart (max_restarts 0, or no restart block) is never started a second time, whoever lost its
    // sandbox: it ends here as it always did. Only a run that may restart at all is spared spending one on the platform.
    if (platform && maxRestarts(rec.manifest) > 0) {
      if (losses >= PLATFORM_LOSSES_MAX) {
        await this.move({
          state: "finishing",
          last_exit: { ...lastExit, ...gone, cause: "restarts_exhausted", stop_reason: `the platform lost the app's sandbox ${losses} times` },
        });
        return { done: false };
      }
      logger.warn({ runId: this.runId, platformLosses: losses + 1, restarts: rec.restarts }, "app_run.platform_loss_not_counted");
      await this.move({
        state: "provisioning", sandbox_workload_id: null, last_exit: { ...lastExit, platform_losses: losses + 1 },
      });
      return { done: false };
    }
    if (rec.restarts >= maxRestarts(rec.manifest)) {
      // A lost sandbox has already been looked behind (`finalAfterLoss`, through a small
      // reader sandbox): no application-sized sandbox is made only to read `exit.json`.
      // The attempt's own cause is kept: `restarts_exhausted` takes its place.
      const exited = lastExit.cause === "exit" ? { last_cause: "exit" as const } : {};
      await this.move({ state: "finishing", last_exit: { ...lastExit, ...gone, ...exited, cause: "restarts_exhausted" } });
      return { done: false };
    }
    const restarts = rec.restarts + 1;
    if (cause === "exit" || cause === "start_failed") {
      await this.move({ state: "restarting", restarts, last_exit: lastExit });
    } else {
      await this.move({ state: "provisioning", restarts, sandbox_workload_id: null, last_exit: lastExit });
    }
    return { done: false };
  }

  // ---- the sandbox --------------------------------------------------------

  /**
   * Whether the sandbox is gone. Null when it is fine or cannot be told (an
   * unreadable status is not a lost sandbox: that would start a second one).
   */
  private async sandboxLost(): Promise<TickResult | null> {
    const inst = this.instance();
    if (!inst) {
      // The row says it is past provisioning and names no sandbox; go and make one.
      await this.move({ state: "provisioning" });
      return { done: false };
    }
    let status: SandboxStatus;
    try {
      status = await this.deps.sandbox.status(inst);
    } catch {
      return null;
    }
    if (status.state !== "terminal" && status.state !== "absent") return null;
    logger.warn({ runId: this.runId, workloadId: inst.id, state: status.state, reason: status.reason, disrupted: status.disrupted }, "app_run.sandbox_lost");
    // A sandbox can be lost after the application finished (its node preempted, its pod gone
    // with no exit status): `final` is on shared storage and decides, as it does for an exit.
    const exit = await this.finalAfterLoss();
    if (exit) return this.finishFromExit(exit, true);
    const reason = status.state === "absent" ? "sandbox_gone" : status.reason;
    return this.countedRestart("sandbox_lost", undefined, platformLoss(reason, status.disrupted === true));
  }

  /**
   * The run's sandbox is gone. Before that is counted as a restart (or, with the budget spent, as
   * the run failing), look in the state directory for a `final` exit through a reader sandbox.
   * Null when there is none, when the application never got a state directory, or when the run is
   * closed for its user (a cancel keeps the cancel). A look that fails throws, so the tick ends and
   * the next one looks again; after {@link LOST_SANDBOX_LOOKS} failed looks the loss is counted
   * without one, so a reader that cannot be made does not hold the run for ever.
   */
  private async finalAfterLoss(): Promise<Extract<ExitRead, { kind: "exit" }> | null> {
    const stateDir = this.rec.state_dir;
    if (!stateDir) return null;
    try {
      if (await this.closedBeforeCreate()) return null;
      const exit = await this.readThroughReader(stateDir);
      if (exit.kind === "unreadable") throw new Error("exit.json could not be read");
      this.failedLossLooks = 0;
      return exit.kind === "exit" && exit.final ? exit : null;
    } catch (err) {
      if (err instanceof RunnerHalted || err instanceof AppRunWriteRefused) throw err;
      if (++this.failedLossLooks < LOST_SANDBOX_LOOKS) throw err;
      this.failedLossLooks = 0;
      logger.warn({ runId: this.runId, err: this.safeText(err) }, "app_run.lost_sandbox_final_unread");
      return null;
    }
  }

  /** Read `exit.json` through a new reader sandbox, which is stopped whatever the read answered. */
  private async readThroughReader(stateDir: string): Promise<ExitRead> {
    this.assertActive();
    const reader = await this.deps.sandbox.reader(this.sandboxRun(), this.ensureStop);
    try {
      return await this.readExit(reader.instance, stateDir);
    } finally {
      await this.deps.sandbox.stop(reader.instance).catch((err) => {
        logger.warn({ runId: this.runId, workloadId: reader.workloadId, err: this.safeText(err) }, "app_run.reader_stop_failed");
      });
    }
  }

  /** False only when SaFE says the workload is terminal or absent; a status that cannot be read throws, and the step retries. */
  private async sandboxPresent(inst: SandboxInstance): Promise<boolean> {
    const status = await this.deps.sandbox.status(inst);
    return status.state !== "terminal" && status.state !== "absent";
  }

  private instance(): SandboxInstance | null {
    const id = this.rec.sandbox_workload_id;
    return id ? this.deps.sandbox.instance(this.sandboxRun(), id) : null;
  }

  private sandboxRun(): AppSandboxRun {
    const rec = this.rec;
    return {
      runId: this.runId,
      sessionId: rec.session_id,
      sandboxSpec: rec.sandbox_spec as AppSandboxRun["sandboxSpec"],
      workspaceId: rec.workspace_id ?? undefined,
      sandboxWorkloadId: rec.sandbox_workload_id,
      platformKey: this.platformKey,
      ...(this.deps.nodeLabels ? { nodeLabels: this.deps.nodeLabels } : {}),
    };
  }

  // ---- running ------------------------------------------------------------

  private seamContext(instance: SandboxInstance | null): AppRunContext {
    // `scrub` exists only once the run's secret values are known: a seam that reads
    // what the application wrote must not forward it while it cannot clean it.
    return {
      record: this.rec, instance, store: this.deps.store, platformKey: this.platformKey,
      ...(this.secretsLoaded ? { scrub: (text: string) => this.scrubbed(text) } : {}),
    };
  }

  private async runningSeams(ctx: AppRunContext): Promise<void> {
    for (const [name, seam] of [["tail_events", this.seams.tailEvents], ["register_mcp", this.seams.registerMcp]] as const) {
      if (!seam) continue;
      try { await seam(ctx); } catch (err) { logger.warn({ runId: this.runId, seam: name, err: this.safeText(err) }, "app_run.seam_failed"); }
    }
  }

  // ---- finishing ----------------------------------------------------------

  /**
   * The finishing steps, in the design's order. Each is retried a few ticks and
   * then given up, and each that is done is written to the row, so a Brain that
   * takes a finishing run over starts at the step the last one stopped at.
   */
  private async inFinishing(): Promise<TickResult> {
    const rec = this.rec;
    const inst = this.instance();
    const ctx = this.seamContext(inst);
    const run: AppGrantRun = this.grantRun(rec);
    const cause = rec.last_exit?.cause ?? "exit";
    const cancelled = cause === "cancelled" || cause === "deadline" || cause === "row_terminal";
    const sessionGone = cancelled && await this.sessionDeleted(rec);
    const revokeGrant = async (): Promise<void> => {
      await this.grant.revoke(run);
      // Recorded on the row as well, so extendGrant refuses it from here on (and
      // from any Brain that takes the run over). Only for a run that had a grant.
      if (rec.grant_id && !this.rec.grant_revoked_at) await this.move({ grant_revoked: true });
    };

    // A deleted session ends its run as a cancel with nobody waiting for the result:
    // the grant goes first, which takes the sandboxes made under it with it, and the
    // application gets the short grace rather than its own. A step already done is
    // not repeated, so the order can differ from a takeover's without running twice.
    if (sessionGone) await this.step("revoke_grant", revokeGrant);
    if (cancelled && !(await this.step("stop_application", () => this.stopApplication(inst, sessionGone)))) return { done: false };
    await this.step("drain_events", async () => {
      if (!this.seams.drainEvents) return;
      // A sandbox that is gone cannot be read: say what was left, do not spend the step's attempts on it.
      if (inst && !(await this.sandboxPresent(inst))) {
        logger.warn({ runId: this.runId, workloadId: inst.id, cursor: rec.events_cursor }, "app_run.events_not_drained_sandbox_gone");
        return;
      }
      await this.seams.drainEvents(ctx);
    });
    await this.step("revoke_grant", revokeGrant);
    await this.step("unregister_mcp", () => this.seams.unregisterMcp?.(ctx));
    await this.step("stop_sandbox", () => this.stopSandboxes(inst));

    await this.move({ state: "ended" });
    logger.info({ runId: this.runId, cause, restarts: this.rec.restarts }, "app_run.ended");
    return { done: true, outcome: outcomeOf(this.rec.last_exit, this.rec.state_dir) };
  }

  /**
   * Finishing step 1: SIGTERM, then up to `stop_grace_sec` for the application
   * to exit, which it may use to write `exit.json` with `final: true` (that
   * result is kept). The wait is polled, one look per tick, so it never holds
   * a tick open. After the grace, or once the process is gone, the run goes on
   * and step 5 stops the sandbox. Returns {@link STEP_PENDING} while waiting.
   */
  private async stopApplication(inst: SandboxInstance | null, sessionGone = false): Promise<typeof STEP_PENDING | undefined> {
    const stateDir = this.rec.state_dir;
    // Never got as far as a sandbox and a state directory: nothing to signal.
    if (!inst || !stateDir) return undefined;
    const graceMs = Math.min(
      this.rec.manifest.stop_grace_sec ?? APP_MANIFEST_DEFAULTS.stop_grace_sec, MAX_STOP_GRACE_SEC,
      sessionGone ? SESSION_DELETED_STOP_GRACE_SEC : MAX_STOP_GRACE_SEC,
    ) * 1000;
    const sentAt = Date.parse(this.rec.last_exit?.stop_at ?? "");
    const signalled = Number.isFinite(sentAt);

    let status: SandboxStatus | null = null;
    try { status = await this.deps.sandbox.status(inst); } catch { /* cannot tell: look at the process */ }
    const sandboxGone = status !== null && (status.state === "terminal" || status.state === "absent");

    if (!sandboxGone) {
      const verdict = await this.probe(inst, stateDir);
      if (!signalled) {
        if (verdict === "unknown") throw new Error("could not tell whether the application is running");
        if (verdict === "alive") {
          this.assertActive();
          await this.sendTerm(inst, stateDir);
          const last = this.rec.last_exit ?? { at: this.iso(), cause: "cancelled" as const, final: false };
          await this.move({ last_exit: { ...last, stop_at: this.iso() } });
          logger.info({ runId: this.runId, graceSec: graceMs / 1000 }, "app_run.sigterm_sent");
          return STEP_PENDING;
        }
      } else if (verdict !== "dead" && verdict !== "none" && this.now() < sentAt + graceMs) {
        return STEP_PENDING;
      }
    }
    // A deleted session has nobody to read a result for, so a sandbox that is gone
    // is not brought back to read one from shared storage.
    if (sandboxGone && sessionGone) return undefined;
    // The process exited, never ran, or the grace is over: an application that
    // wrote `final` keeps its own return code and stop reason.
    return this.adoptFinalExit(inst, stateDir, sandboxGone);
  }

  /**
   * Whether the run is closed for its user, read again from the database (through
   * the API) right before a sandbox could be created rather than taken from the
   * start of the tick; the Brain's own tombstone is asked as well. A read that
   * fails throws, so the tick ends and nothing is created on a guess.
   */
  private async closedBeforeCreate(): Promise<boolean> {
    const fresh = await this.deps.store.load(this.runId);
    const closed = runClosedForUser(fresh) || await this.sessionDeleted(fresh);
    if (closed) {
      logger.info(
        { runId: this.runId, state: fresh.state, taskStatus: fresh.task_status, sessionDeleted: fresh.session_deleted === true },
        "app_run.sandbox_not_created_run_closed",
      );
    }
    return closed;
  }

  /**
   * Whether the run's session was deleted: the row says so (the database), or the
   * Brain's tombstone does. Latched; false only when neither can tell.
   */
  private async sessionDeleted(rec: Pick<AppRunRecord, "session_id" | "session_deleted">): Promise<boolean> {
    if (this.sessionGone) return true;
    if (rec.session_deleted === true) return (this.sessionGone = true);
    if (!this.deps.sessionDeleted || !rec.session_id) return false;
    try {
      this.sessionGone = await this.deps.sessionDeleted(rec.session_id);
    } catch (err) {
      logger.warn({ runId: this.runId, err: this.safeText(err) }, "app_run.session_deleted_check_failed");
    }
    return this.sessionGone;
  }

  /**
   * The sandbox is gone but the state directory is not: it is shared storage. The
   * only way to read `exit.json` from it is a sandbox, so a small reader is made, once
   * (the `recovery` mark on the row says it was done, across takeovers), as the
   * restart path does for a lost sandbox: the application may have written `final` in
   * its grace just before the sandbox went, and not reading it would report a finished
   * run as the cancel it was. The reader has no accelerator and is stopped as soon as
   * it has been read from.
   */
  private async readFinalFromSharedStorage(stateDir: string): Promise<Extract<ExitRead, { kind: "exit" }> | null> {
    if (this.rec.last_exit?.recovery === true) return null;
    // A cancel keeps the cancel whatever the application wrote, and a deleted
    // session has nobody to read for: neither is worth a sandbox the size of the
    // application's. In one measured case, a finish-only takeover of a deleted
    // session's run made one, as the run's last act.
    if (await this.closedBeforeCreate()) return null;
    const exit = await this.readThroughReader(stateDir);
    // A read that failed (the sandbox could not be made, the file could not be
    // read) is retried by the finishing step and is NOT marked done: the mark says
    // "the shared storage was looked at", and only a look that happened earns it.
    if (exit.kind === "unreadable") throw new Error("exit.json could not be read");
    if (exit.kind === "exit") return exit;
    const last = this.rec.last_exit ?? { at: this.iso(), cause: "cancelled" as const, final: false };
    await this.move({ last_exit: { ...last, recovery: true } });
    return null;
  }

  private async sendTerm(inst: SandboxInstance, stateDir: string): Promise<void> {
    const r = await this.deps.sandbox.exec(inst, stopCommand(stateDir, this.tag()), EXEC_TIMEOUT, { untracked: true });
    if (r.exitCode !== 0) throw new Error(`SIGTERM command failed (exit ${r.exitCode})`);
  }

  /**
   * Take the application's own `final` result as the run's, over the cancel's.
   * A sandbox that is gone can still leave one: the state directory is shared.
   */
  private async adoptFinalExit(inst: SandboxInstance, stateDir: string, sandboxGone: boolean): Promise<undefined> {
    let exit: ExitRead | null;
    if (sandboxGone) {
      exit = await this.readFinalFromSharedStorage(stateDir);
      if (exit === null) return undefined;
    } else {
      exit = await this.readExit(inst, stateDir);
    }
    if (exit.kind === "unreadable") throw new Error("exit.json could not be read");
    if (exit.kind !== "exit" || !exit.final) return undefined;
    const done = this.rec.last_exit?.finish_done;
    const confirmed = this.rec.last_exit?.finish_confirmed;
    await this.move({
      last_exit: {
        ...this.exitRecord(exit, "exit"),
        ...(done ? { finish_done: done } : {}),
        ...(confirmed ? { finish_confirmed: confirmed } : {}),
      },
    });
    return undefined;
  }

  private doneSteps(): Set<string> {
    return new Set([...(this.rec.last_exit?.finish_done ?? []), ...this.finishDone]);
  }

  private confirmedSteps(): Set<string> {
    return new Set([...(this.rec.last_exit?.finish_confirmed ?? []), ...this.finishConfirmed]);
  }

  /** Record done (and, of those, finished) steps on the row; a no-op when the row already has them all. */
  private async persistDone(): Promise<void> {
    const have = new Set(this.rec.last_exit?.finish_done ?? []);
    if ([...this.finishDone].every((n) => have.has(n))) return;
    const last = this.rec.last_exit ?? { at: this.iso(), cause: "exit" as const, final: false };
    await this.move({ last_exit: { ...last, finish_done: [...this.doneSteps()], finish_confirmed: [...this.confirmedSteps()] } });
  }

  /**
   * The recorded sandbox and any other live one of this run. A create that was
   * accepted but never recorded (the Brain died, or the tick was abandoned
   * between the two) would otherwise keep its GPUs for the workload's whole
   * time limit.
   */
  private async stopSandboxes(recorded: SandboxInstance | null): Promise<void> {
    const ids = new Set(await this.deps.sandbox.liveIds(this.sandboxRun(), this.platformKey));
    if (recorded) ids.add(recorded.id);
    const failures: unknown[] = [];
    for (const id of ids) {
      try {
        await this.deps.sandbox.stop(this.deps.sandbox.instance(this.sandboxRun(), id));
      } catch (err) {
        failures.push(err);
      }
    }
    if (failures.length > 0) throw failures[0];
  }

  /** Run a finishing step once; false while it asks to be retried on the next tick. */
  private async step(name: string, fn: () => Promise<unknown> | undefined): Promise<boolean> {
    // No persist here: the end of the previous step already wrote what it finished.
    if (this.doneSteps().has(name)) return true;
    this.assertActive();
    try {
      if ((await fn()) === STEP_PENDING) return false;
      this.finishDone.add(name);
      this.finishConfirmed.add(name);
    } catch (err) {
      if (err instanceof RunnerHalted || (err instanceof AppRunWriteRefused)) throw err;
      const attempts = (this.finishAttempts.get(name) ?? 0) + 1;
      this.finishAttempts.set(name, attempts);
      logger.warn({ runId: this.runId, step: name, attempt: attempts, err: this.safeText(err) }, "app_run.finish_step_failed");
      if (attempts < FINISH_STEP_ATTEMPTS) throw err;
      logger.error({ runId: this.runId, step: name }, "app_run.finish_step_abandoned");
      this.finishDone.add(name);
    }
    await this.persistDone();
    return true;
  }

  // ---- row writes and small helpers ---------------------------------------

  /** Persist a transition, compare-and-set on `from` when given. */
  private async move(patch: AppRunPatch, from?: AppRunState): Promise<void> {
    this.assertActive();
    await this.commit(patch, from);
    logger.info(
      { runId: this.runId, state: this.rec.state, restarts: this.rec.restarts, cause: patch.last_exit?.cause },
      "app_run.transition",
    );
  }

  /**
   * The one place a write to the row becomes `this.rec`: every state change,
   * from `move` and from `finishNow` and `markEnded`, goes through here, and
   * a changed state is announced to the `stateChanged` seam from here. The
   * announcement is not awaited (a slow event stream must not slow the machine)
   * and its failure is only logged.
   */
  private async commit(patch: AppRunPatch, from?: AppRunState): Promise<void> {
    const before = this.rec?.state;
    this.rec = await this.deps.store.patch(this.runId, withPlatformLosses(patch, this.rec?.last_exit), from);
    const seam = this.seams.stateChanged;
    if (!seam || this.rec.state === before) return;
    const record = this.rec;
    const announce = Promise.resolve().then(() => seam(record)).catch((err) => {
      logger.warn({ runId: this.runId, seam: "state_changed", err: this.safeText(err) }, "app_run.seam_failed");
    });
    // The last state is waited for (bounded): the caller goes on to finish the task,
    // and a client that follows `appStatus` must see `ended` before that completion,
    // not instead of it. Every other change is announced without waiting.
    if (record.state === "ended") {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([announce, new Promise<void>((resolve) => { timer = setTimeout(resolve, this.deps.statusTimeoutMs ?? STATUS_PUBLISH_TIMEOUT_MS); })]);
      clearTimeout(timer);
    }
  }

  private exitRecord(exit: Extract<ExitRead, { kind: "exit" }>, cause: AppLastExit["cause"]): AppLastExit {
    return {
      at: this.iso(), cause, final: exit.final, returncode: exit.returncode,
      ...(exit.stop_reason ? { stop_reason: clip(this.scrubbed(exit.stop_reason)) } : {}),
      ...(exit.error ? { error: clip(this.scrubbed(exit.error)) } : {}),
    };
  }

  private assertActive(): void {
    if (this.halted) throw new RunnerHalted();
  }

  private tag(): string {
    return generationTag(this.rec.sandbox_workload_id ?? "", this.rec.restarts);
  }

  private iso(): string { return new Date(this.now()).toISOString(); }

  /**
   * Until the run's own secrets (MCP token, grant keys) have been read the set is
   * incomplete, and text from the application is not forwarded at all rather than
   * forwarded partly scrubbed.
   */
  private scrubbed(text: string): string {
    return this.secretsLoaded ? scrub(text, this.secrets) : "[withheld: scrub set incomplete]";
  }

  private safeText(err: unknown): string {
    return clip(this.scrubbed(err instanceof Error ? err.message : String(err)));
  }

  private warnTickFailure(err: unknown): void {
    logger.warn({ runId: this.runId, err: this.safeText(err) }, "app_run.reconcile_failed");
  }
}

/** `last` without the provisioning failure it carried. */
function withoutSandboxFailure(last: AppLastExit): AppLastExit {
  const kept = { ...last };
  delete kept.sandbox_reason;
  delete kept.sandbox_message;
  return kept;
}

/** `exit.json`, reduced to the fields the runner uses; null when it is not an object. */
export function parseExit(text: string): Extract<ExitRead, { kind: "exit" }> | null {
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { return null; }
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) return null;
  const d = doc as Record<string, unknown>;
  const rc = d.returncode;
  return {
    kind: "exit",
    // Strictly boolean true. Anything else, absent included, is "not final".
    final: d.final === true,
    returncode: typeof rc === "number" && Number.isInteger(rc) ? rc : null,
    ...(typeof d.stop_reason === "string" ? { stop_reason: d.stop_reason } : {}),
    ...(typeof d.error === "string" ? { error: d.error } : {}),
  };
}

/**
 * `patch` with the run's `platform_losses` carried onto the `last_exit` it writes.
 *
 * The count is the run's, like `restarts`, and is read back by callers
 * (`app.platform_losses`) for as long as the run is shown, its end included. The
 * restart road carries it itself; every other `last_exit` (a final exit, the
 * deadline, a cancel, a launch that cannot be made) is written fresh, and would
 * otherwise drop it. A patch that sets its own count, or clears `last_exit`, is
 * left as it is.
 */
export function withPlatformLosses(patch: AppRunPatch, prior: AppLastExit | null | undefined): AppRunPatch {
  const losses = prior?.platform_losses;
  if (!patch.last_exit || patch.last_exit.platform_losses !== undefined) return patch;
  if (typeof losses !== "number" || !(losses > 0)) return patch;
  return { ...patch, last_exit: { ...patch.last_exit, platform_losses: losses } };
}

const ABORTED = Symbol("aborted");

/** `p`, or ABORTED as soon as the signal fires. `p` itself keeps going. */
function abortable<T>(p: Promise<T>, signal: AbortSignal): Promise<T | typeof ABORTED> {
  if (signal.aborted) { p.catch(() => {}); return Promise.resolve(ABORTED); }
  return new Promise((resolve, reject) => {
    const onAbort = () => { p.catch(() => {}); resolve(ABORTED); };
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => { signal.removeEventListener("abort", onAbort); resolve(v); },
      (e) => { signal.removeEventListener("abort", onAbort); reject(e); },
    );
  });
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() { clearTimeout(t); signal?.removeEventListener("abort", done); resolve(); }
    signal?.addEventListener("abort", done, { once: true });
  });
}
