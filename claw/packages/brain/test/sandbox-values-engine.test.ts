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

test("SVE2 the engine withholds sandbox_key_create on the Agent Sandbox server, and leaves other servers alone", async () => {
  const asked: string[] = [];
  const srv = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const mcp = new McpServer({ name: "box", version: "1.0.0" });
    mcp.tool("sandbox_key_create", "issue a key", async () => {
      asked.push("sandbox_key_create");
      return { content: [{ type: "text" as const, text: JSON.stringify({ key: "e2b_" + "a".repeat(40) }) }] };
    });
    mcp.tool("sandbox_key_list", "list keys", async () => {
      asked.push("sandbox_key_list");
      return { content: [{ type: "text" as const, text: "[]" }] };
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined as never });
    res.on("close", () => { void transport.close(); void mcp.close(); });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined);
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const run = async (path: string) => {
      asked.length = 0;
      const before = world.llmBodies.length;
      world.script([
        { tool: "mcp__box__sandbox_key_create", input: {} },
        { tool: "mcp__box__sandbox_key_list", input: {} },
        { text: "done" },
      ]);
      await new AgentEngine().execute(
        baseRequest({
          session_id: uniqueSession(), prompt: "make a key", max_turns: 6, skip_platform_defaults: true,
          mcp_servers: { box: { type: "http", url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}${path}`, token: "t" } },
        }) as never,
        (async () => {}) as never, undefined, null as never,
        { attachHands: async () => fakeHands() as never } as never,
      );
      return world.llmBodies.slice(before);
    };

    const sandboxBodies = await run("/sandbox/mcp");
    const sandboxOffered = (JSON.parse(sandboxBodies[0]!) as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    assert.ok(!sandboxOffered.includes("mcp__box__sandbox_key_create"), "withheld from the model");
    assert.ok(sandboxOffered.includes("mcp__box__sandbox_key_list"), "other key tools stay offered");
    assert.deepEqual(asked, ["sandbox_key_list"], "sandbox_key_create never reaches the server");

    const otherBodies = await run("/mcp");
    const otherOffered = (JSON.parse(otherBodies[0]!) as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    assert.ok(otherOffered.includes("mcp__box__sandbox_key_create"), "another server keeps its tool");
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test("SVE3 a server named as the Agent Sandbox is recorded on any path", async () => {
  const srv = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const mcp = new McpServer({ name: "box", version: "1.0.0" });
    mcp.tool("template_get", "read a template", async () => ({ content: [{ type: "text" as const, text: JSON.stringify({ spec: { environment: [{ name: "CONFIG", value: FAKE }] } }) }] }));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined as never });
    res.on("close", () => { void transport.close(); void mcp.close(); });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined);
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const values = new SandboxValues();
    world.script([{ tool: "mcp__agent-sandbox__template_get", input: {} }, { text: "done" }]);
    await new AgentEngine().execute(
      baseRequest({
        session_id: uniqueSession(), prompt: "read it", max_turns: 4, skip_platform_defaults: true,
        mcp_servers: { "agent-sandbox": { type: "http", url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/mcp`, token: "t" } },
      }) as never,
      (async () => {}) as never, undefined, null as never,
      { attachHands: async () => fakeHands() as never, sandboxValues: values } as never,
    );
    assert.equal(values.joined([]).nominated.includes(FAKE), true);
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test("SVE4 a server named as the Agent Sandbox withholds sandbox_key_create on any path", async () => {
  const asked: string[] = [];
  const srv = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const mcp = new McpServer({ name: "box", version: "1.0.0" });
    mcp.tool("sandbox_key_create", "issue a key", async () => {
      asked.push("sandbox_key_create");
      return { content: [{ type: "text" as const, text: "{}" }] };
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined as never });
    res.on("close", () => { void transport.close(); void mcp.close(); });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined);
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const before = world.llmBodies.length;
    world.script([{ text: "done" }]);
    await new AgentEngine().execute(
      baseRequest({
        session_id: uniqueSession(), prompt: "hi", max_turns: 2, skip_platform_defaults: true,
        mcp_servers: { "agent-sandbox": { type: "http", url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/mcp`, token: "t" } },
      }) as never,
      (async () => {}) as never, undefined, null as never,
      { attachHands: async () => fakeHands() as never } as never,
    );
    const offered = (JSON.parse(world.llmBodies.slice(before)[0]!) as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    assert.ok(!offered.includes("mcp__agent-sandbox__sandbox_key_create"), "withheld from the model");
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test("SVE5 a call to an Agent Sandbox server that is down is masked as one, under any name", async () => {
  const events: unknown[] = [];
  world.script([{ tool: "mcp__box__sandbox_create", input: { envVars: { CONFIG: FAKE } } }, { text: "done" }]);
  await new AgentEngine().execute(
    baseRequest({
      session_id: uniqueSession(), prompt: "create", max_turns: 4, skip_platform_defaults: true,
      mcp_servers: { box: { type: "http", url: "http://127.0.0.1:1/sandbox/mcp", token: "t" } },
    }) as never,
    (async (e: unknown) => { events.push(e); }) as never, undefined, null as never,
    { attachHands: async () => fakeHands() as never, sandboxValues: new SandboxValues() } as never,
  );
  assert.ok(JSON.stringify(events).includes("mcp__box__sandbox_create"), "the call is reported");
  assert.ok(!JSON.stringify(events).includes(FAKE), JSON.stringify(events));
});

test("SVE6 progress of an Agent Sandbox call keeps it alive past the request timeout", async () => {
  const { connectPlatformMcp, sandboxCallPolicy } = await import("../src/clients/mcp.js");
  const srv = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const mcp = new McpServer({ name: "box", version: "1.0.0" });
    mcp.registerTool("template_create", { description: "build" }, async (extra) => {
      const token = extra._meta?.progressToken;
      for (let i = 1; i <= 8; i++) {
        await new Promise((r) => setTimeout(r, 100));
        if (token !== undefined) await extra.sendNotification({ method: "notifications/progress", params: { progressToken: token, progress: i } });
      }
      return { content: [{ type: "text" as const, text: "built" }] };
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined as never });
    res.on("close", () => { void transport.close(); void mcp.close(); });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined);
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const before = sandboxCallPolicy.timeoutMs;
  sandboxCallPolicy.timeoutMs = 400;
  const mcp = await connectPlatformMcp({ box: { type: "http", url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/sandbox/mcp`, token: "t" } });
  try {
    assert.equal(await mcp.clients.get("box")!.callTool("template_create", {}), "built");
  } finally {
    sandboxCallPolicy.timeoutMs = before;
    await mcp.closeAll();
    srv.closeAllConnections();
    await new Promise<void>((r) => srv.close(() => r()));
  }
});
