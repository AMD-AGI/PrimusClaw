// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The Bot Framework token service, where a person's Microsoft sign-in lives (the Azure Bot's OAuth connection). The worker
 * asks it for the person's token each time it needs one and keeps none: this module has no cache, and what a call returns
 * goes to the caller alone. The bot's own token (`TokenSource`) authorises every call, and goes to the service's address
 * and nowhere else. Failures say what the service answered (a status), never a body, a token or a user's id.
 *
 * "None" and "could not look" are different answers: a person with no sign-in (the service says 404) is `undefined`; a service
 * that cannot be reached or answers something unexpected is a `TokenServiceError`, and the caller must not read it as "signed out".
 */
import { z } from "zod";
import { errorName, type Clock } from "@primusclaw/personal-agent";
import { TokenError } from "../connector/errors.js";
import type { TokenSource } from "../connector/tokens/cached.js";
import { tokenRequest } from "../connector/tokens/http.js";

const TIMEOUT_MS = 15_000;

/** The token service could not say (unreachable, refused the bot's token, or answered something unexpected). */
export class TokenServiceError extends Error {
  override name = "TokenServiceError";
  constructor(
    message: string,
    readonly status = 0,
  ) {
    super(message);
  }
}

/** Who asks, as the token service keys a sign-in: the channel's own user id and the channel. */
export interface ServiceUser {
  readonly channelUserId: string;
  readonly channelId: string;
}

/** What Teams may use to sign in without a click: the exchange resource of an Azure Bot connection set up for it. */
export interface TokenExchangeResource {
  readonly id: string;
  readonly uri: string;
  readonly providerId: string;
}

/** Where the person signs in, and, when the connection allows it, how Teams signs them in without a click. */
export interface SignInResource {
  readonly signInLink: string;
  readonly tokenExchangeResource?: TokenExchangeResource;
}

const tokenAnswer = z.object({ token: z.string().min(1) });
const resourceAnswer = z.object({
  signInLink: z.string().min(1),
  tokenExchangeResource: z.object({ id: z.string(), uri: z.string(), providerId: z.string() }).nullable().optional(),
});

export interface TokenServiceOptions {
  /** The service's https address, checked at start (`graphFromEnv`). */
  readonly url: string;
  /** The Azure Bot's OAuth connection name. */
  readonly connection: string;
  /** The bot's token. */
  readonly bot: TokenSource;
  readonly fetch: typeof fetch;
  readonly clock: Clock;
}

/** The conversation as the service wants it in the sign-in state: the reference the bot posts back with. */
export interface SignInState {
  /** The conversation reference of the chat the card goes to (the one `referenceOf` builds). */
  readonly reference: Readonly<Record<string, unknown>>;
  /** The bot's app id (the `MsAppId` of the state). */
  readonly botId: string;
}

export class TokenService {
  constructor(private readonly options: TokenServiceOptions) {}

  private query(user: ServiceUser, more: Record<string, string> = {}): string {
    return new URLSearchParams({
      userId: user.channelUserId,
      connectionName: this.options.connection,
      channelId: user.channelId,
      ...more,
    }).toString();
  }

  private async call(method: string, path: string, body?: unknown): Promise<{ status: number; text: string }> {
    const { bot, fetch, clock, url } = this.options;
    const token = await bot.get().catch((error: unknown) => {
      throw new TokenServiceError(`no bot token (${errorName(error)})`);
    });
    try {
      const result = await tokenRequest(
        { fetch, clock },
        "token service",
        `${url}${path}`,
        {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        },
        TIMEOUT_MS,
      );
      if (result.status === 401 || result.status === 403) bot.invalidate(token); // (the next call gets a new one)
      return result;
    } catch (error) {
      throw error instanceof TokenError ? new TokenServiceError(error.message) : error;
    }
  }

  private static tokenOf(text: string, status: number): string {
    const parsed = tokenAnswer.safeParse(safeJson(text));
    if (!parsed.success) throw new TokenServiceError("the token service answered without a token", status);
    return parsed.data.token;
  }

  /**
   * The person's token for the connection, or undefined when they have none. With `code` (the magic code the sign-in page
   * showed), the code is redeemed for it.
   */
  async token(user: ServiceUser, code?: string): Promise<string | undefined> {
    const more = code === undefined ? {} : { code };
    const { status, text } = await this.call("GET", `/api/usertoken/GetToken?${this.query(user, more)}`);
    if (status === 200) return TokenService.tokenOf(text, status);
    if (status === 404) return undefined;
    throw new TokenServiceError(`the token service answered ${String(status)}`, status);
  }

  /**
   * The token the service holds after Teams' single sign-in gave `exchangeable` (the invoke's token): undefined when the
   * service cannot exchange it (the person has to sign in with the button).
   */
  async exchange(user: ServiceUser, exchangeable: string): Promise<string | undefined> {
    const { status, text } = await this.call("POST", `/api/usertoken/exchange?${this.query(user)}`, {
      token: exchangeable,
    });
    if (status === 200) return TokenService.tokenOf(text, status);
    if ([400, 404, 409, 412].includes(status)) return undefined;
    throw new TokenServiceError(`the token service answered ${String(status)}`, status);
  }

  /** The person's sign-in is deleted at the service (there being none is not an error). */
  async signOut(user: ServiceUser): Promise<void> {
    const { status } = await this.call("DELETE", `/api/usertoken/SignOut?${this.query(user)}`);
    if (status !== 200) throw new TokenServiceError(`the token service answered ${String(status)}`, status);
  }

  /** Where this conversation's person signs in. */
  async signInResource(state: SignInState): Promise<SignInResource> {
    const encoded = Buffer.from(
      JSON.stringify({
        ConnectionName: this.options.connection,
        Conversation: state.reference,
        MsAppId: state.botId,
      }),
    ).toString("base64");
    const { status, text } = await this.call(
      "GET",
      `/api/botsignin/GetSignInResource?${new URLSearchParams({ state: encoded }).toString()}`,
    );
    if (status !== 200) throw new TokenServiceError(`the token service answered ${String(status)}`, status);
    const parsed = resourceAnswer.safeParse(safeJson(text));
    if (!parsed.success) throw new TokenServiceError("the token service answered without a sign-in link", status);
    const { signInLink, tokenExchangeResource } = parsed.data;
    return tokenExchangeResource ? { signInLink, tokenExchangeResource } : { signInLink };
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
