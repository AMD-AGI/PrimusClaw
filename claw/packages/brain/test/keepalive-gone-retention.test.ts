// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A retained container whose workload no longer exists, as the sweep sees it.
 *
 * A retention used to be released by a live-work read that answers `clear`, and
 * that read needs a container to answer it. When the workload is gone nothing
 * can answer, so the record outlived the thing it protected -- and the sweep did
 * three wrong things with it every minute: the failure path read the
 * retention's key as a session binding, stopped the workload and deleted the
 * projection, the next sweep's `reassertRetentions` put the projection back from
 * the record that was never deleted, and every replica's refresh of that key
 * raced the others on a revision. A loser's conflict was counted as a gap in the
 * census, which marks the shared roster stale and holds every new sandbox claim
 * in the fleet.
 *
 * Driven through `runKeepaliveTickForTest` against a bucket with NATS
 * revision semantics (a delete leaves a tombstone, a write on a moved revision
 * is refused), and with several replicas' sweeps interleaved op by op where the
 * contention is what is under test.
 */
import "./reclaim-single-reading-env.js";
import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { StringCodec, type KV } from "nats";

// Read at import: the value production runs with, so a gone verdict reaches the
// eviction threshold in one sweep and a failing ping needs thirty.
process.env.SANDBOX_KEEPALIVE_FAIL_LIMIT = "30";

const {
  registerSandbox, registeredSandboxCount, resetBackgroundWorkStateForTest,
  runKeepaliveTickForTest, unregisterSandbox,
} = await import("../src/sandbox/keepalive.js");
const { bindSandboxProviders } = await import("../src/sandbox/factory.js");
const { rosterStore } = await import("../src/sandbox/roster-store.js");
const { ledgerKeyForRetention, retentionKey } = await import("../src/sandbox/retain-container.js");
const { latchRosterStale } = await import("../src/sandbox/admission.js");
const { filterToRegExp } = await import("./nats-kv-stub.js");
import type { Roster, RosterConfig } from "../src/sandbox/admission-roster.js";
import type { SandboxProvider } from "../src/sandbox/provider.js";

const sc = StringCodec();
const CONFIG: RosterConfig = {
  ceiling: 8, reconciliationReserve: 2, reclaimHorizonMs: 900_000, replicaId: "replica-a",
};

const GENERATION = "sb-gen-gone";
const KEY = retentionKey(GENERATION);
const LEDGER = ledgerKeyForRetention(KEY);

const retention = (workloadId: string) => JSON.stringify({
  status: "ready", provider: "safe-workload", workloadId, platformKey: "pk", namespace: "ns",
  handsUrl: `http://${workloadId}:9100/mcp`, token: "tok", sandboxName: GENERATION,
  protected: true, reason: "unknown", detail: "exec_unanswered: no such host",
  keepalive: false, idleSince: 0,
});

type Rec = { value: Uint8Array; revision: number; operation: "PUT" | "DEL" };

/**
 * A bucket that behaves like the real one where these tests need it to: one
 * stream-wide sequence, a delete that leaves a readable tombstone, `create` that
 * only takes a key with no live value, and a conditional write or delete that is
 * refused with the server's "wrong last sequence" once the key has moved.
 *
 * `interleave` makes every operation yield first, so replicas running in the same
 * process advance in lockstep and each one's read-then-write straddles the
 * others' writes -- the interleaving three replicas on one timer produce.
 */
function casKv(interleave: boolean) {
  const recs = new Map<string, Rec>();
  let stream = 0;
  const deleted: { key: string; by: "cas" | "plain" }[] = [];
  const written: string[] = [];
  const conflict = (key: string) => Object.assign(
    new Error(`wrong last sequence: ${recs.get(key)?.revision ?? 0}`),
    { api_error: { err_code: 10071 } },
  );
  const turn = async () => { if (interleave) await new Promise((r) => setImmediate(r)); };
  const live = (key: string) => {
    const r = recs.get(key);
    return r && r.operation === "PUT" ? r : null;
  };
  const kv = {
    async get(key: string) {
      await turn();
      const r = recs.get(key);
      return r ? { key, value: r.value, revision: r.revision, operation: r.operation } : null;
    },
    async keys(filter = ">") {
      await turn();
      const re = filterToRegExp(filter);
      const matched = [...recs.keys()].filter((k) => live(k) && re.test(k))
        .sort((a, b) => recs.get(a)!.revision - recs.get(b)!.revision);
      return (async function* () { yield* matched; })();
    },
    async put(key: string, value: Uint8Array) {
      await turn();
      recs.set(key, { value, revision: ++stream, operation: "PUT" });
      written.push(key);
      return stream;
    },
    async create(key: string, value: Uint8Array) {
      await turn();
      if (live(key)) throw conflict(key);
      recs.set(key, { value, revision: ++stream, operation: "PUT" });
      written.push(key);
      return stream;
    },
    async update(key: string, value: Uint8Array, expected: number) {
      await turn();
      if (recs.get(key)?.revision !== expected) throw conflict(key);
      recs.set(key, { value, revision: ++stream, operation: "PUT" });
      written.push(key);
      return stream;
    },
    async delete(key: string, opts?: { previousSeq?: number }) {
      await turn();
      if (opts?.previousSeq !== undefined && recs.get(key)?.revision !== opts.previousSeq) {
        throw conflict(key);
      }
      deleted.push({ key, by: opts?.previousSeq !== undefined ? "cas" : "plain" });
      recs.set(key, { value: new Uint8Array(), revision: ++stream, operation: "DEL" });
    },
  } as unknown as KV;
  return {
    kv,
    deleted,
    written,
    seed(key: string, value: string) {
      recs.set(key, { value: sc.encode(value), revision: ++stream, operation: "PUT" });
    },
    isLive: (key: string) => !!live(key),
    liveKeys: () => [...recs.keys()].filter((k) => live(k)),
  };
}

let restoreProviders: (() => void) | null = null;
let stops: string[];
let state: "running" | "absent" | "terminal";
let pingThrows: Error | null;

/** One provider for every sandbox in a test; `state` is what the control plane says. */
function bindProvider(): void {
  const provider = {
    kind: "safe-workload",
    async get() {
      if (pingThrows) throw pingThrows;
      return { running: state === "running", healthy: state === "running", state };
    },
    async exec() { throw new Error("container is not reachable"); },
    async stop(inst: { id: string }) { stops.push(inst.id); },
  } as unknown as SandboxProvider;
  restoreProviders = bindSandboxProviders({ safeWorkload: provider, agentSandbox: provider });
}

beforeEach(() => {
  stops = [];
  state = "absent";
  pingThrows = null;
  latchRosterStale(false);
  resetBackgroundWorkStateForTest();
  bindProvider();
});

afterEach(() => {
  restoreProviders?.();
  restoreProviders = null;
  unregisterSandbox("sess-local");
  resetBackgroundWorkStateForTest();
});

function replica(
  kv: KV, over: { replicaId?: string } = {},
): Parameters<typeof runKeepaliveTickForTest>[0] {
  return {
    kv,
    // The DAG-handle table is not under test and is unbound in this file.
    releaseDagHandles: async () => {},
    listDagHandles: async () => [],
    countActiveShells: async () => 0,
    roster: { store: rosterStore(kv), config: { ...CONFIG, replicaId: over.replicaId ?? "replica-a" } },
  };
}

async function readRoster(kv: KV): Promise<Roster | null> {
  return (await rosterStore(kv).read())?.roster ?? null;
}

function seedRetention(bucket: ReturnType<typeof casKv>, workloadId = "wl-gone"): void {
  bucket.seed(KEY, retention(workloadId));
  bucket.seed(LEDGER, retention(workloadId));
}

test("a retention whose workload is absent is released: record and projection go and stay gone", async () => {
  const bucket = casKv(false);
  seedRetention(bucket);
  state = "absent";

  await runKeepaliveTickForTest(replica(bucket.kv));

  assert.ok(!bucket.isLive(LEDGER), "the record behind the retention outlived its workload");
  assert.ok(!bucket.isLive(KEY), "the projection outlived its workload");
  assert.deepEqual(stops, [], "there is nothing to stop in a workload that does not exist");

  // The sweep after it must not find anything to put back, which is what the
  // record that was never deleted used to do every minute.
  await runKeepaliveTickForTest(replica(bucket.kv));
  await runKeepaliveTickForTest(replica(bucket.kv));
  assert.ok(!bucket.isLive(KEY), "reassertRetentions put the projection back");
  assert.ok(!bucket.isLive(LEDGER), "the record came back");
});

test("a retention whose workload reached a terminal phase is released the same way", async () => {
  const bucket = casKv(false);
  seedRetention(bucket);
  state = "terminal";

  await runKeepaliveTickForTest(replica(bucket.kv));
  await runKeepaliveTickForTest(replica(bucket.kv));

  assert.ok(!bucket.isLive(LEDGER), "the record behind the retention outlived its workload");
  assert.ok(!bucket.isLive(KEY), "the projection outlived its workload");
});

test("three replicas sweeping one absent retention release it once, and none reports an incomplete census", async () => {
  const bucket = casKv(true);
  seedRetention(bucket);
  state = "absent";

  await Promise.all(["replica-a", "replica-b", "replica-c"].map(
    (replicaId) => runKeepaliveTickForTest(replica(bucket.kv, { replicaId })),
  ));

  assert.ok(!bucket.isLive(LEDGER), "the record was not released");
  assert.ok(!bucket.isLive(KEY), "the projection was not released");
  for (const key of [LEDGER, KEY]) {
    const wins = bucket.deleted.filter((d) => d.key === key);
    assert.equal(wins.length, 1, `${key} was deleted ${wins.length} times; one replica wins the release`);
    assert.equal(wins[0].by, "cas", `${key} was deleted without the revision it was read at`);
  }
  assert.equal((await readRoster(bucket.kv))?.stale, undefined,
    "a replica that lost the release marked the census incomplete, which holds every claim in the fleet");

  // And a later round has nothing left to fight over.
  await Promise.all(["replica-a", "replica-b", "replica-c"].map(
    (replicaId) => runKeepaliveTickForTest(replica(bucket.kv, { replicaId })),
  ));
  assert.equal(bucket.liveKeys().filter((k) => k.includes("retain")).length, 0);
  assert.equal((await readRoster(bucket.kv))?.stale, undefined);
});

test("a refresh that loses its revision to another replica is not a gap in the census", async () => {
  // The workload is fine. Three replicas read the projection at one revision and
  // each re-puts it on that revision, so two lose -- which only says someone else
  // refreshed it in this window, the outcome the loser wanted.
  const bucket = casKv(true);
  seedRetention(bucket, "wl-live");
  state = "running";

  await Promise.all(["replica-a", "replica-b", "replica-c"].map(
    (replicaId) => runKeepaliveTickForTest(replica(bucket.kv, { replicaId })),
  ));

  assert.equal((await readRoster(bucket.kv))?.stale, undefined,
    "a refresh conflict was counted as an incomplete census");
  assert.ok(bucket.isLive(KEY) && bucket.isLive(LEDGER),
    "a retention whose workload is running was released");
  assert.deepEqual(stops, []);
});

test("a retention is never stopped because its ping failed", async () => {
  // Retained containers hold live work. A failing ping on one is the router or
  // the control plane being unreachable, and thirty of them is no evidence that
  // the work inside is over; the failure path used to read the retention's key
  // as a session binding, close it and stop the workload.
  const bucket = casKv(false);
  seedRetention(bucket, "wl-live");
  pingThrows = new Error("router unreachable");

  for (let i = 0; i < 35; i++) await runKeepaliveTickForTest(replica(bucket.kv));

  assert.deepEqual(stops, [], "the workload holding the retained work was stopped");
  assert.ok(bucket.isLive(KEY) && bucket.isLive(LEDGER), "the retention was dropped on a failed ping");
  // And a target that cannot be reached is a target the walk counted: it holds
  // no one else's claim up, however long it stays unreachable.
  assert.equal((await readRoster(bucket.kv))?.stale, undefined,
    "an unreachable retention left the census incomplete");
  assert.ok((await readRoster(bucket.kv))?.entries.some((e) => e.identity === "safe:wl-live"),
    "and it keeps the slot it was counted under");
});

test("two workloads reported gone in one sweep is a control-plane fault, and releases neither retention", async () => {
  // The circuit the failure path already has for sessions applies here too: one
  // 404 is a workload gone, two in one sweep is more likely the control plane.
  const bucket = casKv(false);
  seedRetention(bucket, "wl-gone-1");
  const second = retentionKey("sb-gen-gone-2");
  bucket.seed(second, retention("wl-gone-2"));
  bucket.seed(ledgerKeyForRetention(second), retention("wl-gone-2"));
  state = "absent";

  await runKeepaliveTickForTest(replica(bucket.kv));

  assert.ok(bucket.isLive(KEY) && bucket.isLive(LEDGER), "released on a suppressed verdict");
  assert.ok(bucket.isLive(second) && bucket.isLive(ledgerKeyForRetention(second)));
  assert.deepEqual(stops, []);
  assert.equal((await readRoster(bucket.kv))?.stale, undefined,
    "a suppressed verdict left the census incomplete, which holds every claim in the fleet");
});

test("a retained workload that this replica also has registered is not stopped on a failed ping", async () => {
  // The replica that created the sandbox keeps its registration after the
  // container is retained, and a registration is enrolled before the walk reaches
  // the retention. Failures on that target used to take the ordinary eviction.
  const bucket = casKv(false);
  seedRetention(bucket, "wl-live");
  registerSandbox("sess-local", { provider: "safe-workload", workloadId: "wl-live", platformKey: "pk", namespace: "ns" });
  pingThrows = new Error("router unreachable");

  for (let i = 0; i < 35; i++) await runKeepaliveTickForTest(replica(bucket.kv));

  assert.deepEqual(stops, [], "the retained workload was stopped through the registration that names it");
  assert.ok(bucket.isLive(KEY) && bucket.isLive(LEDGER), "the retention was dropped on a failed ping");
  assert.equal(registeredSandboxCount("sess-local"), 1);
});

test("when that workload is gone the retention goes first and the registration is evicted on the next sweep", async () => {
  const bucket = casKv(false);
  seedRetention(bucket, "wl-live");
  registerSandbox("sess-local", { provider: "safe-workload", workloadId: "wl-live", platformKey: "pk", namespace: "ns" });
  state = "absent";

  await runKeepaliveTickForTest(replica(bucket.kv));
  assert.ok(!bucket.isLive(LEDGER) && !bucket.isLive(KEY), "the retention outlived its workload");
  assert.equal(registeredSandboxCount("sess-local"), 1, "evicted in the same sweep, ahead of the retention");

  await runKeepaliveTickForTest(replica(bucket.kv));
  assert.equal(registeredSandboxCount("sess-local"), 0, "the registration of a gone workload stays for ever");
});

test("a lost revision on a key that an older replica has since written a binding to is still a gap", async () => {
  // During a rollout an older replica writes a session binding under a key that
  // reads as a retention's (a session id that starts with the reserved marker).
  // The conflict then is not someone refreshing the retention, and the workload
  // the key now names is one this walk did not count.
  const bucket = casKv(false);
  seedRetention(bucket, "wl-live");
  state = "running";
  let replaced = false;
  const kv = {
    ...bucket.kv,
    async update(key: string, value: Uint8Array, expected: number) {
      if (key === KEY && !replaced) {
        replaced = true;
        bucket.seed(KEY, JSON.stringify({
          status: "ready", provider: "safe-workload", workloadId: "wl-other", platformKey: "pk",
          namespace: "ns", handsUrl: "http://wl-other:9100/mcp", token: "tok",
        }));
      }
      return bucket.kv.update(key, value, expected);
    },
  } as unknown as KV;

  await runKeepaliveTickForTest(replica(kv));

  assert.ok(replaced, "precondition: the binding was written between the walk's read and the refresh");
  assert.equal((await readRoster(bucket.kv))?.stale?.reason, "incomplete target scan",
    "a refresh that lost to a binding for another workload was read as someone else's refresh");
});

test("a retention an older replica left marked closing is not stopped as a session's closing record", async () => {
  const bucket = casKv(false);
  bucket.seed(LEDGER, retention("wl-live"));
  bucket.seed(KEY, JSON.stringify({ ...JSON.parse(retention("wl-live")), status: "closing" }));
  state = "running";

  await runKeepaliveTickForTest(replica(bucket.kv));
  await runKeepaliveTickForTest(replica(bucket.kv));

  assert.deepEqual(stops, [], "the workload the retention protects was stopped");
  assert.ok(bucket.isLive(KEY) && bucket.isLive(LEDGER), "the retention was removed as a closing record");
});

test("and one whose workload is gone is released like any other", async () => {
  const bucket = casKv(false);
  bucket.seed(LEDGER, retention("wl-gone"));
  bucket.seed(KEY, JSON.stringify({ ...JSON.parse(retention("wl-gone")), status: "closing" }));
  state = "absent";

  await runKeepaliveTickForTest(replica(bucket.kv));

  assert.ok(!bucket.isLive(KEY) && !bucket.isLive(LEDGER), "the retention outlived its workload");
  assert.deepEqual(stops, []);
});
