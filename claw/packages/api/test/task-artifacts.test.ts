// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * A task's artifacts in the object store, and how long they are kept.
 *
 * The store is the real S3 one with the client's `send` stubbed: an object is
 * a stream of chunks, with or without a stated length, so what is asserted is
 * how far it is read.
 *
 *   S1 an artifact is hashed as it streams; one past its limit is not read further, stated length or not
 *   S2 a whole read has the same limits; a missing object is null for both
 *   S3 a listing follows the store's pages under the prefix and stops at its key limit
 *   S4 an artifact is sent with its type and length; a missing one is false, and the route answers it
 *   S5 a deletion deletes each key, one request per key
 *   T1 the retention a row records, and when its artifacts can no longer be read
 *   T2 an expiry pass deletes, then marks; a failed deletion stays held; a lost lease stops the pass
 *   T3 a deletion lists the prefix and deletes what it found; a failure is false, not thrown
 */
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import Fastify from "fastify";

import { deleteStoredObjects, s3ArtifactStore, sendStoredArtifact } from "../src/task-artifacts/store.js";
import { artifactsGone, deleteArtifactsUnder, expireHolds, retentionOf, type RetentionColumns } from "../src/task-artifacts/retention.js";
import type { LeaderLease } from "../src/infra/leader-lock.js";

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

const originalSend = S3Client.prototype.send;
after(() => { S3Client.prototype.send = originalSend; });

/** The stored objects, each as its chunks; `stated` gives the length the store reports, if any. */
let objects: Map<string, { chunks: Buffer[]; stated: boolean }>;
/** Chunks handed out per key, and whether the body was destroyed. */
let pulled: Map<string, number>;
let destroyed: Set<string>;
/** The listing and delete requests, as sent. */
let listed: Array<{ Prefix?: string; ContinuationToken?: string; MaxKeys?: number }>;
let deletedKeys: string[];
/** How many keys one listing page holds. */
const PAGE = 2;

beforeEach(() => {
  objects = new Map();
  pulled = new Map();
  destroyed = new Set();
  listed = [];
  deletedKeys = [];
  S3Client.prototype.send = (async function (command: unknown) {
    if (command instanceof ListObjectsV2Command) {
      const { Prefix, ContinuationToken, MaxKeys } = command.input;
      listed.push({ Prefix, ContinuationToken, MaxKeys });
      const keys = [...objects.keys()].filter((k) => k.startsWith(Prefix ?? "")).sort();
      const start = ContinuationToken ? Number(ContinuationToken) : 0;
      const take = Math.min(PAGE, MaxKeys ?? PAGE);
      const page = keys.slice(start, start + take);
      const next = start + page.length;
      return {
        Contents: page.map((Key) => ({ Key, Size: objects.get(Key)!.chunks.reduce((n, c) => n + c.length, 0) })),
        IsTruncated: next < keys.length,
        ...(next < keys.length ? { NextContinuationToken: String(next) } : {}),
      };
    }
    if (command instanceof DeleteObjectCommand) {
      deletedKeys.push(command.input.Key!);
      return {};
    }
    if (!(command instanceof GetObjectCommand)) throw new Error("unexpected command");
    const key = command.input.Key!;
    const o = objects.get(key);
    if (!o) throw Object.assign(new Error("missing"), { name: "NoSuchKey" });
    let i = 0;
    const body = new Readable({
      highWaterMark: 1,
      read() {
        if (i >= o.chunks.length) { this.push(null); return; }
        pulled.set(key, (pulled.get(key) ?? 0) + 1);
        this.push(o.chunks[i++]);
      },
    });
    const destroy = body.destroy.bind(body);
    body.destroy = ((err?: Error) => { destroyed.add(key); return destroy(err); }) as typeof body.destroy;
    const length = o.chunks.reduce((n, c) => n + c.length, 0);
    return { Body: body, ...(o.stated ? { ContentLength: length } : {}) };
  }) as typeof S3Client.prototype.send;
});

const put = (key: string, chunks: string[], stated = true) => objects.set(key, { chunks: chunks.map((c) => Buffer.from(c)), stated });

test("S1 an artifact is hashed as it streams; one past its limit is not read further, stated length or not", async () => {
  put("a/log", ["pass ", "pass ", "pass\n"]);
  assert.deepEqual(await s3ArtifactStore.digest("a/log", 15), { size: 15, sha256: sha("pass pass pass\n") });

  put("a/big", ["0123456789", "0123456789", "0123456789"]);
  assert.equal(await s3ArtifactStore.digest("a/big", 15), "too_large");
  assert.equal(pulled.get("a/big") ?? 0, 0, "a stated length past the limit reads nothing");
  assert.ok(destroyed.has("a/big"));

  put("a/unstated", Array(6).fill("0123456789"), false);
  assert.equal(await s3ArtifactStore.digest("a/unstated", 15), "too_large");
  assert.ok((pulled.get("a/unstated") ?? 0) <= 3, "reading stops at the chunk that passes the limit");
  assert.ok(destroyed.has("a/unstated"));
});

test("S2 a whole read has the same limits; a missing object is null for both", async () => {
  put("a/result", ["{\"ok\":", "true}\n"]);
  assert.deepEqual(await s3ArtifactStore.get("a/result", 64), Buffer.from("{\"ok\":true}\n"));
  put("a/unstated", Array(6).fill("0123456789"), false);
  assert.equal(await s3ArtifactStore.get("a/unstated", 15), "too_large");
  assert.ok((pulled.get("a/unstated") ?? 0) <= 3);
  assert.equal(await s3ArtifactStore.get("a/none", 64), null);
  assert.equal(await s3ArtifactStore.digest("a/none", 64), null);
});

test("S3 a listing follows the store's pages under the prefix and stops at its key limit", async () => {
  for (const name of ["a", "b", "c", "d", "e"]) put(`p/out/${name}`, ["12"]);
  put("p/in/x", ["1"]);
  put("q/out/a", ["1"]);
  assert.deepEqual(await s3ArtifactStore.list("p/out/", 10), ["a", "b", "c", "d", "e"].map((n) => ({ key: `p/out/${n}`, size: 2 })));
  assert.deepEqual(listed.map((l) => l.ContinuationToken), [undefined, "2", "4"], "every page is asked for");
  listed = [];
  assert.deepEqual((await s3ArtifactStore.list("p/out/", 3)).map((o) => o.key), ["p/out/a", "p/out/b", "p/out/c"]);
  assert.deepEqual(listed.map((l) => l.MaxKeys), [3, 1], "a page asks only for the keys still allowed");
});

test("S4 an artifact is sent with its type and length; a missing one is false, and the route answers it", async () => {
  put("a/patch", ["diff --git ", "a b\n"]);
  const app = Fastify();
  app.get<{ Querystring: { key: string } }>("/x", async (req, reply) => {
    if (!(await sendStoredArtifact(reply, req.query.key, "text/x-diff; charset=utf-8"))) {
      return reply.status(410).send({ ok: false, error: "artifact_gone" });
    }
    return reply;
  });
  const sent = await app.inject({ method: "GET", url: "/x?key=a/patch" });
  assert.equal(sent.statusCode, 200);
  assert.equal(sent.headers["content-type"], "text/x-diff; charset=utf-8");
  assert.equal(sent.headers["content-length"], "15");
  assert.equal(sent.body, "diff --git a b\n");
  const gone = await app.inject({ method: "GET", url: "/x?key=a/none" });
  assert.equal(gone.statusCode, 410);
  await app.close();
});

test("S5 a deletion deletes each key, one request per key", async () => {
  await deleteStoredObjects(["p/out/a", "p/out/b"]);
  assert.deepEqual(deletedKeys, ["p/out/a", "p/out/b"]);
  await deleteStoredObjects([]);
  assert.deepEqual(deletedKeys, ["p/out/a", "p/out/b"]);
});

test("T1 the retention a row records, and when its artifacts can no longer be read", () => {
  const now = new Date("2026-12-24T00:00:00Z");
  const row = (over: Partial<RetentionColumns>): RetentionColumns => ({ retention_state: null, hold_until: null, released_at: null, ...over });
  const held = row({ retention_state: "held", hold_until: "2026-12-31T00:00:00Z" });
  assert.deepEqual(retentionOf(held), { state: "held", hold_until: "2026-12-31T00:00:00Z" });
  assert.equal(artifactsGone(held, now), null);
  const ranOut = row({ retention_state: "held", hold_until: "2026-12-23T00:00:00Z" });
  assert.equal(artifactsGone(ranOut, now), "artifacts_expired", "a hold past its end reads expired before the sweep marks it");
  assert.equal(artifactsGone(row({ retention_state: "expired", hold_until: "2026-12-23T00:00:00Z" }), now), "artifacts_expired");
  const released = row({ retention_state: "released", released_at: "2026-12-22T00:00:00Z" });
  assert.deepEqual(retentionOf(released), { state: "released", released_at: "2026-12-22T00:00:00Z" });
  assert.equal(artifactsGone(released, now), "artifacts_released");
  assert.equal(retentionOf(row({})), null);
  assert.equal(artifactsGone(row({}), now), null);
});

test("T2 an expiry pass deletes, then marks; a failed deletion stays held; a lost lease stops the pass", async () => {
  const events: string[] = [];
  const ops = {
    async deleteArtifacts(r: string) { events.push(`delete ${r}`); return r !== "b"; },
    async markExpired(r: string) { events.push(`mark ${r}`); return r !== "c"; },
  };
  assert.deepEqual(await expireHolds(["a", "b", "c"], ops), { found: 3, expired: 1, failed: 1 });
  assert.deepEqual(events, ["delete a", "mark a", "delete b", "delete c", "mark c"]);

  events.length = 0;
  let lost = false;
  const lease = { lost: () => lost } as unknown as LeaderLease;
  const stopping = { ...ops, async markExpired(r: string) { lost = true; return ops.markExpired(r); } };
  assert.deepEqual(await expireHolds(["a", "b"], stopping, lease), { found: 2, expired: 1, failed: 0 });
  assert.deepEqual(events, ["delete a", "mark a"]);
});

test("T3 a deletion lists the prefix and deletes what it found; a failure is false, not thrown", async () => {
  const deleted: string[] = [];
  const deps = {
    store: { async list(prefix: string, maxKeys: number) { return [`${prefix}x`, `${prefix}y`, `${prefix}z`].slice(0, maxKeys).map((key) => ({ key, size: 1 })); } },
    async deleteObjects(keys: readonly string[]) { deleted.push(...keys); },
  };
  assert.equal(await deleteArtifactsUnder("p/", 2, deps, {}), true);
  assert.deepEqual(deleted, ["p/x", "p/y"]);
  assert.equal(await deleteArtifactsUnder("p/", 2, { ...deps, async deleteObjects() { throw new Error("store unavailable"); } }, {}), false);
});
