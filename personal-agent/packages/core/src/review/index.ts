// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The GitHub review delegation: a colleague reviews (and, when it is safe, merges) a public pull request as the person who
 * was named for it, on that person's own GitHub account, which only Claw's restricted review tools use on the server.
 */
export * from "./views.js";
export { REVIEW_MODE_NAMES, isReviewMode, type ReviewMode } from "./review-turn.js";
export { pullsWritten } from "./intent-check.js";
export { connectionsText, UNKNOWN, type ConnectionsInput } from "./connect/connections.js";
export { GithubReview } from "./service/github-review.js";
export { ReviewHandoffAction, type HandoffActionDeps } from "./service/handoff-action.js";
export { ONBOARDING_SWEEP_MS } from "./service/onboarding.js";
export type { ReviewDeps, ReviewHost, StartReviewTurn, Guard, Audit, FollowWire, RestoreRef } from "./service/deps.js";
export type { PostWorkCard } from "./service/notices.js";
export {
  reviewTurnStart,
  routedReviewTurns,
  type AfterReviewTurn,
  type StartRouterTurn,
} from "./service/routed-turn.js";
export { parseReviewHandoff, REVIEW_HANDOFF, type ReviewHandoff } from "./handoff.js";
export type { ReviewTurn } from "./review-turn.js";
