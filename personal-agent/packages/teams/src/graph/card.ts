// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The sign-in card: Teams' own OAuth card (a `signin` button, and the token exchange resource when the connection has one,
 * which lets Teams sign the person in without a click). Teams answers a finished sign-in with a `signin/verifyState` invoke
 * (the magic code) or a `signin/tokenExchange` invoke (single sign-in); `access.ts` takes both.
 */
import type { JsonObject } from "../cards/json.js";
import type { SignInResource } from "./token-service.js";

export const OAUTH_CARD = "application/vnd.microsoft.card.oauth";

export interface SignInCardText {
  readonly text: string;
  readonly button: string;
}

/**
 * The message that carries the card. Only an https link is a sign-in link: anything else is refused (undefined), so a
 * service answer that is not one never becomes a button.
 */
export function signInActivity(
  connection: string,
  resource: SignInResource,
  words: SignInCardText,
  withExchange: boolean,
): JsonObject | undefined {
  if (!resource.signInLink.startsWith("https://")) return undefined;
  const content: JsonObject = {
    text: words.text,
    connectionName: connection,
    buttons: [{ type: "signin", title: words.button, value: resource.signInLink }],
  };
  if (withExchange && resource.tokenExchangeResource !== undefined) {
    content["tokenExchangeResource"] = { ...resource.tokenExchangeResource };
  }
  return { type: "message", attachments: [{ contentType: OAUTH_CARD, content }] };
}
