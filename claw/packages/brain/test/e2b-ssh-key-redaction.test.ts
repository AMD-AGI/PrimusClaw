// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

// A cluster create answers with the cluster's `sshPrivateKey`. No error message
// or log line built from a control-plane body carries that key, whole or cut.

import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import type { ExecuteRequest } from "@claw/protocol";

process.env.E2B_API_URL = "http://e2b.test";
const { e2bErrorText, e2bListByLabels, e2bRedactBody } = await import("../src/sandbox/e2b-client.js");
const { E2bSandboxProvider } = await import("../src/sandbox/e2b-sandbox-provider.js");
const { E2bMultiNodeProvider } = await import("../src/sandbox/multi-node/e2b-provider.js");

/** 64 characters of a PEM body: a fixed, made-up sequence, different on each line. */
function fakeKeyLine(line: number): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  return Array.from({ length: 64 }, (_, i) => alphabet[(i * 7 + line * 13 + i * i * 3) % 64]).join("");
}
const KEY_LINES = Array.from({ length: 3 }, (_, i) => fakeKeyLine(i));
const PEM = [`-----BEGIN OPENSSH ${"PRIVATE"} KEY-----`, ...KEY_LINES, `-----END OPENSSH ${"PRIVATE"} KEY-----`, ""].join("\n");
const PLAIN_KEY = "plain-ssh-key-value-0123456789";

/** Whether `text` carries any part of the key: a BEGIN line, a body line, or the plain value. */
function leak(text: string): string | null {
  if (/PRIVATE KEY/.test(text)) return "PRIVATE KEY";
  for (const line of KEY_LINES) if (text.includes(line.slice(0, 16))) return line.slice(0, 16);
  return text.includes(PLAIN_KEY) ? PLAIN_KEY : null;
}

const resp = (status: number, text: string) => {
  let body: Record<string, unknown> = {};
  try { body = JSON.parse(text) as Record<string, unknown>; } catch { /* raw text */ }
  return { status, body, text };
};

test("e2bRedactBody masks a PEM block, a cut one, and the sshPrivateKey field", () => {
  const cases = [
    PEM,
    JSON.stringify({ sandboxID: "sbx-1", sshPrivateKey: PEM }),
    JSON.stringify({ sshPrivateKey: PEM }).slice(0, 120),
    JSON.stringify({ sshPrivateKey: PLAIN_KEY, other: "kept" }),
    `{"sshPrivateKey": "${PLAIN_KEY}`,
  ];
  for (const text of cases) assert.equal(leak(e2bRedactBody(text)), null, e2bRedactBody(text));
  assert.match(e2bRedactBody(JSON.stringify({ sshPrivateKey: PLAIN_KEY, other: "kept" })), /"other":"kept"/);
  assert.equal(e2bRedactBody("plain refusal"), "plain refusal");
});

test("e2bErrorText carries no key from the raw body or the message", () => {
  const raw = JSON.stringify({ sandboxID: "sbx-1", sshPrivateKey: PEM, cluster: {} });
  assert.equal(leak(e2bErrorText(resp(500, raw))), null, e2bErrorText(resp(500, raw)));
  const plain = JSON.stringify({ sshPrivateKey: PLAIN_KEY });
  assert.equal(leak(e2bErrorText(resp(500, plain))), null, e2bErrorText(resp(500, plain)));
  const msg = JSON.stringify({ reason: "bad", message: `echo ${PEM}` });
  assert.equal(leak(e2bErrorText(resp(400, msg))), null, e2bErrorText(resp(400, msg)));
});

test("a refused or malformed list page carries no key in its error", async () => {
  const body = JSON.stringify({ sshPrivateKey: PEM });
  for (const status of [500, 200]) {
    const fetchImpl = (async () => new Response(body, { status })) as unknown as typeof fetch;
    const err = await e2bListByLabels("k", { a: "b" }, fetchImpl).then(() => null, (e: unknown) => e as Error);
    assert.ok(err, String(status));
    assert.equal(leak(err.message), null, err.message);
  }
});

/** What the logger writes to stdout while `fn` runs (pino writes fd 1 with `fs.write` or `fs.writeSync`). */
async function logsOf(fn: () => Promise<unknown>): Promise<string> {
  const mod = fs as unknown as Record<"write" | "writeSync", (...a: unknown[]) => unknown>;
  const real = { write: mod.write, writeSync: mod.writeSync };
  let out = "";
  const seen = (fd: unknown, data: unknown) => {
    if (fd === 1 && (typeof data === "string" || Buffer.isBuffer(data))) out += String(data);
  };
  mod.write = (...a: unknown[]) => { seen(a[0], a[1]); return real.write(...a); };
  mod.writeSync = (...a: unknown[]) => { seen(a[0], a[1]); return real.writeSync(...a); };
  try {
    await fn();
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally { mod.write = real.write; mod.writeSync = real.writeSync; }
  return out;
}

/** Answer every request with `status` and `body` for the rest of the test. */
function answer(t: TestContext, status: number, body: string): void {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response(body, { status })) as unknown as typeof fetch;
  t.after(() => { globalThis.fetch = original; });
}

test("a refused Hands create carries no key in its failure or its log", async (t) => {
  const params = { sessionId: "s", namespace: "default", image: "img:1", resources: { cpu: "1" }, env: {}, platformKey: "pk" };
  for (const status of [400, 503]) {
    answer(t, status, JSON.stringify({ errorMessage: `refused ${PEM}`, sshPrivateKey: PLAIN_KEY }));
    let err: Error | null = null;
    const logs = await logsOf(async () => {
      err = await new E2bSandboxProvider().create(params).then(() => null, (e: unknown) => e as Error);
    });
    const message = (err as unknown as Error).message;
    assert.equal(leak(message), null, `${status}: ${message}`);
    assert.equal(leak(logs), null, `${status}: ${logs}`);
  }
});

test("a refused cluster create carries no key in its failure", async (t) => {
  const request = {
    session_id: "sess-mn", message_id: "msg-mn", workspace_id: "ws-mn", platform_key: "safe-key",
    prompt: "optimize --nodes 2 --mn-backend rayjob --mn-image img:1",
  } as ExecuteRequest;
  answer(t, 500, JSON.stringify({ sandboxID: "sbx-1", sshPrivateKey: PEM }));
  const err = await new E2bMultiNodeProvider().ensure("sess-mn", request, async () => {})
    .then(() => null, (e: unknown) => e as Error);
  assert.ok(err);
  assert.match(err.message, /HTTP 500/);
  assert.equal(leak(err.message), null, err.message);
});
