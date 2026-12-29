<!--
Copyright Advanced Micro Devices, Inc.
SPDX-License-Identifier: MIT
-->

# A2A server

Claw serves the [A2A protocol](https://a2a-protocol.org) v1.0 over the JSON-RPC
binding: `POST <public url>/a2a` for the general agent and
`POST <public url>/a2a/plugins/<id>` for the agent that runs one plugin, with
the agent card at `<public url>/.well-known/agent-card.json` (and
`/a2a/plugins/<id>/.well-known/agent-card.json`, readable by a caller who may see the
plugin). A caller authenticates as it does for the rest of the API. Version 0.3
clients are refused with `VersionNotSupportedError`.

Everything below that says "with the switch on" is behind
`CLAW_A2A_CONTEXT_TASKS=true` (through the chart's `api.extraEnv`); with it unset
the server is the one it always was.

## Contexts and tasks

- A **context** is a session, owned by the authenticated caller, so the caller
  sees it in their own Claw. Its id is the `contextId` the caller names (or one
  the server mints). Another caller's context with the same id is another
  session.
- A **task** is one run of that session. A message with a `contextId` and no
  `taskId` starts a new task in the context, and Brain is given the turns the
  context already has, so a follow-up is a conversation.
- A context runs one task at a time. A message sent while one is running is
  refused with `UnsupportedOperationError` ("context busy", naming the task);
  wait for it, or cancel it. Sending the same `messageId` again returns the task
  it already started. While that is being sent, the second one waits for it.
- A send that fails and certainly did not go out leaves no task: send the same
  `messageId` again. A task that ended meanwhile stays, `CANCELED` by its caller
  or `FAILED` at its deadline.
- After a timeout it is not known whether the send went out. Its task reads
  `CANCELED`, or as it ended if a worker received it and ran it.
- A `messageId` whose task stays is answered with that task. Another try needs a
  new `messageId`.
- A message with a `taskId` is only ever the **answer** to a task that is
  `INPUT_REQUIRED`; to a task in any other state it is refused.

| A2A state | When |
|---|---|
| `SUBMITTED` | admitted, Brain has not started yet |
| `WORKING` | Brain has a sandbox and is running |
| `INPUT_REQUIRED` | a tool call is held for approval, or the agent asked a question |
| `COMPLETED` / `FAILED` | the run ended; the result is an artifact (`<taskId>-text`, and `<taskId>-tools` for tool calls) |
| `CANCELED` | `CancelTask`, or the run was stopped |

## Limiting the tools of a task

`metadata.tools_allowlist` of `SendMessage` and `SendStreamingMessage` names the tools the task may use, as in
`POST /v1/sessions/{id}/messages`: exact names, or a prefix ending in `*` such as `mcp__<server>__*`. Brain offers the
model no other tool and refuses a call of one. A task without the field may use every tool.

```json
{"message": {"...": "..."}, "metadata": {"tools_allowlist": ["mcp__safe__workload_get", "mcp__docs__*"]}}
```

With the switch on, the first list a context is given holds for every later task in it. A message without a list runs
with it, and a message with one may only name tools within it; any other is refused as invalid params and starts
nothing. The list of a task that was certainly not handed to Brain does not hold for the context; after a timeout, where
that is not known, it does. A resent `messageId` is answered with its task only if that task may use no tool outside the
list the message carries; otherwise it is refused. With the switch off a list holds for its own message. A list has 1 to
500 entries of at most 256 characters, none of them blank. A list on the answer to a task that is `INPUT_REQUIRED` is
refused: a task keeps the tools it started with.

The hooks of a plugin are shell commands that run beside the model, so a list without `bash` refuses a `plugin_id` whose
plugin has hooks.

An API replica of a version before this field ignores it and starts a task that may use every tool. Send a list only once
every replica of the API is upgraded.

The list limits the tools and not the credential: the caller's platform key is in the task's sandbox, so a list that
is meant to keep a task from writing leaves out `bash` and the other tools that run code there. A turn the owner
starts in the session from the web client has the tools of any other turn.

## Answering a task that needs the caller

`status.message` of an `INPUT_REQUIRED` task has a text part (what is asked) and
a data part:

```json
{"kind": "approval", "actionId": "...", "tool": "bash", "input": {"command": "..."}, "options": ["allow", "deny"], "timeoutMs": 300000}
{"kind": "question", "actionId": "...", "questions": [{"id": "q1", "question": "...", "options": [{"id": "a", "label": "A"}]}]}
```

Reply with `SendMessage` carrying the `taskId` (and `contextId`): a data part
`{"decision": "allow" | "deny", "reason": "..."}` for an approval (a bare text
`allow` / `deny` is accepted too), and text or a data part
`{"answers": {...}}` for a question. The server publishes the same decision
message the web client sends, as the caller. `edit` and `remember` are not
offered. An approval nobody answers is refused when `HITL_DECISION_TIMEOUT_MS`
runs out. Questions need `ASK_USER_QUESTION_ENABLED` on Brain.

## Streams, long tasks, cancelling

`SendStreamingMessage` and `SubscribeToTask` send the task, then status and
artifact updates, and end when the task is finished or needs the caller. A
reconnecting client calls `SubscribeToTask`: its first event is the task as it
stands, text so far included. Events are not replayed, so a chunk written in the
instant between the snapshot and the subscription can appear in both.

A blocking `SendMessage` returns when the task finishes or needs the caller, or
after at most 120 seconds with the task as it is then. This is an intended
deviation from spec 3.2.2 (gateways cut idle connections): for a long task send
with `returnImmediately: true` and poll with `GetTask`, or stream.

`CancelTask` publishes the interrupt Brain listens for, so the run stops; the
task reads `CANCELED` at once and the context takes a new task when the worker
has wound down.

## The agent card

With the switch on the card describes the one way in (a `chat` skill; a plugin
agent lists the plugin's own skills), declares its security with the v1.0 shape
(`securityRequirements: [{"schemes": {"bearer": {"list": []}}}]`) and carries
`ETag` and `Cache-Control` (the generic card is public for five minutes; a
plugin card is private and revalidated, and a refusal is never cached). When the
identity client and `CLAW_IDENTITY_TOKEN_AUTH_ENABLED` are on and an issuer is
configured, the card also offers `openIdConnectSecurityScheme` with the
provider's discovery URL.

## Callers authenticated by an identity provider

An access token's `act.sub` (who acted for the user) and `client_id` are
recorded in the run's `metadata.a2a` beside the caller. They grant nothing: the
caller is the token's `sub`. Such a caller has no virtual key, so its runs are
paid for by the deployment's shared LLM key; with the switch on, only the
clients named in `CLAW_A2A_IDENTITY_CLIENT_IDS` (comma separated) may use A2A,
and an empty list refuses them all with 403. API keys, cookies and the other
credentials are not asked.

### A service whose tasks only read

A service in `CLAW_IDENTITY_TOKEN_READ_ONLY_CLIENT_IDS` (see "A service whose
turns only read" in [identity-client.md](identity-client.md)) uses A2A when it is
in `CLAW_A2A_IDENTITY_CLIENT_IDS` too and the switch is on. A service in the second
list only is a caller like any other on it. The tasks of a read-only service run on the
read-only token, with the limits of its session turns: no sandbox and no platform
defaults, memory or skills.

- **Methods.** `SendMessage`, `SendStreamingMessage`, `GetTask`, `ListTasks`,
  `SubscribeToTask` and `CancelTask` on `POST /a2a`. Push notifications, the
  answer to a task (`message.taskId`), plugin agents and `/invoke` are a 403.
- **Metadata.** `tools_allowlist` and `mcp_servers` only, by the rules of a message
  to one of its sessions: each tool is one of the message's own servers, and each
  server takes `type`, `url` and `token`, has a `url` in
  `CLAW_IDENTITY_TOKEN_READ_ONLY_MCP_URLS` and the `token` `<SAFE_API_KEY>`. Any
  other field is refused as invalid params. `mcp_servers` is read from such a
  service only.
- **Contexts.** It continues and cancels the contexts it created; another is a 403. It
  reads the other tasks of the person it acts for.
- **Errors.** `error.data[0].reason` is the code that the session routes answer
  with, such as `read_only_tools_required` or `read_only_credential_required`.

```json
{"message": {"...": "..."}, "metadata": {
  "tools_allowlist": ["mcp__safe__*"],
  "mcp_servers": {"safe": {"type": "http", "url": "https://safe.example/mcp", "token": "<SAFE_API_KEY>"}}}}
```

## Push notifications

With `CLAW_A2A_PUSH_ENABLED=true` a client registers a webhook for a task
(`CreateTaskPushNotificationConfig`, or `configuration.taskPushNotificationConfig`
on the send; `Get`, `List` and `Delete` too) and is sent a `StreamResponse` when
the task changes state: running, `INPUT_REQUIRED` with the request, working
again, and at the end the whole result as one artifact followed by the final
status. A task takes five configs, and a config's id is the task's own: two
callers, or two tasks of one caller, can each use the same id. A config goes with
its task's last notification, however the run ended: the completion event writes
it, and a run that was closed without one (the sweeper's budget close, a stop
that was never confirmed) gets it from the push worker within about 30 seconds.

The receiver is authenticated with what the client supplied: the config's
`authentication` is sent as `Authorization: <scheme> <credentials>` and its
`token` as `X-A2A-Notification-Token`. v1.0.1 has no server-held signing key for
notifications, so none is published. Credentials are stored encrypted and never
returned.

A webhook must be https and must resolve to a public address. A host named in
`CLAW_A2A_PUSH_ALLOWED_HOSTS` (comma separated) is the operator's exception, the
only place plain http is accepted, for an in-cluster receiver. The check runs
when the config is created and again at every delivery, which connects to the
address that was checked. With `CLAW_A2A_PUSH_ALLOWED_HOSTS_ONLY=true` the list
is the whole of it: a host it does not name is refused even when it is public, at
creation and again at every delivery, for a deployment whose receivers are all its
own. Delivery is at least once and in order per config, retried with backoff
(1, 5, 30, then every 300 seconds).

A notification that fails eight times in a row (about twenty minutes) is set
aside so the ones behind it are sent. An attempt counts when its receiver was
asked: a request was started, or the receiver's name was looked up and not
found. A pass that never got that far (the database too slow or failing to read
the config, a name lookup cut off by the deadline) is tried again five seconds
later without using one, so a database that is slow for a while cannot set aside
a notification whose receiver is healthy. A notification that has gone an hour
and at least three passes without any pass reaching its receiver (a name lookup
that hangs every time) is set aside all the same, as `unsent:<status>`, so it
cannot hold its webhook for good. A pass that comes more than 50 seconds after
the previous one that did not reach the receiver starts that hour again, so time
in which no worker ran (an outage of the API) does not count toward it. A notification written before this release, whose count also included
passes that never reached the receiver, is sent at least once more before it
can be set aside. When it is set aside, its outbox row
is closed, a copy is kept in
`claw_a2a_push_dead_letters` for 14 days, and the API logs
`a2a_push.quarantined` with the task, config and status but not the content. A
receiver that is down for longer therefore loses at most one notification per
twenty minutes and gets the rest, still in order, once it is back; a final
notification set aside still retires its config. If the copy cannot be written
(the dead-letter table refuses it, say on a full disk), the row is closed anyway
with `last_status = quarantined_unrecorded:<status>` and the payload kept on it,
and `a2a_push.dead_letter_failed` is logged: a head that could not be set aside
would hold its webhook for good. Such a row is then the only copy of the
notification, so its config is not retired by the task's final notification
(deleting the config would delete the row with it); it stays until an operator
has dealt with the row.

Each attempt, from its claim to the end of the request, including the config
read and the name lookup, ends within 45 seconds or is abandoned and retried; a claim's lease is
120 seconds, so no attempt is still being sent when another replica can claim the
same notification and go on to the next. A late answer from an attempt whose
lease ran out is not recorded over the newer claim. Text that PostgreSQL cannot
store (a NUL character, a lone UTF-16 surrogate) is replaced with U+FFFD when the
notification is written, rather than failing the write.

| Metric | What it says |
|---|---|
| `claw_a2a_push_delivery_total{outcome}` | Attempts by outcome: `delivered`, `retried`, `dropped` (config gone, URL refused), `quarantined` |
| `claw_a2a_push_quarantined_total` | Notifications set aside after every attempt failed |
| `claw_a2a_push_head_consecutive_failures` | The most attempts any webhook's oldest undelivered notification has used |
| `claw_a2a_push_oldest_pending_age_seconds` | Age of the oldest notification still owed; 0 when none is |

## Not supported

Extended agent cards, the REST and gRPC bindings, files as artifacts, and
exposing remote agents as A2A agents.
