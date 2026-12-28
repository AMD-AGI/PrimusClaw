// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { db, inTransaction, MarketplaceDb, type Querier, type StatementRunner } from "../infra/db.js";
import { metrics } from "../infra/metrics.js";
import { js, sc, nc } from "../infra/nats.js";
import { sanitizeSessionEvent } from "../events/store.js";
import { authErrorPayload, getUser } from "../auth/middleware.js";
import { getAuthMethod } from "../auth/request-credential.js";
import { canWriteSessionAsOperator, isAdmin, type UserInfo } from "../auth/models.js";
import { applyReadOnlyTurn } from "../auth/read-only-credential.js";
import { READ_ONLY_SERVICE_KEY, readOnlyServiceOf, readOnlySessionConfig } from "../auth/read-only-service.js";
import { resolveUserLlmKey } from "../llm/key-source.js";
import { getViewablePlugin, pluginLaunchable, resolveTaskPlugin } from "../marketplace/plugins.js";
import {
  decideAdmission, envAdmitLimits, sessionTreeShape, withOwnedAdmissionLock,
  type AdmissionAsk,
} from "../tasks/admission.js";
import { applySessionGateTransition, openChatRun } from "../tasks/chat-run.js";
import { createA2aV2, type A2aV2, type ContextEntry, type OpenRunInput } from "./a2a-v2.js";
import { resultMessageState } from "./a2a-task-view.js";
import { a2aContextTasksEnabled, identityCallerMayUseA2a } from "./a2a-flags.js";
import { FOREIGN_CONTEXT, readOnlyA2aRefusal, type ReadOnlyA2aRefusal } from "./a2a-read-only.js";
import { applyTaskStatusTransition } from "../tasks/db.js";
import { toolsAllowlistProblem } from "../tasks/dags/admission.js";
import { gpuNodesFromSpec, topologyErrors } from "../tasks/run-spec.js";
import type { EnvironmentTopology } from "@claw/protocol";
import { CLAW_AGENT_GUIDELINE_ENABLED, CLAW_SKILL_AUTO_EVOLUTION_ENABLED } from "../config.js";
import { withAgentGuideline } from "../sessions/agent-guideline.js";
import { vetRequestMcpServers } from "../sessions/request-mcp-servers.js";
import type { PoolClient } from "pg";
import { ErrorCode, NatsError } from "nats";
import pino from "pino";
import { sandboxWorkspaceRefusal } from "../tasks/sandbox-workspaces.js";
import { randomUUID } from "node:crypto";
import { redactStoredText } from "@claw/utils";
import {
  type Task, type Message,
  type Part, type StreamResponse,
  type TaskStatusUpdateEvent, type TaskArtifactUpdateEvent,
  type SendMessageRequest, type GetTaskRequest, type ListTasksRequest, type TaskPushNotificationConfig,
  type ListTasksResponse, type CancelTaskRequest, type SubscribeToTaskRequest,
  type JsonRpcRequest, type JsonRpcResponse,
  TaskState, Role, TERMINAL_STATES,
  A2A_METHODS,
  JSON_RPC_PARSE_ERROR, JSON_RPC_INVALID_REQUEST, JSON_RPC_METHOD_NOT_FOUND,
  JSON_RPC_INVALID_PARAMS, JSON_RPC_INTERNAL_ERROR,
  makeJsonRpcSuccess, makeJsonRpcError, makeA2AErrorDetail, makeTaskNotFoundError,
  type JsonRpcErrorResponse,
  makeUnsupportedOperationError, makePushNotificationNotSupportedError,
  makeTaskNotCancelableError, makeVersionNotSupportedError,
} from "./a2a-types.js";
import {
  bindPluginToSend, cardEtag, cardOptionsFromEnv, etagMatches, genericAgentCard, pluginAgentCard,
  publicBaseUrl,
} from "./a2a-agents.js";

const logger = pino({ name: "a2a-server" });
const SUPPORTED_A2A_VERSION = "1.0";

// ---------------------------------------------------------------------------
// Session isolation — the caller identity used to scope SendMessage / GetTask /
// ListTasks / CancelTask so Agent X cannot see Agent Y's sessions.
//
// This is the tenant boundary for the whole A2A surface, so it is derived
// *only* from the validated SaFE user attached by `authMiddleware`. Earlier
// revisions fell back to `metadata.callerId`, a hash of an unvalidated Bearer
// token, and finally the peer IP. Those fallbacks were unreachable in practice
// — `POST /a2a` has always required authentication, so a request that reaches
// this function already has a verified user — but a client-supplied tenant id
// sitting one refactor away from being live is not a boundary worth keeping.
// An unidentified caller is now rejected instead of being assigned a guessable
// identity.
// ---------------------------------------------------------------------------
function extractCallerId(req: FastifyRequest): string | null {
  const user = getUser(req);
  return user?.userId ? `user:${user.userId}` : null;
}

function firstTransportValue(raw: unknown): string | undefined {
  if (Array.isArray(raw)) return firstTransportValue(raw[0]);
  if (typeof raw === "string") return raw;
  if (typeof raw === "number" || typeof raw === "boolean") return String(raw);
  return undefined;
}

function requestedA2AVersion(req: FastifyRequest): string {
  const query = (req.query ?? {}) as Record<string, unknown>;
  const raw = req.headers["a2a-version"] ?? query["A2A-Version"] ?? query["a2a-version"];
  const value = firstTransportValue(raw)?.trim();
  // Per A2A v1.0, an empty version value is interpreted as protocol 0.3.
  return value || "0.3";
}

function validateA2AVersion(req: FastifyRequest, rpcId: string | number | null): JsonRpcResponse | null {
  const version = requestedA2AVersion(req);
  if (version !== SUPPORTED_A2A_VERSION) {
    return makeVersionNotSupportedError(rpcId, version);
  }
  return null;
}

// ---------------------------------------------------------------------------
// DB ↔ A2A mapping helpers
// ---------------------------------------------------------------------------
function mapAgentStatusToTaskState(agentStatus: string | null): TaskState {
  switch (agentStatus) {
    case "running": return TaskState.WORKING;
    case "completed": return TaskState.COMPLETED;
    case "failed": return TaskState.FAILED;
    case "cancelled": return TaskState.CANCELED;
    case "pending": return TaskState.SUBMITTED;
    case "idle": return TaskState.COMPLETED;
    case "input_required": return TaskState.INPUT_REQUIRED;
    default: return TaskState.SUBMITTED;
  }
}

function taskStateToAgentStatus(state: TaskState): string {
  switch (state) {
    case TaskState.SUBMITTED: return "pending";
    case TaskState.WORKING: return "running";
    case TaskState.COMPLETED: return "completed";
    case TaskState.FAILED: return "failed";
    case TaskState.CANCELED: return "cancelled";
    case TaskState.INPUT_REQUIRED: return "input_required";
    default: return "pending";
  }
}

function extractTextFromParts(parts: Part[]): string {
  return parts
    .map((p) => p.text ?? (typeof p.data === "string" ? p.data : ""))
    .filter(Boolean)
    .join("\n");
}

/** The most turn results (`ResultMessage` events) a task's `artifacts` carries: the latest ones. */
export const A2A_MAX_ARTIFACTS = 100;

/**
 * The session's latest `max` turn results, oldest first. Not all of them: a context reused for months has one per turn,
 * and every send builds the task (twice), so reading them all grew with the context's age.
 */
export async function latestResults(
  sessionId: string, max: number = A2A_MAX_ARTIFACTS,
): Promise<Array<Record<string, unknown>>> {
  const r = await db.query(
    `SELECT event_id, data FROM (
       SELECT id, event_id, data FROM claw_session_events
        WHERE session_id = $1 AND event = 'ResultMessage' AND deleted_at IS NULL
        ORDER BY id DESC LIMIT $2
     ) w ORDER BY id`,
    [sessionId, max],
  );
  return (r.rows ?? []) as Array<Record<string, unknown>>;
}

async function buildTaskFromDb(
  sessionId: string,
  historyLength?: number,
  includeArtifacts = true,
  callerId?: string,
): Promise<Task | null> {
  const query = callerId
    ? `SELECT session_id, agent_status, context_id, config, created_at, updated_at
       FROM claw_sessions WHERE session_id = $1 AND deleted_at IS NULL AND a2a_caller_id = $2`
    : `SELECT session_id, agent_status, context_id, config, created_at, updated_at
       FROM claw_sessions WHERE session_id = $1 AND deleted_at IS NULL`;
  const params = callerId ? [sessionId, callerId] : [sessionId];
  const sessResult = await db.query(query, params);
  if (!sessResult.rows?.length) return null;
  const row = sessResult.rows[0] as Record<string, unknown>;

  const state = mapAgentStatusToTaskState(row.agent_status as string);
  const task: Task = {
    id: sessionId,
    contextId: (row.context_id as string) || undefined,
    status: {
      state,
      timestamp: ((row.updated_at as Date | undefined) ?? (row.created_at as Date | undefined))?.toISOString(),
    },
  };

  if (historyLength !== 0) {
    const limit = historyLength && historyLength > 0 ? historyLength : 50;
    const turnsResult = await db.query(
      `SELECT role, content, created_at FROM claw_conversation_turns
       WHERE session_id = $1 AND deleted_at IS NULL
       ORDER BY turn_index DESC LIMIT $2`,
      [sessionId, limit],
    );
    if (turnsResult.rows?.length) {
      task.history = (turnsResult.rows as Array<Record<string, unknown>>)
        .reverse()
        .map((t) => ({
          messageId: randomUUID(),
          role: (t.role as string) === "assistant" ? Role.AGENT : Role.USER,
          parts: [{ text: t.content as string }],
        }));
    }
  }

  if (includeArtifacts) {
    const results = await latestResults(sessionId);
    if (results.length) {
      task.artifacts = results.map((e, i) => {
        // A result message repeats whatever the agent produced, so it is masked
        // like every other event that leaves the API.
        const data = e.data
          ? sanitizeSessionEvent(e.data as Record<string, unknown>)
          : undefined;
        const content = (data?.content as string) ?? JSON.stringify(data);
        return {
          artifactId: (e.event_id as string) || `artifact-${i}`,
          parts: [{ text: content }],
        };
      });
    }
  }

  return task;
}

interface SendTarget {
  taskId: string;
  contextId: string;
  created: boolean;
  preImage?: Record<string, unknown>;
  /** The marker this send wrote, and the only one it may put back. */
  markerWritten?: string;
}

// The pre-image SELECT and the rollback UPDATE are generated from this list.
// Every column resolveSendTarget writes on an existing session, and the only
// source of truth for what a rollback has to put back. The marker belongs here
// for the same reason agent_status does: a send that replaces a live turn's
// marker and then fails to publish must not leave the session naming a run its
// own compensation deleted -- the turn still running could never hand the gate
// back, and the task would poll pending for ever.
const MARKER_COLUMN = "agent_gate_message_id";
const TOUCHED_TARGET_COLUMNS = [
  "agent_status", "context_id", "updated_at", "agent_gate_message_id",
] as const;

function hasUnsupportedPushConfig(configuration: SendMessageRequest["configuration"]): boolean {
  return configuration?.taskPushNotificationConfig !== undefined;
}

/**
 * Put back every column `resolveSendTarget` wrote on an existing session.
 *
 * Two callers, one rule: a send that changed the session and then turned out to
 * execute nothing must leave the session as it found it. The marker is the
 * column that makes this load-bearing -- it names the turn whose completion may
 * release the gate, so a stale one is a gate no completion can open.
 */
async function restoreTouchedTarget(q: Querier, target: SendTarget): Promise<void> {
  if (!target.preImage) return;
  // Through the one writer of the column. The restore intent carries the rule
  // this used to spell here: put the previous holder back only while it still
  // has a turn, and when it does not, open the gate outright -- status and
  // marker together, because a gated status with no owner strands the session
  // exactly as badly as a marker naming nothing.
  await applySessionGateTransition({
    sessionId: target.taskId,
    actor: target.markerWritten ?? null,
    intent: "restore",
    status: String(target.preImage.agent_status ?? "idle"),
    owner: target.markerWritten ?? null,
    priorOwner: (target.preImage[MARKER_COLUMN] as string | null) ?? null,
    also: { context_id: target.preImage.context_id },
    // The snapshot's own timestamp, not NOW(): A2A reports updated_at as the
    // task's public status time, and a rollback is the undoing of a send, not
    // an event in the task's life.
    restoredAt: target.preImage.updated_at,
    q: { query: (t: string, p?: unknown[]) => q(t, p) },
  });
}

/** Test seam: the rollback's restore, driven directly against a seeded row. */
export async function restoreForTest(target: SendTarget): Promise<void> {
  await restoreTouchedTarget(db.query.bind(db) as Querier, target);
}

async function resolveSendTarget(
  message: Message,
  text: string,
  callerId: string,
  rpcId: string | number,
  q: StatementRunner,
): Promise<{ target?: SendTarget; error?: JsonRpcResponse }> {
  if (message.taskId) {
    const result = await q.query(
      // FOR UPDATE: this row is read to build a pre-image and written a few
      // lines below, and a duplicate resend puts the pre-image back. Without
      // the lock a live turn's completion can commit between the read and the
      // write -- the restore then reinstates a gate the completion had already
      // released, and the task is submitted for ever with nothing left to
      // release it. The lock is held to the end of the admission transaction,
      // which is the same transaction that decides the duplicate.
      `SELECT session_id, agent_status, context_id, ${TOUCHED_TARGET_COLUMNS.join(", ")}
       FROM claw_sessions
       WHERE session_id = $1 AND deleted_at IS NULL AND a2a_caller_id = $2
       FOR UPDATE`,
      [message.taskId, callerId],
    );
    if (!result.rows?.length) {
      return { error: makeTaskNotFoundError(rpcId, message.taskId) };
    }

    const row = result.rows[0] as Record<string, unknown>;
    const state = mapAgentStatusToTaskState(row.agent_status as string);
    if (TERMINAL_STATES.has(state)) {
      return {
        error: makeUnsupportedOperationError(
          rpcId,
          "Messages sent to terminal tasks cannot be accepted",
        ),
      };
    }

    const existingContextId = (row.context_id as string) || "";
    if (message.contextId && existingContextId && message.contextId !== existingContextId) {
      return makeInvalidParams(rpcId, "message.contextId does not match message.taskId");
    }

    const preImage = Object.fromEntries(TOUCHED_TARGET_COLUMNS.map((c) => [c, row[c]]));
    const contextId = existingContextId || message.contextId || `ctx-${randomUUID()}`;
    // The marker goes with the gate. `releaseSessionGateIfLastRun` matches on
    // it once ownership is enforced, and null matches nothing -- so an A2A
    // session gated without one is one no completion can hand back, and the
    // caller polls a task that stays pending for ever. Through the one writer,
    // with the context id carried in the same statement so the two cannot
    // disagree. Still unconditional, which is what it has always been; that a
    // send can take a gate another send holds is recorded separately, and the
    // chokepoint is what makes it one line to change.
    await applySessionGateTransition({
      sessionId: message.taskId,
      actor: message.messageId,
      intent: "take",
      status: "pending",
      force: true,
      expectReleaser: true,
      also: { context_id: contextId },
      q: { query: (t: string, p?: unknown[]) => q.query(t, p) },
    });
    return {
      target: {
        taskId: message.taskId, contextId, created: false, preImage,
        markerWritten: message.messageId,
      },
    };
  }

  const taskId = `a2a-${randomUUID()}`;
  const contextId = message.contextId || `ctx-${randomUUID()}`;
  await q.query(
    `INSERT INTO claw_sessions
       (session_id, name, user_id, mode, agent_status, context_id, a2a_caller_id, agent_gate_message_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [taskId, text.slice(0, 80), "a2a", "claw", "pending", contextId, callerId, message.messageId],
  );
  return { target: { taskId, contextId, created: true } };
}

function makeInvalidParams(id: string | number, message: string, reason?: string): { error: JsonRpcResponse } {
  return { error: makeJsonRpcError(id, JSON_RPC_INVALID_PARAMS, message, reason ? [makeA2AErrorDetail(reason)] : undefined) };
}

/** A refusal of a read-only service as the error of its request. */
function readOnlyRefusalError(id: string | number, refusal: ReadOnlyA2aRefusal): JsonRpcErrorResponse {
  return makeJsonRpcError(id, refusal.forbidden ? JSON_RPC_INVALID_REQUEST : JSON_RPC_INVALID_PARAMS, refusal.message, [
    makeA2AErrorDetail(refusal.reason),
  ]);
}

interface A2AAuthContext {
  userId: string;
  roles: string[];
  platformKey: string;
  virtualKey: string;
  /** How the caller authenticated (`api_key`, `identity_token`, ...). */
  authMethod?: string | null;
  /** Who acted for the user, when an upstream service presented the token. */
  delegation?: { actorSub?: string; clientId?: string };
}


interface A2ARunSpec {
  messageId: string;
  sandboxImage?: string;
  resources?: Record<string, unknown>;
  topology?: EnvironmentTopology;
  pluginId?: number;
  /** null: the plugin is missing or the caller may not see it. Brain holds bash on null. */
  pluginTools?: unknown[] | null;
  workspaceId?: string;
  parentSessionId?: string;
  teamRole?: string;
  /** The tools the run may use (`tools_allowlist`, enforced by Brain); absent is no restriction. */
  toolsAllowlist?: string[];
  /** The read-only service that sends the message: its run has no sandbox, and its context is one it created. */
  readOnlyService?: string;
  /** The MCP servers of the message, taken from a read-only service only. */
  mcpServers?: Record<string, Record<string, unknown>>;
}

/** Why a peer's request is refused as invalid params, before anything is opened. */
type A2AInvalidRequest = { invalidTopology: string[] } | { invalidParams: string; reason?: string };

function isA2AInvalidRequest(r: { spec: A2ARunSpec } | A2AInvalidRequest): r is A2AInvalidRequest {
  return "invalidTopology" in r || "invalidParams" in r;
}

function a2aInvalidText(r: A2AInvalidRequest): string {
  return "invalidTopology" in r ? r.invalidTopology.join("; ") : r.invalidParams;
}

/** The largest `tools_allowlist` a message may carry, and the longest entry of it. */
const MAX_TOOLS = 500;
const MAX_TOOL_LENGTH = 256;

async function resolveA2ARunSpec(
  messageId: string,
  metadata: Record<string, unknown> | undefined,
  auth: A2AAuthContext,
): Promise<{ spec: A2ARunSpec } | A2AInvalidRequest> {
  const invalid = topologyErrors(metadata);
  if (invalid) return { invalidTopology: invalid };
  // The workspace a peer names for this run's sandbox (and its multi-node
  // cluster) must be one the deployment isolates (SANDBOX_ALLOWED_NAMESPACES).
  const refusedWorkspace = sandboxWorkspaceRefusal([
    typeof metadata?.workspace_id === "string" ? metadata.workspace_id : undefined,
  ]);
  if (refusedWorkspace) return { invalidParams: refusedWorkspace.message };

  // Exact tool names, or a prefix ending in `*`. A list that names nothing is refused: Brain reads it as no restriction.
  const toolsAllowlist = metadata?.tools_allowlist as string[] | null | undefined;
  const toolsProblem = toolsAllowlistProblem(toolsAllowlist)
    ?? (toolsAllowlist && (!toolsAllowlist.length || toolsAllowlist.length > MAX_TOOLS
      || toolsAllowlist.some((tool) => !tool.trim() || tool.length > MAX_TOOL_LENGTH))
      ? `tools_allowlist must have 1 to ${MAX_TOOLS} entries, none of them blank or longer than ${MAX_TOOL_LENGTH} characters` : null);
  if (toolsProblem) return { invalidParams: `metadata.${toolsProblem}` };
  // Trimmed as Brain reads them, so that every comparison is between the entries it enforces.
  const tools = toolsAllowlist?.map((tool) => tool.trim());

  const rawPluginId = metadata?.plugin_id !== undefined ? Number(metadata.plugin_id) : undefined;
  const pluginId = rawPluginId !== undefined && Number.isFinite(rawPluginId) ? rawPluginId : undefined;
  let pluginTools: unknown[] | null | undefined;
  let pluginImage: string | undefined;
  let pluginResource: Record<string, unknown> | undefined;
  if (pluginId !== undefined) {
    // `metadata.plugin_id` is the caller's to name, so the plugin is read as the
    // caller sees it, exactly as a chat message does: a plugin they may not view
    // resolves to null here, never to its tools, skills and rules.
    // A temporary plugin past its expiry reads as gone, exactly like a deleted one.
    const admin = isAdmin({ ...auth, userName: auth.userId });
    const plugin = await pluginLaunchable(pluginId, auth.userId, admin)
      ? await resolveTaskPlugin(pluginId, auth.userId, admin)
      : { tools: null, image: undefined, resource: undefined };
    pluginTools = plugin.tools;
    pluginImage = plugin.image;
    pluginResource = plugin.resource;
  }

  const hooksProblem = pluginHooksProblem(pluginTools, tools);
  if (hooksProblem) return { invalidParams: hooksProblem };

  const readOnlyService = readOnlyServiceOf(auth);
  if (readOnlyService !== null) {
    const vetted = await vetRequestMcpServers(metadata?.mcp_servers);
    if (!vetted.ok) return { invalidParams: `metadata.${vetted.error}`, reason: "read_only_server_not_allowed" };
    return { spec: { messageId, toolsAllowlist: tools, readOnlyService, mcpServers: vetted.servers } };
  }

  // Resolution order, as in routes/sessions.ts: metadata > plugin > default.
  const defaultResourceRow = await MarketplaceDb.resourceFirstByType("default");
  const defaultRes = asJsonObject(defaultResourceRow?.resource) || {};
  const defaultImage = String(defaultResourceRow?.image ?? "").trim() || undefined;
  const requestImage = (metadata?.sandbox_image as string | undefined)?.trim() || undefined;
  const resources = asJsonObject(metadata?.resources) || pluginResource || defaultRes;

  return {
    spec: {
      messageId,
      sandboxImage: requestImage || pluginImage || defaultImage,
      resources: Object.keys(resources).length ? resources : undefined,
      topology: metadata?.topology as EnvironmentTopology | undefined,
      pluginId,
      pluginTools,
      workspaceId: (metadata?.workspace_id as string) || undefined,
      parentSessionId: (metadata?.parent_session_id as string) || undefined,
      teamRole: (metadata?.team_role as string) || undefined,
      toolsAllowlist: tools,
    },
  };
}

// One *run* root, but not one session tree: a parented request is decided on
// the prospective shape, because the attachment builds a tree of any depth.
async function a2aAdmissionAsk(
  targetSessionId: string | null,
  spec: A2ARunSpec,
  client?: StatementRunner,
): Promise<AdmissionAsk> {
  const ask: AdmissionAsk = {
    origin: "a2a",
    newRunRoots: 1,
    sandboxes: spec.sandboxImage ? 1 : 0,
    gpuNodes: gpuNodesFromSpec({ topology: spec.topology }),
  };
  const limits = envAdmitLimits();
  if (limits.treeMaxNodes <= 0 && limits.treeMaxDepth <= 0) return ask;
  if (spec.parentSessionId) {
    const shape = await sessionTreeShape(spec.parentSessionId, client);
    return {
      ...ask,
      treeRootId: shape.rootId,
      treeNodeCount: shape.nodeCount + 1,
      treeDepth: shape.depth + 1,
    };
  }
  if (!targetSessionId) return ask;
  const shape = await sessionTreeShape(targetSessionId, client);
  return { ...ask, treeRootId: shape.rootId, treeNodeCount: shape.nodeCount, treeDepth: shape.depth };
}

/**
 * The ownership the ask depends on, established before the ask reads the tree.
 *
 * `resolveSendTarget` and `attachA2AParent` enforce exactly these two rules,
 * but they run *after* the decision -- so a send naming another tenant's task
 * is answered "that tree is full" before it is answered "no such task", and
 * the refusal names which of a stranger's ceilings is saturated. The parented
 * half is sharper still, because its prospective shape is `nodeCount + 1`: a
 * stranger's ordinary session is rejected where a session id that exists
 * nowhere falls through, which is an existence oracle over every row in
 * `claw_sessions`. Authorise, then shape, then decide -- the order
 * `admitParentedSessionCreate` already uses.
 *
 * Read-only on purpose. `withOwnedAdmissionLock` commits whatever the callback
 * returns and rolls back only on a throw, so moving the *writing* checks up
 * instead would commit the session insert and the gate take of a send that was
 * then rejected or deferred.
 */
async function denySendTargetAccess(
  message: Message,
  callerId: string,
  rpcId: string | number,
  auth: A2AAuthContext,
  spec: A2ARunSpec,
  q: StatementRunner,
): Promise<JsonRpcResponse | null> {
  if (message.taskId) {
    const owned = await q.query(
      "SELECT 1 FROM claw_sessions WHERE session_id = $1 AND deleted_at IS NULL AND a2a_caller_id = $2",
      [message.taskId, callerId],
    );
    if (!owned.rows?.length) return makeTaskNotFoundError(rpcId, message.taskId);
  }
  // The parent refusal stays a throw, the shape it has on the write path: the
  // handler flattens it into a generic "Failed to create task", and telling a
  // caller nothing at all about a session that is not theirs is the point.
  if (spec.parentSessionId) await assertParentWritable(spec.parentSessionId, auth, q);
  return null;
}

/**
 * On the admission lock's own transaction, so the row cannot outlive the session
 * write it references.
 *
 * @returns null when `idx_tasks_a2a_execution` already holds this
 *   `(session_id, message_id)` pair, so the resend executes nothing.
 */
async function openA2ARun(
  target: SendTarget,
  text: string,
  auth: A2AAuthContext,
  spec: A2ARunSpec,
  client: PoolClient,
): Promise<string | null> {
  const run = await openChatRun({
    client,
    dispatch: "fat",
    origin: "a2a",
    sessionId: target.taskId,
    userId: auth.userId || "a2a",
    messageId: spec.messageId,
    prompt: text,
    status: "preparing",
    issueLease: false,
    recordWorkspaceUse: false,
    sandboxSpec: spec.sandboxImage ? "default" : undefined,
    sandboxImage: spec.sandboxImage,
    workspaceId: spec.workspaceId,
    // On the row, held by openChatRun on this transaction, so the expiry sweep
    // sees the run as a use of its plugin.
    pluginId: spec.pluginId,
    // The declared topology goes on the row the ceiling counts, or the GPU
    // demand the ask was charged for is invisible to every later admission.
    spec: spec.topology ? { topology: spec.topology } : undefined,
    toolsAllowlist: spec.toolsAllowlist,
  });
  if (!run) {
    logger.info({ taskId: target.taskId, messageId: spec.messageId }, "a2a.execution_already_counted");
    return null;
  }
  return run.taskId;
}

// A deferral has no identity a client could poll, so it is a retryable error.
function makeAdmissionDeferredError(rpcId: string | number): JsonRpcErrorResponse {
  return makeJsonRpcError(rpcId, JSON_RPC_INTERNAL_ERROR, "admission_deferred", [
    makeA2AErrorDetail("admission_deferred", { retry_after_seconds: A2A_DEFER_RETRY_SECONDS }),
  ]);
}

function makeAdmissionRejectedError(
  rpcId: string | number,
  reason: string,
): JsonRpcErrorResponse {
  return makeJsonRpcError(rpcId, JSON_RPC_INTERNAL_ERROR, "admission_rejected", [
    makeA2AErrorDetail("admission_rejected", { reason }),
  ]);
}

const A2A_DEFER_RETRY_SECONDS = 5;

type A2AEntry =
  | { kind: "opened"; target: SendTarget; taskId: string }
  | { kind: "duplicate"; target: SendTarget }
  | { kind: "rejected"; reason: string }
  | { kind: "deferred" }
  | { kind: "error"; error: JsonRpcResponse };

// The session, the parent attachment and the counted row that references them
// commit together, or a refusal, a throw or a failed `COMMIT` leaves none.
async function admitAndOpenA2ASend(
  message: Message,
  text: string,
  callerId: string,
  rpcId: string | number,
  auth: A2AAuthContext,
  spec: A2ARunSpec,
): Promise<A2AEntry> {
  if (message.taskId && spec.parentSessionId) {
    return {
      kind: "error",
      error: makeInvalidParams(
        rpcId,
        "metadata.parent_session_id cannot re-parent an existing task",
      ).error,
    };
  }
  return await countingCreatedSession(withOwnedAdmissionLock(async (client) => {
    const denied = await denySendTargetAccess(message, callerId, rpcId, auth, spec, client);
    if (denied) return { kind: "error", error: denied };
    const ask = await a2aAdmissionAsk(message.taskId ?? null, spec, client);
    const decision = await decideAdmission(ask, client);
    if (decision.kind === "reject") return { kind: "rejected", reason: decision.reason };
    if (decision.kind === "queue") return { kind: "deferred" };

    const { target, error } = await resolveSendTarget(message, text, callerId, rpcId, client);
    if (error) return { kind: "error", error };
    if (!target) {
      return {
        kind: "error",
        error: makeJsonRpcError(rpcId, JSON_RPC_INTERNAL_ERROR, "Failed to resolve task target"),
      };
    }
    await attachA2AParent(target, auth, spec, client);
    const taskId = await openA2ARun(target, text, auth, spec, client);
    if (!taskId) {
      // A resend of a message this task already executed. resolveSendTarget has
      // already written this message's marker over whatever the session was
      // gated on, on this very transaction -- so committing as-is renames the
      // gate after a turn that is still running, and that turn's completion no
      // longer matches. Both runs finish and the task polls pending for ever.
      // Nothing executed, so nothing about the session should have moved.
      await restoreTouchedTarget(client.query.bind(client) as Querier, target);
      const ran = (await client.query(
        "SELECT tools_allowlist FROM claw_tasks WHERE session_id = $1 AND origin = 'a2a' AND metadata->>'message_id' = $2",
        [target.taskId, spec.messageId],
      )).rows?.[0] as { tools_allowlist: string[] } | undefined;
      if (!resendWithin(spec.toolsAllowlist, ran?.tools_allowlist ?? [])) {
        return { kind: "error", error: makeInvalidParams(rpcId, RESEND_REFUSED).error };
      }
      return { kind: "duplicate", target };
    }
    return { kind: "opened", target, taskId };
  }));
}

// ---------------------------------------------------------------------------
// Context/task model (CLAW_A2A_CONTEXT_TASKS): the admission half.
//
// A context is a session; a send finds it by caller and context id (or creates
// it), takes its gate, and opens one run, which is the task. The handlers that
// answer the caller live in a2a-v2.ts and are handed these functions.
// ---------------------------------------------------------------------------

interface ContextOpened {
  target: SendTarget;
  spec: A2ARunSpec;
  auth: A2AAuthContext;
  messageId: string;
  /** Whether the send wrote the `UserMessage` event of its message; false where the session had one under that id. */
  eventWritten: boolean;
}

type ContextAdmission =
  | { kind: "opened"; target: SendTarget; taskId: string; toolsAllowlist?: string[]; eventWritten: boolean }
  | { kind: "duplicate"; target: SendTarget; taskId: string }
  | { kind: "busy"; taskId: string }
  /** The same message is on its way in another request. */
  | { kind: "sending"; taskId: string }
  | { kind: "rejected"; reason: string }
  | { kind: "deferred" }
  | { kind: "error"; error: JsonRpcResponse; status?: number };

/** How long a resend waits for the send it repeats, and how often it looks. */
const SENDING_WAIT_MS = 5_000;
const SENDING_POLL_MS = 100;

/**
 * Whether `held` allows every tool `asked` does. As in Brain only a final `*` is a wildcard, so the prefix of an entry
 * is compared and not its text: a pattern lies within another whose prefix begins its own.
 */
function toolsWithin(asked: string[], held: string[]): boolean {
  return asked.every((tool) => {
    const under = tool.endsWith("*") ? tool.slice(0, -1) : tool;
    return held.some((entry) => (entry.endsWith("*") ? under.startsWith(entry.slice(0, -1)) : entry === tool));
  });
}

/**
 * Why a run with the plugin tools `plugin` cannot be held to `tools`, or null when it can. The hooks of a plugin are shell
 * commands that Brain runs itself, so a list holds them only by naming `bash`.
 */
function pluginHooksProblem(plugin: unknown[] | null | undefined, tools: string[] | undefined): string | null {
  // The type is compared as Brain does (isHooksToolType): lower-cased, not by a pattern that ignores case.
  const hooks = plugin?.some((tool) =>
    ["hook", "hooks"].includes(String((tool as { type?: unknown } | null)?.type || "").toLowerCase()));
  return hooks && tools && !toolsWithin(["bash"], tools)
    ? "metadata.plugin_id names a plugin with hooks, which run shell commands, and the tools_allowlist does not have bash" : null;
}

/**
 * Whether the run `t` is not handed to Brain yet. Its send may still fail and remove it, so a resend is not answered with
 * it. The mark is written with the run and goes when it is published; it counts for two minutes, so one that was left
 * does not hold a resend off. A run that a resend may have been answered with is not removed (rollbackA2AAdmission).
 */
const SENDING_SQL = "(t.status = 'preparing' AND t.metadata->'a2a_sending' IS NOT NULL"
  + " AND t.run_time_epoch_at > clock_timestamp() - INTERVAL '2 minutes')";

/** Whether a message sent again with the list `asked` may be answered with the run it started, which has the list `ran`. */
function resendWithin(asked: string[] | undefined, ran: string[]): boolean {
  return !asked || (ran.length ? toolsWithin(ran, asked) : asked.includes("*"));
}
const RESEND_REFUSED = "metadata.tools_allowlist does not cover the tools of the task this messageId started";

/**
 * The session a context names for this caller, taken for a new run, with the tools that run may use.
 *
 * The `tools_allowlist` of the first task that has one holds for every later task in the context: a message that
 * names none runs with it, and one that names a tool outside it is refused before the context is taken.
 *
 * The caller holds the lock of the context, one transaction-scoped advisory lock
 * per (caller, context). It serialises two sends to the same context, so the
 * second reads the first's run row and is told the context is busy instead of
 * both starting.
 */
async function resolveContextTarget(
  message: Message,
  contextId: string,
  callerId: string,
  auth: A2AAuthContext,
  text: string,
  spec: A2ARunSpec,
  q: StatementRunner,
): Promise<{ target: SendTarget; tools?: string[] } | { dupe: string } | { sending: string } | { busy: string } | { refused: string }> {
  const asked = spec.toolsAllowlist;
  const found = await q.query(
    `SELECT session_id, user_id, ${TOUCHED_TARGET_COLUMNS.join(", ")}
       FROM claw_sessions
      WHERE a2a_caller_id = $1 AND context_id = $2 AND deleted_at IS NULL
      ORDER BY created_at DESC LIMIT 1
      FOR UPDATE`,
    [callerId, contextId],
  );
  const row = found.rows?.[0] as Record<string, unknown> | undefined;
  if (!row) {
    const sessionId = `a2a-${randomUUID()}`;
    await q.query(
      `INSERT INTO claw_sessions
         (session_id, name, user_id, mode, agent_status, context_id, a2a_caller_id, agent_gate_message_id, config)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [sessionId, text.slice(0, 80), auth.userId, "claw", "pending", contextId, callerId, message.messageId,
        JSON.stringify(spec.readOnlyService ? readOnlySessionConfig(spec.readOnlyService) : {})],
    );
    return { target: { taskId: sessionId, contextId, created: true }, tools: asked };
  }
  const sessionId = String(row.session_id);
  // A resend of a message this context already ran is that run, whether or not
  // it is still going.
  const same = await q.query(
    `SELECT task_id, tools_allowlist, ${SENDING_SQL} AS sending FROM claw_tasks t
      WHERE session_id = $1 AND origin = 'a2a' AND metadata->>'message_id' = $2 LIMIT 1`,
    [sessionId, message.messageId],
  );
  const ran = same.rows?.[0] as { task_id: string; tools_allowlist: string[]; sending: boolean } | undefined;
  if (ran?.sending) return { sending: String(ran.task_id) };
  if (ran) return resendWithin(asked, ran.tools_allowlist) ? { dupe: String(ran.task_id) } : { refused: RESEND_REFUSED };
  const live = await q.query(
    `SELECT task_id FROM claw_tasks
      WHERE session_id = $1 AND origin IN ('a2a','chat')
        AND status IN ('queued','preparing','running','cancelling')
      ORDER BY created_at DESC LIMIT 1`,
    [sessionId],
  );
  if (live.rows?.[0]) return { busy: String((live.rows[0] as { task_id: string }).task_id) };
  // In the order the tasks took the context: this clock is read under its lock, and `created_at` before it.
  const held = ((await q.query(
    `SELECT tools_allowlist FROM claw_tasks
      WHERE session_id = $1 AND origin = 'a2a' AND tools_allowlist <> '[]'::jsonb AND metadata->'a2a_unsent' IS NULL
      ORDER BY run_time_epoch_at, task_id LIMIT 1`,
    [sessionId],
  )).rows?.[0] as { tools_allowlist: string[] } | undefined)?.tools_allowlist;
  if (held && asked && !toolsWithin(asked, held)) {
    return { refused: `metadata.tools_allowlist names a tool outside the list of this context: ${held.join(", ")}` };
  }
  const hooksProblem = pluginHooksProblem(spec.pluginTools, asked ?? held);
  if (hooksProblem) return { refused: hooksProblem };
  const preImage = Object.fromEntries(TOUCHED_TARGET_COLUMNS.map((c) => [c, row[c]]));
  // A session an earlier version minted under the shared owner becomes the caller's.
  if (!row.user_id || row.user_id === "a2a") {
    await q.query("UPDATE claw_sessions SET user_id = $2 WHERE session_id = $1", [sessionId, auth.userId]);
  }
  await applySessionGateTransition({
    sessionId,
    actor: message.messageId,
    intent: "take",
    status: "pending",
    force: true,
    expectReleaser: true,
    also: { context_id: contextId },
    q: { query: (t: string, p?: unknown[]) => q.query(t, p) },
  });
  return {
    target: { taskId: sessionId, contextId, created: false, preImage, markerWritten: message.messageId },
    tools: asked ?? held,
  };
}

async function admitAndOpenA2AContextSend(
  message: Message,
  text: string,
  contextId: string,
  callerId: string,
  rpcId: string | number,
  auth: A2AAuthContext,
  spec: A2ARunSpec,
): Promise<ContextAdmission> {
  const settled = await withOwnedAdmissionLock(async (client): Promise<ContextAdmission> => {
    if (spec.parentSessionId) await assertParentWritable(spec.parentSessionId, auth, client);
    // A message that names no context mints one, so the pair check inside the
    // context cannot see a retry of it. The retry of a send whose answer was lost
    // is the same message: it is that run, wherever it ran. Serialised on the
    // message, so two copies sent at once start one run.
    if (!message.contextId) {
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        [JSON.stringify(["a2a-message", callerId, message.messageId])],
      );
      const sent = (await client.query(
        `SELECT t.task_id, t.session_id, t.tools_allowlist, ${SENDING_SQL} AS sending, s.context_id
           FROM claw_tasks t JOIN claw_sessions s ON s.session_id = t.session_id
          WHERE t.origin = 'a2a' AND s.a2a_caller_id = $1 AND s.deleted_at IS NULL
            AND t.metadata->>'message_id' = $2
            AND ($3::text IS NULL OR s.config->>$4 = $3)
          ORDER BY t.created_at DESC LIMIT 1`,
        // A read-only service repeats only messages of its own.
        [callerId, message.messageId, spec.readOnlyService ?? null, READ_ONLY_SERVICE_KEY],
      )).rows?.[0] as { task_id: string; session_id: string; tools_allowlist: string[]; sending: boolean; context_id: string } | undefined;
      if (sent?.sending) return { kind: "sending", taskId: sent.task_id };
      if (sent && !resendWithin(spec.toolsAllowlist, sent.tools_allowlist)) {
        return { kind: "error", error: makeInvalidParams(rpcId, RESEND_REFUSED).error };
      }
      if (sent) {
        return {
          kind: "duplicate", taskId: sent.task_id,
          target: { taskId: sent.session_id, contextId: sent.context_id, created: false },
        };
      }
    }
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
      [JSON.stringify(["a2a-context", callerId, contextId])],
    );
    const existing = (await client.query(
      "SELECT session_id, config->>$3 AS read_only_service FROM claw_sessions WHERE a2a_caller_id = $1 AND context_id = $2 AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1",
      [callerId, contextId, READ_ONLY_SERVICE_KEY],
    )).rows?.[0] as { session_id?: string; read_only_service: string | null } | undefined;
    // Before the admission decision, which would answer for a context that is not the service's.
    if (existing && spec.readOnlyService && existing.read_only_service !== spec.readOnlyService) {
      return { kind: "error", error: readOnlyRefusalError(rpcId, FOREIGN_CONTEXT), status: 403 };
    }
    const decision = await decideAdmission(await a2aAdmissionAsk(existing?.session_id ?? null, spec, client), client);
    if (decision.kind === "reject") return { kind: "rejected", reason: decision.reason };
    if (decision.kind === "queue") return { kind: "deferred" };

    const resolved = await resolveContextTarget(message, contextId, callerId, auth, text, spec, client);
    if ("refused" in resolved) return { kind: "error", error: makeInvalidParams(rpcId, resolved.refused).error };
    if ("busy" in resolved) return { kind: "busy", taskId: resolved.busy };
    if ("sending" in resolved) return { kind: "sending", taskId: resolved.sending };
    if ("dupe" in resolved) {
      return {
        kind: "duplicate", taskId: resolved.dupe,
        target: { taskId: existing?.session_id ?? "", contextId, created: false },
      };
    }
    const { target } = resolved;
    await attachA2AParent(target, auth, spec, client);
    const taskId = await openA2ARun(target, text, auth, { ...spec, toolsAllowlist: resolved.tools }, client);
    // A repeated pair was answered above, so the open cannot find one. Thrown
    // rather than returned: the lock rolls the session and its gate back.
    if (!taskId) throw new Error("a2a.context_run_not_opened");
    // Who asked, for the audit trail: the run belongs to the caller, and an
    // upstream service may have asked on their behalf.
    await client.query(
      "UPDATE claw_tasks SET metadata = COALESCE(metadata, '{}'::jsonb) || $2::jsonb WHERE task_id = $1",
      [taskId, JSON.stringify({
        a2a_sending: true,
        a2a: {
          caller_id: callerId,
          context_id: contextId,
          auth_method: auth.authMethod ?? null,
          ...(auth.delegation?.actorSub ? { act_sub: auth.delegation.actorSub } : {}),
          ...(auth.delegation?.clientId ? { client_id: auth.delegation.clientId.slice(0, 128) } : {}),
        },
      })],
    );
    // The turn in the transcript, and the point in the event log this task's
    // events are counted from (routes/a2a-store.ts).
    const event = await client.query(
      `INSERT INTO claw_session_events (event_id, session_id, event, data)
       VALUES ($1, $2, 'UserMessage', $3::jsonb)
       ON CONFLICT (event_id, session_id) DO NOTHING`,
      // Masked as stored (`redactStoredText`); the run is published with `text` as the caller sent it.
      [spec.messageId, target.taskId, JSON.stringify({
        type: "UserMessage", message_id: spec.messageId, role: "user",
        data: { content: [{ type: "text", text: redactStoredText(text).text }] },
      })],
    );
    return { kind: "opened", target, taskId, toolsAllowlist: resolved.tools, eventWritten: !!event.rowCount };
  });
  if (settled.kind === "opened" && settled.target.created) metrics.onSessionCreated("ok");
  return settled;
}

/** Waits until the send of a run is over, or `until`. Reads the row only: an admission takes the lock of the fleet. */
async function untilSent(taskId: string, until: number): Promise<void> {
  while (Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, SENDING_POLL_MS));
    const run = await db.query(`SELECT 1 FROM claw_tasks t WHERE t.task_id = $1 AND ${SENDING_SQL}`, [taskId]);
    if (!run.rowCount) return;
  }
}

async function openContextRun(input: OpenRunInput<A2AAuthContext>): Promise<ContextEntry> {
  const { text, callerId, rpcId, auth, metadata } = input;
  const message: Message = { ...input.message, messageId: input.message.messageId || randomUUID() };
  const resolved = await resolveA2ARunSpec(message.messageId, metadata, auth);
  if (isA2AInvalidRequest(resolved)) {
    const reason = "reason" in resolved ? resolved.reason : undefined;
    return { kind: "error", error: makeInvalidParams(rpcId, a2aInvalidText(resolved), reason).error };
  }
  const contextId = message.contextId || `ctx-${randomUUID()}`;
  const admit = () => admitAndOpenA2AContextSend(message, text, contextId, callerId, rpcId, auth, resolved.spec);
  let admitted = await admit();
  for (const until = Date.now() + SENDING_WAIT_MS; admitted.kind === "sending" && Date.now() < until;) {
    await untilSent(admitted.taskId, until);
    admitted = await admit();
  }
  switch (admitted.kind) {
    case "sending":
      return { kind: "busy", taskId: admitted.taskId };
    case "opened": {
      const spec: A2ARunSpec = { ...resolved.spec, toolsAllowlist: admitted.toolsAllowlist };
      const internal: ContextOpened = {
        target: admitted.target, spec, auth, messageId: message.messageId, eventWritten: admitted.eventWritten,
      };
      return {
        kind: "opened", sessionId: admitted.target.taskId, contextId, taskId: admitted.taskId,
        messageId: message.messageId, internal,
      };
    }
    case "duplicate":
      return {
        kind: "duplicate", sessionId: admitted.target.taskId, contextId: admitted.target.contextId, taskId: admitted.taskId,
      };
    default:
      return admitted;
  }
}

async function publishContextRun(
  entry: Extract<ContextEntry, { kind: "opened" }>,
  text: string,
  auth: A2AAuthContext,
  beforePublish?: () => Promise<void>,
): Promise<void> {
  const { target, spec, messageId, eventWritten } = entry.internal as ContextOpened;
  let sent = false;
  try {
    if (beforePublish) await beforePublish();
    // The turns the context already has, so a follow-up in it is a conversation
    // and not a fresh start. Memory and the user's profile come with it, as for
    // a turn sent from the web client. This prompt is not part of it: Brain
    // adds it itself.
    const { buildMessages } = await import("../sessions/context-builder.js");
    const history = await buildMessages(target.taskId, text, auth.userId);
    sent = true;
    await publishA2AExecuteTask(target.taskId, text, auth, spec, history);
  } catch (err) {
    // Push configurations written for the task that never ran (the table exists only with push on).
    await db.query("DELETE FROM claw_a2a_push_configs WHERE task_id = $1", [entry.taskId])
      .catch(() => { /* no table, nothing to remove */ });
    await rollbackA2AAdmission(target, entry.taskId, err, { sent, messageId, eventWritten });
    throw err;
  }
  // Best effort: a mark that is left ends by itself (SENDING_SQL).
  await db.query("UPDATE claw_tasks SET metadata = metadata - 'a2a_sending' WHERE task_id = $1", [entry.taskId])
    .catch((err) => { logger.warn({ err, taskId: entry.taskId }, "a2a.sending_mark_kept"); });
}

let contextV2: A2aV2<A2AAuthContext> | null = null;

/** Built on first use, from this module's own NATS binding (which a suite points elsewhere). */
function a2aV2(): A2aV2<A2AAuthContext> {
  contextV2 ??= createA2aV2<A2AAuthContext>({
    nats: {
      subscribe: (subject) => nc.subscribe(subject) as never,
      publish: (subject, payload) => { nc.publish(subject, payload === undefined ? undefined : sc.encode(payload)); },
      decode: (data) => sc.decode(data),
    },
    openRun: openContextRun,
    publishRun: publishContextRun,
    admissionRejected: makeAdmissionRejectedError,
    admissionDeferred: makeAdmissionDeferredError,
  });
  return contextV2;
}

// Counted after the commit: inside the lock the insert is still provisional.
async function countingCreatedSession(entry: Promise<A2AEntry>): Promise<A2AEntry> {
  const settled = await entry;
  const created = (settled.kind === "opened" || settled.kind === "duplicate")
    && settled.target.created;
  if (created) metrics.onSessionCreated("ok");
  return settled;
}

// On the lock's transaction and before the counted row: the tree ceiling was
// decided against the shape this write produces.
async function attachA2AParent(
  target: SendTarget,
  auth: A2AAuthContext,
  spec: A2ARunSpec,
  q: StatementRunner,
): Promise<void> {
  if (!spec.parentSessionId) return;
  if (!target.created) throw new Error("a2a.reparent_existing_session");
  // Kept on the write path even though `denySendTargetAccess` has already run
  // it on this same transaction: this is the function that performs the UPDATE,
  // and the rule belongs next to the write it guards.
  await assertParentWritable(spec.parentSessionId, auth, q);
  await q.query(
    "UPDATE claw_sessions SET parent_session_id = $1, team_role = $2 WHERE session_id = $3",
    [spec.parentSessionId, spec.teamRole || "", target.taskId],
  );
}

/** The one rule for attaching to a parent, shared by the precheck and the write. */
async function assertParentWritable(
  parentSessionId: string,
  auth: A2AAuthContext,
  q: StatementRunner,
): Promise<void> {
  // Held until the attach commits, for the reason `resolveParentAuthorisation`
  // in routes/sessions.ts gives: a deletion of the parent waits for it, or it
  // waits for the deletion and then finds the parent gone.
  const parent = (await q.query(
    "SELECT user_id FROM claw_sessions WHERE session_id = $1 AND deleted_at IS NULL FOR KEY SHARE",
    [parentSessionId],
  )).rows[0] as { user_id?: string | null } | undefined;
  const caller: UserInfo = {
    userId: auth.userId,
    userName: auth.userId,
    roles: auth.roles,
    platformKey: auth.platformKey,
    virtualKey: auth.virtualKey,
  };
  if (!parent || !canWriteSessionAsOperator(parent.user_id, caller)) {
    throw new Error("parent_session_access_denied");
  }
}

async function publishA2AExecuteTask(
  taskId: string,
  text: string,
  auth: A2AAuthContext,
  spec: A2ARunSpec,
  history: unknown[] = [],
): Promise<void> {
  const payload: Record<string, unknown> = {
    session_id: taskId,
    message_id: spec.messageId,
    prompt: text,
    history,
    // A peer agent's message is not the user's word: no memory tools (memory/service.ts memoryAccess).
    memory_enabled: false,
    skill_evolution_enabled: CLAW_SKILL_AUTO_EVOLUTION_ENABLED,
    // Nor its skills: a peer's request saves nothing into the user's personal skills.
    user_skills_enabled: false,
    user_id: auth.userId || "a2a",
    platform_key: auth.platformKey,
    llm_api_key: auth.virtualKey,
    workspace_id: spec.workspaceId,
    parent_session_id: spec.parentSessionId,
    team_role: spec.teamRole,
  };
  if (spec.pluginId !== undefined) {
    payload.plugin_id = spec.pluginId;
    // Never defaulted to []: that says "this plugin declares no rules", where a
    // plugin the caller cannot see, or that does not exist, has rules nobody read.
    payload.plugin_tools = spec.pluginTools ?? null;
  }
  if (spec.topology) payload.topology = spec.topology;
  if (spec.toolsAllowlist) payload.tools_allowlist = spec.toolsAllowlist;
  if (spec.mcpServers) payload.mcp_servers = spec.mcpServers;
  // Brain ensureHands requires `sandbox_image` to create a K8s workload, and
  // reads `request.resources` (top-level) for the workload spec.
  if (spec.sandboxImage) {
    payload.sandbox_image = spec.sandboxImage;
    if (spec.resources) payload.resources = spec.resources;
  }
  applyReadOnlyTurn(payload);
  if (CLAW_AGENT_GUIDELINE_ENABLED) withAgentGuideline(payload);
  await js.publish("tasks.execute", sc.encode(JSON.stringify(payload)));
}

// Codes that prove the bytes never reached JetStream. Everything else may be on
// the stream with only the `PubAck` lost, so its row is cancelled, not deleted.
const PRE_DELIVERY_ERROR_CODES = new Set<string>([ErrorCode.NoResponders]);

function publishWasPreDelivery(err: unknown): boolean {
  return err instanceof NatsError && PRE_DELIVERY_ERROR_CODES.has(err.code);
}

/** Whether a publish certainly stored nothing: as above, too large to send, or refused by JetStream itself. */
function publishWasRefused(err: unknown): boolean {
  return publishWasPreDelivery(err)
    || (err instanceof NatsError && (err.code === ErrorCode.MaxPayloadExceeded || err.api_error !== undefined));
}

// Without this the row holds its slice of every ceiling until its deadline.
async function rollbackA2AAdmission(
  target: SendTarget,
  taskId: string,
  err: unknown,
  context?: { sent: boolean; messageId: string; eventWritten: boolean },
): Promise<void> {
  try {
    // Without contexts only `NoResponders` counts: a resend there does not wait for the send that it repeats.
    if (context ? context.sent && !publishWasRefused(err) : !publishWasPreDelivery(err)) {
      // Through the one writer of `status`: its own UPDATE would skip the
      // queued-time accrual every transition carries.
      await applyTaskStatusTransition("cancelling", {
        where: "task_id = $1 AND origin = 'a2a' AND status IN ('preparing','running')",
        params: [taskId],
      });
      await js.publish(
        `tasks.${target.taskId}.cancel`,
        sc.encode(JSON.stringify({ type: "cancel", session_id: target.taskId })),
      ).catch(() => { /* the row's deadline is the backstop */ });
      return;
    }
    await inTransaction(async (q) => {
      // A send into the context takes this row as well, so it sees all of what follows or nothing.
      await q("SELECT 1 FROM claw_sessions WHERE session_id = $1 FOR UPDATE", [target.taskId]);
      const deleted = await q(
        `DELETE FROM claw_tasks t WHERE task_id = $1 AND origin = 'a2a' AND status = 'preparing' AND ($2::boolean OR ${SENDING_SQL})`,
        [taskId, !context],
      );
      if (deleted.rowCount && context?.eventWritten) {
        // With its run only: the events of a run that stays are counted from here (routes/a2a-store.ts).
        await q(
          "DELETE FROM claw_session_events WHERE event_id = $1 AND session_id = $2 AND event = 'UserMessage'",
          [context.messageId, target.taskId],
        );
      }
      if (!deleted.rowCount) {
        // Its caller cancelled it, it was closed at its deadline, or a resend may have been answered with it. It stays,
        // with the id of its message, and is closed here, since no worker has it. Its `tools_allowlist` is not its context's.
        await q(
          "UPDATE claw_tasks SET metadata = COALESCE(metadata, '{}'::jsonb) || $2::jsonb WHERE task_id = $1 AND origin = 'a2a'",
          [taskId, JSON.stringify({ a2a_unsent: true })],
        );
        await applyTaskStatusTransition("cancelled", {
          where: "task_id = $1 AND origin = 'a2a' AND status = 'cancelling'", params: [taskId], query: q,
        });
        await applyTaskStatusTransition("failed", {
          where: "task_id = $1 AND origin = 'a2a' AND status = 'preparing'", params: [taskId], query: q,
        });
      }
      if (!target.created) {
        await restoreTouchedTarget(q, target);
        return;
      }
      if (!context) {
        await q("DELETE FROM claw_sessions WHERE session_id = $1", [target.taskId]);
        return;
      }
      // Kept for the run its caller cancelled, and for one that followed a run closed at its deadline.
      const gone = await q(
        "DELETE FROM claw_sessions WHERE session_id = $1 AND NOT EXISTS (SELECT 1 FROM claw_tasks WHERE session_id = $1)",
        [target.taskId],
      );
      if (!gone.rowCount) {
        await applySessionGateTransition({
          sessionId: target.taskId, actor: null, intent: "release", status: "idle", owner: context.messageId,
          q: { query: (t: string, p?: unknown[]) => q(t, p) },
        });
      }
    });
  } catch (rollbackErr) {
    logger.error({ err: rollbackErr, taskId }, "a2a.publish_rollback_failed");
  }
}

function isTaskState(value: unknown): value is TaskState {
  return typeof value === "string" && (Object.values(TaskState) as string[]).includes(value);
}

// Narrow an unknown value to a plain JSON object (mirrors routes/sessions.ts).
function asJsonObject(v: unknown): Record<string, unknown> | undefined {
  if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  return undefined;
}

interface ListCursor {
  updatedAt: string;
  sessionId: string;
}

function encodePageToken(cursor: ListCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function decodePageToken(pageToken: string): ListCursor | null {
  try {
    const padded = pageToken.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(pageToken.length / 4) * 4, "=");
    const decoded = JSON.parse(Buffer.from(padded, "base64").toString("utf8")) as Partial<ListCursor>;
    if (typeof decoded.updatedAt === "string" && typeof decoded.sessionId === "string") {
      return { updatedAt: decoded.updatedAt, sessionId: decoded.sessionId };
    }
  } catch {
    return null;
  }
  return null;
}

// ---------------------------------------------------------------------------
// JSON-RPC method handlers
// ---------------------------------------------------------------------------

async function handleSendMessage(
  params: SendMessageRequest,
  rpcId: string | number,
  callerId: string,
  auth: A2AAuthContext,
): Promise<JsonRpcResponse> {
  const { message, configuration, metadata } = params;
  if (hasUnsupportedPushConfig(configuration)) {
    return makePushNotificationNotSupportedError(rpcId);
  }
  if (!message?.parts?.length) {
    return makeJsonRpcError(rpcId, JSON_RPC_INVALID_PARAMS, "message.parts is required and must be non-empty");
  }

  const text = extractTextFromParts(message.parts);
  if (!text) {
    return makeJsonRpcError(rpcId, JSON_RPC_INVALID_PARAMS, "No text content found in message parts");
  }

  const resolved = await resolveA2ARunSpec(message.messageId, metadata as Record<string, unknown> | undefined, auth);
  if (isA2AInvalidRequest(resolved)) {
    return makeJsonRpcError(rpcId, JSON_RPC_INVALID_PARAMS, a2aInvalidText(resolved));
  }

  try {
    const entry = await admitAndOpenA2ASend(message, text, callerId, rpcId, auth, resolved.spec);
    if (entry.kind === "rejected") return makeAdmissionRejectedError(rpcId, entry.reason);
    if (entry.kind === "deferred") return makeAdmissionDeferredError(rpcId);
    if (entry.kind === "error") return entry.error;
    const target = entry.target;

    if (entry.kind === "opened") {
      try {
        await publishA2AExecuteTask(target.taskId, text, auth, resolved.spec);
      } catch (err) {
        await rollbackA2AAdmission(target, entry.taskId, err);
        throw err;
      }
    }

    logger.info({
      taskId: target.taskId,
      contextId: target.contextId,
      created: target.created,
      textLen: text.length,
      pluginId: metadata?.plugin_id,
    }, "a2a.SendMessage");

    const task: Task = {
      id: target.taskId,
      contextId: target.contextId,
      status: { state: TaskState.SUBMITTED, timestamp: new Date().toISOString() },
    };

    // Spec §3.2.2: `returnImmediately` defaults to FALSE — the operation
    // MUST block until the task reaches a terminal or interrupted state.
    // Only return immediately when the client explicitly opts in.
    if (configuration?.returnImmediately === true) {
      return makeJsonRpcSuccess(rpcId, { task });
    }

    // Blocking mode (spec default): poll until terminal/interrupted state
    const maxWait = 120_000;
    const pollInterval = 1_000;
    const start = Date.now();
    while (Date.now() - start < maxWait) {
      await new Promise((r) => setTimeout(r, pollInterval));
      const built = await buildTaskFromDb(target.taskId, configuration?.historyLength, true, callerId);
      if (!built) break;
      if (TERMINAL_STATES.has(built.status.state) || built.status.state === TaskState.INPUT_REQUIRED || built.status.state === TaskState.AUTH_REQUIRED) {
        return makeJsonRpcSuccess(rpcId, { task: built });
      }
    }

    const finalTask = await buildTaskFromDb(target.taskId, configuration?.historyLength, true, callerId);
    return makeJsonRpcSuccess(rpcId, { task: finalTask ?? task });
  } catch (err: unknown) {
    logger.error({ err, taskId: message?.taskId ?? null }, "a2a.SendMessage.failed");
    return makeJsonRpcError(rpcId, JSON_RPC_INTERNAL_ERROR, "Failed to create task");
  }
}

async function handleGetTask(
  params: GetTaskRequest,
  rpcId: string | number,
  callerId: string,
): Promise<JsonRpcResponse> {
  if (!params.id) {
    return makeJsonRpcError(rpcId, JSON_RPC_INVALID_PARAMS, "id is required");
  }
  const task = await buildTaskFromDb(params.id, params.historyLength, true, callerId);
  if (!task) return makeTaskNotFoundError(rpcId, params.id);
  return makeJsonRpcSuccess(rpcId, task);
}

async function handleListTasks(
  params: ListTasksRequest,
  rpcId: string | number,
  callerId: string,
): Promise<JsonRpcResponse> {
  const pageSize = params.pageSize ?? 50;
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) {
    return makeJsonRpcError(rpcId, JSON_RPC_INVALID_PARAMS, "pageSize must be an integer between 1 and 100");
  }
  if (params.historyLength !== undefined && (!Number.isInteger(params.historyLength) || params.historyLength < 0)) {
    return makeJsonRpcError(rpcId, JSON_RPC_INVALID_PARAMS, "historyLength must be a non-negative integer");
  }
  if (params.status !== undefined && !isTaskState(params.status)) {
    return makeJsonRpcError(rpcId, JSON_RPC_INVALID_PARAMS, "status must be a valid TaskState");
  }

  let statusTimestampAfter: Date | null = null;
  if (params.statusTimestampAfter) {
    const parsed = new Date(params.statusTimestampAfter);
    if (Number.isNaN(parsed.getTime())) {
      return makeJsonRpcError(rpcId, JSON_RPC_INVALID_PARAMS, "statusTimestampAfter must be an ISO 8601 timestamp");
    }
    statusTimestampAfter = parsed;
  }

  let cursor: ListCursor | null = null;
  if (params.pageToken) {
    cursor = decodePageToken(params.pageToken);
    if (!cursor || Number.isNaN(new Date(cursor.updatedAt).getTime())) {
      return makeJsonRpcError(rpcId, JSON_RPC_INVALID_PARAMS, "pageToken is invalid");
    }
  }

  const conditions: string[] = ["deleted_at IS NULL"];
  const values: unknown[] = [];
  let paramIdx = 1;

  // Scope to caller's own sessions
  conditions.push(`a2a_caller_id = $${paramIdx++}`);
  values.push(callerId);

  if (params.contextId) {
    conditions.push(`context_id = $${paramIdx++}`);
    values.push(params.contextId);
  }
  if (params.status !== undefined) {
    if (params.status === TaskState.COMPLETED) {
      conditions.push(`agent_status IN ($${paramIdx++}, $${paramIdx++})`);
      values.push("completed", "idle");
    } else {
      const agentStatus = taskStateToAgentStatus(params.status);
      conditions.push(`agent_status = $${paramIdx++}`);
      values.push(agentStatus);
    }
  }
  if (statusTimestampAfter) {
    conditions.push(`updated_at >= $${paramIdx++}`);
    values.push(statusTimestampAfter);
  }

  const where = conditions.join(" AND ");
  const countValues = [...values];

  const countResult = await db.query(
    `SELECT COUNT(*) as total FROM claw_sessions WHERE ${where}`,
    countValues,
  );
  const totalSize = parseInt((countResult.rows[0] as Record<string, unknown>).total as string, 10) || 0;

  let dataWhere = where;
  if (cursor) {
    dataWhere = `${dataWhere} AND (updated_at < $${paramIdx++} OR (updated_at = $${paramIdx++} AND session_id < $${paramIdx++}))`;
    values.push(new Date(cursor.updatedAt), new Date(cursor.updatedAt), cursor.sessionId);
  }

  values.push(pageSize + 1);
  const dataResult = await db.query(
    `SELECT session_id, updated_at
     FROM claw_sessions WHERE ${dataWhere}
     ORDER BY updated_at DESC, session_id DESC
     LIMIT $${paramIdx++}`,
    values,
  );

  const rows = dataResult.rows as Array<Record<string, unknown>>;
  const pageRows = rows.slice(0, pageSize);
  const tasks = (await Promise.all(
    pageRows.map((row) => buildTaskFromDb(
      row.session_id as string,
      params.historyLength,
      params.includeArtifacts === true,
      callerId,
    )),
  )).filter((task): task is Task => task !== null);

  const lastRow = pageRows[pageRows.length - 1];
  const response: ListTasksResponse = {
    tasks,
    nextPageToken: rows.length > pageSize && lastRow
      ? encodePageToken({
        updatedAt: (lastRow.updated_at as Date).toISOString(),
        sessionId: lastRow.session_id as string,
      })
      : "",
    pageSize,
    totalSize,
  };

  return makeJsonRpcSuccess(rpcId, response);
}

async function handleCancelTask(
  params: CancelTaskRequest,
  rpcId: string | number,
  callerId: string,
): Promise<JsonRpcResponse> {
  if (!params.id) {
    return makeJsonRpcError(rpcId, JSON_RPC_INVALID_PARAMS, "id is required");
  }

  const result = await db.query(
    "SELECT session_id, agent_status FROM claw_sessions WHERE session_id = $1 AND deleted_at IS NULL AND a2a_caller_id = $2",
    [params.id, callerId],
  );
  if (!result.rows?.length) return makeTaskNotFoundError(rpcId, params.id);

  const currentStatus = (result.rows[0] as Record<string, unknown>).agent_status as string;
  const currentState = mapAgentStatusToTaskState(currentStatus);
  if (TERMINAL_STATES.has(currentState)) {
    return makeTaskNotCancelableError(rpcId, params.id, currentState);
  }

  await db.query(
    "UPDATE claw_sessions SET agent_status = 'cancelled', updated_at = NOW() WHERE session_id = $1",
    [params.id],
  );
  // `cancelling`, not terminal: the execution may be live off JetStream with no
  // lease to prove it, and this state is in both counted sets.
  await applyTaskStatusTransition("cancelling", {
    where: "session_id = $1 AND origin = 'a2a' AND status IN ('preparing','running')",
    params: [params.id],
  });

  try {
    const cancelPayload = { type: "cancel", session_id: params.id };
    await js.publish(`tasks.${params.id}.cancel`, sc.encode(JSON.stringify(cancelPayload)));
  } catch (err) {
    logger.warn({ err, taskId: params.id }, "a2a.CancelTask.nats_publish_failed");
  }

  logger.info({ taskId: params.id }, "a2a.CancelTask");

  const task: Task = {
    id: params.id,
    status: { state: TaskState.CANCELED, timestamp: new Date().toISOString() },
  };
  return makeJsonRpcSuccess(rpcId, task);
}

// ---------------------------------------------------------------------------
// SSE streaming helpers
// ---------------------------------------------------------------------------

function sseWrite(raw: FastifyReply["raw"], rpcId: string | number, response: StreamResponse): void {
  const payload = makeJsonRpcSuccess(rpcId, response);
  raw.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function sseHeaders(reply: FastifyReply): void {
  reply.raw.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
}

interface MappedStreamEvent {
  responses: StreamResponse[];
  terminal: boolean;
}

// Stable artifact IDs per task. With these, every chunk emitted with
// `append: true` accumulates into the same Artifact on the client side,
// matching A2A spec §4.2.2 (append is keyed on artifactId).
function textArtifactId(taskId: string): string {
  return `${taskId}-text`;
}
function toolArtifactId(taskId: string): string {
  return `${taskId}-tools`;
}

interface StreamingState {
  textStarted: boolean;
  toolsStarted: boolean;
}

function makeTerminalStream(
  taskId: string,
  contextId: string,
  state: TaskState,
  s: StreamingState,
): StreamResponse[] {
  const out: StreamResponse[] = [];
  const ts = new Date().toISOString();
  // Close any artifact streams we opened, so clients know they're complete.
  if (s.textStarted) {
    out.push({
      artifactUpdate: {
        taskId,
        contextId,
        artifact: { artifactId: textArtifactId(taskId), parts: [{ text: "" }] },
        append: true,
        lastChunk: true,
      } satisfies TaskArtifactUpdateEvent,
    });
  }
  if (s.toolsStarted) {
    out.push({
      artifactUpdate: {
        taskId,
        contextId,
        artifact: { artifactId: toolArtifactId(taskId), parts: [{ text: "" }] },
        append: true,
        lastChunk: true,
      } satisfies TaskArtifactUpdateEvent,
    });
  }
  out.push({
    statusUpdate: {
      taskId,
      contextId,
      status: { state, timestamp: ts },
    } satisfies TaskStatusUpdateEvent,
  });
  return out;
}

function mapInternalEventToStream(
  taskId: string,
  contextId: string,
  event: Record<string, unknown>,
  s: StreamingState,
): MappedStreamEvent | null {
  const type = event.type as string;
  switch (type) {
    case "AssistantMessage":
    case "chat":
    case "chatDelta": {
      const data = event.data as Record<string, unknown> | undefined;
      const arr = data?.content as Array<Record<string, unknown>> | undefined;
      const text = (arr?.[0]?.text as string) || (event.content as string) || "";
      if (!text) return null;
      s.textStarted = true;
      const artifactUpdate: TaskArtifactUpdateEvent = {
        taskId,
        contextId,
        artifact: {
          artifactId: textArtifactId(taskId),
          parts: [{ text }],
        },
        append: true,
        lastChunk: false,
      };
      return { responses: [{ artifactUpdate }], terminal: false };
    }
    case "ResultMessage": {
      const state = resultMessageState(event);
      return { responses: makeTerminalStream(taskId, contextId, state, s), terminal: true };
    }
    case "toolUsed": {
      if ((event.status as string) === "success") {
        const text = `[Tool: ${event.tool}] ${((event.description as string) || "").slice(0, 500)}`;
        s.toolsStarted = true;
        const artifactUpdate: TaskArtifactUpdateEvent = {
          taskId,
          contextId,
          artifact: {
            artifactId: toolArtifactId(taskId),
            parts: [{ text }],
          },
          append: true,
          lastChunk: false,
        };
        return { responses: [{ artifactUpdate }], terminal: false };
      }
      return null;
    }
    case "statusUpdate": {
      if ((event.agentStatus as string) === "stopped") {
        return {
          responses: makeTerminalStream(taskId, contextId, TaskState.COMPLETED, s),
          terminal: true,
        };
      }
      return null;
    }
    default:
      return null;
  }
}

async function handleSendStreamingMessage(
  params: SendMessageRequest,
  rpcId: string | number,
  reply: FastifyReply,
  callerId: string,
  auth: A2AAuthContext,
): Promise<void> {
  const { message, configuration, metadata } = params;
  if (hasUnsupportedPushConfig(configuration)) {
    reply.send(makePushNotificationNotSupportedError(rpcId));
    return;
  }
  if (!message?.parts?.length) {
    reply.status(400).send(makeJsonRpcError(rpcId, JSON_RPC_INVALID_PARAMS, "message.parts is required"));
    return;
  }

  const text = extractTextFromParts(message.parts);
  if (!text) {
    reply.status(400).send(makeJsonRpcError(rpcId, JSON_RPC_INVALID_PARAMS, "No text content"));
    return;
  }

  const resolved = await resolveA2ARunSpec(message.messageId, metadata as Record<string, unknown> | undefined, auth);
  if (isA2AInvalidRequest(resolved)) {
    reply.status(400).send(
      makeJsonRpcError(rpcId, JSON_RPC_INVALID_PARAMS, a2aInvalidText(resolved)),
    );
    return;
  }

  let entry: A2AEntry;
  try {
    entry = await admitAndOpenA2ASend(message, text, callerId, rpcId, auth, resolved.spec);
  } catch (err: unknown) {
    logger.error({ err, taskId: message.taskId ?? null }, "a2a.SendStreamingMessage.resolve_failed");
    reply.status(500).send(makeJsonRpcError(rpcId, JSON_RPC_INTERNAL_ERROR, "Failed to create task"));
    return;
  }
  // Before any SSE header: a stream opened to carry one deferral event reads to
  // an SSE client as a completed task.
  if (entry.kind === "rejected") {
    reply.send(makeAdmissionRejectedError(rpcId, entry.reason));
    return;
  }
  if (entry.kind === "deferred") {
    reply.send(makeAdmissionDeferredError(rpcId));
    return;
  }
  if (entry.kind === "error") {
    reply.send(entry.error);
    return;
  }
  const target = entry.target;

  // Subscribe before publishing. Core NATS does not replay, so any event
  // emitted between publish and subscribe would otherwise be silently lost.
  // NB: Brain publishes to `events.{sessionId}` (no sub-tokens), so we must
  // subscribe to the exact subject, not `events.{id}.>` which requires ≥1
  // sub-token and would never match.
  const sub = nc.subscribe(`events.${target.taskId}`);

  if (entry.kind === "opened") {
    try {
      await publishA2AExecuteTask(target.taskId, text, auth, resolved.spec);
    } catch (err: unknown) {
      await rollbackA2AAdmission(target, entry.taskId, err);
      logger.error({ err, taskId: target.taskId }, "a2a.SendStreamingMessage.failed");
      sub.unsubscribe();
      reply.status(500).send(makeJsonRpcError(rpcId, JSON_RPC_INTERNAL_ERROR, "Failed to create task"));
      return;
    }
  }
  logger.info({
    taskId: target.taskId,
    contextId: target.contextId,
    created: target.created,
    pluginId: metadata?.plugin_id,
  }, "a2a.SendStreamingMessage");

  const keepalive = openA2AStream(reply, rpcId, target, sub);
  await pumpA2AStream(sub, reply, rpcId, target, keepalive);
}

function openA2AStream(
  reply: FastifyReply,
  rpcId: string | number,
  target: SendTarget,
  sub: ReturnType<typeof nc.subscribe>,
): StreamLifetime {
  sseHeaders(reply);
  const initialTask: Task = {
    id: target.taskId,
    contextId: target.contextId,
    status: { state: TaskState.SUBMITTED, timestamp: new Date().toISOString() },
  };
  sseWrite(reply.raw, rpcId, { task: initialTask });

  const lifetime: StreamLifetime = { closed: false, timer: null };
  lifetime.timer = setInterval(() => {
    if (lifetime.closed) return;
    reply.raw.write(": keepalive\n\n");
  }, 15_000);
  reply.raw.on("close", () => {
    lifetime.closed = true;
    if (lifetime.timer) clearInterval(lifetime.timer);
    sub.unsubscribe();
  });
  return lifetime;
}

interface StreamLifetime {
  closed: boolean;
  timer: NodeJS.Timeout | null;
}

async function pumpA2AStream(
  sub: ReturnType<typeof nc.subscribe>,
  reply: FastifyReply,
  rpcId: string | number,
  target: SendTarget,
  lifetime: StreamLifetime,
): Promise<void> {
  const streamState: StreamingState = { textStarted: false, toolsStarted: false };
  try {
    for await (const msg of sub) {
      if (lifetime.closed) break;
      try {
        const event = JSON.parse(sc.decode(msg.data)) as Record<string, unknown>;
        const mapped = mapInternalEventToStream(target.taskId, target.contextId, event, streamState);
        if (!mapped) continue;
        for (const resp of mapped.responses) sseWrite(reply.raw, rpcId, resp);
        if (mapped.terminal) {
          lifetime.closed = true;
          if (lifetime.timer) clearInterval(lifetime.timer);
          reply.raw.end();
          sub.unsubscribe();
          break;
        }
      } catch { /* skip malformed */ }
    }
  } catch (err) {
    logger.warn({ err, taskId: target.taskId }, "a2a.stream_error");
    if (lifetime.closed) return;
    const errStatus: TaskStatusUpdateEvent = {
      taskId: target.taskId,
      contextId: target.contextId,
      status: { state: TaskState.FAILED, message: { messageId: randomUUID(), role: Role.AGENT, parts: [{ text: "Stream error" }] }, timestamp: new Date().toISOString() },
    };
    sseWrite(reply.raw, rpcId, { statusUpdate: errStatus });
    reply.raw.end();
  }
}

async function handleSubscribeToTask(
  params: SubscribeToTaskRequest,
  rpcId: string | number,
  reply: FastifyReply,
  callerId: string,
): Promise<void> {
  if (!params.id) {
    reply.status(400).send(makeJsonRpcError(rpcId, JSON_RPC_INVALID_PARAMS, "id is required"));
    return;
  }

  const task = await buildTaskFromDb(params.id, undefined, true, callerId);
  if (!task) {
    reply.status(404).send(makeTaskNotFoundError(rpcId, params.id));
    return;
  }

  if (TERMINAL_STATES.has(task.status.state)) {
    reply.send(makeUnsupportedOperationError(rpcId, "Task is already in a terminal state"));
    return;
  }

  const sub = nc.subscribe(`events.${params.id}`);
  sseHeaders(reply);
  sseWrite(reply.raw, rpcId, { task });

  const contextId = task.contextId || "";
  let closed = false;
  const keepalive = setInterval(() => {
    if (closed) return;
    reply.raw.write(": keepalive\n\n");
  }, 15_000);

  reply.raw.on("close", () => {
    closed = true;
    clearInterval(keepalive);
    sub.unsubscribe();
  });

  const streamState: StreamingState = { textStarted: false, toolsStarted: false };
  try {
    for await (const msg of sub) {
      if (closed) break;
      try {
        const event = JSON.parse(sc.decode(msg.data)) as Record<string, unknown>;
        const mapped = mapInternalEventToStream(params.id, contextId, event, streamState);
        if (mapped) {
          for (const resp of mapped.responses) sseWrite(reply.raw, rpcId, resp);
          if (mapped.terminal) {
            closed = true;
            clearInterval(keepalive);
            reply.raw.end();
            sub.unsubscribe();
            break;
          }
        }
      } catch { /* skip malformed */ }
    }
  } catch (err) {
    logger.warn({ err, taskId: params.id }, "a2a.subscribe_error");
    if (!closed) reply.raw.end();
  } finally {
    clearInterval(keepalive);
    sub.unsubscribe();
  }
}

// ---------------------------------------------------------------------------
// JSON-RPC 2.0 dispatcher
// ---------------------------------------------------------------------------

const PUSH_NOTIFICATION_METHODS: Set<string> = new Set([
  A2A_METHODS.CreateTaskPushNotificationConfig,
  A2A_METHODS.GetTaskPushNotificationConfig,
  A2A_METHODS.ListTaskPushNotificationConfigs,
  A2A_METHODS.DeleteTaskPushNotificationConfig,
]);

/**
 * Whether an identity-provider token's caller is refused A2A under the
 * context/task model (see identityCallerMayUseA2a). Asked on every path that
 * runs something, the JSON-RPC endpoint and the gateway's `/invoke` alike.
 */
function identityCallerRefused(req: FastifyRequest): boolean {
  if (!a2aContextTasksEnabled()) return false;
  return !identityCallerMayUseA2a(getAuthMethod(req), getUser(req)?.delegation?.clientId);
}

/** The methods of the context/task model; what it does not change is answered as before. */
async function dispatchContextTasks(
  method: string,
  p: Record<string, unknown>,
  id: string | number,
  reply: FastifyReply,
  callerId: string,
  auth: A2AAuthContext,
): Promise<JsonRpcResponse | null> {
  const v2 = a2aV2();
  switch (method) {
    case A2A_METHODS.SendMessage:
      return v2.sendMessage(p as unknown as SendMessageRequest, id, callerId, auth, reply);
    case A2A_METHODS.SendStreamingMessage:
      await v2.sendStreamingMessage(p as unknown as SendMessageRequest, id, reply, callerId, auth);
      return null;
    case A2A_METHODS.GetTask:
      return v2.getTask(p as unknown as GetTaskRequest, id, callerId);
    case A2A_METHODS.ListTasks:
      return v2.listTasks(p as unknown as ListTasksRequest, id, callerId);
    case A2A_METHODS.CancelTask:
      return v2.cancelTask(p as unknown as CancelTaskRequest, id, callerId);
    case A2A_METHODS.SubscribeToTask:
      await v2.subscribeToTask(p as unknown as SubscribeToTaskRequest, id, reply, callerId);
      return null;
    case A2A_METHODS.CreateTaskPushNotificationConfig:
      return v2.createPushConfig(p as unknown as TaskPushNotificationConfig, id, callerId);
    case A2A_METHODS.GetTaskPushNotificationConfig:
      return v2.getPushConfig(p, id, callerId);
    case A2A_METHODS.ListTaskPushNotificationConfigs:
      return v2.listPushConfigs(p, id, callerId);
    case A2A_METHODS.DeleteTaskPushNotificationConfig:
      return v2.deletePushConfig(p, id, callerId);
    case A2A_METHODS.GetExtendedAgentCard:
      return makeUnsupportedOperationError(id, "Extended agent card is not supported");
    default:
      return makeJsonRpcError(id, JSON_RPC_METHOD_NOT_FOUND, `Method not found: ${method}`);
  }
}

/**
 * @param pluginId set when the request came in on a per-plugin agent endpoint,
 *   whose sends run with that plugin. Everything else (tasks, ownership, auth)
 *   is exactly what the generic endpoint does.
 */
async function dispatch(
  rpc: JsonRpcRequest,
  req: FastifyRequest,
  reply: FastifyReply,
  pluginId?: number,
): Promise<JsonRpcResponse | null> {
  const { method, id } = rpc;
  let p = (rpc.params ?? {}) as Record<string, unknown>;
  const callerId = extractCallerId(req);
  if (!callerId) {
    return makeJsonRpcError(id, JSON_RPC_INVALID_REQUEST, "authentication required");
  }

  const contextTasks = a2aContextTasksEnabled();
  if (!contextTasks && PUSH_NOTIFICATION_METHODS.has(method)) {
    return makePushNotificationNotSupportedError(id);
  }

  const user = getUser(req);
  const auth: A2AAuthContext = {
    userId: user?.userId || "a2a",
    roles: user?.roles ?? [],
    platformKey: user?.platformKey || "",
    virtualKey: resolveUserLlmKey(user),
    authMethod: getAuthMethod(req),
    delegation: user?.delegation,
  };

  if (contextTasks && identityCallerRefused(req)) {
    reply.status(403);
    return makeJsonRpcError(id, JSON_RPC_INVALID_REQUEST, "this credential may not use the A2A interface");
  }

  const readOnlyService = readOnlyServiceOf(user);
  const refusal = readOnlyService === null ? null : await readOnlyA2aRefusal(readOnlyService, user, method, p, callerId);
  if (refusal) {
    logger.warn({ method, clientId: readOnlyService?.slice(0, 128), reason: refusal.reason }, "a2a.read_only_service.refused");
    if (refusal.forbidden) reply.status(403);
    return readOnlyRefusalError(id, refusal);
  }

  if (pluginId !== undefined
    && (method === A2A_METHODS.SendMessage || method === A2A_METHODS.SendStreamingMessage)) {
    const bound = bindPluginToSend(p, pluginId);
    if ("error" in bound) return makeJsonRpcError(id, JSON_RPC_INVALID_PARAMS, bound.error);
    p = bound.params;
  }

  if (contextTasks) return dispatchContextTasks(method, p, id, reply, callerId, auth);

  switch (method) {
    case A2A_METHODS.SendMessage:
      return handleSendMessage(p as unknown as SendMessageRequest, id, callerId, auth);

    case A2A_METHODS.SendStreamingMessage:
      await handleSendStreamingMessage(p as unknown as SendMessageRequest, id, reply, callerId, auth);
      return null; // SSE handled inline

    case A2A_METHODS.GetTask:
      return handleGetTask(p as unknown as GetTaskRequest, id, callerId);

    case A2A_METHODS.ListTasks:
      return handleListTasks(p as unknown as ListTasksRequest, id, callerId);

    case A2A_METHODS.CancelTask:
      return handleCancelTask(p as unknown as CancelTaskRequest, id, callerId);

    case A2A_METHODS.SubscribeToTask:
      await handleSubscribeToTask(p as unknown as SubscribeToTaskRequest, id, reply, callerId);
      return null;

    case A2A_METHODS.GetExtendedAgentCard:
      return makeUnsupportedOperationError(id, "Extended agent card is not supported");

    default:
      return makeJsonRpcError(id, JSON_RPC_METHOD_NOT_FOUND, `Method not found: ${method}`);
  }
}

// ---------------------------------------------------------------------------
// Per-plugin agents
// ---------------------------------------------------------------------------

// What a card's URL is derived from. A shared cache has to key on all of it.
const CARD_VARY = "Host, X-Forwarded-Host, X-Forwarded-Proto, X-Forwarded-Prefix";

type PluginGate =
  | { ok: true; pluginId: number; plugin: Record<string, unknown> & { id: number } }
  | { ok: false; status: 401 | 404; message: string };

/**
 * Whether the caller may reach the agent for the plugin `:pluginId` names.
 *
 * The one place the rule lives, run by every request to a per-plugin path --
 * the card and every JSON-RPC method alike -- so no method is reachable that
 * the card is not. Visibility is the plugin REST API's own: the owner, any
 * caller for a public plugin, an admin for all. A malformed id, a missing
 * plugin and a plugin the caller cannot view are one answer, because a
 * different one for the last would tell any caller which ids are private
 * plugins.
 */
async function gatePluginAgent(req: FastifyRequest, rawPluginId: string): Promise<PluginGate> {
  const user = getUser(req);
  if (!user?.userId) return { ok: false, status: 401, message: "authentication required" };
  const notFound: PluginGate = { ok: false, status: 404, message: "plugin agent not found" };
  if (!/^[1-9][0-9]{0,14}$/.test(rawPluginId)) return notFound;
  const pluginId = Number(rawPluginId);
  if (!Number.isSafeInteger(pluginId)) return notFound;
  const plugin = await getViewablePlugin(pluginId, user.userId, isAdmin(user));
  if (!plugin) return notFound;
  return { ok: true, pluginId, plugin: { ...plugin, id: pluginId } };
}

// The JSON-RPC entry both `POST /a2a` and `POST /a2a/plugins/:pluginId` serve.
// Registered inside the scope whose error handler maps a body parse failure to
// -32700.
async function serveRpc(
  req: FastifyRequest,
  reply: FastifyReply,
  rawPluginId?: string,
): Promise<JsonRpcResponse | undefined> {
  const rpc = req.body as JsonRpcRequest | undefined;
  if (
    !rpc
    || rpc.jsonrpc !== "2.0"
    || !rpc.method
    || rpc.id === undefined
    || (typeof rpc.id !== "string" && typeof rpc.id !== "number" && rpc.id !== null)
  ) {
    return makeJsonRpcError(
      (rpc?.id ?? null) as string | number | null,
      JSON_RPC_INVALID_REQUEST,
      "Request payload validation error: must include jsonrpc='2.0', method, and id",
    );
  }

  const versionError = validateA2AVersion(req, rpc.id);
  if (versionError) return versionError;

  try {
    let pluginId: number | undefined;
    if (rawPluginId !== undefined) {
      const gate = await gatePluginAgent(req, rawPluginId);
      if (!gate.ok) {
        reply.status(gate.status);
        return makeJsonRpcError(rpc.id, JSON_RPC_INVALID_REQUEST, gate.message);
      }
      pluginId = gate.pluginId;
    }
    const result = await dispatch(rpc, req, reply, pluginId);
    if (result === null) return; // SSE streaming handled inline
    return result;
  } catch (err: unknown) {
    logger.error({ err, method: rpc.method }, "a2a.dispatch.unhandled");
    return makeJsonRpcError(rpc.id, JSON_RPC_INTERNAL_ERROR, "Internal error");
  }
}

// ---------------------------------------------------------------------------
// Route registration
// ---------------------------------------------------------------------------

export async function registerA2ARoutes(app: FastifyInstance): Promise<void> {

  // === Agent Card (public, unauthenticated) ===
  // Spec §8.2: the canonical well-known URI in v1.0 is
  // `/.well-known/agent-card.json`. The plain `agent.json` paths are kept
  // for v0.x clients (e.g. older SaFE Gateway scanners) during transition.
  const serveAgentCard = async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header("Access-Control-Allow-Origin", "*");
    reply.header("Vary", CARD_VARY);
    const opts = cardOptionsFromEnv();
    const card = genericAgentCard(publicBaseUrl(req.headers), opts);
    if (!opts.contextTasks) return card;
    // Spec 8.6: a validator and a lifetime, so a client revalidates cheaply.
    const etag = cardEtag(card);
    reply.header("ETag", etag);
    reply.header("Cache-Control", "public, max-age=300");
    if (etagMatches(req.headers["if-none-match"], etag)) return reply.status(304).send();
    return card;
  };
  app.get("/.well-known/agent-card.json", serveAgentCard);
  app.get("/a2a/.well-known/agent-card.json", serveAgentCard);
  app.get("/.well-known/agent.json", serveAgentCard); // legacy v0.x
  app.get("/a2a/.well-known/agent.json", serveAgentCard); // legacy v0.x

  // === Per-plugin Agent Card (authenticated) ===
  // Not anonymous, unlike the generic card: whether a plugin may be described
  // at all depends on who is asking, and a private plugin's name, description
  // and tools are its owner's. A plugin the caller cannot view answers exactly
  // as one that does not exist.
  app.get<{ Params: { pluginId: string } }>(
    "/a2a/plugins/:pluginId/.well-known/agent-card.json",
    async (req, reply) => {
      const opts = cardOptionsFromEnv();
      // The card depends on who asks (a private plugin answers its owner only).
      reply.header("Vary", opts.contextTasks ? `${CARD_VARY}, Authorization` : CARD_VARY);
      reply.header("Cache-Control", opts.contextTasks ? "private, max-age=0, must-revalidate" : "private, no-store");
      const gate = await gatePluginAgent(req, req.params.pluginId);
      if (!gate.ok) {
        reply.header("Cache-Control", "private, no-store");
        reply.status(gate.status);
        return authErrorPayload(gate.status === 401 ? "unauthorized" : "not_found", gate.message);
      }
      const card = pluginAgentCard(publicBaseUrl(req.headers), gate.plugin, opts);
      if (!opts.contextTasks) return card;
      const etag = cardEtag(card);
      reply.header("ETag", etag);
      if (etagMatches(req.headers["if-none-match"], etag)) return reply.status(304).send();
      return card;
    },
  );

  // === Health (for SaFE K8s scanner) ===
  app.get("/a2a/health", async () => ({ status: "ok", service: "claw-a2a" }));

  // === JSON-RPC 2.0 endpoint ===
  // Encapsulated in its own Fastify scope so a JSON-body parse failure
  // (FST_ERR_CTP_INVALID_JSON_BODY) is converted to a spec-compliant
  // JSON-RPC -32700 response instead of Fastify's default 400 envelope.
  await app.register(async (rpcScope) => {
    rpcScope.setErrorHandler((err, _req, reply) => {
      const e = err as { code?: string; statusCode?: number; message?: string };
      const isParseError =
        e.code === "FST_ERR_CTP_INVALID_JSON_BODY"
        || e.code === "FST_ERR_CTP_EMPTY_JSON_BODY"
        || (e.statusCode === 400 && /JSON|parse/i.test(e.message ?? ""));
      if (isParseError) {
        reply.status(200).send(
          makeJsonRpcError(null, JSON_RPC_PARSE_ERROR, "Invalid JSON payload"),
        );
        return;
      }
      reply.send(err);
    });

    rpcScope.post("/a2a", (req: FastifyRequest, reply: FastifyReply) => serveRpc(req, reply));

    // One agent per plugin: the same JSON-RPC surface and the same caller-scoped
    // tasks, with every send running under the plugin named in the path.
    rpcScope.post<{ Params: { pluginId: string } }>(
      "/a2a/plugins/:pluginId",
      (req, reply) => serveRpc(req, reply, req.params.pluginId),
    );
  });

  // === SaFE Gateway backward-compatible endpoints ===
  app.post<{ Params: { skill?: string } }>("/invoke/:skill", async (req, reply) => {
    if (identityCallerRefused(req)) return refuseLegacyInvoke(reply);
    return handleLegacyInvoke(req.body as Record<string, unknown>, req.params.skill, reply);
  });
  app.post("/invoke", async (req, reply) => {
    if (identityCallerRefused(req)) return refuseLegacyInvoke(reply);
    return handleLegacyInvoke(req.body as Record<string, unknown>, undefined, reply);
  });
}

function refuseLegacyInvoke(reply: FastifyReply): { success: false; error: string } {
  reply.status(403);
  return { success: false, error: "this credential may not use the A2A interface" };
}

const LEGACY_INVOKE_AUTH: A2AAuthContext = {
  userId: "a2a", roles: [], platformKey: "", virtualKey: "",
};

async function handleLegacyInvoke(
  body: Record<string, unknown>,
  skill: string | undefined,
  reply: FastifyReply,
): Promise<unknown> {
  const question = (body.question as string) || "";
  const msgParts = (body.message as Record<string, unknown>)?.parts as Array<Record<string, unknown>> | undefined;
  const text = question
    || (Array.isArray(msgParts) ? msgParts.filter((p) => p.type === "text").map((p) => p.text as string).join("\n") : "")
    || "";

  if (!text) {
    reply.status(400);
    return { success: false, error: "question is required" };
  }

  // This path declares nothing, so the spec is the empty one.
  const spec: A2ARunSpec = { messageId: randomUUID() };
  const target: SendTarget = { taskId: `a2a-${randomUUID()}`, contextId: "", created: true };

  let entry: A2AEntry;
  try {
    entry = await admitLegacyInvoke(target, text, spec);
  } catch (err: unknown) {
    logger.error({ err, taskId: target.taskId }, "a2a.legacy_invoke.failed");
    reply.status(500);
    return { success: false, error: "Failed to process request" };
  }
  if (entry.kind === "rejected") {
    reply.status(429);
    return { success: false, error: "admission_rejected", reason: entry.reason };
  }
  if (entry.kind === "deferred") {
    reply.status(429).header("Retry-After", String(A2A_DEFER_RETRY_SECONDS));
    return { success: false, error: "admission_deferred" };
  }

  // Published unconditionally, unlike the two `handleSendMessage` paths, which
  // publish only for `opened`. Both readings are the same statement here:
  // `rejected` and `deferred` have returned above, `admitLegacyInvoke` never
  // produces an `error`, and its `duplicate` arm cannot be reached. `duplicate`
  // is `openChatRun` returning null on the untargeted `ON CONFLICT DO NOTHING`
  // it uses for `origin = 'a2a'`, and every identity that clause can collide on
  // is minted fresh for this request: the `claw_tasks` primary key is a new
  // ULID, and the one unique index that carries a caller's identity is
  // (session_id, metadata->>'message_id'), whose halves this path invents a
  // statement earlier as `a2a-${randomUUID()}` and the spec's randomUUID
  // messageId. The session row goes in on the same transaction with no
  // ON CONFLICT of its own, so even a colliding session id would throw here
  // rather than settle as a duplicate. There is therefore no reachable state in
  // which this publishes a second execution for a run that already has one, and
  // none in which the guard below declines a rollback that was owed. Keep the
  // guard nonetheless: it is what makes that argument checkable at the line
  // rather than assumed, and the day this path starts accepting a
  // caller-supplied task or message id it is the difference between a skipped
  // compensation and a `taskId` that does not exist.
  try {
    const payload: Record<string, unknown> = {
      session_id: target.taskId, prompt: text, history: [], memory_enabled: false,
      skill_evolution_enabled: CLAW_SKILL_AUTO_EVOLUTION_ENABLED, user_skills_enabled: false, user_id: "a2a",
    };
    if (CLAW_AGENT_GUIDELINE_ENABLED) withAgentGuideline(payload);
    await js.publish("tasks.execute", sc.encode(JSON.stringify(payload)));
  } catch (err: unknown) {
    if (entry.kind === "opened") await rollbackA2AAdmission(target, entry.taskId, err);
    logger.error({ err, taskId: target.taskId }, "a2a.legacy_invoke.failed");
    reply.status(500);
    return { success: false, error: "Failed to process request" };
  }

  logger.info({ taskId: target.taskId, skill, textLen: text.length }, "a2a.legacy_invoke");
  return {
    success: true,
    result: {
      skill_id: skill || "general",
      task_id: target.taskId,
      answer: `Task ${target.taskId} submitted.`,
    },
  };
}

async function admitLegacyInvoke(
  target: SendTarget,
  text: string,
  spec: A2ARunSpec,
): Promise<A2AEntry> {
  return await countingCreatedSession(withOwnedAdmissionLock(async (client) => {
    const decision = await decideAdmission(await a2aAdmissionAsk(null, spec, client), client);
    if (decision.kind === "reject") return { kind: "rejected", reason: decision.reason };
    if (decision.kind === "queue") return { kind: "deferred" };
    await client.query(
      `INSERT INTO claw_sessions (session_id, name, user_id, mode, agent_status)
       VALUES ($1, $2, $3, $4, $5)`,
      [target.taskId, text.slice(0, 80), "a2a", "claw", "pending"],
    );
    const taskId = await openA2ARun(target, text, LEGACY_INVOKE_AUTH, spec, client);
    return taskId ? { kind: "opened", target, taskId } : { kind: "duplicate", target };
  }));
}
