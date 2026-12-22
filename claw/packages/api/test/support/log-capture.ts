// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Read back what a module's own pino logger emitted while `run` ran.
 *
 * The loggers are module-private pino instances writing to fd 1, so there is no
 * object to swap and nothing arrives at `process.stdout.write`. What can be held
 * is the sink underneath: pino hands the serialized line to `fs.write`, so
 * borrowing that for the duration of the call leaves the real `logger.warn` --
 * real serializers, real JSON, real level -- on the path and reads the exact
 * bytes the process was about to emit. Swallowed rather than forwarded, so the
 * captured lines do not also land in the test output.
 *
 * `waitFor` is the `msg` the caller is after, or the start of it: these loggers
 * put a sentence after the event name. The sink batches: a line from an
 * earlier test still in flight delays this one by a tick or two, so returning as
 * soon as `run` resolves reads an empty list about as often as not. Pass the
 * message the run is meant to log; a run that must log nothing passes none, and
 * only gets one more tick.
 */
import fs from "node:fs";

export interface LoggedLine {
  level: number;
  msg: string;
  [field: string]: unknown;
}

export async function captureLogLines(
  run: () => Promise<unknown>,
  waitFor?: string,
): Promise<LoggedLine[]> {
  const lines: string[] = [];
  const realWrite = fs.write as unknown as (...args: unknown[]) => unknown;
  const realWriteSync = fs.writeSync as unknown as (...args: unknown[]) => unknown;
  const take = (chunk: unknown) => {
    for (const line of String(chunk).split("\n")) if (line) lines.push(line);
  };
  fs.write = ((fd: number, chunk: unknown, ...rest: unknown[]) => {
    if (fd !== 1) return realWrite(fd, chunk, ...rest);
    take(chunk);
    // A short count reads as a partial write and the sink reissues the rest.
    const done = rest[rest.length - 1];
    if (typeof done === "function") done(null, Buffer.byteLength(String(chunk)), chunk);
    return undefined;
  }) as unknown as typeof fs.write;
  fs.writeSync = ((fd: number, chunk: unknown, ...rest: unknown[]) => {
    if (fd !== 1) return realWriteSync(fd, chunk, ...rest);
    take(chunk);
    return Buffer.byteLength(String(chunk));
  }) as unknown as typeof fs.writeSync;
  try {
    await run();
    // The opening quote and the text, without the closing quote: a prefix match.
    const wanted = waitFor === undefined ? undefined : `"msg":${JSON.stringify(waitFor).slice(0, -1)}`;
    for (let i = 0; i < 500; i++) {
      if (wanted === undefined ? i >= 5 : lines.some((line) => line.includes(wanted))) break;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
  } finally {
    fs.write = realWrite as unknown as typeof fs.write;
    fs.writeSync = realWriteSync as unknown as typeof fs.writeSync;
  }
  return lines.flatMap((line) => {
    try {
      return [JSON.parse(line) as LoggedLine];
    } catch {
      return [];
    }
  });
}
