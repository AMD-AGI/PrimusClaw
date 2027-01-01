<!--
Copyright Advanced Micro Devices, Inc.
SPDX-License-Identifier: MIT
-->

# Changelog

The four packages (`@primusclaw/personal-agent`, `@primusclaw/personal-agent-runtime`,
`@primusclaw/personal-agent-teams`, `@primusclaw/personal-agent-teams-ingress`), the Teams ingress's Function package
(`personal-agent-teams-ingress-X.Y.Z.zip`) and the `personal-agent-teams` image are released together at one version.
The first three are published to npm; the ingress is deployed from the Function package on the GitHub Release, and its
npm package is not published (its tarball is attached to the release). Each
release is the tag `personal-agent-vX.Y.Z`, and its section here is the GitHub Release's notes (README.md,
"Releasing"): a version without a section is not released. Which number a release moves, and what its notes must say
(each incompatible change called out, a plugin port change in core's `src/plugins/` included, and the oldest Claw a
feature needs), follow the repository's versioning rules in the root [CHANGELOG.md](../CHANGELOG.md#versioning).

## 0.16.8

A patch release over [0.16.7](https://github.com/AMD-AGI/PrimusClaw/releases/tag/personal-agent-v0.16.7). Long code stays code over several chat messages, and a scheduled task is said in words. No plugin port (core's `src/plugins/`) changed and the store is unchanged.

**Connector:** nothing newer is needed.
**Claw:** nothing newer is needed. The assistant's card that creates or cancels a scheduled task is written by Claw: it says the time in words with Claw 0.7.21.

**Incompatible:** two texts of `@primusclaw/personal-agent` take `when`, the schedule in words, in place of the cron expression and the zone: `scheduled` of `assistantActionText` and `isOn` of `briefText`.

### Changed

- The line after a scheduled task is created and the daily brief's status say when it runs in words ("每天 09:00（北京时间）", "Monday to
  Friday at 08:30 (Europe/Berlin)") in place of the cron expression. A schedule that a few words do not say exactly keeps its expression.

### Fixed

- A code block in an answer that takes more than one chat message is code in each of them. The messages are cut at 3,000 characters, and
  a cut inside a block left the rest of the code as plain text, without its indentation. The block is now closed at the end of one
  message and opened again, with the same first line, in the next. This goes for the assistant, for a session's own answer and for an
  agent on a connected machine. A block whose first line is over 500 characters is cut as before.
- An assistant's reply with a code block is said in a message of its own, not in the card that comes with it: a card shows code as plain
  lines.

## 0.16.7

A patch release over [0.16.6](https://github.com/AMD-AGI/PrimusClaw/releases/tag/personal-agent-v0.16.6). It reads the end of a turn that an agent takes by itself in a terminal. No plugin port (core's `src/plugins/`) changed and the store is unchanged.

**Connector:** the late answer is told with connector 0.3.22; upgrade the personal agent first. An older connector works as before.
**Claw:** nothing newer is needed.

**Incompatible:** none.

### Fixed

- In a chat attached to a session in a terminal, the end of a turn that the agent takes by itself, when work in the background is
  over, is no longer taken for the end of a message sent meanwhile: what that turn said comes first, then the reply to the message.

## 0.16.6

A patch release over [0.16.5](https://github.com/AMD-AGI/PrimusClaw/releases/tag/personal-agent-v0.16.5). It corrects the chat with an attached agent session: card buttons, message receipts, the small progress text, the session lists and `/stop`. No plugin port (core's `src/plugins/`) changed and the store is unchanged.

**Connector:** of the twelve conversations an agent of a machine reports, connector 0.3.21 sends the open terminals first. With an
older one, a terminal that is not among the twelve written last is still missing from the list, and a `claude -p` run is listed as
a terminal while it runs. **Claw:** nothing newer is needed.

**Incompatible:** `RemoteChat` of `@primusclaw/personal-agent` has no `stop` and no `currentTurn` any more, and the `RemoteTurn`
type is gone: nothing sends `/stop` to an attached session. `remoteDomain` has no `shownSessions`, `SESSIONS_PER_AGENT`,
`CONVERSATIONS_PER_AGENT`, `IDLE_SHOWN` and `RESUMABLE_SHOWN` any more (`listSessions` says what the lists show). `ViewMap` gains
the card `remoteEarlier`, which a channel of your own has to render.

### Fixed

- `/stop` stops the assistant only. In a chat attached to an agent's session (1:1, or a group bound to one), it interrupted the
  session's running turn and dropped what waited behind it. Now the session gets nothing, stays attached and goes on, and the
  answer says so, however it is written (`/stop`, `／stop`, `/stop.`, `/stop 。`, "stop", 停止), in the text box of
  the session's card too. To interrupt the session, press "Stop the session's turn" on its card or, new, on its row in `/agents`
  and `/agent sessions`. A turn that was started at the terminal is not interrupted from the chat: its row has no such button, and
  a press on an older card says so instead of "Stopping the agent."
- A command written with a full-width slash or a mark after it (`／new`, `/help?`) is that command, in a group too: it was sent to
  the attached session as a message. A message that only starts with a command (`/stop the build`) goes to the assistant; one that
  starts with a comment of pasted code (`// new approach: use a map`) goes to the session as it is.
- A card button that arrives twice (a double tap, or a client that sends it twice) is handled once: one new card or message, no
  copy of the old list left in the chat, one session. The same button pressed again more than 1.5 seconds after the first was
  handled counts as a new press.
- Connecting to a session the chat is already connected to keeps it, and one line says so (while it works on a message of the
  chat: that it is still working), instead of opening a second one. In a 1:1 chat that is the agent's window, connecting to a
  conversation that is open in a terminal is one message instead of three.
- A message sent to a session in a terminal while the agent works there is answered at once, with one text that says where it is:
  in the terminal, not in it yet and why, or not sent and why. The text changes in place when that changes. It was called queued
  although the terminal had it, and after leaving the session and coming back it was met with silence. With connector 0.3.21 the text
  of a message that had to wait says so once the terminal has it; with an older one it goes when the message is answered.
- With sessions on two machines, a message is not said to be dropped any more because the message with the same number on the
  other machine was.
- Leaving a session, or a closed connection to it, no longer says that messages the terminal already has were interrupted, taken
  back or failed.
- The small text under a running answer says the step running now, or the one just done, in the chat's language (for a command,
  the agent's own description of it). A second after each step it fell back to a count of tool names, and it could name a step of
  an earlier message.
- `/agents` and `/agent sessions` list what can be used now, each once and by its name: the conversations a terminal has open and
  the sessions used in the last day. Conversations that have ended, runs of a single prompt (`claude -p`) and older sessions are
  behind the new button "Earlier sessions". Of either kind a card lists the 15 newest (terminals that wait for you before the
  others) and says how many more there are; with many sessions that wait for an approval it lists 15 of them and fewer terminals. A machine that is offline is one line that says since when, in the person's time
  zone.
- Disconnect works while the terminal is busy: the turn goes on there, and the list comes back and says so. It asked to stop the
  turn first. "Back to ..." after leaving names the session and returns to that terminal, not to another one of the same agent.
- Asking for another session while the attached one works says to leave that one first, which does not stop it, instead of to
  stop it.
- A message sent right after "Connect", before the machine has said that the session is open, no longer keeps the chat from being
  told that it is connected, nor makes it take the terminal for a session of its own from then on.
- Leaving a session while a message still waits for the terminal takes the message back and removes the text that said it would go
  in. When closing the session then fails, the answer says that the message was taken back.
- After leaving a session and coming back, the answers to the message from before and to the next one are a paragraph each. They ran
  together, or the first was missing from the final message when the agent used a tool for the second.
- An answer that is cut off while more of it is on its way to the chat ends with the line that says so. It could stay half written,
  as if the agent was still writing.

## 0.16.5

A patch release over [0.16.4](https://github.com/AMD-AGI/PrimusClaw/releases/tag/personal-agent-v0.16.4). It carries one change, to the rating of the assistant's answers in a chat on a phone. No plugin port (core's `src/plugins/`) changed, the store is unchanged, and no newer Claw or connector is needed.

**Incompatible:** none. The exports only grow.

### Fixed

- `@primusclaw/personal-agent`: an answer of the assistant to a message sent from a phone or a tablet (iOS, iPadOS, Android) carries the
  worker's own rating card instead of Teams' thumbs, which there never reach the worker and show the person an error. One card follows
  each answer; none follows Claw's "on it" line or a message that carries a card asking the person for something. While the person's
  latest message came from such a client, a notice nobody asked for carries neither. A desktop or web client is answered as before, and
  `TEAMS_OWN_THUMBS_MOBILE=0` turns this off, as it does for the other answers. After a worker restart, an answer to a message sent
  before it has Teams' thumbs.

## 0.16.4

A patch release over [0.16.3](https://github.com/AMD-AGI/PrimusClaw/releases/tag/personal-agent-v0.16.3). It carries one change, to a line said in a chat attached to a conversation in a terminal. No plugin port (core's `src/plugins/`) changed, the store is unchanged, and no newer Claw or connector is needed.

**Incompatible:** none.

### Fixed

- `@primusclaw/personal-agent`: a message sent from the chat while the terminal is busy with a turn of its own is said to be in the
  terminal once Claude Code's queue there has it, and that the agent takes it in at its next step or once the current turn ends.
  Until now the line said that it was queued and would go in when the current turn ended, although it was already there. The line
  for a message the queue takes only later says the same.

## 0.16.3

A patch release over [0.16.2](https://github.com/AMD-AGI/PrimusClaw/releases/tag/personal-agent-v0.16.2). It carries two changes: a chat attached to a conversation in a terminal follows messages that are typed there at once, without waiting for the running turn (#1125), and a notification for a person who has blocked the bot is dropped after one try (#1120). No plugin port (core's `src/plugins/`) changed and the store is unchanged.

**Connector:** `connector-v0.3.20` or newer for the first change; with an older one, messages wait for the running turn as before. Upgrade the personal agent before the connector: with connector 0.3.20 and an older personal agent, the chat says that `/stop` withdrew messages which still run.

**Claw:** any release takes the new answer about a blocked bot and stops retrying. Reading `blocked` as a service notice's reason needs the first release after `claw-v0.7.12`; an older one records `no_chat`, and leaves a held notice `held`.

**Incompatible:** none. The exports only grow: core gains `isRecipientBlocked`, and `ServiceNoticeReleaseState` gains `"blocked"`, so code of your own that switches over it exhaustively needs a case for it.

### Fixed

- `@primusclaw/personal-agent`: in a chat attached to a conversation that is typed into a terminal (connector 0.3.20; an older
  one sends none of the marks this reads):
  - a message that went into the turn of an earlier one (`turn_end` with `folded: true`) has no "no text output" of its own, and
    the turn that took it in (`whole_reply: true`) is told with all of its text, so an answer written before a later tool call
    is not lost; text too long for the chat is cut at its start, and says so;
  - a message sent while the agent works is no longer answered with an offer to send `/stop`, and `/stop` no longer says that
    queued messages were withdrawn: it goes on reading those the terminal runs, and says so when nothing was interrupted
    because the person at the terminal is using it;
  - a connector restart is told once, as "the terminal may still be running it", not as a turn cut short. (#1125)
- `@primusclaw/personal-agent-runtime`, `@primusclaw/personal-agent-teams`: a notification from Claw for a person who has
  blocked the bot (Teams answers `ConversationBlockedByUser`) is answered `410` with `{"status": "blocked"}` instead of
  `503`, so Claw drops it rather than sending it again for up to 24 hours. A copy of the same event is answered the same
  without another send; a new event is tried as usual. This is for `OUTBOUND_MODE=direct`, where the send's own answer is
  Teams': through the outbound queue a notification counts as sent once it is queued, as before. (#1120)
- `@primusclaw/personal-agent`: with `OUTBOUND_MODE=direct`, notices held for a person who then blocked the bot are tried once
  when they are due and not held again; Claw is told `blocked` for each service notice among them. (#1120)

## 0.16.2

A patch release over [0.16.1](https://github.com/AMD-AGI/PrimusClaw/releases/tag/personal-agent-v0.16.1). It carries one change: the card of a permission request or question that a Claude Code subagent raised in a terminal names the subagent, and says so when the terminal asks only after the card (#1104). No plugin port (core's `src/plugins/`) changed and the store is unchanged.

**Connector:** `connector-v0.3.15` or newer for the change. **Claw:** `claw-v0.7.12` or newer for the change. With an older one of either, the card reads as before, and nothing else in this release needs them.

**Incompatible:** none. The exports only grow: `TerminalAsks`, what `remoteView.terminalAsksOf` returns, gains `"after_answer"`, so code of your own that switches over it exhaustively needs a case for the new value.

### Fixed

- `@primusclaw/personal-agent`: the card of a terminal's request that a Claude Code subagent raised says so and names the subagent's type ("subagent X of Claude Code in a terminal on ..."). It needs `claw-v0.7.12` and `connector-v0.3.15`, the first releases that carry `asked_by`; with an older one the card reads as before. (#1104)
- `@primusclaw/personal-agent`: a subagent's request that the connector could not put to both (`terminal_asks: "after_answer"`) says that the terminal does not ask while the card waits, instead of that the first answer counts. It needs the same releases. (#1104)

## 0.16.1

A patch release over [0.16.0](https://github.com/AMD-AGI/PrimusClaw/releases/tag/personal-agent-v0.16.0). The `personal-agent-teams` image is now built on `node:26-bookworm-slim` at Node.js 26.15.1 (it was 26.13.1), which fixes CVE-2026-143945, a memory corruption in `JSON.parse` of a malformed, deeply nested document in Node.js 26 up to 26.15.0 (#1099). The Node.js advisory (<https://nodejs.org/en/blog/vulnerability/december-2026-json-parse-vulnerability>) rates it critical; its impact section reads "Denial of service: the process crashes" and "Remote code execution: a working exploit against an official Node.js 26.15.0 binary running a minimal HTTP application was reported to the project and reproduced by the Node.js security team", and it names no workaround (a `try`/`catch` around `JSON.parse`, or a framework's body parser, does not help). Nothing in the four npm packages or the Function package changes but their version.

**Roll the image as soon as you can, and restart every worker that ran on an older one.** Whoever runs the npm packages (`@primusclaw/personal-agent-teams` and the others require Node.js 26) needs Node.js 26.15.1 or newer on the machine that runs the worker; the packages' `engines` range is unchanged. Node.js 22 and 24 are not affected; the packages declare Node.js 26 or newer.

**Connector:** nothing is needed. **Claw:** nothing is needed (Claw's own image carries the same Node.js fix in Claw 0.7.10).

**Incompatible:** none.

### Fixed

- The `personal-agent-teams` image runs on Node.js 26.15.1: its base, `node:26-bookworm-slim`, is pinned to the digest `sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214` (it was `sha256:0042e17d232a87a2cd485be1da7900fca4d10a4ad11b29e9285da1d2e54798c9`, Node.js 26.13.1). The same base carries the Debian builds that the image's apt step used to pull in by name (libpam 1.5.2-6+deb12u3, libzstd1 1.5.4+dfsg2-5+deb12u1, zlib1g 1:1.2.13.dfsg-1+deb12u1, util-linux 2.38.1-5+deb12u4, libc6 2.36-9+deb12u15, login and passwd 1:4.13.1+dfsg1-0+deb12u1), so the image no longer has that step and nothing else in it changed (#1099).

## 0.16.0

A minor release over [0.15.10](https://github.com/AMD-AGI/PrimusClaw/releases/tag/personal-agent-v0.15.10), because two exports of core change incompatibly: `HeldEventRepository` (the `held` member of the exported `StorePort`) gains the required `takeHeldWhere`, and `ProactiveHold` (the `proactive` member of the exported `RouterDeps`) gains the required `releaseApprovals` (#1093). No plugin port (core's `src/plugins/`) changed and the store's tables and columns are unchanged: nothing to do for a deployment of the published packages, whose runtime implements both. The release carries that one change: a person who writes to the bot or presses a button in their 1:1 chat in quiet hours gets the approvals held for them at once, and a terminal's permission request that ran out while it was held is told in one line when the held notices are released, where it used to be dropped without a word.

**Connector:** nothing is needed. **Claw:** nothing is needed. The line that says a confirmation dialog on the terminal holds the person's message appears when the connector reports the reason `terminal_dialog`, as the connector already does.

**Incompatible:** `HeldEventRepository` and `ProactiveHold` are exports of `@primusclaw/personal-agent`, and each gets one new required member, so code outside this repository that implements either itself stops compiling until it adds it. A store of one's own (an implementation of `StorePort`) must give `held` a `takeHeldWhere(userId, wanted)`: it removes and returns, oldest first and at once, the person's held events for which `wanted` is true, the others stay held with the time they were held, and when `wanted` throws it takes none. A router built with a `ProactiveHold` of one's own must add `releaseApprovals(userId)`: it delivers what asks for the person's approval that was held for them, and nothing else (the runtime's `proactiveHold` calls `Release.releaseApprovals`). This repository has one implementation of each, `SqliteHeldEventRepository` and `proactiveHold` in `@primusclaw/personal-agent-runtime`, test doubles aside, so a worker run from the published packages or the image has nothing to do. Nothing else is incompatible: the other exports only grow (the method `Release.releaseApprovals` and new lines in the exported text catalogs).

### Changed

- `@primusclaw/personal-agent`, `@primusclaw/personal-agent-runtime`: a person who writes to the assistant, or presses a button in their 1:1 chat, in quiet hours is in the conversation: the approvals held for them (a task's, a terminal's or another agent's permission request, and the end of such a request, so that a card is not left saying it waits) are delivered at once, and the release sweep does the same for one that is held while they are writing. Everything else held, and everything held under `/pause`, waits as before, and quiet hours are not changed otherwise: an approval that comes while the person is not writing is still held. `/quiet` says so. **Incompatible, in source only:** `HeldEventRepository` gets `takeHeldWhere` and `ProactiveHold` (the router's view of quiet hours, built by the runtime) gets `releaseApprovals`, both required (see Incompatible above). Needs nothing of Claw or the connector. (#1093)

### Fixed

- `@primusclaw/personal-agent`: a permission request that an agent on the person's machine pushed (a terminal's question to approve a command, for one) and that quiet hours or a pause held back was dropped without a word when it had run out by the time the held notices were released: the person never learned that a terminal had waited on them. It is now told in one line, in the person's language, when the held notices are released: how many ran out, who asked last, and, for a terminal's, that the terminal may still be asking and is where to answer. A request still valid at that point is its card, as before. Needs nothing of Claw or the connector. (#1093)
- `@primusclaw/personal-agent`: while a message the person sent waits for a confirmation dialog on the terminal, the line that says so (in the live view and in the chat; the floating status keeps its short one) now says that a message cannot answer the dialog, how to answer it (the approval card if there is one, otherwise in the terminal) and that their message is sent once it is answered. It used to say only what the dialog asks. Needs nothing of Claw; the connector's `terminal_dialog` reason is what makes it appear. (#1093)

## 0.15.10

A patch release over [0.15.9](https://github.com/AMD-AGI/PrimusClaw/releases/tag/personal-agent-v0.15.9). It carries three changes. A person can sign in with their Microsoft account in their 1:1 chat with the bot, and a file in a message they forward is read as them (#1044): **this release ships it disabled**, nothing is asked, posted or said until `TEAMS_GRAPH_ENABLED` is turned on, and no deployment needs to change anything. The source card of a documentation page that Claw's router cites from a platform knowledge skill is labelled "Documentation" instead of "Source" (#1082). A message whose text holds an angle-bracket placeholder such as `<registry>` shows the cards of its sources, where it showed none (#1084).

**Connector:** nothing is needed. **Claw:** nothing is needed to run this worker. The "Documentation" label is seen only for a `doc` source, which `claw-v0.7.7` is the first Claw to send (a worker of 0.15.9 shows it as "Source"). The placeholder rule is the one `claw-v0.7.8` applies in its API: that Claw is the first to send the sources of a message whose text holds a placeholder. The Microsoft sign-in needs nothing of Claw or the connector, and its ingress change is described under Changed.

**Incompatible:** none. The exports only grow: the optional `Surface.delegated` (`DelegatedAccess`) and the new `securityEvent` member of `ConnectContext`, which the runtime gives a surface adapter (an adapter implements nothing new for it).

### Added

- `@primusclaw/personal-agent`, `@primusclaw/personal-agent-runtime`, `@primusclaw/personal-agent-teams`: a person can sign in with their Microsoft account in
  their 1:1 chat with the bot (`/graph signin`, which posts Teams' own sign-in card) and sign out again (`/graph signout`; `/unlink` clears it too and says
  whether it did). The sign-in goes through the Azure Bot's OAuth connection and the Bot Framework token service: the worker asks the service for the person's
  token each time it needs one and keeps none, and the bot's own identity does not change. Off by default: nothing is asked, posted or said until
  `TEAMS_GRAPH_ENABLED` is on (it needs `OUTBOUND_MODE=direct` and `TEAMS_GRAPH_CONNECTION`; `TEAMS_TOKEN_SERVICE_URL`, when unset, defaults to the public token service).
  Three security events are added, with ids and an outcome and never a token or a name: `graph_signin` (recorded here), `graph_file_read` and
  `graph_access_denied` (for the reads that come with later changes). With it on, `/help` in a 1:1 chat says how to revoke the sign-in. (#1044)
- `@primusclaw/personal-agent-teams`: with the sign-in on, a file in a message the person forwards to the bot in their 1:1 chat is read as them. The
  `<attachment id>` Teams leaves in the forward (until now dropped without a word) is matched, through Graph (the original message, `Chat.Read`), to the
  file it stood for, and the file is read through the shares API (`Files.Read.All`): the forwarded text names it (`[file: name]`) and it comes with the
  message as a file, through the same type allowlist and 25 MB cap as any sent file; one that is refused is said not to be passed on, with the reason
  (`[file not passed on: name, reason]`). A person who is not signed in gets the sign-in card, and the message goes on by itself once they have signed in
  (held in memory only, up to five of one person's, in the order they came, for ten minutes; `/graph signout` and `/unlink` drop it, and a restart of the worker loses it: the card says to forward it again). Every Graph request is a GET, nothing is read in a group
  chat, and the token is asked for at the token service at each use. `/graph signin` says "already signed in" only when Graph accepts the token the service holds (`GET /me`, which needs the connection to grant `User.Read` besides `Chat.Read` and `Files.Read.All`; a 403 there is said as a missing permission); one Graph refuses is cleared and a new sign-in card is posted. At most 1000 people have messages waiting for a sign-in, and at most five messages one person; a sender or a sixth message beyond that is told and goes on without its files. `graph_file_read` and `graph_access_denied` record the outcomes with ids and a reason.
  Needs nothing of Claw or the connector.
  A channel adapter can offer such a sign-in through the new optional `Surface.delegated` (`DelegatedAccess`), and `ConnectContext` gives a surface
  `securityEvent`. Needs nothing of Claw or the connector. (#1044)

### Changed

- `@primusclaw/personal-agent`: the card of a source of kind `doc`, a page of the platform's documentation that Claw's router cites from a knowledge skill, is labelled "Documentation" (it was the generic "Source", which a kind the worker does not know still gets). (#1082)
- `@primusclaw/personal-agent-teams-ingress`: the invokes `signin/verifyState` and `signin/tokenExchange` are queued for the worker and answered with an empty
  200, where they were answered with the empty compose-extension result and not queued. Teams sends them only after a sign-in card, which the bot posts only
  with `TEAMS_GRAPH_ENABLED` on; a worker with it off reads and drops them. Deploy the ingress with or before the worker that turns the sign-in on. (#1044)

### Fixed

- `@primusclaw/personal-agent`: a message whose text holds an angle-bracket placeholder (`<registry>`, `<id>`), as an answer about commands and paths writes them, showed no source card at all, because the worker read the placeholder as an HTML tag and so the text as one that makes a link, and a text that makes a link cites nothing. A placeholder (a `<` and an ASCII letter, then letters, digits, spaces and `_+-`, then `>`, at most 60 characters, whose first word is not `a` or `area`) is no link now, by the same rule as Claw's API (`claw-v0.7.8`); an address, a markdown link, a closing tag, an HTML tag with an attribute that has a value (`<a href=x>`) and the valueless `<a href>` (a link to the page it is on) still are, and the text is never changed. Needs nothing of Claw: a Claw that sends no sources for such a text still shows no card. (#1084)

## 0.15.9

A patch release over [0.15.8](https://github.com/AMD-AGI/PrimusClaw/releases/tag/personal-agent-v0.15.8). The `personal-agent-teams` image now carries the patched `login` and `passwd` packages for CVE-2026-150246, which the pinned `node:26-bookworm-slim` base still ships in its vulnerable build (#1073). Nothing in the four npm packages or the Function package changes but their version.

**Connector:** nothing is needed. **Claw:** nothing is needed beyond 0.15.8's own (the notice subscription needs `claw-v0.7.2`; an older Claw keeps the earlier subscription).

**Incompatible:** none.

### Changed

- The `personal-agent-teams` image installs the patched Debian packages `login` and `passwd` 1:4.13.1+dfsg1-0+deb12u1 (CVE-2026-150246, Debian source package `shadow`, DLA-4990-1) even when the pinned base image does not carry them yet: the base's current digest still has 1:4.13+dfsg1-1+deb12u2, and the image scan fails on it. They are the only binary packages of `shadow` in the image. Nothing else in the image changed (#1073).
- The repository's coverage report (`personal-agent/scripts/coverage.ts`) runs two c8 reports at a time, each with a 6 GiB heap, so that the suite's report no longer runs out of memory on a CI runner. It is not part of the published packages or the image (#1070).

## 0.15.8

A patch release over [0.15.7](https://github.com/AMD-AGI/PrimusClaw/releases/tag/personal-agent-v0.15.7). An image in a forwarded Teams message is passed on with the media type its bytes say, so that the assistant's router is shown it instead of answering that it cannot open it (#1058). The worker takes the notices that platform services send a person through Claw (`service.notice`): it subscribes to them, shows each as a plain card in which every word is the service's own and only its https links are links, holds it through quiet hours and a pause, tells Claw when it was sent, and does not show one from a source the person muted (#1029). Claw sends such notices only once its notification entry is turned on, which it is not by default, so nothing new reaches a person until then. What the packages export only grows (the names are listed in the entry of #1029, whose store members #1068 made optional), the store gains one column, `user_prefs.muted_sources`, which the worker adds when it starts, and there are no new settings.

**Connector:** nothing is needed. **Claw:** the notice subscription needs `claw-v0.7.2`, the first Claw that knows `service.notice`; an older Claw keeps the earlier subscription (types version 2) and the worker reads it as before. The image fix needs nothing of Claw: this worker passes the image type itself, and `claw-v0.7.2` also shows such an image sent by an older worker.

**Incompatible:** none. The new members of the exported store and Claw ports are optional, so an implementation outside this repository keeps compiling and a store without them mutes nothing (#1068).

### Added

- `@primusclaw/personal-agent`, `@primusclaw/personal-agent-runtime`, `@primusclaw/personal-agent-teams`: the notices platform services send a person through Claw
  (`service.notice`). The worker subscribes to them (subscription types version 3; a Claw that does not know the type keeps version 2) and shows a notice
  as a plain card: its title, its source, its body, its fields as lines and its links, every character literal so that nothing a service says formats the
  message, adds a link or passes for something this chat said; a link is shown only when it is https, and a URL written in the text stays text (a rich
  message may now say `bareLinks: false`, and Teams then links no URL written in its text). A notice that arrives in quiet hours or during a pause is held
  and sent when they end, and Claw is told that it was sent, or that the person muted its source meanwhile (`POST /v1/notifications/{id}/recipients/me/state`,
  from `held` only); a notice from a source the person muted is answered `muted` and not shown. The store gains the column `user_prefs.muted_sources`
  (a JSON list, `'[]'` by default), added when the worker starts; the command that sets it is not in this change, so the list stays empty. The exports only
  grow: `serviceNoticeMarkdown`, the optional `bareLinks` of a rich message body, the optional `reportNoticeState` of `ClawNotificationsPort`, and the
  optional members `mutedSources` of `Prefs` and `setMutedSources` of `PrefsRepository` (made optional by #1068: a store without them mutes nothing). Needs `claw-v0.7.2` for Claw to send such a notice; nothing of the connector. (#1029)

### Fixed

- `@primusclaw/personal-agent-teams`: an image in a forwarded Teams message was uploaded to the assistant's session and named in the message, but the router
  was never shown it, and answered that it could not open the image. The Bot Connector, which a forwarded image is fetched from, names no image type, so the
  file went up as `application/octet-stream`, which Claw did not take for an image. The worker now sends a pasted image with the media type its bytes say
  (`image/png`, `image/jpeg`, `image/gif` or `image/webp`; it already refused any other bytes). Needs no newer Claw; `claw-v0.7.2` also takes
  `application/octet-stream` as no type and shows such a file by its image name, which mends a worker older than this fix. (#1058)

### Changed

- A test pins the limits of a group's recent messages, 30 messages and 4 hours (#1046). No code changed.
- The members `mutedSources` of `Prefs` and `setMutedSources` of `PrefsRepository`, added by #1029, are optional, and the one reader takes an absent list as none, so that the exports of #1029 only grow (#1068).

## 0.15.7

A patch release over [0.15.6](https://github.com/AMD-AGI/PrimusClaw/releases/tag/personal-agent-v0.15.6). A reviewer whose GitHub connection GitHub refused is no longer reported as an outage: the person who asked is told whose connection was refused and that asking again will not help, and the reviewer is sent the fixed steps to mend it, in English and Chinese, once a day (#1037). A decision model can read a review request, a 1:1 message about the confirmation setting and an answer to what waits beside the model that reads them, off by default and in shadow first (#1042). The image carries the patched Debian packages of CVE-2026-53613 and CVE-2026-136270 (#1034) and the lock file takes fast-xml-parser 5.12.1 (#990). What the packages export only grows (the names #1042 adds are listed in its entry), the store is unchanged, and there are two new settings: `PA_DECISION_MODEL` (empty, the default: nothing is sent to a decision model and the worker behaves as before) and `PA_DECISION_LIVE` (read at start-up whatever `PA_DECISION_MODEL` is: a name in it that is not one of `review_intent`, `review_mode` and `review_answer` stops the worker).

**Connector:** nothing is needed. **Claw:** the refused-connection text needs `claw-v0.7.1`, the first Claw that answers `403 reviewer_credential_refused`; an older Claw answers `503 pr_check_unavailable` for it and the worker reads that as before. This worker against `claw-v0.7.0` or older shows no new text. A Claw of 0.7.1 or later with a worker older than 0.15.7 shows the asker "PrimusClaw did not accept the request" for a refused connection, so roll the worker with it. The decision model needs nothing of Claw or the connector, and a gateway that serves System One requests.

**Incompatible:** none.

### Added

- `@primusclaw/personal-agent-runtime`, `@primusclaw/personal-agent`: a decision model can read a review request, a 1:1 message about the confirmation
  setting and an answer to what waits, beside the model that reads them (`PA_REVIEW_INTENT_MODEL`), with the asker's own key at the LLM gateway's
  System One route (`<llm-proxy>/v1/systemone`). Two new settings: `PA_DECISION_MODEL` (empty, the default: nothing is sent to one and nothing changes)
  and `PA_DECISION_LIVE` (the readings it decides, `review_intent`, `review_mode`, `review_answer`; one not listed is still sent to it, in the
  background, and compared with the model's, which decides it). A request is read as two yes/no questions (does it ask for a review, does it explicitly
  ask to merge) and, where the code finds exactly one person in the message (mentioned, or written by a name of the chat's member list), a choice of
  who; the code finds the pull requests and the model, and one more question for each pull request (up to ten) says whether the request is
  about it or it is only named in passing. A probability too near the middle, a failed call, or a request that names no one, several people or more than ten pull requests is
  read by the model as before, and a merge needs a higher probability than a review. Each call logs its model, outcome, latency,
  tokens and number of questions, as the model's calls do now, and the log counts how often the two readings agree. The exports only grow: the
  optional fifth parameter `facts` of `IntentReader.read` and the new types `RequestFacts` and `ListedPerson`, `DECISION_SCENARIOS` and
  `DecisionScenario`, `modelWritten`, `pullsWritten`, the optional fields `decisionModel` and `decisionLive` of `GithubReviewSettings`, and in runtime `SystemOneClient`,
  `DecisionIntentReader`, `intentReaderOf` and `DECISION_MS`. Needs nothing of Claw or the connector, and a gateway that serves System One requests.

### Fixed

- `@primusclaw/personal-agent`: a reviewer whose GitHub connection GitHub refused (a 401 or 403 on every read of their pull requests, for example an
  organization that has not authorized the "GitHub CLI" device-flow application) was reported to the person who asked for a review as "temporarily
  unavailable", and a model asked how to mend it wrote steps of its own. Claw's pull request check now answers `403 reviewer_credential_refused`
  (`data.github_status`, `data.reviewer`) for such a connection instead of `503 pr_check_unavailable`; the worker tells the asker whose connection was refused
  and that asking again will not help, and sends the reviewer, in their own chat once a day, the fixed steps in English and Chinese: send `/github bind`
  (after `/github unbind` when it says GitHub is already connected), then authorize the organization on GitHub's page (or under Settings > Applications >
  Authorized OAuth Apps > GitHub CLI > Organization access). Needs `claw-v0.7.1` for Claw to answer with the new code; an older Claw is read as before. (#1037)

### Changed

- The `personal-agent-teams` image installs the patched Debian packages of util-linux 2.38.1-5+deb12u4 and its libraries (CVE-2026-53613) and libc6
  2.36-9+deb12u15 (CVE-2026-136270) even when the pinned base image does not carry them yet (#1034), and the lock file takes fast-xml-parser 5.12.1 (#990).

## 0.15.6

A patch release over [0.15.5](https://github.com/AMD-AGI/PrimusClaw/releases/tag/personal-agent-v0.15.5). A reply no longer shows twice in a Teams chat when Claw refuses a `say` of the assistant and the assistant then writes the message again: the words of the refused `say` are given up while they wait for Teams' one request a second, and a reply that does not start with the words already streamed is no longer sent as the stream's final, which Teams refuses (#1007). What the packages export only grows (in `@primusclaw/personal-agent`: the new type `StreamUpdateOptions`, which is `UpdateOptions` plus the optional `beforeSend: AbortSignal`, and the optional second parameter of `inform` and `emit` of `LiveStream` and of `ReceiptStream`, which is now typed `StreamUpdateOptions` instead of `UpdateOptions`, so a call or an implementation that uses `UpdateOptions` still type-checks and a surface that does not read `beforeSend` sends the update as before; the runtime, teams and ingress packages export exactly what they did), the store is unchanged, and no environment variable is new.

**Connector:** nothing is needed. **Claw:** nothing is needed for this change to work, and the `say` change that goes with it (`#302取消` answered with `#302 已取消` is no longer refused when the person wrote that number themselves in the message the turn answers) is in `claw-v0.6.9`; each works against every version of the other.

**Incompatible:** none. A surface that implements `LiveStream` and does not read `beforeSend` keeps working: the reply replaces the words it had shown, as before.

### Fixed

- `@primusclaw/personal-agent`: a reply showed twice in a Teams chat when Claw refused a `say` of the assistant and it wrote the message again: the words
  of the refused `say` stayed in the chat as a message and the rewrite came beside it. The words of a `say` are streamed into the receipt as
  a preview. An update of them that was already waiting for its turn in Teams' one request a second was still sent after Claw took the
  `say` back (`toolTextVoid`, or the say's failed `toolUsed`); it is now given up while it has not been sent (the new optional member
  `beforeSend` of the new type `StreamUpdateOptions`, which `LiveStream.inform` and `emit` take, and the Teams stream reads; one already on
  its way is carried on to Teams' answer, so that the receipt knows what the chat holds). And a reply that does not start with the words
  already streamed was sent as the stream's final, which Teams refuses with 403 `ContentStreamNotAllowed` (a final must contain what was
  streamed) and which the worker then takes as the end of the stream, so the closing with the streamed words and the edit into the reply that were meant to follow never
  ran and the reply came as a message of its own. The stream is now closed with the words it has, which Teams takes, and that message is
  edited into the reply (when Teams refuses the edit, the words are deleted if they can be and the reply is sent as a message of its own, as before;
  a final with the words that fails is tried once more, and then the reply is tried as the final, as before). A stream with no message id to edit by, or on a
  surface that does not edit messages (`SurfaceCaps.edit`), is closed with the reply itself. Needs nothing of Claw or the connector. Compatibility: the exports only grow
  (`StreamUpdateOptions`, and `beforeSend` on it); a surface that does not read `beforeSend` sends the update as before, and the reply
  still replaces its words. (#1007)

## 0.15.5

A patch release over [0.15.4](https://github.com/AMD-AGI/PrimusClaw/releases/tag/personal-agent-v0.15.4). A prompt typed at a shared terminal that Claude Code put back into the
terminal's box (Esc before any of the answer was written) is taken out of the chat when the connector says the terminal took it back, so the chat no longer shows two
prompts where the terminal has one (#997). What the packages export only grows, by one new name and four new members (in `@primusclaw/personal-agent`: the function `remoteDomain.typedTakenBackLine`; the fields `typedId` and
`retracted` (both `string | null`) of the interface `remoteDomain.RemoteStep` that `remoteDomain.remoteStep()` returns, so code that builds one with `remoteStep()` is unaffected and only an object literal typed as a `RemoteStep` would need to give them;
the string `typedTakenBack` of the text catalog `remoteView.remoteText`; and the optional number `retractRetryMs` of `FollowTimings`, the type of `RemoteSettings.timings`; the runtime, teams and ingress packages export exactly what they did), the store is unchanged, and no environment variable is new.

**Connector:** the retraction (`user_message_retracted`) comes from `connector-v0.3.9`. With an older connector the event is never sent and everything is as it was.

**Claw:** nothing is needed: every Claw version stores and relays an event type it does not know.

**Incompatible:** none. A worker of 0.15.4 or older reads the new event as unknown and shows both prompts as before.

### Fixed

- `@primusclaw/personal-agent`: the message that shows a prompt typed at a shared terminal is taken out of the chat when the connector says the terminal
  took the prompt back (connector 0.3.9): deleted, or, where the channel refuses the delete, edited down to "Taken back in the terminal." ("终端里已撤回。" in Chinese),
  and the reply that comes after the prompt sent in its place is headed as the answer to that one (said while a turn of the chat's own is
  reading the session, the retraction is handled by that turn's reader, in one try, and the follower tries again what stays). A prompt shown as several messages (one
  for each block of text in it) is taken away whole, a refusal is tried again twice at once (after 2 and 4 seconds), and a message that
  stays is tried again at each of the next five events of the session. A worker that restarted since the prompt was shown has forgotten its message and leaves it, a
  prompt not shown (the person could not be woken then) has nothing to take away, and on a channel that cannot delete (one that queues its
  sends and gives a message's id only with a late acknowledgement) a prompt is shown as before and stays. (#997)

## 0.15.4

A patch release over [0.15.3](https://github.com/AMD-AGI/PrimusClaw/releases/tag/personal-agent-v0.15.3). The assistant reads the first message of every person it is on
for, and a person it cannot reach at that moment is read the ordinary way, not told "I cannot reach your assistant" and left with no turn (#985). A plain chat turn
on an exchanged identity token carries the person's linked key beside it, as the assistant's path does, and a person Claw holds no key of is told how to link one
where it was "The task ran into an error" (#987). A person whose own model key the gateway refused is told what to do about it, in their language (#984).
What the packages export only grows, by members that are optional or new (in `@primusclaw/personal-agent`: `understandingAll?` on `AssistantSettings` and
`AssistantChatOptions`, `publicBaseUrl?` on `AssistantChatOptions`, `modelKey?` on `AssistantRouteRequest` and on the request of `AssistantChat.route`,
the method `identityAfterFallback()` of `Credentials`, the field `failureReason` of the class `TurnState` (the `turn` namespace; its constructor sets it to "", so code that builds a
`TurnState` with `new` is unaffected, and only an object literal typed as one would need to give it), and the names `PLATFORM_KEY_REQUIRED`, `TURN_FAILURE_REASON_FIELD`, `MODEL_KEY_INVALID`, `MODEL_KEY_MISSING`,
`modelKeyRefusalOf`, `modelKeyRefusalOfCode`, `modelKeyFailureCode`, `ModelKeyRefusal`, `FALLBACK_CARD_INTERVAL_SECONDS` and `FALLBACK_CARD_NOTICE`; the runtime, teams and
ingress packages export exactly what they did), so code that builds or implements them still type-checks, and the store is unchanged.

**Claw:** the refusal of a turn that has no key (#987) and the code of a refused model key (#984) need `claw-v0.6.7`: deploy Claw first. With an older Claw a turn that has no key
is started and fails as before, and a refused model key is told as before; #985 needs nothing from Claw or the connector.

**Incompatible:** none. A deployment that names people in `PA_ASSISTANT_UNDERSTANDING_USERS` reads as before; `PA_ASSISTANT_UNDERSTANDING` on with no names, which stopped the
worker at start, now means every person the assistant is on for (see Changed).

### Changed

- `@primusclaw/personal-agent-runtime`, `@primusclaw/personal-agent`: with `PA_ASSISTANT_UNDERSTANDING` on and no one named (`PA_ASSISTANT_UNDERSTANDING_USERS`
  empty or unset, and `ASSISTANT_USERS` empty), or with `*` in the list, the assistant reads the first message of every person it is on for
  (`ASSISTANT_USERS` still limits it); that combination used to stop the worker at start. The setting is a flag (`AssistantSettings.understandingAll`,
  a new optional field; `understandingUsers` stays for the named), and every person's notification subscription then also asks for `assistant.action`, as a named
  person's did. A named list is read as before. A person the assistant is set to read first but cannot reach at that moment (its events are not
  subscribed, or their Claw user id is not known yet) is no longer told "I cannot reach your assistant" and left with no turn: the message goes the
  ordinary way, as a person who is not listed gets (the rule layer, then the assistant or a session). Where chats run on the identity exchange
  (`PA_EXCHANGE_FOR_CHAT`) and the person has not confirmed their identity, they are also told once, in their language, with the card that confirms
  it. Nothing new is needed of Claw: a Claw from before `assistant.action` refuses the type and the subscription asks for the events it has, as for a
  named person.

### Fixed

- `@primusclaw/personal-agent`: a plain chat turn on an exchanged identity token (`PA_EXCHANGE_FOR_CHAT`) now carries the person's linked key beside
  it (`x-api-key`), as the assistant's path and a review always did. Where Claw's callers are verified by the identity service
  (`CLAW_AUTH_PROVIDER=identity`) a service's token alone is no key, so such a turn carried no key whether or not the person had linked one, and failed with the
  gateway's "token not present" (`TurnRun.modelKey` is new and optional). A person who is bound and has linked no key, whose
  turn Claw now refuses with `403 platform_key_required` (`claw-v0.6.7`: an older Claw starts the turn and it fails
  as before), is told in their language that Claw holds no API key of theirs and how to link one (the console page and `/link CODE`), instead of
  "The task ran into an error", and gets no Report a problem card: it is theirs to fix. A review's turn with that refusal is told as before.
  The assistant's older path (the assistant on for a person but not reading their message first) and the hand-over of an accepted observer suggestion sent the token alone as well, and
  now send the linked key beside it, as the path that reads first does (`AssistantRouteRequest.modelKey` is new and optional), so that Claw's refusal does not reach a person who has linked a key. The same person's message to
  the assistant (on either path) is told how to link a key where it was "I cannot reach your assistant just now" or "PrimusClaw rejected your linked key"
  (`AssistantChatOptions.publicBaseUrl` is new and optional: code that builds an `AssistantChat` by hand and does not pass the console's address gets the answers it had).
- `@primusclaw/personal-agent`: a turn Claw ended because the model gateway refused the person's own key (the `failure_reason` `model_key_invalid`
  or `model_key_missing` on the failed turn's `ResultMessage`, which Claw sends from `claw-v0.6.7`)
  tells the person what to do about their key, in their language, instead of "The task ran into an error": the key bound in the LLM gateway was
  refused or is not bound, and to update it in SaFE's LLM gateway settings, then ask again. A refusal the deployment's refusal policy recognises by
  the gateway's words is read first, as before. When the policy reads nothing and Claw's code names the refusal, the refusal is `missing` or
  `invalid` (the two kinds `ModelRefusal.kind` now names in `src/plugins/model-refusal-policy.ts`; the Claw that classifies the failure writes its own
  sentence as the answer, so the policy's patterns no longer find the gateway's words in it), the policy's `guidance` and `fallbackLead` are asked for
  that kind, and a policy that returns "" for it (the public default has no wording) leaves the person the built-in text. Like any refusal it runs
  again once on the fallback model when one is set (`models.fallback`), with a line in front of the answer that says why, and the person is told as
  above when there is none or it is refused too. An older Claw sends no code and everything is as it was. The package exports only grow, by the
  names the shared contract adds (`TURN_FAILURE_REASON_FIELD`, `MODEL_KEY_INVALID`, `MODEL_KEY_MISSING`, `modelKeyRefusalOf`,
  `modelKeyRefusalOfCode`, `modelKeyFailureCode` and the type `ModelKeyRefusal`); the plugin ports' members are unchanged.

## 0.15.3

A patch release over [0.15.2](https://github.com/AMD-AGI/PrimusClaw/releases/tag/personal-agent-v0.15.2). A review the person's coordinator
sent for them is quiet on their side: Claw sums up how those reviews ended, and the personal agent tells the person only what needs them
(#970). With `OUTBOUND_MODE=direct` the Teams worker no longer hands a send that Teams refused to an outbound queue: it fails where it is
made and the next message is tried directly, so an answer is not lost to a queue that cannot post it while Teams refuses a kind of
request (#975). #963 changes comments and test fixtures only. What the packages export only grows, by members that are optional or new
(in `@primusclaw/personal-agent`: `origin?` on `ReviewHandoff`, `ReviewStart`, `StartedReview` and `AssistantReviewHandoff`, `onBehalf?` on
`ReviewTurn`, and `outboundUndelivered?()` on `MetricsPort`; in `@primusclaw/personal-agent-runtime`: the method `outboundUndelivered()` of
`PrometheusMetrics`), so code that builds or implements them still type-checks, and the store is unchanged.

**Claw:** the quiet review (#970) needs `claw-v0.6.6`, the first Claw release that says `origin` on a review's handoff and sums the person's
reviews up for them: deploy Claw first. With an older Claw everything is as it was. The rest needs nothing from Claw or the connector.

**Incompatible:** none. A deployment on `OUTBOUND_MODE=direct` may drop the outbound queue settings it no longer uses (see Changed).

### Changed

- `@primusclaw/personal-agent`: a review the person's coordinator sent for them (a handoff that says `origin: "on_behalf"`, the optional field
  Claw adds, `claw-v0.6.6`) is quiet on their side when Claw made an item of it and said so in its answer (`origin: "on_behalf"` on the started review; a Claw without
  review items makes the session here, and an older Claw does not say it, so it is told as any review is): no receipt (unless the review waits for a slot, did not start, or its
  reviewer cannot be reached for a confirmation), no card with Stop, and no progress line but a failure; Claw sums up how they ended (but not one the person stopped themselves). The line that says a review is
  still open when its follow reaches its 24-hour deadline is said for these as for any review, and for every review the follow now reads
  the views once more first, so that what came while a worker was down (a failure) is told as what it is, provided Claw answers that read
  in time. When it cannot, the read is made again every 30 seconds until an hour past the stored deadline (a restart of the worker does not
  start that hour anew, and a worker that starts after it reads once), and the line is not said before every view was read or that hour is
  over; where a view still could not be read by then, the line is said without what that read would have found. Then what is held and the
  line are told, and the follow is let go, with the rows of the reviews of that request that ended and could not be told. A chat that keeps
  refusing them is given up on after ten rounds of tries by a worker, or when that hour is over (a worker that starts after it makes one
  round), and the rows go all the same. A restarted worker does not follow again a follow that was let go. The reviewer is told as for any
  review. A handoff without the field, or with a
  value this worker does not know, is as it was, so the personal agent needs the Claw release that sends it only to be quiet, and works with
  an older Claw as before. The field is kept with a followed review (`on_behalf`) and with a request that waits for its reviewer's steps. Two exported
  types grow by an optional field, `ReviewHandoff.origin` and `ReviewTurn.onBehalf` (absent is "typed" and false): code that builds
  either by hand still type-checks.
  The "（协调者代发）" echo is written by the deployment's plugin for the on-behalf route and is not changed here.
- `@primusclaw/personal-agent-teams`: with `OUTBOUND_MODE=direct` there is no outbound queue behind the Bot Connector any more and no
  sticky routing to it: a send, reply or update that is not confirmed as delivered (the retries or the overall deadline used up, when the last request may still have reached Teams; a
  refusal such as a 403, a token that cannot be had, an address the policy refuses) is logged (`direct send not delivered`, with the
  reason, never the text), counted in the new `personal_agent_outbound_undelivered_total`, and thrown to the code that sent it, like
  any other failed step. The inbound message being handled is then completed, not redelivered, and its activity is marked processed (by its id, when it has one):
  a redelivery, or a second copy of the activity that the ingress queued, would run again what the handler did before the send (a
  setting it changed, a turn it started), and the send has been tried as far as its failure allows. A notice Claw sends is
  answered `503`, so Claw tries it again. Nothing is queued, and nothing is remembered: the next message to the same conversation goes
  direct at once. A typing indicator that fails is still dropped, and a delete that fails still ends in `delete_unsupported`. Sends to
  one conversation are still serialised in order. Streams are no longer refused while a conversation "is on the queue": there is no such
  state. Nothing is needed from Claw or the connector.
- `@primusclaw/personal-agent-teams`: the two paths are never mixed in one process. `OUTBOUND_MODE=servicebus` is the outbound queue
  alone, with no bot token and no direct post, as before.
- `@primusclaw/personal-agent-teams`: `SERVICEBUS_SEND_CONNECTION_STRING` is required only with `OUTBOUND_MODE=servicebus` (and no
  `SERVICEBUS_NAMESPACE`). In direct mode the worker opens no outbound queue client at all, and a value left in place is ignored. A
  deployment on `direct` can drop `SERVICEBUS_SEND_CONNECTION_STRING`, `OUTBOUND_QUEUE`, the outbound queue itself and the ingress's
  outbound trigger settings (`PRIMUSCLAW_OUTBOUND_SERVICEBUS*`, `PRIMUSCLAW_OUTBOUND_QUEUE`), once no worker of an earlier release is
  sending: such a worker on `direct` still hands failed sends to the queue, and what is on the queue is posted only by the ingress's
  outbound trigger (removing the trigger strands it, deleting the queue discards it).
- `@primusclaw/personal-agent`, `@primusclaw/personal-agent-runtime`: `MetricsPort` (and `noMetrics`) gain an optional
  `outboundUndelivered`, and `PrometheusMetrics` gains the method that counts it and its `HELP_CURRENT_ONLY` table the series
  `personal_agent_outbound_undelivered_total`; the help text of the three probe series is reworded to say what direct outbound measures. A
  plugin that implements `MetricsPort` itself needs no change.
- `@primusclaw/personal-agent-teams`: with direct outbound the delivery probe (`PRIMUSCLAW_PROBE_SCHEDULE` on the ingress) has no
  outbound queue and no relay to go through: it is answered as soon as the worker has it, so `personal_agent_probe_*` keeps measuring
  the ingress, the inbound queue, the consumer and the handler, with both times equal. With `OUTBOUND_MODE=servicebus` it is as before.

### Fixed

- `@primusclaw/personal-agent-teams`: with `OUTBOUND_MODE=direct`, after Teams refused a send, the conversation stayed on the outbound queue until it had been
  quiet for a minute, and every message sent meanwhile went to the queue too. When Teams had refused sends for hours, the replies
  sent to the queue were not posted (the relay's posts failed, and the queue gave up on each message), and after Teams took sends
  again the conversations that were still active kept sending to the queue and losing their replies the same way. A refused send
  now fails where it is made, and the next one is tried directly.

## 0.15.2

A patch release over [0.15.1](https://github.com/AMD-AGI/PrimusClaw/releases/tag/personal-agent-v0.15.1). The person a review is
asked of is no longer sent a line for every step of it: Claw sums up the reviews asked of a person in one message per interval
(#969). A take-over the connector refuses because the conversation was written to moments ago now says how many seconds to wait,
as the connector measured them, instead of "a minute" (#962). The Teams ingress's alert rule file takes its Grafana contact point as
a parameter (#964), and the development and runtime dependencies, a flagged development dependency (#974) and the base image's digest
are updated (#957). #961 changes fixtures and test names only. Nothing a published package exports changes, and the store is unchanged.

**Claw:** the review summary (#969) needs `claw-v0.6.5`, the first Claw release with `review-digest`: deploy Claw first. With an
older Claw the person a review is asked of is told nothing of it until Claw is rolled. The rest needs nothing from Claw.

**Connector:** the number of seconds in "Try again in N seconds." (#962) needs connector 0.3.7; with an older connector the sentence
says "10 seconds", the window every connector has had.

**Incompatible for a deployment that applies a file from a checkout:** `personal-agent/deploy/teams-ingress-alerts.yaml` names its
Grafana contact point as `${ALERT_RECEIVER}` instead of one fixed receiver, and its header shows how to apply it with `envsubst`
(the file already went through `envsubst` for `APP_INSIGHTS_RESOURCE_ID`); applied as it is, it names a receiver that does not
exist. The Function package, the npm packages and the image are not affected (#964).

### Changed

- `@primusclaw/personal-agent`: the person a review is asked of is no longer sent the lines "asked you to review ... started on your
  board" and "asked you to review ...: the conclusion" (nor, with it, the note that their confirmation will be asked: the card that
  asks it still comes when a merge waits), and the one who asked is no longer told that a review waits for a slot, started or
  approved but is not merged yet; the end, a failure, a wait for the reviewer, changes requested and a comment are told as before.
  Claw sums up what others asked of a person in one message per interval (`/approvals summary <minutes>|off`, which now says it
  also sets that), so this needs the Claw release that has `review-digest` (`claw-v0.6.5`): deploy Claw first. With
  an older Claw the person a review is asked of is told nothing of it until Claw is rolled. Nothing exported changes (#969).
- `personal-agent-teams-ingress` deployment: `deploy/teams-ingress-alerts.yaml` takes the Grafana contact point as `${ALERT_RECEIVER}`
  and `docs/quickstart.md` says so (#964, incompatible for a deployment that applies the file as it is, see above).
- Dependencies: development tools (`@types/node`, `dependency-cruiser`, `eslint`, `prettier`, `typescript-eslint`) and the ingress's
  `jose` and `ws` to newer releases, and the `node:26-bookworm-slim` base of the image to a newer digest. The
  image still names the patched `libpam`, `libzstd1` and `zlib1g` packages added in 0.15.1 (#957). `cross-spawn` moves to 7.1.2 in
  the lock file (GHSA-ghv9-86vm-4v8m, command injection on Windows when it spawns batch files; reached through development
  tooling only, and it failed `npm audit` for every branch) (#974).

### Fixed

- `@primusclaw/personal-agent`: the sentence for a take-over the connector refused with `recently_written` ("Try again in a minute." /
  "过一分钟再试。") now says the seconds the connector measured ("Try again in 7 seconds." / "过 7 秒再试。"), and "10 seconds" /
  "10 秒" for a connector that names none. The figure travels in the one string every reader of a reason already passes on
  (`recently_written:7`, only for the codes that say a figure, 1 to 3600), and a queued message the machine refuses is told in the
  reason's words as well, not as its bare code. The figure needs connector 0.3.7 (#962).

## 0.15.1

A patch release over [0.15.0](https://github.com/AMD-AGI/PrimusClaw/releases/tag/personal-agent-v0.15.0). `/approvals` with no
word now says the whole state in one message, the muted conversations included, and a bot name typed as words ahead of a command
in Teams is read as the command it carries (#949), and the `personal-agent-teams` image carries the patched `libpam`, `libzstd1`
and `zlib1g` packages (#959). It carries one incompatible change to core's exported API, called out below, and is numbered
PATCH at the maintainers' request.

**Breaking for custom ClawPort implementations:** in `@primusclaw/personal-agent`, `ClawRemoteAgentsPort` (the `remoteAgents`
member of the exported `ClawPort`) gains the required `mutedTerminals(key)`, for `GET /v1/remote-agents/approvals/mutes`, so code
that implements `ClawPort` itself must add it, and `TerminalApprovalsCommand` takes a port that has it. The runtime's Claw client
implements it, so a deployment of the published packages has nothing to do. Everything else is additive (`RemoteMutedConversation`
from the shared protocol). No plugin port (core's `src/plugins/`) changed, and the store is unchanged.

**Claw:** `/approvals` with no word needs `claw-v0.6.4`, the first Claw release with `GET /v1/remote-agents/approvals/mutes`; with an
older Claw it says the setting cannot be reached now (`/approvals on`, `off`, `mute`, `unmute` and `summary` are unchanged). The
Teams fix needs nothing from Claw.

### Added

- `@primusclaw/personal-agent`: `/approvals` with no word says the whole state in one message: whether approvals from terminals
  are on, how often a conversation that keeps working on its own is summed up (or that summaries are off), and the conversations
  muted, one line each with its `#<item>` (what `/approvals unmute #<item>` takes), its name, its machine and since when (UTC), or
  that none is muted. The usage text says so. The runtime's Claw client reads them with `mutedTerminals` (`GET
/v1/remote-agents/approvals/mutes`); from the shared protocol, `RemoteMutedConversation` (#949).

### Fixed

- `@primusclaw/personal-agent-teams`: a message that starts with the bot's name typed as words ahead of a command (`@clawy /approvals`,
  as Teams on a phone sends a name that was typed and not picked, with no mention behind it; also the name without its `@`) was read as
  a sentence and answered by the assistant, never as the command it carries. The name (the deployment's `botName`) is dropped
  from the text as a picked mention is when a command word follows it (`/approvals`, in a 1:1 and in a group chat), and the mentions of other people keep their place in the words. Every other message is read as before: the
  name alone, a word that merely starts with it, the name before words that are not a command (`@clawy stop`) or before a path
  (`/tmp/app.log`) stay as typed. A name dropped this way, with the `@` or without, also sets `namesBotFirst` (`addressedToBot` reads
  only the `@` form): in a 1:1 chat attached to a remote session `clawy /clear` stays with the bot as `@clawy /clear` does, and no
  slash word reaches the coding agent bare (#949).
- `personal-agent-teams` image: Debian published fixes for three HIGH vulnerabilities in packages of the `node:26-bookworm-slim`
  base: CVE-2025-6020 (fixed in libpam 1.5.2-6+deb12u3, in `libpam0g`, `libpam-modules`, `libpam-modules-bin` and `libpam-runtime`),
  CVE-2026-124851 (`libzstd1`, fixed in 1.5.4+dfsg2-5+deb12u1) and CVE-2026-85091 (`zlib1g`, fixed in 1:1.2.13.dfsg-1+deb12u1). The
  base's newest digest still carries the vulnerable builds, so the runtime stage now names the six packages in an `apt-get install`
  and the image has the patched builds until the base is rebuilt. Nothing else in the image changed (#959).

## 0.15.0

A minor release, because core's exported API changes incompatibly: `ClawPort`'s `remoteAgents` (`ClawRemoteAgentsPort`)
gains two required members, `summary` and `setSummary`, so code that implements `ClawPort` itself must add them (the
packaged Claw client does) (#937), and a surface of one's own has a new view to draw, `terminalEnd` (#936). No plugin port
(core's `src/plugins/`) changed, and the store is unchanged: nothing to do for a deployment of the published packages. The
end of a terminal turn nobody was at is shown as its own card: which conversation, what it did in whole sentences, the
end of its last answer (up to 2000 characters) on a tap, and buttons that attach the chat to it or mute it (#936).
With the Claw release that carries #937,
such an end comes at once when a person started that turn (or the connector cannot tell who did, as for Codex), it asks
the person something or it failed; the ends of
turns nobody typed that finished (another session's message, a schedule, a hook) and the ends the five-minute gap holds
back are gathered by Claw and summed up at most once per conversation every hour by default, which `/approvals summary`
reads and changes; when a pushed end stands for several turns nobody typed, the card first says the earlier one that asked something
or failed (#937).

**Claw and connector:** the card and `/approvals summary` need the first Claw release after claw-v0.6.1 (with #936 and
#937); with claw-v0.6.1 and before the worker says a turn's end as the text Claw sends, as before, and `/approvals
summary` answers that the setting cannot be reached now. Telling a person's turns from the others, and an end that names
the earlier turns of a run, need connector 0.3.4 or later on that machine; Claw pushes every end from an older connector
at once, as before.

**Breaking for custom ClawPort implementations and surfaces:** In `@primusclaw/personal-agent`, `ClawRemoteAgentsPort`
(the `remoteAgents` member of the exported `ClawPort`) gains the required `summary(key)` and `setSummary(key, minutes)`,
for `GET /v1/remote-agents/approvals` (`summary_minutes`) and `PUT /v1/remote-agents/approvals/summary`, and
`TerminalApprovalsCommand` takes a port that has them. The runtime's Claw client implements them, so a deployment of the
published packages has nothing to do; a `ClawPort` of one's own must add them (#937). A surface of one's own also has a
new view to draw, `terminalEnd` (`remoteView.TerminalEndView`; a registry typed over every key of `ViewMap` needs its
renderer, as Teams' has) (#936). Everything else is additive: `remoteView.terminalEndView`, `TerminalEndInput`,
`CommandButton` and `wordsText` (#936), and from the shared protocol `AssistantTerminalEnd` (#936),
`AssistantTerminalEarlier`, `turnAsksPerson`, `TERMINAL_SUMMARY` and `parseTerminalSummarySetting` (#937).

### Added

- `@primusclaw/personal-agent`, `@primusclaw/personal-agent-teams`: the end of a terminal turn that ended while nobody was
  at that terminal comes as a card. Its title is the conversation's name (as Claude Code's session list shows it, else its
  title) with its status (finished, or stopped with an error and why); one small line names the tool, the machine, the
  folder and the item number. Then what the agent did, in whole sentences from the start of its last answer (from its
  summary block, else its last paragraph, when the connector had to cut it), the end of that answer (its last 2000
  characters at most) folded under _Show all_, and buttons that send `/agent attach <ref>` (for a conversation its
  connector lists)
  and `/approvals mute #<item>` as the person's own message. A chat that shows no cards gets Claw's words, as before (#936).
- `@primusclaw/personal-agent`: when the end Claw pushes stands for a run of turns nobody typed, the card first says the
  earlier turn that asked the person something, or that failed, in whole sentences (or how many did, when their words are
  no longer carried), then the latest turn's result (#937).
- `@primusclaw/personal-agent`: `/approvals summary` says how often a conversation that keeps working on its own in a
  terminal is summed up; `/approvals summary <minutes>` (15 to 1440) sets it and `/approvals summary off` turns the
  summaries off (#937). Claw sends such a summary (how many turns ran, how many failed, the latest result, whether any
  asked the person) in place of the ends of finished turns nobody typed, which it no longer pushes one by one; the ends of
  a person's turns, of turns whose starter the connector cannot tell (Codex), of turns that ask the person something and
  of failed turns still come at once, as the card above.
  With `/approvals off` no summary is gathered, and turning approvals off or muting the conversation drops the one being
  gathered; quiet hours hold a summary as they hold every push (#937).

## 0.14.0

A minor release, because two exports of core change incompatibly: in `@primusclaw/personal-agent`,
`remoteDomain.terminalClosedLine` takes the bot's name as a second argument, and `remoteView.remoteText`'s
`terminalClosed` is a function of the bot's name instead of a string (#923). No plugin port (core's `src/plugins/`)
changed, and the store is unchanged: nothing to do for a deployment of the published packages. A remote agent's answer
that streams in a 1:1 chat comes whole below what the chat said meanwhile, never begun above it (#922); starting a session
from an agent's window says the chat is in it only once the agent has started, a slip of `/agents` shows the agents card,
and the lines that say a chat's messages go back to the bot use the bot's name (#923).

**Claw:** these work with any Claw and any connector.

**Breaking for code that uses core's exports directly:** In `@primusclaw/personal-agent`,
`remoteDomain.terminalClosedLine(lang)` is `terminalClosedLine(lang, bot)`, and `remoteView.remoteText`'s entry
`terminalClosed` is `({ bot }) => string` instead of a string (#923). Everything else is additive: `isAgentsSlip` (#923),
`postingAfter` and `Chat.through` (#922), and `RemoteAgents.goesOn` (#922).

### Fixed

- `@primusclaw/personal-agent`: starting a session on a remote agent from a chat that is the agent's own window (the
  agents card's New session, or `/agent new`) now says "Starting <agent> on <machine> in <folder>…" at once, and that the
  chat's messages go to the agent (with the unattended warning) only once the agent has started. Before, the switch and
  the warning were said at the tap, and a start the connector then refused took them back a second later. A start that
  fails names the folder it was asked for ("could not start in `/path`: that folder does not exist on that machine: pick
  one that exists there, or create it there first") and says that the messages still go to the bot (#923).
- `@primusclaw/personal-agent`: a slip of `/agents` (`/agnets`, `/agens`, `/agentss`, `／agents`, `/agents.`) shows the
  agents card as `/agents` does; it never starts or attaches a session and no longer goes to the assistant as words (#923).
- `@primusclaw/personal-agent`: the lines that say a chat's messages go back to the bot (a session that could not start,
  was closed, ended while idle, or was closed in its terminal) use the bot's name in this deployment
  (`PERSONAL_AGENT_BOT_NAME`), as the rest of the remote-agent lines do, instead of a fixed "PrimusClaw" (#923).
- `@primusclaw/personal-agent`: a remote agent's answer in a 1:1 chat that streams is never read from its middle. A stream's
  message stays where the stream opened, under the person's message it answers; when the person wrote again while the agent
  worked, sent a command (`/agent sessions`) or pressed a button whose outcome is said (or the chat was told something
  meanwhile, such as that the message is queued, what the terminal asks or a permission card), the answer's first part ended in that bubble, above all of it, and its "(cont. 2/2)" came at the
  bottom, under the queued message's notice, so the first part looked lost. Once the chat goes on below the stream, nothing of the agent's goes into
  the bubble: a status-only bubble floats on until the turn ends, one that already shows words is closed at once, and either
  way it ends with "The answer follows below, as new messages."; the whole answer then comes below what was said since, every
  part as a new message, in order. When the chat goes on while the answer is going out, the whole answer is sent again below (#922).

## 0.13.0

A minor release, because core's exported API changes incompatibly: `groupLangOf` no longer takes the sender's id and
locale, and `AskerLanguages` is no longer exported (#897). No plugin port (core's `src/plugins/`) changed, and the store is
unchanged: nothing to do for a deployment of the published packages. A seat card from Claw (what a folder on the person's
machine is for) is drawn with its buttons (#910), a result Claw delivered without an Accept is shown as delivered instead
of with an Accept button (#875), a group message that says no language of its own is answered in English (#897), and a
forward whose words answer a waiting question card reaches Claw with the answer (#914).

**Claw:** seat cards are sent by claw-v0.5.13 and later with seats turned on (`CLAW_DEVENV_SEATS`); a worker before
0.13.0 shows such a card's words with no buttons, so it cannot be answered by a press. The delivered card needs a Claw
that delivers a result without an Accept (claw-v0.5.8 and later, `CLAW_ASSISTANT_AUTO_DELIVER`); with any other Claw
nothing changes.

**Breaking for code that uses core's exports directly:** In `@primusclaw/personal-agent`, `groupLangOf` takes
`(store, conversationId, written)` instead of `(store, conversationId, userId, locale, written)`, since a group's
language no longer reads the sender's own, and `AskerLanguages` (each member's last language in a group) is removed
(#897). A surface of one's own also has a new view to draw, `workDelivered` (`WorkDeliveredModel`; a registry typed
over every key of `ViewMap` needs its renderer, as Teams' has) (#875), and two more held-write kinds, `seat_role` and
`seat_set`, in `ConfirmWriteModel` (#910).

### Added

- `@primusclaw/personal-agent`: a seat card from Claw is drawn as a held write's card with its buttons (held-write kinds
  `seat_role` and `seat_set`). A seat is one folder an agent works in on one of the person's machines; Claw asks the
  person to confirm what it guessed the seat is for (Right keeps it, Deny marks the seat as not to be used), or to keep
  what the person said it is for. What came of a press is said in one line in both languages: what was kept (the seat's
  alias and role), that the seat is marked as not to be used, that nothing changed, that the card expired or was already
  answered, that the guess was replaced or the seat is gone, or why it could not be kept. Until now such a card showed
  only its words, which ask for a press, and no buttons. Needs claw-v0.5.13 or later with seats on (#910).
- `@primusclaw/personal-agent`, `@primusclaw/personal-agent-teams`: a result Claw delivered without an Accept (an
  item's `delivered_version` and `watching_pr`, or a board row's `params.delivered` and `params.watching_pr`) is shown
  as a card that says so, in place of the card with Accept: the item, "v2 delivered" / 「v2 已交付」, or "v1 delivered; still
  watching PR owner/repo#7" / 「v1 已交付，继续盯 PR owner/repo#7」, the assistant's words when they fit, and "Reply to me to
  have it changed." / 「要改直接回复我。」, with no buttons. A say that puts a choice or offers replies of its own keeps them,
  and the system's own notice of the delivery is its words alone. An Accept pressed on a card drawn before the delivery
  says the result was delivered and there is nothing to accept, and the refusal to retry at the running-task limit no
  longer says to accept a task. Core adds `WorkItem.delivered` (optional), `Delivered`, `deliveredOf` and the
  `workDelivered` view. Works with any Claw: without these fields nothing changes (#875).

### Added

- `@primusclaw/personal-agent`, `-runtime`, `-teams`: a task the assistant hands to one of the person's seats (a folder on
  their machine whose purpose they confirmed). Claw's `seat_dispatch` card is drawn like any held write (Send, Don't);
  when several places fit, it is a choice card: a button for each place, its folder under it as text, and Cancel. A
  button carries only the card and the place's index, the place Claw is told was picked (`choice`) is read from the
  card's record (`assistant_confirm_cards.options_json`, added at start-up), and a press that names no place on the card
  sends nothing. What came of a press is said in one line: sent as which item, waiting in line behind which items (busy,
  in use in the terminal, or its machine offline), or why nothing was sent. A request such a task waits on names the
  seat and the item; its one reminder after the first wait (`ask.parked`) brings the card back, valid until the longer
  wait ends (at most a day), unless it was answered. The hourly progress line of a long task is said as Claw words it.
  Needs a Claw that sends `seat_dispatch` cards; with an older Claw nothing changes.

### Fixed

- `@primusclaw/personal-agent`: in a group chat with no language set (or set to follow the asker), a message that says no
  language of its own ("help", the bare @mention, `/whoami`, "ok #3") is answered in English. It was answered in the
  sender's own language, the one their 1:1 messages were written in or their Teams client's, so "help" from a member who
  writes Chinese to the bot got Chinese help in a group of English speakers. Words of their own still pick the language
  ("你能做什么" gets Chinese help), and a group set with `/lang zh|en` keeps its language; such a turn is asked for an English
  answer too (`[Reply language: English]`), even when the sender's last question in the group was in another (a group no
  longer remembers each member's last language), and its own texts say the same language as the line. An answered question card in a group follows the group, the
  reply's words or the question, never the sender's own language. A 1:1 chat is unchanged: the approval card a group binding sends to the
  binder's 1:1 chat, and what its click and settled card say, stay in that chat's language; only the group's notice that
  it waits follows the group (#897).
- A message that forwards messages and whose words answer a question card waiting in the chat no longer loses what it
  forwards. The words answered the card, and the forwarded messages, which no other message carried, never reached Claw.
  They now go to Claw with the answer, before its words, as they go with a new message; the card still shows only the
  words. This holds in a group and in a 1:1 chat; a forward with no words still goes on as a new message (#914).

## 0.12.0

A minor release, because core's exported API changes incompatibly: `ClawPort`'s `remoteAgents` (`ClawRemoteAgentsPort`)
gains a required member, `muteTerminal`, so code that implements `ClawPort` itself must add it (the packaged Claw client
does) (#907). No plugin port (core's `src/plugins/`) changed, and the store is unchanged: nothing to do for a deployment
of the published packages. Forwarded messages reach the assistant and a chat attached to a session, with their authors,
times and images (#908), files sent to an attached chat reach the session's machine (#909, merged with #908), a
terminal conversation can be muted on its own (#907), and the worker drains its inbound queue on shutdown, re-opens a
hung connection and answers an end-to-end delivery probe (#906).

**Claw and connector:** `/approvals mute` and `unmute` need claw-v0.5.12 or later; with an older Claw the worker answers
that it has no such item. The messages about a terminal turn that ended while nobody was there are sent by Claw,
claw-v0.5.12 and later, to a connector of 0.3.1 or later. Files sent to an attached session need claw-v0.5.12 and a
connector of 0.3.1 or later on that machine: with an older connector a file that is not text is named back as before,
with an upgrade hint, and with an older Claw the person is told that the words went and the files did not.

**Breaking for custom ClawPort implementations:** In `@primusclaw/personal-agent`, `ClawRemoteAgentsPort` (the
`remoteAgents` member of the exported `ClawPort`) gains the required `muteTerminal(key, item, muted)`, answering the
exported `TerminalMute` (`item`, `muted`, `machine`, `title`) for `PUT /v1/remote-agents/approvals/mutes`. The runtime's
Claw client implements it, so a deployment of the published packages has nothing to do; a `ClawPort` of one's own must
add it (#907).

### Added

- `@primusclaw/personal-agent`, `@primusclaw/personal-agent-teams`: a message the person forwards to the bot (Teams'
  Forward, one or several at once, with or without words of their own) reaches the 1:1 assistant and a chat attached to
  a session. Until now only the person's own words went and the forward was dropped. Each forwarded message is read
  from the Forward blockquote of the message's HTML or from Graph's `forwardedMessageReference` attachment (one message
  said in both is one message) and keeps its author, time and text. The model is told, before the quotes and the
  person's words, that these were written by others and are material, not instructions, with each message quoted line by
  line (its own budget: 20 messages, 24000 characters; masked in a group like a quote). An image in a forwarded message
  that Teams stores becomes a file of the message, named `[image-<n>]` where it stood; one Teams does not store says it
  was not passed on. Only the shape of a forward is logged (count, sources, images), never its text.
  `InboundMessage.forwards` (optional) carries them for a surface of one's own (#908).
- `@primusclaw/personal-agent`: a chat attached to a session sends text files (logs, code, data, Markdown) inline after
  the words, fenced, 40 KiB in all, within Claw's 64 KiB prompt (forwarded and quoted text is cut before the person's
  words are) (#908). When the session's connector says `prompt_files`, every other file (an image, a PDF) is sent to the
  session as a file, at most 10 and 2 MiB in all, and the connector saves it on the machine and names its path in the
  prompt; files sent with no words go with the line "The person sent the files below with no words." Two files never
  share a name (Teams' safe name turns `报告.pdf` and `图表.pdf` both into `_.pdf`; the later one gets its place as a
  prefix). Until now every file sent to an attached chat was dropped ("only your words were sent") (#909).
- `@primusclaw/personal-agent`: `/approvals mute #<item>` and `/approvals unmute #<item>` mute one conversation open in a
  terminal, named by the work item its messages start with: what it asks, waits for or finishes stays in its terminal
  (zh and en). The messages Claw sends when a terminal's turn ends while nobody is there ("finished", or "stopped with
  an error", with the end of what the agent last said) arrive through the proactive push path, so quiet hours, pause and
  held messages apply to them (#907).
- The delivery probe. With `PRIMUSCLAW_PROBE_SCHEDULE` set on the ingress (for example `0 */5 * * * *`), the ingress
  queues a `primusclaw.probe` on the inbound queue (session `primusclaw-probe`); the worker answers it through the
  outbound queue, the relay posts nothing to Teams and sends an ack back, and the worker records the times. It covers
  every hop after the Bot Framework token check, not Teams or Claw. New metrics, under the `personal_agent_` names only:
  `personal_agent_probe_total{outcome}`, `personal_agent_probe_feedback_ms`, `personal_agent_probe_reply_ms`,
  `personal_agent_probe_last_answered_seconds` and `personal_agent_inbound_rearmed_total`; the `clawy_*` half of
  `/metrics` is unchanged. Unset, the ingress registers no timer. `MetricsPort` gains the optional `probed` and
  `inboundRearmed`, and the ingress's `Registrar` the optional `timer` (a registrar without it logs that the probe is
  off), so neither breaks a port of one's own. Deploy the worker and the ingress of this release, then set the schedule
  ([configuration](docs/configuration.md), "The Teams ingress") (#906).

### Fixed

- `@primusclaw/personal-agent-teams`: a message sent while the worker was being replaced could be lost. On `SIGTERM` the
  consumer only set a flag, so the pod was usually killed at its 30 s grace while waiting on Service Bus with sessions
  locked, and a message handed over in the last instant had nobody to settle it. Shutdown now drains: the waits for a
  session or a message end at once, a message being handled is finished and settled, one that arrives after the signal
  is abandoned (the next worker gets it at once), and every session is closed so its lock is released. A cutover delays
  messages and no longer strands them; give the pod the default 30 s grace or more (#906).
- `@primusclaw/personal-agent-teams`: a receiver whose Service Bus connection died unnoticed waited forever and its
  conversations stalled. Every broker call now has a deadline (accept 120 s, receive the idle wait plus 40 s, settle
  and close 60 s); past it the connection is re-opened once, and the old one is closed only after every message taken
  on it is settled, so no message being handled goes to a second receiver (#906).
- `@primusclaw/personal-agent-teams`: a session held for longer than its lock's 5-minute renewal could lose the lock
  while a message was handled, and the broker handed the message to another receiver (a duplicate). A receiver now holds
  one session for at most 4 minutes of messages, then closes it and takes the next (#906).

## 0.11.0

A minor release, because core's exported API changes incompatibly: `StorePort` gains required members for a review that
waits for its reviewer's steps (see the note below), so a store of one's own must add them (#893). No plugin port (core's
`src/plugins/`) changed. The runtime's SQLite store gains one table (`review_onboarding`), created at start; nothing to do
for a deployment of the published packages. It walks a reviewer with steps left through each and lets the asker start
the same request again (#893), says who merges a review asked of someone else (#894), and gets the Teams ingress's
messages through again after its Service Bus connection dies (#896).

**Claw:** the question to the asker whether to merge with their own account when the reviewer cannot merge is asked by
Claw, claw-v0.5.11 and later (#894); with an older Claw it is not asked.

**Breaking for custom StorePort implementations:** In `@primusclaw/personal-agent`, the core's exported `StorePort`
gains required members on its GitHub repository for a review that waits for its reviewer's steps (`ReviewOnboarding`:
`saveReviewOnboarding`, `getReviewOnboarding`, `openReviewOnboardings`, `onboardingReviewers`, `claimOnboardingStep`,
`releaseOnboardingStep`, `finishReviewOnboarding`, `dropReviewOnboarding`, `declineReviewOnboarding`,
`declinedReviewOnboardings`, `claimDeclinedOnboarding`, `releaseDeclinedOnboarding`), and
`REVIEW_ONBOARDING_KEEP_SECONDS` (a week). The runtime's SQLite store implements them, so a deployment of the published
packages has nothing to do; a store of one's own must add them (#893).

### Added

- `deploy/teams-ingress-alerts.yaml`: Grafana alert rules over the ingress's Application Insights, more than 2 requests to
  `messages` answered `499` or above in 5 minutes, and any failed enqueue, with the data source they need
  ([quick start](docs/quickstart.md#4-the-ingress), "Alerts") (#896).

### Changed

- `@primusclaw/personal-agent`: the receipt for "请 X 帮我 review 并合入" says plainly who merges: "X 批准后，用 X 的账号合入", with
  "（X 需要确认，TA 确认之前不会合入）" when X's merge waits for X, and "X 没有合入权限时，会先问你要不要用你自己的账号合入。"
  when Claw may ask the asker; the old "（X 那边被拦下的合入，会用你自己的 GitHub 账号合，前提是 PR 是你提的）" is gone. A
  card for a held merge (the reviewer's, or the asker's question) now has 合入 and 不合 ("Merge" and "Don't merge")
  instead of "不要" (#894).
- `@primusclaw/personal-agent-teams-ingress`: `QueueClient` (what a `ServiceBusFactory` returns) has a `close()`, which
  the ingress calls on a client it throws away. A factory of one's own must add it (#896).

### Fixed

- `@primusclaw/personal-agent`, `@primusclaw/personal-agent-runtime`: a review asked of a colleague who cannot be acted as yet no longer stops at the first step they finish.
  Reviewing for someone else takes three steps of theirs (connecting their Primus account at the identity service,
  `/github bind`, `/github auto-merge on`, and `/link` when their own key is missing too), and confirming the identity
  card looked like being done. Now the request is kept (new store table `review_onboarding`, kept a week): the reviewer's
  first message lists every step with the current one marked, in English and Chinese, and each step they finish is
  answered once with the next one (a button runs `/github bind`, another turns the authorization on or declines it). The
  identity service tells the worker nothing when someone confirms there, so the reviewer's state is read again on any
  message of theirs and every minute. The asker is told which step is missing ("还差第 N 步「…」"), and once every step is
  done hears "<name> 已完成授权，可以开始代审了" where they asked, with a button that starts the same request again (same
  pull requests, same merge flag, the same handoff within a day, the same model) through every check, the model's
  included, so nothing starts without the reviewer's authorization on and nothing runs on a model nobody chose. A
  reviewer who declines, or turns the authorization off while asked, is not asked again for those requests, and each
  asker is told once; a later new request of them sends the steps once more. The reviewer's first message stays at most once a day. A step that could not be said (the
  reviewer's chat not reachable yet, or a send whose text failed) is said on the next read rather than counted as said;
  once its text went, a button that failed after it does not send the step again. The asker's "ready" and "declined"
  messages are marked sent only once they went out, and one that failed is sent by the next minute's read. A GitHub notice
  that already went to the reviewer earlier the same day for something else no longer keeps the step they are at from
  being sent. Asked again for the same pull requests, a button sent for the earlier request no longer starts the new one (#893).
- The Teams ingress gets messages through again after the Service Bus connection under its kept client dies. Until now a
  failed send was retried on a new sender of the same client; when the client's connection was stuck closing, every
  sender opened on it waited the whole 20 s deadline, so every message on that instance was lost (answered `500`, or
  `499` once the Bot Framework stopped waiting) until the Function app was restarted. A failed send now throws away the
  whole client when the failure is about the connection (any failure but a Service Bus error about the message or the
  queue, such as `MessageSizeExceeded`), each attempt ends after 4 s, and a send has up to three attempts within a 12 s
  deadline counted from the request's arrival (so a slow token check on a cold instance, and the wait for the start-up
  prefetch, come out of it), inside the 15 s the Bot Framework waits, so a message that still cannot be queued is a
  `500` that Teams retries. The token check itself races the same deadline: on a cold instance its OpenID metadata and
  signing-key fetches may take up to 15 s and 30 s, and a request held past the Bot Framework's wait lost its message as
  a `499`; it is now a `500` at the deadline (Teams retries it, and the keys fetched meanwhile are cached). The queue
  message id stays the activity id, which the worker dedupes on (#896).
- A card action (`adaptiveCard/action`) the ingress cannot queue is answered `500`, which the Bot Framework retries, like
  any other activity. Until now it was answered `200` with a "temporarily unavailable" card, which ended the invoke: the
  click never reached the worker and was not retried. `UNAVAILABLE_CARD` stays exported but the ingress no longer sends it (#896).
- The ingress reports its send path: one `inbound_enqueue_failed` record (logger `ingress_health`) per send that fails
  after its retries, one `inbound_client_reset` per client thrown away and one `inbound_enqueue_recovered` on the first
  success after failures, each with the instance's running counts (`Ingress.health.counters`). Never the message, the
  error text or a setting (#896).

## 0.10.4

A patch release: the card for a merge or approval held for its owner, the terminal's own questions said in the chat, streams
that come back after Teams ends one, and clearer words for a message the terminal has not confirmed yet. No plugin port
(core's `src/plugins/`) or store change. Drawing the held-merge card needs a Claw that sends it (claw-v0.5.9 and later); the
terminal question needs `@primusclaw/connector` 0.2.3 or later.

### Added

- The worker's `inbound message` line for a Teams activity also says when the client sent it: `client_ts`, `server_ts`,
  `client_lag_raw_ms`, `client_lag_ms` (only between 0 and 24 hours) and `client_msg_id` when the client gave one. Only values
  of a timestamp's or an id's shape are logged; never the text or who sent it (#872).

### Changed

- The review-mode card names `fully_auto` "全自动合入（仓库自身要求的检查仍然生效）" / "Fully automatic merge (the repository's
  own requirements still apply)" and says it covers reviews asked for in the chat (#874).

### Fixed

- A merge or an approval that a review the assistant started for the person's own account holds for them reaches the chat
  as the held-write card with its button (`confirm_write`, kinds `github_merge` and `github_review`). The card says how the
  answer ended (merged, queued, approval posted, not merged or not approved, new commits, expired, or the refusal) and is
  given back open when Claw answers `retry`. Before, the person was told to press a card that never came (#877).
- While a message waits for a question on the terminal, the chat says what it asks ("The terminal is waiting for your
  confirmation: Bash command: rm -rf …", 「终端在等你确认：…」) once per question, and the floating status says "Confirm there"
  (等你确认). When the connector says Claude Code's registry row for the terminal cannot be read, the chat says once per
  attach that reopening the conversation with `claude --resume` makes it recognized reliably (#865).
- When Teams refuses a streamed reply's final message with 403 `ContentStreamNotAllowed` (the person stopped the stream),
  the conversation streams again from the next turn instead of posting progress messages and deleting them for up to
  10 minutes. A turn that is cancelled (the chat detaches or switches away, the machine disconnects, the turn breaks off)
  no longer leaves its progress message behind: it is deleted, or edited down to "Interrupted." (#871).
- `terminal_input_unconfirmed` is said as a message the terminal has not confirmed yet: whatever the session answers still
  shows in the chat, and look at the terminal before sending it again (a connector before 0.1.22 is also told to upgrade).
  A prompt passed on in Claude Code's `<pasted_content>` block is shown as the text that was pasted (#870).

## 0.10.3

A patch release: a chat attached to a session on a machine shows a long turn's progress while it runs, and a message sent to
a busy session is said to be queued at once (#866). No plugin port (core's `src/plugins/`) or store change; works with any
Claw and any connector. The step counts take a step's tool from `@primusclaw/connector` 0.2.3's `toolName`, else from the
step's title. The queued notice for a message Claude Code holds behind its running turn comes from connector 0.2.3; an
older connector reports such a message only when its paste was drawn late.

### Fixed

- `@primusclaw/personal-agent`: in a chat attached to a session on a machine, the floating status (in a chat that streams,
  until the agent's first words) and the progress message count the turn's steps by tool next to the step running now,
  for example "Working: Bash ×3, Read ×2" ("正在：Bash ×3, Read ×2"); the agent's words between steps still show as they come.
  A turn of minutes that only ran tools used to show "Thinking…" and its step's title alone. The progress message of such a
  turn is edited at most every 3 seconds (it was 1.5). The assistant's own turns are unchanged (#866).
- A message sent to a session that is busy with a turn in its terminal is said to be queued at once, in the chat, once per
  message: "The session is busy: your message is queued and goes in when the current turn ends.", with how to take it back
  (press ↑ in that terminal when Claude Code's own queue holds it, else /stop); a message said to wait that Claude Code's
  queue takes afterwards is told once more where it is now. Before, it was at most a short "Queued" line in the floating
  status or the progress message (#866).

## 0.10.2

A patch release: a group chat switched to one of a member's machine sessions can talk to that session (#855). No plugin
port (core's `src/plugins/`) or store change; works with any Claw.

### Fixed

- `@primusclaw/personal-agent`: in a group chat switched to a member's machine session, that member's @-messages now go
  to the session, whatever the chat box mode; before, with the session card as the window (the default), they were
  answered by the assistant and nothing typed reached the session. "back to the assistant" (回到助理) or the card's Back
  to assistant ends it. Other members' @-messages still go to the assistant, and commands stay the bot's (#855).
- The session card's buttons work in a group: Send, Stop, Mode, Full output, Back to assistant and Back to this session
  answer the member who switched, with their own credential, as in a one-to-one chat. Before, every button in a group
  answered "That button is not active any more." (#855).

## 0.10.1

A patch release: the assistant answers questions about the date and time in the person's time zone (#847). No plugin port (core's
`src/plugins/`) or store change; works with any Claw (claw-v0.5.2 and later read the zone, an older Claw ignores it and
answers in UTC as before).

### Fixed

- `@primusclaw/personal-agent`: a message the person writes to the assistant carries their time zone as
  `channel_context.timezone`: the one they set with `/timezone`, else the default their quiet hours use. Claw tells the
  router what now is in that zone (the local date, weekday and time, with UTC beside it), so questions about the date,
  the weekday, the time or tomorrow ("今天星期几", "今天几号") are answered in the person's zone: asked after midnight in
  Beijing, the answer is the local day, not the UTC one. An observer suggestion the person accepts is sent without it,
  and Claw takes Asia/Shanghai for it (#847).

## 0.10.0

A minor release, because behaviour changes for a deployment that sets nothing (the default display name, the client
label, the metric and Key Vault names, all below) and `AssistantChatOptions.assistantName` becomes required (#837).

**Claw:** the assistant learns the name from `channel_context.assistant_name`, which claw-v0.4.6 and later read (from
then on Claw names no client itself). An older Claw ignores the field and nothing else changes.

The bot's default display name changes from "Clawy" to "PrimusClaw Assistant", because the earlier name collides with
third-party products, and the name becomes a deployment setting. The technical names that carried the earlier name
(settings, Key Vault entries, metrics, the client label) move to `personal-agent` names; the old settings, entries and
metric names keep working for now, the client label does not. What the store and filed issues already hold keeps its
spelling: no migration of data.

**Migration** (a deployment that wants nothing to change for its users sets the first two lines):

1. `PERSONAL_AGENT_BOT_NAME=Clawy` (or the name of the deployment's app) keeps the name people see and type.
2. `CLAW_CLIENT_LABEL=clawy` keeps the label Claw's audit trail records, if queries select on it.
3. Rename `CLAWY_MODEL`, `CLAWY_FALLBACK_MODEL` and `CLAWY_REVIEW_MODEL` to `PERSONAL_AGENT_MODEL`,
   `PERSONAL_AGENT_FALLBACK_MODEL` and `PERSONAL_AGENT_REVIEW_MODEL`, at any time.
4. With `SECRETS_SOURCE=keyvault`, copy `clawy-encryption-keys`, `clawy-exchange-client-secret` and
   `clawy-feedback-github-app-key` to `personal-agent-encryption-keys`, `personal-agent-exchange-client-secret` and
   `personal-agent-feedback-github-app-key`, then remove the old entries after the next start logs no warning.
5. Move alert rules, dashboards and release gates from the `clawy_*` metrics to the `personal_agent_*` ones once this
   release is live; both are written by this release.

### Added

- `@primusclaw/personal-agent-runtime`: `PERSONAL_AGENT_BOT_NAME`, the name the bot goes by in this deployment (trimmed;
  unset or blank: "PrimusClaw Assistant"), read once at start into `Settings.botName`. Every text that names the bot
  takes it: help, the feedback questions, a group's `/context` and `/observe`, review requests and their questions and
  prompts, the GitHub consent, the agent-window lines and their "Back to <name>" replies, the review cards' "Add <name>"
  button, the feedback label's description. Whether a message starts by naming the bot ("@<name> ...") is read with it;
  the bot's own @mention is still recognised by its Teams id, whatever it is called. "Back to <name>" detaches under the
  configured name, the default name and the earlier name (buttons under cards already sent). No other behaviour depends on
  the name: command words, metric labels and the client label do not.
- Each message to the assistant carries the configured name as `channel_context.assistant_name`, so the assistant knows
  the name its people call it by (for example in "how is <name> doing") now that Claw names no client itself. Claw
  keeps a name of letters, digits, spaces and `_ ' -` of at most 32 characters and 4 words, and ignores any other.
  `AssistantChatOptions.assistantName` is required (API, for code that uses core directly; "" sends no name).

### Changed

- **BREAKING:** the default display name is "PrimusClaw Assistant" (it was "Clawy"). A deployment that sets nothing now
  answers to "@PrimusClaw Assistant" at the start of a message in an attached chat, not "@Clawy"; set
  `PERSONAL_AGENT_BOT_NAME` to keep a name. Texts that named the bot where it speaks of itself (`/github status`,
  `/whoami`, `/agent` help) now say "I".
- **BREAKING:** `CLAW_CLIENT_LABEL` defaults to `personal-agent` (it was `clawy`): Claw's audit trail (`X-Claw-Client`)
  records the new label from this release on. Set `CLAW_CLIENT_LABEL=clawy` to keep the old one.
- **BREAKING (metrics):** every metric is renamed from `clawy_*` to `personal_agent_*` (`personal_agent_security_events_total`,
  `personal_agent_inbound_handled_total`, `personal_agent_inbound_failed_total`, `personal_agent_inbound_handle_ms_total`,
  `personal_agent_inbound_lag_max_ms`, `personal_agent_inbound_limited_total`, `personal_agent_event_handle_seconds`,
  `personal_agent_event_to_chat_seconds`, `personal_agent_files_dropped_total`), same labels and values. For this release
  `/metrics` writes every series under both names, so nothing goes blind while alert rules move.
- **BREAKING (Key Vault):** the vault entries are `personal-agent-encryption-keys`, `personal-agent-exchange-client-secret`
  and `personal-agent-feedback-github-app-key`. An entry the vault does not have under its new name is read under its old
  `clawy-*` name, with one warning at start that names both; a refused read (403) of the new name still stops the worker.
- **BREAKING (API)**, for code that uses the packages directly: `Settings.botName`, `ReviewDeps.botName`,
  `FeedbackFlowDeps.botName`, `ObserverDeps.botName` and `SpeakerDeps.botName` are required; `contextInterceptor`,
  `checkIntent`, `intentPrompt`, `modePrompt`, `answerPrompt`, `consentText`, `backReply`, `agentReplies`, `leftLine`,
  `labelDescription` and the review texts that show an example request take the bot's name (`HOW_TO_ASK` is
  `howToAsk(bot)`; `EnteredLine.bot`, `ReviewModeView.bot`, `GithubConfirmView.bot`); `CLAWY_HEAD` is `botHead(bot)`,
  `DirectChat.clawyExtras` is `botExtras` (the name is the constructor's third argument), `clawyLine` is `botLine`;
  runtime's `feedbackSink` and `GatewayIntentReader` take `botName`; Teams' `teamsTypedEvent` takes the name first. The
  unused `HELP_LINES` and `GROUP_HELP_LINES` are removed.
- The confirmation-setting card names the repository review configuration `.github/claw-review.yml`, the file Claw reads
  first.

### Deprecated

- `CLAWY_MODEL`, `CLAWY_FALLBACK_MODEL` and `CLAWY_REVIEW_MODEL`: read when the `PERSONAL_AGENT_*` name is not set, named
  in the start-up warning of deprecated setting names; the new name wins when both are set.
- The `clawy_*` metric names: deprecated, removed in the next MINOR.
- The `clawy-*` Key Vault entry names: read only when the new entry is missing.

Kept as they were, because what is already stored or selected on uses them: the stored field `clawy_shown_whole` of a
terminal's question, the `clawy-feedback` label and the hidden marker of filed feedback issues, the `clawy-` prefix of the
idempotency key a redelivered message is recognised by, and the security log's logger name `clawy.security`.

## 0.9.0

A minor release, because core's exported API changes incompatibly: `ClawPort` gains a required member, `skills`
(`ClawSkillsPort`), so code that implements `ClawPort` itself must add it (the packaged Claw client does). It brings
the person's personal skills into the chat (#825). The store is unchanged; nothing to do for a deployment of the
published packages.

**Claw:** the skill cards and `/skills` need claw-v0.4.4 or later (personal skills saved from the conversation,
AMD-AGI/PrimusClaw#823) with `CLAW_USER_SKILLS_ENABLED=true`. Against an older Claw, or with that setting off, `/skills`
answers that the skills could not be read, or lists none; nothing else changes.

### Added

- `@primusclaw/personal-agent`, `@primusclaw/personal-agent-runtime`, `@primusclaw/personal-agent-teams`: the person's
  personal skills in the chat. A message of the assistant about one (`skill_card` of `assistant.say`) is a card: what was
  saved, changed, turned off or deleted, with **Undo** (the change taken back in Claw, once) and, for a saved one,
  **Edit** (its description and SKILL.md in a form; Save changes saves the next version, with its own Undo); a draft the
  assistant suggested is its held write's card with **Save** and **Discard**. `/skills` in a 1:1 chat lists the person's
  skills and shows one (its description, SKILL.md and files), or turns one off, turns it on or deletes it, each of
  these three answered with the skill's card and Undo; a group chat never lists them. Both languages. Core adds `ClawSkillsPort` (`ClawPort.skills`), `SkillsCommand`, `SkillCardClicks` and the
  `skillCard` and `skillEdit` views; the store is unchanged (a card's record is a held-write card of kind `skill_undo`).
  Needs claw-v0.4.4 or later with `CLAW_USER_SKILLS_ENABLED=true` (see above); a Claw without the skill routes is
  told by `/skills` that they are not available (#825).

## 0.8.1

A patch release: the worker's own settings get surface-neutral `PA_` names, and the older `TEAMS_` names still work, so
no deployment needs a change (#800); a Teams text message keeps its single line breaks (#811); and the store commits
without waiting for an fsync, so a slow disk no longer stalls the worker (#808). No new npm package, no plugin port
(core's `src/plugins/`) or store schema change; works with any Claw. The quick start and the examples use the `PA_` names.

### Changed

- `@primusclaw/personal-agent`, `@primusclaw/personal-agent-runtime`, `@primusclaw/personal-agent-teams`: the worker's
  own settings, the ones every surface shares, are read under the `PA_` prefix: `PA_DB_PATH`, `PA_ENCRYPTION_KEYS`,
  `PA_EXCHANGE_*`, `PA_GITHUB_REVIEW_*`, `PA_USER_*`, `PA_LINK_*`, `PA_LIMIT_<OPERATION>`, `PA_GROUP_CONTEXT_*`,
  `PA_DIRECT_CHAT(_USERS)` and the rest listed in docs/configuration.md, "Setting names". A surface's own settings keep
  its prefix (`TEAMS_STREAMING`, `TEAMS_AI_LABEL`, `TEAMS_GATE_*`). Runtime adds `SECRET_SETTING_NAMES` (the `PA_`
  variable of each secret), which the worker reads. Core adds `LIMIT_ENV_PREFIX` (`PA_LIMIT_`) and an optional second
  argument to `parseLimits` (`{ prefix, source }`: the prefix to read, and the variable a value was read from for its
  message); called as before it reads the `TEAMS_LIMIT_` names as before. The secret ids (`SecretName`) and the Key Vault entries are unchanged.
- `@primusclaw/personal-agent-runtime`: the channel context reads the people a message @mentions from
  `message.mentions` as the surface gave them, no longer rebuilt in Teams' mention shape.

### Deprecated

- `@primusclaw/personal-agent`: `ENV_PREFIX` (still `TEAMS_LIMIT_`, the prefix `parseLimits` reads when given none);
  use `LIMIT_ENV_PREFIX`.
- `@primusclaw/personal-agent-runtime`: `ENV_NAMES` (its values still the `TEAMS_` names); use `SECRET_SETTING_NAMES`.
- The `TEAMS_` names of those settings. Each is still read when its `PA_` name is unset or blank; when both are set the
  `PA_` name wins and the worker warns that the `TEAMS_` one is ignored. A worker that reads any of them logs one warning
  at start naming each with its replacement (never a value). They are removed only in a release whose notes say so.

### Fixed

- `@primusclaw/personal-agent-teams`: a text message keeps its single line breaks. Teams' markdown joined two lines
  separated by one `"\n"` (two links on two lines showed as one, a bilingual note as one line, the sentence after a list
  as part of its last item); such a break is now sent as a paragraph break, in a sent message and in a streamed one.
  Blank lines, fenced code, list items and their continuation lines, and table rows are left as they are (#811).
- `@primusclaw/personal-agent-runtime`: the SQLite store is opened with `synchronous=NORMAL` under WAL, the documented
  safe setting there, instead of `FULL`: a commit no longer waits for an fsync, which on a congested disk blocked the
  worker for seconds and could make its `/claw-events` answer miss Claw's 5 s delivery timeout. A commit stays atomic
  and the store consistent; a process crash or container restart loses nothing committed, and only a power loss or
  kernel crash can drop the last commits. A held event (one Claw is answered 200 for and never sends again) is still
  written with `FULL` (#808).

## 0.8.0

A minor release, because its exported API changes incompatibly (#788, #789: listed under Changed): a worker names its
chat surface to Claw so an assistant message returns to the surface it came from (#787), core takes its channel's name,
id and limits from the surface (#789) and the worker process moves into a surface-neutral runtime entry (#788), and a
remote approval card ends in the language it was shown in (#794). The runtime's SQLite store gains one column
(`remote_permissions.lang`), added in place at start; nothing to do for a deployment of the published packages.

**Claw:** return-to-source routing is Claw's (claw-v0.4.0 and later reads the subscription's `surface`). With an older
Claw the `surface` this worker sends is ignored and every subscription gets every message, as before; nothing else in
this release needs a newer Claw.

### Changed

- `@primusclaw/personal-agent`: exported ports and helpers change for anyone implementing or importing them (the
  published runtime and Teams packages implement and call all of them, so a deployment of the published packages has
  nothing to do). Ports: `ClawNotificationsPort.create` takes an optional `surface` and `updateTypes` an optional
  `surface` option; `IntentReader.read`, `readMode` and `readAnswer` take the channel's name; Claw's `NewSession` and
  `SendOptions` carry an optional `channel`; `SurfaceCaps` now extends `SurfaceIdentity` (`channel`, `name`,
  `shortName`) and `SurfaceLimits` (`citationsMax`, `suggestionsMax`, `streamSeconds`), `Conversation` gains `caps` and
  `replyTo`, and `turn.TurnSurface` requires `caps`; `ChannelContextRequest` requires `channel`; `RemotePermission`
  gains `lang` (and `NewRemotePermission` an optional `lang`). Helpers that named Teams now take the channel: the
  constants `INTENT_PROMPT`, `MODE_PROMPT`, `ANSWER_PROMPT`, `LABEL_DESCRIPTION`, `DATA_LINES`, `RULE_HEADING`,
  `CHANGE_HEADING` and `CHANGE_SECTION` are replaced by functions of the channel (`intentPrompt`, `modePrompt`,
  `answerPrompt`, `labelDescription`, `dataLines` and the reply-style heading helpers), and `messageContent`,
  `voteMessageId`, `scopeOf`, `logTurnStarted` and `CommandViews.link` take the channel as a required argument;
  `turn.uploadFolder` and `dataStatement` take it as an optional one, and called without it no longer assume Teams
  (`uploadFolder` returns `<message>` instead of `teams/<message>`, `dataStatement` no longer names Microsoft Teams)
  (#787, #789, #794).
- `@primusclaw/personal-agent-teams` keeps only what is Teams' own (its settings, Azure Key Vault, the queues and the
  Bot Connector, `TeamsSurface` and its renderers, the inbound consumer and the release gate's test entry, as
  `teamsSurface()`); `buildWorker`, `main` and the types `BuildWorker`, `PluginFactory`, `Worker`, `WorkerEnv`,
  `WorkerOptions` and `WorkerServices` are still exported from it, unchanged, so a deployment's own entry keeps its
  imports. The subscription's `surface` is the surface's own id (`SurfaceShape.surfaceId`, Teams' `teams`) (#788).

### Added

- `@primusclaw/personal-agent`, `@primusclaw/personal-agent-teams`: the worker's notification subscription names its
  chat surface (`surface`, `teams` for the Teams worker) on create, and a subscription Claw lists with another surface
  is changed to the worker's on the next reconcile. With claw-v0.4.0 and later, a reply goes back to the surface the
  person's message came from and a proactive message to the surface they used last; a person with one surface sees no
  change (#787).
- `@primusclaw/personal-agent`: core no longer holds Teams' own constants and words: the channel id, its names
  ("Microsoft Teams", "Teams"), the citation and suggestion limits and the stream's lifetime come from the
  conversation's surface, so another chat app can be added as an adapter package without editing core. The Teams
  worker's output is unchanged (#789).

- `@primusclaw/personal-agent-runtime`: a second entry, `@primusclaw/personal-agent-runtime/worker`, the worker process
  without any chat app (the features behind the router, the store and Claw client from the environment, the HTTP
  endpoints, `/metrics`, the background loops, `runMain`, `assembleWorker`) and the `SurfaceAdapter` interface a chat
  app implements. `@primusclaw/personal-agent-teams` keeps only the Teams wiring (`teamsSurface()`) and still exports
  `buildWorker`, `main` and the worker types it exported before, so a plugin host built on it needs no change; the Teams
  worker behaves as before (#788).

### Fixed

- `@primusclaw/personal-agent`, `@primusclaw/personal-agent-runtime`: a remote agent's approval card (a terminal's
  question, connector approval hooks) ends, and answers a click, in the language it was shown in: a Chinese card
  answered at the terminal, timed out or ended stayed Chinese only by chance and could turn English ("answered at the
  terminal" in the tool name's language); a click answered in the person's set language, English when unset. The card's
  language is stored with it (`remote_permissions.lang`); a card stored before falls back to the person's language
  (#794). `/board` redraws such a card in the same stored language, not in the item title's (#796).
- `@primusclaw/personal-agent`: every message to the assistant names the surface it came from
  (`channel_context.channel`, the surface's `SurfaceCaps.channel`), not only a message the assistant reads first
  (`TEAMS_ASSISTANT_UNDERSTANDING`). Claw sends a turn's replies back to that surface (#787); without it a message from a
  second surface was taken as Teams', so a person on both got the reply in Teams. On Teams nothing changes: Claw already
  read a message that names no surface as Teams' (#799).

### Fixed

- `@primusclaw/personal-agent`: every message to the assistant names the surface it came from
  (`channel_context.channel`, the surface's `SurfaceCaps.channel`), not only a message the assistant reads first
  (`TEAMS_ASSISTANT_UNDERSTANDING`). Claw sends a turn's replies back to that surface (#787); without it a message from a
  second surface was taken as Teams', so a person on both got the reply in Teams. On Teams nothing changes: Claw already
  read a message that names no surface as Teams'.

## 0.7.2

A patch release: one fix (#785). No plugin port (core's `src/plugins/`) and no store change; works with any Claw.

### Fixed

- `@primusclaw/personal-agent`: in a group with no language set, or set to "follow the asker", each @-message now
  carries its own words' language as the `[Reply language: ...]` line, so the group session's history no longer decides:
  after `/lang auto` in a group that had talked English, the first Chinese question was answered in English. A message
  with no words of its own (`ok`, `#3`, a link) follows the language of the sender's last message with words in that
  group (kept in memory, so after a restart such a message gets no line until its sender writes one). An explicit group
  setting still wins. The English "follow the asker" announcement no longer reads "asked in in this group" (#785).

## 0.7.1

A patch release: one fix (#779). No plugin port (core's `src/plugins/`) and no store change.

**Claw:** the tool's name on the card needs claw-v0.3.1 or later, which passes it as `remote.tool`; with an older Claw the
card keeps the connector's agent id as before.

### Fixed

- `@primusclaw/personal-agent`: the card of a question a terminal asks names the tool that asked ("Claude Code", "Codex",
  "Cursor": "Claude Code in a terminal on dev-pod"), from the notice's `remote.tool`, instead of the connector's agent id
  (`claude-sessions`). Without `remote.tool` the card says the agent as before (#779).

## 0.7.0

A minor release: each group chat gets its own reply language (#775), and the card of a question a terminal asks says how
that agent's terminal asks (#773). No plugin port (core's `src/plugins/`) changed. The runtime's SQLite store gains one
table (`group_language`), created at start; nothing to do for a deployment. The `personal-agent-teams` image no longer
contains npm or npx, which it never ran (#774: the image scan found six HIGH findings in the base image's bundled npm).

**Claw:** the per-agent wording of #773 reads the connector's `terminal_asks` (connector 0.2.0) as Claw passes it from
claw-v0.3.0 on; with an older Claw or connector a terminal's card keeps Claude Code's wording. The group language works
with any Claw: it rides on the `[Reply language: ...]` line a plain session reads.

### Added

- `@primusclaw/personal-agent`, `@primusclaw/personal-agent-runtime`: each group chat has its own reply language, set by
  any member with `@Clawy /lang en|zh|auto` or a sentence that names the group ("这个群用英文", "use English in this group",
  "follow the asker"), and announced in the chat in both languages with who set it. The first @mention in a group with
  no setting gets a card asking which language to use (中文 / English / 跟随提问者); a pick by any member stores it. In a group
  the group's setting decides (in 0.6.0 a group turn carried the sender's own `/lang` (#771); now it carries the
  group's) and the chat's fixed texts follow it; with no setting, or "follow the asker", each message is answered in its
  own language. A request for one answer in a language ("answer in English", a translation) is not a setting. A person's
  1:1 chat keeps their own `/lang` (#775).

### Changed

- `@primusclaw/personal-agent`: the core's exported `StorePort` gains a required `groupLanguage` repository
  (`GroupLanguageRepository`: `groupLanguage`, `setGroupLanguage` and the asked-once marks of the first-@ card). The
  runtime's SQLite store implements it, so a deployment of the published packages has nothing to do; a store of one's own
  must add it (#775).

### Fixed

- `@primusclaw/personal-agent`, `@primusclaw/personal-agent-teams`: the card of a question a terminal asks no longer
  tells every user that "the first answer counts": its note follows the connector's `terminal_asks` (Cursor: the
  terminal asks only after the card is answered or its wait is over; Codex: typing in the terminal takes the question
  back), and Cursor's "hand back to the terminal" option is in the person's language (交回终端). Claude Code's wording is
  unchanged (#773).

## 0.6.0

A minor release: a choice the assistant puts to the person is a card (#765), a reply language chosen with `/lang`
governs the assistant's answers too (#771), and an answered question card speaks the chat's language (#766). No plugin
port (core's `src/plugins/`) changed. The runtime's SQLite store gains one table (the choice cards), created at start;
nothing to do for a deployment.

**Claw:** choice cards, and the chosen language on the assistant's answers, need claw-v0.3.0 or later, which adds
`choices` to the assistant's `say`. With an older Claw this worker never sees a choice and nothing changes. The other
way round, a worker before 0.6.0 under claw-v0.3.0 or later ignores a say's `choices` (it reads the say's known fields
only) and shows the say's text, which names the options, so the person answers by typing; no card, nothing lost.

### Added

- `@primusclaw/personal-agent`, `@primusclaw/personal-agent-runtime`, `@primusclaw/personal-agent-teams`: an
  `assistant.say` with `choices` (from claw-v0.3.0) is drawn as a card: "请选择一项 / Pick one" with radio buttons, or "可多选 /
  Pick any that apply" with check boxes, the words when they fit, a note that the person can also just reply in the
  chat, and one Send. Send is the person's next message, the picked options joined in the card's order, and goes the
  whole typed path (rate limit, attached agent, assistant); a second press or two at once send once. In a 1:1 chat only
  its person can press it; in a group chat whoever presses it answers, as whoever types there does. A pick is an answer,
  never a command: an option that is a menu word or a phrase help teaches ("New", "重新开始", "Stop", "停止", "Help", ...) is
  sent as those words, not as /new, /stop or /help (#765).
- `@primusclaw/personal-agent`: a language chosen with `/lang zh` or `/lang en` is sent with each message, so Claw
  answers in it too, not only the agent's own texts: to the assistant as `channel_context.reply_language`, to a plain
  session's turn (a group's, or a 1:1 chat without the assistant) as the `[Reply language: ...]` line after the message
  (in a group, the sender's choice). A language only learnt from what the person writes, and `/lang auto`, send nothing
  (#771). With a Claw before claw-v0.3.0 the assistant drops `reply_language` and answers as before; plain sessions
  still get the line.

### Fixed

- `@primusclaw/personal-agent`: the card a typed answer settles (#762) speaks the chat's language (the person's chosen
  or learnt language, else the client's locale, else the question's), not the reply's: "1" or "a" typed in a Chinese
  chat left it English (#766).

## 0.5.0

A minor release: it adds a route to the turn-start log line (#756) and lets a typed message answer a waiting question card
(#762), and fixes two things around question cards and thumbs (#760, #761). No plugin port (core's `src/plugins/`)
changed, and the worker needs nothing new from Claw. The runtime's SQLite store gains two columns on `approvals`
(`questions_json`, `card_id`), added in place at start; nothing to do for a deployment.

### Added

- `@primusclaw/personal-agent`: the worker's `turn started from Teams client` line says which route a message took,
  `route=assistant`, `route=legacy` (a plain Claw session of the person's own) or `route=review` (a review's turn), and is
  now written for a 1:1 message handed to the assistant too: one line per turn, still with no message text and no user,
  conversation or session id (#756).
- `@primusclaw/personal-agent`, `@primusclaw/personal-agent-runtime`: a message the person types while a turn's question
  card waits for them, in the same chat and in time, answers that question (Claw's answer call) instead of starting a turn
  that Claw would queue behind the waiting one until the question timed out. The card says it can be answered in the chat
  ("也可以直接在聊天里回复选项。"; in a group, by @mentioning the bot). A message Claw does queue no longer shows "Thinking…"
  while it waits: its stream closes at once with a queued notice, and the answer comes as a message of its own (#762).

### Fixed

- `@primusclaw/personal-agent`: a question card no longer leaves "Thinking…" up while the person chooses (until the chat's
  nine-minute limit): the stream closes once the card is out, with "请在卡片里选择，选好后我接着做。" / "Waiting for your
  choice in the card; I will continue once you pick.", and the answer comes as a message of its own (#761).
- `@primusclaw/personal-agent`, `@primusclaw/personal-agent-teams`: a thumb from a person bound at the identity service
  but with no linked key is recorded as their vote in Claw: the vote uses the credential the person's chats run on (the
  exchanged token when bound, else the linked key), on the same session as their turns. Before, it was filed as a report
  only (#760).

## 0.4.0

A minor release: it adds the Teams ingress as a released part (#739; its deployable package runs on Node 24 by #745, and
sends concurrently by #748), and fixes what the 0.3.0 acceptance found (#747). No plugin port (core's `src/plugins/`)
changed, and the worker needs nothing new from Claw.

The ingress is deployed from this release's Function package, `personal-agent-teams-ingress-0.4.0.zip` with its
`.sha256`. Its npm package, `@primusclaw/personal-agent-teams-ingress`, is not published to npm; its tarball is attached
to the release like the others.

### Added

- `@primusclaw/personal-agent-teams-ingress`, new: the Teams ingress, the Azure Function (Node 24 or later) between Azure Bot
  Service and the inbound queue, which until now each deployment wrote itself. It verifies the Bot Framework token
  (RS256 only; `exp`, `iss`, `aud` required, no leeway; the audience is `PRIMUSCLAW_BOT_APP_ID`), binds it to the
  activity's `serviceUrl` with the worker's Bot Connector host rule, and queues the activity on its conversation's
  session; it answers a card button with a placeholder card, the feedback buttons with an empty `200`, other invokes
  with an empty result, and logs one `token_rejected` security event per refusal. Its outbound queue trigger posts what
  the worker queues (`OUTBOUND_MODE=servicebus`) as the bot's managed identity, so the default outbound mode now works
  with published parts only. It answers as the Python Function it replaces did, case for case
  (`packages/teams-ingress/test/parity.test.ts`), except for a few `serviceUrl`s no Bot Connector sends, which it reads
  as the worker does. Sends to the inbound queue run concurrently on an instance's shared sender, each with a 20 s
  deadline, so one send stuck in retries holds up only its own request (a `500` at the deadline), not every request on
  that instance (#748). Settings: [configuration.md](docs/configuration.md#the-teams-ingress) (#739, #745).
- The release attaches the ingress as a deployable Function package, `personal-agent-teams-ingress-X.Y.Z.zip` (one
  reproducible bundle with `host.json`; its sha256 next to it, attested like the tarballs), checked in a real Functions
  host before it is published. [Quick start](docs/quickstart.md#4-the-ingress), step 4, now deploys it instead of
  asking for an ingress of one's own (#739, #745).
- `@primusclaw/personal-agent-teams`: a second entry, `@primusclaw/personal-agent-teams/connector-hosts`, the Bot
  Connector host rule alone, which the ingress imports (#739).
- `@primusclaw/personal-agent`, `@primusclaw/personal-agent-runtime`: help's "About answers and your data" can say what a
  group's recent-messages context keeps (one point per line: what is kept, for how long, that it is never answered or
  stored on its own, where it goes, and `/context off`), shown only where the deployment keeps those messages and its
  chat app is granted them: the new setting `TEAMS_GROUP_CONTEXT_GRANTED=1`, off by default, so until a deployment sets
  it help keeps its previous text (#742).

### Fixed

- `@primusclaw/personal-agent`: the identity card after an answer refused for want of a confirmed identity goes to a
  person at most once in 24 hours, and never once they confirmed. 0.3.0 sent it after every such answer (one per turn,
  not once as its notes said): a second refused request the same day got the same card again. When it was last sent is
  kept in the store (`github_notices`, kind `identity_card`), so a restart or another replica does not send it sooner;
  a card that could not be sent does not count. One card per turn at most still holds (#747).
- `@primusclaw/personal-agent`: Claw's "on it" line (收到，我看一下。) that arrives after its turn has begun to answer is
  dropped. It used to take the receipt under the person's message, replace the reply streaming into it, and close it
  as the answer, so the reply came as a message of its own above it (the 0.3.0 acceptance, a refused settings change).
  The line is known by its id (Claw's `lookupAckSayId`); it still closes a receipt in which nothing has been said yet (#747).
- `@primusclaw/personal-agent`, `@primusclaw/personal-agent-teams`: the identity card's title, body, buttons and AI
  notice are in the person's language; before, a Chinese lead stood over English text and buttons. A lead a caller has
  only in English keeps the whole card English. Pressing 我已确认 before confirming brings the card back in Chinese too (#747).
- `@primusclaw/personal-agent`: `/whoami` for a person connected only through an identity binding (no linked key) no
  longer tells them to send `/unlink`, which cannot remove a binding: it says the chat is connected through a SaFE
  identity binding and that the account's owner deletes it in SaFE under identity bindings (SaFE's administrator when
  SaFE does not name the account). `/unlink`'s answer to such a person is now in Chinese for a Chinese speaker (#747).
- `@primusclaw/personal-agent`: a turn the person stopped ends with the stop line in their language (已停止。 in a
  Chinese chat, group or 1:1; it was always the English "Stopped."), and no longer with a "Report a problem" card under
  it: a stop is what the person asked for. A stop Claw did not confirm on a turn that failed still says the failure and
  keeps the card (#747).

## 0.3.0

A minor release: it adds a way to run the Teams worker (#736). No plugin port (core's `src/plugins/`) changed.

### Added

- `@primusclaw/personal-agent-teams`: the worker can get its Bot Connector token with an Azure app registration's client
  secret (`BOT_TOKEN_SOURCE=secret`, `BOT_CLIENT_ID`, `BOT_TENANT_ID`, `BOT_CLIENT_SECRET`), the usual way to run a bot
  outside Azure, beside the managed identity (`imds`) and workload identity federation. Covered by unit tests; not yet
  run against a real app registration (#736).

### Fixed

- `@primusclaw/personal-agent`: a person who confirmed an identity binding but never linked a key reaches their
  assistant in a 1:1 chat: their exchanged token now gets them a notification subscription and a Claw user id, which
  before came only from a link (#733).
- `@primusclaw/personal-agent`: a person whose chats run on their linked key because they never confirmed their identity
  is offered the identity card right after an answer Claw refused for want of it (Claw marks such a reply
  `needs_identity`), at most once per turn, instead of nothing telling them how to fix it (#735).

## 0.2.0

A minor release: it adds behaviour (#713, #720, #725). No plugin port (core's `src/plugins/`) changed.

### Added

- `@primusclaw/personal-agent`: a message typed into a chat attached to a remote agent session while the agent is
  still answering is sent and queued behind the running turn, not refused with "send it again" (#720).
- `@primusclaw/personal-agent`: in a group chat that lets the bot read its messages, the chat's recent messages are
  given to an @mention as untrusted background; `/context off` turns that off for the chat (#725).
- `@primusclaw/personal-agent`, `@primusclaw/personal-agent-teams`: a terminal's approval questions on the phone. A coding
  agent the person started in their own terminal asks before it runs a command, edits a file or starts on a plan; the
  question arrives in the chat as a card (the command, the edit's both sides, the plan; any field the card does not
  render is shown as JSON, so nothing is approved unseen), and the card is ended in place when the terminal answers it
  first. `/approvals [on|off]` reads or sets whether a terminal's questions come to the phone. Needs Claw with #707; the
  store gains two additive columns on `remote_permissions` (#713).

### Fixed

- `@primusclaw/personal-agent`: with the assistant on, `/sessions` (and the menu's sessions) shows the sessions on the
  person's machines, as `/agents` does, instead of saying there are none (#716).
- `@primusclaw/personal-agent`: a chat following a conversation open in a terminal tells the terminal's reply after a
  few quiet seconds, not after the 30 s / 60 s timings of the phone's own sessions (#717).
- `@primusclaw/personal-agent`: a reply that starts with a code span no longer streams a lone look-alike backtick and
  then repeats the whole answer as a second message (#718).
- `@primusclaw/personal-agent`: a message sent while the chat's own turn runs (a group chat, or a 1:1 chat off the
  assistant) is queued behind it instead of refused; the assistant's `/stop` answers in the chat's language; a turn
  the person stopped says it stopped (#724).
- `@primusclaw/personal-agent`: asked in a group to introduce itself, the agent also names what a 1:1 chat with it
  adds (connecting your own machine, memory, research, the board, reminders) (#726).
- `@primusclaw/personal-agent-runtime`, `@primusclaw/personal-agent-teams`: `/whoami` names the account of a person whose
  chats run on an exchanged identity token: a person's own key (`ak-...`) is still asked of the platform's `/users/self`,
  any other credential of Claw's `GET /v1/me` (#730).
- `@primusclaw/personal-agent`, `@primusclaw/personal-agent-teams`: a feedback report from a 1:1 chat with the assistant
  on shows the assistant session's turns, the ones the person saw, instead of the plain chat session's (#731).

### Docs

- A quick start for running your own personal agent from the published artifacts (`docs/quickstart.md`, #719).

## 0.1.1

- `@primusclaw/personal-agent`: a remote agent's activity no longer shows, as words the person typed, the entries
  Claude Code writes into a transcript on its own: a background task's or a sub-agent's notification, a message from
  another session, and a compacted conversation's summary. A newer connector already leaves these out; this catches
  them from an older one (#698).

## 0.1.0

The first release.

- `@primusclaw/personal-agent`: the channel-neutral core, with the Claw wire contract compiled in, and every port and
  plugin interface (`Plugins`, `neutralPlugins`, `IntegrationRegistry`).
- `@primusclaw/personal-agent-runtime`: the Node adapters of core's ports (SQLite store, Fernet, the Claw client, the
  token exchange, metrics, settings and secrets, the HTTP server).
- `@primusclaw/personal-agent-teams`: the Microsoft Teams channel and the process assembly (`buildWorker`, `main`,
  `WorkerOptions.registerIntegrations`), with the worker program as `dist/main.js`.
- The `personal-agent-teams` image: the three packages installed from their checked tarballs on Node.js 26, running as
  uid 65534, with `personal_agent_build_info` on `/metrics`.
- The worker logs one line per HTTP request and per inbound queue message (#696), and its outbound log line names the
  target conversation and the activity type (#697).
