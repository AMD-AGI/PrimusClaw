// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The real transport against a local server that misbehaves. The deadline is
 * on the whole exchange: a socket idle timeout never fires for a receiver that
 * sends a byte every so often.
 */
import assert from "node:assert/strict";
import net from "node:net";
import test from "node:test";

import { httpTransport } from "../src/notifications/transport.js";

const target = (port: number) => ({
  ok: true as const, url: new URL(`http://127.0.0.1:${port}/hook`), address: "127.0.0.1", family: 4 as const,
});
const listen = (onConn: (s: net.Socket) => void) => new Promise<net.Server>((resolve) => {
  const srv = net.createServer(onConn).listen(0, "127.0.0.1", () => resolve(srv));
});

test("a receiver that trickles bytes without ever finishing its response is cut off at the deadline", async () => {
  const timers: NodeJS.Timeout[] = [];
  const srv = await listen((sock) => {
    sock.on("data", () => {
      // Valid header lines, one at a time, never the blank line that ends them:
      // the socket is never idle for long and the response never completes.
      sock.write("HTTP/1.1 200 OK\r\n");
      timers.push(setInterval(() => sock.write("x-h: v\r\n"), 100));
    });
    sock.on("error", () => {});
  });
  const started = Date.now();
  try {
    await assert.rejects(
      httpTransport({ target: target((srv.address() as net.AddressInfo).port), headers: {}, body: "{}", timeoutMs: 600 }),
      /deadline/,
    );
    const took = Date.now() - started;
    assert.ok(took >= 550 && took < 1500, `cut off after ${took}ms`);
  } finally {
    timers.forEach(clearInterval);
    srv.close();
  }
});

test("a normal receiver gets its status back and a trickled body after the status does not hold the call", async () => {
  const timers: NodeJS.Timeout[] = [];
  const srv = await listen((sock) => {
    sock.on("data", () => {
      sock.write("HTTP/1.1 202 Accepted\r\ncontent-length: 100000\r\n\r\n");
      timers.push(setInterval(() => sock.write("y"), 100));
    });
    sock.on("error", () => {});
  });
  try {
    const code = await httpTransport({ target: target((srv.address() as net.AddressInfo).port), headers: {}, body: "{}", timeoutMs: 2000 });
    assert.equal(code, 202);
  } finally {
    timers.forEach(clearInterval);
    srv.close();
  }
});

/** A receiver that answers every request with `head`, then `body` (and holds the socket open when `hold` is set). */
async function answering(head: string, body: string, hold = false) {
  const srv = await listen((sock) => {
    sock.on("data", () => { sock.write(`${head}\r\n\r\n${body}`); if (!hold) sock.end(); });
    sock.on("error", () => {});
  });
  return { port: (srv.address() as net.AddressInfo).port, close: () => srv.close() };
}
const json = (status: number, body: string, length = Buffer.byteLength(body)) =>
  [`HTTP/1.1 ${status} X`, "content-type: application/json", `content-length: ${length}`, "connection: close"].join("\r\n");

test("asked for it, the receiver's status word in a small 2xx JSON body comes back with the code", async () => {
  const srv = await answering(json(200, '{"status":"held"}'), '{"status":"held"}');
  try {
    const answer = await httpTransport({ target: target(srv.port), headers: {}, body: "{}", timeoutMs: 2000, readStatus: true });
    assert.deepEqual(answer, { code: 200, status: "held" });
    const plain = await httpTransport({ target: target(srv.port), headers: {}, body: "{}", timeoutMs: 2000 });
    assert.equal(plain, 200, "a request that does not ask reads no body and resolves the bare code");
  } finally {
    srv.close();
  }
});

test("a 410's status word comes back too: a receiver says why there is nowhere to go", async () => {
  const body = '{"error":"blocked","status":"blocked"}';
  const srv = await answering(json(410, body), body);
  try {
    const answer = await httpTransport({ target: target(srv.port), headers: {}, body: "{}", timeoutMs: 2000, readStatus: true });
    assert.deepEqual(answer, { code: 410, status: "blocked" });
  } finally {
    srv.close();
  }
});

test("a body over the cap, one that is not JSON, a word that is not a word, or a non-2xx is read as no status", async () => {
  const big = `{"status":"held","pad":"${"x".repeat(2000)}"}`;
  const cases: Array<[string, string, number]> = [
    [json(200, big), big, 200],
    [json(200, "held"), "held", 200],
    [json(200, '{"status":"Held!"}'), '{"status":"Held!"}', 200],
    [json(200, '["held"]'), '["held"]', 200],
    [json(500, '{"status":"held"}'), '{"status":"held"}', 500],
  ];
  for (const [head, body, code] of cases) {
    const srv = await answering(head, body);
    try {
      assert.deepEqual(await httpTransport({ target: target(srv.port), headers: {}, body: "{}", timeoutMs: 2000, readStatus: true }), { code });
    } finally {
      srv.close();
    }
  }
});

test("a 2xx whose body stalls before its end is still a send that succeeded, cut off at the deadline", async () => {
  const srv = await answering(json(200, "", 40), '{"status":', true);
  const started = Date.now();
  try {
    const answer = await httpTransport({ target: target(srv.port), headers: {}, body: "{}", timeoutMs: 600, readStatus: true });
    assert.deepEqual(answer, { code: 200 });
    const took = Date.now() - started;
    assert.ok(took >= 550 && took < 1500, `cut off after ${took}ms`);
  } finally {
    srv.close();
  }
});
