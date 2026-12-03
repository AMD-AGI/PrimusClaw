// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Releasing the retention of a workload that no longer exists, as one of
 * several replicas that reached the same verdict.
 *
 * What is pinned is the conditional half of the release: each record is removed
 * at the revision it was read at, a delete that loses decides again from what it
 * re-reads, and nothing that has come to name another workload is removed on the
 * strength of a verdict about this one.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  releaseEndedRetention, retentionKey, retentionLedgerKey, type RetentionStore,
} from "../src/sandbox/retain-container.js";

const KEY = retentionKey("gen-ended");
const LEDGER = retentionLedgerKey("gen-ended");

const ended = JSON.stringify({ workloadId: "wl-ended", protected: true });
const other = JSON.stringify({ workloadId: "wl-other", protected: true });
const namesEnded = (v: unknown) => (v as { workloadId?: string })?.workloadId === "wl-ended";

type Hook = (key: string, revision: number) => void | Promise<void>;

/** Two records with revisions, and a hook that runs between a read and the delete that follows it. */
function store(seed: Record<string, string>, beforeDeleteAt: Hook = () => {}) {
  const map = new Map(Object.entries(seed).map(([k, v]) => [k, { value: v, revision: 7 }] as const));
  const order: string[] = [];
  const s: RetentionStore & { map: typeof map; order: string[] } = {
    map,
    order,
    async read(key) {
      const e = map.get(key);
      return e ? { value: e.value, revision: e.revision } : null;
    },
    async create() { throw new Error("not used"); },
    async replace() { throw new Error("not used"); },
    async delete() { throw new Error("an unconditional delete is not how an ended retention goes"); },
    async deleteAt(key, revision) {
      await beforeDeleteAt(key, revision);
      if (map.get(key)?.revision !== revision) return false;
      map.delete(key);
      order.push(key);
      return true;
    },
  };
  return s;
}

test("both records go, the record first", async () => {
  const s = store({ [KEY]: ended, [LEDGER]: ended });
  assert.equal(await releaseEndedRetention(s, KEY, LEDGER, namesEnded), "released");
  assert.deepEqual(s.order, [LEDGER, KEY], "the projection alone would be restored from the record");
});

test("records another replica already released read as released, and nothing is written", async () => {
  const s = store({});
  assert.equal(await releaseEndedRetention(s, KEY, LEDGER, namesEnded), "already_released");
  assert.deepEqual(s.order, []);
});

test("a delete that loses to a peer's release re-reads and finds the key gone", async () => {
  // Another replica removes each record between this one's read and its delete.
  const s = store({ [KEY]: ended, [LEDGER]: ended }, (key) => { s.map.delete(key); });
  assert.equal(await releaseEndedRetention(s, KEY, LEDGER, namesEnded), "already_released",
    "the loser neither deleted anything nor treated the peer's win as a failure");
  assert.deepEqual(s.order, []);
});

test("a record that was only refreshed meanwhile is removed at its new revision", async () => {
  let refreshed = false;
  const s = store({ [KEY]: ended, [LEDGER]: ended }, (key) => {
    if (key !== LEDGER || refreshed) return;
    refreshed = true;
    s.map.set(key, { value: ended, revision: 8 });
  });
  assert.equal(await releaseEndedRetention(s, KEY, LEDGER, namesEnded), "released");
  assert.deepEqual(s.order, [LEDGER, KEY]);
});

test("a record that now names another workload is left, and so is the projection", async () => {
  const s = store({ [KEY]: ended, [LEDGER]: other });
  assert.equal(await releaseEndedRetention(s, KEY, LEDGER, namesEnded), "not_this_retention");
  assert.deepEqual(s.order, []);
  assert.ok(s.map.has(KEY) && s.map.has(LEDGER));
});

test("a value that cannot be read is not evidence it is this retention", async () => {
  const s = store({ [KEY]: ended, [LEDGER]: "{not json" });
  assert.equal(await releaseEndedRetention(s, KEY, LEDGER, namesEnded), "not_this_retention");
  assert.deepEqual(s.order, []);
});

test("a key that moves under every attempt is left for the next sweep", async () => {
  let revision = 7;
  const s = store({ [KEY]: ended, [LEDGER]: ended }, (key) => {
    if (key === LEDGER) s.map.set(key, { value: ended, revision: ++revision });
  });
  assert.equal(await releaseEndedRetention(s, KEY, LEDGER, namesEnded), "contended");
  assert.deepEqual(s.order, []);
  assert.ok(s.map.has(KEY), "the projection must not go while the record stands");
});
