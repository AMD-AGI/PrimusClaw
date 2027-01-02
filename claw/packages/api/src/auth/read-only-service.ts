// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * What a service in `CLAW_IDENTITY_TOKEN_READ_ONLY_CLIENT_IDS` may ask of this API while it acts for a person.
 *
 * It creates a session, sends turns to the sessions it created, stops them and reads. A service that is also in
 * `CLAW_A2A_IDENTITY_CLIENT_IDS` may do the same over A2A (routes/a2a-read-only.ts). Every other route is closed to it, so that no
 * other way of starting work runs on its token, falls back to a key the person has stored, or gives an approval as the person.
 */
import { db } from "../infra/db.js";
import { a2aContextTasksEnabled, identityCallerMayUseA2a } from "../routes/a2a-flags.js";
import { identityTokenSettings, parseClientIds } from "./identity-token.js";
import type { UserInfo } from "./models.js";

/** The session config field with the client id of the read-only service that created the session. Written by this API only. */
export const READ_ONLY_SERVICE_KEY = "read_only_service";

const CREATE_FIELDS: ReadonlySet<string> = new Set(["name", "system_prompt", "model", "effort"]);
const MESSAGE_FIELDS: ReadonlySet<string> = new Set(["content", "messageType", "message_type", "mcp_servers", "tools_allowlist"]);
const SERVER_FIELDS: ReadonlySet<string> = new Set(["type", "url", "token"]);
const SERVER_TYPES: ReadonlySet<unknown> = new Set(["http", "sse", undefined]);
/** What stands for the turn's own credential in a server's `token` (Brain puts it in). */
const TURN_TOKEN = "<SAFE_API_KEY>";
const READS = /^\/v1\/(sessions|chat\/sessions|runs)(\/|$)/;
const MESSAGES = /^\/v1\/sessions\/([^/]+)\/messages\/?$/;
const A2A = /^\/a2a\/?$/;

export interface ReadOnlyRefusal { status: number; error: string; message: string }

/** The client id of the read-only service that acts for this caller, or null for every other caller. */
export function readOnlyServiceOf(user: Pick<UserInfo, "delegation"> | null | undefined): string | null {
  const { clientId, actorSub } = user?.delegation ?? {};
  return clientId && actorSub && identityTokenSettings().readOnlyClientIds.includes(clientId) ? clientId : null;
}

/** The read-only service that created the session, or null for a session that none did. */
export async function readOnlyServiceOfSession(sessionId: string): Promise<string | null> {
  const row = (await db.query(
    "SELECT config->>$2 AS service FROM claw_sessions WHERE session_id = $1 AND deleted_at IS NULL", [sessionId, READ_ONLY_SERVICE_KEY],
  )).rows[0] as { service: string | null } | undefined;
  return row?.service ?? null;
}

/**
 * What marks a session that a read-only service creates. `memory: "off"` keeps the person's memory and personal skills out of its
 * turns: what the service writes there is not the person's conversation.
 */
export const readOnlySessionConfig = (service: string): Record<string, unknown> => ({ [READ_ONLY_SERVICE_KEY]: service, memory: "off" });

/** The MCP servers the operator lets a read-only turn's token be sent to: whole URLs, compared as written. None by default. */
const allowedMcpUrls = (): string[] => parseClientIds(process.env.CLAW_IDENTITY_TOKEN_READ_ONLY_MCP_URLS);

const refuse = (status: number, error: string, message: string): ReadOnlyRefusal => ({ status, error, message });

function unknownField(body: Record<string, unknown>, known: ReadonlySet<string>): ReadOnlyRefusal | null {
  const field = Object.keys(body).find((k) => !known.has(k));
  return field === undefined ? null : refuse(400, "read_only_field_not_available", `${field} is not available to a read-only service`);
}

/**
 * Every tool of the turn has to be one of the MCP servers the request itself carries, and every server is called with the turn's
 * read-only token: a credential in the request would let the model do what the token does not.
 */
export function readOnlyToolsProblem(body: Record<string, unknown>): ReadOnlyRefusal | null {
  const specs = body.mcp_servers && typeof body.mcp_servers === "object" ? body.mcp_servers as Record<string, Record<string, unknown> | null> : {};
  const servers = Object.keys(specs);
  const other = servers.find((name) => specs[name]?.token !== TURN_TOKEN || !SERVER_TYPES.has(specs[name]?.type) || Object.keys(specs[name] ?? {}).some((k) => !SERVER_FIELDS.has(k)));
  if (other !== undefined) {
    return refuse(400, "read_only_server_credential", `mcp_servers.${other} takes type (http or sse), url and token, and its token is ${TURN_TOKEN}`);
  }
  const urls = allowedMcpUrls();
  const unknown = servers.find((name) => !urls.includes(String(specs[name]?.url)));
  if (unknown !== undefined) {
    return refuse(400, "read_only_server_not_allowed", `the url of mcp_servers.${unknown} is not one this deployment sends a read-only token to`);
  }
  const tools = Array.isArray(body.tools_allowlist) ? body.tools_allowlist : [];
  const own = (tool: unknown): boolean => typeof tool === "string" && servers.some((name) => tool.startsWith(`mcp__${name}__`));
  return tools.length > 0 && tools.every(own) ? null : refuse(
    400, "read_only_tools_required", "a read-only service names the tools of a turn in tools_allowlist, each one of its own mcp_servers: mcp__<server>__*",
  );
}

/** Why a request of a read-only service is refused, or null when it may go on, and for every other caller. */
export async function readOnlyServiceRefusal(
  user: UserInfo, method: string, pathname: string, body: unknown,
): Promise<ReadOnlyRefusal | null> {
  const service = readOnlyServiceOf(user);
  if (service === null) return null;
  if ((method === "GET" || method === "HEAD") && READS.test(pathname)) return null;
  const fields = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
  if (method === "POST" && /^\/v1\/sessions\/?$/.test(pathname)) return unknownField(fields, CREATE_FIELDS);
  // The methods of A2A and what they carry are judged where they are dispatched.
  if (method === "POST" && A2A.test(pathname) && a2aContextTasksEnabled() && identityCallerMayUseA2a("identity_token", service)) return null;
  const session = method === "POST" ? MESSAGES.exec(pathname)?.[1] : undefined;
  if (session === undefined) return refuse(403, "read_only_service", "this route is not available to a read-only service");

  if (await readOnlyServiceOfSession(decodeURIComponent(session)) !== service) return refuse(403, "read_only_session_required", "a read-only service works only in the sessions it created");
  const type = String(fields.messageType || fields.message_type || "text").toLowerCase();
  if (type === "interrupt") return null;
  if (type !== "text" && type !== "steer") return refuse(403, "read_only_service", `a message of type ${type} is not available to a read-only service`);
  return unknownField(fields, MESSAGE_FIELDS) ?? readOnlyToolsProblem(fields);
}
