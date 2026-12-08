// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Names and helpers shared by the multi-node cluster create and its teardown:
 * the correlation labels and env of a cluster sandbox, the engine Service
 * ports of a PD cluster, the shell-word split of prompt engine args, and the
 * provisioning event labels.
 */

import type { MultiNodeBackend } from "./types.js";
import { SandboxFailure, SandboxProvisionTerminalError } from "../errors.js";

/**
 * Labels on every cluster sandbox. Teardown lists a session's or a message's
 * clusters by them; the session label is the one create-sandbox.ts puts on
 * every sandbox, and the backend label tells a cluster from the Hands and app
 * sandboxes of the same session.
 */
export const SESSION_LABEL = "primus-claw/session-id";
export const MESSAGE_ID_LABEL = "primus-claw/message-id";
export const BACKEND_LABEL = "primus-claw/mn-backend";

/** Correlation env on every cluster Workload, read by the cluster's pods. */
export const SESSION_ENV = "CLAW_SESSION_ID";
export const MESSAGE_ENV = "PRIMUS_CLAW_MESSAGE_ID";
export const BACKEND_ENV = "PRIMUS_CLAW_MN_BACKEND";

/** Where the cluster SSH private key is materialised inside the sandbox. */
export const SANDBOX_SSH_KEY_PATH = "/tmp/primus-claw-mn-ssh-key";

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

/**
 * Status label for a provisioning event.
 *
 * Prefixed with the actual backend so an infera run never reports itself as a
 * RayJob; the suffix is unchanged so consumers matching on the phase
 * (`*_creating` / `*_provisioning` / `*_ready` / `*_reused` / `*_failed`) keep
 * working.
 */
export function mnStatus(backend: MultiNodeBackend, phase: string): string {
  return `${backend}_${phase}`;
}

/** Where a failed ensure() got to, for consumers that group these events. */
export type MultiNodeFailurePhase = "create" | "terminal" | "wait" | "config";

/**
 * Classify a failed ensure() off the error's own reason: a terminal Workload
 * phase is `terminal`; every other way the wait can end -- an unreadable
 * status, a sandbox that has gone, a queue ceiling, a pod that exited -- is a
 * cluster that did not come up, `wait`. A create failure is `create`, and
 * anything else, including the body builders' assertions, is `config`.
 */
export function multiNodeFailurePhase(err: unknown): MultiNodeFailurePhase {
  if (err instanceof SandboxProvisionTerminalError) {
    return ["sandbox_workload_terminal", "sandbox_timed_out"].includes(err.reason)
      ? "terminal"
      : "wait";
  }
  return /create failed/i.test(String((err as Error)?.message ?? err)) ? "create" : "config";
}
