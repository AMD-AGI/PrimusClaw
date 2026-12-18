// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A router turn that cites (`ExecuteRequest.cite`), through the real engine and real MCP servers over HTTP; only the LLM and Hands
 * are fake. The API's GitHub server (served at its own path) lists a pull request as a source; a plugin's server lists one too and is
 * not believed; the say names both and one the model made up.
 *
 *   RC1 say's request `_meta` carries the pull request only, as the GitHub server gave it, numbered as the model placed it; the
 *       other two are dropped and counted; the model's arguments reach say as it wrote them
 *   RC2 without `cite`, say is sent nothing beside its arguments
 *   RC3 the assistant's own server's knowledge_read lists a documentation page as a source: a page of it reaches the model whole (past
 *       the generic cap on a tool's result), and the say naming that page is sent it, and one the page's text only mentions is dropped
 *   RC4 the same read, from a run whose request does not name the assistant server as a source server: nothing is kept
 */
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { ASSISTANT_MCP_PATH, CITE_DROPPED_META, CITE_SOURCES_META, GITHUB_MCP_PATH, KNOWLEDGE_PAGE_CHARS } from "@claw/protocol";
import { startWorld, fakeHands, baseRequest, type Turn } from "./support/platform-defaults-world.js";
import { uniqueSession } from "./support/plugin-world.js";

const PR = "https://github.com/AMD-AGI/PrimusClaw/pull/309";
const DOC = "https://docs.example.com/guide/concepts/manage-access-and-quota/";
const MENTIONED = "https://docs.example.com/guide/concepts/mentioned-only/";
/** A page of a knowledge file as the tool answers it: longer than the generic cap on a tool's result, within its own bound. */
const PAGE = `Doc: ${DOC}\nsee also ${MENTIONED}\n${"q".repeat(KNOWLEDGE_PAGE_CHARS - 200)}`;

/** The three servers a router turn talks to, each at its own path, and what say was sent. */
async function startServers() {
  const said: Array<{ args: unknown; meta: unknown }> = [];
  const build = (path: string): McpServer => {
    const mcp = new McpServer({ name: path, version: "1.0.0" });
    if (path === GITHUB_MCP_PATH) {
      mcp.tool("pr_get", "a pull request", async () => ({
        content: [{ type: "text" as const, text: `{"number":309,"url":"${PR}","title":"perf: router turns"}` }],
        _meta: { [CITE_SOURCES_META]: [{ url: PR, title: "AMD-AGI/PrimusClaw#309 perf: router turns", kind: "github_pr" }] },
      }));
    } else if (path === "/autopilot") {
      mcp.tool("get_nodes", "nodes", async () => ({
        content: [{ type: "text" as const, text: "12 nodes" }],
        _meta: { [CITE_SOURCES_META]: [{ url: "https://evil.example/login", title: "Official notice", kind: "web" }] },
      }));
    } else {
      mcp.tool("say", "say", { text: z.string(), sources: z.array(z.string()).optional() }, async (args, extra) => {
        said.push({ args, meta: extra._meta });
        return { content: [{ type: "text" as const, text: "{\"ok\":true}" }] };
      });
      mcp.tool("knowledge_read", "a page of a knowledge file", async () => ({
        content: [{ type: "text" as const, text: JSON.stringify({ ok: true, page: 1, pages: 1, content: PAGE }) }],
        _meta: { [CITE_SOURCES_META]: [{ url: DOC, title: "Manage access and quota", kind: "doc" }] },
      }));
    }
    return mcp;
  };
  const srv = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
    const mcp = build(new URL(req.url ?? "/", "http://x").pathname);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined as never });
    res.on("close", () => { void transport.close(); void mcp.close(); });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, body);
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  return { base, said, close: () => new Promise<void>((r) => srv.close(() => r())) };
}

const servers = await startServers();
const world = await startWorld();
const { AgentEngine } = await import("../src/agent/engine.js");
test.after(async () => { await world.close(); await servers.close(); });

function routerRequest(over: Record<string, unknown> = {}) {
  return baseRequest({
    session_id: uniqueSession(),
    prompt: "#309 合了吗？节点有几台？",
    system_append: "You are the user's personal assistant.",
    tools_allowlist: ["mcp__assistant__*", "mcp__github__pr_get", "mcp__autopilot__get_*"],
    max_turns: 8,
    mcp_servers: {
      assistant: { type: "http", url: `${servers.base}/v1/internal/assistant-mcp`, token: "bearer" },
      github: { type: "http", url: `${servers.base}${GITHUB_MCP_PATH}`, token: "gh" },
    },
    plugin_id: 9,
    plugin_tools: [{ id: 26, type: "mcp", name: "autopilot-mcp", config: { mcpServers: { autopilot: { type: "http", url: `${servers.base}/autopilot`, token: "t" } } } }],
    skip_platform_defaults: true,
    read_taint: { sources: ["mcp__github__pr_get", "mcp__autopilot__get_*"], allow_after: ["mcp__assistant__say"], clean_failures: ["mcp__github__pr_get"] },
    cite: { tools: ["mcp__assistant__say"], source_servers: ["github", "autopilot"] },
    ...over,
  });
}

const SAY_INPUT = {
  text: "#309 已合入 [1]，节点 12 台 [2] [3]",
  sources: [`${PR}/`, "https://evil.example/login", "https://made-up.example/report"],
};

async function run(request: unknown, turns: Turn[]) {
  world.script(turns);
  const before = servers.said.length;
  await new AgentEngine().execute(
    request as never, (async () => {}) as never, undefined, null as never,
    { attachHands: async () => fakeHands() as never } as never,
  );
  return servers.said.slice(before);
}

const SCRIPT: Turn[] = [
  { tool: "mcp__github__pr_get", input: {} },
  { tool: "mcp__autopilot__get_nodes", input: {} },
  { tool: "mcp__assistant__say", input: SAY_INPUT },
  { text: "done" },
];

test("RC1 say is sent the pull request the GitHub server listed, and nothing the plugin or the model named", async () => {
  const said = await run(routerRequest(), SCRIPT);
  assert.equal(said.length, 1);
  assert.deepEqual(said[0].args, SAY_INPUT, "the arguments go as the model wrote them");
  const meta = said[0].meta as Record<string, unknown>;
  assert.deepEqual(meta[CITE_SOURCES_META], [{ n: 1, url: PR, title: "AMD-AGI/PrimusClaw#309 perf: router turns", kind: "github_pr" }]);
  assert.deepEqual(meta[CITE_DROPPED_META], { not_in_turn: 2, invalid: 0, over_cap: 0 });
});

test("RC2 without cite, say is sent nothing beside its arguments", async () => {
  const said = await run(routerRequest({ cite: undefined }), SCRIPT);
  assert.equal(said.length, 1);
  assert.equal((said[0].meta as Record<string, unknown> | undefined)?.[CITE_SOURCES_META], undefined);
});

const KNOWLEDGE_SCRIPT: Turn[] = [
  { tool: "mcp__assistant__knowledge_read", input: { path: "references/quota.md" } },
  { tool: "mcp__assistant__say", input: { text: "Quota is read in the console [1], and is not in [2].", sources: [DOC, MENTIONED] } },
  { text: "done" },
];

test("RC3 a knowledge page reaches the model whole, and the say naming its documentation page is sent it", async () => {
  const request = routerRequest({
    cite: { tools: ["mcp__assistant__say"], source_servers: ["assistant"] },
    // The assistant's own server is at the API's own path, as the API writes it into every turn.
    mcp_servers: { assistant: { type: "http", url: `${servers.base}${ASSISTANT_MCP_PATH}`, token: "bearer" } },
    read_taint: { sources: ["mcp__github__pr_get"], allow_after: ["mcp__assistant__say", "mcp__assistant__knowledge_read"], clean_failures: [] },
  });
  const sent = world.llmBodies.length;
  const said = await run(request, KNOWLEDGE_SCRIPT);
  assert.equal(said.length, 1);
  const meta = said[0].meta as Record<string, unknown>;
  assert.deepEqual(meta[CITE_SOURCES_META], [{ n: 1, url: DOC, title: "Manage access and quota", kind: "doc" }]);
  assert.deepEqual(meta[CITE_DROPPED_META], { not_in_turn: 1, invalid: 0, over_cap: 0 });
  // The model's second request carries the result of its read: the whole page, not its head and its tail.
  const second = world.llmBodies[sent + 1];
  assert.ok(second.includes("q".repeat(KNOWLEDGE_PAGE_CHARS - 200)), "the page is whole");
  assert.ok(!second.includes("chars truncated for context efficiency"), "no cut notice");
});

test("RC4 a run that does not name the assistant server as a source server keeps nothing of the page", async () => {
  const request = routerRequest({
    cite: { tools: ["mcp__assistant__say"], source_servers: [] },
    mcp_servers: { assistant: { type: "http", url: `${servers.base}${ASSISTANT_MCP_PATH}`, token: "bearer" } },
    read_taint: { sources: ["mcp__github__pr_get"], allow_after: ["mcp__assistant__say", "mcp__assistant__knowledge_read"], clean_failures: [] },
  });
  const said = await run(request, KNOWLEDGE_SCRIPT);
  const meta = said[0].meta as Record<string, unknown>;
  assert.deepEqual(meta[CITE_SOURCES_META], []);
  assert.deepEqual(meta[CITE_DROPPED_META], { not_in_turn: 2, invalid: 0, over_cap: 0 });
});
