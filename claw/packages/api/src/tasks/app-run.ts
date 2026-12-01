// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Creation and admission of an app run: `POST /v1/sessions/:sessionId/tasks`
 * with `mode: "app"` (hosted-app design §5.3.1).
 *
 * The route owns the HTTP and Idempotency-Key handling (routes/app-run-create.ts);
 * this module owns the decisions, in the order the design gives them:
 *
 *   1. the plugin exists, the caller may use it, and its manifest is valid;
 *   2. the input is a JSON object within the manifest's size limit (its size is
 *      the only thing looked at: Claw never parses the input, it hands it to the
 *      app as it came);
 *   3. `resources` (image, gpus, workspace, cpu, memory, grant) is valid for the
 *      manifest, and the grant is clamped to the platform caps;
 *   4. every workspace `resources` names exists and the caller may use it;
 *   5. the session has no other unfinished app run.
 *
 * Checks 1-4 read only, and run before any transaction is opened. The grant is
 * issued next, still outside every lock (see AppGrantHooks). Check 5 and the
 * writes run inside `withAdmissionTransaction`, so a refusal at any point leaves
 * no `claw_tasks` row and no `claw_app_runs` row behind, and a grant signed for a
 * run that was not recorded is revoked.
 *
 * Nothing here executes the app. After this commits the task is dispatched as
 * any other and Brain, which does not run apps yet, refuses it as not
 * implemented.
 */
import { createHash, createHmac } from "node:crypto";
import type { PoolClient } from "pg";
import {
  APP_GPU_RESOURCE,
  APP_MAX_RUNTIME_SEC,
  APP_SANDBOX_ROLES,
  appGrantTemplates,
  appSecretOverridePlaceholder,
  appStopGraceSec,
  appTemplateWorkspace,
  templateMountRefusals,
  templateMountsOf,
  isGpuResourceKey,
  resolveAppResources,
  validateAppManifest,
  type AppContainerCaps,
  type AppGrantLimits,
  type AppManifestIssue,
  type AppManifestV1,
  type AppResourcesIssue,
  type AppSandboxRole,
  type ResolvedAppResources,
} from "@claw/protocol";
import { APP_CONTAINER_CAPS, APP_GRANT_ISSUE_TIMEOUT_MS, APP_GRANT_REVOKE_RETRY_MS, APP_RUNS_ENABLED, APP_SANDBOX_CAPS, SAFE_API_URL, isKubernetesMode } from "../config.js";
import { devAuthBypassEnabled } from "../auth/middleware.js";
import { isAdmin, type UserInfo } from "../auth/models.js";
import { assertSessionCredentialsForDispatch, MissingPlatformKeyError, stampSessionCredentials } from "../auth/session-credentials.js";
import { newMcpToken, sealAppRunSecret } from "../crypto/app-run-secrets.js";
import { userEnvMasterKey } from "../crypto/user-env.js";
import { sessionWithholdsSandboxKeys } from "../github-review/session-tools.js";
import { db } from "../infra/db.js";
import { canViewPlugin } from "../marketplace/plugins.js";
import { holdPluginForAdmission, PLUGIN_NOT_EXPIRED_SQL } from "../marketplace/plugin-expiry.js";
import {
  applyAppOverrides,
  checkOverrides,
  hasOverrides,
  overrideKeys,
  overridesAudit,
  secretEnvNames,
  storedOverridable,
  type OverrideValues,
} from "../marketplace/plugin-overrides.js";
import pino from "pino";
import { withAdmissionTransaction } from "./admission.js";
import { createSingleTask, isCreateRefusal, isSandboxWorkspaceRefusal, isTopologyRefusal } from "./dag-expander.js";
import { sandboxWorkspaceRefusal, type SandboxWorkspaceRefusal } from "./sandbox-workspaces.js";
import { newTaskId, ulid } from "./ids.js";

const logger = pino({ name: "app-run" });

/** Applied when the manifest sets no `limits.input_max_bytes`. */
export const APP_INPUT_MAX_BYTES_DEFAULT = 1024 * 1024;

// ---------------------------------------------------------------------------
// Ports
// ---------------------------------------------------------------------------

/** What the grant hook is told about the run it is issuing for. */
export interface AppGrantRun {
  /** New for every attempt (never derived from the Idempotency-Key). */
  grantId: string;
  /** Generated before the transaction and used as the task's id when it is created. */
  taskId: string;
  sessionId: string;
  userId: string;
  pluginId: number;
}

/** What an issued grant leaves on the run. */
export interface AppGrantIssued {
  /** The grant's keys, by role. Sealed before they are written. */
  keys?: Partial<Record<AppSandboxRole, string>>;
  /** The limits actually granted (no keys). */
  limits?: Record<string, unknown>;
  /** The template names the grant made available, `{ role: { cards: name } }`. No secret; stored as is. */
  templates?: Record<string, Record<string, string>>;
  expiresAt?: Date | string | null;
}

/** What the grant is issued from: the run's effective resources and the templates it hands over. */
export interface AppGrantRequest {
  /** Validated, defaulted and clamped; `resources.grant` is what to issue. */
  resources: ResolvedAppResources;
  /** The manifest's templates, with the run's image and workspace filled in where a template sets none. */
  templates: Array<Record<string, unknown>>;
  /** The caller's SaFE platform key. The grant service seals it. */
  platformKey?: string;
  /** Display name stored on the grant. The user id is used when this is empty. */
  userName?: string;
}

/**
 * Grant hook points (sandbox-layering #4). `issue` and `revoke` exist here;
 * `env` and `extend` belong to the places that call them and arrive with those
 * callers.
 *
 * `issue` runs BEFORE the creation transaction, outside the fleet-wide admission
 * lock and the per-session lock, so a slow or hung grant service cannot hold
 * either; it is also given an AbortSignal that fires after
 * `APP_GRANT_ISSUE_TIMEOUT_MS`, and a call that outlasts it is treated as failed
 * (503). The task id is generated up front and handed in; the task row does not
 * exist yet.
 *
 * `grantId` is NEW FOR EVERY ATTEMPT. It is not derived from the
 * Idempotency-Key: a retry after a refusal or failure signs a different grant,
 * and the id is bound to a run only when that run is committed. So `issue` is
 * never asked for an id that was revoked, and an attempt only ever revokes the id
 * it signed itself, which no other attempt can hold. (A key that already has a run
 * is answered by replay before any attempt is made.)
 *
 * If the transaction then refuses or fails and the database has no run row for
 * this attempt's task, `revoke` is called with the same run (best effort, with
 * the same timeout, logged, never fails the request). It must be idempotent and
 * treat an unknown grant as done. It is not called when this attempt's run row
 * exists. The default does nothing: no grant is issued and none is stored.
 */
export interface AppGrantHooks {
  issue(
    run: AppGrantRun,
    manifest: AppManifestV1,
    request: AppGrantRequest,
    signal?: AbortSignal,
  ): Promise<AppGrantIssued | void>;
  revoke?(run: AppGrantRun, signal?: AbortSignal): Promise<void>;
}

export type WorkspaceVerdict = "ok" | "not_found" | "forbidden";

/** The caller's own credentials, as presented to this API. */
export interface CallerAuth {
  authorization?: string;
  cookie?: string;
}

export class WorkspaceCheckUnavailableError extends Error {}
/** The deployment has no SaFE to ask (kubernetes/BYOK mode): app runs cannot name a workspace there. */
export class WorkspaceCheckUnsupportedError extends Error {}

export interface AppRunPorts {
  enabled(): boolean;
  /** The platform caps on a grant (`APP_SANDBOX_CAPS`); an item with no cap is not capped. */
  caps(): AppGrantLimits;
  /** The most one app container may ask for (`APP_CONTAINER_CAPS`; one node by default). */
  containerCaps(): AppContainerCaps;
  /** Whether `workspaceId` exists and `caller` may use it. Throws WorkspaceCheckUnavailableError when it cannot tell. */
  workspaceAccess(auth: CallerAuth, workspaceId: string): Promise<WorkspaceVerdict>;
  /**
   * The `volumes` of the workspace, read as the caller; asked only for a run
   * whose sandbox templates declare `host_mounts`. Throws WorkspaceCheckUnavailableError
   * when it cannot tell.
   */
  workspaceVolumes(auth: CallerAuth, workspaceId: string): Promise<WorkspaceVolumes>;
  grant: AppGrantHooks;
}

/** What {@link AppRunPorts.workspaceVolumes} answers: the volumes, or why the workspace is not readable. */
export type WorkspaceVolumes = { volumes: unknown[] } | { verdict: Exclude<WorkspaceVerdict, "ok"> };

/**
 * Asks SaFE, as the caller: the workspace is a SaFE object and SaFE is what
 * decides who may use it, so the caller's own credential is what gets asked,
 * never a service credential that would answer yes for everybody.
 */
export async function safeWorkspaceAccess(
  auth: CallerAuth,
  workspaceId: string,
): Promise<WorkspaceVerdict> {
  // The dev bypass has no credential to forward and treats everyone as an admin:
  // skip the check, loudly.
  if (devAuthBypassEnabled()) {
    logger.warn({ workspaceId }, "app_run.workspace_check_skipped_dev_auth_bypass");
    return "ok";
  }
  // kubernetes/BYOK mode has no SaFE and its callers hold an LLM-gateway key, not
  // a SaFE credential: asking would answer 403 for a reason that is not theirs.
  if (isKubernetesMode()) throw new WorkspaceCheckUnsupportedError("no SaFE in kubernetes mode");
  if (!SAFE_API_URL) throw new WorkspaceCheckUnavailableError("SAFE_API_URL is not configured");
  if (!auth.authorization && !auth.cookie) return "forbidden";
  const headers: Record<string, string> = {};
  if (auth.authorization) headers.authorization = auth.authorization;
  if (auth.cookie) headers.cookie = auth.cookie;
  let status: number;
  try {
    const resp = await fetch(
      `${SAFE_API_URL}/api/v1/workspaces/${encodeURIComponent(workspaceId)}`,
      { method: "GET", headers, signal: AbortSignal.timeout(5000) },
    );
    status = resp.status;
    await resp.body?.cancel().catch(() => {});
  } catch (err) {
    throw new WorkspaceCheckUnavailableError(err instanceof Error ? err.message : String(err));
  }
  if (status >= 200 && status < 300) return "ok";
  if (status === 404) return "not_found";
  if (status === 401 || status === 403) return "forbidden";
  throw new WorkspaceCheckUnavailableError(`SaFE answered ${status}`);
}

/**
 * The workspace's `volumes` from SaFE's workspace detail, asked as the caller
 * (as {@link safeWorkspaceAccess} asks). The dev bypass has no credential to
 * ask with, and a template mount is never admitted without knowing what the
 * workspace grants, so it cannot tell.
 */
export async function safeWorkspaceVolumes(auth: CallerAuth, workspaceId: string): Promise<WorkspaceVolumes> {
  if (devAuthBypassEnabled()) throw new WorkspaceCheckUnavailableError("the dev auth bypass has no credential to read workspace volumes");
  if (isKubernetesMode()) throw new WorkspaceCheckUnsupportedError("no SaFE in kubernetes mode");
  if (!SAFE_API_URL) throw new WorkspaceCheckUnavailableError("SAFE_API_URL is not configured");
  if (!auth.authorization && !auth.cookie) return { verdict: "forbidden" };
  const headers: Record<string, string> = {};
  if (auth.authorization) headers.authorization = auth.authorization;
  if (auth.cookie) headers.cookie = auth.cookie;
  let resp: Response;
  try {
    resp = await fetch(
      `${SAFE_API_URL}/api/v1/workspaces/${encodeURIComponent(workspaceId)}`,
      { method: "GET", headers, signal: AbortSignal.timeout(5000) },
    );
  } catch (err) {
    throw new WorkspaceCheckUnavailableError(err instanceof Error ? err.message : String(err));
  }
  if (resp.status === 404 || resp.status === 401 || resp.status === 403) {
    await resp.body?.cancel().catch(() => {});
    return { verdict: resp.status === 404 ? "not_found" : "forbidden" };
  }
  if (resp.status < 200 || resp.status >= 300) {
    await resp.body?.cancel().catch(() => {});
    throw new WorkspaceCheckUnavailableError(`SaFE answered ${resp.status}`);
  }
  const body = await resp.json().catch(() => null) as { volumes?: unknown } | null;
  if (!body || typeof body !== "object") throw new WorkspaceCheckUnavailableError("SaFE answered an unreadable workspace");
  if (body.volumes === undefined || body.volumes === null) return { volumes: [] };
  if (!Array.isArray(body.volumes)) throw new WorkspaceCheckUnavailableError("SaFE answered unreadable workspace volumes");
  return { volumes: body.volumes };
}

export const appRunPorts: AppRunPorts = {
  enabled: () => APP_RUNS_ENABLED,
  caps: () => APP_SANDBOX_CAPS,
  containerCaps: () => APP_CONTAINER_CAPS,
  workspaceAccess: safeWorkspaceAccess,
  workspaceVolumes: safeWorkspaceVolumes,
  grant: { issue: async () => undefined },
};

// ---------------------------------------------------------------------------
// Pure planning
// ---------------------------------------------------------------------------

export interface AppRunPlan {
  sandboxSpec: Record<string, unknown>;
  /** The workspace the app container lands in. */
  workspaceId: string;
  /** Every distinct workspace `resources` names, the container's first. */
  workspaceIds: string[];
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * The sandbox spec and workspaces of a run, from its resolved resources. The
 * manifest's `container.resources` are the defaults; a requested cpu or memory
 * replaces its own key, and the GPU key is written from the requested count only.
 * Nothing here sees the input.
 */
export function planAppRun(manifest: AppManifestV1, r: ResolvedAppResources): AppRunPlan {
  const resources: Record<string, string> = { ...(manifest.container.resources ?? {}) };
  // The GPU count is the request's alone: whatever GPU key a manifest carries
  // (validateAppManifest refuses one; this is the second line) is dropped, so the
  // spec has one GPU key and it is the one admission counts.
  for (const k of Object.keys(resources)) if (isGpuResourceKey(k)) delete resources[k];
  if (r.gpus > 0) resources[APP_GPU_RESOURCE] = String(r.gpus);
  if (r.cpu !== undefined) resources.cpu = String(r.cpu);
  if (r.memoryGi !== undefined) resources.memory = `${r.memoryGi}Gi`;
  const sandboxSpec: Record<string, unknown> = { handle: "app", image: r.image, namespace: r.workspace };
  // Kept for a later reissue. Omitted when it is the app workspace, which is
  // already `namespace`, so an older spec still means "the same workspace".
  if (r.sandboxWorkspace !== r.workspace) sandboxSpec.sandbox_workspace = r.sandboxWorkspace;
  if (Object.keys(resources).length > 0) sandboxSpec.resources = resources;
  const workspaceIds = [r.workspace];
  if (!workspaceIds.includes(r.sandboxWorkspace)) workspaceIds.push(r.sandboxWorkspace);
  return { sandboxSpec, workspaceId: r.workspace, workspaceIds };
}

/**
 * A grant id for one attempt. Never reused, never derived from the Idempotency-Key.
 * A DNS-1123 label (`gr-` plus a ulid): Agent Sandbox stores it as the grant's name.
 */
export function newGrantId(): string {
  return `gr-${ulid().toLowerCase()}`;
}

/** Run `fn` with an AbortSignal that fires after `ms`; a call that has not returned by then fails. */
async function withTimeout<T>(ms: number, what: string, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ctl = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`${what} timed out after ${ms}ms`);
      ctl.abort(err);
      reject(err);
    }, ms);
  });
  try {
    return await Promise.race([fn(ctl.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Admission
// ---------------------------------------------------------------------------

export interface AppRunRequest {
  sessionId: string;
  user: UserInfo;
  auth: CallerAuth;
  body: { plugin_id?: unknown; input?: unknown; resources?: unknown; overrides?: unknown };
  idemKey: string | null;
  /**
   * Hash of the request body, computed once by the route (see appRunRequestHash) for its replay checks. The hash
   * stored with a run that has env overrides is not this one: see {@link storedRequestHash}.
   */
  requestHash: string;
}

export interface AppRunOutcome {
  statusCode: number;
  response: Record<string, unknown>;
}

const refuse = (statusCode: number, error: string, extra: Record<string, unknown> = {}): AppRunOutcome => ({
  statusCode, response: { ok: false, error, ...extra },
});

/** A workspace the deployment does not isolate: 400, with the same body every other route answers. */
const refuseWorkspace = (body: SandboxWorkspaceRefusal): AppRunOutcome => ({ statusCode: 400, response: { ...body } });

/** What an Idempotency-Key already created in a session. */
export interface AppRunByKey {
  taskId: string;
  /** Null on a row written before the column existed. */
  createdBy: string | null;
  requestHash: string | null;
  /**
   * The env variables the run sealed as secrets, from the placeholders its stored manifest holds: the set its `requestHash`
   * was computed under, whatever the plugin's declaration says now.
   */
  secretNames: string[];
}

/** The run an Idempotency-Key already created in this session, if any. */
export async function findAppRunByIdempotencyKey(
  sessionId: string,
  idemKey: string,
  q: { query: typeof db.query } = db,
): Promise<AppRunByKey | null> {
  const r = await q.query(
    "SELECT task_id, created_by, request_hash, manifest->'env' AS env FROM claw_app_runs WHERE session_id = $1 AND idempotency_key = $2",
    [sessionId, idemKey],
  );
  const row = r.rows[0] as { task_id: string; created_by: string | null; request_hash: string | null; env: unknown } | undefined;
  if (!row) return null;
  const placeholder = appSecretOverridePlaceholder(row.task_id);
  const secretNames = isPlainObject(row.env)
    ? Object.entries(row.env).filter(([, v]) => v === placeholder).map(([name]) => name)
    : [];
  return { taskId: row.task_id, createdBy: row.created_by, requestHash: row.request_hash, secretNames };
}

/** Canonical JSON: object keys sorted, so the same request hashes the same however it was spelled. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (typeof v === "object" && v !== null) {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

/**
 * The value of a secret override as the request hash holds it: a keyed digest
 * (HMAC-SHA-256 under a key derived from the master key that seals the run's
 * secrets), so the hash, which is stored in the clear, cannot be used to test
 * guesses of the value the way a plain hash of the whole request could be. The
 * same value under the same variable name gives the same digest, so a replay of
 * the request still matches.
 */
function secretOverrideDigest(name: string, value: unknown): string {
  const key = createHmac("sha256", userEnvMasterKey()).update("claw.app-run-request/secret-override-key/v1").digest();
  return createHmac("sha256", key).update(`${name}\n${canonical(value)}`).digest("hex");
}

/**
 * The `overrides` of a request as it is hashed: each env value named in `secretEnv`
 * is replaced by its keyed digest. Anything else is left exactly as it came.
 */
function overridesForHash(overrides: unknown, secretEnv: ReadonlySet<string>): unknown {
  if (secretEnv.size === 0 || !isPlainObject(overrides) || !isPlainObject(overrides.env)) return overrides;
  const env = Object.fromEntries(
    Object.entries(overrides.env).map(([name, value]) => [name, secretEnv.has(name) ? { keyed_digest: secretOverrideDigest(name, value) } : value]),
  );
  return { ...overrides, env };
}

/**
 * What an Idempotency-Key is bound to: the request's plugin, input, resources and
 * overrides. `overrides` joins the hashed document only when the request has
 * one, so a request without it hashes as it did before the field existed.
 *
 * `secretEnv` names the env overrides the plugin declares secret
 * ({@link secretEnvOverrideNames}); their values enter the hash as keyed digests.
 * A request that sets none of them hashes exactly as before.
 */
export function appRunRequestHash(
  body: { plugin_id?: unknown; input?: unknown; resources?: unknown; overrides?: unknown },
  secretEnv: ReadonlySet<string> = new Set(),
): string {
  const doc: Record<string, unknown> = { plugin_id: body.plugin_id, input: body.input, resources: body.resources ?? null };
  if (body.overrides !== undefined && body.overrides !== null) doc.overrides = overridesForHash(body.overrides, secretEnv);
  return createHash("sha256")
    .update(`claw.app-run-request/v1\n${canonical(doc)}`)
    .digest("hex");
}

/** `doc` with its `env` entry for each of `names` set to `placeholder`; `doc` itself when there are none. */
function putPlaceholders<T extends { env?: Record<string, string> }>(doc: T, names: string[], placeholder: string): T {
  if (names.length === 0) return doc;
  return { ...doc, env: { ...(doc.env ?? {}), ...Object.fromEntries(names.map((name) => [name, placeholder])) } };
}

/**
 * The hash to store with the run. A request without env overrides is hashed the same
 * whichever of its variables are secret, so the route's hash is the one. One that has
 * env overrides is hashed again from the variables THIS admission sealed, which come from
 * the plugin row it checked the request against: the route read the declaration earlier,
 * and a plugin that made a variable secret in between would otherwise leave a plain hash,
 * which holds the value, beside the sealed copy.
 */
function storedRequestHash(req: AppRunRequest, secrets: Record<string, string> | undefined): string {
  const overrides = req.body.overrides;
  if (!isPlainObject(overrides) || !isPlainObject(overrides.env) || Object.keys(overrides.env).length === 0) return req.requestHash;
  return appRunRequestHash(req.body, new Set(Object.keys(secrets ?? {})));
}

/**
 * The names among the request's `overrides.env` that the plugin declares
 * `secret: true`, for {@link appRunRequestHash}. Reads only the plugin's
 * declaration, and only when the request sets an env override at all; a plugin
 * that is not there declares nothing, and the admission refuses it later.
 */
export async function secretEnvOverrideNames(
  body: { plugin_id?: unknown; overrides?: unknown },
  q: { query: typeof db.query } = db,
): Promise<Set<string>> {
  const env = isPlainObject(body.overrides) && isPlainObject(body.overrides.env) ? body.overrides.env : undefined;
  const id = body.plugin_id;
  if (!env || Object.keys(env).length === 0 || typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return new Set();
  const row = (await q.query("SELECT overridable FROM plugins WHERE id = $1", [id])).rows[0] as { overridable: unknown } | undefined;
  return row ? secretEnvNames(row.overridable, Object.keys(env)) : new Set();
}

export async function activeAppRunTaskId(sessionId: string, client: { query: typeof db.query } | PoolClient): Promise<string | null> {
  const r = await client.query(
    `SELECT r.task_id FROM claw_app_runs r JOIN claw_tasks t ON t.task_id = r.task_id
      WHERE r.session_id = $1 AND r.state <> 'ended'
        AND t.status NOT IN ('completed','failed','cancelled')
      LIMIT 1`,
    [sessionId],
  );
  return (r.rows[0]?.task_id as string | undefined) ?? null;
}

const issueText = (issues: AppManifestIssue[]) => issues.slice(0, 20);

/** Checks 1-3. A refusal is returned; success returns what the writes need. */
export async function checkAppRunRequest(
  req: AppRunRequest,
  ports: AppRunPorts = appRunPorts,
): Promise<AppRunOutcome | {
  pluginId: number; manifest: AppManifestV1; input: Record<string, unknown>;
  resolved: ResolvedAppResources; plan: AppRunPlan;
  /**
   * The checked overrides and what is recorded about them; absent when the request had none. `values` and `audit` hold
   * a secret variable's placeholder; `secrets` holds the values, by variable name, and goes only to the run's sealed column.
   */
  overrides?: { values: OverrideValues; audit: Record<string, unknown>; secrets: Record<string, string> };
}> {
  if (!ports.enabled()) return refuse(501, "app_runs_disabled");
  // A session that acts as a user keeps its owner's keys out of every sandbox it is given, and an application's sandbox is made with
  // them: none is made for such a session. (An application is code that the session's model, which reads what strangers wrote, can hand
  // text to.)
  if (await sessionWithholdsSandboxKeys(req.sessionId)) return refuse(409, "app_run_not_allowed_for_acting_session");

  const pluginId = req.body.plugin_id;
  if (typeof pluginId !== "number" || !Number.isSafeInteger(pluginId) || pluginId <= 0) {
    return refuse(400, "plugin_id_required");
  }

  // 1. The plugin, the caller's right to it, and its manifest.
  const row = (await db.query(
    `SELECT id, version, resource, images, overridable, owner_user_id, is_public FROM plugins
      WHERE id = $1 AND deleted_at IS NULL AND ${PLUGIN_NOT_EXPIRED_SQL}`,
    [pluginId],
  )).rows[0] as {
    id: string | number; version: string | null; resource: unknown; images: unknown; overridable: unknown;
    owner_user_id: string | null; is_public: boolean;
  } | undefined;
  if (!row) return refuse(404, "plugin_not_found");
  if (!canViewPlugin(row as never, req.user.userId, isAdmin(req.user))) {
    return refuse(403, "plugin_access_denied");
  }
  const app = isPlainObject(row.resource) ? row.resource.app : undefined;
  const rawManifest = isPlainObject(app) ? app.manifest : undefined;
  const issues = validateAppManifest(rawManifest);
  if (issues.length > 0) return refuse(422, "app_manifest_invalid", { issues: issueText(issues) });
  let manifest = rawManifest as AppManifestV1;
  // A variable the plugin declares secret is one whose value a launch gives, sealed. A value for it in the manifest itself would be a
  // credential kept in the plugin and copied to every run's manifest in the clear, and left out of what Brain scrubs.
  const defaulted = [...secretEnvNames(row.overridable, Object.keys(manifest.env ?? {}))];
  if (defaulted.length > 0) {
    return refuse(422, "app_manifest_invalid", {
      issues: issueText(defaulted.map((name): AppManifestIssue => ({
        path: `env.${name}`, reason: "the plugin declares this variable secret, so its manifest cannot hold a value for it: a launch gives it",
      }))),
    });
  }

  // 1b. Run-time overrides: only what the plugin declares, checked before any
  // of them is applied, and the result is a manifest that must still be valid
  // (an override cannot set a variable the platform reserves, for one).
  const checkedOverrides = checkOverrides(req.body.overrides, row, "app");
  if (!checkedOverrides.ok) return refuse(400, "plugin_overrides_invalid", { problems: checkedOverrides.problems });
  // A plugin that declares its image overridable has said which images it runs
  // on, and `resources.image` (which predates declarations and stays free for
  // a plugin that declares nothing) is held to the same list.
  const requestedImage = isPlainObject(req.body.resources) ? req.body.resources.image : undefined;
  if (requestedImage !== undefined && storedOverridable(row.overridable).image !== undefined) {
    const viaDeclaration = checkOverrides({ image: requestedImage }, row, "app");
    if (!viaDeclaration.ok) {
      return refuse(400, "plugin_overrides_invalid", {
        problems: viaDeclaration.problems.map((p) => ({ ...p, field: p.field.replace(/^overrides\.image/, "resources.image") })),
      });
    }
  }
  let overrides: { values: OverrideValues; audit: Record<string, unknown>; secrets: Record<string, string> } | undefined;
  if (hasOverrides(checkedOverrides.values)) {
    const { values, secrets } = checkedOverrides;
    if (values.image !== undefined && isPlainObject(req.body.resources) && req.body.resources.image !== undefined) {
      return refuse(400, "plugin_overrides_invalid", {
        problems: [{ field: "overrides.image", reason: "resources.image is also set; give the image once" }],
      });
    }
    const effective = applyAppOverrides(manifest, values, storedOverridable(row.overridable));
    const after = validateAppManifest(effective);
    if (after.length > 0) return refuse(400, "plugin_overrides_invalid", { issues: issueText(after) });
    manifest = effective;
    overrides = { values, audit: overridesAudit(values, row), secrets };
  }

  // 2. The input.
  if (!isPlainObject(req.body.input)) return refuse(400, "input_must_be_object");
  const input = req.body.input;
  const limit = manifest.limits?.input_max_bytes ?? APP_INPUT_MAX_BYTES_DEFAULT;
  const serializedInput = JSON.stringify(input);
  const size = Buffer.byteLength(serializedInput, "utf8");
  if (size > limit) return refuse(413, "input_too_large", { max_bytes: limit });
  // A secret override is sealed so that it is stored nowhere else; the same value given again in the input, the resources, an
  // ordinary variable, the plugin's own manifest or the Idempotency-Key (which the run's row keeps) would be stored there in the clear
  // (and, but for the manifest, enter the request's hash). Refused, by variable name, so it is given once.
  if (overrides && Object.keys(overrides.secrets).length > 0) {
    const elsewhere = [serializedInput, JSON.stringify(req.body.resources ?? null), JSON.stringify(overrides.values), JSON.stringify(manifest), req.idemKey ?? ""];
    // The plain spelling and the JSON-escaped one (a value with a quote or a backslash is written escaped in a serialised document).
    const occursIn = (text: string, value: string): boolean => text.includes(value) || text.includes(JSON.stringify(value).slice(1, -1));
    const repeated = Object.entries(overrides.secrets)
      .filter(([, value]) => elsewhere.some((text) => occursIn(text, value)))
      .map(([name]) => name);
    if (repeated.length > 0) return refuse(400, "secret_override_repeated", { variables: repeated });
  }

  // 3. The resources, requested explicitly and clamped to the platform caps.
  const resolvedOrIssues = resolveAppResources(manifest, req.body.resources, ports.caps(), ports.containerCaps());
  if ("issues" in resolvedOrIssues) {
    return refuse(400, "app_resources_invalid", { problems: resolvedOrIssues.issues as AppResourcesIssue[] });
  }
  const resolved = resolvedOrIssues.resources;
  const plan = planAppRun(manifest, resolved);

  // 4a. Every workspace a sandbox of this run may be created in -- the app
  // container's, the one its child sandboxes use, and any a sandbox template
  // names, which is where the grant lets the application start sandboxes --
  // must be one the deployment isolates (SANDBOX_ALLOWED_NAMESPACES). Before
  // the SaFE calls: the answer does not depend on them, and a refused run
  // costs nobody a round trip.
  const refusedWorkspace = sandboxWorkspaceRefusal([
    ...plan.workspaceIds,
    ...appGrantTemplates(manifest, resolved).map((t) => (typeof t.workspace === "string" ? t.workspace : undefined)),
  ]);
  if (refusedWorkspace) return refuseWorkspace(refusedWorkspace);

  // 4. Every workspace the resources name, asked at once (they are independent
  // SaFE calls); the answer is read in the order the workspaces were named so the
  // refusal does not depend on which call came back first.
  const verdicts = await Promise.allSettled(plan.workspaceIds.map((w) => ports.workspaceAccess(req.auth, w)));
  for (let i = 0; i < verdicts.length; i++) {
    const v = verdicts[i]!;
    const workspaceId = plan.workspaceIds[i]!;
    if (v.status === "rejected") {
      if (v.reason instanceof WorkspaceCheckUnsupportedError) return refuse(501, "workspace_check_unsupported");
      logger.warn({ sessionId: req.sessionId, err: v.reason instanceof Error ? v.reason.message : String(v.reason) }, "app_run.workspace_check_unavailable");
      return refuse(503, "workspace_check_unavailable");
    }
    if (v.value === "not_found") return refuse(404, "workspace_not_found", { workspace: workspaceId });
    if (v.value !== "ok") return refuse(403, "workspace_access_denied", { workspace: workspaceId });
  }

  // 5. Host directories a sandbox template mounts must lie under what the
  // template's workspace already mounts for sandboxes, read as the caller: a
  // plugin never reaches a host path the workspace does not grant.
  const mountRefusal = await checkTemplateMounts(req.auth, manifest, resolved, ports);
  if (mountRefusal) return mountRefusal;

  return { pluginId, manifest, input, resolved, plan, ...(overrides ? { overrides } : {}) };
}

/**
 * The refusal for a template mount the template's workspace does not grant, or
 * undefined when every mount is granted (or no template declares one). Each
 * workspace is read once.
 */
async function checkTemplateMounts(
  auth: CallerAuth,
  manifest: AppManifestV1,
  resolved: ResolvedAppResources,
  ports: AppRunPorts,
): Promise<AppRunOutcome | undefined> {
  const withMounts = (manifest.sandbox_templates ?? []).filter((t) => templateMountsOf(t).length > 0);
  if (withMounts.length === 0) return undefined;
  const read = new Map<string, WorkspaceVolumes>();
  const problems: Array<{ field: string; reason: string }> = [];
  for (const t of withMounts) {
    const workspace = appTemplateWorkspace(t, resolved);
    let answer = read.get(workspace);
    if (!answer) {
      try {
        answer = await ports.workspaceVolumes(auth, workspace);
      } catch (err) {
        if (err instanceof WorkspaceCheckUnsupportedError) return refuse(501, "workspace_check_unsupported");
        logger.warn({ workspace, err: err instanceof Error ? err.message : String(err) }, "app_run.workspace_volumes_unavailable");
        return refuse(503, "workspace_check_unavailable");
      }
      read.set(workspace, answer);
    }
    if ("verdict" in answer) {
      if (answer.verdict === "not_found") return refuse(404, "workspace_not_found", { workspace });
      return refuse(403, "workspace_access_denied", { workspace });
    }
    problems.push(...templateMountRefusals(t.name, templateMountsOf(t), workspace, answer.volumes));
  }
  if (problems.length > 0) return refuse(403, "sandbox_template_mount_not_granted", { problems });
  return undefined;
}

/** A positive whole number of seconds a run's deadline can be armed for, or undefined. */
const runtimeSec = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isInteger(v) && v > 0 && v <= APP_MAX_RUNTIME_SEC ? v : undefined;

/**
 * The run's time limit in seconds: the smaller of the manifest's
 * `limits.max_runtime_sec` and the request's `resources.grant.max_runtime_sec`
 * (as the grant takes it); undefined when neither sets one. Counted from the run's
 * creation, by the Brain (`pastDeadline`) and by the task's `deadline_at`; recorded on
 * the task as `metadata.app_max_runtime_sec`, which the Brain reads with the run.
 *
 * The platform's own cap on a grant is not part of it: it bounds the grant's keys,
 * not how long the run may go on.
 */
export function appRunMaxRuntimeSec(manifest: AppManifestV1, resources: unknown): number | undefined {
  const fromManifest = runtimeSec(manifest.limits?.max_runtime_sec);
  const grant = isPlainObject(resources) && isPlainObject(resources.grant) ? resources.grant : undefined;
  const requested = runtimeSec(grant?.max_runtime_sec);
  if (fromManifest === undefined) return requested;
  if (requested === undefined) return fromManifest;
  return Math.min(fromManifest, requested);
}

/**
 * The whole admission. Returns the answer to give; never throws for a refusal.
 * A fault that is not a refusal propagates.
 */
export async function admitAppRun(
  req: AppRunRequest,
  ports: AppRunPorts = appRunPorts,
): Promise<AppRunOutcome> {
  const checked = await checkAppRunRequest(req, ports);
  if ("statusCode" in checked) return checked;
  const { pluginId, manifest, input, resolved, plan, overrides } = checked;
  const requestHash = storedRequestHash(req, overrides?.secrets);
  const taskId = newTaskId();
  // The marker the check left where a secret override's value was becomes this run's own placeholder, by variable name, in what is
  // stored of the run: its manifest and its task's audit. A text that names the run cannot be one a plugin or a caller wrote.
  const secretNames = Object.keys(overrides?.secrets ?? {});
  const placeholder = appSecretOverridePlaceholder(taskId);
  const storedManifest = putPlaceholders(manifest, secretNames, placeholder);
  const storedAudit = overrides ? { ...overrides.audit, values: putPlaceholders(overrides.audit.values as { env?: Record<string, string> }, secretNames, placeholder) } : undefined;
  const grantId = newGrantId();
  const maxRuntimeSec = appRunMaxRuntimeSec(manifest, req.body.resources);
  const grantRun: AppGrantRun = { grantId, taskId, sessionId: req.sessionId, userId: req.user.userId, pluginId };

  // A caller with no platform key is refused the same way inside the transaction;
  // say so before a grant is signed for a run that cannot be created.
  try {
    assertSessionCredentialsForDispatch(req.sessionId, req.user);
  } catch (err) {
    if (err instanceof MissingPlatformKeyError) {
      logger.warn({ sessionId: req.sessionId, userId: req.user.userId }, "app_run.submit_without_platform_key");
      return refuse(403, "missing_platform_key");
    }
    throw err;
  }

  // A run already active is the common refusal and costs nothing to find: say so
  // before signing a grant. The transaction decides it again under its lock.
  const already = await activeAppRunTaskId(req.sessionId, db);
  if (already) return refuse(409, "app_run_active", { task_id: already });

  // Issued here, outside the admission lock and the session lock: the lock must
  // never wait on a remote service. See AppGrantHooks.
  let issued: AppGrantIssued | void;
  try {
    issued = await withTimeout(APP_GRANT_ISSUE_TIMEOUT_MS, "grant issue", (signal) => ports.grant.issue(
      grantRun,
      storedManifest,
      {
        resources: resolved,
        templates: appGrantTemplates(manifest, resolved),
        platformKey: req.user.platformKey,
        userName: req.user.userName,
      },
      signal,
    ));
  } catch (err) {
    logger.error(
      { sessionId: req.sessionId, grantId, err: err instanceof Error ? err.message : String(err) },
      "app_run.grant_issue_failed",
    );
    // `issue` may have signed something before it failed; same rule as below. It
    // may also still be signing: the service can finish after this gave up, so the
    // revoke is tried once more later (see APP_GRANT_REVOKE_RETRY_MS).
    await revokeUnlessRecorded(ports, grantRun, undefined);
    scheduleRevokeRetry(ports, grantRun);
    return refuse(503, "grant_issue_failed");
  }

  let outcome: AppRunOutcome | undefined;
  let failure: unknown;
  try {
    outcome = await withAdmissionTransaction<AppRunOutcome>(async (client) => {
      // One app run per session, decided under a per-session lock: the
      // admission lock is only taken when a fleet ceiling is configured, and
      // two creates for one session must not both pass the read below.
      await client.query("SELECT pg_advisory_xact_lock(hashtext('claw_app_run'), hashtext($1))", [req.sessionId]);
      const active = await activeAppRunTaskId(req.sessionId, client);
      if (active) {
        return { commit: false, value: refuse(409, "app_run_active", { task_id: active }) };
      }

      // Held until commit, so the expiry sweep cannot delete it under this run.
      if (!(await holdPluginForAdmission(client, pluginId))) {
        return { commit: false, value: refuse(404, "plugin_not_found") };
      }
      // The request was checked against the plugin as it was read before the hold. A plugin that made one of the variables the run's
      // manifest sets secret since (one the launch overrides, or a default of the plugin's own) would have its value stored in the
      // clear beside a declaration that says not to: the row cannot change now, so it is read again, and the request is refused, to
      // be made again, if a variable is secret that the check did not seal.
      const manifestNames = Object.keys(manifest.env ?? {});
      if (manifestNames.length > 0) {
        const held = (await client.query("SELECT overridable FROM plugins WHERE id = $1", [pluginId])).rows[0] as { overridable: unknown } | undefined;
        const sealed = new Set(Object.keys(overrides?.secrets ?? {}));
        const unsealed = [...secretEnvNames(held?.overridable, manifestNames)].filter((name) => !sealed.has(name));
        if (unsealed.length > 0) {
          return { commit: false, value: refuse(409, "plugin_changed", { message: "the plugin's declaration changed while the request was admitted; make it again", variables: unsealed }) };
        }
      }

      await stampSessionCredentials(req.sessionId, req.user, client);

      const created = await createSingleTask({
        task_id: taskId,
        session_id: req.sessionId,
        plugin_id: pluginId,
        input,
        mode: "app",
        workspace_id: plan.workspaceId,
        sandbox_spec: plan.sandboxSpec,
        ...(storedAudit ? { metadata: { plugin_overrides: storedAudit } } : {}),
      }, client);
      if (isCreateRefusal(created)) {
        const value = isSandboxWorkspaceRefusal(created)
          ? refuseWorkspace(created.sandboxWorkspace)
          : isTopologyRefusal(created)
          ? refuse(400, "invalid_topology", { errors: created.invalidTopology })
          : refuse(429, "admission_rejected", { reason: created.reason });
        return { commit: false, value };
      }

      // `grant_limits` is the limits of a grant that exists: no grant, no limits.
      await client.query(
        `INSERT INTO claw_app_runs (
           task_id, session_id, plugin_id, manifest, idempotency_key, state, mcp_token_enc,
           grant_id, grant_keys_enc, grant_limits, grant_expires_at, created_by, request_hash, grant_templates,
           sandbox_state, sandbox_since, override_secrets_enc
         ) VALUES ($1, $2, $3, $4::jsonb, $5, 'provisioning', $6, $7, $8, $9::jsonb, $10, $11, $12, $13::jsonb, 'pending', NOW(), $14)`,
        [
          taskId, req.sessionId, pluginId, JSON.stringify(storedManifest), req.idemKey,
          sealAppRunSecret(newMcpToken(), taskId, "mcp_token"),
          issued ? grantId : null,
          issued?.keys ? sealAppRunSecret(JSON.stringify(sanitiseKeys(issued.keys)), taskId, "grant_keys") : null,
          issued ? JSON.stringify(issued.limits ?? resolved.grant) : null,
          issued?.expiresAt ?? null,
          req.user.userId,
          requestHash,
          issued?.templates ? JSON.stringify(issued.templates) : null,
          // The values of the overrides the plugin declares secret, sealed like the grant's keys; everything stored beside them holds placeholders.
          overrides && Object.keys(overrides.secrets).length > 0
            ? sealAppRunSecret(JSON.stringify(overrides.secrets), taskId, "override_secrets")
            : null,
        ],
      );
      // The task's deadline is the run's own: its time limit counted from the run's
      // creation, the moment the Brain stops it at (`pastDeadline`, which reads the
      // limit as `app_max_runtime_sec`), rather than the generic budget a task gets
      // when it starts. Set here, before anything can claim the task, so the claim's
      // stamp keeps it. A run with no limit keeps that budget. `app_stop_grace_sec` is
      // how long the Brain then gives the application to stop, which the deadline
      // backstop waits out before it closes the task. The manifest is stored as it is.
      await client.query(
        `UPDATE claw_tasks t
            SET deadline_at = CASE WHEN $2::int IS NULL THEN t.deadline_at
                                   ELSE r.created_at + ($2::int * INTERVAL '1 second') END,
                metadata = COALESCE(t.metadata, '{}'::jsonb)
                           || jsonb_build_object('app_stop_grace_sec', $3::int)
                           || CASE WHEN $2::int IS NULL THEN '{}'::jsonb
                                   ELSE jsonb_build_object('app_max_runtime_sec', $2::int) END
           FROM claw_app_runs r
          WHERE t.task_id = $1 AND r.task_id = t.task_id`,
        [taskId, maxRuntimeSec ?? null, appStopGraceSec(manifest)],
      );
      logger.info({ sessionId: req.sessionId, taskId, pluginId, maxRuntimeSec }, "app_run.created");
      // Keys only: a value can be anything the plugin let the caller set.
      if (overrides) {
        logger.info(
          { sessionId: req.sessionId, taskId, pluginId, userId: req.user.userId, keys: overrideKeys(overrides.values) },
          "plugin_overrides.applied",
        );
      }
      return { commit: true, value: { statusCode: 200, response: { ok: true, task_id: taskId } } };
    });
  } catch (err) {
    failure = err;
  }

  if (failure === undefined && outcome?.statusCode === 200) return outcome;

  // Refused, or failed: the task row is not committed (or its commit is unknown).
  // The grant, if one was signed, is this attempt's own and is revoked unless its
  // run row proves it was committed.
  await revokeUnlessRecorded(ports, grantRun, issued);
  if (failure !== undefined) {
    if (failure instanceof MissingPlatformKeyError) {
      logger.warn({ sessionId: req.sessionId, userId: req.user.userId }, "app_run.submit_without_platform_key");
      return refuse(403, "missing_platform_key");
    }
    throw failure;
  }
  return outcome!;
}

/** One more revoke after a delay, for a grant the service signed after the attempt gave up. Never throws, never keeps the process alive. */
export function scheduleRevokeRetry(ports: AppRunPorts, run: AppGrantRun, delayMs: number = APP_GRANT_REVOKE_RETRY_MS): void {
  setTimeout(() => { void revokeUnlessRecorded(ports, run, undefined); }, delayMs).unref();
}

/**
 * Revoke the grant this attempt signed, unless this attempt's own run row exists.
 * Whether it does is asked of the database, because a failed COMMIT does not say
 * whether it applied; if that cannot be answered the grant is left alone (revoking
 * a live run's grant is the worse error) and the fact is logged. The grant id is
 * unique to the attempt, so no other attempt can be holding it: there is nothing
 * to race with. Never throws.
 */
export async function revokeUnlessRecorded(ports: AppRunPorts, run: AppGrantRun, issued: AppGrantIssued | void): Promise<void> {
  const revoke = ports.grant.revoke;
  if (!revoke) return;
  try {
    const recorded = await db.query("SELECT 1 FROM claw_app_runs WHERE task_id = $1", [run.taskId]);
    if (recorded.rows.length > 0) return;
  } catch (err) {
    logger.error({ grantId: run.grantId, err: err instanceof Error ? err.message : String(err) }, "app_run.grant_revoke_skipped_unknown_state");
    return;
  }
  try {
    await withTimeout(APP_GRANT_ISSUE_TIMEOUT_MS, "grant revoke", (signal) => revoke.call(ports.grant, run, signal));
    logger.info({ grantId: run.grantId, issued: Boolean(issued) }, "app_run.grant_revoked");
  } catch (err) {
    logger.error({ grantId: run.grantId, err: err instanceof Error ? err.message : String(err) }, "app_run.grant_revoke_failed");
  }
}

function sanitiseKeys(keys: Partial<Record<AppSandboxRole, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const role of APP_SANDBOX_ROLES) {
    const k = keys[role];
    if (typeof k === "string" && k) out[role] = k;
  }
  return out;
}
