// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The post-turn workspace sync uploads what changed, not everything.
 *
 * Measured on the live fleet: the sync that runs between the answer and
 * `task.completed` re-uploaded every file each turn, median 4.1 s (a turn
 * that wrote nothing still pushed the session's twenty skill files), worst 380.8 s for a
 * 3,466-file session -- all of it spent with the session still `running`.
 *
 * These run the real `syncWorkspaceToS3` against a sandbox stand-in that executes
 * its `bash` calls in a real shell over a real directory (so `find`, `stat` and
 * `sha256sum` are the real ones, not a model of them), records what `upload_to_s3`
 * was asked for, and keeps its manifest where the real sandbox does -- only the
 * paths are redirected from /workspace and /tmp/.claw-s3-sync into a temp dir.
 * What is asserted is the thing that matters: which files were sent to S3.
 *
 * The prune afterwards talks to `store`, an in-memory object store holding what
 * the stand-in's `upload_to_s3` was sent, so what it lists and deletes can be
 * counted; which objects it may delete is pinned in s3-prune.test.ts.
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import fs from "node:fs";

/**
 * The bucket: keys only, which is all a prune reads. Lists and deletes are
 * counted, and `failDeletes` makes it refuse every delete the way a store
 * under trouble does.
 */
const store = { objects: new Set<string>(), lists: 0, deletes: [] as string[], failDeletes: false };
const s3 = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://s3.test");
  const key = decodeURIComponent(url.pathname.replace(/^\/claw\//, ""));
  if (req.method === "GET" && url.searchParams.get("list-type") === "2") {
    store.lists++;
    const prefix = url.searchParams.get("prefix") ?? "";
    const keys = [...store.objects].filter((k) => k.startsWith(prefix)).sort();
    res.setHeader("Content-Type", "application/xml");
    const xml = (v: string): string => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    res.end(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>claw</Name>`
      + `<KeyCount>${keys.length}</KeyCount><IsTruncated>false</IsTruncated>`
      + keys.map((k) => `<Contents><Key>${xml(k)}</Key><Size>1</Size></Contents>`).join("")
      + "</ListBucketResult>");
    return;
  }
  if (req.method === "DELETE") {
    store.deletes.push(key);
    if (store.failDeletes) {
      res.statusCode = 403;
      res.setHeader("Content-Type", "application/xml");
      res.end("<Error><Code>AccessDenied</Code><Message>refused</Message></Error>");
      return;
    }
    store.objects.delete(key);
    res.statusCode = 204;
    res.end();
    return;
  }
  res.statusCode = 400;
  res.end();
});
await new Promise<void>((r) => s3.listen(0, "127.0.0.1", r));
s3.unref();
const s3Url = `http://127.0.0.1:${(s3.address() as AddressInfo).port}`;

process.env.S3_API_ENDPOINT = s3Url;
process.env.S3_SANDBOX_ENDPOINT = s3Url;
process.env.S3_ACCESS_KEY = "AK";
process.env.S3_SECRET_KEY = "SK";
process.env.S3_BUCKET = "claw";

const {
  syncWorkspaceToS3, syncWorkspaceFromS3, syncLeftSnapshot, WorkspaceRestoreIncomplete,
} = await import("../src/workspace/s3-uploader.js");
const { forgetDeletedSessions, markSessionDeleted } = await import("../src/infra/deleted-sessions.js");
const {
  finishedOutput, invalidateSyncManifest, parseDigestListing, parseStatListing, planUploadDelta, SYNC_STATE_DIR,
  RESTORE_HOLD_PATH,
} = await import("../src/workspace/sync-delta.js");
const { findExcludeArgs, s3Excludes } = await import("../src/workspace/excludes.js");
import type { HandsClient } from "../src/clients/hands.js";

const created: string[] = [];
after(() => { for (const d of created) rmSync(d, { recursive: true, force: true }); });

/** A sandbox: a directory standing in for /workspace and one for the state dir. */
class Sandbox {
  readonly root = mkdtempSync(join(tmpdir(), "claw-delta-ws-"));
  readonly state = `${this.root}-state`;
  /** Every `upload_to_s3` batch, as the /workspace paths it was sent. */
  batches: string[][] = [];
  /** Every bash command, as sent. */
  commands: string[] = [];
  failPaths = new Set<string>();
  /** When set, `stat` is unusable in this sandbox. */
  noStat = false;
  /** Every `write` call's path. */
  writes: string[] = [];
  /** Shell text run in front of every bash command, to make one of its programs misbehave. */
  prelude = "";
  /** Answers a bash call before the shell sees it, as Hands answers one that never finished. */
  reply: ((command: string) => string | undefined) | undefined;
  /** When set, `write` refuses, the way Hands' does: as text, not by throwing. */
  writeRefused = false;
  uploadDelayMs = 0;
  /** Runs inside every `upload_to_s3` call, before it answers: what happens elsewhere while an upload is in flight. */
  onUpload: (() => void) | undefined;
  /** When set, `download_from_s3` fails every file. */
  failDownloads = false;
  /** When set, `download_from_s3` throws this, as a call Hands refused outright (a 413) does. */
  downloadThrows: string | undefined;
  inFlight = 0;
  maxInFlight = 0;
  private clock = 1_700_000_000;
  /** What names this sandbox across clients, as `HandsClient.generation` (its MCP url) does. */
  readonly generation = `http://sandbox.test/${basename(this.root)}/mcp`;

  constructor() { created.push(this.root, this.state); }

  /** Write a file with an explicit mtime, so two writes never share one by accident. */
  put(relPath: string, contents: string, mtime?: number): void {
    const p = join(this.root, relPath);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, contents);
    const t = mtime ?? (this.clock += 10);
    utimesSync(p, t, t);
  }

  /** Same bytes, a later mtime: what the engine does to the skill files each turn. */
  touch(relPath: string): void {
    const t = (this.clock += 10);
    utimesSync(join(this.root, relPath), t, t);
  }

  remove(relPath: string): void { rmSync(join(this.root, relPath)); }

  get uploaded(): string[] { return this.batches.flat().sort(); }
  resetUploads(): void { this.batches = []; }
  digestCalls(): number { return this.commands.filter((c) => c.includes("sha256sum")).length; }
  manifestFiles(): string[] {
    return existsSync(this.state) ? readdirSync(this.state).filter((f) => f.endsWith(".json")) : [];
  }

  private local(cmd: string): string {
    return cmd.replaceAll(SYNC_STATE_DIR, this.state).replaceAll("/workspace", this.root);
  }
  private remote(out: string): string {
    return out.replaceAll(this.state, SYNC_STATE_DIR).replaceAll(this.root, "/workspace");
  }

  /** What the shell prints for a command, and how it exited: the real thing, no Hands around it. */
  run(command: string, prelude = ""): { stdout: string; stderr: string; status: number | null } {
    const r = spawnSync("bash", ["-c", prelude + this.local(command)], { encoding: "utf-8" });
    return { stdout: this.remote(r.stdout ?? ""), stderr: this.remote(r.stderr ?? ""), status: r.status };
  }

  readonly client = {
    generation: this.generation,
    callTool: async (tool: string, args: Record<string, unknown>): Promise<string> => {
      if (tool === "bash") {
        const command = String(args.command);
        this.commands.push(command);
        const early = this.reply?.(command);
        if (early !== undefined) return early;
        if (this.noStat && command.includes("stat -c")) return "";
        const r = this.run(command, this.prelude);
        if (r.status === 0) return r.stdout;
        // What Hands answers for a command that exited non-zero -- and all that
        // `callTool` passes on: the `isError` it is sent with is dropped on the way.
        return `exit ${r.status}\nstdout: ${r.stdout}\nstderr: ${r.stderr}`;
      }
      if (tool === "write") {
        this.writes.push(String(args.path));
        if (this.writeRefused) return `Error writing ${args.path}: EACCES: permission denied`;
        const p = this.local(String(args.path));
        mkdirSync(dirname(p), { recursive: true });
        writeFileSync(p, String(args.contents));
        return `Written to ${args.path}`;
      }
      if (tool === "log_s3_upload_manifest") return JSON.stringify({ ok: true });
      if (tool === "download_from_s3") {
        if (this.downloadThrows) throw new Error(this.downloadThrows);
        // Every file comes down with the same bytes; what is under test is what the
        // restore leaves behind for the next sync, not the copy.
        const files = (args.files as Array<{ local_path: string }>).map((f) => f.local_path);
        if (this.failDownloads) {
          return JSON.stringify({ ok: [], failed: files.map((path) => ({ path, status: 500, error: "injected" })), total: files.length });
        }
        for (const f of files) this.put(f.replace("/workspace/", ""), "restored");
        return JSON.stringify({ ok: files, failed: [], total: files.length });
      }
      if (tool === "upload_to_s3") {
        const files = args.files as Array<{ local_path: string }>;
        this.batches.push(files.map((f) => f.local_path));
        this.onUpload?.();
        this.inFlight++;
        this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
        if (this.uploadDelayMs) await new Promise((r) => setTimeout(r, this.uploadDelayMs));
        this.inFlight--;
        const ok = files.map((f) => f.local_path).filter((p) => !this.failPaths.has(p));
        for (const f of files) {
          if (!this.failPaths.has(f.local_path)) {
            store.objects.add(decodeURIComponent(new URL((f as { presigned_url: string }).presigned_url).pathname.replace(/^\/claw\//, "")));
          }
        }
        const failed = files.map((f) => f.local_path).filter((p) => this.failPaths.has(p))
          .map((path) => ({ path, status: 500, error: "injected" }));
        return JSON.stringify({ ok, failed, total: files.length });
      }
      throw new Error(`unexpected tool ${tool}`);
    },
  } as unknown as HandsClient;

  /** What the next run builds: another client object around the same sandbox, which this one never saw. */
  newRunClient(): HandsClient {
    return { generation: this.generation, callTool: (t: string, a: Record<string, unknown>) => this.client.callTool(t, a) } as unknown as HandsClient;
  }

  sync(prefixOverride?: string, client: HandsClient = this.client) {
    return syncWorkspaceToS3(client, "sess-1", "user-1",
      prefixOverride ? { s3PrefixOverride: prefixOverride } : undefined);
  }
}

function threeFiles(): Sandbox {
  const sb = new Sandbox();
  sb.put("a.txt", "alpha");
  sb.put("dir/b.txt", "bravo");
  sb.put("dir/c.txt", "charlie");
  return sb;
}

// ===== what a sync uploads =====

test("D1 the first sync uploads everything, and a second with nothing changed uploads nothing", async () => {
  const sb = threeFiles();

  const first = await sb.sync();
  assert.deepEqual(sb.uploaded, ["/workspace/a.txt", "/workspace/dir/b.txt", "/workspace/dir/c.txt"]);
  assert.equal(first.uploaded, 3);
  assert.equal(first.exhausted, false);

  sb.resetUploads();
  const second = await sb.sync();
  assert.deepEqual(sb.uploaded, [], "nothing changed, so nothing is sent");
  assert.equal(second.uploaded, 0);
  assert.equal(second.unchanged, 3);
  assert.equal(second.totalFiles, 3, "the listing is still all three: the prune reads it");
  assert.equal(second.exhausted, false, "an empty upload list is a finished sync, not a failed one");
  assert.equal(second.empty, false);
});

test("D2 a file whose content changed is uploaded and the others are not", async () => {
  const sb = threeFiles();
  await sb.sync();
  sb.resetUploads();

  sb.put("dir/b.txt", "BRAVO"); // same size, different bytes, newer mtime
  await sb.sync();

  assert.deepEqual(sb.uploaded, ["/workspace/dir/b.txt"]);
});

test("D3 a file rewritten with the content it already had is not uploaded (the per-turn skill files)", async () => {
  const sb = threeFiles();
  await sb.sync();
  sb.resetUploads();

  sb.touch("a.txt");
  sb.touch("dir/c.txt");
  const r = await sb.sync();
  assert.deepEqual(sb.uploaded, [], "a newer mtime alone is not a change");
  assert.equal(r.unchanged, 3);

  // And the manifest was refreshed with the new mtimes, so the next sync does not
  // have to read the files again to learn the same thing.
  const digestsBefore = sb.digestCalls();
  await sb.sync();
  assert.equal(sb.digestCalls(), digestsBefore, "unchanged by size, mtime and ctime: no digest needed");
});

// The ways userland puts an old mtime on a file it has just rewritten. The content is
// the same size, so only the digest can tell it from the version in S3; ctime is the
// field these cannot set, and it is what sends the file there.
const sh = (command: string): void => {
  const r = spawnSync("bash", ["-c", command], { encoding: "utf-8" });
  assert.equal(r.status, 0, `${command}: ${r.stderr}`);
};
const T_FIXED = 1_600_000_000;
interface MtimeRestore {
  name: string;
  /** Rewrites `pkg/VERSION` to `1.2.4` (same size as `1.2.3`) so that it carries mtime T_FIXED again. */
  rewrite: (sb: Sandbox) => void;
}
const MTIME_RESTORES: MtimeRestore[] = [
  {
    name: "utimes after the write",
    rewrite: (sb) => { sb.put("pkg/VERSION", "1.2.4", T_FIXED); },
  },
  {
    name: "tar x of an archive built with that mtime",
    rewrite: (sb) => {
      const stage = `${sb.root}-stage`;
      created.push(stage, `${stage}.tar`);
      sh(`mkdir -p ${stage}/pkg && printf 1.2.4 > ${stage}/pkg/VERSION && touch -d @${T_FIXED} ${stage}/pkg/VERSION`
        + ` && tar -C ${stage} -cf ${stage}.tar pkg && tar -C ${sb.root} -xf ${stage}.tar`);
    },
  },
  {
    name: "cp -p from a source with that mtime",
    rewrite: (sb) => {
      const stage = `${sb.root}-stage`;
      created.push(stage);
      sh(`mkdir -p ${stage} && printf 1.2.4 > ${stage}/VERSION && touch -d @${T_FIXED} ${stage}/VERSION`
        + ` && cp -p ${stage}/VERSION ${sb.root}/pkg/VERSION`);
    },
  },
  {
    name: "touch -r a file with that mtime",
    rewrite: (sb) => {
      const stage = `${sb.root}-stage`;
      created.push(stage);
      sh(`mkdir -p ${stage} && touch -d @${T_FIXED} ${stage}/ref && printf 1.2.4 > ${sb.root}/pkg/VERSION`
        + ` && touch -r ${stage}/ref ${sb.root}/pkg/VERSION`);
    },
  },
];
for (const c of MTIME_RESTORES) {
  test(`D3b a same-size rewrite that puts the recorded mtime back is uploaded: ${c.name}`, async () => {
    // Release 1.2.3 is synced and recorded. The next release has the same six bytes
    // and the same archive mtime, so size and mtime alone call it unchanged and S3
    // keeps 1.2.3 for the next cold restore.
    const sb = new Sandbox();
    sb.put("pkg/VERSION", "1.2.3", T_FIXED);
    sb.put("other.txt", "unrelated");
    await sb.sync();
    const before = statSync(join(sb.root, "pkg/VERSION"));

    c.rewrite(sb);
    const after = statSync(join(sb.root, "pkg/VERSION"));
    assert.equal(readFileSync(join(sb.root, "pkg/VERSION"), "utf-8"), "1.2.4");
    assert.equal(after.size, before.size, "the same size");
    assert.equal(after.mtimeMs, before.mtimeMs, "the same mtime: the premise of the case");
    assert.ok(after.ctimeMs > before.ctimeMs, "and the one field it could not put back");

    sb.resetUploads();
    const r = await sb.sync();
    assert.deepEqual(sb.uploaded, ["/workspace/pkg/VERSION"], "sent, though size and mtime did not move");
    assert.equal(r.unchanged, 1, "and the file that was not touched is still recognised");
  });
}

test("D3c a change to ctime alone (chmod) is digested, found unchanged and not uploaded", async () => {
  const sb = threeFiles();
  await sb.sync();
  sb.resetUploads();

  chmodSync(join(sb.root, "dir/b.txt"), 0o755);
  const digestsBefore = sb.digestCalls();
  const r = await sb.sync();
  assert.deepEqual(sb.uploaded, [], "the bytes are the ones in S3");
  assert.equal(r.unchanged, 3);
  assert.equal(sb.digestCalls(), digestsBefore + 1, "but the sandbox was asked to hash it, once");

  await sb.sync();
  assert.equal(sb.digestCalls(), digestsBefore + 1, "and the refreshed record does not ask again");
});

test("D4 a deleted file is forgotten, so bringing it back uploads it again", async () => {
  const sb = threeFiles();
  await sb.sync();

  // A sync with nothing to upload and one file gone. Its object is pruned from S3,
  // so a record that still vouched for it would take the file's return -- even at
  // the very same size and mtime -- as "already there".
  sb.remove("dir/c.txt");
  sb.resetUploads();
  const gone = await sb.sync();
  assert.deepEqual(sb.uploaded, []);
  assert.equal(gone.totalFiles, 2, "the deleted file is out of the listing");

  sb.put("dir/c.txt", "charlie", 1_700_000_030);
  sb.resetUploads();
  await sb.sync();
  assert.deepEqual(sb.uploaded, ["/workspace/dir/c.txt"]);
});

test("D4b a new file is uploaded and nothing else is", async () => {
  const sb = threeFiles();
  await sb.sync();
  sb.resetUploads();

  sb.put("new.txt", "fresh");
  const r = await sb.sync();
  assert.deepEqual(sb.uploaded, ["/workspace/new.txt"]);
  assert.equal(r.totalFiles, 4);
  assert.equal(r.unchanged, 3);
});

test("D5 a name with a quote and spaces is digested like any other", async () => {
  const sb = new Sandbox();
  sb.put("it's a file.txt", "same bytes");
  await sb.sync();
  sb.resetUploads();

  sb.touch("it's a file.txt");
  const r = await sb.sync();
  assert.deepEqual(sb.uploaded, [], "found unchanged by digest, which needed the name quoted");
  assert.equal(r.unchanged, 1);
});

// ===== when the sandbox's record cannot be trusted =====

test("D6 a failed upload is not recorded: the next sync sends it again", async () => {
  const sb = threeFiles();
  sb.failPaths.add("/workspace/dir/b.txt");

  const failed = await sb.sync();
  assert.equal(failed.exhausted, true);
  assert.equal(failed.failedCount, 1);
  assert.deepEqual(sb.manifestFiles(), [], "a sync that did not land leaves no manifest");

  sb.failPaths.clear();
  sb.resetUploads();
  const retry = await sb.sync();
  assert.equal(retry.exhausted, false);
  assert.ok(sb.uploaded.includes("/workspace/dir/b.txt"), "the file that failed is sent again");

  sb.resetUploads();
  await sb.sync();
  assert.deepEqual(sb.uploaded, [], "and once it landed, it is recorded");
});

/** Every line the process writes to stdout or stderr while `fn` runs (pino writes straight to the file descriptor). */
async function logLinesDuring(fn: () => Promise<unknown>): Promise<string[]> {
  const lines: string[] = [];
  const realWriteSync = fs.writeSync;
  const realWrite = fs.write;
  fs.writeSync = ((fd: number, data: unknown, ...rest: unknown[]) => {
    if (fd === 1 || fd === 2) lines.push(String(data));
    return (realWriteSync as (...a: unknown[]) => number)(fd, data, ...rest);
  }) as typeof fs.writeSync;
  fs.write = ((fd: number, data: unknown, ...rest: unknown[]) => {
    if (fd === 1 || fd === 2) lines.push(String(data));
    return (realWrite as (...a: unknown[]) => void)(fd, data, ...rest);
  }) as typeof fs.write;
  try {
    await fn();
    // pino may still be flushing the last lines.
    await new Promise((resolve) => setTimeout(resolve, 100));
  } finally {
    fs.writeSync = realWriteSync;
    fs.write = realWrite;
  }
  return lines.join("").split("\n");
}

test("D6a a session deleted while its uploads are failing ends the sync at that round as deleted, not as exhausted", async () => {
  // Seen on a dispatron digest session: its worker read the result, deleted the session, and the sandbox was destroyed
  // under a save that had just begun. Round 1 failed (sandbox unreachable), rounds 2 and 3 too ("session not found"),
  // and the sync ended in `s3.sync.exhausted`, at error level, for a session nobody would ever read.
  const sb = threeFiles();
  for (const f of ["a.txt", "dir/b.txt", "dir/c.txt"]) sb.failPaths.add(`/workspace/${f}`);
  sb.onUpload = () => markSessionDeleted("sess-1");
  try {
    const lines = await logLinesDuring(async () => {
      const r = await sb.sync();
      assert.deepEqual(r, {
        uploaded: 0, totalFiles: 0, failedCount: 0, exhausted: false, empty: true, sessionDeleted: true,
      });
    });
    assert.equal(sb.batches.length, 1, "the round that failed was the last: no second and third attempt at a sandbox that is gone");
    assert.ok(lines.some((l) => l.includes('"s3.sync_stopped_session_deleted"')), "the stop is logged");
    assert.ok(!lines.some((l) => l.includes('"s3.sync.exhausted"')), "and is not the error a lost upload is");
    assert.ok(!lines.some((l) => l.includes('"level":50')), "nothing at error level");
  } finally {
    forgetDeletedSessions();
  }
});

test("D6b a session nobody deleted still uses all its rounds and ends exhausted", async () => {
  // The nearest case the stop above must leave alone: the same failing uploads, with the session alive.
  const sb = threeFiles();
  for (const f of ["a.txt", "dir/b.txt", "dir/c.txt"]) sb.failPaths.add(`/workspace/${f}`);

  const r = await sb.sync();

  assert.equal(r.exhausted, true);
  assert.equal(r.sessionDeleted, undefined);
  assert.equal(r.failedCount, 3);
  assert.equal(sb.batches.length, 3, "three rounds, as before");
});

test("D6c a session deleted during the last round ends deleted, not exhausted", async () => {
  // The last round has no round after it to stop, and its failure is the one that used to be reported as exhausted.
  const sb = threeFiles();
  sb.failPaths.add("/workspace/dir/b.txt");
  let uploads = 0;
  sb.onUpload = () => { if (++uploads === 3) markSessionDeleted("sess-1"); };
  try {
    const r = await sb.sync();
    assert.equal(r.sessionDeleted, true);
    assert.equal(r.exhausted, false);
    assert.equal(sb.batches.length, 3);
  } finally {
    forgetDeletedSessions();
  }
});

test("D7 a sandbox without a manifest (a rebuilt one) uploads everything", async () => {
  const sb = threeFiles();
  await sb.sync();
  rmSync(sb.state, { recursive: true, force: true });
  sb.resetUploads();

  await sb.sync();
  assert.equal(sb.uploaded.length, 3);
});

test("D8 a sandbox that cannot stat uploads everything every time and records nothing", async () => {
  const sb = threeFiles();
  sb.noStat = true;

  await sb.sync();
  sb.resetUploads();
  const r = await sb.sync();

  assert.equal(sb.uploaded.length, 3, "no way to say what changed, so everything goes, as before");
  assert.equal(r.unchanged, undefined);
  assert.deepEqual(sb.manifestFiles(), []);
});

test("D9 the checkpoint prefix has a record of its own", async () => {
  const sb = threeFiles();
  await sb.sync();
  sb.resetUploads();

  await sb.sync("checkpoints/sess-1/");
  assert.equal(sb.uploaded.length, 3, "what the session prefix holds says nothing about the checkpoint prefix");

  sb.resetUploads();
  await sb.sync("checkpoints/sess-1/");
  assert.deepEqual(sb.uploaded, []);
  await sb.sync();
  assert.deepEqual(sb.uploaded, [], "and the two do not disturb each other");
});

test("D10 invalidating the record makes the next sync upload everything", async () => {
  // What the checkpoint recovery does after it copies an older snapshot over the
  // session prefix: the objects are no longer what the record says they are.
  const sb = threeFiles();
  await sb.sync();
  assert.equal(await invalidateSyncManifest(sb.client, "users/user-1/sessions/sess-1/"), true);
  sb.resetUploads();

  await sb.sync();
  assert.equal(sb.uploaded.length, 3);
});

test("D11 a record that is not whole is not believed", async () => {
  const files = ["/workspace/a", "/workspace/b", "/workspace/c", "/workspace/d", "/workspace/e"];
  const sb = new Sandbox();
  for (const f of files) sb.put(f.slice("/workspace/".length), f);
  const exclude = findExcludeArgs(s3Excludes());
  const prefix = "users/u/sessions/s/";

  const plan = await planUploadDelta(sb.client, prefix, files, exclude, { shardFiles: 2 });
  assert.equal(plan?.pending.length, 5);
  await plan?.commit();
  assert.equal(sb.manifestFiles().length, 3, "five files in shards of two");

  const again = await planUploadDelta(sb.client, prefix, files, exclude, { shardFiles: 2 });
  assert.equal(again?.unchanged, 5, "read back across the shards");

  // A shard missing.
  const shards = sb.manifestFiles();
  const lost = readFileSync(join(sb.state, shards[1]), "utf-8");
  rmSync(join(sb.state, shards[1]));
  const missing = await planUploadDelta(sb.client, prefix, files, exclude, { shardFiles: 2 });
  assert.equal(missing?.pending.length, 5, "an incomplete record vouches for nothing");

  // A shard from a different write beside the others.
  writeFileSync(join(sb.state, shards[1]), lost.replace(/"gen":"[0-9a-f]+"/, '"gen":"0000000000000000"'));
  const mixed = await planUploadDelta(sb.client, prefix, files, exclude, { shardFiles: 2 });
  assert.equal(mixed?.pending.length, 5, "shards from two writes are not one record");

  // A record written before ctime was kept (version 1, entries of three) cannot say
  // whether a restored mtime is the old file; its entries are not read.
  await (await planUploadDelta(sb.client, prefix, files, exclude, { shardFiles: 2 }))?.commit();
  const whole = await planUploadDelta(sb.client, prefix, files, exclude, { shardFiles: 2 });
  assert.equal(whole?.unchanged, 5, "written afresh, it is believed");
  for (const shard of sb.manifestFiles()) {
    writeFileSync(join(sb.state, shard), readFileSync(join(sb.state, shard), "utf-8").replace('"v":2', '"v":1'));
  }
  const old = await planUploadDelta(sb.client, prefix, files, exclude, { shardFiles: 2 });
  assert.equal(old?.pending.length, 5, "a version 1 record vouches for nothing");

  // A record that is not JSON at all.
  for (const s of sb.manifestFiles()) writeFileSync(join(sb.state, s), "not json\n");
  const junk = await planUploadDelta(sb.client, prefix, files, exclude, { shardFiles: 2 });
  assert.equal(junk?.pending.length, 5);
});

test("D12 the record is dropped before the first upload, so a crash mid-sync leaves none", async () => {
  const sb = threeFiles();
  await sb.sync();
  assert.ok(sb.manifestFiles().length > 0);

  sb.put("a.txt", "changed");
  let manifestsWhenUploading = -1;
  const original = sb.client.callTool.bind(sb.client);
  (sb.client as unknown as { callTool: unknown }).callTool = async (tool: string, args: Record<string, unknown>) => {
    if (tool === "upload_to_s3") manifestsWhenUploading = sb.manifestFiles().length;
    return original(tool, args);
  };
  await sb.sync();

  assert.equal(manifestsWhenUploading, 0, "the old record was gone by the time the first byte went up");
  assert.ok(sb.manifestFiles().length > 0, "and a record is written back once everything is up");
});

// ===== a command that did not work is not one that did =====
//
// `callTool` returns the text of Hands' answer and drops `isError`, and Hands
// reports a failed command as text -- `exit N\nstdout: ...\nstderr: ...`, `timeout
// after Ns ...`, `Error: ...` -- rather than throwing. The sandbox stand-in above
// answers the same way, and the cases below break one program or one answer at a
// time and read what the sync then does about it.

const PREFIX = "users/user-1/sessions/sess-1/";
const THREE = ["/workspace/a.txt", "/workspace/dir/b.txt", "/workspace/dir/c.txt"];
const MARKER = "__claw_sync_done__";
/** `rm` as a sandbox whose command identity cannot unlink Hands' files has it. */
const RM_EACCES = `rm() { echo "rm: cannot remove: Permission denied" >&2; return 1; }; `;
/** `rm` that says it worked and removed nothing. */
const RM_NOOP = "rm() { return 0; }; ";
const timedOut = (sec: number, stdout: string): string =>
  `timeout after ${sec}s (killed the whole process group, so nothing survived). `
  + `Split it into steps that each finish inside the limit.\nstdout: ${stdout}\nstderr: `;

interface RemovalCase {
  name: string;
  setup: (sb: Sandbox) => void;
  /** What `invalidateSyncManifest` answers. */
  want: boolean;
  /** `write` calls made while it did. */
  writes: number;
  /** Whether a sync that finds every file matching still believes the record afterwards. */
  trusted?: boolean;
}

const REMOVAL_CASES: RemovalCase[] = [
  { name: "rm works", setup: () => {}, want: true, writes: 0, trusted: false },
  {
    name: "rm exits non-zero (EACCES); the overwrite works",
    setup: (sb) => { sb.prelude = RM_EACCES; }, want: true, writes: 1, trusted: false,
  },
  {
    name: "rm exits non-zero (EACCES); the overwrite is refused",
    setup: (sb) => { sb.prelude = RM_EACCES; sb.writeRefused = true; }, want: false, writes: 1,
  },
  {
    name: "rm exits zero and leaves the shards; the overwrite works",
    setup: (sb) => { sb.prelude = RM_NOOP; }, want: true, writes: 1, trusted: false,
  },
  {
    name: "rm exits zero and leaves the shards; the overwrite is refused",
    setup: (sb) => { sb.prelude = RM_NOOP; sb.writeRefused = true; }, want: false, writes: 1,
  },
  {
    name: "Hands times the command out",
    setup: (sb) => { sb.reply = (c) => (c.startsWith("rm -f") ? timedOut(20, "") : undefined); },
    want: true, writes: 1, trusted: false,
  },
  {
    name: "Hands refuses the call as text",
    setup: (sb) => { sb.reply = (c) => (c.startsWith("rm -f") ? "Error: sandbox busy" : undefined); },
    want: true, writes: 1, trusted: false,
  },
  {
    name: "the call never comes back: nobody answered, so the overwrite is not tried either",
    setup: (sb) => { sb.reply = (c) => { if (c.startsWith("rm -f")) throw new Error("fetch failed"); return undefined; }; },
    want: false, writes: 0,
  },
];
for (const c of REMOVAL_CASES) {
  test(`F1 invalidateSyncManifest: ${c.name}`, async () => {
    const sb = threeFiles();
    await sb.sync();
    assert.ok(sb.manifestFiles().length > 0, "a record to remove");
    sb.writes = [];
    c.setup(sb);

    assert.equal(await invalidateSyncManifest(sb.client, PREFIX), c.want);
    assert.equal(sb.writes.length, c.writes);

    if (c.trusted !== undefined) {
      const plan = await planUploadDelta(sb.client, PREFIX, THREE, findExcludeArgs(s3Excludes()));
      assert.equal(
        (plan?.unchanged ?? 0) === 3, c.trusted,
        c.trusted ? "the record is still believed" : "no sync believes the record any more",
      );
    }
  });
}

const STALE_RECORD_CASES = [
  { name: "rm exits non-zero; the overwrite works", prelude: RM_EACCES, writeRefused: false },
  { name: "rm exits zero and removes nothing; the overwrite works", prelude: RM_NOOP, writeRefused: false },
  { name: "rm exits non-zero; the overwrite is refused", prelude: RM_EACCES, writeRefused: true },
];
for (const c of STALE_RECORD_CASES) {
  test(`F2 a record that could not be removed is never what a later sync trusts: ${c.name}`, async () => {
    // Sync 0 records config.py = A. Turn 1 makes it B and sync 1 never lands
    // (every upload of it fails), so nothing is committed. Turn 2 puts A back
    // under a new mtime. S3 holds B; a record still saying A would call the file
    // unchanged and leave it there.
    const sb = new Sandbox();
    sb.put("config.py", "A");
    sb.put("other.py", "o");
    await sb.sync();

    sb.put("config.py", "B");
    sb.prelude = c.prelude;
    sb.writeRefused = c.writeRefused;
    sb.failPaths.add("/workspace/config.py");
    sb.resetUploads();
    const one = await sb.sync();
    assert.equal(one.exhausted, true);

    if (c.writeRefused) {
      // Not removable by either route: this sync does not use the record at all.
      assert.deepEqual([...new Set(sb.uploaded)], ["/workspace/config.py", "/workspace/other.py"], "everything goes, as without a record");
      assert.equal(one.unchanged, undefined);
    }

    sb.failPaths.clear();
    sb.put("config.py", "A");
    sb.resetUploads();
    await sb.sync();
    assert.ok(sb.uploaded.includes("/workspace/config.py"), "S3 holds B, so A has to be sent again");
  });
}

test("F5 a sync whose only change is a deleted file drops the record before the prune, not after", async () => {
  // The prune deletes the object the record still lists. It runs between the plan
  // and `commit`, so a record that is only replaced at `commit` is false for that
  // whole stretch, and a sync that dies in it leaves the false record behind.
  const sb = threeFiles();
  await sb.sync();
  assert.ok(sb.manifestFiles().length > 0);

  sb.remove("dir/c.txt");
  const plan = await planUploadDelta(sb.client, PREFIX, THREE.slice(0, 2), findExcludeArgs(s3Excludes()));

  assert.deepEqual(plan?.pending, [], "nothing to upload");
  assert.deepEqual(sb.manifestFiles(), [], "and the record is already gone, before the prune would run");
  await plan?.commit();
  assert.ok(sb.manifestFiles().length > 0, "written back once the sync is done");
});

test("F6 a record that cannot be neutralised is not believed by the syncs after it either", async () => {
  // Neither rm nor write works. The sync that deletes c.txt prunes its object while
  // the record still lists it; when c.txt comes back with the content and size the
  // record remembers, believing the record would leave S3 without it.
  const sb = threeFiles();
  await sb.sync();

  sb.remove("dir/c.txt");
  sb.prelude = RM_EACCES;
  sb.writeRefused = true;
  sb.resetUploads();
  const gone = await sb.sync();
  assert.equal(gone.unchanged, undefined, "this sync did not use the record");
  assert.deepEqual(sb.uploaded, ["/workspace/a.txt", "/workspace/dir/b.txt"], "a full upload of what is left");

  sb.put("dir/c.txt", "charlie"); // same bytes, new mtime: the digest matches the record
  sb.resetUploads();
  const back = await sb.sync();
  assert.ok(sb.uploaded.includes("/workspace/dir/c.txt"), "S3 no longer has it, so it has to be sent");
  assert.equal(back.unchanged, undefined, "still not trusting it");

  // The sandbox is fixed: the record is taken away, everything goes up once,
  // and from then on only what changed does.
  sb.prelude = "";
  sb.writeRefused = false;
  sb.resetUploads();
  await sb.sync();
  assert.equal(sb.uploaded.length, 3);
  sb.resetUploads();
  const settled = await sb.sync();
  assert.deepEqual(sb.uploaded, []);
  assert.equal(settled.unchanged, 3);
});

test("F7 a record that could not be neutralised is still not believed by the next run's client", async () => {
  // A run builds its own client around a sandbox that served earlier runs, and the
  // runner replaces it mid-run too, so a note kept on the client object is gone by
  // the next turn. The note is about the sandbox.
  const sb = threeFiles();
  await sb.sync();

  sb.remove("dir/c.txt");
  sb.prelude = RM_EACCES;
  sb.writeRefused = true;
  await sb.sync(undefined, sb.newRunClient());

  sb.put("dir/c.txt", "charlie"); // the content and size the record remembers; S3 pruned it
  sb.resetUploads();
  const back = await sb.sync(undefined, sb.newRunClient());
  assert.ok(sb.uploaded.includes("/workspace/dir/c.txt"), "a third client does not trust the record either");
  assert.equal(back.unchanged, undefined);

  // The sandbox is fixed; whichever client asks next takes the record away, and deltas resume.
  sb.prelude = "";
  sb.writeRefused = false;
  sb.resetUploads();
  await sb.sync(undefined, sb.newRunClient());
  assert.equal(sb.uploaded.length, 3);
  sb.resetUploads();
  const settled = await sb.sync(undefined, sb.newRunClient());
  assert.deepEqual(sb.uploaded, []);
  assert.equal(settled.unchanged, 3);
});

test("F8 an invalidate call that never comes back does not leave the record trusted by the next run", async () => {
  // Sync 0 records config.py = A. Turn 1 makes it B; the sandbox does not answer the
  // call that drops the record (and, as a whole, the overwrite is not tried), and the
  // upload of B does not land. Turn 2 is a new run with a new client: config.py is
  // A again under a new mtime. S3 holds B.
  const sb = new Sandbox();
  sb.put("config.py", "A");
  sb.put("other.py", "o");
  await sb.sync();

  sb.put("config.py", "B");
  sb.reply = (c) => { if (c.startsWith("rm -f")) throw new Error("fetch failed"); return undefined; };
  sb.failPaths.add("/workspace/config.py");
  sb.writes = [];
  const one = await sb.sync(undefined, sb.newRunClient());
  assert.equal(one.exhausted, true);
  assert.deepEqual(sb.writes, [], "nobody answered, so no overwrite was attempted");

  sb.reply = undefined;
  sb.failPaths.clear();
  sb.put("config.py", "A");
  sb.resetUploads();
  await sb.sync(undefined, sb.newRunClient());
  assert.ok(sb.uploaded.includes("/workspace/config.py"), "S3 holds B, so A has to be sent again");
});

test("F9 what is remembered about sandboxes is bounded, and drops the one touched longest ago", async () => {
  const calls = new Map<string, string[]>();
  const stub = (id: string, rmThrows: boolean): HandsClient => ({
    generation: id,
    callTool: async (_tool: string, args: Record<string, unknown>): Promise<string> => {
      const command = String(args.command ?? "");
      (calls.get(id) ?? calls.set(id, []).get(id)!).push(command);
      if (rmThrows && command.startsWith("rm -f")) throw new Error("fetch failed");
      return "";
    },
  } as unknown as HandsClient);
  const exclude = findExcludeArgs(s3Excludes());
  const prefix = "users/u/sessions/bounded/";
  const firstCall = async (id: string): Promise<string | undefined> => {
    calls.delete(id);
    await planUploadDelta(stub(id, true), prefix, ["/workspace/a"], exclude);
    return calls.get(id)?.[0];
  };

  const ids = Array.from({ length: 1100 }, (_, i) => `http://bounded.test/${i}/mcp`);
  for (const id of ids) await invalidateSyncManifest(stub(id, true), prefix);

  // Probe newest first: each probe is itself a failed removal, which makes that
  // sandbox the most recently touched, so the probes must not disturb the rest.
  assert.match((await firstCall(ids[1099])) ?? "", /^rm -f /, "the newest is remembered: its removal is retried first");
  assert.match((await firstCall(ids[1000])) ?? "", /^rm -f /, "so is one 99 back");
  assert.doesNotMatch((await firstCall(ids[0])) ?? "", /^rm -f /, "the oldest fell out: it goes straight to listing");
});

/** A command's real output, with and without the line it ends on. */
function realOutput(sb: Sandbox, command: string): { whole: string; cut: string } {
  const whole = sb.run(command).stdout;
  return { whole, cut: whole.replace(new RegExp(`${MARKER}\\n?$`), "") };
}

interface UnfinishedCase {
  name: string;
  /** What Hands answers instead of the command's own output. */
  answer: (real: { whole: string; cut: string }) => string;
}
const UNFINISHED: UnfinishedCase[] = [
  { name: "timed out with part of the output", answer: (r) => timedOut(60, r.cut) },
  { name: "refused as text", answer: () => "Error: sandbox busy" },
  { name: "all of the output and no last line", answer: (r) => r.cut },
];

interface ReadCall {
  call: string;
  /** Which of the sandbox's commands this is. */
  hit: string;
  /** Moves the sandbox so that this call is the one the next sync leans on. */
  prepare: (sb: Sandbox) => void;
  /** What a sync that cannot rely on the answer uploads, and the `unchanged` it reports. */
  uploaded: string[];
  unchanged: number | undefined;
}
const READ_CALLS: ReadCall[] = [
  { call: "stat", hit: "stat -c", prepare: () => {}, uploaded: THREE, unchanged: undefined },
  {
    call: "digest", hit: "sha256sum",
    prepare: (sb) => { for (const f of ["a.txt", "dir/b.txt", "dir/c.txt"]) sb.touch(f); },
    uploaded: THREE, unchanged: 0,
  },
  // The record is not read, so every file is a candidate: none is vouched for.
  { call: "manifest read", hit: "cat ", prepare: () => {}, uploaded: THREE, unchanged: 0 },
];
for (const rc of READ_CALLS) {
  for (const u of UNFINISHED) {
    // The manifest read has no envelope that parses as a manifest, so the rows that
    // are not whole answers hold with or without the check; the last one is the
    // one only the check catches.
    test(`F3 ${rc.call} that ${u.name} is not a basis for skipping an upload`, async () => {
      const sb = threeFiles();
      await sb.sync();
      rc.prepare(sb);
      sb.reply = (command) => (command.includes(rc.hit) ? u.answer(realOutput(sb, command)) : undefined);
      sb.resetUploads();

      const r = await sb.sync();

      assert.deepEqual(sb.uploaded, rc.uploaded);
      assert.equal(r.unchanged, rc.unchanged);
    });
  }
}

test("F4 every bash call in the sync-delta module states its own completion", () => {
  // The calls are counted, not listed: a call added without the marker, or one that
  // goes back to `; true` (which turns every outcome into a clean-looking answer),
  // changes one count and not the other.
  const here = dirname(fileURLToPath(import.meta.url));
  const src = readFileSync(join(here, "../src/workspace/sync-delta.ts"), "utf-8");
  const calls = src.match(/\bawait bash\(/g)?.length ?? 0;
  const markers = src.match(/\$\{DONE\}/g)?.length ?? 0;
  assert.ok(calls > 0);
  assert.equal(markers, calls, "one marker in the command of every bash call");
  assert.doesNotMatch(src, /\/dev\/null; true/, "no command that forces its own exit status to zero");
});

const FINISHED_CASES: Array<{ name: string; raw: string; want: string | null }> = [
  { name: "output, then the marker", raw: `x\ny\n${MARKER}\n`, want: "x\ny" },
  { name: "the marker alone", raw: `${MARKER}\n`, want: "" },
  { name: "carriage returns", raw: `x\r\n${MARKER}\r\n`, want: "x" },
  { name: "no marker", raw: "x\ny\n", want: null },
  { name: "nothing at all", raw: "", want: null },
  { name: "a non-zero exit, even one that printed the marker before failing", raw: `exit 1\nstdout: ${MARKER}\nstderr: boom`, want: null },
  { name: "a timeout", raw: timedOut(60, "x\n"), want: null },
  { name: "a refusal", raw: "Error: sandbox busy", want: null },
  { name: "the marker in the middle", raw: `${MARKER}\nmore\n`, want: null },
  { name: "output Hands truncated: its notice is after the marker", raw: `x\n${MARKER}\n[stdout truncated; 4096 bytes dropped]`, want: null },
];
for (const c of FINISHED_CASES) {
  test(`P3 finishedOutput: ${c.name}`, () => {
    assert.equal(finishedOutput(c.raw), c.want);
  });
}

// ===== uploads =====

test("D13 batches go up side by side, within a bound, and every file arrives once", async () => {
  const sb = new Sandbox();
  for (let i = 0; i < 450; i++) sb.put(`f/${String(i).padStart(4, "0")}.txt`, `file ${i}`);
  sb.uploadDelayMs = 15;

  const r = await sb.sync();

  assert.equal(r.uploaded, 450);
  assert.equal(r.exhausted, false);
  assert.equal(new Set(sb.uploaded).size, 450, "each file exactly once");
  assert.equal(sb.batches.length, 5, "batches of at most 100");
  assert.ok(sb.maxInFlight > 1, `batches overlapped (max in flight ${sb.maxInFlight})`);
  assert.ok(sb.maxInFlight <= 4, `but within the bound (max in flight ${sb.maxInFlight})`);
});

test("D14 a batch that throws fails only its own files, which the next round sends again", async () => {
  const sb = new Sandbox();
  for (let i = 0; i < 250; i++) sb.put(`f/${String(i).padStart(4, "0")}.txt`, `file ${i}`);
  let thrown = false;
  const original = sb.client.callTool.bind(sb.client);
  (sb.client as unknown as { callTool: unknown }).callTool = async (tool: string, args: Record<string, unknown>) => {
    if (tool === "upload_to_s3" && !thrown) { thrown = true; throw new Error("transport reset"); }
    return original(tool, args);
  };

  const r = await sb.sync();

  assert.equal(r.exhausted, false);
  assert.equal(r.uploaded, 250);
  assert.equal(new Set(sb.uploaded).size, 250);
});

// ===== the parsers =====

test("P1 the stat listing is read by its shape, and a truncated one is not read at all", () => {
  const ok = parseStatListing(
    "5|2026-10-27 14:12:07.123456789 +0000|2026-10-27 14:13:00.000000001 +0000|/workspace/a.txt\n"
    + "12|2026-10-27 14:12:08.000000000 +0000|2026-10-27 14:12:08.000000000 +0000|/workspace/with space/it's|odd.txt\n"
    + "not a stat line\n"
    + "7 2026-10-27 14:12:07 +0000 /workspace/old-format-without-ctime\n",
  );
  assert.deepEqual([...(ok ?? [])], [
    ["/workspace/a.txt", { size: "5", mtime: "2026-10-27 14:12:07.123456789 +0000", ctime: "2026-10-27 14:13:00.000000001 +0000" }],
    ["/workspace/with space/it's|odd.txt", {
      size: "12", mtime: "2026-10-27 14:12:08.000000000 +0000", ctime: "2026-10-27 14:12:08.000000000 +0000",
    }],
  ]);
  assert.equal(
    parseStatListing("5|2026-10-27 14:12:07 +0000|2026-10-27 14:12:07 +0000|/workspace/a\n[stdout truncated; 4096 bytes dropped]\n"),
    null,
    "Hands says it dropped output: what is left is not the whole tree",
  );
});

test("P2 the digest listing takes both sha256sum spellings and ignores what it cannot read", () => {
  const h = "a".repeat(64);
  const got = parseDigestListing(
    `${h}  /workspace/a.txt\n${h} */workspace/b.bin\n\\${h}  /workspace/escaped\\nname\nsha256sum: nope: No such file\n`,
  );
  assert.deepEqual([...got], [["/workspace/a.txt", h], ["/workspace/b.bin", h]]);
});

// ===== what the in-flight checkpoint may assume =====

test("C1 a sync that found everything already in S3 still left a snapshot there", async () => {
  // A redelivered run writes its in-flight checkpoint to the same prefix as the run
  // before it, in a sandbox that may still hold that run's record. The second
  // checkpoint sync then uploads nothing -- and the prefix is exactly as whole as
  // it was. Reading "uploaded nothing" as "holds nothing" skipped the recovery
  // copy when the terminal sync later failed.
  const sb = threeFiles();
  const first = await sb.sync("checkpoints/sess-1/msg-1/inflight/");
  const again = await sb.sync("checkpoints/sess-1/msg-1/inflight/");

  assert.equal(first.uploaded, 3);
  assert.equal(again.uploaded, 0);
  assert.equal(again.unchanged, 3);
  assert.equal(syncLeftSnapshot(first), true);
  assert.equal(syncLeftSnapshot(again), true, "nothing to upload is not nothing there");
});

const SNAPSHOT_CASES: Array<{
  name: string;
  r: { uploaded: number; totalFiles: number; failedCount: number; exhausted: boolean; empty: boolean; unchanged?: number };
  want: boolean;
}> = [
  { name: "uploaded files", r: { uploaded: 3, totalFiles: 3, failedCount: 0, exhausted: false, empty: false }, want: true },
  { name: "nothing uploaded, files unchanged", r: { uploaded: 0, totalFiles: 3, failedCount: 0, exhausted: false, empty: false, unchanged: 3 }, want: true },
  { name: "an empty workspace", r: { uploaded: 0, totalFiles: 0, failedCount: 0, exhausted: false, empty: true }, want: false },
  { name: "nothing uploaded and nothing unchanged", r: { uploaded: 0, totalFiles: 2, failedCount: 2, exhausted: true, empty: false, unchanged: 0 }, want: false },
];
for (const c of SNAPSHOT_CASES) {
  test(`C2 syncLeftSnapshot: ${c.name}`, () => {
    assert.equal(syncLeftSnapshot(c.r), c.want);
  });
}

// ===== wiring =====

test("W2 the in-flight checkpoint decides it holds data with syncLeftSnapshot, not by counting uploads", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const src = readFileSync(join(here, "../src/tasks/runner.ts"), "utf-8");
  const at = src.indexOf("private startInflightCheckpointTimer");
  const body = src.slice(at, src.indexOf("private async executeEngine"));
  assert.match(body, /if \(syncLeftSnapshot\(r\)\) this\.inflightCkptHasData = true;/);
  assert.doesNotMatch(body, /r\.uploaded > 0/);
});

test("W1 the checkpoint recovery forgets the record after it copies a snapshot over the session prefix", () => {
  // A guard on a wiring whose failure is silent: without it a recovered prefix
  // holds older objects than the sandbox's record says, and nothing uploads them.
  const here = dirname(fileURLToPath(import.meta.url));
  const src = readFileSync(join(here, "../src/tasks/runner.ts"), "utf-8");
  const at = src.indexOf("private async recoverInflightCheckpoint");
  const body = src.slice(at, src.indexOf("private async resolvePlatformKey"));
  const copy = body.indexOf("copyS3Prefix");
  const call = body.search(/await invalidateSyncManifest\(this\.hands, sessionPrefix(, \d+)?\)/);
  assert.ok(copy > 0);
  assert.ok(call > copy, "the record for the session prefix is invalidated, after the copy");
});

// ===== the prune names what the record says is gone, instead of listing the prefix =====

/** What the sandbox's record says about the prune, per shard. */
function recordPruned(sb: Sandbox): boolean[] {
  return sb.manifestFiles().map((f) => JSON.parse(readFileSync(join(sb.state, f), "utf-8")).pruned);
}

test("L1 after one listing, a sync deletes a removed file by name and lists nothing", async () => {
  // Measured on the live fleet: listing a 1,500-object prefix on its MinIO takes
  // about 45 s, and every sync did it, so a turn that changed one file -- or
  // none -- still held its session busy for most of a minute after the answer.
  const sb = threeFiles();
  store.lists = 0;
  await sb.sync();
  assert.equal(store.lists, 1, "a first sync has no record to go by, so it lists");
  assert.ok(store.objects.has("users/user-1/sessions/sess-1/dir/c.txt"));
  assert.deepEqual(recordPruned(sb), [true]);

  store.lists = 0;
  store.deletes = [];
  sb.remove("dir/c.txt");
  await sb.sync();
  assert.equal(store.lists, 0, "the record named everything the prefix held");
  assert.deepEqual(store.deletes, ["users/user-1/sessions/sess-1/dir/c.txt"]);
  assert.equal(store.objects.has("users/user-1/sessions/sess-1/dir/c.txt"), false);
  assert.ok(store.objects.has("users/user-1/sessions/sess-1/a.txt"), "and only what is gone");

  store.deletes = [];
  await sb.sync();
  assert.equal(store.lists, 0, "nor does a sync with nothing changed");
  assert.deepEqual(store.deletes, []);
});

test("L2 a prune that could not delete everything leaves a record the next sync does not prune by", async () => {
  // Whatever it failed to delete is in S3 and no longer in the record, so only a
  // listing can find it again.
  const sb = threeFiles();
  await sb.sync();
  sb.remove("dir/b.txt");
  store.failDeletes = true;
  try {
    await sb.sync();
  } finally {
    store.failDeletes = false;
  }
  assert.ok(store.objects.has("users/user-1/sessions/sess-1/dir/b.txt"), "the delete was refused");
  assert.deepEqual(recordPruned(sb), [false]);

  store.lists = 0;
  await sb.sync();
  assert.equal(store.lists, 1, "the record cannot account for the prefix, so the prefix is listed");
  assert.equal(store.objects.has("users/user-1/sessions/sess-1/dir/b.txt"), false, "and the leftover goes");
  assert.deepEqual(recordPruned(sb), [true], "after which the record can be pruned by again");
});

test("L3 a record written before the prune said anything is not pruned by", async () => {
  // What a sandbox holds from a Brain that did not write the flag.
  const sb = threeFiles();
  await sb.sync();
  for (const f of sb.manifestFiles()) {
    const p = join(sb.state, f);
    const shard = JSON.parse(readFileSync(p, "utf-8"));
    delete shard.pruned;
    writeFileSync(p, `${JSON.stringify(shard)}\n`);
  }

  store.lists = 0;
  sb.remove("a.txt");
  await sb.sync();
  assert.equal(store.lists, 1);
  assert.equal(store.objects.has("users/user-1/sessions/sess-1/a.txt"), false);
});

/**
 * A workspace with a file and a four-file repository, whose measurement reports
 * `measured` files for it. Answered here because the stand-in's paths are not
 * /workspace, and the measurement prints its paths hex-encoded where the
 * stand-in cannot map them back.
 */
function withRepo(measured = 4): Sandbox {
  const sb = new Sandbox();
  sb.put("a.txt", "alpha");
  for (const f of ["HEAD", "config", "objects/1", "objects/2"]) sb.put(`repo/.git/${f}`, f);
  sb.reply = (command) => command.includes("__CLAW_GIT_PROBE_EOF__")
    ? `__claw_git_begin__\n40 ${measured} ${Buffer.from("/workspace/repo/.git").toString("hex")}\n__claw_git_end__:0\n`
    : undefined;
  return sb;
}
const ROOMY = { maxBytes: 1 << 30, maxFiles: 1000, totalBytes: 1 << 30, totalFiles: 1000 };
const TIGHT = { ...ROOMY, maxFiles: 2 };

test("L4 a repository over the bound keeps objects the record stops naming, so that record is not pruned by", async () => {
  const sb = withRepo();
  await syncWorkspaceToS3(sb.client, "sess-1", "user-1", { gitLimits: ROOMY });
  assert.deepEqual(recordPruned(sb), [true]);
  assert.ok(store.objects.has("users/user-1/sessions/sess-1/repo/.git/HEAD"));

  // Over the bound now: left out of the listing, its objects spared by the prune.
  await syncWorkspaceToS3(sb.client, "sess-1", "user-1", { gitLimits: TIGHT });
  assert.ok(store.objects.has("users/user-1/sessions/sess-1/repo/.git/HEAD"), "spared, not pruned");
  assert.deepEqual(recordPruned(sb), [false], "and the next record no longer names them");
});

test("L5 a repository the listing held back from the upload keeps objects the record does not name either", async () => {
  // The measurement says one file, the listing finds four: `enforceListedGit`
  // holds the repository back from the upload, but it is still listed, so the
  // prune keeps its objects -- which the record then does not name.
  const sb = withRepo(1);
  await syncWorkspaceToS3(sb.client, "sess-1", "user-1", { gitLimits: ROOMY });
  assert.deepEqual(recordPruned(sb), [true]);
  sb.put("a.txt", "ALPHA");
  await syncWorkspaceToS3(sb.client, "sess-1", "user-1", { gitLimits: TIGHT });
  assert.ok(store.objects.has("users/user-1/sessions/sess-1/repo/.git/HEAD"));
  assert.deepEqual(recordPruned(sb), [false]);
});

/** A session prefix as a sandbox that went away left it: two workspace files, a transcript, a stale bootstrap artifact. */
function leftBehind(): void {
  for (const k of [...store.objects]) if (k.startsWith("users/user-1/sessions/sess-1/")) store.objects.delete(k);
  for (const rel of ["kept.txt", "gone.txt", ".transcripts/claw-1.jsonl", ".hands-binary"]) {
    store.objects.add(`users/user-1/sessions/sess-1/${rel}`);
  }
}

test("L6 a sandbox restored from S3 syncs without listing again what its restore just listed", async () => {
  // The first sync of a recreated sandbox (after an idle reclaim, say) used to
  // list the prefix the restore had listed moments before.
  leftBehind();
  const sb = new Sandbox();
  store.lists = 0;
  await syncWorkspaceFromS3(sb.client, "sess-1", "user-1");
  assert.equal(store.lists, 1, "the restore's own listing");
  assert.ok(existsSync(join(sb.root, "gone.txt")));

  sb.remove("gone.txt");
  store.deletes = [];
  await sb.sync();
  assert.equal(store.lists, 1, "the sync went by what the restore found");
  assert.deepEqual(store.deletes.sort(), [
    "users/user-1/sessions/sess-1/.hands-binary",
    "users/user-1/sessions/sess-1/gone.txt",
  ], "what was not restored is still what a listing prune would have deleted");
  assert.ok(store.objects.has("users/user-1/sessions/sess-1/.transcripts/claw-1.jsonl"), "a transcript is not the workspace's");
  assert.ok(sb.uploaded.includes("/workspace/kept.txt"),
    "a restored file is uploaded again: the record knows it is in S3, not that it is unchanged");
});

test("L7 a restore that did not bring everything back fails, leaves no record, and the next sync deletes nothing", async () => {
  leftBehind();
  const sb = new Sandbox();
  sb.failDownloads = true;
  await assert.rejects(
    () => syncWorkspaceFromS3(sb.client, "sess-1", "user-1"),
    (e: Error) => e instanceof WorkspaceRestoreIncomplete && /restored=0\/2, failed=2/.test(e.message),
  );
  sb.failDownloads = false;
  assert.deepEqual(sb.manifestFiles(), [], "no record");

  sb.put("new.txt", "new");
  store.lists = 0;
  store.deletes = [];
  const r = await sb.sync();
  assert.equal(r.withheld, 0, "held, with nothing of the session's in the sandbox to withhold");
  assert.deepEqual(store.deletes, [], "the files that did not come back are still the session's");
  assert.equal(store.lists, 1, "listed once, for what is already saved; the prune that would list again does not run");
  assert.ok(store.objects.has("users/user-1/sessions/sess-1/new.txt"), "what the turn made is still saved");
});

// ===== a failed restore holds the prune =====

/** The session as saved: 534 files, the size of the one measured coming out of a save with 52. */
function savedSession(): string[] {
  for (const k of [...store.objects]) if (k.startsWith(PREFIX)) store.objects.delete(k);
  const keys: string[] = [];
  for (let i = 0; i < 534; i++) keys.push(`${PREFIX}${i < 40 ? "" : `src/m${i % 7}/`}f${i}.txt`);
  for (const k of keys) store.objects.add(k);
  return keys;
}

/**
 * A new sandbox as it comes up: 52 files of its own (a fresh clone), one of which
 * has the name of a file the session saved -- the clone's version of it, not the
 * session's.
 */
function freshSandbox(): Sandbox {
  const sb = new Sandbox();
  for (let i = 0; i < 51; i++) sb.put(`clone/c${i}.txt`, `clone ${i}`);
  sb.put("f1.txt", "the clone's f1, not the session's");
  return sb;
}

test("R1 a restore Hands refused with 413 is followed by a save that deletes nothing (534 stays 534)", async () => {
  // The measured failure: the session had 534 files saved, the restore into the
  // new sandbox died on Hands' body limit, the turn ran on the 52 files the
  // sandbox started with, and the save after it mirrored those 52 into S3 --
  // deleting every saved file it did not have and reporting `synced`. (Here the
  // sandbox shares one name with the session, so the base code deletes 533 and
  // leaves 52.)
  const saved = savedSession();
  const sb = freshSandbox();
  sb.downloadThrows = "MCP error -32603: Request failed with status code 413 Payload Too Large";
  await assert.rejects(() => syncWorkspaceFromS3(sb.client, "sess-1", "user-1"), /413/);
  assert.ok(existsSync(join(sb.state, "restore-incomplete")), "the sandbox carries the hold");

  store.deletes = [];
  const r = await sb.sync();
  assert.equal(r.withheld, 1, "the save says it held, and what it left out");
  assert.equal(r.empty, false);
  assert.deepEqual(store.deletes, [], "nothing deleted");
  for (const k of saved) assert.ok(store.objects.has(k), `${k} is still saved`);
  assert.ok(!sb.uploaded.includes("/workspace/f1.txt"), "the session's f1 is not replaced by the clone's");
  assert.equal(sb.uploaded.length, 51, "the files the session did not have are added");
  assert.equal([...store.objects].filter((k) => k.startsWith(PREFIX)).length, 534 + 51,
    "the old snapshot whole, and the new files beside it");
  assert.deepEqual(sb.manifestFiles(), [], "no record: f1 is not in S3 as it is here");

  // The next run reuses the sandbox without restoring again; its save holds too.
  sb.remove("clone/c0.txt");
  sb.resetUploads();
  const again = await sb.sync(undefined, sb.newRunClient());
  assert.equal(again.withheld, 51);
  assert.deepEqual(store.deletes, [], "not even a file this sandbox itself deleted");
  assert.deepEqual(sb.uploaded, []);
});

test("R2 a sandbox that refuses the hold's write is still held by this process", async () => {
  const saved = savedSession();
  const sb = freshSandbox();
  sb.downloadThrows = "Request failed with status code 413";
  sb.writeRefused = true;
  await assert.rejects(() => syncWorkspaceFromS3(sb.client, "sess-1", "user-1"));
  assert.ok(!existsSync(join(sb.state, "restore-incomplete")));
  sb.writeRefused = false;

  store.deletes = [];
  const r = await sb.sync(undefined, sb.newRunClient());
  assert.equal(r.withheld, 1);
  assert.deepEqual(store.deletes, []);
  for (const k of saved) assert.ok(store.objects.has(k));
});

test("R3 a hold another Brain process wrote is honoured", async () => {
  // This process never saw the failure (a restarted Brain, or another one): the
  // sandbox's own note is what holds the prune.
  const saved = savedSession();
  const sb = freshSandbox();
  sb.run(`mkdir -p ${SYNC_STATE_DIR} && echo '{}' > ${RESTORE_HOLD_PATH}`);
  store.deletes = [];
  const r = await sb.sync();
  assert.equal(r.withheld, 1);
  assert.deepEqual(store.deletes, []);
  for (const k of saved) assert.ok(store.objects.has(k));
});

test("R4 a sandbox that cannot say whether it is held is treated as held", async () => {
  const saved = savedSession();
  const sb = freshSandbox();
  sb.reply = (command) => (command.includes(RESTORE_HOLD_PATH) ? "timeout after 20s" : undefined);
  store.deletes = [];
  const r = await sb.sync();
  assert.equal(r.withheld, 1);
  assert.deepEqual(store.deletes, []);
  for (const k of saved) assert.ok(store.objects.has(k));
});

test("R5 a sandbox whose restore succeeded still prunes what its user deleted", async () => {
  // The other side: the hold is for a failed restore, and must not freeze every prune.
  const saved = savedSession();
  const sb = freshSandbox();
  await syncWorkspaceFromS3(sb.client, "sess-1", "user-1");
  sb.remove("f0.txt");
  store.deletes = [];
  const r = await sb.sync();
  assert.equal(r.withheld, undefined);
  assert.deepEqual(store.deletes, [`${PREFIX}f0.txt`]);
  assert.equal(saved.filter((k) => store.objects.has(k)).length, 533);
});

test("R7 a held sandbox puts nothing into the in-flight checkpoint, whose recovery copy would replace the session's files", async () => {
  // A failed terminal save copies the in-flight checkpoint prefix over the session
  // prefix (copyS3Prefix) -- whatever the prefix holds, including objects an
  // earlier attempt of the same message left there. A held sandbox's checkpoint
  // would be the new sandbox's f1.txt, or the cue that copies a stale one.
  const saved = savedSession();
  const sb = freshSandbox();
  sb.downloadThrows = "Request failed with status code 413";
  await assert.rejects(() => syncWorkspaceFromS3(sb.client, "sess-1", "user-1"));
  const ckpt = "users/user-1/checkpoints/sess-1/msg-1/inflight/";
  store.objects.add(`${ckpt}f2.txt`); // left by an earlier attempt
  const r = await sb.sync(ckpt);
  assert.equal(r.withheld, 52, "every file is withheld from a checkpoint");
  assert.deepEqual(sb.uploaded, []);
  assert.equal(syncLeftSnapshot(r), false, "so the run has no checkpoint to recover from");
  assert.deepEqual([...store.objects].filter((k) => k.startsWith(ckpt)), [`${ckpt}f2.txt`]);
  for (const k of saved) assert.ok(store.objects.has(k));
});

test("R8 a hold is not kept for a later sandbox at the same address: another session's, or this one's restored in full", async () => {
  // The address is the pod's IP and comes back for other pods. A hold kept by
  // address alone would make every later sandbox there drop edits to saved files.
  const P = "http://10.0.0.9:9100/mcp";
  const at = (sb: Sandbox): HandsClient => ({
    generation: P,
    callTool: (t: string, a: Record<string, unknown>) => sb.client.callTool(t, a),
  }) as unknown as HandsClient;

  savedSession();
  const failed = freshSandbox();
  failed.downloadThrows = "Request failed with status code 413";
  await assert.rejects(() => syncWorkspaceFromS3(at(failed), "sess-1", "user-1"));
  assert.equal((await syncWorkspaceToS3(at(failed), "sess-1", "user-1")).withheld, 1, "that sandbox is held");

  // Another session's sandbox at the same address, while the hold stands.
  const other = new Sandbox();
  other.put("notes.md", "v1");
  await syncWorkspaceToS3(at(other), "sess-2", "user-1");
  other.put("notes.md", "v2, edited");
  other.resetUploads();
  const r2 = await syncWorkspaceToS3(at(other), "sess-2", "user-1");
  assert.equal(r2.withheld, undefined, "not held");
  assert.deepEqual(other.uploaded, ["/workspace/notes.md"], "its edit is saved");

  // This session's next sandbox at the same address, restored in full.
  const next = new Sandbox();
  await syncWorkspaceFromS3(at(next), "sess-1", "user-1");
  next.put("f1.txt", "edited after a good restore");
  next.resetUploads();
  const r = await syncWorkspaceToS3(at(next), "sess-1", "user-1");
  assert.equal(r.withheld, undefined, "a restore that succeeded released the hold");
  assert.ok(next.uploaded.includes("/workspace/f1.txt"), "the edit to a saved file is saved");
});

test("R6 a restore whose listing failed holds the sandbox too", async () => {
  savedSession();
  const sb = freshSandbox();
  // The listing call itself fails, as it does when the object store is unreachable.
  const { S3Client } = await import("@aws-sdk/client-s3");
  const proto = S3Client.prototype as { send: unknown };
  const own = Object.prototype.hasOwnProperty.call(proto, "send");
  const send = proto.send;
  proto.send = () => Promise.reject(new Error("connect ECONNREFUSED"));
  try {
    await assert.rejects(() => syncWorkspaceFromS3(sb.client, "sess-1", "user-1"), /ECONNREFUSED/);
  } finally {
    if (own) proto.send = send; else delete (proto as { send?: unknown }).send;
  }
  store.deletes = [];
  const r = await sb.sync();
  assert.equal(r.withheld, 1);
  assert.deepEqual(store.deletes, []);
});

test("L8 a file called __proto__ is in the record like any other, so its removal is pruned too", async () => {
  const sb = threeFiles();
  sb.put("__proto__", "x");
  await sb.sync();
  assert.ok(store.objects.has("users/user-1/sessions/sess-1/__proto__"));

  sb.remove("__proto__");
  store.lists = 0;
  await sb.sync();
  assert.equal(store.lists, 0);
  assert.equal(store.objects.has("users/user-1/sessions/sess-1/__proto__"), false);
});

/** Run every listing the sandbox is asked for, but report it as a `find` that exited 1: untrusted, with every file in it. */
function untrustedListing(sb: Sandbox): void {
  sb.reply = (command) => command.includes("__claw_ls_begin__")
    ? sb.run(command).stdout.replace(/__claw_ls_end__:0/, "__claw_ls_end__:1")
    : undefined;
}

for (const [name, degrade, restore] of [
  ["a sandbox that cannot stat", (sb: Sandbox) => { sb.noStat = true; }, (sb: Sandbox) => { sb.noStat = false; }],
  ["an untrusted listing", untrustedListing, (sb: Sandbox) => { sb.reply = undefined; }],
] as const) {
  test(`L9 a sync that uploads without a plan (${name}) leaves no record a later prune could go by`, async () => {
    // It uploads files the record does not name; a later prune by name from that
    // record would never delete them, and they would come back on every restore.
    const sb = threeFiles();
    await sb.sync();
    assert.deepEqual(recordPruned(sb), [true]);

    degrade(sb);
    sb.put("new.txt", "new");
    await sb.sync();
    restore(sb);
    assert.ok(store.objects.has("users/user-1/sessions/sess-1/new.txt"));
    assert.deepEqual(sb.manifestFiles(), [], "the record no longer vouches for the prefix");

    sb.remove("new.txt");
    store.lists = 0;
    await sb.sync();
    assert.equal(store.lists, 1, "so the next prune lists");
    assert.equal(store.objects.has("users/user-1/sessions/sess-1/new.txt"), false, "and finds what was uploaded without it");
  });
}

/** Move the record's last listing `ms` into the past, as if that much time had gone by since. */
function ageRecord(sb: Sandbox, ms: number): void {
  for (const f of sb.manifestFiles()) {
    const p = join(sb.state, f);
    const shard = JSON.parse(readFileSync(p, "utf-8"));
    shard.listed -= ms;
    writeFileSync(p, `${JSON.stringify(shard)}\n`);
  }
}

test("L10 a record that has gone long enough without a listing is not pruned by, so what it does not name is found", async () => {
  // An object the record does not name: a write that raced the restore's listing,
  // a checkpoint copy whose invalidation was not confirmed.
  const sb = threeFiles();
  await sb.sync();
  const stray = "users/user-1/sessions/sess-1/stray.txt";
  store.objects.add(stray);

  store.lists = 0;
  await sb.sync();
  assert.equal(store.lists, 0, "a fresh record is pruned by");
  assert.ok(store.objects.has(stray));

  ageRecord(sb, 31 * 60 * 1000);
  await sb.sync();
  assert.equal(store.lists, 1, "an old one is not");
  assert.equal(store.objects.has(stray), false);

  await sb.sync();
  assert.equal(store.lists, 1, "and the listing makes the record fresh again");
});

test("L11 a record whose last listing is in the future, or missing, is not pruned by", async () => {
  for (const shift of [-60 * 60 * 1000, Number.NaN]) {
    const sb = threeFiles();
    await sb.sync();
    if (Number.isNaN(shift)) {
      for (const f of sb.manifestFiles()) {
        const p = join(sb.state, f);
        const shard = JSON.parse(readFileSync(p, "utf-8"));
        delete shard.listed;
        writeFileSync(p, `${JSON.stringify(shard)}\n`);
      }
    } else {
      ageRecord(sb, shift);
    }
    store.lists = 0;
    await sb.sync();
    assert.equal(store.lists, 1, `shift ${shift}`);
  }
});

test("L12 a sync whose every listed file is held back leaves no record behind the prune it still runs", async () => {
  // The prune deletes a recorded file; were the record kept, the same bytes
  // written again would match it and never be uploaded, and S3 would lose them.
  const sb = withRepo(1);
  await syncWorkspaceToS3(sb.client, "sess-1", "user-1", { gitLimits: ROOMY });
  assert.ok(store.objects.has("users/user-1/sessions/sess-1/a.txt"));

  sb.remove("a.txt");
  await syncWorkspaceToS3(sb.client, "sess-1", "user-1", { gitLimits: TIGHT });
  assert.equal(store.objects.has("users/user-1/sessions/sess-1/a.txt"), false, "pruned");

  sb.put("a.txt", "alpha");
  await syncWorkspaceToS3(sb.client, "sess-1", "user-1", { gitLimits: TIGHT });
  assert.ok(store.objects.has("users/user-1/sessions/sess-1/a.txt"), "the file is back in S3");
});

test("L13 a file the stat missed is uploaded and still named, so its removal is pruned by name", async () => {
  // `stat` leaves out a file it could not read; the upload still sends it, and a
  // record that did not name it would let a prune by name keep its object for good.
  const sb = threeFiles();
  sb.reply = (command) => {
    if (!command.includes("stat -c")) return undefined;
    return sb.run(command).stdout.split("\n").filter((l) => !l.endsWith("/workspace/dir/c.txt")).join("\n");
  };
  await sb.sync();
  sb.reply = undefined;
  assert.ok(store.objects.has("users/user-1/sessions/sess-1/dir/c.txt"), "uploaded");
  assert.deepEqual(recordPruned(sb), [true]);

  store.lists = 0;
  sb.remove("dir/c.txt");
  await sb.sync();
  assert.equal(store.lists, 0, "the record named it, so no listing was needed");
  assert.equal(store.objects.has("users/user-1/sessions/sess-1/dir/c.txt"), false, "pruned by name");
});

for (const bad of ["", "/etc/passwd", "../other-session/a.txt", "dir/../../x", "./a.txt", "dir//b.txt"]) {
  test(`L14 a record naming ${JSON.stringify(bad)} is not pruned by`, async () => {
    // The record is in a directory the sandbox can write, and a prune by name
    // turns each of its names into a DeleteObject key.
    const sb = threeFiles();
    await sb.sync();
    for (const f of sb.manifestFiles()) {
      const p = join(sb.state, f);
      const shard = JSON.parse(readFileSync(p, "utf-8"));
      shard.files[bad] = ["", "", "", ""];
      writeFileSync(p, `${JSON.stringify(shard)}\n`);
    }
    store.lists = 0;
    store.deletes = [];
    sb.remove("dir/c.txt");
    await sb.sync();
    assert.equal(store.lists, 1, "the prefix is listed instead");
    assert.deepEqual(store.deletes, ["users/user-1/sessions/sess-1/dir/c.txt"]);
  });
}
