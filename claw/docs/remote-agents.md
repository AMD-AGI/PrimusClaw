<!--
Copyright Advanced Micro Devices, Inc.
SPDX-License-Identifier: MIT
-->

# Remote agents

A remote agent is a program that runs on a user's own machine and dials out to
Claw. A small client there (a connector) tells Claw which agents it can run,
receives commands over one long-lived `text/event-stream`, and posts the events
those agents produce back in batches. Claw relays, stores and audits them. It
does not interpret an agent's output and knows no agent product by name: an
agent's `kind` is a label the connector chooses, and an event's `data` is
whatever the agent said. The user's own clients (a chat bot, a web page) read a
session and send commands through the same API.

The machine opens no inbound port. Everything is an outbound HTTPS request.

Off by default. Set `CLAW_REMOTE_AGENTS_ENABLED=true` on the API (through the
chart's `api.extraEnv`) to create the tables and register the routes. With it
unset the paths do not exist.

The wire contract, limits and parsers are in `packages/protocol/src/remote-agents.ts`.

## Access

Every row belongs to one user, taken from the verified caller. Every read and
write is filtered by it, so another user's id answers `404 not_found`, exactly as
a missing id does. Administrators are ordinary callers here; they cannot read a
user's sessions. A connector acts for the user that owns it, and authenticates with
either of two kinds of credential: the ones the whole API accepts (a key or a
session), or an access token from the identity provider (see
[Connector access tokens](#connector-access-tokens)).

## Connector side

| Route | Purpose |
|---|---|
| `POST /v1/remote-agents/connectors` | Register `{name, version?}`; returns `connector_id`. At most 5 per user. |
| `POST .../connectors/:cid/heartbeat` | Every 30 s: `{version?, agents:[{agent_id, kind, name, capabilities?}], cmd_cursor?, outbox?}`. Replaces the advertised agent list; `cmd_cursor` lets the server forget commands up to it; `outbox` reports the connector's unacknowledged events (see "Replies that do not get through" below). |
| `GET .../connectors/:cid/commands` | The command stream; each `id:` is the connector's `cmd_seq`. On every connect the server sends every command it still holds, in order. It holds a command until a heartbeat's `cmd_cursor` covers it, so a `Last-Event-ID` (or `?after=`) is validated but never skips one: the id of the last frame a client received does not prove it acted on it. A connector skips what it already did, by `cmd_seq` or `cmd_id`. |
| `POST .../connectors/:cid/events` | `{batch_id, events:[{session_id, seq, type, ts, data}]}`. Answers `{acked:{session_id: highest stored seq}, rejected:[{index, session_id, seq, reason}]}`. |
| `POST .../connectors/:cid/commands/:cmd_id/confirm` | Before a connector carries out a command it received late, it asks whether it may. Body (optional): `{received_late?, why?, session_id?}`; `received_late` (default `true`) says the command was already past the live TTL when it reached the connector; `session_id` is the command's session. Answers `{cmd_id, status}`, where `status` is `live` (run it), `session_closed`, `cancelled` (a prompt, and a `cancel` or `close` of its session was queued after it), `expired` (it reached the connector past the live TTL: never one received in time that then waited on the machine) or `gone` (Claw no longer holds it). Closing a session deletes its acting commands, so for one of those the answer is `session_closed` when `session_id` names a closed session of this connector's, and `gone` otherwise. Only `live` may run. A revoked connector gets `401 revoked`, as on every connector-side route. An answer about a command Claw holds is audited (`command.confirmed`, `command.refused_late`); one about an id it does not hold is not. See "A command received late" below. |
| `POST .../connectors/:cid/terminal-sessions` | `{agent_id, ref, cwd, title?}`: the session that carries the approvals one conversation open in a terminal asks for (see [Approvals from terminals](#approvals-from-terminals)). The open one of this connector for `ref` (`200`, `created: false`), else a new one (`201`, `created: true`); `{session_id, created}`. `409 approvals_off` while the owner has them off, `404 agent_not_found` for an agent the machine does not report, `429 rate_limited` past 30 new ones a minute. |
| `POST .../connectors/:cid/revoke` | Revoke one of the caller's connectors, as the user-side `DELETE /v1/remote-agents/connectors/:cid` does (the row stays revoked, its commands go, its sessions close): what `claw-connector logout` calls with a device sign-in, whose access token the user-side route refuses. The token names a user, not a connector, so it may revoke any of that user's connectors. `404 not_found` for a row that is not the caller's or is already revoked. |

Command frames are `event: command` with `data: {v, cmd_id, type, session_id, issued_at, sent_at, ...}`; `issued_at` is when Claw
queued the command, and `sent_at` when the serving replica wrote the frame, on the clock its `ready` (`server_time`) and `ping`
(`t`) frames carry, both in milliseconds.
Delivery is at least once: a connector deduplicates on `cmd_id` (or skips `cmd_seq` values it has handled). Types: `session.new`
(`agent_id`, `cwd`, `mode`, and `resume_ref` when the user chose an existing session), `prompt` (`text`), `cancel`, `set_mode` (`mode_id`),
`resume`, `close`, `decision` (`action_id`, `option_id`, `by`), `withdraw`. Nothing else is ever sent. `withdraw` takes back the prompts
that have not started (waiting for a terminal, or queued behind a running turn) and touches nothing that runs: no Escape, no cancel,
no permission answered. A connector that understands it says `withdraw: true` in the agent's capabilities; a client sends it only
then (an older connector drops it unread), for example when a chat lets a session go while its message still waits.

Events are stored once per `(session_id, seq)`; a repeat is ignored and a gap is
allowed. A malformed event is refused alone and named in `rejected`, so one bad
event cannot block the good ones behind it; retrying a rejected event cannot help.
One event's `data` is at most 64 KB, and a request body at most the API's 4 MiB
limit. Credentials in `data` are masked before storage, and a character
PostgreSQL cannot store (U+0000, an unpaired surrogate) is replaced by U+FFFD, in
keys and values. An event the database still refuses for its content is refused
alone, as `unstorable`, and the rest of its batch is stored.

Special event types: `permissionRequest` (`data.actionId`, `data.options[].optionId`),
`permission_resolved` (`data.actionId`, `data.optionId`, `data.by`), and
`session_closed`. They are audited, and `permissionRequest` is what a decision is
checked against.

The connector in this repository names the prompt a turn ends: `turn_end` carries `data.cmd_seq` and
`data.cmd_id`, the `cmd_seq` (the frame's `id:`) and `cmd_id` of the `prompt` command that started the turn, both
`null` for the end a `cancel` posts when no turn was running. A prompt that never runs gets no `turn_end`; it is
refused by name instead, as `command_rejected` (`data.type: "prompt"`, `data.cmd_id`, `data.cmd_seq`,
`data.reason`), and the prompts a `cancel` drops from the queue are refused this way with `reason: "cancelled"` (those a `withdraw`
takes back with `reason: "withdrawn"`).
Claw matches on `cmd_seq`: a `cmd_id` may be a client's `Idempotency-Key`, which the credential masking of
events can change, and a number it never does. A connector from before this change sends neither in `turn_end`,
and its dropped prompts are not refused.

A connector that types into a terminal adds `data.folded: true` to the `turn_end` of a message that went into the turn
of an earlier message sent from there: the reply is that earlier one's, so a client shows nothing for this end rather
than "no output". To the `turn_end` of the message whose turn took others in (or of one taken into a turn already
running) it adds `data.whole_reply: true`: all the text of that turn is the reply, not only the last piece after its tool
calls. After a restart of the connector, the messages typed behind the first one end `connector_restarted` with
`folded: true` too: the first one's end says it for all. Its `cancel` may also send no key, when the turn running in the terminal is not the client's own: it
then answers `command_rejected` with `data.type: "cancel"`, `data.reason: "terminal_not_interrupted"`, and the prompts
already submitted there keep their own `turn_end`s. Claw stores and relays these fields as they are; a client that knows none of them
ignores them.

A turn the agent takes by itself, with no prompt running (the agent answering a command it put in the background, once
that command finished), is streamed as any turn's updates are, and from connector 0.3.3 on it ends with a `turn_end`
that names no prompt: `cmd_seq` and `cmd_id` `null`, `agent_initiated: true`, and `ended_by` (`result`: the usage the
agent reports at the end of its model turn; `quiet`; `prompt`: a prompt started; `adapter_exited`). A `cancel` stops such
a turn and posts its usual end naming no prompt instead; a prompt that starts while a permission request of that turn
waits takes the turn over and no end of it is posted. In a conversation the connector types into its terminal the turn is
read from the transcript: it opens with Claude Code's notification that background work is over, and ends with the end the
transcript records (`result`, `stopReason: "cancelled"` when it was stopped there) or, when a failed turn left none, with
the terminal idle (`quiet`). Only work started in the turn of a message sent from here counts: a turn that answers what the
person at the terminal started has no end, as their own turns have none, and a message taken into such a turn has its one
end (`whole_reply`). A `cancel` presses no key for such a turn there, and its end still comes. Claw ends no prompt with
it; for a seat's task it says that turn's answer once as a late word of the task whose turn ended before it. An older connector never ends such a turn:
Claw reads a session as working for at most five minutes after its last event (35 while a tool call of that turn is
still running: started, and no update of it says `completed` or `failed`) when every prompt it sent there has a
`turn_end` (or a refusal) naming its `cmd_seq`. The match is by number, not by order: Claw records a prompt when it
queues it, which can be before the end of the turn the prompt waits behind.

After a restart the connector ends a turn its previous run left running with `turn_end`
`{"stopReason": "error", "error": "connector_restarted"}` (naming its prompt), or carries it on under the same prompt
when the agent was waiting for a permission (it asks again; that prompt's own `turn_end` ends it). Each session used
lately then gets one `session_recovered` (`data.interrupted`, `data.continuing`, and `data.cmd_id`/`data.cmd_seq` of the
turn when there was one). Claw stores and relays it like any other event.

### Continuing a session that already exists

A connector may offer sessions that already exist on its machine instead of (or beside) starting new ones. Claw does not
model that: the agent's `capabilities` (at most 4 KB, replaced by every heartbeat) may carry `resumable`, a list that only the
connector and the user's client understand, and a client that wants one of them sends `POST /v1/remote-agents/sessions` with
`resume_ref`, an opaque string of 1 to 128 printable characters that Claw forwards unread in the `session.new` command and
records in the audit trail. The connector decides what it means and refuses what it cannot honour (the session is then
closed with a `reason`); an agent that does not offer existing sessions closes the session with `resume_not_supported` rather
than start a new conversation.

The convention the connector in this repository uses for `resumable`, at most twelve entries, those a terminal has open or the
connector holds first, then the newest:
`[{ref, title, cwd, updated_at, state}]` with `ref` the value to send back as `resume_ref`, `updated_at` in seconds since the
epoch, and `state` one of `idle`, `live` (something else has it open: not offered for takeover; a session for it is opened
read-only, see below), `attached` (this connector already holds it) or `unknown` (the connector cannot tell, for one a Claude Code whose registry row it cannot read may have open); a `live` entry may add `activity`
(`working`, `waiting` for the person at that terminal, or `idle`) and, with `waiting`, `waiting_for` (a short phrase in the
agent's words), and says `one_shot: true` when no terminal has it (a run of a single prompt, a background session; those come
last). `devenv_list` shows `activity` as `terminal_state` and `waiting_for` only with `detail: "activity"`.

An agent whose connector can do that says `watch_live: true` in its capabilities. A session the connector opens to
watch a conversation that a terminal on that machine has open is read-only: its
`session_started` (and `session_resumed`) carries `read_only: true`, and so does every event it sends. The API reads that
mark from the session's newest `session_started`/`session_resumed`: `GET .../sessions` and `GET .../sessions/:id` answer
`read_only`, every frame of its event stream (and of `?mode=replay`) carries `read_only: true` next to `data`, and
`prompt`, `set_mode` and `decision` are refused with 409 `session_read_only` before anything is queued (`cancel`, `resume`
and `close` are not). The connector refuses them as well (`read_only_live_session`).

A connector may also type what is sent into the terminal that has such a conversation open (the connector in this repository
does when that terminal is a tmux pane of its user's: `connector/README.md`). It then says `terminal_input: true` in the agent's
capabilities and `input: "terminal"` on the `live` entry, and the session it opens for it is not read-only: its `session_started`
carries `live_terminal: true` and `input: "terminal"` instead of `read_only`, so Claw relays `prompt` (and `cancel`) as for any
session. While the terminal is busy the connector may send `terminal_input_queued` (`data.reason`, `data.cmd_seq`); Claw stores and
relays it like any other event. `devenv_list` shows such a conversation with `typed_into_terminal: true` instead of `read_only`, and
`devenv_send` may send to it.

`POST /v1/remote-agents/sessions` also takes `takeover: true` next to a `resume_ref` (400 `takeover_needs_resume_ref` without
one, 400 `invalid_takeover` when it is not a boolean): the person confirmed that whatever holds that conversation open on the
machine is to be ended so that this session continues it. Claw forwards it in `session.new` and records it in the
`session.created` audit row; it does not interpret it. Because it ends a process, it is a live command: the `session.new` carries `takeover_until` (now + the live-command TTL) and is dropped, like a `prompt`, when nobody collects it within that TTL; the connector refuses one past its deadline (`takeover_expired`). A connector that can do this says `takeover: true` in the agent's
capabilities; one that cannot ignores the field, and the session is watched read-only as above.

### Approvals from terminals

A coding agent its person started in their own terminal (not through Claw) asks there before it runs a command, edits a file, leaves
plan mode or puts a multiple-choice question. A connector whose hook sees such a prompt opens one session per terminal conversation
with `POST .../connectors/:cid/terminal-sessions` (`ref` is the agent's own conversation id) and posts each prompt on it as a
`permissionRequest` whose `data.origin` is `terminal_hook`, with the options the terminal offers. The owner answers it as any other,
with `POST .../sessions/:id/decisions`. The terminal keeps its own prompt: whichever answer comes first is the one the agent takes,
and the connector posts `permission_resolved` with `data.by` saying who answered (`terminal`, the phone, or `timeout`, `session_end`,
`connector_restart` when nobody did). The session's `session_started` names the conversation (`origin`, `ref`, `title`, `cwd`) and is not
`read_only`: a decision must reach it.

Such a session (`origin: "terminal_hook"` in the session list) is not one the user opened. It takes a `decision` and a `close`, and
refuses everything else (`409 terminal_hook_session`): the conversation belongs to the person at the terminal. It does not count
against the open-session limit, is never closed to make room for one, and is not one the assistant lists, attaches a chat to, or sends
work to. Closing it from a client only stops the cards; the next prompt of that conversation opens a new one.

Each conversation that asks is an item on the owner's list (`origin: "terminal"`, titled with the machine, the agent and the
conversation). A request puts it in front of them and is said once, with its options as `remote.ask` on the `assistant.say` so a
channel shows them as buttons. A terminal's `remote.ask` also carries `origin: "terminal"`, the request's `kind` and its `input` whole
(the command, the edit, the plan, the question; with `question_index` and `question_count` for one question of several), and where it
asks: the conversation's `title` and the request's `cwd` (the session's when it names none): what the
person approves is all of what will run. One whose `input` is over 16 KB as JSON goes without it and offers only the options that
refuse; one left with nothing to choose is said in words, to be answered in the terminal. An answer from the phone takes the item back
silently. One from the terminal, or a request that stopped waiting (`timeout`, `session_end`, `connector_restart`), after its card
went out is said once more as `remote.kind: "resolved"` with `remote.resolved: {action_id, by}`, so a channel that shows that card marks
it in place (its text is one line for a channel that does not); a request asked and answered before Claw put it to anyone is never
said. More than five requests of one conversation within a minute are not said one by one: one message a minute says how many wait. A conversation whose request was put
to its owner this way is left out of the "waiting for a minute" notice for terminals (below), which would only repeat it.

The owner turns all of this off (and on) with `PUT /v1/remote-agents/approvals`; while it is off a connector that asks is told
`approvals_off`, opens nothing, and leaves the prompt to the terminal, and a session already open puts nothing more to them.

## Whether a session asks before it acts

Whether an agent asks the user before it writes a file or runs a command is the machine owner's choice,
made in the connector's own configuration; nothing Claw sends can change it. Claw does not interpret what the
connector reports about it, and relays it unchanged (an agent's `capabilities`, and an event's `data`, are opaque to
the API). The connector in this repository reports these keys, none of which names a product:

| Where | Key | Meaning |
|---|---|---|
| an agent's `capabilities` | `unattended` | Its sessions start in a mode that does not ask before a write or a command. |
| an agent's `capabilities` | `unattended_allowed` | A client may switch this agent to such a mode (`set_mode`). Where it is `false` the connector refuses the switch (`command_rejected`, `mode_not_allowed`). |
| `session_started`, `session_resumed`, `mode_update` event `data` | `unattended` | This session, as it is now, does not ask. It is also `true` when the agent has said it will not ask, whatever its mode is called. |
| `data.modes[]` of `session_started` and `session_resumed` | `unattended` | Selecting this mode makes the session unattended. |

A client should show `unattended` wherever it shows a session's mode, so nobody is surprised that nothing asks. The keys are
absent from a connector that predates them: a client treats absent as unknown, not as "asks".

**Health.** In connectors newer than 0.1.5 every agent's `capabilities` also carries `health`: `{checked_at, problems: [{code, severity, scope,
detail, fix}]}`, what the connector's own checks (`claw-connector doctor`) found with the environment its agents get, re-checked
every 15 minutes and when `doctor` signals the connector. `scope` is `agent` (about this agent) or `machine` (repeated in every agent of the
connector; a client shows it once per machine). `severity` is `fail` (sessions will not work until it is fixed) or `warn`.
`detail` and `fix` are English lines for a client that does not know the `code`; `fix` is a command or edit for the machine.
The codes: `node_too_old`, `agent_cli_missing`, `agent_not_signed_in`, `root_missing`, `root_not_writable`, `proxy_mismatch`,
`proxy_invalid`, `no_service`, `linger_off`, `keepalive_not_scheduled`, `connector_upgrade_blocked` and `connector_upgrade_failed` (below) (and from `doctor` alone: `claw_unreachable`, `claw_tls_untrusted`, `service_path_missing`, `config_invalid`, `not_signed_in`, `needs_login`). An empty `problems` means the checks passed; an absent
`health` means unknown (an older connector, or the first check not done yet). `devenv_list` relays the problems to the assistant.

## Connector access tokens

Beside a key or a session, the five connector-side routes (the table above)
accept `Authorization: Bearer <access token>`: an RFC 9068 JWT that the identity
provider issued to this API for a connector. It is verified with the shared
[identity client](identity-client.md), which must be on (`IDENTITY_CLIENT_ENABLED`),
and it is on only while `CLAW_REMOTE_AGENTS_ENABLED` is. With either off, a token is
just an unknown credential and nothing changes.

A token is accepted only if all of these hold, and is refused for exactly the one
that does not (`401 invalid_token`, naming the reason, or `403 insufficient_scope`):

| Check | |
|---|---|
| Signature | RS256 or ES256, by a key the issuer currently publishes |
| `iss` | the configured issuer |
| `aud` | `claw-api` (`CLAW_CONNECTOR_TOKEN_AUDIENCE`) |
| `typ` | `at+jwt` |
| `exp`, `nbf` | the token is current |
| `scope` | contains `claw.connector` |
| `sub` | a non-empty subject, which becomes the owner |

The caller is the token's `sub` with the `default` role only, whatever roles or
groups the token carries.

**`sub` must be the same user id the user's own clients resolve to.** Every
remote-agents row is owned by the caller's id. A person's own clients (a session cookie,
an `ak-` key, a BYOK key) are owned by the id Claw's own authentication produces for
them, so an identity provider has to issue the connector's token with that id as `sub`.
If it issues some other subject (an opaque UUID where Claw has a user name, say), the
connector registers and shows online, but that person's `GET /v1/remote-agents/connectors`
is empty and `POST /v1/remote-agents/sessions` with its id is `404 not_found`, with no
error naming the cause. Claw has no second source for the user's id, so it cannot detect
the mismatch itself; it logs the id every connector is filed under at registration
(`remote_agents.connector_registered`, with `owner` and `credential`), for an operator to
compare with the id of the person's own session.

**It authenticates on those five routes and nowhere else.** On the user-side
routes, and on every other route of the API, a token is not a credential: the
request is answered as one with no credential (with the identity provider's
access-token credential switched on, `CLAW_IDENTITY_TOKEN_AUTH_ENABLED`, it is
judged by that path instead and refused for its scope, `403 insufficient_scope`;
see [identity-client.md](identity-client.md#access-tokens-as-an-api-credential)). The user side of this module also
refuses a connector token itself (`403 connector_token_not_accepted`), so a change
to what the global hook accepts cannot let a connector read a session or issue a
command.

**Revocation.** A token is checked locally, so a revoked grant is honoured until its
token expires (minutes). Set `CLAW_CONNECTOR_TOKEN_INTROSPECT=true` to also ask the
provider, on each request, whether the token is still active; a revoked grant is then
refused within `CLAW_CONNECTOR_TOKEN_INTROSPECT_MAX_AGE_SECONDS` (5 by default) on every
replica. The identity client keeps an answer for `IDENTITY_INTROSPECTION_CACHE_SECONDS`
(30) for every caller; a connector token is judged by none older than this. A provider
that cannot be asked is `503`, never a yes, unless the client still holds an active
answer for the token inside its stale window (`IDENTITY_STALE_IF_ERROR_SECONDS`).

**An open command stream** is authenticated once, when it opens, so it also ends with
its token: at the token's `exp` the server sends `event: token_expired` (no `id`) and
closes, and the connector reconnects with a fresh token. With introspection on, the
stream is re-checked about as often as a ping, and a grant revoked in the meantime
ends it with `event: revoked`, as a revoked connector does. A provider that cannot be
asked does not cut a stream that was already authenticated; the token's expiry still
bounds it. A stream opened with a key or a session has no such end.

| Variable | Default | Meaning |
|---|---|---|
| `CLAW_CONNECTOR_TOKEN_AUDIENCE` | `claw-api` | The `aud` a token must name |
| `CLAW_CONNECTOR_TOKEN_INTROSPECT` | off | Ask the provider on each request whether the token is still active |
| `CLAW_CONNECTOR_TOKEN_INTROSPECT_MAX_AGE_SECONDS` | `5` | The oldest provider answer a connector token is judged by (0: ask every time; 0..300) |

The audit trail records, in `detail.credential`, how the caller was authenticated
for the connector-side actions it keeps (`connector.registered`,
`permission.requested`, `permission.resolved`): `connector_token`, `api_key`,
`cookie` or `x_api_key`.

## Pairing a machine with a one-time code

The first connection of a machine needs no sign-in on it. The person asks their own client (a chat client: "连接我的开发环境", or the
router's `devenv_pair` tool, or `devenv_list` itself when the person has no machine yet: its `connect_a_machine` is then this
pairing command; both only in a turn answering the person's own message, recently, whether it came signed in or with their key, as this route accepts any authenticated user); the client calls `POST /v1/remote-agents/pairings` as that person and shows the answer's `command`:

```
npm install -g --no-update-notifier @primusclaw/connector@latest && claw-connector pair ABCD-EFGH-JKMN --server https://claw.example.com/claw-api
```

Running it on the machine is the approval. `claw-connector pair` posts `{code, name}` to `POST /v1/remote-agents/pairings/claim`,
which is anonymous (the code is the credential), writes `agents.toml` if there is none (the agents found on the machine, working in
the folder the command was run in), saves the answer's grant (mode 0600) and starts the connector as a service.

A machine whose name nobody chose (no `--name`, no `agents.toml`: the hostname) also sends `alternate_name`, the hostname and the
folder (or the user, in the home directory). When another live machine of the person's already has the hostname (case aside), the
claim pairs it under the alternate, numbered (`-2`, ...) if that is taken too, and answers the name in `data.name`; the connector
writes that name into `agents.toml`. `GET /v1/remote-agents/connectors` says of each machine whether it was paired (`paired`):
connecting it again is a new pairing command, not `claw-connector login`.

When every machine of the person's is offline, `devenv_list` carries `connect_a_machine` with `all_offline: true`: its `text` is
one line that brings the offline machine back (`claw-connector service install` on it), then the pairing command for a new one (or,
where the turn may not pair, the setup commands), and the router gives it as it is, in one reply.

- **Code**: 12 characters of Crockford base32 (60 bits), shown as `XXXX-XXXX-XXXX`; case, dashes and O/I/L-for-0/1 do not matter.
  Good for 10 minutes and one claim; a person has at most 3 live, and a new one retires the oldest. Only its SHA-256 is stored
  (`claw_remote_pairings`). A wrong, expired, retired and used code all get the same `400 invalid_code`. At most 6 codes a minute
  per person, by any route (the HTTP route and the assistant's `devenv_pair`; counted from the audit trail). Wrong claims are
  throttled per caller: the whole `X-Forwarded-For` chain as received together with the socket address (behind the ingress the
  socket address alone is the ingress's, shared by everyone, and the first entry alone is the caller's say; the chain ends with the
  address the proxy saw). 10 a minute, only failures count, so nobody's wrong codes lock out a right one. What
  a flood of made-up keys can spend is bounded apart from the keys: at most 10,000 callers are remembered (oldest first out), and at
  most 4 claims reach the database at once with 64 waiting; beyond that `503 busy`, which passes with the flood. Without `CLAW_PUBLIC_URL` there is no command to give: `503 pairing_unavailable`.
- **Grant**: `cpg_` and 43 base64url characters, stored as its SHA-256 (`claw_remote_grants`). The global auth hook judges a
  `Bearer cpg_...` before every other credential path, so it never reaches SaFE or the identity provider. It authenticates as the
  person, with the `default` role, on the connector-side routes and nowhere else (anything else: `403 connector_grant_not_accepted`).
  Before it has registered, it reaches no existing connector (only registration). Its registration binds it to that connector, in
  the registration's own transaction: from then on another connector id is `403 connector_grant_mismatch`, and once that connector
  is revoked (`/agent off`, `claw-connector logout`, `DELETE /v1/remote-agents/connectors/:cid`), or its row is gone, every request
  is `401 revoked`, which stops the connector for good.
- **What a grant's registration replaces**: only its own row. Unlike a key or a device sign-in, a grant never revokes another row
  of the owner's that has the same name (#395's replacement of a stale same-name row does not apply to it). Bound already, it may
  register again (lost local state) only under its own row's name, and that row is replaced; another name is
  `403 connector_grant_name_mismatch`, so the name the owner was told to `/agent off` is always the grant's. A grant that never
  registered is refused an hour after its claim and then deleted.
- **Telling the owner**: the first registration under a grant tells the owner once, through their assistant, that the machine is
  paired and how to disconnect it if they did not run the command themselves.
- **Audit**: `pairing.created`, `pairing.claimed` (with the grant id and the name the machine gave), and the registration's
  `connector.registered` with `credential: connector_grant`.

## Keepalive and presence

The server sends `event: ping` every 25 s on the command stream (it carries no `id`,
so it is never a resume position; the stream's `ready` says the interval as `ping_ms`)
and a `: keepalive` comment on a reading stream.
A gateway that closes a connection after 180 s of silence therefore never sees one.
A connector that receives no byte for 75 s should drop the stream and reconnect
with backoff.

**A Claw release.** An API replica that receives SIGTERM sends `event: reconnect`
(`data: {"connector_id": ...}`, no `id`) on every command stream it holds, then ends
them. A connector reconnects at once on that frame, without its backoff and without
waiting for the response to end. The server keeps such a connector online while it
does (the stream ended with `stream_end_reason` `restart` still counts as seen), so a
rolling update records no offline transition; one that does not reconnect is offline
once the online window below has passed.

A connector is **online** while its command stream is open and its last heartbeat is
at most 90 s old; a closed stream is offline at once (except after `event: reconnect`,
above). A newer stream for the same
connector replaces the older, which receives `event: superseded` and ends. When a
connector is revoked its stream receives `event: revoked` and ends, and every
connector-side route answers `401 revoked`.

**Replies that do not get through.** Every heartbeat carries the connector's account of its
event outbox, `outbox: {pending, oldest_age_ms, failures, failing_ms, last_error, sessions}`:
how many events wait to be acknowledged, how long the oldest has waited, how many posts in a
row failed and for how long, how the last one failed (`http_<status>`, `network` or
`error`), and up to 20 sessions with events waiting (`{session_id, pending, oldest_age_ms}`,
the longest waiting first). The server also counts, per connector, the event batches it
answered with a 5xx. Both go to `claw_remote_delivery_health`, written after the answer
(never holding up the heartbeat or the batch), at most four writes at a time per replica. A
malformed report is ignored; it never fails the heartbeat, and a connector that sends none is
judged on the server's count alone.

Every 15 s one API replica (an advisory lock picks it) holds each connector as delivering or
stalled. Stalled: the connector's fresh report says its posts have failed for 2 minutes
while events wait, or the server has answered its posts with a 5xx for 2 minutes and still
does. When the assistant is on, the owner is told once, through their assistant, that the
replies from the sessions on that machine are delayed and being retried (with how many wait
and for how long, when the connector reported it), and told once more when a batch from it
is stored again, or its fresh report says nothing waits any more, and nothing has failed on
either side since (a clean report with events still waiting is not enough: a connector
restarted mid-stall reports no failure while its backlog still waits). A notice counts as
told only once the assistant has it; until then a later sweep tries again, and its key keeps
it from being said twice. A connector that goes offline while stalled is told nothing more
here; presence, below, reports that it went. The same rows feed the `claw_delivery_*` and
`claw_remote_connector_*` metrics, which the chart's alert rules read
(`prometheusRule.enabled`, `claw/deploy/charts/claw/alerts/delivery.rules.yaml`).

**Presence over time.** Every 15 s one API replica (an advisory lock picks it) compares
each connector with the presence it last recorded and writes every change it sees to
`claw_remote_connector_transitions`. `GET /v1/remote-agents/connectors` gives each
connector `last_seen_at` (its last heartbeat or stream activity) and, while offline,
`offline_since` (when it was last seen before it went) and `offline_reason`:
`auth_expired` when the server ended its last stream because its token expired or its
grant was revoked, `no_heartbeat` otherwise.

When the assistant is on, a connector that stays offline for 5 minutes, counted from when
the sweep first found it offline, is reported once to its owner through their assistant:
when it was last seen, why it went, and the command that brings it back
(`claw-connector service install`, after `claw-connector login` when its sign-in ran out). When it
comes back after that, the owner is told once that it has. Short breaks (a Claw release
cuts every stream for a few seconds) and a Claw outage (the sweep is down with it) are
never reported. Nothing is said about a connector its owner revoked, one replaced by an
online connector of the same name, or one that was already offline when presence was
first recorded for it. Transitions are kept as long as closed sessions are (Retention).

**A terminal that waits for its person.** A connector reports what each conversation a terminal
holds open is doing there (`capabilities.resumable`, `state: "live"`, `activity`: `working`,
`waiting`, `idle`, and with `waiting` its `waiting_for`). On the same 15 s sweep, a conversation
that has been `waiting` for a minute, counted from when the sweep first saw it wait, on a machine
that is online, is said once to its owner through their assistant: the machine, the agent, what it
waits for and the conversation's title. Someone at that terminal answers within the minute and is
never told; working and finishing in a terminal are never pushed (the person there sees them). The
episode ends when the conversation stops waiting or its machine goes offline, and a later wait is
told again once (`claw_remote_terminal_waits`). A conversation whose request its hook already put to the
owner as a card (see [Approvals from terminals](#approvals-from-terminals)), not yet answered, is not told
this way: the card said it.

## User side

| Route | Purpose |
|---|---|
| `GET /v1/remote-agents/setup` | How to connect a machine to this server: the npm package, the exact commands with this deployment's addresses, the minimum and recommended connector versions, and the same as a short text in English and Chinese (`remote-agents/setup.ts`). |
| `GET /v1/remote-agents/connectors` | The caller's connectors, with `online`, `last_seen_at`, `offline_since`, `offline_reason`, `version_status` (and `upgrade_command` below the recommended version) and their agents. The conversations the caller hid are left out of each agent's `capabilities.resumable` and counted in `capabilities.hidden_count`; `?hidden=include` lists them too, marked `hidden: true`. |
| `POST .../connectors/:cid/hidden` | `{refs: [...], hidden: true\|false}` (1–50 conversation refs): hide conversations of that machine from the caller's lists, or show them again. Nothing on the machine changes. Only a conversation the machine reports now may be hidden, never one a process has open (`live`) or a session holds (`attached`): those come back in `refused` (`live`, `unknown_conversation`) and stay listed; a hidden conversation a process opens again is listed while it is open. Answers `{changed, refused}`; 404 for a machine that is not the caller's or was revoked. |
| `DELETE .../connectors/:cid` | Revoke: drops its queued commands and closes its sessions, each with a `session_closed {reason: "connector_revoked", by: "claw"}` of Claw's own (`"machine_reconnected"` when a row is replaced by registering again under its name), so whatever waited on them ends. |
| `POST /v1/remote-agents/sessions` | `{connector_id, agent_id, cwd, mode?, resume_ref?}`. `409 connector_offline` unless online; `409 connector_outdated` (with `data.version`, `data.upgrade_command`) when its connector is below the minimum version. |
| `GET .../sessions`, `GET .../sessions/:id` | List (each active session with `waiting`: the permission requests it waits on its user for now, asked since its last turn ended and not answered, so a client lists those first), and read one with `connector_online`. |
| `POST .../sessions/:id/commands` | `{type: prompt\|cancel\|set_mode\|resume\|close, ...}`. `Idempotency-Key` makes a retry queue one command. |
| `GET`, `PUT /v1/remote-agents/approvals` | `{enabled}`: whether the approvals the caller's terminals ask for are put to them (on unless they turn it off; `PUT` is audited as `approvals.set`). |
| `GET /v1/remote-agents/approvals/mutes` | The conversations the caller muted (`PUT .../approvals/mutes` with `{item, muted}`, `/approvals mute #<item>`), newest first, each `{item, machine, title, muted_since}`: `item` is the latest work item of the conversation, the number that unmutes it (null when none is left), `title` the name its machine lists it by now, else the one it had when it was muted. Only the caller's own. |
| `POST .../sessions/:id/decisions` | `{action_id, option_id}`, an option the agent offered. Answered twice, counted once: a different second choice is `409 already_decided`, even after the connector has acknowledged the first, because the audit trail remembers it. |
| `GET .../sessions/:id/events` | History, a `historyComplete` marker, then live events, in the frame format of `/v1/chat/sessions/:id/messages`; resume with `Last-Event-ID` or `?after=`; when both are sent `Last-Event-ID` wins, because a browser reconnecting to the same URL changes only that header. `?mode=replay` returns JSON pages. |
| `GET /v1/remote-agents/audit` | The caller's audit trail, filterable by `session_id` and `connector_id`. |

A new session, `prompt`, `set_mode` and `resume` are refused with `409 connector_offline` while
the connector is offline, so a prompt nobody could see being waited on cannot run later.
`cancel`, `close`, `decision` and `withdraw` are queued, since they are safe to deliver late. A connector
whose command stream has just ended still counts as online for 45 s (`STREAM_GRACE_SECS`)
while its heartbeat is fresh: a Claw release, an ingress restart or a token refresh ends every
stream and the connector opens the next within seconds, so what is asked in that gap is queued
and delivered on the new stream, not refused.

The same rule holds after a command is accepted. A connector counts as online for up to
90 s after its connection has died unnoticed (a closed laptop), so a `session.new`, `prompt`,
`set_mode` or `resume` accepted then goes into a dead socket. Such a command is delivered for
5 minutes (`REMOTE_AGENT_TIMING.liveCommandTtlMs`) and then dropped: a connector that comes
back later is not sent it. One minute later (the slack for an acknowledgement on its way), when
its machine went away after it was queued (offline now, or recorded offline since), its session has
heard nothing from the machine since, and no turn was running when it was queued, Claw deletes the
queue row, on the connector's next heartbeat (judged before that beat is recorded) or on a sweep
every 15 s whether or not the machine comes back. A prompt's turn is then ended with an event of
Claw's own (`data.by = "claw"`, a negative `seq`): `turn_end {stopReason: "error", error:
"delivery_unconfirmed", cmd_seq}`. Claw cannot tell whether the machine took the prompt just before
it went (a connector acknowledges a prompt only when it reaches the agent, and says so on its next
heartbeat), so it never says the prompt did not run: a chat attached to the session and the
assistant's item end on it with "may not have run" instead of waiting hours for a turn's end, and
an end of the machine's own for that prompt, if it comes once the machine is back, still closes the
item with its answer. A `session.new` gets no event and its session is left open (the machine may be
starting it); a `set_mode` or `resume` is dropped. `cancel`, `close` and `decision` stay deliverable for a day.

`Idempotency-Key` holds for as long as the audit trail does, not only while the command is
queued: a retry made after the connector has acknowledged the command is answered
`200 {duplicate: true}` and queues nothing, and the same key with another command type or
another session is `409 idempotency_key_reused`.

What the person sent is part of the session's events. An agent reports only its own side, so a
window opened on the session somewhere else (the web page beside a Teams chat, another device) would
show answers to questions it cannot see. When a `prompt` is queued, from any client or from the
assistant (`devenv_send`), Claw writes in the same transaction an event of its own, `user_prompt
{text, cmd_id, cmd_seq, client, by: "claw"}` with a negative `seq` (`-(2^52 + cmd_seq)`, apart from
the `-cmd_seq` of an undelivered prompt's `turn_end`), and wakes the session's readers. A retry
with the same `Idempotency-Key` writes nothing. The text is masked as the connector's events are at
ingest (`redactPublicJson`) and kept with the session's other events, under the same retention; the
audit trail still keeps only its hash. A connector may not post this type (`reserved_type`), so a
`user_prompt` frame is always Claw's account of what was sent. Nothing that follows a turn (the
assistant's items, reclaiming idle sessions, an attached chat) reads it.

Limits per user: 5 connectors, 10 active sessions, 60 commands a minute, 20 open
event streams per API replica.

### A command received late

A frame can sit in the connector's socket while its process cannot run: a closed laptop stops it (or the machine sleeps), and
whatever Claw wrote into the stream meanwhile is read the moment it runs again. It can also be held in the network while the
process keeps running (Wi-Fi drops, roaming, a VPN reconnecting: less than the 75 s watchdog), and TCP delivers it later. By then
the person may have closed the session or removed the machine, and been told that what they sent will not run. So:

- When Claw closes a session (the person's `close`, a reclaim at the session limit, or the connector's revocation), it deletes
  that session's queued commands that would make its agent act (`session.new`, `prompt`, `set_mode`, `resume`, `decision`); its
  `close` and any `cancel` stay to be delivered.
- The connector keeps a stall clock: it ticks every second, and a gap of more than 5 s between two ticks, on the monotonic clock
  or the wall clock, means the process could not run (SIGSTOP; the monotonic clock goes on while a process is stopped) or the
  machine slept (the wall clock jumps over it). Every command but a `cancel`, `withdraw` or `close` read within 5 s after such a gap, and
  every one whose `issued_at` is older than the live TTL (`REMOTE_AGENT_TIMING.liveCommandTtlMs`, the same 5 minutes after which
  Claw stops delivering it), is confirmed with `POST .../commands/:cmd_id/confirm` before it runs, in its session's order. A
  command read before a stall and still waiting to act when it ends (a prompt queued behind a running turn, or waiting for a
  terminal) is confirmed when it reaches the agent.
- The network, the same way: a command frame whose `sent_at` is more than 3 s before the connector read it (Claw's clock as its
  `ready` and `ping` frames give it, the largest offset seen on the stream, since a held-back frame only makes it look smaller) is
  confirmed (`why: "delayed"`); the `ready` reading adds the time since the stream was asked for and is kept for the life of the
  stream (pings, which a lagging link delays as much as commands, can only raise the offset), so Claw's clock is never taken as
  earlier than it is. So is every command read while a heartbeat has had no answer for more than 3 s, and within 5 s after a
  heartbeat answered late or failed, a `ready` that took more than 3 s, the command stream reconnecting, or the command stream
  giving no frame at all (not even a ping) for longer than its ping interval (`ready`'s `ping_ms`, at most 25 s; 25 s from a
  Claw that does not say) plus 3 s (`why: "network"`), and every command still waiting to act then. So a prompt that came on
  time and queued behind a running turn is confirmed when the turn ends if the stream was held meanwhile long enough to miss a
  ping; a hold too short to miss one is not seen. After a stall the pings are measured afresh and the `ready` bound is moved on by
  the time the monotonic clock missed (a sleep). On the usual path (no stall, no network trouble, a frame that came at once) nothing is asked.
- Claw calls a command `expired` only when it reached the connector past the live TTL (`received_late`). A prompt received in
  time and queued on the machine behind a turn longer than the TTL is confirmed after a stall like any other, and runs if its
  session is still open.
- With no answer (no network yet after a wake, Claw down) the connector asks again with its usual backoff for up to 10 minutes,
  and the command waits in its session meanwhile; one that was already past the live TTL when it came gets only a few tries. A
  `cancel`, `withdraw` or `close` of that session never waits behind it: it ends the confirmations being asked there (a `close`
  all of them, a `cancel` or `withdraw` those of prompts; each is dropped and said as below, `status` `session_closed`,
  `cancelled` or `withdrawn`), is carried out straight away, and
  what came before it in the session that has not acted yet is dropped the same way when its turn comes. A
  Claw with no confirm route (a 404 from its router, not its own `not_found`) cannot say, and the command runs as it did before
  the route existed (audited `command_unconfirmable`); a Claw whose command frames carry no `sent_at` predates the route too, and
  is not asked at all (a device sign-in's access token would only be refused on a route it does not know). So the API and the
  connector can ship in either order.
- Anything but `live` is dropped: audited on the machine (`command_dropped`, `reason: "not_live"`), and said in the session, as
  `command_rejected {type, cmd_id, cmd_seq, reason: "command_not_live", status}` (a `session.new`: `session_closed` with that
  reason). No answer within the retry budget counts as `unconfirmed`, and is dropped and said the same way. `401 revoked` stops
  the connector, as everywhere.

### Connector versions and setup

The connector reports its version when it registers and in every heartbeat. A server takes
connectors from a minimum version and recommends one (`CONNECTOR_VERSIONS` in the protocol,
0.1.3 and 0.1.4; `CLAW_REMOTE_AGENTS_MIN_CONNECTOR_VERSION` and
`CLAW_REMOTE_AGENTS_RECOMMENDED_CONNECTOR_VERSION` move them, a value that is no `x.y.z` is
ignored). Each connector is `current`, `outdated` (below the recommended version: it works),
`unsupported` (below the minimum: it registers and is listed, so its owner sees why, but no
new session starts on it) or `unknown` (it reports no version: not refused). Below the
recommended version the connector list, `devenv_list` and the heartbeat's answer
(`connector_version`) carry the command that upgrades it and restarts it on the new version:
`npm install -g @primusclaw/connector@latest && claw-connector stop && claw-connector service install`
(`stop` exits 0 when nothing runs, so a failed install stops the chain). Sessions already open
are not touched.

**Upgrading itself.** A connector with auto-upgrade (from the first release after 0.2.3; the upgrade to it is done by hand)
reads `connector_version.recommended_version` and `minimum_version` from the heartbeat's answer and, when it runs under a
supervisor (`run --supervised`) and its owner did not turn it off (`auto_upgrade = false` in `agents.toml`,
`claw-connector auto-upgrade off`, `CLAW_CONNECTOR_AUTO_UPGRADE=0`), upgrades itself to exactly that version: never down,
never to a prerelease or a new major version, and below 1.0.0 to a new minor version only when the server's minimum is in
the connector's own minor line or below it. It does so only while its command stream is open, no turn runs, nothing is queued and no approval waits
(for a minute; otherwise it looks again 15 minutes later), and never while `agents.toml` cannot be read. It downloads the
version first, while still connected, with the npm beside the node that runs it, into a directory beside the package in the
prefix it was installed under, then moves it in and keeps the old package directory; the new version must report its version
and connect (a trial run: one identify and heartbeat) within 60 seconds, else after three tries the old version is put back
and that version is not tried again until a newer one is recommended. After that the new version is on probation until one
of its real runs has stayed connected without a break for a minute: three runs of it that end with a failure first (or do
not connect within 60 seconds) put the old version back and pin the new one as failed the same way. Each run counts itself
as its first step, so this holds under systemd and launchd as well as under the script supervisor. Every agent's `capabilities.auto_upgrade` says where it stands:
`{enabled, state, target?, last?: {from, to, outcome, at}, failed_version?, reason?, command?}`, `state` one of `current`,
`waiting_idle`, `upgrading`, `unreadable` (`agents.toml` or its own state could not be read; it does not upgrade), `blocked` (it cannot here: no npm, a prefix this user may not write, a registry that does not
answer; nothing was changed), `failed`, `off`, `unsupervised`, `unmanaged` (not a global npm install) or `manual` (a step it
does not take by itself); `command` is the command that upgrades that machine by hand, with its own npm, prefix and
program. While it is `blocked` or `failed` the machine's health has `connector_upgrade_blocked` or
`connector_upgrade_failed`. `devenv_list` gives each machine its `auto_upgrade` and uses the machine's own `command` as
its `upgrade_command`.

What a person runs to connect a machine is given by the server, never written by a client
or a model: `GET /v1/remote-agents/setup`, and `connect_a_machine` in `devenv_list` (no
machine, where no pairing can be made for the turn) and in a `devenv_send` refused `no_machine` with no machine at all (likewise:
the one-line pairing command where the turn may make one, else these). Its `login` line names this server's
`CLAW_PUBLIC_URL` and the identity service the connector signs in with
(`CLAW_CONNECTOR_IDENTITY_URL`, else `IDENTITY_ISSUER_URL`). Sessions are not closed on their own: a new one at the
session limit closes the user's sessions nobody is using to make room (no event for half an
hour, no command waiting for its connector, no turn under way and no approval waiting; or no
event for a day; or a read-only session, which only watches a terminal's conversation, whatever
that terminal writes), a machine that is offline first, then read-only sessions, each with a
`close` to its connector and a `session.reclaimed` audit, and `201` names them in `reclaimed`. Only when none may be closed is
the answer `409 session_limit_reached`.

A write made through any API replica reaches an open stream at once: the replica it
was made through wakes its own streams, and sends the same wake to the others as a
Postgres `NOTIFY` on `claw_remote_agents_wake`, which every replica `LISTEN`s on with a
connection of its own (`remote-agents/wake-relay.ts`). The wake carries only which
stream to read, never the data. An idle stream still reads the database every 5 s, so
a wake that was lost (a replica whose listening connection is reconnecting) costs at
most that; a listener that comes back wakes all of its replica's streams once.

## The assistant

Where remote agents are on, the assistant's router has a read-only tool, `devenv_list`, and
its prompt treats the user's development environments (开发环境, dev box, my machine) as their
connectors, never as SaFE workspaces. The tool answers the caller's own connectors that are not
revoked: each machine's name, whether it is online, when it was last seen, its version and its
agents; and every session on it, both the ones open through Claw and the agents' own
conversations a connector offers to take over (`capabilities.resumable`), each with its id (the
Claw session id or the conversation ref), its `title` (the name the user gave it on their machine,
as `/agents` shows it; for a session open through Claw, the title of the conversation it holds or
watches), its folder, state (`working`, `waiting_for_you`, `idle`, `in_terminal`), last activity,
a label (`machine/agent/n`, numbered in the order `/agents` lists them) and the command that
attaches the user's chat to it
(`/agent attach <session id or conversation ref>`). The router passes that command to the
channel with `channel_action`; a machine that is offline has none. A conversation open in a
terminal on the machine has one too when its agent reports `watch_live`, marked `read_only` with a
`note`: attaching to it only watches it, and it is never the `attach_default` (from an older
connector it has none). A session open through Claw that watches one is `read_only` too, with
state `in_terminal`: it is never at work for Claw, whatever the terminal does. `detail: "activity"` adds each session's current step and the end of
its last answer. Names, folders and what agents wrote can be named by anyone, so a turn that has
read the list no longer acts for the user, with one exception: it may still put
`/agent attach <ref>` for one of the user's own attachable sessions to them, as a button they
press (never run at once); any other ref or action is refused. Each agent on an online machine
carries such a command too, `/agent attach <machine>/<agent>`, which the channel takes as "that
agent's newest open session, else a new one in its first folder": how a user with no session
gets one. An agent that only takes over existing conversations (`kind: attach`), one that
reports no folder, or one on a machine whose name another online machine of the user's shares
has none. With no session anywhere and one such agent, it is `attach_default`
(`new_session: true`).

When every machine is asked for, each machine lists the sessions the user's agents card (`/agents`)
shows of it, in its order: under each of the first six agents of online machines (all machines
counted) the conversations open in a terminal (at most five among its twelve newest), then idle ones in the room left (at most two),
then ones the connector cannot tell (at most two); and the five newest sessions open through Claw
of all machines. The rest are counted (`session_count`, `sessions_by_state`, `sessions_not_shown`)
and listed when that machine is asked for by name, marked `not_on_agents_card`.

### Development environment items

Work on the user's machines is on their work item list (`kind = 'remote'`, one item per session, filed
under the worker session id `remote:<session id>`), so the assistant can name it: "did it finish?". Claw
writes the item from what passes through it: a `prompt` command opens it (in progress, titled with the
machine, the agent and the start of the instruction), a `permissionRequest` puts it in front of the user
until its `permission_resolved`, the `turn_end` of the last prompt open closes it as answered with the end of
the agent's answer as its summary, and a `session_closed` closes it. Prompts and cancels for a session are
queued and noted one at a time, in the order the connector runs them: the end a cancel brings ends what was
sent before it, never a prompt sent after it, and a prompt the connector refused before queueing it
(`too_many_queued_prompts`, `session_closed`) counts as ended. The item keeps the command numbers of the prompts
open (`open_cmd_seqs`), and a connector that names the prompt a turn ends (`turn_end.cmd_seq`) is followed by
name: that end ends that prompt and no other, a refusal by name (`command_rejected`, including `cancelled` for a
prompt a cancel dropped) ends the prompt it names, and the end of a turn the item does not have open (one that
finished as a stop was on its way) ends nothing. The end a cancel brings (`stopReason: "cancelled"`, whether it
names the turn it cancelled or none) also ends every prompt still open that was sent before that cancel: one
whose turn's end never came (the connector restarted mid-turn, and does not run it again) ends with the next
stop. A `turn_end` without
`cmd_seq`, or a refusal of a prompt that never runs without one (a connector from before they were sent), makes
the item count again until it next reopens: with counting, two
stops in quick succession, with a turn ending on its own while the first cancel is on its way, can leave an
item in progress until its next turn ends. History a session had before its first prompt (a
conversation taken over replays it) is not applied, and each event is applied once. A prompt the user typed
into a chat attached to the session is told to nobody (the chat showed it, and the silent sweep skips these
items); one the assistant sent is told only three things, each once: it finished, it needs the user (a
permission request, its options carried as `remote.ask` on the `assistant.say` so a channel puts them to the
user as buttons, answered with `POST .../sessions/:id/decisions` as an attached chat's card is), or it failed
(the turn ended in `error` or `refusal`, the machine refused the instruction, or the session closed before it
finished). Each such message carries `remote: {kind: done|needs_you|error, session_id, machine, agent, ask?}`,
so a channel that already shows that session (a chat attached to it) can tell it did. The router's item list
says, for each, the agent, the session, whether its machine is online now, and the machine's name as quoted
data, but not the item's summary or question: those are the agent's own words (its answer, a tool's title).
`work_recall(item, "worker_tail")` reads the end of the agent's answer, and the turn that does has read
untrusted text. `work_send` refuses these items; `work_stop` and the item's stop button
(`POST /v1/work-items/:id/stop`) close one and cancel the agent's turn.

### Hiding conversations (`devenv_hide`)

`devenv_hide` hides conversations of one of the user's machines from their lists ("除了 autopilot重构 和 blog 都隐藏": `keep`; or
`targets`, by the names the user said; also one a session of theirs holds, which is kept and never hidden), shows hidden ones again
(`undo`, also those the machine no longer reports, by the title stored when they were hidden), and disconnects every session of the
user's open on that machine (`disconnect`: a `close` for each, whichever chat or client opened it, since Claw does not record which
chat opened a session; every terminal keeps running). It is never done from the turn: a card lists exactly what will be hidden and
shown, each session that will be disconnected, and what is not hidden because it is open, and it is done when the user presses it
(a `devenv_hide` confirmation). A machine revoked or replaced while the card waits voids it, as a `devenv_send` card is. Only the
user's own message can ask for it.

### Sending an instruction (`devenv_send`)

`devenv_send{text, agent?, target?, cwd?, new_session?}` sends an instruction to an agent on one of the user's own
machines. It chooses the machine and agent itself, among the caller's connectors only: the one the user
named (by machine name, session label or session id), else the only online machine offering that agent;
more than one is `which_machine`, an offline one is `connector_offline`. It continues an idle session of
that agent open through Claw, else opens a new one in the agent's first root (or the folder named, which
must be under a root); a session working on something is never sent another (`busy`). `new_session: true`
(the user asked for a new session) never continues one: a new session is opened, beside the session named
when one was, on its machine and with its agent. A folder written `~` or `~/x` is read in the home folder the
agent's roots are in (the connector expands `~` in its roots to its account's home, which it does not report):
`/home/u/repo` as a root makes `~/x` mean `/home/u/x`; roots that show no home folder, or more than one, read
no `~` folder at all, and the folder must still be under a root. The card shows the folder as the machine names it. The prompt goes
through the same checks as the user's own route (session limit, command rate, audit with the prompt's hash
only), under a command id derived from the card (`cmdKey("card", confirmationId)`), so pressing it twice
sends nothing twice.

Nothing is ever sent from the turn, not even one answering the user's own message sent signed in: a command
run on the user's machine is theirs to let through. Every instruction is put to them as a card (a held write,
`claw_assistant_confirmations` kind `devenv_send`, showing the text, the machine, the session and the
folder, answered by `POST /v1/assistant/confirmations/:id/decision` signed in, or by replying `批准 #<ref>`),
and is sent only then, after checking again that the machine is online and the session idle. The tool's
answer carries `why_card`: `confirm_first`, or why the turn could not have acted anyway (`read_untrusted`,
`not_attended`). Where cards are off (`CLAW_TRIGGERS_ENABLED` and `CLAW_TRIGGER_TOOLS_ENABLED` not both on) it is
refused with `cards_off`. A turn answering no message (a worker's report) cannot even propose it. What a machine
reported reaches the model only after the choice, and the turn has read it from then on.

### Seats

A seat is one conversation of an agent on one of the user's machines (`claw_devenv_seats`: owner, connector, agent, folder, and
`conversation_ref`, the agent's own id of that conversation, lower case): one session, one seat, so six named sessions in one folder
are six seats. Claw opens sessions on a conversation and closes them, and their ids change; the conversation's does not, so that is
what the user's word about it is kept on. Claw makes and keeps the seats from what it already has: every conversation a connector
reports (open now, or updated within 30 days), and every one a session open through Claw holds (the one it started or took over, as
its `session_started.acp_session_id` names it); a conversation that one agent started and another of that machine takes over (Claude
Code and its existing-sessions entry) is one seat, under the agent that takes it over. A session open through Claw whose conversation
its machine has not named yet holds a seat of its folder until it does. A seat of a folder (one made when a folder had a single seat)
moves to the conversation that occupies it: its current session's, else the one open there now (newest first), else the latest its
agent had there, with its alias, role and dispatch mode; when that conversation already has a seat, the one that holds more of the
user's (a confirmed or retired role, an alias, a guess) is kept, with the other's tasks and waiting cards; when both hold the user's
words, the next session there is tried, and a folder's seat none is left for stays the folder's: a task for it is refused
(`seat_unbound`) while no session of it holds a conversation, rather than guessing one. A seat whose machine registers again under its name (a reinstall that revoked the old row) moves to the new
row, with what the user said of it.

What a seat is for (`alias`, at most 16 characters, and `role`, at most 120) counts only once the user confirmed it on a card, from one
of two sources:

- the user says it: the router's `seat_set{seat? | machine?, agent?, cwd? | session_id?, alias?, role?}`, only in a turn that answers
  the user's own message sent signed in (as every acting tool), puts the seat it found and their words on a card (`seat_set`
  confirmation); pressing it keeps them. A role or alias that holds an address, code or a command is refused;
- Claw guesses, and puts the guess on a card (`seat_role` confirmation, after a router turn that answered the user, one card at a time
  and at most three a day, and only for a conversation the machine reports as `live` (not a `one_shot` run) or `attached`, or that a chat used
  within a day, unless the user asked for the guess): Right (or `批准 #<ref>`) confirms it, Deny (or `拒绝 #<ref>`) retires the seat (nothing is to be sent to
  it), and telling the assistant what it handles instead goes through `seat_set`. The guess is one model call with no tools, never in
  the router's prompt, whose answer is kept only if it fits the schema (a role that is a description, an alias that is a name, tags
  only from Claw's own slugs of the folder's git remote and branch). Its inputs are data: the folder, its git remote and branch, the
  title of its conversation (a seat of a folder: of its conversations), the start (80 characters) of the user's last 20 prompts in it,
  and once per seat (again only when the
  user asks for a refresh, `seat_set{refresh: true}`) the session's own answer to one fixed question, in the user's language (that of their latest message; English
  when there is none): *"(Your assistant, read-only: asked once to learn what this session is for; nothing will be
  changed.) Please describe in two or three sentences what you are responsible for in this directory and what you have been
  working on recently. Only answer; do not run any tool or change anything."* Its first line is there for the person (fixed words: no
  name a client sends goes into it): a chat attached to that session shows the question and its answer like any other turn. It is asked only in a session open through Claw that is idle with nothing in it for ten minutes,
  and no conversation of that folder open in a terminal busy or typed into within ten minutes. It is sent as Claw's (`client:
  seat_probe` on its `user_prompt` event, command id `seat-probe:<seat>:<n>`), filed as no item, with `answer_only: true`, and only
  where that turn is held to answering on the machine: the agent's capabilities say `answer_only` (an older connector's do not, and
  its sessions are never asked) and name a read-only mode (`read_only_modes`), the agent is not unattended, and the session's mode,
  as its latest `session_started`, `session_resumed` or `mode_update` names it, asks (`unattended: false`) and is the agent's ask
  mode or a read-only one. The connector runs the turn in the read-only mode (switching to it for that turn and back), refuses every
  permission, plan and question the agent asks for in it (`permission_auto_denied`), stops it if the agent leaves that mode, and
  refuses the prompt (`answer_only_unsupported`) where it cannot do that. The user comes first: the prompt is refused
  (`answer_only_busy`) while a turn runs or prompts wait in that session; a prompt of the user's stops that turn and runs next; a
  `set_mode` sent during it stops it and is set once it ended, never while it runs. The read-only mode is never made the session's
  own: an agent that dies in that turn comes back in the session's mode. Claw never cancels anything in that session: a cancel
  stops whatever runs there, and a prompt of the user's may have just come in. A question not answered within 15 minutes is given up
  (`timed_out`) and the guess is made without it; should its turn still run, the session shows a turn in progress until the user
  stops it or sends a prompt, which stops it. A question refused, stopped or given up is not put again (only a refresh the user asks
  for does). The answer is data to the guess and nothing else: it is never shown as Claw's words, and it only shapes a suggestion card.

`seat_roster` (a router read) lists the seats with only what Claw computed or the user confirmed: `seat_id`, `alias`, the confirmed
`role`, `role_state` (`new`, `suggested`, `confirmed`, `retired`), `machine_online`, `state` (from the types of the session's
events and the machine's presence; `gone` when its conversation is no longer on its machine), `dispatch_mode`, the latest item and
`sessions`, the ids of the sessions in the seat now (the sessions open through Claw that hold its conversation, and the conversation
itself when it is open in a terminal on the machine; only UUIDs), which `devenv_list` lists
by the same ids with their labels and titles. It has no tags: they are slugs of the git remote and branch
the machine reports, whose words a branch name can make anything, so they are only what a guess may pick from (and the API lists
them, for a card). Nothing in it was written by a machine or an agent, so
reading it does not mark the turn as having read untrusted text (`devenv_list` still does). `devenv_list` shows each session's seat
(alias, confirmed role), and `GET /v1/remote-agents/seats` lists the caller's seats with their machine and folder, for a card.

A seat is called what its session is called on the user's machine: its conversation's title (as last listed, kept in
`conversation_title`), one line of at most 40 characters on a card (compared whole) with control and bidi characters removed. Those are the machine's words, so they
are never in the roster: the seat cards (`seat_set`, a guess, a task) show them, beside the alias the user gave the seat when it has
one, and Claw compares them with the user's words when they name a seat that way (`seat_roster` and `seat_set` with `name`, whole
names before parts of them). A name the user's message does not hold was read from what a machine wrote: `seat_roster` then marks
the turn as having read untrusted text, and `seat_set` refuses it (`name_not_said`). A task still goes only to a `seat_id`.
When `seat_set` cannot tell which seat is meant (`which_seat`, `no_seat`), each of its `choices` is `{seat_id, seat}`, `seat` being the
machine, agent, folder and name to ask the user with. Their answer comes in a later message, when the machine may have renamed the
session: the router then passes the chosen `seat_id`, not the name.

The connector reports each folder's git remote and branch in its heartbeat (`workspaces`, agent capability `git_info`), read from
the files git keeps (never by running git) and normalized on the machine and again by Claw: `host/owner/repo` with no user or
credential, a remote that still looks like it carries one is not reported, at most 32 folders. An older connector's heartbeat has
none, and is taken as before.

Seats are off unless `CLAW_DEVENV_SEATS=on` (every user of the assistant) or the user's Claw id is in `CLAW_DEVENV_SEATS_USERS`
(comma-separated), and need `CLAW_REMOTE_AGENTS_ENABLED` and the assistant.

### Handing a task to a seat

For the users who have seats (and while `CLAW_DEVENV_SEAT_DISPATCH` is not `off`), `work_create` takes `target: "seat:<seat_id>"`
(only a seat id from `seat_roster`; an alias or a machine name is refused as `seat_not_found`), or a list of 2 to 5 places
(`"sandbox"` may be one) for a choice card. The task is a remote item of its own (`params.errand`, `worker_session_id`
`errand:<item id>`), sent to the seat's agent as a prompt behind a fixed opening line (the item's number, that the work is to be done in that very session,
and the seat's alias, which the agent does not know otherwise), and its end is a report the router passes on.

What goes without a card is decided by Claw, not by the prompt: only a turn answering the user's own signed-in message that has read
nothing a machine or an agent wrote, naming one seat whose role the user confirmed, after the user pressed a card for that seat once
(`dispatch_mode` becomes `auto`), unless they asked for a card every time (`seat_set confirm_each: true`) or the seat's agent runs
unattended. A report or a wake hands nothing to a seat. Everything else is a `seat_dispatch` card; a choice card carries `options`
and its decision names one (`choice`), which Claw checks.

A task goes to the seat's own conversation: into the session open through Claw that holds it, else typed into its terminal (below),
else that conversation taken over by the agent that takes conversations over (`resume_ref`), never a new session in its folder
(`new_session: true` for such a seat is refused, `seat_new_session`: a new session in that folder is another conversation, so
`devenv_send` with `new_session`, a card); the session opened for it is the seat's from then on.
When the machine refuses it as `unknown_session` (the conversation was deleted, or is too old to resume) the task fails, saying so,
and the seat is `gone` (`seat_gone` for every task, a queued one fails) until a heartbeat after that lists the conversation again. A
seat whose conversation was held only by a session open through Claw, closed on a machine where no agent takes conversations over, is
`gone` as well.

One task runs in a seat at a time; up to three wait in its queue, in order, and go when it is free (after its events, or the sweep).
A conversation open in a terminal is typed into as soon as the turn running there has ended: the connector reports `activity: idle` from
Claude Code's own record of it, and the heartbeat that carries it sends the task at once (the sweep is the fallback), however recently the
transcript was written. While a turn runs there or waits for the user (`working`, `waiting`, or no word of what it does), or when the
terminal can only be watched, the task waits in the queue (`in_terminal`): until that turn ends, or until a terminal that cannot be typed
into is closed. The connector still holds a typed message back while the input box holds someone's half-typed text, the screen is scrolled
back or shows a question, and refuses it as `terminal_busy` after its own wait (`terminalWaitMs`). What Claw knows of a terminal is the
last report: one that lags a turn the user has just started (the connector looks every 10 seconds, at once after a hook) can send the task
into it, and Claude Code then queues it behind that turn, as it does any message typed while it works. When the sweep or a heartbeat finds
a seat's lock held by another call, it looks again after a second. A seat whose session open through Claw already shows that
conversation (an earlier task was typed into the terminal, or the phone attached to it) is read the same way: the connector ends in that
session only the turns it typed itself, so a turn the person runs in the terminal is shown there but not ended, and what the session's
events say of it is no state; only a task of Claw's not yet ended is work there, and the terminal's own report says whether a turn runs.
The next task goes into that same session. A conversation that runs nowhere is
taken over at once; the connector waits for its transcript to be quiet for `recentWriteMs`. A task waiting for an offline machine
fails after a day. A connector that can (`permission_park`) keeps a permission request of such a task open past its own wait instead
of refusing it (`permission_parked`), and the user is reminded once; with an older connector the timeout fails the task. A task
running for over an hour is said in one line each hour, with its latest plan step.

## Retention

A closed session is deleted with all of its events `CLAW_REMOTE_AGENTS_RETENTION_DAYS`
days (default 30) after it closed; each API replica checks hourly. Zero or less keeps
them for ever. Live sessions are never deleted, and neither is the audit trail. Presence
transitions older than the same number of days go in the same sweep.

## Audit

`claw_remote_audit` records who did what through which client (`X-Claw-Client`, a short
label): connector registered and revoked, session created, every command issued, every
permission requested and resolved. A prompt is recorded as its SHA-256 and length,
never its text (the text is in the session's `user_prompt` event, which goes with the session). A queued command is deleted once a heartbeat acknowledges it, or after a day
unacknowledged (6 minutes for `session.new`, `prompt`, `set_mode` and `resume`, each recorded as
`command.expired`): an instruction nobody has collected for that long should not run.
