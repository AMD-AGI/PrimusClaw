// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The history a session's event stream (`GET /v1/chat/sessions/:id/messages`) sends before its live events.
 *
 * Every connection without `?after=` used to read the session's whole history into this process in one statement and
 * write all of it to the client; an assistant session reached 33,196 events (28.6 MB), and the web console and the
 * Teams worker open such a connection on every visit and every turn. Now a connection that does not say where it resumes
 * gets the last SSE_HISTORY_TAIL events and a marker that says older ones exist (`has_more`), `?history=all` asks for
 * everything, and the history is read a page at a time. `after` (and Last-Event-ID) is placed by row, so `claw-10`
 * follows `claw-9` (comparing ids as text lost it).
 *
 * Driven through the route on PGlite (no NATS here, so the live part ends at once and the reply is the history).
 * Also: the Anthropic-compatible stream's history and an A2A task's artifacts read only the latest rows.
 */

import test, { after, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import Fastify, { type FastifyInstance } from "fastify";

import { SSE_HISTORY_TAIL } from "../src/config.js";
import { db } from "../src/infra/db.js";
import { drained, HISTORY_PAGE_ROWS, inStreamOrder, registerEventRoutes } from "../src/routes/events.js";
import { streamHistoryRows } from "../src/routes/anthropic-managed-agents.js";
import { latestResults } from "../src/routes/a2a.js";
import { startHarness, type Harness } from "./scenario-harness.js";

const OWNER = { userId: "u-owner", userName: "u-owner", roles: ["default"], platformKey: "pk", virtualKey: "vk" };
const SID = "s-long";

let h: Harness;
let app: FastifyInstance;
/** Rows each statement on claw_session_events handed back, in order. */
let rowsRead: number[] = [];
/** Run after each page of history is read (a writer racing the stream). */
let afterPage: (() => Promise<void>) | undefined;

before(async () => {
  h = await startHarness();
  const harnessQuery = db.query;
  db.query = (async (text: string, params?: unknown[]) => {
    const r = await (harnessQuery as (t: string, p?: unknown[]) => Promise<{ rows: unknown[]; rowCount: number }>)(text, params);
    if (/FROM claw_session_events/.test(text)) {
      rowsRead.push(r.rows.length);
      if (/LIMIT \$\d+$/.test(text.trim()) && afterPage) await afterPage();
    }
    return r;
  }) as typeof db.query;
  app = Fastify();
  app.addHook("preHandler", async (req) => { (req as unknown as { user: unknown }).user = OWNER; });
  await registerEventRoutes(app);
  await app.ready();
});
beforeEach(async () => {
  await h.reset();
  rowsRead = [];
  afterPage = undefined;
  await h.sql("INSERT INTO claw_sessions (session_id, user_id) VALUES ($1, $2)", [SID, OWNER.userId]);
});
after(async () => {
  await app?.close();
  await h?.close();
});

/** Events claw-<from>..claw-<to> in that order; every `subEvery`-th one (when set) belongs to sub-agent `sub-a`. */
async function seed(to: number, subEvery = 0, from = 1, event = "toolUsed"): Promise<void> {
  await h.sql(
    `INSERT INTO claw_session_events (event_id, session_id, event, data)
     SELECT 'claw-' || g, $1, $5,
            CASE WHEN $3 > 0 AND g % $3 = 0
                 THEN jsonb_build_object('type', $5::text, 'n', g, 'subagent_id', 'sub-a')
                 ELSE jsonb_build_object('type', $5::text, 'n', g) END
       FROM generate_series($4::int, $2::int) g ORDER BY g`,
    [SID, to, subEvery, from, event],
  );
  rowsRead = [];
}

interface Stream { status: number; ns: number[]; ids: string[]; marker: Record<string, unknown> | null }

async function stream(query = "", headers: Record<string, string> = {}): Promise<Stream> {
  const res = await app.inject({ method: "GET", url: `/v1/chat/sessions/${SID}/messages${query}`, headers });
  const ns: number[] = [];
  const ids: string[] = [];
  let marker: Record<string, unknown> | null = null;
  for (const frame of res.body.split("\n\n")) {
    const event = /^event: (.+)$/m.exec(frame)?.[1];
    const data = /^data: (.*)$/m.exec(frame)?.[1];
    if (!event || data === undefined) continue;
    const parsed = JSON.parse(data) as Record<string, unknown>;
    if (event === "historyComplete") { marker = parsed; continue; }
    assert.equal(marker, null, "no event after the marker");
    ns.push(parsed.n as number);
    ids.push(/^id: (.+)$/m.exec(frame)![1]);
  }
  return { status: res.statusCode, ns, ids, marker };
}

const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i);

test("without after, a long session sends its last SSE_HISTORY_TAIL events and says older ones exist", async () => {
  const total = SSE_HISTORY_TAIL + 1000;
  await seed(total);
  const s = await stream();
  assert.equal(s.status, 200);
  assert.deepEqual(s.ns, range(total - SSE_HISTORY_TAIL + 1, total));
  assert.deepEqual(s.marker, { type: "historyComplete", count: SSE_HISTORY_TAIL, has_more: true });
  assert.ok(Math.max(...rowsRead) <= HISTORY_PAGE_ROWS, `no statement handed back more than a page: ${rowsRead}`);
});

test("a session shorter than the tail is sent whole, and the marker says nothing is left out", async () => {
  await seed(30);
  const s = await stream();
  assert.deepEqual(s.ns, range(1, 30));
  assert.deepEqual(s.marker, { type: "historyComplete", count: 30, has_more: false });
});

test("history=all sends the whole history, a page at a time", async () => {
  const total = SSE_HISTORY_TAIL + 1000;
  await seed(total);
  const s = await stream("?history=all");
  assert.deepEqual(s.ns, range(1, total));
  assert.deepEqual(s.marker, { type: "historyComplete", count: total, has_more: false });
  assert.ok(Math.max(...rowsRead) <= HISTORY_PAGE_ROWS, `no statement handed back more than a page: ${rowsRead}`);
});

test("after=claw-9 is followed by claw-10: the cursor is placed by row, not compared as text", async () => {
  await seed(12);
  const s = await stream("?after=claw-9");
  assert.deepEqual(s.ids, ["claw-10", "claw-11", "claw-12"]);
  assert.deepEqual(s.marker, { type: "historyComplete", count: 3, has_more: false });
});

test("Last-Event-ID resumes the same way as after", async () => {
  await seed(12);
  const s = await stream("", { "last-event-id": "claw-9" });
  assert.deepEqual(s.ids, ["claw-10", "claw-11", "claw-12"]);
});

test("after is not cut to the tail: a reconnect gets everything it missed, a page at a time", async () => {
  const total = SSE_HISTORY_TAIL + 1000;
  await seed(total);
  const s = await stream("?after=claw-5");
  assert.deepEqual(s.ns, range(6, total));
  assert.equal(s.marker?.has_more, false);
  assert.ok(Math.max(...rowsRead) <= HISTORY_PAGE_ROWS, `no statement handed back more than a page: ${rowsRead}`);
});

/** Rows stored in the order given, whatever their stream sequence: what two API replicas storing at the same time leave. */
async function store(...rows: Array<[id: string, data: Record<string, unknown>]>): Promise<void> {
  for (const [id, data] of rows) {
    await h.sql("INSERT INTO claw_session_events (event_id, session_id, event, data) VALUES ($1, $2, $3, $4)", [id, SID, data.type, JSON.stringify(data)]);
  }
}

test("events stored out of order are sent in the order they were published", async () => {
  await store(
    ["claw-1700000000001", { type: "UserMessage" }],
    ["claw-12", { type: "toolUsed", actionId: "a", status: "success" }],
    ["claw-11", { type: "toolUsed", actionId: "a", status: "start" }],
    ["claw-14", { type: "ResultMessage" }],
    ["claw-13", { type: "AssistantMessage" }],
    ["claw-1700000000002", { type: "UserMessage" }],
    ["claw-15", { type: "AssistantMessage" }],
  );
  const s = await stream();
  assert.deepEqual(s.ids, ["claw-1700000000001", "claw-11", "claw-12", "claw-13", "claw-14", "claw-1700000000002", "claw-15"]);
  // A client that lost its connection after any of them gets each later one once.
  assert.deepEqual((await stream("", { "last-event-id": "claw-11" })).ids, ["claw-12", "claw-13", "claw-14", "claw-1700000000002", "claw-15"]);
  assert.deepEqual((await stream("?after=claw-13")).ids, ["claw-14", "claw-1700000000002", "claw-15"]);
});

test("a user message is a boundary: no event is moved across it", () => {
  const rows = ["claw-3", "claw-2", "claw-1700000000001", "claw-1", "not-an-id", "claw-5", "claw-4"].map((event_id) => ({ event_id }));
  assert.deepEqual(inStreamOrder(rows).map((r) => r.event_id), ["claw-2", "claw-3", "claw-1700000000001", "claw-1", "not-an-id", "claw-4", "claw-5"]);
  assert.deepEqual(inStreamOrder([]), []);
});

test("a pair swapped across the end of a page is sent in order, and a client that resumes at either gets the rest", async () => {
  await seed(HISTORY_PAGE_ROWS - 1);
  const n = HISTORY_PAGE_ROWS;
  await store([`claw-${n + 1}`, { type: "toolUsed", n: n + 1 }], [`claw-${n}`, { type: "toolUsed", n }], [`claw-${n + 2}`, { type: "toolUsed", n: n + 2 }]);
  const s = await stream("?history=all");
  assert.deepEqual(s.ns, range(1, n + 2));
  assert.deepEqual((await stream(`?after=claw-${n}`)).ns, [n + 1, n + 2]);
  assert.deepEqual((await stream(`?after=claw-${n + 1}`)).ns, [n + 2]);
  // The highest row of the page is its cursor, not the highest sequence.
  await h.sql("DELETE FROM claw_session_events WHERE event_id = 'claw-1'");
  assert.deepEqual((await stream("?history=all")).ns, range(2, n + 2));
});

test("a stream id the table does not hold yet resumes after the last stored event at or before it", async () => {
  await seed(9);
  await seed(12, 0, 12);   // claw-10 and claw-11 reached the client live and are not stored (yet)
  assert.deepEqual((await stream("?after=claw-10")).ids, ["claw-12"]);
  assert.deepEqual((await stream("?after=claw-99")).ids, []);
});

test("an after that is no event of this session is read as no after: the tail", async () => {
  await seed(5);
  const s = await stream("?after=not-an-event");
  assert.deepEqual(s.ns, range(1, 5));
  assert.equal(s.marker?.has_more, false);
});

test("the tail counts the events the caller is shown: subagent_id gets that sub-agent's last events", async () => {
  const total = 3 * (SSE_HISTORY_TAIL + 10);
  await seed(total, 3);
  const s = await stream("?subagent_id=sub-a");
  assert.equal(s.ns.length, SSE_HISTORY_TAIL);
  assert.ok(s.ns.every((n) => n % 3 === 0));
  assert.equal(s.ns[s.ns.length - 1], total);
  assert.equal(s.marker?.has_more, true);
});

test("the Anthropic-compatible stream's history is the last events, oldest first", async () => {
  await seed(50);
  const rows = await streamHistoryRows(SID, 10);
  assert.deepEqual(rows.map((r) => (r.data as { n: number }).n), range(41, 50));
  assert.deepEqual(rowsRead, [10]);
});

test("an A2A task's artifacts are its latest results, oldest first", async () => {
  await seed(250, 0, 1, "ResultMessage");
  const rows = await latestResults(SID);
  assert.deepEqual(rows.map((r) => (r.data as { n: number }).n), range(151, 250));
  assert.deepEqual(rowsRead, [100]);
});

test("the next page waits while the client has not taken the last one, and stops when it has gone", { timeout: 10_000 }, async () => {
  const fake = () => Object.assign(new EventEmitter(), { destroyed: false, writableEnded: false, writableNeedDrain: true }) as unknown as ServerResponse;
  assert.equal(await drained(fake(), false), true, "nothing buffered: go on at once");

  const slow = fake();
  let settled: boolean | undefined;
  void drained(slow, true).then((ok) => { settled = ok; });
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  assert.equal(settled, undefined, "buffered: wait");
  slow.emit("drain");
  await new Promise((r) => setImmediate(r));
  assert.equal(settled, true);

  const gone = fake();
  const waiting = drained(gone, true);
  gone.emit("close");
  assert.equal(await waiting, false);
  assert.equal(await drained(Object.assign(fake(), { destroyed: true }), false), false, "a closed response is not written to");
  // The write was held back, but the buffer has been flushed since (its `drain` already went): go on, do not wait for
  // another that never comes.
  assert.equal(await drained(Object.assign(fake(), { writableNeedDrain: false }), true), true, "a flushed buffer: go on at once");
});

test("the history is read to the newest row when it starts, once more for what came meanwhile, and no further", async () => {
  await seed(HISTORY_PAGE_ROWS + 100);
  let next = HISTORY_PAGE_ROWS + 100;
  let writes = 5;   // a writer adds a page after each page is read, five times (an unbounded history would send them all)
  afterPage = async () => {
    if (writes-- <= 0) return;
    const from = next + 1;
    next += HISTORY_PAGE_ROWS;
    await seed(next, 0, from);
  };
  const s = await stream("?history=all");
  // 600 when it started, and the 1000 stored while those two pages were sent; what came while those were sent is live.
  const sent = HISTORY_PAGE_ROWS + 100 + 2 * HISTORY_PAGE_ROWS;
  assert.deepEqual(s.ns, range(1, sent));
  assert.equal(s.marker?.count, sent);
  assert.equal(next, HISTORY_PAGE_ROWS + 100 + 5 * HISTORY_PAGE_ROWS, "the writer went on past what was sent");
});

test("events the stream never sends do not take places in the tail", async () => {
  await seed(SSE_HISTORY_TAIL);
  await seed(SSE_HISTORY_TAIL + 5, 0, SSE_HISTORY_TAIL + 1, "exec_complete");
  const s = await stream();
  assert.deepEqual(s.ns, range(1, SSE_HISTORY_TAIL));
  assert.equal(s.marker?.has_more, false);
});

/** One event `id` stored now (rows are stored in the order these are called). */
async function store1(id: string, n: number): Promise<void> {
  await h.sql(
    `INSERT INTO claw_session_events (event_id, session_id, event, data) VALUES ($1, $2, 'toolUsed', jsonb_build_object('type', 'toolUsed', 'n', $3::int))`,
    [id, SID, n],
  );
}

test("a stream event stored before a lower one still follows it: after is placed by sequence, not by row", async () => {
  // Several API replicas pull from one consumer: claw-11 can be stored before claw-10.
  await seed(9);
  await store1("user-a", 100);    // a row of the turn itself (no stream id), stored before the cursor
  await store1("claw-11", 11);
  await store1("claw-10", 10);
  await store1("user-b", 101);    // stored after the cursor
  await store1("claw-12", 12);
  assert.deepEqual((await stream("", { "last-event-id": "claw-10" })).ids, ["claw-11", "user-b", "claw-12"]);
  assert.deepEqual((await stream("?after=claw-11")).ids, ["user-b", "claw-12"]);
});

test("a stream id not stored yet is placed by sequence too", async () => {
  // claw-10 reached the client live and its row is not written yet; claw-12 was stored before claw-8, the last stored
  // stream event at or before it, so placing the cursor by that row would leave claw-12 out.
  await seed(7);
  await store1("claw-12", 12);
  await store1("claw-8", 8);
  await store1("claw-11", 11);
  assert.deepEqual((await stream("?after=claw-10")).ids, ["claw-11", "claw-12"]);
});

// A user message's row is `claw-<Date.now()>` (sessions/dispatch.ts newChatMessageId): 13 digits, not a stream sequence.
const USER_MSG = "claw-1733000000000";

test("a reconnect does not send the session's user messages again: their ids are not stream sequences", async () => {
  await seed(9);
  await store1(USER_MSG, 1000);
  await store1("claw-10", 10);
  await store1("claw-11", 11);
  assert.deepEqual((await stream("?after=claw-10")).ids, ["claw-11"]);
});

test("a reconnect after a user message gets the events stored after it", async () => {
  await seed(9);
  await store1(USER_MSG, 1000);
  await store1("claw-10", 10);
  await store1("claw-11", 11);
  assert.deepEqual((await stream("", { "last-event-id": USER_MSG })).ids, ["claw-10", "claw-11"]);
});

// What the Teams worker sends to follow only the turn it is about to start (`after` later than every id Claw gives).
const LIVE_ONLY = "claw-99999999999999";

test("after=LIVE_ONLY sends no history: the first frame is the marker, with nothing sent and nothing said to be left out", async () => {
  const total = SSE_HISTORY_TAIL + 1000;
  await seed(total);
  await store1(USER_MSG, 1000);
  const res = await app.inject({ method: "GET", url: `/v1/chat/sessions/${SID}/messages?after=${LIVE_ONLY}` });
  assert.equal(res.statusCode, 200);
  assert.match(String(res.headers["content-type"]), /^text\/event-stream/);
  const frames = res.body.split("\n\n").filter((f) => f.trim() !== "");
  assert.equal(frames[0], `event: historyComplete\ndata: {"type":"historyComplete","count":0,"has_more":false}`);
  assert.equal(frames.length, 1, `nothing but the marker: ${frames.length} frames`);
  assert.ok(Math.max(0, ...rowsRead) <= 1, `no history page was read: ${rowsRead}`);
});

test("Last-Event-ID=LIVE_ONLY is read the same way", async () => {
  await seed(30);
  const s = await stream("", { "last-event-id": LIVE_ONLY });
  assert.deepEqual(s.ids, []);
  assert.deepEqual(s.marker, { type: "historyComplete", count: 0, has_more: false });
});

test("an after later than every id of the session starts at the tail too, however it is written", async () => {
  await seed(12);
  await store1(USER_MSG, 1000);
  for (const after of ["claw-1999999999999", "claw-123456789012345678901234567890"]) {
    const s = await stream(`?after=${after}`);
    assert.deepEqual(s.ids, [], after);
    assert.deepEqual(s.marker, { type: "historyComplete", count: 0, has_more: false }, after);
  }
});

test("after=LIVE_ONLY still sends what is stored while the stream opens: it starts at the tail, not after it", async () => {
  await seed(20);
  let writes = 1;
  afterPage = async () => {
    if (writes-- <= 0) return;
    await seed(23, 0, 21);
  };
  const s = await stream(`?after=${LIVE_ONLY}`);
  assert.deepEqual(s.ids, ["claw-21", "claw-22", "claw-23"]);
  assert.equal(s.marker?.count, 3);
});

test("an ordinary after is unchanged next to LIVE_ONLY: the events after it, and an unknown id is still the tail", async () => {
  await seed(12);
  assert.deepEqual((await stream("?after=claw-9")).ids, ["claw-10", "claw-11", "claw-12"]);
  await store1(USER_MSG, 1000);
  await store1("claw-13", 13);
  assert.deepEqual((await stream(`?after=${USER_MSG}`)).ids, ["claw-13"]);
  const unknown = await stream("?after=not-an-event");
  assert.equal(unknown.ids.length, 14);
  assert.equal(unknown.marker?.has_more, false);
});
