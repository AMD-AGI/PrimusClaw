// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Where `POST /v1/sessions/:id/upload` puts a file: the folder its filename names is kept below `.uploads/`, so two files of one name
 * sent in two folders are two files. The requests are real multipart bodies, as `fetch` sends them, read by the real parser: it is the
 * parser that drops a folder unless it is told to keep it.
 */
import test, { after, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import Fastify, { type FastifyInstance } from "fastify";
import multipart from "@fastify/multipart";
import { PutObjectCommand } from "@aws-sdk/client-s3";

import { db } from "../src/infra/db.js";
import { getS3Client } from "../src/infra/s3-client.js";
import { registerSessionRoutes, uploadRelativePath } from "../src/routes/sessions.js";

const SID = "s-upload";
const PREFIX = `users/u-1/sessions/${SID}/.uploads/`;

let app: FastifyInstance;
/** What the object store holds: key to content. */
let stored: Map<string, string>;
const originalQuery = db.query;
const s3 = getS3Client();
const originalSend = s3.send;

async function textOf(body: unknown): Promise<string> {
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) return Buffer.from(body).toString();
  const chunks: Buffer[] = [];
  for await (const c of body as AsyncIterable<Uint8Array>) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks).toString();
}

before(async () => {
  db.query = (async (text: string) => {
    if (/FROM claw_sessions WHERE session_id = \$1/.test(text.replace(/\s+/g, " "))) {
      return { rows: [{ session_id: SID, user_id: "u-1" }], rowCount: 1 };
    }
    throw new Error(`unexpected query ${text.slice(0, 80)}`);
  }) as typeof db.query;
  (s3 as any).send = async (command: unknown) => {
    if (!(command instanceof PutObjectCommand)) throw new Error(`unexpected object store call: ${(command as object).constructor.name}`);
    stored.set(String(command.input.Key), await textOf(command.input.Body));
    return {};
  };
  app = Fastify();
  app.addHook("preHandler", async (req) => {
    (req as any).user = { userId: "u-1", userName: "u-1", roles: ["default"], platformKey: "", virtualKey: "vk" };
  });
  await app.register(multipart);
  await registerSessionRoutes(app);
  await app.ready();
});
beforeEach(() => { stored = new Map(); });
after(async () => {
  await app.close();
  (s3 as any).send = originalSend;
  db.query = originalQuery;
});

async function upload(...files: Array<[filename: string, content: string]>): Promise<Record<string, any>> {
  const form = new FormData();
  for (const [filename, content] of files) form.append("file", new Blob([content], { type: "text/plain" }), filename);
  const body = new Response(form);
  const res = await app.inject({
    method: "POST", url: `/v1/sessions/${SID}/upload`,
    headers: { "content-type": body.headers.get("content-type")! }, payload: Buffer.from(await body.arrayBuffer()),
  });
  assert.equal(res.statusCode, 200, res.body);
  return JSON.parse(res.body);
}
const paths = (out: Record<string, any>, of: "uploaded" | "skipped" | "failed"): string[] => out[of].map((f: { path: string }) => f.path);

test("two files of one name in two folders are stored as two files, and the answer names each with its folder", async () => {
  const first = await upload(["chat/m1/image-1.png", "first"]);
  const second = await upload(["chat/m2/image-1.png", "second"]);
  assert.deepEqual([...paths(first, "uploaded"), ...paths(second, "uploaded")], ["chat/m1/image-1.png", "chat/m2/image-1.png"]);
  assert.deepEqual(Object.fromEntries(stored), {
    [`${PREFIX}chat/m1/image-1.png`]: "first",
    [`${PREFIX}chat/m2/image-1.png`]: "second",
  });
});

test("a folder keeps its structure without what is never uploaded, and a file without one is stored by its name", async () => {
  const out = await upload(["data/a.csv", "a"], ["data/raw/a.csv", "b"], ["data/node_modules/x/index.js", "c"], ["notes 1.txt", "d"]);
  assert.deepEqual(paths(out, "uploaded"), ["data/a.csv", "data/raw/a.csv", "notes 1.txt"]);
  assert.deepEqual(out.skipped, [{ path: "data/node_modules/x/index.js", reason: "filtered" }]);
  assert.equal(stored.size, 3);
});

test("a path that leaves the folder is refused and writes nothing", async () => {
  const out = await upload(["../../other/x.txt", "x"], ["a/../../x.txt", "y"], ["..\\x.txt", "z"]);
  assert.deepEqual(out.skipped.map((s: { reason: string }) => s.reason), ["unsafe path", "unsafe path", "unsafe path"]);
  assert.equal(stored.size, 0);
});

test("a filename as a path below .uploads/", () => {
  for (const [filename, path] of [
    ["a.txt", "a.txt"],
    ["d/e/a.txt", "d/e/a.txt"],
    ["d\\e\\a.txt", "d/e/a.txt"],
    ["./d//a.txt", "d/a.txt"],
    // Where the file is on the sender's disk is no folder it asked for.
    ["/home/u/a.txt", "a.txt"],
    ["C:\\Users\\u\\a.txt", "a.txt"],
    ["\\\\host\\share\\a.txt", "a.txt"],
    ["", ""],
    ["/", ""],
    ["./", ""],
  ] as const) assert.equal(uploadRelativePath(filename), path, filename);
});
