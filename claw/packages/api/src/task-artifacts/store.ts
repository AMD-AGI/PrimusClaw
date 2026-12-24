// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The object store as a task's artifacts are settled, served and deleted from
 * it. An artifact is hashed as it streams, so its size never has to fit in the
 * API's memory; only the files a classifier reads as text are read whole.
 */
import { createHash } from "node:crypto";
import { DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";
import type { FastifyReply } from "fastify";
import { S3_BUCKET } from "../config.js";
import { getS3Client } from "../infra/s3-client.js";

/** What an artifact was when it was read: its size and SHA-256 (hex). */
export interface ArtifactDigest {
  size: number;
  sha256: string;
}

/** The store, as settling needs it. */
export interface ArtifactStore {
  /** The object's bytes; null when there is none; "too_large" past `maxBytes`, not read further. */
  get(key: string, maxBytes: number): Promise<Buffer | null | "too_large">;
  /** The object's size and hash, read as it streams; null when there is none; "too_large" past `maxBytes`, not read further. */
  digest(key: string, maxBytes: number): Promise<ArtifactDigest | null | "too_large">;
  /** Objects under the prefix, at most `maxKeys`. */
  list(prefix: string, maxKeys: number): Promise<Array<{ key: string; size: number }>>;
}

type ObjectBody = AsyncIterable<Uint8Array> & { destroy?: () => void };

const missing = (err: unknown) => {
  const name = (err as { name?: string }).name;
  return name === "NoSuchKey" || name === "NotFound";
};

/** The object's body, or null when there is none; "too_large" when its stated length is past `maxBytes`. */
async function openObject(key: string, maxBytes: number): Promise<ObjectBody | null | "too_large"> {
  try {
    const res = await getS3Client().send(new GetObjectCommand({ Bucket: S3_BUCKET, Key: key }));
    const body = res.Body as ObjectBody | undefined;
    if (!body) return null;
    if ((res.ContentLength ?? 0) > maxBytes) {
      body.destroy?.();
      return "too_large";
    }
    return body;
  } catch (err) {
    if (missing(err)) return null;
    throw err;
  }
}

export const s3ArtifactStore: ArtifactStore = {
  async get(key, maxBytes) {
    const body = await openObject(key, maxBytes);
    if (body === null || body === "too_large") return body;
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of body) {
      size += chunk.length;
      if (size > maxBytes) {
        body.destroy?.();
        return "too_large";
      }
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  },
  async digest(key, maxBytes) {
    const body = await openObject(key, maxBytes);
    if (body === null || body === "too_large") return body;
    const hash = createHash("sha256");
    let size = 0;
    for await (const chunk of body) {
      size += chunk.length;
      if (size > maxBytes) {
        body.destroy?.();
        return "too_large";
      }
      hash.update(chunk);
    }
    return { size, sha256: hash.digest("hex") };
  },
  async list(prefix, maxKeys) {
    const out: Array<{ key: string; size: number }> = [];
    let token: string | undefined;
    do {
      const res = await getS3Client().send(new ListObjectsV2Command({
        Bucket: S3_BUCKET, Prefix: prefix, ContinuationToken: token, MaxKeys: Math.min(1000, maxKeys - out.length),
      }));
      for (const o of res.Contents ?? []) if (o.Key && o.Size !== undefined) out.push({ key: o.Key, size: o.Size });
      token = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (token && out.length < maxKeys);
    return out;
  },
};

/** Stream a stored artifact to the reply; false when there is none. */
export async function sendStoredArtifact(reply: FastifyReply, key: string, contentType: string): Promise<boolean> {
  try {
    const res = await getS3Client().send(new GetObjectCommand({ Bucket: S3_BUCKET, Key: key }));
    if (!res.Body) return false;
    reply.header("content-type", contentType);
    if (res.ContentLength !== undefined) reply.header("content-length", String(res.ContentLength));
    await reply.send(res.Body);
    return true;
  } catch (err) {
    if (missing(err)) return false;
    throw err;
  }
}

export async function deleteStoredObjects(keys: readonly string[]): Promise<void> {
  for (const Key of keys) await getS3Client().send(new DeleteObjectCommand({ Bucket: S3_BUCKET, Key }));
}
