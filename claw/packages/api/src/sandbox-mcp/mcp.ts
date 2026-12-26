// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Fastify route registration for the Agent Sandbox MCP server (/sandbox/mcp).
 */

import type { FastifyInstance } from "fastify";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { SANDBOX_MCP_PATH, SANDBOX_MCP_SERVER } from "@claw/protocol";
import pino from "pino";
import { authErrorPayload, getUser } from "../auth/middleware.js";
import { SANDBOX_ADMIN_URL, SANDBOX_ROUTER_AUTH_ENABLED } from "../config.js";
import { SandboxClient } from "./client.js";
import { registerSandboxTools } from "./tools.js";

const logger = pino({ name: "sandbox-mcp" });

/** Whether the Router authenticates its callers. Without it the Router serves /v1 as system-admin. */
export const sandboxMcpSettings = { routerAuth: SANDBOX_ROUTER_AUTH_ENABLED };

const ROUTER_AUTH_TTL_MS = 60_000;
const ROUTER_AUTH_TIMEOUT_MS = 5_000;
let routerAuthSeenAt: number | undefined;

/** Forgets that the Router was seen to authenticate its callers. */
export function resetRouterAuthProbe(): void {
  routerAuthSeenAt = undefined;
}

/** Whether the Router at SANDBOX_ADMIN_URL refuses a /v1 request without a credential. A refusal is remembered for a minute. */
async function routerAuthenticates(): Promise<boolean> {
  if (routerAuthSeenAt !== undefined && Date.now() - routerAuthSeenAt < ROUTER_AUTH_TTL_MS) return true;
  try {
    const res = await fetch(`${SANDBOX_ADMIN_URL.replace(/\/+$/, "")}/v1/health`, { signal: AbortSignal.timeout(ROUTER_AUTH_TIMEOUT_MS) });
    await res.body?.cancel();
    if (res.status !== 401) return false;
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, "sandbox_mcp.router_auth_probe_failed");
    return false;
  }
  routerAuthSeenAt = Date.now();
  return true;
}

/** Creates an McpServer instance wired to the given SandboxClient. */
export function createSandboxMcpServer(client: SandboxClient): McpServer {
  const mcp = new McpServer({
    name: SANDBOX_MCP_SERVER,
    version: "1.0.0",
  });
  registerSandboxTools(mcp, client);
  return mcp;
}

/**
 * Registers the stateless Streamable HTTP MCP endpoint at /sandbox/mcp. The Router is sent the platform key of the
 * verified caller. The endpoint answers 503 while the Router is not configured, or not seen, to authenticate its callers,
 * and to a caller without a platform key.
 */
export async function registerSandboxMcpRoutes(app: FastifyInstance): Promise<void> {
  app.all(SANDBOX_MCP_PATH, async (req, reply) => {
    if (!sandboxMcpSettings.routerAuth) {
      return reply.status(503).send(authErrorPayload("sandbox_mcp_unavailable", "the agent sandbox router does not authenticate callers"));
    }
    const apiKey = getUser(req)?.platformKey;
    if (!apiKey) {
      return reply.status(503).send(authErrorPayload("router_credentials_unavailable", "this session carries no SaFE API key for the agent sandbox router"));
    }
    if (!(await routerAuthenticates())) {
      return reply.status(503).send(authErrorPayload("sandbox_mcp_unavailable", "the agent sandbox router was not seen to authenticate callers"));
    }
    const client = new SandboxClient({ baseUrl: SANDBOX_ADMIN_URL, apiKey });
    const mcp = createSandboxMcpServer(client);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined as any,
    });
    reply.hijack();
    reply.raw.once("close", () => {
      void transport.close().catch(() => {});
      void mcp.close().catch(() => {});
    });
    await mcp.connect(transport);
    await transport.handleRequest(req.raw, reply.raw, req.body);
  });

  logger.info("sandbox_mcp.routes_registered");
}
