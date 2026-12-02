// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The failed model calls of the tests about the gateway's refusal of the user's own key (`model-key-failure.test.ts`,
 * `task-runner-lifecycle.test.ts`): the texts the SDK's error carried, as they reached a user.
 */

/** The user's bound subscription key was refused: the whole text of the error a session failed with in the web UI. */
export const INVALID_KEY_ERROR =
  '401 {"type":"error","error":{"type":"authentication_error","message":"litellm.AuthenticationError: AnthropicException - '
  + '{ "statusCode": 401, "message": "Access denied due to invalid subscription key. Make sure to provide a valid key for an active '
  + 'subscription." }\\n\\nLiteLLM: model group \'claude-sonnet-5.5\' failed with the error above and no fallback model group was found '
  + 'for it ..."}}';

/** No subscription key is bound for the user (the gateway's own 403). */
export const NO_BINDING_ERROR = '403 {"error":"No APIM Key binding found. Please upload your APIM Key on the SaFE platform first."}';

/** The provider's 401 for a request that carried no subscription key. */
export const MISSING_KEY_ERROR =
  'litellm.AuthenticationError: 401 {"error":{"message":"{ \\"statusCode\\": 401, \\"message\\": \\"Access denied due to missing '
  + 'subscription key. Make sure to include subscription key when making requests to an API.\\" }"}}';

/** What a failed call's error looks like to the code that reads it: the SDK's class, with the status and the text. */
export function sdkError(text: string, status: number): Error & { status: number } {
  return Object.assign(new Error(text), { name: "AuthenticationError", status });
}
