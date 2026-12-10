// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * GitHub refusing the GitHub connection a person made with `/github bind` (the OAuth token the identity provider keeps for them). That is
 * a fact about the connection, not about GitHub's health: it will be refused again until the person mends it, so it is told apart from an
 * outage (a 5xx, a timeout, the identity service not answering), which passes by itself. The one place the steps that mend it are written,
 * so that no model has to write them: the pull request check says them to a person reviewing as themselves (`assistant/review-items.ts`),
 * and the GitHub read tools say them when the connection they read with is refused (`github-mcp/tools.ts`).
 */

/** Whether GitHub's answer says it refused the token itself: 401 (revoked, expired) or 403 (not authorized for what was read). */
export function isTokenRefusal(status: unknown): boolean {
  return status === 401 || status === 403;
}

/**
 * How a connection refused by GitHub is mended. The connection is the device-flow authorization of GitHub's own command-line client, whose
 * authorization page names the application "GitHub CLI" (there is no application of ours to look for); a personal access token is not what
 * a review reads with, so there is no token page to send anyone to. `org`: who owns the repository that was read, or a phrase naming it.
 */
export function reconnectSteps(org: string): string {
  return "1. Reconnect GitHub: send /github bind to the assistant in a one-to-one chat (if it says GitHub is already connected, send /github unbind first, "
    + "then /github bind; /github unbind also turns auto-merge off, so if it was on, send /github auto-merge on once GitHub is connected again) and approve the code on GitHub's page; the page names the application \"GitHub CLI\", which is expected. "
    + `2. On that GitHub page, if ${org} is listed under organization SSO, click Authorize next to it. `
    + `Only when GitHub answered 403 because of organization SSO does this also work without reconnecting: on github.com open Settings > Applications > Authorized OAuth Apps > GitHub CLI > Organization access and grant ${org}. A 401 means the connection was revoked or has run out: only reconnecting mends it. `
    + "A personal access token is not what this uses: name no other application, page or setting.";
}
