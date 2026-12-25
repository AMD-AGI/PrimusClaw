// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The bucket of the background rows is created with the operator's replica count. Without the option it takes JetStream's default
 * of one replica and keeps it, so the restart of one NATS server interrupts every read and write of a background command's row.
 */
import test from "node:test";
import assert from "node:assert/strict";
import type { JetStreamClient, KvOptions } from "nats";

import { makeKv } from "./nats-kv-stub.js";

// The bucket's own setting: not the deployment-wide one (2), the default in config (3) or JetStream's own (1).
process.env.NATS_REPLICAS = "2";
process.env.BG_HANDLE_ROWS_REPLICAS = "5";

const { initBgHandleRows, bindBgHandleRowsForTest } = await import("../src/sandbox/bg-row-store.js");

test("the bucket is opened with no expiry and the configured replica count", async () => {
  const opens: Array<{ name: string; opts?: Partial<KvOptions> }> = [];
  const js = { views: { kv: async (name: string, opts?: Partial<KvOptions>) => { opens.push({ name, opts }); return makeKv(); } } };
  await initBgHandleRows(js as unknown as JetStreamClient);
  bindBgHandleRowsForTest(null);
  assert.deepEqual(opens, [{ name: "BG_HANDLE_ROWS", opts: { ttl: 0, replicas: 5 } }]);
});
