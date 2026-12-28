// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Recording the caller's own credentials on the session their work runs under.
 *
 * A task is dispatched from a queue, long after the request that created it has
 * gone. The only thing carrying the caller's identity that far is the session
 * row, so whatever is not written there is not available later — and what the
 * dispatcher did instead was fall back to the cluster-wide `SAFE_PLATFORM_KEY`,
 * silently, so every workload created through the DAG path ran as a shared
 * identity.
 *
 * That is not only an attribution problem. SaFE takes the workload's
 * `user.id` label from the bearer's subject and grants update/delete/resume to
 * the owner, so the caller could not stop or delete their own run.
 *
 * One helper, used by every entry point that starts server-side work, because
 * the bug was precisely that one path stamped the key and another did not.
 */
import type { PoolClient } from "pg";
import { PLATFORM_KEY_REQUIRED } from "@claw/protocol";
import { db } from "../infra/db.js";
import { resolveUserLlmKey } from "../llm/key-source.js";
import { identityTokenSettings } from "./identity-token.js";
import type { UserInfo } from "./models.js";
import { PLAINTEXT_CREDENTIAL_FIELDS, sealedCredentialFields } from "./sealed-session-credentials.js";

/** Raised when a caller has no platform key to record. */
export class MissingPlatformKeyError extends Error {
  constructor(context: string) {
    super(
      `${context}: the caller has no SaFE platform key. Refusing to continue — ` +
        "running this under the cluster's shared identity would make the workload " +
        "owned by nobody in particular, and its own submitter unable to stop it.",
    );
    this.name = "MissingPlatformKeyError";
  }
}

export { readTrustedSessionCredentials, type TrustedSessionCredentials } from "./sealed-session-credentials.js";

/**
 * The config fields a session must carry for its tasks to run as their submitter.
 *
 * `_server_managed_credentials` is the flag the dispatcher checks before trusting
 * anything else in here: config is caller-supplied JSON on some paths, so the
 * marker is what separates a key this service put there from one a request body
 * asked it to believe.
 */
export function sessionCredentialPatch(user: UserInfo): Record<string, unknown> {
  // Sealed even when both keys are empty: the blob replaces the one from an
  // earlier submission, so a caller who rotated or revoked a key does not leave
  // the old one on the session.
  return sealedCredentialFields({ platformKey: user.platformKey || "", llmApiKey: resolveUserLlmKey(user) || "" });
}

/** The refusal of a turn of a read-only service (`CLAW_IDENTITY_TOKEN_READ_ONLY_CLIENT_IDS`) for which no read-only token was issued. */
export const READ_ONLY_CREDENTIAL_REQUIRED = "read_only_credential_required";

/** Whether the caller's turn would run with no platform key to authenticate to SaFE. */
function lacksPlatformKey(user: Pick<UserInfo, "platformKey">): boolean {
  return !user.platformKey;
}

/** Refuse a caller without the platform key SaFE authenticates with. */
export function assertSessionCredentialsForDispatch(
  sessionId: string,
  user: UserInfo,
): void {
  if (lacksPlatformKey(user)) {
    throw new MissingPlatformKeyError(`session ${sessionId}`);
  }
}

/**
 * The refusal of a turn whose caller was verified without a platform key, though the service that speaks for it is one the operator
 * named to run people's turns on their own keys, or null when the turn may start.
 *
 * Such a caller is a delegated identity token (RFC 8693 `act`) of a service in `CLAW_IDENTITY_TOKEN_OWN_KEY_CLIENT_IDS` or
 * `CLAW_IDENTITY_TOKEN_DELEGATED_KEY_CLIENT_IDS` that brought no `x-api-key`, and for which no key was found. Under
 * `CLAW_AUTH_PROVIDER=identity` none can be: the identity service hands a platform key to a browser session or to the key itself, and
 * the token exchange of the SaFE provider that finds a person's key does not exist there (`safeKeysOf`, reason `identity_provider`).
 * Its turn used to be accepted and to fail in Brain, whose model call carried no key and came back as SaFE's own "token not present"
 * 401, shown to the person as a task that "ran into an error". Refused here instead, before a row, a message or a run is written,
 * in the words the assistant routes already use for it (`platform_key_required`), so that the service can tell the person what to do.
 *
 * A service in `CLAW_IDENTITY_TOKEN_READ_ONLY_CLIENT_IDS` runs its turns on a read-only token. When the provider issues none, its turn is
 * refused as `read_only_credential_required`: no key of the person takes the token's place.
 *
 * Not every keyless caller: a service that is not named for keys (one that only answers confirmations, a review's acting-as turn)
 * runs without any, as it always has, and a request that starts no turn is never judged here. Only a turn needs the key: the same
 * caller may still read, list and create a session that starts nothing.
 */
export function keylessTurnRefusal(
  user: Pick<UserInfo, "platformKey" | "delegation"> | null | undefined,
): { ok: false; error: string; message: string } | null {
  if (!user || !lacksPlatformKey(user)) return null;
  // Delegated, as the key allowlists are: a token that names a client but has no `act` is no service acting for a person.
  const { clientId, actorSub } = user.delegation ?? {};
  if (!clientId || !actorSub) return null;
  const { ownKeyClientIds, delegatedKeyClientIds, readOnlyClientIds } = identityTokenSettings();
  if (readOnlyClientIds.includes(clientId)) {
    return {
      ok: false,
      error: READ_ONLY_CREDENTIAL_REQUIRED,
      message: "no turn can run for this caller: the identity provider gave no read-only token for the person this service acts for",
    };
  }
  if (!ownKeyClientIds.includes(clientId) && !delegatedKeyClientIds.includes(clientId)) return null;
  return {
    ok: false,
    error: PLATFORM_KEY_REQUIRED,
    message:
      "this caller has no platform key, so no turn can run for it: a service acting for a person with an identity token "
      + "must also send that person's own API key in x-api-key",
  };
}

/**
 * Write the caller's credentials onto an existing session.
 *
 * Applied on every submission rather than only at session creation. Sessions
 * predate this fix, and one created before it carries no key at all: stamping on
 * each call is what lets the next submission through an existing session start
 * running as its submitter instead of failing forever.
 *
 * Merged with `||` rather than replacing config: the row holds unrelated
 * caller-owned fields, and a submission is not a reason to drop them. The plain
 * key fields an earlier build wrote are removed in the same statement.
 */
export async function stampSessionCredentials(
  sessionId: string,
  user: UserInfo,
  client?: PoolClient,
): Promise<void> {
  // The platform key is what creates the workload and what the platform-facts
  // read authenticates with.
  assertSessionCredentialsForDispatch(sessionId, user);
  const runner = client ?? db;
  await runner.query(
    `UPDATE claw_sessions
        SET config = (COALESCE(config, '{}'::jsonb) - $3::text[]) || $2::jsonb
      WHERE session_id = $1`,
    [sessionId, JSON.stringify(sessionCredentialPatch(user)), PLAINTEXT_CREDENTIAL_FIELDS],
  );
}
