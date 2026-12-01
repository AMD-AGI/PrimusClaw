// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A reply the connector does not deliver (here one its policy refuses) is logged, counted on the worker's `/metrics` (`personal_agent_outbound_undelivered_total`) and
 * not handed to any queue: the real `buildWorker` through the release gate's test entry, whose recording connector takes sends
 * to its own address only (the gate's connector policy), so a reply to any other service URL is one the connector refuses.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, it } from "node:test";

import { RecordingLogger } from "../../../../test-support/recording-logger.js";
import { RecordingConnector } from "../../../../test-support/recording-connector.js";
import { buildWorker } from "../../src/assembly/worker.js";

let dir: string;
before(() => {
  dir = mkdtempSync(join(tmpdir(), "undelivered-"));
});
after(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
  return typeof address === "object" && address !== null ? address.port : 0;
}

async function counted(metricsPort: number): Promise<number> {
  const text = await (await fetch(`http://127.0.0.1:${String(metricsPort)}/metrics`)).text();
  const line = text.split("\n").find((l) => l.startsWith("personal_agent_outbound_undelivered_total "));
  assert.ok(line, "the series is written");
  return Number(line.split(" ")[1]);
}

it("a reply to a service URL the connector policy refuses is logged and counted, and nothing is queued", async () => {
  const connector = await RecordingConnector.start();
  const port = await freePort();
  const metricsPort = await freePort();
  const logger = new RecordingLogger();
  const worker = await buildWorker(
    {
      TEAMS_ENCRYPTION_KEYS: "x".repeat(43) + "=",
      TEAMS_DB_PATH: join(dir, "state.db"),
      PUBLIC_BASE_URL: "https://claw.example.com",
      CLAW_API_URL: "http://claw.invalid",
      SAFE_API_URL: "http://safe.invalid/api/v1",
      SECRETS_SOURCE: "env",
      TEAMS_GATE_ENTRY: "1",
      GATE_RUN_ID: "undelivered-test",
      TEAMS_GATE_CONNECTOR_URL: connector.url,
      PORT: String(port),
      METRICS_PORT: String(metricsPort),
    },
    () => ({}),
    { logger },
  );
  const running = worker.run();
  const base = `http://127.0.0.1:${String(port)}/gate/v1`;
  try {
    for (
      let i = 0;
      i < 100 &&
      !(await fetch(`${base}/sessions`).then(
        (r) => r.ok,
        () => false,
      ));
      i++
    ) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(await counted(metricsPort), 0, "every series exists before its first event");
    const hello = (serviceUrl: string): Promise<Response> =>
      fetch(`${base}/activity`, {
        method: "POST",
        body: JSON.stringify({
          type: "message",
          id: "m-1",
          text: "hello",
          serviceUrl,
          channelId: "msteams",
          from: { id: "29:a", aadObjectId: "aad-a", name: "Alice" },
          recipient: { id: "28:bot" },
          conversation: { id: "a:1on1", conversationType: "personal", tenantId: "t" },
          locale: "en-US",
        }),
      });
    const answered = await hello("https://smba.trafficmanager.net/emea/"); // (not the recording connector: the gate's policy refuses it)
    assert.deepEqual([answered.status, await answered.json()], [200, { status: "handled" }]); // (completed, not failed)
    const lines = logger
      .dump()
      .split("\n")
      .filter((l) => l.includes("direct send not delivered"));
    assert.ok(lines.length >= 1, logger.dump());
    assert.equal(await counted(metricsPort), lines.length); // (one count for each send that was not delivered)
    // a second copy of the activity (the ingress can queue one twice) is dropped: nothing runs again, nothing is sent again
    const again = await hello("https://smba.trafficmanager.net/emea/");
    assert.deepEqual([again.status, await again.json()], [200, { status: "handled" }]);
    assert.equal(
      logger
        .dump()
        .split("\n")
        .filter((l) => l.includes("direct send not delivered")).length,
      lines.length,
    );
    assert.equal(await counted(metricsPort), lines.length);
    assert.deepEqual(connector.recorder.records, []); // nothing went anywhere else
  } finally {
    await worker.stop();
    await Promise.allSettled([running, connector.close()]);
  }
});
