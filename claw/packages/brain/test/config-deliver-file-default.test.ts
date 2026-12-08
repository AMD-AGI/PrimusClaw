// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Whether `deliver_file` is on when the deployment does not say. Config reads
 * the environment once at import, so each row is its own process.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const TSX = fileURLToPath(new URL("../../../node_modules/tsx/dist/cli.mjs", import.meta.url));
const CONFIG = fileURLToPath(new URL("../src/config.ts", import.meta.url));

async function enabledUnder(env: Record<string, string>): Promise<string> {
  const base = { ...process.env };
  delete base.DELIVER_FILE_ENABLED;
  const { stdout } = await run(process.execPath, [
    TSX, "--eval", `import(${JSON.stringify(CONFIG)}).then((c) => console.log("DELIVER_FILE_ENABLED=" + c.DELIVER_FILE_ENABLED))`,
  ], { env: { ...base, ...env }, timeout: 60_000 });
  return stdout.match(/DELIVER_FILE_ENABLED=(\w+)/)?.[1] ?? `no answer in: ${stdout}`;
}

test("deliver_file defaults to on; an explicit setting wins", async () => {
  const rows: Array<[string, Record<string, string>, string]> = [
    ["unset", {}, "true"],
    ["explicit off", { DELIVER_FILE_ENABLED: "false" }, "false"],
  ];
  for (const [name, env, want] of rows) assert.equal(await enabledUnder(env), want, name);
});
