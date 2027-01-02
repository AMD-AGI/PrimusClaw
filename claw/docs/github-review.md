<!--
Copyright Advanced Micro Devices, Inc.
SPDX-License-Identifier: MIT
-->

# GitHub pull request review

A session can review a public GitHub pull request, and merge it when everything is green,
**with the GitHub account of a named user**: the requester asks, the named user is the
reviewer of record. Four tools do the work. The GitHub token is fetched from the identity
provider for one tool call, used on the API's side and dropped; it never enters a sandbox, a
tool result, a log line or an event. Claude, Codex and the other agents that review in a
sandbox have no token to leak. Nor does the requester's own key or their stored variables: the
sandbox of such a session holds none of them (see "The sandbox holds no key").

Off by default. With `CLAW_GITHUB_REVIEW_ENABLED` unset there are no tables, no routes, no
tool offered to a session, and `config.acting_as` is refused.

## The ordinary request

The author of a pull request asks a chat integration to have a committer review and merge it. The
committer has allowed that once, beforehand: they bound their GitHub account at the identity
provider and switched on its `delegation` flag, which is their standing authorization. The
integration then starts a session that acts as the committer (`config.acting_as`) and reviews and
merges the author's pull request with the committer's own account, with no confirmation and no question
asked, as long as CI is green and nothing holds it. What holds it is the reviewing model's own judgement
that a person should look (security-sensitive code, credentials, CI or workflow changes, destructive
migrations, behaviour the pull request does not explain, anything it is unsure of), and a short list of
hard holds the model cannot lower (see "High risk"); size, an outside author or a fork are evidence for
the model, not holds. A held approval or merge waits until the committer confirms that very write, signed
in as themselves. The author needs no GitHub
account bound and is not looked at; the committer's account must not be the author of the pull request
(`cannot_approve_own_pull_request`), and without the committer's standing authorization nothing is done
with their account (`delegation_off`).

Two roles run through the rest of this page. The *requester* asks (usually the author of the pull request, and the
owner of the session); the *acting user* is the committer named in `config.acting_as`, whose GitHub account does the
review and the merge and who is the reviewer of record, and whose own standing authorization is what lets someone else ask.

## How a session uses it

1. The requester creates a session with `config.acting_as = "<user id>"` (`POST /v1/sessions`; there only their own id,
   `403 acting_as_must_be_self` otherwise: a review of someone else is asked as below, "A review asked of someone else"),
   signed in with an identity provider's access token: a person's own, or a service's that an
   operator named (see "Who may speak for the person"). An `ak-` key, a BYOK key, a connector token
   and a browser session cookie are refused (`403 interactive_sign_in_required`): the key a sandbox
   holds must not be able to start a session that reviews and merges with its owner's account.
   A service that creates the session for the requester sends the requester's own `ak-` key in
   `x-api-key` beside its token, so that the turns run on the requester's models and quota
   (see "A service answering for the acting user"); a key alone is still refused.
   The id is a reference, never a credential. The requester is the session's owner; the
   verified caller's name is kept as `config.acting_as_requester` for the review footer (a
   client cannot set it).
   The same credentials are asked of everything that puts work in front of that session's model
   afterwards: a message (`POST /v1/sessions/:id/messages`, queued or immediate, and the Anthropic-compatible
   `POST /anthropic/v1/sessions/:id/events`), an approval or an answer to a question of the model
   (`messageType: "decision"`, `POST /v1/chat/sessions/:id/decisions` and `/answers`), and a task, a batch, a
   retry, a hosted application run or a workbench run into it. Otherwise a model in any ordinary session of
   the same user would find the acting session with `GET /v1/sessions` and send it a message with its key.
   Each is `403 interactive_sign_in_required` (or `service_client_not_allowed`) without one, and nothing is
   queued or created. Stop, and starting the session's sandbox (no model call), are not asked for. Browser
   clients of such a session therefore send the person's identity-provider access token, not the session
   cookie.
   The creator may also bind the session to one pull request with `config.review_target =
   {"owner": "<owner>", "repo": "<repository>", "number": <n>}`. Every tool call that names another pull
   request, in this repository or any other, is refused (`review_target_mismatch`) before the acting
   user's credential is looked up, reads included; the answer names the bound pull request. It is
   written only when the session is created (no route changes a session's config afterwards), it is
   `400` without `config.acting_as` or when it is not a well-formed reference, and a session whose stored
   target cannot be read is offered no tools (`403 review_target_invalid` on the tool route). Without it
   the session may act on any pull request of an allowed owner. The binding is what stops a model that
   was talked into naming another pull request from reading it, or writing under the acting user's name
   on it.
   The creator may also ask for a review only with `config.review_only = true`: `gh_pr_merge` is then
   refused (`review_only`) before anything is read or written, so the session reviews, and may approve,
   but never merges and never approves on the way to a merge; an approval is refused (`review_only`) as well
   while GitHub's auto-merge is on for the pull request, since it could merge it; a merge held for such a session is refused
   at the acting user's allow as well. Like the target it is written only at creation, is `400` without
   `config.acting_as` or when it is neither a boolean nor null (null and absent are false), and a stored value that is
   not a boolean reads as true.
2. From then on every turn of that session is offered an MCP server named `github_review`
   (reserved: a request cannot replace it) with six tools, hosted by the API at
   `POST /v1/internal/github-review/mcp`. Brain calls it with a token signed by the API
   (`CLAW_GITHUB_REVIEW_MCP_SECRET`) that names the session, its owner and `acting_as`; the
   route checks the session row again on every call.
3. The model reviews by the review instructions (below) and posts one review; if it is clean it
   merges. Every gate is in the tool, not in the prompt.

## As an item of the assistant

With `CLAW_ASSISTANT_REVIEW_ITEMS` on (and `CLAW_ASSISTANT_ENABLED`), a review can also be started as a work item of the
requester's assistant, so it is on their board and can be stopped there. The session is the same: it is made by the same
check as `POST /v1/sessions` makes of a session with `config.acting_as` (`github-review/acting-session.ts`), with the same
credentials asked of the caller, and holds the same tools and gates.

| Route | |
|---|---|
| `POST /v1/assistant/reviews` | `{prs: [{owner, repo, number, message?}], acting_as?, acting_as_name?, model?, effort?, review_only?}`: one item per pull request (1 to 30), all of them or none; the first 10 of a request start and the rest wait for a slot (`queued: {reason: "too_many_in_request"}`), starting in order as the request's reviews end. `review_only` defaults to `true`; `message` is the session's first message, written by Claw when absent. Answers `{items: [{item_id, seq, title, session_id, pr, message_id}]}`, where `message_id` is the turn id of that first message |
| `POST /v1/assistant/reviews/:id/restart` | The same pull request again with what the body changes (`model`, `effort`, `review_only`, `message`); the old item is stopped as a stop would stop it |
| `POST /v1/work-items/:id/stop` | Also denies every write the session holds for an answer, in the same transaction; `409 merge_in_progress` while one is being made, `409 already_merged` after a merge |

Before anything is made: only an identity-provider token (`403 interactive_sign_in_required` / `service_client_not_allowed`);
one open review per pull request whoever asked (`409 review_in_progress`, or `review_in_progress_by_other` without the other
person's item); the hourly limits below, counting the open reviews that have not written yet (`429 rate_limited` with how many
more fit); and the pull request read with the acting user's account (`422 pr_check_failed` with the tool's refusal code,
`403 reviewer_credential_refused` when GitHub refuses the acting user's own GitHub connection with a 401 or 403, with `data.github_status` and
`data.reviewer` (`user_id`, `name`): asking again does not help until they reconnect, and for a review of one's own the message carries the
steps, `503 pr_check_unavailable` for what passes by itself: GitHub answering 5xx, a timeout, GitHub's rate limit, the identity service not
answering).

The item limits (the owner's unfinished items, and the review-agent limits below) do not refuse a review: an item over one is made
and waits for a slot, answered with `queued: {reason}` (the limit's code, `too_many_active_items`, `too_many_requested_reviews` or
`too_many_from_requester`). Its session gets no message until then; every tick the sweeper starts the waiting reviews of each owner
that now fit, oldest first, and one that would fit while others of its kind wait is queued behind them. A queued review holds no slot,
counts as open for the hourly limits and for one review per pull request, and is stopped like any other. One halted while it waits
(the reviewer's say withdrawn halts every review asked of them) stops waiting: its owner sees the halt, and only a restart runs it. Only past 20 waiting items
of one owner is the limit's refusal answered (`409 too_many_active_items`, with `data.scope` for the review-agent limits).

The item's state is read off the audit and confirmation tables, never from the model: a merge, a queued merge or a posted
review is done (accepted by policy); a write held for the requester themselves, a closed one that was refused by a gate
(`refused`), a merge refused by a gate, a failed turn or a turn that posted nothing needs them; a write held for
someone else, or being made, is in progress; a denied one is done (stopped). A write that lapsed (`stale`: the head moved before
they answered; `expired`: they did not answer in time) is not theirs to answer: the server runs the review again (see "A review
whose held write lapsed is run again by the server"). A review session gets no worker report tool.

### A review asked of someone else

When `acting_as` names someone other than the caller (R asks X), the review is X's work, not R's: X's item on X's board, X's
session sealed with X's own keys (so it runs on X's model quota), and R is recorded as who asked. The asking service sends X's
credentials with the request: `x-acting-as-token` (X's delegated identity-provider token, from a client listed in both
`CLAW_GITHUB_REVIEW_DECISION_CLIENT_IDS` and `CLAW_IDENTITY_TOKEN_OWN_KEY_CLIENT_IDS`, `sub` = `acting_as`) and
`x-acting-as-api-key` (X's own `ak-` key, which SaFE must say is X's). Without them, or with anyone else's, nothing is made
(`401 acting_as_credentials_required`, `invalid_acting_as_token`, `key_subject_mismatch`; `403 acting_as_mismatch`,
`acting_as_not_delegated`, `service_client_not_allowed`).

- X's switch that lets others act for them is asked of the identity service when the review is asked (`403 delegation_off`,
  `actor_not_bound`, `credential_expired`; `503 delegation_unavailable`) and again before every queued turn of it. Turned off, the
  review is not run, it goes to X as failed with the reason, and X's keys are removed from every open review others asked of X.
- The session config carries `requested_by: {user_id, label}` and `sandbox_profile: "review"`, written only by the server;
  `POST /v1/sessions` refuses both (and `requester_note`) as server-managed, and refuses `acting_as` naming anyone but the caller
  (`403 acting_as_must_be_self`), whether or not these routes are on. The review tools take `requested_by` as the requester only when the
  session's owner is the acting user; for every other session the requester is the owner.
- The session runs with a fixed profile: the review tools and the sandbox's file and shell tools, nothing else (no skills,
  memory, triggers, stored variables, default or application MCP servers, `a2a_call`, `deliver_file`; no pattern or skill
  evolution from it). Brain applies the same list again. Its sandbox is built in the deployment's existing CPU sandbox workspace
  (`SANDBOX_CPU_NAMESPACE`), whatever the request names, without a GPU, and always with `useWorkspaceStorage: false`, so SaFE
  mounts neither X's directory nor the workspace's volumes. A deployment without `SANDBOX_CPU_NAMESPACE` gives such a review no
  sandbox tools.
- X's review-agent limits (the deployment's defaults for every person for now): `CLAW_REVIEW_FOR_OTHERS_MAX_ACTIVE` (20) open
  reviews others asked of X, `CLAW_REVIEW_FOR_OTHERS_PER_REQUESTER_MAX_ACTIVE` (10) of them per requester, both apart from X's
  own item limit (`409 too_many_active_items` with `data.scope` `reviewer` or `requester`); `CLAW_REVIEW_FOR_OTHERS_TURNS_PER_ITEM`
  (200) model turns per review and `CLAW_REVIEW_FOR_OTHERS_TURNS_PER_DAY` (2000) for all of them per UTC day. A review's
  sub-agents take their turns from the same budget and are counted with it, as is a context-compaction summary, and a review
  stopped or failed partway is charged the turns it took.
- The model and effort are X's: a `model` or `effort` R names is not taken (the review runs on the deployment's default), and R's
  answer says so with `ignored: ["model", "effort"]` (whichever were named). X may change them on X's own restart. The review's
  sub-agents run on the review's model, never on one a `task` call names or the reading default.
- `requester_note` (up to 2000 characters) is quoted after the first message as untrusted text that cannot change merging, the
  model or the pull request; a body naming `requested_by` or `sandbox_profile` is a 400.
- R is answered without the session's ids, may stop the review and read it, and sees its requester view only on every answer
  (`{status, pr_url, verdict, merged, waiting_for, findings, note, pr_summary}`, frozen into `params.requester_view` when the item closes):
  the four facts; while it waits for X, for what (`confirm_merge`, `confirm_review`, `failed`: restarted by X or asked again by R,
  or `reviewer`); and what the review posted on the pull request (open findings and the first of them in one line, credentials
  masked); and what the pull request does, in the one sentence the review gave with its review or merge call (`pr_summary`, null
  when it gave none; like `note`, left out of what R's router is given). `GET /v1/work-items/asked-of-others` lists R's reviews of others (open, or closed in the last 3 days) with whom R asked
  and that view, for R's channel to show beside R's board. Restart and accept are X's
  (404 for R), and R cannot send a turn into X's session. The writes the session holds for confirmation are X's alone: R's
  `GET /v1/github-review/confirmations` lists none of them, whatever the filter.
- A review again (below) continues only the last closed review of the same pull request with the same owner and the same
  requester: a new request from R continues R's last request of X, never X's own review or another requester's.

### What the reviewer and the one who asked are told

A review asked of someone else used to say itself three times to the one it was asked of (X): when it started, a "Run completed" card
and the end, and as many times again for each re-review of a pull request; and the asker (R) heard every stage. Now:

- **X is told in one message per interval, not line by line.** A review someone else asked of X that ends without being stopped is
  marked on its item as its requester view is frozen (`params.review_digest`; `freezeRequesterView`, which every close passes through,
  so a review counts once). Every tick of the assistant sweep, `runReviewDigestSweep` (`assistant/review-digest.ts`) says, once per
  person, `/approvals summary` minutes after the first mark (15 to 1440, 60 by default, 60 where remote agents are not enabled, since
  nothing can set it there; `off` says nothing and drops the marks, the results being on the board): how many pull requests have a
  result, how they ended (approved and merged, approved only, merged some other way, changes requested, comment only, stopped, ended
  with no conclusion), one line per pull request (several reviews of one are one line with their number, the last one's result; at most 8 lines),
  how many reviews are still open, and whether any waits for X. The marks are cleared and the message stored in one transaction, under
  the rows' lock, with a key made of the person and their first mark: a crash leaves the marks, a second replica says nothing a second
  time. It is a notice of X's assistant chat, so X's quiet hours and pause hold it. `/approvals off` is the terminal switch and does not
  reach it. A review X closed themself (a stop of theirs, a restart) is not summed up: they know. One the server ended without a result (it could
  not run, its pull request was closed) or R stopped is, as stopped. Neither is X's own review (it has its own result notices).
- **What needs X still comes at once, as before:** a merge or approval held for X's confirmation, with its card; a review that failed or
  could not run; a question only X can answer. The session of a review item no longer announces `run.completed`; it
  still announces `run.failed`, and so does a session bound to a pull request (`config.review_target`) that no item runs in.
- **R is told the conclusions that ask something of them and the end, not the stages in between.** Told as they come: the end (its
  conclusion, whether it merged), a failure, a wait for X, changes requested, a comment. Not told: that the review waits for a slot, that
  it started, an approval that is not merged yet (the end carries it within minutes). A merge GitHub refuses on a conflict or the branch's
  rules is told to R as before (`review-conflict.ts`).
- **A request sent for R by R's coordinator is quiet on R's side.** A message the deployment's on-behalf route posts into R's own chat
  reaches the assistant with `channel_context.via: "on_behalf"` (a closed set, kept with the message). When the router hands the review to
  the channel (`review_for_other`), Claw writes that into the handoff's record (`claw_assistant_review_handoffs.origin`) and the payload
  (`review.origin: "on_behalf"`, an optional field: absent for a message R typed and from a Claw before it; a value a channel does not know
  is read as absent). The item it starts carries it as `params.origin`, written from the record and never from a request's body, and kept by
  a restart, and the answer to the channel's `POST /v1/assistant/reviews` says it on that item (`StartedReview.origin`). The channel goes quiet only for an item whose answer says so, and then sends R no receipt (unless the review waits for a slot, did not start, or its reviewer cannot be reached for a
  confirmation), no card, and no progress line but a failure; the reviewer's side is as for any review. As the review closes it is also
  marked for R (`params.requester_digest`; not when R stopped it themself), and R is told in one message, at R's `/approvals summary` interval, how the reviews sent for
  them ended, whom they asked, how many are still open and how many failed and wait for them to ask again. A failure and a conflict reach R
  at once. The echo of such a request into R's chat ("（协调者代发）...") and the answer when it was not sent are written by the deployment's
  plugin that serves `POST /primus-claw-agent/on-behalf` (`ON_BEHALF_PATH`, a `RouteExtension`), which this repository does not hold, so
  they are not changed here.

Deploy Claw first and the personal agent after: the personal agent no longer sends X the start and end lines, so one that runs ahead of a
Claw without the summary leaves X with nothing until Claw is rolled.

### A review whose held write lapsed is run again by the server

A write a review holds for the acting user (an approval or a merge, `confirmation_required`) lapses in one of two ways: the pull request
got new commits before they answered (`stale`; their answer then closes it as stale), or they did not answer within the 24 hours
(`expired`, or `pending` past its time). Such a review must be run again, and it no longer waits for anyone to say so: the item used to go
to the reviewer as blocked with the question "Review <pull request> again?", and stayed there until someone answered
(the review of `AMD-AGI/PrimusClaw#954` stood two days). Now the next sweep runs it again itself (`lapsedWrite` in `review-items.ts`):

- **What runs.** The first message of the review's session is queued once more in that session, with the same words. The proof for it
  (`proofForReviewAfterLapse`) is made only when the database shows exactly that: the session acts as a user, its last turn completed,
  the words of its last turn and of its first are the queued words (nobody wrote anything into it since), nothing is queued or running, the
  item is open, a confirmation of the reviewer's own (not the requester's merge question) lapsed in it, and the limits below hold. The
  turn then passes every gate any queued turn of a review asked of someone else passes (the reviewer's switch asked again, the turn budget,
  `gateRequestedReviewTurn`): with the switch off the review is halted and the item says so, as before.
- **What it grants.** Nothing that the first run did not. The session is as it was made (a merge waits for the person unless their own
  review mode lets it through, and a review of the owner's own account the assistant started still merges only on a confirmation), the
  tools hold the new write for the acting user as they held the first, and an approval of a head for which one was held and never answered
  is held again whatever the model says (above, "High risk"). The server writes nothing to GitHub itself.
- **The limits.** One lapse is run again once. At most 3 automatic runs in any 24 hours for one item (`AUTO_REREVIEWS_PER_DAY`, a
  rolling day; the run after the author's push, below, counts too; a run that could not be queued does not). A write that expired is run
  again once per commit: a second hold of the same head that nobody answers either stops it. Each limit reports and stops: the item goes
  to the reviewer as blocked saying which (`the automatic re-reviews of <pull request> are used up for today`, `nobody answered the held
  write to <pull request> twice on one commit`, or `the review could not run again` when the proof or the queue refused it), with the one
  question that is left, `Restart the review of <pull request>?` (`review_restart`, `再审 #N`). A restart is a review of its own and starts
  with none of the marks (`params.auto_rereviews`). A run that renews nothing (no new hold, no new review) leaves the item in front of
  the reviewer too, even when an approval was posted before it: the merge that lapsed was never made, so the item is not closed as
  accepted; and a run the reviewer's switch or the turn budget stopped before it ran says it was not run.
- **Items already stuck.** An item an older version left in "needs you" with the question "Review <pull request> again?" is open, so the
  next sweep after a deploy reads it again like any open item, finds the lapse and runs it, with nobody's answer: its state goes back to
  in progress and the question is cleared. The question text is still read back into Chinese for any item or event that holds it.
- **A review that waited for the author** (a merge someone else asked for that GitHub refused on a conflict, the branch rules or the
  missing `workflow` scope, `AuthorWait`) is run again the same way when the author pushes: it used to be run once and, at the next
  push, handed to the reviewer with "Review it again?"; now it is run as often as the same limit allows, once per push (the run, its
  mark and the end of the wait are written together), and the item that reaches the limit goes to the reviewer with the limit said.

### After the review: the pull request is followed, and the requester is asked only when the reviewer cannot merge

Once a review item's turn has ended having posted or held something, the review items' sweep looks at its pull request on GitHub,
at most once every 90 seconds per item and by one replica at a time (`followReviewItems`, `GithubReview.followPullRequest`; an
audit row with tool `gh_pr_follow` each time):

- **Merged or closed on GitHub, by anyone.** The item ends (`merged on GitHub` as done, `closed on GitHub without a merge` as stopped),
  and every write its session still holds for an answer is closed as `stale` (`result.reason` `pr_merged` /
  `pr_closed`): nobody is asked to confirm a merge of a pull request that is no longer open, and it no longer counts against
  `too_many_pending_confirmations`. The requester's view says `merged` for a pull request merged on GitHub.
- **The merge is the reviewer's.** For a review asked of someone else (R asked X) that may merge (not `review_only`: R's message asked
  for a merge), the merge is made with **X's account** once X approves: at once under X's `fully_auto`, and under `high_risk_confirm`
  a merge judged high is held for X, who gets the merge's card and answers it. R's account is never used because X's merge is held.
  Until X's account is found unable to merge, the pull request is read with X's account, as the review read it.
- **The requester is asked when the reviewer cannot merge.** X's account cannot merge when X's last merge of the current head
  (`gh_pr_merge`, the review's own or a held merge X confirmed) was refused `no_merge_permission` (no write permission on the
  repository) or `merge_not_permitted` (GitHub refused the merge for a permission reason: a 403, or GitHub's words for one, such as a
  protected branch that restricts who may push). Then, and only while every one of these holds, read at that moment, R is asked: the
  pull request is open and not a draft; R's account is its author and may push; this review session posted an approval of the current
  head with X's account (the review id on its own audit row), and GitHub still has that review as `APPROVED` on that commit (a push or
  a dismissal takes it back); CI is green on the head, no review thread is open, and GitHub's merge state is `CLEAN`. The question is
  a `claw_github_confirmations` row of kind `requester_merge` whose acting user is R, opened once per head, and the sweep sends it to
  R's own assistant conversation as an `assistant.say` carrying `confirm_write` (kind `github_merge`, buttons 合入 / 不合): "X 已批准，
  但 X 没有合入权限；要用你自己的账号合入吗？". Nothing is merged with R's account without R's yes. R answers with the button
  (`POST /v1/assistant/confirmations/:id/decision`), `批准 #<ref>` / `拒绝 #<ref>`, or `POST /v1/github-review/confirmations/:id/decision`
  as R; nobody else can. On R's yes every gate above is read again, and the head must still be the one R was asked about; then the
  merge is made with **R's own GitHub account** (R's own credential: nobody's switch is asked), pinned to the head (`sha`), within the
  hourly write limits, only with `CLAW_GITHUB_WRITES_ENABLED`, and audited as `gh_pr_merge_as_requester` (a merge queue: it is queued as R,
  never merged directly; a pull request someone already queued is not written to). A held merge of X's for that head is then closed
  as `merged` (or `queued`) by R; X answering their held merge right now goes first. A gate shut at R's yes refuses it, nothing merged.
  R's no (`denied`) leaves it unmerged and ends the item; R is not asked again for that head. The item stays in progress while R's
  answer is awaited, and X is not asked about R's question. R without a bound GitHub account (or a lapsed one) is not asked: the pull
  request is read with X's account, for the merged-or-closed check only. An item opened before this rule follows it too:
  a merge held for X waits for X, and R is asked only as above.
- A review only, and the acting user's own review, are only read, with the acting user's account (their switch still counts).

`POST /v1/assistant/reviews` answers `merge_by_requester: true` on each item of a review asked of someone else that may merge, so the
channel that started it can tell the requester how the merge will be made: with the reviewer's account once they approve, and, when the
reviewer cannot merge, their own account only if they say yes when asked.

### A review again: it continues the last one

A posted review of an item's session is recorded on its audit row (`claw_github_audit.posted`: the event and each inline finding
with the thread GitHub opened for it), and the item keeps the result in `params.record`: the head reviewed, the verdict, the
model and each finding with its thread and whether it is resolved. Nothing of it comes from the model. A restart, or a new
request for a pull request whose last item of the same requester is closed, makes a fresh session that continues that record
(`params.continues`): its first message names the open findings by number and thread id, to check first (their paths and
what they said are under `untrusted.previous_findings`, since the first message is the person's), and `gh_pr_get` answers with
a `continuation` block whose `scope` the code decides:

| `scope` | When | What `files` and `diff` hold |
|---|---|---|
| `unchanged` | The head is the one reviewed last time | Nothing: only the findings are checked |
| `delta` | GitHub's compare of the two heads says `ahead`, within the review path's size limits, and touching no security or CI path | The change since the last head |
| `full` | `history_rewritten` (force push or rebase), `base_merged` (the base branch merged into the head since, as "Update branch" does: a merge commit, or a changed file the pull request does not change), `large_delta`, or `security_path` | The whole pull request, as a first review reads it |

On the deep review's sandbox path, `review_path.advice` of a `delta` or `unchanged` re-review says so too: the checkout is
for reading around the change and running tests, and its whole-pull-request diff is not reviewed again. The risk, the holds
and every gate of a write stay those of the whole pull request. Such a session is also offered
`gh_thread_resolve(pr, thread_id, head_sha)`, which resolves the thread of a fixed finding: only a thread the last review
recorded (`thread_not_recorded`), opened by the acting user's own account (`not_own_thread`), on this pull request
(`thread_not_on_pull_request`), at the head the session read (`head_moved`), and not after the requester stopped the review
(`review_stopped`), and not while GitHub's auto-merge is on, or the pull request is in the merge queue, for a session that may not merge by itself (a review only, or one the
assistant started; `auto_merge_on`), since resolving the last open conversation can be what merges it. It is not counted in the
hourly review limits. With review items on, every review (not only an approval)
and every `gh_thread_resolve` takes the acting account's write lock on the pull request, which a restart takes too: one still
being made when its item is restarted holds the restart (`409 merge_in_progress`), and one that comes after it is refused
(`review_stopped`).

### From the assistant's conversation

With `CLAW_ASSISTANT_TOOLS=on` as well, the assistant's router can start, restart and answer reviews from what the user says
(`assistant/review-tools.ts`): `review_start`, `review_restart`, `confirmation_answer`, `review_mode_set` (only towards
`high_risk_confirm`; turning confirmations off stays the user's own setting) and `channel_action` (a setting the user's channel
listed with the message). `work_stop` stops a review item; `work_send` refuses one.

They act only for the person, never for a key or a report:

- **Attended.** The turn must answer a message the route recorded as carried by an identity-provider token (the same reading as
  answering a held merge), received at most `CLAW_ASSISTANT_ATTENDED_TTL_SEC` (default 600) seconds before the tool is called.
  A turn started by a worker's report, or by a message sent with a key or a browser session, is refused (`not_attended`).
- **Grounded.** A pull request's number must be in that message; its repository named there, or, when the message names none,
  the only repository it can be: the channel's own (`channel_context.repos`), else the one the user's recent reviews used (two
  candidates and a bare number are refused, so the assistant asks); a model named there; a reviewer the user themself or someone
  the channel listed with a Claw `user_id` (`channel_context.people`) whom the message names by a handle of theirs alone among those
  listed: their name with its words in any order, run together or not (`Quinn, Reed`, `reed quinn`, `quinnreed`), a word of it, their user id,
  their email or its part before the `@`, or one of the `aliases` the channel gave (a GitHub login, a chat user name). A handle two
  listed people share, or one inside another's longer name (`赵子安` in `赵子安娜`), names neither: nothing starts, and the assistant
  offers each person the message may mean (never the user) as the exact reply that picks them (`确认 Quinn, Reed`; with what tells them
  apart in brackets when two share a name, `确认 Erin Stone (estone2)`). A message that is that reply and nothing else, sent within ten
  minutes of the request, starts that request with that reviewer; a sentence that only starts with 确认 is a request of its own.
  A message longer than 8 KiB is not read for a name at all: it names nobody, and gets the same offer.
  A message with no number in it ("just review it, don't merge") follows up the user's own last signed-in message in that
  session, sent within the same ten minutes, that has one: the pull requests that message asks of (`PrimusClaw#304`, `审 304`,
  `PR 304`; not a number in a date, nor one that may count the word after it, as in `review 304 merge commits`, nor anything
  from the first quotation mark on, backticks and brackets other than `()`, `[]` and `{}` included) are the ones it may start,
  or whose review it may change with `review_restart` once it has started. Nothing is followed up when the follow-up itself,
  that message, or any of the user's between them quotes or forwards someone or was posted for the user (`channel_context.via`),
  or when a turn that answered one of them read what a worker wrote (`pr_not_in_message`). A message sent with a key, not signed
  in, is passed over: it gives no pull request and hides none.
- **`merge=true` merges unasked only under `fully_auto`.** Whether the user asked for a merge is the router's reading of a
  sentence. For a user whose review mode is `high_risk_confirm` (the default) that sentence never approves a merge: every review
  the router starts or restarts (`review_start`, `review_restart`, whatever `merge` says) is made with
  `config.merge_needs_confirmation`, and its `gh_pr_merge`, and a `gh_review_submit` `APPROVE` while GitHub's auto-merge is on or
  the pull request is in the merge queue, are held for the acting user (`confirmation_required`) whatever the risk, and it resolves
  no thread while auto-merge is on or the pull request is in the merge queue (see `gh_thread_resolve`); the merge is made only from
  that confirmation: the card's button or the exact command below, by the acting user. The card is sent to the acting user's chat
  once the review's item needs them: an `assistant.say` carrying `confirm_write` (kind `github_merge`, or `github_review` for a held
  approval) for each held write of the session that asks them, once each, whose button is
  `POST /v1/assistant/confirmations/:id/decision` (the same decision as the route below). A user who chose `fully_auto` has already
  said nobody needs to confirm their merges, so their sentence is enough: the review is made without
  `merge_needs_confirmation` and merges once it approves, held only by what holds any of their reviews (what the repository itself
  requires, failed CI, open threads, an earlier hold or refusal of the same commit). The mode is read when the review starts and again at the router's restart; a restart through
  the route keeps what the review had. Every review the router starts or restarts carries `config.started_by_assistant`, and one
  started under `fully_auto` is held as above once the user has left `fully_auto`. `review_start` and `review_restart` answer each
  review's `merge_needs_confirmation` (true or false) and a note the router says it from. `merge=false` is a review only.
- **Two acts are never read from a sentence.** A held write is let through only when the user's whole message is the approval
  command `批准 #<ref>` or `approve #<ref>` (case, spacing, a full-width `＃` and closing punctuation aside), where `<ref>` is the
  first six hex digits of its confirmation id (the assistant shows it; the whole id also works), and only for a write that was
  waiting when they wrote; any other yes is refused (`not_an_approval_command`), and the card's button works as before. Saying
  no (deny) is still read from the user's words. A channel action runs at once (an `assistant.action` event) only when the
  user's message is its command typed whole (`/brief off`, with the arguments the call carries); anything else is put to the
  user as an `assistant.say` that names the exact command and carries it as `confirm_action` (`{name, args, message_id,
  channel_message_id}`), for the channel to draw as a button that runs it only when the user presses it. A channel that
  draws no button shows the text, which tells the user to type the command.

The review is then made by the same `startReviews` / `restartReview` as the routes above, with the person's message standing
for their sign-in, so every check above applies unchanged. Their `guard` (the turn is still live and still answers that message) is
asked in the transaction that writes, once the owner's assistant row is held and before the open reviews and limits are counted again.

A review asked of someone else meets the assistant in three places:

- `review_start` naming another person (`reviewer`) cannot start it here: such a review runs on the reviewer's own credentials,
  which only the asking service brings (`x-acting-as-token`, `x-acting-as-api-key`), and the assistant holds the requester's keys
  only. When the channel that carried the message declared it can be handed one (`channel_context.handoffs` holds
  `review_for_other`) and the user has a subscription to `assistant.action`, the call is handed to that channel as typed data, after
  the same grounding (the reviewer is someone the channel listed, each pull request one the message names, the person is here): an
  `assistant.action` with `action.name` `review_for_other` and `review: {reviewer: {user_id, name}, prs: [{owner, repo, number}],
  merge, requester_note}` (the person's own message), once per message, reviewer, pull requests and merge. The router is answered
  `handed_off` and told that nothing has started yet; the channel starts the review with `POST /v1/assistant/reviews`, the reviewer's
  credentials and `handoff_id` (the `review.handoff_id` it was handed), and answers the person's message about it itself, in one
  message: whether it started, on which model, and how its merge is made, read from what the route answered (each created item's
  `review_only`; `merge_needs_confirmation` is absent, since the reviewer's own review mode decides) and the reviewer's review mode. The
  router says nothing about it: from the handoff on, a `say` in that turn is refused (`handed_off`), and neither the turn's plain text
  nor a notice that the turn failed is delivered for it (the handoff record keeps the turn's `message_id`). The route applies its
  own checks (the reviewer's delegation, the open reviews, the limits) and, beyond them, the record Claw kept of the handoff
  (`claw_assistant_review_handoffs`), not the channel's body: the review only reviews when the router read no merge. When it may merge,
  it merges as the reviewer's own review mode says, exactly as a review the person asked of them in the chat: under `high_risk_confirm`
  a high-risk approval or merge waits for the reviewer's confirmation, under `fully_auto` only what the repository itself requires does.
  A `handoff_id` must be the caller's handoff to that reviewer, cover the pull requests asked, be under 24 hours old and unused (one start
  per handoff; a replay is refused `handoff_used`). A request that leaves `handoff_id` out is an ordinary request of the reviewer,
  whatever was handed over before.
  The reviewer must also be named in the person's own message by something no other listed person shares (their name, a part of it,
  their email or the part before its `@`, their user id), not only listed beside it (`reviewer_not_named`). `channel_action` never sends an action named `review_for_other`. Otherwise (a channel that did not declare it, or no channel takes actions) it is refused with
  `acting_as_credentials_required`, and the refusal tells the router to send the user to the deployment's review agent, by the name
  its reviews are signed with (`CLAW_GITHUB_REVIEW_AGENT_NAME`). In a channel that did not declare it, that is said before anything is
  asked about which person the message means.
- The requester's assistant lists the reviews they asked of others, open or closed in the last day, read-only after their own items:
  the item_id and the four facts (`params.requester_view` once closed), nothing else. `work_recall` on one answers the same four facts
  whatever detail is asked, and does not count as reading what a worker wrote. `work_stop` on one stops it as the requester's
  `POST /v1/work-items/:id/stop` does, only in a turn that answers the requester's signed-in message naming its pull request, and
  answers the four facts, frozen into the item as it closes.
- A held write of a stopped review is denied as stopped (`review_stopped`) only while it still waits; one already answered (an approval
  submitted before the stop, a merge being made) keeps its state, and a later answer to it says how it ended.

## The tools

| Tool | What it does |
|---|---|
| `gh_pr_get` | The pull request, its files and diff, CI, review threads, existing comments, the risk evidence and hard holds for the model's `risk_judgement`, what the acting user may do, the review path (below) and the review instructions. Text that came from the pull request is under `untrusted`. Call it first. Every answer fits under Brain's cut of this tool's results (24000 characters; 6000 for other tools), at most 23000 characters: the first is the overview, and what does not fit in it (`instructions`, `files`, `diff`, `conversation`) is read whole in pages, with `section`, `head_sha`, `read_id` and `offset` from each page's `next_offset` (on the deep review's sandbox path, `how_to_read` says the diff is read once from the checkout instead, and paged only if the checkout fails). Brain must be deployed before the API: an older Brain cuts a page at 6000 characters. Offsets are the whole diff's, with or without `file`; an offset past the end, or a `file` that is not in the change, is refused (`offset_out_of_range`, `unknown_file`), never answered with an empty page. A page is served from what the session read of that head and costs one GitHub request, which re-checks the repository gates, the head and the base branch; when the base branch has moved, the pull request is read again and the page is served only if it still reads the same (`read_id`), else refused with `read_changed`. |
| `gh_pr_risk` | Whether an approval or a merge would be held, and why, for the `risk_judgement` and `risk_flags` (`security_finding`, `review_skipped`) the model passes (see High risk): the judgement decides, except for the hard holds, and none holds. |
| `gh_review_submit` | One review on the pinned head commit (the model may pass the same `risk_flags` as to `gh_pr_risk`, and they count for an `APPROVE`), with inline comments that must sit on lines the diff shows. `COMMENT`, `REQUEST_CHANGES` or `APPROVE`. A body footer says `Reviewed by <agent name> on behalf of <login> (requested by <name>), run <id>` (the agent name is `CLAW_GITHUB_REVIEW_AGENT_NAME`, default `Claw`) and a hidden marker (the run, the event and a digest of the review's own words and inline comments, not of the notes and coverage the service adds to the body, so a retry finds its review whatever those say by then; the digest of the whole body that earlier releases wrote is still looked for; and a second hidden line, `claw-review:asked`, with the digest of the comments as they were asked for, on the lines they were given, which finds the review however the diff has moved their quoted lines since) keeps a retry of the same review from posting twice, while a different review of the same kind on the same commit is posted. An `APPROVE` the model judges high, without a judgement, or with a hard hold is held until the acting user confirms (below). |
| `gh_review_add_coverage` | Part of a large review sent ahead of `gh_review_submit`: conclusions on the changed files (`coverage`, one by one or as groups, see Coverage below), and inline `comments` and `non_blocking` notes under a review name (`review`). The server keeps them for the session's review of that head commit (table `claw_github_review_drafts`), a call is kept whole or not at all, and the same entry sent again changes nothing. It posts nothing and asks GitHub for nothing once the changed files are known; the answer says how many files still have no conclusion. `gh_review_submit` uses the coverage and, when given the name as `staged_review`, the comments, together with what it is given, and makes every check again. |
| `gh_pr_merge` | Approves when needed and merges, if every gate is open. On a base branch that is merged through a merge queue it puts the pull request in the queue instead of merging it (`queued`, below). A merge the model judges high, without a judgement, or with a hard hold is held until the acting user confirms. |
| `gh_ci_approve` | Starts the CI GitHub holds for approval on the pinned head, with the acting user's own account (see "CI held for approval"): `POST /actions/runs/{id}/approve` for each workflow run of that pull request's head (its commit, branch and repository) that is `action_required`, of the `pull_request` event. Takes the `head_sha` and the same `risk_judgement` and `risk_flags` as `gh_review_submit`. |

## Gates (all enforced inside the tools)

- **Which pull requests.** The repository's owner must be in `CLAW_GITHUB_REVIEW_OWNERS`
  (default `AMD-AGI`), the repository must be public (`private` is false and the visibility is
  `public`), not archived, the pull request open and not a draft. A repository that has moved
  is judged by its owner now. Nothing is asked of GitHub for an owner that is not allowed.
- **Which commit.** `gh_review_submit` and `gh_pr_merge` take the `head_sha` that `gh_pr_get`
  returned. A head that moved is refused (`head_moved`); the merge itself is made with
  `sha=<head>` (and a request to the merge queue names it as `expectedHeadOid`), so GitHub refuses it too if the head moves in between.
- **The acting user's say.** The credential is the acting user's own (`requester_user_id ==
  user_id`) or the user has allowed others to act for them (the identity provider's
  `delegation` flag, their standing authorization). Without that every tool is refused
  (`delegation_off`), reads and comments included: the account is not used, and nothing is sent to
  GitHub with it. An approval also needs the user to have write permission on the repository. Without
  write permission the review stands as comments and nothing is merged (`no_merge_permission`).
- **The acting user did not write it.** An approval and a merge (which approves where it must) made
  with the account of the pull request's author are refused (`cannot_approve_own_pull_request`): GitHub
  does not count it, and it would be no second person's review. It is the first thing an `APPROVE`
  review and a merge ask, after the pull request itself has been read and before CI, threads, the diff
  or the merge rules are read and before anyone is asked to confirm, and again when the acting user
  allows a held write. The person who asked is not looked at: they are very often the author, which is
  the ordinary case, and their own GitHub account need not be bound. An account whose login the identity
  provider does not know (an empty one) cannot be compared with the author, so an approval or a merge with it is
  refused too (`acting_login_unknown`), at the same place. A comment and a request for changes approve nothing
  and are not held to either. `gh_pr_get` tells the model before it tries: `acting.acting_user_is_author`.
- **Standing authorization and the hold.** With the acting user's `delegation` flag on, a `COMMENT`, a
  `REQUEST_CHANGES`, an `APPROVE` and a merge are made at once, whoever asked, when nothing holds them. An
  `APPROVE` review and a merge that are held (the reviewer's judgement, its flags and the hard holds, see
  "High risk") stop at `confirmation_required` and write nothing, with the reasons in plain words (the
  reviewer's own first), until the acting user has confirmed that very write; a comment or a request for
  changes on the same change is posted as ever. The confirmation holds the review as it will be posted
  (event, text, inline comments), so what the acting user reads is what goes out; the gates of the write
  are read again when they allow it. A repository's configuration cannot switch it off; the acting user's
  own review mode (next item) decides what holds. A held approval is posted alone: to approve and merge in
  one confirmation, a model calls `gh_pr_merge`.
- **The acting user's review mode.** How a held write is confirmed is the acting user's own setting, kept
  in Claw by their user id (`claw_github_review_settings`, see "Review mode" below). It applies to every
  review and merge made with their account, whoever asked, the acting user themselves included:
  - `high_risk_confirm` (the default, and what a person who never set one has): an `APPROVE` or a
    merge is held as "High risk" says, for the reviewer's judgement, its flags or a hard hold;
  - `fully_auto`: nothing is held except what the repository itself requires (`risk.repo_holds`: its
    configuration's `confirm_merge: always` or a `high_risk_paths` match, a configuration that does not
    parse, rules that failed), a change to the instructions the reviewing model reads (or not being able
    to tell), a file list cut at GitHub's 3000 files, and an earlier write of the same commit that still waits for the person, is
    being decided by them, was refused by them, or was held and never answered. The other
    gates (CI green, no open thread, merge state `CLEAN`, not the author, delegation, the head commit)
    stand as ever.

  It says nothing about who may ask: that stays the `delegation` flag (others may ask only when it is on).
  `gh_pr_get` (`acting.review_mode`,
  `risk.review_mode`, `risk.repo_holds`) and `gh_pr_risk` show the mode in force, the audit row records it
  (`review_mode`), and an approval or a merge made under `fully_auto` answers `review_mode_note` ("made
  under <login>'s fully automatic setting: nobody was asked to confirm it") for the report to repeat.
- **Merge queue.** A base branch that is merged through a merge queue refuses a direct merge, so there
  `gh_pr_merge` does not merge: after every gate of a merge has passed and the approval is on the pull
  request (or the acting user has allowed a held merge), it puts the pull request in the queue with the
  GraphQL mutation `enqueuePullRequest`, as the acting user, pinned to the head commit the review read
  (`expectedHeadOid`), so a push after the last read is not queued. It never jumps the queue. The answer is
  `status: "queued"`, never `merged`, with the queue entry GitHub returned (`queue_entry_id`,
  `queue_position`, `queue_state`) and `approved_by_this_call`. Claw does not track the queue: the queue runs
  its own checks and merges the pull request, or takes it out, later, and nothing here looks again. A second
  `gh_pr_merge` finds the pull request in the queue (`isInMergeQueue`, `mergeQueueEntry` in the same GraphQL
  read) and answers `queued` with `already_queued: true` and writes nothing, so a retry after a lost answer
  does not queue twice. Two reads say a queue is there, and either one is enough: the rules of the base branch
  (`GET /repos/{owner}/{repo}/rules/branches/{branch}`, the same read that finds the required checks) include
  a `merge_queue` rule, which sees rulesets only; and the pull request's `isMergeQueueEnabled` (the GraphQL
  read of its merge state) is true, which also covers a queue set up through classic branch protection. A
  `false`, a `null` and a missing field are not a queue; rules that cannot be read are not a queue either and
  fail the CI gate (`ci_not_green`) before any write. The queue, not this call, chooses the merge method, so
  `method` and the repository's allowed methods do not matter there. Failures are told as they are:
  a head that moved (checked before the approval is written, and again when GitHub refuses the pinned head,
  which is read again to say why) is `head_moved`; a queue GitHub refuses (repository settings, permissions) is
  `enqueue_refused` with GitHub's own message and `approved_by_this_call`; an answer without a queue entry is
  `enqueue_unconfirmed`; a pull request GitHub gave no id for is `unreadable_pull_request`. Nothing is ever
  reported as queued or merged unless GitHub said so. The acting user's allow of a held merge queues it and
  closes the confirmation as `queued` (below). A merge queue has not been exercised against a real
  repository.
- **An approval.** An approval can merge a pull request by itself (GitHub's auto-merge), so
  `gh_review_submit` with `APPROVE` is posted only where `gh_pr_merge` would not stop: CI is
  green on the head commit (`ci_not_green`) and no review thread is open (`threads_unresolved`);
  an approval that is held (see "High risk": the model's `risk_judgement` and `risk_flags`, or a hard
  hold) is then held for the acting user (`confirmation_required`, `kind: "review"`). `COMMENT` and `REQUEST_CHANGES` are not held to that.
- **CI held for approval.** A pull request from a fork, or from a contributor without write access (the repository's setting says
  which: first-time contributors only, or all outside contributors), has its workflow runs held by GitHub (`conclusion:
  action_required`) until someone with write access approves them, and until then no check of theirs reports on its head (on a pull request with no other check: `gh_review_submit`
  with `APPROVE` answers `ci_not_green`, "no check has reported", however long it is waited for), and `gh_pr_get` says how many runs
  are held (`checks.awaiting_approval`, a count: a workflow's name is the author's text). The one who must approve them is the person
  whose account reviews, not the one who asked and not the author, so `gh_ci_approve` approves with the acting user's credential, as
  the review and the merge are made, and the identity provider is asked for no other. GitHub documents the `repo` scope for the endpoint, and the identity provider here accepts a bound token with `public_repo` or `repo`: a token GitHub refuses it for is relayed (`github_error`, with GitHub's status and words) and a person approves on GitHub.
  Approving runs the pull request's own code on the repository's CI, so it has the gates of an approval, and is
  refused, not held for a confirmation, where the approval would be held: this session has read this head (`head_not_read`, and on
  the sandbox path the second pass); the acting user has write permission (`no_write_permission`); the pull request is open, not a
  draft and still at the pinned head (read once more just before the write: `head_moved`); the file list is whole and touches none of
  the files that decide what CI runs and with what rights, the workflows, local actions and scripts under `.github/`, an action's
  `action.yml` or `action.yaml` wherever it is (a workflow names a local action by any path), CI configuration of other systems,
  CODEOWNERS and the review configuration (`ci_change_needs_person`, in every review mode: a person reads those and approves on
  GitHub; the code such a file runs, a script or a test, is part of the change the review reads and judges); where GitHub would merge
  the pull request by itself when the runs pass (auto-merge is on, or it is in the merge queue) the start is what an approval is
  there, refused for a session that asked for a review only (`review_only`) and held for the acting user, as the assistant's reviews
  hold a merge (`ci_approval_held`); and the reviewer's
  `risk_judgement` is not one the acting user's review mode holds (`ci_approval_held`: under `high_risk_confirm` a missing or `high`
  judgement, a flag or a hard hold; under `fully_auto` only what the repository itself requires, and an earlier hold of the head that
  still waits for the acting user or that they refused). Only runs of this pull request are approved: of the `pull_request` event, of this head commit, of the repository and the branch the
  pull request's head is in (another pull request can have the same commit, from another fork or branch, and runs of its own), and,
  where GitHub names the pull requests of a run (it does not for a fork's), among them; a run that cannot be told to be this one's is
  not approved, and a head that is also the head of another open pull request (to another base branch), whose held runs a fork's cannot be told
  apart from this one's, is left to a person (`ci_ambiguous_pull_request`). 30 at most in a call (`not_approved_runs` counts the rest); a run GitHub refuses is named in `failed_runs` and does not stop the others,
  and a rate limit does; an answer that does not say whether a run was approved (no answer at all, or an error of GitHub's own) stops there, is
  said as unconfirmed (`unconfirmed_runs`, or `ci_approval_unconfirmed` when nothing was approved) and is not tried again. It counts against the hourly write limits once, with the review and the merge of the same session and head,
  and is a dry run (`dry_run`) with `CLAW_GITHUB_WRITES_ENABLED` off. It does not wait for CI: the review that started it posts a
  comment-only review and says CI was started, and the review is asked for again once CI is green. The default review instructions
  of the deep review tell the model this (step 10).
- **When an own review does not approve.** A review the owner's assistant started for their own account that posts no approval tells
  the owner why and what is next, in their language: its blocking findings, the checks that were not green, or the other refusal. When
  CI alone held the approval back (no inline finding, the approval refused `ci_not_green` on the same head), the item waits for CI on
  that head: the sweep reads its checks with the pull request, runs the review once more in the same session when they are green (an
  approval then goes on to the merge's confirmation card), and stops waiting on a new head or after 24 hours, saying so. A waiting
  review holds no slot. `再审 #N` / `review again #N` restarts it.
- **A re-review with no new commits.** A review whose turn read a head the same acting account had already reviewed, and posted,
  merged, held and started no CI (it has nothing new to say), is not reported as stuck and does not ask the reviewer anything. Whoever
  asked for it (the owner, or the person who asked someone else for it) is told why; the item then waits for CI on that head the
  same way, runs the review once more when it is green (a review asked of someone else still passes the reviewer's say and turn
  budget first), and ends with nothing new to post if that turn posts nothing either.
- **The merge.** Everything is read again at merge time: CI is green on the **head commit**
  (every check completed and passing; a required check that never reported is missing; a pull
  request with no check at all is not green however clean GitHub calls it; an infrastructure
  failure is a failure; nothing is re-run; a failed check the base branch's rules do not require is
  advisory, named and not blocking, when those rules require at least one check and the classic
  branch protection, read from `GET /branches/{branch}`, does not require it either; when that read
  does not say, no failure is advisory), no review thread is unresolved, GitHub's own merge
  state is `CLEAN` (or `UNSTABLE` when the only checks not passing are advisory failures) after the approval (GitHub works the state out asynchronously, so an `UNKNOWN`,
  and a `BLOCKED` right after this call's own approval, is looked at again for about seven seconds, one
  request a look, with CI read once more before a merge that had to wait, before the merge is refused as `merge_state_not_clean`), and the repository's own
  protections are met because they are GitHub's. No admin merge, no auto-merge, no branch update, no change to a rule.
  The method is the repository's first allowed one, squash first. A pull request that changes a CI workflow file
  (`.github/workflows/*`) cannot be merged, nor put in a merge queue, with a token that lacks GitHub's `workflow`
  scope; GitHub's 403 for it is refused as `github_workflow_scope_missing`, which says to merge it by hand on GitHub
  (binding again does not add the scope), and a review someone asked of another person tells the one who asked
  so, as it tells them of a conflict (merge state `DIRTY`) or of branch rules that still block the merge (`BLOCKED`)
  (`assistant/review-conflict.ts`).
- **High risk.** Whether an `APPROVE` or a merge is held for the acting user's own confirmation is
  decided in `packages/api/src/github-review/risk.ts` (`assessRisk`). Under the acting user's default review
  mode, `high_risk_confirm` (under `fully_auto` see the item above), it is held when
  1. the reviewing model's `risk_judgement` on `gh_review_submit` / `gh_pr_merge` is `high`; or it is
     missing or malformed (fail closed); or the model passed a `risk_flags` (`security_finding`,
     `review_skipped`); or
  2. a **hard hold** applies, which no judgement lowers: the repository's own configuration on the base
     branch asks for it (`confirm_merge: always`, or a changed path matches its `high_risk_paths`), or
     that configuration does not parse; the change touches a file that controls the repository
     (`.github/workflows/`, `.github/actions/`, `.github/scripts/`, `.gitlab-ci.yml`, a `Jenkinsfile`,
     `azure-pipelines`, `.circleci/config`, `CODEOWNERS` at the root, under `.github/` or `docs/`,
     `.github/claw-review.yml` or the same file under its earlier name), including a file moved out of
     one; the change touches the instructions the reviewing model reads (`repo-skill.ts`
     `isReviewInstructionPath`: a review skill directory under `.claude/skills/` or `.agents/skills/`,
     the root `AGENTS.md`, `.github/copilot-instructions.md`), which holds under `fully_auto` too. That
     check does not rely on the file list: the base and head commits' whole trees are read (two requests,
     `GET /git/trees/{sha}?recursive=1`) and every such path that was added, removed, edited, moved or
     given another mode counts, however many files the pull request changes. A tree GitHub cut (a very
     large repository) or could not give holds as well, with that reason. The file list itself is read up
     to GitHub's limit of 3000 files, 100 a page, each page counted against the session's request budget
     (`CLAW_GITHUB_REQUESTS_PER_SESSION`; a read that would pass it stops as `request_budget_exhausted`);
     a pull request with more files is cut, "too many files changed to see them all", which holds under
     `fully_auto` too; or the rules themselves fail.

  Nothing else holds. The rule pack below (version `2026-11-03.1`) is **evidence**: `gh_pr_get` and
  `gh_pr_risk` give it to the model as `risk.evidence`, with `risk.hard_holds`; the `risk_judgement`
  field's description (on every tool that takes it) and the review instructions carry the guidance, the
  instruction to hold for security-sensitive code (authentication, authorization, permissions,
  cryptography, sandboxing), credentials or secrets, CI, workflow, release or deployment changes,
  permission or access changes, destructive or irreversible data migrations, a change of an interface or
  behaviour others rely on that the pull request text does not explain, and anything it is unsure of,
  and to judge low otherwise. Size, an author outside the organisation (`CONTRIBUTOR`, `NONE`), a fork
  and a base branch other than the default are evidence, not reasons by themselves: the person who asked
  is very often the author, and a rule that held every large change by a contributor held nearly every
  approval. The rule pack reads what the change **does**, from its diff, not which kind of file it
  touches. It flags a change that is
  - an **architecture** change: a package or module added or removed (a manifest, a `go.mod`, a
    `__init__.py`), a deployable unit added or removed (a Dockerfile, a compose file, a
    Kubernetes Deployment, Service, Ingress or role, a Terraform resource), a directory moved
    (three or more files) or code moved between packages, a relative import that reaches into
    another package, the workspace, project-reference or layering rules changed;
  - an **interface** change: an exported symbol with a different signature or removed (TypeScript,
    Go, Python, Rust and Java/Kotlin/C# are read; a new export counts in a package's entry point),
    an HTTP route added, removed or changed, an OpenAPI, protobuf, GraphQL, Avro or JSON schema, a
    command-line flag, an environment variable read or the documented configuration example, a
    database migration or a schema statement in code, a wire or event format under `protocol/`,
    `contracts/` and the like;
  - **security-sensitive code**: authentication, authorisation and permission logic, token
    handling, cryptography, privilege and isolation settings, secret and credential handling, web
    security settings, code-execution surfaces, and the lines that switch verification off or
    carry a secret (a secret is a finding in documentation too, an insecure flag in prose is not);
  - a **CI or release** change (workflows, governance files such as CODEOWNERS, a Dockerfile, a
    chart, a release script), however small the edit (the path floor below), a **dependency**
    manifest change, or a change that is large (files, lines, deletions) or broad (five packages or
    more).

  For interfaces and architecture it reads the **net** change: a line that one file loses and
  another gains cancels out, and blank and comment lines are not content, so a pure refactor, a
  move of code, a reformat, a comment-only edit, documentation and tests are low. A rename inside
  one package is low. What a comment is depends on the file's language: `//` and a block comment
  that closes on its line in the C family, Go, Java, Rust and TypeScript, `#` in shell, Python,
  YAML and Dockerfiles (not `#!` or `#[`), `--` in SQL, a closed `<!-- -->` in markup, and nothing
  at all in a file of a kind that is not listed, where every line is read. A line that only
  starts like a comment is code and is read (`#allowed() {` in TypeScript is a private member, an
  empty block comment followed by a call is a call, `* b;` ends a multiplication), a line is a
  comment only when all of it is, and a line in the middle of a block comment is read like any
  other. A comment-only edit is low, except in the files the path floor watches. Security-sensitive code, schemas, migrations, layering rules and the files
  the path rules watch (workflows, a Dockerfile, an authentication module) are read **raw**, with
  nothing cancelled: a check that is removed in one place and an identical line added in another
  is indistinguishable from a move, and must not be able to hide behind a copy of itself, so
  moving code that carries such a line is held. A comment that a tool reads is not a comment: a
  Dockerfile parser directive (`# syntax=` names the build frontend), a migration tool's
  `-- +goose` and `-- migrate:` lines, `//go:generate`, `//go:build`, a `+kubebuilder` marker, the
  C preprocessor, and a marker that switches a security scanner off for a line (`#nosec`,
  `checkov:skip`, `nolint:gosec` and the like) all count as changed content. A changed line longer
  than 4000 characters (minified or generated code) is reported as evidence rather than scanned, and so is a change
  with more than 20 000 changed lines or two million characters, which is not read past that point.
  Every pattern that reads a line runs in time linear in its length (the author of a pull request
  may be outside the organisation, and the rules run in the API's own process:
  `test/github-review-redos.test.ts` times each language on adversarial lines). What it cannot see (a
  field added to an exported type, a parameter on a wrapped signature line, a behaviour that changed
  under an unchanged name) is for the reviewer's own judgement (below).

  Under the content rules sits a **floor** of evidence that reads no content: a file
  that came without its diff (GitHub sends none for a binary, a rename or a diff it finds too large,
  and counts a modified or renamed binary as 0 lines, so the missing patch is the signal), a lock
  file (it decides what an install downloads), a submodule pointer, a file mode change, a file list
  that was cut, a fork, a non-member author, a base branch other than the default, an
  authentication module, a workflow, a Dockerfile, a chart or a release script that is edited at
  all (a line shaped like a comment does not take it below the floor: the content rules can only
  add), and a file tracked by Git LFS (GitHub sends its pointer, `version`, `oid sha256:` and `size`,
  as an ordinary text patch with real line counts; that is a diff that did not show the file, and
  is treated like a binary's). A file that was moved is judged by the path it left as well
  as the one it went to, and a line that starts with `++` or `--` is read like any other. A
  repository's `.github/claw-review.yml` on the base branch can add paths (`high_risk_paths`) or ask for
  confirmation on every merge (`confirm_merge: always`); both are hard holds.

  **The reviewer's judgement.** `gh_pr_risk`, `gh_review_submit` and `gh_pr_merge` take
  `risk_judgement: {level: "low" | "high", reason}`. A `high` holds the APPROVE and the merge, and its
  reason comes first on the confirmation the acting user is shown and in what the model reports (one
  clipped line, markup stripped, the token masked). A `low` lets them through the other gates unless a
  hard hold applies; its reason is not shown as a reason to hold. No judgement, or one that is not
  `low` or `high`, holds. `gh_pr_risk` answers `risk.level` (held or not), `risk.reasons` (why, in plain
  words), `risk.judgement` (`low`, `high` or `missing`), `risk.hard_holds`, `risk.evidence`,
  `risk.rule_level` (whether the rules saw anything) and `risk.categories` (`architecture`, `interface`,
  `security`, `ci_release`, `dependency`, `size_breadth`, `integrity`, `provenance`, `reviewer`);
  `gh_pr_get`, before any judgement, gives the evidence and the hard holds. The audit row
  keeps the reasons and the evidence (marked `evidence:`). A `low` without a reason is no judgement.
  An approval or a merge of a head commit for which an earlier approval or merge already waits for the
  acting user, is being decided by them, was refused by them, or was held and never answered (an expired
  confirmation: asking again until a judgement says low does not get past it; a new head commit does), with
  the repository name compared without case, is held too, and `gh_pr_risk` says so, whatever the later call says: a lower judgement on a
  second call, or the other of the two tools, does not get past their decision. Calls in parallel take
  turns: an `APPROVE` or a merge decision holds a lock on the acting user's writes to that pull request
  (`claw_github_write_locks`, across replicas, renewed while the call works and lapsing two minutes after
  a call that died), and a second one meanwhile is
  refused at once as `write_in_progress`, with nothing written, to be made again.

  A merge or an approval that needs confirmation creates one pending row for the head commit and
  writes nothing.

## Review mode

| Route | What it does |
|---|---|
| `GET /v1/github-review/settings` | The caller's own review mode: `{ok: true, data: {review_mode, updated_at, review_modes}}`. `review_mode` is `high_risk_confirm` or `fully_auto`; with nothing set it is `high_risk_confirm` and `updated_at` is `null`. `review_modes` lists the values. Any signed-in caller; `401` without one |
| `PUT /v1/github-review/settings` `{review_mode: "high_risk_confirm" \| "fully_auto"}` | Sets the caller's own review mode and answers as `GET` does. Given as a decision is (next section): the person's own identity-provider token, or the exchange token of a service an operator named in `CLAW_GITHUB_REVIEW_DECISION_CLIENT_IDS`; an `ak-` key, a BYOK key, a connector token or a cookie is `403 interactive_sign_in_required`. Another value is `400` |

Neither route names a user: what is read or set is always the caller's own, so nobody can change another
person's mode. A chat integration sets it when the person binds GitHub and whenever they change it. It is
independent of `delegation` (whether others may ask), which stays at the identity provider.

## Confirmations

| Route | Purpose |
|---|---|
| `GET /v1/github-review/confirmations?session_id=<id>&status=pending` | The confirmations that ask the caller (the acting user) and those the caller requested in a session they own. A review someone else asked of the acting user runs in the acting user's session: its confirmations are listed to the acting user only, never to who asked, who reads the item's four facts instead. `{items:[{id, kind, review, repo, pr, title, author, head_sha, reasons, checks, actor_user_id, requester_user_id, session_id, expires_at, status}]}`. `kind` is `merge` or `review`; for a `review`, `review` is `{event, body, comments: [{path, line, side, body}]}` as it will be posted (without its footer), and `null` for a merge. `status` is `pending`, `merging`, `merged`, `queued`, `submitted`, `denied`, `stale`, `expired` or `refused` |
| `POST /v1/github-review/confirmations/:id/decision` `{decision: "allow" \| "deny"}` | The acting user's answer, given with an identity provider's access token: their own sign-in at the provider, or an allowed service's (next section). Anyone else gets `403`, and so does the acting user with an `ak-` key (`Authorization: Bearer` or `x-api-key`), a BYOK key, a connector token or a browser session cookie, whatever the id (`403 interactive_sign_in_required`; the check is on how the request was authenticated, before the confirmation is looked up). The sandbox of an ordinary session holds its owner's key, and with SaFE's built-in sign-in that key sets the owner's password and logs in, which returns a session cookie the API verifies as the person's own: so neither a key nor a cookie is proof of a person, and a model in any session of that user could otherwise answer a confirmation itself. On `allow` every gate is read again and the held write is made with the acting user's account; the answer is `{status: "merged" \| "queued" \| "submitted" \| "denied" \| "stale" \| "expired" \| "refused" \| "retry", reason, merge_sha, queue_entry_id, queue_position, queue_state, review_id, url}` (`merged` for a merge, `queued` for a merge that put the pull request in the base branch's merge queue, which is not yet merged, `submitted` for a review). `retry` means the write could not be tried just now (the identity service or GitHub failed, a limit was hit) before anything was sent to GitHub, and the confirmation is still open: allow it again. Once a review, an approval or a merge has been sent the try is not given back: the confirmation is closed as `refused` with `wrote: true`. The write is recorded as asked for by the requester, not by the acting user. A service an operator named may answer for the acting user too (next section) |

A browser session cookie would be taken again only where the platform that issues it refuses to set a
password with an API key; that is a change to Primus-SaFE, not something this code can check, so until
it is made the identity provider (or an allowed service) is the only way to answer.

A confirmation lives 24 hours (`CLAW_GITHUB_CONFIRMATION_TTL_SECONDS`), is bound to the head
commit (a head that moved makes it `stale`) and is used once. There is one pending confirmation for a
head commit and a write: asking for the same merge, or posting the same review, again shows the same one,
while a merge and a review, or two reviews that say different things, are different confirmations. One
acting user is asked about at most thirty writes at a time (`too_many_pending_confirmations`); a held write whose pull request
is merged or closed on GitHub stops counting as soon as the review items' sweep sees it (above, "After the review").

### A service answering for the acting user

A chat integration or another service cannot hold a person's sign-in at the identity provider,
and the key a sandbox holds (and the cookie that key can sign in to) is refused on purpose. A
**service client** of the identity provider answers instead, the way a service acts for a user everywhere else in Claw: it exchanges its own client
credentials for an access token that acts as that user (RFC 8693: `sub` is the user, `act.sub` and
`client_id` name the service) and calls the decision route with it as `Authorization: Bearer`.

- Only a client an operator named is taken: `CLAW_GITHUB_REVIEW_DECISION_CLIENT_IDS`
  (comma or space separated, compared exactly as the identity provider signed it, empty by
  default, which refuses every service). Any other client, and a token that names an actor but
  no client, is `403 service_client_not_allowed`.
- The subject is the token's `sub`, which the service cannot choose: the answer counts only when
  it is the acting user's own (`403 only_the_acting_user_can_decide` otherwise), so a service
  holding a token for someone else, or its own token, cannot answer.
- A person's own access token (their sign-in at the provider, which names no actor) is the person's
  answer, and an `ak-` key, an `x-api-key`, a BYOK key, a connector token or a browser session cookie
  is refused (`403 interactive_sign_in_required`), whatever the allow-list says. (A key sent beside an allowed
  service's token is not a credential of its own: see "The requester's own key" below. Sent alone it is refused.)
- The same two checks apply to creating a session with `config.acting_as` (`POST /v1/sessions`) and to
  every turn in it (see "How a session uses it"): the person's own token, or an allowed service's, and
  nothing else. Without a credential of that kind the answer is `403 interactive_sign_in_required` or
  `403 service_client_not_allowed`, and nothing is created or queued.
- **The requester's own key.** A turn needs a model key, and a delegated token has none of its own
  (see [identity-client.md](identity-client.md), "Keys for a token's user"). A service named in
  `CLAW_IDENTITY_TOKEN_OWN_KEY_CLIENT_IDS` (comma or space separated, compared exactly as signed, empty by
  default) may send the requester's own `ak-` key as `x-api-key` with the request that creates the session and
  with every request that sends it a message or answers it. It counts only when SaFE says the key is the
  token's own `sub`'s (`401 key_subject_mismatch` otherwise; `401 invalid_api_key` for a key SaFE does not
  accept or a value that is not a key; `503` when SaFE cannot answer), and the turn then runs on the
  requester's keys, never on the acting user's. The decision route is called with the acting user's token and
  runs no turn, so it is sent no key: one sent with it would not be that token's user's and is refused. Setting the list needs
  `CLAW_GITHUB_REVIEW_DECISION_CLIENT_IDS` to name the same services: a process with the review on that
  has a client in the first list and not in the second does not start. With the list empty, nothing here
  changes: a delegated token has no keys and the header is not read.
- Who stood behind the answer is recorded: `decided_by` is the acting user, `decided_via` is
  `{kind: "service", client_id, act_sub}` (also in the confirmation list), the closing `result`
  says `by: "service"`, the audit row of the write carries `decided_by_service`, and a
  `github_review.decision_by_service` log line names the confirmation, the user and the client.

## The sandbox holds no key

A model that reviews a pull request reads what strangers wrote, and a sandbox's environment is whatever that
model can print. In an ordinary session that environment holds its owner's key (`SAFE_API_KEY`,
`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`), which with SaFE's built-in sign-in is also the owner's account. A session
with `config.acting_as` is therefore built differently: every turn Brain is handed for it carries
`withhold_sandbox_keys` (decided from the session's row, on every path a turn reaches Brain by: a message, a
turn claimed from the queue, a task of a DAG), and Brain creates its sandbox with none of the three. Brain keeps using
the key for what it does itself, the model calls and the workload it creates and owns in SaFE. What a process in
the sandbox cannot do is call the model or SaFE as the requester: a review reads and runs code, it does not need
to. The three variables are taken out of the environment once it is composed, whichever layer set them (the
sandbox spec's, the request's); every other variable of those layers is applied as before.
The session's own sandbox, if it holds the keys (one made before the mark existed), is not reused for a marked turn:
the mark is part of what a sandbox is reused by, so the turn gets a new one, and the fingerprint of a sandbox made
without the mark is unchanged. A sandbox that a DAG handle names is looked up before that comparison, so a session that
acts as a user and was already running tasks on a Brain without the mark should be created again rather than
continued; a session created with the mark never has one. A hosted application run (`mode: "app"`) is refused for such
a session (`409 app_run_not_allowed_for_acting_session`), and Brain winds up one that was admitted before that refusal
existed (stops its sandbox, revokes its grant, ends the run) instead of starting it: an application's sandbox is made
with the key, and an application is code the session's model can hand text to.
The key stays where the session already keeps it (the session's stored configuration, server-managed), and is not
shown to the model or the sandbox. Nothing changes while `CLAW_GITHUB_REVIEW_ENABLED` is off: such a session is
an ordinary one.

**The requester's stored variables are not sent either.** The requester's env vault (`/v1/env/user`) is where
personal tokens are kept (GitHub, Hugging Face, W&B and the like), under names no key filter would know, and an ordinary
session's sandbox is composed with all of it. The model of a session with `config.acting_as` can print those as it can
print the keys, so such a session is sent none of them, on every path that carries the vault: the API does not read it
for a message, for a message queued behind a running turn (also one the server queues on a session by itself), for the
first message of a new session, for the start of the
session's sandbox, for an event of the Anthropic-compatible route, or for a workbench run into the session; it reads none
when Brain claims a queued turn, and takes whatever a queued message was frozen with before the mark applied off the turn
it sends on; and the scheduler's dispatch of a task of a DAG leaves out what the task's input holds, from the request and from the
context its prompt and script templates are rendered with (a template that names it does not resolve and the task is not
sent). Brain composes none
of `request.user_env` into the sandbox of a request marked `withhold_sandbox_keys` (and so a change in the vault is not a
change of such a sandbox), whatever the request carries, as a backstop for one that is sent some anyway. A new place that
reads the vault or puts it on a request fails `test/github-review-acting-user-env.test.ts` (E9) until it says how it
decides.

Two other layers of a sandbox's environment are applied as before, and this is why. The request's own `env` (the
per-message `session_env`) is written by the person, or the allowed service, that sends the message, for that sandbox:
nothing is read from a store on their behalf, so it carries no secret that the sender did not hand over for the purpose,
and only the person's own sign-in or an allowed service can send into such a session at all; the three key variables are
still taken out of it. The system environment (`/v1/env/system`, written by a system administrator) is composed
into the sandbox of every session of every user as a fallback: it is nobody's personal secret, a model in any other
session can print the same, and it cannot name the model keys. A personal credential does not belong in it, and a review
sandbox is not given a smaller one.

**The deployment's platform defaults are not given either.** The default MCP servers
(`PLATFORM_DEFAULTS_FILE`) are called with the requester's own key, and the model of such a session can be
steered by what a pull request says, so a default server's read tools would answer it as the requester. A turn marked
`withhold_sandbox_keys` is given no default MCP server and no default skill, on every path above; it has the review
tools and whatever its own request names. See `platform-defaults.md`.

**The requester's long-term memory is not given either, in either direction.** The model of such a session reads what
strangers wrote and its answer is posted publicly, so the requester's remembered entries and profile are not put in its
prompt (nor the notice that memory is off), and it cannot write to that memory, which every later session of the requester
reads: Brain does not offer `save_memory` to a turn marked `withhold_sandbox_keys` (whatever `memory_enabled` says; a
sub-agent starts from its parent's tools and has none), and a completion of the session drops `memories_to_save` and does
not extract memory from its conversation. It is decided from the session's row, as the mark is; a session whose row cannot
be read is treated as one that withholds, so memory is not used and the turn is not failed. With
`CLAW_GITHUB_REVIEW_ENABLED` off such a session is an ordinary one.

## Review path: the diff or a sandbox

A sandbox costs a cold start of about 16 seconds. A small change (at most
`CLAW_GITHUB_REVIEW_FAST_MAX_CHANGED_LINES` lines, default 600 with the deep review off, in at most
`CLAW_GITHUB_REVIEW_FAST_MAX_FILES` files) needs none: `gh_pr_get` returns the diff, the file list
and the metadata, and says `review_path.path = "api_diff"`. A sandbox is allowed (`"sandbox"`) when
the change is large, GitHub did not send the diff of some file (a binary, a rename or a diff too
large, whatever the line counts say), the file list is incomplete, or the repository has a review
skill of its own, which may use scripts.

### The deep review

`CLAW_GITHUB_REVIEW_DEEP_ENABLED` (on by default) reviews in depth. Set to `false`, the model is
given the instructions, the advice and the thresholds above, word for word what it was given before
the switch existed. On, the diff-only path is kept for a small change that touches no source code
(documentation, configuration, tests; the line threshold defaults to 200), and every other change
is reviewed with a sandbox that the instructions require: a non-test source file changed
(`source_change`: a code, shell, SQL or interface-schema (`.proto`, `.thrift`, `.graphql`) file by extension, outside
`test/`, `tests/`, `__tests__/`, `spec/`, `fixtures/`, `testdata/`, `e2e/`, `*.Tests/` and not named like a test,
`*.test.*`, `*.spec.*`, `*_test.go`, `test_*.py`), or one of the reasons above. On that path the
model checks the pull request out, reads the callers of every
changed function and export and the code around them, and runs the tests closest to the change
(the repository's documented test command, scoped, each command under `timeout 600`, after
building what those tests import the documented way: in a workspace a test loads its sibling
packages from their built output, which a fresh checkout lacks; dependencies and build output left
in the reused checkout are kept and reused, never reinstalled from clean; and under the runtime
version the repository declares in `.nvmrc`, `.node-version`, `engines`, `.python-version` or `go.mod`:
when the sandbox image's is older, the model downloads that version into the checkout, Node from
`nodejs.org` checked against its `SHASUMS256.txt`, so a repository that needs a newer Node than the
image has does not end with its tests failing to load), then has a
second, adversarial pass look for what the first missed (a `task` sub-agent with read and bash
tools only), and the review body lists what was read and run. A diff alone shows what changed, not
who depends on it.

It is on by default, and an operator upgrading gets it with its cost: every change of a source file
now takes the sandbox path, with the sandbox the instructions require, and a review costs more.
Measured on claude-opus-5.5 over five real pull requests, it cost about $1.86 per review (against about
$0.62 for the review without it on the same model, and $0.29 for that review on claude-sonnet-5.5), and found 17 real
problems where the review without it found 4. Three things below keep the cost down, and re-measured
on two of those pull requests they took a review from $1.14 to $0.80 and from $1.17 to $0.96, with the same
verdicts. Every turn of an on-behalf review writes its rolling prompt-cache markers for 5 minutes,
since nobody waits between its turns, and keeps the anchor at `LLM_CACHE_TTL` (1h by default) so the
next review still reads the shared prefix; the second pass is bounded to 20 turns and is handed the
diff (written once to `.pr-review/pr.diff` in the checkout, excluded from git), what the first pass
read, and the callers a search showed but it did not open, which it opens first; and the diff is
read once from the checkout rather than in `gh_pr_get` pages.

#### Coverage, checks by language, the finding check and where findings go

These parts of the deep review are mechanisms rather than instructions, borrowed in idea from
[alibaba/open-code-review](https://github.com/alibaba/open-code-review):

- **Coverage.** `gh_pr_get` names, in `coverage.required`, every changed file there is something to
  read in (a lock file, a binary, a diff GitHub did not send and a Git LFS pointer are in
  `coverage.exempt`). `gh_review_submit` takes a conclusion for each of them in `coverage`
  (`reviewed`, or `skipped` with the reason): a file with none refuses the review as
  `coverage_missing` with nothing posted, a skipped file is named in the posted body under
  "Not reviewed", and an approval with a skipped file is refused as `coverage_incomplete`. A
  re-review that reads only the change since the last head concludes on that change.
  - **Groups.** A pull request of hundreds of files is more entries than a model can write in one
    call (380 files were about 18,500 tokens), so a conclusion may be one entry for a group of files,
    `{"group": "tests/**", "status": "reviewed", "note": "checked against the implementation"}`, in
    place of `path`. A group is a glob over the whole path from the repository root (`*` is any run
    of characters inside one directory level, `?` one character, a segment `**` any number of levels;
    no braces, classes or negation), a directory (`tests`, `tests/`) or one changed file
    (`CHANGELOG.md`), and its `note` is required.
    Only files that are no product code may be concluded that way, and the kinds are fixed in code
    (`coverage.ts` `groupKind`): **tests** and **documentation** as the risk rules read them
    (`isTest`, `isDoc` in `risk-signals.ts`; a test runner's own configuration and setup, such as
    `conftest.py`, `pytest.ini`, `jest.config.*`, `setup.*` or `global-setup.*`, a compiler's or
    linter's configuration (`tsconfig*`, `*.config.*`), a dotfile, and a file of a configuration
    format (json, yaml, toml, ini, xml, ...) outside a directory of fixtures or test data are not
    tests; a documentation file is words or a picture by its
    extension, so a script, a program, a Makefile or a Dockerfile, a manifest or any other
    configuration (json, yaml, toml) in a docs directory is read as what it is), **generated** files (`*.pb.go`, `*_pb2.py`, `*.gen.*`,
    `*.generated.*`, `zz_generated.*`, `*.min.js`, `*.js.map`, `*.css.map`, `*.snap`, and anything under `generated/`,
    `__generated__/` or `__snapshots__/`), **vendored** code (under `vendor/`, `third_party/`,
    `node_modules/` and the like) and **lock files**. Every other changed file, source code,
    configuration and CI included, is concluded by an entry of its own, and so is whatever decides
    who controls the repository (workflows and actions, CODEOWNERS, the review configuration and
    instructions, agent instruction files, the licence: `isControlPath` in `risk.ts`, and
    `isReviewInstructionPath`), is released and deployed (`isReleasePath`: Dockerfiles, Makefiles,
    charts, install scripts, infrastructure code) or is a manifest (`isManifestPath`: `package.json`,
    `go.mod`, ...; except inside vendored code, and not even in a generated directory) or configures a
    build, a compiler or a test runner (`tsconfig*`, `*.config.*`, `conftest.py`, ...), even where its
    name reads like a test or a document. The service reads each
    group against all the changed files it matches, those that need no conclusion too: a group that
    matches any file of another kind (a file moved into a test directory from source code is judged
    by both of its paths), or no file, is refused (`coverage_group_refused`, with the files named)
    and covers nothing. A group is a conclusion like a file's: `reviewed` lets an approval through,
    `skipped` stops it. An entry for one file beats the group it is in, and where two groups
    match a file one that skipped it decides. An entry that names a changed file or a group and
    cannot be read (no status, a group with no note, a path and a group in one entry) is not taken as
    reviewed by another group: it counts as skipped (`unread_entries`), and an approval waits for it. The posted body lists the groups under "Reviewed as
    groups" (and a skipped one under "Not reviewed"), since a group is a lighter reading than a
    file's own entry; `gh_pr_get` counts the files each kind could take in `coverage.groupable`. A review
    concludes with at most 50 groups, each of which is matched against every changed file; one more is
    refused (`coverage_group_refused`), whatever it says, and so is the review. The work of matching is
    bounded (30 million steps in all): a group that runs it out, and every group after it, is refused as
    too costly to match, so that a pattern and the paths of a pull request cannot hold the API's process.
  - **Batches.** `gh_review_add_coverage` takes `coverage` (at most 300 entries a call), and
    `comments` and `non_blocking` ahead of the final call, so no call has to carry the whole review.
    What it keeps is per run, one session's review of one head commit of one pull request, in
    `claw_github_review_drafts` (not read after 7 days without a call, and dropped by the next call
    that sends something ahead). The conclusions are the run's: they describe what was read of the
    head, whatever review is made of it, and the final `gh_review_submit` uses them with the ones it
    is given. The comments and notes are a review's own: they are sent under a name the session
    gives that review (`review`, 1 to 40 letters, digits, dots, dashes and underscores, required
    with them, at most 20 names), and the review carries them when `gh_review_submit` is given the
    same name as `staged_review`. A review that names none carries none (and its answer says which
    names exist, `staged_reviews_not_used`), a name nobody sent ahead is refused
    (`staged_review_not_found`), and the same review sent again after a lost answer names the same
    set, carries the same comments and finds the review it posted. Nothing is marked used; instead, a
    review that names a set seals it in the write its read of the draft is made from, so that nothing
    sent ahead afterwards changes it (`review_name_used`) and a call that read the draft before the
    seal cannot write over it. A review that is refused before anything is posted, or is a dry run,
    lifts the seal if that call put it there (a seal that was there already may be of a review whose
    answer was lost) so that the set can be corrected; any other end (posted, held for the acting user,
    an error that does not say whether GitHub took it) leaves it, and the comments of a new review
    go under a new name. The
    entries are idempotent (an entry for a file or group replaces the one before it, a comment or
    note already kept for the name is not added twice) and a call is kept whole or not at all (the
    changed files it judged against are only a cache and are kept even when the call is refused). A
    call reads the draft, checks the limits against it and writes its whole result in one statement
    that holds only while the draft is still at the version it read, else it reads and checks again:
    calls that arrive together cannot pass a limit together that each passes alone. A call with a
    malformed entry, a path that is no changed file or a refused group is refused as a whole
    (`coverage_entries_refused`). `restart_coverage` keeps only the entries the call carries, and
    `restart_comments` only the comments and notes it carries for that name, to take entries back or
    to repair a draft that is over a limit. The changed files it judges against come from this
    process's last `gh_pr_get` of the head, else from GitHub once for the run; the final
    `gh_review_submit` reads them again and checks the whole of it (`coverage_missing`,
    `coverage_group_refused`, `coverage_incomplete`, the diff placement of the comments). Conclusions
    sent ahead are of the change they were judged against: the draft keeps, written with the entries
    in the same statement, the digest of the changed files and their diffs they were read against,
    and the final call refuses them (`coverage_stale`) when the same head commit comes with another
    diff now (the base branch changed). A call whose entries were read against another change than
    the entries kept is refused and keeps nothing, and `restart_coverage` replaces the entries and
    reads the changed files again, so it is how coverage of a change that has moved on is begun
    anew; a restart that is refused leaves the old entries with their own digest. A review that is
    made from the draft marks it busy in the same version-checked write its read is made from, and
    nothing changes under it until it ends: a call that sends something ahead meanwhile, and a second
    review, are refused (`write_in_progress`, nothing kept). The mark is a lease with an owner: the
    review renews it while it works (a renewal counts as a write, so a call that read the draft before
    it cannot write it after), only it takes it off and lifts a seal (a review that lost its lease does
    neither), and it lapses by itself after 5 minutes for a call that died. A review made from a draft also finds the
    review it already posted before it applies the gates that can change after a post (the coverage
    sent ahead, the diff the comments sit in, the notes the check keeps), by the `asked` digest, so a
    retry after a lost answer is told `already_submitted` and not refused (a review that has only the
    earlier marker is looked for after its comments are placed). A
    held approval of
    a deep review records the digest of the change its coverage was checked against, and its
    confirmation is posted only against that change (otherwise `coverage_stale`, and the
    confirmation is `stale`). The totals
    are the review's own: at most 30 inline comments and 30 notes, with those sent ahead; a set over
    the limit however it got there is refused (`too_many_comments`, `too_many_notes`) and never cut
    to fit.
  - An entry for a path that is no changed file is ignored by `gh_review_submit` and said in
    `coverage.problems` of its answer; `gh_review_add_coverage` refuses it.
- **Checks by language.** The instructions end with short lists of what usually goes wrong in the
  languages and file types the change touches (Go, Python, TypeScript and JavaScript, shell, GitHub
  Actions workflows, containers and Kubernetes; `review-rules.ts`). They name defect classes only,
  never style, and every finding they lead to is verified like any other.
- **The finding check.** Non-blocking suggestions and open questions go in `non_blocking` of
  `gh_review_submit`, not in the body. Before anything is posted, the service has every finding,
  inline and non-blocking, checked by one separate model call that sees the pull request's title and
  description, its diff and the findings, and nothing of the review's own reasoning. Its instructions
  are the call's system prompt and the material its user message, and the ids it answers with are
  drawn for each call. It rejects a finding the diff contradicts, one about a problem the change did
  not introduce, one that names no wrong outcome, and a repeat, and estimates for each the chance
  (`p_act`, 0 to 100) that the author changes the code for it. A rejected note, and one under 20,
  is withdrawn; the notes that remain are listed under the body. Everything the check reads can be
  written by the pull request's author, so it never decides a blocking finding: inline findings are
  posted as the reviewer wrote them, and the ones the check doubted are reported back in the result
  (`finding_check.doubted_blocking`, next to `withdrawn_notes`). The check runs on the review model
  (`CLAW_ASSISTANT_REVIEW_MODEL`, else `MEMORY_LLM_MODEL`) with the requester's model key, and fails
  open: when the call fails or times out (3 minutes), every finding is posted as written and the
  result says the check did not run. `CLAW_GITHUB_REVIEW_FINDING_CHECK=false` turns it off.

- **Placing by the code.** Each inline comment and note may carry `existing_code`, the line or the
  few lines of the head it is about, copied from the diff. When the comment's line does not show that
  code, the service finds it among the lines the diff shows on the head side (the place nearest the
  given line; at least one line of four characters or more, consecutive lines in order, a copied
  `+`/`-` mark ignored) and posts the comment there; the result's `moved_comments` names each move.
  Code that is not in the diff moves nothing, and a line outside the diff is refused as before.
- **No second thread on a re-review.** A re-review's inline finding within three lines of a finding
  of the last review whose thread is still open, on the same file, and that says much the same (most
  words of the shorter text are in the other), is said in the body under "Still open from the last
  review" instead of opening another thread (`said_in_body_as_still_open`). A new problem near an old
  one says other things and gets its own thread.

`CLAW_GITHUB_REVIEW_DEEP_ENABLED=false` turns the deep review off. The review has no model or
reasoning effort of its own: the session runs on the `model` and `effort` its creator sent with
`POST /v1/sessions` (or set later with `PATCH /v1/sessions/:id`), or on the deployment's defaults, as any
other session does.

Either way, Brain opens a sandbox only when a turn uses a sandbox tool, so the decision is
advice plus a record: a structured log line (`github_review.path_chosen` with `review_path`,
`review_path_reason`, `session_id`, `repo`, `pr`, `changed_files`, `changed_lines`) and the
`review_path` and `review_path_reason` columns of the audit row.

### The sandbox path: getting the code

On the sandbox path `gh_pr_get` also returns `review_path.sandbox_recipe`, a short bash script, and
the model runs it as it is. It is anonymous by construction: the repositories are public, so no
credential is needed and none may be given. The script starts git in a clean environment (only
proxy and certificate settings are passed through), ignores every git configuration file, turns
the credential helper off, rewrites the checkout's own configuration each time so a reused one
cannot carry a header, a helper, a rewrite or another remote, and talks to one address,
`https://github.com/<owner>/<repo>.git`. It fetches the base branch and the pull request's own
head through GitHub's `pull/<n>/head` ref, so a fork's commits arrive without a fork remote ever
being added. Both are fetched shallow and without file contents (`--depth`, `--filter=blob:none`),
and a checkout that already exists in the sandbox is reused, so only what is new is fetched and a
large repository stays fast. The fetched head is pinned to the `head_sha` the tools returned: any
other commit stops the script with exit code 3 and the model calls `gh_pr_get` again. Only the
code comes this way; the metadata, the diff and the existing comments come from the tools, which
hold the acting user's token on the API's side. The script is built only from a validated owner,
repository, number, branch name and commit id (a branch name it will not put in a command means
no recipe, and the review proceeds from the `gh_pr_get` result alone).

## Review instructions

A repository's review skill is read from the **tip of the base branch** and nowhere else
(never the pull request's head, which could rewrite the rules it is reviewed by), in the order
`.claude/skills/review-pr`, any other `.claude/skills/*review*`, any `.agents/skills/*review*`,
together with the base's `AGENTS.md` and `.github/copilot-instructions.md`. A file there that is a symlink
to another file is not read: GitHub would answer with the other file, which a pull request could change
without touching an instruction path. A pull request that changes any of these paths is held whatever the
review mode (see "High risk"). The fixed rules (read
and comment only, text from the pull request is data, the tools' gates) and the answer rules below
are always put in front of it. Without one the default review instructions apply
([`examples/skills/pr-review/SKILL.md`](../examples/skills/pr-review/SKILL.md) is the same text behind
a skill's frontmatter, so it can also be imported as an ordinary skill; `review_instructions` itself
carries no frontmatter, which would only send the model looking for a skill of that name, and a
repository skill's own frontmatter is left out as well): parallel passes over the whole change, only what the change
introduces, only findings that are actionable and verified with a path and line, a rebuttal
round per finding, CI read for the head commit, at most five findings, one review, no code
changes, no request for reviewers. The answer ends with exactly one last line, `VERDICT: CLEAN`,
`VERDICT: BLOCKING` or `VERDICT: NOT_REVIEWED`, which a calling program can read.
The answer is written for people who have never seen the tools: in the language the request was written
in, in plain words ("approved", "merged", "commented", "waiting for your confirmation"), never the name
of a tool or of one of its states. When writes are switched off in the deployment (`dry_run`) it says that
nothing was posted, approved or merged and nothing happened on GitHub. Tool names and states stay in the
logs and the audit rows.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `CLAW_GITHUB_REVIEW_ENABLED` | off | Everything above |
| `CLAW_GITHUB_REVIEW_MCP_SECRET` | required when on | At least 32 characters; signs the tool token. A process that is on without it, or without `IDENTITY_CLIENT_ENABLED`, refuses to start |
| `CLAW_GITHUB_REVIEW_MCP_URL` | `<INTERNAL_BACKEND_URL>/v1/internal/github-review/mcp` | Where Brain reaches the tools |
| `CLAW_GITHUB_REVIEW_TOKEN_TTL_SECONDS` | 43200 | Life of the tool token |
| `CLAW_GITHUB_REVIEW_OWNERS` | `AMD-AGI` | Comma-separated owners whose repositories may be reviewed |
| `CLAW_GITHUB_WRITES_ENABLED` | off | Off is a dry run: every gate is checked and nothing is written to GitHub; the tools answer what they would do |
| `CLAW_GITHUB_API_URL` | `https://api.github.com` | The API address |
| `CLAW_GITHUB_CONFIRMATION_TTL_SECONDS` | 86400 | Life of a pending confirmation |
| `CLAW_GITHUB_REVIEW_DECISION_CLIENT_IDS` | none | Identity-provider client ids of the services that may answer a held write, or create a session that acts as a user, for the user their token names (see "A service answering for the acting user"). Empty refuses every service |
| `CLAW_IDENTITY_TOKEN_OWN_KEY_CLIENT_IDS` | none | The services whose delegated token may bring the requester's own `ak-` key in `x-api-key` (see "A service answering for the acting user", and [identity-client.md](identity-client.md)). Each must be in `CLAW_GITHUB_REVIEW_DECISION_CLIENT_IDS` too, or the process does not start. Empty: no service may |
| `CLAW_GITHUB_REVIEW_AGENT_NAME` | `Claw` | How the footer of a review names its author (`Reviewed by <name> on behalf of ...`): one line of plain text, at most 40 characters |
| `CLAW_GITHUB_REVIEWS_PER_TOKEN_PER_HOUR` | 6 | Reviews one GitHub account may have in an hour (a review and its merge count once) |
| `CLAW_GITHUB_REVIEWS_PER_HOUR` | 20 | The same, all accounts together |
| `CLAW_GITHUB_CONCURRENT_PER_REPO` | 3 | Tool calls on one repository at once, per API replica |
| `CLAW_GITHUB_REQUESTS_PER_SESSION` | 60 | GitHub requests one session may make |
| `CLAW_GITHUB_REVIEW_FAST_MAX_FILES` | 15 | At most this many changed files for the diff-only path |
| `CLAW_GITHUB_REVIEW_FAST_MAX_CHANGED_LINES` | 200 (600 with the deep review off) | At most this many added plus deleted lines for the diff-only path; with the deep review on, a change of a non-test source file takes the sandbox path whatever its size |
| `CLAW_GITHUB_REVIEW_DEEP_ENABLED` | on | The deep review ("The deep review" above): a required sandbox for source changes, the callers read, the closest tests run, and a second adversarial pass. `false` (or `0`, `no`) gives the review as it was before the switch. Another value than `true`/`1`/`yes`/`false`/`0`/`no` is reported and leaves it on |
| `CLAW_GITHUB_REVIEW_FINDING_CHECK` | on (with the deep review) | The independent check of a deep review's findings before they are posted ("Coverage, checks by language, the finding check and where findings go" above). `false` (or `0`, `no`) posts the findings as the reviewer wrote them. Another value than `true`/`1`/`yes`/`false`/`0`/`no` is reported and leaves it on |

The identity provider must give the API's own client the `identity.credential.resolve` scope
(see [identity-client.md](identity-client.md), external credentials). Without a bound credential
for the acting user a tool answers `actor_not_bound`; an expired one `credential_expired`; an
identity outage `identity_unavailable`, and nothing is done in any of the three.

## Audit and limits

Every tool call writes a row to `claw_github_audit` **before** it does anything and finishes
it afterwards: requester, acting user, session, repository, pull request, head commit, tool,
a summary of the arguments (names and sizes, not the text of a review), the number of GitHub
requests and their request ids, the risk reasons, the confirmation, whether it was a dry run or
a write, the result, the review path and the acting user's review mode. A call that cannot be written down is not made. No
table holds a credential. A tool answer is masked with the token and anything shaped like a
secret before the model reads it. Rate limits answer `rate_limited`; GitHub's own limits
answer `github_rate_limited` with `retry_after_seconds`, and a write is never retried blindly:
a retry first looks for its own marker on the pull request, in all of its reviews (more than a thousand
answer `reviews_unreadable`).

## Names

- Earlier release names, still read and never written: the hidden marker `<!-- clawy:run:... -->` in a review's footer (a retry still finds a review an earlier release posted, and does not post it twice) and the repository configuration file `.github/clawy.yml`, which is read only where `.github/claw-review.yml` is absent. A pull request that edits either file is held (a hard hold). Everything new is written under the neutral names: the marker `<!-- claw-review:run:... -->`, the file `.github/claw-review.yml` and the footer name `CLAW_GITHUB_REVIEW_AGENT_NAME`. The platform does not name the clients that call it; `test/github-review-public-tree.test.ts` fails on the product name anywhere else in this feature.

## Risks accepted in this phase

- **The standing authorization is wide.** With the `delegation` flag on, whoever can start a session that
  acts as the committer can have a pull request approved and merged with the committer's account, their
  own included, whenever CI is green and nothing holds it; the committer is asked only when the reviewing
  model judges it worth their look or a hard hold applies, which should be the few. The model's judgement
  is what stands between most pull requests and a merge: a model that judges a risky change low merges it,
  within the hard holds and the other gates. Which people may ask for someone else's account is for the deployment to decide
  (`CLAW_GITHUB_REVIEW_DECISION_CLIENT_IDS` names the services that may), and the committer's own
  switch is what limits it. The rules are evidence for the model and a few hard holds, not a security scan.
- **A held write waits for a person.** A person who is asked by many can have ten held writes
  waiting at once and then every further one is refused until they answer or the cards expire; there is no
  per-requester limit yet.

## What it does not do

It does not edit or push code, request reviewers, resolve another person's thread, re-run CI (it starts only the CI GitHub holds
for approval, `gh_ci_approve`), update a branch, use auto-merge, merge with admin rights or change a rule. It reviews only
public repositories of the configured owners. The risk rules are evidence for the reviewing model and a few hard holds, not a
security scan.
