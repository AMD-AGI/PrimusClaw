// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The artifacts a task leaves, as `GET /v1/tasks/{id}/artifacts` gives them:
 * one manifest shape for every kind of task. A header names the task, the
 * artifacts list what is held, and one block carries what only that kind of
 * task has. The digest a caller confirms on release is RFC 8785 over the whole
 * manifest (`digestOf`).
 */
import { digestOf, type CodeChangeArtifactKind, type CodeChangeOutcome } from "./code-change.js";

export type TaskArtifactTaskKind = "code_change" | "app";

/** `patch`, `result` and `verification` for a code change; `file` for an app run. */
export type TaskArtifactKind = CodeChangeArtifactKind | "file";

export interface TaskArtifact {
  name: string;
  kind: TaskArtifactKind;
  size: number;
  sha256: string;
}

/** What a code-change attempt adds to the manifest. */
export interface TaskArtifactCodeChange {
  change_id: string;
  attempt: number;
  spec_digest: string;
  base_commit: string;
  outcome: CodeChangeOutcome;
  violations: string[];
}

/** What an app run adds to the manifest: the digest of the app manifest it ran. */
export interface TaskArtifactApp {
  manifest_digest: string;
}

export interface TaskArtifactManifest {
  version: 1;
  task_id: string;
  run_id: string;
  task_kind: TaskArtifactTaskKind;
  artifacts: TaskArtifact[];
  /** Present when `task_kind` is `code_change`. */
  code_change?: TaskArtifactCodeChange;
  /** Present when `task_kind` is `app`. */
  app?: TaskArtifactApp;
}

export function taskManifestDigest(m: TaskArtifactManifest): string {
  return digestOf(m);
}
