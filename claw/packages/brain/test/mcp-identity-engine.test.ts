// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Which servers are called as the session's user, end to end through the real engine and the process's own identity
 * client against a real token endpoint. Three layers name `audience` on the same real MCP server: the platform defaults
 * file, the request's `mcp_servers` and a plugin tool. Only the defaults file is the operator's, so only its server gets
 * the token exchanged for the user; the other two get the token they carry themselves, and never the user's.
 */
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { startWorld, fakeHands, baseRequest } from "./support/platform-defaults-world.js";
import { startPluginWorld, uniqueSession } from "./support/plugin-world.js";
import { startIdentityClient } from "../src/clients/identity.js";

const exchanges: Array<Record<string, string>> = [];
let refuse = false;
const idServer = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    res.setHeader("content-type", "application/json");
    if (req.url !== "/token") { res.writeHead(404); res.end("{}"); return; }
    exchanges.push(Object.fromEntries(new URLSearchParams(raw)));
    if (refuse) { res.writeHead(400); res.end(JSON.stringify({ error: "invalid_grant" })); return; }
    res.end(JSON.stringify({ access_token: `issued-for-user-${exchanges.length}`, token_type: "Bearer", expires_in: 300 }));
  });
});
await new Promise<void>((r) => idServer.listen(0, "127.0.0.1", r));
const idUrl = `http://127.0.0.1:${(idServer.address() as AddressInfo).port}`;
Object.assign(process.env, {
  IDENTITY_CLIENT_ENABLED: "true",
  IDENTITY_ISSUER_URL: idUrl,
  IDENTITY_CLIENT_ID: "claw-brain",
  IDENTITY_CLIENT_SECRET: "brain-secret-sentinel",
  IDENTITY_TOKEN_URL: `${idUrl}/token`,
});
assert.ok(startIdentityClient({ error() {}, warn() {}, info() {} } as never));

const pw = await startPluginWorld();
const asUser = (layer: string, own?: string) => ({
  type: "http",
  url: pw.mcpUrl,
  audience: "pulse-mcp",
  scope: "pulse.mcp",
  ...(own ? { token: own } : {}),
  headers: { "x-layer": layer },
});
const world = await startWorld({ mcp_servers: { pd: asUser("defaults") } });
const { AgentEngine } = await import("../src/agent/engine.js");
test.after(async () => {
  await world.close();
  await pw.close();
  idServer.closeAllConnections();
  await new Promise<void>((r) => idServer.close(() => r()));
});

async function run(over: Record<string, unknown>, events: Array<Record<string, unknown>> = []): Promise<void> {
  world.script([{ text: "done" }]);
  await new AgentEngine().execute(
    baseRequest({ session_id: uniqueSession(), ...over }),
    (async (e: Record<string, unknown>) => { events.push(e); }) as never, undefined, null as never, { attachHands: async () => fakeHands() as never } as never,
  );
}

test("only the defaults file's server receives the token exchanged for the user", async () => {
  pw.mcpHeaders.length = 0;
  exchanges.length = 0;
  await run({ mcp_servers: { req: asUser("request", "request-own-token") } });
  await run({
    plugin_id: 5,
    plugin_tools: [{ id: 17, type: "mcp", name: "plg", config: { mcpServers: { plg: asUser("plugin", "plugin-own-token") } } }],
  });

  const bearers = new Map<string, Set<string>>();
  for (const h of pw.mcpHeaders) {
    const layer = h["x-layer"];
    if (typeof layer !== "string") continue;
    if (!bearers.has(layer)) bearers.set(layer, new Set());
    bearers.get(layer)!.add(String(h.authorization));
  }
  assert.deepEqual([...bearers.keys()].sort(), ["defaults", "plugin", "request"], "every layer's server was contacted");
  assert.ok([...bearers.get("defaults")!].every((b) => /^Bearer issued-for-user-\d+$/.test(b)), "defaults: the user's token");
  assert.deepEqual([...bearers.get("request")!], ["Bearer request-own-token"], "request: its own token, never the user's");
  assert.deepEqual([...bearers.get("plugin")!], ["Bearer plugin-own-token"], "plugin: its own token, never the user's");

  assert.ok(exchanges.length >= 1);
  for (const e of exchanges) {
    assert.equal(e.subject_token, "user_id:u1");
    assert.equal(e.audience, "pulse-mcp");
    assert.equal(e.scope, "pulse.mcp");
  }
});

test("a user without a binding is told so, not that the server is down", async () => {
  refuse = true;
  try {
    const events: Array<Record<string, unknown>> = [];
    const before = world.llmBodies.length;
    await run({ user_id: "unbound-user" }, events);
    assert.ok(!events.some((e) => e.event === "mcp_unavailable"), "a refusal went out as mcp_unavailable");
    const prompt = world.llmBodies.slice(before).join("\n");
    assert.match(prompt, /Not permitted for this user: MCP server\(s\) pd \(/);
    assert.ok(!/Unavailable this turn:[^\]]*\bpd\b/.test(prompt), "the refused server was called unreachable");
  } finally {
    refuse = false;
  }
});
