// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * What the AppRunner says to the sandbox: the application's environment
 * (hosted-app design §5.3.3) and the few shell fragments it runs through EnvD.
 *
 * Kept apart from the state machine because none of it decides anything. The
 * environment is a pure function of the manifest, the run and what the API
 * handed over, so "env assembled exactly per env_map" is checked by calling it.
 *
 * Secrets travel in the execute request's `env` map, never in the command
 * string: the Router and EnvD log every command string and neither logs the map.
 */
import { type AppManifestV1, type AppSandboxRole } from "@claw/protocol";
import { APP_SANDBOX_ROLES, appSecretOverridePlaceholder, scrubText } from "@claw/protocol";

/** Single-quote `s` for `sh`. */
export const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

export const INPUT_FILE = "input.json";
export const PID_FILE = "app.pid";
/** Which sandbox and restart generation `app.pid` belongs to. See {@link generationTag}. */
export const MARKER_FILE = "app.sandbox";
export const LOG_FILE = "app.log";
export const EXIT_FILE = "exit.json";
/** The exit status of the command, for one that ends without writing {@link EXIT_FILE}. */
export const EXIT_CODE_FILE = "app.rc";

/**
 * Names the sandbox and restart a pid file was written for. The pid file lives
 * on shared storage and outlives containers: a number left by a gone container
 * can be a live, unrelated process in the next one, and `kill -0` cannot tell.
 */
export const generationTag = (workloadId: string, restarts: number): string => `${workloadId}:${restarts}`;

/**
 * Exit status of {@link expandStateDirCommand} when the template needs
 * `$USER_DATA_PATH` and the sandbox has none, nor any it can be derived from.
 * Deterministic: both come from the workload's volumes and identity, so asking
 * the same sandbox again answers the same.
 */
export const STATE_DIR_NO_USER_DATA = 4;
/** Exit status of a command whose derived user data directory could not be created. */
export const USER_DATA_DIR_NOT_CREATED = 5;

/**
 * Where the start command's env map carries a `USER_ID` of the application's env while
 * the derivation runs: the derivation must read the sandbox's own (SaFE's), and the
 * application must still get its own. See {@link startCommand}.
 */
export const USER_ID_CARRIER = "CLAW_APP_USER_ID";

/** The users directory below a volume's mount path, as SaFE names it (`UserDirsPath`). */
export const USER_DIRS = "users";

/** A mount path usable as a user data root: absolute, plain characters, no `..`. */
export function usableUserDataRoot(path: string): boolean {
  return /^\/[A-Za-z0-9._/-]*$/.test(path) && !path.split("/").includes("..");
}

/**
 * Shell that gives the command a `USER_DATA_PATH` when SaFE set none.
 *
 * SaFE sets `USER_DATA_PATH` only from a workspace volume with `enableUserDir`,
 * as `{mountPath}/users/{userId}` (job-manager `generateUserDir`), where the user
 * id is the workload's, which SaFE also sets as `USER_ID`. A workspace whose
 * hostpath volume has no `enableUserDir` gets neither the variable nor the
 * directory. Then the same path is derived here, from the first of `roots` (the
 * mount paths of the workspace's hostpath volumes, in the workspace's order) that
 * is mounted in this sandbox, and the directory is created when missing.
 *
 * A value SaFE set is never replaced. Nothing is derived without a `USER_ID`
 * that names a directory (SaFE refuses the same ones), or without a mounted
 * root; the variable then stays unset and whoever needs it refuses. A directory
 * that cannot be created exits {@link USER_DATA_DIR_NOT_CREATED}. Empty when there
 * is no usable root: the command is then exactly what it was.
 */
export function userDataPathPrelude(roots: readonly string[]): string {
  const usable = roots.filter(usableUserDataRoot);
  if (usable.length === 0) return "";
  return 'if [ -z "$USER_DATA_PATH" ]; then '
    + 'case "$USER_ID" in ""|.|..|*/*) ;; '
    + `*) for r in ${usable.map(shq).join(" ")}; do if [ -d "$r" ]; then USER_DATA_PATH="$r/${USER_DIRS}/$USER_ID"; break; fi; done ;; esac; `
    + `if [ -n "$USER_DATA_PATH" ]; then mkdir -p "$USER_DATA_PATH" || exit ${USER_DATA_DIR_NOT_CREATED}; export USER_DATA_PATH; fi; `
    + "fi; ";
}

/**
 * Whether the application uses `USER_DATA_PATH` at all: its `state_dir`, its
 * command or its bootstrap file names the variable. Only such an application has
 * one derived for it (and fails without one); any other runs exactly as it did
 * before Claw derived the variable, with no prelude in front of its commands.
 */
export function needsUserDataPath(manifest: Pick<AppManifestV1, "state_dir" | "command" | "bootstrap">): boolean {
  const names = (text: string): boolean => text.includes("USER_DATA_PATH");
  if (names(manifest.state_dir)) return true;
  if (manifest.command.some(names)) return true;
  const boot = manifest.bootstrap?.content_b64;
  return boot !== undefined && names(Buffer.from(boot, "base64").toString("utf8"));
}

/**
 * A command that prints the state directory: the manifest's template with
 * `${run_id}` filled in here and `${USER_DATA_PATH}` left to the sandbox, which
 * is the only place that knows it (derived from `roots` when SaFE set none, see
 * {@link userDataPathPrelude}). Refuses ({@link STATE_DIR_NO_USER_DATA}) when the
 * variable is needed and still empty, because the result would otherwise be a
 * path at the filesystem root.
 */
export function expandStateDirCommand(template: string, runId: string, roots: readonly string[] = []): string {
  const withRun = template.split("${run_id}").join(runId);
  const parts = withRun.split("${USER_DATA_PATH}");
  const word = parts.map(shq).join('"$USER_DATA_PATH"');
  const needed = parts.length > 1;
  const guard = needed ? `[ -n "$USER_DATA_PATH" ] || exit ${STATE_DIR_NO_USER_DATA}; ` : "";
  return `${needed ? userDataPathPrelude(roots) : ""}${guard}printf %s ${word}`;
}

/** A state directory is an absolute path on one line, or the expansion went wrong. */
export function isUsableStateDir(dir: string): boolean {
  return dir.startsWith("/") && dir.length > 1 && !/[\0\n\r]/.test(dir) && !dir.split("/").includes("..");
}

/**
 * The modes of a file the runner writes: `inUserDir` when it lies inside
 * `$USER_DATA_PATH`, `elsewhere` otherwise.
 *
 * The user directory belongs to one user and holds nothing of anyone else's,
 * but that user's Pods do not all run as one account: an application restarted
 * in a new sandbox can run as another account of the same group, and must still
 * read what the runner wrote for it. So inside it a file is readable by the
 * group, and only by the group; anywhere else it stays the writer's own.
 */
export interface FileModes { inUserDir: string; elsewhere: string }

/** `input.json`. It holds the run's input, which carries no credential: those ride in the env map. */
export const INPUT_FILE_MODES: FileModes = { inUserDir: "640", elsewhere: "600" };
/** The manifest's bootstrap file, which the application runs. */
export const BOOTSTRAP_FILE_MODES: FileModes = { inUserDir: "750", elsewhere: "700" };

/**
 * Write base64 `$CLAW_FILE_B64` to `path` atomically. The content rides in the env map.
 *
 * The mode is chosen in the sandbox, which is the only place that knows
 * `$USER_DATA_PATH`; an unset or root `$USER_DATA_PATH` means `elsewhere`. A
 * temporary file left by an interrupted write is removed first: written by
 * another account, it could not be truncated. `roots`: see {@link userDataPathPrelude}.
 */
export function writeFileCommand(path: string, modes: FileModes, roots: readonly string[] = []): string {
  const p = shq(path);
  return `${userDataPathPrelude(roots)}mkdir -p "$(dirname ${p})" && rm -f ${p}.tmp && printf %s "$CLAW_FILE_B64" | base64 -d > ${p}.tmp && `
    + `u="\${USER_DATA_PATH%/}" && m=${modes.elsewhere} && `
    + `if [ -n "$u" ]; then case ${p} in "$u"/*) m=${modes.inUserDir} ;; esac; fi && `
    + `chmod "$m" ${p}.tmp && mv -f ${p}.tmp ${p}`;
}

export type ProbeVerdict = "alive" | "dead" | "none";

/**
 * Is the process of this generation running? `none` is "nothing was started for
 * this generation", which is not the same as dead: a dead process has a result
 * to read, a missing one has to be started.
 */
export function probeCommand(stateDir: string, tag: string): string {
  const d = shq(stateDir);
  return `if [ "$(cat ${d}/${MARKER_FILE} 2>/dev/null)" != ${shq(tag)} ]; then echo none; `
    + `elif kill -0 "$(cat ${d}/${PID_FILE} 2>/dev/null)" 2>/dev/null; then echo alive; else echo dead; fi`;
}

/**
 * SIGTERM to the application of this generation (finishing step 1). Guarded by
 * the same marker as the probe, so a pid left by a gone container is not
 * signalled: `kill -TERM $(cat app.pid)` would hit whatever holds the number.
 */
export function stopCommand(stateDir: string, tag: string): string {
  const d = shq(stateDir);
  // The application was started with `setsid`, so it leads its own process group
  // (pgid = pid) and its children (a launcher's workers) are in it: signalling the
  // group reaches them too, where signalling the leader alone would leave them to be
  // killed hard when the sandbox stops. Falls back to the leader if the group cannot be signalled.
  return `if [ "$(cat ${d}/${MARKER_FILE} 2>/dev/null)" = ${shq(tag)} ]; then `
    + `p="$(cat ${d}/${PID_FILE} 2>/dev/null)"; `
    + `kill -TERM "-$p" 2>/dev/null || kill -TERM "$p" 2>/dev/null; echo sent; else echo none; fi`;
}

/** SIGKILL the application of this generation after the TERM grace has passed. */
export function killCommand(stateDir: string, tag: string): string {
  const d = shq(stateDir);
  return `if [ "$(cat ${d}/${MARKER_FILE} 2>/dev/null)" = ${shq(tag)} ]; then `
    + `p="$(cat ${d}/${PID_FILE} 2>/dev/null)"; `
    + `kill -KILL "-$p" 2>/dev/null || kill -KILL "$p" 2>/dev/null; echo sent; else echo none; fi`;
}

export function parseProbe(stdout: string): ProbeVerdict | null {
  const word = stdout.trim();
  return word === "alive" || word === "dead" || word === "none" ? word : null;
}

/** Exit status of {@link readExitCommand} when there is no `exit.json`. */
export const EXIT_ABSENT = 3;

export function readExitCommand(stateDir: string): string {
  const f = shq(`${stateDir}/${EXIT_FILE}`);
  return `if [ -f ${f} ]; then cat ${f}; else exit ${EXIT_ABSENT}; fi`;
}

export function readExitCodeCommand(stateDir: string): string {
  return `cat ${shq(`${stateDir}/${EXIT_CODE_FILE}`)} 2>/dev/null`;
}

/** Seconds are not needed: a holder that is alive is told by its pid, not by the clock. */
const START_LOCK = ".start.lock";
/** Held only while a stale {@link START_LOCK} is being removed. */
const BREAK_LOCK = ".start.lock.break";

/**
 * Start the application detached, unless it is already running here.
 *
 * Two things can reach this command at once: two Brains (a takeover while the
 * old Brain's last tick is still in flight), and a tick that wrongly concluded
 * the process was dead. So it serialises and it checks, both inside the sandbox,
 * which is the only place that can:
 *
 *  - A symlink is the lock (creating one is atomic and writes its holder). A contender prints `busy` and leaves the
 *    decision to the next tick's probe. A lock whose holder is no longer alive is
 *    taken over, through a second symlink that only one contender can hold, so
 *    two contenders taking over the same dead lock cannot both proceed and a
 *    fresh lock is never removed as stale (no `flock`: the images need not have it).
 *  - Under the lock, a live process of this sandbox, whatever its restart
 *    generation, means `already`: the marker is moved to this generation, so the
 *    probe agrees with reality, and nothing is launched.
 *
 * The marker is written before the launch so a launch that is never recorded
 * still names its generation.
 */
export function startCommand(manifest: AppManifestV1, stateDir: string, tag: string, roots: readonly string[] = []): string {
  const d = shq(stateDir);
  const workload = tag.slice(0, tag.lastIndexOf(":"));
  const argv = manifest.command.map(shq).join(" ");
  const events = manifest.events ? `mkdir -p ${shq(`${stateDir}/${manifest.events.dir}`)} && ` : "";
  // The application gets the same USER_DATA_PATH the state directory was expanded with,
  // derived from the sandbox's own USER_ID; a USER_ID of the application's env, carried
  // under another name past the derivation (see USER_ID_CARRIER), is its own again after.
  const prelude = userDataPathPrelude(roots);
  return [
    ...(prelude ? [
      prelude.replace(/; $/, ""),
      `if [ -n "\${${USER_ID_CARRIER}+x}" ]; then USER_ID="$${USER_ID_CARRIER}"; export USER_ID; unset ${USER_ID_CARRIER}; fi`,
    ] : []),
    `mkdir -p ${d} && ${events}cd ${d} || exit 1`,
    // The lock is a symlink whose target is "<pid>|<sandbox>": creating it is one
    // atomic step that also writes the holder, so a contender never sees a lock with
    // no owner written yet. It lives on shared storage and outlives containers, and a
    // pid left by a gone container can be a live, unrelated process in the next one,
    // so a holder only counts when it is of THIS sandbox as well as alive: a lock
    // of another sandbox is stale. (A directory left by an older version reads as
    // an owner-less, stale lock.)
    `if ! ln -s "$$|"${shq(workload)} ${START_LOCK} 2>/dev/null; then`,
    `  held=$(readlink ${START_LOCK} 2>/dev/null); holder=\${held%%|*}; lockwl=\${held#*|}`,
    `  if [ -n "$held" ] && [ "$lockwl" = ${shq(workload)} ] && kill -0 "$holder" 2>/dev/null; then echo busy; exit 0; fi`,
    // A lock that is gone by the time it is read was released by a holder that had just finished: there is
    // nothing stale to break, and "nothing" is not a value to compare against later, because by then a
    // contender may have taken the lock and the comparison would still match. Ask for the lock again.
    `  if [ -z "$held" ] && [ ! -e ${START_LOCK} ] && [ ! -L ${START_LOCK} ]; then`,
    `    ln -s "$$|"${shq(workload)} ${START_LOCK} 2>/dev/null || { echo busy; exit 0; }`,
    `  else`,
    // Breaking a stale lock is itself serialised: `rm -rf` of a lock judged stale a moment ago can
    // delete a fresh lock another contender created in between, and then both proceed. Only the
    // holder of the break link may remove the lock, and only while it is still the very one judged stale.
    `    if ! ln -s "$$|"${shq(workload)} ${BREAK_LOCK} 2>/dev/null; then`,
    `      bheld=$(readlink ${BREAK_LOCK} 2>/dev/null); bholder=\${bheld%%|*}; bwl=\${bheld#*|}`,
    // A break link that cannot be read is one that was just released: leave it to the next tick.
    `      if [ -z "$bheld" ] || { [ "$bwl" = ${shq(workload)} ] && kill -0 "$bholder" 2>/dev/null; }; then echo busy; exit 0; fi`,
    `      rm -f ${BREAK_LOCK}; ln -s "$$|"${shq(workload)} ${BREAK_LOCK} 2>/dev/null || { echo busy; exit 0; }`,
    `    fi`,
    `    now=$(readlink ${START_LOCK} 2>/dev/null)`,
    // An owner-less lock is a directory left by an older version, and only that may be removed on an empty read.
    `    if [ "$now" = "$held" ] && { [ -n "$held" ] || { [ -d ${START_LOCK} ] && [ ! -L ${START_LOCK} ]; }; }; then rm -rf ${START_LOCK}; fi`,
    `    ln -s "$$|"${shq(workload)} ${START_LOCK} 2>/dev/null; got=$?`,
    `    rm -f ${BREAK_LOCK}`,
    `    if [ "$got" -ne 0 ]; then echo busy; exit 0; fi`,
    `  fi`,
    `fi`,
    `trap 'rm -rf ${START_LOCK}' EXIT`,
    `marker=$(cat ${MARKER_FILE} 2>/dev/null)`,
    `if [ "\${marker%:*}" = ${shq(workload)} ] && kill -0 "$(cat ${PID_FILE} 2>/dev/null)" 2>/dev/null; then`,
    `  printf %s ${shq(tag)} >${MARKER_FILE}; echo already; exit 0`,
    `fi`,
    // The previous generation's exit record is not this one's: a generation that
    // dies without writing one must read as having none, not as the last one's.
    `rm -f ${shq(EXIT_FILE)} ${shq(EXIT_CODE_FILE)}`,
    `printf %s ${shq(tag)} >${MARKER_FILE}`,
    // A shell stays as the group's leader to record how the command ended. It catches the signals sent to a group to stop or
    // poke it, so none of them ends it before the command; the subshell gives the command the default handling back. bash
    // where there is one: dash drops environment variables whose names are not shell identifiers.
    `shell=$(command -v bash || echo sh)`,
    `setsid "$shell" -c ${shq(`trap : TERM HUP USR1 USR2; (exec "$@"); echo $? >${EXIT_CODE_FILE}`)} sh ${argv} >>${LOG_FILE} 2>&1 </dev/null & echo $! >${PID_FILE}`,
    "echo started",
  ].join("\n");
}

export interface AppEnvSources {
  runId: string;
  sessionId: string;
  createdAt: string;
  manifest: AppManifestV1;
  stateDir: string;
  mcpToken: string;
  grantKeys: Partial<Record<AppSandboxRole, string>>;
  /**
   * The values of the env overrides the plugin declares secret, by variable name (the API opens them from the run's
   * sealed column). They replace the placeholders the stored manifest's `env` holds for them.
   */
  overrideEnv?: Record<string, string>;
  grantLimits: Record<string, unknown> | null;
  /** The grant's template names (`{ role: { cards: name } }`); absent when no grant was issued. */
  sandboxTemplates?: Record<string, Record<string, string>> | null;
  nodeName: string | null;
  /** Set under the fixed names `E2B_API_URL` and `E2B_SANDBOX_URL`. */
  e2bApiUrl?: string;
  e2bSandboxUrl?: string;
}

/**
 * The application's environment. Later sources win, in this order: the
 * manifest's `env`, the secret overrides over it (the manifest holds a placeholder
 * for each), the facilities `env_map` names, and last
 * the two names the platform owns (`CLAW_SESSION_ID`, `NODE_NAME`), which a
 * manifest cannot set at all (validateAppManifest reserves them).
 *
 * Only facilities the manifest maps are injected, and the MCP ones only when
 * `mcp` is declared. `E2B_API_URL` and `E2B_SANDBOX_URL` are fixed names.
 * `mcp_public_url` and `result_archive` stay unset.
 */
export function buildAppEnv(s: AppEnvSources): Record<string, string> {
  const { manifest } = s;
  const map = manifest.env_map ?? {};
  // The run input is not a source: Claw hands it to the app as a file
  // (`env_map.input_file`) and never reads a value out of it.
  const env: Record<string, string> = { ...(manifest.env ?? {}), ...(s.overrideEnv ?? {}) };
  const set = (name: string | undefined, value: string | undefined): void => {
    if (name && value !== undefined) env[name] = value;
  };
  set(map.run_id, s.runId);
  set(map.run_created_at, s.createdAt);
  set(map.state_dir, s.stateDir);
  set(map.input_file, `${s.stateDir}/${INPUT_FILE}`);
  set(map.events_dir, manifest.events ? `${s.stateDir}/${manifest.events.dir}` : undefined);
  if (manifest.mcp) {
    set(map.mcp_port, String(manifest.mcp.port));
    set(map.mcp_token, s.mcpToken);
  }
  for (const role of APP_SANDBOX_ROLES) set(map.sandbox_keys?.[role], s.grantKeys[role]);
  set(map.grant_limits, s.grantLimits ? JSON.stringify(s.grantLimits) : undefined);
  // The names the grant service returned, stored on the run; never the manifest's own array.
  set(map.sandbox_templates, s.sandboxTemplates && Object.keys(s.sandboxTemplates).length > 0 ? JSON.stringify(s.sandboxTemplates) : undefined);
  if (s.e2bApiUrl) env.E2B_API_URL = s.e2bApiUrl;
  if (s.e2bSandboxUrl) env.E2B_SANDBOX_URL = s.e2bSandboxUrl;
  env.CLAW_SESSION_ID = s.sessionId;
  if (s.nodeName) env.NODE_NAME = s.nodeName;
  return env;
}

/**
 * The variables of the manifest's `env` that hold run `runId`'s placeholder for a secret override and have no value in
 * `overrideEnv`: an API that does not serve them (a replica of an older release), or a row that lost them. A run is neither started
 * nor its output handled as if the set of secrets were complete while this is not empty. The placeholder names the run, so no
 * other text of a manifest is taken for it. Own keys only: `constructor` is not a served value.
 */
export function unservedSecretOverrides(
  env: Record<string, string> | undefined,
  overrideEnv: Record<string, string> | null | undefined,
  runId: string,
): string[] {
  const placeholder = appSecretOverridePlaceholder(runId);
  return Object.entries(env ?? {})
    .filter(([name, value]) => value === placeholder && !(overrideEnv && Object.hasOwn(overrideEnv, name)))
    .map(([name]) => name);
}

/** Every secret value an environment built from these sources carries. */
export function secretValuesOf(s: Pick<AppEnvSources, "mcpToken" | "grantKeys" | "overrideEnv"> & { platformKey?: string }): string[] {
  // platformKey: the session owner's key the sandbox carries as the model credential.
  return [s.mcpToken, s.platformKey, ...Object.values(s.grantKeys), ...Object.values(s.overrideEnv ?? {})]
    .filter((v): v is string => typeof v === "string" && v.length > 0);
}

/** `text` with every secret value replaced (the shared rule; see protocol `scrubText`). */
export function scrub(text: string, secrets: readonly string[]): string {
  return scrubText(text, secrets);
}
