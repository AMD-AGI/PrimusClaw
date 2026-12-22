// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * An MCP server called on behalf of the session's owner through primus-identity.
 *
 * A server in the operator's defaults file may name `audience` (and `scope`). Brain then exchanges (RFC 8693) a
 * short-lived token for the run's user at the identity provider, audience = the server, and sends it as the bearer of
 * every request to that server, as `a2a_call` does for a peer. The token lives in this process and in the request to the
 * server; the model and the sandbox never see it. Only the defaults file may ask for this: a request's, a marketplace
 * tool's or a plugin's server names a URL nobody vetted, and a token for the user is not theirs to ask for, so the
 * fields are taken off those specs (`withoutMcpIdentity`).
 *
 * The token is not part of the spec: it is fetched per request from the identity client, which caches it and replaces
 * it before it expires, so a connection kept across turns (`mcp-pool.ts`, keyed by the user) never sends a stale one.
 * A 401 from the server is answered once with a freshly exchanged token.
 */
import pino from "pino";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  IdentityExchangeRefusedError, IdentityUnavailableError,
  type ExchangedToken, type ExchangeRequest,
} from "@claw/utils";
import { identityClient } from "./identity.js";

const logger = pino({ name: "mcp-identity" });

/** RFC 8693 subject_token_type primus-identity takes for "the user a client acts for". */
const USER_REF_TOKEN_TYPE = "urn:primus:params:oauth:token-type:user-ref";
const AUDIENCE = /^[\x21-\x7e]{1,256}$/;
const SCOPE = /^[\x21-\x7e]{1,256}( [\x21-\x7e]{1,256})*$/;
/** Owners a run has when it has none (see the API's unauthenticated callers): never exchanged for. */
const NO_OWNER = new Set(["default", "anonymous", "dev-user"]);

export const MCP_IDENTITY_FIELDS = ["audience", "scope"] as const;

/** What a run needs to exchange a token; the process's identity client by default. */
export interface McpIdentityExchanger {
  exchange(req: ExchangeRequest): Promise<ExchangedToken>;
}

export interface McpIdentity {
  audience: string;
  scope?: string;
}

/** The server's `audience` and `scope`, or null when it names neither. */
export function mcpIdentityOf(spec: Record<string, unknown>): McpIdentity | null {
  const { audience, scope } = spec;
  if (audience === undefined && scope === undefined) return null;
  return { audience: audience as string, ...(scope !== undefined ? { scope: scope as string } : {}) };
}

/**
 * Why a defaults-file server's identity fields cannot be used, or null when they can (or it has none). A server that is
 * called as the user must not also carry a credential of its own: the two would be two answers to whose request it is.
 */
export function mcpIdentityProblem(spec: Record<string, unknown>): string | null {
  const { audience, scope } = spec;
  if (audience === undefined && scope === undefined) return null;
  if (typeof audience !== "string" || !AUDIENCE.test(audience)) return "audience must be a non-empty token without spaces";
  if (scope !== undefined && (typeof scope !== "string" || !SCOPE.test(scope))) return "scope must be space-separated tokens";
  if (spec.command !== undefined || typeof spec.url !== "string") return "audience needs a server reached by url";
  if (spec.token !== undefined || spec.api_key !== undefined) return "audience and token/api_key are two ways to authenticate; set one";
  const headers = spec.headers;
  if (headers && typeof headers === "object" && Object.keys(headers).some((k) => k.toLowerCase() === "authorization")) {
    return "audience and an Authorization header are two ways to authenticate; set one";
  }
  return null;
}

/** The specs without `audience` and `scope`: what a request, a marketplace tool or a plugin may not ask for. */
export function withoutMcpIdentity(
  servers: Record<string, Record<string, unknown>>,
  source: string,
): Record<string, Record<string, unknown>> {
  return Object.fromEntries(Object.entries(servers).map(([name, spec]) => {
    if (!spec || typeof spec !== "object" || !MCP_IDENTITY_FIELDS.some((k) => Object.hasOwn(spec, k))) return [name, spec];
    logger.warn({ server: name, source }, "mcp.identity_fields_dropped_not_operator");
    const { audience: _audience, scope: _scope, ...rest } = spec;
    return [name, rest];
  }));
}

/** A token for the run's user, audience = the server. A declared but unobtainable one is an error, never a call without it. */
async function exchangeForOwner(
  server: string, id: McpIdentity, userId: string | undefined, identity: McpIdentityExchanger | null, forceRefresh: boolean,
): Promise<string> {
  if (!identity) {
    throw new Error(
      `MCP server ${server} is called on behalf of the session's user through primus-identity, but this deployment has no `
      + "identity client (IDENTITY_CLIENT_ENABLED is off)",
    );
  }
  const owner = userId?.trim();
  if (!owner || NO_OWNER.has(owner)) throw new Error(`MCP server ${server} is called on behalf of the session's user, and this run has none`);
  try {
    const token = await identity.exchange({
      subjectToken: `user_id:${owner}`,
      subjectTokenType: USER_REF_TOKEN_TYPE,
      audience: id.audience,
      ...(id.scope ? { scope: id.scope } : {}),
      ...(forceRefresh ? { forceRefresh: true } : {}),
    });
    return token.accessToken;
  } catch (err) {
    if (err instanceof IdentityExchangeRefusedError) {
      throw new Error(
        `primus-identity refused to issue a token for this user to call MCP server ${server} (${err.code}): `
        + "the user is not set up to be acted for, or the binding was revoked",
      );
    }
    if (err instanceof IdentityUnavailableError) {
      throw new Error(`primus-identity could not be asked for a token for MCP server ${server} (${err.reason}); try again later`);
    }
    throw err;
  }
}

/**
 * `base` (or the global fetch), sending every request with the user's token for this server as its bearer, in place of
 * any Authorization the request had. A 401 is answered once with a freshly exchanged token: the one held may have been
 * revoked, or aged out between the exchange and the request.
 */
export function identityFetch(
  server: string,
  id: McpIdentity,
  userId: string | undefined,
  base: FetchLike | undefined,
  identity: McpIdentityExchanger | null = identityClient(),
): FetchLike {
  const send: FetchLike = base ?? ((url, init) => globalThis.fetch(url, init));
  return async (url, init) => {
    for (let attempt = 0; ; attempt++) {
      const token = await exchangeForOwner(server, id, userId, identity, attempt > 0);
      const headers = new Headers(init?.headers);
      headers.set("authorization", `Bearer ${token}`);
      const res = await send(url, { ...init, headers });
      if (res.status === 401 && attempt === 0) {
        await res.body?.cancel().catch(() => {});
        logger.warn({ server }, "mcp.identity_token_refused_reexchanging");
        continue;
      }
      return res;
    }
  };
}
