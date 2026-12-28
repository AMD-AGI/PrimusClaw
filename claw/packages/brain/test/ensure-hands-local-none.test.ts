// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/** With Hands running locally (HANDS_MCP_URL), a run without a sandbox is not given the local one either. */
process.env.HANDS_MCP_URL = "http://127.0.0.1:9100";
process.env.AUTH_INTERNAL_TOKEN = "internal-token-for-tests";

import test from "node:test";
import assert from "node:assert/strict";
import type { KV } from "nats";
import type { ExecuteRequest } from "@claw/protocol";

const { ensureHands } = await import("../src/sandbox/ensure-hands.js");
const { bindHandsKv } = await import("../src/sandbox/registry.js");

test("the local Hands serve a chat turn, and not a run whose sandbox_spec is none", async () => {
  bindHandsKv({} as KV);
  const request = { session_id: "s-1", prompt: "hi" } as unknown as ExecuteRequest;
  assert.equal((await ensureHands("s-1", request, "ak-owner", async () => {})).handsUrl, "http://127.0.0.1:9100");
  await assert.rejects(ensureHands("s-1", { ...request, sandbox_spec: "none" }, "ak-owner", async () => {}), /sandbox_spec='none'/);
});
