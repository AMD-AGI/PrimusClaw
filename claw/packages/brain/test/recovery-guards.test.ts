// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

// Guards that were written but did not guard anything.
//
// Each is small on its own, and each fails silently, which is why none of them
// showed up in a suite that otherwise covers this area well: a kill switch that
// disables a third of a feature, a token check that can only answer no, and a
// throttle keyed on a counter that changes every time.

import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { StringCodec } from "nats";
import { bindDagHandleKvForTest, isValidDagHandleToken } from "../src/sandbox/handles.js";

const sc = StringCodec();
let restore: (() => void) | null = null;

afterEach(() => {
  restore?.();
  restore = null;
});

/** The shape DagHandleMap.create writes: one row per DAG, keyed by handle. */
function handleRow(handles: Record<string, { workload_id: string; token?: string }>) {
  return sc.encode(JSON.stringify(handles));
}

test("a DAG handle token is found one level in, where the map actually writes it", async () => {
  // Read off the top of the value this always answered no, so the fallback for
  // a node whose token lives only in the handle map -- because a sibling owns
  // hands.<sessionId> -- rejected every token it was given.
  restore = bindDagHandleKvForTest({
    async keys() { return (async function* () { yield "dag_handles.root-1"; })(); },
    async get() {
      return { value: handleRow({ build: { workload_id: "wl-1", token: "tok-abc" } }) };
    },
  });

  assert.equal(await isValidDagHandleToken("tok-abc"), true);
});

test("a DAG handle token that belongs to nobody is still rejected", async () => {
  restore = bindDagHandleKvForTest({
    async keys() { return (async function* () { yield "dag_handles.root-1"; })(); },
    async get() {
      return { value: handleRow({ build: { workload_id: "wl-1", token: "tok-abc" } }) };
    },
  });

  assert.equal(await isValidDagHandleToken("tok-other"), false);
});

test("a handle row with no tokens in it does not match an empty-ish token", async () => {
  restore = bindDagHandleKvForTest({
    async keys() { return (async function* () { yield "dag_handles.root-1"; })(); },
    async get() { return { value: handleRow({ build: { workload_id: "wl-1" } }) }; },
  });

  assert.equal(await isValidDagHandleToken("tok-abc"), false);
});
