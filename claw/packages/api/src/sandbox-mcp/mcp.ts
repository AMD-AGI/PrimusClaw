// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Fastify route registration for the Agent Sandbox MCP server (/sandbox/mcp).
 */

import type { FastifyInstance } from "fastify";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import pino from "pino";
import { authErrorPayload, getUser } from "../auth/middleware.js";
import { SANDBOX_ADMIN_URL, SANDBOX_ROUTER_AUTH_ENABLED } from "../config.js";
import { SandboxClient } from "./client.js";
import { registerSandboxTools } from "./tools.js";

const logger = pino({ name: "sandbox-mcp" });

/** Whether the Router authenticates its callers. Without it the Router serves /v1 as system-admin. */
export const sandboxMcpSettings = { routerAuth: SANDBOX_ROUTER_AUTH_ENABLED };

/** Creates an McpServer instance wired to the given SandboxClient. */
export function createSandboxMcpServer(client: SandboxClient): McpServer {
  const mcp = new McpServer({
    name: "agent-sandbox",
    version: "1.0.0",
  });
  registerSandboxTools(mcp, client);
  return mcp;
}

/**
 * Registers the stateless Streamable HTTP MCP endpoint at /sandbox/mcp. The Router is sent the platform key of the
 * verified caller. The endpoint answers 503 while the Router does not authenticate or the caller has no platform key.
 */
export async function registerSandboxMcpRoutes(app: FastifyInstance): Promise<void> {
  app.all("/sandbox/mcp", async (req, reply) => {
    if (!sandboxMcpSettings.routerAuth) {
      return reply.status(503).send(authErrorPayload("sandbox_mcp_unavailable", "the agent sandbox router does not authenticate callers"));
    }
    const apiKey = getUser(req)?.platformKey;
    if (!apiKey) {
      return reply.status(503).send(authErrorPayload("router_credentials_unavailable", "this session carries no SaFE API key for the agent sandbox router"));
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
