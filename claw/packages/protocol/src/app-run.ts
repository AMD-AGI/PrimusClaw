// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * What the API and Brain share about an app run: the states of the run row and
 * the scrubbing of secret values out of text and documents. One definition, so a
 * state added on one side cannot be missing on the other and the two sides cannot
 * disagree about what counts as a secret's appearance.
 */

export const APP_RUN_STATES = [
  "provisioning", "starting", "running", "restarting", "finishing", "ended",
] as const;
export type AppRunState = (typeof APP_RUN_STATES)[number];

/**
 * The `cloudevents/v1` event cursor's two shapes (hosted-app design §5.7), shared by
 * Brain, which writes the cursor, and the API, which validates it: a segment file
 * name, and a CloudEvents `id` (a decimal string).
 */
export const APP_EVENT_SEGMENT_NAME = /^\d{10}\.jsonl$/;
export const APP_EVENT_ID = /^\d{1,20}$/;

/** Secrets shorter than this are not hunted: they would shred ordinary text, and a real token is far longer. */
export const SCRUB_MIN_SECRET_LENGTH = 8;

/** What {@link scrubText} puts where a secret was. A secret that is this text is not scrubbed by it. */
export const SCRUB_REPLACEMENT = "[redacted]";

/**
 * `text` with every occurrence of every secret replaced. The JSON-escaped form of
 * a secret (one holding a quote or a backslash) is replaced too, so the result is
 * clean whether `text` is plain or a serialised document.
 *
 * Longest first: a secret that contains another (`abcdefgh` and `abcdefghXYZ`) is
 * replaced whole, where taking the shorter one first would leave `[redacted]XYZ`
 * and with it the part of the longer that the shorter does not cover.
 */
export function scrubText(text: string, secrets: readonly string[]): string {
  const spellings = new Set<string>();
  for (const secret of secrets) {
    if (secret.length < SCRUB_MIN_SECRET_LENGTH) continue;
    spellings.add(secret);
    spellings.add(JSON.stringify(secret).slice(1, -1));
  }
  let out = text;
  for (const spelling of [...spellings].sort((a, b) => b.length - a.length)) out = out.split(spelling).join(SCRUB_REPLACEMENT);
  return out;
}

/** `value` with the secrets removed at any depth (serialised, scrubbed, read back). */
export function scrubSecrets<T>(value: T, secrets: readonly string[]): T {
  return JSON.parse(scrubText(JSON.stringify(value), secrets)) as T;
}

/**
 * What {@link APP_SECRET_OVERRIDE_MARKER}-checked overrides carry before the run exists, where a secret override's value was:
 * the API's check puts it in the values it hands on, and the admission, which knows the run's id, replaces it by variable name with
 * {@link appSecretOverridePlaceholder}. It is never stored, and a value that happens to be this text elsewhere is an ordinary value.
 */
export const APP_SECRET_OVERRIDE_MARKER = "[sealed override secret]";

/**
 * What stands in an app run's stored manifest `env`, and in the task's `plugin_overrides` audit, for an env override its plugin
 * declares `secret: true`. The value itself is sealed on the run and reaches the application only through the API's internal
 * secrets read, which the Brain puts over the placeholder at every start; a Brain that finds the placeholder in the manifest and no
 * value for it starts nothing. It names the run, so no text a plugin's manifest or a caller's request can hold equals it, and a run
 * that predates it, whatever its manifest says, never held it.
 */
export function appSecretOverridePlaceholder(runId: string): string {
  return `[sealed override secret of ${runId}]`;
}

/**
 * Where a Brain says which features of the API's internal app-run routes it understands, on every request it
 * makes there: the names, comma-separated. An API holds back a run that needs a feature from a Brain that did
 * not name it (see `override-secrets`), instead of letting it start the run wrongly.
 */
export const APP_RUN_FEATURES_HEADER = "x-claw-app-run-features";

/**
 * The features this build of Brain names in {@link APP_RUN_FEATURES_HEADER}.
 *
 * `override-secrets`: it reads `override_env` from the secrets route and puts it into the application's
 * environment, so it can run an app run whose plugin declared an env override secret.
 */
export const APP_RUN_FEATURES = ["override-secrets"] as const;
