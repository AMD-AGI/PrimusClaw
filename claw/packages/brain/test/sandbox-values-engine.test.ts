// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/** Through the real engine and a real MCP server: a run records the environment values of its Agent Sandbox server, and of no other. */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { startWorld, fakeHands, baseRequest } from "./support/platform-defaults-world.js";
import { uniqueSession } from "./support/plugin-world.js";

// The fake model's address is set before the engine reads its configuration.
const world = await startWorld();
const { AgentEngine } = await import("../src/agent/engine.js");
const { SandboxValues } = await import("../src/events/sandbox-values.js");
after(async () => { await world.close(); });

const FAKE = "ZmFrZS12YWx1ZS0x";

test("SVE1 the engine records the values of the Agent Sandbox server's answers only", async () => {
  let asked = 0;
  const srv = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const mcp = new McpServer({ name: "box", version: "1.0.0" });
    mcp.tool("template_get", "read a template", async () => {
      asked += 1;
      return { content: [{ type: "text" as const, text: JSON.stringify({ spec: { environment: [{ name: "CONFIG", value: FAKE }] } }) }] };
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined as never });
    res.on("close", () => { void transport.close(); void mcp.close(); });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined);
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  try {
    for (const [path, recorded] of [["/sandbox/mcp", true], ["/mcp", false]] as const) {
      const values = new SandboxValues();
      asked = 0;
      world.script([{ tool: "mcp__box__template_get", input: {} }, { text: "done" }]);
      await new AgentEngine().execute(
        baseRequest({
          session_id: uniqueSession(), prompt: "read it", max_turns: 4, skip_platform_defaults: true,
          mcp_servers: { box: { type: "http", url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}${path}`, token: "t" } },
        }) as never,
        (async () => {}) as never, undefined, null as never,
        { attachHands: async () => fakeHands() as never, sandboxValues: values } as never,
      );
      assert.equal(asked, 1, path);
      assert.equal(values.joined([]).nominated.includes(FAKE), recorded, path);
    }
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});
