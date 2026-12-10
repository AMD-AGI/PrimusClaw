// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Read-only admin view of the Agent Sandbox control plane, for the console.
 *
 *   GET /v1/admin/sandbox/templates   templates of every user (Router /ext/v1/templates)
 *   GET /v1/admin/sandbox/sessions    sandboxes of every user (Router /ext/v1/sandboxes,
 *                                     metadata agent-sandbox.io/scope=all)
 *
 * The sessions list answers `{ ok, data: { totalCount, items } }`. It reads every
 * page of the extension list, maps each sandbox to a session row (sessionId and
 * sandboxName are the sandbox ID, namespace is the workspace, userId and userName
 * are the owner user ID), and filters, sorts and pages the rows here. It always
 * sends the admin caller's SaFE key, which the E2B routes require.
 *
 * The Router lists everything for a caller it does not know when it runs without
 * --enable-auth, so its management API must not be reachable from a browser. These routes are the
 * browser's way in. The global preHandler authenticates the caller, the handler
 * requires an admin role, and the request that reaches the Router is built here
 * from a fixed set of query fields, with none of the caller's headers or cookies.
 *
 * A Router that does run with --enable-auth (SANDBOX_ROUTER_AUTH_ENABLED) answers
 * 401 to a request without credentials. Then the one header sent is
 * `Authorization: Bearer <the admin caller's SaFE key>`, built here from the
 * authenticated user and never copied from the request, so the Router resolves
 * the same admin role this handler checked. An admin with no such key is refused
 * with a clear error instead of being sent to a Router that would answer 401.
 */

import type { FastifyInstance, FastifyReply } from "fastify";
import { authErrorPayload, getUser } from "../auth/middleware.js";
import { isAdmin, type UserInfo } from "../auth/models.js";
import { SANDBOX_ADMIN_URL, SANDBOX_ROUTER_AUTH_ENABLED } from "../config.js";

/** Read per request, so a test can flip it; the environment sets it at boot. */
export const sandboxAdminSettings = { routerAuth: SANDBOX_ROUTER_AUTH_ENABLED };

const UPSTREAM_TIMEOUT_MS = 10_000;
const MAX_LIMIT = 1000;
const MAX_FILTER_LENGTH = 200;
const DEFAULT_SESSION_LIMIT = 100;
const SANDBOX_LIST_PATH = "/ext/v1/sandboxes";
const SANDBOX_LIST_STATES = "pending,running,paused";
const MAX_SANDBOX_PAGES = 10;
const SCOPE_METADATA = "agent-sandbox.io/scope";
const OWNER_METADATA = "agent-sandbox.io/owner-user-id";
const WORKSPACE_METADATA = "agent-sandbox.io/workspace";
const SESSION_FILTERS = ["namespace", "userId", "userName", "status", "sessionId", "sandboxName"] as const;

/** The filters each Router list endpoint takes, besides paging and sorting. */
const FILTERS = {
  "/ext/v1/templates": ["namespace", "userId", "userName", "name", "public"],
} as const;

type UpstreamPath = keyof typeof FILTERS;

/** The query string the Router is sent, or the reason the caller's is refused. */
export function buildUpstreamQuery(
  path: UpstreamPath,
  query: Record<string, unknown>,
): URLSearchParams | { error: string } {
  const out = new URLSearchParams();
  for (const key of FILTERS[path]) {
    const v = query[key];
    if (v === undefined || v === "") continue;
    if (typeof v !== "string" || v.length > MAX_FILTER_LENGTH) return { error: `${key} is not valid` };
    out.set(key, v);
  }
  for (const key of ["offset", "limit"] as const) {
    const v = query[key];
    if (v === undefined || v === "") continue;
    const n = typeof v === "string" && /^\d{1,9}$/.test(v) ? Number(v) : NaN;
    if (!Number.isInteger(n) || n < (key === "limit" ? 1 : 0) || n > (key === "limit" ? MAX_LIMIT : 1e9)) {
      return { error: `${key} is not valid` };
    }
    out.set(key, String(n));
  }
  const sortBy = query.sortBy;
  if (sortBy !== undefined && sortBy !== "") {
    if (typeof sortBy !== "string" || !/^[A-Za-z]{1,32}$/.test(sortBy)) return { error: "sortBy is not valid" };
    out.set("sortBy", sortBy);
  }
  const order = query.order;
  if (order !== undefined && order !== "") {
    if (order !== "asc" && order !== "desc") return { error: "order is not valid" };
    out.set("order", order);
  }
  return out;
}

/** The console session list query: filters, paging and sorting. */
export interface SessionQuery {
  filters: Partial<Record<(typeof SESSION_FILTERS)[number], string>>;
  offset: number;
  limit: number;
  sortBy: "createdAt" | "expiresAt";
  order: "asc" | "desc";
}

/** The console session list query, or the reason the caller's is refused. */
export function parseSessionQuery(query: Record<string, unknown>): SessionQuery | { error: string } {
  const filters: SessionQuery["filters"] = {};
  for (const key of SESSION_FILTERS) {
    const v = query[key];
    if (v === undefined || v === "") continue;
    if (typeof v !== "string" || v.length > MAX_FILTER_LENGTH) return { error: `${key} is not valid` };
    filters[key] = v;
  }
  const paging = { offset: 0, limit: DEFAULT_SESSION_LIMIT };
  for (const key of ["offset", "limit"] as const) {
    const v = query[key];
    if (v === undefined || v === "") continue;
    const n = typeof v === "string" && /^\d{1,9}$/.test(v) ? Number(v) : NaN;
    if (!Number.isInteger(n) || n < (key === "limit" ? 1 : 0) || n > (key === "limit" ? MAX_LIMIT : 1e9)) {
      return { error: `${key} is not valid` };
    }
    paging[key] = n;
  }
  const sortBy = query.sortBy;
  if (sortBy !== undefined && sortBy !== "" && (typeof sortBy !== "string" || !/^[A-Za-z]{1,32}$/.test(sortBy))) {
    return { error: "sortBy is not valid" };
  }
  const order = query.order;
  if (order !== undefined && order !== "" && order !== "asc" && order !== "desc") return { error: "order is not valid" };
  return {
    filters,
    ...paging,
    sortBy: sortBy === "expiresAt" ? "expiresAt" : "createdAt",
    order: order === "asc" ? "asc" : "desc",
  };
}

/** One row of the console session list. */
export interface SessionItem {
  sessionId: string;
  sandboxName: string;
  namespace: string;
  status: string;
  templateID: string;
  createdAt: string;
  expiresAt: string;
  userId: string;
  userName: string;
}

/** Map one extension list sandbox to a console session row; only these fields are kept. */
export function toSessionItem(sandbox: unknown): SessionItem {
  const sb = (sandbox && typeof sandbox === "object" ? sandbox : {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const md = (sb.metadata && typeof sb.metadata === "object" ? sb.metadata : {}) as Record<string, unknown>;
  const id = str(sb.sandboxID);
  const owner = str(md[OWNER_METADATA]);
  return {
    sessionId: id,
    sandboxName: id,
    namespace: str(md[WORKSPACE_METADATA]),
    status: str(sb.state),
    templateID: str(sb.templateID),
    createdAt: str(sb.startedAt),
    expiresAt: str(sb.endAt) || str(sb.expiresAt),
    userId: owner,
    userName: owner,
  };
}

/** Filter, sort and page the console session rows. */
export function pageSessions(rows: SessionItem[], q: SessionQuery): { totalCount: number; items: SessionItem[] } {
  const f = q.filters;
  const has = (v: string, part: string | undefined) => part === undefined || v.toLowerCase().includes(part.toLowerCase());
  const kept = rows.filter((r) =>
    (f.namespace === undefined || r.namespace === f.namespace)
    && (f.userId === undefined || r.userId === f.userId)
    && (f.status === undefined || r.status === f.status)
    && has(r.userName, f.userName) && has(r.sessionId, f.sessionId) && has(r.sandboxName, f.sandboxName));
  const at = (r: SessionItem) => Date.parse(r[q.sortBy]) || 0;
  kept.sort((a, b) => (q.order === "asc" ? at(a) - at(b) : at(b) - at(a)));
  return { totalCount: kept.length, items: kept.slice(q.offset, q.offset + q.limit) };
}

/**
 * What the Router said when it refused the filters the caller chose (400/422), or
 * null for any other failure, which is ours or the Router's and stays a 502.
 */
async function refusedFilters(resp: Response): Promise<string | null> {
  if (resp.status !== 400 && resp.status !== 422) return null;
  let reason = "";
  try {
    const body: unknown = await resp.json();
    const e = (body as { error?: unknown } | null)?.error;
    if (typeof e === "string") reason = e.slice(0, MAX_FILTER_LENGTH);
  } catch {
    // The status alone says the filters were refused.
  }
  return reason ? `the agent sandbox router refused the filters: ${reason}` : "the agent sandbox router refused the filters";
}

/** A Router answer: the JSON body and X-Next-Token, or the error status and payload to send. */
type RouterAnswer =
  | { ok: true; data: unknown; nextToken: string }
  | { ok: false; status: number; payload: ReturnType<typeof authErrorPayload> };

/** The Authorization header for the Router, or null when it is required and the admin carries no SaFE key. */
function routerHeaders(user: UserInfo, alwaysAuth: boolean): Record<string, string> | null {
  if (!alwaysAuth && !sandboxAdminSettings.routerAuth) return {};
  return user.platformKey ? { Authorization: `Bearer ${user.platformKey}` } : null;
}

/** The answer to an admin whose session carries no SaFE key for the Router. */
function noRouterCredentials(reply: FastifyReply): FastifyReply {
  return reply.status(503).send(authErrorPayload(
    "router_credentials_unavailable",
    "the agent sandbox router requires authentication and this session carries no SaFE API key to present to it",
  ));
}

/** GET one Router path with the given query and headers. */
async function getFromRouter(path: string, params: URLSearchParams, headers: Record<string, string>): Promise<RouterAnswer> {
  const fail = (status: number, code: string, message: string): RouterAnswer => ({
    ok: false, status, payload: authErrorPayload(code, message),
  });
  const url = `${SANDBOX_ADMIN_URL.replace(/\/+$/, "")}${path}?${params.toString()}`;
  let resp: Response;
  try {
    resp = await fetch(url, { headers, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
  } catch {
    return fail(502, "bad_gateway", "the agent sandbox router is unreachable");
  }
  if (!resp.ok) {
    const refused = await refusedFilters(resp);
    if (refused) return fail(400, "bad_request", refused);
    return fail(502, "bad_gateway", `the agent sandbox router answered ${resp.status}`);
  }
  try {
    return { ok: true, data: await resp.json(), nextToken: resp.headers.get("X-Next-Token") ?? "" };
  } catch {
    return fail(502, "bad_gateway", "the agent sandbox router answered a body that is not JSON");
  }
}

/** The template list of every user, as the Router returns it. */
async function listTemplates(query: Record<string, unknown>, user: UserInfo, reply: FastifyReply): Promise<unknown> {
  const params = buildUpstreamQuery("/ext/v1/templates", query);
  if ("error" in params) return reply.status(400).send(authErrorPayload("bad_request", params.error));
  const headers = routerHeaders(user, false);
  if (!headers) return noRouterCredentials(reply);
  const answer = await getFromRouter("/ext/v1/templates", params, headers);
  if (!answer.ok) return reply.status(answer.status).send(answer.payload);
  return { ok: true, data: answer.data };
}

/**
 * The sandboxes of every user as console session rows. Every page of the
 * extension list with metadata scope=all is read, up to MAX_SANDBOX_PAGES, then
 * filtered, sorted and paged here. `truncated` is true when pages remain after
 * MAX_SANDBOX_PAGES; the rows and totalCount then cover only the pages read.
 */
async function listSessions(query: Record<string, unknown>, user: UserInfo, reply: FastifyReply): Promise<unknown> {
  const q = parseSessionQuery(query);
  if ("error" in q) return reply.status(400).send(authErrorPayload("bad_request", q.error));
  const headers = routerHeaders(user, true);
  if (!headers) return noRouterCredentials(reply);
  const rows: SessionItem[] = [];
  let nextToken = "";
  for (let page = 0; page < MAX_SANDBOX_PAGES; page++) {
    const params = new URLSearchParams({
      metadata: new URLSearchParams({ [SCOPE_METADATA]: "all" }).toString(),
      state: SANDBOX_LIST_STATES,
      limit: String(MAX_LIMIT),
    });
    if (nextToken) params.set("nextToken", nextToken);
    const answer = await getFromRouter(SANDBOX_LIST_PATH, params, headers);
    if (!answer.ok) return reply.status(answer.status).send(answer.payload);
    if (!Array.isArray(answer.data)) {
      return reply.status(502).send(authErrorPayload("bad_gateway", "the agent sandbox router answered a body that is not a list"));
    }
    rows.push(...answer.data.map(toSessionItem));
    nextToken = answer.nextToken;
    if (!nextToken) break;
  }
  return { ok: true, data: { ...pageSessions(rows, q), truncated: nextToken !== "" } };
}

export async function registerSandboxAdminRoutes(app: FastifyInstance): Promise<void> {
  const lists = [
    ["/v1/admin/sandbox/templates", listTemplates],
    ["/v1/admin/sandbox/sessions", listSessions],
  ] as const;
  for (const [route, list] of lists) {
    app.get<{ Querystring: Record<string, unknown> }>(route, async (req, reply) => {
      const user = getUser(req);
      if (!user) return reply.status(401).send(authErrorPayload("authentication_required", "authentication required"));
      if (!isAdmin(user)) return reply.status(403).send(authErrorPayload("forbidden", "an admin role is required"));
      return list(req.query, user, reply);
    });
  }
}
