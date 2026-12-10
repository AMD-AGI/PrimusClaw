// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * What the review delegation needs from GitHub and from the identity service's GitHub credentials, as ports. The runtime
 * implements them over HTTP (`runtime/src/github/`); tests use fakes. No port ever returns or logs a GitHub token except
 * `DeviceFlow.waitForToken`, whose token goes straight to `GithubCredentials.bind`.
 */

import type { NotBound } from "../plugins/token-exchange.js";
import type { Result } from "../result.js";
import type { PullRef } from "../claw/model.js";

/** The GitHub device flow ended without a token: 'unavailable' (GitHub did not answer sensibly), 'expired' (the code ran
 * out unused) or 'denied' (the person said no). Nothing but the reason is kept (no body, no code, no token). */
export interface DeviceFlowFailed {
  readonly kind: "device_flow_failed";
  readonly reason: "unavailable" | "expired" | "denied";
}

/** The wait was given up on (the person sent `/github unbind` meanwhile). */
export interface DeviceFlowCancelled {
  readonly kind: "device_flow_cancelled";
}

export interface DeviceCode {
  /** What the worker polls with; never shown. */
  readonly deviceCode: string;
  /** What the person types. */
  readonly userCode: string;
  readonly verificationUri: string;
  readonly expiresIn: number;
  readonly interval: number;
}

/** RFC 8628 against github.com with a public client; the scope asked for is always `repo`. */
export interface DeviceFlow {
  start(): Promise<Result<DeviceCode, DeviceFlowFailed>>;
  /** Polls until the person approves: the token, or why not. An aborted `signal` ends the wait as `cancelled`. */
  waitForToken(code: DeviceCode, signal?: AbortSignal): Promise<Result<string, DeviceFlowFailed | DeviceFlowCancelled>>;
}

/**
 * The identity service refused or could not be asked. `status` is the HTTP status (0: no answer) and `code` its OAuth error
 * code; nothing else of the answer is kept.
 */
export interface CredentialRefused {
  readonly kind: "credential_refused";
  readonly status: number;
  readonly code: string;
}

/** `not_bound`: the identity service has no binding for this person; only they can make one, by connecting their account. */
export type CredentialFailure = NotBound | CredentialRefused;

export function credentialRefused(status: number, code = ""): CredentialRefused {
  return { kind: "credential_refused", status, code };
}

/** How a refusal is logged: status and code only. */
export function describeRefusal(refused: CredentialRefused): string {
  return `identity service answered ${String(refused.status)} ${refused.code}`.trim();
}

export interface GithubState {
  readonly userId: string;
  readonly bound: boolean;
  readonly login: string;
  readonly scopes: readonly string[];
  readonly expiresAt: string;
  readonly expired: boolean;
  readonly delegation: boolean;
  readonly lastUsedAt: string;
}

export function usable(state: GithubState): boolean {
  return state.bound && !state.expired;
}

export const SCOPE = "repo";
export const NARROW_SCOPE = "public_repo";

/** A binding whose permissions do not reach private and internal repositories (`public_repo` only, or none known). */
export function needsWiderScope(scopes: readonly string[]): boolean {
  return !scopes.includes(SCOPE);
}

/** The identity service's `/oauth/external-credentials` calls for a person (by their directory id). */
export interface GithubCredentials {
  status(userId: string): Promise<Result<GithubState, CredentialFailure>>;
  bind(userId: string, token: string): Promise<Result<GithubState, CredentialFailure>>;
  unbind(userId: string): Promise<Result<boolean, CredentialFailure>>;
  setDelegation(userId: string, enabled: boolean): Promise<Result<GithubState, CredentialFailure>>;
}

/** Who wrote a pull request, and other public facts, read with no credential. Any failure reads as "not known". */
export interface PullReader {
  /** The repository's own "owner/name" when GitHub has it public, '' when it does not (404), undefined when it could not be read. */
  repo(owner: string, name: string): Promise<string | undefined>;
  /** The branch the pull request goes into ('' when not read). */
  base(pull: PullRef): Promise<string>;
  /** Who wrote it (undefined: not read) and its title ('' not read). */
  read(pull: PullRef): Promise<{ readonly author: string | undefined; readonly title: string }>;
}

/** One mention as the model is shown it: its marker in the text, its id, and its display name. */
export interface ListedMention {
  readonly marker: string;
  readonly id: string;
  readonly name: string;
}

/** A person a request may name as its reviewer, as a reader that chooses among them is offered them. */
export interface ListedPerson {
  /** What a reading's `reviewer` says for them: a mention's id, or the words the message writes their name in. */
  readonly reviewer: string;
  /** Their display name. */
  readonly name: string;
  /** The markers of the mentions of them in the text; "" when the message writes their name instead. */
  readonly marker: string;
}

/**
 * What the code has already read from a request without a model, for a reader that classifies it instead of extracting from
 * it. `pulls`: every pull request the message and what it quotes name, each as owner/repo#N. `model`: from the asker's own
 * words, never a quote's. `people`: everyone the message
 * names, the people it mentions and the members of the chat whose names it writes; undefined when they cannot be told
 * apart (the same words fit several members, or a name read does not stand in the text as the reading must give it).
 */
export interface RequestFacts {
  readonly pulls: readonly string[];
  /** The model the asker's own text writes with `model:` ("" none; undefined: it seems to name one in a way the code cannot read). */
  readonly model: string | undefined;
  people(): Promise<readonly ListedPerson[] | undefined>;
}

/**
 * One small model call that says what a message asks for, with the asker's own key. undefined for anything but an answer in
 * time (no model, the gateway refused or was slow): the rules read it instead. `{ intent: null }` when it answered something
 * that is not a JSON object. `channel` is the full name of the chat app the message came through (`SurfaceCaps.name`),
 * which the model is told. `facts`: what the code read from the request itself, for a reader that only classifies; one that
 * reads the whole request ignores it.
 */
export interface IntentReader {
  read(
    key: string,
    text: string,
    mentions: readonly ListedMention[],
    channel: string,
    facts?: RequestFacts,
  ): Promise<Record<string, unknown> | undefined>;
  readMode(key: string, text: string, channel: string): Promise<Record<string, unknown> | undefined>;
  readAnswer(
    key: string,
    text: string,
    pending: readonly Readonly<Record<string, string>>[],
    channel: string,
  ): Promise<Record<string, unknown> | undefined>;
}
