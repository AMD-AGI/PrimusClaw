// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The read-only credential a turn runs on in place of the person's platform key.
 *
 * It is a short-lived delegated token for SaFE's audience (RFC 8693) whose scopes only read and call models. A turn started by a
 * service in `CLAW_IDENTITY_TOKEN_READ_ONLY_CLIENT_IDS` is given this token wherever another turn has the person's key: the model calls
 * and the MCP servers of the turn authenticate with it, and SaFE refuses every write made with it.
 */
import { ACCESS_TOKEN_TYPE, IdentityExchangeRefusedError, IdentityUnavailableError, type ExchangedToken, type ExchangeRequest } from "@claw/utils";
import { LLM_KEY_SOURCE, type LlmKeySource } from "../config.js";
import type { SaFeKeys } from "./delegated-keys.js";
import { isApiKey } from "./safe-client.js";

/** What the credential may do at SaFE: read, and call models through its LLM proxy. */
export const READ_ONLY_SCOPES: readonly string[] = ["safe.read", "safe.llm"];

/** A held token with less left than this is replaced, so that a turn starts with most of a token's life. */
const MIN_REMAINING_MS = 4 * 60_000;

const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/;

/** Whether what a turn carries as its platform key is the read-only token. A person's own key is always an `ak-` key. */
export function isReadOnlyCredential(platformKey: unknown): boolean {
  return typeof platformKey === "string" && !isApiKey(platformKey) && JWT_SHAPE.test(platformKey);
}

/** How much of a token's life a turn that has waited in the queue needs to start with. */
const MIN_START_MS = 60_000;

/** Why a queued turn is not started, when the read-only token it was sent with has no time left for it. */
export const READ_ONLY_CREDENTIAL_EXPIRED = "read_only_credential_expired";

/** When a read-only token says it ends, in epoch milliseconds, or undefined when it does not say. */
function endOf(token: string): number | undefined {
  try {
    const { exp } = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8")) as { exp?: unknown };
    return typeof exp === "number" ? exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a turn that waited has a read-only token that is over, or too close to it. `expiresAt` is what was recorded with the message. */
export function readOnlyCredentialExpired(platformKey: unknown, expiresAt?: Date | string | number, now = Date.now()): boolean {
  if (!isReadOnlyCredential(platformKey)) return false;
  const end = expiresAt !== undefined ? new Date(expiresAt).getTime() : endOf(platformKey as string);
  return end !== undefined && end - now < MIN_START_MS;
}

/** Exchanges the access token a service sent for a person for that person's read-only credential. */
export async function readOnlyCredentialOf(
  identity: { exchange(req: ExchangeRequest): Promise<ExchangedToken> }, serviceToken: string, audience: string,
  keySource: LlmKeySource = LLM_KEY_SOURCE,
): Promise<SaFeKeys> {
  if (keySource !== "platformKey") {
    return { status: "misconfigured", message: "CLAW_IDENTITY_TOKEN_READ_ONLY_CLIENT_IDS needs LLM_KEY_SOURCE=platformKey: the turn's model calls authenticate with its token" };
  }
  const request: ExchangeRequest = {
    subjectToken: serviceToken, subjectTokenType: ACCESS_TOKEN_TYPE, audience, scope: READ_ONLY_SCOPES.join(" "),
    minRemainingMs: MIN_REMAINING_MS,
  };
  let token: ExchangedToken;
  try {
    token = await identity.exchange(request);
    // The client hands out a held token that is nearly over when the provider does not answer. A turn needs a new one.
    if (token.expiresAt !== null && token.expiresAt - Date.now() < MIN_REMAINING_MS) token = await identity.exchange({ ...request, forceRefresh: true });
  } catch (err) {
    if (err instanceof IdentityExchangeRefusedError) return { status: "none", reason: `read_only_refused_${err.code}` };
    if (err instanceof IdentityUnavailableError) return { status: "unavailable", source: "identity" };
    throw err;
  }
  // The provider says what it granted. A token that can do more, or less, or does not say, is not the one a turn runs on.
  const granted = new Set(token.scope?.split(/\s+/).filter(Boolean));
  if (granted.size !== READ_ONLY_SCOPES.length || !READ_ONLY_SCOPES.every((s) => granted.has(s))) return { status: "none", reason: "read_only_scope_not_granted" };
  if (!isReadOnlyCredential(token.accessToken)) return { status: "none", reason: "read_only_token_malformed" };
  // The earlier of what the provider said with the token and what the token says itself.
  const ends = [token.expiresAt ?? undefined, endOf(token.accessToken)].filter((end) => end !== undefined);
  return { status: "keys", platformKey: token.accessToken, virtualKey: "", ...(ends.length ? { expiresAt: Math.min(...ends) } : {}) };
}

/**
 * Holds a turn that runs on the read-only credential to what its own request carries: no sandbox, neither a new one nor one the session
 * has already, whose environment may hold the person's key, and none of the deployment's default MCP servers and skills. Nobody is asked
 * to approve a write either: every server of the turn is called with this credential, so an approved write would be refused all the same.
 * A turn that runs on a person's key is left as it is.
 */
export function applyReadOnlyTurn(task: Record<string, unknown>): void {
  if (!isReadOnlyCredential(task.platform_key)) return;
  task.sandbox_spec = "none";
  task.skip_platform_defaults = true;
  task.decision_wait_ms = 0;
  for (const field of ["sandbox_image", "resources", "user_env"]) delete task[field];
}
