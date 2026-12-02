// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The `error` word of the 403 a turn is refused with when its caller was verified without a platform key
 * (`POST /v1/sessions` with a first message, `POST /v1/sessions/:id/messages`).
 *
 * A service that speaks for a person with a delegated identity token has to bring the person's own API key beside it
 * (`x-api-key`) wherever the identity service is the one that verifies callers: nothing else finds that key. Claw refuses the turn
 * at the door in these words instead of starting a run that fails with the model gateway's "token not present", so the service
 * can tell the person to link a key. The assistant routes refuse a keyless caller with the same word.
 */
export const PLATFORM_KEY_REQUIRED = "platform_key_required";
