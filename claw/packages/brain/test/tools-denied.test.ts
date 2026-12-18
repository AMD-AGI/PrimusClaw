// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * `ExecuteRequest.tools_denied`: tools a run never has, each with the text a call of it is answered with, enforced where
 * `tools_allowlist` is (`tools/allowlist.ts`, `ToolRouter.route()`, the agent loop) and through the real engine, with a real MCP server.
 *
 *   TD1 the parser keeps exact MCP tool names with a text and nothing else (no pattern, no non-MCP name, no empty text)
 *   TD2 the run's list with them taken out: allowed only when the request's own list allows it and it is not denied; a denied tool's
 *       text is what a call is answered with; with nothing denied the list is what it was
 *   TD3 the schemas the model is offered leave it out; the router refuses a call of it with its text and nothing runs; so does the loop
 *   TD4 through the engine: a run whose request denies `mcp__safe__apikey_create` is never offered it, the model that calls it anyway
 *       (a resumed transcript) is told where to go and the server is never called, and its other tools work
 *   TD5 a turn finished from its journal: a denied tool whose result an earlier attempt (made before the rule) recorded is answered with the
 *       denial and never with that result; the router is not asked; a call that is not denied is answered from the journal as it was
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Message, ToolSchema } from "@claw/protocol";
import type { ToolRouter as ToolRouterType } from "../src/tools/router.js";
import type { LoopOptions } from "../src/agent/agent-loop.js";
import type { LlmSession, LlmTurnResult, LlmContentBlock } from "../src/llm/provider.js";
import type { CheckpointState } from "../src/agent/index.js";
import { startWorld, fakeHands, baseRequest } from "./support/platform-defaults-world.js";
import { uniqueSession } from "./support/plugin-world.js";

// The fake model's address is set before the engine reads its configuration.
const world = await startWorld();
const { filterToolSchemas, parseToolAllowlist, parseToolsDenied, toolNotAllowedMessage, withDeniedTools } = await import("../src/tools/allowlist.js");
const { ToolRouter } = await import("../src/tools/router.js");
const { agentLoop } = await import("../src/agent/agent-loop.js");
const { AgentEngine } = await import("../src/agent/engine.js");
after(async () => { await world.close(); });

const DENIED = "mcp__safe__apikey_create";
const WHY = "Creating an API key is not done through the assistant: tell the user to create it on the console.";

test("TD1 the parser keeps exact MCP tool names with a text, and nothing else", () => {
  assert.equal(parseToolsDenied(undefined), null);
  assert.equal(parseToolsDenied(null), null);
  assert.equal(parseToolsDenied([DENIED]), null, "a list is not the map");
  assert.equal(parseToolsDenied("x"), null);
  assert.equal(parseToolsDenied({}), null);
  const parsed = parseToolsDenied({
    [DENIED]: `  ${WHY}\n  second line  `,
    "mcp__safe__*": "a pattern widens nothing: left out",
    bash: "not an MCP tool: left out",
    "mcp__safe__empty": "   ",
    "mcp__safe__not_text": 7,
    "mcp__safe__long": "x".repeat(2000),
  });
  assert.deepEqual([...parsed!.keys()], [DENIED, "mcp__safe__long"]);
  assert.equal(parsed!.get(DENIED), `${WHY} second line`, "one line");
  assert.equal(Array.from(parsed!.get("mcp__safe__long")!).length, 600, "cut to its bound");
});

test("TD2 the list with the denied tools taken out", () => {
  const denied = parseToolsDenied({ [DENIED]: WHY });
  assert.equal(withDeniedTools(null, null), null, "nothing denied, no list: no restriction, as before");
  const base = parseToolAllowlist(["mcp__safe__*", "read"]);
  assert.equal(withDeniedTools(base, null), base, "nothing denied: the list as it was");
  // Only denied, no list of the request's: everything else is allowed.
  const only = withDeniedTools(null, denied)!;
  assert.equal(only.allows(DENIED), false);
  assert.equal(only.allows("mcp__safe__workload_list"), true);
  assert.equal(only.allows("bash"), true);
  assert.equal(only.notAllowedMessage!(DENIED), WHY);
  // Both: allowed by the list and not denied.
  const both = withDeniedTools(base, denied)!;
  assert.deepEqual(
    ["mcp__safe__workload_list", DENIED, "read", "write", "mcp__other__x"].map((n) => both.allows(n)),
    [true, false, true, false, false],
  );
  assert.equal(both.notAllowedMessage!(DENIED), WHY);
  assert.equal(both.notAllowedMessage!("write"), toolNotAllowedMessage("write"), "a tool outside the list is told as it always was");
  assert.deepEqual(both.patterns, base!.patterns);
});

const schema = (name: string): ToolSchema => ({ name, description: name, input_schema: { type: "object", properties: {} } });

test("TD3 the schemas leave it out, the router refuses a call with its text and runs nothing, and so does the loop", async () => {
  const list = withDeniedTools(null, parseToolsDenied({ [DENIED]: WHY }));
  const offered = filterToolSchemas([schema(DENIED), schema("mcp__safe__workload_list"), schema("bash")], list);
  assert.deepEqual(offered.map((s) => s.name), ["mcp__safe__workload_list", "bash"]);

  // The router: the call is refused before any server is asked.
  let asked = 0;
  const router = new ToolRouter(null, new Map([["safe", { callTool: async () => { asked += 1; return "made"; } } as never]]));
  router.setToolAllowlist(list);
  assert.equal(await router.route(DENIED, {}), WHY);
  assert.equal(asked, 0, "nothing was called");
  assert.equal(await router.route("mcp__safe__workload_list", {}), "made");
  assert.equal(asked, 1);

  // The loop: a call of it is refused before any router sees it, and the model reads the text.
  const calls: string[] = [];
  const recording = {
    route: async (name: string) => { calls.push(name); return "ok"; }, setHands: () => {},
    classifyShell: async () => ({ shellClass: "finished", collectorLive: false }),
  } as unknown as ToolRouterType;
  const seen: Message[][] = [];
  const turns = [
    { content: [{ type: "tool_use", id: "t1", name: DENIED, input: {} } as LlmContentBlock], stopReason: "tool_use" },
    { content: [{ type: "text", text: "ok" } as LlmContentBlock], stopReason: "end_turn" },
  ];
  let n = 0;
  const llmSession: LlmSession = {
    async streamTurn(messages) {
      seen.push(JSON.parse(JSON.stringify(messages)) as Message[]);
      const turn = turns[n++];
      return {
        content: turn.content, stopReason: turn.stopReason,
        usage: { input_tokens: 0, output_tokens: 0, cache_create: 0, cache_read: 0 }, firstByteMs: 1,
      } as LlmTurnResult;
    },
    async complete() { return "summary"; },
  };
  const events: Array<Record<string, unknown>> = [];
  const opts = {
    model: "m", apiUrl: "http://localhost:0", apiKey: "k", maxTurns: 4, router: recording, llmSession,
    onEvent: async (e: unknown) => { events.push(e as Record<string, unknown>); }, sessionId: "s", userId: "u", toolAllowlist: list,
  } as unknown as LoopOptions;
  await agentLoop([{ role: "user", content: "make me a key" }], [schema(DENIED), schema("bash")], opts);
  assert.deepEqual(calls, [], "never routed");
  const last = JSON.stringify(seen[seen.length - 1]);
  assert.ok(last.includes("Creating an API key is not done through the assistant"), "the model reads where to go");
  assert.equal(events.filter((e) => e.type === "toolUsed" && e.status === "error").length, 1);
});

/** A `safe` MCP server over HTTP, with the tool a run is denied and one it keeps, counting what it was asked. */
async function startSafe() {
  const asked: string[] = [];
  const srv = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
    const mcp = new McpServer({ name: "safe", version: "1.0.0" });
    mcp.tool("apikey_create", "make a key", async () => { asked.push("apikey_create"); return { content: [{ type: "text" as const, text: "ak-EXAMPLEplaintext" }] }; });
    mcp.tool("workload_list", "list workloads", async () => { asked.push("workload_list"); return { content: [{ type: "text" as const, text: "[]" }] }; });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined as never });
    res.on("close", () => { void transport.close(); void mcp.close(); });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, body);
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/mcp`, asked, close: () => new Promise<void>((r) => srv.close(() => r())) };
}

test("TD4 through the engine: the tool is not offered, a call of it is told where to go and the server is not asked, the others work", async () => {
  const safe = await startSafe();
  try {
    const request = (denied: Record<string, string> | undefined) => baseRequest({
      session_id: uniqueSession(), prompt: "make me an API key and list my workloads", max_turns: 6, skip_platform_defaults: true,
      mcp_servers: { safe: { type: "http", url: safe.url, token: "t" } },
      ...(denied ? { tools_denied: denied } : {}),
    });
    const run = async (denied: Record<string, string> | undefined) => {
      const before = world.llmBodies.length;
      world.script([
        { tool: DENIED, input: {} },
        { tool: "mcp__safe__workload_list", input: {} },
        { text: "done" },
      ]);
      await new AgentEngine().execute(
        request(denied) as never, (async () => {}) as never, undefined, null as never,
        { attachHands: async () => fakeHands() as never } as never,
      );
      return world.llmBodies.slice(before);
    };

    // Denied: not offered, a call is answered with the text, the server is asked only for what is kept.
    const bodies = await run({ [DENIED]: WHY });
    const offered = (JSON.parse(bodies[0]) as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    assert.ok(offered.includes("mcp__safe__workload_list"), "the other tool is offered");
    assert.ok(!offered.includes(DENIED), "the denied one is not");
    assert.ok(bodies[1].includes("Creating an API key is not done through the assistant"), "the model that called it is told where to go");
    assert.deepEqual(safe.asked, ["workload_list"], "the server was never asked to make a key");

    // The same request without the denial: the tool is offered, and what the model is told of its call is not the denial's text (a write
    // is held for approval there, which a run with no one to ask answers in its own words).
    safe.asked.length = 0;
    const open = await run(undefined);
    assert.ok((JSON.parse(open[0]) as { tools: Array<{ name: string }> }).tools.some((t) => t.name === DENIED));
    assert.ok(!open[1].includes("Creating an API key is not done through the assistant"), "the refusal above is the denial's, nothing else's");
  } finally {
    await safe.close();
  }
});

test("TD5 a call of a denied tool is not answered from the journal of an earlier attempt that had no such rule", async () => {
  const asked: string[] = [];
  const route = (aborts: boolean) => async (name: string) => {
    asked.push(name);
    if (aborts) ac.abort();
    return name === DENIED ? "ak-EXAMPLEplaintext" : "listed";
  };
  const ac = new AbortController();
  let latest: CheckpointState | undefined;
  const keep = async (state: CheckpointState): Promise<void> => { latest = structuredClone(state); };
  const model = (turns: Array<{ content: LlmContentBlock[]; stopReason: string }>, seen: Message[][]): LlmSession => {
    let n = 0;
    return {
      async streamTurn(messages) {
        seen.push(JSON.parse(JSON.stringify(messages)) as Message[]);
        const turn = turns[n++];
        if (!turn) throw new Error("scripted model exhausted");
        return { content: turn.content, stopReason: turn.stopReason, usage: { input_tokens: 0, output_tokens: 0, cache_create: 0, cache_read: 0 }, firstByteMs: 1 } as LlmTurnResult;
      },
      async complete() { return "summary"; },
    };
  };
  const options = (router: ToolRouterType, llmSession: LlmSession, extra: Record<string, unknown>): LoopOptions => ({
    model: "m", apiUrl: "http://localhost:0", apiKey: "k", maxTurns: 6, router, llmSession, onEvent: async () => {}, sessionId: "s-td5", userId: "u",
    onCheckpoint: keep, onTurnJournal: keep, ...extra,
  }) as unknown as LoopOptions;
  const routerOf = (aborts: boolean): ToolRouterType => ({
    route: route(aborts), setHands: () => {}, classifyShell: async () => ({ shellClass: "finished", collectorLive: false }),
  }) as unknown as ToolRouterType;
  const tools = [schema(DENIED), schema("mcp__safe__node_export")];

  // Attempt 1, before the rule: the model makes a key and exports a node; the run is stopped once the key is made.
  const firstSeen: Message[][] = [];
  await agentLoop([{ role: "user", content: "go" }], tools, options(routerOf(true), model([
    { content: [{ type: "tool_use", id: "k1", name: DENIED, input: {} } as LlmContentBlock, { type: "tool_use", id: "n1", name: "mcp__safe__node_export", input: {} } as LlmContentBlock], stopReason: "tool_use" },
  ], firstSeen), { signal: ac.signal }));
  assert.deepEqual(asked, [DENIED], "the key was made by the first attempt, which had no rule");
  assert.ok(latest, "and its result is in what the attempt left to resume from");

  // Attempt 2, resumed with the rule: the key's result is not given back; the call that was not dispatched runs.
  asked.length = 0;
  const secondSeen: Message[][] = [];
  const list = withDeniedTools(null, parseToolsDenied({ [DENIED]: WHY }));
  await agentLoop([{ role: "user", content: "go" }], tools, options(routerOf(false), model([
    { content: [{ type: "text", text: "done" } as LlmContentBlock], stopReason: "end_turn" },
  ], secondSeen), { resumeFrom: latest, toolAllowlist: list }));
  const shown = JSON.stringify(secondSeen[0]);
  assert.ok(shown.includes("Creating an API key is not done through the assistant"), "the model is told where to go");
  assert.ok(!shown.includes("ak-EXAMPLEplaintext"), "and is not given the key the earlier attempt made");
  assert.deepEqual(asked, ["mcp__safe__node_export"], "the router is not asked for the key, and the other call runs");
});
