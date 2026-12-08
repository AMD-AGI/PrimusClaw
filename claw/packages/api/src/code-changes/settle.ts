// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * How an ended attempt is judged: from its run's terminal state, Brain's setup
 * record and the artifacts as they are stored, never from what the sandbox
 * says about them. The patch and the result are read back and hashed here, so
 * the manifest a caller confirms names the bytes it can download.
 */
import { createHash } from "node:crypto";
import {
  CODE_CHANGE_MAX_VERIFICATION_FILES, CODE_CHANGE_PATCH_FILE, CODE_CHANGE_RESULT_FILE, CODE_CHANGE_STORE_DIR,
  CODE_CHANGE_VERIFICATION_DIR, artifactNameError, classifyCodeChange, codeChangeSetupKey, manifestDigest,
  parseCodeChangeSetup,
  type CodeChangeArtifact, type CodeChangeFacts, type CodeChangeManifest, type CodeChangeSpec, type CodeChangeVerdict,
} from "@claw/protocol";

/** The store, as settling needs it. */
export interface ArtifactStore {
  /** The object's bytes; null when there is none; "too_large" past `maxBytes`, not read further. */
  get(key: string, maxBytes: number): Promise<Buffer | null | "too_large">;
  /** Objects under the prefix, at most `maxKeys`. */
  list(prefix: string, maxKeys: number): Promise<Array<{ key: string; size: number }>>;
}

/** The run's terminal state, as `GET /v1/runs/:id` reports it. Null while it has not ended. */
export type AttemptRun = CodeChangeFacts["run"] | null;

/** Read a run view's terminal block into the facts the classifier takes. */
export function attemptRunOf(view: unknown): AttemptRun {
  const v = view as { phase?: unknown; terminal?: { class?: unknown; kill_reason?: unknown; failure_reason?: unknown } | null } | null;
  if (!v || v.phase !== "terminal" || !v.terminal) return null;
  const cls = v.terminal.class;
  const status = cls === "exited" ? "completed" : cls === "cancelled" ? "cancelled" : "failed";
  const kill = typeof v.terminal.kill_reason === "string" ? v.terminal.kill_reason : "";
  const failure = typeof v.terminal.failure_reason === "string" ? v.terminal.failure_reason : "";
  // Killed by the platform for anything but the time limit (preempted, oom, node_lost) is the sandbox failing, not the agent.
  const platformKill = cls === "killed" && kill !== "" && kill !== "deadline" && !failure.startsWith("sandbox_");
  return { status, kill_reason: kill, failure_reason: platformKill ? `sandbox_${kill}` : failure };
}

const SETUP_MAX_BYTES = 4096;
const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");

export interface AttemptAssessment {
  verdict: CodeChangeVerdict;
  manifest: CodeChangeManifest;
  manifest_digest: string;
}

/**
 * Judge an ended attempt. Every artifact the manifest lists was read whole and
 * hashed; one over its limit is left out of the manifest, and the outcome then
 * says which limit it broke.
 */
export async function assessAttempt(
  input: { spec: CodeChangeSpec; specDigest: string; attempt: number; runId: string; run: NonNullable<AttemptRun>; sessionPrefix: string },
  store: ArtifactStore,
): Promise<AttemptAssessment> {
  const { spec, sessionPrefix } = input;
  const setupRaw = await store.get(codeChangeSetupKey(sessionPrefix), SETUP_MAX_BYTES);
  let parsed: unknown = null;
  if (Buffer.isBuffer(setupRaw)) {
    try { parsed = JSON.parse(setupRaw.toString("utf8")); } catch { parsed = null; }
  }
  const setup = parseCodeChangeSetup(parsed);

  const outPrefix = `${sessionPrefix}${CODE_CHANGE_STORE_DIR}/out/`;
  const listed = await store.list(outPrefix, CODE_CHANGE_MAX_VERIFICATION_FILES + 2);
  const sizes = new Map(listed.map((o) => [o.key.slice(outPrefix.length), o.size]));
  const artifacts: CodeChangeArtifact[] = [];

  let patch: CodeChangeFacts["patch"] = null;
  const patchSize = sizes.get(CODE_CHANGE_PATCH_FILE);
  if (patchSize !== undefined) {
    const bytes = patchSize <= spec.limits.max_patch_bytes ? await store.get(`${outPrefix}${CODE_CHANGE_PATCH_FILE}`, spec.limits.max_patch_bytes) : "too_large";
    if (Buffer.isBuffer(bytes)) {
      patch = { bytes: bytes.length, text: bytes.toString("utf8") };
      artifacts.push({ name: CODE_CHANGE_PATCH_FILE, kind: "patch", size: bytes.length, sha256: sha256(bytes) });
    } else {
      patch = { bytes: Math.max(patchSize, spec.limits.max_patch_bytes + 1), text: "" };
    }
  }

  const verification = [...sizes.entries()]
    .filter(([name]) => name.startsWith(`${CODE_CHANGE_VERIFICATION_DIR}/`) && artifactNameError(name, "verification") === null)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const verificationBytes = verification.reduce((n, [, size]) => n + size, 0);
  const resultSize = sizes.get(CODE_CHANGE_RESULT_FILE);
  const budget = spec.limits.max_artifact_bytes;
  const withinBudget = (resultSize ?? 0) + verificationBytes <= budget;

  let result: CodeChangeFacts["result"] = null;
  if (resultSize !== undefined) {
    const bytes = withinBudget ? await store.get(`${outPrefix}${CODE_CHANGE_RESULT_FILE}`, budget) : "too_large";
    if (Buffer.isBuffer(bytes)) {
      result = { bytes: bytes.length, text: bytes.toString("utf8") };
      artifacts.push({ name: CODE_CHANGE_RESULT_FILE, kind: "result", size: bytes.length, sha256: sha256(bytes) });
    } else {
      result = { bytes: Math.max(resultSize, budget + 1), text: "" };
    }
  }
  let readVerification = 0;
  if (withinBudget) {
    for (const [name] of verification) {
      const bytes = await store.get(`${outPrefix}${name}`, budget - readVerification);
      if (!Buffer.isBuffer(bytes)) continue;
      readVerification += bytes.length;
      artifacts.push({ name, kind: "verification", size: bytes.length, sha256: sha256(bytes) });
    }
  }

  const facts: CodeChangeFacts = {
    run: input.run,
    base: setup.base,
    inputs: spec.inputs.length === 0 && setup.base === "checked_out" ? "placed" : setup.inputs,
    collected: setup.collected && patch !== null,
    patch,
    result,
    verification_bytes: withinBudget ? readVerification : verificationBytes,
  };
  const judged = classifyCodeChange(spec, facts);
  const fromSetup = judged.outcome === "base_unavailable" || judged.outcome === "input_failed" || judged.outcome === "artifacts_unavailable";
  const verdict: CodeChangeVerdict = fromSetup && setup.detail ? { ...judged, detail: setup.detail } : judged;
  const manifest: CodeChangeManifest = {
    version: 1,
    change_id: spec.change_id,
    attempt: input.attempt,
    run_id: input.runId,
    spec_digest: input.specDigest,
    base_commit: spec.repo.commit,
    outcome: verdict.outcome,
    violations: verdict.violations,
    artifacts,
  };
  return { verdict, manifest, manifest_digest: manifestDigest(manifest) };
}
