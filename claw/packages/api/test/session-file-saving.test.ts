// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * `GET /v1/sessions/:id/files/*` for a file that is not there yet because the session's last turn is still being saved.
 *
 * A turn ends on the session before Brain uploads its `/workspace`, so for the length of the upload the object store trails
 * the session. A client that read its result at the turn's end (a dispatron digest worker: 0.7 s after the end, then it
 * deleted the session) was answered 404, took the file for never written, and lost the result. The route now says "ask
 * again" while the save runs, and 404 only once it is over.
 *
 * The real route on a PGlite session and event table; the object store is the SDK with `send` intercepted, so the keys
 * asked for are the ones the route built.
 *
 *   F1 a file that is not there while the last turn's save runs: 409 workspace_saving, Retry-After, and what is saving
 *   F2 the same file after the save finished, with no turn at all, or with a save older than two hours: 404
 *   F3 a file that is there is served while a save runs, and the stream and download forms answer as the plain one does
 *   F4 only the owner hears of a save: another user is 403, another session's save says nothing about this one
 *   F5 a save state that cannot be read is a 500, never the 404 that says "not there"
 *   F6 the save is read before the object, so a file that lands between the two is not told "gone"
 */
import test, { after, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import Fastify, { type FastifyInstance } from "fastify";
import { GetObjectCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";

const { registerSessionRoutes } = await import("../src/routes/sessions.js");
const { recordRequestCredential } = await import("../src/auth/request-credential.js");
const { db } = await import("../src/infra/db.js");
const { startHarness, seedSession } = await import("./scenario-harness.js");
type Harness = Awaited<ReturnType<typeof startHarness>>;

const OWNER = { userId: "u-1", userName: "u-1", roles: ["default"], platformKey: "pk", virtualKey: "vk" };
const OTHER = { userId: "u-2", userName: "u-2", roles: ["default"], platformKey: "pk2", virtualKey: "vk2" };
const SID = "s-saving";
const PREFIX = `users/u-1/sessions/${SID}/`;
const BODY = Buffer.from("{\"digest\": true}");

let h: Harness;
let objects: Set<string>;
let asked: string[];
let seq = 0;
/** Runs when the object store is asked for an object: what else happens while the route is between its two reads. */
let onObjectRead: (() => Promise<void>) | undefined;
const originalSend = S3Client.prototype.send;

before(async () => {
  h = await startHarness();
  S3Client.prototype.send = (async function (command: unknown) {
    if (command instanceof ListObjectsV2Command) {
      const prefix = command.input.Prefix ?? "";
      asked.push(`list ${prefix}`);
      return { Contents: [...objects].filter((k) => k.startsWith(prefix)).map((Key) => ({ Key, Size: BODY.length })) };
    }
    if (command instanceof GetObjectCommand) {
      const key = String(command.input.Key);
      asked.push(`get ${key}`);
      const present = objects.has(key);
      await onObjectRead?.();
      if (!present) throw Object.assign(new Error("The specified key does not exist."), { name: "NoSuchKey", $metadata: { httpStatusCode: 404 } });
      return { Body: Readable.from([BODY]), ContentLength: BODY.length, ContentType: "application/json" };
    }
    throw new Error(`unexpected object store call: ${(command as object).constructor.name}`);
  }) as typeof S3Client.prototype.send;
});
beforeEach(async () => {
  await h.reset();
  objects = new Set();
  asked = [];
  onObjectRead = undefined;
  await seedSession(h, SID, { userId: OWNER.userId, agentStatus: "idle" });
});
after(async () => {
  S3Client.prototype.send = originalSend;
  await h.close();
});

/** Store one event as the consumer does, `ageMs` old. */
async function emit(sessionId: string, data: Record<string, unknown>, ageMs = 0): Promise<void> {
  seq += 1;
  await h.sql(
    `INSERT INTO claw_session_events (event_id, session_id, event, data, created_at)
     VALUES ($1, $2, $3, $4::jsonb, NOW() - ($5::bigint * INTERVAL '1 millisecond'))`,
    [`ev-${seq}`, sessionId, String(data.type), JSON.stringify(data), ageMs],
  );
}
/** A turn's end, as Brain publishes it when a save follows. */
const endedSaving = (messageId: string, saveId: string) => ({
  type: "exec_complete", message_id: messageId, failed: false, workspace_save: "pending", workspace_save_id: saveId,
});
const saveFinished = (messageId: string, saveId: string) => ({
  type: "workspaceSave", phase: "finished", outcome: "synced", save_id: saveId, message_id: messageId,
});

async function get(url: string, user: typeof OWNER = OWNER) {
  const app: FastifyInstance = Fastify();
  app.addHook("preHandler", async (req) => {
    (req as unknown as { user: typeof OWNER }).user = user;
    recordRequestCredential(req, "api_key");
  });
  await registerSessionRoutes(app);
  await app.ready();
  try {
    const res = await app.inject({ method: "GET", url });
    return { status: res.statusCode, headers: res.headers, raw: res.rawPayload, json: () => res.json() as any };
  } finally {
    await app.close();
  }
}
const file = (path: string) => `/v1/sessions/${SID}/files/${path}`;

test("F1 a file that is not there while the last turn's save runs is 409 workspace_saving, with Retry-After", async () => {
  await emit(SID, endedSaving("m1", "save-1"), 700);

  const res = await get(file("analysis.json"));

  assert.equal(res.status, 409);
  assert.equal(res.headers["retry-after"], "2");
  const body = res.json();
  assert.equal(body.ok, false);
  assert.equal(body.error, "workspace_saving");
  assert.equal(body.retryable, true);
  assert.equal(body.retry_after_seconds, 2);
  assert.equal(body.saving.message_id, "m1", "which turn's save it is waiting for");
  assert.ok(Math.abs(Date.now() - 700 - Date.parse(body.saving.since)) < 10_000, `since ${body.saving.since}`);
  assert.deepEqual(asked, [`get ${PREFIX}analysis.json`, `list ${PREFIX}analysis.json/`], "the object, then the folder of that name, were looked for");
});

test("F1 a missing file inside a folder is told the same way", async () => {
  await emit(SID, endedSaving("m1", "save-1"));
  const res = await get(file("out/report/summary.csv"));
  assert.equal(res.status, 409);
  assert.equal(res.json().error, "workspace_saving");
});

test("F2 once the save has finished, the same missing file is a 404", async () => {
  await emit(SID, endedSaving("m1", "save-1"), 5_000);
  await emit(SID, saveFinished("m1", "save-1"), 1_000);

  const res = await get(file("analysis.json"));

  assert.equal(res.status, 404);
  assert.equal(res.json().error, "file not found");
  assert.equal(res.headers["retry-after"], undefined, "nothing to wait for");
});

test("F2 a session with no turn, and a save that never finished within two hours, are 404", async () => {
  assert.equal((await get(file("analysis.json"))).status, 404, "no turn at all");

  await emit(SID, endedSaving("m1", "save-1"), 2 * 60 * 60 * 1000 + 60_000);
  assert.equal((await get(file("analysis.json"))).status, 404, "a save whose Brain died with it is nobody's to wait for");
});

test("F2 a turn that saves nothing leaves a missing file a 404", async () => {
  await emit(SID, { type: "exec_complete", message_id: "m1", failed: false }, 500);
  assert.equal((await get(file("analysis.json"))).status, 404);
});

test("F3 a file that is there is served while a save runs, in every form of the path", async () => {
  await emit(SID, endedSaving("m1", "save-1"));
  objects.add(`${PREFIX}analysis.json`);

  for (const path of ["analysis.json", "analysis.json/stream"]) {
    const res = await get(file(path));
    assert.equal(res.status, 200, path);
    assert.deepEqual(res.raw, BODY, path);
  }
  const meta = await get(file("analysis.json/download"));
  assert.equal(meta.status, 200);
  assert.equal(meta.json().data.path, "analysis.json");
});

test("F3 the stream form of a file that is not there is told 409 as well", async () => {
  await emit(SID, endedSaving("m1", "save-1"));
  const res = await get(file("analysis.json/stream"));
  assert.equal(res.status, 409);
  assert.equal(res.json().error, "workspace_saving");
});

test("F4 another user asking while the owner's save runs is refused, and hears nothing of the save", async () => {
  await emit(SID, endedSaving("m1", "save-1"));

  const res = await get(file("analysis.json"), OTHER);

  assert.equal(res.status, 403);
  assert.equal(res.headers["retry-after"], undefined);
  assert.notEqual(res.json().error, "workspace_saving");
  assert.deepEqual(asked, [], "and the object store was not asked");
});

test("F4 another session's save says nothing about this one", async () => {
  await seedSession(h, "s-other", { userId: OWNER.userId, agentStatus: "idle" });
  await emit("s-other", endedSaving("m9", "save-9"));

  const res = await get(file("analysis.json"));

  assert.equal(res.status, 404);
});

test("F5 a save state that cannot be read is a 500, not the 404 that says the file is not there", async () => {
  await emit(SID, endedSaving("m1", "save-1"));
  const real = db.query;
  db.query = (async (text: string, params?: unknown[]) => {
    if (/exec_complete/.test(text)) throw new Error("connection terminated");
    return real(text, params as never[]);
  }) as typeof db.query;
  try {
    const res = await get(file("analysis.json"));
    assert.equal(res.status, 500);
    assert.notEqual(res.status, 404);
  } finally {
    db.query = real;
  }
});

test("F6 a save that ends between the two reads is not read after the miss: the file that landed is never told gone", async () => {
  // The route reads the save first. A save that finishes while the object is being asked for makes that one answer a
  // miss (the file was not there when asked), and must still be answered "ask again"; read after the miss, the
  // finished save would turn it into a 404 for a file that is, by then, in the store.
  await emit(SID, endedSaving("m1", "save-1"));
  onObjectRead = async () => {
    objects.add(`${PREFIX}analysis.json`);
    await emit(SID, saveFinished("m1", "save-1"));
  };
  const first = await get(file("analysis.json"));
  assert.equal(first.status, 409, "the miss happened while the save was still running");

  onObjectRead = undefined;
  const retry = await get(file("analysis.json"));
  assert.equal(retry.status, 200, "and the retry finds the file");
  assert.deepEqual(retry.raw, BODY);
});
