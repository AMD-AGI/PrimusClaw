// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Standalone stdio entry point for the Agent Sandbox MCP server.
 *
 * Environment variables:
 *   SANDBOX_BASE_URL - Base URL of the Agent Sandbox Router (required).
 *   SANDBOX_API_KEY  - Platform API key (ak-...) or sandbox key (e2b_...) (optional if auth is disabled).
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { SandboxClient } from "./client.js";
import { createSandboxMcpServer } from "./mcp.js";

/** Starts the Agent Sandbox MCP server over stdio. */
async function main(): Promise<void> {
  const baseUrl = (process.env.SANDBOX_BASE_URL || "").trim();
  if (!baseUrl) {
    process.stderr.write("SANDBOX_BASE_URL environment variable is required\n");
    process.exit(1);
  }
  const apiKey = (process.env.SANDBOX_API_KEY || "").trim();
  const client = new SandboxClient({ baseUrl, apiKey });
  const mcp = createSandboxMcpServer(client);
  const transport = new StdioServerTransport();
  await mcp.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`sandbox-mcp fatal error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
