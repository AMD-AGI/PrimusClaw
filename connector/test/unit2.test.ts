// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { describe } from "node:test";
import { ChildRegistry, processStart } from "../src/children.js";
import {
  CredentialsError, DeviceTokenProvider, GrantRevokedError, TransientAuthError, loadCredentials, saveCredentials, type Credentials,
} from "../src/credentials.js";
import { DeviceFlowError, deviceLogin } from "../src/deviceflow.js";
import { fileAudit } from "../src/audit.js";
import { DROPPABLE_TYPES, Outbox, TOMBSTONE_MS } from "../src/outbox.js";
import { PermissionBook, boundedInput, matchAutoAllow, normalizeOptions } from "../src/permissions.js";
import { CommandLedger } from "../src/connector.js";
import { SessionStore } from "../src/session-store.js";
import { SnapshotFile, within } from "../src/statefile.js";
import { UrlError, sleep } from "../src/util.js";
import { FakeIdentity } from "./support/fake-identity.js";
import { tmpdir } from "./support/tmp.js";

const tmp = tmpdir;
const SID = "11111111-1111-4111-8111-111111111111";
const SID2 = "22222222-2222-4222-8222-222222222222";

describe("outbox", async () => {
  test("sequence numbers continue across a restart, and unacknowledged events survive it", async () => {
    const dir = tmp();
    const a = new Outbox({ dir });
    assert.deepEqual([1, 2, 3].map(() => a.append(SID, "agent_message_chunk", { n: 1 }).seq), [1, 2, 3]);
    a.ack({ [SID]: 2 });
    await a.flush();
    const b = new Outbox({ dir });
    assert.deepEqual(b.pending(10).map((e) => e.seq), [3]);
    assert.equal(b.append(SID, "turn_end", {}).seq, 4, "the next number is never one that was already used");
  });
  test("after a restart each session's events go in their own order, whatever time each carries (a transcript entry's own time)", async () => {
    const dir = tmp();
    const a = new Outbox({ dir });
    // (session 1: a step dated before the event in front of it; session 2 in between)
    a.append(SID, "session_started", {}, 5_000);
    a.append(SID2, "x", {}, 6_000);
    a.append(SID, "tool_call", {}, 7_000);
    a.append(SID, "tool_call_update", {}, 4_000);
    a.append(SID, "agent_message_chunk", {}, 8_000);
    await a.flush();
    const b = new Outbox({ dir });
    const order = b.pending(10).map((e) => [e.session_id === SID ? 1 : 2, e.seq]);
    assert.deepEqual(order.filter(([s]) => s === 1).map(([, n]) => n), [1, 2, 3, 4]);
    assert.deepEqual(order, [[1, 1], [2, 1], [1, 2], [1, 3], [1, 4]]);
    // (sent in batches of two, acknowledged by the highest number stored: nothing is acknowledged before it was sent)
    const sent: number[] = [];
    for (let batch = b.pending(2); batch.length > 0; batch = b.pending(2)) {
      for (const e of batch) if (e.session_id === SID) sent.push(e.seq);
      const top: Record<string, number> = {};
      for (const e of batch) top[e.session_id] = Math.max(top[e.session_id] ?? 0, e.seq);
      b.ack(top);
    }
    assert.deepEqual(sent, [1, 2, 3, 4]);
  });
  test("a restart with nothing acknowledged yet (a crash) does not reuse a number either", async () => {
    const dir = tmp();
    const a = new Outbox({ dir });
    for (let i = 0; i < 3; i++) a.append(SID, "x", {});
    await a.flush();
    const b = new Outbox({ dir });
    assert.deepEqual(b.pending(10).map((e) => e.seq), [1, 2, 3]);
    assert.equal(b.append(SID, "x", {}).seq, 4);
  });
  test("a restart after everything was acknowledged still does not reuse a number", async () => {
    const dir = tmp();
    const a = new Outbox({ dir });
    for (let i = 0; i < 5; i++) a.append(SID, "x", {});
    a.ack({ [SID]: 5 });
    await a.flush();
    assert.equal(new Outbox({ dir }).append(SID, "x", {}).seq, 6);
  });
  test("a crash that left a torn last line loses only that line", async () => {
    const dir = tmp();
    const a = new Outbox({ dir });
    a.append(SID, "x", {});
    await a.flush();
    fs.appendFileSync(path.join(dir, `${SID}.jsonl`), '{"session_id":"x","seq":');
    await a.flush();
    const b = new Outbox({ dir });
    assert.deepEqual(b.pending(10).map((e) => e.seq), [1]);
    assert.equal(b.append(SID, "x", {}).seq, 2);
  });
  test("pending is in append order across sessions; ack is per session; an acknowledgement below an event keeps it", async () => {
    const o = new Outbox({ dir: tmp() });
    o.append(SID, "x", {}); o.append(SID2, "x", {}); o.append(SID, "x", {});
    assert.deepEqual(o.pending(10), [], "none is handed out before its line is written");
    await o.flush();
    assert.deepEqual(o.pending(2).map((e) => [e.session_id === SID ? 1 : 2, e.seq]), [[1, 1], [2, 1]]);
    o.ack({ [SID]: 1 });
    assert.deepEqual(o.pending(10).map((e) => [e.session_id === SID ? 1 : 2, e.seq]), [[2, 1], [1, 2]]);
    o.ack({ [SID2]: 0 });
    assert.equal(o.size, 2);
  });
  test("a refused event is dropped and does not come back after a restart", async () => {
    const dir = tmp();
    const o = new Outbox({ dir });
    o.append(SID, "x", {}); o.append(SID, "x", {});
    o.drop(SID, 1);
    await o.flush();
    assert.deepEqual(new Outbox({ dir }).pending(10).map((e) => e.seq), [2]);
  });
  test("over its cap a session sheds only streaming events, never a permission request or a turn end", async () => {
    const o = new Outbox({ dir: tmp(), maxBytesPerSession: 4000 });
    o.append(SID, "permissionRequest", { actionId: "a", pad: "p".repeat(500) });
    for (let i = 0; i < 40; i++) o.append(SID, "agent_message_chunk", { text: "t".repeat(300) });
    o.append(SID, "turn_end", { stopReason: "end_turn" });
    await o.flush();
    const kept = o.pending(1000).map((e) => e.type);
    assert.ok(kept.includes("permissionRequest") && kept.includes("turn_end"));
    assert.ok(kept.filter((t) => t === "agent_message_chunk").length < 40, "some chunks were shed");
    assert.ok([...new Set(kept)].every((t) => !DROPPABLE_TYPES.has(t) || t === "agent_message_chunk"));
    // Nothing droppable is left to shed when the rest is not droppable: it is kept, over the cap.
    const p = new Outbox({ dir: tmp(), maxBytesPerSession: 1000 });
    for (let i = 0; i < 10; i++) p.append(SID, "permissionRequest", { actionId: String(i), pad: "p".repeat(300) });
    assert.equal(p.size, 10);
  });
  test("shedding does not lose the high-water mark: an event shed right after it was written does not let its number come back after a restart", async () => {
    const dir = tmp();
    const o = new Outbox({ dir, maxBytesPerSession: 600 });
    assert.equal(o.append(SID, "permissionRequest", { actionId: "a" }).seq, 1);
    assert.equal(o.append(SID, "agent_message_chunk", { text: "t".repeat(1000) }).seq, 2); // over the cap by itself: shed at once
    await o.flush();
    assert.deepEqual(o.pending(10).map((e) => e.seq), [1]);
    // The log no longer holds a line numbered 2; only the saved high-water mark remembers it.
    await o.flush();
    assert.equal(new Outbox({ dir }).append(SID, "x", {}).seq, 3);
  });
  test("a refused event that was the newest does not let its number come back", async () => {
    const dir = tmp();
    const o = new Outbox({ dir });
    o.append(SID, "x", {}); o.append(SID, "x", {});
    o.drop(SID, 2);
    await o.flush();
    assert.equal(new Outbox({ dir }).append(SID, "x", {}).seq, 3);
  });
  test("an event over the size limit keeps its type and says what happened", async () => {
    const o = new Outbox({ dir: tmp() });
    const ev = o.append(SID, "tool_call_update", { text: "z".repeat(70_000) });
    assert.deepEqual(ev.data, { truncated: true, original_bytes: 70_000 + '{"text":""}'.length });
  });
  test("a closed session's events go once acknowledged, but its number is remembered: a later event for it continues the sequence", async () => {
    const dir = tmp();
    const o = new Outbox({ dir });
    o.append(SID, "turn_end", {});
    o.append(SID, "session_closed", {});
    o.markClosed(SID);
    o.ack({ [SID]: 2 });
    await o.flush();
    assert.deepEqual(fs.readdirSync(dir), [`${SID}.meta.json`], "only the small tombstone is left");
    assert.equal(o.append(SID, "session_closed", { reason: "unknown_session" }).seq, 3, "not 1: the server would drop it as a duplicate");
    await o.flush();
    assert.equal(new Outbox({ dir }).append(SID, "x", {}).seq, 4, "and the same after a restart");
  });
  test("an event appended after a record it depends on is written and handed out only once that record has settled", async () => {
    const o = new Outbox({ dir: tmp() });
    let release!: () => void;
    const record = new Promise<void>((r) => { release = r; });
    o.append(SID, "permissionRequest", { actionId: "a" }, undefined, record);
    o.append(SID, "agent_message_chunk", { text: "after it" });
    await sleep(50);
    assert.deepEqual(o.pending(10), [], "neither goes before the record is on disk (they stay in order)");
    release();
    await o.flush();
    assert.deepEqual(o.pending(10).map((e) => e.type), ["permissionRequest", "agent_message_chunk"]);
  });
  test("a tombstone is forgotten after thirty days, not before", async () => {
    const dir = tmp();
    const o = new Outbox({ dir });
    for (const id of [SID, SID2]) { o.append(id, "session_closed", {}); o.markClosed(id); o.ack({ [id]: 1 }); }
    await o.flush();
    const old = (Date.now() - TOMBSTONE_MS - 60_000) / 1000;
    fs.utimesSync(path.join(dir, `${SID}.meta.json`), old, old);
    const again = new Outbox({ dir });
    assert.equal(again.append(SID, "x", {}).seq, 1, "the old tombstone is gone");
    assert.equal(again.append(SID2, "x", {}).seq, 2, "the recent one is kept");
  });

});

describe("state files written off the event loop", () => {
  test("asked after a failed write with nothing saved since, settled() writes again instead of waiting forever", async () => {
    const dir = tmp();
    const file = path.join(dir, "x.json");
    fs.mkdirSync(`${file}.tmp`); // the temporary file cannot be written: the write fails
    const f = new SnapshotFile(file);
    f.save("one");
    assert.equal(await within(f.settled(1_000), 2_000, null), false, "the write failed");
    assert.equal(await within(f.settled(Infinity), 2_000, null), false, "asked again while the disk still fails: false, not a hang");
    fs.rmdirSync(`${file}.tmp`);
    assert.equal(await within(f.settled(Infinity), 2_000, null), true, "the disk answers again: the newest content is written");
    assert.equal(fs.readFileSync(file, "utf8"), "one");
  });
  test("a failed write is tried again on its own, with nothing saved since and nobody asking (children.json at a quota)", async () => {
    const dir = tmpdir();
    const file = path.join(dir, "children.json");
    fs.mkdirSync(`${file}.tmp`); // the temporary file cannot be written: the write fails, as with EDQUOT
    const reports: string[] = [];
    const f = new SnapshotFile(file, (what, info) => { if (info.error) reports.push(what); });
    f.save("[1]");
    assert.equal(await within(f.settled(500), 1_500, null), false, "the write failed");
    fs.rmdirSync(`${file}.tmp`); // room again
    const deadline = Date.now() + 5_000;
    while (!fs.existsSync(file) && Date.now() < deadline) await sleep(50);
    assert.equal(fs.existsSync(file) && fs.readFileSync(file, "utf8"), "[1]", "written by the retry, without another save or settled()");
    assert.ok(reports.length >= 1);
  });
  test("a save and a settled() made while a retry checks the directory are written and answered at once, even when the directory is gone", async () => {
    const dir = tmpdir();
    const state = path.join(dir, "state");
    fs.mkdirSync(state);
    const file = path.join(state, "sessions.json");
    fs.mkdirSync(`${file}.tmp`); // the first write fails
    let checks = 0;
    let answer: ((e?: NodeJS.ErrnoException) => void) | null = null;
    // The retry's directory check stays pending until the test answers it.
    const f = new SnapshotFile(file, undefined, false, () => { checks += 1; return new Promise<void>((resolve, reject) => { answer = (e) => (e ? reject(e) : resolve()); }); });
    f.save("[1]");
    assert.equal(await within(f.settled(500), 1_500, null), false, "the write failed");
    const deadline = Date.now() + 5_000;
    while (checks === 0 && Date.now() < deadline) await sleep(20);
    assert.equal(checks, 1, "the retry is checking the directory");
    fs.rmSync(state, { recursive: true, force: true }); // and the directory is gone
    f.save("[2]");
    assert.equal(await within(f.settled(Infinity), 2_000, null), true, "answered while the check is still pending");
    assert.equal(fs.readFileSync(file, "utf8"), "[2]", "the newer content is written (its directory made again)");
    answer!(Object.assign(new Error("gone"), { code: "ENOENT" }));
    await sleep(50);
    assert.equal(fs.readFileSync(file, "utf8"), "[2]");
  });
  test("content equal to what is on disk is not written again; newer content is, and so is the content of a write that failed", async () => {
    const file = path.join(tmpdir(), "connector.json");
    const f = new SnapshotFile(file, undefined, true);
    f.save("a");
    f.save("a"); // while the first write is under way
    assert.equal(await f.settled(), true);
    // A second link to the inode written: a rewrite (a new file renamed over this one) would leave it the only one.
    const seen = `${file}.seen`;
    fs.linkSync(file, seen);
    for (let i = 0; i < 5; i++) f.save("a");
    assert.equal(await f.settled(), true);
    assert.equal(fs.statSync(seen).nlink, 2, "the same content is not written again");
    f.save("b");
    assert.equal(await f.settled(), true);
    assert.equal(fs.readFileSync(file, "utf8"), "b");
    fs.mkdirSync(`${file}.tmp`); // the next write fails
    f.save("c");
    assert.equal(await f.settled(500), false);
    fs.rmdirSync(`${file}.tmp`);
    f.save("c");
    assert.equal(await f.settled(), true, "a failed write's content is written by the next save of it");
    assert.equal(fs.readFileSync(file, "utf8"), "c");
    f.close();
  });
  test("touch() stamps the time of a file that is on disk without writing it, and does not make one that is gone", async () => {
    const dir = tmpdir();
    const file = path.join(dir, "connector.json");
    const f = new SnapshotFile(file, undefined, true);
    f.touch(); // nothing saved yet: nothing to stamp
    assert.equal(fs.existsSync(file), false);
    f.save("a");
    assert.equal(await f.settled(), true);
    const seen = `${file}.seen`;
    fs.linkSync(file, seen);
    const old = (Date.now() - 3_600_000) / 1000;
    fs.utimesSync(file, old, old);
    f.touch();
    const deadline = Date.now() + 5_000;
    while (Date.now() - fs.statSync(seen).mtimeMs > 60_000 && Date.now() < deadline) await sleep(20);
    assert.ok(Date.now() - fs.statSync(seen).mtimeMs < 60_000, "stamped now");
    assert.equal(fs.statSync(seen).nlink, 2, "not written again");
    fs.rmSync(file);
    fs.rmSync(seen);
    f.touch();
    await sleep(100);
    assert.equal(fs.existsSync(file), false, "a file that is gone is not made again");
    f.close();
  });
  test("a touch() asked while a write or another stamp is under way is done once that is over, not dropped", async () => {
    const file = path.join(tmpdir(), "connector.json");
    const stamps: Array<() => void> = [];
    const f = new SnapshotFile(file, undefined, true, undefined, () => new Promise<void>((resolve) => { stamps.push(resolve); }));
    const until = async (what: string, ok: () => boolean) => {
      const deadline = Date.now() + 5_000;
      while (!ok() && Date.now() < deadline) await sleep(10);
      assert.ok(ok(), what);
    };
    f.save("a");
    f.touch(); // the write is under way: its data may be older than this heartbeat
    assert.equal(stamps.length, 0);
    assert.equal(await f.settled(), true);
    await until("stamped once the write is over", () => stamps.length === 1);
    f.touch(); // that stamp is still under way
    f.touch();
    await sleep(50);
    assert.equal(stamps.length, 1, "one stamp at a time");
    stamps[0]!();
    await until("stamped again once the first stamp is over", () => stamps.length === 2);
    stamps[1]!();
    await sleep(50);
    assert.equal(stamps.length, 2, "the two asked meanwhile are one stamp");
    f.close();
  });
  test("one failed write of sessions.json.pending does not hold back every later event (written() settles)", async () => {
    const dir = tmp();
    const file = path.join(dir, "sessions.json");
    fs.mkdirSync(`${file}.pending.tmp`);
    const store = new SessionStore(file);
    store.addPending(SID, "a1");
    assert.equal(await within(store.flushed(1_000), 2_000, null), false, "the pending list could not be written");
    fs.rmdirSync(`${file}.pending.tmp`);
    store.put(SID, { agent_id: "fake", acp_session_id: null, cwd: dir, status: "active", mode: null, created_at: "" });
    assert.equal(await within<boolean | null>(store.written(), 3_000, null), true, "written() settles once the disk answers");
    assert.deepEqual(JSON.parse(fs.readFileSync(`${file}.pending`, "utf8")), [{ session_id: SID, action_id: "a1" }]);
  });
  test("recordsWritten() answers for the session records alone: a pending list that cannot be written does not make it false", async () => {
    const dir = tmp();
    const file = path.join(dir, "sessions.json");
    fs.mkdirSync(`${file}.pending.tmp`);
    const store = new SessionStore(file);
    store.addPending(SID, "a1");
    store.put(SID, { agent_id: "fake", acp_session_id: null, cwd: dir, status: "active", mode: null, created_at: "" });
    assert.equal(await within<boolean | null>(store.recordsWritten(), 3_000, null), true);
    assert.equal(await within<boolean | null>(store.written(), 3_000, null), false);
    fs.rmdirSync(`${file}.pending.tmp`);
    fs.mkdirSync(`${file}.tmp`);
    store.patch(SID, { mode: "x" });
    assert.equal(await within<boolean | null>(store.recordsWritten(), 3_000, null), false);
  });
  test("an outbox event that waits on a record whose write failed is still written and handed out", async () => {
    const dir = tmp();
    const file = path.join(dir, "sessions.json");
    fs.mkdirSync(`${file}.tmp`);
    const store = new SessionStore(file);
    store.put(SID, { agent_id: "fake", acp_session_id: null, cwd: dir, status: "active", mode: null, created_at: "" });
    assert.equal(await within(store.flushed(1_000), 2_000, null), false);
    fs.rmdirSync(`${file}.tmp`);
    store.addPending(SID, "a1");
    const o = new Outbox({ dir: path.join(dir, "outbox") });
    o.append(SID, "permissionRequest", { actionId: "a1" }, undefined, store.written());
    assert.equal(await within(o.flush().then(() => true), 3_000, false), true, "the outbox is not stuck behind the failed write");
    assert.deepEqual(o.pending(10).map((e) => e.type), ["permissionRequest"]);
  });
});

describe("permission book", () => {
  const options = normalizeOptions([
    { optionId: "allow-once", name: "Yes", kind: "allow_once" }, { optionId: "allow-with-updates", name: "Always", kind: "allow_always" }, { optionId: "reject", name: "No", kind: "reject_once" },
  ]);
  test("normalizeOptions keeps the adapter's ids verbatim, drops junk, caps the list", () => {
    assert.deepEqual(options.map((o) => o.optionId), ["allow-once", "allow-with-updates", "reject"]);
    assert.deepEqual(normalizeOptions([{ optionId: "" }, { name: "x" }, 7, null, { optionId: "k" }]), [{ optionId: "k", name: "k", kind: "allow_once" }]);
    assert.deepEqual(normalizeOptions("nope"), []);
    assert.equal(normalizeOptions(Array.from({ length: 40 }, (_, i) => ({ optionId: `o${i}` }))).length, 12);
  });
  test("only an offered option answers; anything else leaves the request waiting", () => {
    const answers: Array<string | null> = [];
    const book = new PermissionBook(60_000, () => {});
    const p = book.open(options, (id) => ({ actionId: id }), (o) => answers.push(o));
    assert.deepEqual(book.decide(p.actionId, "bypass-everything"), { ok: false, reason: "option_not_offered" });
    assert.deepEqual(book.decide("nope", "allow-once"), { ok: false, reason: "unknown_action" });
    assert.deepEqual(answers, []);
    assert.equal(book.size, 1);
    assert.deepEqual(book.decide(p.actionId, "allow-with-updates"), { ok: true, optionId: "allow-with-updates" });
    assert.deepEqual(answers, ["allow-with-updates"]);
    assert.deepEqual(book.decide(p.actionId, "allow-once"), { ok: false, reason: "unknown_action" }, "answered once however often it is clicked");
  });
  test("an unanswered request is answered cancelled after the time-to-live", async () => {
    const answers: Array<string | null> = [];
    const expired: string[] = [];
    const book = new PermissionBook(40, (id) => expired.push(id));
    const p = book.open(options, (id) => ({ actionId: id }), (o) => answers.push(o));
    await sleep(120);
    assert.deepEqual(answers, [null]);
    assert.deepEqual(expired, [p.actionId]);
    assert.equal(book.size, 0);
  });
  test("a request that parks is not cancelled at the time-to-live: said parked once, answerable, then cancelled at the end of its park", async () => {
    const answers: Array<string | null> = [];
    const expired: Array<[string, string]> = [];
    const parked: Array<[string, number]> = [];
    const book = new PermissionBook(40, (id, by) => expired.push([id, by]));
    const t0 = Date.now();
    const p = book.open(options, (id) => ({ actionId: id }), (o) => answers.push(o), { maxMs: 300, onPark: (id, until) => parked.push([id, until]) });
    await sleep(120);
    assert.deepEqual(answers, []);
    assert.equal(parked.length, 1);
    assert.equal(parked[0]![0], p.actionId);
    assert.ok(parked[0]![1] >= t0 + 300 && parked[0]![1] <= Date.now() + 300);
    assert.equal(p.parkedUntil, parked[0]![1]);
    await sleep(350);
    assert.deepEqual(answers, [null]);
    assert.deepEqual(expired, [[p.actionId, "park_expired"]]);
    assert.equal(book.size, 0);
    // Answered while parked: settled once, nothing expires later.
    const late: Array<string | null> = [];
    const q = book.open(options, (id) => ({ actionId: id }), (o) => late.push(o), { maxMs: 300, onPark: () => {} });
    await sleep(80);
    assert.deepEqual(book.decide(q.actionId, "allow-once"), { ok: true, optionId: "allow-once" });
    await sleep(350);
    assert.deepEqual(late, ["allow-once"]);
    assert.equal(expired.length, 1);
  });
  test("a park no longer than the time-to-live is no park: the request ends at the time-to-live, by timeout", async () => {
    const expired: Array<[string, string]> = [];
    let parkedCalls = 0;
    const book = new PermissionBook(40, (id, by) => expired.push([id, by]));
    const p = book.open(options, (id) => ({ actionId: id }), () => {}, { maxMs: 40, onPark: () => { parkedCalls++; } });
    await sleep(120);
    assert.deepEqual(expired, [[p.actionId, "timeout"]]);
    assert.equal(parkedCalls, 0);
  });
  test("cancelAll answers every waiting request cancelled", () => {
    const answers: Array<string | null> = [];
    const book = new PermissionBook(60_000, () => {});
    book.open(options, (id) => ({ actionId: id }), (o) => answers.push(o));
    book.open(options, (id) => ({ actionId: id }), (o) => answers.push(o));
    assert.equal(book.cancelAll().length, 2);
    assert.deepEqual(answers, [null, null]);
  });
  test("boundedInput passes a small input through and cuts a large one", () => {
    assert.deepEqual(boundedInput({ a: 1 }), { a: 1 });
    assert.equal(boundedInput(undefined), null);
    const big = boundedInput({ content: "x".repeat(10_000) }) as string;
    assert.equal(typeof big, "string");
    assert.match(big, /truncated, \d+ bytes in all/);
  });

  describe("auto-allow", () => {
    const cwd = fs.realpathSync(tmp());
    fs.mkdirSync(path.join(cwd, "docs"));
    fs.mkdirSync(path.join(cwd, "src"));
    const rules = [{ kind: "edit", pathGlob: "docs/**" }];
    const call = (kind: string, ...paths: string[]) => ({ kind, locations: paths.map((p) => ({ path: p })) });
    const cases: Array<[string, Record<string, unknown>, boolean]> = [
      ["an edit inside docs", call("edit", path.join(cwd, "docs", "a.md")), true],
      ["a relative path inside docs", call("edit", "docs/a.md"), true],
      ["an edit outside the glob", call("edit", path.join(cwd, "src", "a.ts")), false],
      ["another kind in docs", call("execute", path.join(cwd, "docs", "a.md")), false],
      ["one path in, one out", call("edit", path.join(cwd, "docs", "a.md"), path.join(cwd, "src", "a.ts")), false],
      ["a path that climbs out of the directory", call("edit", path.join(cwd, "docs", "..", "..", "etc", "x")), false],
      ["no path at all", { kind: "edit" }, false],
      ["a path only in the raw input", { kind: "edit", rawInput: { file_path: path.join(cwd, "docs", "b.md") } }, true],
    ];
    for (const [name, toolCall, want] of cases) test(name, () => assert.equal(matchAutoAllow(rules, toolCall, cwd) !== null, want));
    test("no rules never matches", () => assert.equal(matchAutoAllow([], call("edit", "docs/a.md"), cwd), null));
    test("a rule that matches every path still cannot reach outside the directory", () => {
      const everything = [{ kind: "edit", pathGlob: "**" }];
      const outside = fs.realpathSync(tmp("cc-outside-"));
      assert.equal(matchAutoAllow(everything, call("edit", path.join(outside, "x.txt")), cwd), null);
      assert.equal(matchAutoAllow(everything, call("edit", "../../x"), cwd), null);
      assert.notEqual(matchAutoAllow(everything, call("edit", "docs/a.md"), cwd), null);
    });
  });
});

describe("credentials are never sent over plain http", () => {
  test("the client, the token refresh and the device sign-in all refuse an http URL that is not this machine, without making a request", async () => {
    const { ClawClient } = await import("../src/claw-client.js");
    const mustNotBeCalled = (async () => { throw new Error("a request was made"); }) as unknown as typeof fetch;
    assert.throws(() => new ClawClient({ server: "http://claw.example/api", tokens: { async bearer() { return "t"; }, invalidate() {} }, fetch: mustNotBeCalled }), UrlError);
    const p = new DeviceTokenProvider({ creds: { v: 1, server: "s", kind: "device", identity_url: "http://identity.example", refresh_token: "r", saved_at: "" }, save: () => {}, fetch: mustNotBeCalled });
    await assert.rejects(p.bearer(), UrlError);
    await assert.rejects(deviceLogin({ identityUrl: "http://identity.example", deviceName: "h", fetch: mustNotBeCalled }), UrlError);
  });
});

describe("Claw client credentials", () => {
  test("a 401 that is not a revocation gets one retry with a fresh credential; a second 401 is an error", async () => {
    const { FakeClaw } = await import("./support/fake-claw.js");
    const { ClawClient, HttpError } = await import("../src/claw-client.js");
    const claw = await FakeClaw.start();
    try {
      let issued = 0;
      const tokens = { async bearer() { return issued === 0 ? "stale" : "good-token"; }, invalidate() { issued++; } };
      const client = new ClawClient({ server: claw.url, tokens });
      assert.equal(await client.register("n", "v"), claw.connectorId, "the retry carried the new credential");
      assert.equal(issued, 1);
      const never = new ClawClient({ server: claw.url, tokens: { async bearer() { return "stale"; }, invalidate() {} } });
      await assert.rejects(never.register("n", "v"), (e) => e instanceof HttpError && e.status === 401);
    } finally { await claw.close(); }
  });
});

describe("session store: permission requests nobody answered", () => {
  test("kept until answered, handed back once after a crash", async () => {
    const file = path.join(tmp(), "sessions.json");
    const a = new SessionStore(file);
    a.addPending("s1", "a1"); a.addPending("s1", "a2"); a.addPending("s2", "b1");
    a.removePending("s1", "a1");
    assert.equal(await a.flushed(), true);
    const b = new SessionStore(file);
    assert.deepEqual(b.takePending(), [{ session_id: "s1", action_id: "a2" }, { session_id: "s2", action_id: "b1" }]);
    assert.equal(await b.flushed(), true);
    assert.deepEqual(new SessionStore(file).takePending(), [], "forgotten once handed back");
  });
});

describe("command ledger", () => {
  test("the cursor sent to the server never passes a command still in flight", () => {
    const l = new CommandLedger();
    l.begin(1, "a"); l.begin(2, "b"); l.begin(3, "c");
    l.end(2, "b");
    assert.equal(l.cursor, 0, "1 is still running: the server must keep it");
    l.end(1, "a");
    assert.equal(l.cursor, 2, "3 is still running");
    l.end(3, "c");
    assert.equal(l.cursor, 3);
  });
  test("seen: by number at or below the cursor, by id, and while in flight", () => {
    const l = new CommandLedger(5, ["old"]);
    assert.deepEqual([l.seen(5, "x"), l.seen(6, "old"), l.seen(6, "new")], [true, true, false]);
    l.begin(6, "new");
    assert.deepEqual([l.seen(6, "other"), l.seen(7, "new"), l.seen(7, "fresh")], [true, true, false]);
  });
  test("the id list is bounded", () => {
    const l = new CommandLedger();
    for (let i = 1; i <= 600; i++) { l.begin(i, `c${i}`); l.end(i, `c${i}`); }
    assert.equal(l.recentIds.length, 500);
    assert.equal(l.recentIds.at(-1), "c600");
  });
});

describe("audit log", () => {
  test("one JSON object per line, appended 0600; a detail field can never overwrite what the record is; secrets in details are masked", async () => {
    const file = path.join(tmp(), "state", "audit.jsonl");
    const a = fileAudit(file, () => 1_700_000_000_000);
    a.record("auto_allow", { kind: "edit", note: "Bearer abcdefghijklmnopqrstuvwxyz0123" });
    a.record("second");
    await a.flush?.();
    const lines = fs.readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(lines.map((l) => l.kind), ["auto_allow", "second"]);
    assert.equal(lines[0].ts, "2023-11-14T22:13:20.000Z");
    assert.equal(lines[0].note, "[hidden]");
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  });
});

describe("credentials file", () => {
  const creds: Credentials = { v: 1, server: "http://x", kind: "device", identity_url: "http://id", client_id: "claw-connector", refresh_token: "r1", saved_at: "now" };
  test("written 0600 and read back; a lax mode is refused", () => {
    const file = path.join(tmp(), "cfg", "credentials.json");
    saveCredentials(file, creds);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(loadCredentials(file), creds);
    fs.chmodSync(file, 0o644);
    assert.throws(() => loadCredentials(file), (e) => e instanceof CredentialsError && /readable by other users/.test(e.message));
    fs.chmodSync(file, 0o640);
    assert.throws(() => loadCredentials(file), CredentialsError);
  });
  test("missing is null; garbage is an error", () => {
    const d = tmp();
    assert.equal(loadCredentials(path.join(d, "none.json")), null);
    fs.writeFileSync(path.join(d, "bad.json"), "{nope", { mode: 0o600 });
    assert.throws(() => loadCredentials(path.join(d, "bad.json")), CredentialsError);
    fs.writeFileSync(path.join(d, "odd.json"), '{"v":1}', { mode: 0o600 });
    assert.throws(() => loadCredentials(path.join(d, "odd.json")), CredentialsError);
  });
});

describe("token provider (rotating refresh)", () => {
  test("refreshes before expiry, stores the NEW refresh token before using the access token, and is single-flight", async () => {
    const id = await FakeIdentity.start();
    try {
      id.refreshTokens.add("r1");
      let clock = 1_000_000;
      const saved: string[] = [];
      const p = new DeviceTokenProvider({
        creds: { v: 1, server: "s", kind: "device", identity_url: id.url, refresh_token: "r1", saved_at: "" },
        save: (c) => saved.push(c.refresh_token!), now: () => clock, skewMs: 60_000,
      });
      const [a, b, c] = await Promise.all([p.bearer(), p.bearer(), p.bearer()]);
      assert.equal(id.requests.filter((r) => r.form.grant_type === "refresh_token").length, 1, "one refresh for three callers");
      assert.deepEqual([a, b, c], ["access-1", "access-1", "access-1"]);
      assert.deepEqual(saved, ["refresh-1"]);
      assert.equal(await p.bearer(), "access-1", "still fresh: no second refresh");
      clock += 241_000; // 300 s lifetime, 60 s skew
      assert.equal(await p.bearer(), "access-2");
      assert.deepEqual(saved, ["refresh-1", "refresh-2"]);
      p.invalidate();
      assert.equal(await p.bearer(), "access-3");
      assert.ok(id.requests.filter((r) => r.form.grant_type === "refresh_token").every((r) => r.form.scope === "claw.connector"), "every refresh asks for it again");
    } finally { await id.close(); }
  });
  test("an invalid_grant means the sign-in was revoked; a network failure is only transient", async () => {
    const id = await FakeIdentity.start();
    try {
      const mk = () => new DeviceTokenProvider({ creds: { v: 1, server: "s", kind: "device", identity_url: id.url, refresh_token: "stale", saved_at: "" }, save: () => {} });
      await assert.rejects(mk().bearer(), GrantRevokedError);
      const dead = new DeviceTokenProvider({ creds: { v: 1, server: "s", kind: "device", identity_url: "http://127.0.0.1:1", refresh_token: "r", saved_at: "" }, save: () => {} });
      await assert.rejects(dead.bearer(), TransientAuthError);
      id.refreshError = "temporarily_unavailable";
      await assert.rejects(mk().bearer(), TransientAuthError);
    } finally { await id.close(); }
  });
});

describe("device authorization flow (RFC 8628)", () => {
  const run = async (script: FakeIdentity["pollScript"], tweak: (i: FakeIdentity) => void = () => {}) => {
    const id = await FakeIdentity.start();
    id.pollScript = script;
    tweak(id);
    const waits: number[] = [];
    const lines: string[] = [];
    try {
      const out = await deviceLogin({ identityUrl: id.url, deviceName: "dev-box", sleep: async (ms) => { waits.push(ms); }, print: (l) => lines.push(l) }).then((tok): { tok?: Awaited<ReturnType<typeof deviceLogin>>; error?: any } => ({ tok }), (error): { tok?: undefined; error?: any } => ({ error }));
      return { id, waits, lines, ...out };
    } finally { await id.close(); }
  };
  test("pending, then slow_down (the interval grows by 5 s), then the tokens", async () => {
    const r = await run(["authorization_pending", "authorization_pending", "slow_down", "ok"]);
    assert.deepEqual(r.waits, [1000, 1000, 1000, 6000], "polls at the server's interval; slow_down adds 5 s");
    assert.equal(r.tok?.refresh_token, "refresh-1");
    assert.match(r.lines.join("\n"), /ABCD-EFGH/);
    const auth = r.id.requests[0]!;
    assert.deepEqual([auth.path, auth.form.client_id, auth.form.device_name], ["/oauth/device_authorization", "claw-connector", "dev-box"]);
    assert.equal(auth.form.scope, "claw.connector", "the scope Claw's connector routes require is asked for, not left to the provider's defaults");
    const poll = r.id.requests[1]!;
    assert.deepEqual([poll.form.grant_type, poll.form.device_code], ["urn:ietf:params:oauth:grant-type:device_code", "dev-code-1"]);
  });
  test("denied in the browser", async () => {
    const r = await run(["authorization_pending", "access_denied"]);
    assert.ok(r.error instanceof DeviceFlowError && r.error.code === "access_denied");
  });
  test("the server says the code expired", async () => {
    const r = await run(["expired_token"]);
    assert.ok(r.error instanceof DeviceFlowError && r.error.code === "expired_token");
  });
  test("the code's own lifetime ends the wait even if the server keeps saying pending", async () => {
    const id = await FakeIdentity.start();
    id.pollScript = ["authorization_pending"];
    id.expiresIn = 30;
    let clock = 0;
    try {
      const err = await deviceLogin({ identityUrl: id.url, deviceName: "h", sleep: async (ms) => { clock += ms; }, now: () => clock }).catch((e) => e);
      assert.ok(err instanceof DeviceFlowError && err.code === "expired_token");
      assert.ok(id.polls.length >= 2 && id.polls.length <= 31);
    } finally { await id.close(); }
  });
  test("a service that keeps answering 5xx ends the flow after five answers, but one that recovers is waited for", async () => {
    const dead = await run(["server_error"]);
    assert.ok(dead.error instanceof DeviceFlowError && dead.error.code === "unreachable");
    assert.equal(dead.id.polls.length, 5);
    const flaky = await run(["server_error", "server_error", "authorization_pending", "server_error", "server_error", "ok"]);
    assert.equal(flaky.tok?.refresh_token, "refresh-1", "a real answer in between starts the count again");
  });
  test("an unreachable identity service ends the flow after a few tries", async () => {
    const err = await deviceLogin({ identityUrl: "http://127.0.0.1:1", deviceName: "h", sleep: async () => {} }).catch((e) => e);
    assert.ok(err instanceof DeviceFlowError && err.code === "unreachable");
  });
});

describe("recorded child processes", () => {
  test("only a recorded process whose start time still matches is signalled", async () => {
    const dir = tmp();
    const reg = new ChildRegistry(path.join(dir, "children.json"));
    const mine = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { detached: true, stdio: "ignore" });
    const bystander = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { detached: true, stdio: "ignore" });
    const stale = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { detached: true, stdio: "ignore" });
    try {
      reg.add({ pid: mine.pid!, pgid: mine.pid!, agent_id: "a", session_id: "s" });
      // A record whose pid now belongs to a different process (wrong start time) must be left alone.
      reg.add({ pid: stale.pid!, pgid: stale.pid!, agent_id: "a", session_id: "s", start: "1" });
      const res = await reg.killAll(500);
      assert.deepEqual(res.killed, [mine.pid]);
      assert.deepEqual(res.skipped, [stale.pid]);
      await sleep(100);
      assert.equal(processStart(mine.pid!), null, "the recorded process is gone");
      assert.notEqual(processStart(bystander.pid!), null, "an unrecorded process is untouched");
      assert.notEqual(processStart(stale.pid!), null, "a recycled pid is untouched");
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "children.json"), "utf8")), []);
    } finally {
      for (const p of [mine, bystander, stale]) { try { process.kill(-p.pid!, "SIGKILL"); } catch { /* gone */ } }
    }
  });
  const orphaned = async (reg: ChildRegistry) => {
    // A leader (think: an npx wrapper) that starts the real agent in its group and then dies, as when the connector was killed hard.
    const script = "const {spawn}=require('child_process');const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});console.log(c.pid);setInterval(()=>{},1000)";
    const leader = spawn(process.execPath, ["-e", script], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    const agent = Number(await new Promise<string>((r) => leader.stdout!.once("data", (d) => r(String(d).trim()))));
    reg.add({ pid: leader.pid!, pgid: leader.pid!, agent_id: "a", session_id: "s" }); // records the leader's start time while it lives
    const gone = new Promise<void>((r) => leader.once("exit", () => r()));
    process.kill(leader.pid!, "SIGKILL");
    await gone;
    assert.equal(processStart(leader.pid!), null, "the leader is gone");
    assert.notEqual(processStart(agent), null, "the agent it started is still running, in the leader's group");
    return { leader, agent };
  };
  test("an agent left behind by a dead group leader is still stopped (killAll), by the group it was recorded in", async () => {
    const reg = new ChildRegistry(path.join(tmp(), "children.json"));
    const { leader, agent } = await orphaned(reg);
    try {
      assert.equal(reg.isOurs(reg.list()[0]!), true);
      const res = await reg.killAll(500);
      assert.deepEqual(res.killed, [leader.pid]);
      await sleep(100);
      assert.equal(processStart(agent), null);
    } finally { try { process.kill(-leader.pid!, "SIGKILL"); } catch { /* gone */ } }
  });
  test("the same through kill() of one record, which is what an adapter's own stop uses", async () => {
    const reg = new ChildRegistry(path.join(tmp(), "children.json"));
    const { leader, agent } = await orphaned(reg);
    try {
      assert.equal(await reg.kill(leader.pid!, 500), true);
      await sleep(100);
      assert.equal(processStart(agent), null);
      assert.deepEqual(reg.list(), []);
    } finally { try { process.kill(-leader.pid!, "SIGKILL"); } catch { /* gone */ } }
  });
  test("a record whose leader is gone and whose group is empty is just dropped", async () => {
    const reg = new ChildRegistry(path.join(tmp(), "children.json"));
    const p = spawn(process.execPath, ["-e", "0"], { detached: true, stdio: "ignore" });
    reg.add({ pid: p.pid!, pgid: p.pid!, agent_id: "a", session_id: "s" });
    await new Promise<void>((r) => p.once("exit", () => r()));
    const res = await reg.killAll(200);
    assert.deepEqual([res.killed, res.skipped], [[], [p.pid]]);
  });
  test("a recorded group is stopped as a whole, grandchildren included", async () => {
    const dir = tmp();
    const reg = new ChildRegistry(path.join(dir, "children.json"));
    const script = "const {spawn}=require('child_process');const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit'});console.log(c.pid);setInterval(()=>{},1000)";
    const leader = spawn(process.execPath, ["-e", script], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    const grandchild = Number(await new Promise<string>((r) => leader.stdout!.once("data", (d) => r(String(d).trim()))));
    try {
      reg.add({ pid: leader.pid!, pgid: leader.pid!, agent_id: "a", session_id: "s" });
      assert.notEqual(processStart(grandchild), null);
      const t0 = Date.now();
      await reg.killAll(5000);
      assert.ok(Date.now() - t0 < 2500, "the whole group got SIGTERM at once; nothing waited for the SIGKILL after the grace period");
      await sleep(100);
      assert.equal(processStart(grandchild), null, "the leader's child died with its group");
    } finally { try { process.kill(-leader.pid!, "SIGKILL"); } catch { /* gone */ } }
  });
});
