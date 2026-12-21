// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Deleting a session used to leave every one of its files in S3.
 *
 * The delete route ran nine cleanup steps and none of them touched object
 * storage; there was no DeleteObject anywhere in the API. The lifecycle rules
 * do not reach workspace objects either -- they match `imports/staging/` by
 * prefix and two tags the workspace uploader never sets -- so "delete my
 * session" left the files there indefinitely. That is invariant I9, and it is
 * a compliance question rather than a tidiness one.
 *
 * What is pinned here is the prefix, because the prefix is the entire safety
 * argument for a bulk delete: it has to match what Brain writes, exactly, and
 * it has to be impossible to widen.
 *
 * The rest of what a delete has to let go of is here too -- the gate lock and
 * the workspace reference -- because they fail the same way the objects do:
 * quietly, against a session that is already gone to every reader, with the
 * recorded cleanup state as the only trace.
 *
 * The deletion's two halves are pinned in session-deletion.test.ts; what is
 * here is what the object half has to get right.
 */
import test, { after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { S3Client, ListObjectsV2Command, DeleteObjectCommand } from "@aws-sdk/client-s3";

import {
  deleteSessionWorkspaceObjects, sessionCheckpointPrefix, sessionGateLockKeys,
  isUsableId, teardownPorts, teardownSession,
} from "../src/sessions/teardown.js";
import { sessionWorkspacePrefix } from "../src/workspace/prefix.js";
import { stubDb, type Answer, type DbStub } from "./support/db-stub.js";

const originalPorts = { ...teardownPorts };
let dbStub: DbStub | null = null;

afterEach(() => {
  Object.assign(teardownPorts, originalPorts);
  dbStub?.restore();
  dbStub = null;
  storeRules = "aws";
});

/** Every collaborator that leaves this process, succeeding, so a test can fail one. */
function harness(answer?: Answer): void {
  dbStub = stubDb(answer);
  teardownPorts.writeTombstones = async () => "written";
  teardownPorts.notifyCleanup = () => true;
  teardownPorts.parkHands = async () => "parked";
  teardownPorts.purgeSessionEvents = async () => {};
  teardownPorts.deleteGateLocks = async () => true;
  teardownPorts.deleteWorkspaceObjects = async () => ({ deleted: 2, failed: 0, complete: true });
  teardownPorts.releaseWorkspaceRefs = async () => "released";
}

/**
 * A database that answers the workspace lookup and refuses the release.
 *
 * Used with the real release wired back in, on purpose: a port replaced by a
 * stub that throws proves the cleanup reports a throw, and the defect was that
 * nothing on this path ever throws -- the lookup catches, and `releaseRef` logs
 * a warn and returns. What has to be pinned is the outcome the real code
 * produces.
 */
const refusingTheRefRelease: Answer = (sql) => {
  if (/claw_workspace_refs SET released_at/.test(sql)) {
    throw new Error("terminating connection due to administrator command");
  }
  if (/^SELECT w\.workspace_id/.test(sql)) return [{ workspace_id: "kws_1" }];
};

test("the prefix matches the one Brain uploads to", () => {
  // Brain builds `users/${userId}/sessions/${sessionId}/` in workspace/s3-uploader.ts.
  // If these two ever disagree the delete addresses an empty prefix, reports
  // success, and leaves every object in place.
  assert.equal(
    sessionWorkspacePrefix("user-42", "sess-abc"),
    "users/user-42/sessions/sess-abc/",
  );
});

test("an absent owner id lands where the writers put it", () => {
  // Brain's callers pass `request.user_id || "default"`, and so do the upload
  // sweeper and the session file routes. Agreeing about this one case is the
  // difference between deleting a session's objects and refusing to name them.
  assert.equal(sessionWorkspacePrefix("", "sess-abc"), "users/default/sessions/sess-abc/");
  // `user_id` is nullable, so a row hands the column over absent as often as
  // blank. Both have to name the same prefix, or a delete addresses one of them
  // and every writer filled the other.
  assert.equal(sessionWorkspacePrefix(null, "sess-abc"), "users/default/sessions/sess-abc/");
});

test("one session's prefix cannot select another's objects", () => {
  // The trailing separator is what stops `sessions/s1` from also matching
  // `sessions/s10`. Deleting by prefix without it takes the neighbours too.
  const prefix = sessionWorkspacePrefix("u", "s1");
  assert.ok(prefix.endsWith("/"));
  assert.equal(sessionWorkspacePrefix("u", "s10").startsWith(prefix), false);
});

test("an id that could widen the prefix is refused", () => {
  // A slash is the dangerous character: an owner id of ".." or a session id
  // carrying a path segment turns a scoped delete into a broader one, and
  // nothing downstream would notice -- ListObjectsV2 would simply return more.
  assert.equal(isUsableId("../.."), false);
  assert.equal(isUsableId("users/other"), false);
  assert.equal(isUsableId(""), false);
  assert.equal(isUsableId(undefined), false);
  assert.equal(isUsableId(null), false);
  assert.equal(isUsableId("dev-user"), true);
  assert.equal(isUsableId("byok-0123456789abcdef"), true);
});

test("the gate lock a delete drops is the one the run actually holds", () => {
  // The gate was rekeyed onto the workspace, and the teardown went on deleting
  // `lock.<sid>` -- a key that no longer exists on a default deployment, so the
  // step deleted nothing while the lock left behind kept every reader of it
  // believing a run was still alive on those files.
  assert.deepEqual(sessionGateLockKeys("s-1", "kws_1"), ["lock.ws.kws_1", "lock.s-1"]);
  // The session key stays in the union rather than replacing it: RUN_GATE_KEY
  // can be set back to `session`, and a message from an API too old to bind
  // workspaces falls back to it, so during a rollout both are in use.
  assert.deepEqual(sessionGateLockKeys("s-1", undefined), ["lock.s-1"],
    "a session that never had a workspace can only have taken the old key");
});

test("a workspace reference that could not be released is reported", async () => {
  // The one step of the cleanup no later pass reaches on its own: a deleted
  // session is never dispatched to again, so it never releases anything again,
  // and a live reference outranks every signal the collector has. Swallowed,
  // the row would be recorded as cleaned up while the files it was about waited
  // on the idle sweep nobody knew to expect.
  harness(refusingTheRefRelease);
  teardownPorts.releaseWorkspaceRefs = originalPorts.releaseWorkspaceRefs;

  const incomplete = await teardownSession({ sessionId: "s-1", ownerId: "u-1", platformKey: "k" });

  assert.deepEqual(incomplete, ["workspace_refs"]);
  // The backoff write specifically: the commit writes a schedule of its own, so
  // a looser pattern would match a deletion whose outcome was never recorded.
  assert.ok(dbStub?.ran(/cleanup_next_at = NOW\(\) \+ \(\s*LEAST/),
    "the sweeper coming back is the only thing that finishes this");
});

test("a session that held no reference is not reported as a failure", async () => {
  // The lookup missing and the release failing are the same silence from here,
  // and reporting them alike would make every session that predates workspaces
  // an unfinished cleanup -- which is how a pending set stops being alertable.
  harness();
  teardownPorts.releaseWorkspaceRefs = originalPorts.releaseWorkspaceRefs;

  assert.deepEqual(
    await teardownSession({ sessionId: "s-1", ownerId: "u-1", platformKey: "k" }),
    [],
  );
});

test("a release that lands is not reported either", async () => {
  harness((sql) => (/^SELECT w\.workspace_id/.test(sql) ? [{ workspace_id: "kws_1" }] : []));
  teardownPorts.releaseWorkspaceRefs = originalPorts.releaseWorkspaceRefs;

  assert.deepEqual(
    await teardownSession({ sessionId: "s-1", ownerId: "u-1", platformKey: "k" }),
    [],
  );
});

test("the files are released with no retention lease of their own", async () => {
  // The lease is for files that might still be wanted -- an accidental delete,
  // a download in progress -- and this is the deliberate delete whose S3 copy
  // the step before this one has already removed. A week's lease here would
  // leave the two copies of the same workspace disagreeing by a week.
  harness();
  const asked: unknown[] = [];
  teardownPorts.releaseWorkspaceRefs = async (_sid, opts) => {
    asked.push(opts?.retentionDays);
    return "released";
  };

  await teardownSession({ sessionId: "s-1", ownerId: "u-1", platformKey: "k" });

  assert.deepEqual(asked, [0]);
});

test("the gate locks are dropped after the run rows are closed", async () => {
  // The delete is not holder-checked and cannot be -- the API never holds these
  // locks -- and a run still unwinding fails its next CAS renewal against the
  // revision this bump leaves. What the position buys is that a worker coming
  // back for one of these runs reads a row that is already terminal, and it is
  // now structural: the rows are closed by the transaction, and the locks are
  // dropped by the cleanup that only runs once it has committed.
  const order: string[] = [];
  harness((sql) => { if (/status = 'cancelled'/.test(sql)) order.push("close_runs"); });
  teardownPorts.deleteGateLocks = async () => { order.push("locks"); return true; };

  await teardownSession({ sessionId: "s-1", ownerId: "u-1", platformKey: "k" });

  assert.deepEqual(order, ["close_runs", "locks"]);
});

test("refusing an id is a failure, not an empty workspace", async () => {
  // The refusal and a session that genuinely has no files are the same two
  // numbers, so reporting counts here reads as success: the caller records
  // nothing incomplete and hides the session, and every object of a deleted
  // session stays in the bucket with only a warn line to say so.
  await assert.rejects(
    () => deleteSessionWorkspaceObjects("users/other", "sess-abc"),
    /unusable id/,
  );
  await assert.rejects(() => deleteSessionWorkspaceObjects("u", ""), /unusable id/);
});

/**
 * Intercept the SDK rather than the module's private client, so the prefix under
 * test is the one that reaches S3.
 */
const originalSend = S3Client.prototype.send;
after(() => { S3Client.prototype.send = originalSend; });

/**
 * How the fake store treats `StartAfter` when it meets a common prefix.
 *
 * `aws` is what the API reference says S3 does: a common prefix is left out of
 * the result when it is not lexicographically greater than `StartAfter`, so
 * starting after `p/` drops `p/` and everything rolled up into it. The other is
 * what some S3-compatible stores have been reported to do: filter the keys by
 * `StartAfter` first and roll up what is left, so starting after `p/` lists the
 * keys under `p/` again, summarised as `p/`. A walk that pages with `StartAfter`
 * has to be right on both, which is why the tests that cross a page boundary at
 * a directory run on each.
 */
type StoreRules = "aws" | "rollup-first";
let storeRules: StoreRules = "aws";

/** Order two keys as S3 does, by their UTF-8 bytes; a JS string compare orders some Unicode keys differently. */
const byBytes = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));

/**
 * Answer one ListObjectsV2 request the way S3 does: everything under the
 * prefix without a delimiter, or the direct children -- objects and the
 * common prefixes that stand for the directories below -- with one. Paginated
 * by `MaxKeys` over the merged entries in UTF-8 byte order. `StartAfter` is
 * exclusive; see {@link StoreRules} for what it does to a common prefix. The
 * continuation token is handed out and not honoured, so a caller that follows
 * it is re-reading its first page rather than being served the next.
 */
function listLevel(
  objects: string[],
  input: { Prefix?: string; Delimiter?: string; MaxKeys?: number; StartAfter?: string },
): {
  Contents: Array<{ Key: string }>;
  CommonPrefixes: Array<{ Prefix: string }>;
  IsTruncated: boolean;
  NextContinuationToken?: string;
} {
  const { Prefix = "", Delimiter, MaxKeys = 1000, StartAfter } = input;
  const after = (entry: string): boolean => StartAfter === undefined || byBytes(entry, StartAfter) > 0;
  const entries = new Map<string, "key" | "prefix">();
  for (const key of objects) {
    if (!key.startsWith(Prefix)) continue;
    const cut = Delimiter ? key.indexOf(Delimiter, Prefix.length) : -1;
    if (cut >= 0) {
      const common = key.slice(0, cut + Delimiter!.length);
      // `aws` filters the prefix itself; `rollup-first` filters the key under it.
      if (storeRules === "aws" ? after(common) : after(key)) entries.set(common, "prefix");
    } else if (after(key)) {
      entries.set(key, "key");
    }
  }
  const sorted = [...entries.keys()].sort(byBytes);
  const page = sorted.slice(0, MaxKeys);
  const truncated = sorted.length > page.length;
  return {
    Contents: page.filter((e) => entries.get(e) === "key").map((Key) => ({ Key })),
    CommonPrefixes: page.filter((e) => entries.get(e) === "prefix").map((P) => ({ Prefix: P })),
    IsTruncated: truncated,
    NextContinuationToken: truncated ? `token:${page[page.length - 1]}` : undefined,
  };
}

function stubS3(
  objects: string[],
  onList?: () => Promise<void>,
  onDelete?: (key: string) => Promise<void>,
): {
  listed: string[];
  deleted: string[];
  clients: S3Client[];
} {
  const listed: string[] = [];
  const deleted: string[] = [];
  const clients: S3Client[] = [];
  S3Client.prototype.send = (async function (this: S3Client, command: unknown) {
    clients.push(this);
    if (command instanceof ListObjectsV2Command) {
      const prefix = command.input.Prefix ?? "";
      listed.push(prefix);
      await onList?.();
      return listLevel(objects.filter((k) => !deleted.includes(k)), command.input);
    }
    if (command instanceof DeleteObjectCommand) {
      await onDelete?.(command.input.Key ?? "");
      deleted.push(command.input.Key ?? "");
      return {};
    }
    throw new Error("unexpected S3 command");
  }) as typeof S3Client.prototype.send;
  return { listed, deleted, clients };
}

/** The timeouts a client was built with. A client built without them has none. */
async function handlerTimeouts(client: S3Client): Promise<{
  connectionTimeout?: number;
  requestTimeout?: number;
  throwOnRequestTimeout?: boolean;
}> {
  const handler = client.config.requestHandler as unknown as {
    configProvider: Promise<{
      connectionTimeout?: number;
      requestTimeout?: number;
      throwOnRequestTimeout?: boolean;
    }>;
  };
  return await handler.configProvider;
}

test("a session with no owner id is deleted where its files were written", async () => {
  // Every writer resolves a blank `user_id` to `default` -- the upload sweeper,
  // the session file routes, and Brain's uploader through what its callers pass.
  // This one interpolated the blank straight in and then refused it as unusable,
  // so the delete reported `workspace_objects` incomplete, hid the session
  // anyway, and left every object of it in the bucket: the compliance hole this
  // module exists to close, reached through the one owner id nobody tests with.
  const s3 = stubS3(["users/default/sessions/sess-abc/workspace/main.py"]);

  const { deleted, failed } = await deleteSessionWorkspaceObjects("", "sess-abc");

  const roots = ["users/default/sessions/sess-abc/", "checkpoints/default/sess-abc/"];
  assert.deepEqual(
    s3.listed.filter((p) => roots.includes(p)),
    roots,
    "the fallback has to reach both prefixes a session's objects are written under",
  );
  assert.ok(s3.listed.every((p) => roots.some((r) => p.startsWith(r))),
    "nothing outside the session's two prefixes is listed");
  assert.deepEqual(s3.deleted, ["users/default/sessions/sess-abc/workspace/main.py"]);
  assert.equal(deleted, 1);
  assert.equal(failed, 0);
});

test("a long run's checkpoint copy goes with the session", async () => {
  // The in-flight checkpoint is a whole copy of /workspace, written every half
  // hour by any run past thirty minutes, and it is filed outside the session
  // prefix so that the restore and the archive cannot rehydrate it. That is also
  // why the delete used to walk straight past it: a deleted session left one
  // complete copy of its workspace per long run in the bucket, indefinitely,
  // which is the hole this module says it closes.
  const s3 = stubS3([
    "users/u-1/sessions/sess-abc/workspace/main.py",
    "checkpoints/u-1/sess-abc/msg-1/inflight/main.py",
    "checkpoints/u-1/sess-abc/msg-2/inflight/main.py",
    // A neighbour that must not be caught by either prefix.
    "checkpoints/u-1/sess-abcdef/msg-1/inflight/main.py",
  ]);

  const { deleted, failed } = await deleteSessionWorkspaceObjects("u-1", "sess-abc");

  assert.deepEqual(s3.deleted, [
    "users/u-1/sessions/sess-abc/workspace/main.py",
    "checkpoints/u-1/sess-abc/msg-1/inflight/main.py",
    "checkpoints/u-1/sess-abc/msg-2/inflight/main.py",
  ]);
  assert.equal(deleted, 3);
  assert.equal(failed, 0);
});

test("a walk that runs out of budget says so instead of reporting an empty prefix", async () => {
  // Nothing deleted and nothing failed is also what a session with no files
  // looks like, so a walk that stopped early has to be distinguishable from one
  // that finished: on the wrong answer the caller records the cleanup as done
  // and every object left behind stays in the bucket for good.
  const s3 = stubS3(["users/u-1/sessions/sess-abc/workspace/main.py"]);

  const outcome = await deleteSessionWorkspaceObjects("u-1", "sess-abc", Date.now() - 1);

  assert.equal(outcome.complete, false);
  assert.deepEqual(s3.listed, [], "a walk past its deadline does not start one more listing");
});

test("the budget is honoured inside a page, not only between prefixes", async (t) => {
  // A thousand-key page deleted unconditionally is how an inline request spends
  // minutes after its budget, overlapping the sweeper that thought it owned the
  // rest. Stopping at a delete-batch boundary is still resumable: the next
  // attempt lists from the start and the keys already gone are not returned.
  //
  // The deadline is an epoch time, so the clock here is the test's own. A real
  // few-millisecond budget is spent by a runner that deschedules this process
  // between computing the deadline and starting the first batch, and the walk
  // then stops at its first check having deleted nothing: the property pinned
  // is "a batch that started finishes, the next one does not", which no amount
  // of waiting can establish and no amount of starvation can break.
  let now = 1_700_000_000_000;
  t.mock.method(Date, "now", () => now);
  const keys = Array.from({ length: 40 }, (_, i) => `users/u-1/sessions/sess-abc/f${i}`);
  // Deleting is what spends the budget: the first delete of the first batch
  // moves the clock past the deadline, and every other delete of that batch is
  // already in flight.
  const s3 = stubS3(keys, undefined, async () => { now += 10; });

  const outcome = await deleteSessionWorkspaceObjects("u-1", "sess-abc", now + 5);

  assert.equal(outcome.deleted, 16, "one batch starts before the clock is checked again");
  assert.equal(outcome.complete, false);
  assert.equal(s3.deleted.length, 16);
});

test("the checkpoint prefix matches the one Brain writes", () => {
  // Brain builds `checkpoints/${userId}/${sessionId}/${messageId}/inflight/` in
  // tasks/runner.ts, from `request.user_id || "default"`. One level up covers
  // every run of the session; disagreeing about the segments above it makes this
  // delete address nothing and report success.
  assert.equal(sessionCheckpointPrefix("user-42", "sess-abc"), "checkpoints/user-42/sess-abc/");
  assert.equal(sessionCheckpointPrefix("", "sess-abc"), "checkpoints/default/sess-abc/");
  const prefix = sessionCheckpointPrefix("u", "s1");
  assert.equal(sessionCheckpointPrefix("u", "s10").startsWith(prefix), false);
});

test("the delete cannot wait on the object store for ever", async () => {
  // This runs inside a request handler and now walks two prefixes, and its client
  // was built without any of the three bounds the upload sweeper's has. An
  // endpoint that accepts the connection and then stops answering leaves the
  // request pending for the life of the process, with the session already
  // tombstoned and its sandbox destroyed.
  const s3 = stubS3(["users/u-1/sessions/sess-abc/workspace/main.py"]);

  await deleteSessionWorkspaceObjects("u-1", "sess-abc");

  const timeouts = await handlerTimeouts(s3.clients[0]);
  assert.equal(timeouts.connectionTimeout, 5_000);
  assert.equal(timeouts.requestTimeout, 30_000);
  assert.equal(timeouts.throwOnRequestTimeout, true,
    "requestTimeout on its own only warns, and the call goes on hanging");
});

test("resolving the blank owner does not resolve a dangerous one", async () => {
  // The fallback is for an id that is merely absent. An id shaped like a path is
  // still the one thing the prefix cannot survive, and is refused before any
  // request goes out.
  const s3 = stubS3(["users/default/sessions/sess-abc/workspace/main.py"]);

  await assert.rejects(
    () => deleteSessionWorkspaceObjects("users/other", "sess-abc"),
    /unusable id/,
  );
  assert.deepEqual(s3.listed, [], "a refusal that listed anything has already widened the delete");
});

/** The error the SDK raises when a request outlasts its `requestTimeout`. */
function requestTimedOut(requestTimeoutMs: number): Error {
  const err = new Error(`a request has exceeded the configured ${requestTimeoutMs} ms requestTimeout.`);
  err.name = "TimeoutError";
  return err;
}

/**
 * A store whose listing takes longer the more keys a page holds, as MinIO's
 * does: it answers a listing by reading each object's metadata off its drives.
 * A page that would outlast the client's own request timeout fails the way the
 * SDK fails it, with nothing listed -- which is what the configured timeout does
 * to such a request on a real endpoint.
 */
function stubSlowListingS3(
  objects: string[],
  msPerKey: number,
  requestTimeoutMs: number,
): { pages: Array<number | undefined>; deleted: string[] } {
  const remaining = new Set(objects);
  const pages: Array<number | undefined> = [];
  const deleted: string[] = [];
  S3Client.prototype.send = (async function (this: S3Client, command: unknown) {
    if (command instanceof ListObjectsV2Command) {
      const { MaxKeys } = command.input;
      pages.push(MaxKeys);
      // The API's own default when a request names no page size.
      const asked = MaxKeys ?? 1000;
      if (asked * msPerKey >= requestTimeoutMs) throw requestTimedOut(requestTimeoutMs);
      return listLevel([...remaining], { ...command.input, MaxKeys: asked });
    }
    if (command instanceof DeleteObjectCommand) {
      const key = command.input.Key ?? "";
      remaining.delete(key);
      deleted.push(key);
      return {};
    }
    throw new Error("unexpected S3 command");
  }) as typeof S3Client.prototype.send;
  return { pages, deleted };
}

test("a workspace larger than one page is deleted on a store that lists slowly", async () => {
  // Measured on a production MinIO: 1000 keys in 45-48 s, so a page of the
  // API's default size outlasted the client's thirty-second timeout. Every
  // cleanup of a session with more files than that failed on its first
  // listing, deleted nothing, and failed the same way on every retry -- the
  // row stayed pending for good, the stuck report fired every pass, and the
  // files of a deleted session stayed in the bucket.
  const probe = stubS3([]);
  await deleteSessionWorkspaceObjects("u-1", "sess-probe");
  const { requestTimeout } = await handlerTimeouts(probe.clients[0]);
  assert.ok(requestTimeout && requestTimeout > 0, "the client has a request timeout to fit inside");

  const keys = Array.from({ length: 1_250 }, (_, i) =>
    `users/u-1/sessions/sess-abc/workspace/f${String(i).padStart(4, "0")}`);
  const s3 = stubSlowListingS3(keys, 48, requestTimeout);

  const outcome = await deleteSessionWorkspaceObjects("u-1", "sess-abc");

  assert.equal(outcome.failed, 0);
  assert.equal(outcome.complete, true);
  assert.equal(outcome.deleted, keys.length, "every object of the workspace is gone");
  assert.deepEqual(new Set(s3.deleted), new Set(keys));
  assert.ok(s3.pages.length > 2, "the walk follows the pages of a listing");
  for (const maxKeys of s3.pages) {
    assert.ok(maxKeys !== undefined && maxKeys * 48 < requestTimeout,
      `every listing asks for a page the store can answer inside the timeout (asked ${maxKeys})`);
  }
});

/**
 * A store whose every listing costs what the walk behind it costs, as MinIO's does.
 *
 * MinIO answers a listing out of a metadata cache it fills by walking the
 * drives, and a listing that has to fill it waits for the cache's first block,
 * which is thousands of entries -- so a recursive listing of a prefix holding
 * fewer than that does not come back until the whole subtree has been read,
 * however few keys the request asked for. A listing with a delimiter walks one
 * level. Pages are followed with `StartAfter`, each a fresh listing, so none of
 * them is cheaper than the first.
 */
function stubWalkingListingS3(
  objects: string[],
  msPerEntryWalked: number,
  requestTimeoutMs: number,
): { listings: Array<{ prefix: string; delimiter?: string; ms: number }>; deleted: string[] } {
  const remaining = new Set(objects);
  const listings: Array<{ prefix: string; delimiter?: string; ms: number }> = [];
  const deleted: string[] = [];
  S3Client.prototype.send = (async function (this: S3Client, command: unknown) {
    if (command instanceof ListObjectsV2Command) {
      const { Prefix = "", Delimiter } = command.input;
      const level = listLevel([...remaining], { ...command.input, MaxKeys: Number.MAX_SAFE_INTEGER });
      const walked = Delimiter
        ? level.Contents.length + level.CommonPrefixes.length
        : [...remaining].filter((k) => k.startsWith(Prefix)).length;
      const ms = walked * msPerEntryWalked;
      listings.push({ prefix: Prefix, delimiter: Delimiter, ms });
      if (ms >= requestTimeoutMs) throw requestTimedOut(requestTimeoutMs);
      return listLevel([...remaining], command.input);
    }
    if (command instanceof DeleteObjectCommand) {
      const key = command.input.Key ?? "";
      remaining.delete(key);
      deleted.push(key);
      return {};
    }
    throw new Error("unexpected S3 command");
  }) as typeof S3Client.prototype.send;
  return { listings, deleted };
}

test("a deep workspace is deleted on a store whose first page costs the whole walk", async () => {
  // Measured on the production MinIO for a deleted session that
  // stayed pending: 4,470 objects in 978 directories, thirteen deep. Its first
  // hundred-key page took 161 s -- the whole subtree, not the page -- so every
  // cleanup timed out on its first listing three times over, deleted nothing,
  // and the stuck report fired every minute. Walked a directory at a time the
  // same prefix took 979 listings, none over 7.5 s.
  const probe = stubS3([]);
  await deleteSessionWorkspaceObjects("u-1", "sess-probe");
  const { requestTimeout } = await handlerTimeouts(probe.clients[0]);
  assert.ok(requestTimeout && requestTimeout > 0, "the client has a request timeout to fit inside");

  const keys: string[] = [];
  for (let a = 0; a < 20; a++) {
    for (let b = 0; b < 15; b++) {
      for (let c = 0; c < 15; c++) {
        keys.push(`users/u-1/sessions/sess-abc/workspace/repo/d${a}/e${b}/f${c}.ts`);
      }
    }
  }
  // A neighbour whose name extends this session's: never listed, never deleted.
  keys.push("users/u-1/sessions/sess-abcdef/workspace/keep.ts");
  const s3 = stubWalkingListingS3(keys, 36, requestTimeout);

  const outcome = await deleteSessionWorkspaceObjects("u-1", "sess-abc");

  assert.equal(outcome.failed, 0);
  assert.equal(outcome.complete, true);
  assert.equal(outcome.deleted, keys.length - 1, "every object of the workspace is gone");
  assert.ok(!s3.deleted.includes("users/u-1/sessions/sess-abcdef/workspace/keep.ts"));
  for (const listing of s3.listings) {
    assert.ok(listing.ms < requestTimeout,
      `every listing fits inside the request timeout (${listing.prefix} took ${listing.ms} ms)`);
    assert.ok(listing.prefix.startsWith("users/u-1/sessions/sess-abc/")
      || listing.prefix.startsWith("checkpoints/u-1/sess-abc/"),
      `nothing outside the session's prefixes is listed (${listing.prefix})`);
  }
});

test("a walk stopped by its deadline has deleted what it reached, so the next one goes further", async (t) => {
  // The sweeper gives a pass half a tick. A directory walk that stops there
  // must have deleted something -- otherwise the cleanup reports no progress
  // and backs off, which is the stuck row again by another route -- and the
  // next pass, listing from the top, must find less than the last one did.
  let now = 1_700_000_000_000;
  t.mock.method(Date, "now", () => now);
  const keys: string[] = [];
  for (let a = 0; a < 10; a++) {
    for (let c = 0; c < 20; c++) keys.push(`users/u-1/sessions/sess-abc/workspace/d${a}/f${c}`);
  }
  const s3 = stubWalkingListingS3(keys, 0, 30_000);
  const realSend = S3Client.prototype.send;
  S3Client.prototype.send = (async function (this: S3Client, command: unknown) {
    if (command instanceof ListObjectsV2Command) now += 100;
    return realSend.call(this, command as never);
  }) as typeof S3Client.prototype.send;

  const passes: number[] = [];
  for (let pass = 0; pass < 50 && s3.deleted.length < keys.length; pass++) {
    const outcome = await deleteSessionWorkspaceObjects("u-1", "sess-abc", now + 350);
    passes.push(outcome.deleted);
    if (!outcome.complete) assert.ok(outcome.deleted > 0, `pass ${pass} stopped having deleted nothing`);
  }
  assert.equal(new Set(s3.deleted).size, keys.length, "the passes together delete everything");
  assert.ok(passes.length > 1, "the deadline did cut the walk short");
});

test("a level holding only directories, pages of them, does not use up a pass before a delete", async (t) => {
  // Listing every page of such a level before descending spends the pass on
  // listings and stops with nothing deleted -- recorded as no progress, so
  // the cleanup backs off and every later pass does the same. The walk has to
  // reach a file after one listing per level.
  let now = 1_700_000_000_000;
  t.mock.method(Date, "now", () => now);
  const keys: string[] = [];
  for (let a = 0; a < 500; a++) keys.push(`users/u-1/sessions/sess-abc/d${String(a).padStart(3, "0")}/f`);
  const s3 = stubWalkingListingS3(keys, 0, 30_000);
  const realSend = S3Client.prototype.send;
  S3Client.prototype.send = (async function (this: S3Client, command: unknown) {
    if (command instanceof ListObjectsV2Command) now += 100;
    return realSend.call(this, command as never);
  }) as typeof S3Client.prototype.send;

  const outcome = await deleteSessionWorkspaceObjects("u-1", "sess-abc", now + 450);

  assert.equal(outcome.complete, false);
  assert.ok(outcome.deleted > 0, "a pass that stopped on the clock had deleted something");
  assert.equal(s3.deleted.length, outcome.deleted);
});

/** Every key of a flat directory, named so that they sort in the order they are made. */
function flatKeys(dir: string, count: number): string[] {
  return Array.from({ length: count }, (_, i) => `${dir}f${String(i).padStart(3, "0")}`);
}

const WORKSPACE = "users/u-1/sessions/sess-abc/workspace/";

/**
 * A store that stops answering part way through, the way the production one did.
 *
 * Two ways, because the walk has two kinds of call. A listing carrying a
 * continuation token hangs from its second use on -- the third page of a
 * directory, which is where production hung -- and a listing can be made to
 * hang by its place in the walk; a delete can be made to hang by its key. A hung
 * call settles only when the caller's signal aborts it, as the SDK's does, or,
 * so that a walk that never sets one ends the test instead of hanging it, when
 * `capMs` passes, which stands in for the client's own thirty-second timeout.
 */
function stubStallingS3(
  objects: string[],
  stall: { onToken?: boolean; onListing?: number; onKey?: string; capMs: number },
): { requests: Array<{ token?: string; startAfter?: string }>; deleted: string[]; stalled: number } {
  const remaining = new Set(objects);
  const state = {
    requests: [] as Array<{ token?: string; startAfter?: string }>,
    deleted: [] as string[],
    stalled: 0,
  };
  let tokenRequests = 0;
  let listings = 0;
  const hang = (signal?: AbortSignal): Promise<never> => {
    state.stalled += 1;
    return new Promise<never>((_, reject) => {
      const cap = setTimeout(() => reject(requestTimedOut(stall.capMs)), stall.capMs);
      signal?.addEventListener("abort", () => {
        clearTimeout(cap);
        const err = new Error("Request aborted");
        err.name = "AbortError";
        reject(err);
      }, { once: true });
    });
  };
  S3Client.prototype.send = (async function (
    this: S3Client, command: unknown, options?: { abortSignal?: AbortSignal },
  ) {
    if (command instanceof ListObjectsV2Command) {
      const { ContinuationToken, StartAfter } = command.input;
      state.requests.push({ token: ContinuationToken, startAfter: StartAfter });
      listings += 1;
      if (stall.onListing === listings) return hang(options?.abortSignal);
      if (ContinuationToken !== undefined) {
        tokenRequests += 1;
        if (stall.onToken && tokenRequests >= 2) return hang(options?.abortSignal);
        // A token resumes after the last entry the previous page returned.
        const entry = ContinuationToken.slice("token:".length);
        const after = entry.endsWith("/") ? `${entry}\u{10FFFF}` : entry;
        return listLevel([...remaining], { ...command.input, StartAfter: after });
      }
      return listLevel([...remaining], command.input);
    }
    if (command instanceof DeleteObjectCommand) {
      const key = command.input.Key ?? "";
      if (stall.onKey === key) return hang(options?.abortSignal);
      remaining.delete(key);
      state.deleted.push(key);
      return {};
    }
    throw new Error("unexpected S3 command");
  }) as typeof S3Client.prototype.send;
  return state;
}

test("a wide directory is paged with StartAfter, because the token hangs on its third page", async () => {
  // Measured on production: a directory of a few hundred objects listed its
  // first two pages and then never answered the third, when asked with the
  // continuation token the store had returned -- thirty seconds, three times --
  // while the same directory listed with StartAfter, page by page, never
  // stalled. The session's objects were all deletable and the cleanup could not
  // reach them, so the row failed on every pass.
  const keys = flatKeys(WORKSPACE, 450);
  const s3 = stubStallingS3(keys, { onToken: true, capMs: 300 });

  const outcome = await deleteSessionWorkspaceObjects("u-1", "sess-abc");

  assert.equal(outcome.failed, 0);
  assert.equal(outcome.complete, true);
  assert.equal(outcome.deleted, keys.length, "all 450 objects are gone, past the page that hangs");
  assert.deepEqual(new Set(s3.deleted), new Set(keys));
  assert.equal(s3.deleted.length, keys.length, "and each one went exactly once");
  assert.ok(s3.requests.every((r) => r.token === undefined),
    "no request carried a continuation token");
  assert.ok(s3.requests.some((r) => r.startAfter !== undefined), "the later pages were asked with StartAfter");
  assert.equal(s3.stalled, 0);
});

/** A directory of 99 files and a subdirectory `b/` fill one page, with `b0` and `c000` sorting just after it. */
function pageEndingOnADirectory(): string[] {
  return [
    ...flatKeys(WORKSPACE, 99).map((k) => k.replace("/f", "/a")),
    `${WORKSPACE}b/x`, `${WORKSPACE}b/y`,
    `${WORKSPACE}b0`,
    `${WORKSPACE}c000`,
  ];
}

for (const rules of ["aws", "rollup-first"] as const) {
  test(`a page that ends on a directory resumes past it, and loses no object that sorts next to it (${rules})`, async () => {
    // The first page's last entry is the common prefix `b/`. Resuming after
    // `b/` lists its contents again on a store that rolls keys up after
    // filtering them (rollup-first), and resuming after `b0` -- the first name
    // past the directory -- would skip an object called `b0`, which sorts there
    // and is not under the directory. The walk has to reach it and the
    // directory's own files, each exactly once, on either kind of store.
    storeRules = rules;
    const keys = pageEndingOnADirectory();
    const s3 = stubS3(keys);

    const outcome = await deleteSessionWorkspaceObjects("u-1", "sess-abc");

    assert.equal(outcome.failed, 0);
    assert.equal(outcome.complete, true);
    assert.deepEqual([...s3.deleted].sort(), [...keys].sort(), "every object is deleted");
    assert.equal(s3.deleted.length, keys.length, "none of them twice");
    assert.ok(s3.deleted.includes(`${WORKSPACE}b0`), "the sibling just past the directory is not skipped");
  });

  test(`objects under a directory that refuse to go do not make the walk list for ever (${rules})`, async () => {
    // The page ends on the directory whose files cannot be deleted. The walk
    // reports them as failed, which the cleanup records as a failure to retry,
    // and goes on to what follows: asking again after the directory would list it
    // again and hand the same refusals back.
    storeRules = rules;
    const keys = pageEndingOnADirectory();
    let listings = 0;
    const s3 = stubS3(
      keys,
      async () => {
        listings += 1;
        if (listings > 40) throw new Error("the walk is listing the same directory again and again");
      },
      async (key) => { if (key.startsWith(`${WORKSPACE}b/`)) throw new Error("AccessDenied"); },
    );

    const outcome = await deleteSessionWorkspaceObjects("u-1", "sess-abc");

    assert.equal(outcome.failed, 2, "the two that refused are reported, not hidden");
    assert.equal(outcome.complete, true);
    assert.deepEqual(
      keys.filter((k) => !s3.deleted.includes(k)).sort(),
      [`${WORKSPACE}b/x`, `${WORKSPACE}b/y`],
      "everything else is gone",
    );
    assert.ok(listings < 10, `the walk listed ${listings} times for one wide directory and a refusal`);
  });
}

test("a page's last entry is the one that sorts last by UTF-8 bytes, not by UTF-16", async () => {
  // U+FFFD sorts after U+10000 in a JS string compare and before it in UTF-8,
  // which is how S3 orders keys. The page ends on the object `m<U+10000>`, after
  // the directory `m<U+FFFD>/`. A walk that took the directory for the last entry
  // would resume before that object, list it again, and -- as it refuses to be
  // deleted here -- count it as failed twice.
  const supplementary = `${WORKSPACE}m\u{10000}`;
  const keys = [
    ...flatKeys(WORKSPACE, 98).map((k) => k.replace("/f", "/a")),
    `${WORKSPACE}m�/x`,
    supplementary,
    `${WORKSPACE}z000`,
  ];
  const s3 = stubS3(keys, undefined, async (key) => {
    if (key === supplementary) throw new Error("AccessDenied");
  });

  const outcome = await deleteSessionWorkspaceObjects("u-1", "sess-abc");

  assert.equal(outcome.failed, 1, "the object that refused is listed, and refused, once");
  assert.equal(outcome.complete, true);
  assert.deepEqual(
    keys.filter((k) => !s3.deleted.includes(k)),
    [supplementary],
    "everything else is gone",
  );
});

test("a listing that says there is more and does not move on is refused, not asked again", async () => {
  // Without the continuation token there is nothing else to end the loop, so a
  // store that returns one page for ever -- or says "truncated" over nothing --
  // would hold the walk until its deadline, and a walk with none, for good.
  // Reported as an error so the cleanup is recorded as failed and retried.
  let asked = 0;
  S3Client.prototype.send = (async function (this: S3Client, command: unknown) {
    if (command instanceof ListObjectsV2Command) {
      asked += 1;
      if (asked > 20) throw new Error("asked for the same page more than twenty times");
      return { Contents: [{ Key: `${WORKSPACE}f000` }], IsTruncated: true };
    }
    return {};
  }) as typeof S3Client.prototype.send;
  await assert.rejects(() => deleteSessionWorkspaceObjects("u-1", "sess-abc"), /does not move past/);
  assert.ok(asked <= 2, `the second identical page is refused (asked ${asked})`);

  asked = 0;
  S3Client.prototype.send = (async function (this: S3Client, command: unknown) {
    if (command instanceof ListObjectsV2Command) {
      asked += 1;
      return { Contents: [], CommonPrefixes: [], IsTruncated: true };
    }
    return {};
  }) as typeof S3Client.prototype.send;
  await assert.rejects(() => deleteSessionWorkspaceObjects("u-1", "sess-abc"), /does not move past/);
  assert.equal(asked, 1, "a truncated page with nothing in it cannot say where to resume");
});

test("a listing that never answers is cut off at the walk's deadline and recorded as the budget", async () => {
  // The deadline is checked between calls, and a call that never returns has no
  // between. The client's own bound is thirty seconds, tried three times, which
  // is ninety against a pass budget of thirty: the sweeper's tick, and the lease
  // reapers behind it, wait that out. The call is aborted at the deadline, and
  // what comes back is "ran out of time" -- not an error, which the cleanup would
  // count against the session as a failure.
  const keys = flatKeys(WORKSPACE, 450);
  // The fourth listing: the session's root, which holds only `workspace/`, comes
  // first, and then the directory's first two pages.
  const s3 = stubStallingS3(keys, { onListing: 4, capMs: 6_000 });
  const started = Date.now();

  const outcome = await deleteSessionWorkspaceObjects("u-1", "sess-abc", started + 1_200);

  const elapsed = Date.now() - started;
  assert.ok(elapsed < 3_500, `the walk returned ${elapsed} ms in, near its deadline and not at the client's timeout`);
  assert.equal(s3.stalled, 1);
  assert.equal(outcome.complete, false);
  assert.equal(outcome.failed, 0, "a call the walk cut off is not an object that refused to go");
  assert.equal(outcome.deleted, 200, "the two pages before the hang were deleted");
});

test("a delete that never answers is cut off at the deadline without counting as a failure", async () => {
  const keys = flatKeys(WORKSPACE, 20);
  const s3 = stubStallingS3(keys, { onKey: keys[5], capMs: 6_000 });
  const started = Date.now();

  const outcome = await deleteSessionWorkspaceObjects("u-1", "sess-abc", started + 1_200);

  const elapsed = Date.now() - started;
  assert.ok(elapsed < 3_500, `the walk returned ${elapsed} ms in, near its deadline and not at the client's timeout`);
  assert.equal(outcome.complete, false);
  assert.equal(outcome.failed, 0, "not a refusal: nothing says the store did not delete it");
  assert.equal(outcome.deleted, 15, "the rest of that batch went");
  assert.ok(!s3.deleted.includes(keys[5]));
});

test("a walk with no deadline does not abort its calls", async () => {
  // The signal exists to honour a stop time. Handing one to a caller that set
  // none would turn the client's thirty-second bound into something shorter and
  // arbitrary, for the one path that has been waiting that long on purpose.
  const signals: Array<AbortSignal | undefined> = [];
  S3Client.prototype.send = (async function (
    this: S3Client, command: unknown, options?: { abortSignal?: AbortSignal },
  ) {
    signals.push(options?.abortSignal);
    return command instanceof ListObjectsV2Command ? { Contents: [], IsTruncated: false } : {};
  }) as typeof S3Client.prototype.send;

  await deleteSessionWorkspaceObjects("u-1", "sess-abc");
  assert.ok(signals.length > 0);
  assert.ok(signals.every((signal) => signal === undefined));

  signals.length = 0;
  await deleteSessionWorkspaceObjects("u-1", "sess-abc", Date.now() + 60_000);
  assert.ok(signals.length > 0);
  assert.ok(signals.every((signal) => signal !== undefined), "with a deadline every call carries one");
});

test("every listing in this package asks for a bounded page", async () => {
  // The closed set, rather than the callers someone remembered: the file list,
  // the archive download, the upload sweep and the plugin walk page through
  // prefixes the same way the delete does, and on the same store a full page
  // times out there too. A listing added later without a page size is the same
  // defect again.
  const { readdirSync, readFileSync, statSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const root = fileURLToPath(new URL("../src", import.meta.url));
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name.endsWith(".ts")) files.push(path);
    }
  };
  walk(root);

  let listings = 0;
  const unbounded: string[] = [];
  for (const file of files) {
    const src = readFileSync(file, "utf8");
    for (let at = src.indexOf("new ListObjectsV2Command("); at >= 0;
      at = src.indexOf("new ListObjectsV2Command(", at + 1)) {
      listings += 1;
      // The input is an object literal; its closing brace ends the arguments.
      const input = src.slice(at, src.indexOf("})", at) + 2);
      if (!/\bMaxKeys\s*:/.test(input)) {
        unbounded.push(`${file.slice(root.length + 1)}:${src.slice(0, at).split("\n").length}`);
      }
    }
  }
  assert.ok(listings >= 6, `the scan found the listings it is meant to check (found ${listings})`);
  assert.deepEqual(unbounded, [], "a listing without MaxKeys asks for the API's thousand-key default");
});

/**
 * A store that can be asked how many calls were in flight at once.
 *
 * A listing of a directory named `d..` stays in flight for `holdTurns` turns of
 * the event loop, so that every walker that has a directory to list has started
 * it before the first one is answered. Counted in turns and not in milliseconds:
 * the walkers share one thread, so what a loaded runner changes is how long a
 * turn takes and not how many walkers get one. A delete yields once, so that the
 * deletes of every walker that has keys are in the air together.
 */
function stubCountingS3(
  objects: string[],
  opts: { holdTurns?: number } = {},
): { deleted: string[]; maxListings: () => number; maxDeletes: () => number } {
  const remaining = new Set(objects);
  const deleted: string[] = [];
  let listings = 0;
  let deletes = 0;
  let maxListings = 0;
  let maxDeletes = 0;
  S3Client.prototype.send = (async function (this: S3Client, command: unknown) {
    if (command instanceof ListObjectsV2Command) {
      listings += 1;
      maxListings = Math.max(maxListings, listings);
      try {
        if (opts.holdTurns && /\/d\d+\/$/.test(command.input.Prefix ?? "")) {
          for (let turn = 0; turn < opts.holdTurns; turn++) await new Promise((resolve) => setImmediate(resolve));
        }
        return listLevel([...remaining], command.input);
      } finally {
        listings -= 1;
      }
    }
    if (command instanceof DeleteObjectCommand) {
      deletes += 1;
      maxDeletes = Math.max(maxDeletes, deletes);
      try {
        await new Promise((resolve) => setImmediate(resolve));
        const key = command.input.Key ?? "";
        remaining.delete(key);
        deleted.push(key);
        return {};
      } finally {
        deletes -= 1;
      }
    }
    throw new Error("unexpected S3 command");
  }) as typeof S3Client.prototype.send;
  return { deleted, maxListings: () => maxListings, maxDeletes: () => maxDeletes };
}

/** `dirs` directories of `perDir` files each, under the workspace. */
function manyDirectories(dirs: number, perDir: number): string[] {
  const keys: string[] = [];
  for (let d = 0; d < dirs; d++) {
    for (let f = 0; f < perDir; f++) keys.push(`${WORKSPACE}d${String(d).padStart(3, "0")}/f${f}`);
  }
  return keys;
}

test("a walk lists several directories at once, and never more than it was given", async () => {
  // Measured on production: the sessions a retention batch left pending are a few
  // thousand directories of one or two objects, each a listing of a few hundred
  // milliseconds, and a walk that waited on them one at a time deleted 400 to 800
  // objects in a whole pass. The store answered sixteen such listings at once
  // about as fast as one. Each directory's listing stays in the air for a few
  // turns of the event loop, so a walk that takes them one at a time never has
  // more than one in flight.
  const keys = manyDirectories(12, 3);
  const s3 = stubCountingS3(keys, { holdTurns: 20 });

  const outcome = await deleteSessionWorkspaceObjects("u-1", "sess-abc", undefined, { walkers: 4 });

  assert.equal(outcome.complete, true);
  assert.equal(outcome.failed, 0);
  assert.equal(s3.maxListings(), 4, "four directories were being listed together, and no more");
  assert.deepEqual([...s3.deleted].sort(), [...keys].sort(), "every object is deleted");
  assert.equal(s3.deleted.length, keys.length, "each exactly once");
});

test("a walk lists one directory at a time unless it is told otherwise", async () => {
  // The request that deletes a session leaves the number alone: a burst of
  // deletes must not become a burst of listings.
  const keys = manyDirectories(6, 2);
  const s3 = stubCountingS3(keys, { holdTurns: 20 });

  const outcome = await deleteSessionWorkspaceObjects("u-1", "sess-abc");

  assert.equal(outcome.complete, true);
  assert.equal(s3.maxListings(), 1);
  assert.equal(s3.deleted.length, keys.length);
});

test("however many directories are walked at once, the session's deletes stay at sixteen in flight", async () => {
  // Every delete goes through the one pool that request handlers share, and a
  // session is sixteen of them at a time. Eight walkers each deleting a full
  // directory would be a hundred and twenty-eight.
  const keys = manyDirectories(16, 40);
  const s3 = stubCountingS3(keys);

  const outcome = await deleteSessionWorkspaceObjects("u-1", "sess-abc", undefined, { walkers: 8 });

  assert.equal(outcome.complete, true);
  assert.equal(s3.deleted.length, keys.length);
  assert.equal(s3.maxDeletes(), 16);
});

for (const rules of ["aws", "rollup-first"] as const) {
  test(`walkers lose no object at a page that ends on a directory, and delete none twice (${rules})`, async () => {
    // The same boundary as above, with the continuation of a directory and its
    // subdirectories on one stack for four walkers to take from.
    storeRules = rules;
    const keys = [...pageEndingOnADirectory(), ...manyDirectories(5, 3).map((k) => k.replace("/d", "/q"))];
    const s3 = stubS3(keys);

    const outcome = await deleteSessionWorkspaceObjects("u-1", "sess-abc", undefined, { walkers: 4 });

    assert.equal(outcome.failed, 0);
    assert.equal(outcome.complete, true);
    assert.deepEqual([...s3.deleted].sort(), [...keys].sort(), "every object is deleted");
    assert.equal(s3.deleted.length, keys.length, "none of them twice");
  });
}

test("walkers stay inside the session's prefixes, and leave a neighbour whose name extends it alone", async () => {
  const keys = manyDirectories(20, 2);
  keys.push("users/u-1/sessions/sess-abcdef/workspace/keep.ts", "checkpoints/u-1/sess-abc/ckpt/a", "checkpoints/u-1/sess-abcdef/ckpt/keep");
  const s3 = stubS3(keys);

  const outcome = await deleteSessionWorkspaceObjects("u-1", "sess-abc", undefined, { walkers: 6 });

  assert.equal(outcome.complete, true);
  assert.equal(s3.deleted.length, keys.length - 2);
  assert.ok(!s3.deleted.some((k) => k.includes("sess-abcdef")));
  for (const prefix of s3.listed) {
    assert.ok(prefix.startsWith("users/u-1/sessions/sess-abc/") || prefix.startsWith("checkpoints/u-1/sess-abc/"),
      `nothing outside the session's prefixes is listed (${prefix})`);
  }
});

test("a listing that never answers ends a walk of several walkers at its deadline, with nothing left running", async (t) => {
  // One walker hangs in a listing and the others go on to the end of what they
  // can reach. The walk returns -- not raising, not counting a failure -- when the
  // hung call is cut off at the deadline, and only once none of the walkers is
  // still calling the store, so a pass that has returned is not still deleting
  // behind its own lock.
  //
  // The clock is the test's own and stands still, so that the others have reached
  // everything they can before the hang is cut, on any runner: the deadline then
  // arrives only as the abort of the call, which is a second away at the soonest
  // (the least a call is given), against the client's own timeout of thirty.
  const now = 1_700_000_000_000;
  t.mock.method(Date, "now", () => now);
  const keys = manyDirectories(40, 4);
  const s3 = stubStallingS3(keys, { onListing: 6, capMs: 30_000 });
  const started = performance.now();

  const outcome = await deleteSessionWorkspaceObjects("u-1", "sess-abc", now + 1_000, { walkers: 4 });

  const elapsed = performance.now() - started;
  assert.ok(elapsed < 20_000, `the walk returned ${Math.round(elapsed)} ms in, at its deadline and not at the client's timeout`);
  assert.equal(s3.stalled, 1);
  assert.equal(outcome.complete, false);
  assert.equal(outcome.failed, 0, "a call the walk cut off is not an object that refused to go");
  assert.equal(outcome.deleted, keys.length - 4, "every directory but the one that hung was deleted");
  assert.equal(outcome.deleted, s3.deleted.length);
  const requests = s3.requests.length;
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(s3.requests.length, requests, "no listing was started after the walk returned");
  assert.equal(s3.deleted.length, outcome.deleted, "and no delete went on after it");
});

test("a listing that fails stops the other walkers, and is raised once they have all settled", async () => {
  const keys = manyDirectories(30, 3);
  const s3 = stubS3(keys, async () => {
    if (s3.listed[s3.listed.length - 1]?.endsWith("/d007/")) throw new Error("InternalError");
  });

  await assert.rejects(
    () => deleteSessionWorkspaceObjects("u-1", "sess-abc", undefined, { walkers: 4 }),
    /InternalError/,
  );

  const listed = s3.listed.length;
  const deleted = s3.deleted.length;
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(s3.listed.length, listed, "nothing was listed after the walk raised");
  assert.equal(s3.deleted.length, deleted, "nothing was deleted after it either");
  // The session root, `workspace/`, then the directories: the failing one is the
  // eighth and four were in the air, so a walk that carried on listed all thirty.
  assert.ok(listed <= 2 + 8 + 4, `and the walk did not carry on through the rest of the tree (${listed} listings)`);
});
