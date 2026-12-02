// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Names and helpers shared by the multi-node cluster create and its teardown:
 * the correlation env SaFE's workload list filters on, the engine Service
 * ports of a PD cluster, and the shell-word split of prompt engine args.
 */

import { SandboxFailure } from "../errors.js";

/**
 * Correlation env on every multi-node cluster Workload.
 *
 * This is the discovery index: SaFE's list endpoint filters on `envKey` /
 * `envValue` (exact jsonb match) and echoes `env` back, but it neither filters
 * nor returns the workload labels, so the labels alone cannot find a session's
 * clusters through the API (see findSessionWorkloads in sandbox/multi-node/safe-provider.ts).
 *
 * `CLAW_SESSION_ID` is deliberately the same key sandbox/ensure-hands.ts already sets on
 * the Hands sandbox, so one session-scoped query reaches the sandbox and every
 * GPU cluster.
 */
export const SESSION_ENV = "CLAW_SESSION_ID";
export const MESSAGE_ENV = "PRIMUS_CLAW_MESSAGE_ID";
export const BACKEND_ENV = "PRIMUS_CLAW_MN_BACKEND";

/** Engine HTTP ports SaFE assigns to the prefill and decode Services of a PD cluster. */
export const PD_ENGINE_PREFILL_PORT = 8010;
export const PD_ENGINE_DECODE_PORT = 8020;

/**
 * Split a prompt arg string into words the way a POSIX shell does, without
 * expansion: whitespace separates words, single quotes keep their content
 * literally, double quotes keep it with `\` escaping `"`, `\`, `$` and a
 * backtick, and an unquoted `\` keeps the next character.
 */
export function shellWords(raw: string): string[] {
  const words: string[] = [];
  let word = "";
  let inWord = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!;
    if (c === "'") {
      const end = raw.indexOf("'", i + 1);
      if (end < 0) throw new SandboxFailure("mn_config_invalid", `unterminated single quote in engine args: ${raw}`);
      word += raw.slice(i + 1, end);
      inWord = true;
      i = end;
    } else if (c === '"') {
      inWord = true;
      for (i++; ; i++) {
        if (i >= raw.length) throw new SandboxFailure("mn_config_invalid", `unterminated double quote in engine args: ${raw}`);
        const d = raw[i]!;
        if (d === '"') break;
        if (d === "\\" && i + 1 < raw.length && '"\\$`'.includes(raw[i + 1]!)) word += raw[++i];
        else word += d;
      }
    } else if (c === "\\") {
      if (i + 1 < raw.length) word += raw[++i];
      inWord = true;
    } else if (/\s/.test(c)) {
      if (inWord) words.push(word);
      word = "";
      inWord = false;
    } else {
      word += c;
      inWord = true;
    }
  }
  if (inWord) words.push(word);
  return words;
}
