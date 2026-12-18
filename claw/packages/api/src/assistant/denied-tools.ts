// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The tools no assistant session has: the router's, and the workers it starts (`ExecuteRequest.tools_denied`, which Brain enforces
 * where it enforces `tools_allowlist`: the model is not offered the tool, and a call of it is refused).
 *
 * Creating an API key is one: a key is shown once, when it is made, so a worker that made one for the user would put its plaintext in
 * its own report and in the conversation, which a group may read and which keeps what is said in it. The user makes the key on the
 * platform's own page for it. Which tool that is comes from the catalog (`mcp-tool-catalog.ts`: `safe.apikey_create`); the denial is
 * kept here, as the assistant's own rule, and not in the catalog, which describes the servers.
 *
 * Only an assistant session is held to it: the user's own sessions, a review's, a script's and any other run keep their tools. A scheduled
 * task the router sets up (`trigger_create`) is one of those: it runs as a session of the user's own, which they confirmed on a card, and
 * its end notice carries a link and never the run's text, so nothing it makes reaches a conversation; the router's prompt asks it not to
 * schedule one. And it is the tool that is refused, never a reading of the user's words: a task that merely mentions an API key is an
 * ordinary task. The tool is named by the SaFE server's key `safe`, as the tool catalog and every list of the assistant's tools name it.
 */

/** What a call of a denied tool is answered with: where the user does it, and that a key never goes into a chat. */
export const API_KEY_CREATE_REFUSAL =
  "Creating an API key is not done through the assistant: a key is shown only once, when it is created, and here its plaintext would be in the "
  + "conversation. Tell the user to create it themselves on the platform's own page for API keys (the console), and never to paste a key into a chat.";

/** The denied tools by their full names, each with what a call is answered with. */
export const ASSISTANT_DENIED_TOOLS: Readonly<Record<string, string>> = {
  mcp__safe__apikey_create: API_KEY_CREATE_REFUSAL,
};

/** The `tools_denied` of an assistant turn: what the request already denied, and these, which a request cannot change for a name it gives. */
export function withAssistantDeniedTools(existing: unknown): Record<string, string> {
  const own = existing && typeof existing === "object" && !Array.isArray(existing) ? existing as Record<string, string> : {};
  return { ...own, ...ASSISTANT_DENIED_TOOLS };
}
