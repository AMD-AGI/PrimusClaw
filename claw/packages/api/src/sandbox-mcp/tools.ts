// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * MCP tool definitions for all external Agent Sandbox APIs.
 * Every tool description documents both its function and who is allowed to call it.
 * Only the tools listed in PHASE_ONE_TOOLS are registered.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { ServerNotification, ServerRequest } from "@modelcontextprotocol/sdk/types.js";
import { SANDBOX_MCP_SERVER, TOOL_CATALOG } from "@claw/protocol";
import { z } from "zod";
import { encodeRelativePath, encodeSegment, SandboxClient, SandboxHttpError } from "./client.js";

/** The tools the server offers, derived from the shared tool catalog. */
export const PHASE_ONE_TOOLS: Readonly<Record<string, { read: boolean; destructive: boolean }>> = Object.fromEntries(
  Object.entries(TOOL_CATALOG[SANDBOX_MCP_SERVER]!.tools).map(([name, hints]) => [
    name,
    { read: hints.readOnlyHint === true, destructive: hints.destructiveHint === true },
  ]),
);

/** How long a template create is waited for: longer than the longest image build and the template's start after it. */
const TEMPLATE_CREATE_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_SANDBOX_LIST_STATES = "pending,running,paused";
const SENSITIVE_CREATE_FIELDS = ["envdAccessToken", "sshPrivateKey"] as const;
/** The replay keys the Router accepts in Idempotency-Key. */
const IDEMPOTENCY_KEY = /^[a-z0-9-]{1,255}$/;

/** The create answer without credentials, with the names of those left out and the key that replays the create. */
function createResult(data: unknown, idempotencyKey: string): unknown {
  const all = data as Record<string, unknown>;
  const omitted = SENSITIVE_CREATE_FIELDS.filter((field) => all[field]);
  const shown = Object.fromEntries(Object.entries(all).filter(([k]) => !SENSITIVE_CREATE_FIELDS.some((field) => field === k)));
  return { ...shown, idempotencyKey, ...(omitted.length ? { omittedCredentials: omitted } : {}) };
}

const ADMIN_ACCESS = "Access: Authenticated system-admin only (Platform API key ak-... with system-admin role); all other callers receive 403.";

/** The quota fields of the owner policy. A field left out is inherited. */
const quotaSchema = z.strictObject({
  maxSandboxes: z.number().int().min(-1).optional().describe("Sandboxes held at a time; -1 is unlimited"),
  maxGpus: z.number().int().min(-1).optional().describe("GPUs held at a time; -1 is unlimited"),
  maxSandboxSeconds: z.number().int().min(0).optional().describe("Lifetime of one sandbox in seconds; 0 is unlimited"),
  maxPriority: z.number().int().min(0).max(2).optional().describe("Highest Workload priority of a sandbox, 0 to 2"),
  maxCpu: z.string().optional().describe("Most CPU of one pod, as a Kubernetes quantity"),
  maxMemory: z.string().optional().describe("Most memory of one pod, as a Kubernetes quantity"),
  maxEphemeralStorage: z.string().optional().describe("Most ephemeral storage of one pod, as a Kubernetes quantity"),
}).refine((q) => Object.keys(q).length > 0, "set at least one quota field");

const quotaWorkspace = z.string().optional().describe(
  "Workspace whose section holds the quota; omit for the top level. The first quota of a workspace creates its section, "
  + "and usage in a workspace with a section is counted apart from the top-level quota for every user",
);

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

/** Formats a successful or failed tool response as MCP text content. */
function textResult(data: unknown, isError = false): ToolResult {
  const text = typeof data === "string" ? data : JSON.stringify(data, null, 2);
  return {
    content: [{ type: "text", text }],
    ...(isError ? { isError: true } : {}),
  };
}

/** Wraps a SandboxClient call and converts HTTP/runtime errors into structured MCP errors, which also carry context. */
async function runTool(fn: () => Promise<unknown>, context: Record<string, unknown> = {}): Promise<ToolResult> {
  try {
    return textResult(await fn());
  } catch (err) {
    if (err instanceof SandboxHttpError) {
      return textResult({ error: err.message, status: err.status, detail: err.body, ...context }, true);
    }
    return textResult({ error: err instanceof Error ? err.message : String(err), ...context }, true);
  }
}

/** Names allowed in an invocation path: a name with a slash, a query or an escape would reach another route once decoded. */
const INVOCATION_NAME = /^[A-Za-z0-9._-]+$/;

/** Builds the invocation base path for a sandbox data-plane endpoint. Throws when a name is not a plain resource name. */
function invocationPath(namespace: string, codeInterpreter: string, endpoint: string): string {
  if (!INVOCATION_NAME.test(namespace) || !INVOCATION_NAME.test(codeInterpreter)) {
    throw new Error("a namespace and a CodeInterpreter name may hold only letters, digits, '.', '_' and '-'");
  }
  const ns = encodeSegment(namespace);
  const name = encodeSegment(codeInterpreter);
  const ep = endpoint.startsWith("/") ? endpoint : `/${endpoint}`;
  return `/v1/namespaces/${ns}/code-interpreters/${name}/invocations${ep}`;
}

/** Runs a tool call and, for a caller that asked for progress, reports it every intervalMs until the call answers. */
async function withProgress(
  extra: RequestHandlerExtra<ServerRequest, ServerNotification>, intervalMs: number, call: () => Promise<ToolResult>,
): Promise<ToolResult> {
  const progressToken = extra._meta?.progressToken;
  if (progressToken === undefined) return call();
  let progress = 0;
  const timer = setInterval(() => {
    progress += 1;
    void extra.sendNotification({ method: "notifications/progress", params: { progressToken, progress } }).catch(() => {});
  }, intervalMs);
  try {
    return await call();
  } finally {
    clearInterval(timer);
  }
}

/** Registers all Agent Sandbox MCP tools on the provided McpServer instance. */
export function registerSandboxTools(mcp: McpServer, client: SandboxClient, progressIntervalMs: number): void {
  /** Registers one tool when it is listed in PHASE_ONE_TOOLS. */
  function tool<S extends z.ZodRawShape>(
    name: string, description: string, shape: S, handler: (params: z.infer<z.ZodObject<S>>) => Promise<ToolResult>,
  ): void {
    const hints = PHASE_ONE_TOOLS[name];
    if (!hints) return;
    mcp.registerTool(name, {
      description,
      inputSchema: shape as z.ZodRawShape,
      annotations: { readOnlyHint: hints.read, destructiveHint: hints.destructive },
    }, async (params, extra) => withProgress(extra, progressIntervalMs, () => handler(params as z.infer<z.ZodObject<S>>)));
  }

  // =========================================================================
  // Group 1: E2B Sandbox Lifecycle & Network Control
  // =========================================================================

  tool(
    "sandbox_create",
    "Create a new sandbox from a template. Returns at once with state pending; read the sandbox with sandbox_get until it runs or ends. Credentials are left out of the answer and named in omittedCredentials: the user gets them by repeating the same create over the REST API with the returned idempotencyKey as Idempotency-Key and the body this tool sent, including the agent-sandbox.io/async metadata. Access: Platform API key (ak-...) or Sandbox key (e2b_...); a sandbox key is restricted to its bound workspace, allowed mounts, sandbox/GPU quotas, and egress policy.",
    {
      templateID: z.string().describe("Template ID or workspace template name"),
      timeout: z.number().int().positive().optional().describe("Sandbox lifetime in seconds"),
      workspace: z.string().optional().describe("Workspace to run in; required for a system-admin and for callers with several workspaces"),
      image: z.string().optional().describe("Image that replaces the template image, when the template overrides allow it"),
      resources: z.strictObject({
        cpu: z.string().optional(),
        memory: z.string().optional(),
        gpu: z.string().optional(),
        ephemeralStorage: z.string().optional(),
        ephemeralStorageLimit: z.string().optional(),
      }).optional().describe("Resources that replace those of the template, when the template overrides allow them"),
      mounts: z.array(z.strictObject({ path: z.string(), mode: z.enum(["ro", "rw"]).optional() })).max(8).optional()
        .describe("Directories of the workspace to mount; mode defaults to ro"),
      metadata: z.record(z.string(), z.string()).optional().describe("Key-value metadata"),
      envVars: z.record(z.string(), z.string()).optional().describe("Environment variables injected into the sandbox"),
      idempotencyKey: z.string().describe("Required key that makes a repeated create return the first sandbox, so a retry after a lost answer never makes a second one: 1 to 255 characters of a-z, 0-9, or -"),
    },
    async (params) => {
      const { idempotencyKey, workspace, metadata, ...body } = params;
      if (!IDEMPOTENCY_KEY.test(idempotencyKey)) {
        return textResult({ error: "the idempotency key must be 1 to 255 characters of a-z, 0-9, or -" }, true);
      }
      return runTool(async () => createResult(await client.request({
        method: "POST",
        path: "/sandboxes",
        body: {
          ...body,
          metadata: {
            ...metadata,
            ...(workspace ? { "agent-sandbox.io/workspace": workspace } : {}),
            "agent-sandbox.io/async": "true",
          },
        },
        headers: { "Idempotency-Key": idempotencyKey },
      }), idempotencyKey), { idempotencyKey });
    },
  );

  tool(
    "sandbox_list",
    "List sandboxes, pending ones included, as items with a nextToken when there are more. Access: Platform API key (ak-..., lists the caller's sandboxes; allUsers lists every sandbox for system-admin and system-admin-readonly and is ignored for others) or Sandbox key (e2b_..., lists only sandboxes created by that key).",
    {
      allUsers: z.boolean().default(false).describe("List the sandboxes of every user (administrators only)"),
      state: z.string().optional().describe("Comma-separated states (defaults to pending,running,paused)"),
      metadata: z.string().optional().describe("Metadata filter as a query string, e.g. key=value&other=value"),
      limit: z.number().int().positive().optional().describe("Page size"),
      nextToken: z.string().optional().describe("Pagination cursor token"),
    },
    (params) =>
      runTool(() => {
        const filter = new URLSearchParams(params.metadata ?? "");
        if (params.allUsers) filter.set("agent-sandbox.io/scope", "all");
        return client.request({
          method: "GET",
          path: "/ext/v1/sandboxes",
          query: {
            state: params.state ?? DEFAULT_SANDBOX_LIST_STATES,
            metadata: filter.toString(),
            limit: params.limit,
            nextToken: params.nextToken,
          },
          paged: true,
        });
      }),
  );

  tool(
    "sandbox_get",
    "Get a sandbox in any state, with why it is pending or why it ended. Access: Sandbox owner or system-admin (Platform API key ak-...), or the Sandbox key (e2b_...) that created the sandbox.",
    {
      sandboxID: z.string().describe("Sandbox ID"),
    },
    (params) =>
      runTool(() =>
        client.request({
          method: "GET",
          path: `/ext/v1/sandboxes/${encodeSegment(params.sandboxID)}`,
        }),
      ),
  );

  tool(
    "sandbox_connect",
    "Connect to a running sandbox and return its connection details. Access: Sandbox owner or system-admin (Platform API key ak-...), or the Sandbox key (e2b_...) that created the sandbox.",
    {
      sandboxID: z.string().describe("Sandbox ID"),
    },
    (params) =>
      runTool(() =>
        client.request({
          method: "POST",
          path: `/sandboxes/${encodeSegment(params.sandboxID)}/connect`,
          body: {},
        }),
      ),
  );

  tool(
    "sandbox_set_timeout",
    "Set the timeout of a running sandbox, counted from now and held to the max lifetime of the account. Access: Sandbox owner or system-admin (Platform API key ak-...), or the Sandbox key (e2b_...) that created the sandbox.",
    {
      sandboxID: z.string().describe("Sandbox ID"),
      timeout: z.number().int().positive().describe("New timeout in seconds"),
    },
    (params) =>
      runTool(() =>
        client.request({
          method: "POST",
          path: `/sandboxes/${encodeSegment(params.sandboxID)}/timeout`,
          body: { timeout: params.timeout },
        }),
      ),
  );

  tool(
    "sandbox_kill",
    "Terminate and delete a sandbox. Access: Sandbox owner or system-admin (Platform API key ak-...), or the Sandbox key (e2b_...) that created the sandbox.",
    {
      sandboxID: z.string().describe("Sandbox ID"),
    },
    (params) =>
      runTool(() =>
        client.request({
          method: "DELETE",
          path: `/sandboxes/${encodeSegment(params.sandboxID)}`,
        }),
      ),
  );

  tool(
    "sandbox_logs",
    "Fetch logs for a sandbox. Access: Sandbox owner or system-admin (Platform API key ak-...), or the Sandbox key (e2b_...) that created the sandbox.",
    {
      sandboxID: z.string().describe("Sandbox ID"),
      start: z.number().int().optional().describe("Start timestamp in milliseconds"),
      limit: z.number().int().positive().optional().describe("Maximum number of log entries"),
    },
    (params) =>
      runTool(() =>
        client.request({
          method: "GET",
          path: `/sandboxes/${encodeSegment(params.sandboxID)}/logs`,
          query: { start: params.start, limit: params.limit },
        }),
      ),
  );

  tool(
    "sandbox_metrics",
    "Fetch resource metrics for a single sandbox. Access: Sandbox owner or system-admin (Platform API key ak-...), or the Sandbox key (e2b_...) that created the sandbox.",
    {
      sandboxID: z.string().describe("Sandbox ID"),
      start: z.number().int().optional().describe("Start Unix timestamp"),
      end: z.number().int().optional().describe("End Unix timestamp"),
    },
    (params) =>
      runTool(() =>
        client.request({
          method: "GET",
          path: `/sandboxes/${encodeSegment(params.sandboxID)}/metrics`,
          query: { start: params.start, end: params.end },
        }),
      ),
  );

  tool(
    "sandbox_batch_metrics",
    "Fetch resource metrics for multiple sandboxes in a single call. Access: Platform API key (ak-...) or Sandbox key (e2b_...), scoped to sandboxes visible to the caller.",
    {
      sandbox_ids: z.string().describe("Comma-separated sandbox IDs"),
    },
    (params) =>
      runTool(() =>
        client.request({
          method: "GET",
          path: "/sandboxes/metrics",
          query: { sandbox_ids: params.sandbox_ids },
        }),
      ),
  );

  tool(
    "sandbox_get_network",
    "Get the current egress network policy of a sandbox. Access: Sandbox owner or system-admin (Platform API key ak-...), or the Sandbox key (e2b_...) that created the sandbox.",
    {
      sandboxID: z.string().describe("Sandbox ID"),
    },
    (params) =>
      runTool(() =>
        client.request({
          method: "GET",
          path: `/ext/v1/sandboxes/${encodeSegment(params.sandboxID)}/network`,
        }),
      ),
  );

  tool(
    "sandbox_set_network",
    "Update the egress network policy of a sandbox (requires template egressControl=true). Access: Sandbox owner or system-admin (Platform API key ak-...), or the Sandbox key (e2b_...) that created the sandbox; a sandbox key restricted to llm-only cannot switch to default.",
    {
      sandboxID: z.string().describe("Sandbox ID"),
      policy: z.enum(["default", "llm-only"]).describe("Target egress policy"),
    },
    (params) =>
      runTool(() =>
        client.request({
          method: "PUT",
          path: `/ext/v1/sandboxes/${encodeSegment(params.sandboxID)}/network`,
          body: { policy: params.policy },
        }),
      ),
  );

  // =========================================================================
  // Group 2: Sandbox Key Management (/ext/v1/keys)
  // =========================================================================

  tool(
    "sandbox_key_create",
    "Issue a short-lived sandbox key scoped to one workspace, mount allow-list, quota, egress policy, and optional allowed template list (1 to 16 template IDs; creating from any other template returns 403 template_not_allowed). Access: Platform API key (ak-...) only, and the caller must belong to the target workspace. Sandbox keys and grant keys are rejected with 403.",
    {
      workspace: z.string().describe("Target workspace ID"),
      name: z.string().optional().describe("Optional key label (1-63 chars: letters, digits, '.', '_', '-')"),
      ttlSeconds: z.number().int().min(1).max(2592000).optional().describe("Lifetime in seconds (1 to 2592000)"),
      maxSandboxes: z.number().int().min(0).optional().describe("Maximum concurrent sandboxes held by this key"),
      maxGpus: z.number().int().min(0).optional().describe("Maximum concurrent GPUs held by this key"),
      egressPolicy: z.enum(["llm-only"]).optional().describe("Optional egress restriction enforced on all sandboxes of this key"),
      templates: z
        .array(z.string().min(1))
        .min(1)
        .max(16)
        .optional()
        .describe("Optional list of 1 to 16 allowed template IDs; creating a sandbox with this key from any other template is rejected with 403 template_not_allowed"),
      mounts: z
        .array(
          z.object({
            path: z.string().describe("Allowed host/shared directory path"),
            mode: z.enum(["ro", "rw"]).optional().describe("Mount mode: ro (default) or rw"),
          }),
        )
        .optional()
        .describe("Allowed mount directories and modes"),
    },
    (params) =>
      runTool(() =>
        client.request({
          method: "POST",
          path: "/ext/v1/keys",
          body: params,
        }),
      ),
  );

  tool(
    "sandbox_key_list",
    "List sandbox keys issued by the calling account. Access: Platform API key (ak-...) only. Sandbox keys and grant keys are rejected with 403.",
    {},
    () =>
      runTool(() =>
        client.request({
          method: "GET",
          path: "/ext/v1/keys",
        }),
      ),
  );

  tool(
    "sandbox_key_revoke",
    "Revoke a sandbox key and terminate all sandboxes created with it. Access: Platform API key (ak-...) of the key owner only.",
    {
      keyID: z.string().describe("Sandbox key ID"),
    },
    (params) =>
      runTool(() =>
        client.request({
          method: "DELETE",
          path: `/ext/v1/keys/${encodeSegment(params.keyID)}`,
        }),
      ),
  );

  tool(
    "sandbox_key_list_sandboxes",
    "List sandboxes created by a specific sandbox key. Access: Platform API key (ak-...) of the key owner only.",
    {
      keyID: z.string().describe("Sandbox key ID"),
      state: z.string().optional().describe("Comma-separated states"),
      metadata: z.string().optional().describe("Metadata filter"),
      limit: z.number().int().positive().optional().describe("Page size"),
      nextToken: z.string().optional().describe("Pagination cursor token"),
    },
    (params) =>
      runTool(() =>
        client.request({
          method: "GET",
          path: `/ext/v1/keys/${encodeSegment(params.keyID)}/sandboxes`,
          query: {
            state: params.state ?? DEFAULT_SANDBOX_LIST_STATES,
            metadata: params.metadata,
            limit: params.limit,
            nextToken: params.nextToken,
          },
          paged: true,
        }),
      ),
  );

  tool(
    "sandbox_key_kill_sandbox",
    "Terminate one sandbox created by a specific sandbox key. Access: Platform API key (ak-...) of the key owner only.",
    {
      keyID: z.string().describe("Sandbox key ID"),
      sandboxID: z.string().describe("Sandbox ID"),
    },
    (params) =>
      runTool(() =>
        client.request({
          method: "DELETE",
          path: `/ext/v1/keys/${encodeSegment(params.keyID)}/sandboxes/${encodeSegment(params.sandboxID)}`,
        }),
      ),
  );

  // =========================================================================
  // Group 3: Template Management (/ext/v1/templates)
  // =========================================================================

  tool(
    "template_create",
    "Create a sandbox template. Access: Platform API key (ak-...). Regular users can only create private templates in a workspace they belong to and cannot set public, dockerfile, warmPoolSize>0, or restricted spec fields; system-admin has full access including public templates, custom namespaces, and dockerfile builds.",
    {
      name: z.string().describe("Template name (workspace template names cannot start with 'e2b-')"),
      workspace: z.string().optional().describe("Target workspace ID (required for non-admin callers with multiple workspaces)"),
      namespace: z.string().optional().describe("Target Kubernetes namespace (system-admin only when auth is enabled)"),
      public: z.boolean().optional().describe("Make template public (system-admin only)"),
      dockerfile: z.string().optional().describe("Optional Dockerfile content to build image (system-admin only)"),
      spec: z.record(z.string(), z.unknown()).describe("Template spec object (must include template.fromImage)"),
    },
    (params) =>
      runTool(() =>
        client.request({
          method: "POST",
          path: "/ext/v1/templates",
          body: params,
          timeoutMs: TEMPLATE_CREATE_TIMEOUT_MS,
        }),
      ),
  );

  tool(
    "template_list",
    "List sandbox templates with optional filters, pagination, and sorting. Access: Platform API key (ak-...). Regular users see their own private templates and all public templates; system-admin and system-admin-readonly see all templates.",
    {
      namespace: z.string().optional().describe("Exact namespace filter"),
      workspace: z.string().optional().describe("Exact workspace filter"),
      name: z.string().optional().describe("Substring match on template name"),
      userId: z.string().optional().describe("Exact creator user ID"),
      userName: z.string().optional().describe("Substring match on creator name"),
      public: z.boolean().optional().describe("Filter by visibility (true=public, false=private)"),
      limit: z.number().int().positive().optional().describe("Page size (default 100)"),
      offset: z.number().int().min(0).optional().describe("Page offset (default 0)"),
      sortBy: z.enum(["createdAt", "name"]).optional().describe("Sort field"),
      order: z.enum(["asc", "desc"]).optional().describe("Sort order"),
    },
    (params) =>
      runTool(() =>
        client.request({
          method: "GET",
          path: "/ext/v1/templates",
          query: params,
        }),
      ),
  );

  tool(
    "template_get",
    "Get a single sandbox template by namespace and name. Access: Platform API key (ak-...). Callers can read their own templates and public templates; reading another user's private template requires system-admin or system-admin-readonly.",
    {
      namespace: z.string().describe("Template namespace"),
      name: z.string().describe("Template name"),
    },
    (params) =>
      runTool(() =>
        client.request({
          method: "GET",
          path: `/ext/v1/templates/${encodeSegment(params.namespace)}/${encodeSegment(params.name)}`,
        }),
      ),
  );

  tool(
    "template_update",
    "Replace the spec of an existing sandbox template. Access: Platform API key (ak-...). Regular users can only update their own private templates while they belong to that workspace; updating public templates, toggling public, or updating another user's template requires system-admin.",
    {
      namespace: z.string().describe("Template namespace"),
      name: z.string().describe("Template name"),
      public: z.boolean().optional().describe("Update public visibility (system-admin only)"),
      spec: z.record(z.string(), z.unknown()).describe("Full replacement template spec"),
    },
    (params) =>
      runTool(() => {
        const body: Record<string, unknown> = { spec: params.spec };
        if (params.public !== undefined) body.public = params.public;
        return client.request({
          method: "PUT",
          path: `/ext/v1/templates/${encodeSegment(params.namespace)}/${encodeSegment(params.name)}`,
          body,
        });
      }),
  );

  tool(
    "template_delete",
    "Delete a sandbox template and cascade-delete its WarmPool. Access: Platform API key (ak-...). Creators can delete their own private templates; deleting public templates or another user's template requires system-admin.",
    {
      namespace: z.string().describe("Template namespace"),
      name: z.string().describe("Template name"),
    },
    (params) =>
      runTool(() =>
        client.request({
          method: "DELETE",
          path: `/ext/v1/templates/${encodeSegment(params.namespace)}/${encodeSegment(params.name)}`,
        }),
      ),
  );

  // =========================================================================
  // Group 4: Sandbox Data Plane (Execute, Files, Sessions, Terminal, GPU, Jobs)
  // =========================================================================

  tool(
    "sandbox_exec",
    "Execute a command synchronously inside a running sandbox and return stdout, stderr, and exit_code. Access: Sandbox owner or system-admin (Platform API key ak-...); a sandbox created by a sandbox key is served only to a system-admin.",
    {
      sandboxID: z.string().describe("Sandbox session ID (sent as x-session-id)"),
      namespace: z.string().default("default").describe("Sandbox namespace"),
      codeInterpreter: z.string().default("default").describe("CodeInterpreter resource name"),
      command: z.array(z.string()).min(1).describe("Command and arguments array, e.g. ['python3', '-c', 'print(1+1)']"),
      timeout: z.string().optional().describe("Execution timeout duration string (default '60s')"),
      working_dir: z.string().optional().describe("Working directory relative to /home/sandbox"),
      env: z.record(z.string(), z.string()).optional().describe("Environment variables merged into the command"),
      untracked: z.boolean().optional().describe("Omit this execution from GET /api/jobs user-process accounting"),
    },
    (params) =>
      runTool(() =>
        client.request({
          method: "POST",
          path: invocationPath(params.namespace, params.codeInterpreter, "/api/execute"),
          headers: { "x-session-id": params.sandboxID },
          body: {
            command: params.command,
            ...(params.timeout !== undefined ? { timeout: params.timeout } : {}),
            ...(params.working_dir !== undefined ? { working_dir: params.working_dir } : {}),
            ...(params.env !== undefined ? { env: params.env } : {}),
            ...(params.untracked !== undefined ? { untracked: params.untracked } : {}),
          },
        }),
      ),
  );

  tool(
    "sandbox_file_upload",
    "Upload a file into a sandbox workspace using base64-encoded JSON (max 32 MB request body). Access: Sandbox owner or system-admin (Platform API key ak-...); a sandbox created by a sandbox key is served only to a system-admin.",
    {
      sandboxID: z.string().describe("Sandbox session ID (sent as x-session-id)"),
      namespace: z.string().default("default").describe("Sandbox namespace"),
      codeInterpreter: z.string().default("default").describe("CodeInterpreter resource name"),
      path: z.string().describe("Destination file path relative to /home/sandbox"),
      content: z.string().describe("Base64-encoded file content"),
      mode: z.string().optional().describe("Optional Unix file mode (e.g. '0644')"),
    },
    (params) =>
      runTool(() =>
        client.request({
          method: "POST",
          path: invocationPath(params.namespace, params.codeInterpreter, "/api/files"),
          headers: { "x-session-id": params.sandboxID },
          body: {
            path: params.path,
            content: params.content,
            ...(params.mode !== undefined ? { mode: params.mode } : {}),
          },
        }),
      ),
  );

  tool(
    "sandbox_file_download",
    "Download a file from a sandbox workspace (returns base64-encoded bytes). Access: Sandbox owner or system-admin (Platform API key ak-...); a sandbox created by a sandbox key is served only to a system-admin.",
    {
      sandboxID: z.string().describe("Sandbox session ID (sent as x-session-id)"),
      namespace: z.string().default("default").describe("Sandbox namespace"),
      codeInterpreter: z.string().default("default").describe("CodeInterpreter resource name"),
      path: z.string().describe("File path relative to /home/sandbox"),
    },
    (params) =>
      runTool(() =>
        client.request({
          method: "GET",
          path: invocationPath(params.namespace, params.codeInterpreter, `/api/files/${encodeRelativePath(params.path)}`),
          headers: { "x-session-id": params.sandboxID },
          binary: true,
        }),
      ),
  );

  tool(
    "sandbox_file_list",
    "List files and directories inside a sandbox workspace directory. Access: Sandbox owner or system-admin (Platform API key ak-...); a sandbox created by a sandbox key is served only to a system-admin.",
    {
      sandboxID: z.string().describe("Sandbox session ID (sent as x-session-id)"),
      namespace: z.string().default("default").describe("Sandbox namespace"),
      codeInterpreter: z.string().default("default").describe("CodeInterpreter resource name"),
      path: z.string().default("").describe("Directory path relative to /home/sandbox"),
    },
    (params) =>
      runTool(() =>
        client.request({
          method: "GET",
          path: invocationPath(params.namespace, params.codeInterpreter, "/api/files"),
          headers: { "x-session-id": params.sandboxID },
          query: { path: params.path },
        }),
      ),
  );

  tool(
    "sandbox_file_delete",
    "Delete a file or directory (recursively) inside a sandbox workspace. Access: Sandbox owner or system-admin (Platform API key ak-...); a sandbox created by a sandbox key is served only to a system-admin.",
    {
      sandboxID: z.string().describe("Sandbox session ID (sent as x-session-id)"),
      namespace: z.string().default("default").describe("Sandbox namespace"),
      codeInterpreter: z.string().default("default").describe("CodeInterpreter resource name"),
      path: z.string().describe("File or directory path relative to /home/sandbox"),
    },
    (params) =>
      runTool(() =>
        client.request({
          method: "DELETE",
          path: invocationPath(params.namespace, params.codeInterpreter, `/api/files/${encodeRelativePath(params.path)}`),
          headers: { "x-session-id": params.sandboxID },
        }),
      ),
  );

  tool(
    "sandbox_session_create",
    "Create a persistent tmux shell session inside a sandbox. Access: Sandbox owner or system-admin (Platform API key ak-...); a sandbox created by a sandbox key is served only to a system-admin.",
    {
      sandboxID: z.string().describe("Sandbox session ID (sent as x-session-id)"),
      namespace: z.string().default("default").describe("Sandbox namespace"),
      codeInterpreter: z.string().default("default").describe("CodeInterpreter resource name"),
    },
    (params) =>
      runTool(() =>
        client.request({
          method: "POST",
          path: invocationPath(params.namespace, params.codeInterpreter, "/api/session/create"),
          headers: { "x-session-id": params.sandboxID },
          body: {},
        }),
      ),
  );

  tool(
    "sandbox_session_exec",
    "Execute a shell command string inside an existing persistent tmux session. Access: Sandbox owner or system-admin (Platform API key ak-...); a sandbox created by a sandbox key is served only to a system-admin.",
    {
      sandboxID: z.string().describe("Sandbox session ID (sent as x-session-id)"),
      terminalID: z.string().describe("Persistent session terminal_id"),
      namespace: z.string().default("default").describe("Sandbox namespace"),
      codeInterpreter: z.string().default("default").describe("CodeInterpreter resource name"),
      command: z.string().describe("Shell command string to execute"),
      timeout: z.string().optional().describe("Wait timeout duration string"),
      working_dir: z.string().optional().describe("Working directory relative to /home/sandbox"),
    },
    (params) =>
      runTool(() =>
        client.request({
          method: "POST",
          path: invocationPath(params.namespace, params.codeInterpreter, `/api/session/${encodeSegment(params.terminalID)}/exec`),
          headers: { "x-session-id": params.sandboxID },
          body: {
            command: params.command,
            ...(params.timeout !== undefined ? { timeout: params.timeout } : {}),
            ...(params.working_dir !== undefined ? { working_dir: params.working_dir } : {}),
          },
        }),
      ),
  );

  tool(
    "sandbox_session_output",
    "Poll buffered output from a persistent tmux session. Access: Sandbox owner or system-admin (Platform API key ak-...); a sandbox created by a sandbox key is served only to a system-admin.",
    {
      sandboxID: z.string().describe("Sandbox session ID (sent as x-session-id)"),
      terminalID: z.string().describe("Persistent session terminal_id"),
      namespace: z.string().default("default").describe("Sandbox namespace"),
      codeInterpreter: z.string().default("default").describe("CodeInterpreter resource name"),
    },
    (params) =>
      runTool(() =>
        client.request({
          method: "GET",
          path: invocationPath(params.namespace, params.codeInterpreter, `/api/session/${encodeSegment(params.terminalID)}/output`),
          headers: { "x-session-id": params.sandboxID },
        }),
      ),
  );

  tool(
    "sandbox_session_destroy",
    "Destroy a persistent tmux session inside a sandbox. Access: Sandbox owner or system-admin (Platform API key ak-...); a sandbox created by a sandbox key is served only to a system-admin.",
    {
      sandboxID: z.string().describe("Sandbox session ID (sent as x-session-id)"),
      terminalID: z.string().describe("Persistent session terminal_id"),
      namespace: z.string().default("default").describe("Sandbox namespace"),
      codeInterpreter: z.string().default("default").describe("CodeInterpreter resource name"),
    },
    (params) =>
      runTool(() =>
        client.request({
          method: "DELETE",
          path: invocationPath(params.namespace, params.codeInterpreter, `/api/session/${encodeSegment(params.terminalID)}`),
          headers: { "x-session-id": params.sandboxID },
        }),
      ),
  );

  tool(
    "sandbox_terminal_send_keys",
    "Send a key sequence (e.g. ['print(1)', 'Enter'] or ['C-c']) to an interactive terminal session. Access: Sandbox owner or system-admin (Platform API key ak-...); a sandbox created by a sandbox key is served only to a system-admin.",
    {
      sandboxID: z.string().describe("Sandbox session ID (sent as x-session-id)"),
      terminalID: z.string().describe("Persistent session terminal_id"),
      namespace: z.string().default("default").describe("Sandbox namespace"),
      codeInterpreter: z.string().default("default").describe("CodeInterpreter resource name"),
      keys: z.array(z.string()).min(1).describe("Key sequence to send"),
    },
    (params) =>
      runTool(() =>
        client.request({
          method: "POST",
          path: invocationPath(params.namespace, params.codeInterpreter, `/api/terminal/${encodeSegment(params.terminalID)}/send_keys`),
          headers: { "x-session-id": params.sandboxID },
          body: { keys: params.keys },
        }),
      ),
  );

  tool(
    "sandbox_terminal_screen",
    "Capture the current screen content and cursor position of an interactive terminal session. Access: Sandbox owner or system-admin (Platform API key ak-...); a sandbox created by a sandbox key is served only to a system-admin.",
    {
      sandboxID: z.string().describe("Sandbox session ID (sent as x-session-id)"),
      terminalID: z.string().describe("Persistent session terminal_id"),
      namespace: z.string().default("default").describe("Sandbox namespace"),
      codeInterpreter: z.string().default("default").describe("CodeInterpreter resource name"),
    },
    (params) =>
      runTool(() =>
        client.request({
          method: "GET",
          path: invocationPath(params.namespace, params.codeInterpreter, `/api/terminal/${encodeSegment(params.terminalID)}/screen`),
          headers: { "x-session-id": params.sandboxID },
        }),
      ),
  );

  tool(
    "sandbox_gpu_status",
    "Query AMD GPU availability, memory, utilization, temperature, and ROCm version inside a sandbox. Access: Sandbox owner or system-admin (Platform API key ak-...); a sandbox created by a sandbox key is served only to a system-admin.",
    {
      sandboxID: z.string().describe("Sandbox session ID (sent as x-session-id)"),
      namespace: z.string().default("default").describe("Sandbox namespace"),
      codeInterpreter: z.string().default("default").describe("CodeInterpreter resource name"),
    },
    (params) =>
      runTool(() =>
        client.request({
          method: "GET",
          path: invocationPath(params.namespace, params.codeInterpreter, "/api/gpu/status"),
          headers: { "x-session-id": params.sandboxID },
        }),
      ),
  );

  tool(
    "sandbox_jobs_status",
    "Query tracked user processes running inside a sandbox to determine whether it is busy or idle. Access: Sandbox owner or system-admin (Platform API key ak-...); a sandbox created by a sandbox key is served only to a system-admin.",
    {
      sandboxID: z.string().describe("Sandbox session ID (sent as x-session-id)"),
      namespace: z.string().default("default").describe("Sandbox namespace"),
      codeInterpreter: z.string().default("default").describe("CodeInterpreter resource name"),
    },
    (params) =>
      runTool(() =>
        client.request({
          method: "GET",
          path: invocationPath(params.namespace, params.codeInterpreter, "/api/jobs"),
          headers: { "x-session-id": params.sandboxID },
        }),
      ),
  );

  tool(
    "sandbox_health",
    "Check the health of a running sandbox Pod via envd. Access: Sandbox owner or system-admin (Platform API key ak-...); a sandbox created by a sandbox key is served only to a system-admin.",
    {
      sandboxID: z.string().describe("Sandbox session ID (sent as x-session-id)"),
      namespace: z.string().default("default").describe("Sandbox namespace"),
      codeInterpreter: z.string().default("default").describe("CodeInterpreter resource name"),
    },
    (params) =>
      runTool(() =>
        client.request({
          method: "GET",
          path: invocationPath(params.namespace, params.codeInterpreter, "/health"),
          headers: { "x-session-id": params.sandboxID },
        }),
      ),
  );

  // =========================================================================
  // Group 5: In-Cluster Session Policy/Logs & System-Admin Owner Policy APIs
  // =========================================================================

  tool(
    "session_get_policy",
    "Get the egress runtime policy of a sandbox session. Access: Sandbox owner or system-admin (Platform API key ak-...); for sandboxes created by a sandbox key, only system-admin can query this endpoint.",
    {
      sessionID: z.string().describe("Sandbox session ID (e.g. sandboxID or namespace/name)"),
    },
    (params) =>
      runTool(() =>
        client.request({
          method: "GET",
          path: `/v1/sandbox/sessions/${encodeSegment(params.sessionID)}/policy`,
        }),
      ),
  );

  tool(
    "session_update_policy",
    "Switch the egress runtime policy ('default' or 'llm-only') of a sandbox session. Access: Sandbox owner or system-admin (Platform API key ak-...); for sandboxes created by a sandbox key, only system-admin can update this endpoint.",
    {
      sessionID: z.string().describe("Sandbox session ID"),
      runtimePolicy: z.enum(["default", "llm-only"]).describe("Target runtime egress policy"),
    },
    (params) =>
      runTool(() =>
        client.request({
          method: "PATCH",
          path: `/v1/sandbox/sessions/${encodeSegment(params.sessionID)}/policy`,
          body: { runtimePolicy: params.runtimePolicy },
        }),
      ),
  );

  tool(
    "session_get_logs",
    "Get logs of a sandbox session via the management API. Access: Sandbox owner or system-admin (Platform API key ak-...).",
    {
      sessionID: z.string().describe("Sandbox session ID"),
    },
    (params) =>
      runTool(() =>
        client.request({
          method: "GET",
          path: `/v1/sandbox/sessions/${encodeSegment(params.sessionID)}/logs`,
        }),
      ),
  );

  tool(
    "admin_owner_policy_list",
    "List all stored owner policy templates. Access: Authenticated system-admin only (Platform API key ak-... with system-admin role); all other callers receive 403.",
    {},
    () =>
      runTool(() =>
        client.request({
          method: "GET",
          path: "/v1/admin/owner-policy/templates",
        }),
      ),
  );

  tool(
    "admin_owner_policy_get",
    "Get a single owner policy template by name. Access: Authenticated system-admin only (Platform API key ak-... with system-admin role); all other callers receive 403.",
    {
      name: z.string().describe("Owner policy template name"),
    },
    (params) =>
      runTool(() =>
        client.request({
          method: "GET",
          path: `/v1/admin/owner-policy/templates/${encodeSegment(params.name)}`,
        }),
      ),
  );

  tool(
    "admin_owner_policy_put",
    "Create or replace an owner policy template and apply the stored policy. Access: Authenticated system-admin only (Platform API key ak-... with system-admin role); all other callers receive 403.",
    {
      name: z.string().describe("Owner policy template name"),
      template: z.strictObject({
        perGpuCount: z.array(z.number().int()).optional().describe("GPU counts the template is registered for"),
        spec: z.record(z.string(), z.unknown()).describe("Template spec"),
      }).describe("Owner policy template"),
    },
    (params) =>
      runTool(() =>
        client.request({
          method: "PUT",
          path: `/v1/admin/owner-policy/templates/${encodeSegment(params.name)}`,
          body: { ...params.template, name: params.name },
        }),
      ),
  );

  tool(
    "admin_owner_policy_delete",
    "Delete an owner policy template by name. Access: Authenticated system-admin only (Platform API key ak-... with system-admin role); all other callers receive 403.",
    {
      name: z.string().describe("Owner policy template name"),
    },
    (params) =>
      runTool(() =>
        client.request({
          method: "DELETE",
          path: `/v1/admin/owner-policy/templates/${encodeSegment(params.name)}`,
        }),
      ),
  );

  tool(
    "admin_user_quota_get",
    `Get the sandbox quota set for one user (null when none is set) and the effective quota, as a user and as a system-admin. ${ADMIN_ACCESS}`,
    {
      userID: z.string().min(1).describe("Platform user ID, not a name or an email"),
      workspace: quotaWorkspace,
    },
    (params) =>
      runTool(() =>
        client.request({
          method: "GET",
          path: `/v1/admin/owner-policy/owners/${encodeSegment(params.userID)}`,
          query: { workspace: params.workspace },
        }),
      ),
  );

  tool(
    "admin_user_quota_put",
    `Replace the sandbox quota set for one user. It applies to later creates and extensions; running sandboxes are kept. ${ADMIN_ACCESS}`,
    {
      userID: z.string().min(1).describe("Platform user ID, not a name or an email"),
      workspace: quotaWorkspace,
      quota: quotaSchema.describe("The whole entry; a field left out is inherited"),
    },
    (params) =>
      runTool(() =>
        client.request({
          method: "PUT",
          path: `/v1/admin/owner-policy/owners/${encodeSegment(params.userID)}`,
          query: { workspace: params.workspace },
          body: params.quota,
        }),
      ),
  );

  tool(
    "admin_user_quota_delete",
    `Delete the sandbox quota set for one user, who returns to the inherited quota. ${ADMIN_ACCESS}`,
    {
      userID: z.string().min(1).describe("Platform user ID, not a name or an email"),
      workspace: quotaWorkspace,
    },
    (params) =>
      runTool(() =>
        client.request({
          method: "DELETE",
          path: `/v1/admin/owner-policy/owners/${encodeSegment(params.userID)}`,
          query: { workspace: params.workspace },
        }),
      ),
  );

  tool(
    "admin_default_quota_get",
    `Get the default sandbox quota of users and what it resolves to. ${ADMIN_ACCESS}`,
    {
      workspace: quotaWorkspace,
    },
    (params) =>
      runTool(() =>
        client.request({
          method: "GET",
          path: "/v1/admin/owner-policy/default",
          query: { workspace: params.workspace },
        }),
      ),
  );

  tool(
    "admin_default_quota_put",
    `Replace the default sandbox quota of every user without a quota of their own. A field left out takes the inherited value. ${ADMIN_ACCESS}`,
    {
      workspace: quotaWorkspace,
      quota: quotaSchema.describe("The whole entry; a field left out is inherited"),
    },
    (params) =>
      runTool(() =>
        client.request({
          method: "PUT",
          path: "/v1/admin/owner-policy/default",
          query: { workspace: params.workspace },
          body: params.quota,
        }),
      ),
  );
}
