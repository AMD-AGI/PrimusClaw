// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Bootstrap Hands MCP server inside a sandbox.
 * Uses the SaFE data-plane exec API (same as V1 _bootstrap_executor + sbx.exec).
 *
 * Bun-compiled binary only. Three sources, tried in ascending cost:
 *   1. /app/hands-binary                         (already in the image, free)
 *   2. CLAW_DEPLOY_ROOT/hands-binary             (shared mount, no network; a
 *                                                 copy verified against Brain's
 *                                                 own binary, see below)
 *   3. Brain HTTP /internal/assets/hands-binary  (~90MB download per sandbox)
 *
 * Which one applies used to be decided by guessing from the image name --
 * `image.includes("primussafe/claw") || image.includes("primus-claw-hands")`.
 * Any other image was assumed not to ship Hands and went straight past the free
 * source, so a site that baked Hands into its own image still paid the 90MB
 * download for every sandbox it started. The name was never the question worth
 * asking; whether the binary is there and runs is. So each source is now
 * attempted in order until one produces a live process.
 */
import pino from "pino";
import {
  CLAW_DEPLOY_ROOT, BRAIN_HTTP_URL, LOCAL_MODE_HANDS_BINARY,
  HANDS_BOOTSTRAP_START_TIMEOUT, BG_SHELL_ENABLED, BG_SHELL_REAP_GRACE_MS, BASH_FOREGROUND_DEFAULT_SEC,
  WAIT_DEFAULT_SEC, HANDS_ENV_FILE_WAIT_SEC, HANDS_CHILD_ISOLATION_ENV,
} from "../config.js";
import { toolTimeoutCeilingSec } from "../tools/hands.js";
import { bundledHandsSha256, SHA256_HEX } from "./hands-digest.js";
import type { SandboxExecOptions } from "./provider.js";

const logger = pino({ name: "sandbox-bootstrap" });

export type SandboxExecFn = (
  cmd: string,
  timeout: string,
  opts?: SandboxExecOptions,
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

/** One place the Hands binary might come from, and the command that tries it. */
export interface HandsBinarySource {
  name: "in_image" | "shared_storage" | "brain_http";
  cmd: string;
}

/** Path Claw's own Dockerfile installs the compiled binary to. */
export const HANDS_IN_IMAGE_BINARY = "/app/hands-binary";
/** Where the Brain HTTP fallback stores the downloaded binary. */
export const HANDS_DOWNLOADED_BINARY = "/tmp/.hands-binary";

/**
 * Seconds each step that touches the shared mount may take before the source
 * gives up: the check that the file is there, and the copy.
 *
 * A mount that has stopped answering should cost this source, not the whole
 * bootstrap: the exec budget (HANDS_BOOTSTRAP_START_TIMEOUT) is shared by every
 * source, so a step that hangs to the end of it leaves the download no time. A
 * healthy copy of the ~90MB binary takes seconds. The bound is `timeout`'s, so
 * it cannot free a process stuck in uninterruptible I/O on a hard mount; that
 * one still holds the exec until its own deadline, as a plain `test -f` on the
 * mount always did.
 */
export const HANDS_SHARED_COPY_TIMEOUT_SEC = 30;

/**
 * How long the in-image probe may run before it is killed.
 *
 * `--self-check` only exists in Hands built after 2026-07-31. An older binary
 * does not recognise the flag and falls through to its normal path: it binds
 * Hands' port and serves forever. The probe runs in the foreground, so it never
 * returns, and the exec timeout only abandons the stream -- the process keeps
 * running and keeps the port. Every source tried afterwards then dies with
 * EADDRINUSE, which turns "this image ships an older Hands" into "this sandbox
 * can never start Hands at all", with a live and healthy server on the port the
 * whole time.
 *
 * Killing the probe frees the port for the next source. Ten seconds is far more
 * than a real self-check needs (it prints a tool count and exits) and far less
 * than the exec budget, so a bounded probe costs nothing on an image that
 * answers properly.
 */
const SELF_CHECK_TIMEOUT_SEC = 10;

/**
 * The execute-request env var that carries the per-sandbox token.
 *
 * The same name Hands reads its MCP credential from, so the process a source
 * launches inherits it from the shell and nothing has to restate it.
 */
export const HANDS_TOKEN_ENV = "AUTH_CLAW_TOKEN";

/** The execute-request env var that carries the base64 env-file payload. */
export const HANDS_ENV_PAYLOAD_ENV = "CLAW_HANDS_ENV_B64";

/**
 * Seconds one Hands download attempt may spend connecting to Brain.
 *
 * Brain is an in-cluster Service; a connection that has not opened in this long
 * is not going to, and waiting longer only takes time from the next attempt.
 */
export const HANDS_DOWNLOAD_CONNECT_TIMEOUT_SEC = 10;

/**
 * Seconds one Hands download attempt may run in total, connect included.
 *
 * Measured downloads of the ~90MB binary took 4-21s. Without a bound, a
 * connection that opened and then stalled held curl until the exec budget
 * (HANDS_BOOTSTRAP_START_TIMEOUT, 150s) abandoned the whole step: no retry
 * ran, and the step failed with nothing from curl to say why. 30s is half
 * again the slowest download seen, and three attempts of it still finish
 * inside the budget with room for the launch that follows.
 */
export const HANDS_DOWNLOAD_MAX_TIME_SEC = 30;

/** Build the curl command that downloads a Brain-served asset into the sandbox.
 *  Uses BRAIN_HTTP_URL (in-cluster brain ClusterIP svc) so the request
 *  load-balances across brain pods and survives rolling updates.
 *
 *  The token is a shell reference, not a value. The command string is logged
 *  by the Router and by EnvD on every execute; the request's `env` map is not,
 *  so the credential travels there and is expanded inside the sandbox.
 *
 *  One bounded request, no `--retry`: the caller retries every failure in
 *  shell, and curl's own retries would multiply each attempt's time bound by
 *  four and push the attempts back past the exec budget. */
export function brainAssetCurl(
  endpoint: string,
  baseUrl: string = BRAIN_HTTP_URL,
  maxTimeSec: number = HANDS_DOWNLOAD_MAX_TIME_SEC,
  connectTimeoutSec: number = HANDS_DOWNLOAD_CONNECT_TIMEOUT_SEC,
): string {
  return `curl -sSfL --connect-timeout ${connectTimeoutSec} --max-time ${maxTimeSec} `
    + `-H "Authorization: Bearer \${${HANDS_TOKEN_ENV}}" `
    + `${baseUrl}${endpoint}`;
}

/** How many times the Hands download is attempted before its source gives up. */
export const HANDS_DOWNLOAD_ATTEMPTS = 3;

/**
 * Seconds between Hands download attempts.
 *
 * curl's own `--retry` covers timeouts and 5xx, not a refused connection or a
 * 4xx, and those come back in under a second: one rejected request was enough
 * to fail the sandbox. The gap outlasts the 5s `deniedTokens` window in
 * registry.ts, so a retried 403 is checked again rather than answered from it.
 */
export const HANDS_DOWNLOAD_RETRY_DELAY_SEC = 6;

/**
 * Shell snippet: download the Hands binary to `dest`, retrying any failure.
 *
 * Retried in shell rather than with `--retry-all-errors`, which needs curl 7.71
 * and would make an older curl reject the whole command. curl's own message is
 * kept, so a failure names the status or error rather than only that the
 * download did not happen. Each attempt is time-bounded (see
 * HANDS_DOWNLOAD_MAX_TIME_SEC), so a stalled connection becomes curl's timeout
 * error and the next attempt, instead of the exec budget running out silently.
 */
export function handsBinaryDownloadCmd(
  dest: string,
  attempts: number = HANDS_DOWNLOAD_ATTEMPTS,
  delaySec: number = HANDS_DOWNLOAD_RETRY_DELAY_SEC,
  baseUrl: string = BRAIN_HTTP_URL,
  maxTimeSec: number = HANDS_DOWNLOAD_MAX_TIME_SEC,
  connectTimeoutSec: number = HANDS_DOWNLOAD_CONNECT_TIMEOUT_SEC,
): string {
  const curl = brainAssetCurl("/internal/assets/hands-binary", baseUrl, maxTimeSec, connectTimeoutSec);
  return `_try=1; until _err=$(${curl} -o ${dest} 2>&1); do `
    + `if [ $_try -ge ${attempts} ]; then echo "hands-binary download failed after $_try attempts: $_err" >&2; exit 1; fi; `
    + `_try=$((_try+1)); sleep ${delaySec}; done; `;
}

/**
 * Shell snippet: fail the source if the Hands it started ignored the env file.
 *
 * Starting is not the same as consuming. `--self-check` only proves the binary
 * runs, and reading `HANDS_ENV_FILE` is newer than that flag, so there is a
 * range of images whose Hands passes the probe, comes up, answers /health, and
 * silently runs every command without the user's environment -- the precise
 * failure the file was added to remove, and one that is invisible on the SaFE
 * path only because the pod spec carries the same values.
 *
 * Hands reads the file and unlinks it, so its absence is the proof -- but only
 * of *this* Hands, which is why the caller rewrites the file before every
 * source. A file consumed by a source that then died would otherwise read as
 * proof for the next one, whose Hands found nothing to read.
 *
 * The process this source started is killed on the way out: it holds the MCP
 * port, and leaving it there would fail the next source with a bind error
 * instead of its own verdict. TERM first and KILL a second later, because a
 * Hands that handles TERM gracefully still holds the port while it does, and
 * to the whole process group, since `setsid` gave it one and anything it
 * forked holds the port too.
 *
 * The loop counts in shell rather than through `seq`: every image is probed
 * now, not only the ones whose name we recognise, and an image without
 * coreutils would otherwise expand to an empty list, check once, and fail a
 * healthy Hands with a message about a binary that is too old.
 */
function envFileConsumedGuard(envFile: string, waitSec: number): string {
  return `_w=0; while [ $_w -lt ${waitSec} ] && [ -f ${envFile} ]; do `
    + `sleep 1; _w=$((_w+1)); done; `
    + `if [ -f ${envFile} ]; then `
    + `echo "hands started but never read ${envFile}; this binary predates HANDS_ENV_FILE support" >&2; `
    + `kill -- -$PID 2>/dev/null || kill $PID 2>/dev/null; sleep 1; `
    // dash's kill builtin accepts `kill -- -$PID` (the `--` keeps the
    // negative pgid from being read as a signal) but rejects `kill -9 -- -$PID`
    // with "Illegal number: -". SIGKILL therefore has no `--`; both shells
    // accept `kill -9 -$PID` for a process group.
    + `kill -9 -$PID 2>/dev/null || kill -9 $PID 2>/dev/null; `
    + `exit 1; fi; `;
}

/**
 * Start the binary, confirm it is still alive a second later, and confirm it
 * took the environment it was handed.
 *
 * Shared by every source, because the three of them used to carry three
 * hand-copied versions of this tail with three different messages for the same
 * failure, and the download source once backgrounded the whole chain and so
 * reported success for a download that never finished.
 */
const dirOf = (path: string): string => path.slice(0, path.lastIndexOf("/")) || "/";

function launchCmd(
  baseEnv: string,
  binPath: string,
  envFile?: string,
  envWaitSec: number = HANDS_ENV_FILE_WAIT_SEC,
  logPath: string = HANDS_LOG_PATH,
): string {
  // Truncate is a statement of its own, not `truncate && start &`. `&`
  // backgrounds a whole AND-OR list, so that form made `$!` the helper
  // shell bash forks to run the list -- dash happens to exec-replace it
  // with the setsid process, bash does not, and the kill chain then hits
  // the helper while Hands keeps the port.
  // The state directory is a cross-run boundary and must be private before log creation.
  return `mkdir -p ${dirOf(logPath)} && chmod 700 ${dirOf(logPath)} || { echo "cannot create ${dirOf(logPath)}" >&2; exit 1; }; `
    + `: > ${logPath} || { echo "cannot write ${logPath}" >&2; exit 1; }; `
    + `${baseEnv} setsid ${binPath} </dev/null >>${logPath} 2>&1 & `
    + `PID=$!; sleep 1; `
    + `if ! kill -0 $PID 2>/dev/null; then echo "hands-binary at ${binPath} crashed immediately" >&2; cat ${logPath} >&2; exit 1; fi; `
    + (envFile ? envFileConsumedGuard(envFile, envWaitSec) : "")
    + `echo started_pid=$PID`;
}

/**
 * Shell snippet: run the copy the image already carries.
 *
 * `binPath`, `timeoutSec`, `envWaitSec` and `logPath` are parameters so a
 * test can point the probe at a stand-in binary, not wait out the production
 * bounds, and not write the production log path on the host; production
 * callers pass none of them.
 */
export function inImageStartCmd(
  baseEnv: string,
  binPath: string = HANDS_IN_IMAGE_BINARY,
  timeoutSec: number = SELF_CHECK_TIMEOUT_SEC,
  envFile?: string,
  envWaitSec: number = HANDS_ENV_FILE_WAIT_SEC,
  logPath: string = HANDS_LOG_PATH,
): string {
  // `--self-check` rather than a plain -x test, because every image is probed
  // now instead of only the ones whose name we recognised: the question is
  // whether this image ships a working Hands, not whether something occupies
  // that path. Claw's own Dockerfile runs the identical check at build time, so
  // this cannot reject an image the name guess used to accept.
  //
  // `timeout` for the reason SELF_CHECK_TIMEOUT_SEC explains. An image with no
  // `timeout` on PATH fails the probe and falls through to the next source,
  // which is what a probe that answers "no" does anyway.
  return `test -x ${binPath} && timeout -k 2 ${timeoutSec} ${binPath} --self-check >/dev/null 2>&1 `
    + `|| { echo "no usable hands-binary at ${binPath}" >&2; exit 1; }; `
    + launchCmd(baseEnv, binPath, envFile, envWaitSec, logPath);
}

/**
 * Shell snippet: run the Hands binary on shared storage, as a verified copy.
 *
 * The mount is not trusted. Where it is an NFS export without root squash, any
 * sandbox that mounts it can overwrite the file, and a file run from there
 * would start in every sandbox -- the ones that hold the Hands token and the
 * user's keys included. So the shared file is never executed. It is copied to a
 * path inside this sandbox, the COPY is hashed, and only a copy whose sha256
 * equals `sha256` -- the digest of the binary this Brain carries -- is started.
 * Hashing the shared path and then running it would leave a window between the
 * check and the start in which the file can change; the copy is the bytes that
 * were checked.
 *
 * Anything short of a match exits non-zero and leaves nothing behind, so the
 * loop in bootstrapHandsInSandbox falls through to the next source: a missing
 * file, a stalled mount, a sandbox without `sha256sum` (no way to check is not a
 * pass), a file somebody replaced, and a file an older release left behind --
 * whose hash is simply not this Brain's.
 *
 * `srcPath`, `copyPath`, `logPath` and `mountTimeoutSec` are parameters so a
 * test can run the command against a stand-in, not write the production paths
 * on the host and not wait out the production bound; production callers pass
 * none of them.
 */
export function sharedStorageStartCmd(
  baseEnv: string,
  sha256: string,
  envFile?: string,
  srcPath: string = LOCAL_MODE_HANDS_BINARY,
  copyPath: string = HANDS_SHARED_COPY_BINARY,
  logPath: string = HANDS_LOG_PATH,
  mountTimeoutSec: number = HANDS_SHARED_COPY_TIMEOUT_SEC,
): string {
  // Interpolated into a shell below, so only the shape a digest has gets in.
  if (!SHA256_HEX.test(sha256)) throw new Error("sharedStorageStartCmd: sha256 must be 64 lowercase hex characters");
  // Once the copy exists, every way out removes it: nothing unverified stays in
  // the sandbox for a later source to run.
  const giveUp = (msg: string, copied = true): string =>
    `{ echo "${msg}" >&2; ${copied ? `rm -f ${copyPath}; ` : ""}exit 1; }`;
  // `timeout` where there is one, for each step that touches the mount; without
  // it the steps are simply unbounded. (An external `test`, run by `timeout`,
  // replaces the shell's builtin one; a `test` that cannot be found fails the
  // source, the safe way round.)
  return `_t=; command -v timeout >/dev/null 2>&1 && _t="timeout -k 2 ${mountTimeoutSec}"; `
    + `command -v sha256sum >/dev/null 2>&1 || ${giveUp("sha256sum is not available, cannot verify the shared hands-binary", false)}; `
    + `$_t test -f ${srcPath} || ${giveUp("hands-binary not found on shared storage, or the mount did not answer in time", false)}; `
    // The directory is made private before the copy goes in it (see
    // HANDS_SHARED_COPY_BINARY). rm first: the copy may be the executable of a
    // Hands that was just killed, which cp cannot overwrite in place ("Text file busy").
    + `mkdir -p ${dirOf(copyPath)} && chmod 700 ${dirOf(copyPath)} || ${giveUp(`cannot create ${dirOf(copyPath)}`, false)}; `
    + `rm -f ${copyPath}; `
    + `(umask 077; $_t cp ${srcPath} ${copyPath}) || ${giveUp("copy of the shared hands-binary failed or did not finish in time")}; `
    + `_h=$(sha256sum ${copyPath} 2>/dev/null); _h=\${_h%% *}; `
    + `[ "$_h" = "${sha256}" ] || ${giveUp(`shared hands-binary sha256 \${_h:-unreadable} does not match this Brain's ${sha256}`)}; `
    + `chmod 700 ${copyPath} || ${giveUp("chmod of the shared hands-binary copy failed")}; `
    + launchCmd(baseEnv, copyPath, envFile, HANDS_ENV_FILE_WAIT_SEC, logPath);
}

/** Shell snippet: download binary from Brain via curl, then run.
 *  Stored under /tmp (root-owned, world-writable but auto-cleaned on reboot)
 *  to keep it out of the user-visible /workspace mount. */
function brainDownloadStartCmd(baseEnv: string, envFile?: string): string {
  const binPath = HANDS_DOWNLOADED_BINARY;
  // Download + chmod + size-check run in the FOREGROUND (synchronous) so a slow
  // or failed fetch surfaces as a non-zero exit and bootstrap throws the real
  // error. The previous form backgrounded the ENTIRE
  // `curl && chmod && :>log && setsid bin & echo started_pid=$!` chain, so the
  // step ALWAYS reported success (the foreground `echo` exits 0) even when the
  // download never completed — Brain then waited out the whole /health poll on a
  // hands.log that was never created (the observed
  // `sandbox_health_failed` with "hands.log: No such file or directory"). Only
  // the final binary launch is backgrounded, then verified alive, mirroring
  // sharedStorageStartCmd.
  return handsBinaryDownloadCmd(binPath)
    + `chmod +x ${binPath} || { echo "chmod hands-binary failed" >&2; exit 1; }; `
    + `test -s ${binPath} || { echo "hands-binary is empty after download" >&2; exit 1; }; `
    + launchCmd(baseEnv, binPath, envFile);
}

/**
 * The sources to try, cheapest first.
 *
 * `in_image` is unconditional: it costs one `test -x` on images that do not
 * have it, and it is the only source that costs nothing on images that do.
 * The other two appear only when configured, so a deployment with neither is
 * left with one attempt and an error naming it, rather than the previous
 * up-front refusal that also turned away images carrying their own binary.
 * Shared storage also needs Brain's digest of its own binary.
 *
 * Exported for tests: the commands are pure strings, so the ordering and the
 * conditions are checkable without a sandbox.
 */
export function handsBinarySources(
  baseEnv: string,
  envFile?: string,
): HandsBinarySource[] {
  const sources: HandsBinarySource[] = [
    { name: "in_image", cmd: inImageStartCmd(baseEnv, HANDS_IN_IMAGE_BINARY, SELF_CHECK_TIMEOUT_SEC, envFile) },
  ];
  // Offered only to a Brain that can say what the binary should be: without its
  // own digest there is nothing to verify the mount's file against, and an
  // unverified file is not run (see sharedStorageStartCmd).
  const sharedSha256 = bundledHandsSha256();
  if (CLAW_DEPLOY_ROOT && sharedSha256) {
    sources.push({ name: "shared_storage", cmd: sharedStorageStartCmd(baseEnv, sharedSha256, envFile) });
  }
  if (BRAIN_HTTP_URL) {
    sources.push({ name: "brain_http", cmd: brainDownloadStartCmd(baseEnv, envFile) });
  }
  return sources;
}

/**
 * The env every source prefixes onto the binary it launches.
 *
 * `BG_SHELL_ENABLED` is forwarded rather than configured separately in the
 * sandbox: Brain used the flag only to pick which tool schemas the model saw,
 * while Hands ran background shells for anyone who asked. Sending Brain's value
 * along with the binary keeps one setting instead of two that can disagree, and
 * every bootstrap path goes through here.
 *
 * `BASH_MAX_TIMEOUT_SEC` travels for the same reason. Brain puts the ceiling in
 * the tool schema it shows the model; Hands is what actually stops the process.
 * A schema promising one limit while the sandbox enforces another is worse than
 * either number by itself, because the model plans against the one it was told.
 * What travels is therefore `toolTimeoutCeilingSec`, the setting held under the
 * MCP hard cap, rather than the setting: with background shells off the two are
 * 3540 and 36000, and the schema and the RPC deadline are both built from the
 * held one. `BASH_DEFAULT_TIMEOUT_SEC` goes with it because the schema states
 * both, and they are only the same number while the ceiling is the 120s one.
 *
 * `WAIT_MAX_SEC` travels for a third version of the same reason, and through
 * the same ceiling: Brain builds the RPC deadline for a `wait` from it, and a
 * Hands clamping waits to a different number would leave the run waiting on a
 * call that has returned. `WAIT_DEFAULT_SEC` goes with it for the reason
 * `BASH_DEFAULT_TIMEOUT_SEC` does: the schema states the default too.
 *
 * `AUTH_CLAW_TOKEN` is deliberately absent. Everything here ends up in the
 * command string, which the Router and EnvD log per execute; the token goes in
 * the execute request's `env` map instead (see `handsStartExecEnv`), and the
 * launched binary inherits it from the shell.
 */
export function handsBaseEnv(
  sessionId: string,
  mcpPort: string,
  envFile?: string,
): string {
  return `CLAW_SESSION_ID=${sessionId} `
    + `MCP_PORT=${mcpPort} WORKSPACE_PATH=/workspace `
    + `BG_SHELL_ENABLED=${BG_SHELL_ENABLED ? "true" : "false"} `
    + `BASH_MAX_TIMEOUT_SEC=${toolTimeoutCeilingSec("bash")} `
    + `BASH_DEFAULT_TIMEOUT_SEC=${BASH_FOREGROUND_DEFAULT_SEC} `
    + `WAIT_MAX_SEC=${toolTimeoutCeilingSec("wait")} `
    + `WAIT_DEFAULT_SEC=${WAIT_DEFAULT_SEC} `
    + `BG_SHELL_REAP_GRACE_MS=${BG_SHELL_REAP_GRACE_MS} `
    + `HANDS_STATE_DIR=${HANDS_STATE_DIR}`
    + childIsolationEnv()
    + (envFile ? ` HANDS_ENV_FILE=${envFile}` : "");
}

// Do not default this list; absence is how Hands enforces a fail-closed posture.
function childIsolationEnv(): string {
  return HANDS_CHILD_ISOLATION_ENV
    .filter((key) => process.env[key])
    .map((key) => ` ${key}=${process.env[key]}`)
    .join("");
}

// Kept outside the synced, user-writable workspace.
export const HANDS_STATE_DIR = "/tmp/.claw-hands";

/**
 * Where the verified copy of the shared-storage binary is kept and run from.
 *
 * In the state directory, which launchCmd and writeEnvFileCmd keep at 0700 and
 * which already holds the private copy of the user's environment: only root
 * can write there, so nothing else in the sandbox can swap the file between the
 * hash check and the start, or plant a link at the path first. A path in /tmp
 * itself would leave both open to any other user of the sandbox.
 *
 * The name is not free. EnvD tells Hands from user work by the basename of
 * argv[0], `hands-binary` or `.hands-binary`; a Hands started from any other
 * name would be counted as a job and hold its sandbox open past every idle
 * window. The in-place restart (hands-restart.ts) finds a wedged Hands by this
 * path as well.
 */
export const HANDS_SHARED_COPY_BINARY = `${HANDS_STATE_DIR}/hands-binary`;

// Shell ids and PIDs must stay outside the all-runs-writable, externally synced workspace.
export const HANDS_LOG_PATH = `${HANDS_STATE_DIR}/hands.log`;

/**
 * Where the per-request environment is handed over.
 *
 * Under /tmp rather than /workspace: the workspace is synced to S3 and to the
 * shared filesystem, and this file holds the user's own secrets.
 */
export const HANDS_ENV_FILE = "/tmp/.hands-env";

/**
 * Where bootstrap keeps a private copy of the per-request environment for a
 * later in-place restart of Hands.
 *
 * Hands reads HANDS_ENV_FILE once and unlinks it, and the environment no longer
 * travels in the pod spec either (sandbox/workload-env.ts keeps credentials out
 * of the SaFE workload, where every caller allowed to GET the workload could
 * read them). A Hands restarted in place (sandbox/hands-restart.ts) therefore
 * has nowhere else to get it from. The copy sits in the state directory, which
 * launchCmd keeps at 0700 and which no isolated child can read, and it dies with
 * the pod. The Hands token is never part of it: that travels in the execute
 * request's env on every start (see handsStartExecEnv).
 */
export const HANDS_RESTART_ENV_FILE = `${HANDS_STATE_DIR}/restart-env`;

/**
 * Names that never go into the env file or its restart copy.
 *
 * Hands reads its token from the launch environment and refuses to take it
 * from the file (hands/src/runtime/env-file.ts), so writing it to disk would
 * only leave a credential lying in /tmp for nothing.
 */
const ENV_FILE_EXCLUDED = new Set(["AUTH_CLAW_TOKEN", "AUTH_INTERNAL_TOKEN"]);

/** The env-file payload: the composed environment minus what Hands never reads from it. */
export function envFilePayload(env: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (!ENV_FILE_EXCLUDED.has(k)) out[k] = v;
  }
  return out;
}

/**
 * Deliver the per-request environment to the sandbox as a file.
 *
 * This is the only route the environment's credentials take into a SaFE
 * sandbox. They used to travel in the pod spec as well, which put every
 * user's model key, Hands token and stored variables in the SaFE workload's
 * `env`, readable by anyone allowed to GET that workload. The workload now
 * carries only names that are not credentials (sandbox/workload-env.ts), and
 * Hands applies this file to its own process at startup, so every shell it
 * spawns inherits the full environment as before.
 *
 * It is also what a warm pool needs: a pooled pod is created before anyone
 * knows whose request it will take, and a running pod's environment cannot be
 * changed. Bootstrap happens after the request is known.
 *
 * JSON, base64-encoded for transport: values contain newlines, quotes and
 * shell metacharacters, and a `KEY=VALUE` file sourced by the shell does not
 * survive those intact.
 *
 * The payload rides in the execute request's `env` map, never in the command:
 * the command string is logged by the Router and EnvD on every execute, and
 * base64 is an encoding, not a mask -- the user's keys would be one decode away
 * in the control-plane log. `printf` is a shell builtin, so the value is not an
 * argv of any process either.
 *
 * A private copy is kept at `restartCopy` for an in-place restart (see
 * HANDS_RESTART_ENV_FILE). `restartCopy` is a parameter so a test can keep the
 * copy out of the host's /tmp; production callers pass none.
 */
export function writeEnvFileCmd(
  env: Record<string, string>,
  restartCopy: string = HANDS_RESTART_ENV_FILE,
): { cmd: string; env: Record<string, string> } {
  const payload = Buffer.from(JSON.stringify(envFilePayload(env)), "utf8").toString("base64");
  const copyDir = dirOf(restartCopy);
  return {
    cmd: `printf '%s' "\$${HANDS_ENV_PAYLOAD_ENV}" | (umask 077 && base64 -d > ${HANDS_ENV_FILE}) && chmod 600 ${HANDS_ENV_FILE}`
      + ` && mkdir -p ${copyDir} && chmod 700 ${copyDir}`
      + ` && (umask 077 && cp ${HANDS_ENV_FILE} ${restartCopy}) && chmod 600 ${restartCopy}`,
    env: { [HANDS_ENV_PAYLOAD_ENV]: payload },
  };
}

/**
 * Shell snippet, prefixed onto a source when Hands is restarted without a
 * freshly composed environment: put the private copy back where Hands reads
 * it.
 *
 * A sandbox bootstrapped before the copy existed has none; it still carries
 * its environment in the pod spec, so an empty object is written instead,
 * which Hands consumes like any other file and which keeps the source's
 * consumed-file guard meaningful.
 */
export function restoreEnvFileCmd(restartCopy: string = HANDS_RESTART_ENV_FILE): string {
  return `if [ -f ${restartCopy} ]; then `
    + `(umask 077 && cp ${restartCopy} ${HANDS_ENV_FILE}) && chmod 600 ${HANDS_ENV_FILE} `
    + `|| { echo "cannot restore the sandbox environment from ${restartCopy}" >&2; exit 1; }; `
    + `else (umask 077 && printf '{}' > ${HANDS_ENV_FILE}) `
    + `|| { echo "cannot write ${HANDS_ENV_FILE}" >&2; exit 1; }; fi; `;
}

/** The execute-request env for a source's start command: the token, by value. */
export function handsStartExecEnv(handsToken: string): Record<string, string> {
  return { [HANDS_TOKEN_ENV]: handsToken };
}

export async function bootstrapHandsInSandbox(
  execFn: SandboxExecFn,
  sessionId: string,
  mcpPort: string,
  handsToken: string,
  /**
   * The composed sandbox environment. Omitted only by an in-place restart
   * (sandbox/hands-restart.ts), which has no request to compose it from: the
   * private copy the first bootstrap kept is put back instead (see
   * restoreEnvFileCmd).
   */
  env?: Record<string, string>,
): Promise<void> {
  // Preparing the workspace is housekeeping, so it stays out of the job roster
  // the same way the probes do. Counted as a user job it would make a sandbox
  // look briefly busy on every restart, for a mkdir that has already returned.
  const mkdir = await execFn(
    "mkdir -p /workspace && chmod 777 /workspace", "30s", { untracked: true },
  );
  if (mkdir.exitCode !== 0) {
    throw new Error(
      `bootstrap.mkdir_workspace exit_code=${mkdir.exitCode} stderr=${mkdir.stderr.slice(0, 300)}`,
    );
  }

  const envToPlace = env && Object.keys(env).length ? env : undefined;
  // Always handed over: with no environment from the caller this is a restart,
  // and the environment comes from the copy the first bootstrap kept, because
  // the credentials in it are no longer in the pod spec for Hands to inherit.
  const envFile = HANDS_ENV_FILE;
  const baseEnv = handsBaseEnv(sessionId, mcpPort, envFile);
  const restore = envToPlace ? "" : restoreEnvFileCmd();
  const sources = handsBinarySources(baseEnv, envFile)
    .map((s) => (restore ? { ...s, cmd: restore + s.cmd } : s));
  const startEnv = handsStartExecEnv(handsToken);
  const failures: string[] = [];

  try {
    for (const source of sources) {
      logger.info({ sessionId, source: source.name }, "bootstrap.start_hands.attempt");
      // Rewritten per source rather than once, because the guard inside each
      // source reads the file's absence as proof that the Hands it just started
      // consumed it. A source whose Hands read the file and then died would
      // otherwise leave that proof lying around for the next one, which would
      // start with nothing to read and be told it had passed.
      // Housekeeping like the mkdir above: kept off the job roster so a probe
      // landing on it does not reset the sandbox's idle window.
      if (envToPlace) {
        const write = writeEnvFileCmd(envToPlace);
        const wrote = await execFn(write.cmd, "30s", { untracked: true, env: write.env });
        if (wrote.exitCode !== 0) {
          // Fatal rather than degraded: a sandbox without the user's environment
          // fails later, further away, and looks like the user's own mistake.
          throw new Error(
            `bootstrap.write_env exit_code=${wrote.exitCode} stderr=${wrote.stderr.slice(0, 300)}`,
          );
        }
      }
      // Marked as the Hands start so EnvD accounts for the supervisor as
      // infrastructure. Left to be inferred from the script, it would be
      // counted as user work and hold the sandbox open past every idle window.
      const r = await execFn(source.cmd, HANDS_BOOTSTRAP_START_TIMEOUT, { hands: true, env: startEnv });
      if (r.exitCode === 0) {
        logger.info(
          { sessionId, source: source.name, stdout: r.stdout.slice(0, 200) },
          "bootstrap.start_hands.ok",
        );
        return;
      }
      failures.push(`${source.name} exit_code=${r.exitCode} stderr=${r.stderr.slice(0, 200)}`);
      logger.warn(
        { sessionId, source: source.name, exitCode: r.exitCode, stderr: r.stderr.slice(0, 200) },
        "bootstrap.start_hands.source_failed",
      );
    }
  } finally {
    // Hands unlinks the file on a successful start. Every other exit -- a
    // write that failed after an earlier source had already placed it, an
    // exec-channel throw, no source working -- would otherwise leave the
    // caller's keys in /tmp until the pod's TTL.
    if (envFile) await execFn(`rm -f ${envFile}`, "30s", { untracked: true }).catch(() => {});
  }

  // Naming every source that was tried, because the failure that matters is
  // usually the last one and the reason the earlier ones were skipped.
  throw new Error(`bootstrap.start_hands: no source produced a running Hands. Tried: ${failures.join(" | ")}`);
}
