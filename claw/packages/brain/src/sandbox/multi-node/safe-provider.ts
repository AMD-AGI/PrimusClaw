// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Multi-node cluster discovery and teardown over SaFE's workload API: a
 * session's clusters are found by the `CLAW_SESSION_ID` env every cluster
 * Workload carries (SaFE filters and echoes `env` but neither filters nor
 * returns workload labels), and deleted one by one. An E2B cluster sandbox is
 * deleted through the sandbox control plane, which also gives back its quota.
 */

import pino from "pino";
import type { ExecuteRequest } from "@claw/protocol";
import { SAFE_API_URL } from "../../config.js";
import { SandboxProvisionTerminalError } from "../errors.js";
import { ACTIVE_PHASES, TERMINAL_PHASES } from "../workload-wait.js";
import { parseWorkloadListPage, type WorkloadRef } from "./workload-parse.js";
import { e2bKill, isE2bSandboxId } from "../e2b-client.js";
import { MESSAGE_ENV, SESSION_ENV } from "./cluster-common.js";
import type {
  MultiNodeBackend,
  MultiNodeContext,
  MultiNodeEnsureOptions,
  MultiNodeEventSink,
  MultiNodeProvider,
  SessionDestroyResult,
} from "./types.js";

const logger = pino({ name: "multi-node-safe" });

/** Rows per request when walking a session's workloads. */
const SESSION_PAGE_SIZE = 200;

/**
 * Cap on pages walked for one session, so a totalCount that never gets satisfied
 * cannot loop forever. Hitting it is reported as incomplete rather than assumed
 * clean.
 */
const SESSION_MAX_PAGES = 20;

/**
 * SaFE kinds that are GPU clusters. Used to spare the session's own sandbox,
 * which carries the same `CLAW_SESSION_ID` env and would otherwise be swept.
 */
export const CLUSTER_KINDS = new Set(["RayJob", "InferaDeployment", "Atom", "SGLangRouter"]);

/** Where the cluster SSH private key is materialised inside the sandbox. */
export const SANDBOX_SSH_KEY_PATH = "/tmp/primus-claw-mn-ssh-key";

interface SafeFetchOptions {
  method?: string;
  apiKey: string;
  body?: unknown;
  timeoutMs?: number;
}

async function safeFetch(path: string, opts: SafeFetchOptions): Promise<{ status: number; body: unknown }> {
  const headers: Record<string, string> = { Authorization: `Bearer ${opts.apiKey}` };
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  const resp = await fetch(`${SAFE_API_URL}${path}`, {
    method: opts.method ?? "GET",
    headers,
    ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
    signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
  });
  const text = await resp.text().catch(() => "");
  let parsed: unknown = text;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    /* non-JSON error body; keep the raw text */
  }
  return { status: resp.status, body: parsed };
}

/**
 * DELETE one cluster workload: an E2B sandbox is killed through the control
 * plane, which also gives back its quota; any other id through SaFE.
 */
async function deleteClusterWorkload(workloadId: string, apiKey: string): Promise<{ status: number; body: unknown }> {
  if (isE2bSandboxId(workloadId)) return { status: await e2bKill(workloadId, apiKey), body: {} };
  return await safeFetch(`/api/v1/workloads/${workloadId}`, { method: "DELETE", apiKey });
}

/** A session's workloads, plus whether the walk saw all of them. */
interface SessionWorkloadPage {
  /** The workloads the walk collected, all of them addressable by id. */
  items: WorkloadRef[];
  /** True when the server reported matches the walk could not hand over. */
  incomplete: boolean;
  /**
   * Which kind of incompleteness, kept apart because they mean different things
   * to the caller: `lookup_failed` is "the list could not be read at all", so
   * nothing is known about the session, while `list_truncated` is "read, but
   * short of what the server reported" -- the items are trustworthy, there are
   * just workloads behind them that no caller can address.
   */
  reason?: "lookup_failed" | "list_truncated";
}

/** A workload list SaFE answered with something other than 200. */
class WorkloadListRefused extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * The workspaces to list a session's workloads in, as given: trimmed, deduplicated, empty names dropped.
 *
 * SaFE lists workloads across workspaces only for an admin key. Any other key -- every ordinary user, and
 * the service identities Claw runs for -- is answered 403
 * unless the request names a workspace the key may read, so an unscoped list made every non-admin session's
 * teardown `lookup_failed` and parked it for good. The workspaces come from what the session recorded
 * (its `hands.<sid>` binding's namespace), and are asked only after the unscoped list is refused.
 */
export function sessionWorkspaces(workspaces: readonly (string | null | undefined)[] | undefined): string[] {
  const out: string[] = [];
  for (const w of workspaces ?? []) {
    const name = typeof w === "string" ? w.trim() : "";
    if (name && !out.includes(name)) out.push(name);
  }
  return out;
}

/**
 * The workspaces SaFE says the key's user belongs to (`GET /api/v1/users/self`, `workspaces[].id`).
 *
 * Throws when SaFE will not say: an unknown membership is not an empty one, and a teardown that read it as
 * empty would call a session clean without having looked anywhere.
 */
async function keyWorkspaces(apiKey: string): Promise<string[]> {
  const resp = await safeFetch("/api/v1/users/self", { apiKey });
  if (resp.status !== 200) {
    throw new WorkloadListRefused(resp.status, `users/self failed: HTTP ${resp.status} ${JSON.stringify(resp.body).slice(0, 300)}`);
  }
  const list = resp.body && typeof resp.body === "object" ? (resp.body as { workspaces?: unknown }).workspaces : undefined;
  if (!Array.isArray(list)) {
    throw new WorkloadListRefused(resp.status, `users/self named no workspace list: ${JSON.stringify(resp.body).slice(0, 300)}`);
  }
  return sessionWorkspaces(list.map((w) => {
    const id = w && typeof w === "object" ? (w as { id?: unknown }).id : undefined;
    return typeof id === "string" ? id : undefined;
  }));
}

/**
 * Every workload a session owns: the unscoped list when the key may read it, else one walk per workspace
 * the session recorded -- or, when it recorded none, per workspace the key's user belongs to. A walk that
 * fails fails the whole lookup: a teardown that read one workspace and not the other must not call the
 * session clean.
 *
 * The key's own workspaces are asked for because a session does not always record one. Its `hands.<sid>`
 * binding names the sandbox's workspace, but a session that never started a sandbox (a connector session, a
 * session deleted the moment it was created) or whose binding was already removed has none -- and a
 * non-admin key's unscoped list is always 403, so every such delete by an ordinary user or a service
 * identity used to end `lookup_failed` and log `session.cleanup_incomplete_parked`, with nothing to park.
 * A key can only have created workloads in a workspace its user may use, so those workspaces are the whole
 * of where this session's workloads can be; a user who belongs to none owns none, which is a finished
 * teardown with nothing found rather than a failed one.
 */
export async function findSessionWorkloads(
  sessionId: string,
  apiKey: string,
  workspaces?: readonly (string | null | undefined)[],
  envKey: string = SESSION_ENV,
  envValue: string = sessionId,
): Promise<SessionWorkloadPage> {
  // The unscoped list first: a key that may read it (an admin's) sees every workspace, including one the
  // binding does not name, exactly as before. Only its 403 -- the answer every other key gets -- moves the
  // lookup to the named workspaces.
  try {
    return await findSessionWorkloadsIn(sessionId, apiKey, undefined, envKey, envValue);
  } catch (err) {
    if (!(err instanceof WorkloadListRefused) || err.status !== 403) throw err;
  }
  // The recorded workspaces when there are any, as before; the key's own only when the session recorded none.
  const recorded = sessionWorkspaces(workspaces);
  const scopes = recorded.length ? recorded : await keyWorkspaces(apiKey);
  const items: WorkloadRef[] = [];
  let incomplete = false;
  let reason: SessionWorkloadPage["reason"];
  for (const workspaceId of scopes) {
    const page = await findSessionWorkloadsIn(sessionId, apiKey, workspaceId, envKey, envValue);
    for (const ref of page.items) if (!items.some((r) => r.id === ref.id)) items.push(ref);
    if (page.incomplete) {
      incomplete = true;
      // "Could not be read" says more than "read, but short", so it wins the label.
      if (reason !== "lookup_failed") reason = page.reason;
    }
  }
  return incomplete ? { items, incomplete, reason } : { items, incomplete: false };
}

async function findSessionWorkloadsIn(
  sessionId: string,
  apiKey: string,
  workspaceId: string | undefined,
  envKey: string = SESSION_ENV,
  envValue: string = sessionId,
): Promise<SessionWorkloadPage> {
  const items: WorkloadRef[] = [];
  let reported = 0;
  for (let page = 0; page < SESSION_MAX_PAGES; page++) {
    const query = new URLSearchParams({
      envKey,
      envValue,
      phase: ACTIVE_PHASES,
      // Sort stated rather than inherited from the server's defaults, because these
      // two decide whether a page that does get truncated holds the newest
      // workloads or the oldest -- and the newest are the ones still running.
      sortBy: "creation_time",
      order: "desc",
      limit: String(SESSION_PAGE_SIZE),
      offset: String(page * SESSION_PAGE_SIZE),
    });
    if (workspaceId) query.set("workspaceId", workspaceId);
    const resp = await safeFetch(`/api/v1/workloads?${query}`, { apiKey });
    if (resp.status !== 200) {
      throw new WorkloadListRefused(
        resp.status,
        `workloads list failed${workspaceId ? ` in ${workspaceId}` : ""}: HTTP ${resp.status} ${JSON.stringify(resp.body).slice(0, 300)}`,
      );
    }
    // A 200 whose body is not a workload list hands us nothing to act on and
    // proves nothing about the session. Reported as incomplete rather than
    // thrown: a teardown must refuse to call the session clean, but the idle
    // sweeper is opportunistic and has no such obligation -- it would simply
    // find nothing this pass, exactly as it did before this distinction existed.
    const parsed = parseWorkloadListPage(resp.body);
    if (!parsed) {
      logger.warn(
        { sessionId, workspaceId, page, body: JSON.stringify(resp.body).slice(0, 300) },
        "mn.safe_list_unrecognised",
      );
      return { items, incomplete: true, reason: "lookup_failed" };
    }
    reported = parsed.totalCount;
    items.push(...parsed.items);
    // An empty page ends the walk even when the count says otherwise. The
    // shortfall that leaves is real -- an entry with no id cannot be deleted, so
    // it is a workload we know exists and cannot address -- and it travels back
    // as a flag rather than an exception, because refusing to act on it would
    // let one malformed row strand a whole session's clusters.
    if (parsed.items.length === 0 || items.length >= reported) {
      const short = items.length < reported;
      if (short) {
        logger.warn(
          { sessionId, workspaceId, addressable: items.length, reported },
          "mn.safe_list_incomplete",
        );
      }
      return short ? { items, incomplete: true, reason: "list_truncated" } : { items, incomplete: false };
    }
  }
  logger.warn(
    { sessionId, workspaceId, pages: SESSION_MAX_PAGES, collected: items.length, reported },
    "mn.safe_list_page_cap",
  );
  return { items, incomplete: true, reason: "list_truncated" };
}

/**
 * Reclaim GPU cluster(s) for a session whose sandbox has gone idle.
 *
 * When `messageId` is set, only the clusters carrying both this session's and
 * this message's correlation env are deleted. destroyHands cascades use this
 * form so a successor's newly ensured cluster under the same session is not
 * swept with the prior sandbox.
 *
 * Without `messageId`, every non-terminal cluster for the session is deleted
 * (session-delete sweeper). Deliberately spares the Hands sandbox workload.
 *
 * @param sessionId Session whose clusters should be reclaimed.
 * @param apiKey SaFE key of the session's owner.
 * @param messageId When set, delete only the clusters created for this message.
 * @param workspaces Where the session's workloads were recorded (see `sessionWorkspaces`).
 * @returns How many clusters were deleted.
 */
export async function reclaimIdleSessionClusters(
  sessionId: string,
  apiKey: string,
  messageId?: string,
  workspaces?: readonly (string | null | undefined)[],
): Promise<number> {
  const scoped = (messageId ?? "").trim();
  // Both lookups are scoped to the session, so a message id naming another
  // session's (or another user's) cluster matches nothing and deletes nothing.
  const { items } = await findSessionWorkloads(sessionId, apiKey, workspaces);
  let targets = items;
  if (scoped) {
    const forMessage = await findSessionWorkloads(sessionId, apiKey, workspaces, MESSAGE_ENV, scoped);
    const ids = new Set(forMessage.items.map((ref) => ref.id));
    targets = items.filter((ref) => ids.has(ref.id));
  }
  let deleted = 0;
  for (const ref of targets) {
    if (!CLUSTER_KINDS.has(ref.kind)) continue;
    if (TERMINAL_PHASES.has(ref.phase)) continue;
    const resp = await deleteClusterWorkload(ref.id, apiKey)
      .catch((e) => ({ status: 0, body: String(e) }));
    if ([200, 202, 204, 404].includes(resp.status)) {
      logger.info({ sessionId, workloadId: ref.id, kind: ref.kind }, "mn.safe_idle_reclaimed");
      deleted += 1;
    } else {
      logger.warn({ sessionId, workloadId: ref.id, status: resp.status }, "mn.safe_idle_reclaim_failed");
    }
  }
  return deleted;
}

/**
 * Status label for a provisioning event.
 *
 * Prefixed with the actual backend so an infera run never reports itself as a
 * RayJob; the suffix is unchanged so consumers matching on the phase
 * (`*_creating` / `*_provisioning` / `*_ready` / `*_reused` / `*_failed`) keep
 * working.
 */
export function mnStatus(backend: MultiNodeBackend, phase: string): string {
  return `${backend}_${phase}`;
}

/** Where a failed ensure() got to, for consumers that group these events. */
export type MultiNodeFailurePhase = "create" | "terminal" | "wait" | "config";

/**
 * Classify a failed ensure().
 *
 * Read off the error's own reason when the wait raised it, rather than off its
 * wording: matching on text meant that rewording a message silently relabelled
 * the failure, which is what happened when the wait moved into
 * sandbox/workload-wait.ts. A terminal SaFE phase is reported as such; every other way
 * the wait can end -- an unreadable status, a workload that has gone, a queue
 * ceiling, a pod that exited -- is a cluster that did not come up, so all of
 * them read `wait`.
 *
 * `config` is the catch-all, and is meant to stay one: the body builders'
 * assertions land there, and so does anything thrown later whose text is not a
 * create failure. Exported so that bucket is covered by a test -- it is the
 * branch nothing else exercises, being the one for failures nobody predicted.
 */
export function multiNodeFailurePhase(err: unknown): MultiNodeFailurePhase {
  if (err instanceof SandboxProvisionTerminalError) {
    return ["sandbox_workload_terminal", "sandbox_timed_out"].includes(err.reason)
      ? "terminal"
      : "wait";
  }
  return /create failed/i.test(String((err as Error)?.message ?? err)) ? "create" : "config";
}

/**
 * Session-scoped teardown shared by every multi-node provider: the session's
 * clusters are found through SaFE's workload list and deleted one by one.
 * Subclasses create and release the clusters themselves.
 */
export abstract class SafeMultiNodeProvider implements MultiNodeProvider {
  readonly kind = "safe" as const;

  abstract ensure(
    sessionId: string,
    request: ExecuteRequest,
    onEvent: MultiNodeEventSink,
    opts?: MultiNodeEnsureOptions,
  ): Promise<MultiNodeContext>;

  abstract releaseForMessage(
    sessionId: string,
    namespace: string,
    messageId: string,
    opts?: MultiNodeEnsureOptions,
  ): Promise<void>;

  /**
   * Tear down everything the session owns: its GPU clusters AND its Hands
   * sandbox. Deliberately session-scoped rather than message-scoped, so it also
   * reclaims a sandbox that destroyHands failed to stop, and any cluster whose
   * task died before it could release itself -- on session delete nothing
   * belonging to the session may outlive it.
   */
  async destroyForSession(
    sessionId: string,
    opts?: MultiNodeEnsureOptions,
  ): Promise<SessionDestroyResult> {
    const key = (opts?.platformKey ?? "").trim();
    if (!key) {
      // Without a key the session's clusters cannot even be listed, so this is
      // "unknown", not "none". Reported as incomplete so the caller can retry
      // with a key rather than assume the session is clean.
      logger.warn({ sessionId }, "mn.safe_session_destroy_skipped_no_key");
      return { complete: false, reason: "no_platform_key", found: 0, deleted: 0 };
    }
    let page: SessionWorkloadPage;
    try {
      page = await findSessionWorkloads(sessionId, key, opts?.workspaces);
    } catch (e) {
      // Nothing was enumerated, so there is nothing to act on.
      logger.warn({ err: String(e), sessionId }, "mn.safe_lookup_failed");
      return { complete: false, reason: "lookup_failed", found: 0, deleted: 0 };
    }
    let found = 0;
    let deleted = 0;
    for (const ref of page.items) {
      // SaFE's list is database-backed, so it returns this session's finished
      // workloads too; deleting those would be pure noise.
      if (TERMINAL_PHASES.has(ref.phase)) continue;
      found += 1;
      if (await this.deleteWorkload(sessionId, ref.id, key, "mn.safe_session_destroy")) {
        deleted += 1;
      }
    }
    // Deleting everything on the page is not enough when the page was not the
    // whole set: the ones it never listed are still out there.
    const complete = deleted === found && !page.incomplete;
    logger.info(
      { sessionId, found, deleted, complete, truncated: page.incomplete },
      "mn.safe_session_destroy.done",
    );
    if (complete) return { complete, found, deleted };
    // A refused delete is the more actionable of the two, so it wins the label.
    const reason = deleted < found ? "delete_failed" : (page.reason ?? "lookup_failed");
    return { complete, reason, found, deleted };
  }

  /**
   * DELETE one workload by id. Returns whether SaFE took the removal on.
   *
   * Any 2xx counts: the deletion is SaFE's to finish from there, and 404 means
   * somebody already did. Anything else means the request did not land, so the
   * caller must not report a clean teardown — nothing else will come back for
   * this workload.
   */
  protected async deleteWorkload(
    sessionId: string,
    workloadId: string,
    apiKey: string,
    logEvent: string,
  ): Promise<boolean> {
    const resp = await deleteClusterWorkload(workloadId, apiKey)
      .catch((e) => ({ status: 0, body: String(e) }));
    if ([200, 202, 204, 404].includes(resp.status)) {
      logger.info({ sessionId, workloadId, status: resp.status }, `${logEvent}.deleted`);
      return true;
    }
    logger.warn({ sessionId, workloadId, status: resp.status }, `${logEvent}.delete_failed`);
    return false;
  }
}
