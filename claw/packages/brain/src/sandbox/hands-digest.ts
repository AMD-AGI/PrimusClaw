// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The sha256 of the Hands binary this Brain carries.
 *
 * Shared storage is writable by more than Brain: on a site where it is an NFS
 * export without root squash, any sandbox that mounts it can replace the file
 * the `shared_storage` source runs, and that file would then start in every
 * sandbox, including the ones that hold credentials. Brain is the one party
 * that has the binary it means to distribute, so it is the reference: a sandbox
 * runs the shared file only after a copy of it hashes to this value
 * (see sharedStorageStartCmd in bootstrap.ts).
 *
 * Computed once, at startup, from BRAIN_BUNDLED_HANDS_BINARY -- the file the
 * HTTP fallback serves, so both sources vouch for the same bytes. Streamed
 * rather than read whole: the binary is ~90MB. When it cannot be hashed (the
 * file is missing, as in a local checkout) there is nothing to verify against,
 * and the shared source is simply not offered.
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { BRAIN_BUNDLED_HANDS_BINARY } from "../config.js";

export const SHA256_HEX = /^[0-9a-f]{64}$/;

let bundledSha256: string | undefined;

/** The sha256 (lowercase hex) of a file, streamed. Rejects when it cannot be read. */
export function sha256File(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(path);
    stream.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

/**
 * Hash this Brain's own Hands binary and keep the result.
 *
 * Never throws: a Brain that cannot hash its binary still starts, and offers
 * one source fewer. Calling it again replaces the stored value, so a failure
 * also clears an earlier success rather than leaving a stale digest behind.
 * `path` is a parameter so a test can point it at a stand-in.
 */
export async function primeBundledHandsSha256(
  path: string = BRAIN_BUNDLED_HANDS_BINARY,
): Promise<string | undefined> {
  try {
    bundledSha256 = await sha256File(path);
  } catch {
    bundledSha256 = undefined;
  }
  return bundledSha256;
}

/** The stored digest, or undefined when none was computed. */
export function bundledHandsSha256(): string | undefined {
  return bundledSha256;
}
