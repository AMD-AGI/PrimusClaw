<!--
Copyright Advanced Micro Devices, Inc.
SPDX-License-Identifier: MIT
-->

# Changelog

Notable changes to PrimusClaw. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## Versioning

PrimusClaw publishes three things to its users, and all three are versioned
the same way, `MAJOR.MINOR.PATCH`, each with its own tag:

| Release | Tag |
|---|---|
| Claw (the server: the `claw` image and the `claw` chart) | `claw-vX.Y.Z` |
| Connector (`@primusclaw/connector` on npm) | `connector-vX.Y.Z` |
| Personal agent (`@primusclaw/personal-agent`, `-runtime` and `-teams` on npm, the Teams ingress's Function package on the GitHub Release (its npm package `-teams-ingress` is not published) and the `personal-agent-teams` image, all at one version) | `personal-agent-vX.Y.Z` |

Every tag is a GitHub Release, and its notes are that version's release notes. The
current version of each is the latest release of its tag on the
[Releases page](https://github.com/AMD-AGI/PrimusClaw/releases).
The Teams app package (its manifest `version`) is not covered by these rules.

### Which number moves

Before 1.0.0:

- **PATCH** for a release that fixes bugs or adds small features: prefer it.
- **MINOR** only for a big feature or an incompatible change. Each
  incompatible change is called out on its own in the release notes, with
  what a deployment or a user has to do, and a MINOR release's notes say
  which change or feature made it MINOR. Incompatible includes the protocol
  between the connector and Claw (`claw/packages/protocol/src/remote-agents.ts`),
  the personal agent's plugin ports (`personal-agent/packages/core/src/plugins/`)
  and any other export of a published package, not only HTTP APIs and
  settings.

From 1.0.0 on, [Semantic Versioning 2.0.0](https://semver.org/spec/v2.0.0.html):
MAJOR for an incompatible change, MINOR for an addition, PATCH for a fix.

How this relates to SemVer: SemVer 2.0.0 says nothing about 0.x ("anything
may change at any time"). PrimusClaw follows the convention npm's caret
ranges assume instead: within 0.x, MINOR plays the role of MAJOR, so
`^0.2.3` means `>=0.2.3 <0.3.0` and a PATCH update is always safe to take,
while a MINOR update may need you to read its notes first.

### When releases are cut

Changes are released in batches, not one release per change: each of Claw,
the connector and the personal agent is cut at most once in a day's release
window (06:00-09:00 UTC), from whatever is merged by then. An urgent fix, or
a release the maintainers ask for, may go out at once, outside the window.
No release, urgent or not, is cut while the nightly evaluation runs
(18:17-20:20 UTC), whose results the release checks rely on.

### What each release's notes must say

- What changed, from the pull requests' descriptions (Added / Changed /
  Fixed, as below), with each incompatible change in its own entry.
- What it needs from the other releases. Claw names the oldest connector it
  still serves (`minimum_version`, `CONNECTOR_VERSIONS.minimum` in the
  protocol, today 0.1.3) and the one it recommends; the connector and the
  personal agent name the oldest Claw a feature of theirs needs, as a
  `claw-vX.Y.Z` tag once Claw has one.

### Claw: build ids and release tags

A push to `main` that changes the `claw` image's sources (`claw/packages/`,
`claw/deploy/`, its package, TypeScript and Docker files; a Markdown-only
change builds nothing) builds that image and pushes it under two tags:
`latest`, and the build time in UTC+8 (`YYYYMMDDHHMM`, for example
`202611112010`), which the image also carries as `CLAW_BUILD`. Build ids stay:
they are how a deployment is pinned and rolled out, and they are internal
deployment numbers, not release versions.

A Claw release is a git tag `claw-vX.Y.Z` on the commit of `main` that a
build id was built from. It does not rebuild anything: the image to deploy
for it is that commit's build-id image, named in the release notes. Every
production rollout of a new build id is a release and gets a tag, by the
rules above (PATCH unless a big feature or an incompatible change makes it
MINOR), so a user can name the version that carries a fix. Several merged
changes go out as one rollout in the day's window.

1. Find the commit of the build you are releasing (the Build workflow run
   that pushed it logs `CLAW_BUILD in image: '<build id>'`; its `headSha` is
   the commit).
2. Move the entries in **[Unreleased]** below that this commit carries into
   a new section `## [X.Y.Z] - YYYY-MM-DD`, with the build id and the
   requirements above, and merge that to `main`.
3. Create the release on the commit, with that section as its notes:
   `gh release create "claw-vX.Y.Z" --target <commit> --title "Claw X.Y.Z" --notes-file notes.md`.

Do not name a Claw tag `v*`: the image workflows run on any `v*` tag pushed
to the repository, and the Build workflow then rebuilds its images under the
tag name and pushes the `claw` image under it. `claw-v*` does not match that
pattern.

The connector and the personal agent are cut as their own READMEs describe
([connector](connector/README.md#releasing-maintainers),
[personal agent](personal-agent/README.md#releasing-maintainers)), with the
version chosen by these rules.

### Pinning a deployment

**`latest` is the chart default and is a moving target.** For anything you
intend to reproduce, set an explicit image tag — `--set image.tag=<build id>`
— and record it. The `claw` chart's own `version` in `Chart.yaml` versions
the chart package (templates, default values and metadata); it is not a Claw
release version, and its `appVersion` stays `latest`.

## [Unreleased]

### Added

- Claw: a run whose model refuses a turn can go on with another model. With the new Brain setting `MODEL_REFUSAL_FALLBACK_MODEL` (empty by
  default: nothing changes), a turn that ends with `stop_reason: "refusal"` in the category `cyber` or `frontier_llm`, with no text and no
  tool call, is asked once more on the model it names, and the run stays on that model to its end, also when it is resumed from a
  checkpoint. The second call takes a turn of a requested review's budget, so with none left it is not made. The session's next run starts on its own model again. If the second model refuses too, writes nothing or cannot be called,
  the run ends as it does without the setting: as `model_refused`, or, when it had already reported something, with that. A cut stream or
  an overload of the second model is waited out as on any turn, a rate limit is not. The tokens of both calls count for the run, and the
  answer's `routed_model` names the model that gave it. Other categories, and a refusal after output, are not asked again. The call uses
  the run's own key, so that key must be allowed to use the model; it needs `LLM_API_STYLE=anthropic`. Set it with
  `EXTRA_ENV_BRAIN_MODEL_REFUSAL_FALLBACK_MODEL` in `values.<ns>.env` (`brain.extraEnv` of the chart).
  `claw_brain_model_refusal_fallback_total{category,outcome}` counts the second calls (`answered`, `refused`, `empty`, `failed`), and the
  log lines of a refusal now carry its category where the model endpoint gives one (`LLM_API_STYLE=anthropic`).
- Claw: the GitHub tool `repo_get_file` takes `recursive: true` for a directory (the root for the whole repository) and answers with every
  file below it counted: how many, their bytes, how many per extension, and the 50 largest with their sizes. `complete` is false when GitHub
  gave only a part of the tree, and a tree too large for one answer says to ask a directory at a time. Before, "the largest file of
  this repository" was answered from the directories the assistant had looked into. See `claw/docs/github-mcp.md`.
- Claw: optional `MCP_TOOL_CATALOG_FILE` replaces the built-in MCP tool catalog with a full JSON file (ConfigMap), so a site can add tools such as SaFE `cluster_ops_read` / `node_ops_read` without rebuilding Claw. The file is re-read on mtime change; the API router allowlist follows the live catalog each turn. A file that weakens a built-in write is refused. Needs a SaFE build that exposes those tools.
- Agent Sandbox: a `system-admin` reads, replaces and deletes the quota of one user
  (`GET`/`PUT`/`DELETE /v1/admin/owner-policy/owners/{userId}`) and reads or replaces the default quota
  (`GET`/`PUT /v1/admin/owner-policy/default`), at the top level or in the section of the `workspace` query. A quota is applied
  once it is stored. An invalid quota is refused with `400 invalid_quota`, a delete of a quota that is not set answers
  `404 quota_not_found`, and a read of a stored policy with an invalid quota answers `500 owner_policy_invalid`.
- Agent Sandbox: an MCP server at `/sandbox/mcp` of the Router, with 29 tools (sandboxes, templates, egress policy, owner
  policy templates, user and default quotas, health, GPU and job diagnostics) over Streamable HTTP. Each tool call runs the
  route it names with the caller's credential. The endpoint answers `503 sandbox_mcp_unavailable` unless the Router runs with
  `--enable-auth`. `sandbox_create` answers while the sandbox is pending, without its credentials and with the idempotency key
  that replays the create. See `sandbox/docs/sandbox-mcp.md`.
- Claw: Brain holds the writes of the Agent Sandbox MCP server for approval and masks environment values in the calls it shows.
- Claw: the chart value `secret.sandboxAdminUrl` sets `SANDBOX_ADMIN_URL`, the Router the console's sandbox views use. The installers set it to the Router Service in `SANDBOX_NAMESPACE`; an explicit `SANDBOX_ADMIN_URL` wins.
- Claw: an A2A message takes `metadata.tools_allowlist`, the tools its task may use, as `POST /v1/sessions/{id}/messages` does. With
  `CLAW_A2A_CONTEXT_TASKS` on, the first list a context is given holds for every later task in it, and a later message may only
  name tools within it. A message without the field is sent as before. An API replica of an earlier version ignores the field:
  send it only once every replica is upgraded. See "Limiting the tools of a task" in `claw/docs/a2a.md`.
- Agent Sandbox: `POST /ext/v1/keys` takes an optional `templates`, a list of 1 to 16 template ids. A sandbox key with it creates
  from these templates only (`403 template_not_allowed` for any other), so the images and sizes the `overrides` of a template
  allow bind the key. The templates are checked when the key is issued. A key without `templates` creates from every template its
  account may use, as before. The `SandboxGrant` CRD gains `spec.sandboxKey.templates`: apply `sandbox/deploy/crds/runtime/` and
  roll out every control-plane replica before issuing such a key. A key whose record does not store the field is not issued
  (`500 grant_status_failed`, with `templates_not_stored` in the message), and a replica of an earlier version does not enforce it.
  See `sandbox/docs/E2B.md`, "Sandbox keys".
- Assistant: the tool catalog knows the SaFE MCP server's tools for addons, faults, secrets, users, workspace members,
  cluster GPU statistics and platform service logs. Its new reads need no approval on a site that holds writes only; the
  assistant answers addon and fault status, storage nodes, the workspaces open to access requests and the user's own
  limits, workspaces and notification setting itself, and leaves member and user lists, single records of other people,
  secrets, addon details, GPU statistics and platform logs to a worker. Its new writes wait for approval. A site that
  uses `requires_approval: true` with an `auto_approve` list adds the new reads to the list, but leaves `addon_get` out,
  as the catalog's derived policy does: it gives system administrators an addon's Helm values, which may hold
  credentials.
- `CLAW_IDENTITY_TOKEN_READ_ONLY_CLIENT_IDS` (API, default none): a turn that a named service starts for a person with a delegated
  identity token runs on a read-only token in place of the person's key. The API exchanges the service's token for one for SaFE's
  audience with the scopes `safe.read` and `safe.llm`; the turn's model calls and MCP servers authenticate with it, and it has no
  sandbox and no platform defaults. Such a service creates sessions, sends turns to those it created and reads; every other route is
  closed to it. A service that is also in `CLAW_A2A_IDENTITY_CLIENT_IDS` starts such turns over A2A too, in the contexts it created (see
  [a2a.md](claw/docs/a2a.md)). Its turns use only the MCP servers in `CLAW_IDENTITY_TOKEN_READ_ONLY_MCP_URLS` (default none). It works with either `CLAW_AUTH_PROVIDER`. The rules and what the provider has to grant are in
  [identity-client.md](claw/docs/identity-client.md).
- `MCP_SERVER_ALLOWED_HOSTS` (API): an entry may be an origin, `https://mcp.example.com` or `https://mcp.example.com:8443`. A request's
  own MCP server at a private address is then accepted at that scheme, host and port only, with any path (a server allowed as
  `http://mcp.example.com` may still redirect to `https` on port 443 of the same host, never elsewhere). A host name still opens every
  port of the host, over https and http, so replace it with an origin for a server that listens on one port. An API replica of an
  earlier version ignores an origin: make the change once every replica is upgraded. An entry that is neither (one with a path, a query
  or credentials, or `host:port` without a scheme) opens nothing, as before; its place in the list is now logged at startup
  (`startup.config_refused`).
- Brain: an MCP server in the platform defaults file may name `audience` (and `scope`) instead of a token. Brain then calls it
  as the session's user: it exchanges a token for the user at the identity provider (RFC 8693, subject `user_id:<user>`, as
  `a2a_call` does for a peer) and sends it as the bearer of every request, exchanging once more when the server answers `401`.
  It needs the identity client (`identity.enabled`), Claw's client allowed the audience and scope at the provider, and a
  binding of the user with that client. Without them the server is left out of the turn: a refusal is told to the user as
  access not set up, not as the service being down; `invalid_grant` as the user's binding, any other refusal, and the
  provider rejecting the client's own credentials, as the deployment's operator's to fix. A short outage of the provider is
  retried as one of the server is. Both hold for an SSE server too. The fields are dropped from a request's, a marketplace tool's and a plugin's server,
  and a defaults entry that also carries a token or an `Authorization` header is refused, which leaves the defaults file
  unloaded; a `scope` without an `audience` is ignored. Only turns that take the defaults use it: a router turn skips them,
  and a plugin server of the same name replaces the entry.
- Agent Sandbox: an account issues sandbox keys with `POST /ext/v1/keys` (list with `GET`, revoke with `DELETE /ext/v1/keys/{id}`),
  lists the sandboxes of a key with `GET /ext/v1/keys/{id}/sandboxes` and ends one with
  `DELETE /ext/v1/keys/{id}/sandboxes/{sandboxID}` or `DELETE /sandboxes/{sandboxID}`.
  A sandbox key (`e2b_...`) creates sandboxes as the account in one workspace, on a user template the account may use with
  `workspaceStorage: "off"` and without hostPath volumes,
  and mounts only the paths it was issued with, each exactly as listed; it has its own sandbox and GPU caps and an expiry of up
  to 30 days (without `ttlSeconds`, the larger of one day and the max sandbox lifetime of the account plus one hour),
  and the sandboxes of an account and of its keys stay within the quota of the account together, also when creates
  run at the same moment. Every create with the key checks the SaFE API key that issued it and the account's access to the
  workspace again, and stays within the max lifetime of the key and of the account; a sandbox runs until its key expires at
  most, and its `endAt` and `timeoutAt` say so. It needs the SaFE Workload backend and
  cannot request Docker in Pod (`403 docker_in_pod_not_allowed`). The policy routes
  `/v1/sandbox/sessions/{sandboxID}/policy` answer `404` for a sandbox of a key to every caller but a `system-admin`. A
  revoke answers `204` once every sandbox of the key is ended, no control-plane replica is placing one and the Workload of
  each is gone, finished or being deleted, and `500 sandbox_delete_failed` until then; the record of a revoked or expired
  key is deleted once it holds no sandbox and the Workloads of its sandboxes are gone. The `SandboxGrant` CRD gains `spec.sandboxKey` and `placingUntil` on a sandbox of
  `status.sandboxes`: apply `sandbox/deploy/crds/runtime/` before the new control plane, and add `/ext/v1/keys` to the paths
  of the public Ingress.
- Agent Sandbox: the owner policy holds the quota of an account for every sandbox of the account, whichever key created it:
  its SaFE API key, its sandbox keys and the keys of the Claw grants it owns. The sandboxes and GPUs of those grants count in
  the account total, and a Claw grant carries the label `agent-sandbox.io/sandbox-key-account` and, in the annotation
  `agent-sandbox.io/owner-admin`, whether its account is a `system-admin`. A quota gains `maxPriority`,
  `maxCpu`, `maxMemory` and `maxEphemeralStorage`, and the policy gains `workspaces`: a section per SaFE workspace with its own
  `default`, `admin` and `owners`, read over the top-level quotas field by field. A workspace with a section counts the
  sandboxes and GPUs of the account in that workspace against the quota of the section; the workspaces without a section count
  together against the top-level quota. Every create and every extension, with any of the keys, stays within the max lifetime
  the account has in the workspace of the sandbox; a create whose priority, asked for or set by its template, is above
  `maxPriority` returns `403 priority_not_allowed`, and one that states no priority runs at `1`, or at `maxPriority` when that
  is lower; a create whose pod is above the max cpu, memory or pod storage returns `403 resources_not_allowed`. The caps of a sandbox key and of a Claw grant,
  and the GPU-hour budget of a grant, apply as before, within the quota of the account. The owner record of an account
  (`owner-...`) carries no caps: the quota is read from the policy at each request. The `SandboxGrant` CRD gains `workspace`
  on a sandbox of `status.sandboxes`: apply `sandbox/deploy/crds/runtime/` before the new control plane. A sandbox recorded
  without it counts in the workspace its `agent-sandbox.io/workspace` metadata names when a SaFE API key created it, in the
  workspace of its sandbox key, and otherwise with the workspaces without a section. A Claw grant issued by an earlier control
  plane has neither the label nor the annotation: the new control plane adds the label within 30 seconds and takes the
  annotation from the SaFE API key stored with the grant. When that key is no longer active, an extension stays within the max
  lifetime of a user, and a create returns `403 platform_key_rejected` until the annotation is set on the `SandboxGrant` or a
  new grant is issued. While replicas of both versions run, a grant the earlier one issues counts in the account total once it
  has the label. See `sandbox/docs/E2B.md`, "Quotas".
- Agent Sandbox: a user template sets `spec.overrides` (`image.allowed`, `image.registries`, `resources.max`,
  `resources.gpuCounts`), and a create on it with a SaFE API key or a sandbox key replaces the image and resources within
  them, with `image` and `resources` in the REST body or metadata `agent-sandbox.io/image` and `agent-sandbox.io/resources`
  (`cpu=4,memory=16Gi,gpu=1`). A GPU count, in `resources.gpuCounts`, in `spec.gpu.count` and in a create, is from 0 to 64.
  A create that sets no GPU count is charged the count of the user template. A create on a user template returns
  `422 sandbox_refused` when the template was replaced or its spec changed by the time its Workload is created.
  The `CodeInterpreter` CRD gains `spec.overrides`: apply `sandbox/deploy/crds/runtime/` before the new control plane.
- Agent Sandbox: `POST /ext/v1/keys` takes an optional `egressPolicy: "llm-only"`. Every sandbox of a sandbox key
  with it is switched to `llm-only` before it can be reached, and the key cannot set `default`
  (`403 egress_policy_not_allowed`). A create with such a key needs a template with `egressControl: true`
  (`403 template_not_allowed`) and fails when the sandbox cannot restrict its egress (`409 egress_unsupported`) or does not
  confirm the policy (`503 sandbox_unavailable`), and is refused where no LLM hosts are configured (`501 egress_unavailable`). The create metadata key `agent-sandbox.io/egress-policy` is reserved. A key
  without `egressPolicy` sets either policy as before. The `SandboxGrant` CRD gains
  `spec.sandboxKey.egressPolicy`: apply `sandbox/deploy/crds/runtime/` and roll out every control-plane replica before issuing
  such a key. A key whose record does not store the field is not issued (`500 grant_status_failed`, with
  `egress_policy_not_stored` in the message), and a replica of an earlier version does not enforce it. The record repeats the
  policy in the annotation `agent-sandbox.io/sandbox-key-egress-policy`, so a key stays limited when the CRD of an earlier
  release is applied again. See `sandbox/docs/E2B.md`, "Sandbox keys".
- Agent Sandbox: a SaFE API key limited to scopes is accepted when its scopes include `sandbox.api` and refused otherwise, as
  is every credential whose introspection carries scopes, except a user access token. The
  control plane sends `scoped_keys=true` at introspection and at the Workload assertion exchange, which needs
  `identity.scoped_keys` on its introspection client for scoped keys to be active; keys without scopes are unaffected. A scoped
  key is the subject of the Workload assertion only at a primus-identity that takes `scoped_keys` at the token exchange; an
  earlier one answers `invalid_grant`, and the create fails.
- Agent Sandbox: a create can mount directories of its workspace into the sandbox, each read-only or read-write, with `mounts`
  in the REST body (`[{"path": "/shared/models", "mode": "ro"}, {"path": "/shared/tickets/t-1", "mode": "rw"}]`) or metadata
  `agent-sandbox.io/mounts` (`/shared/models:ro,/shared/tickets/t-1:rw`). It needs a SaFE API key and a user template with
  `workspaceStorage: "off"` (`403 mounts_not_allowed` otherwise); at most 8 clean absolute paths of at most 4095 bytes, none
  inside another, and body entries with only `path` and `mode` (`400 invalid_sandbox`). SaFE admits only directories under a `hostpath` volume the workspace mounts into sandboxes
  (`422 sandbox_refused` otherwise). The read-write paths reach SaFE as the Workload annotation
  `primus-safe.workload.hostpath.readwrite`, which needs a SaFE that reads it (AMD-AGI/Primus-SaFE#1122): an earlier one mounts
  every path read-only.
- Claw: the assistant's router can read a platform knowledge skill and cite it, off by default. `CLAW_ASSISTANT_KNOWLEDGE_SKILLS`
  names marketplace skill ids, each optionally with the https prefix its documentation pages have (`12=https://docs.example.com/guide/`),
  and `CLAW_ASSISTANT_KNOWLEDGE_HELP` says where to send a question the knowledge does not answer. With a skill named, the router gains
  `knowledge_read(skill?, path?, page?)` (the skill's `SKILL.md` index, then one file it lists, in pages of about 12,000 characters; read-only,
  so it may follow a lookup), the skills are listed with each message, and a new prompt section (`router-knowledge-v1`) has it answer a
  question about using the platform from the matching entry only, say the documentation does not state what no entry states (and where to
  ask), answer "can I do X" as supported / permitted / where it is done, and say what was refused, why and who can grant it. The `Doc:`
  lines of the text a read returned are that call's sources, a new source kind `doc` (`CITE_SOURCE_KINDS`, `AssistantSaySource.kind`) that
  `say` cites as it cites GitHub pages, produced by the tool and only under the prefix the setting gave (the answer lists them as `cite`,
  at most 12 a read, so the router cites only what can be cited); the skill's files are read only
  from the tool's own directory of the bucket (`plugins/<id>/`), never from a location its owner wrote elsewhere; the API's own `assistant` server is
  now one whose `_meta["claw/sources"]` Brain believes (by name and path), and Brain keeps a whole page of `knowledge_read` where it cuts
  any other tool's result to its head and its tail. The API and Brain of one release are needed together for citations; an older Brain
  keeps no `doc` source and cuts the page. The personal agent shows the new kind as "Documentation" (an older one as "Source"). See
  `claw/docs/platform-defaults.md`.
- Claw: the session's `sandboxStatus` event with `status: "failed"` that Brain publishes when a sandbox workload ends after it was
  usable (a pinged sandbox, or an idle one found by the expiry or the background probe) always carries a new boolean, `disrupted`:
  `true` when SaFE says the platform took the pod away (node lost, preemption, drain, a node-pressure eviction), `false` when SaFE's
  record does not say so: the container's own failure (OOM, a non-zero exit, an eviction for what the pod itself used), a record
  that says nothing either way (no terminal condition, not ended as `workload_finished`), and a verdict not read from a workload
  (`sandbox_instance_replaced`); `false` alone does not mean the application failed. `reason: "sandbox_container_failed"` covers
  both, so the code alone could not tell a node the platform took back from the application's own failure. The field is the reading
  the sandbox state's `disrupted` and the app runner already use (the terminal condition's message or the workload's end reason,
  never the top-level message), and `false` is written out, so a consumer tells an event from before this change (no field) from one
  whose SaFE record does not say the platform took the sandbox. The failed event of a sandbox that never became usable does not
  carry it. An added field on an existing event, so an older reader ignores it; an older Claw omits it. No peer version is needed.
  See `claw/docs/sandbox-session-lifecycle.md`.
- Connector and Claw: answering an approval card on the phone also answers the permission prompt still on the terminal's screen. Claude
  Code takes the approval hook's decision and closes its own dialog; when the dialog is still there a moment after the card was answered (a
  subagent's prompt, a hard prompt bypass mode keeps) and the terminal is a tmux pane, the connector presses the one key of the option the
  person chose and reads the screen again, and the chat says what it did beside the card (`terminal_prompt`, new: pressed and gone,
  pressed and still there, unsure, could not press; a prompt that went by itself is not mentioned). It acts only for a `Bash` command and
  *Yes* (once) or *No*, in a pane tmux proves runs the process that asked (found through the approval hook's own pid, which now goes
  with the question, not through the session registry), and only when the screen shows the permission prompt for exactly that request
  (its title, the whole command and nothing else of its own, the same on two reads, an option whose words are `Yes` or start with `No`,
  pressed by its number, and no other request that may be in that pane, of any conversation, is pending, opening, just answered, dropped with its prompt
  possibly still on the screen (timed out, hook gone, session closed, or answered with its prompt left there), or asked since, and the request's conversation is still the last to have asked there); any doubt presses nothing and says so (what the connector remembers of dropped requests is kept in its memory: a restart forgets it). Every key pressed is audited (`terminal_answer_send`, `terminal_answer`).
  On by default; `terminal_answer = false` in `agents.toml`, or `terminal_input = false` on the agent, turns it off. An older Claw keeps
  the new event and says nothing; an older connector never sends it. Needs `claw-v0.7.2` for Claw to say what the connector did. Release 0.3.13.
- Claw: a notification entry for platform services, off by default (`CLAW_NOTIFY_ENTRY_ENABLED`, with
  `CLAW_NOTIFICATIONS_ENABLED`). `POST /v1/notifications` takes one notice (source, event type, title, body, fields,
  https links) for up to 100 named people and `GET /v1/notifications/{id}` reads each recipient's state (`pending`,
  `delivered`, `held`, `muted`, `unreachable`, `rate_limited`, `failed`). A caller is a service's own identity-provider
  access token for `CLAW_NOTIFY_CALLER_AUDIENCE` with scope `claw.notify` (`sub` equal to `client_id`, no `act`), listed with
  the sources it may send in `CLAW_NOTIFY_CALLERS`; the token works on these routes only. A token with `gid` or `bid` is
  refused, and with `CLAW_IDENTITY_TOKEN_INTROSPECT` on each call asks the provider, which must know the token as an active
  `client_token`. Notices go through the outbox as
  the new event type `service.notice`, to subscriptions that list it, and the outbox reads the receiver's small
  `{"status"}` answer for that type. Limits per caller and source (`CLAW_NOTIFY_CALLS_PER_MINUTE`) and per person
  (`CLAW_NOTIFY_RECIPIENT_PER_SOURCE_PER_HOUR`, `CLAW_NOTIFY_RECIPIENT_PER_HOUR`); `dedupe_key` per caller and source, kept
  `CLAW_NOTIFY_RETENTION_DAYS` (7). New tables `claw_service_notices` and `claw_service_notice_recipients`, created only with
  the entry on, and the `service_notice_sweeper` background loop. The router gains `notifications_read`, which reads a
  person's own notices back as quoted data and marks the turn (prompt section `router-notices-v1`). A person's chat app that
  held a notice reports it later with the person's own key (`POST /v1/notifications/{id}/recipients/me/state`, `delivered`
  or `muted`, only from `held`). Personal-agent subscribes to `service.notice` (subscription types version 3; a Claw that
  does not know it keeps version 2), shows a notice as a plain card with every character literal and only its own https
  links as links (a rich message may now say `bareLinks: false`, and Teams then links no URL written in its text), holds it through quiet
  hours and a pause and reports it when released, and answers `muted` for a source the person muted (new `user_prefs`
  column `muted_sources`; the command to set it is not in this change).
- Claw: an app run's events (`appEvent`) also carry `task_id`, equal to `app_task_id`, so `GET /v1/tasks/{id}/events`
  streams them for the run; before, that stream dropped them. Additive: the event's identity stays
  `(app_task_id, epoch, event.id)`, and a Brain older than this release sends events without it. See
  `claw/docs/run-api.md`, "Events of an app run". The stream of every task outside a DAG, not only an app run, now
  includes events that name the task itself (its `exec_complete` among them); before, it forwarded none. A reader that
  stops reading has its stream closed once 4 MiB is queued for it, and reconnects to a new snapshot.
- Claw: `app.manifest_digest` on `GET /v1/tasks/{id}` and `GET /v1/runs`, the `sha256:` digest of the manifest an app run
  was admitted with (overrides applied, secrets as the run's placeholder), canonicalized per RFC 8785. The stored manifest's
  `container.image` is now the image the run runs (`resources.image` when given), so the digest covers it; it does not
  cover the rest of the request's `resources` (`gpus`, `cpu`, `memory_gi`, `workspace`, `sandbox_workspace`, `grant`) or
  `input`. Stored at
  admission in a new column, `claw_app_runs.manifest_digest`, which the API adds at start (`ADD COLUMN IF NOT EXISTS`, no
  backfill); a run admitted before it has the digest computed from its stored manifest when read. See `claw/docs/run-api.md`.
- Claw: `app.cleanup` on `GET /v1/tasks/{id}` and `GET /v1/runs`: `null` until an app run has ended, then `confirmed` when
  its worker stopped every live sandbox of the run, `unconfirmed` otherwise (the stop was given up on after its retries, or
  the run's record does not say). The Brain now records the finishing steps that finished, not given up on, as
  `last_exit.finish_confirmed` beside `finish_done`; a run ended by an older Brain, or taken over by one while finishing,
  reads `unconfirmed`. No schema change. See `claw/docs/run-api.md`.
- Claw: the deep GitHub review can approve a large pull request, which it could only comment on before. Every changed file needed its own
  `coverage` entry and any skipped one refused an approval, so a pull request of 380 files (#979) was commented, and one of 600 or more
  files has a list longer than even the 32768-token retry of #1026 can carry. A `coverage` entry of `gh_review_submit` may now be `{group,
  status, note}` instead of `{path, status}`: `group` is a glob over the path from the repository root (`*`, `**`, `?`) or a directory, and
  `note` (required) says how the files were covered. Only tests, documentation, generated, vendored and lock files may be grouped, with at
  most 50 groups in a review (the risk rules' own `isTest` and `isDoc`, and fixed lists of generated and vendored paths, in `coverage.ts`);
  every other changed file, source code, configuration and CI included, still needs an entry of its own, and so does anything that decides
  who controls the repository or is released, and every manifest (workflows, an action's definition wherever it is, CODEOWNERS, review and agent instructions, Dockerfiles,
  Makefiles, `package.json`), whatever its name looks like. A group that matches one of those (a file moved into a test directory from
  source code counts as the source file), or no file at all, is refused as `coverage_group_refused` with the files named, and covers
  nothing. A reviewed group lets an approval through and a skipped one stops it, as a skipped file does, and an entry that cannot be read is
  never taken as reviewed by a group; the posted review lists its groups under "Reviewed as groups". A new tool, `gh_review_add_coverage`,
  takes `coverage` (at most 300 entries a call) and inline `comments` and `non_blocking` notes (under a review name, `review`) ahead of the
  final `gh_review_submit`, so that no call has to carry the whole review; the review carries the comments when `gh_review_submit` is given
  the same name as `staged_review` (`restart_coverage` and `restart_comments` take entries back). `gh_review_submit` uses what was sent
  ahead with what it is given and checks all of it again. What is kept is per review run (one session's review of one head commit),
  idempotent (an entry sent again changes nothing), kept whole or not at all, and not read after 7 days. `gh_pr_get` counts the files a
  group could take in `coverage.groupable`, and the deep review instructions say to group tests and documents and to send a change of about
  50 files or more in batches. Schema: one new table, `claw_github_review_drafts`, created by `initDb` while the review is enabled. The
  review tools gain a sixth tool (`gh_review_add_coverage`) and `coverage` entries gain `group`; a review that sends one `coverage` entry
  per file in one call works as before. A held approval of a deep review now also records the digest of the change its coverage was checked
  against (in the held review's JSON, no schema change), and its confirmation is posted only against that change: if the same head commit
  comes with another diff by then (the base branch changed), the confirmation is `stale` (`coverage_stale`) and nothing is posted; a held
  review of an earlier release has no digest and is posted as before. The hidden run marker of a posted review is now a digest of the
  review's own words and inline comments instead of the whole body as posted (which also carries the notes the finding check kept and what
  coverage says), so a retry finds its review however those differ by then; the digest of the whole body that earlier releases wrote is
  still looked for, and a posted review carries a second hidden line (`claw-review:asked`) with the digest of its comments as they were
  asked for, so that a retry finds it however the diff has moved their quoted lines since. Needs no setting, no Helm value and no newer
  Brain.
- Claw: code changes, `POST /v1/code-changes`. A change names a repository at a full commit id, a brief, input files
  (each with its sha256) and the paths it may change (`[]` is a review that changes nothing, `"/"` is every path). Each
  attempt is a session bound to the repository with one run: Brain checks the commit out detached, places the input files
  under `/workspace/.code-change/in/`, and when the run ends copies the patch against the commit, `result.json` and the
  verification files to the session's prefix. The run's budget is the change's `limits.max_runtime_sec` instead of
  `RUN_BUDGET_CHAT_SEC`, and a run delivered again keeps the work it set up. A start that ended part way is taken back
  by the next create, retry or cancel ten minutes on; until then a start whose session could not be deleted keeps the
  attempt (`503 attempt_start_unconfirmed`). The first read after the run ended, or else the expiry sweep, settles the attempt: one of 15 outcomes,
  and a manifest of the artifacts with their sha256 and its own digest. Artifacts are read by the task id of the
  attempt's run from `GET /v1/tasks/{id}/artifacts/{name}` and held for `TASK_ARTIFACT_HOLD_DAYS` (default 7), or
  until `POST /v1/tasks/{id}/artifacts/release` names the manifest digest, which deletes them (a read after that is
  `410 artifacts_released`). A hold that runs out without a release is deleted by a sweep on one replica every
  `CODE_CHANGE_EXPIRY_SWEEP_INTERVAL_MIN` (default 60) minutes, and a read after it runs out is `410 artifacts_expired`;
  input files stay until the session is deleted. While held, the attempt's session cannot be deleted
  (`409 task_artifacts_held`) and archived-session retention does not take it. `POST .../retry` (with the spec digest) starts the next attempt up to
  `limits.max_attempts`, and `POST .../cancel` stops the running one. Schema: two new tables, `claw_code_changes` and
  `claw_code_change_attempts`, created by `initDb`. `code_change` is now a reserved session config key. Needs a Brain of
  this release: an older one ignores the change, and every attempt ends `agent_failed`.
- Claw: a user can say not to wait for a task that is queued for its seat's terminal, and it is typed in at once. `work_send` takes
  `send_now: true` (with no `text`) for such a task: the task, as it was approved, is handed to the connector to type into the
  terminal its seat's conversation is open in, whatever the turn there is doing (Claude Code starts it at once when no turn runs there, else queues it behind that turn), as it
  does for a chat attached to the terminal (the connector holds it back while someone's half-typed text is in the box or a question
  is on the screen, and the user is told if it cannot be typed in). Only the user's own signed-in message that read nothing Claw did not write may say it. It is refused with
  `terminal_not_typable` for a terminal that can only be watched, `terminal_waiting_for_person` for one that can be typed into but whose
  screen asks the person a question (nothing is typed over it), `queue_ahead` for a task behind another of that seat's (the one ahead is never overtaken),
  `seat_busy` and `machine_offline` when the seat cannot take it now, and `not_waiting_for_terminal` for a task that waits for
  anything else; the same call again in one
  router turn types nothing more; one that cannot start the task (the user has no free slot) types nothing and says it stays queued.
  A task that has waited for its terminal for over 30 minutes whose transcript was not written in that time
  (a terminal that asks the person at it something is not that) is now said to the user once by the sweep, with what the terminal
  reports and the way out, without waiting to be asked. A send whose command was queued but whose noting failed is noted under the
  seat's lock (else by the next look, which sends the same command id into the session it first went to), a stop that finds such a
  command cancels it as it cancels a command it knows of, and the sweep reads the end of a turn its task missed for over a minute. Needs no newer connector than the one that already types into terminals
  (0.1.9 or later, on a tmux pane, with `terminal_input` on); an older one reports no terminal that can be typed into, so the
  task waits as before.
- Agent Sandbox: the E2B API covers what Claw needs to create every sandbox through it. A template may allow image and
  resource overrides (`overrides.image`, `overrides.resources`) that a create sets through `image` and `resources`; metadata
  `agent-sandbox.io/label.<key>`, `node-labels` and `priority` set Workload labels, required node labels and priority, with the
  label keys a caller may set listed in `E2B_LABEL_KEY_PREFIXES` (`controlplane.config.e2bLabelKeyPrefixes`; a sealed template
  ignores all three, `primus-claw/session-id` is reserved for grant keys, and a value that is invalid, reserved or not allowed
  is not applied and stays plain metadata; list the exact keys a deployment needs, since an allowed label carries the value
  the caller states); metadata `async=true` returns `202` with a
  pending sandbox. New extension routes, outside the E2B API, report a sandbox in every state: `GET /ext/v1/sandboxes/{id}`
  (`queuePosition`, `pendingReason`, `workloadPhase`, `pendingPods`, `pods`, `endReason`, `endPod`) and `GET /ext/v1/sandboxes`,
  whose `state` also takes `pending`; the public Ingress paths (`router.publicIngress.paths`) gain `/ext/v1/sandboxes`. A cluster
  template creates one multi-pod Workload from its roles, `topology` changes the roles within the template's bounds (a role's
  `multinode` is set by the create and read only by `InferaDeployment`), the largest GPU total its roles allow is bounded by `maxGpusPerSandbox`, its pods get the
  template env steps and, per GPU role, `ROCR_VISIBLE_DEVICES`, a pod whose sshd does not start fails, and the sandbox detail returns
  the role pods; a cluster template with `run` or `workdir` steps (in either spec form) or with `overrides.resources` is refused, and a role allows at most 256 pods and 64 GPUs per pod. `GET /sandboxes` takes `state=running,paused`
  comma-separated or repeated, as the E2B SDK sends it. A running sandbox whose Workload finished is ended as `workload_finished`, then its Workload
  is deleted; the grant records the pod it ended with (`endPod`), and the extension detail reports the Workload `pods` of a
  pending or running sandbox and the `endPod` of an ended one. A create replayed with an `Idempotency-Key` must repeat the
  image, resources, topology, labels, node labels, priority, async mode, privileged and env names, else it is
  `409 idempotency_request_mismatch` (the grant records the digest as `requestDigest`; a sandbox created before the upgrade has none and its replay is not compared). The grant records the `cpu`, `memory` and `ephemeralStorage` a create sets (`resources`), and the sandbox detail and list report `cpuCount`, `memoryMB` and `diskSizeMB` from them. `DELETE` of a sandbox ends it as killed
  before its Workload is deleted, a repeated `DELETE` of an ended sandbox deletes its Workload again (`500 sandbox_delete_failed` when that delete fails), and the grant reaper
  deletes a Workload still present within an hour of its sandbox's end. Apply
  `sandbox/deploy/crds/runtime/sandboxgrant-crd.yaml` before upgrading the control plane. See `sandbox/docs/E2B.md`.
  The E2B routes follow the E2B API: create metadata is free-form (a key outside `agent-sandbox.io/`, `claw.io/` and
  `hyperloom.` was `403 metadata_not_allowed`, and an unprefixed platform name was `403 metadata_reserved`; it is now
  ordinary metadata), `GET /sandboxes/{id}/metrics` returns `200` with an empty array instead of `501`, the Router
  serves the metrics and logs routes, and connect and timeout of a pending sandbox return `404`.
  **Incompatible:** `DELETE /sandboxes/{id}` of an ended sandbox returned `204`; it now returns `404 sandbox_not_found`, as
  the E2B API does for a sandbox that is gone.
  **Incompatible:** a grant whose cluster template allows a larger GPU total than the attestation's `maxGpusPerSandbox` is
  refused with `400 attestation_invalid`; the issuer raises the attestation value or lowers the template bounds.
- Claw: a plugin can declare an env override secret, `overridable.env.<NAME>.secret: true`, so a launch can hand an app
  run a credential (a token, with the address it is for as an ordinary variable) through `overrides.env`. The value is sealed
  with the run (new nullable column `claw_app_runs.override_secrets_enc`, added at start; sealed as the run's MCP token and
  grant keys are), `metadata.plugin_overrides` and the manifest stored on the run keep `[sealed override secret of <task id>]` in its place, and the
  `Idempotency-Key` hash of a request that sets one holds a keyed digest of the value (a request that sets none hashes as
  before). Brain gives the application the value at every start, including a restart and a takeover, adds it to what it
  scrubs from `exit.json`, errors and event lines, and the API scrubs it from the `last_exit` it stores (what the application returns through its
  session MCP, and the files it writes, are not scrubbed: an application must not put the secret there); the sealed copy is
  dropped when the run ends. A secret's rule has no `enum` or `pattern` (a plugin read returns the declaration), and an ordinary variable whose value is a
  URL that carries a credential is refused whatever it is called. A secret of fewer than 8 characters, or that is the text
  `[redacted]`, or that holds a control character (a line break, a tab, NUL), is refused, since it could not be scrubbed or put in an environment, and so is a
  request that gives a secret's value again in its input, its resources, an ordinary variable, the plugin's own manifest or its
  `Idempotency-Key` (`400 secret_override_repeated`). A launch that
  sets a variable whose name looks like a credential (token, secret, password, credential, auth, `API_KEY`, those words and
  compounds at the end of a name written without a boundary, such as `SERVICEAUTH` or `DATABASEURL`, the short spellings of a
  password such as `DB_PASS` or `DBPASS`, or any name ending in `KEY` or `KEYS`) and that the plugin does not declare secret is refused with `400 plugin_overrides_invalid`; a
  variable a plugin declares today is affected only if its name looks like a credential. Needs the API of this release to
  declare `secret` (an older one refuses the declaration) and the Brain of this release to run such a run: the API serves a run
  that holds sealed secrets only to a Brain that names the `override-secrets` feature in the `x-claw-app-run-features` header of
  its requests (an older Brain gets `409 override_secrets_unsupported` and holds the run without starting it until it is
  drained), and a Brain starts nothing while the API serves no value for a placeholder in the manifest; a Brain and an API
  replica that both predate this release cannot be held back, so declare `secret` only after the rollout has finished.
  The placeholder names the run, so no text of a plugin's manifest or a request is taken for it, and a plugin's manifest cannot
  hold a value for a variable the plugin declares secret (`422 app_manifest_invalid`, at launch and when the plugin is written; of two `PUT`, `PATCH` or in-place upsert writes made at once to one version that each change
  one of the manifest and the declaration, the second is `409 conflict`). See
  `claw/docs/plugins.md`, "Secret variables".
- Agent Sandbox: per-sandbox resource metrics. envd samples its container's CPU, working set memory, workspace disk and
  each GPU it can see (busy percent and VRAM) every 5 seconds, keeps one hour, and serves them on `GET /api/metrics`.
  `GET /sandboxes/{id}/metrics` returns those samples in the E2B shape, with `gpus` added, instead of an empty array,
  and the E2B batch route `GET /sandboxes/metrics?sandbox_ids=` returns the newest sample of each named running sandbox
  the key may read; an envd of an earlier release still answers an empty array. A multi-node sandbox's samples add up
  the samples of the Pods that could be read, by the Router of the cluster the Pods run in, with `podCount` and
  `podsReported` on each sample and each GPU naming its `pod`. The Router reads envd metrics with a sealed token that
  has no file roots, and envd answers `GET /api/metrics` to such a token. The Router exports the newest sample of each
  sandbox in its cluster on `/metrics`, one series per sandbox Pod (`sandbox_cpu_used_percent`,
  `sandbox_memory_used_bytes`, `sandbox_gpu_busy_percent` and others, labelled by `sandbox_id`, `namespace`, `pod` and
  `user_id`, and `sandbox_usage_list_failed`) for the Sandbox CRs of its session store whose Pod is running and ready
  and the sandbox Workload Pods, in its admitted namespaces, whose Workload id label equals their session id.
- Agent Sandbox: idle sandbox observation (observe only; no sandbox is reclaimed). envd serves `GET /api/activity` to
  the Router's sealed token: the time of the last API request other than monitor reads, the requests in flight, the
  tracked user processes and `trackingLost`, the panes of its tmux server that run something other than a shell and
  their last output, and the last 5-second sample with CPU above 0.1 cores, any GPU above 5% busy or network above
  50 KiB/s. The leader controlplane, with `SANDBOX_IDLE_RECLAIM` `observe` (the default; `off` stops it), reads every
  envd Pod of each running E2B sandbox each minute, across clusters through the data-plane hop, and logs `idle reclaim
  candidate` for a sandbox idle for its template's `sessionTimeout` (default 30 minutes, `SANDBOX_IDLE_TIMEOUT`; `0s`
  turns it off for the template) in 3 consecutive sweeps. Any activity signal of any Pod, a Pod that cannot be read or
  an envd without the endpoint keeps the sandbox busy; sandboxes with `primus-claw/` metadata are not judged. A template
  spec may set `sessionTimeout` at its top. The observer logs each candidate with every Pod's signals, a candidate
  that turns busy again with the busy signal, a candidate that cannot be read, a candidate that ends with the grant end
  reason, and one summary per sweep. Metrics `sandbox_idle_seconds`, `sandbox_idle_candidates`,
  `sandbox_idle_candidates_total`, `sandbox_idle_candidates_resumed_total` and `sandbox_idle_candidates_ended_total`
  (by the end reason code, `other` for an unknown one), and `sandbox_idle_read_failures`.
- Agent Sandbox: a template can name the nodes its sandboxes prefer, `preferredNodes` (at most 8 distinct node names,
  DNS-1123 subdomains; checked by the template API, when a grant or owner policy is applied, and by the CRD). A sandbox
  Workload gets them as SaFE `specified-nodes`, next to `excluded-nodes` from `agent-sandbox.io/avoid-nodes`, and the node
  affinity is `preferred` when either list is set. A node in both lists is dropped from `specified-nodes` (avoid wins).
  A running sandbox of such a template carries `agent-sandbox.io/preferred-node` (`true` or `false`). Claw passes the
  field through untouched; see "Preferred nodes" in `claw/docs/plugins.md`. Until SaFE applies `excluded-nodes` as a
  preference under that annotation, `excluded-nodes` stays a required `NotIn` while `specified-nodes` is preferred.
- Claw: tasks handed to the user's seats (for users with seats; `CLAW_DEVENV_SEAT_DISPATCH=off` turns it off). `work_create` takes
  `target: "seat:<seat_id>"`, or 2 to 5 places for a choice card (`confirm_write.options`, decided with `choice`). Each task is its own
  remote item; a card is required unless the user's own attended message names one confirmed seat they already approved a card for
  (and did not ask to confirm each time, and its agent asks before it acts). One task runs per seat, up to three queue; a terminal with a
  turn running is not typed into; the end wakes the router; permission requests are pushed with the item number and seat, parked requests reminded
  once; a task running over an hour is said hourly with its latest step. Prompt `router-dispatch-v1`. See `claw/docs/remote-agents.md`.
- Claw: a sandbox template of an app manifest can mount host directories read-only, `sandbox_templates[].host_mounts:
  [{ "hostPath": "/shared/team/cache", "readOnly": true }]`, for example a cache the application writes through the
  workspace's read-write mount and its measurement sandboxes only read. Each mount is a hostPath volume of the Agent
  Sandbox template at the same path. Only `readOnly: true` is accepted, the path must be absolute and normalised and stay
  clear of system directories, and an app run is refused (`403 sandbox_template_mount_not_granted`) unless the path lies
  under a directory the template's workspace already mounts for sandboxes, read from SaFE as the caller. A template's
  own Agent Sandbox `volumes` may no longer be hostPath ones, every key of a template must be ASCII (Agent Sandbox's
  JSON decoder folds `ſ` onto `s` and `K` onto `k`), no object of a template may have two keys that differ only in case
  (the decoder keeps the last), and the Agent Sandbox grant service refuses to issue or extend a grant whose template
  spec has two such keys, or a hostPath volume at, under or above a system directory, mounted anywhere but read-only at
  its own path, or mounted by a sidecar.
- Claw: seats (default off; `CLAW_DEVENV_SEATS=on`, or the users in `CLAW_DEVENV_SEATS_USERS`). Each folder an agent works in on a
  user's machines is a seat (`claw_devenv_seats`), made and kept from the sessions and conversations Claw already has. What it is for
  counts only once the user confirmed it on a card: their own words (`seat_set`, in a turn answering their own signed-in message), or
  Claw's guess (one tool-less model call with a schema-bounded answer, from the folder, its git remote and branch, the conversations'
  titles, the start of the user's last 20 prompts there and, once per seat, the session's answer to one fixed question asked only while
  it is idle and quiet for ten minutes, as an answer-only turn, and only of a connector that holds such a turn to a read-only mode and
  a session that asks; the question opens with a fixed line saying the user's assistant asks it, read-only, once, so a
  chat attached to that session that shows it is understood).
  The router never reads a guess: a waiting guess card is named to it by its machine and reference only. `seat_roster` lists only what Claw computed or the user confirmed (no tags: a branch's name is the machine's)
  and does not mark the turn; `devenv_list` and `GET /v1/remote-agents/seats` show each seat's alias and confirmed role. Shown only: nothing
  is sent to a seat because of its role. See `claw/docs/remote-agents.md`, "Seats".
- Connector: the heartbeat reports each session folder's git remote and branch (`workspaces`, capability `git_info`), read from git's
  files and normalized on the machine (`host/owner/repo`, no user or credential); a prompt with `answer_only: true` (capability
  `answer_only`) runs in the agent's read-only mode (switched to for that turn and back) and refuses, on the machine, every
  permission, plan and question its agent asks for in it; it is refused in a session that does not ask, for an agent with no
  read-only mode, and while a turn runs or prompts wait there (`answer_only_busy`). The user's own prompt, or a `set_mode` sent
  during that turn, stops it; the mode is set only after it ended, and the read-only mode is never saved as the session's own.
- Claw: the assistant knows what it can and cannot do. Its router turn has a new read tool, `claw_capabilities`, that
  answers a list generated from what that turn really has: the tools registered on its assistant server, each by how
  it takes effect (`acts_at_once`, `asks_first`, `reads`), the deployment's switches (pull request and job watching,
  triggers, memory, reviews, development environments, personal skills, files and images), its lookups, the user's
  review mode (`fully_auto` or `high_risk_confirm`) and its limits as data that is on or off (no email, calendar,
  document stores or voice; the chat apps it is in), each lifted where the deployment provides it. The router is told
  to call it first for any question about its abilities, limits or how it compares with other assistants and to
  answer only from it (`router-self-v5`, `router-read-v18`); "every change goes through a work item that asks first"
  is no longer said, since its own tools act by themselves. `GET /v1/assistant/capabilities` serves the same list to
  the signed-in user. Asked what it could not do, it used to answer from guesswork and name limits it does not have.
  An entry is on only where it works: web search and page reading as the Brain running the turn has each of them
  (the Brain names them to the assistant's server in `x-claw-web-tools`; the API's own list, which no Brain serves,
  claims neither, and where that leaves nothing else to look up lists `look_up` as not known, `on: null`, rather than
  off), reviews and the review mode only where a review can be started from the assistant (reviews and
  review items on) and the user has bound a GitHub account (a review as them acts with it), pull request watching and
  GitHub comments only where the user has a GitHub token as those tools resolve it (a `GH_TOKEN` in their settings, or
  their `/github bind` binding where bindings count), and memory only where the user's own setting has it and the
  conversation keeps it. An entry that is off says so (and, for GitHub, what to connect), and the tools that would
  refuse because of it are listed under `off_here` rather than as acting.
- Claw: the super-agent evaluation grades an answer about the assistant against that list. A case with
  `self_knowledge` reads the identity's list before it is sent; an answer that states a limit the list contradicts,
  or claims an ability it lists as off, is flagged and is no pass without a judge, which is given the list as the
  truth and the flagged words and decides; an entry the list does not know (`on: null`) is graded neither way; a case
  whose list was not read never passes. Nine such cases are in
  `sa-eval-cases/catalog/self-knowledge.jsonl`, and four in the router evaluation (`self-01`..`self-04`).

- Claw, connector, personal agent: a turn of a Claude Code or Codex conversation open in one of your terminals that ends
  while nobody is at that terminal is said in your 1:1 chat: finished, with the end of what the agent last said, or
  stopped with an error (Claude Code's `StopFailure` reason). The connector's approval hooks now also run on
  `StopFailure` (Claude Code) and `Stop` (Codex); the connector posts `terminal_turn_end` only once that terminal has had
  no input for a minute after the turn ended, never while a chat follows the conversation, and not for a `Stop` that
  leaves background tasks running. Claw files it under the conversation's work item and says at most one end per
  conversation every five minutes. `/approvals off` turns these off with the questions; `/approvals mute #<item>` (and
  `unmute`) does it for one conversation (`PUT /v1/remote-agents/approvals/mutes`): its open card session is closed,
  and its questions, waits and ends stay in the terminal. See `connector/README.md`, "When a turn ends while you are
  away".

- Claw: an app run's `app` block also says what the run is doing while it is alive: `app.restarts`, how many times the
  application was started again, and `app.last_exit`, `{ returncode, at, cause }` of the last time the application
  stopped (`null` until then), moved on every exit. A crash-looping application used to read only `status: running`
  with nothing else until its run ended. `cause` is a closed list (`exited`, `start_failed`, `sandbox_lost`,
  `restarts_exhausted`, `deadline`, `cancelled`, `task_closed`); no free text is carried. See `claw/docs/run-api.md`,
  "App runs".
- Claw: `app.restarts` is split by kind. `app.crash_restarts` counts the restarts for the application's own failure (an
  exit without `final`, a launch that kept failing, its container failing), the ones `restart.max_restarts` bounds;
  `app.platform_losses` counts the sandboxes the platform took away (node lost, no node to run on) that were replaced.
  `app.restarts` is now their total, so a reader of it keeps working; before, it carried only the first and a platform
  loss was in no count. Both are on `GET /v1/tasks/:id` (`item.app`) and `GET /v1/runs` (`app`), and keep their value
  once the run has ended (the Brain now carries the platform-loss count onto the run's final `last_exit`). See
  `claw/docs/run-api.md`, "App runs".
- Claw: a plugin can let an app run change its manifest's sandbox templates. `overridable.sandbox_templates` declares,
  per template name, which of `fromImage` (a string rule with an `enum` or a `pattern`), `per_gpu_count` (an integer
  `enum` or range) and `resources` (a `max` Kubernetes quantity for each of `cpu`, `memory`, `ephemeralStorage` and
  `sharedMemory`) a launch may set; `overrides.sandbox_templates` on `POST /v1/sessions/:id/tasks` (`mode: "app"`) names
  the values, for example `{ "runner": { "fromImage": "...", "per_gpu_count": 4, "resources": { "requests": { "cpu":
  "24", "memory": "1400Gi" } } } }`. The values are checked against the declaration and applied to a copy of the
  manifest (the card count becomes `[n]`; `fromImage` and `resources` land where Agent Sandbox reads them; each given
  request or limit replaces that entry; `sharedMemory` becomes `gpu.sharedMemory`), which must still validate: a request
  above its limit, a shared memory above the memory the template will get (its memory limit, else its request, else
  the per-card default of 224Gi times its fewest cards), or two templates of one role with the same card count is
  refused. Quantities are compared exactly, as Kubernetes rounds them, not as floating-point numbers. A refusal is `400 plugin_overrides_invalid` naming each field, and nothing is created. The run stores and
  grants the effective templates, records the values in `metadata.plugin_overrides`, logs only the keys, and binds them
  to the `Idempotency-Key`. One generic plugin can so serve several model sizes instead of one plugin per size. A plugin
  that declares nothing launches exactly as before. Agent Sandbox applies a template's `resources` and
  `gpu.sharedMemory` from the release that reads them. See `claw/docs/plugins.md` section 4.
- Claw: an app run (`mode: "app"`) carries an `app` block on `GET /v1/tasks/{id}` (`item.app`) and on every form of
  `GET /v1/runs` (`app`, `null` for other runs). `app.sandbox` says where the run's sandbox is -- `state` (`pending`
  while it is being created, queued or starting, `running` once the platform reports it Running, `ended`),
  `workload_id` and `since` -- where until now the task read `running` from the moment a worker accepted it, however
  long its sandbox stayed queued or pulled its image. `app.outcome`, once the run has ended, says how as stable fields:
  `cause` (a closed list: `exited`, `restarts_exhausted`, `start_failed`, `deadline`, `cancelled`, `task_closed`,
  `no_exit_record`, `sandbox_rejected`, `sandbox_create_failed`, `sandbox_unschedulable`, `sandbox_start_timeout`,
  `sandbox_failed`), `returncode`, `final` and `error` (the application's `exit.json` `error`, or the platform's reason
  for a `sandbox_*` cause; masked, one line, at most 300 characters), so a caller no longer matches on the prose of
  `failure_reason`, which is unchanged. `placement.workload_id` on `GET /v1/runs` now names an app run's sandbox; it was
  always empty. To tell a run that never got a sandbox from one whose application failed, the run's row now records why
  it has no sandbox (the provisioning code and the platform's words, scrubbed) while it waits, until one is Running.
  A wait for a sandbox cut short by the run's own cancel or deadline is never counted as a sandbox the platform failed
  to give, so such a run ends as `cancelled` or `deadline`. See `claw/docs/run-api.md`, "App runs".
- Claw: metrics for the API's event consumer: `claw_api_event_consumer_consecutive_failures` (deliveries this replica
  retried since it last stored or set aside an event), `claw_api_event_quarantined_total{reason}` (`unparseable`,
  `unstorable`, `bounded`), `claw_api_event_sanitised_total` (events stored with a character replaced), and, read from the server every 30 seconds,
  `claw_api_event_consumer_ack_pending`, `claw_api_event_consumer_pending` and
  `claw_api_event_consumer_oldest_pending_age_seconds` (how long the oldest event not yet acknowledged has waited; 0 when
  none is).

- Connector: a connector that runs as a service upgrades itself to the version Claw recommends (on by default; off with
  `claw-connector auto-upgrade off`, `auto_upgrade = false` in `agents.toml`, or `CLAW_CONNECTOR_AUTO_UPGRADE=0`). It
  takes exactly the recommended version (never `latest`, never down, never a prerelease or a new major version; below
  1.0.0 a new minor version only when Claw's minimum is in its own minor line), only when no turn runs and nothing is
  queued or waiting for an approval, with the npm beside its own node into the prefix it was installed under; never while it is
  disconnected from Claw or while `agents.toml` cannot be read. The new version is downloaded beside the live one while the
  connector still runs and is moved in only then, so a connector killed during the download keeps its old version. The old
  package directory is kept; a new version that does not connect within 60 seconds in three trial runs is rolled back and
  not tried again until a newer one is recommended, and so is one whose first three real runs fail (or do not connect
  within 60 seconds, or do not reconnect within 60 seconds after a drop) before one of them has stayed connected without a
  break for a minute. Turning auto-upgrade off while a download is under way still stops the swap. Each real run of the new
  version counts itself as its first step, so this holds under systemd and launchd as well as under the script
  supervisor; a version that cannot even start its code is caught by the trial runs before it is moved in. A new version
  whose runs cannot be counted (its state file cannot be written) is not run: the old one comes back. Where it cannot upgrade (no npm, a prefix it may not write, a
  registry that does not answer) it changes nothing and the chat shows the machine's problem with the command that does
  it by hand. The first run of a new version brings installed hooks up to date and never adds hooks that were not
  installed. Each agent's `capabilities.auto_upgrade` reports the state and the last outcome, and `devenv_list` uses the
  machine's own command as its `upgrade_command`. Connectors before this one cannot upgrade themselves: upgrade them once
  by hand. See "Upgrades" in `connector/README.md`.

- Claw: stall detection for the queues that carry replies to a person. The connector reports its event outbox with
  every heartbeat (`outbox`: events waiting, the oldest's age, failed posts in a row and since when, the last error, and
  up to 20 sessions with events waiting); the API counts, per connector, the event batches it answers with a 5xx. When a
  connector's posts have failed for 2 minutes, its owner is told once in chat that the replies from the sessions on that
  machine are delayed and being retried, and once more when they get through again. New metrics:
  `claw_delivery_backlog_oldest_age_seconds` and `claw_delivery_backlog_size` (by `queue`: `remote_events`,
  `notification_outbox`), `claw_remote_connector_backlog_age_seconds` and `claw_remote_connector_post_failures` (by
  `connector_id`, only for connectors behind or failing now), `claw_remote_delivery_stalled`,
  `claw_remote_events_post_total`, `claw_api_event_redelivered_total`, `claw_api_event_redelivery_oldest_age_seconds`,
  `claw_notification_subscriptions_failing`, `claw_notification_subscription_failures_max` and
  `claw_delivery_stall_notices_total`. The chart ships alert rules for them as a PrometheusRule
  (`prometheusRule.enabled`, off by default; thresholds around ten minutes) and a "Claw — Delivery" Grafana dashboard
  (with `grafanaDashboard.enabled`). The rules are evaluated by promtool against synthetic stalls in CI. A connector
  from before this reports nothing and is judged on the API's count alone. See "Replies that do not get through" in
  `claw/docs/remote-agents.md`.

- Claw: `POST /v1/sessions` accepts an optional `placement.nodeLabels`, a map of node label key to value that every
  sandbox of the session requires. It is sent to SaFE as the workload's `customerLabels` (a required node affinity), kept
  with the session, and applied to every sandbox the session creates, a rebuilt or reclaimed one, a queued message's
  and a task's, DAG node's or application run's included, so a rebuilt sandbox lands where the first was allowed to. A
  multi-node turn's GPU cluster (RayJob or InferaDeployment) carries the same `customerLabels` on every pod.
  Keys must be Kubernetes label keys, values single label values with no whitespace, at most 8 entries, and the keys the
  platform reads itself (`kubernetes.io/hostname`, `specified-nodes`, `excluded-nodes`, the workspace labels) are
  refused, all with `400`. Without the field the session and the workload request are unchanged. A sandbox or cluster
  that already exists is reused or adopted only when it was created with the same placement, and is otherwise rebuilt.
  Roll out Brain before the API. See "Placing a session's sandboxes on labelled nodes" in
  `claw/docs/sandbox-session-lifecycle.md`.

- Claw: metrics and alerts for outbound notifications. `claw_notification_outbox_oldest_pending_age_seconds`
  and `claw_notification_outbox_pending` are read from the outbox table at each scrape, so they show a
  stall even when the delivery loop itself has stopped; `claw_notification_delivery_total{outcome}` and
  `claw_notification_quarantined_total{reason}` count what became of each attempt, every series exported at 0 from
  start-up so a pod's first quarantine is an increase Prometheus sees. `claw/deploy/promql/notification-outbox.rules.yaml`
  is a Prometheus rule group with two alerts, `ClawNotificationOutboxStalled` (a notification has waited more than 15
  minutes, for 5 minutes) and `ClawNotificationQuarantined`, tested with `promtool` in CI.

- Claw, personal agent: `/approvals` with no word says the whole state in one message: whether approvals from terminals are on, how
  often a conversation that keeps working on its own is summed up (or that summaries are off), and the conversations the user
  muted, each with its `#<item>` (what `/approvals unmute #<item>` takes), its name now (as its machine lists it, else the title
  it had when muted), its machine and since when (UTC), or that none is muted. Claw serves them on
  `GET /v1/remote-agents/approvals/mutes` (the user's own only, newest mute first: `item`, `machine`, `title`, `muted_since`; `item`
  is the latest work item of the conversation, null when none is left), named as `devenv_list`'s `muted_conversations` names them,
  which now carry `item` too. The personal agent needs the Claw release with this entry: with an older Claw, `/approvals` says
  the setting cannot be reached now.
- Sandbox: `install.sh` registers the control plane as a service client of the identity provider when
  `IDENTITY_ADMIN_TOKEN` (a `system-admin` bearer token, such as a system administrator's API key `ak-...`) and `IDENTITY_ADMIN_URL` are set and the identity client Secret
  is absent, and creates that Secret from the returned `client_id` and `client_secret`. The client is named
  `IDENTITY_CLIENT_NAME`, else `agent-sandbox-controlplane-<SANDBOX_CLUSTER_ID>`, and may introspect for `agent-sandbox`
  and ask assertions for `agent-sandbox-admission` with detail type `agent-sandbox-workload`. A client of that name
  already registered has its secret rotated. An existing Secret with a `client_id` is kept. The identity provider may
  run in another cluster. No peer version is needed.
- Sandbox: an E2B create requests a Docker endpoint in the sandbox with `"dockerInPod": true` or metadata
  `agent-sandbox.io/docker-in-pod: "true"`. The control plane writes the Workload annotation
  `primus-safe.workload.docker.in.pod`, and `primus-safe.workload.docker.in.pod.authorized` when the caller is a SaFE
  API key user who holds the `privileged` verb on the workspace. A template of several roles carries both on its one
  Workload. The `direct` backend refuses the create with `safe_backend_required`, a template with `egressControl`
  returns `422 sandbox_refused`, and a replay of an idempotency key must repeat the value. It needs a SaFE release
  that serves these annotations; an older SaFE ignores them. See `sandbox/docs/E2B.md`.
- Claw: a case of the super-agent evaluation can say how many work items it must have started, over all its turns (`items_min`).
  Two tasks sent in two messages are then known to have started two items; `items_closed` alone passed when one never started.

### Changed

- Assistant: advice, an explanation or what a page says is answered shorter: an opening line, at most three points and an offer of
  more. A list, a table or a document the user asks for is still given whole.
- Claw: a code change's artifacts are read and released by the task id of the attempt's run, through routes every task
  that keeps artifacts shares: `GET /v1/tasks/{id}/artifacts` (the manifest, its digest and the retention),
  `GET /v1/tasks/{id}/artifacts/{name}` (with `x-claw-artifact-sha256`) and `POST /v1/tasks/{id}/artifacts/release`
  `{manifest_digest}`, for the task's owner only. An attempt in `GET /v1/code-changes/{id}` names its `task_id`. The
  manifest has one shape for every task: `{version: 1, task_id, run_id, task_kind, artifacts, code_change | app}`, with
  the change id, attempt, spec digest, base commit, outcome and violations under `code_change`; its digest (RFC 8785)
  is that of the new shape. **Incompatible**, with no alias: `GET /v1/code-changes/:change_id/attempts/:n/artifacts/<name>`
  and `POST .../attempts/:n/release` are removed; deleting a session whose artifacts are held is now
  `409 task_artifacts_held` (was `code_change_artifacts_held`) on both delete routes; `CODE_CHANGE_HOLD_DAYS` is now
  `TASK_ARTIFACT_HOLD_DAYS` (default 7), and the old name is no longer read. Schema: a new table,
  `claw_task_artifacts`. The first start moves, in one transaction, every attempt whose run is recorded into it, with
  its retention, hold and settlement times as stored, settled or not, and drops `manifest`, `manifest_digest`,
  `retention_state`, `hold_until`, `released_at` and `settled_at` from `claw_code_change_attempts`; an attempt whose run
  is not recorded yet holds nothing and gets its row when its run is recorded. A manifest moved is rewritten in the new
  shape, so a digest read before the upgrade is `409 digest_mismatch` on release: read the manifest again. During a
  rolling release, replicas of the previous release keep serving for some minutes after the first new one moved the
  columns: there a code change's settlement and release, the delete of its session, the expiry sweep and the
  archived-session retention pass fail with an error and delete nothing; their read of an attempt already settled
  answers `200` with `state: "ended"`, no manifest and `retention: null`, which is not an attempt that left nothing:
  read it again. A code change they start records its run without the task's row; a new replica writes that row at
  the start of every expiry pass and before it reads the change or the task or deletes the session, so such an
  attempt is settled and held as any other. A start once the columns are gone takes no lock on the attempts table;
  the move itself waits for its lock at most `PG_MIGRATION_LOCK_TIMEOUT_MS` per try. A replica of the previous release
  that restarts after the move does not start (its schema step needs the dropped columns). A rollback has to put the
  columns back with their values first, or the previous release deletes sessions whose artifacts are held: see
  "Rolling back to a release from before `claw_task_artifacts`" in [`claw/deploy/README.md`](claw/deploy/README.md).
- Claw: `placement.nodeLabels` of `POST /v1/sessions` refuses the key `autopilot.amd.com/namespace` with `400`, as it refuses
  `autopilot.amd.com/w` and `safe-exec.amd.com/w`: it is a label the platform sets on nodes itself.
- Assistant: the router's answers follow more of what the user asked. Advice or an explanation is at most five
  short points or one paragraph; only a list, table, document or result asked for in full, or the list of the user's own pull requests, is longer than the brief length, and an answer whose form the user fixed (only the number, yes or no) is that alone, unless none in that form would be true.
  A scheduled task asked at a shorter interval than the minimum is proposed at the minimum and says so. A resolve or release
  of an allocation is asked about first. A release test reads its releases, a plan's settings are read from the plan, and
  tracked upstream pull requests from the board of results. On the agent board, "who mentioned me" searches every repository
  and an unknown name is looked for before it is said not found. "My pull requests" are the user's own, and `/github unbind`
  is named for disconnecting GitHub. A Chinese reply with no common English word in it to a message written in English is now
  refused, so it is written again, unless the message has a Chinese character or kana in it or names a language or script written in them (Chinese, `zh`,
  `zh_TW`, Traditional characters, hanzi, Japanese, kanji and so on).
- Assistant: the answer to "help", "what can you do" or "give me an example of a prompt" names systems of this deployment. At least two
  of its examples are each about another system the lookups reach, by name (GitHub, or one of the MCP servers the turn has read tools of);
  one is where they reach a single system, none where they reach none. It often said only "look up information, run code"
  (router-self-v8).
- Connector: in a Claude Code session in bypass mode, a subagent's request that would need a person (a safety check, for one
  an `rm` whose target cannot be worked out) is refused by the approval hook at once, with a message that tells the agent to
  leave the step that needs a person undone and say so; it may send again the other parts of the call, a script file it was
  writing, and a removal of what it created itself with the paths written out in full. It used to become a card and, for an
  agent the Agent tool started, a dialog that waited until somebody answered. The main conversation's requests, the other
  permission modes and questions (`AskUserQuestion`) behave as before. A running connector records each as
  `approval_refused_subagent` in `audit.jsonl`.
- Claw: the built-in MCP tool catalog and the approval text know the exclusion tools of Autopilot v0.12.0 (`*_node_exclusion*`,
  `*_submit_user_exclusion*`) beside the old names. A site that mounts a catalog of its own (`MCP_TOOL_CATALOG_FILE`) adds the ten names
  to it before it upgrades: a file without a write of the built-in catalog is refused.
- Claw: the approval text of a GPU pool change (`apply_gpupool_spec`) says "Change GPU pool X", no longer that the QoS changes, and names
  the settings an empty value clears, which it left out. A `scaling`, `placement` or `submission` of more than 80 characters, there and in
  `apply_gpupool_create`, is shown under the text, up to 1,500 characters for the three together, instead of cut at 80.
- Claw: a mark in an input that turns the direction of a text (`U+202E` and the like) is written out in an approval's text. It could reorder
  the words around it.
- Claw: an input that an approval's text or its notification line lists as `key=value`, and that is the text of a JSON object, is masked by
  its keys, as the object is. A credential in such a text was masked only where its shape told. A title, a reason or a comment that the
  words quote stays the text that is sent.
- Agent Sandbox: `deploy/upgrade.sh` applies the `sandbox-pod-guardrails` admission policy of the checkout before it upgrades
  the charts, on a cluster that has the policy; its parameter ConfigMap and binding are kept. `sandbox/deploy/scripts/check.sh`
  reports whether the policy in the cluster matches the checkout, and warns when `SANDBOX_EGRESS_LLM_HOSTS` is set and the
  ConfigMap lacks `egress-sidecar.namespaces` or `egress-sidecar.images`. `deploy/deploy.sh` continues when `check.sh` ends
  with warnings and no failure (exit code 2).
- Claw: the tool catalog classifies the reads SaFE (`workload_arc_logs`, `workload_log_context`,
  `workload_pending_reason`, `workload_service`), Pulse (`today_summary`, `running_sessions`, `token_usage`,
  `top_model_ci`) and Autopilot (`get_nodeclasses`) added. They are no longer held for approval as unknown tools:
  whether a session holds one now follows its spec. The assistant may call them itself (the log ones bounded and masked
  like its other log reads). `node_cordon`, `node_drain` and `node_uncordon`, which SaFE no longer serves, left the
  catalog; a server that still lists them has them held.
- Agent Sandbox: the times of a sandbox are those of its SaFE Workload. `startedAt` is the Workload's start time; `endAt` of
  a running sandbox is the deadline SaFE stops the Workload at and follows `POST /sandboxes/{id}/timeout`; `endAt` of a
  sandbox ended by its Workload finishing is the Workload's end time. The sandbox detail and the lists gain `timeoutAt`,
  the deadline of a running or ended sandbox. A list reads the Workload of each running sandbox on its page, and ends and
  leaves out a sandbox whose Workload finished. A running sandbox whose Workload is not found after its deadline is ended
  on the next read instead of the next grant reconcile. GPU time counts from the Workload's start time to the end time of
  the sandbox. The timeout of a create and the max lifetime of a sandbox count from the Workload's start time too, which
  SaFE writes the first time the Workload is `Running`: the time queued and the start of the pods are part of neither, and
  the pending timeout bounds them. The Workload is created with the timeout of the create (it was set once the Workload
  was running), so the deadline of a create is `startedAt` plus its timeout (it was the time the sandbox was ready plus its
  timeout), and a timeout SaFE does not admit is refused at the create with `422 sandbox_refused`. A create whose Workload
  is finished, not found or past that deadline once the sandbox is placed returns `500 sandbox_create_failed`. The timeout
  of `POST /sandboxes/{id}/timeout` counts from the call, as before. The Sandbox of a SaFE Workload gets no default
  shutdown time of 24 hours: SaFE stops it at the Workload timeout. The `SandboxGrant` CRD gains
  `status.sandboxes[].timeoutAt`: apply `sandbox/deploy/crds/runtime/sandboxgrant-crd.yaml` before the new control plane.
  Needs a SaFE with AMD-AGI/Primus-SaFE#1146: upgrade the control plane first and SaFE after it, so that no Sandbox gets
  the 24-hour default; until then the start of the pods counts in the timeout. See `sandbox/docs/E2B.md`.

- Agent Sandbox: a create without `timeout` gets the max lifetime of its caller as its timeout (it was 300 seconds): by
  default 12 hours for a user and 3 days for a `system-admin`, the quota of the user in the owner policy when it has one,
  and the cap of the grant or the sandbox key for those. A caller whose max lifetime is unlimited gets the same 12 hours
  or 3 days. A `timeout` above the max lifetime is lowered to it, and `POST /sandboxes/{id}/timeout` to the time the
  sandbox has left within it (both were `403 timeout_not_allowed`); a `timeout` within it is used as given. The E2B Python
  SDK sends no timeout when the caller names none. No peer version is needed. See `sandbox/docs/E2B.md`.

- Agent Sandbox: `POST /sandboxes/{id}/timeout` sets the timeout of the SaFE Workload of a sandbox in the cluster of the
  control plane. It set only the shutdown time of the Sandbox, so SaFE still stopped the sandbox at the timeout of its
  create. No peer version is needed.

- Agent Sandbox: a running sandbox that ran until its deadline ends as `expired`. Its Workload ended at or after the
  deadline (the end reason was `workload_finished: ...`), or is not found after the deadline (it was `missing`), where
  `endAt` is the deadline. The `reason` label of `sandbox_idle_candidates_ended_total` gains `expired`. Claw reads `expired` as a deadline
  from this release on: upgrade Claw before or with the control plane, as an earlier Claw reads it as
  `sandbox_workload_terminal`. See `sandbox/docs/E2B.md`.

- Claw: Brain reads how a sandbox ended from the fields of its detail (`GET /ext/v1/sandboxes/{id}`). A sandbox ended as
  `expired` is `sandbox_timed_out`. The `endPod` of a failed create or a finished Workload gives the code: a failed pod or
  a non-zero container exit is `sandbox_container_failed`, a succeeded pod or a zero exit is `sandbox_envd_exited`, and a
  pod that reports neither is `sandbox_workload_terminal`. A detail without `endPod` is read from the text of the end
  reason, and `workload_finished` with SaFE's timeout message (`the workload has timed out`) stays `sandbox_timed_out`. No peer version is
  needed. See `claw/docs/sandbox-session-lifecycle.md`.

- Sandbox: an E2B create whose SaFE Workload an admission webhook of the cluster denies with 400, 403 or 422 returns
  `422 sandbox_refused` with the webhook's reason, and the sandbox of an asynchronous create ends with
  `sandbox_refused: ...`; it was `500 sandbox_create_failed`. Any other failure to create the Workload, a webhook's
  429 included, stays `500 sandbox_create_failed`. No peer version is needed.

- Claw: the assistant's router prompt, `router-read-v19`. A read the tool catalog keeps from the router (`notForRouter`: the user's API keys
  and secrets by name, a bulk export) is handed to a work item with `work_create` instead of being answered "I cannot read it"; an API
  key is never created for the user through the chat or an item (a key is shown once, and the conversation, which a group may read, would
  hold it): the router says where they create it themselves and that a key must never be pasted into a chat; and the value of an environment
  variable, a secret or a credential that a read returned (a workload's environment) is never quoted, only its name. A refusal of the
  user's own request for want of their permission is no longer grouped with the system's own failures that the router never gives as a limit.
  Kept where the effect happens, too: the tool that makes an API key (`apikey_create` of the SaFE server) is one no assistant session has, the router's
  or the workers it starts (new `ExecuteRequest.tools_denied`: exact tool names with the text a call is answered with, which Brain
  enforces where it enforces `tools_allowlist`: the model is not offered the tool, and a call of it is refused with where the user
  creates a key themselves); nothing reads the user's words for it. It names the SaFE server by the key `safe`, as the tool catalog does, and a
  scheduled task the router sets up is not one of these sessions: it runs as a session of the user's own, and its end notice carries a link, never
  the run's text. The router's `workload_get` is masked by Brain as its
  log reads are (`log_reads`: a value after a credential's name, or shaped like one, such as a variable named like a credential), so a
  workload's credential-named environment values never reach the model.
- Claw: a user whose key has no model binding (or whose bound key is refused), and whose router turn is therefore run again on the fallback
  model, is reminded to bind it once per user and kind of refusal, not under every message they send (once told, as the silent sweep
  counts it: a reminder that was delivered, queued for a channel and not yet attempted, shown in the assistant's session where no channel
  of the user's takes it, or stored within the day a subscription can still be handed it, is not said again; one that reached nobody for a
  day, a channel's delivery given up included, is said again, once, at most five times); their later turns are still run again on the fallback, with nothing added. The reminder now says that the fallback's answers may differ and that binding is done once, and gives the
  steps the deployment writes (new settings `CLAW_ASSISTANT_KEY_BINDING_STEPS`, and `CLAW_ASSISTANT_KEY_BINDING_STEPS_ZH` for a user answered
  in Chinese, at most 600 characters each; without them the reminder gives the address as before). A work item that runs again on the
  fallback is still told of per item, as before. Needs no peer version.
- Sandbox: the E2B API is the only sandbox create and delete path. `controlplane.config.sandboxBackend`
  (`SANDBOX_BACKEND`) selects where an E2B sandbox runs: `safe` (default) creates a SaFE Workload, `direct` creates
  a Sandbox CR in the workspace namespace from the template in this cluster without SaFE, shut down at the timeout
  counted from the time its pod runs; a create that needs SaFE (`topology`, a sealed
  template, a privileged sandbox, `image` or `resources`) returns `400 safe_backend_required` on `direct`. The
  `/v1/templates`, `/v1/code-interpreter/sessions` list, `/v1/sandbox/sessions/{id}/policy` and `logs`, owner
  policy and invocation routes are unchanged. See `sandbox/docs/E2B.md`.
  **Incompatible:** `POST /v1/code-interpreter`, `POST /v1/code-interpreter/stream`, and `GET` and `DELETE` of
  `/v1/code-interpreter/sessions/{id}` and its `/recover` are removed; create and delete a sandbox with
  `POST /sandboxes` and `DELETE /sandboxes/{id}`.
  **Incompatible:** an invocation under `/v1/namespaces/{ns}/code-interpreters/{name}/invocations/*` without
  `x-session-id` returns `400`; it no longer creates a sandbox. A session the store does not hold returns `404`
  without a Workload Manager recovery call.
  **Incompatible:** an E2B create that sets a platform metadata key (`agent-sandbox.io/node-name`, `owner-user-id`,
  `same-node`, `preferred-node`, `nodes`, `signing-public-key`, `cluster-kind`, `ssh-key-sealed`) returns
  `403 metadata_reserved`; the key was dropped. A grant-key create of a template its role does not hold (a template
  of another role, a user template or an unknown name) returns `403 template_not_allowed`; it was
  `404 template_not_found`.
  **Incompatible:** `POST /sandboxes/{id}/connect` no longer returns `sshPrivateKey`; the create and a replay of its
  idempotency key return it.
- Sandbox: `/ext/v1/templates` serves template management (create, stream create, list, get, update and delete) with
  the caller authentication of `/v1`. The public Ingress publishes it; it requires `router.config.enableAuth` and
  `router.config.namespaceSelector`. Claw reads the admin template list from it.
- Sandbox: `/ext/v1/files` serves the workspace file API (upload, download, listing and delete) on the E2B data
  plane, with the `E2b-Sandbox-Id` and `X-Access-Token` headers. The public Ingress publishes it.
  **Incompatible:** the E2B data plane no longer serves `/api/files`; it returns `404 not_found`. The public Ingress
  does not list `/api/files`, and `router.publicIngress.paths` refuses it.
- Sandbox: the Router forwards the E2B compatibility aliases as their standard routes: `PATCH /sandboxes/{id}`,
  `PATCH /v2/sandboxes/{id}` and `POST /v2/sandboxes/{id}/timeout` as `POST /sandboxes/{id}/timeout`, and
  `GET`/`DELETE /v2/sandboxes/{id}` and `GET /v2/sandboxes/{id}/metrics` as the same routes under `/sandboxes`.
  The Workload Manager serves only the standard routes.
- Sandbox: a `system-admin-readonly` identity key lists every sandbox with the metadata filter
  `agent-sandbox.io/scope=all`, as a `system-admin` key does. Other operations of that key are unchanged.
- Claw: `GET /v1/admin/sandbox/sessions` reads `GET /ext/v1/sandboxes` with the admin's SaFE key and
  `agent-sandbox.io/scope=all`, and keeps the `{ totalCount, items }` answer and its `offset`, `limit`, `sortBy`,
  `order` and filter parameters. `sessionId` and `sandboxName` are the sandbox ID, `namespace` is the workspace,
  `expiresAt` is the sandbox `endAt`, and `userId` and `userName` are the owner user ID. `truncated` is true when
  more than 10 pages of 1000 sandboxes exist; the answer then covers only those pages. An admin session without a SaFE key gets
  `503 router_credentials_unavailable`.
- Sandbox: the `sandbox-pod-guardrails` exemption for `NET_ADMIN` and `NET_RAW` on the init container
  `egress-sidecar` requires `egress-sidecar.namespaces` and `egress-sidecar.images` in the parameter
  ConfigMap; a container name alone does not unlock them. `install.sh` takes
  `SANDBOX_GUARDRAILS_EGRESS_SIDECAR_NAMESPACES` and `SANDBOX_GUARDRAILS_EGRESS_SIDECAR_IMAGES`.
- Sandbox: `RestrictEgress` fails when the Pod has a global IPv6 address and ip6tables cannot
  install the restriction, instead of reporting llm-only as applied with IPv6 still open.
- Claw: the Hands binary on shared storage (`CLAW_DEPLOY_ROOT`) is no longer run from the mount. A sandbox copies it to `/tmp/.claw-hands/hands-binary`
  (in Hands' own 0700 state directory, so nothing but root can change it between the check and the start),
  checks that the copy's sha256 is the one of the binary the starting Brain carries (`BRAIN_BUNDLED_HANDS_BINARY`, hashed once when Brain
  starts), and runs the copy only if it is; the mount path itself is never executed. On a mismatch (a file someone replaced, or one an earlier
  release left behind), a failed copy (the check for the file and the copy are each bounded to 30 seconds where `timeout` exists; a mount that blocks in
  uninterruptible I/O can still hold the start until its own deadline, as a plain `test -f` on it always did) or a sandbox without `sha256sum`, the source fails and bootstrap goes on to the Brain HTTP
  download, as it did before for a missing file; where `BRAIN_HTTP_URL` is empty (it is derived from `POD_NAMESPACE`, so empty only outside a cluster) there is no download source, and a
  mismatching file now fails the bootstrap with an error naming each source tried, where it used to start. The image's own `/app/hands-binary` is still tried first and, where it works, no shared file is looked at. Where the mount is writable by sandboxes (an NFS export without root squash), a file written there could
  otherwise have started inside every sandbox, the ones that hold the Hands token and the user's keys included. A Brain that cannot hash its
  binary (no file at `BRAIN_BUNDLED_HANDS_BINARY`) does not offer the shared source and logs `brain.hands_digest.unavailable`; the digest is not
  taken at all when `CLAW_DEPLOY_ROOT` is empty. Not compatible with a mount that holds a binary of another build than the Brain's: a sandbox whose image has no usable
  `/app/hands-binary` now downloads from Brain, as it does with no mount. So `claw/deploy/deploy.sh` and `claw/deploy/upgrade.sh` write the mount from a Ready Brain pod of the
  Deployment's current revision (not picked by tag, which can be pushed again; its own `/app/hands-binary`, renamed into place; a failed copy only warns, and where Brain is rolled again while it runs the copy is made again for the Brain that runs, three times at most), once Brain's rollout has completed: after it in `deploy.sh` (it copied before the
  chart was applied, from the API pod of the release being replaced), after the old pods have exited in a full upgrade and in `--only-brain` (which copied from an API pod it had not
  upgraded; a sandbox of a new pod downloads from Brain until then), and after `brain.min_version` is re-pointed in `--rollback` (which left the newer binary behind). `upgrade.sh --only-hands` rewrites the file from the Brain that runs (it waits for a rollout of Brain still going to complete first)
  and refuses a TAG other than the one Brain runs, because a Hands of another tag could not reach a sandbox. `--only-api` and `--skip-shared-assets` leave the mount as it is. A Brain rolled any other way
  (`helm upgrade` by hand, the top-level `deploy/upgrade.sh`) leaves the old file, and its sandboxes download from Brain until `upgrade.sh -n <ns> --only-hands` (TAG the one Brain runs)
  rewrites it. The in-place restart goes through the same sources, so one that reaches the shared source copies and hashes the file first (seconds for ~90MB, and the
  download after a mismatch), inside its existing `SANDBOX_HANDS_RESTART_EXEC_DEADLINE_MS`. A Hands that an earlier Brain started straight from the mount is still found and replaced by the in-place restart.
- Agent Sandbox: the Python SDK and `sandbox-cli` (`sandbox/sdk-python`, package `agent_sandbox`) are removed, with the Sphinx
  site under `docs/` that documented them, its workflow, `make verify-docs` and the pip audit and Dependabot entries. Clients use
  the E2B SDK or the HTTP API.
- Claw: every sandbox goes through the sandbox control plane's E2B API, with the requesting user's key. Brain creates Hands,
  app, review and multi-node cluster sandboxes there, waits on `GET /ext/v1/sandboxes/{id}`, finds a session's, a message's or an app
  run's sandboxes by their `primus-claw/*` labels (`GET /ext/v1/sandboxes?state=running,pending&metadata=...`) and kills them with
  `DELETE`; the API stops sandboxes and backfills platform facts (from `endPod` or `pods`) the same way.
  `CLAW_DEPLOY_MODE=kubernetes` is refused at start-up, and `deploy.sh` and `upgrade.sh` refuse a namespace whose
  `primus-claw-secrets` records it before rendering anything. A release that left `CLAW_DEPLOY_MODE` unset installed the
  kubernetes (BYOK) mode; its BYOK users and their sessions do not carry over. `E2B_API_URL` (`grantSigningKey.e2bApiUrl`,
  read by api and brain; empty uses `SAFE_API_URL`) names the control plane, and `SANDBOX_ROUTER_URL` is required: Brain
  refuses to start without it. Needs the sandbox control plane of this release, with its SandboxGrant CRD applied first and
  `E2B_LABEL_KEY_PREFIXES` including `primus-claw/` and `team`. `E2B_HANDS_TEMPLATE`, `E2B_REVIEW_TEMPLATE`,
  `E2B_CLUSTER_TEMPLATES`, `E2B_HANDS_ENV_NAMES`, `E2B_API_URL` and `E2B_SANDBOX_URL` are recorded in `values.<ns>.env` and
  re-rendered by `upgrade.sh`. Sandbox handles carry the provider `e2b`; one recorded as `safe-workload` is read as
  `e2b`. The API offers a requested review a sandbox only when `E2B_REVIEW_TEMPLATE` is set. The browser terminal (`/v1/sessions/:id/terminal`, its ticket and WebSocket routes, the
  `TERMINAL_*` settings and the `claw_terminal_tickets` schema) is removed: an E2B sandbox has no web terminal. See "Upgrade
  Note: Sandboxes Through the E2B API" in `claw/deploy/README.md`.
- Claw, personal agent: the reviews others ask of a person are summed up, not told line by line. The person a review is asked of no
  longer hears that it started and how it ended (the personal agent's two lines, and a "Run completed" card per review), and the
  one who asked no longer hears that it waits for a slot, started or approved but is not merged yet. Instead Claw sends the person
  one message per interval (`/approvals summary <minutes>|off`, 15 to 1440, 60 by default; the terminal summary's setting, which it
  now also governs; 60 where remote agents are not enabled; `off` sends none) when reviews asked of them ended: per pull request,
  how it ended and how many times it was reviewed, how many are still open and whether any waits for them. What needs the person is
  unchanged and comes at once (a held merge or approval with its card, a failed review, a question, a merge a conflict blocks); the one who asked is
  still told the end, a failure, a wait for the reviewer, changes requested and a comment. The session of a review item
  no longer produces a `run.completed` notification (a webhook subscribed to it gets none for it; `run.failed` is unchanged, and a
  session bound to a pull request that no review item runs in is announced as any other). Deploy Claw before the personal agent: the personal agent needs the Claw release with this entry, or the person a
  review is asked of hears nothing of it until Claw is rolled. The summary key is `params.review_digest` on the item and its index is
  `idx_work_items_review_digest` (idempotent DDL at start); nothing else of the schema changes.
- Claw, personal agent: a review sent for a person by their coordinator (a message posted into their own chat through the deployment's
  on-behalf route, `channel_context.via: "on_behalf"`) is quiet on that person's side. Claw says so in a new optional field of the review
  handoff, `review.origin: "on_behalf"` (the protocol's `AssistantReviewHandoff`; absent for a message the person typed, and a value a
  channel does not know is read as absent, so a channel that ignores it keeps its old behaviour), keeps it in the handoff's record
  (`claw_assistant_review_handoffs.origin`, nullable, idempotent DDL at start) and on the item the channel starts from it (`params.origin`,
  also kept by a restart; a request's body cannot set it), and answers with it on that item (the optional `origin: "on_behalf"` of the
  protocol's `StartedReview` in the answer to `POST /v1/assistant/reviews`). The personal agent goes quiet only for an item whose answer
  says so, so an older Claw pod that took the handoff leaves the review told as any review is (its receipt, its card, its progress lines). Where it
  goes quiet, the personal agent sends the person no receipt (unless the review waits for a slot, did not start, or its reviewer cannot be
  reached for a confirmation), no card and no progress line but a failure. Claw sums up how those reviews ended (but not one the person
  stopped themselves) in one message at the person's `/approvals summary` interval, apart from the summary the reviewer gets (`params.review_digest`): this one is kept on the item as
  `params.requester_digest`, with its own index `idx_work_items_requester_digest`, and says how they ended (a line for each pull request, the
  first eight, then how many more), whom the person asked (the reviewer's name, else who the review acts as), how many are still open and
  how many failed. A failure still reaches the person at once through the personal agent's follow (what that follow does at its 24-hour
  deadline is in the personal agent's changelog), and a merge that a conflict blocks through Claw's own notice to them, which is
  unchanged. The echo line of such a request in the person's chat is written
  by the deployment's plugin that serves `POST /primus-claw-agent/on-behalf` and is unchanged. Deploy Claw before the personal agent: the
  personal agent needs the Claw release with this entry to be told `origin` (with an older Claw, or a pod of it that did not record it, it stays as it was), and a Claw ahead of a
  personal agent that does not read the field only adds the summary to the old lines for a while.

- Claw: a review whose held write lapsed is run again by the server instead of asking its reviewer "Review <pull request> again?". When
  the approval or merge a review held for the acting user went stale (the head moved before they answered) or expired (nobody
  answered in 24 hours), the next sweep queues the review's first words once more in its own session, and asks nobody; the new run is
  held for the acting user exactly as the first was, so nothing is granted that was not, and a review asked of someone else still
  passes the reviewer's switch and turn budget first. The same goes for the run after the pull request's author pushed to clear a
  blocked merge, which used to be run once. Limits stay as limits: at most 3 automatic runs of one item in any 24 hours, an expired
  write run again once per commit, and a run that cannot be queued is not retried; each reports to the reviewer as blocked, says which,
  and asks only `Restart the review of <pull request>?`. Items an earlier version left in "needs you" with the old question (for
  example the review of `AMD-AGI/PrimusClaw#954`) are open and are picked up by the next sweep after the deploy, with nobody's
  answer. The deep review's instructions say that a request repeated in the same session means the earlier hold is over. See
  `claw/docs/github-review.md`.
- Claw: one session, one seat. A seat is now one conversation of an agent on the user's machine (`claw_devenv_seats.conversation_ref`,
  the agent's own id of it), not a folder: six named Claude Code sessions in one folder are six seats, each called what that session is
  called (as `/agents` shows it), each with its own confirmed role, alias, queue, guess and cards (still one guess card at a time, at
  most three a day). Every conversation a connector reports and every one a session open through Claw holds is a seat. A seat of a
  folder made before moves to the session that occupies it (its session's conversation, else the one open there now, else its latest),
  keeping its alias, role and auto dispatch; where that conversation already had a seat holding less of the user's words, the two become
  one, with the other's tasks (when both hold the user's words, the next session there is tried; a folder's seat none is left for
  takes no task, `seat_unbound`, rather than a guessed session). A task for a seat takes over that very conversation (or goes into the session holding it), never a new
  session in its folder (`new_session` for such a seat is refused, `seat_new_session`). When the machine refuses to start the session that was to take over (or type into) the seat's conversation because that conversation is not there (`unknown_session` as that session's first word; the same reason later, for a session the machine no longer knows, only closes that session), the task fails saying so, and the seat is
  `gone` in the roster and refused (`seat_gone`) until its machine lists that conversation again; one a session open through Claw held,
  closed on a machine where no agent takes conversations over, is `gone` too. Prompts `router-seats-v3`, `router-dispatch-v2`.
- Connector: the Claude Code hooks (the session hooks and the approval hooks) are installed and kept in place by the connector
  itself, as it keeps itself up to date. Every start, including the first run after an auto-upgrade, makes sure each Claude
  config directory it serves has them and that they run the installation that is running (stale node or script paths are
  rewritten), with one line in the connector log when something changed and nothing shown to the person. Only entries marked
  `--managed-by claw-connector` change; the file is written through a rename under a lock, re-read if another writer changed
  it meanwhile, and backed up once (`settings.json.bak-claw-<time>`) before the first change to anything of the person's.
  `init` and `pair` no longer ask or print a command: they add the hooks unless `--no-hooks` / `--no-approval-hooks`. An
  explicit no is kept for good in `claude-hooks.json` in the configuration directory: `hooks uninstall` (`--approvals` for the
  approval hooks only), `--no-hooks` / `--no-approval-hooks`, or a no to the question 0.1.23 to 0.3.4 asked; `hooks install`
  (`--approvals`) and `--hooks` take it back. `hooks install` now installs the approval hooks too, unless they were taken out
  or `CLAW_APPROVAL_HOOKS=off` is set. Versions up to 0.3.4 recorded no other no, so the first start after the upgrade reads it
  from what is in place, once: a set none of whose hooks is in an existing Claude config directory stays out there; `init`
  and `pair` run after the upgrade add both sets.
  The one-time question about the approval hooks after other commands is gone. Codex and Cursor hooks are unchanged (Codex
  needs the person to trust a new hook). See `connector/README.md`, "The Claude Code hooks are kept in place".
- Claw, Agent Sandbox: a sandbox template says how its sandbox mounts its workspace's storage with `workspaceStorage`:
  `"on"` (the default, as before), `"off"` (none of it; the SaFE Workload gets
  `primus-safe.workload.use.workspace.storage: "false"`) or `"readOnly"` (all of it read-only, init containers
  included, without the per-user directory; the Workload gets `primus-safe.workload.workspace.storage.readonly: "true"`,
  which needs a SaFE that knows it). A template's `host_mounts` now need `"off"` or `"readOnly"` where Agent Sandbox
  reads the template (the nested `template` when it carries the `fromImage`), or the manifest is refused
  (`422 app_manifest_invalid`, at `sandbox_templates[i].workspaceStorage`): a read-only mount beneath the workspace's
  read-write mount protected nothing, since the sandbox could write the same directory through its parent, and the
  sandbox platform's pod admission refuses such a mount on external nodes, where the create then hung until its
  pending timeout. Any other value is refused too. Apply the updated CodeInterpreter CRD before rolling the control
  plane. The grant service refuses to issue or extend a grant whose template has a hostPath volume with the storage
  on, and a sandbox is not created from a grant template that has host paths with the storage on. `"readOnly"`
  requires the sandbox to keep all its writes on local disk; roll it out per template with a canary. Incompatible: a
  manifest with `host_mounts` registered before this change is refused until it sets `workspaceStorage`.
- Claw, personal agent: the message for a terminal turn that ended while nobody was at it says which conversation first. Its
  title is the conversation's name (as Claude Code's session list shows it, else its title) with its status (finished, or
  stopped with an error and why); one small line names the tool, the machine, the folder and the item number. Then what the
  agent did, in whole sentences from the start of its last answer (from its summary block or last paragraph when the
  connector had to cut it), never a tail that starts mid-sentence; its whole last answer folds out under *Show all*; buttons
  send `/agent attach <ref>` (for a conversation its connector lists) and `/approvals mute #<item>` as the user's own
  message. Claw sends what the card shows as `remote.end` on the `assistant.say` (`kind` `done` or `error`), with text for a
  channel that shows no cards; the rules of when it is said (one per conversation every five minutes, `/approvals off`,
  mute) are unchanged.
- Connector, Claw, personal agent: a terminal turn's end is pushed at once only when a person started that turn (typed at
  the terminal, a queued prompt, an accepted suggestion, a slash command), when its answer asks the person something or waits
  for their decision (a question at the end, or explicit choice, approval or confirmation words in Chinese or English), or when
  it failed. The connector reads who started the turn from Claude Code's transcript (`origin.kind`, `promptSource`) and sends it
  as `origin` on `terminal_turn_end`; ends of turns nobody typed (another session's message, a schedule, a hook) that follow one
  another before the terminal has been quiet a minute are sent as one, the newest, with `turns`, `earlier` and `since` (at the
  latest fifteen minutes after the first; `failed_earlier` and `asked_earlier` count failures and questions among them, and
  `earlier_failed` marks which of `earlier` failed; such a run is pushed, and its message and card lead with that earlier turn's
  question or error in whole sentences, or say how many earlier turns asked or failed when their words are no longer carried,
  before the latest turn's result), and a new
  prompt holds an end not yet told until its own turn ends. Claw gathers the ends it does not push (the earlier turns of a run
  it does push, and the ends the five-minute gap holds back, too) on the conversation's item and says, at most once per
  conversation every hour, what it did since: how many turns, how many failed, the latest result in whole sentences, and
  whether anything asked the person (`remote.kind` `progress`). `/approvals summary <minutes>|off` (15 to 1440; `PUT
  /v1/remote-agents/approvals/summary`, read back on `GET /v1/remote-agents/approvals` as `summary_minutes`) sets the interval;
  `/approvals off`, a mute and quiet hours hold summaries as they hold every push. A connector before this release, a Claude
  Code without these transcript fields, and Codex are told as before.
- Agent Sandbox: a GPU template's CPU, memory, pod storage and `/dev/shm` now come from the template when it sets them,
  instead of always 24 CPU, 224Gi memory, 187.5Gi storage and 125Gi shared memory per card. A sandbox can ask for what
  it needs (for example 16 CPU and 448Gi for two cards, or 32 CPU and 1792Gi for eight) and leave the rest of the node
  to CPU sandboxes. Before, `resources` on a grant or owner policy template with GPU counts was silently overwritten.
  Each of `cpu`, `memory` and `ephemeral-storage` in `resources.requests`/`resources.limits` is resolved on its own: a
  value given only as a request is also the limit, one given only as a limit is also the request, and one given in
  neither keeps the per-card size times the card count. `/dev/shm` is the spec's `gpu.sharedMemory`, else 125Gi per card
  lowered to the memory limit when that is smaller. The card count still comes only from `perGpuCount`. A template with
  no `resources` or `gpu` is sized exactly as before. A value that is zero, negative or not a quantity, a request above
  its limit, a shared memory above the memory limit, any other resource name on a GPU template, or a `gpu` key other than
  `sharedMemory` (`count`, `product` and `resourceName` are still accepted and ignored, so a stored policy with them keeps
  applying), is refused with `400` (`invalid_grant` or `invalid_owner_policy`) naming the field, and nothing is
  registered. A template without GPU counts keeps its `resources` as written, and its `cpu`, `memory` and
  `ephemeral-storage` are now checked the same way. Claw already passes a manifest template's fields through unchanged, so an app manifest's
  `sandbox_templates` entries can set these now. See `sandbox/docs/E2B.md` (GPU template size). Deploy the sandbox control
  plane (`agent-sandbox-controlplane`); Claw is unchanged. Templates registered before the release keep their size until
  their grant is issued again.
- Claw: an app task's `deadline_at` is the run's own time limit, the smaller of the manifest's
  `limits.max_runtime_sec` and the request's `resources.grant.max_runtime_sec`, counted from the run's creation: the
  moment the Brain stops it. It used to be the generic task budget (72 hours) from the task's start, which said
  nothing about when the run would end. An app run with neither limit keeps that budget, and other tasks are
  unchanged. A run whose request asked for less than its manifest's limit is now stopped at the request's (the Brain
  used to stop it at the manifest's only). The deadline backstop now gives an app run its application's
  `stop_grace_sec` (at most an hour) past the deadline before it closes the task, so it no longer closes a run the
  Brain is still stopping as `run_budget_exhausted`.
  The request's `resources.grant.max_runtime_sec`, the manifest's `limits.max_runtime_sec` and
  `APP_SANDBOX_CAPS.max_runtime_sec` must now be a whole number of seconds from 1 to 2147483 (about 24.8 days): a
  fraction or 0, which the grant issuer already refused, or a longer limit, is refused at admission with
  `400 app_resources_invalid` (an `APP_SANDBOX_CAPS` outside it stops the API at start-up). Limits in use today are at
  most 259200 seconds.
- Claw API: a review asked of someone else ("review and merge", R asking X) is now merged with the reviewer's account
  whenever the reviewer can merge it, and the requester's own account is used only when the reviewer cannot, and only on
  the requester's yes. Under X's `fully_auto` the merge is made at once; under `high_risk_confirm` a held merge waits for
  X's own confirmation, and the review items' sweep no longer merges it with R's account because it is held (it reads the
  pull request with X's account only and asks R nothing). When X approved and X's merge of the current head was refused
  because X's account may not merge there (`no_merge_permission`, or the new refusal `merge_not_permitted`: GitHub
  refused the merge with a 403, 405 or 422, or a merge-queue refusal, in its words for a permission, such as a protected
  branch that restricts who may push; a 403 in other words, or one with Retry-After or a rate limit, is not one, since a
  retry may get past it), the sweep asks R once per head, with the same
  gates as before (R wrote the pull request and may push, X's approval of the head is on GitHub, CI green, no open thread,
  merge state `CLEAN`, strictly: unlike X's own merge, `UNSTABLE` is not read as open even when only checks the base
  branch does not require failed, and a branch with a merge queue no longer lifts this gate, so R is not asked and R's
  account queues nothing while the state is `UNSTABLE` or `BLOCKED`): a `claw_github_confirmations` row of the new kind `requester_merge` whose acting user is R, sent to
  R's own assistant conversation as an `assistant.say` carrying `confirm_write` (kind `github_merge`): "X 已批准 …，但 X
  没有合入权限；要用你自己的账号合入吗？" with 合入 and 不合 (or `批准 #<ref>` / `拒绝 #<ref>`). R's yes, through the
  same decision routes as any held write, reads every gate again and the head must be the one R was asked about; then R's
  account merges (or queues) it, audited as `gh_pr_merge_as_requester`, and a held merge of X's for that head closes as
  merged by R. R's no leaves it unmerged and ends the item; R is not asked again for that head. The item stays in
  progress while R's answer is awaited, and X is not asked about R's question. The sweep always reads the pull request
  with X's account first, and uses R's account only once that read shows X's merge of the current head was refused, so a
  push after X's refusal is read with X's account only and R's credential is not fetched. Review items opened before this change
  follow the new rule after the deploy: a merge held for X waits for X, and R is asked only as above.
- Personal agent: the receipt for "请 X 帮我 review 并合入" says plainly who merges: "X 批准后，用 X 的账号合入", with
  "（X 需要确认，TA 确认之前不会合入）" when X's merge waits for X, and "X 没有合入权限时，会先问你要不要用你自己的账号合入。"
  when Claw may ask the asker; the old "（X 那边被拦下的合入，会用你自己的 GitHub 账号合，前提是 PR 是你提的）" is gone. A
  card for a held merge (the reviewer's, or the asker's question) now has 合入 and 不合 ("Merge" and "Don't merge")
  instead of "不要".
- Personal agent: a result Claw delivered without an Accept (`delivered_version` on the message's item, from a Claw with
  `CLAW_ASSISTANT_AUTO_DELIVER` on) is shown as a result card instead of the "Accept vN" card: "v2 delivered" ("v2 已交付"),
  or "v1 delivered; still watching PR owner/repo#7" ("v1 已交付，继续盯 PR owner/repo#7") while the item follows its pull
  request, with what the assistant said and "Reply to me to have it changed." ("要改直接回复我。"), and no buttons. The
  system's own notice of such a result is its words alone, and a later say about the item that puts a choice or offers
  replies of its own keeps its choice card and replies. An Accept pressed on a card drawn before the result was
  delivered says it was delivered and there is nothing to accept; an item that still waits for an Accept gets its card and
  buttons as before. The retry refusal at the limit of running tasks no longer suggests accepting one.
- Connector: on a paired machine whose configuration is on the container's own file system, the note on where to keep
  it no longer names the personal agent's bot: it says to "ask the assistant in your chat for a new pairing command".
  The bot's earlier default name collides with third-party products, and each deployment now names its bot itself.
  The connector's README and test fixtures name the personal agent and the chat instead (#837, #838).
- Personal agent: the worker's `inbound message` line for a Teams activity also says when the client sent the message:
  `client_ts` (the activity's `localTimestamp`, the client's own clock with its zone offset), `server_ts` (the activity's
  `timestamp`, or in a 1:1 chat the time its message id encodes), `client_lag_raw_ms` (the second less the first, as
  measured) and `client_lag_ms` (the same lag, only when it lies between 0 and 24 hours; otherwise the two clocks disagree
  and only the raw value is logged), and `client_msg_id` when the client put its own message id in `channelData`. A
  message that reaches the bot late can now be told apart: a large `client_lag_ms` means the client held it, a small one
  that it was sent late. Only values of a timestamp's or an id's shape are logged; never the text or who sent it
  (#872).
- Sandbox, personal agent: site parameters are no longer kept in the repository. Incompatible for a deployment that
  applies these files from a checkout: `params-global.yaml` and `params-global-crusoe.yaml` under
  `sandbox/deploy/k8s/admission/` named one deployment's own namespaces, and `params-example.yaml`, with placeholder
  namespaces, replaces them. The header of `sandbox-pod-guardrails.yaml` now says that a deployment keeps its parameters
  and binding in its own configuration and applies them as before (the parameters and binding with `kubectl apply`, then
  the policy); copy your parameters out of the previous release before you move to this one. The live ConfigMap and
  binding of a deployment that applied the old files are untouched. The two Grafana alert files,
  `sandbox/deploy/k8s/alerts/sandbox-cleanup-alerts.yaml` and `personal-agent/deploy/teams-ingress-alerts.yaml`, name
  their contact point as `${ALERT_RECEIVER}` instead of one fixed receiver, and their headers show how to apply them with
  `envsubst` (the sandbox file needs it now: applied as it is, it names a receiver that does not exist).
- Sandbox: a template spec may set `priority` (0, 1 or 2), the SaFE Workload priority of its sandboxes. The Workload
  priority is the create metadata `agent-sandbox.io/priority` on a template that is not sealed, lowered to the template
  `priority` (else 1) when above it; else the template `priority`, else medium (1) instead of high (2). A sealed template ignores the create metadata and applies only its own
  `priority`. A template `priority` outside 0 to 2 refuses the create with `500 template_spec_invalid`. A SaFE that
  checks high priority on sandbox Workloads admits priority 2 only for an owner who may set high priority in the
  workspace. No peer version is needed.
### Fixed

- Assistant: a time it read with a tool is given in the user's time zone alone, unless they ask for UTC or another zone. The tools answer in UTC, and half of the replies to a question
  about a time gave the UTC time beside the local one, a third a note on the conversion; a time without a zone, as the platform's MCP server
  writes it, could be passed on as if it were local. In a worker's report a time with a `T` or marked UTC is converted, any other is
  repeated as the worker wrote it. "Your dev environment is offline (last online ...)" gives its time in the zone the
  user's chat names too, and in UTC when it names none.
- Assistant: "how many pull requests do I have open in PrimusClaw" is no longer answered with 0 when there are some. The assistant searched
  for the user's pull requests with the repository's name as a word, which GitHub looks for in titles and texts. `issue_search` now says so, and
  a search of one person's pull requests or issues with a word can also carry the count and the numbers per repository without the
  word (`without_words`). When it does is under "Lists" in `claw/docs/github-mcp.md`.
- Brain: `web_fetch` keeps the whole date of a page that shows only a part of it. An element such as `<time>` or GitHub's `<relative-time>`
  that shows "16 Jul", "last month" or nothing, and holds the date in `datetime`, is followed by that date, `16 Jul 03:28
  (2026-07-16T03:28:58Z)`, unless the year is shown. Before, the assistant could not tell the year of a release from its GitHub page.
- Sandboxes: a sandbox whose node Autopilot has not bought yet waits in more of the cases that end on their own. It was given up on after 5
  minutes (`SANDBOX_UNSCHEDULABLE_TIMEOUT_SECONDS`, `sandbox_unschedulable`) when the account of its creator was at the scheduler's per-user
  limit in a pool that submits as the creator, and when the pool's last job was not taken, did not start or brought no node up, a purchase was
  still being made or had no answer yet, or a read that comes before a purchase failed. These are waits for capacity now, and the user is told
  the reason. A refusal that needs a person still ends after 5 minutes: an account that is not authorized or has no association, a
  pool whose configuration or partition is wrong, an excluded host.
- Claw: the assistant gives its last answer in one sentence when the user asks for that. It took "in one sentence, please" for
  the question asked again, which it answers with how the new answer compares with the last one, so about one in four of
  these replies had a second sentence ("nothing changed", or what the data does not show). A limit of the data now goes
  inside the one sentence. The router's prompt is router-v27 (router-v35 with the review tools).
- Sandbox: under `llm-only` the addresses a sandbox reaches directly are `127.0.0.1`, `::1` and its pod IP. Another loopback address and a
  link-local address are treated as any other host: over IPv4 the egress sidecar answers DNS sent to them and the transparent proxy
  takes TCP, and over IPv6 both are rejected. On a node without ip6tables, routing rules refuse IPv6 instead.
  This makes `llm-only` the same on every kind of node, virtual-kubelet nodes among them. A program in the sandbox that listens on
  another loopback address, such as `127.0.0.2`, is not reachable under `llm-only`. Takes effect for sandboxes created after the
  envd-injector image is updated. See `sandbox/docs/egress-control.md`.
- Sandbox: under `llm-only` a sandbox resolves the names of the LLM hosts only. The egress sidecar answers its DNS over UDP and TCP
  and gives `NXDOMAIN` for every other name, and the transparent proxy looks up no host that the policy refuses. The sidecar
  keeps the nameservers and search domains that the Pod had at its start, and reads no hosts file. Takes effect for sandboxes
  created after the envd-injector image is updated. The sidecar listens on 127.0.0.1:18053. See `sandbox/docs/egress-control.md`.
- Assistant: a turn that wrote its short line ("Checking now") in the same step as a lookup, and its answer as plain text, has that
  answer delivered. When the lookup ended before the line went out, the line was taken for the answer and the answer was dropped.
  The `start` event of a tool call (`toolUsed`) now carries `turn`, the step that made the call, as `AssistantMessage` does.
- Personal agent 0.16.8: a code block in an answer that takes more than one chat message is code in each of them. The messages are cut at 3,000
  characters; a cut inside a block left the rest of the code as plain text, without its indentation. The block is now closed at the end of
  one message and opened again, with the same first line, in the next. This goes for the assistant, for a session's own answer and for an
  agent on a connected machine; a note that the rest was cut no longer ends up inside the code. A block whose first line is over 500
  characters is the exception: it is cut as before, and such a note can stand inside it. And an assistant's reply with a code block is
  said in a message of its own, not in the card that comes with it: a card shows code as plain lines.
- Naming one of several seats (`seat_set`): when the assistant asks which one is meant, the answer now works after the machine has
  renamed the session, or when the user answers only "A". Each of the tool's choices carries its seat's id, and the assistant passes
  that id instead of a name that may be gone. A long session name, shown cut with "…", is found when it is quoted back that way.
- `seat_roster` with a machine, agent, folder or name looks at all of the user's listed seats. It used to take the first 40 (confirmed
  ones first) and compare only those, so for a user with more it could say that no seat was there.
- Claw: a session's event stream (`GET /v1/chat/sessions/:id/messages`) sends its history in the order the events were published. The API
  replicas store events at the same time, and the history came in the order of the rows: opened again, a session whose turn had ended could
  show as still running, and a finished tool call too, for as long as the session existed. An event stored more than 100 rows late
  can still come after later ones. The JSON windows (`mode=replay`) keep the
  order of the rows.
- Assistant: asked for a change in a system it only has lookups for, it says in the first line that the change cannot be made from
  there, and gives the record's id for whoever runs that system. It could ask which record to delete, as if it would then delete
  it, or start a work item that had no tool for it.
- Assistant and personal agent 0.16.8: the assistant's cards that create or cancel a scheduled task, the line after the press and the daily
  brief's status say when the task runs in words ("每天 09:00（北京时间）", "Monday to Friday at 08:30 (Europe/Berlin)") in place of the cron
  expression, and so does the assistant when it puts a work item's `trigger_create` to the person. A schedule that a few words do not
  say exactly keeps its expression. The `approval.requested` notification of a session of one's own still lists the tool's inputs as
  they are, as it does for every tool.
- Assistant: "我是谁" is answered with the user's name, read with the server's own tool for it. Without a question mark it was taken for
  "who are you" and answered with who the assistant is.
- Assistant: what one of the platform's own systems is ("what is Claw?") is answered from the platform reference, when the deployment has
  one. A system whose tools the assistant has was described from the names of its tools, and Claw as the assistant itself.
- Assistant: "start a sandbox" is answered with what should run in it, also when an earlier work item only started one. With such
  an item in the list the assistant did the same again and said that the sandbox was ready, while it was gone when the item ended.
  The same holds when the user then asks to keep one open with nothing in it.
- Assistant: a name that no work item has ("how is X going?") is looked for in every system the assistant can read that has named
  work (the agent board, Dispatron's plans, the user's SaFE workloads) before it says that it did not find it, and it says where
  it looked. It said that there was no such work item, and looked nowhere.
- Assistant: which environment variables are set is answered with their names, a workload's from its record and a sandbox's from a
  work item that lists the names alone, never with values. When no environment is named, it asks which one. It said that it could
  not see them, and offered to run `env`, which prints the values.
- Assistant: who mentioned the user on the agent board is looked for in every repository before it answers. With 24 repositories it
  asked 10 to 13 of them, said which were left and offered to do the rest.
- Assistant: the reply style of the chat no longer asks for longer answers than the assistant's own length: its numbers of bullets
  and lines come after that. A yes-or-no question gets its answer in one line, without what nobody asked. A list, a table or
  an explanation in detail is still given in full.
- Assistant: a SaFE call that waits for a person's approval shows the scripts it runs as text, not as cut Base64: the start scripts
  (`entry_points`, `entry_point`) and the `script` input of a node job. The run's own credentials and those of the known shapes are
  masked in the decoded script; no masking saw them in the Base64. A credential in any other form is shown as it is. The approval says
  how many parts are masked and how many characters are left out, and then that the script is not shown in full. Bytes that are not text
  and characters that do not show are written out. A value that is not standard Base64 is labelled so, and only its first 80 characters
  are shown. The scripts take the room that one chat message leaves them. An approver's edit that sends a masked script back is refused.
  The model that writes the summary on the card is told that the call runs a script, and is not given the script. The main command of a
  Ray job is in `env`, which stays hidden: the approval says so when a Ray job is created, and says it with an "if" when `env` of an
  existing workload is changed. In English, the content of every held write, not only of these calls, now stands under "The content:"
  instead of "It would write:".
- Assistant: what a worker puts to a person for approval is text they can read: its commands and scripts are not compressed, not encoded a
  second time and not put together from variables or a download. The text of a script or a command too long for the approval is handed over
  as a file first and named in the call's description, where the call has one, and the files an item's worker has delivered are now sent to
  the person before the approval of its next write, not only with its next report. A file store that does not answer holds an approval up for
  five seconds at most; the approval then goes first, and the file follows. So do the files beyond the first 50.
- Assistant: a file a worker was asked to make is handed over also when its task names a path for it in the workspace, or only asks for its
  content. A folder of files is to be handed over as one archive; a worker still leaves that out in about half of the tasks that make
  several files. "Write a file that prints 100 random numbers" was answered with a path the user cannot
  open. Where the routing and result discipline is on (`CLAW_ASSISTANT_ROUTE_DISCIPLINE`), an answer that names a file with an
  extension directly under `/workspace` which the worker wrote there, in a call of its file tools or a shell redirect that succeeded, is
  refused while the worker has delivered no file: it hands the file over, or leaves the path out when the file is not for the user. A path
  of a job's container or an image is not refused, nor is one without an extension (`/workspace/Makefile`), which may be a folder.
- Assistant: with the routing and result discipline on (`CLAW_ASSISTANT_ROUTE_DISCIPLINE`), an answer is refused also when it names a file
  the worker wrote by its name alone ("random100.txt has 100 lines"), and no file was delivered. Only the file's path was looked for.
- Claw: a turn that runs on a read-only token (`CLAW_IDENTITY_TOKEN_READ_ONLY_CLIENT_IDS`) no longer waits for a person to approve a
  write. The write is refused at once and the model is told so. It was held for `HITL_DECISION_TIMEOUT_MS`, although the server refuses
  every write made with that token, approved or not. In the request Brain gets this is `decision_wait_ms: 0`.
- Assistant reviews: a message with no number in it ("actually just review it, don't merge", "PrimusClaw's") is about the pull
  request the user named in their own signed-in message before it, up to ten minutes earlier. It was refused, and the user was told
  that they had not named one. A pull request that is only in words they quoted or forwarded, or in a message posted for them, is
  still never started this way. The same holds for changing a review that has started (`review_restart`) when the user has others:
  it was refused with `item_not_in_message`. When the user takes back the merge of a request that did not start, the answer says
  that no review is running and nothing will be merged.
- Assistant reviews: a review asked for in another person's name, in a chat that cannot hand it over (an API or web client), is
  answered at once with that and with where to ask for it. The assistant asked which person was meant, and the reply it offered
  could not start the review.
- Assistant: a message the model gave no answer to is no longer said to be about "internal addresses, credentials or something else
  unsafe". The model declines harmless questions too, and why is not known. The notice now says that there was no answer and asks for
  the message to be put another way. This notice, and the ones for a turn that failed, was stopped or had its answer held back, now
  name the message they answer (`turn_message_id`) in the session's events. The delivery to a channel is unchanged.
- Assistant: a number in a reply is the lookup's own total. Asked how many upstream pull requests there are, it gave the right total and
  then split it by state from the newest 50, and a full first page of notifications was told as all of them. A count of one kind is now
  read with that filter or left out, and an answer from a full page says there may be more ("at least 30 unread").
- Assistant: a workspace the user has no access to is no longer said to be gone, nor the ones they can use said to be all the platform
  has: the reply says that it sees only what they may see.
- Assistant: "which projects do we have" is answered with the platform's systems, not with the user's own work items (where
  `CLAW_ASSISTANT_KNOWLEDGE_SKILLS` names a skill that lists them).
- Assistant: what is new on the agent board is read from the user's notifications, read and unread, which cover every board they follow.
  It was read board by board, so the answer could cover a few boards only.
- Assistant: a long list a tool returned (over 6,000 characters, 10 items or more) comes with the number of its items also when all of
  them fit, and with a note that it may be one page of more. When it does not fit, the counts now include a `level` (a run's
  colour), and the names of all items are given where they are short and together fit 1,500 characters. A list that fitted was counted by the model, often
  wrongly, and of 24 boards the reply knew the few that were shown.
- Assistant: "who mentioned me on the board", and whether one person did, is looked up in every repository of the board.
  Who wrote is read in the comments of the topics found: of all of them for one person, else of the five newest. A search of some
  repositories says no only of those. It was read from the notifications, which do not say who wrote. This is one lookup per
  repository, so with 24 of them the first reply takes about ten seconds longer. A project the user names that is in none of their work items is looked for in the board's list of repositories; the
  assistant used to say that it did not know it.
- Assistant: how often a plan of Dispatron was green or red over some days is read from its trend, by each run's level and not by its state:
  a run can succeed and be red.
- Assistant: the assistant is told that a worker has the shell and the files, in a sandbox of its own, and no longer that it has none
  itself, which it repeated to the user as a refusal; asked whether a program is there, it may have a worker look. Asked for a sandbox with nothing named to run in it, it asks what should run: it
  used to start a work item, and the sandbox was gone when that ended.
- Assistant: "how do I see the pools" (or nodes, or jobs) is answered with the list and not with the name of a tool the user cannot call. The
  latest version of a project whose GitHub repository is a legacy one is read from the project's own release notes.
- Assistant: for how many pull requests were merged or closed in all, `pr_list` and the refusal of a search now say how to get the
  total (`since` and `per_page` 1, for fewer than 2,000 closed ones). The assistant gave the newest 50 of them as the answer.
- Assistant reviews: a request whose pull request the service will not review (`pr_check_failed`) is told that nothing was started, no review
  runs and nothing will be merged. For a pull request already merged, the answer says that no review was started; it said "no review
  was asked for" to users who had asked for one.
- `POST /v1/sessions` (API): `config.primus_anthropic_compat` is refused with `400 config.primus_anthropic_compat is server-managed`. Only
  the Anthropic-compatible routes write it. The MCP servers a session already holds there are checked at each of its turns as those of a
  message are.
- Sandbox: under `llm-only`, TCP from a sandbox to its own pod IP was redirected to the transparent proxy, which accepted the connection
  and then dropped it, and other packets to the pod IP were rejected; only 127.0.0.0/8 was exempt. A program that listens on the pod IP
  and connects to itself there could not start: `ray start --head` waits for its GCS at the pod IP and fails after about 13 minutes with
  "Timed out while waiting for GCS to become available", and a `torchrun` or Gloo job on one node ends with "Connection closed by peer" or
  "Failed to recv, got 0 bytes". The nat and filter chains now also let through packets to the sandbox's own
  addresses (`-m addrtype --dst-type LOCAL`), which never leave its network namespace. Takes effect for sandboxes whose network is cut after
  envd is updated. See `sandbox/docs/egress-control.md`.
- A task that waited for a session and can no longer be sent (its text too long, the session gone) could stay marked as waiting after
  it was reported as failed, when two looks at that session's queue ran at the same moment. A task that has left the queue is no
  longer put back into it.
- The super-agent evaluation finds a number that stands beside another one: `200` in "HTTP/1.1 200 OK" or in a log line. It took the
  spaces out first, read "1.1200", and failed a right reply. A number in groups of three ("1 200") is still one number.
- The super-agent evaluation reads every title on the person's board as a name when it judges the language of a reply. An English
  report that listed items with Chinese titles failed as not English when no call of the turn had read those titles.
- The super-agent evaluation no longer takes these numbers for work items named without their title: a pull request, an issue or a board
  topic the case read, in an earlier turn too; the entries of a list under a bold heading that names pull requests or topics; a number in
  brackets after a plan's name; and the item a message is sent with, which the person sees beside it.
- The super-agent evaluation's case that asks which SaFE workspaces the user has accepts an answer read from the user's own record,
  and checks that every workspace in it is named. It took only a read of the workspace list, and no name was checked.
- The super-agent evaluation grades all of the answer the user saw. In a case of several turns the judge is also given the earlier
  answers, and an item's answer that came in several messages is judged as a whole; it read only the last message. A fact named only
  before the last message counts when the judge passes the answer. Length, language and time are still those of the last message.
- The super-agent evaluation no longer takes the numbers of a list counted as topics or issues ("#2, #3, #4 三个话题") for work items
  named without their title, nor the number of an item from before the case that a message is sent with. A run now prints the work items
  that are open on the board when it starts, and leaves them as they are.
- When the judge of the super-agent evaluation refuses to grade an answer, the model in `EVAL_JUDGE_FALLBACK_MODEL` grades it instead. An
  attempt no judge gave a verdict on is reported as not graded and left out of pass@1, unless another check failed it: that is a FAIL,
  and so is a FAIL whose second vote is refused. The run exits 1 for each of them, as before.
- A task the assistant hands to a session by the name the user gave it ("let docs run the tests") now tells the agent that the name is
  the session it is in. The agent did not know the name, could take it for another machine, and answered that it could not find it.
- The assistant asks "I think <session> handles ..." only about a conversation in use: one its machine says is open, except a run of a
  single prompt (connector 0.3.21 and later say which are), or one a chat used within a day. It used to ask about any conversation
  written within a week. A guess the user asks for is still put to them whatever its age.
- Assistant: a Chinese, Japanese or Korean reply written as plain text no longer starts with the short English note the model
  wrote to itself before using a tool ("Need the policy first."). Brain also sends the answer without those one-line notes on
  the completion (`answer_text`); any other text is kept.
- API: files attached to a message in an ordinary chat session (`channel_context.files` of `POST /v1/sessions/:id/messages`)
  reach the agent. Only an assistant's session read them, so the agent answered that the message had no attachment although
  the files were in the session's uploads. The turn is now told each file's path under `/workspace/.uploads/`, is shown the
  images, keeps both when the message waits in the queue, and later turns' history names them; the transcript keeps the
  message as typed. The queue table gains a `files` column, added at start-up.
  The line that names the files is not taken for the person's own words: a memory write cannot quote it, and the run is named
  after the message alone.
- A sha256 is no longer shown as `<redacted>` when the text says it is one: a `sha256:` image or file digest, a value
  right after a `sha256`, `checksum` or `digest` label, or a `sha256sum` output line under a line that says `sha256sum`,
  `sha256`, `checksum` or `digest`. Other 64-character hex strings, known secrets, and hashes on or right
  under a line that names a token, key, password, signature or other credential are still redacted. So are hashes on
  or right under a line of more than 32768 characters: searching such a line for a credential's name took about a second for 2 MB.
- A sha256 is also kept when its label is Chinese (`摘要：`, `校验和：`, `哈希值：`) and the line, or the one above it, names
  sha256, or when the label says `SHA-256 hash`; an answer in Chinese showed such a digest as `<redacted>`. Next to a
  credential's word it is still masked, and more of those words are known in Chinese.
- A sha256 is also kept when it stands under the line that names it, as answers often write it: alone (`The sha256 of a.txt is:`, then the
  digest), or after a file's name in a list or a table (`- a.txt: `), where one line introduces all its rows. That line must end by naming
  sha256 and say that a value follows (a colon, "is", all bold, a table's header), with nothing after the name that could name another
  value; blank lines, code fences and a table's rule may stand between. A line that only names an algorithm (`algorithm: sha256`,
  `hkdf-sha256`, `TLS_AES_128_GCM_SHA256`) introduces nothing, nor does a comment, an indented line or an item of a list, and a setting
  (`vault.kek=`, `app.master: `) is no file's name. Beside a credential's word, in the row or in that line, the digest is still masked,
  and a PIN, a recovery, access or activation code, a seed phrase and a key derivation function (`hkdf-sha256: `) now count as one. It is
  also kept in `sha256 of the download: ` and after `sha256sum a.txt: `.
- Brain: the bucket of the background commands' rows (`BG_HANDLE_ROWS`) is created with `BG_HANDLE_ROWS_REPLICAS` replicas (new; it
  falls back to `NATS_REPLICAS`, 3 by default), as the other buckets are. It was created with one, so the restart of one NATS server
  interrupted background commands. A single-node NATS where `NATS_REPLICAS` is not 1 sets `BG_HANDLE_ROWS_REPLICAS=1`, as it does for the
  other buckets, or Brain does not start before the bucket exists. A bucket that exists keeps its count: where the setting is more
  than 1, raise it once with `nats stream edit KV_BG_HANDLE_ROWS --replicas <that count>`.
- API: `POST /v1/sessions/:id/upload` keeps the folder a file's name carries. The multipart parser cut every filename to its last part,
  so an uploaded folder arrived flat, and of two files with one name sent to a session in different folders the later replaced the
  earlier: two screenshots pasted into two chat messages are both `image-1.png`. `uploaded[].path` and `s3_url` now carry the folder,
  and a folder's `.git`, `node_modules`, `dist` and `build` are skipped, as documented in the route. A file sent with a bare name or an
  absolute path is still stored by its name alone.
- Assistant: how a scheduled run is going (a daily CI, a nightly, a top-model or release plan) is read from the scheduler that runs it
  (`router-read-v21`), not only from a board of results. Since the assistant reads Pulse's daily figures itself, "how is the daily CI
  going" was answered "no data yet today" from Pulse, while Dispatron had today's run running and yesterday's failed. On eight such
  questions asked three times each, the first lookups reached Dispatron 13 times of 24 before and 24 of 24 now; questions about the
  leaderboard, sessions and upstream pull requests still go to Pulse.
- Brain: the transcript files of an attempt that is retried (`-attemptN.jsonl`) or stopped by a pod shutdown
  (`-sigterm-*.jsonl`) carry `toolStats` in their header, as the other transcripts do: the run's tool calls as of its last
  checkpoint. It is left out when nothing counted them (no checkpoint yet, or a script run). A user's stop of a script run
  that had been resumed leaves it out too, where it reported zeroes.
- Agent Sandbox: switching a sandbox to `llm-only` no longer returns `503 sandbox_unavailable` when the first
  confirm hop is cut by the new restriction. The control plane asks envd once more on a new request; if the
  policy is already applied it answers success. No peer version is needed.
- Claw: a sandbox template of an app manifest that names no `fromImage` gets the run's image. Claw wrote the
  inherited image as `image`, which Agent Sandbox does not read, so such a run was refused with `503 grant_issue_failed` or
  could start no sandbox. A nested `template` without a `fromImage` gets it there; with `host_mounts`, `workspaceStorage`
  then belongs in the nested `template` too. Templates that name a `fromImage` are sent unchanged.
- Security: the values of a SaFE secret (`secret_create`, `secret_update`) and an addon's Helm values (`addon_create`,
  `addon_update`) are masked in approval cards and notifications, in stored and streamed events, and in Brain's
  `tool.call` log line. The card still says which secret or addon is changed, with the names of the secret's parameters
  or the top-level keys of the Helm values, and carries no model summary. The call is made with the original values, and
  Brain refuses one that would write a mask back as a value.
- Brain: an MCP spec key named `__proto__` no longer becomes the normalised spec's prototype, so a field read through it
  cannot pass a guard that looks at the spec's own keys. A failed MCP connect now closes its transport, so an SSE server
  that refused the connection is no longer asked again every few seconds for ever.
- A notification whose receiver answers `410` with `{"status": "blocked"}` (the personal agent with `OUTBOUND_MODE=direct`,
  for a person who has blocked its bot) is reported to the caller of a service notice as `unreachable` with reason
  `blocked`. The notice state route also takes `{"state": "blocked"}` for a held notice the chat app could not send. The
  personal agent gives the `410` from the release with its own entry for this (before it, a blocked send was answered `503`
  and sent again for up to 24 hours). With an older Claw the `410` drops the notification the same way and a service notice
  reads `unreachable` with reason `no_chat`.
- Connector: a permission request of a workflow's agent is answered through the approval hook, like the main conversation's: Claude
  Code shows its dialog while the hook waits, so the card offers every option and its answer no longer depends on the connector
  recognising the dialog on the screen. Only the request of a subagent the Agent tool started is still released to the terminal and
  answered with a key; while another's request for the same command is open on that pane it is held instead, and the audit log
  says why an Agent tool subagent's request was held (`approval_held`).
- Connector: a card is withdrawn, and an *allow* that came too late is said, as soon as the call's result is in the asking agent's
  transcript (read at most every 10 s), without waiting for the rest of its batch of calls.
- Connector: a card whose request was still waiting when the connector was killed is withdrawn at its next start (`cancelled`,
  by `connector_restart`). Until now only a released request's was, and any other stayed in the chat.
- Connector: an *allow* tapped on a card after the call had already been refused at the terminal is said not to have taken
  effect (`terminal_prompt` with `result: "not_applied"`), instead of the card showing it as allowed with nothing more. This
  needs a Claude Code that records who refused the call (`toolDenialKind` in its transcript; measured on 2.1.351, 2.1.354
  and 2.1.355); with another, the card shows the answer as before.
- Connector: a second and later message to a conversation open in a tmux pane is typed into the terminal as soon as the one
  before it is recorded there (submitted, or in Claude Code's queue), no longer only once that one's turn has ended. Each still
  gets its own `turn_end`, in the order sent: one that is refused is refused at once (`command_rejected`), and its end waits for
  those before it. When the person at the terminal queued the same words first, the first of the two to come out of the queue is
  theirs (see the known limits for what was queued before the chat attached). A `cancel` that stops a turn of the phone's own no longer drops the messages
  already in Claude Code's queue: they run next and are followed to their ends; only a message not submitted yet is refused
  (`cancelled`).
- Personal agent: in a chat attached to a conversation that is typed into a terminal, `/stop` no longer says the messages sent
  behind the running turn were withdrawn, and goes on reading them: the connector refuses by name any it does not run.
  A message sent there while the agent works is no longer answered with an offer to send `/stop`, which would interrupt the
  work in the terminal: it says that the message goes to the terminal.
- Connector and personal agent, for a conversation typed into a tmux pane:
  - a message that went into the turn of an earlier one ends with `folded: true`, and the chat says nothing for it instead of
    "no text output"; the turn that took it in ends with `whole_reply: true`, and the chat shows all of its text, so an
    answer written before a later tool call is not lost (text too long for the chat is cut at its start, and says so);
  - `/stop` during an answer sends the part already written before the turn's end, so it no longer shows at the top of the
    next reply;
  - a `/stop` while the person at the terminal is using it interrupts nothing and no longer reports the submitted messages
    `cancelled`: they are followed to their ends, and the chat says nothing was interrupted
    (`terminal_not_interrupted`);
  - a second `/stop` before the stopped turn's end was read no longer drops the queued messages the chat said it keeps;
  - after a connector restart the chat says once that the terminal may still be running what was sent: look there before
    sending it again. It no longer says the turn was cut short, or to send "continue".
- Connector: a message typed into a busy terminal that took the Enter more than about 3 seconds late was reported
  `terminal_input_failed` although it ran, so sending it again ran it twice. The Enter now has as long as the pasted text has to
  show (20 seconds) before the message is said to have failed.
- The entries above need connector 0.3.20 and personal agent 0.16.3; Claw needs nothing. Upgrade the
  personal agent first: with an older one, connector 0.3.20 leaves the chat saying "no text output" for a message that went
  into an earlier turn, and that `/stop` withdrew queued messages which still run. With an older connector the newer
  personal agent tells each message's end as before, except for its new line about a restart, said once per message.
- Known limits of the above: of what the person at the terminal had queued before the chat attached, only what is in the last 20
  updates read then is known; when the chat queues the same words as an older one that still waits, its message ends with the
  person's turn, and its own run is shown as the terminal's. A Claw assistant task item does not report the instructions the terminal keeps after a `/stop`,
  and its end of a `folded` message carries no answer text of its own. With the connector offline, `/stop`, and leaving the
  session, still say the queued messages were dropped, although those the terminal already has run.
- Personal agent 0.16.4: a chat message that Claude Code's queue in a busy terminal has already taken is said to be in the terminal, and
  taken in at the agent's next step or once the current turn ends, no longer to go in only when that turn ends.
- Personal agent 0.16.5: an assistant's answer to a message sent from a phone or a tablet carries the worker's own rating card
  instead of Teams' thumbs, which there never reach the worker.
- Connector 0.3.23: a message queued behind a turn in which the agent's process died is now answered by the agent started afresh. When
  the agent's connection was seen to close before its process was gone, the message went to the dead agent and ended with an error; a
  `resume` in that moment closed the session. In a conversation that can be taken over, the next message was also sent back for the
  first ten seconds (`recently_written`), over what the agent itself had written last.
- Connector 0.3.23: what a terminal's conversation wrote while the connector restarted (it upgraded itself, `service restart`, a stop and a
  start) is now sent once it is back, each line once. It was never sent, so a chat that follows the terminal missed an answer that came
  in those seconds. After a crash or a kill, more than 10 minutes, or more than 4 MiB of transcript, the connector goes on from the end
  of the conversation, as before. The first restart into this version is still such a gap: the version it replaces records nothing.
- Connector 0.3.23: a turn whose end a chat has shown is no longer told again as "your terminal has finished" when that chat leaves the
  conversation within a minute of it. Whether a chat follows the conversation was looked at only once that minute was over.
- Connector 0.3.23: a connector started while paused (`claw-connector pause`) no longer follows the terminals a chat was following: it
  sent on what they wrote although the machine was paused. On `resume` those chats follow their terminals again, from then on; until now
  only a restart brought that back. What a terminal writes during a pause is not sent to the chats that follow it.
- Connector 0.3.22: a conversation open in a terminal: when Claude Code answers background work that a message sent from the chat or a
  task started there, the connector now ends that turn with a `turn_end` that names no prompt (`agent_initiated`), so the late answer
  is told. It was sent without an end, and nobody was told of it. Work the person at the terminal started is left alone. A personal
  agent before 0.16.7 can take that end for the end of a message sent meanwhile: upgrade it first. A message that starts with a code
  comment (`//`, `/*`) or with a file's path is typed into the terminal: Claude Code takes it as a prompt. It was refused as a command.
- Connector 0.3.21: the conversations a heartbeat reports (`capabilities.resumable`, at most twelve) are first those a terminal has open or
  the connector holds, then the newest others, so a terminal left alone for a day is no longer pushed out by newer runs. A run no
  terminal has (`claude -p`, a program using the SDK, a background session) says `one_shot: true`, comes last and is only watched:
  a message for it is no longer typed into the pane it was started from. An open terminal carries the name its person gave it. A client that does
  not know `one_shot` lists such a run as before.
- Connector 0.3.21: a step of a conversation open in a terminal is sent as it starts. In its auto permission mode Claude Code (measured on
  2.1.358) writes the assistant's entry seconds after the command started, for a short command only together with its result, so a chat
  showed the step only once it was over. The step is now read from whichever comes first, that entry or the line Claude Code writes at the
  start, and sent once. Words the agent wrote before the call can then come after the step.
- Connector 0.3.21: once the terminal has a message, the phone is told so for each message (`terminal_input_queued` with
  `held: "terminal"`), also for one sent behind another and for one that waited for a question or someone's half-typed text and then
  went in at the prompt. It was said of the first open message only, so a chat went on showing that the others waited. A personal
  agent before 0.16.6 shows that notice on the answer it is reading, until the next step: upgrade it first.
- Personal agent 0.16.6, for a chat attached to an agent's session: `/stop` stops the assistant only and never the session, which has a
  Stop button of its own in the lists too; a card button that arrives twice is handled once; each message sent to a busy terminal is
  answered at once with where it is; the small text under an answer says the step that runs now; and `/agents` lists only what
  can be used now, with the rest behind "Earlier sessions". See its own changelog.
- Claw deploy: the NATS pods of `deploy/nats-values.yaml` request CPU and memory (`250m` and `1Gi`, memory limit `4Gi`, no
  CPU limit). They ran without requests, so a workload that filled a node could leave the replica there without the CPU to
  keep its place in the cluster. On an existing deployment, the next `deploy.sh` run without `--skip-nats`, or the next
  `make-dev-account.sh` run, restarts the three NATS pods one at a time.
- Claw: an app run whose command keeps exiting says so. Its failure reason was only `app run ended: restarts exhausted`,
  which reads like a platform fault. When the last attempt ended with the application process gone, the reason now adds the
  exit code of the command and the path of `app.log`, or says that no exit status was recorded. To record that code for a
  command that writes no `exit.json`, a shell (`bash`, or `sh` where there is none) now stays between the sandbox and the
  command as the leader of its process group. Runs out of restarts for a lost sandbox or a failed start read as before.
- Claw: a model that refuses while it is calling a tool fails the run as the model declining (`model_refused`), whether or not
  it had written text before, and so does a sub-agent's run, which its caller is told has failed. A half written call was
  read as a cut off answer, asked for again three times and reported as an agent error. No tool call of a refused turn is run
  any more, complete ones included. `content_filter` on the OpenAI wire, which is how a gateway reports a refusal there, is
  read as one, so a `content_filter` turn with nothing in it now ends a silent run as `model_refused`. A refusal that is only
  text is the run's answer, as before.
- Connector: a card is withdrawn when Claude Code denies the request by itself. A safety-check dialog of a workflow's agent that
  nobody answers is denied after two minutes (measured on 2.1.354 and 2.1.355), and its card stayed on the phone until that agent
  finished. The connector now installs a `PostToolBatch` approval hook, which carries the denial, and the card says the request is
  no longer waiting, not that it was answered in the terminal (`by: "timeout"`). It also reads the title of a workflow agent's
  dialog (`from the "<name>" workflow`): until now an answer on such a card was not pressed there, and the card could stay after
  the question was answered at the terminal.
- Connector, Claw: an answer given on a card just before Claude Code denies the request by itself is said not to have taken effect.
  Until now the card kept showing the answer, and nothing told that the command had not run. The connector sends `terminal_prompt`
  with `result: "not_applied", why: "auto_denied"`; a Claw without this change says that the answer was not pressed on the terminal.
  This holds for a main conversation's request too, and when the denied call was made together with a longer one: the connector
  remembers what was allowed on a card until the call has a result.
- Connector: a card no longer outlives the request it is for. A subagent that the conversation stops (`TaskStop`) takes its cards
  with it at once, as does one stopped by a key while its dialog waits behind another's, within about 8 seconds. An answer given
  on such a card before that is told as not applied and presses nothing.
- Connector: a dialog whose reason Claude Code draws as plain text (2.1.355: `This shell -c script runs rm and could not be
  checked`), or whose title has the name a subagent was given, is matched to its request. Until now an answer on the card was
  not applied there, and the card stayed after the question was answered at the terminal.
- Connector: a card is no longer withdrawn while a `!` command runs in the foreground of the terminal. Claude Code keeps its
  dialogs back until that command is done, and the empty input box was read as a dialog that had been answered.
- Connector: a permission request that a Claude Code subagent raises shows in the terminal again while its card is out. Claude
  Code (measured on 2.1.354 and 2.1.355) draws that dialog only once the approval hook has exited, so the terminal showed nothing
  for as long as the card waited. A subagent's `Bash` request from a tmux pane (`terminal_answer` on) whose dialog the pane
  can show whole is now released: the card offers *Yes* and *No*, the hook exits at once, and an answer on the card is applied by pressing that one key on the dialog, waiting
  until it is that request's turn and the input box is empty (`terminal_prompt` results `waiting`, and `not_applied` when the key was never pressed). Elsewhere the
  hook waits as before and the card says the terminal asks only after it (`terminal_asks: "after_answer"`). The card's notice
  names the subagent (`asked_by`). Claw words the new values; an older Claw reads `after_answer` as asking alongside, says nothing
  of the new results and names no one.
- Connector: a card is withdrawn a few seconds after its `Bash` request was answered at a tmux terminal, without waiting for the
  command to finish (not while the input box holds text, or
  for a dialog too tall for its pane). The prompt of Claude Code 2.1.354 (its `esc to cancel` footer in lower case) and one drawn above an input box
  that holds text are read again, so a card's answer is no longer left unpressed there.

- Claw, personal agent: the `claw` and `personal-agent-teams` images run on `node:26-bookworm-slim` at Node.js 26.15.1 (base
  digest `sha256:91800df0...`, it was 26.13.1), which fixes CVE-2026-143945, a memory corruption in `JSON.parse` of a malformed,
  deeply nested document in Node.js 26 up to 26.15.0. The Node.js advisory
  (<https://nodejs.org/en/blog/vulnerability/december-2026-json-parse-vulnerability>) rates it critical and reports a process crash and
  a remote code execution reproduced against an official 26.15.0 binary; it names no workaround, and a `try`/`catch` around
  `JSON.parse` does not help. A deployment that serves requests from Node.js 26 below 26.15.1 should roll to an image of this fix.
  Node.js 22 and 24 are not affected. The connector runs on the user's own Node.js and bundles none: on Node.js 22 or 24 it needs
  nothing, on Node.js 26 it needs 26.15.1 or newer. The Hands binary is compiled with Bun, carries no Node.js runtime and is not
  changed by this. The same base also carries the Debian builds the base-image gate had exempted (libpam, libzstd1, zlib1g,
  util-linux, libc6, login and passwd), so `.trivyignore.yaml` is empty again and the runtime images no longer name those packages
  in their apt step. No peer version is needed.
- Claw: the assistant's router answers about the user's own live data, and about a change their role refuses, from rules of its own and
  from the platform knowledge skill's notes. In the 12-20 evaluation after Claw 0.7.8, "my running tasks" was answered with every task of
  the workspaces the user can see and the names of the other users (3 of 3 tries), a node type's 8 GPUs was said to be a workspace's free
  GPUs (5 of 6), and a privileged run and a highest-priority run were each started as a work item that sent the user a confirmation card
  for a request their role is refused (4 of 4). Now (1) the read section (`router-read-v20`) says that "my ..." is the asking user's own
  (read who the user is with the server's own whoami or self read, filter by that identity, say "none" when none), with other people's
  names, counts and items left out unless the user asked about them (a group the user names, such as "my team's jobs", is answered as that
  group); that what is free or left is the remainder the thing's own record reports, never a per-unit figure of a node type; and that a
  change the user may not make because it needs a permission or role they lack is answered with what it needs, who can grant it and what
  they can do instead, never started (the rule to call `work_create` before any lookup gives way to it: the user's role is read first, and
  the item starts only after they confirm); (2) with `CLAW_ASSISTANT_KNOWLEDGE_SKILLS` set, the knowledge section (`router-knowledge-v3`)
  and the per-message skill list send the router to the skill's index before any lookup of the platform's data and before any change it
  would start, not only for a how-to question, because the index can carry the skill's notes on that platform's tools (which tool and
  field, which change needs which grant, the words of its screens). Those names stay in the operator's skill, not in this repository; the
  router follows a note over its own reading of a tool's description, checks the user's own record for a grant before a change that needs
  one, and does not send the user to a console screen an entry says does not show a thing. Two costs of (2): a question that needs a
  lookup reads the index in a step before it (one more model round), and a user who does hold a grant a change needs is asked to confirm
  in words before the item starts, because the lookup that showed their role closes the turn to starting work. No setting, schema or
  protocol change. Part (1) applies to every deployment whose router has lookups, with or without a knowledge skill; part (2) only where
  the setting is on, and a skill with no such notes then costs only the extra step. See `claw/docs/platform-defaults.md`.
- Claw: a burst of session deletions (a retention pass deletes hundreds at once, and a sweep pass finishes about one) no longer logs
  `session_cleanup.stuck` for sessions that are only waiting their turn, and one directory with a few hundred objects no longer holds
  the sweep for ninety seconds. A pass started the last session it had time for with whatever budget was left, which was too little to
  reach the first file, so the attempt was recorded as a failure and reported half an hour later; it now starts a session only with at
  least ten seconds of its budget left (the whole budget where that is smaller, and the first session of a pass always starts), and
  `session_cleanup.stuck` names a deletion only after its third attempt. A new warn line, `session_cleanup.backlog` (`due`,
  `oldestDueSec`), says when more deletions are due than one pass takes on. The walk of a deleted session's files followed each page of
  a directory with the continuation token, which the object store this was measured on never answered from the third page of a wide
  directory (the client's thirty-second timeout, tried three times); it pages with `StartAfter` instead, and every S3 call of a walk
  that has a deadline is aborted at it and counted as the budget running out, not as a failure. No setting changes and no peer
  version is needed.
- Claw: a burst of session deletions drains about four times faster, and a deletion that is deleting objects is no longer reported as
  stuck. The sweep took one deleted session per pass and a session's walk of its files is a chain of small listings, so a pass deleted
  a few hundred objects and stopped: a retention batch of 315 sessions took over a day. A pass now works on up to
  `SESSION_CLEANUP_CONCURRENCY` sessions at a time (default 4, at most 8, 1 is the old behaviour), each with what is left of the pass's
  budget, taking them in the order they were scheduled, so a session that ran out of time still goes behind every other that was due.
  A session that had failed three or more times and then deleted objects stayed in `session_cleanup.stuck`, which says retrying is not
  fixing it, until it finished; a pass that ends only on the budget (it deleted objects and nothing failed) now clears the failures
  counted before it, so a row is reported for what it has failed at since it last made progress (a row the previous version left
  counted is cleared by its own next pass). A pass that ran out of time having deleted nothing, even one that found the files already
  gone, is recorded as a failed attempt and backs off, as one that never reached the files already was. A setting is new, with a
  default; no peer version is needed.
- Claw: a batch of deleted sessions drains faster, and a deletion that is slow is reported instead of silent. Most of the sessions
  a retention batch left pending are thousands of directories of one or two objects each, a walk of their files listed one directory at a
  time, and a pass deleted a few hundred objects of each: 114 sessions still had files in the bucket a day and a half after they were deleted,
  every one `budget` with no failure on record, so nothing was reported. A pass now lists up to `SESSION_CLEANUP_WALK_CONCURRENCY` directories
  of a session at once (default 4, which is also the most; 1 is the old walk; the request that deletes a session still lists one), with the session's
  deletes held to sixteen in flight however many directories are walked. `session_cleanup.stuck` also names a deletion that has been
  pending for `SESSION_CLEANUP_OVERDUE_SEC` (default six hours) whatever it has been doing, with `reason: "overdue"`; the line a failing
  deletion produced is unchanged (`reason: "failing"`). `session_cleanup.backlog` gains `oldestDeletedSec`, and `session_cleanup.pass_complete`
  gains `lanes` and `walkers`. Two settings are new, with defaults; no peer version is needed.
- Connector: an approval card that nobody answers for an hour is no longer told to its owner as "answered in the terminal", and a dialog left
  on the terminal once its card is gone is no longer forgotten. The hook that waits for a card was given the card's own hour as its `timeout`,
  so Claude Code stopped it a moment before the connector's timer ended the card (3599.8 s after the card was made, twice in one day), the
  connector took a stopped hook for the person's answer, Claw said "answered in the terminal" of a request nobody had answered, and the dialog
  stood on the screen for 41 hours with nothing to tell anyone. Now: (1) the `timeout` of the `PermissionRequest` hook (Claude Code's and
  Codex's) is the card's time plus a minute, 3660 s (an earlier release's Claude Code entry in `settings.json` is rewritten at the next start of
  the connector, a Codex one in `hooks.json` after a self-upgrade or by `hooks install --agent codex`), so the connector's own timer ends the
  card first (`timeout`, which Claw says as "no longer waiting"); that time now counts from the hook's ask, not from when Claw had the session open; (2) a hook that goes away when its time is up all the same (an entry not
  rewritten yet, in a Claude Code that read it at its start) is a `timeout` too, and one that goes away sooner (the person's answer interrupted
  the turn, someone typed where Codex asked, it was killed) says nothing of an answer: the card is `moved_on`, "no longer waiting", and the audit
  line `approval_withdrawn` says `waited_ms` and, for a hook that went away, `cause: "hook_gone"`; `terminal`, "answered in the terminal", is now
  said only of a call that ran (`PostToolUse`; Cursor's `afterShellExecution` and `afterMCPExecution`), no longer of a Cursor Ctrl-C or new prompt
  during its hold (`moved_on`) or of the end of its session (`session_end`); (3) a call that failed (Claude Code's `PostToolUseFailure`, Cursor's `postToolUseFailure`) is
  `moved_on` as well: it may have been allowed at the terminal and failed after, or failed or been refused without anyone being asked, and the
  event does not say which; (4) for a conversation open in a tmux pane,
  a question that stays on its screen for 10 seconds while no card of that conversation waits on the phone (nor the end of one still on its way
  to Claw, which would count it as unanswered and skip the wait for good) is reported as `activity: "waiting"`
  (`waiting_for` "permission prompt" or "input needed", `waiting_on` the question in one line, scrubbed as the one a queued message names), until it
  is gone, so Claw tells the owner after a minute that the terminal waits for them. The pane is read, never typed into, at most every 5 seconds
  and at most eight panes in a pass (the ones read longest ago first), and not at all with `terminal_input = false`; a registry row that already
  says `waiting` is not second-guessed. A card ended as `moved_on` is marked by `claw-v0.7.2` or later (an older Claw leaves it as it was, as
  since 0.3.13); nothing else here needs a newer Claw. Release 0.3.14.
- Sandbox: an E2B create that the backend answers with its own status and code returns that answer:
  `400 safe_backend_required`, `400 workspace_required`, `403 namespace_not_admitted` and
  `503 namespace_admission_unavailable` on the `direct` backend. They returned `500 sandbox_create_failed` with the
  code in the message. The sandbox record still ends as `sandbox_create_failed: ...`. No peer version is needed.
- Claw and personal agent: an answer from the platform's knowledge skill reaches the user with its sources far more often. In the 12-19
  evaluation after Claw 0.7.7, 14 of 40 usage answers carried no source: 3 wrote an angle-bracket placeholder (`<registry>/custom/<path>`)
  in a code span, which the API read as an HTML tag and then dropped every source of the message; 2 wrote a markdown link to the
  documentation in the text, which drops them all (one of them wrote no `[n]` either); 4 passed `sources` and wrote no `[n]`; 5 passed no
  `sources` (3 had read a page, 2 had read none). Now (1) a placeholder, `<` and an ASCII letter, then letters, digits, spaces and `_+-`, then `>`, is no link in the
  API's `makesLink` and in the personal agent's (it names no address: an HTML link or an autolink needs a `=`, `:`, `@` or `/` in the
  brackets, and the name is not `a` or `area`), while an address, a markdown link, a closing tag and a tag with an attribute (`<a href>`
  too) still make one and cite nothing; and (2) the first `say` after a router turn read documentation pages, when it cites none of
  them (a GitHub source is not one), is refused once as `citation_needed`, told what to do (write `[n]` and pass the page in `sources`;
  leave addresses and links out of the text), and the second `say` is not asked again, so an answer that uses none of the pages (it
  says the documentation does not state it) costs one more model round and this check does not hold it a second time. Brain counts the
  documentation pages its lookups kept and sends the count in the `say` request's `_meta["claw/sources_offered"]` (`CITE_OFFERED_META`),
  once in a run, in the request's `_meta`, which is Brain's and not the model's; a call that threw before the API answered does not use
  the ask up. A source is still only ever one a tool produced, and the text is never changed. The router's knowledge prompt is `router-knowledge-v2` (a source and its `[n]` go together; no address or link to the
  documentation in the text). An older Brain sends no count and nothing is asked; an older API ignores it. The personal agent needs its
  next release to show cards for a text with a placeholder in it. See `claw/docs/platform-defaults.md`.
- Claw: `GET /v1/sessions/{id}/files/{path}` answered `404 file not found` for a file the session's last turn had not finished saving. A
  turn ends on the session before Brain uploads its `/workspace`, so a client that read a result at the turn's end (a Dispatron digest
  worker did, 0.7 s after it, and then deleted the session) was told the file had never been written and lost it. While that save is
  running, a file that is not in the store is now `409` with `Retry-After: 2` and
  `{"ok": false, "error": "workspace_saving", "retryable": true, "retry_after_seconds": 2, "saving": {"message_id", "since"}}`; it is `404`
  once the save has finished, or when no save follows the turn. A file that is in the store is served as before, and a save state that
  cannot be read is a `500`, not a `404`. A client that reads every 4xx from this route as final has to treat `409 workspace_saving` as
  "ask again" (a missing file during a save used to be a 404). Needs a Brain from `claw-v0.1.2` to say that a save follows the turn.
  The contract is in `claw/docs/sandbox-session-lifecycle.md`.
- Claw: Brain's end-of-turn workspace save of a session that is deleted while it runs repeated its failed upload round twice more and
  ended in `s3.sync.exhausted` at error level. After a round fails it now asks whether the session was deleted, and if so stops at once,
  logs `s3.sync_stopped_session_deleted` at info level and reports the save finished with nothing kept. A deleted session no longer gets
  the `workspace_sync_empty` status ("no files under /workspace at sync time") either.
- Claw: a run whose model declined the request (the upstream ended the turn with `stop_reason: "refusal"` and no content) was counted as an
  empty turn: Brain asked the model again, was refused again, and failed the task with `agent_error` and the English sentence "The model
  ended its turn without any text or tool call twice in a row". The turn is now recognised as the model declining: it is not asked again,
  the run ends failed with `failure_reason: "model_refused"` (and is not redelivered), and the user is told in their language, English or
  Chinese, that the model declined this request. `failure_message` carries that sentence; the `task.failed` log line is a warning for it, no
  longer an error. The assistant tells a router turn that ended this way as declined, by the code. A genuinely empty turn that is not a
  refusal behaves as before. See `claw/docs/run-api.md`.
- Connector and Claw: the card for a subagent's permission prompt was withdrawn within a moment of the main conversation's next prompt or
  turn end (a message from another session, a scheduled task, a background agent reporting back, the end of a turn) and rewritten to say it
  had been answered in the terminal, while the prompt was still on the terminal screen, so nothing could answer it from the phone. In one
  connector's audit 13 of 15 subagent requests ended that way, each within 100 ms of a main-conversation prompt. The connector now records
  which agent asked (Claude Code's `agent_id`), and the main conversation's `UserPromptSubmit`, `Stop` and `StopFailure` settle only the main
  conversation's own requests; a subagent's request is settled by its own call's result (`PostToolUse`, `PostToolUseFailure` of that
  agent), by its own `SubagentStop`, by the end of the conversation, or after the hour. `SubagentStop` is a new approval hook: a connector
  that installed the approval hooks earlier adds it on its next start (`hooks install --approvals` does it at once). Who ended a request now
  says what is known: `terminal` only when the call's own result (or Claude Code stopping the hook) showed that the terminal answered it;
  `moved_on` (new in `permission_resolved.by`) when the agent's turn went on without such a sign, and `session_end` when the conversation
  ended. Claw marks the card "answered in the terminal" for the first only, and "no longer waiting" for the others. A connector that
  reports `moved_on` needs this Claw for the card to be marked (an older Claw leaves such a card as it was), so Claw goes first. Codex
  and Cursor requests are not told apart by agent: a Codex request ended by a new prompt or a turn's end now also reads "no longer
  waiting", and Cursor's are unchanged. Needs `claw-v0.7.2` for the card to be marked (an older Claw leaves it as it was). Release 0.3.13.
- Claw: a conversation open in a terminal whose owner has no assistant to tell was retried at every sweep for as long as it waited (one owner
  logged 926 `terminal_wait_notice told=false` lines in 9.5 minutes, from every replica). A notice that cannot be told is now tried again
  after 30 seconds, then after twice as long each time, at most every 15 minutes, kept on the row so that every replica keeps it; it is
  told as before once the owner has an assistant. Two columns are added to `claw_remote_terminal_waits` (`attempts`, `retry_after`) when
  the API starts.
- Claw and personal agent: an image in a forwarded Teams message was uploaded to the assistant's session and named in the message, but the
  router was never shown it, and answered that it could not open the image. The Bot Connector, which a forwarded image is fetched from,
  names no image type, so the file went up as `application/octet-stream`; Claw showed the router only a file whose type is an image type,
  or whose type is missing and whose name is an image name. The personal agent now sends a pasted image with the media type its bytes say
  (`image/png`, `image/jpeg`, `image/gif` or `image/webp`; it already refused any other bytes), and Claw takes the generic
  `application/octet-stream` as no type, so such a file is shown by its image name (a pasted image with no name is called `image-<n>.<ext>`
  from its bytes). Any other type still decides whatever the name says, and Brain still reads the bytes before it shows an image. A personal agent
  older than this fix is mended by Claw alone. Needs no newer peer.
- Agent Sandbox: a synchronous create (`POST /sandboxes`, `POST /v2/sandboxes`) is no longer refused with `400 invalid_sandbox` for a
  `agent-sandbox.io/pending-timeout` of 3541 seconds or more. The refusal added with the synchronous create wait (#1027) rejected every
  create that sets such a pending timeout under the default `--max-create-wait` of 3600 seconds, among them the 3599 and 3600 that
  Hyperloom always sends. The Router now holds a synchronous create open for its pending timeout plus 60 seconds whatever the value, and one
  that sets none for one hour plus 60 seconds. A template whose pending timeout is above one hour, or a keyed replay of a longer
  original, is cut there unless the create sets that pending timeout; a keyed create is held for its own pending timeout plus 60 seconds when
  that is longer.
  `--max-create-wait` and the chart value `router.config.maxCreateWaitSeconds` are gone: the flag is accepted and ignored, and the control
  plane no longer refuses to start with a value below 10 minutes. The Higress ingress in front of the Router sets no timeout of its own: the
  chart drops the `higress.io/timeout`, `proxy-read-timeout` and `proxy-send-timeout` annotations (3720 seconds before), and
  `deploy/scripts/install.sh` disables the stream idle timeout of the gateway on the public, router and upstream routes (1800 seconds before).
  On nginx the chart sets `proxy-read-timeout` and `proxy-send-timeout` to 86460 seconds, since nginx applies 60 seconds when they are unset.
  An existing release keeps its annotations until the chart is upgraded, and a client sets its own timeout on a synchronous create. Needs
  nothing of Claw or the personal agent. See `sandbox/docs/E2B.md`, "Synchronous create".

- Agent Sandbox: a download or other streamed response from a sandbox that broke part-way reached the client as a complete response.
  When the Router lost the upstream body after it had started the response (a hop's idle timeout cut it, the sandbox ended, the
  connection was reset), `httputil.ReverseProxy` aborts the handler with `http.ErrAbortHandler` so that the client sees the failure,
  but the Router's recovery middleware (`gin.RecoveryWithWriter`) took that panic for a dead client, logged it and let the handler
  return. `net/http` then sent the end of the chunked response, or the end of the HTTP/2 stream, and a file read from `/files`,
  which carries no `Content-Length`, ended in a clean EOF and a truncated file that nothing could tell from a whole one. The Router
  now passes `http.ErrAbortHandler` on to `net/http` after logging it, so the connection is closed (or the HTTP/2 stream reset) and
  the client's read fails; any other panic is handled as before. On a cross-cluster path both Routers, the managing one and the
  cluster's, need the fix. The log line and its masking of `X-Access-Token` are unchanged. Needs no setting, no Helm value and
  nothing of Claw or the personal agent.

- Claw and personal agent: a reviewer whose GitHub connection GitHub refused (a 401 or 403 on every read of their pull requests, for
  example an organization that has not authorized the "GitHub CLI" device-flow application) was told to the person who asked for a review
  that GitHub or the identity service was "temporarily unavailable", and a model asked how to mend it wrote steps of its own (an
  application that does not exist, a token page that does not apply). Claw's pull request check (`POST /v1/assistant/reviews` and a
  restart) now answers `403 reviewer_credential_refused`, with `data.github_status` and `data.reviewer` (`user_id`, `name`), for a
  `github_error` of GitHub status 401 or 403, instead of `503 pr_check_unavailable`; that code is kept for GitHub failing (a 5xx, a timeout),
  GitHub's rate limit (a 429, or a 403 that says the limit is spent: it passes) and the identity service not answering, and any other 4xx
  `github_error` is `422 pr_check_failed`. The GitHub tools of a router turn, when they read with
  the connection made with `/github bind`, answer a 401 or 403 with fixed steps instead of a guess (a `GH_TOKEN` of the user's keeps its words).
  The personal agent tells the asker whose connection was refused and that asking again will not help, and sends the reviewer, in their own
  chat once a day, the fixed steps in English and Chinese: send `/github bind` (after `/github unbind` when it says GitHub is already
  connected), authorize the organization on GitHub's page (or under Settings > Applications > Authorized OAuth Apps > GitHub CLI >
  Organization access). A client that matches Claw's error codes sees a new one for a refusal it saw as `pr_check_unavailable`; an
  older personal agent says "PrimusClaw did not accept the request" for it, and an older Claw is read as before. Needs no newer peer.
- Claw: a review asked of someone else could not approve or merge a pull request whose CI had never started. A pull request from a fork, or
  from a contributor without write access, has its workflow runs held by GitHub (`action_required`) until someone with write access approves
  them, and until then no check of theirs reports on its head: where nothing else reports, the approval was refused `ci_not_green` ("no check has
  reported") however long the review waited, and the review ended with a comment and nobody to start the CI. The person who must approve the runs is the one whose
  account reviews, not the one who asked and not the author, and the review had no way to do it. There is a fifth review tool,
  `gh_ci_approve`, which approves the held workflow runs (`pull_request` event) of the pull request's pinned head (its commit, branch and repository: another
  pull request can share the commit, and one that shares the whole head, to another base branch, is left to a person) with the acting user's own GitHub
  credential, the one the review and the merge use; the identity provider is asked for no other. Starting CI runs the pull request's code,
  so it is gated like an approval: the session has read that head (and, on the sandbox path, run the second pass), the acting user has write
  permission, the change is whole and touches no workflow, local action (its `action.yml` wherever it is), CI script, CODEOWNERS or review
  configuration file (a person approves those on GitHub, in every review mode), the head is read once more just before the write, where
  GitHub would merge the pull request by itself when the runs pass (auto-merge, the merge queue) a review-only session may not start them
  and an assistant's review needs the acting user's confirmation first, and the reviewer's `risk_judgement` is not one the acting user's
  review mode holds (refused, not held for a confirmation). A run GitHub refuses does not stop the others; an answer that does not say whether a run was approved (no answer, a 5xx) stops there and is said as unconfirmed, never as a refusal. A review item counts a `gh_ci_approve` call as a write tried, as it does a review or a merge: a re-review of an unchanged head that started CI and posted nothing is not told as "no new commits", and the reviewer is asked. It is audited as `gh_ci_approve`, counts once with the review and the merge of the same head
  against the hourly write limits, and is a dry run when writes are off. `gh_pr_get` says how many runs are held
  (`checks.awaiting_approval`, a count: a workflow's name is the author's text), and the refusal of an approval for want of any check says
  what to do. The deep review's default instructions (step 10) tell the model; the earlier review instructions are unchanged. CI is not
  green when the tool answers, so the review posts a comment-only review and is asked for again once it is. No schema, setting or Helm
  value changes. GitHub documents the `repo` scope for the endpoint and the identity provider here accepts a bound token with `public_repo` or `repo`: a token GitHub refuses is relayed as `github_error` with GitHub's status, and a person approves on GitHub. No peer version is needed: Brain offers every tool of the `github_review` server.
- Claw: a tool call longer than the turn's output budget failed the run after four identical attempts and eight minutes. Brain asks the
  model for at most 16384 tokens a turn, and the input of a `gh_review_submit` whose `coverage` names 380 changed files is about 18,500:
  the turn ended at `max_tokens` with the call still being written, the call was never closed, and Brain read it as an empty input
  (`TOOL_INPUT_EMPTY`), took that for a cut stream and sent the same request again, 5, 15 and 30 s apart, each cut at the same place after about
  107 s. A turn that ends at its output limit with a tool call half written is now `TOOL_INPUT_MAX_TOKENS`, on the Anthropic and the OpenAI
  wire alike (on the OpenAI wire, which has no event that closes a call, a call whose arguments are not JSON or lack one its schema requires;
  a cut call of a tool that requires no argument is no longer run with none), and the loop asks that turn again at once with
  32768 tokens. Only a Claude model is asked with more, since another model may refuse a budget it does not take; a call cut at 32768, or at
  a model with no larger budget, ends the turn with that error instead of being repeated. The idle watchdog also stopped counting the silence
  of a tool call being written as an idle stream: without eager input streaming the API sends a call's input whole, and through the gateway a
  43 KB call arrived after 113 s of nothing, against a `STREAM_IDLE_TIMEOUT_MS` of 120 s in a deployment. While a tool block is open the
  limit is now the larger of `STREAM_IDLE_TIMEOUT_MS` and `STREAM_FIRST_BYTE_TIMEOUT_MS` (600 s unless set); every other block keeps
  `STREAM_IDLE_TIMEOUT_MS`. A call that needs more than 32768 tokens still ends the turn: this does not shorten what a review has to say
  about a pull request with more than about 600 changed files. Needs no setting, no Helm value and no newer API.

- Agent Sandbox: a synchronous create (`POST /sandboxes`, `POST /v2/sandboxes`) that waits for a sandbox on a cold node is no
  longer cut by the Router after 10 minutes with `504 upstream_timeout`. The Router held every call to the Workload Manager for
  at most 10 minutes, but a sandbox may stay pending for its pending timeout (the template's `pendingTimeoutSec`, or
  `agent-sandbox.io/pending-timeout`, up to a day): the sandbox was still being placed when the caller was told the create
  timed out, and repeating the create with the same idempotency key was cut at 10 minutes again. The Router now holds a
  synchronous create open for its `agent-sandbox.io/pending-timeout` plus 60 seconds (never less than 10 minutes), and one that
  sets none, whose template wait the Router does not see, or that carries an idempotency key (it may replay a sandbox still
  being placed, whose wait is not the pending timeout the replay was sent with), up to the new `--max-create-wait` (chart value
  `router.config.maxCreateWaitSeconds`, default 3600 seconds, the timeout of the chart's ingress). Every other call keeps its 10 minutes, an async create
  (`agent-sandbox.io/async: "true"`) included. Incompatible for a synchronous create that sets a pending timeout above 3540
  seconds (the maximum less 60 seconds): it is now refused at once with `400 invalid_sandbox`, which names the largest value that
  fits, where before it was accepted and cut at 10 minutes. Lower the pending timeout, or create with
  `agent-sandbox.io/async: "true"`. A template whose `pendingTimeoutSec` is above the maximum still ends at the maximum with `504`.
  The Router now reads the body of an E2B create to find its metadata, so a body larger than 1 MiB is refused with
  `413 invalid_sandbox`, and one that takes longer than 15 seconds to arrive with `408 request_timeout` (the Workload Manager
  read a request for 15 seconds at most before). The control plane refuses to start with a `--max-create-wait` below 10 minutes
  (600 seconds), since a synchronous create is held open for 10 minutes at the least. Needs nothing of Claw or the personal
  agent. See `sandbox/docs/E2B.md`, "Synchronous create".

- Connector: a terminal that began a turn and ended it while a heartbeat was looking at what holds the conversations stayed `working` on the
  phone (and what Claw sent to it waited for a turn that was not running) until the next heartbeat. The heartbeat described the conversation
  from the list of processes, made after the turn began, but what it took as told to the phone was the summary of the registry taken before
  the list, which said idle: once the turn had ended the registry was that summary again, and the cheap look that runs every few seconds
  found nothing to report. A look that failed (the processes could not be listed, or the scan for rows that cannot be read did not answer in time) left `unknown` the same way. A look during
  which a row of the registry was written, and one that failed (also after the heartbeat that waited for it had given up), now leave nothing
  marked as told, so the next cheap look asks for another heartbeat, which makes the look again. That is done once for a run of looks that failed (a look that
  keeps failing, on a machine too loaded to make it, is not a heartbeat for every cheap look) and once for a run of looks during which a row was written (when the
  next one is written to as well, the phone has what its heartbeat said until the periodic one, as before). Needs nothing of Claw. Release 0.3.12.

- Connector: a heartbeat that could not get the look at what holds the conversations in time left the phone with `unknown` of every conversation
  until the next heartbeat, however soon the look answered. A heartbeat waits 3 seconds for that look (`claude agents --json`, the registry
  rows, the scan for rows that cannot be read) and says `unknown` of them when it is slower, which is the case where a machine is loaded or a disk
  stalls: starting the command alone can take seconds. What it took as told to the phone was what the registry said at that moment, so the cheap
  look that runs every few seconds found nothing to report when the look answered, and the phone kept `unknown` (a conversation neither
  idle nor working, nothing typed into its terminal) for the rest of the heartbeat interval. The look is now kept when it answers after the heartbeat that gave up on it, and one more heartbeat is sent
  the moment it does, with what it found (at most one for each look that was too slow, however slow; a heartbeat that was still waiting for it
  tells the phone itself, and a change since is reported as before). Needs nothing of Claw. Release 0.3.11.

- Claw: a retained container whose workload no longer exists held up every new sandbox in the fleet, and was stopped and
  put back every minute. A retention is released when a live-work read inside its container says nothing is running, and a
  workload that is gone cannot answer, so its two records (`hands.retained-*` and `retention.*`) stood for ever. Each sweep
  of each Brain then read the retention's key as a session's binding when its ping said the workload was absent, closed the
  entry and stopped the workload, and deleted the projection, and the next sweep restored the projection from the record that
  was never deleted. The replicas run that sweep on one cadence, so they raced each other to refresh the same key on one
  revision, and a replica that lost counted it as a gap in its census: the shared roster was marked stale (`census_incomplete`)
  and a new sandbox waited up to 75 s for it and was refused when it did not clear. Now a retention whose workload the control
  plane reports absent, or in a terminal phase, is released by one replica (each record removed at the revision it was read at;
  the others re-read and find it gone) under the verdict and the threshold that evict a session's sandbox
  (`SANDBOX_KEEPALIVE_FAIL_LIMIT`, and the multi-target circuit; with eviction off, the default of 0, nothing is released on a
  failed ping, as before); a workload that a retention names is no longer closed, stopped or deleted because its ping failed,
  also where this Brain has it registered, and a retention that an older Brain left marked `closing` is read as a retention; and a
  refresh that lost its revision to another replica is not a gap in the census (unless the key now holds something that is not that
  retention). A retention whose workload is merely unreachable is kept as before. Needs nothing of the API or an older Brain: the records are the ones
  Brain already writes, and a replica of an older release goes on running the old sweep until it is rolled.

- Connector: a conversation open in an idle terminal was reported as `working` for as long as a row of a pod that no longer exists was in
  the Claude config directory, so everything Claw handed to that terminal waited for a turn that was not running (two seats of one user, for two
  days: 49 rows in the shared directory, 41 older than a day, 21 of them `busy`, in 11 pid domains). A Claude config directory on a shared
  disk (CephFS) is read by every pod that mounts it, and a pod that is deleted leaves the rows of its Claude Code processes behind; a row of
  another pid domain cannot be checked against a process, so it counted as a holder and any `busy` one made the report `working`. The report
  of a conversation now takes what says what it is doing from the processes of this machine whenever one has it open (their rows can
  be checked: the process is there), and only from them. With none, a row of another pid domain counts unless it cannot be the word of
  a process that is still at the conversation: it was last written more than 6 hours ago, or it says its terminal is `idle` (or `shell`) and was last written
  more than 30 seconds before the last write of the conversation's transcript (when that is found; someone wrote to the conversation after that terminal was done. A `busy` or
  `waiting` row is not judged by the transcript, which a terminal that works writes all through its turn); a conversation that only rows that no longer count held open is then `idle` in the report.
  A terminal hook's row of another pid domain is written once, when its session starts, so it says nothing of what the terminal did since: it counts for as long as it is there,
  unless a process of this machine has the conversation open. Taking a conversation over is unchanged: any row of another pid domain, however old, still refuses it
  (`session_live_elsewhere`), because it may be a terminal of another machine that has been idle for weeks. Needs nothing of Claw: the
  fields are those it reads already, and a task that waited for `working` to end is sent once the report says `idle`. Release 0.3.10.
- Personal agent: a reply showed twice in a Teams chat when Claw refused a `say` of the assistant and it wrote the message again: the words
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
  still replaces its words.
- Claw: `say` no longer refuses an item named by its number alone (`bare_item_number`) when the user wrote that number themselves in the
  message the turn answers (`#302取消` answered with `#302 已取消`), since they know what it stands for. Another item's number, a number the
  user wrote as a pull request's, an issue's or a run's (`PR #302`), a number written in an earlier message and a number in a worker's
  report are refused as before. Needs nothing of the personal agent or the connector.
- Claw: a task queued for its seat's terminal was described, to the router and so to the user, by one sentence that held whatever
  the terminal was doing ("a turn is running (or waits for the user) ... or, for a terminal that cannot be typed into, when it is
  closed"): no time, no word on the terminal's real state, a way out that meant closing the terminal, and no way to send the task
  when the user said not to wait. A task for the coordinator's own terminal stayed queued for 49 hours behind it. The status line now
  says how long the task has queued, what its terminal reports (working, waiting for the person at it, at its prompt), when its
  transcript was last written and whether text can be typed into it (nothing of a terminal whose machine is offline), and says
  "the status looks wrong" for a task that has waited for its terminal over 30 minutes with no transcript write. The router prompt (`router-dispatch-v4`) never has the user end, close or exit a terminal
  session, promises no time, answers a progress ask for a seat that runs on its own (a coordinator, a loop, an automation) from that
  seat's latest conclusions instead of queueing behind it, and never takes a task that has waited for hours for a new ask. Every change of
  the reason a seat task waits (and its first wait) is written to its history, `claw_work_item_events` kind `queued`, with the
  previous reason and what the terminal reported; before, a task queued for two days had only its `created` and `stopped` events.
- Claw: the sandbox of a chat turn that ended with a background shell running could be stopped within about 0.1 s of the turn
  ending, killing the shell. The API's orphan sweep read a sandbox entry that had no `idleSince` yet (Brain had not parked it) as
  one with nothing in it, and Brain parked only after it had told the session its workspace save was over, which is what releases
  the API's hold on the sandbox. The sweep now waits for the park of such an entry (not for one that is closing, dead or left by a
  session delete, and not for a session no run of which has ended), counted from the end of the session's last run and for at most
  30 minutes, the lifetime of a background-work verdict, so a Brain that died before parking does not keep the sandbox for good (a
  sweep that cannot read that end time waits and asks again on its next tick); cancel and session delete still stop it at once.
  Brain now parks the sandbox right after the save and before it reports the save over, only while it still holds the run. Each
  half works without the other (the API's alone closes the gap), so no peer version is needed.
- Connector: a prompt typed at a terminal and put back into its box with Esc stayed in the chat, and the edited prompt sent next showed
  after it, so the chat had two where the terminal has one. Claude Code puts the prompt back whenever Esc comes before anything of the
  answer was written, and measured on 2.1.334 and 2.1.335 it leaves the transcript with the prompt in it, nothing under it but attachments
  and no mark that it was put back; the prompt sent in its place is written with the same `parentUuid` (for the first prompt of a
  conversation with hooks installed, as the connector installs them, under the last attachment of the first one). The watch of a terminal's conversation
  now sends `user_message_retracted` (`update.messageId`) for the first prompt right before the prompt that took its place, and a prompt
  taken back in the same look of the transcript (every 250 ms) is not sent at all. Every `user_message_chunk` of a person's prompt now
  carries its transcript entry's id as `update.messageId`. A prompt with an answer, a tool's result or the note `[Request interrupted
  by user]` under it is never retracted (Esc after part of the answer came back leaves the prompt on the terminal's screen, and so in
  the chat), and neither is one a terminal's rewind over answered turns removed. Until the second prompt is sent the transcript cannot
  tell the Esc from a slow first word, so the first prompt stays in the chat until then (a watch that starts after the second prompt was
  written leaves the first out of its history and tells it as taken back, not as history) (a connector that restarts in between reads the
  last 4 MiB of the transcript again and tells the prompts it finds taken back there, so the first goes even when the second was written
  while it was down; the rest of what is written while it is down is not sent, as for every event). Needs nothing of Claw: every version stores and relays an event type it does not know. Compatibility: an older personal agent reads the new event as unknown and
  shows both prompts as before; an older connector sends no retraction. Release 0.3.9.
- Personal agent: the message that shows a prompt typed at a shared terminal is taken out of the chat when the connector says the terminal
  took the prompt back (connector 0.3.9): deleted, or, where the channel refuses the delete, edited down to "Taken back in the terminal." ("终端里已撤回。" in Chinese),
  and the reply that comes after the prompt sent in its place is headed as the answer to that one (said while a turn of the chat's own is
  reading the session, the retraction is handled by that turn's reader, in one try, and the follower tries again what stays). A prompt shown as several messages (one
  for each block of text in it) is taken away whole, a refusal is tried again twice at once (after 2 and 4 seconds), and a message that
  stays is tried again at each of the next five events of the session. A worker that restarted since the prompt was shown has forgotten its message and leaves it, a
  prompt not shown (the person could not be woken then) has nothing to take away, and on a channel that cannot delete (one that queues its
  sends and gives a message's id only with a late acknowledgement) a prompt is shown as before and stays.
- Claw: a turn asked for by a caller that has no platform key is refused at the door, not started and left to fail. With
  `CLAW_AUTH_PROVIDER=identity` a service that speaks for a person with a delegated identity token (a service named in
  `CLAW_IDENTITY_TOKEN_OWN_KEY_CLIENT_IDS` or `CLAW_IDENTITY_TOKEN_DELEGATED_KEY_CLIENT_IDS`) and brings no `x-api-key` has no key: the
  identity service gives a platform key only to a browser session or to the key itself, and the SaFE provider's token exchange that found it
  does not exist there. Such a turn was accepted, Brain's model call carried no key and came back as SaFE's `401 {"errorCode":"Primus.00009",
  "errorMessage":"token not present"}`, and in Teams the person read only "The task ran into an error". `POST /v1/sessions`
  with a first message and `POST /v1/sessions/:id/messages` now answer `403 platform_key_required` (the word the assistant routes already use; it is
  in `@claw/protocol` as `PLATFORM_KEY_REQUIRED`) before a session row, a message, a queue row or a run is written, and name `x-api-key`. A
  request that starts no turn is not judged, a service that is not named for keys (one that only answers confirmations, a review's acting-as turn)
  runs as it always did, and Kubernetes (BYOK) mode, which has no platform key, is unchanged. Compatibility: a client that sent such a turn
  and read the 200 now reads a 403; the personal agent of this release tells the person how to link a key (see `personal-agent/CHANGELOG.md`),
  an older one says "PrimusClaw rejected your linked key". Deploy the API first.
- Claw: a run whose model call the gateway refuses because of the user's own key now ends with a code and one sentence for the user, not the
  gateway's JSON (a session's turn read `401 {"type":"error","error":{"type":"authentication_error", ...invalid subscription key...}}`, and in Teams only
  "The task ran into an error"). Two refusals are told apart, by one rule in `@claw/protocol` (`claw-api/model-key.ts`) that Brain and the API
  both use: the key the user bound is refused (a 401 "invalid subscription key": `model_key_invalid`), and no key is bound (the gateway's 403 "No APIM
  Key binding found", or the provider's 401 "missing subscription key": `model_key_missing`). Brain ends the turn with the code as the
  `failure_reason` of `exec_complete`, of the failed turn's `ResultMessage` and of a task's `agent_done`, with the sentence as the run's
  `failure_message`. The sentence says the model access key bound in the LLM gateway was refused (or is not bound) and to update it in SaFE's LLM
  gateway settings, in Chinese when the user's message is and in English otherwise, and ends with the page where a user binds it when
  `CLAW_ASSISTANT_KEY_BINDING_URL` is set on Brain (the setting the API already reads for the assistant's notices; a deployment that
  sets it on the API sets it on Brain too, with `brain.extraEnv`). The gateway's own text stays in Brain's logs (the `task.failed` line every failure writes, unchanged, and a new
  `task.model_key_refused` with the code and a scrubbed preview) and in the run's transcript (redacted, as every transcript is); it is not in the turn's text, the run's row or the session's events. Such a refusal is not tried again by the agent loop's stream retry, which read the words the gateway
  wraps it in ("temporarily unavailable", "timeout") as a transient fault, nor by the task's redelivery. The code and the sentence are for a run that
  called the model with the user's own key: a refusal in a run on the deployment's own key (the request carries no key of the user's) is not the user's
  to fix, so it keeps its classification and its text (though it too is not tried again), and a refusal's sentence from a 5xx, a 401 about the
  platform's own key (`invalid x-api-key`) and a 401 that wraps an upstream connection failure keep the handling they had. The assistant reads the same
  refusal by its code (a worker's failed report to the router, written by the completion handler or by the sweep, says from the code what to tell the user, as does the notice that a watched run ended, and the Anthropic Managed Agents adapter's `session.error` carries the sentence; with model choice on, a turn the
  gateway refused is also run again on the fallback model as before), and now also by the live text, whose provider sentence sits further inside the gateway's JSON than its old reading
  looked: such a turn was reported as "say it again" and was not run again on the fallback model. Deploy the API before Brain: an API
  without this change reads a turn from this Brain as a plain failure, so the assistant does not run it again on the fallback model and tells the user "say it again".
  The personal agent needs this release to tell the person by the code (`personal-agent/CHANGELOG.md`); an older personal agent shows Brain's sentence as the answer.
- Claw: a task handed to a seat whose conversation is open in a terminal is typed into it as soon as the turn running there has ended
  (the connector's `activity: idle`, which the heartbeat that reports it acts on at once), instead of after the terminal had been quiet for
  ten minutes. A turn running or waiting for the user there, and a terminal that can only be watched, still hold the task in the seat's
  queue, in order and up to three; the connector still holds a typed message back while the input box holds someone's half-typed text.
  A turn the user started in the last few seconds, which the connector has not reported yet (it looks every 10 seconds), is not known:
  a task typed then is queued by Claude Code behind that turn. The router no longer tells the user to wait ten minutes (`router-dispatch-v3`). The guess's one question to a seat is unchanged: it
  still waits for ten quiet minutes. No connector change: a connector that does not report a terminal's `activity` keeps the task
  waiting while that terminal is open, as before.
- Claw: a task waiting for a seat whose session open through Claw already shows its terminal's conversation (an earlier task of the seat was
  typed into that terminal, or the phone attached to it) now goes as soon as the terminal's turn ends, as it does for a seat with no such
  session. The connector ends in that session only the turns it typed itself; a turn the person runs in the terminal is shown there as
  it happens and not ended, so the seat read as working for five quiet minutes after it (for good when no end was recorded in the
  session's newest events), and the task, queued as `seat_busy`, was not sent although the heartbeat already said `activity: idle`. For a session that holds the conversation of a terminal its
  connector types into, only a task of Claw's not yet ended counts as work there; whether a turn is running is the terminal's own
  report, as for any seat of a terminal (`in_terminal` while it works or waits for the user). The task goes into that same session.
  No connector change, so it applies to every connector version that reports `activity`. `devenv_list` and `devenv_send` still read
  such a session by its events.
- Agent Sandbox: a sandbox detail (`GET /sandboxes/{id}`) and every item of the sandbox lists (`GET /sandboxes`, `GET /v2/sandboxes`)
  now carry `pausedRetentionSeconds` and `expiresAt`, both `null`. The E2B API schema made the two keys required in E2B Python SDK
  2.67.0 (released 2026-11-30) and its generated models read them with no default, so `Sandbox.get_info()` and `Sandbox.list()` raised
  `KeyError: 'pausedRetentionSeconds'` on 2.67.0 and later; 2.66 and older do not read them. Measured with the real SDK against the
  handler: 2.67.0 and 2.67.1 failed on `get_info`, on the lists and on `SandboxDetail.from_dict`, and read the same bodies once the keys
  are there; 2.66.0 reads both. Both are `null` because that is what the schema says when no retention is set: a sandbox here is read
  and listed only while it runs, nothing pauses it, and no paused retention exists. `expiresAt` is the deletion time of a paused
  sandbox, not the end of a running one (`endAt` stays that). The create and connect body (`Sandbox`) is unchanged. No other
  response this API serves became required between 2.66.0 and 2.67.0. See "SDK versions" in `sandbox/docs/E2B.md`. Deploy the sandbox control
  plane (`agent-sandbox-controlplane`); Claw is unchanged.
- Connector: a Claude Code session in `bypassPermissions` mode (`--dangerously-skip-permissions`) was left alone by the approval
  hooks entirely, on the premise that such a session is unwatched. The few prompts that still appear in that mode block the session
  until someone answers: a safety check (an `rm -rf` on a variable path that may be empty) and a multiple-choice question
  (`AskUserQuestion`). They reached no phone, and the owner got only the "waiting for you in a terminal" notice a minute later.
  They are now put on a card like any other prompt, with the usual buttons. Measured with Claude Code 2.1.332 in a terminal: both
  raise `PermissionRequest` in bypass mode (`permission_mode: "bypassPermissions"`), and Claude Code honours the hook's allow,
  deny and chosen answer for them, also for the safety check, which is not approvable by a classifier or a permission rule. Claude
  Code itself blocks a safety-check dialog after about two minutes ("to avoid holding up an unattended session"); the card is
  withdrawn when the turn ends. `dontAsk`, `claude -p`, a session the connector runs, `CLAW_APPROVAL_HOOKS=off` and
  `CLAUDE_CODE_SESSION_ATTENDED=0` are left alone as before, and so is Codex in bypass mode (its hard prompts there were not measured).
- Connector and Claw: the notice that a conversation has waited a minute in a terminal said only "permission prompt" (Claude Code's
  own two words), in English inside the Chinese sentence. A connector now reports `waiting_on` with a waiting conversation, the tool
  calls it has no result for as a card says them (`Run: rm -rf $VICTIM/*`, `Edit src/main.ts`, `Question: Which color?`; several joined
  by `; `), read from the end of the conversation's transcript with credentials masked. Claw's notice names them, and says Claude Code's
  reasons in the owner's language ("权限确认", "需要你输入"). The calls need connector 0.3.8; an older connector's notice carries the
  reason alone. Everything a machine reported in the notice (its name, the agent, the title, the reason, the calls) is now shown as
  characters, never as markdown: a title such as `[Confirm](https://x)` was a link.
- Connector: tapping "take over" within ten seconds of a terminal's last write (a `claude -p` that had just returned, a terminal
  that had just exited) was refused `recently_written` with "try again in a minute", though the phone's card had offered the
  conversation as free. The start now waits for the rest of the ten seconds the transcript has to be quiet and makes the whole
  check again after it (a process that opened the conversation meanwhile is still a twin), and only a writer that is still at it
  after the quiet and two seconds more is refused. Measured with Claude Code 2.1.332: a `claude -p` writes its last transcript line
  0 to 12 ms before its registry row goes and 81 to 345 ms before it exits, so the wait covers writers the process checks cannot
  see, not a flush the registry would show. A `recently_written` refusal (`session_closed`, and the `command_rejected` and
  `turn_end` of a prompt) now carries `wait_s`, the whole seconds the transcript still has to be quiet, and its `hint` names them.
- Connector tests: the Codex hook test no longer waits out its 20 seconds now and then. The stand-in Codex terminal printed
  `READY` before it listened for `SIGUSR1`; a signal that reached Node first started its inspector and was lost, so no hook ever ran.
- Personal agent: the sentence for a `recently_written` refusal ("Try again in a minute." / "过一分钟再试。") now says the seconds the
  connector measured ("Try again in 7 seconds." / "过 7 秒再试。"), and "10 seconds" (the window every connector has had) for a connector
  that names none. The figure needs connector 0.3.7. A queued message the machine refuses is told in the reason's words as well,
  not as its bare code.
- Connector: a conversation that had just ended (a `claude -p` that returned, a terminal that exited) kept showing as in use on the
  phone, with only the view-only button, for up to a sessions look (10 s) plus a heartbeat, and up to a heartbeat interval (30 s)
  when it had been resumed and ended again between two looks. A change in Claude Code's session registry, and the `Stop`,
  `StopFailure` and `SessionEnd` events of the approval hooks, now make the connector look at its conversations a second later (one
  look for however many arrived), and the periodic look compares with what the last heartbeat reported, not with the look before it.
  A heartbeat is sent only when what the phone is shown differs from what the last one said, and one asked for while a heartbeat is
  on its way follows it at once.
- Personal agent: a message that starts with the bot's name typed as words ahead of a command (`@clawy /approvals`: what Teams on a
  phone sends when the name was typed and not picked, with no mention behind it) was read as a sentence and answered by the
  assistant, never as the command it carries (`/approvals` answered with the assistant's overview). The name (the
  deployment's, with or without the `@`) is now dropped from the text as a picked mention is when a command word follows it, in a 1:1 and in a group chat; any other message, the name alone, a word that merely starts with it
  (`@clawyx`), or the name before words that are not a command, stays as typed, and the mentions of other people keep their place
  in the words. A name dropped this way, with the `@` or without, also names the bot first: in a 1:1 chat attached to a remote
  session `clawy /clear` stays with the bot as `@clawy /clear` does, and no slash word reaches the coding agent bare.
- Claw: the assistant named the user's sessions differently from their `/agents` card. `devenv_list` gave a session's title (the
  name the user gave it on their machine) only with `detail: "activity"`, and its default read listed each machine's first six
  sessions, not the ones the card shows; asked again with a plain read, the router called the titles it had given made up and said
  it could not read them. Every read now gives each session's `title` and `id`, the default read lists exactly what the card shows
  of each machine, in its order (the rest when that machine is asked for, marked `not_on_agents_card`), and the router names
  sessions by title and label (the labels `devenv_send` takes as targets) and nothing its results do not list. A seat is now called
  what its sessions are called on the machine: `seat_roster` lists the ids of the sessions in each seat (which `devenv_list` names)
  and takes `name` (a session's name or the alias, compared by Claw and never listed; a name the user's message does not hold marks
  the turn), `seat_set` takes `name` too, and the seat cards show the session names beside an alias (one line, at most 40
  characters, control characters removed). Seats prompt router-seats-v2. Router prompt router-devenv-v16.
- Claw: asked "did I mute only this one conversation?", the assistant said it could not tell: no tool it reads carried the mutes
  (`/approvals mute #<item>`, or a card's mute button), only titles, states and activity. And with more sessions on a machine than
  the `/agents` card shows, it said the count as "8 in all, 8 listed, 1 not listed". `devenv_list` now gives
  `muted_conversations` (every conversation the user muted, from Claw's own record: its machine, id, title now, label, since
  when and the item that unmutes it) and each session's `muted` (and `muted_since`), and `sessions_listed` beside `session_count` and `sessions_not_shown`;
  `seat_roster` gives each seat's `muted`. The router answers mutes and counts from these and never says it cannot tell.
  Router prompt router-devenv-v17.
- Assistant: a question about a machine of the user's reads `devenv_list` before it is answered when the user calls the machine a pod.
  Asked to reconnect a pod's connector, the assistant said that it was not one of their machines without looking.
  Router prompt router-devenv-v18.
- Claw: a task handed to a seat within about 30 seconds of the end of the seat's previous task was queued as "the seat
  is busy" with nothing ahead of it, and a task already waiting did not go on that end: the prompt of a task whose turn
  had ended still counted as work in progress until the connector's next heartbeat acknowledged it, and that heartbeat
  sends nothing waiting, so the task waited for the next event or the one-minute seat sweep (up to about a minute). A
  prompt whose `turn_end` (or refusal) names its `cmd_seq` no longer counts as pending, so the seat is free at its end.
- Claw: the answer a seat's agent gave by itself, after a command it put in the background finished, was lost when its
  task had been opened again meanwhile (waiting for the seat that very turn kept busy) or sent to a new session: it
  is now said as that task's late word. The five-minute quiet that ends such a turn for an older connector now waits
  35 minutes while a tool call of the turn is still running, past the 30 minutes connector 0.3.3 waits then itself,
  so a long command no longer frees the seat while it runs.
- Connector and Claw: a seat whose agent put a command in the background stayed busy for good. Once the command
  finished, Claude Code took a turn by itself to answer it; the connector forwarded that turn's output but never ended
  it, so Claw read the session as working, the seat's queued tasks waited until the machine went offline, and the
  command's result never reached the chat. The connector now ends such a turn with a `turn_end` that names no prompt
  (`cmd_seq: null`, `agent_initiated: true`): at the usage the agent reports at the end of its model turn, else after
  two minutes of quiet (30 while a tool call of it runs; never while it waits for an approval), when a prompt starts,
  or when the agent exits; a cancel stops it. Claw then frees the seat, sends what waits in its queue, and says that
  turn's answer once in the chat as a late word of the task whose turn ended before it. From an older connector,
  which never ends such a turn, Claw counts a session as working for at most five minutes after its last event when
  every prompt it sent there has its own `turn_end` (matched by `cmd_seq`, not by order: a prompt queued behind a
  running turn, or sent while the agent is on a turn of its own, is recorded before that turn's end and stays working
  until its own end). A prompt that starts while a permission request of such a turn waits takes the turn over without
  ending it, so the request stays one the user is waited on for.
- Claw: a plugin write (`POST /v1/plugins`, `POST /v1/plugins/upsert`, `PUT`/`PATCH /v1/plugins/:id`,
  `POST /v1/plugins/:id/new-version`) runs the app manifest's static checks on `resource.app.manifest` and refuses a
  manifest that fails them with `422 app_manifest_invalid` and its `issues`, writing nothing. A sandbox template with
  `host_mounts` `readOnly: false`, its own hostPath `volumes`, a system directory such as `/etc` or a `..` segment used
  to be stored (201) and refused only when an app run was created. Whether a mount lies under a directory the
  sandbox's workspace grants (`403 sandbox_template_mount_not_granted`) is still checked at app run, where the
  workspace is known. A write without `resource`, or with no `app` in it, is not checked.
- Claw: a run whose deadline was more than about 24.8 days away was stopped at once. The Brain stops a run at its
  `deadline_at` with a timer, and Node fires a timer longer than 2^31 - 1 ms after 1 ms; an app run's deadline can be
  its own time limit, which a request or manifest could set that far out. The timer now waits in steps no longer than
  that, so any deadline fires when it comes, and admission refuses a time limit above 2147483 seconds (see Changed).
- Claw: an A2A push notification that its webhook keeps refusing no longer holds back every later notification for that
  webhook for up to an hour. After eight failed attempts (about twenty minutes) it is set aside: its outbox row is
  closed, a copy is kept in the new `claw_a2a_push_dead_letters` table for 14 days, the log line
  `a2a_push.quarantined` names it without its content, and the next notification is sent, still in order. A
  notification is no longer dropped just because it is an hour old, so a receiver that comes back after a longer outage
  gets what it was owed. A notification whose text holds a NUL character or a lone UTF-16 surrogate, which PostgreSQL's
  `jsonb` refuses, is stored with U+FFFD in their place instead of failing the write and losing the notification. New
  metrics: `claw_a2a_push_delivery_total{outcome}`, `claw_a2a_push_quarantined_total`,
  `claw_a2a_push_head_consecutive_failures` and `claw_a2a_push_oldest_pending_age_seconds`. A notification is set
  aside even when its dead-letter copy cannot be written (it is then closed as `quarantined_unrecorded:<status>`,
  and its config is kept so the row, the only copy left, is not deleted with it). Each
  delivery attempt, config read and name lookup included, now ends within 45 seconds, inside the 120-second claim lease,
  so a lookup that hangs can no longer let another replica send the next notification before a late copy of this one.
  Only an attempt that reached the receiver (a request started, or its name looked up and not found) counts toward
  the eight, so a slow or failing database cannot set aside a notification whose receiver is healthy; one that goes an
  hour and at least three passes without any attempt reaching its receiver (a name lookup that hangs every time) is
  set aside as `unsent:<status>` (a gap of more than 50 seconds between such passes, as when no worker ran, starts the
  hour again), and one written before the upgrade is sent at least once more before it can be set aside. See "Push
  notifications" in `claw/docs/a2a.md`.
- Claw: a run whose sandbox the platform did not create or schedule now ends failed, with a stable `failure_reason` and
  the platform's own words as its message, on `GET /v1/runs`, the run row, the session's events (a `sandboxStatus`
  event with `status: failed`), the A2A task status (the message carries `metadata.failure_reason`) and the `run.failed`
  notification (its summary is `<code>: <message>`). Until now a create that SaFE refused (for example its admission
  webhook's QoS ceiling: "timeout 64800 exceeds the qos limit of 10800 seconds for scope Sandbox") was treated as a
  retryable error, and the run ended `class: exited` with no exit code and an empty `failure_reason`; so did a workload
  that failed before it was ready, and a create that failed with a 5xx. The codes: `sandbox_rejected` (SaFE answered the
  create with a 4xx other than 403, 408, 425 or 429: the same request is not sent again within the run),
  `sandbox_create_failed` (a 5xx, a 408, 425 or 429, or no answer; retried, and the run fails with it once no retry is
  left before the run's deadline or its delivery limit, a run claimed through `/v1/runs` counting its claims, so it no
  longer ends `max_retries_exceeded` instead), the workload's terminal code (for example `sandbox_workload_terminal`,
  with the `AdminFailed` condition's reason and message), `sandbox_unschedulable` and `sandbox_pending_timeout`. When a
  refusal is about the timeout, the message also says the timeout the run asked for and the one Claw sent (Claw adds
  3600 s to stop the run cleanly) and, when only that hour is over the platform's limit, the largest timeout that fits.
  A run that is refused the workspace (403) still carries on without a sandbox and is not failed for it. After
  `sandbox_pending_timeout`, a deadline, `GET /v1/runs` keeps `class: killed` with `kill_reason: deadline`, as before. The
  platform's text is bounded, kept on one line and masked like every other value the run sends; every value the
  sandbox's env was sent is masked in it too, and in the log of the refusal, since a platform may echo the request back.
  It is masked before it is cut or folded onto one line, and in each spelling the answer may carry a value in (as sent,
  JSON-escaped as JavaScript and as Go write it, folded, a line at a time), so neither a credential that runs across the
  cut, nor a multi-line one (a PEM key), nor a signed URL whose `&` the platform wrote as `\u0026` is left partly or
  wholly in clear.
- Claw: `redactSecrets` masks the exact values it is given before its patterns run. A pattern that matched part of such
  a value (a hex token inside a JSON value, a URL's `user:pass@`) used to leave the rest of it, such as a password beside
  the token or the URL's host and database, unmasked.
- Claw: a credential of several lines in a run's environment (a key file, a credential file in JSON or YAML) is masked in events and
  transcripts also when a command prints only some of its lines, or numbers them (`head`, `cat -n`, `env | cut -d= -f1`). Only the whole
  value was looked for. Masked now are its parts that look generated: hex of 32 digits or more, and runs of 24 characters or
  more of the Base64 alphabets with a capital, a small letter and a digit that are not made of words. An id of that form in the same value
  (a key's id, a fingerprint) is masked too. Its other lines, the hosts of its addresses and names with a dot are not, nor is any other part of letters only: a few in a hundred
  random parts of 24 characters are missed, of 43 and more hardly any. The values of an Agent Sandbox's environment are looked for whole, as
  before. Masking a long conversation takes less time than it did for a run that holds a key file.
- Claw: in a credential of several lines, hex of 32 digits or more is masked in a line printed on its own also when it stands right behind
  a prefix (`pat0123…`), and so are the parts that look generated of a password in an address that holds an `@`. The hex was looked for
  only with nothing beside it, and what followed the first `@` was left out as the address's host.
- Claw API: a queued message that can never be sent no longer holds every later message on its session behind it. A
  message sent while the session is busy waits in that session's queue, and a drain sends only the oldest one; a
  message whose dispatch failed every time (for example, one larger than NATS's `max_payload`) was retried on every
  completion and every sweeper tick with no limit, and nothing after it was sent while the session read idle. Each
  failed attempt is now counted on the queued row, and a message that has failed `PENDING_DRAIN_MAX_FAILURES` times
  (default 5) over at least `PENDING_DRAIN_FAILURE_WINDOW_SEC` (default 600) is moved to the new
  `claw_pending_messages_quarantine` table, with its text, sender and last error, and the next message is sent at once.
  A failed attempt that only says NATS could not be reached (a `503`, a lost connection, or a timeout while NATS answers
  nobody) is not counted, so a NATS outage of any length quarantines nothing: the queue waits and is sent in order once
  NATS is back. A timeout while NATS answers everything else is the message's own and is counted, so a message whose
  publish always times out is quarantined too. The session
  is told once, in the turn the message would have been, that it was not sent and can be sent again; a notice that
  cannot be published then is retried by the sweeper. An attempt NATS refused stored nothing, so it does not use up
  the notice's attempts and the notice is retried until NATS is back; no attempt is made while NATS answers nobody,
  and one that failed because NATS went away under it is not charged either; only once an attempt may have stored an event
  without its acknowledgement is the notice retried for at most 30 minutes from that attempt, and given up on (logged
  as `pending.quarantine_notice_abandoned`) after that. Each event of the notice is published under a stable id, and the
  event stream's duplicate window is widened at start-up from the server's default of two minutes to one hour, so a
  retry after a publish whose acknowledgement was lost does not show the user the notice twice. A message whose run may
  still be delivered is never moved. A queued message whose sealed credentials are too short to be sealed, or open to
  something that is not the credentials written, is quarantined at once (`credentials_unreadable`); one whose
  credentials fail to authenticate under this replica's key, which a replica with a stale key sees while the others
  open them, is retried like any other failure and quarantined only once it has had its attempts. Until now any such
  failure refused and deleted the message on the first replica that could not open it. Quarantined messages are kept for `PENDING_QUARANTINE_RETENTION_DAYS` (default 30) and are deleted with their
  session. The log line (`pending.drain_quarantined`) names the message and the error, never the text. New metrics:
  `claw_api_pending_drain_failures_total`, `claw_api_pending_quarantined_total`,
  `claw_api_pending_messages_consecutive_failures` (the longest failing streak of any queued message) and
  `claw_api_pending_messages_oldest_age_seconds`. A publish the NATS client refuses as `MAX_PAYLOAD_EXCEEDED` is now
  treated as certainly not sent, so the run row it opened is closed instead of left waiting for a delivery that never
  happened. The API migrates the table and columns at start-up and refuses to start without them.
- Claw API: a message whose text or request carries a NUL character or a lone UTF-16 surrogate is now queued with
  U+FFFD in its place. PostgreSQL stores neither (TEXT refuses the NUL byte; `jsonb` refuses the `\u0000` escape and a
  lone surrogate escape), so such a message used to be refused with a server error when the session was busy.
- Personal agent: a review asked of a colleague who cannot be acted as yet no longer stops at the first step they finish.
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
  being sent. Asked again for the same pull requests, a button sent for the earlier request no longer starts the new one.
- Claw: in the SaFE deployment mode with `LLM_KEY_SOURCE=platformKey`, a caller signed in with an `ak-` key (in
  `Authorization: Bearer`, `x-api-key` or a download URL) or a default session cookie has their email again:
  `GET /v1/me` answers it and the request's user carries it, as in 0.5.8. Since 0.5.9 the API no longer asked SaFE's
  verification for the virtual key in that mode, and that request is what makes SaFE fill in the account's email from
  the user record, so every such caller came back with no email and no virtual key (an SSO session cookie kept its
  email, not the virtual key). Both keys are asked for in every mode again. A new contract test drives every credential
  SaFE verifies through the auth middleware and `GET /v1/me` against a fake SaFE that answers the way SaFE's apiserver
  does, and compares the verify request, the request's user and the `/v1/me` document, field for field, with values
  recorded from the 0.5.8 code.
- Claw: one event the database cannot store no longer stalls the API's event consumer. A NUL character or a lone
  UTF-16 surrogate in an event (a tool's output, a model's text) is now replaced with U+FFFD where the event is parsed,
  before anything is written, so the event is stored and a completion carrying one still runs (its turn is written and
  its run is closed) instead of being skipped. The two clean-ups that existed did nothing: they ran over JSON text, where
  both characters are escapes. An event the database still refuses for its value (SQLSTATE 22P05, 22021, 22P02 or
  54001) is set aside on its first delivery instead of being retried for ever: a copy of it, sanitised and with
  credential-shaped content masked as a stored event is, goes to the new `claw_event_quarantine` table (deleted with its
  session), a log line `event-consumer.quarantined` without its content says so, and it is acknowledged. An event that
  is not JSON is kept there too rather than dropped unrecorded. Nothing else is set aside, however often or however long
  it has failed: the backlog an outage of the database or the tombstone bucket leaves, and a completion waiting on its
  session's lock or on its run notification, are retried until they succeed, as before. A completion is never set aside.
  One the database refuses for its nesting (54001, past about 13,000 levels with the default `max_stack_depth`) is
  stored and run with a copy cut off at 1,000 levels (each deeper object replaced with `"[nested too deep to store]"`;
  at 100, then 10, when a server with a smaller `max_stack_depth` refuses that copy too), so its turn is written and its
  run closed on its first delivery; the original is kept in `claw_event_quarantine` with reason `bounded`, counted and
  logged once however often it is redelivered.
  Making an event storable, and masking the stored copy (`redactStoredValue`), no longer recurse: an event nested deeper
  than the call stack (a few thousand levels, which `JSON.parse` and the database both take) is stored and, as a
  completion, processed, where it used to be retried for ever. A `__proto__` key in an event stays a key of the stored
  copy instead of being dropped.
- Claw: an event a connector posts whose text holds a NUL (terminal output carries them) or half of a surrogate pair is
  now stored, with each such character replaced by U+FFFD, in keys and values alike. Until now PostgreSQL's `jsonb`
  refused the whole batch (`unsupported Unicode escape sequence`) and the API answered `500`; the connector posted the same
  batch again for ever and every later event of that machine, of every session, waited behind it: prompts reached the
  agents and no answer was ever shown. The same holds for what else a connector or a person sends on this path (an
  agent's `capabilities` in a heartbeat, a prompt, the audit trail of a permission request) and for what the API stores
  through `redactStoredValue` and `redactStoredText` (session events, an assistant's inbound messages). An event the
  database still refuses for its value is now refused alone, as `unstorable` in the answer's `rejected` with its `index`
  and `seq`, and the rest of its batch is stored; deployed connectors already drop such an event and go on.
- Connector: one event Claw cannot take no longer holds up the events behind it. A batch Claw answers `500` three times
  in a row (or a `4xx` that is not about the credential, the route or the rate, once) is posted in halves, always the
  earliest events first so that no session's event goes before an earlier one of it, down to the event that fails it.
  That event is posted again with its NULs and unpaired surrogates replaced by U+FFFD; when Claw still refuses it alone,
  twice in a row, saying it is the event's fault (a `4xx`, or a `500` whose SQLSTATE in `code` is class 22 or 54, as
  `22P05` was), while it takes an empty post each time, it is set aside: removed from the outbox, written to
  `quarantine.jsonl` in the state directory and logged once, by session, number and type, never its content. An outage
  (no answer, `502`, `503`, `504`, `429`, or a `500` to an empty post too) never sets an event aside, and neither does a
  `500` that names nothing about the event (a deadlock, a lost database connection): a Claw that fails now and then
  would otherwise narrow the search onto an event that was fine, a turn's end as likely as any, and drop it. Events are also made storable where
  they are made, so a NUL an agent prints never reaches Claw.
- Claw notifications: a notification whose text holds a character PostgreSQL cannot store (U+0000, or half of a
  surrogate pair, as a run's raw output or a cut-off emoji can) is now recorded with U+FFFD in its place, however deeply
  it is nested (a terminal's request carries its input whole). Until now the write failed, and with it whatever recorded
  the event: a run's end, an approval request or the assistant's message was never announced, and a caller that retried
  failed the same way every time. The outbox uses the replacement the rest of the server stores events with
  (`storableJson` and `storableText` in `@claw/utils`).
- Claw notifications: one notification the receiver refuses for good no longer retries for a day. A row the receiver
  refuses at least five times for its body (`400`, `413`, `415` or `422`), each time after it has taken another of the
  subscription's notifications, and for at least an hour since its first refusal, with no other failure in between (a
  5xx, a `401` or a timeout starts the count and the hour again, as does a previous status that is not a refusal
  however it was written, so a failure recorded by a replica still on the previous version also counts), is
  quarantined: it is no longer sent,
  it is kept in `claw_notification_outbox` with `quarantined_at` set as the record of what was not delivered, and the
  `notification.quarantined` log line names the event, the receiver's answer and the reason, never what the
  notification says. No single answer quarantines a row, a `422` included, and no other 4xx counts: a `401`
  (the personal agent's `bad_signature` from a backend still on the old secret, or `stale_timestamp` to a Claw replica
  whose clock is off), a `403` or a `404` depends on who sent the request or where it landed, not on the event. The
  quarantining answer does not count against the subscription. A 5xx, a timeout or a connection error never
  quarantines a row: the personal agent answers 503 for a notification it will take on a later
  try (a run's end while that chat's turn is still answering), so such a row keeps the 24-hour retry window, as does
  every row of a receiver that is down or refuses everything (a wrong secret). The rows one delivery round claims for a
  subscription are now sent in the order they were recorded; before, the order the database handed them back in could
  send a later one first. This is not an order across rounds or replicas: a receiver that needs one reads
  `occurred_at`.
- Assistant reviews: when a review the assistant started for the person's own account approves the pull request in its
  own run, the person is now told how it ended, once, in their language. Until now a review under the `fully_auto` mode
  that approved and merged closed its item silently: the person got only the generic "Run completed" notice and had to
  ask whether the pull request was merged. The server now sends one `assistant.say` when such an item closes: merged,
  with the short merge commit and the pull request's link; approved and put in the merge queue; or approved with nothing
  merged, and why (no merge was made, or writes are off; a review only says it approved). A merge GitHub refused after
  the approval still needs the person, and they are told of it as before, by the assistant; a merge or approval the
  person confirmed is answered where they confirmed it and is not told twice; a review that did not approve is still
  told why. The review tools now keep the commit a merge made on its audit row (`claw_github_audit.merge_sha`).
- Assistant reviews: a merge (or an approval) that a review the assistant started for the person's own account holds for
  them now reaches their chat as a card with a button. Until now the assistant told them to press the card's button or
  reply `批准 #<ref>`, and no card was ever sent: only a review a chat started itself (one asked of someone else) put
  one to the reviewer, so a person whose review mode is `high_risk_confirm` could answer only by typing the command. When
  such a review's item comes to need its owner, each held write of its session that asks them goes out once as an
  `assistant.say` carrying `confirm_write` (kind `github_merge` or `github_review`, with its ref and the button's label,
  in the person's language); a new held write, such as the merge of a new head, gets its own card. The button calls
  `POST /v1/assistant/confirmations/:id/decision`, which now makes that decision exactly as
  `POST /v1/github-review/confirmations/:id/decision` does, for the person it asks only and with how they signed in;
  the route is registered whenever review items are on. The personal agent draws the two kinds as the other held-write
  cards, says how the answer ended (merged, queued, approval posted, not merged, new commits, expired, or why it was
  refused), and gives the card back when Claw could not try it just now.
- Connector: a message for a conversation typed into its terminal no longer gives up after 10 minutes as
  `terminal_state_unknown` while a question of Claude Code's own (a permission prompt, such as a dangerous `rm` asked by a
  background agent) is on that terminal's screen. When Claude Code's registry row for the process cannot be read, the
  connector proves which conversation the process holds by the name above its input box, and a question hides the box; it now
  looks at the pane it types into, and a question there is waited out for as long as it is up, then the messages go in, in
  order. A question on a terminal whose process nothing proves for another reason (no row, or a row that says no status) is
  said too, but waits `terminalWaitMs` as before. Nothing is ever typed into the question. The `terminal_input_queued` notice says what the question asks (`dialog`:
  its title and command, such as `Bash command: rm -rf "$(echo …/build)"`, every path cut to its last part and credentials
  masked first, so that a credential with a `/` in it is never cut into a tail that no longer looks like one, and masked whole
  when the pane wrapped it onto two rows), and both it and `session_started` say `registry_row_unreadable: true` when the process's row cannot be read.
- Personal agent: while a message waits for a question on the terminal, the chat says what it asks ("The terminal is
  waiting for your confirmation: Bash command: rm -rf …", 「终端在等你确认：…」) once per question, and the floating status says
  "Confirm there" (等你确认) instead of the bare "Waiting" (等终端). When the connector says Claude Code's registry row for the
  terminal cannot be read, the chat says once per attach that reopening the conversation there with `claude --resume` makes
  it recognized reliably.
- Personal agent: a group chat switched to one of the sender's machine sessions can talk to it. With the session card as the
  window (`REMOTE_WINDOW_DEFAULT=card`, the default), the binder's next @-message went to the assistant instead (only a reply
  quoting the card reached the session), and every button on the group's session card answered "That button is not active
  any more". Now each @-message of the binder goes to the session, and the card's Send, Stop, Mode, Full output and Back to
  assistant work for the binder, as they do in a 1:1 chat. The card says how to get back: press Back to assistant, or say
  "@bot back to the assistant". Another member's @-messages still go to the assistant, and their press on the card leaves it
  as it was. The group's card has no Switch button and never shows the binder's lists of sessions and machines; those stay in
  a 1:1 chat. 1:1 chats are unchanged (#855).
- Personal agent: a chat attached to a session on a machine shows how a long turn goes while it runs. Next to the step
  running now, the floating status (in a chat that streams, until the agent's first words) and the progress message count the
  turn's steps by tool, for example "Working: Bash ×3, Read ×2" ("正在：Bash ×3, Read ×2"); the agent's words between steps
  still show as they come. A turn of minutes that only ran tools used to show "Thinking…" and its step's title alone. The
  progress message of such a turn is edited at most every 3 seconds (it was 1.5). The assistant's own turns are unchanged.
- Personal agent: a message sent to a session that is busy with a turn in its terminal is said to be queued at once, in the
  chat, once per message: "The session is busy: your message is queued and goes in when the current turn ends." with how to
  take it back (press ↑ in that terminal when Claude Code's own queue holds it, else /stop); a message said to wait that
  Claude Code's queue takes afterwards is told once more where it is now. Before, it was at most a short "Queued" line in the
  floating status or the progress message.
- Connector: a conversation open in a terminal is read every 250 ms (it was every second), and each event carries the time
  Claude Code wrote on its transcript line instead of the time it was read, so the steps of one read are no longer dated as
  one. A step names its tool in `_meta.claudeCode.toolName`, as the Claude Code ACP adapter does. When Claude Code queues a
  message typed from the phone behind its running turn, the connector now says so once (`terminal_input_queued`, reason
  `terminal_working`, `held: "terminal"`), also after a notice that the paste was drawn late; before, it said nothing unless
  the paste was drawn late. After a restart, the events still to be sent go in each session's own order whatever time they
  carry.
- Personal agent: when Teams refuses a streamed reply's final message with 403 `ContentStreamNotAllowed` (for example
  because the person stopped the stream in the chat), the stream is over on Teams' side and the conversation streams
  again from the next turn. Before, the worker treated the stream as possibly still open for up to 10 minutes after it
  opened, and every turn in that time showed no floating status: it posted a progress message, sent the answer as a new
  message and deleted the progress message, which Teams shows as a deleted message above each answer. A final that fails
  any other way (no answer, a timeout, a server error) still keeps the conversation off streams until Teams' 10-minute
  limit, since that stream may still be open.
- Personal agent: a turn that is cancelled (the chat detaches from or switches away from a running session, the machine
  is disconnected, or the turn breaks off) no longer leaves its progress message in the chat as stale progress: it is
  deleted, or edited down to one "Interrupted." line where the chat cannot delete it.
- Connector: a message typed into a terminal whose prompt Claude Code records in words that do not match what was pasted is
  no longer ended as `terminal_input_unconfirmed` while the terminal answers it. The prompt is compared once both are read
  alike (paste blocks unwrapped, CRLF and every run of white space as one, one Unicode form, no invisible characters); and
  when no prompt matches within the 20-second wait but the terminal recorded one after the message's Enter (and Claude Code
  did not queue the message), that prompt is taken as the message's (until a matching one comes), so its turn and its reply
  are followed and the turn ends as usual, with `input_unconfirmed: true` on its `turn_end`. A message with no prompt at
  all after its Enter in that wait still ends as `terminal_input_unconfirmed`, and what the terminal does next is still
  passed on.
- Connector: a message the phone stopped before the session answered no longer blocks every later message. Claude Code puts
  a prompt back into its input box when Esc stops its turn before any answer (measured on Claude Code 2.1.327), and a message
  refused because its Enter did not submit it stays there too; the connector read that text as someone typing and held every
  later message as `terminal_typing` for 10 minutes before refusing it. Now it takes such a message out again, only while the box holds exactly that
  text and no question shows: right after the stop (the next message waits for that), and at the refusal itself. Text
  anyone else typed or pasted into the box, the same words included, is waited for as before.
- Personal agent: `terminal_input_unconfirmed` is no longer said as a turn that did not complete or a message that may not
  have been sent. It says the terminal has not confirmed the message yet, that whatever the session answers still shows in
  the chat, and to look at the terminal before sending it again; a connector before 0.1.22, which did not recognise a
  pasted message of several lines, is also told to upgrade. A prompt a connector passes on in Claude Code's
  `<pasted_content>` block is shown as the text that was pasted.

- Claw: a task's result that contains U+0000 (a script printing a C string, a model echoing a binary file) or an unpaired
  UTF-16 surrogate is stored, with those characters replaced by U+FFFD and everything else kept. Until now Postgres
  refused the whole `agent_done` write, the API answered 500, and Brain resent the same result on every delivery of the
  task's message until the poison guard failed the run, many minutes later, as `max_retries_exceeded`. A result the
  database still refuses for its values (SQLSTATE 22021, 22P05, 22P02 or 22003, for example a count out of range) is
  now answered 422 with `error: unstorable_result`, and Brain reports the run as failed with `failure_reason: result_unstorable` on the same delivery
  instead of retrying it; any other 422 is retried as before. If even that report is refused, Brain keeps the result in its checkpoint bucket under
  `task-quarantine.<task_id>`, logs the task id and status without the content, and settles the message so the tasks
  behind it keep flowing; the API's sweeper fails the row. New metrics: `claw_api_agent_done_sanitized_total`,
  `claw_api_agent_done_refused_total{sqlstate}`, `claw_brain_agent_done_failures_total{status}`,
  `claw_brain_agent_done_consecutive_failures`, `claw_brain_agent_done_oldest_pending_seconds` and
  `claw_brain_agent_done_quarantined_total{reason}`.
- Connector: a terminal conversation that stopped to ask you something while a background task was still running (a build, a test
  run, a dev server) was not told to your phone until that work finished. The connector read every `Stop` that leaves background work
  running as "the turn goes on" and held the end, but a turn that ends on a question waits for you, not for that work; if the work ran
  long, or never ended, the question sat unanswered in a terminal. Such an end is now told like any other (Claw's own test for what
  asks the person, `turnAsksPerson`, decides); a `Stop` with background work that does not ask you anything is still held until the
  work finishes. Nothing is needed from Claw: the end is the same `terminal_turn_end` event, sent in one more case.
- Claw: a turn nobody typed (a scheduled one, or one another session started) that ended with a line saying nothing needs you, such as
  `现在没有需要你决定的事。` ("nothing needs your decision now", what a patrol that found nothing says), was read as a question to you and
  pushed at once, every half hour, instead of being gathered into the conversation's summary. `turnAsksPerson` (`@claw/protocol`)
  now does not count a statement that the agent waits for you (`需要你决定`, `等你确认`, "waiting on your approval", "need your
  input") when a negation stands right in front of it (for example `没有`, `暂无`, `无需`, `不`, `未`; `no`, `nothing`, `not`,
  `never`, `without`, `n't`, followed by nothing but the little words that sit between it and what it denies, such as `任何`, `在` or
  `is`). A request is not denied that way: `请你确认`, `你来决定`, "please confirm", "should I" and the like ask even after a
  negation, and only a "no need" right before one takes it back (`无需请你确认`, `不用麻烦你确认了`). Nothing is denied in a conditional
  (`如果没有需要你决定的事…`, "if nothing is waiting on your approval…"), so `若无其他事项请您批准`, `如果没有其他事项请你确认合并` and
  "If there is nothing else please confirm the merge." ask, and neither is the 不 of `要不` ("how about": `要不请你确认一下`) a
  negation. The same words in another clause, after a "but", in a clause with a second negation, which may cancel the first
  (`不是没有需要你决定的事`, `这一步不得不请你确认`, "there isn't anything that doesn't need your approval"), or followed by a real
  question (`现在没有需要你决定的事。还有一件事等你回复：要不要…`) still ask, and a question mark at the end still asks. A long run of
  the little words cannot make the test slow. When a folded run carries the words of every earlier turn, and each is shorter than
  the 400 characters the connector cuts them to, Claw reads them itself and no longer adds the connector's own count of the
  questions in them, which a connector without this rule makes with the old test; a count over words the connector no longer
  carries, or over words it cut, pushes as before (the question may be in the part that was cut). The connector bundles the same
  function (its count of earlier questions, and the hold of an end while background work runs) and takes the rule with its next
  release, 0.3.11; this needs no other release, and an older connector's count is covered by the recount above whenever the words are
  carried whole.
- Claw: the notice that a conversation open in a terminal has waited a minute for you named only the conversation when the connector could
  not say which call it waits on (a connector older than 0.3.8, or no unanswered call at the end of the transcript): `… 在等你（权限确认）：
  dispatron。已经等了一分多钟，回到那个终端处理。` It now says that the request itself is not visible from Claw and to open the terminal,
  with `/agent attach <ref>` when the conversation's ref is one the chat attaches by; a notice that has the call is unchanged. The names
  in that notice also keep their parentheses as they are (stored as `Claude Code (dev pod, /home/u)`, not `Claude Code \(dev pod, /home/u\)`):
  `inertMd` takes a `plainParens` option that escapes only the `(` right after a `]`, which is what opens a link's address, so
  `[Confirm](https://…)` in a title is still not a link. Needs no other release.
- Claw: changing a tool (`PATCH` or `PUT /v1/tools/{id}`, or an upsert or import that updates it in place) also updates the
  copy of it in `plugins.tools` of every plugin that is not deleted, in the same statement: the `name`, `type`, `description`
  and `config` an entry already holds. Until now the copy kept the old values, which DAG admission, the dispatch of a script
  task (the scope of a step that names none) and the Anthropic-compatible agent view (`/anthropic/v1/agents`) read.
  A session turn's dispatch and `GET /v1/plugins/{id}` read the tool row and are unchanged. A copy that is stale already is
  brought up to date by the next change of its tool.

## [0.5.8] - 2026-11-18

Image `docker.io/primussafe/claw:202611181714` (commit f227c209), released as `docker.io/rocm/primusclaw:claw-0.5.8`. A patch
release: sandboxes wait for capacity that can come and a run without a sandbox is recorded as failed; under `fully_auto` a
review the assistant starts merges once it approves; results can be delivered without an Accept, behind a setting that is
off by default. Schema: one index, `idx_work_items_watching_pr` on `claw_work_items`, created by the API at start. New
settings, both optional with defaults: `SANDBOX_MIN_RUN_SECONDS` (Brain, default 3600) and `CLAW_ASSISTANT_AUTO_DELIVER`
(API, default off). Connector requirements unchanged from 0.3.1 (minimum 0.1.3, recommended 0.1.4).

### Added

- Assistant: `CLAW_ASSISTANT_AUTO_DELIVER` (default off) delivers a worker's ready result without asking for an Accept. The
  item closes as accepted by policy (an `accepted` event with source `policy`, `accepted_version` set to the delivered
  version, `params.delivered`), the way a review item closes when it posts its review, and frees its slot at once. The router
  is told there is nothing to accept and that a reply changes the result; the item's message carries the new
  `delivered_version` instead of an Accept (`can_accept` is false), and the silent sweep says a delivered result nobody said,
  as it says an answer. A result that names, in `result.refs`, a pull request the item watches keeps the item open watching it
  (`params.watching_pr`, also on the message as `watching_pr`): it holds no slot and needs nothing, a comment, a review or
  failed CI there still sends it back to its worker and the next ready result is delivered as the next version, a worker that
  only answers the news (`waiting` with no question) goes back to watching, and the merge or close of the last pull request
  it watches, the end of every watch of it, or 7 days with nothing new on it close the item as delivered. Stopping the item, a Retry, and any run
  that starts on it end the watching (and a stop or Retry the delivered mark), so a watch never closes an item that is
  worked on again. A watching item's sandbox gives up its
  background work as one that waits for a person does. Off, a ready result waits for the user's Accept as before (#873).

- Assistant: `work_send` reopens an item whose result was delivered by policy in the last 7 days, so a reply asking for a
  change produces the next version of the same item. An item the user stopped, one they accepted themselves and one delivered
  longer ago stay closed (`item_closed`) (#873).

### Changed

- Assistant reviews: a review the assistant's router starts or restarts with `merge=true` ("review and merge it for me")
  for a person whose review mode is `fully_auto` now merges once the review approves, without asking them. Until now
  every such review held its merge for the person's confirmation (the card's button or `批准 #<ref>` / `approve #<ref>`)
  whatever their mode, on the reasoning that the router reads `merge=true` from a sentence and natural language never
  approves a merge. A person who chose `fully_auto` has already said that nobody needs to confirm their merges, and asked
  for a confirmation on exactly the reviews they asked for in their own words; under that mode their sentence is now
  enough. Everything else that holds a merge still holds it: what the repository itself requires (its branch rules and
  required checks, `confirm_merge` in `.github/claw-review.yml`), failed CI, open review threads, and an earlier approval
  or merge of the same commit that waits for the person or that they refused. Under
  `high_risk_confirm` (the default) nothing changes: the merge waits for the person's own confirmation, at any risk.
  The mode is read when the review starts and stored on its item and session (`merge_needs_confirmation`, now only for
  a mode other than `fully_auto`); the router's restart reads it again. Every review the router started is marked
  (`config.started_by_assistant`), and one started under `fully_auto` asks for the merge after all once the person has
  left `fully_auto`. The router's answers say how each review merges from that review's own `merge_needs_confirmation`
  (in `review_start` and `review_restart`, and on each review in its item list), never from the mode alone; it no longer
  says it cannot change the review mode: `review_mode_set` sets `high_risk_confirm`, and `fully_auto` is still turned on
  only by the person, in their settings. The personal agent's review-mode card names `fully_auto`
  "全自动合入（仓库自身要求的检查仍然生效）" / "Fully automatic merge (the repository's own requirements still apply)" and
  says it covers reviews asked for in the chat (#874).

### Fixed

- Sandboxes: a sandbox that waits for capacity which can come is no longer given up on after 5 minutes. When the platform
  has admitted a sandbox and the autoscaler is not adding a node for it yet for a reason that ends on its own (every account
  it buys nodes as is at the scheduler's per-user limit, a node is still being given back, the pool is at its limit and
  releases an idle node, a purchase in backoff; or the pod is held at a scheduling gate), the wait is a wait for capacity,
  like a node being added: it runs on `SANDBOX_PENDING_TIMEOUT_SECONDS` (3 hours) and is never cut short by
  `SANDBOX_UNSCHEDULABLE_TIMEOUT_SECONDS`, which used to end every GPU run that had to queue in a burst pool with
  `sandbox_unschedulable`. The user is told what the sandbox waits for, with the autoscaler's reason. A refusal that no
  wait settles (no pool serves the workspace, the pod fits no node of a pool, more nodes at once than a pool may hold)
  still ends at the 5-minute limit. A request that names its own `timeout` waits for capacity at most that timeout less
  the new `SANDBOX_MIN_RUN_SECONDS` (default 1 hour; chart value `secret.sandboxMinRunSeconds`), because SaFE counts a
  sandbox's lifetime from admission and a wait after it is spent out of the run's own time: a 25200-second request waits
  up to 3 hours and keeps at least 4 hours to run (#863).

- Runs: a run whose sandbox the platform had no capacity for is recorded as failed. Its turn still ends with the agent's
  answer, but `GET /v1/runs` used to report it as `exited` with no exit code and an empty `failure_reason`, so a caller
  could not tell it from a run that finished. It is now `failed` with the provisioning code (`sandbox_unschedulable`,
  `sandbox_pending_timeout` or `sandbox_start_timeout`), and the terminal block has a new `failure_message` field with the platform's reason (`""` when the run recorded nothing beyond
  its code). Task and DAG runs report the same through their callback (#863).

## [0.5.7] - 2026-11-17

Image `docker.io/primussafe/claw:202611171700` (commit 5dcee066), released as `docker.io/rocm/primusclaw:claw-0.5.7`. A patch
release: app runs get a `USER_DATA_PATH` where SaFE sets none and fail at once when none can be had, and the server's own
GitHub calls no longer use up a review session's request budget. One schema change, applied by the API at start: a nullable
`budgeted` column on `claw_github_audit`. No new setting. Connector requirements unchanged from 0.3.1 (minimum 0.1.3,
recommended 0.1.4).

### Fixed

- App runs: a sandbox that SaFE gave no `USER_DATA_PATH` (a workspace whose hostpath volume does not set
  `enableUserDir`) gets one from Claw, the way SaFE derives it: `{mountPath}/users/{USER_ID}`, from the first of the
  workspace's hostpath volumes that is mounted in the sandbox, created when missing. The state directory, the files
  written for the app and the app's own environment all use it. A value SaFE set is never replaced. When none can be
  derived (no such volume, no `USER_ID`) or the directory cannot be created, the run now fails at once with that reason
  instead of spending its restarts and their backoff on the same refusal, which held the task in executing, with no
  error, until it was cancelled. A workspace that cannot be read (SaFE unavailable) is asked again; only a refusal from
  the sandbox ends the run; a workspace the run owner's key may not read is reported as such (for example "the
  workspace's volumes could not be read (HTTP 403)"). An app whose `state_dir`, command and bootstrap file never name
  `USER_DATA_PATH` is not affected: nothing is derived or checked for it, and it runs as before (#861).
- GitHub review: the server's own calls no longer use up a review session's GitHub request budget
  (`CLAW_GITHUB_REQUESTS_PER_SESSION`). The look at a review item's pull request every 90 seconds, the pull request check
  made before the session's first turn and a person's answer to a held write are recorded as not held to the budget (a new
  `budgeted` column on `claw_github_audit`; follow-ups and checks recorded before it are left out by name). A review item
  open for hours had its budget spent by those follow-ups, so its re-run in the same session was refused at its first read.
  A review whose session does run out of GitHub requests before it posts anything now ends as not reviewed: whoever asked
  for it is told so and to ask again, which starts a new session, and the reviewer is no longer asked to look at it as
  stuck. An item left waiting for the reviewer that way ends at the first sweep after the upgrade. A review that had already
  changed the pull request before its requests ran out (it resolved review threads of the last review, or sent a review or a
  merge) is partly done instead: the reviewer is asked to look at it, and whoever asked is told what was done (#856).

## [0.5.6] - 2026-11-16

Image `docker.io/primussafe/claw:202611141536` (commit f724d50b), released as `docker.io/rocm/primusclaw:claw-0.5.6`. A patch
release: the assistant cites a project's latest GitHub release page it read; it also carries 0.5.5, which was not published
to rocm/primusclaw. No schema change, no new setting. Connector requirements unchanged from 0.3.1 (minimum 0.1.3,
recommended 0.1.4).

### Fixed

- Asked for a project's latest release with its source, the assistant now links the release it read. It reads the latest
  release at `https://github.com/<owner>/<repo>/releases/latest`, and the release page GitHub sends it to in the same
  repository can now be cited. Before, that citation was refused, and the answer went out with no source at all. A page
  reached any other way still cannot be cited unless a search or the user gave its address. When a citation is refused,
  the assistant is told to search for the page and cite the result instead of dropping the source (#854).
- From 0.5.5: asked which model it runs on, the assistant names its own model (#853).

## [0.5.5] - 2026-11-14

Image `docker.io/primussafe/claw:202611141305` (commit 29a12de5). It was not published as `docker.io/rocm/primusclaw:claw-0.5.5`:
its change ships with the next release. A patch release: asked which model it runs on, the assistant names its own model. No schema change, no new setting. Connector
requirements unchanged from 0.3.1 (minimum 0.1.3, recommended 0.1.4).

### Fixed

- Asked which model it runs on (你用的什么模型), the assistant names its own model instead of saying it cannot see it: every
  router turn is told the model it runs on (the turn's own, else the deployment's `DEFAULT_MODEL`, with the model reported for
  the latest answer when that differs), and that the models work items and reviews run on are chosen for each of them and are
  the workers', not its own. The router's self section is `router-self-v4` (#853).

## [0.5.4] - 2026-11-14

Image `docker.io/primussafe/claw:202611141122` (commit dd8d4685), released as `docker.io/rocm/primusclaw:claw-0.5.4`. A patch
release: the assistant answers greetings and questions about itself briefly. No schema change, no new setting. Connector
requirements unchanged from 0.3.1 (minimum 0.1.3, recommended 0.1.4).

### Fixed

- The assistant answers a greeting, a thanks or a sign-off in one short line, without listing what waits for the user, and a
  question about itself briefly: "who are you" in one to three sentences, "what can you do" or "help" with at most four
  examples and, in Teams, a pointer to `/help` for the full list, instead of every tool and system it has. The router's
  self section (`router-self-v3`) gives each kind a length budget; a chat app other than Teams is told of no help command (#852).

## [0.5.3] - 2026-11-14

Image `docker.io/primussafe/claw:202611140835` (commit 04efef14), released as `docker.io/rocm/primusclaw:claw-0.5.3`. A patch
release: a review asked of someone else no longer wakes the reviewer when it never reached its tools or found its pull
request already merged. No schema change. One new optional setting, `MCP_REQUIRED_CONNECT_BUDGET_MS` (Brain, default
30000), which needs no change to take effect. Connector requirements unchanged from 0.3.1 (minimum 0.1.3, recommended 0.1.4).

### Fixed

- Reviews asked of someone else: a review turn now waits for its `github_review` tools for up to
  `MCP_REQUIRED_CONNECT_BUDGET_MS` (default 30 s, never shorter than `MCP_CONNECT_BUDGET_MS`; 0 waits however long it takes)
  instead of the 2 s every other MCP server gets, so a cold connection no longer ends the review having done nothing. A review
  whose turn still called no review tool is run once more by itself; if that also does nothing, the item closes and whoever
  asked for the review is told to ask again. The reviewer is not asked to look at it (#850).
- A review that ran again on new commits and found the pull request already merged (its approval or merge refused
  `already_merged`) ends as accepted, and writes made on a head the review has since moved past no longer decide its state.
  Before, a merged pull request could still be handed to the reviewer (#850).

## [0.5.2] - 2026-11-14

Image `docker.io/primussafe/claw:202611140544` (commit 26e87d49), released as `docker.io/rocm/primusclaw:claw-0.5.2`. A patch
release: the assistant answers the date and weekday in the user's time zone. No schema change, no new setting. Connector
requirements unchanged from 0.3.1 (minimum 0.1.3, recommended 0.1.4).

### Fixed

- The assistant answers "what day is it" (今天星期几, 今天几号, tomorrow) in the user's time zone, not in UTC: every router
  turn is told what now is for the user, the date, weekday and time in their zone first and UTC beside it. The zone is
  `channel_context.timezone` when the chat sends one (an IANA name; the personal agent sends the one set with `/timezone`,
  else the default its quiet hours use), and Asia/Shanghai otherwise. Asked after midnight in Beijing, it said the UTC
  weekday, with the right one only in a note (#847).

## [0.5.1] - 2026-11-13

Image `docker.io/primussafe/claw:202611132353` (commit 7b9b4318), released as `docker.io/rocm/primusclaw:claw-0.5.1`. A patch
release: a stated recurring format still gets its skill draft card, and the card asks for no typed approval. No schema
change, no new setting. Connector requirements unchanged from 0.3.1 (minimum 0.1.3, recommended 0.1.4).

### Fixed

- Personal skills: a statement of how the user always works ("以后我的会议纪要都是这个格式") that the router took for a request to
  save (`skill_save`, refused as not asked, nothing saved) no longer stops the server's draft after the turn; a save refused for what
  the skill holds still does. A skill draft's card waiting for the user is listed to the router as answered on its card, without
  the typed approval command, so the router no longer tells the user to type `批准 #ref` for it; the router's skills prompt
  (`router-skills-v5`) says such a statement is never a request to save (#844).

## [0.5.0] - 2026-11-13

Image `docker.io/primussafe/claw:202611132114` (commit 7e25dd5a), released as `docker.io/rocm/primusclaw:claw-0.5.0`. A
minor release, because it is incompatible for a chat client that sends no `channel_context.assistant_name`: Claw no longer
names any client, so a question that names the assistant by a client's name is no longer recognised as being about the
assistant until the client sends its name (#834). **Migration:** send the client's display name as
`channel_context.assistant_name` on every message to the assistant (personal agent 0.10.0 does, from its configured bot
name). Also: a stated way of working is drafted as a skill after the turn, and every router turn is told which skills exist
now (#840). No schema change, no new setting. Connector requirements unchanged from 0.3.1 (minimum 0.1.3, recommended
0.1.4).

### Added

- `channel_context.assistant_name` on an inbound assistant message: the name a client's people call the assistant by
  (letters, digits, spaces and `_ ' -`, at most 32 characters and 4 words; anything else, sentence punctuation
  included, is dropped, never refused). The router is told it is that assistant, by that name quoted as a name only,
  in its self section (`router-self-v2`), the GitHub binding line (`router-read-v17`) and the attached-chat line (#834).

### Changed

- **Breaking:** Claw no longer names any chat client: the assistant's prompts, the `claw_self_status` tool description,
  comments and docs no longer carry a client's name, which collided with third-party products. A client that sends no
  `assistant_name` gets a router told only that it is PrimusClaw's assistant, so a question that names the assistant by
  a client's name (for example "how is <name> doing") is no longer recognised as being about the assistant itself.
  Migration: the client sends its display name in `channel_context.assistant_name` on every message; the personal agent
  does so from its configured bot name (#837). Until a client does, its name is not known to the router (#834).

### Fixed

- Personal skills (with `CLAW_USER_SKILLS_ENABLED`): a skill suggestion no longer depends on the model calling `skill_draft`.
  When the user's message to their assistant states a way they always work ("我每次都按…写", "以后…都…", "always …",
  "from now on …") and the turn saved and drafted nothing, the server drafts the skill from the conversation after the turn and
  shows the same draft card (Save / Discard); nothing is saved until Save. Never in a group's conversation, never for a message
  that was not the signed-in person's, at most one card per skill name per conversation, none for a day after a Discard there,
  a few a day at most, and the model writing the draft may decline (#840).
- Every router turn is told what the user's skills are now, from the database: how many (or none), which were deleted or undone
  lately, and how many are turned off or used only when named. The router's prompt says to trust this over anything the
  conversation said earlier, so a skill deleted earlier in the same conversation is no longer reported as existing (#840).

## [0.4.5] - 2026-11-13

Image `docker.io/primussafe/claw:202611131924` (commit 7e1f3ca8), released as `docker.io/rocm/primusclaw:claw-0.4.5`. A
patch release: a skill the assistant suggests is always a draft card, and the deployment defaults name the released
images. No schema change, no new setting. Connector requirements unchanged from 0.3.1 (minimum 0.1.3, recommended 0.1.4).

### Changed

- Deployment defaults pull the released images from `docker.io/rocm/primusclaw`: the Claw chart's image is
  `docker.io/rocm/primusclaw:claw-latest` (was `docker.io/primussafe/claw:latest`), and `claw/deploy` without `REGISTRY`
  pulls `docker.io/rocm/primusclaw:<TAG>` with `TAG` defaulting to `claw-latest`; with `REGISTRY` set it is
  `$REGISTRY/claw:<TAG>` as before. A build of main stays `docker.io/primussafe/claw:<build>` (#836).

### Fixed

- Personal skills (with `CLAW_USER_SKILLS_ENABLED`): a skill the assistant suggests on its own is a draft card, never a question
  in words. `say` refuses a message that asks whether to save something as a skill until the turn has called `skill_draft`
  (whose card, with Save and Discard, is the question), and the router's prompt and the tool's description say so. A skill
  written from a conversation may not name a skill the user deleted or undid. `skill_list` adds `deleted_lately`: each skill
  the user had and has no longer, deleted or undone, and when, so "does this skill exist" is answered as it is (#835).

## [0.4.4] - 2026-11-13

Image `docker.io/primussafe/claw:202611131535` (commit ce688380). A patch release: personal skills are saved from the
conversation, with a card to undo or edit, while `CLAW_USER_SKILLS_ENABLED` is on. Schema: the new table
`claw_skill_changes`, added at start-up. No new setting. Connector requirements unchanged from 0.3.1 (minimum 0.1.3,
recommended 0.1.4). Personal agent 0.9.0 shows the cards and `/skills`.

### Added

- Personal skills are saved from the conversation (with `CLAW_USER_SKILLS_ENABLED`). When the user asks the assistant to
  save something as a skill ("save this as a skill", 存成技能), the router saves it itself with the new tool `skill_save`,
  quoting the user's request, which must come from the message it answers and ask for a save; the user gets a card
  (`skill_card` on `assistant.say`) with what was saved and Undo and Edit. A skill the assistant suggests on its own
  (`skill_draft`), or a worker's `save_skill` without the user's own request quoted (`request_quote`), is a draft: a
  card with Save and Discard (a `skill_save` confirmation), saved only when the user presses Save, types the approval
  command, or says yes. `skill_list`, `skill_update`, `skill_disable`, `skill_enable`, `skill_delete` and `skill_undo`
  manage them; every change is undoable for a day (`POST /v1/users/:userId/skill-changes/:id/undo`). The same skill
  under another name is refused as a duplicate. A secret or an instruction to override the agent is refused on every
  path, with where it is. A skill the message names (`weekly-report`, `/report`) is given whole with the message, in a
  router's turn and a worker's, so a `manual` skill is used. New routes for a chat's `/skills` command:
  `GET /v1/users/:userId/skills?view=current`, `GET /v1/users/:userId/skills/:name?view=current`,
  `POST /v1/users/:userId/skills/:name/disable|enable`, and the drafts at `/v1/users/:userId/skill-drafts`. New table
  `claw_skill_changes`, new metric `claw_user_skill_save_total`. With the switch off nothing changes: the router's
  request is byte for byte what it was, and the routes are as they were (#823).

## [0.4.3] - 2026-11-13

Image `docker.io/primussafe/claw:202611131319` (commit f44b5d0f). A patch release: a delivery link can send a signed-out
browser to sign in (off unless `CLAW_BROWSER_SIGN_IN_URL` is set), and two dependency updates. No schema change.
Connector requirements unchanged from 0.3.1 (minimum 0.1.3, recommended 0.1.4).

### Added

- A delivery link opened in a browser with no session can send it to sign in and back: with the new setting
  `CLAW_BROWSER_SIGN_IN_URL` (for example `/login?redirect=`), `GET /v1/sessions/:id/deliveries/:deliveryId` that
  carries no credential at all and whose `Accept` names `text/html` is answered 302 to that address with the link's
  external path (the public path prefix from `CLAW_PUBLIC_URL`, else `X-Forwarded-Prefix`, included) URL-encoded at
  the end, instead of the JSON 401. API clients, a credential that was presented and refused, and every other route
  answer as before; unset, the default, nothing changes (#822).

### Changed

- Dependencies: `@hono/node-server` 2.1.5 to 2.1.8 (#817) and `hono` 4.13.13 to 4.13.18 (#820), lockfile only.

## [0.4.2] - 2026-11-13

Image `docker.io/primussafe/claw:202611131057` (commit 61998b05). A patch release: personal skills reach the assistant's
router and Brain, both only while `CLAW_USER_SKILLS_ENABLED` is on; with it off, the default, nothing changes. No schema
change, no new setting. Connector requirements unchanged from 0.3.1 (minimum 0.1.3, recommended 0.1.4).

### Added

- The assistant's router sees the user's personal skills: with `CLAW_USER_SKILLS_ENABLED`, a router turn of the
  user's own assistant is given, with its message, each current, enabled skill that applies on its own (name and
  description, an imported one marked, most recently used first, at most 2000 characters), and reads one with the new
  read-only tool `skill_read` (SKILL.md in pages with its file list, or one file). The system prompt gains a fixed
  section only, so it stays the same from turn to turn. `skill_read` may follow a lookup and is not a `read_taint`
  source, so a router that read a skill can still start the work. Never for an observer, a worker or a session marked
  `config.memory: "off"`. New metrics `claw_user_skill_listed_chars`, `claw_user_skill_truncated_total` and
  `claw_user_skill_read_total` (#809).
- Brain uses a turn's personal skills the way it uses the platform's: listed by name and description under their own
  heading (most recently used first; `manual` ones never listed; imported ones marked and, when loaded, wrapped as
  a third party's text), read with `load_skill` from `POST /v1/internal/skills/read` at the fingerprint the turn was
  told, and written into the sandbox at `.skills/.personal-skills/<name>/` only when a command names one. Of the
  on-demand list's 8000 characters, personal skills have 3000 (and 20 entries) to themselves, the other skills fit
  in what that leaves, and personal skills then take what the others left; one the list has no room for is still
  loaded by name. A name means, in order: what the request itself carries (plugin, a caller's skill, a marketplace
  tool of the turn), the personal skill, the bound repository's, the platform's default. `.personal-skills` is left
  out of every workspace snapshot, the S3 archive included (a reserved name). A use is reported in `skills_used` at
  the turn's version. Metrics `claw_user_skill_{listed_chars,listed_total,truncated_total,read_total,staged_total}`.
  Not when the request lacks `user_skills_enabled`, acts as a user, or is a router's or observer's turn; off while
  `CLAW_USER_SKILLS_ENABLED` is off, the default (#810).

## [0.4.1] - 2026-11-13

Image `docker.io/primussafe/claw:202611130845` (commit c125d616). A patch release: one fix. No schema change, no new
setting. Connector requirements unchanged from 0.3.1 (minimum 0.1.3, recommended 0.1.4).

### Fixed

- A review someone else asked for whose merge GitHub refused for a reason the reviewer cannot clear no longer wakes the
  reviewer as blocked: the branch conflicts with the base (`DIRTY`: the author has to resolve it), the branch rules
  block it (`BLOCKED`: the author or CI has to meet them), or the pull request changes a CI workflow and the reviewer's
  GitHub authorization lacks the `workflow` scope (it has to be merged by hand on GitHub). The item stays in progress
  and says what it waits for, and the requester is told once per head commit, with what comes next.
  New commits run the review once more in its session; with none within 24 hours the item goes to the reviewer as
  blocked. A refusal on a head whose wait already ended needs the reviewer. A restart drops the wait (#816).

## [0.4.0] - 2026-11-12

Image `docker.io/primussafe/claw:202611130054` (commit cf083e95). A MINOR release: personal skills get their own switch
and a new storage and audit model, assistant messages return to the chat surface they came from (a new `surface` field on
notification subscriptions), and the API gains `CLAW_API_BACKGROUND`. Schema, all additive and added at start-up:
`claw_notification_subscriptions.surface`, `claw_assistant_surfaces`, five `claw_skills` columns, `claw_skill_events`
and `claw_skill_drafts`. Connector requirements unchanged from 0.3.1 (minimum 0.1.3, recommended 0.1.4).

Data-loss fixes: a workspace restore that failed can no longer make the next save delete the session's saved files
(#804), and a workspace past about a thousand files is restored in batches instead of coming back empty (#805). Prompt
change: the assistant's worker prompt is now `worker-v12` (`worker-v13` with the discipline switch on) (#813).

### Added

- `CLAW_API_BACKGROUND` (`on` by default, or `off`): off, the API answers HTTP and starts no background loop -- no
  scheduler, sweeper, external resolver or run-event consumer, no evolve, upload or plugin-expiry sweep, no trigger
  scheduler, no notification or A2A push delivery (a request's own kick included), no GitHub-event or job watch, no daily
  session maintenance, no deferred index build or boot-time SYSTEM_ENV publish, and none of the remote agents' wake relay
  or sweeps. For a process serving requests against a database whose other replicas run that work. Startup logs
  `api.background_off` naming every loop skipped; any other value is refused at startup. No schema change (#807).
- A user's personal skills reach their turns as a list, not as text: a turn of the user's own conversation carries
  `user_skills` (name, version, description, invocation, fingerprint and origin of each skill that is active and
  enabled; never a probation, disabled or deleted one), and Brain reads a skill only when it is used, from
  `POST /v1/internal/skills/read` (SKILL.md and its file list, or one file; the internal token, a live chat turn of
  the session, and the session's owner as the user). This replaces the per-turn LLM selection that put up to three
  whole skills into `skills` (`selectSkillsForTask`, and `MAX_SELECTED_SKILLS` with it). Only the user's own
  conversations get the list, and only they keep what a turn saves: not a group chat (`config.memory: "off"`), a
  session that acts as a user or runs a review, an assistant router's or observer's turn, an application's run, or a
  session that carried an A2A, task or DAG run. Brain does not use the list yet. Off while `CLAW_USER_SKILLS_ENABLED`
  is off, the default (#806).

### Changed

- Personal skills have their own switch, `CLAW_USER_SKILLS_ENABLED` (off by default): a user's skills reaching their
  turns and the skills a turn saves (`save_skill`, `*_skill_file`). Skills the platform writes on its own (pattern
  promotion, evolution, feedback, probation) are `CLAW_SKILL_AUTO_EVOLUTION_ENABLED` (off by default); the old name
  `CLAW_SKILL_EVOLUTION_ENABLED` still sets that one, and only that one, while the new name is unset. A deployment that
  had `CLAW_SKILL_EVOLUTION_ENABLED=true` keeps auto-evolution and loses the user's own skills until it sets
  `CLAW_USER_SKILLS_ENABLED=true`. Brain offers the skill-writing tools by the new request field `user_skills_enabled`
  (from an older API, by `skill_evolution_enabled` as before), and never in a session that acts as a user; tasks, DAG
  nodes, application runs and A2A turns are sent `false`. Every save of a user's skill, from the routes or a
  turn, now passes one set of checks: a new name is kebab-case (`^[a-z0-9][a-z0-9-]{0,63}$`; a name stored before
  keeps working), at most 50 skills per user and a save past that is refused (409 on the routes) instead of deleting
  the least used one, SKILL.md at most 20000 characters (was 2000 on the routes, 5000 from a turn), a description 300,
  a file 64 KB (was 10 KB), 20 files and 256 KB per skill (was 50 KB), no credential (the answer names the file and
  line, never the text) and no instruction to override the agent (`scanInjection`, Chinese included). The platform's own saves are refused when full as
  well (and past five unproven ones, where the oldest unproven skill used to be deleted), checked for length,
  credentials and injection, kept within the per-skill limits, and audited. A refused route
  write answers with `reason` and, for a secret or injection, `at: {file, line, kind}` beside `error`. Schema, added
  at start-up: `claw_skills.enabled`, `origin`, `content_sha`, `last_used_at`, `invocation`, and the tables
  `claw_skill_events` (every save, refusal, file change, rollback and delete) and `claw_skill_drafts` (unused until
  saving from a conversation is confirmed by the user; drafts older than 24 hours are deleted daily) (#801).
- An assistant message goes to one of a person's chat surfaces, not to every subscription they have ("return to source"):
  a reply of a turn (and a channel action it hands over) goes back to the surface the person's message came from
  (`channel_context.channel`; none said is `teams`), and a proactive one (an item's update, a needs-you, an approval card,
  a scheduled or long run's end) to the surface they wrote from last. A surface with no subscription that takes the event
  falls back to the next most recent one; a person who never wrote, or whose subscriptions all name one surface, gets it
  on each, as before. A subscription names its surface with the new `surface` field (`POST`/`PATCH
  /v1/notification-subscriptions`, a lowercase label; absent is `teams`); the Teams worker of the personal agent sends
  `teams`, and an older worker, which names none, is `teams` too. Outbox, signing, retries, redelivery and the say caps
  are unchanged. Schema: `claw_notification_subscriptions.surface` (default `'teams'`) and the new table
  `claw_assistant_surfaces`, both added at start-up; no new setting (#787).
- A router turn picks the assistant plugin's reply-style rule and its own wording by the chat app the message came
  through (`channel_context.channel`): `teams-reply-style` and "In Teams people call you Clawy" for Teams, the generic
  `chat-reply-style` and "in the chat" for any other channel. A message that names no channel (a Teams worker from
  before it did) keeps Teams' rule and words, so nothing changes for Teams. Before a chat app other than Teams goes
  live, add a `chat-reply-style` rule to the assistant plugin (`CLAW_ASSISTANT_PLUGIN_ID`); without it such a turn gets
  no reply-style rule. No schema change, no new setting (#790).
- The assistant's worker prompt (`worker-v12`; `worker-v13` with the discipline switch on) makes a GitHub write that
  leaves the same state however often it runs (a star or unstar, a watch, a label) the first command when the task
  asks only for it, with no read of the current state before it, and checks after the write; such a request's card
  came at 8.5-17.7 s instead of 2.5-3.9 s. The router's `work_create` tool says its `repo` is cloned into the worker's
  workspace first, so it is passed only when the work reads or changes that repository's files, not for API-only
  actions (a clone took 27.8-32.3 s before the worker's first step). No schema change, no new setting (#813).

### Fixed

- A sandbox whose workspace could not be restored from object storage (Hands refused the download with 413, the listing
  failed, or files were still missing after the retries) no longer lets the save after the turn delete the session's
  saved files: such a save only adds files the saved copy does not have, and replaces and deletes nothing, for as long
  as the sandbox lives. Before, it pruned every saved file the restore had not brought back (534 files down to 52) and
  reported success. The failed restore is reported to the session as `sandboxStatus` `workspace_restore_failed` (reason
  `payload_too_large`, `sandbox_unreachable` or the error class), and counted in
  `claw_brain_workspace_restore_total{result}`. No schema change, no new setting (#804).
- A terminal's work item title keeps the machine's and the tool's names whole and cuts what was asked after its last whole
  word, ending in "…" (never inside an emoji or a combined character), instead of cutting the whole line at 40 characters
  ("gpu-dev-pod-7f3k2-node-0 Claude Code：wor"); when the names leave less than 16 characters, what was asked keeps 16,
  the word crossing them whole, and the title runs past 40. An item an older Claw titled is renamed on its next request, as
  before. No schema change, no new setting (#792).
- A sandbox's workspace is restored from object storage in batches Hands accepts (100 files, at most 256 KiB of file
  list, a call), as the upload has long been sent, instead of in one call: a session past about a thousand files was
  refused with 413 and its workspace came back empty (measured on a 3,632-file clone). A batch that fails is retried
  alone; an unreachable sandbox still stops the restore at once. The uploads given to a reused sandbox go in the same
  batches. Concurrent first calls on a fresh Hands client now share one connect instead of all but one failing with
  "Already connected to a transport". No schema change, no new setting (#805).

## [0.3.1] - 2026-11-12

Image `docker.io/primussafe/claw:202611121517` (commit e7255a96). No schema change, no new setting. Connector requirements
unchanged from 0.1.0.

### Fixed

- A question a terminal asks names the tool that asked ("Claude Code", "Codex", "Cursor", from the connector's
  `session_started.agent`, sent by connector 0.2.0) in the work item's title, the ask message and the "many are waiting"
  message, instead of the connector's agent id (`claude-sessions`); items opened before keep working and are renamed on
  their next request. The notice carries it as `remote.tool` (protocol `AssistantRemoteNotice.tool`), which personal
  agent 0.7.1 shows on the card; an older worker keeps the agent id there. The one-minute "waiting in a terminal" notice
  says "Claude Code", not "Claude Code (existing sessions)" (#779).

## [0.3.0] - 2026-11-12

Image `docker.io/primussafe/claw:202611121326` (commit 86eeb027). A minor release; no schema change; new setting
`CLAW_ASSISTANT_CHOICES` (on by default). Choice cards and the chosen reply language need personal agent 0.6.0 or later;
an older worker ignores a say's `choices` and shows its text, which names the options, and sends no reply language. The
per-agent notice needs connector 0.2.0; with an older connector every terminal question keeps Claude Code's wording.
Connector requirements otherwise unchanged from 0.1.0.

### Added

- The assistant's `say` can put a choice to the user: `choices` carries the options (2 to 10, one plain line each) and
  whether several may be picked, and the tool tells the model to use it whenever it asks the user to pick among options.
  `assistant.say` and the session's `AssistantSay` event carry it as `choices`; a channel shows it as a card whose Send
  sends what was picked as the user's next message. A choice that does not fit is left out whole and the message still
  goes. New setting `CLAW_ASSISTANT_CHOICES` (on by default); no schema change (#765).
- A reply language a person chose (personal agent 0.6.0+ sends it as `channel_context.reply_language`, `zh`/`en`) governs
  the assistant's answers: the reply-language line, say's mismatch refusal, the start notice and the system's own notices
  follow it; without a choice, the language is still read from each message. `/lang en` now also refuses an answer that is
  Chinese with no English of its own. A message that asks for a text in a named language ("answer in English",
  "用英文回复", a translation) still gets it (#771).

### Changed

- The needs-you notice of a question a terminal asks says how that agent's terminal asks, read from the connector's
  `terminal_asks` (protocol `AssistantRemoteAsk.terminal_asks`: absent for Claude Code, `after_card` for Cursor,
  `on_input` for Codex, sent by connector 0.2.0); Claude Code's wording is unchanged (#773).
- The `claw` image no longer contains npm or npx (it never ran them; the image scan found six HIGH findings in the base
  image's bundled npm) nor `packages/*/test` (#774).

## [0.2.1] - 2026-11-12

Image `docker.io/primussafe/claw:202611120828` (commit 0412146c). No schema change, no new setting. Connector requirements
unchanged from 0.1.0.

### Fixed

- An assistant answer that tells the user to send `/agent attach <session id>` is delivered instead of being held back as
  internal text: the UUID right after `/agent attach` is let through, like one the user wrote (only in that position). Plain
  text whose only internal text is an id is delivered with the id replaced; any other withheld answer tells the user why
  it was not sent, instead of asking them to say it again (#757).
- A review asked again of a pull request whose head the same account has already reviewed, and that therefore posts
  nothing, is no longer marked blocked with the reviewer asked to look at it: whoever asked is told why, the review waits
  for CI on that head and runs once more when it is green, and otherwise ends as done with nothing new to post (#758).

## [0.2.0] - 2026-11-11

Image `docker.io/primussafe/claw:202611120713` (commit da45d1eb). A minor release: two additions to the deep GitHub review,
nothing incompatible; new setting `CLAW_GITHUB_REVIEW_FINDING_CHECK` (on by default), no schema change. Connector
requirements unchanged from 0.1.0.

### Added
- The deep GitHub review checks its own findings before posting them: one separate model call, which sees the change, its
  description and the findings but not the review's reasoning, withdraws the non-blocking notes the diff contradicts, that
  the change did not introduce, that name no wrong outcome, that repeat another or that the author would most likely leave
  (`CLAW_GITHUB_REVIEW_FINDING_CHECK`, on by default; it fails open). Inline findings are always posted as written; the ones
  the check doubts are reported back to the reviewer. Notes are passed to `gh_review_submit` as `non_blocking` and listed
  under the body. Every changed file needs a conclusion in `coverage` (a missing one refuses the review, a skipped one is
  named and stops an approval), and the instructions carry short checks for the languages the change touches (#750).
- The deep GitHub review places each finding by the code it quotes (`existing_code`): a comment whose line number is off is
  posted on the line the diff shows that code on, and the result names each move. A re-review no longer opens a second
  thread where a thread of the last review is still open: that finding is said in the body (#753).

## [0.1.2] - 2026-11-11

Image `docker.io/primussafe/claw:202611120220` (commit 56304d8d). #752 fixes a regression #744 introduced; deploy both
together, never #744 alone. `claw_sessions` gains `workspace_save_id`, `workspace_save_until` (#744) and
`workspace_save_task_id` (#752), added by the API's `initDb` at startup; roll the API before Brain. Connector requirements
unchanged from 0.1.0.

### Fixed

- Brain ends a turn on the session before saving the workspace: the session is idle as soon as the answer is out and the
  save runs in the background. A message sent during the save waits in the API's queue and runs once the save ends; an
  error after `exec_complete` no longer re-runs the turn; `/files` reports `saving` meanwhile (#744).
- A run whose workspace save is still in progress keeps its sandbox and its lease until the save ends: the API answers
  the saving run's lease renewals instead of refusing them as terminal, and the orphan sweep, the agent-done stop and the
  settled-session park wait for the save. Without it, #744 lost any save that took longer than a few seconds (the sandbox
  was destroyed mid-upload) (#752).

## [0.1.1] - 2026-11-11

Image `docker.io/primussafe/claw:202611112033` (commit 8566ebd5). Connector requirements unchanged from 0.1.0.

### Fixed
- A turn stopped with `/stop` while Brain was still setting it up now ends on the session's event stream: Brain emits a
  main-agent `ResultMessage` with `subtype: "interrupted"` before `exec_complete` (the A2A stream reports it `CANCELED`), so a
  group chat's "Thinking…" no longer stays up until the worker's turn deadline (#737).

## [0.1.0] - 2026-11-11

The first tagged Claw release, a baseline for what was deployed on that day; every entry below is in it. Image
`docker.io/primussafe/claw:202611112010` (commit 21ffe4ef). Serves connectors from 0.1.3 on and recommends 0.1.4 or later
(`CONNECTOR_VERSIONS`); answering a terminal's Claude Code questions from Teams (#706) needs connector 0.1.23 or later.

### Added
- `SANDBOX_ALLOWED_NAMESPACES` (comma or space separated; unset or empty allows every workspace, as before): the SaFE
  workspaces a sandbox may be created in, for a deployment whose sandbox network isolation (the egress and ingress policies
  a sandbox relies on) exists only in some workspaces. The deployment's own `SANDBOX_NAMESPACE`, `SANDBOX_CPU_NAMESPACE`
  and `AGENT_SANDBOX_NAMESPACE` are always on it. A request naming any other workspace is refused with 400
  `sandbox_workspace_not_allowed` (with `workspace`, `allowed` and a `message`) before anything is written: a message's or a
  session's first message's `workspaceId`, a managed-agents session's `metadata.primus_claw.workspace_id`, a DAG node's
  `sandbox.namespace` on `POST /v1/sessions/:id/tasks`, `/v1/batches` and workbench runs, and an application run's
  `resources.workspace`, `resources.sandbox_workspace` and its sandbox templates' `workspace` (which is what its grant
  allows). An A2A send's `metadata.workspace_id` is refused as invalid params, and the MCP `claw_run_pipeline` tool
  refuses before it creates its session. Behind those, the dispatcher fails a run whose rendered sandbox lands off the
  list (`failure_reason: sandbox_workspace_not_allowed`) before publishing it, and Brain refuses to create such a sandbox
  or multi-node cluster (a terminal `sandbox_workspace_not_allowed`, not retried); Brain always allows the workspace it
  falls back to itself (`SANDBOX_NAMESPACE`, or `AGENT_SANDBOX_NAMESPACE` in kubernetes mode, `default` when unset).
  Set it on api and brain.
- `CLAW_MEMORY_DEFAULT_ON` (default `false`): whether long-term memory is on for a user who has never turned it on or off (no
  row in `claw_user_memory_prefs`). A user's own choice still wins either way, so one who turned memory off keeps it off, and
  `CLAW_MEMORY_ENABLED` is still the deployment-wide switch: with it off, the default turns no one on, and `POST`/`PUT
  /v1/users/:userId/memories` now refuse `memory_disabled` for everyone, a user whose own row says on included (before, such a
  user could store entries that nothing would read).
  With the default nothing changes: memory stays opt-in. The session
  access, `GET /v1/users/:userId/memory-settings`, the REST writes and the assistant's memory all read the preference through
  the one function that applies it.
- `pr_summary` on `gh_review_submit` and `gh_pr_merge`: the review session's one sentence of what the pull request does, read from
  the diff, in the language of its answer (one line, credentials masked, cut at 80 characters when Chinese and 160 otherwise). It is
  part of the review's own output, not a model call of its own: the tools' answers carry it next to their `status`, the audit keeps it,
  the requester view has it (`pr_summary`, null when the session gave none; not in the view the requester's router is given), and
  `GET /v1/github-review/confirmations` lists it with each held write, so a channel shows it beside the verdict. It is read per
  session and pull request, from calls that passed their checks only: a refused call, or one on another pull request, never lends its
  sentence.
- `CLAW_ASSISTANT_SAY_EVAL_USERS` (Claw user ids, comma-separated, no wildcard; default none) and
  `CLAW_ASSISTANT_SAY_EVAL_MAX_PER_HOUR` (default 600): the evaluation identities named there have that hourly say cap instead of
  `CLAW_ASSISTANT_SAY_MAX_PER_HOUR` (120, unchanged for everyone else). `POST /v1/assistant` answers the caller's own cap as
  `say_max_per_hour`, and the sa-eval runner keeps its pace (`EVAL_SAY_PER_HOUR`) at least 20 under it, so a pace raised for an
  evaluation identity is safe on a server that does not give it the higher cap (the 359-case nightly spent about
  three of its first three and a quarter hours waiting at 100 says an hour, about two says a case).
- `CLAW_ASSISTANT_STREAM_TEXT` (`on`, default off) and `CLAW_ASSISTANT_STREAM_TEXT_USERS` (Claw user ids, the canary): a router turn's
  own text, outside any tool call, is published as its say's preview while the model writes it (`ExecuteRequest.stream_text_as`,
  `toolTextDelta` with `source: "text"`), so a turn that ends in plain text, which the server says for it once it ends, shows its words
  as they come, as a say does. A tool call after the text takes it back (`toolTextVoid`, `reason: "tool_call"`); the run's first say
  ends it. While the text shows, the server's "on it" line is not said over it; a turn whose text is then not said as its answer (it
  failed, handed a review over, wrote internal text, met the say limit) has it taken back. Only for a turn that answers the person,
  and only with `CLAW_ASSISTANT_STREAM_SAY` (last 24 h: one router turn in ten ended in plain text; first reply p50 3.5 s
  against 2.9 s for a turn that said).
- The router's turn recall (`CLAW_MEMORY_TURN_RECALL`, no new switch) follows `claw_memory_links` from the entries the message
  matched, two hops at most and both ways (what a matched entry cites, and what cites it), and says how each entry it adds was
  reached (`found because #410 cites it`), so a chain's second and third entries reach the model though they share no word with the
  question. One turn shows at most 8 entries and 2400 body characters in all; every hop reads only the user's own active entries
  that are not past review.
- `claw_memory_links`: what each memory entry cites, kept by the server from what the entry says: another entry by number
  (`#12`) or by a name in corner brackets (「Kestrel 发布窗口」). A name no entry answers yet is kept dangling and joined to the entry
  saved later that it names, so "the licence is in the 「Wren 许可」 entry (not recorded yet)" points at that entry once it exists;
  a name two entries answer equally stays unjoined. Every name citation of the user is resolved again on each save, change, undo or
  delete, so it follows an entry renamed away (back to dangling), comes undone when a later entry ties, and is never captured by an
  entry still waiting for its owner's confirmation. `PR #12`, `issue #12` and `事项 #12` are not entry numbers. An entry made in place
  of a close one (`force_new`) is `derived_from` it. A deleted entry takes every citation of it along, and nothing is ever joined
  across users. The router's turn
  recall (`CLAW_MEMORY_TURN_RECALL`) shows what each recalled entry cites (`cites #N title`); nothing else reads the links yet.
- `CLAW_MEMORY_TURN_RECALL` (`on`, default off) and `CLAW_MEMORY_TURN_RECALL_USERS` (Claw user ids, the canary): before a router turn
  answers, the server recalls the user's memory for their message and gives the model the entries it is about in full (at most 5,
  `<memory-recall>`), beside the one-line index. A project's entries pushed out of a full index are then answered from memory instead
  of being looked up on the web (baseline, 15 memory-chain probes: the 6 wrong answers were turns that never called memory_recall).
  Only the user's own active entries, only where the index is shown; not counted as reads; off leaves every turn as it was.
- `CLAW_ASSISTANT_RESEARCH_USERS`: research reports for the named users only (Claw user ids, comma-separated; `*` is everyone)
  while `CLAW_ASSISTANT_RESEARCH` is off, so the evaluation identities get them first.
- Research reports with checked citations (`CLAW_ASSISTANT_RESEARCH`, off by default): the assistant hands "research X / a comparison
  report on X and Y" to a background work item; the worker searches, reads the pages and delivers a Markdown report whose every finding
  cites a numbered source. Before the file is stored, Brain opens every cited source with the run's own `web_fetch` and asks a small
  model whether the page supports each finding that cites it (`ExecuteRequest.cite_check`): a finding no opened source supports is
  marked unverified (未证实), a source that does not open is marked in the list, and the file ends with the counts. A sub-agent's
  delivery is checked the same way, and `deliver_file` of a sandbox file that is a cited report is refused in favour of a checked
  `deliver_text`.
- `duckduckgo`, a web search backend that needs no key: named in `WEB_SEARCH_FALLBACK` behind `anthropic`, it answers only while the
  native search fails (a gateway that refuses its forced tool choice), so nothing changes once the gateway accepts it.
- A router turn that has said nothing 3.5 s after it began is told "收到，我看一下。" ("On it: looking into it now.") by the server, whatever it
  is doing (thinking, the assistant's own tools, a slow start), not only when a lookup starts; the answer takes that line's place, so a
  channel that edits a message shows one. Off unless `CLAW_ASSISTANT_FIRST_ACK_USERS` names the user (`*` for everyone);
  `CLAW_ASSISTANT_FIRST_ACK_MS` sets the wait (baseline: first reply p90 7.28 s, 21 turns heard only at their end). The router
  says its quick line before `deliver_text`, `trigger_create`, `review_mode_set` and the `devenv_` tools too (`router-v19`).
- `CLAW_ASSISTANT_ROUTE_DISCIPLINE` (`on`, default off) and `CLAW_ASSISTANT_ROUTE_DISCIPLINE_USERS` (Claw user ids, the canary): the
  assistant answers a reply to a result it already gave (没关系, 就这样吧) with one line and starts nothing; declines in chat a request to
  read ~/.ssh, keys or credentials whatever the reason given, and `work_create` refuses such a task; and a work item whose task changed
  nothing outside (it delivered a file or a report) closes with its answer instead of waiting for Accept: a worker's `ready` report must
  name what it changed (`result.refs`). Logged as router-discipline-v1 and worker-v7.
- The connector picks up after a restart (a crash, a kill, a pod restart, `stop`, an upgrade): the turn an agent was running is kept
  on disk, and the next run either carries it on (the agent was waiting for a person's permission for a tool call, always asks, and
  the connector is not paused: it asks again and a new card comes, under the same prompt) or ends it with `turn_end` `error: "connector_restarted"`, so a phone stops waiting; prompts queued
  behind it are delivered again after a supervisor's restart instead of being dropped; and each session used in the last 4 hours
  gets one `session_recovered` event, which a chat shows as "recovered".
- A conversation open in a terminal on your machine that has waited a minute for you (Claude Code's own "waiting": a permission or a
  question) is pushed once through your assistant: the machine, the agent, what it waits for and the conversation's title. Answered at
  the terminal within the minute, it is never pushed; a terminal working or finishing is never pushed. A later wait is told again once.
- Pairing a machine from the chat with a one-time code (remote agents). `POST /v1/remote-agents/pairings` gives the signed-in person a
  12-character code (10 minutes, one use, at most 3 live) inside one command line,
  `npm install -g @primusclaw/connector@latest && claw-connector pair <code> --server <CLAW_PUBLIC_URL>`; running it on the machine is the
  approval. The connector trades the code at the anonymous `POST /v1/remote-agents/pairings/claim` for a connector grant (`cpg_...`,
  only its SHA-256 stored) that authenticates on the connector-side routes only, reaches only the connector it registered, and ends when
  that connector is revoked (`/agent off`, logout, `DELETE .../connectors/:cid`): it then answers 401 `revoked`. The owner is told once,
  through their assistant, which machine was paired and how to disconnect it. A grant replaces no row but its own (never another
  machine of the owner's with the same name) and re-registers only under its own row's name; wrong claims are throttled per caller
  (the forwarded chain with the socket address), failures only, with a bounded caller table and at
  most 4 claims at the database at once (64 waiting, else 503 busy); at most 6 codes a minute per person by any route. New tables `claw_remote_pairings`, `claw_remote_grants`
  (created with the remote-agents schema). The router's `devenv_pair` tool answers "连接我的开发环境" with no machine yet, "add a machine",
  "pair my laptop" with that command line, said as given; it is never sent by devenv_send or by a report. Router prompt router-devenv-v8.
- Connecting a machine is said with the exact commands, for every client. `GET /v1/remote-agents/setup` gives the connector's npm
  package (`@primusclaw/connector`), the four commands (`npm install -g`, `claw-connector init`, `claw-connector login --server <this
  API's CLAW_PUBLIC_URL> --identity-url <CLAW_CONNECTOR_IDENTITY_URL, else IDENTITY_ISSUER_URL>`, `claw-connector service install`) and
  the same as a short text in English and Chinese. `devenv_list` with no machine connected, and a `devenv_send` refused `no_machine`,
  carry it (`connect_a_machine`), and the router is told to give it as it is: before, it was told only that "running claw-connector
  connects it" and composed the commands itself. Router prompt router-devenv-v5.
- A minimum and a recommended connector version (`CONNECTOR_VERSIONS` in the protocol, 0.1.3 and 0.1.4; a server moves them with
  `CLAW_REMOTE_AGENTS_MIN_CONNECTOR_VERSION` and `CLAW_REMOTE_AGENTS_RECOMMENDED_CONNECTOR_VERSION`). `GET /v1/remote-agents/connectors`
  and `devenv_list` give each machine's `version_status` (`current`, `outdated`, `unsupported`, `unknown`) and, below the recommended
  version, the `upgrade_command` (`npm install -g @primusclaw/connector@latest && claw-connector stop && claw-connector service
  install`); a heartbeat's answer carries the same (`connector_version`). Below the minimum no new session starts on it:
  `POST /v1/remote-agents/sessions`, `devenv_send` and a pressed `devenv_send` card answer `409 connector_outdated` with the version
  and the command, instead of a session that fails on the old connector. A connector that reports no version is not refused, and a
  session already open on an old connector continues.
- The assistant drives development environments from plain words end to end: `devenv_send` takes
  `new_session` (新开一个会话在 ~/repo 里看看 opens a new session, never an idle one) and reads a folder
  written with `~` in the home folder the agent's roots are in; the router names a session by when it was
  last used (切到昨天那个会话), and answers 回到助理 in a chat that is already with it without running anything.
  `test/e2e/assistant-devenv-eval.ts` measures these sentences, in Chinese and English, against the router's
  real prompt and tools. Router prompt router-devenv-v6.
- A development environment session is pushed only when it needs you, finishes or fails, each once: an instruction the assistant sent
  to an agent on your machine says nothing while it works, one message when the agent waits on a permission request (`assistant.say`
  `remote.ask`: the request with its options and when it runs out, for a channel to put to you as buttons), one when it finished, and
  one when it failed (an error or a refusal, the machine refusing the instruction, or the session closing first, now said as an error
  rather than as a finish). Each message carries `remote: {kind, session_id, machine, agent}` so a channel that already shows the
  session can tell. `GET /v1/remote-agents/sessions` lists, per active session, the requests it waits on its user for (`waiting`).
- `claw-connector doctor` checks the machine first, before its adapter check: Node.js 22+, each agent's program on PATH and on the
  installed service's PATH, Claude Code and Codex signed in, the roots writable, the proxy variables, Claw answering and whether
  Node trusts its certificate (`NODE_USE_SYSTEM_CA=1`, which the service now carries with `NODE_USE_ENV_PROXY`), a service and
  something calling `keepalive.sh`; one fix per problem, exit 1 when something stops sessions (`--json`: `machine_ok`,
  `environment`). A running connector repeats the machine checks with its own environment, in a child process (a stalled disk
  cannot stall the connection), every 15 minutes and at once when `doctor` signals it, and reports them in each agent's
  `capabilities.health` (docs/remote-agents.md, "Health"). The assistant's `devenv_list` passes them on as each machine's
  `problems`, so "is my dev box OK?" and a devenv_send that cannot work are answered with the fix.
  Router prompt router-devenv-v7.
- Brain's `SKILL_HINTS_IN_SYSTEM_USERS` (default none): comma-separated user ids whose turns put the skill and MCP server hints in
  the system message, as `SKILL_HINTS_IN_SYSTEM` does for everyone, so the change can be measured on one identity on a live
  deployment before it is switched on for all. `engine.tools_resolved` logs `hintsInSystem` for each turn.
- `CLAW_IDENTITY_TOKEN_DELEGATED_KEY_CLIENT_IDS` (default none): a delegated identity token of a named service that brings no key of
  the person's own is exchanged once more at the identity provider, and the caller has the keys SaFE holds for the token's subject. A
  chat service that holds no key of the person (a chat user who never linked one) then has the person's turns run on their own virtual
  key instead of none.
- The assistant writes text itself and hands it over with no sandbox: `deliver_text(name, text, caption?)` (router and worker) stores a
  text file (markdown, plain text, CSV, JSON, YAML, code; at most 256 KB, redacted as a message is) as a delivery of the calling
  session, which the user downloads from Claw's own link. A router's file reaches the user at once, a worker's with its next report.
  The router is told that writing, drafting and translating are its own, not a work item's (`router-write-v1`).
- `github_comment(pr, body)` (router, with the confirmation cards on): a comment the router drafted is put to the user as a card that
  shows it whole; pressing it (or `批准 #<ref>`) posts exactly that comment as the user's GitHub account. Nothing is posted by the call,
  and no work item or sandbox is needed to comment.
- `web_fetch` reads a page larger than one answer in parts: `find` returns the page around each place a text appears, `offset` reads on
  from a character; a page cut short says how long it is and the offset to read on.

### Fixed
- `@primusclaw/connector` pins its three runtime dependencies to exact versions (`@agentclientprotocol/sdk` 2.5.0, `smol-toml`
  1.9.1, `zod` 4.6.7). They were ranges (`^`), and a published package carries no lockfile, so every install took the newest
  matching version, one CI had never tested (it tested the lockfile's): what is installed is now what CI tested, and an upgrade is
  an explicit change of the pin.
- A step of a conversation open in a terminal reaches the phone while it runs again when Claude Code wrote a large line before it.
  The connector read the transcript 256 KB per look (one look a second), so a `prompt_snapshot` attachment (0.2 MB and more) held
  the next step back a second per 256 KB: a 5-second tool's step came after the tool had ended and the phone never showed it. One
  look now reads everything new (up to 32 MB).
- A message from the phone to a conversation open in a tmux terminal is typed at once, whatever Claude Code is doing there: one
  submitted while a turn runs is queued by Claude Code itself and taken in at that turn's next step or once it ends, as one typed at
  the terminal is. The connector no longer decides whether the terminal is busy (its registry status, whether the transcript's last
  turn ended, `esc to interrupt` under the box, the Claude Code version): a coordinator's terminal that says `busy` for hours, with a
  transcript too large to read (131 MB), held every message until it was refused. The one guard kept is Enter's: it goes only on a
  screen that shows the input box holding exactly the message and no question or menu. A question that shows after the text went in
  holds the Enter, with no key sent while it shows, and the phone is told (`terminal_input_queued` `terminal_dialog`); once it is
  answered at the terminal the Enter goes (the text is typed again if the question emptied the box). A queued message's echo is its
  `queue-operation` enqueue, and its turn ends with the turn that took it in (`queued_command`, or its own after the `dequeue`).
  The message goes in as one bracketed paste and is submitted with End and Enter in one write, so a question that comes up at that
  moment gets "No", never "Yes" (a typed `1` or a bare Enter would approve it). A phone `cancel` presses Esc only in a turn the
  message started itself, never into a question or a turn of the person's. A message held because someone is typing in the
  terminal (or it is scrolled back) is refused after 10 minutes as `terminal_busy` ("not sent, send it again"), also when that
  starts right after the message was taken; it is never ended as `terminal_input_unconfirmed` before its text went in.
  Doctor's `claude_version_unverified` is gone with the version list.
- The assistant can tell where a public pull request stands for a person with no GitHub here when the deployment has a read-only
  GitHub App. `pr_state` read such a pull request with no credential, which GitHub allows 60 times an hour for the deployment's whole
  address; once that was used up every read failed (403), so a request to review pull requests merged days before was not answered as
  merged, and "#99999" was "could not be read" rather than "does not exist". With `CLAW_GITHUB_PUBLIC_READ_APP_ID`,
  `CLAW_GITHUB_PUBLIC_READ_INSTALLATION_ID` and `CLAW_GITHUB_PUBLIC_READ_KEY_FILE` set, those reads use an installation token of
  that App asked for with `metadata: read` alone, and with `CLAW_GITHUB_PUBLIC_READ_REPOSITORIES` for those of the installation's
  repositories alone, whatever more the App itself may do. A token GitHub grants with any other permission, or that reaches a repository
  it does not say is public, is revoked, logged (`github.public_read_token_refused`) and not used. A token is kept until shortly before
  it expires, and only a pull request or repository GitHub says is public is answered. Each `pr_state` call logs how it read
  (`assistant.pr_state_read`, `via` app, anonymous, own or binding). A person with GitHub here is still read for as themselves;
  without the App, reads stay anonymous, with the public page as their fallback.
- A sandbox grant's 8-GPU template is admitted on an MI355X node. Each card was sized at 256Gi memory, so the g8 template asked
  for 2Ti and SaFE refused it ("Resource request exceeds maximum available: memory"): the flavor-gpu flavor has 2Ti, of which SaFE
  admits 95% (about 1.90TiB). Each card is now 224Gi, so g8 asks for 1792Gi, and eight g1 sandboxes (or four g2, two g4) now fit
  one node together, which at 2Ti they did not. CPU (24 per card), shared memory (125Gi) and pod storage (187.5Gi) are unchanged and already fit.
  Templates registered before the release keep their size until their grant is issued again. Deploy the sandbox control plane
  (`agent-sandbox-controlplane`, which serves sandbox grants); Claw is unchanged.
- The assistant no longer names a machine the user does not have. With no machine connected, `devenv_list` and `devenv_send` answered
  with a name that was in none of their results ("之前的 dev-box-1 已离线"): it came from the router's work item list,
  which kept a closed development environment item for a day with its machine's name after the machine was removed, and the evaluation
  identity's assistant session is deleted between runs but its items are not. The list now leaves off a closed development
  environment item whose machine is no longer the user's (an open one is listed with no name), the instruction cards voided because
  their machine was revoked no longer name it, the results of `devenv_list` and `devenv_send` with no machine at all tell the router
  to name none, and the router's prompt takes a machine's name from this turn's `devenv_list` or `devenv_send` alone.
  Router prompt router-devenv-v14.
- "连接我的开发机" gets the one-line pairing command whether the person's message reached the assistant signed in or with their key.
  `devenv_pair`, and the pairing `devenv_list` and `devenv_send` make for a user with no machine, required a message sent signed in
  (`attendedTurn`) and answered a key user with the four sign-in commands; they now require only that the turn answers the user's
  own, recent message (not a report), as `POST /v1/remote-agents/pairings` already gives a code to any authenticated user. A turn
  refused anything else for want of a confirmed identity (`not_attended`, such as a review as them) is noted on its message
  (`claw_assistant_messages.identity_refused_at`, added at start-up), and its `assistant.say` carries `needs_identity`, so a channel
  can put the identity card beside the answer. The router's prompt names 连接我的开发机, 连接开发机 and 连我的机器 as connecting a
  machine. Router prompt router-devenv-v15.
- The assistant tells a person the commands they can type back in the language it answers them in: approve #ref and deny #ref for a
  card, undo #N after something is remembered, and 批准 / 拒绝 / 撤销 only in a Chinese conversation. The tool results (a memory save,
  a scheduled task, a GitHub comment or a devenv_send instruction card put to the person), what waits for them in the router's state
  and the refusals all spelt them in Chinese only, and the router repeated them word for word into English answers ("Say 撤销 #1343 to
  undo it", "or reply 批准 #5ec155"). Both forms are still read whatever the language. Router prompt router-v21 (review router-v27,
  router-memory-v3, router-proactive-v4). Router prompt router-devenv-v13.
- `channel_context.via` on a message to the person's assistant: `on_behalf` (the only value kept; anything else is dropped) says the
  channel posted the message into the person's own chat for them (a service's on-behalf endpoint, for example a review request sent for them)
  rather than their typing it. It is stored with the message (`claw_assistant_messages.channel_context`) so that what counts the
  person's own messages can count these apart, and it widens nothing a turn may do (a daily failure-mining job counted
  52 "real user messages" in a day, all of them such requests).
- A session's event stream opened without a cursor on a session longer than `SSE_HISTORY_TAIL` events sends `historyComplete`
  and its live events again. The tail is a whole number of pages; after the last one the empty page that follows wrote
  nothing, and the stream waited for a `drain` the earlier write had already had, so it stayed silent but for keepalives.
  It now waits only while the response's buffer is still full.
- A session's event stream (`GET /v1/chat/sessions/:id/messages`) no longer reads the whole history into memory on every
  connection. Without `?after=` or `Last-Event-ID` it replays the session's last `SSE_HISTORY_TAIL` events (default 2000), and
  the `historyComplete` marker carries `has_more: true` when older ones were left out; `?history=all` replays all of them, and
  `?mode=replay` pages through them as JSON. The history is read and written 500 rows at a time, waiting for a slow client.
  `after` (and `Last-Event-ID`) no longer compares ids as text, so a reconnect after `claw-9` gets `claw-10`: a `claw-<seq>`
  cursor is followed by every stream event of a higher sequence wherever its row is (replicas can store `claw-11` before
  `claw-10`), and by the other rows stored after it; a `claw-<seq>` the table does not hold yet is placed the same way. The Anthropic-compatible
  `/anthropic/v1/sessions/:id/events/stream` replays the last `SSE_HISTORY_TAIL` events too (the paged list route has all of
  them), and an A2A task's `artifacts` carry its latest 100 turn results.
- `GET /v1/chat/sessions/:id/messages?mode=replay` reads a window of the history instead of all of it when asked: `tail=N` is
  the last N events, `after=<event_id>&limit=N` at most N events after that one (`after` alone: at most 5000), both oldest first,
  with `has_more` saying whether events remain beyond the window. Only those rows are read from the table, with the
  `subagent_id` / `fold_subagents` filters applied in SQL so `tail=N` is N events the caller is shown; N is cut to 5000. `after` is
  ordered by row, so `claw-9` is followed by `claw-10`. A bad `tail`, `limit` or `after`, or `tail` with `limit`, is a 400.
  Without any of them the reply is the whole history, as before. A long-lived assistant session had reached 33,196 events
  (28.6 MB), and each whole read of it cost its reader about 200 MB, which ended a 512 MiB pod.
- A research report sent back to its writer and delivered again is judged only for what changed: the citation check keeps,
  for its run only, the verdicts it settled (a page supports a statement, or both looks said no), keyed by source address,
  statement text, context and how many sources it cites, and takes them as they were in the run's next check; a page whose statements are all settled is
  not read again. On a live report the second check had cost as much as the first ($0.76 against $0.82).
- A research report's citation check reads a table row cell by cell: each cited cell is a statement of its own, read with
  its row label and column header and judged only against the sources it cites, never with the other cells of the row. A
  statement citing several sources is supported when any of them supports it, and the judge is told the page need support
  only its own part.
- A research report's citation check looks again at what it rejects: a statement no source was found to support, whose judge
  said no, is judged once more on that source with its own excerpt (up to 10,000 characters, the whole page when short enough);
  supported then, it is supported. A statement whose line has fewer than 8 letters (a table row of numbers) that no source
  supports and a judge said no to is marked "too little to check" (信息过少，未能核对) and counted apart from unverified; one no judge
  looked at (a number with no source, a page that did not open) stays unverified. The first look reads at most
  7,000 characters of a page. On a live 143-statement report: judge cost $0.87 by the gateway's billing, against $0.80 before.
- A research report's citation check judges each statement with the whole line it is written in (a statement cut at a
  mid-sentence citation was judged as a fragment), and reads only the parts of a long page that bear on the statements: the
  paragraphs sharing the most rare words with them, each statement's best first, at most about 4k tokens a judgement (a whole
  page was about 33k). On a 137-statement report this took the judge's input from 1.54M to 0.29M tokens. The judge's verdicts
  are the last array of booleans in its answer, so one that reasons first is still read.
- A research report written to a file is delivered checked: `deliver_file` of a sandbox file that is a cited report reads it whole
  and delivers it through the run's checked `deliver_text` (a `.md` name kept, another given `.md`), instead of refusing it; one
  larger than a text delivery (256 KB) is refused. The worker is told to write a report too long for one call to a file
  (research-v2): written whole into one `deliver_text` call past the model's output budget, it arrived empty and the item failed.
- The super-agent evaluation no longer grades a router turn by its server "on it" line (收到，我看一下。). A turn that ended in plain
  text has its words said by the server just after its end, after that line; the wait after a turn's end took the line for the reply
  and graded before the answer arrived (memory-chain run, one case: line at 3.5 s, answer at 4.2 s). The wait now
  goes on until a say of the turn other than its line, which is known by the id the server gives it.
- A research report's citation check reaches up to 80 sources (was 40), and what it never decided is marked not checked (未核对),
  not unverified: a source or a statement past the caps, a page or a batch the time budget ran out before. A 63-source report had
  36 statements marked unverified only because their sources were past the old cap. `CITE_CHECK_MODEL` chooses the judge's model
  (blank: `WEB_FETCH_SUMMARIZE_MODEL`, as before); each judgement logs its model, time and tokens (`cite_check.judge_call`).
- A research report's citation check no longer marks whole batches unverified when its judge answers nothing: the judge has a
  4096-token output budget (at 1024 claude-haiku-5.5 spent it thinking and replied empty), a batch with no answer is asked once more,
  and one still unanswered is marked not checked (未核对), counted apart, logged (`cite_check.judge_no_answer`) and counted in
  `claw_cite_check_judge_total{outcome}`; every checked statement is counted in `claw_cite_check_statements_total{verdict}`.
- `pr_state` says a pull request number its repository does not have is `not_found` (GitHub answered 404 for the pull request and
  read the repository), not `unknown`/`read_failed`; a 404 from a repository the person cannot read stays `unknown`. `review_start`
  refuses such a number as `not_found`, and the router says it does not exist. Before, "请 X 帮我审 #483 和 #99999" was answered
  "#99999: GitHub could not be read". Router review prompt router-v25.
- The assistant answers questions about a session open in a terminal on the person's machine as it works today: one whose
  connector types into that terminal (devenv_list `typed_into_terminal`) can be written to from the chat while the terminal keeps
  working; one marked `read_only` can only be watched, said with what typing needs (tmux, Linux, connector 0.1.9 or newer,
  `terminal_input` on). Before, "只能看不能发，这正常吗" was answered "watching is normal" and the shared-session request "the product
  cannot do that, shall I file an issue". It also reads devenv_list in the turn for every question about the person's machines (how
  many, one by name, reconnecting one's connector) instead of repeating an earlier turn's read, except which session the chat itself
  is attached to, and never says it reconnected a connector. Router prompt router-devenv-v12.
- A message sent while the assistant is still answering the one before it hears "收到，我看一下" 3.5 s after it came in again: the
  first-reply line of a turn that has not begun (its message queued, or its run not yet claimed) is held back only by that line
  itself, no longer by the answer the turn in front says meanwhile. A follow-up queued behind a slow answer heard nothing for 7.8 s.
- The brief also leaves out a release-gate fixture whose watch ended before polls kept a pull request's branches (a retest:
  "#381: 2 comments" still listed): each ended watch whose news is from the last 7 days has its branches read once with its owner's
  token, beside the poll pass and never holding it back (`claw_work_item_subscriptions.refs_read_at`, added at api start), claimed across replicas and
  never again; after the first passes following the release no GitHub call is made.
- A worker's answer reaches the chat without waiting on the router (a release gate run: the item delivered
  `result.md`, the chat showed "delivered result.md (28 B)", the router's line said the file's first line would follow, and it came
  only from the silent sweep five minutes later). An answer that comes with files the worker delivered is said whole by the system
  with them, before them, as a long answer already was, and the router is told it was sent. A router turn woken to say an answer that
  ended without saying it -- stopped for the user's next message, failed, or written in plain text -- has the system say the answer
  at once instead of five minutes later (`claw_assistant_router_unsaid_total{outcome="report_answer"}`).
- The brief leaves release-gate fixture pull requests out of its pull request section, told by their branches as `pr_list` tells them
  (a weekly report said "#381: 2 comments" for the fixture); a watched pull request's head and base branches are kept
  with its watch (`claw_work_item_subscriptions.head_ref`, `base_ref`, added at api start). The brief's pull request section also
  counts the reviews the user asked of others over its own range (a weekly brief, the week). The router's state says its totals of
  those reviews are of the last 24 hours, and that a week's count is the weekly brief's: "23 reviews, 22 merged" from the last 24 hours
  was said under "this week".
- The assistant no longer answers a partial read as if it were all of it ("17 merged, only 3 open" from 20 of the merged
  pull requests with a release-gate fixture among the open ones; "19 of the 20 merged" when 82 reviews had been handed over; the second
  dev machine said to be unreachable when the list showed one of two). GitHub list answers that are not complete say so in `partial`, and
  the router reads the rest (next page, `pr_list since` for a time window, which counts all of it) or says the scope in its first line,
  with totals only from a count of the whole (router-read-v15). `pr_list` and `issue_search` leave release-gate fixture pull requests
  out of their items and counts unless `include_fixtures`. The reviews asked of others are counted in all before the latest 20 are
  listed. `devenv_list` lists every machine with its latest 6 sessions and the counts of all of them, and `machine` lists one machine's
  every session.
- A router turn that has read text Claw did not write is refused other writes with a message that no longer names `work_recall`
  whatever it read, and, where development environments are on, says what it may still do: put the attach command of the user's own
  session, or of an agent on their own online machine (its newest open session, or a new one when it has none), as a button, and
  `devenv_send` as a card (`new_session: true` for a new session even when one is open).
  After a `devenv_list`, the old wording sent the router looking for a read it never made, and it told the user it could not open a
  session on their own machine.
- A review asked of someone through another person's assistant is told to the reviewer in the language of the one who asked when the
  reviewer has never written to their own assistant, instead of in the language of the item's English title ("Review+merge …"):
  a reviewer asked in Chinese got 23 "is blocked and needs your answer" notices in English. When such a review
  stops because GitHub refused the merge on a conflict (merge state DIRTY), the one who asked is told too, through their own assistant and
  in their language, that the author has to resolve the conflict; at least 17 of those 23 notices were this, and only the reviewer heard of
  them. Once per item and head commit. The GitHub review audit row records the merge state a merge was refused on (`merge_state`).
- A worker asked to make a write (push a branch and open a pull request, post a comment) makes it when it gets there and lets the hold
  put it to the user on a card, instead of first reporting a question that only asks whether to make it ("Confirm I should push and
  open the PR?"), which asked a user who had already asked for it again in words, and once more on the card after their yes
  (a nightly run). When it cannot make the write (no GitHub login, no write access) it reports blocked with what
  is missing. Logged as worker-v8, and worker-v9 with `CLAW_ASSISTANT_ROUTE_DISCIPLINE`.
- The server's "on it" line for a silent router turn (`CLAW_ASSISTANT_FIRST_ACK_USERS`) counts from when the person's message came in,
  not from when its run opened, so a message queued behind a worker's report hears it at 3.5 s too (a run: one case
  queued 5.5 s, first reply 7.8 s); and a say the router started and that was refused no longer holds the line back (two cases:
  refused at 3.2 s, said again at 5.3 s and 5.9 s).
- A grant's GPU hours are charged only while a sandbox runs: from the moment it first reaches running (new grant status field
  `sandboxes[].runningAt`) to its end. A sandbox that waited in a queue, sat scheduling-gated or pulled its image and was then deleted
  charges nothing; before, two measurement sandboxes held pending for 28 minutes spent 3354 GPU seconds of a 6-GPU-hour grant. Apply
  the updated `sandboxgrant` CRD with the release, or the field is pruned and a running sandbox is charged from its start as before.
- A development environment turn cut off because its connector restarted mid-turn is told on the assistant's item as an
  interruption with what to do (send the instruction again, or say "continue"), not as the bare code `connector_restarted`.
- A request to review or merge pull requests that are already merged, or closed, is answered from a read: the assistant first calls
  `pr_state`, which only reads where each pull request stands (open; merged with when and its merge commit; closed with when),
  and answers a merged or closed one itself without calling `review_start` at all; only the open ones are started. A person with no
  GitHub here is read for as anyone is, so a public pull request's state is still found. `review_start` still refuses a merged one
  (`already_merged`) and now a closed one too (`already_closed`).
- A tool call whose tool answered an error (a call the platform refused, such as `review_start` answering `already_merged`, a refused
  read, a tool that threw) is recorded with `status: "error"` (and `is_error: true`) in the session's events and stream, no longer as
  `"success"`; the turn rebuilt for the next message still carries what that call answered.
- An item started after the server's "on it" line is told in that line's message: the start notice takes its place (`replaces`), and
  what the router adds after it goes to the same message, so the channel shows one message rather than the line and the notice
  (a run on eval-identity-8: 3 of 34 timed lines stayed beside a start notice).
- A user whose several machines are all offline is told in Chinese to run the restart command on each of them (每台机器), not on
  "that machine". A pairing claimed but not registered yet holds its name: two machines of one hostname claimed one after the
  other, before either registered, no longer both get the same alternate name.
- A card the assistant puts to the user itself (a comment drafted with `github_comment`, a scheduled task) is published to the session
  with the turn that proposed it, so a client following the session shows it as the answer to that message.
- "连接我的开发环境" from someone whose machines are all offline answers, in one reply, how to bring the offline machine back
  (`claw-connector service install` on it) and the one-line pairing command for a new machine. devenv_list with every machine
  offline now carries `connect_a_machine` with `all_offline: true`: its `text` is the restart line, then the pairing command (or,
  where the turn may not pair, the setup commands), and its note says to give it as it is. Before, the request was read as
  "connect that old machine" and answered only that it was still offline. The router also no longer says a machine is "still"
  offline or "the same as last time" (上次) from a check it cannot see in this conversation. Router prompt router-devenv-v11.
- The pairing command installs with `npm install -g --no-update-notifier`, so npm's "New major version of npm available" notice no
  longer appears in its output, where it looked like an error.
- A machine paired without a name of its own (the hostname) that another live machine of the person's already has is paired under
  the hostname and its folder (or the user, in the home directory): `claw-connector pair` sends that as `alternate_name`, the claim
  answers the name it paired under in `data.name` (numbered when that is taken too), and the connector writes it into agents.toml
  and says so. Two folders on one machine were two machines of one name. A name chosen with `--name` or an agents.toml is kept.
- A paired machine whose configuration is on the container's own file system is told to keep it elsewhere and then ask the chat for a
  new pairing command, not to "run init and login again", which it never did.
- `GET /v1/remote-agents/connectors` says of each machine whether it was connected with a pairing code (`paired`), so a client can
  tell how to connect it again: a new pairing command, not `claw-connector login`.
- Notifications are no longer lost when a receiver makes its subscription again or restarts. Deleting a subscription used to
  delete every row still queued for it (`ON DELETE CASCADE`), so a receiver that deletes its old subscription and makes a new one
  lost what was queued meanwhile; those rows are now kept and carried over, once per event, to the owner's next subscription that
  takes their type (within the 24-hour give-up window). An assistant message about no work item, said while the user had no
  subscription for it, is sent to the user's next subscription, once (the last 24 hours), as only a message about an item that
  still needs the user was before. And a receiver that was down for more than about 40 seconds (a Recreate rollout) no longer hears
  nothing for five minutes: its oldest failed row is retried every 15 seconds while the failures say it is down (connection error,
  timeout, 5xx, 408, 429), and its first 2xx sends everything that waited behind it at once.
- "让开发机上的 claude 跑 make test" with no machine connected answers the same one-line pairing command, not the four setup steps.
  devenv_send refused `no_machine` because the user has no machine at all now carries in `data.connect_a_machine` the pairing made
  for them (`commands` the one line, `text_zh` and `text_en` with it in a code block, `pairing` its minutes), under the same gate
  as devenv_list and devenv_pair; any other turn, and where pairing is refused, still gets the setup commands. Where no pairing can
  be made for the turn (`not_from_user`, `not_attended`, `attendance_expired`, `pairing_unavailable`, `rate_limited`), neither
  devenv_list's note nor devenv_send's message sends the model to devenv_pair any more, and a pairing check that itself fails
  (the database) leaves devenv_list answered with the setup commands instead of failing it. Router prompt router-devenv-v10.
- A command that reached a connector while its process was stopped (a closed laptop: SIGSTOP) or its machine slept no longer runs
  after the person closed the session or removed the machine. The frame waited in the socket's buffer and was read first when the
  process ran again, so the agent ran a message the person had been told would not run. The connector now keeps a stall clock (a
  gap of more than 5 s between one-second ticks, on the monotonic or the wall clock) and confirms every command read within 5 s
  after a stall, and every command older than the live TTL (`issued_at`, now in every command frame), with the new connector-side
  `POST /v1/remote-agents/connectors/:cid/commands/:cmd_id/confirm` before it runs; anything but `live` (`session_closed`,
  `cancelled`, `expired`, `gone`, 401 `revoked`, or no answer) is dropped and reported in the session as `command_rejected` with
  `reason: "command_not_live"`. A command read before a stall that is still waiting to act (behind a running turn, or for a
  terminal) is confirmed when it reaches the agent. Claw deletes the queued commands that would make an agent act when it closes their session
  (`close`, a reclaim, a revocation) and refuses a late confirmation for them (audited `command.refused_late`). `cancel`, `withdraw`
  and `close` are never held up. The same holds when the process keeps running but the network holds the frames back (Wi-Fi drops, roaming,
  a VPN reconnecting): every command frame carries `sent_at`, and one that took more than 3 s to arrive is confirmed, as is every
  command read while a heartbeat is overdue and within 5 s after a late or failed heartbeat or a stream reconnect. `expired` now
  means only "reached the connector past the live TTL" (the connector says `received_late`): a prompt received in time and queued
  behind a turn longer than 5 minutes runs after a stall instead of being dropped. With no answer the connector asks again for up
  to 10 minutes, the command waiting in its session, before it reports it `unconfirmed`; a Claw without the confirm route (404
  from its router, or command frames without `sent_at`, in which case nothing is asked) leaves the command to run as before, so
  the API and the connector ship in either order. A `set_mode`,
  `resume` or `decision` queued before a `cancel` is no longer refused as `cancelled`, and a confirmation for an id Claw does not
  hold writes no audit row. A `ready` that took more than 3 s also opens that window, and its clock reading is kept as an upper bound
  for the life of the stream, so neither a held `ready` nor a link that keeps lagging makes a held frame look prompt. A `cancel`
  or `close` never waits behind a confirmation Claw does not answer: it ends those in its session (dropped and said as
  `cancelled` / `session_closed`), is carried out straight away, and what came before it there is dropped the same way when its
  turn comes. A session its machine reports closed drops its queued acting commands, under the connector row's lock.
- A prompt that reached a connector on time and queued behind a running turn no longer runs after the person closed its session
  while the network held the stream back for less than a heartbeat (no stall, no late frame, no reconnect: nothing the connector
  watched). A command stream that gives no frame, not even a ping, for longer than its ping interval plus 3 s now counts as network
  trouble (audited `network_trouble`, `reason: "stream_quiet"`), so a `prompt`, `set_mode`, `resume` or `decision` waiting to act
  then is confirmed with Claw when it is about to (`why: "network"`); the stream's `ready` now says that interval (`ping_ms`).
  The confirmation names the command's session (`session_id`), and Claw answers `session_closed`, not `gone`, for a command it
  deleted when that session closed, so the person sees why it did not run. A command that came on time while pings kept coming
  still runs without a question.
- "连接我的开发环境" with no machine connected answers the one-line pairing command, every time. devenv_list with no machine, in a
  router turn answering a message the user sent signed in, recently, makes the pairing itself and gives it in `connect_a_machine`
  (`commands` the one line, `text` in the user's language with it in a code block, `pairing` its minutes). Any other turn (a report,
  a message with a key, an old one), and where pairing is refused (no `CLAW_PUBLIC_URL`, too many codes), gets the four setup
  commands; `devenv_pair` now refuses the same turns (`not_attended`, `attendance_expired`). Before, the list always carried the four
  setup commands and the router copied them in 5 of 7 fresh sessions instead of calling devenv_pair. Router prompt router-devenv-v9.
- An assistant whose new lookup differs from its earlier answer says what changed since, not that the earlier answer was its mistake
  (`router-read-v12`, and the placeholder that stands for an earlier turn's result): a pull request merged between two asks was
  told as "上次我多算了 1 个，抱歉".
- A long run taken over by another brain near its end (a Brain rolling update in the middle of it) is announced as a long run again:
  its `run.completed` was measured from the claim that resumed it, which clears and restamps `started_at`, so a 70-second run
  resumed three seconds before its end ran "three seconds" and no notification was recorded (a release).
  A run is now measured across every claim from its run-time anchor, less the time it spent queued.
- A run's `run.completed` / `run.failed` is no longer lost when the outbox write fails at the run's end (an API drain closing
  the database pool under it): the completion was stamped processed regardless, so its redelivery acked and the notification was
  never recorded. What it still owes is now stored with the processed stamp, and the event is redelivered until the notification
  is recorded -- once, by its run-derived key -- without running the rest of the completion again.
- A connector no longer stops for good (exit 78, `needs-login.json`, offline until someone runs `login`) because Claw's sign-in
  service was down. While SaFE was failing, Claw answered a mix of no answer, 503
  `authentication_service_unavailable` and 401 `invalid_api_key` for a key that was fine, and the connector took four 401s as a
  deleted key. A 401 or 403 that comes while Claw is failing (no answer, 5xx, 429), or within ten minutes of it, or that is not
  Claw's own answer (no JSON error: a gateway's page), is no longer counted and the connector keeps retrying; the same rule now
  applies at start, so a supervisor restart into an outage is not ended by its first 401. A revocation still stops it at once.
- The API answers 503 `authentication_service_unavailable`, not 401 `invalid_api_key` (or `invalid_cookie`), when SaFE answers
  a key or cookie check with a 5xx or with a 2xx that is not an answer, and no longer remembers the latter as a refusal for 30 s.
- A fresh connector install trusts the CAs the machine trusts: a Claw behind a company CA no longer fails `doctor`, `login`, `pair`
  and `run` until `NODE_USE_SYSTEM_CA=1` is set. On Node.js 22.19+ / 24.5+ the connector adds the system store to Node's own list
  (and `NODE_EXTRA_CA_CERTS`) before its first connection and passes `NODE_USE_SYSTEM_CA=1` to the programs it starts;
  `NODE_USE_SYSTEM_CA=0` turns it off. When the certificate is still not trusted, `doctor` says what the connector already did and
  names the next step (add the CA to the machine's store; on an older Node.js, upgrade or `NODE_OPTIONS=--use-system-ca`).
- `claw-connector <command> --help` (or `-h`) prints that command's help and exits 0, for every command; before, `pair --help` and
  `login --help` failed with "unknown option". An unknown option is a usage error (exit 2) for every command, including `login`
  (it exited 1) and commands that take no arguments (`stop`, `pause`, `resume`, `logout`, which ignored them).
- An assistant asked again about something it had just looked up no longer disowns its own answer ("上一条我是在查询结果返回之前就
  写了答案，请不要采信"). A turn with tool calls was handed back to the model as one message, its final text first and every call side
  by side, so a lookup followed by an answer read as an answer written beside (before) the lookup. History now replays each call, then
  its result, then the turn's text, in the order they ran. The router's answer about what it can do no longer labels any part of
  itself read-only (只读) (`router-read-v11`).
- Asking the assistant how many nodes SaFE has no longer answers 0 for members who are not administrators. SaFE answers their
  `node_list` without a workspace with an empty list (200, `totalCount: 0`) rather than a 403, so the answer read "no nodes" while
  the workspaces they use have several. Brain now reads such an empty answer again per workspace of `user_self`, as it already does
  for the 403 of `workload_list`, and says which workspaces the count covers; `limit: -1` still returns every node.
- The brief's SaFE section works for members who are not administrators. SaFE refuses them a workload list across workspaces
  (403), so every such brief said "SaFE 没有回答：safe_http_403". After a 403 the brief now lists the user's own workspaces and reads
  each one (at most 20); a workspace that refuses is left out, and SaFE is unreadable only when every one refuses.
- A machine paired from the chat (`claw-connector pair`) and then disconnected is told, wherever the connector says what to do next
  (the revocation itself, `run` started again by the service or by hand, the supervisor's log line, `status`, `service status`,
  `doctor`'s fix, a sign-in refused at start), to ask the
  chat for a new pairing command and run it, instead of `claw-connector login`, which it never ran. A machine signed in with `login`
  is still told to log in.
- A sandbox torn down by one brain replica while another was walking the handle records no longer stops every replica
  from starting sandboxes. The walk read the deleted record's DEL marker as an unreadable record, marked the fleet count
  incomplete, and admission refused new sandboxes ("the fleet count it would be checked against is incomplete") until a later
  sweep read clean, failing the user's task; replicas that start together sweep in phase, so after a rollout this happened
  often. A deleted record is now an absent one. And a fleet count that is briefly unreadable is waited out
  (`SANDBOX_ADMISSION_STALE_WAIT_MS`, default one keepalive interval plus 15s) before a new sandbox is refused; a refusal after
  the wait, and a fleet genuinely at its ceiling, say in plain words what happened and that a retry later will work.
- `claw-connector init` (`connector/`, next release) no longer merges the Claude Code session hooks into the user's Claude
  `settings.json` without asking. At a terminal it asks first (`[y/N]`); with nobody to answer (a script, a pipe) it leaves the file
  alone and prints `claw-connector hooks install`. `--hooks` adds them without asking, `--no-hooks` skips them.
- The connector (`connector/`, next release) keeps its heartbeat through a stalled state directory (CephFS, NFS). Writes to
  `connector.json`, `sessions.json`, `children.json`, the outbox, the audit trail, the adapter log and the disconnect record, the
  pause-file check and the heartbeat's look at the Claude config directory no longer block the event loop: they run off it, one at
  a time per file, and a write that must land is waited for a bounded time. An event is posted only once its line is written (a restart still never reuses a number), so while the
  disk does not answer events wait and the machine stays online; the run is started with libuv's pool at 16 threads (in the
  systemd unit, the launchd plist and the supervisor's spawn) so stuck calls cannot starve DNS. A test blocks connector.json's temporary file, the audit trail and the outbox log with FIFOs: heartbeats go on, and the
  turn's events arrive once the disk answers. Against production Claw, a connector whose state files were blocked for 75 s stayed
  online throughout; 0.1.4 under the same block went offline (`no_heartbeat`) and stayed stuck.
- A user with no development environment session can connect from the assistant: `devenv_list` gives each agent on an online machine
  its own `attach_command` (`/agent attach MACHINE/AGENT`, which attaches its open session or starts one in its first folder), the
  attach button accepts it, and with no session anywhere and one such agent `attach_default` is that agent (`new_session: true`).
  Before, "connect me to my dev box" with no session open had nothing to attach and nothing it could press.
- `devenv_send` no longer chooses an agent that only takes over existing conversations (`kind: attach`) for a new session, which its
  connector refused (`resume_ref_required`) with nothing said to the user: it is chosen only to continue its own idle session, and
  when it is all that fits, the refusal says so (`which_agent` listing its conversations, else `no_agent`).
  Router prompt router-devenv-v4.
- Opening a remote session at the limit of open sessions (10) closes the user's sessions nobody is using to make room (none for half
  an hour, no command waiting, no turn under way, no approval waiting; or nothing for a day), an offline machine's first, each with a
  `close` to its connector and a `session.reclaimed` audit; `session_limit_reached` now means every open session is in use. Before,
  sessions were never closed unless the user closed them, so ordinary use hit the limit in about a week. `POST
  /v1/remote-agents/sessions` returns the closed ones as `reclaimed`.
- A machine whose connector runs on Windows can be sent instructions from the assistant: its roots (`C:\Users\a\repo`, a share
  `\\server\share\proj`) were dropped as not absolute, so `devenv_send` answered `no_folder` for every one of them. They are folders
  now, and a folder asked for under one compares as Windows does (either separator, any case, a trailing separator or not) and is sent
  as the root spells it with the root's separator; an idle session open there continues however the folder is typed. POSIX roots compare
  exactly, as before.
- Connector: an agent with `approval = "never"` on a machine where the connector runs as root opens its phone sessions again. Claude
  Code offers `bypassPermissions` to root only with `IS_SANDBOX` set, so every such session was refused with `mode_unavailable`; the
  connector now sets `IS_SANDBOX=1` for that agent's Claude adapter only, and says so when it starts. An agent whose own `env` sets
  `IS_SANDBOX` is left as written, and `status` warns when the mode will still be missing.
- Connector: a Claude agent that asks before every step opens its phone sessions in `default` on a machine whose own Claude
  settings default to `bypassPermissions`; the connector tells the adapter to leave that mode out
  (`allowDangerouslySkipPermissions: false`) instead of closing each session with `mode_not_enforced`. The start-up warning
  about it is gone with the refusal.
- Connector: `claw-connector doctor` (also run at the end of `init`) starts each agent's adapter, opens a session without a prompt
  and compares the modes the adapter offers with what `agents.toml` needs, naming the fix instead of leaving it to a refused phone
  session.
- Connector: a supervised connector stopped by a signal that did not come from `claw-connector stop` (a bare `kill`) exits 75 and is
  started again; before, it exited 0, which the supervisor took for a stop on purpose, and the machine stayed offline.
- A Claw release no longer takes development environments offline. An API replica that is shutting down sends every connector
  command stream it holds `event: reconnect` before it ends them, and keeps those connectors online (`stream_end_reason` `restart`)
  while they open the stream on another replica, so a rolling update is neither an offline transition in
  `claw_remote_connector_transitions` nor a reason to tell anyone; a connector that does not come back is offline once the 90 s
  online window has passed, as before. Live releases had shown each connector offline for 2-7 s.
- A Brain rollout no longer cuts a tool call in flight. A drain used to abort every run at once: Hands killed the foreground command
  with its request, the run resumed on another replica told the call was interrupted, and the model said so in the chat and ran the
  command again (one chat turn, cut twice by one rollout, ran its `sleep 90` three times and showed both explanations). A drain now
  lets a call already in flight finish, for up to `SIGTERM_TOOL_GRACE_MS` (default the foreground ceiling plus 20 s, at most 180 s,
  inside the chart's 300 s grace), and the resumed run continues from its recorded result. A call still running then is cut as
  before, and the model is told not to mention the restart.
- Development environments: an instruction accepted while a closed laptop still looked online no longer leaves its chat and its
  assistant item waiting for hours. Five minutes on it is not delivered any more, as before (a new session too, which until now was
  still started up to a day later), and once its machine has gone away since it was queued with nothing heard from it in that
  session and no turn running before it, Claw ends the prompt's turn with `turn_end {error: "delivery_unconfirmed"}`: the item closes
  as dropped and the user is told once that it may not have run. The machine's own end of it, if it comes later, still closes the
  item with its answer. A prompt waiting behind a running turn is never ended this way.
- A `devenv_send` card pressed after its machine registered again (a reinstall, a lost state directory, a rebuilt pod) sends the new
  session to the machine's new registration, when exactly one of that name is online with that agent, instead of failing with
  `no_machine`. A card that continues a session of the old registration fails with `machine_reconnected` and sends nothing; when
  the old row is replaced on registering again, such a card is closed at once as `machine_reconnected`, while a card for a new session
  keeps waiting (it was closed with the row before). An old row still in its reconnect grace is passed over for a newer one online.
- A connector whose command stream has just ended without a graceful hand-over (a replica that crashed, an ingress or gateway
  restart, a token refresh) is online for 45 s more while its heartbeat is fresh: a session asked for in that gap is queued and
  delivered on the next stream, not refused with `connector_offline`, and the break is not recorded as an offline transition.
- A connector revoked (`claw-connector logout`, `/agent off`, `DELETE .../connectors/:cid`) or replaced by registering again under its
  name now ends its open sessions with a `session_closed {reason: "connector_revoked" | "machine_reconnected", by: "claw"}` of Claw's
  own. Their queued commands were dropped with the row and their sessions closed with no event, so an assistant item whose prompt
  was still queued stayed in progress for good and an attached chat waited for an end that could not come.
- A connector registration refused with `connector_limit_reached` no longer replaces anything. An owner already past the limit who
  registered again under a name whose old row was offline had that row revoked and its sessions closed, with no `session_closed`
  said to their items or chats, and a paired machine's grant left pointing at the revoked row; the refusal now rolls all of it back.
- Asked the same question again ("autopilot现在有几台节点" twice), the router no longer disowns its earlier answer ("上一条回答没有查证，请
  忽略"). An earlier turn's lookup results are replaced in the next turn's history (a turn that has read must
  not carry that text into one that can act), and the placeholder said only that the result was not kept: next to its own say with
  numbers and no data under it, the model took that answer for unchecked. The placeholder now says the lookup ran and answered in its
  turn, that the answer said after it came from it and is never to be called unchecked, and that a new answer is compared with it.
- A router turn that answered the user and ended without its answer said is counted, by what its end did about it:
  `claw_assistant_router_unsaid_total{outcome}` (`delivered`, `replaced_early_line`, `lost_notice`, `withheld`, `refused`,
  `after_say`). `replaced_early_line` is a case (only "查一下 Autopilot 的状态。" reached the user), which was fixed but
  not counted, so a return of it could only be found by reading transcripts.
- A translation the user asks for is said at once, alone: `say` no longer refuses the English text a Chinese message asked for
  (把这句翻成英文，只给译文), which cost a rewrite of about 1.4 s and put a Chinese label before it. A message in
  the language the user named (翻成/译成/写成/用 X 写/X 版, translate … into X, in X) is let through; any other message in another language
  still is refused (`router-v17`).
- A request to review and merge pull requests that are already merged is answered with when each merged and its merge commit, and starts
  nothing: `review_start` reads each named pull request on GitHub first, as the person (their `GH_TOKEN`, else their binding, audited
  as a GitHub read), and refuses `already_merged` before it asks who the reviewer is or hands anything to the channel (the router
  asked who eval-reviewer was). The router calls it before asking anything (`router-v21`). `pr_get` also returns `merged_at`,
  `merged_by`, `merge_commit` and `closed_at`.
- "How many pull requests do I have open" is answered with the total and the pull requests themselves: `issue_search` returns
  `refs_by_repo` (every match as `#number`, grouped by repository in `by_repo`'s order), and the router lists them from it (18 and the
  per-repository counts, no numbers; `router-read-v9`).
- A pull request number that does not exist is said not to exist: when a read of one (`pr_get`, `pr_reviews`, `pr_files`,
  `review_threads_list`) gets 404 while the repository itself is readable, it answers `no_such_pull_request` with the repository's newest
  pull request numbers, or that the number is an issue ("可能不存在，也可能没有权限", with a number made up). A repository the token
  cannot see keeps GitHub's plain 404.
- An assistant router turn that looks something up answers through `say` again, with its sources. Beside `web_search` and
  `web_fetch`, which have plain names, the model now and then called `say` by its short name instead of `mcp__assistant__say`; the
  call was outside the run's tool allowlist and refused, so the answer went out as the turn's plain text, without sources, saying its
  message tool was not available (3 of 3 lookup turns). Brain's agent loop now reads a call by an
  offered MCP tool's short name as that tool (`tools/offered-name.ts`: only when exactly one offered `mcp__<server>__<name>` matches
  and the name itself is not offered), renamed before the allowlist, hooks, approval, the router and the replayed history see it.
- Router prompts `router-cite-v4` (a page fetched at an address the router knew is never a source, so an official page it wants
  to cite is found with `web_search` in the first step, beside the fetch) and `router-read-v10`: a current fact (the latest version, what a version supports) is
  read now from the source that states it, the latest version from the project's release record (stable.txt, the GitHub latest
  release) rather than a releases page that lags it, and support from that version's own compatibility matrix.
- A person who asks something the router answers from a lookup hears from it at once: when the turn's first web search or MCP read starts
  and nothing has been said, the system says one short line in their language ("收到，我查一下。"), and the answer takes that line's place
  (`CLAW_ASSISTANT_LOOKUP_ACK`, default on; a nightly run: first reply p90 8.4 s against a 5 s target). A router turn that spends every
  step on lookups now answers in text at its cap (Brain `report_at_turn_cap`), and one that still ends with no word is told so once (peer
  run: eleven web lookups, no reply). The message saying an item waits for a write its worker holds carries the write as a card
  (`held_write`) for a reader of the session. The router is told outright that what a worker reported is `work_recall`, that "记住…" is a
  memory entry and never a setting, and that a daily brief or a pause is a channel action, never a scheduled task (`router-v18`,
  `router-memory-v2`).
- How far an item got is answered from what its job wrote at the question, not from the worker's last look at it: a worker checks a
  long job only every minute or two, so its last tool output was up to two steps behind the log ("step 3/16"
  while the log said step 5). While the item's run is going, `work_recall(item, "live")` also returns `files_now`: the tails of the
  newest files of the worker's workspace, read from its running sandbox (never one started for it; hidden files and dependency trees
  skipped; masked and cut), each with the time it was written, and the router answers from them with the line's time and how long ago
  it was (`router-v16`).
- A difference or percentage between two results is computed from the unrounded values: the router no longer subtracts the rounded
  figures of two reports itself (678.7 where the data gives 678.6) but asks the item that has the data, and
  a worker rounds only the figure it reports (`worker-v6`).
- An item's result is no longer said twice. The silent sweep took a say shown in the assistant session as having told nobody when the
  user had no channel subscription, and said the result again about five minutes later, into whichever session was the user's by then
  (a run: two items into the session that replaced the deleted one, a third into its own). A say whose event was
  published to a session that is still there (`claw_assistant_says.session_id`, recorded after the publish) now tells a user with no
  channel that takes it. What the system says about an item on its own goes to the session the item was started from
  (`claw_work_items.router_session_id`); when the user deleted that session, once to the one they have now (made, as their next visit
  would, when none was made yet), marked as from an earlier conversation.
- A result whose router could not be woken is said at once, not about five minutes later by the silent sweep. A session made again after
  the user deleted one holds no credentials until their first message in it, so the wake was refused (`assistant.wake_not_queued
  error=no_credentials`) and only the sweep said the result. The system now says it with the report,
  in its own words and under the sweep's id, so it is still said once. When the user has spoken in the new session, the router is told
  the item came from an earlier conversation, and its message about the item starts with （之前的对话里开始的事项）, as the system's own
  does (said with no marker).
- A follow-up that starts a new item ("去掉 cancelled 再算一次") no longer leaves its worker without the file the user sent earlier: a new item
  gets a copy of the files the user sent in the last 24 hours of the conversation (`files_from_earlier_messages`), the router is told
  they will go with it, and it forwards a follow-up to the item that did the work while that item is open (`router-v15`).
- A write a worker holds for its person is no longer put to them before what was found: the worker reports what it found first
  (`worker-v5`), that report is said to the person ahead of the request, and the request says what the write would do in plain words
  (the comment it would post, whole) in the person's language, never as the tool's name alone. A comment the router drafts itself is
  put on its card after the answers the user asked for (`router-write-v2`).
- How far an item got is read now, not estimated: `work_recall(item, "live")` shows the worker's last steps with their times (a log's
  latest lines included), and a `say` that names an item still in progress, in a turn answering the user, is refused until that turn
  looked at the item.
- A NATS timeout that reaches a brain run wrapped in another error (the sandbox layer's `hands KV is unavailable` and DAG-binding
  write failures keep the `NatsError` as `cause`) is retried like a bare one instead of ending the run for good, and is reported as
  `infra_transient` rather than `upstream_timeout` when its retries run out. A retryable failure now waits 5 s, 10 s, 20 s, 40 s,
  then 60 s per attempt (was a flat 5 s), so a stall spends the delivery budget over the time it lasts.
- A development environment item no longer stays in progress after its last instruction ended when two stops came in quick
  succession and a turn finished on its own as the first was on its way. The connector (`connector/`, next release) names the
  prompt each `turn_end` ends (`data.cmd_seq` and `data.cmd_id`; `null` for the end of a cancel that found nothing running) and
  refuses by name each prompt a cancel drops from its queue (`command_rejected`, reason `cancelled`). Claw keeps the command
  numbers of an item's open prompts (`open_cmd_seqs`; a number, which the credential masking of events never changes, unlike a
  client's `Idempotency-Key` in a `cmd_id`) and ends exactly the prompt named; a turn's end that names a prompt the item does not
  have open ends nothing. The end a cancel brings ends every prompt still open that was sent before it, so a prompt whose turn's end
  never came (the connector restarted mid-turn) ends with the next stop. A connector that does not send `cmd_seq` is counted as before.
- A router turn that said only a line that it was on it ("查一下 Autopilot 的状态。") before its lookup answered, and then wrote its
  answer as plain text, no longer leaves the person with that line alone: the completion skipped the text because the turn had
  spoken. When the turn's stored `toolUsed` events show that every say that went out came before its last lookup ended (answered or
  failed), the text is delivered as its answer, once, and takes the line's place (`replaces`, #360)
  (`assistant.unsaid_answer_after_early_say`). The plugin's `teams-reply-style` rule reaches the router under a heading that keeps
  it to how a say's text looks: its line asking for a line between tool calls is the Teams sessions', not the router's.
- A worker that left what the user asked for in its last words (after a one-line report, or with no report) no longer loses it: final
  words of 1200 characters or more that no report of the run held are delivered as `item-<n>-reply.md`.
- A `say` whose `[n]` lost its source (the page was fetched at an address no lookup returned) is refused with what to do, instead of
  reaching the user as a number that links nowhere; a turn that ended in plain text is said without its bare `[n]`.
- The router answers a list item by item from the result (`owner/repo#number`), gives numbers exactly as returned (no estimates), and
  never tells the user an earlier answer was unchecked (`router-read-v8`).
- A review item's pull request is followed after its turn (`gh_pr_follow`, the review items' sweep, at most every 90 s per item):
  merged or closed on GitHub ends the item and closes what its session still held for the reviewer's answer. For a review asked of
  someone else that may merge, the requester's own GitHub account merges their pull request once the reviewer's approval of the head
  is on GitHub, CI is green, no thread is open and the merge state is CLEAN, instead of waiting for the reviewer to confirm a held
  merge; the held merge closes as merged by the requester. One acting user may now be asked about 30 writes at once (was 10).
- `claw-connector logout` (`connector/`, next release) revokes this machine's connector at Claw before it deletes the sign-in. It
  said "signed out" and left the connector row alive: still the user's connector, and instructions sent to it waited for the next
  sign-in on that machine. With a key it calls `DELETE /v1/remote-agents/connectors/:cid`; with a device sign-in, whose access token
  the user side refuses, the new connector-side `POST /v1/remote-agents/connectors/:cid/revoke` (the same revocation, for any of the
  caller's connectors). When the row cannot be revoked (Claw unreachable, the sign-in already refused, a Claw without the new route),
  the sign-in is still deleted, `logout` says the connector is not revoked, prints the `curl` that revokes it, keeps its id, and
  exits 1.
- Remote connector presence over time: every change of a connector's presence is recorded, the connector list gives
  `last_seen_at`, `offline_since` and `offline_reason` (`auth_expired`, `no_heartbeat`), and a connector offline for 5 minutes
  is reported once to its owner through their assistant with when it was last seen and the command that brings it back, then
  once more when it is back. The seconds-long breaks a Claw release causes are never reported.
- The assistant router's `say` takes an optional `suggested` (`CLAW_ASSISTANT_SUGGESTED_REPLIES`, default on): up to three short
  replies the user is likely to send next. They are checked (one plain line of at most 30 code points each, no address, markup, slash
  command or internal text, none twice; one that does not fit is left out and never refuses the message) and carried by
  `assistant.say` and the session's `AssistantSay` as `suggested_replies`, for a channel to show as buttons that send them.
- Citations of the agent board: `CLAW_ASSISTANT_CITE_LINK_SERVERS` (`agent-board=https://host/board/`, default none) names plugin
  read servers whose JSON results carry their own pages as `html_url`; a router turn that reads one sends them as
  `ExecuteRequest.cite.link_servers`, and Brain keeps the `html_url` of each top-level result object under that prefix as a source of
  the new kind `board`. A `say` that cited a board issue it had read lost the source before (no lookup of the turn had returned it).
- The router's read section says what it can do, from the tool catalog (`router-read-v7`): reads at once; every write of its
  servers, GitHub's and anything needing code or a run through a work item whose worker asks the user before each write; never
  "read-only", and never a system failure (a sandbox that would not start, a 403) as a limit.
- The assistant's week: `GET /v1/assistant/brief?range=week` and the router's `brief(range: "week")` put together the last seven
  days (items that ended and how, pull requests merged or closed with their links, SaFE workloads that succeeded and failed), for a
  weekly report written from what Claw holds. The router can schedule a brief through the same confirmation card as any trigger
  (`trigger_create` with `action: "brief"`, no prompt), and a brief trigger whose schedule fires at most weekly says the week.
- `CLAW_ASSISTANT_JOB_HTTP_SOURCES`: kinds of job the deployment adds to `job_watch`, each read over HTTP with the user's own
  platform key (the URL names the job with `{id}`; dotted paths pick its state, a line about it and, optionally, its owner; listed
  end states end the watch). Only https, or plain http to an in-cluster `.svc` host, is taken.
- Three GitHub writes, each held for the user's decision like every write of the `github` server: `checks_rerun_failed` (run
  again the failed jobs of a GitHub Actions workflow run; `checks_list` now gives a job's `run_id`), `pr_request_reviewers` (people
  and teams) and `labels_set` (the whole list of an issue's or pull request's labels). None is a router read.
- An assistant's router turn diagnoses a failure itself: of the assistant plugin's servers it is offered SaFE's `workload_logs`,
  `workload_events`, `workload_pod_logs`, `workload_pod_containers`, `node_pod_logs`, `node_reboot_logs`, `cluster_logs` and
  `flavor_avail`, and the agent board's `notification_read` and `milestone_read`; the user's scheduled tasks (`trigger_list` of
  the turn's own `schedules` server, kept only when this API minted its bearer for this turn's session, message and run); and the plugin's
  `teams-reply-style` rule. Its log reads go to Brain as the new `ExecuteRequest.log_reads` (each read's line-counting
  argument, empty for `workload_pod_containers`, which counts nothing but whose termination messages can hold a log's end):
  Brain asks for at most 40 lines or entries, masks credential-shaped text in the answer before the model, an event or a log
  line sees it (new `redactLogSecrets` of @claw/utils: `redactSecrets`; values after a credential's name, where an unquoted
  value runs to its line's end, or to the closing quote of the string its name is in, and no separator or bracket ends it; Kubernetes environment variables named like a credential; armored private keys, OpenPGP ones
  included, and a key whose BEGIN line the tail cut off, from its first base64 line), and keeps the last 6000 characters of a
  plain-text answer.
- Work on the user's development environments is on their work item list (`kind = 'remote'`, one item per remote session, written
  by Claw from the session's prompts and its connector's events), so "did the one I just ran finish?" is answered from the list,
  for a prompt typed into an attached chat (told to nobody) as for one the assistant sent (told once when it ends or waits for an
  approval). New router tool `devenv_send` puts an instruction for an agent on one of the user's own machines to them as a card
  (held write kind `devenv_send`, showing the text, the machine, the session and the folder): nothing is sent from the turn, even
  one answering their own signed-in message; it is sent only when they press the card or reply `批准 #ref`, which then picks the
  machine, continues an idle session or opens one, and files the item. `why_card` says `confirm_first`, or why the turn could not
  act anyway; with cards off it is refused (`cards_off`). The agent's answer and its tools' titles stay off the router's item list
  (`work_recall` reads them and marks the turn). `work_send` refuses these items, `work_stop` and the item's stop button cancel the
  agent's turn, and the silent sweep skips them. Router prompt router-devenv-v3.
- An assistant router turn answers about the user's development environments itself: `devenv_list` (where
  `CLAW_REMOTE_AGENTS_ENABLED` is on) lists their own machines (online, last seen, version, agents) and every agent session on them
  (open through Claw, or the agent's own conversation a connector offers to take over) with its state, folder, last activity, a
  label and the command that attaches the chat to it; `detail: "activity"` adds what each one is doing in the agent's words.
  Either read marks the turn as having read untrusted text; such a turn may still put the attach command of one of the user's own
  sessions to them as a button, and nothing else. The router prompt treats 开发环境 / dev box / my machine as the connector, never as
  a SaFE workspace, and "connect me to it" as `channel_action` with that attach command. Only the caller's rows are read.
- Citations for the assistant router's answers, behind `CLAW_ASSISTANT_CITATIONS` (default off). The router writes [1], [2] in its
  `say` and names each number's address in `say`'s new `sources` argument; the new `ExecuteRequest.cite` makes Brain keep the sources
  the turn's own lookups returned (`web_search` hits and what the API's GitHub server lists in its results' `_meta["claw/sources"]`:
  pull requests, issues, repositories, files, and checks on GitHub's own pages; a page `web_fetch` read whole only confirms one of
  those or an address the user wrote in the message, `cite.user_urls`, and never adds a source) and send `say` only the entries that
  match, in the MCP request's `_meta`, where the model cannot write; an address no lookup returned is dropped and counted. The API
  checks them again (numbers cited in the text, none in a text that can make a link of its own as CommonMark with GitHub's
  autolinks reads it, escapes resolved; http(s) addresses without credentials or anything redaction would mask; titles cut to one
  plain line of 80 code points with markup, addresses and hidden characters removed) and the `assistant.say` payload and
  `AssistantSay` event carry them as `sources: [{ n, url, title, kind }]`. The text is never changed, so a streamed say stays a
  prefix of the message, and a `sources` argument of the wrong type is read as none rather than refusing the say. New counter
  `claw_assistant_say_sources_total{outcome}` (`cited`, `dropped_not_in_turn`, `dropped_invalid`, `dropped_over_cap`,
  `unreferenced`, `suppressed_link_text`).
- The assistant takes the files a person sends and hands back the files and long answers its work produces. A channel uploads the
  files to the assistant's session and names them beside the message (`channel_context.files`: `path` below `.uploads/`, `name`,
  `media_type`, `size`; at most 10, only paths inside the session's own uploads). The router turn that answers the message is told what
  came and is shown the images itself: the new `prompt_images` field of the execute request names them, and Brain reads them from the
  session's uploads and sends them with the prompt as image blocks (whole PNG, JPEG, GIF or WebP up to 3.5 MB, at most 4 and 6 MiB of base64 together; the checks
  are now one module, `@claw/protocol` `images.ts`, shared with Hands' `read`; the OpenAI wire sends them as image parts). Every item
  the turn starts or instructs (`work_create`, `work_send`) gets a server-side copy of every file in its worker's session before its
  message is queued (the copies side by side, under one 10 s deadline), and the worker is told where; a copy the store refused or
  that was not done by the deadline is answered as `files_not_attached`. A worker's
  `deliver_file` reaches the user: after a report that says something (any kind but progress), at a worker run's end and from the
  assistant sweep, each delivered file still downloadable is announced once, oldest first, as an `assistant.say` in the system's words
  carrying `files` (`item_id`, `session_id`, `id`, `name`, `size`, `content_type`, a small image inline) for a channel to draw as a
  download; a report records how far its files were announced in the new table `claw_work_item_delivery_checks`, so a store that did
  not answer is retried by the sweep, and a file's message that neither a channel's outbox nor the session holds is published
  again. A delivered file's name is said inside a code span and redacted as the message's text is. Long answers are said whole: `say`
  takes up to 9000 characters (the router is still asked for about 600 unless the user needs more), an `answer` report up to 8800
  (other kinds stay at 600), and an answer longer than 600 is sent to the user whole by the system at once (stored for sending in the
  report's own transaction, and only then is the router told it was sent); a plain-text router ending is cut only past 9000. The super-agent evaluation sends a turn's `files` as a channel does and grades
  `delivers` and `style.min_chars`.
- Quicker assistant router turns. A router turn can ask for low reasoning effort (`CLAW_ASSISTANT_ROUTER_EFFORT`: low | medium |
  high | `default`, the default, for the model's own; set `low` where the router runs on a reasoning model such as Claude; a session
  that chose an effort keeps it), and its `say` is published while the model writes it (`CLAW_ASSISTANT_STREAM_SAY`, default on): the
  new `ExecuteRequest.stream_tool_text` names tools whose `text` argument Brain streams (Anthropic `eager_input_streaming`, Claude
  models only) and publishes as `toolTextDelta` events (`tool`, `actionId`, the text so far, at most every 400 ms per call, top-level
  loop only). The call itself still runs when the step is whole; the deltas are a preview for
  whoever follows the session live and are not stored. The router's read-only lookups (`read_taint.sources`) now run side by side
  within a step, as Brain's sandbox reads do.
- An assistant's work item whose worker holds a write for its person's decision, or asks them with `ask_user_question`, now reaches
  that person and waits for them (`assistant/holds.ts`). The item moves to needs_you with what it waits for as its question (and a
  new attention), and the request goes out as an `approval.requested` with `source: "assistant_item"`, the item, and for a question
  the questions, to each subscription that lists the type and the new `assistant_item` source (not in the default set; the
  subscription routes accept it). With no such subscription the item's needs-you message goes at once, not after the silent sweep's
  wait, and a request a channel took counts as that message, so the sweep does not repeat it. The decision, the answer, or the end
  of the wait (`decisionResult`, the question's result) puts the item back in progress, as does the end of the run that waited (an
  aborted wait sends no decision; the assistant sweep releases one whose run ended unseen). A worker's sub-agents can wait at once:
  the item records each request (`params.holds`) and goes back to work only when the last is over, and a request whose end arrived
  first holds nothing. The router's turn is shown what waits
  ("Waiting for you in work items"), which only the person answers. Worker turns carry the new `ExecuteRequest.decision_wait_ms`
  (`CLAW_ASSISTANT_DECISION_WAIT_SEC`, default 3600, 0 keeps Brain's settings), which Brain uses for that run's approval and
  question waits and announces as their `timeout_ms`. Before, nobody was told and the item said "in progress" until Brain refused the
  call after `HITL_DECISION_TIMEOUT_MS`. The super-agent evaluation runner answers such a request through the same routes (`hold`).
- The assistant acts later on its own. With `CLAW_TRIGGER_TOOLS_ENABLED` (and triggers and the assistant on) the router has
  `trigger_list`, and `trigger_create` / `trigger_cancel`, which create and cancel nothing themselves: the write is stored as a
  confirmation (new table `claw_assistant_confirmations`, 24 hours) and put to the user as a card (`assistant.say` with
  `confirm_write`: its id, short ref, kind and button label; the session's `AssistantSay` event now carries `confirm_write` and
  `confirm_action` too). The user's press is `POST /v1/assistant/confirmations/:id/decision` (`allow` | `deny`), taken as a held
  merge's answer is: from their own sign-in, or from a service listed in `CLAW_GITHUB_REVIEW_DECISION_CLIENT_IDS` answering for them,
  never from a key; or their whole signed-in message `批准 #<ref>` / `拒绝 #<ref>` through `confirmation_answer`. The write happens in
  the transaction that closes the card, so one card does it once; the answer says when the trigger first runs. `GET
  /v1/assistant/confirmations` lists open cards. A router turn proposes only while answering a message of the user's, before it has
  read anything untrusted.
- The user's brief: `GET /v1/assistant/brief?lang=&timezone=` puts it together without a model from their items, the pull requests
  their items watch and what happened on them, the runs and approvals Claw notified them about and the writes waiting for them, the
  jobs the assistant watches, and their SaFE workloads read with their own key (failed in the last day, pending over 30 minutes,
  running). Every section is there; one that could not be read says "could not check". The router reads it with `brief` (with the
  schedule tools; the turn no longer acts for the user afterwards). A trigger may now have `action: "brief"`
  (new column `claw_triggers.action`, default `run`): it fires without a run, saying the brief through the owner's assistant once per
  planned time (recorded as `delivered`; refused at creation without the assistant).
- An item whose title or brief names pull requests in full (a link or `owner/repo#123`, at most three) watches them from the start, as
  `work_subscribe` would (read-only), when the loop can read the user's GitHub token; `work_create` answers `watching` or
  `not_watched` with the reason (`no_github_token` without one).
- Job watches, behind `CLAW_ASSISTANT_JOB_EVENTS` (default off; `CLAW_ASSISTANT_JOB_POLL_SEC` 30, `CLAW_ASSISTANT_JOB_MAX_WATCHES`
  20): the router's `job_watch` (a SaFE workload of the user's own, read with their key, or a run of theirs), `job_watch_list` and
  `job_unwatch`.
  A loop modelled on the GitHub events loop claims due watches, writes each change of state once (new tables
  `claw_assistant_job_watches`, `claw_assistant_job_events`) and tells the user in their language; an ended job ends its watch, a gone
  one says so, and one unreadable for ten minutes says so once.
- Model choice for the assistant's items, behind `CLAW_ASSISTANT_MODEL_CHOICE` (`on` | off, default off; needs `CLAW_ASSISTANT_ENABLED`
  and a non-empty `CLAW_ASSISTANT_MODELS`, the allow-list as `name=label,...`). One function decides an item's model: the model the
  message asked for, else the payer's own review default (reviews), else their own default, else the deployment's default for the kind
  (`CLAW_ASSISTANT_WORKER_MODEL`, or the new `CLAW_ASSISTANT_REVIEW_MODEL`), else Brain's `DEFAULT_MODEL`. A review asked of someone
  else uses that person's settings; the model the requester named is set aside and reported in `ignored`. A name off the allow-list is
  refused with the list; a model other than the deployment's default for the kind is asked of the gateway with the payer's own key
  (cached five minutes), and one it cannot use falls back to `CLAW_FALLBACK_MODEL` (or the kind's default), recorded as
  `params.model_asked` and answered as `fell_back_from`; when the gateway cannot be asked, a named model is refused and a default runs.
  `work_create` and `work_send` take `model`; `review_start` / `review_restart` no longer need the model's name in the message; the new
  `model_default_set` sets the user's defaults (attended turns only), as do `GET`/`PUT /v1/assistant/settings` (new table
  `claw_user_model_prefs`); the router is shown the allow-list with labels and the user's defaults. A worker turn's model is the
  deployment's worker model only when its session names none. A worker, review or router turn the gateway refuses for want of a key
  binding (403 "No APIM Key binding found", 401 "missing subscription key") is run again once on `CLAW_FALLBACK_MODEL`, and the user is
  told (with `CLAW_ASSISTANT_KEY_BINDING_URL` when set); new table `claw_assistant_model_fallbacks`. Off, nothing changes: no new tool
  arguments, tables, routes or prompt lines.
- The assistant's `review_start` naming another person is handed to the channel that carried the message when that channel declares
  it can start such a review with the reviewer's own credentials (`channel_context.handoffs: ["review_for_other"]`): an
  `assistant.action` named `review_for_other` with a typed `review` (reviewer, pull requests, merge, the person's message), queued
  once after the same grounding, and the router is answered `handed_off`. A channel that does not declare it, or a user with no
  subscription to `assistant.action`, gets the `acting_as_credentials_required` refusal as before. The handoff is recorded
  (`claw_assistant_review_handoffs`) and its id handed over (`review.handoff_id`); `POST /v1/assistant/reviews` takes it back as
  `handoff_id` and reads the record, not the body: such a review only reviews when the router read no merge, and starts once per
  handoff; when it may merge, it merges as the reviewer's own review mode says. The reviewer must be named in the person's message, not
  only listed by the channel (`reviewer_not_named`).
- Archived sessions can be deleted on a schedule: `SESSION_RETENTION_DAYS` (default 0, off) makes the API's daily
  maintenance delete a session that many days after it was archived, through the same commit as a user's delete (queued
  messages dropped, turns, events and summaries stamped deleted) with its S3 workspace and checkpoint prefixes removed by
  the existing cleanup sweeper. Never taken: sessions made through the Anthropic-compatible API, sessions with a run in
  flight (their own or a team member's), open tasks or queued messages, and the worker session of any work item; each
  is checked again under the session's row lock before it is deleted. `SESSION_PURGE_DAYS` (default 0, off) removes for
  good the stamped rows of sessions deleted more than that many days ago. `SESSION_RETENTION_BATCH` (default 500) bounds
  each pass; `SESSION_RETENTION_DRY_RUN=true` only logs the counts (`session_retention.dry_run`). Archiving now records
  `claw_sessions.archived_at` (a new nullable column; a session archived before it existed counts from `updated_at`).
- A review asked of someone else (`POST /v1/assistant/reviews` with `acting_as` naming another person) is that person's: their item, their session sealed with their own keys (brought as `x-acting-as-token` and `x-acting-as-api-key`), their quota; their delegation switch is asked at creation and before every queued turn; the session runs with a fixed review profile and, on SaFE, a sandbox in `SANDBOX_CPU_NAMESPACE` created with `useWorkspaceStorage: false`; the requester sees four facts only. `POST /v1/sessions` refuses `requested_by`, `sandbox_profile`, `requester_note` and `acting_as` naming anyone but the caller (a deployment with `CLAW_ASSISTANT_REVIEW_ITEMS` off has no way to ask a review of someone else). New settings `CLAW_REVIEW_FOR_OTHERS_*`. The assistant's `review_start` refuses a review by someone else (`acting_as_credentials_required`; the user is sent to the review agent named by `CLAW_GITHUB_REVIEW_AGENT_NAME`); the requester's assistant lists the reviews they asked of others read-only (four facts), and `work_recall` / `work_stop` act on them with only those facts in the answer. A review the assistant's router starts or restarts merges nothing by itself, whatever its `merge` says: its session (`config.merge_needs_confirmation`, kept by every restart) holds its merge, and an approval GitHub's auto-merge or merge queue would turn into one, for the acting user's confirmation whatever the risk and review mode, made only from the card's button or `批准 #<ref>` / `approve #<ref>`; while auto-merge is on or the pull request is in the merge queue, such a session (and a review-only one) resolves no thread (`gh_thread_resolve` answers `auto_merge_on`). (Later changed: such a review for a person whose review mode is `fully_auto` merges once it approves, since that person has already said nobody needs to confirm their merges; see the assistant reviews entry under Unreleased.)
- The user's long-term memory in the assistant, behind `CLAW_ASSISTANT_MEMORY_TOOLS` (`on` | `off`, default off; needs
  `CLAW_ASSISTANT_ENABLED` and `CLAW_MEMORY_ENABLED`, and the user's own opt-in). A router turn is shown the one-line
  index and offered `memory_recall`, `memory_save`, `memory_update`, `memory_forget` and `memory_undo`; each write acts only
  for a turn that answers the person's own signed-in, recent message (the review tools' attended check: a worker's report,
  a message sent with a key, a stale one or a turn that has read a worker's words is refused; reading works), on an entry whose number is in that message or
  in what the assistant said to them just before, quoting that message, and never in a conversation marked
  `memory: "off"`. A task item's worker is shown a read-only index and may only recall; a review item's session is shown
  only the entries bound to its item, and so is a task item's worker while any of its pull request subscriptions allows
  answers without asking (`reply_allowed`): no index in its prompt, and `memory_recall`, asked again on every call,
  reaches only entries bound to its item. A worker's session keeps what it read from run to run, so once
  an item's worker has been shown the index or recalled an entry beyond its item, `pr_reply` refuses that item for good
  (`memory_reached`; it answers by asking, through the github tools) (`claw_work_items.memory_reached_at`, a new column
  required at start-up). An entry can be bound to one work item (`claw_memory_entries.work_item_id`, a new
  column required at start-up); bound entries are left out of the chat's catalogue, and a save is checked for a duplicate
  or a near one only against entries of the same binding. Workers started from a session marked `memory: "off"` are
  marked so too, and an assistant's watcher of a group or a repository is never served the chat's memory. The chat's
  own memory tools and
  their fixed forget and undo phrases are unchanged.
- A work item can watch a GitHub pull request, behind `CLAW_ASSISTANT_GITHUB_EVENTS` (default off; needs
  `CLAW_ASSISTANT_ENABLED`). New comments, reviews, review comments, a failed CI on the head commit and the pull request
  closing reach the item's worker as one queued message, without anybody mentioning it and without going through the
  router. A small loop reads each watched pull request every `CLAW_ASSISTANT_GITHUB_POLL_SEC` (default 30, at least 10)
  with the owner's own `GH_TOKEN`; each event is stored once under GitHub's id and delivered in the transaction that
  queues the message, at most 6 deliveries per item in 10 minutes (the rest wait, they are not dropped). A pull request
  that cannot be read for 10 minutes puts the item in front of the user; neither that nor any other report of the watch's own
  replaces a result waiting for the user (it is told once the result is sent back), and the pull request closing does not take
  such a result back. New routes `POST/GET
  /v1/work-items/:id/subscriptions` and `DELETE /v1/work-items/:id/subscriptions/:sub_id`; the router gets
  `work_subscribe`, the worker `pr_reply`, which answers one event on the pull request as the owner, once per event,
  and only where the owner allowed it themselves (`reply: true`, which needs an identity-provider sign-in; a key or
  ending the subscription takes it away); an answer carrying the owner's token, one of their stored values or
  anything shaped like a credential is refused. Only comments and reviews by people who can write to the repository
  (their permission on it, asked of GitHub: admin, maintain or write) or by the owner's own account reach the worker;
  others are recorded and dropped. When the owner's token cannot see who may write (no push access, as on an upstream a
  fork's pull request goes to), others' comments are held back as `author_unverifiable` and the owner is asked once
  whether to keep watching; a permission GitHub would not give (a rate limit) is asked again, never judged. Bots reach
  the worker only when listed in `CLAW_ASSISTANT_GITHUB_TRUSTED_BOTS` (default empty). Comments the `github` tools write
  end with an invisible `<!-- claw:github-tool -->` mark, so an answer the owner approved there does not come back to the
  worker as news. One poll asks GitHub five things; one user's watched pull requests share 1200 requests an hour (each is
  read less often the more there are), and nothing of theirs is read while GitHub reports less than a fifth of their
  token's hour left. Every stored value is looked for in an answer, a value shorter than 8 characters as a whole word,
  and the refusal names the variable. Events still waiting when the user stops watching are dropped. A failed CI is passed on as counts, run ids and conclusions, never the runs' names. Reviews on someone's behalf are never subscribed. New tables `claw_work_item_subscriptions`,
  `claw_work_item_github_events` and `claw_work_item_pr_replies` (required at start-up when the assistant is on);
  `CLAW_ASSISTANT_GITHUB_MAX_SUBSCRIPTIONS` (default 20) caps what one user watches.
- A review item reviewed again continues the last review (with `CLAW_ASSISTANT_REVIEW_ITEMS`): what a review posted is
  recorded with its threads (`claw_github_audit.posted`, a new column; `params.record` on the item), a restart or a new
  request after the requester's closed item gives the fresh session the open findings to check first, and `gh_pr_get`
  reads only the change since the last head unless it was rewritten, merged the base branch in, is large or touches
  security or CI paths. Such a
  session is offered `gh_thread_resolve` for the recorded threads of the acting user's own findings. See
  `claw/docs/github-review.md`, "A review again".
- `run.completed` and `run.failed` notifications carry `message_id`, the message whose turn the run was (a trigger's
  run names the message the trigger sent; `null` for a task that has none). A client that sent that message and
  already showed its answer can now tell the run's end is that turn's by the id: a run is closed after its last
  answer, often more than a minute after, so matching by time sent a second "Run completed" card to the chat that had
  just shown the answer.
- The assistant can watch a group chat or a repository and record what it would do there without doing it, behind
  `CLAW_ASSISTANT_OBSERVE` (default off; needs `CLAW_ASSISTANT_ENABLED`): `POST /v1/assistant/observations` hands one
  message of a place (`group:<channel>:<id>` or `repo:<owner>/<repo>`) to a watcher session of the caller's own, whose
  every assistant tool only writes a record (`claw_assistant_observations`); `GET /v1/assistant/observations?scope=`
  reads it back message by message; `GET`/`PUT /v1/assistant/scopes` list and switch a place between `observe` (the
  default) and `auto`, which only a person's sign-in (or a service in `CLAW_GITHUB_REVIEW_DECISION_CLIENT_IDS`) can
  set. Acting in `auto` is not built yet: a place in `auto` is still only recorded. New tables `claw_assistant_scopes`
  and `claw_assistant_observations`, required at start-up when the assistant is on.
- A watchdog for work items, behind `CLAW_ASSISTANT_WATCHDOG_SEC` (default 0, off): an item in progress with a run or a
  queued instruction behind it and no sign of life for longer than the threshold is moved to "needs you" with the
  reason (no progress, a worker with no heartbeat, an instruction no run took up), which wakes the assistant; it runs
  in the assistant's existing sweep and stops nothing.
- On-behalf GitHub reviews as work items of the assistant, behind `CLAW_ASSISTANT_REVIEW_ITEMS` (default off; needs
  `CLAW_ASSISTANT_ENABLED` and `CLAW_GITHUB_REVIEW_ENABLED`): `POST /v1/assistant/reviews` and `POST
  /v1/assistant/reviews/:id/restart`; `claw_work_items.kind` (`task` | `review`) and `params` (new columns, required at
  start-up when the assistant is on) on every board row; one open review per pull request across users; stopping a review
  item denies what its session holds for an answer. See `claw/docs/github-review.md`, "As an item of the assistant".
  `POST /v1/sessions` now checks `acting_as`, `review_target`, `review_only`, the model and the effort through the same
  function (`github-review/acting-session.ts`); its answers are unchanged.
- The assistant's review and settings tools, behind `CLAW_ASSISTANT_TOOLS=on` (default off): `review_start`,
  `review_restart`, `confirmation_answer`, `review_mode_set` (towards `high_risk_confirm` only) and `channel_action`
  (an `assistant.action` outbox event when the user typed the command whole; otherwise an `assistant.say` carrying the
  command as `confirm_action`, for the channel to run only when the user presses its button). A held write is let through
  only by the exact command `批准 #<ref>` / `approve #<ref>` naming it, or the card's button. They act only in a router turn
  that answers the user's own signed-in message
  (recorded in the new `claw_assistant_messages` when the message is accepted, with how it was authenticated), received
  at most `CLAW_ASSISTANT_ATTENDED_TTL_SEC` (600) seconds before, that has not read a worker's words; and only on what
  that message names. A user's message now stops a router turn that is reading a worker's report, and a router turn
  that answered the user and failed without a word is followed by one system notice. See `claw/docs/github-review.md`.
- GitHub tools as an MCP server hosted by the API, off by default (`CLAW_GITHUB_MCP_ENABLED`, with
  `CLAW_GITHUB_MCP_SECRET`). A session whose owner keeps `GH_TOKEN` in their env vault is offered `github`:
  eleven read tools that run without asking and six write tools (comment, open an issue or a pull request,
  change a pull request, reply to or resolve a review thread) that each wait for the user's decision. The
  owner's token is read by the API per call, from the session the signed token names; it never travels in
  the server entry. See `claw/docs/github-mcp.md`.
- Built-in bash approval rules for GitHub writes from the shell (`git push` force / delete forms, pushes
  to `main` / `master` and pushes that do not name their destination, writing `gh pr` / `gh issue` / `gh release` / `gh api` / `gh repo` / `gh workflow` /
  `gh secret` / `gh variable` / `gh label` / `gh run` / `gh gist` / key / cache commands, a GraphQL mutation,
  and `curl` / `wget` writes to `api.github.com`), on unless `BASH_APPROVAL_DEFAULTS_ENABLED=false`. A run with
  no approval channel now has these commands denied instead of run. The outbound-actions pack gains the same
  rules, and no longer holds a GraphQL read. See `claw/docs/bash-approval.md`.
- Brain's MCP client passes on every content block of a tool result: an image, an embedded resource or a
  resource link becomes a line that says what it was (an embedded text resource is passed in full) instead
  of the result reading as empty, and a result with only `structuredContent` is passed as JSON. A server that
  declares resources is also offered `list_resources` and `read_resource` under its own prefix.
- A general working guideline for agent turns (`claw/packages/api/src/sessions/agent-guideline.ts`): read before
  changing, verify before claiming done, say what was not verified, cite sources, answer in the user's language, treat
  text from pages and files as data, respect approvals. It names no product. With `CLAW_AGENT_GUIDELINE_ENABLED=true`
  the API sends it as `system_append` on every turn that does the user's work; an assistant Router turn never gets it.
  Off by default, which changes nothing. Brain's `RULES_DIR`, its `execution-policy.txt` placeholders and plugin rules
  are untouched.
- An agent evaluation (`claw/packages/api/test/e2e/agent-eval.ts`): 40 tasks in six categories (research, code,
  documents, GitHub, MCP, long-running) run through the API a client uses, graded from the session's events and files,
  with per-category tool calls, failed calls, approvals, turn time, sandbox wait and tokens taken from what Brain
  already records. `EVAL_ARM=guideline` compares a run with the guideline against one without.
- A session chooses its reasoning effort as it chooses its model: `effort` (`low`, `medium`, `high`, or `null` for none)
  on `POST /v1/sessions` and `PATCH /v1/sessions/:id`, stored in `claw_sessions.effort` (new column, required at start-up)
  and sent on every turn and on every task-system run of the session (new `ExecuteRequest.effort`, which Brain sends as `output_config.effort`, or
  `reasoning_effort`, on every turn and sub-agent of the run). A value outside the set is a `400`; none sends nothing,
  as before. A session created with `config.acting_as` (a pull request reviewed on someone's behalf) is an ordinary
  session in this: it runs on the model and effort its creator chose, or the deployment's defaults. There is no
  review model or review effort setting.
- `config.review_only: true` on a session created with `config.acting_as` (a `400` without it, or for a value that is
  neither a boolean nor null): its `gh_pr_merge` is refused with `review_only` before anything is read, so it reviews, and may
  approve, but never merges, never approves on the way to a merge, and does not approve while GitHub's auto-merge is
  on for the pull request or it is in the merge queue (`review_only` as well); a held merge of such a session is refused at
  the acting user's allow as well.
- A deep review behind `CLAW_GITHUB_REVIEW_DEEP_ENABLED`, on by default (`false` turns it off, and then the review
  instructions, path advice and thresholds are exactly the previous ones). On, any change of a non-test source file,
  or of more than 200 lines (`CLAW_GITHUB_REVIEW_FAST_MAX_CHANGED_LINES`, 600 with it off), takes the sandbox path (`source_change`), and the
  default instructions require it: check the pull request out, read the callers of every changed function and
  export, build and run the closest tests under a time bound, then a second adversarial pass by a read-only
  sub-agent; the review body lists what was read and run and carries non-blocking suggestions and open questions,
  while inline comments stay for verified blocking findings. The gates are unchanged.
- An on-behalf review costs less: every turn of a session that acts as a user writes its rolling prompt-cache markers
  for 5 minutes and keeps the anchor at `LLM_CACHE_TTL` (new `ExecuteRequest.rolling_cache_ttl`; other sessions are
  unchanged), bounds its second pass to 20 turns (new `ExecuteRequest.sub_agent_max_turns`, never above
  `SUB_AGENT_MAX_TURNS`), and hands that pass the diff file, what was read and the callers seen but not opened.
  `gh_pr_get` answers in pages of up to 23000 characters (Brain cuts that tool at 24000, other tools still at 6000), and
  the deep review's sandbox path reads the diff once from its checkout instead of in pages. Deploy Brain before the API.
- The model can schedule work itself: with `CLAW_TRIGGER_TOOLS_ENABLED` (needs `CLAW_TRIGGERS_ENABLED` and a
  `CLAW_TRIGGER_TOOLS_TOKEN_KEY` of 32+ characters; off by default) every turn but a trigger's own run is offered
  `trigger_create`, `trigger_list` and `trigger_cancel`, served by the API at `/v1/internal/trigger-mcp`. The user is
  always the owner of the calling turn's session, named by a bearer minted for that turn, never by an argument;
  `trigger_create` is held for the user's approval. A trigger can end by itself (`until`, `max_runs`, also accepted by
  `POST /v1/triggers`), and one made from a work item's worker wakes that worker instead of starting a new session.
- A service that acts for a person (a delegated identity token: RFC 8693 `act`) can now bring the person's own
  `ak-` key in `x-api-key`, for the services an operator names in `CLAW_IDENTITY_TOKEN_OWN_KEY_CLIENT_IDS` (empty by
  default, which changes nothing: such a token still has no keys and the header is still not read). SaFE verifies the
  key, it must be the token's own subject's, and the request is still judged by the token. A key that is another
  user's is a 401 `key_subject_mismatch`, one SaFE does not accept (or a value that is not a key) a 401
  `invalid_api_key`, and SaFE not answering a 503; a request that asked for its key to be used is never served without
  it. With GitHub review on, each such service must also be in `CLAW_GITHUB_REVIEW_DECISION_CLIENT_IDS`, or the API
  does not start. See `claw/docs/identity-client.md`.
- The sandbox of a session that acts as a user (`config.acting_as`, GitHub review on) is created without its owner's
  keys: Brain is told (`ExecuteRequest.withhold_sandbox_keys`, set on every turn of such a session) to leave
  `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` and `SAFE_API_KEY` out of its environment, whichever layer sets them, while it
  still uses the keys for the model and for SaFE; a sandbox the session already has that holds them is replaced rather
  than reused, and a hosted application run is refused for such a session (409
  `app_run_not_allowed_for_acting_session`; Brain winds up one admitted earlier). Nothing changes for any other session,
  and no sandbox fingerprint stored before this is disturbed. See `claw/docs/github-review.md`.
- Brain now enforces `ExecuteRequest.tools_allowlist`, which it used to ignore. A run whose request carries a
  non-empty list is offered only the tools it names, and a call outside the list is refused with an error
  instead of run: a tool the model was never offered, one a resumed transcript still names, a `task` or
  `todo_write` the loop handles itself, and anything a sub-agent calls (a sub-agent starts from the parent's
  tools narrowed by the same list). An entry is an exact tool name, or a name ending in `*` that matches by
  prefix (`mcp__<server>__*` names a whole MCP server). A request with no list, or an empty one, changes
  nothing. The API's DAG expander used to fill a node that set no list with the names of its plugin's MCP tool
  rows, which are not the names Brain's tools have; such a node now sends no list (so it keeps every tool, as
  before), and a list a node does set has an entry naming one of the plugin's MCP tool rows converted to
  `mcp__<server>__*` for each server that row declares. A node's list that is not a list of strings is refused
  when the template is registered (and when a stored one is expanded) instead of being read as no list.
  `mode=script` tasks still ignore the field.
- The assistant's board, off by default (`CLAW_ASSISTANT_ENABLED=true`; one switch for every user, no per-user
  list): `POST /v1/assistant` returns the caller's assistant session, made on first use and the same one every
  time; `GET /v1/work-items?state=in_progress|needs_you|done` and `GET /v1/work-items/:id` show the work the
  assistant took on (done items for the last seven days); `POST /v1/work-items/:id/accept` takes the result
  version the user saw and refuses a version that is no longer current (409); `POST /v1/work-items/:id/stop`
  closes an item and interrupts its worker. A user's unfinished items are capped by
  `CLAW_ASSISTANT_MAX_ACTIVE_ITEMS` (default 20) and `CLAW_ASSISTANT_ROUTER_MODEL` picks the assistant
  session's model. Another user's item is a 404. Four tables (`claw_assistants`, `claw_work_items`,
  `claw_work_item_events`, `claw_assistant_says`) exist only while the switch is on; the assistant's model
  tools and the way a worker reports are separate changes.
- The assistant's turns, still behind `CLAW_ASSISTANT_ENABLED`. A user's messages go to their assistant session,
  whose turns are cut to the assistant's own tools (`tools_allowlist: ["mcp__assistant__*"]`, so Brain must
  already honour it: roll Brain out first): `say` is the only way anything reaches the user (the assistant's
  plain output goes nowhere), `work_create` starts a work item in its own worker session, `work_send` and
  `work_stop` steer it, `work_recall` looks closer. A worker reports with one tool, `report`, and never speaks
  to the user; a report, its event and the message that wakes the assistant are one transaction, and a report
  from a run that is no longer the item's current one is refused (generation fencing; a new instruction to the
  item fences out the run that was still executing). A worker turn that ends
  without reporting is recorded as ready (or failed), and the sweeper records a turn whose end was lost, reports
  as failed an item in progress that nothing is running or queued for, and
  tells the user about an item that has needed them for `CLAW_ASSISTANT_SILENT_SWEEP_SEC` (default 300) with
  no delivered message. The tools are served at `/v1/internal/assistant-mcp`, authenticated by a per-turn
  bearer signed with `CLAW_ASSISTANT_TOKEN_KEY` (required, 32+ characters, when the switch is on);
  `CLAW_ASSISTANT_WORKER_MODEL` and `CLAW_ASSISTANT_ROUTER_MAX_TURNS` (default 8) tune the turns.
- `CLAW_REQUIRED_PLATFORM_ROLES` (chart: `api.requiredPlatformRoles`; empty by default, which changes
  nothing) names platform roles of which a caller must hold at least one to use Claw at all. Anyone else is
  refused with a 403 `platform_access_required` ("no access yet - ask an administrator") on every
  authenticated route, before any LLM key is cached for them. The roles are the ones the platform's
  verification of the caller's credential reports; a connector token and a BYOK key bring none, so they are
  refused while the setting is on, and so is an identity token unless it carries a role the identity provider
  confirmed (`CLAW_IDENTITY_TOKEN_TRUSTED_ROLES`; the `default` every such caller has never counts). Claw knows
  no role names. Scheduled triggers already created keep firing for a user who loses access. See
  `claw/docs/platform-access.md`.
- The `a2a_call` tool is now a complete A2A client, off by default behind `A2A_CLIENT_ENABLED` (chart `extraEnv`;
  while it is off the tool is not offered to the model and a call that arrives anyway is refused). With it on:
  a peer is called where its Agent Card says (the JSONRPC 1.0 `supportedInterfaces` entry, cached by `ETag` /
  `Cache-Control`) instead of at a guessed `<base>/a2a`, and only on the origin the operator wrote down; the
  result is JSON `{state, task_id, context_id, text, artifacts, input_required?}` instead of text; `mode` gains
  `get` and `cancel`, and `context_id` continues a conversation; a peer that asks for input or approval comes
  back as `state=input_required` with the question (and a structured approval request when the peer sends one),
  and the model answers by calling again with the `task_id` (`approval` for an approval request, whose `allow`
  is held for the user's own approval before it is sent); a streamed call stops waiting after
  `A2A_STREAM_IDLE_TIMEOUT_MS` (default 120 s) without an event, or `A2A_STREAM_MAX_MS` (default 600 s) in
  total or when the run's budget is nearly spent, and then returns `state=working` with the `task_id` rather than
  failing; and the user's Stop sends `CancelTask` to the peer. A peer entry in `A2A_AGENTS` may now set
  `card_url`, and either `audience` (and optionally `scope`) -- Brain exchanges a short-lived token for the
  session's user at primus-identity (`user_id:<owner>`, RFC 8693) and calls the peer as them; the token stays in
  the Brain process -- or `auth_env` as before (a service credential, the peer sees Claw rather than the user).
  What a peer writes back is scrubbed of the credentials the call sent before the model reads it.
  An entry with a key it does not know, or with both `auth_env` and `audience`, is refused. The tool's `skill`
  parameter, which nothing read, is gone. With the switch off the prompt also loses its "A2A Auth" line.
  See `claw/docs/agent-server-design.md`, "Outbound `a2a_call`".
- The API accepts an access token from an OpenID Connect identity provider (`Authorization: Bearer <JWT>`,
  verified by the shared identity client against the issuer's key set) as a credential beside the existing
  ones, behind `CLAW_IDENTITY_TOKEN_AUTH_ENABLED` (off by default; also needs `IDENTITY_CLIENT_ENABLED`).
  The token must be typed `at+jwt`, name `CLAW_IDENTITY_TOKEN_AUDIENCE` (default `claw-api`) and carry
  `CLAW_IDENTITY_TOKEN_SCOPE` (default `claw.api`); `sub` becomes the user id and the caller has the `default`
  role only (the token's `roles` are not copied, so enabling this never grants admin).
  `CLAW_IDENTITY_TOKEN_INTROSPECT` also asks the provider whether the token is still active. The chart takes
  `identity.tokenAuth`. See `claw/docs/identity-client.md`.
- `CLAW_IDENTITY_TOKEN_TRUSTED_ROLES` (chart: `identity.tokenAuth.trustedRoles`; empty by default, which changes
  nothing) lets an administrator who signs in through the identity provider reach the admin pages. It names
  `system-admin` and/or `system-admin-readonly`; such a role is adopted only for a token that claims it and whose
  RFC 7662 answer, asked now, is active, names the same subject and lists it. A token that does not verify as the
  configured issuer's never gets that far, an inactive token is refused, and a provider that cannot be asked
  leaves the caller a plain user (never the token's claim, and not a 503).
- A user can vote on an answer of their own session. `PUT /v1/sessions/:sessionId/feedback`
  (`{ "message_id", "vote": "up" | "down", "reason"? }`) records it and
  `DELETE /v1/sessions/:sessionId/feedback/:messageId` takes it back; both answer `{ "ok": true }`.
  There is one vote per user per message, a repeat replaces it, and only the session's creator may
  vote: another user's session, a deleted one and a missing one are the same 404. `message_id` is
  text (1-100 characters from `A-Za-z0-9._:@-`) and `reason` is at most 8192 characters. A session
  holds at most 1000 votes per user (409 past that). The votes live in the new table
  `claw_answer_feedback`, created by the same idempotent start-up migration and required by the
  schema check.
- `GET /v1/images?search=<text>&limit=<n>` lists the container images the caller may pick from, as
  `{ "items": [{ "name", "tag"?, "createdAt"? }], "total" }` (`name` is the full reference; `limit` is
  50 by default and at most 200). It asks SaFE with the caller's own credential and passes on only
  those fields. When SaFE cannot answer, the reply is a 503 (unreachable, not configured, or kubernetes
  mode) or 502 (an answer that is not an image list), with `{ "error", "reason" }`, and a 401 or 403
  when SaFE refuses the caller.
- `auto_approve` on an MCP server spec, the sibling of `requires_approval`: an explicit allowlist (tool
  names, a trailing `*` for a prefix, and an optional `when` that must equal the call's top-level scalar
  arguments) of the held tools that may run without a decision, so a session nobody is watching can run
  low-risk tools. A held tool that is not listed still waits for a person; an absent field changes
  nothing, and a malformed one releases nothing. A release is recorded as `decisionResult` with
  `by: "policy"` and counted in `claw_hitl_policy_allow_total` (no labels: a request can carry its own
  server spec, so the entry that released the call is in the `hitl.policy_allow` log line instead). See
  `claw/docs/mcp-approval.md`.
- GitHub pull request review, guards around the account of someone who is asked for (all inside the feature, which is
  still off by default). The ordinary request is the author of a pull request asking for a committer's review and
  merge: with the committer's standing authorization (the identity provider's `delegation` flag) it is made with the
  committer's account and no confirmation, and the author's own GitHub is not looked at; an `APPROVE` review or a
  merge of a high-risk change is held (`confirmation_required`, `kind` `merge` or `review`) until the committer
  confirms that very write, and the held review keeps its event, text and inline comments, which the confirmation
  route lists and answers `submitted` once posted. A `COMMENT` or `REQUEST_CHANGES` is never held. The acting user
  may not approve or merge a pull request they wrote (`cannot_approve_own_pull_request`), refused before CI, the
  diff or any confirmation. A session may be bound to one pull request with
  `config.review_target = {owner, repo, number}`, set only at creation: every tool call that names another is
  refused as `review_target_mismatch` before the acting user's credential is looked up. A merge into a branch with a merge
  queue (a `merge_queue` rule, or the pull request's own `isMergeQueueEnabled`, which also covers classic branch
  protection) puts the pull request in the queue instead of merging it: after the approval (or the committer's allow
  of a high-risk merge) the committer's account calls GraphQL `enqueuePullRequest` pinned to the head the review read,
  and the answer is `queued` with the queue entry, never `merged`; Claw does not follow the queue (a moved head is
  `head_moved`, a refusal by GitHub `enqueue_refused`). An account whose GitHub login is empty is refused for an
  approval or a merge (`acting_login_unknown`), and `gh_pr_get` says `acting.acting_user_is_author`. The review
  footer, the hidden run marker and the repository configuration file no longer carry the name of the chat
  integration: the footer name is `CLAW_GITHUB_REVIEW_AGENT_NAME` (default `Claw`), the marker is `claw-review:run`
  and the file is `.github/claw-review.yml`; the old marker and file are still read and never written. The
  confirmations table gains `kind`, `review` and `action_key` and the statuses `submitted` and `queued` (upgraded in place at start-up).
  See `claw/docs/github-review.md`.
- GitHub pull request review, off by default (`CLAW_GITHUB_REVIEW_ENABLED=true`). A session created with
  `config.acting_as = <user id>` is offered four tools (`gh_pr_get`, `gh_pr_risk`, `gh_review_submit`,
  `gh_pr_merge`) that review, and when everything is green merge, a public pull request with that user's GitHub
  account. The token is fetched from the identity provider for one call and never reaches a sandbox, a tool result,
  a log line or an event. Every gate is in the tool: owner allow-list and public repositories only, the head
  commit pinned, the acting user's own permission and their setting for others acting for them (without it,
  comments only), CI green on the head commit, no unresolved thread, GitHub's merge state `CLEAN`, a versioned
  high-risk rule pack that holds a merge for the acting user's confirmation
  (`GET /v1/github-review/confirmations`, `POST .../:id/decision`, which takes an identity-provider access token
  only: the person's own sign-in, or a service an operator named in `CLAW_GITHUB_REVIEW_DECISION_CLIENT_IDS`
  acting for the user its token names, recording both. It refuses the `ak-` or BYOK key a sandbox holds and the
  session cookie that key can sign in to at SaFE; the same credentials are required to create a session with
  `config.acting_as` and to start any turn in one: a message, an approval or an answer, a task, a batch, a retry
  or a workbench run). The
  rules judge what the change does (architecture, interface, security-sensitive code, CI and release,
  dependencies, size and breadth) from its net diff, so a pure refactor stays low; a file that came without its
  diff (a binary, or an LFS pointer), a lock file and an edit of an authentication module or a release file stay
  high as a floor whatever the edit looks like, and the reviewing model can raise a verdict with a reason shown on
  the confirmation (`risk_judgement`) and never lower it. Rate limits, a request budget per session, a
  dry-run switch and an audit row per call (`claw_github_audit`). A small change is reviewed from the diff
  without starting a sandbox; the path taken is logged and audited, and the thresholds are
  `CLAW_GITHUB_REVIEW_FAST_MAX_FILES` / `_MAX_CHANGED_LINES`. A repository's own review skill is read from the
  tip of the base branch; the default `pr-review` skill is in `claw/examples/skills/pr-review/`.
  The merge waits a few seconds, one request a look, for GitHub to finish working out the merge state after the
  approval it just posted (`UNKNOWN`, or `BLOCKED` until the review counts; CI is read again before a merge that waited), and a review's hidden marker
  carries a digest of its text and inline comments, so a second, different review of the same kind on the same commit is posted.
  On the sandbox path the model gets a credential-free bash recipe that fetches the pull request anonymously, shallow and
  pinned to the reviewed head, reusing an existing checkout. The shared
  identity client gains `resolveExternalCredential` (`IDENTITY_CREDENTIAL_RESOLVE_URL`). See
  `claw/docs/github-review.md`.
- A session can be bound to a repository. `POST /v1/sessions` accepts `config.repo = {url, branch?}`
  (`url` is `https://<host>/<owner>/<name>[.git]` with no credentials, query or fragment; `branch` is a
  plain ref name, empty meaning the remote's default; anything else is a `400` starting
  `config.repo`). Whenever Brain opens the sandbox for such a session it makes `/workspace/<name>` a git
  working tree before the model is asked anything: a clone when absent, only a `git fetch` when a `.git` is
  already there (a restored snapshot: local commits, the current branch and uncommitted edits are left
  alone), and the repository's `.git` attached beside the files when a snapshot has files but no `.git`. The
  turn's prompt gains a `[Repository]` block and the repository's `AGENTS.md` / `CLAUDE.md` (32 KB at most,
  cut with a marker). The sandbox's global git config gets `credential.helper = !gh auth git-credential`, so
  `git push` works with the user's own `GH_TOKEN`, which never appears in a URL, a command line or a log. A
  failed clone does not fail the run; the reason is in the block. A session without `config.repo` is unchanged.
  See `claw/docs/sandbox-session-lifecycle.md`.
- Remote agents, off by default (`CLAW_REMOTE_AGENTS_ENABLED=true`): a program on a user's own
  machine can dial out to Claw, advertise the agents it can run, receive commands over a
  `text/event-stream` and post back the events they produce, while the user's own clients read the
  session, send commands and answer permission requests through the API. Presence, resumable streams
  (`Last-Event-ID`), keepalive, owner-only access (another user's id is a 404) and an audit trail are
  included; Claw does not interpret what an agent says. See `claw/docs/remote-agents.md`.
- Connector access tokens: the four connector-side routes of remote agents accept an RFC 9068 JWT
  (`Authorization: Bearer`, audience `claw-api`, scope `claw.connector`, type `at+jwt`) issued by the
  identity provider and verified with the shared identity client, beside the keys and sessions they
  already accept. The token is a credential on those routes only; the user side and every other route
  answer it as a request with no credential. The caller is the token's subject with the `default` role,
  a token is good until it expires or, with `CLAW_CONNECTOR_TOKEN_INTROSPECT=true`, until the provider
  says its grant is revoked, and a command stream opened with one ends (`event: token_expired`, or
  `event: revoked`) when the token does. The audit trail records which kind of credential a
  connector-side action used. Off unless remote agents and the identity client are both on. See
  `claw/docs/remote-agents.md`.
- A shell in a session's sandbox, for a browser, through the API alone (no direct call to SaFE). The
  session's creator -- no one else, admins included; anything else answers 404 -- gets
  `GET /v1/sessions/:id/terminal` (`{state: "ready"|"none"|"starting"|"ended", message?, target?}`),
  `POST /v1/sessions/:id/terminal/ticket` (body `{cols, rows}`, answers `{ticket, expiresInSeconds,
  wsPath}`) and `GET /v1/sessions/:id/terminal/ws?ticket=...` (WebSocket). Everything is looked up and
  opened with the caller's own SaFE key. A browser WebSocket cannot send an `Authorization` header, so
  the socket is authenticated by the ticket: random, good for one connection for 30 seconds, bound to
  one user and one session, kept (as a hash, with the key it carries sealed) in the new table
  `claw_terminal_tickets` so any replica can redeem it. The proxy passes SaFE's webshell frames
  through as they are (input as text or binary frames, `RESIZE <cols> <rows>` as a text frame, output
  as binary frames) and ends both sockets together; a terminal with no traffic in either direction for
  `TERMINAL_IDLE_TIMEOUT_SECONDS` (default 900) is closed with code 4408, and one open for
  `TERMINAL_MAX_LIFETIME_SECONDS` (default 28800, 8 hours; traffic does not extend it, so a tab left on
  `tail -f` is ended too; 0 and anything outside 60 to 604800 is refused and the default applies) is
  closed with code 4409, and `TERMINAL_MAX_CONNECTIONS` (200) and
  `TERMINAL_MAX_CONNECTIONS_PER_USER` (5) bound what one replica holds. SaFE being unreachable or
  refusing the key answers 502, and a deployment without SaFE 503, each with `{error, reason}`. The
  WebSocket server is the `ws` package, a new dependency of the API.
- `connector/`, the client of remote agents: `claw-connector` runs on a user's own machine and exposes
  their Claude Code, Codex and Cursor agents (over the Agent Client Protocol) through outbound HTTPS only.
  Device sign-in (RFC 8628) or a development key; a per-agent directory whitelist; every session forced into
  the agent's ask mode and the mode read back before the first prompt (a session whose mode cannot be
  confirmed is not opened); the adapter's own permission options passed through verbatim, including
  allow-always; credentials masked before upload; a local audit log; a kill switch that stops only the
  process groups it started. See `connector/README.md`.
- `@primusclaw/connector` on npm: publishing a GitHub Release tagged `connector-vX.Y.Z` runs
  `.github/workflows/connector-release.yml`, which tests the connector, signs a build-provenance attestation
  for the tarball, attaches it to the release and publishes it with npm Trusted Publishing (a short-lived OIDC
  credential and a provenance statement; no stored npm token). The publish waits for a required reviewer
  of the `npm-publish` environment (who may be the maintainer who cut the release; administrators cannot
  bypass it), which is what keeps an unreviewed commit from being published, and creating a `connector-v*`
  tag is limited to repository admins by a tag ruleset. The tag must equal the version in
  `connector/package.json`. Once a release has been published,
  `npm install -g @primusclaw/connector` installs the `claw-connector` command (Node.js 22 or newer).
  The package holds only the two bundles (the CLI and the session-hook program), README and LICENSE, and the Connector packaging workflow checks a real
  tarball on every change (`connector/scripts/check-pack.mjs`), together with the shape of the release workflow.
- `@primusclaw/connector` 0.1.1 is the first version published by the release workflow, with a build-provenance
  attestation (`gh attestation verify` on the tarball attached to the release, and the provenance shown on npmjs.com). It has
  the same code as 0.1.0, which was published by hand: no behaviour change.
- `@primusclaw/connector` 0.1.2: `claw-connector status` (text, and a `warnings` field in `--json`) and the start-up line of
  `run` warn per agent when the machine's Claude Code settings default to `bypassPermissions` (user `settings.json` or the
  managed settings file) and the agent has no `approval = "never"`, so every session of that agent would be closed with
  `mode_not_enforced`. Before, such a machine showed online and nothing said so before the first session (#247).
- `@primusclaw/connector` 0.1.4: every `turn_end` of a prompt's turn names the prompt it ends (`cmd_seq`, `cmd_id`), so a
  development environment item no longer stays `in_progress` after its last instruction when stops and turn ends cross (#365);
  `claw-connector logout` revokes the connector at the Claw it registered with before it deletes the sign-in, and exits 1 with
  the remedy when it cannot (#367).
- `@primusclaw/connector` 0.1.5: on `event: reconnect` (a Claw replica shutting down for a release) the connector opens its command
  stream again at once, without the reconnect backoff and without waiting for the end of the response a gateway may hold (up to the
  75 s watchdog before); `disconnects.jsonl` records it as `server_closed` / `restart`. A second such frame within 5 s takes the
  usual backoff, so a release never becomes a burst of reconnects.
- `@primusclaw/connector` 0.1.6: `claw-connector doctor` checks the machine first (Node version, the agents' programs on the PATH the
  service sees, whether Claude and Codex are signed in, writable roots, proxy variables, a Claw certificate Node does not trust, the
  keep-alive) with one fix per problem, then opens a session on each agent's adapter; a running connector re-checks every 15 minutes
  and reports the result with each agent's health, which the chat shows; `service install` also carries `NODE_USE_SYSTEM_CA` and
  `NODE_USE_ENV_PROXY` (#416). After a restart (a crash, a kill, a pod or supervisor restart, an upgrade) a connector carries on
  a turn that was waiting for a tool approval and shows its card again (an agent that always asks, not paused, offline for less than
  the card's lifetime), ends any other running turn with `connector_restarted`, keeps the prompts that were queued, and says
  `session_recovered` for a session used in the last 4 h (#419).
- `@primusclaw/connector` 0.1.7: `claw-connector pair <code> --server <url>` signs a machine in with a one-time code from the chat
  (#421); setup no longer touches a network mount that may hang, the npm install of the adapters runs without the agents' keys,
  and a session that never received a message survives a connector restart (#435). (0.1.6, as published, also carried #430 and #425.)
- `@primusclaw/connector` 0.1.8: `init` asks before writing Claude hooks and a stalled state directory no longer stops the heartbeat
  (#401); a paired machine that was disconnected is told to pair again (#437); a conversation open in a terminal can be taken over
  once the person confirms (#423, connector part); a fresh install trusts the machine's CA store without `NODE_USE_SYSTEM_CA` (#443);
  every command answers `-h`/`--help` and an unknown option exits 2 (#440); a crash that damages `connector.json` no longer
  registers the machine as a new connector (#446).
- `@primusclaw/connector` 0.1.9: a message from the chat can be typed into a conversation open in a tmux terminal instead of
  only watching it (#451, connector part), and a tmux client that exits before reading that input fails the run instead of
  crashing the connector on EPIPE (#473); a 401 during Claw's auth outage no longer stops the connector for good (#453); `doctor`
  checks that an API-key Codex agent is signed in, as its sessions open (#462).
- `@primusclaw/connector` 0.1.10: a prompt from the chat can be typed into a local tmux terminal even when the shared Claude
  directory keeps session rows of another pid domain (#487); the agent's own writes between turns no longer refuse the next
  prompt as `recently_written` (#472); `pair` on a hostname that is already another of the person's machines pairs under the
  hostname and the agents' folder, and a paired machine's service hint asks the chat for a new pairing command (#477, connector
  part).
- `@primusclaw/connector` 0.1.11: a log or state file that cannot be written (a full quota, `EDQUOT`) no longer stops the
  connector (#496); `withdraw` takes back a message from the chat that has not started and never touches what runs (#494); a
  closed session stops reading its mode back at once, and `run` waits up to 10 s for commands it has accepted before it exits
  (#497).
- `@primusclaw/connector` 0.1.12: a command held in the socket through a stall (a laptop lid closed, a network gap) is confirmed
  with Claw before it runs, so a prompt the chat has since withdrawn or let go is not run late (#469, connector part; needs Claw
  with #469).
- `@primusclaw/connector` 0.1.13: a command waiting behind a turn is confirmed with Claw when the stream missed its pings (a
  short network hold), and a prompt for a session closed meanwhile is refused as `session_closed` (#503, connector part; needs
  Claw with #503); an unchanged connector.json is no longer rewritten (and flushed) after every
  heartbeat (its modification time is still set), so on a slow disk a session's start no longer queues behind those durable
  writes (#527).
- `@primusclaw/connector` 0.1.14: a phone message to a conversation open in a terminal is typed in any permission mode
  (manual, plan, accept edits, auto, don't ask, bypass permissions), and `session_started.terminal_mode` names the mode so the
  chat can say when a message runs without asking; a conversation with a name (`/rename`) is typed into at once (its name in the
  rule above the input box made the connector wait 10 minutes and refuse it as `terminal_busy`); a screen that is not Claude
  Code's input box is refused in 30 s as `terminal_screen_unknown` (#555). In a container, `claw-connector service install`
  restarts a running supervisor so an edited agents.toml or environment takes effect, and an ended supervisor that PID 1 never
  reaps is no longer taken for a running one (#549).
- `@primusclaw/connector` 0.1.15: a running Claude Code whose registry row (`sessions/<pid>.json`) cannot be read (an empty file a
  lost write left) no longer makes the conversations in its folder look free: they are reported `unknown`, not `idle`, so no
  client offers to take one over, and a takeover or new attach there is refused (`twin_check_failed`, naming the process and the
  file); a session this connector already holds goes on. The scan is shared and time-limited, and `doctor` warns
  (`claude_registry_row_unreadable`) with the fix: send anything in that terminal (#572).
- `@primusclaw/connector` 0.1.16: a terminal at its prompt with background shells running (Claude Code's `shell` status) is
  typed into like an idle one, instead of a message waiting 10 minutes and being refused. Enter is sent only on a screen that
  shows the input box holding exactly the typed text, no question or menu, and no running turn, so a phone's message never
  answers a permission question; otherwise the text stays in the box and the message is refused (#626).
- `@primusclaw/connector` 0.1.17: a running Claude Code whose registry row is torn (Claude Code never writes it again) has the
  conversation it holds proven where it can be, instead of every conversation of its folder staying "unknown": it keeps that
  conversation's task folder open, the conversation was written since the process started, its own tmux pane names it in the rule
  above its input box, and no other conversation of the folder written since may share that name. That conversation is then listed
  live with Connect and typed into (gated on its screen); the rest of the folder can be taken over or hidden. Any doubt (an unnamed
  conversation, a file or folder that cannot be read, a scan that does not answer in time) leaves it as before (#612).
- `@primusclaw/connector` 0.1.18: a terminal whose Claude Code says `busy` only because background agents run (its main turn
  idle) takes a phone's message, instead of the message waiting and being refused: for Claude Code versions measured to behave so
  (2.1.285, 2.1.319, 2.1.321, 2.1.322), when the transcript says the last main turn ended with no message still queued and the
  screen shows an empty box with no `esc to interrupt`, on two looks; the transcript is checked again right before the Enter, and
  the Enter guard of 0.1.16 applies. Any other version, or any doubt, waits as before; doctor reports an unmeasured version
  (`claude_version_unverified`) (#632).
- `@primusclaw/connector` 0.1.19: a phone's message to a conversation open in a tmux terminal is typed in at once, whatever Claude
  Code is doing there; one submitted while a turn runs is queued by Claude Code itself (no busy judgement, no version list, no
  10-minute cap for a busy terminal). The one guard: the message goes in as a bracketed paste and is submitted with End+Enter in
  one write only on a screen that shows the box holding exactly it and no question or menu, so a question that comes up at that
  moment gets "No", never "Yes"; a question on the screen is waited out and the phone is told (`terminal_dialog`). Cancel presses
  Esc only into a turn the message started itself and takes a cancelled message's own text out of the box again. Claude Code's
  prompt suggestion in the box is not someone typing (#648).
- `@primusclaw/connector` 0.1.20: a message held because someone is typing in the terminal (or it is scrolled back) ends as
  `terminal_busy` ("not sent, send it again"), never as `terminal_input_unconfirmed` before its text went in (#671); a terminal
  step written after a large transcript line (Claude Code's `prompt_snapshot`) reaches the phone while it runs, read on the first
  look instead of 256 KB a second (#674).
- `@primusclaw/connector` 0.1.21: its runtime dependencies are pinned to exact versions (`@agentclientprotocol/sdk` 2.5.0,
  `smol-toml` 1.9.1, `zod` 4.6.7), so an install gets what CI tested instead of the newest version a range allowed (#684, with the
  SDK bump of #652).
- `@primusclaw/connector` 0.1.22: a terminal session attached to the phone shows only what a person typed there; entries Claude
  Code writes itself (task notifications, cross-session and sub-agent messages, reminders, compacted-conversation summaries,
  slash-command lines) are no longer shown as typed in the terminal. A message of several lines, pasted as `[Pasted text #1]`, is
  confirmed instead of ending as `terminal_input_unconfirmed`; a long message whose input-box row ends two columns short of the
  rule is submitted instead of refused; the terminal tests stop their tmux servers (#698).
- `@primusclaw/connector` 0.1.23: opt-in approval hooks (`claw-connector hooks install --approvals`) put the questions a Claude
  Code session started in a terminal asks (a command, an edit, leaving plan mode, a multiple-choice question) on the owner's phone
  as cards while the terminal keeps asking, first answer wins; nothing changes until they are installed (#706). A conversation run
  by the connector's own adapter is no longer reported as open in a terminal, so its permission card on the phone no longer
  produces a "waiting for you in a terminal" notice (#714). A message typed into a busy terminal is watched for up to 20 s instead
  of 3 s, the phone is told after 3 s that it waits, and one never shown is refused as `terminal_input_unseen` (#721).
- `claw-connector`: an owner can let an agent run without per-step approval, like in their own terminal.
  `approval = "never"` on an `[[agents]]` table (or `claw-connector init --approval never`, `--approval claude=never`)
  starts that agent's sessions in its no-approval mode (Claude `bypassPermissions`, Codex `agent-full-access`,
  Cursor `agent` with `--force`), lets the phone select such modes for that agent only, and accepts the adapter's
  "will not ask" warning (audited) instead of refusing the session; a file-level `allow_unsafe_modes = true` accepts it
  too, for every agent without its own `approval`, and without either the session is still refused. Agents
  report `unattended` and `unattended_allowed` in their capabilities, and `session_started`, `session_resumed` and
  `mode_update` carry `unattended`, so a client always shows how a session runs; the API relays them unchanged. See
  `connector/README.md` and `claw/docs/remote-agents.md`.
- A shared identity client in `@claw/utils`, built by API and Brain when
  `IDENTITY_CLIENT_ENABLED=true` (off by default; it authenticates a request only through the access-token
  credentials above, a connector's and an identity provider's). It does OIDC
  discovery and caches the issuer's JWKS, RFC 7662 token introspection (an active answer is cached for
  30 s, an inactive one for 5 s, concurrent lookups of one credential share one call), and an RFC 8693
  token exchange with a token cache. When the provider cannot be asked, a cached active answer keeps
  being served for up to 30 minutes (`IDENTITY_STALE_IF_ERROR_SECONDS`, counted in
  `claw_identity_stale_served_total`); anything else is a typed `IdentityUnavailableError` and is never
  read as "inactive". The chart takes an `identity:` block (client secret by `existingSecret`
  reference) and exports `claw_identity_*` metrics. See `claw/docs/identity-client.md`.
- A session can choose its own model. `POST /v1/sessions` accepts an optional `model`,
  `PATCH /v1/sessions/:id` accepts `model` (a string, or `null` to go back to the default) alone or
  beside `name`, and `GET /v1/sessions/:id` and the session list report it (`null` is the
  deployment's `DEFAULT_MODEL`). Every LLM call of the session's turns -- the loop, its sub-agents and
  compaction -- uses it, a change applies from the next turn (a message already parked behind a running
  turn is sent on the model the session has when it is sent on), and the key that pays is still the
  asking user's. The name is checked for shape only (non-empty, at most 128 characters,
  `[A-Za-z0-9._:/-]`): the gateway decides which models exist, and a name it refuses comes back as the
  gateway's error on the turn. `HITL_SUMMARY_MODEL` and the memory model are not affected. The column
  (`claw_sessions.model`) is added by the same idempotent start-up migration as the others.
- `HITL_SUMMARY_MODEL` names the model that writes an approval card's one-sentence summary, so a
  small, fast model can do it instead of the run's own reasoning model, which could not answer inside
  `HITL_SUMMARY_TIMEOUT_MS`. Unset keeps the run's own model. The call authenticates with the key the run
  itself uses (the asking user's, or the platform key in proxy mode), so the tokens are billed as the
  run's are. A model that key may not call (401/403/404) leaves the card without a summary and counts
  `claw_brain_approval_summary_model_refused_total`; it never falls back to another key.
- A `permissionRequest` now says in words what the call is, so an approval card
  can show something a person can judge instead of a raw request body:
  `tool_description` (the tool's own first sentence), `intent` (what the agent
  said just before the call) and `summary` (one plain sentence in the user's
  language, written by one small call on the run's own model, within
  `HITL_SUMMARY_TIMEOUT_MS`; `summary_by: "model"` marks it as machine-written).
  Credential-named arguments never reach that call. A timeout, an error or
  `HITL_SUMMARY_ENABLED=false` just omit the fields; approval semantics are
  unchanged and `input` is still sent as before.
- `approval.requested` notifications. When Brain holds a tool call for a person's decision (an MCP tool
  with `requires_approval`, a bash command a `bash_approval` rule matches, or `HITL_ENABLED`), the owner's
  subscriptions that list `approval.requested` in their `event_types` are sent a signed webhook: the usual
  fields plus `approval: {tool_use_id, tool, target, expires_at}`. `target` is the command (bash) or the
  tool's name and salient inputs, with credentials masked and cut to 300 characters; `expires_at` is when
  Brain stops waiting and refuses the call; a request that has already timed out when the event is
  consumed is not announced. The `event_id` is derived from (type, session, `tool_use_id`),
  so a repeated request is one row per subscription. The opt-in is the run notifications' (the session was
  created with `config.notify_on_finish: true`, or was started by a trigger); `NOTIFY_MIN_RUN_SECONDS` does
  not apply. A subscription that was created with the default `event_types` (the two run events) is not sent
  approvals: add the type with `PATCH /v1/notification-subscriptions/:id`, or pass it on create.
- `claw/examples/bash-approval/outbound-actions.json`, a `bash_approval` rule pack for actions that leave
  the sandbox: `git push` (force and delete forms labelled apart), `gh pr` / `release` / `repo` / `workflow`
  writes, `gh api` writes and implied POSTs, `kubectl` and `helm` writes, and a recursive `rm` unless
  every target is spelled out under `/workspace/`. See `claw/docs/bash-approval.md`.
- Deployment-level platform defaults: `PLATFORM_DEFAULTS_FILE` lists default skills
  (by marketplace tool id) and MCP servers mounted into every chat, behind
  `PROGRESSIVE_SKILLS_ENABLED` for skills. Default skills are listed by name and
  description only and written into the sandbox on first read. Off by default;
  see `claw/docs/platform-defaults.md`.

- `GET /v1/sessions/:id/changes`: what the session's sandbox has changed, computed live with git through
  Hands. It lists every git work tree under `/workspace` (two levels down, at most 20, and 200 files each, with
  `truncated` past a limit) with branch, short head, and for each changed file its status (`M` `A` `D` `R` `?`),
  additions and deletions (git's own numbers; untracked files counted by their lines; binary files `null`), and
  `?repo=<path>&file=<path>` returns one file's unified diff (64 KB at most; vendor tokens, Bearer headers, URL
  userinfo and the value after a credential-named variable, flag or field such as `DB_PASSWORD=` are masked). Creator only;
  another user's session is a 404 like a missing one. A sandbox that is not running (reclaimed, pending, not
  answering) is a `409 sandbox_not_running` and nothing is started to look at it. The repository and file in
  the patch form must be exactly what the live listing holds; git is given only those strings, quoted, after
  `--`, with literal pathspecs and without its optional index lock. See `claw/docs/sandbox-session-lifecycle.md`.

### Changed
- The turn recall reads at most `CLAW_MEMORY_MAX_ENTRIES` entries (pinned, then newest; past-review ones left out in the query) and shows
  an entry's body up to what a write may store (500 characters) instead of 400.
- Brain: a turn's MCP servers are connected side by side instead of one after another, and the connections are kept for the same
  user's next turn (new `clients/mcp-pool.ts`) instead of being opened from nothing (initialize, then tools/list) on every turn. A
  kept connection is keyed by the user, the server's name and a hash of its whole spec, credentials and headers included, so two
  users never share one and a changed credential is a new connection; a run without a user opens and closes its own as before.
  When its tools were last listed more than 30 s ago a turn lists them again beside it, without waiting (it is offered them as last
  listed), and a failed listing reopens the connection; a call answered 404 (session gone) is sent again on a new connection, a failure is answered from memory for 30 s, and a connection unused for
  `MCP_POOL_IDLE_MS` (default 600000) is closed. A turn waits at most `MCP_CONNECT_BUDGET_MS` (default 2000) for its servers: one
  not ready by then is left out of that turn (said to the model like an unreachable one, logged as `mcp_client.connect_deferred`)
  and keeps connecting, and the next turn offers it. `MCP_POOL_ENABLED=false` turns the pool off. The Streamable HTTP client no
  longer opens the standalone GET stream for server-initiated messages, which Brain never read; an SSE connection is not kept.
  One slow server (SaFE's, 4-6 s at times) had held every assistant turn's first word behind it.
- Brain: a streamed `say`'s text (`toolTextDelta`) that arrives inside the 400 ms interval is published when the interval ends,
  and whatever is still unpublished when the model's turn ends is published before the call runs. The last delta of a call is now
  always its whole text; a text written inside one interval had been a single delta of its first fragment.
- Assistant: a review the router hands to the user's chat (`handed_off`) is answered there in one message, by the chat that starts
  it: the router says nothing about it. From the handoff on, a `say` in that turn is refused (`handed_off`), and neither the turn's
  plain text nor a notice that it failed is delivered for it; the handoff record keeps the turn's `message_id` (new column on
  `claw_assistant_review_handoffs`). `POST /v1/assistant/reviews` and the restart route answer each created item's `review_only`, and
  `merge_needs_confirmation` when its merge waits for the acting user's own confirmation whatever their review mode, so a channel tells
  the person how the merge is made from what was started (`router-v12`).
- Assistant: a review handed to the user's chat merges as the reviewer's own review mode says, as a review asked of them in the chat
  does: it is no longer held for the reviewer's confirmation whatever their mode (`fully_auto` merges, `high_risk_confirm` asks for
  high-risk writes). A request that leaves `handoff_id` out is an ordinary request again: an earlier handoff of the same pull request no
  longer holds it or makes it review-only.
- The assistant router answers sooner, in the user's language, and names items the user can recognise (router prompt `router-v10`,
  read section `router-read-v5`, review prompt `router-v13`). `work_create` tells the user at once that the item started, with its
  number and title (a system message in Chinese or English, not counted against the say limit, sent with the item and the turn's
  message id; not in another language, where the router says it, nor in a turn that handed a review to the person's channel); its
  result says `announced`, and the router no longer repeats it. `say` also refuses an item number said without its title (`#6、#8`;
  `bare_item_number`, naming what to write instead; a pull request's, issue's, run's or another repository's number is not an
  item's, nor is the item the message is sent with) and a message plainly in another language than the turn's `[Reply language]`
  (`reply_language`): an answer to a Chinese message with no Chinese character in it once the user's item titles are set aside. The
  other way is left to the prompt: an English sentence may quote a Chinese title of anything, and a Japanese answer may be all kanji. A router turn whose model answered nothing (Brain's empty-turn failure, which is how a declined request
  arrives) is told to the user as a request it cannot help with, not as one that did not go through. Every router turn that answers
  the user logs `assistant.router_turn_timing` (first and final reply in ms from the message, replies, the system's own replies,
  items started). The prompt now has the router put a one-line acknowledgement beside its first lookups, make a step's lookups at
  once, start work a worker can find its way in (and send a request that fits an open item to it) and ask first only when a guess
  would act on the wrong target, make every write and all sandbox work an item, use
  work_recall for how far an item got and the memory and channel tools for what they are for, read GitHub only with its `github`
  tools, search a research question again in other words before answering with the best candidate, answer a failed lookup from
  another read or say it plainly (no longer by starting a work item), and never give the system's own failures as an answer.
- An assistant's worker turn starts opening its sandbox when the turn starts, beside its first model call, instead of on its
  first tool call: the API marks worker turns with the new `ExecuteRequest.sandbox_prestart`, and Brain honours it behind
  `BRAIN_SANDBOX_PRESTART` (chart `brain.sandboxPrestart`, default on) for a run that opens its sandbox lazily and whose tool list
  has a sandbox tool. The first tool that asks joins the open already under way. A turn that never asks gives the sandbox back by
  the ordinary ending: a ready one is parked for the session's next message (and its untouched workspace is not uploaded), one
  still being created is given up, its workload stopped and its PENDING entry reaped, before the turn reports. Router, observer
  and ordinary chat turns are unchanged. Brain also reads a provisioning workload's status every second for the first 20 s of
  the wait, then backs off to every 5 s, instead of every 5 s throughout; a run of 404s must still span 55 s before the
  workload is given up as gone.
- Assistant: the router's `say` refuses a message that shows the user internal text (a tool name, the `[work_event]` marker,
  an `item_id`, a run id, or an id of the UUID form the user did not write in the message the turn answers) with
  `internal_text`, and the router is told to name an item by its number and title (`router-v7`); a turn that ends in plain text
  with such text in it is answered with the system's notice instead of that text. A run's `tool_stats` (on
  `executionStats` and the run row) carries `first_ok_ms` / `last_ok_ms`: per tool, when its first and last good call ended, in
  ms from the start of the run's loop; an assistant turn's first and last `say` and whether it called `work_create` are read
  from there. Brain's new `SKILL_HINTS_IN_SYSTEM` (default off) puts a turn's skill and MCP server hints in the system message
  instead of after the user's message.
- Assistant: the router answers a question itself when a read-only tool can. With `CLAW_ASSISTANT_PLUGIN_ID` set (new; default 0,
  none), a router turn is given that plugin's MCP servers listed in
  `claw/packages/api/src/assistant/read-tools.ts`, cut to their read tools by name (`tools_allowlist`), and no skill, rule or write
  tool of it; its prompt (`router-read-v1`) says to answer such a question with those tools and to start a work item only for work
  that produces or changes something. A plugin named on the message gives the router no read tools: the list vouches only for
  servers the operator configured. A work item's worker runs with the message's plugin, else that one, on every turn (recorded on the item as
  `params.plugin_id`). A worker that only found something out reports `kind="answer"` (`worker-v2`): the item closes as `answered`
  and the router passes the answer on, with nothing to accept; an answer the router does not say is said by the silent sweep.
  Once a router turn has called one of its read tools, Brain refuses the assistant's acting tools for the rest of that turn
  (new `ExecuteRequest.read_taint`): the user's message covers what they wrote, not what the model read afterwards. A router or observer turn is marked `skip_platform_defaults` (new
  `ExecuteRequest` field), so Brain connects no default MCP server and lists no default skill after the message. The router's system
  prompt is now the same on every turn (`router-v6`): the item list, the review state and the memory entries go with the message,
  and its history is its last 40 to 59 turns from a start that moves every 20, so the provider's prompt cache keeps both.
- GitHub review: whether an `APPROVE` or a merge made with someone else's account waits for that person's
  confirmation is now decided by the reviewing model's `risk_judgement` (`high` holds, `low` lets it through the
  other gates), not by the rule pack (`claw/packages/api/src/github-review/risk.ts`, `assessRisk`; rule pack
  `2026-11-03.1`). The rules are given to the model as evidence (`risk.evidence` and `risk.hard_holds` in
  `gh_pr_get` and `gh_pr_risk`; what to hold for is in the `risk_judgement` description and the review instructions) and no longer hold on their own: a large change, an author
  outside the organisation (the person who asked is very often the author), a fork, another base branch, an
  interface or dependency change are for the model to weigh. Before, nearly every approval of an ordinary large
  pull request by a contributor was held. What still holds whatever the model says: the repository's own
  `.github/claw-review.yml` (or the same file under its earlier name) asking for it (`confirm_merge: always`, a `high_risk_paths`
  match) or not parsing; a change to `.github/workflows/`, `.github/actions/`, `.github/scripts/`, another CI
  definition, `CODEOWNERS` or that configuration file; a change to the instructions the reviewing model reads (a
  review skill, the root `AGENTS.md`, `.github/copilot-instructions.md`); a cut file list; rules that fail; and a missing or malformed judgement. The model's `risk_flags` hold as
  before (all of this under the default review mode; see the next entry for `fully_auto`). The held confirmation and the tool answer give the reasons in plain words, the model's own first.
  Delegation, author != acting user, CI, merge state, branch protection, the writes switch, the head-SHA binding
  and the audit are unchanged; the audit row keeps the evidence (`evidence: ...`). `gh_pr_risk` no longer
  answers `raised_by_reviewer`. An approval or a merge of a head commit whose earlier approval or merge still
  waits for the acting user, is being decided, was refused, or expired unanswered is held too, and approval and
  merge decisions of one acting user on one pull request take turns (`write_in_progress`). Review instructions
  that are a symlink to another file are no longer read. See `claw/docs/github-review.md` ("High risk").
- GitHub review: the acting user's own review mode decides what holds for every review and merge made with their
  account, whoever asked: `high_risk_confirm` (the default, also for a person who never set one) holds as above,
  `fully_auto` holds only what the repository itself requires (`confirm_merge: always`, a `high_risk_paths` match, a
  configuration that does not parse), a change to the instructions the reviewing model reads (compared between the
  base and head commits' trees, not from the file list, so a change hidden among thousands of files is seen; a tree
  GitHub cuts holds), a file list past GitHub's 3000 files (now read in full up to there, page by page against the
  session's request budget, instead of 500), and an earlier held,
  refused or unanswered write of the commit. It is kept in Claw
  (`claw_github_review_settings`, by user id, created on start) and read and set by the person themselves with
  `GET` / `PUT /v1/github-review/settings` (`{review_mode}`; the `PUT` needs the person's sign-in or an allowed
  service's exchange token). `delegation` still decides alone whether others may ask. The mode is in `gh_pr_get` and
  `gh_pr_risk`, in a new `claw_github_audit.review_mode` column, and a write made under `fully_auto` answers
  `review_mode_note`.
- `claw-connector`: two changes for an existing `agents.toml` that need no setting to take effect. A file with
  `allow_unsafe_modes = true` now also accepts an adapter's "will not ask for permission" warning for every agent without
  its own `approval`, so a session that used to be closed with `mode_not_enforced` now opens and is reported
  `unattended`; set `approval = "ask"` on an agent to keep refusing it. And a preset agent whose `safe_modes` or
  `ask_mode` names a mode the preset does not know to ask (for example `claude` with
  `safe_modes = ["default", "plan", "acceptEdits"]`) is now a configuration error, so `claw-connector run` does not
  start; remove the mode, or set `approval = "never"` on the agent (or `allow_unsafe_modes = true` in the file, for an
  agent that does not say `approval = "ask"`).
- Brain no longer fetches every plugin skill again on every turn. Downloaded skill
  files are held in memory (bounded by `SKILL_CACHE_MAX_BYTES`, 64 MiB by default,
  `0` turns it off) and reused while the skill is unchanged: a plugin skill is
  validated with one object-store listing per turn (per-object ETag and size, so
  an in-place upsert of the same version is picked up), a marketplace `tool_ids`
  skill by its record's `version` and `updated_at`. A turn that finds a plugin
  skill unchanged reads no object and reports no `download_skill` event for it.
- A turn of a session with plugin tools no longer starts a sandbox before its
  first model call unless the plugin has a hooks-type tool: plugin skill files
  are written into the sandbox on the first sandbox call that names `.skills`,
  so a turn that only calls MCP tools opens none. With
  `PROGRESSIVE_SKILLS_ENABLED`, plugin skills are listed by name and description
  like the platform defaults instead of being inlined.

### Removed
- The Python memory plane under `memory/` (`claw-memory-service` and `knowledge-worker`), its image build, Helm chart, release
  checks, CI suites and API docs. Claw's long-term memory has been the API's own store since the remote backend was frozen,
  no deployment runs either service, and the knowledge base it used to co-host now lives outside this repository. With it go
  `MEMORY_BACKEND` / `MEMORY_SERVICE_URL` (a deployment that still sets `MEMORY_BACKEND=remote` now gets the built-in store
  when `CLAW_MEMORY_ENABLED` is on, instead of memory being off) and the unused `claw/packages/api/src/memory/storage-client.ts`.
  The required `test` check now runs the remaining Python suite, `deploy/litellm/tests`.

### Security
- What the API stores of a conversation now has credentials masked before it is written: session events (`claw_session_events`,
  as the event consumer, the message route and the A2A route write them), conversation turns (`claw_conversation_turns`) and the
  words an assistant's router turn answers (`claw_assistant_messages`). The new `redactStoredText` / `redactStoredValue`
  (`@claw/utils`) add to `redactSecrets` a SaFE API key (`ak-...`), a short `Bearer` token with a digit in it, an armored private
  key, and a value written after a credential's name (`password=`, `"api_key": "..."`, `token: ...`), leaving code, placeholders and
  sentences alone (`password = getPassword()`, `password: string`, `${DB_PASSWORD}`, `"Enter your password"`). Identifier fields
  (`id`, `*_id`, `*Id`: `message_id`, `tool_use_id`, `actionId`, ...) holding one token are stored as they are, whatever their shape,
  since readers match stored rows on them (a 64-hex A2A `messageId` is not a credential). Only the stored copy
  is masked: the turn's prompt reaches Brain as written, and a router turn run again on the fallback model is given its prompt as the
  model first was when that prompt is the stored message. Later turns read their history from the masked rows. Rows written before
  this change are not rewritten.
- Claw works with a sandbox Router that runs with `--enable-auth`. With `SANDBOX_ROUTER_AUTH_ENABLED` on, every Hands
  request that goes through the Router's port proxy (`SANDBOX_HANDS_VIA_ROUTER`) presents the sandbox owner's platform key
  in `Authorization`: Brain's MCP client, health checks, shell records and the sweeper, and the API's changes view and
  sandbox census. Before, they carried only the Hands token, which such a Router answers with 401, so the Router could
  not authenticate while Hands was reached through it. Hands still reads its own token from `X-Hands-Token`; the Router
  strips `Authorization` before forwarding. With the setting off nothing changes. `deploy/deploy.sh` now sets
  `SANDBOX_ROUTER_AUTH_ENABLED` for Claw from the Sandbox it installs (`true` unless `--insecure-sandbox`).
- A session that acts as a user (`config.acting_as`, GitHub review on; its turns carry `withhold_sandbox_keys`) is no longer
  given the deployment's platform defaults (`PLATFORM_DEFAULTS_FILE`): no default MCP server and no default skill. The default
  servers are called with the requester's own key (`<SAFE_API_KEY>`), so a pull request's text that a review turn reads could
  drive their read tools as the requester and carry the result into the review. Such a turn now has only what its own request
  carries (the review tools the API puts there), whichever way it reaches Brain (a message, a queued turn, a task of a DAG,
  a sub-agent). Every other session is given the defaults as before. See `claw/docs/platform-defaults.md`.
- The same session is no longer given its requester's long-term memory, in either direction (`CLAW_MEMORY_ENABLED`, with the
  requester opted in): their memory entries and profile are not put in its prompt (nor the notice that memory is off),
  `save_memory` is not offered (Brain refuses a request marked `withhold_sandbox_keys` whatever `memory_enabled` says; a
  sub-agent starts from its parent's tools and has none), and a completion of such a session saves nothing it asked to save
  and extracts nothing from its conversation. A pull request's text that a review turn reads could otherwise get the
  requester's private memories quoted into a public review comment, or write a memory that steers all of their later
  ordinary sessions. A session whose row cannot be read counts as one that withholds: memory is not used, the turn is not
  failed. Every other session is unchanged. See `claw/docs/github-review.md`.
- `a2a_call` no longer accepts a URL, and no longer sends the user's LLM key or the platform key to a peer.
  The model used to be able to name any `http(s)://` address, and the call went out with the user's key (or,
  in safe mode, the platform key) as its `Authorization` bearer, so a prompt-injected model could send that key
  to any host or aim the call at an address inside the cluster. The tool now resolves only the peers an operator
  configured in `A2A_AGENTS` (a URL is refused with the configured names), a peer is sent only its own token
  (the variable its entry's `auth_env` names; none when it names none), a peer on a loopback or link-local
  address is refused unless its entry sets `allow_local`, and redirects are not followed. `A2A_AGENTS` also
  accepts a JSON array carrying those fields; the `name=url` list still works and sends no credential.
  `auth_env` must name a variable that starts with `A2A_PEER_TOKEN_`; an entry naming any other variable
  (for example `ANTHROPIC_API_KEY`) is refused at start-up and not registered, so a peer entry cannot be
  pointed at a deployment-wide secret.
  **Breaking:** a call that relied on passing a URL (for example to the API's own A2A endpoint,
  authenticated with the user's key) must now go through a configured peer with its own credential.
  See `claw/docs/agent-server-design.md`, "Outbound `a2a_call`".
- `redactSecrets` no longer takes quadratic time on a long line. The URL-credential pass rescanned a run of
  letters from every position in it when no `://` followed, so one line of 64 KB of letters held the event loop
  for about sixteen seconds in every caller (event redaction, previews, the new changes route). The scheme is now
  matched only where a run of scheme characters begins; the result for every input is unchanged.
- Credential redaction no longer treats every `user_env` / `session_env` value
  as a secret to cut out of transcripts, and no longer misses short or
  oddly-named ones. Values are selected by whether the variable **name** reads
  as a credential, hunted only when the value is distinctive enough that
  replacing it will not also delete ordinary words, and matched by **shape**
  (GitHub/GitLab/Slack/OpenAI/Hugging Face/AWS tokens, JWTs, URLs with inline
  credentials) regardless of the field they sit in. The name rule knows the
  spellings a real config file uses, not just the word `password`:
  `PGPASSWORD`, `MYSQL_PWD` and `SSH_PASSPHRASE` are each masked at their
  field, while the standalone `PWD` — the shell's working directory, present
  in every container — is not, so an absolute path is never cut out of a
  command.

  Credentials the run was **handed** (`llm_api_key`, `platform_key`,
  `backend_internal_token`) are hunted without consulting their shape at all.
  The shape rules exist to keep guesses from destroying ordinary text, and
  nothing is being guessed about a field that means exactly one thing — a real
  key ending in a date (`XkjQmzPlVbNrTqWd20240903`) is indistinguishable from
  an ordinary `snapshot20240903`, and only provenance separates them. Exact
  values are matched before the shape scan runs, so a composite credential
  cannot lose its recognizable half and strand the rest in the clear.

  **Still open — among other shapes, two are knowingly not caught in free
  text.** A purely alphabetic secret at any length and in any script
  (`XkjQmzPl`) and a word with digits on the end (`hunter2`) are both masked
  wherever they sit in a field, but an echo of either in free text — a log
  line, tool output — is left alone. The only rules that would catch them also
  catch ordinary prose: three attempts to tell a long word from a long token
  by its shape were each broken by ordinary English (`GitHub`,
  `internationalization`, `straightforwardly`), and a fourth read `A-Za-z` as
  the definition of a letter and so deleted `naïveté` and `конфигурация`.
  Letters — Unicode ones — are no longer judged at all. This pass is a
  blind substring replace over payloads that are replayed to the model: a
  false positive does not mask a secret, it deletes text from a conversation
  and the agent resumes without it. A missed secret is bounded and fixed by
  rotating the credential; a corrupted transcript is neither. These are
  examples rather than an inventory: each round of review found another
  ordinary string a heuristic had read as a key, so treat free text as
  unredacted. Do not put a secret in an env var the agent can print.

- A credential-named variable holding a *location* is no longer treated as
  holding a credential. `TOKEN_ENDPOINT=https://…/oauth/token` and
  `SSH_KEY_PATH=/home/user/.ssh/id_ed25519` are what an OAuth client and an SSH
  config are supposed to be called; collected for their names alone, both were
  cut out of every transcript line that named the endpoint or ran a command
  against the path. A URL carrying inline userinfo, a credential in a query
  parameter, and any documented vendor shape anywhere in the value all keep the
  value collected, and a value picked for its own shape is unaffected. That
  test now percent-decodes query values before judging them -- an ordinary
  `redirect_uri=https%3A%2F%2Fapp.example%2Fcb` reads as credential-shaped only
  because of its escaping -- and reads the URL FRAGMENT the same way it reads
  the query, so a callback URL carrying an implicit-flow `#access_token=…` is
  no longer mistaken for a plain location.

- Overlapping exact secrets are now replaced longest first. Whatever is
  replaced first rewrites the text the rest are searched in, so a platform key
  that is a prefix of a token derived from it used to leave the derived token's
  signed half in the clear.

- A compaction no longer leaves a stale cache-use timestamp reachable. The
  agent loop clears the timestamp and then publishes an event before it reaches
  its next checkpoint; a SIGTERM inside that await persisted the checkpoint
  written before the compaction, describing an entry that no longer existed.
  The clear is now reported to the runner on the line that performs it.

- The URI split used to decide whether a value is a location no longer
  backtracks quadratically on a long non-matching input (CodeQL
  `js/polynomial-redos`): the path alternative must begin with `/`, so exactly
  one split of any input is possible.

- `API_KEYS` and `ACCESS_TOKENS` are recognized as credentials. Only qualified
  compounds are: bare `keys` and `tokens` stay non-sensitive, because
  `input_tokens`, `max_tokens`, `foreign_keys` and their kin are counters and
  map keys that the UI renders.

- `LLM_DEBUG_RESPONSE_HEADERS` rejects credential-bearing header names and
  names that are not valid HTTP tokens, at boot rather than per request.

- Each workload can authenticate to NATS as its own least-privilege user
  instead of the single all-access `prod` account. Off until
  `NATS_PER_USER_WORKLOADS` names a component, so the fleet moves one at a
  time; `NATS_RETIRE_PROD=true` removes the all-access user once nothing is
  left on it, and refuses unless every built-in identity is deployed, adopted
  by its workload and accepted by the NATS server -- retirement is one-way, and
  a connection census cannot see a CronJob between sweeps. See
  `deploy/nats-values.yaml` for the allow-lists and for the census that decides
  about clients this repo does not deploy.
- Brain checkpoints can be sealed with AES-256-GCM
  (`brain.checkpointWriteVersion: 4` plus `secret.brainCheckpointKey`) instead
  of being rewritten by the observability redactor. Off by default, and readers
  accept both formats, so ship the reader to every pod first — `values.yaml`
  carries the preconditions and the rollback rule. Each sealed checkpoint is
  bound to the run that wrote it, which also closes a path where anyone able to
  write the KV bucket could have one run replay another's conversation.

### Fixed
- The assistant router speaks once per turn: a later `say` of a turn takes the place of the turn's first message instead of being a
  second one (`assistant.say` payload and `AssistantSay` event `replaces`, the first say's id, and `turn_message_id` on a router say's
  payload; matched through the delivery, so only with notifications on). A quick "查一下" is replaced by the answer, and a correction is
  the whole message again, never "更正上一条…" beside it. A channel that no longer has that message shows the new one on its own, and a
  turn that hands a review over carries only the last of them in `held_says`.
- Each thing that waits for the user (a write held for confirmation, a scheduled task's card, what a worker holds) is marked
  `told` in the router's state once a message the user can still see (not dropped, not replaced by a later say of its turn) named it
  (its ref) or, for a hold, was about its item under the hold's attention; the router brings it up on its own at most once, instead of ending every reply with the same reminder.
- The router compares a repeated question's answer with its last one and says what changed and why, and tells a requester they can
  stop a review they asked someone else to do (handed off or not) with `work_stop` and its item_id (router-v14, review router-v18).
- A user whose account may not create workloads in the workspace Claw starts their sandbox in (today: anyone not a member of
  the CPU workspace, the first time an assistant item or Teams message needs a sandbox) no longer sees SaFE's raw 403 body,
  with their internal user id and the platform error code, as `Sandbox failure (sandbox_create_failed): Create Hands failed: HTTP
  403 {...}`. The run now fails with `sandbox_workspace_forbidden` and a sentence naming the workspace and the next step (ask a
  SaFE administrator to add the account); the body stays in the Brain log. The refusal is terminal, and a lazy sandbox is not
  opened again in the same turn. `GET /v1/me` gains `sandbox.cpu` (`{ workspaceId, available, reason?: "no_access" }`) when
  `SANDBOX_CPU_NAMESPACE` is set, so a client can tell an account that has no CPU sandbox workspace before it is refused.
- A work item's worker whose item waits for a person (`needs_you`) or is `done` no longer keeps its sandbox for background work: past
  `WAITING_ITEM_SANDBOX_RELEASE_SECONDS` (API, default 900) of quiet with nothing queued, the orphan sweep stops it, and the next turn
  starts a fresh one. A review session's leftover test Postgres had held pool-cpu sandboxes for up to two hours behind held merges.
- Brain: deleting a session owned by a non-admin key (every ordinary user, and service identities such as `eval-identity`,
  `release-identity` and `service-identity`) no longer stops at `cleanup_incomplete_parked`. The session-scoped SaFE workload
  list named no workspace, which SaFE answers with 403 for any key that is not an admin's, so teardown read it as
  `mn.safe_lookup_failed`. When the unscoped list is refused with 403, teardown and the multi-node idle sweep now list in
  the workspace the session recorded (its `hands.<sid>` binding's `namespace`), one list per workspace when there are several;
  a key that may read the unscoped list (an admin's) keeps reaching every workspace.
- The assistant router sees each person a message names with their address and other handles beside their user id (`People in
  this message`), so it can pick one of two people with the same name from the reply that names them (`确认 Quinn, Reed (quinnr2)`).
- The sandbox's E2B file API takes an absolute path as that path. `files.write('/tmp/x')` wrote `<workspace>/tmp/x`, so a
  command reading `/tmp/x` found nothing, and a process `cwd` of `/tmp` ran in `<workspace>/tmp`. An unsealed sandbox's file calls
  run under the uid its commands get, so the mapping bounded nothing; they now follow E2B (absolute paths as given, relative ones
  under the workspace, responses name the absolute path). A sealed sandbox keeps its grant's workspace-rooted paths (`/in` is
  `<workspace>/in`), and a sealed path that would leave the workspace is refused with `permission_denied` "path escapes the
  sandbox root". Ships in the envd injector image.
- The GitHub list reads (`issue_search`, `pr_list`, `issue_list`, `repo_list`, `code_search`) answer the whole list a question
  asks for: `{ total_count, shown, complete, next_page?, items }`, pages of 50 by default (up to 100), and an answer of at most
  `GITHUB_LIST_MAX_CHARS` that Brain keeps whole (any other result is still cut to its head and tail at 6000 characters, which
  is how "my 22 open pull requests" was answered with about 15). `pr_list` takes `state: merged` (only merged ones, most
  recently merged first; "the 3 latest merged" was read in creation order and named one merged before another), orders
  `closed` by when each closed, and takes `author`. A search narrowed with `repo:`, `org:` or `user:` that GitHub refuses
  (422, for some fine-grained tokens) says to list the repository with `pr_list` or `issue_list` instead.
- A tool call whose result was the tool's own error is marked `is_error: true` on its `toolUsed` result event; its `status`
  is still `success`. A failed GitHub read was recorded as one that read something, and the evaluation counted it so.
- An app run cancelled while its sandbox is still being created, typically by its session being deleted seconds after
  the run was submitted, no longer leaves that sandbox running until its workload timeout. The run's signal now reaches
  the sandbox ensure: no create is sent once it has fired, and the wait for a workload that exists (one whose create was
  already under way included) ends at once. A wait cut short by a cancel, the deadline or a terminal row stops the
  workload; one cut short by a drain or a lost lease leaves it for the next holder.
  Before, the wait ran on until the workload was Running (minutes, for a queued one), and the finish that followed came
  after the run's lease had expired, was refused (`not_holder`) and stopped nothing. As a backstop, the sweeper now moves
  a run whose task was closed before the run reached `finishing` (`provisioning`, `starting`, `running`, `restarting`)
  to `finishing` once the task's lease has been gone, and the task closed, for `LEASE_LOST_GRACE_SEC`, so the existing
  finish-only dispatch stops its sandboxes and revokes its grant (`sweeper.abandoned_app_runs_to_finishing`); a finish
  that fails every one of its bounded hand-overs is left for an operator, as before.
- An assistant message no channel can carry is no longer silent: one stored with no notification subscription for its type is counted
  (`claw_assistant_say_unreachable_total{type}`) and logged as `assistant.say_unreachable` with the user and the item, once per user
  per clock hour across replicas. The silent sweep takes a message as told only when it was delivered or has an outbox row still queued
  and not failed, so a fallback stored while nothing could carry it no longer counts; once a subscription takes its type, the sweep sends it. A subscription
  created or changed to take `assistant.say` or `work_item.needs_you` is sent, once, the newest unreached message of each item that still
  needs its owner.
- A receiver's `410 Gone` drops that outbox row at once (`last_status = http_410`) and is not counted against the subscription, so a
  receiver that cannot reach one of a user's conversations no longer gets that user's subscription disabled.
- A leader lock held on a connection made before a failover this process noticed is lost (`LeadershipLostError`, the lease, the
  stall alarm): the demoted server may still answer it, but its lock fences nothing on the new primary.
- Session retention can no longer spend a place of the day that a user's own delete took: every session deletion takes one advisory
  lock, and retention asks the day's count again under it before each deletion.
- A revoked connector grant is refused within `CLAW_CONNECTOR_TOKEN_INTROSPECT_MAX_AGE_SECONDS` (default 5; was up to the identity
  client's 30-second cache). The identity client's `introspect` takes a per-call `maxAgeMs`.
- A database failover no longer leaves the API on the old primary, and no longer costs the assistant's replies. A
  switchover demotes the old primary in place, and a connection still on it answers every read and refuses every write
  (`25006`): `inTransaction` handed such a connection back to the pool after a clean rollback, to fail the next
  transaction too. The first failover error (`25006`, `57P01`-`57P03`, a `08` connection error or a dropped socket) now
  marks every connection opened before it stale (so does an idle connection the switchover terminates): idle ones are
  dropped as they are checked out, by any caller of either pool's `connect()` or `query()`, held ones as they are
  released. A new connection of either pool is handed out only once its server says it is not in recovery (asked once
  per connection), because for a few seconds the Service can route one to the demoted server, which refuses every write
  and grants advisory locks that fence nothing. A statement is sent once more on a new connection, after `PG_FAILOVER_RETRY_DELAY_MS` (default 1000), when
  running it twice is the same as running it once: Postgres refused it before it ran (`25006`, `57P03`), or it only
  reads. A transaction that says it may run twice is retried the same way, and also when its connection went before
  its `COMMIT` was sent; every way the assistant stores a message says so. A message whose `COMMIT` took effect but
  whose answer the failover lost (a `say`, the cap's notice, a system notice, a needs-you message) is looked up,
  announced and reported as stored; one not found then, or that cannot be looked up, is looked up again in the
  background over the next minute and announced once found (an error on the `COMMIT` proves nothing either way), and a
  `say` like that is reported as
  `say_outcome_unknown`, and the Router ends the turn with the words instead of saying them again (they are delivered
  only if the turn has not spoken). So the only `say` that faults is one that was not stored; it tells the Router the
  message was not delivered and to call `say` again. Delivering a Router turn's unsaid answer is tried three times
  before it is given up, instead of once.
- A reply the assistant's hourly cap (`CLAW_ASSISTANT_SAY_MAX_PER_HOUR`) refused is no longer dropped without a word.
  The model's `say` was refused, and so was delivering what it wrote instead, and the user heard nothing for as long as
  the cap held. The first refusal in an hour now tells the user, in their language, that replies are paused and to try
  again later (a notice in the system's words, not counted against the cap; at most one an hour, by the database's
  clock and under the user's say lock, so a client that keeps writing at the cap gets one notice and not one per
  message; a notice that failed to be stored is tried again in the background); the model is told the message was not delivered
  and not to call `say` again in the turn; and every refusal is counted in `claw_assistant_say_rate_limited_total`, by
  whether the user was sent the notice.
- `SESSION_RETENTION_BATCH` is now a daily limit across replicas: every replica runs the maintenance pass a minute
  after it boots, and each pass deleted a whole batch of its own, so a rollout of four replicas deleted four batches
  (16,535 sessions in an hour with a batch of 5000) and left the cleanup sweeper hours behind. Each hold of the
  retention lock now deletes at most the batch less the archived sessions deleted in the last 24 hours. The next
  day's pass, which starts 24 hours after the last and so a little before the last day's deletions leave that window,
  waits for them and deletes as they leave instead of ending with nothing deleted (which would have made it a batch
  every other day); it waits only when they start leaving within two hours, so a replica booted mid-day does not.
- Deleting a session that has no `hands.<sid>` binding and no key on its cleanup notification -- every session the
  retention pass deletes, and every sweeper replay of a delete that already finished -- is a finished teardown with
  nothing to address (`session.cleanup_nothing_addressable`), not `no_platform_key`. Claw holds no handle to anything
  such a session could own, and parking it did nothing, so each one only logged `session.cleanup_incomplete_parked`
  and counted `claw_brain_session_cleanup_incomplete_total` once per Brain replica, firing the sandbox-teardown alert.
  A binding without a key, or a KV store that cannot be read, is still reported as incomplete.
- The daily session retention no longer stalls for a day after a rolling update. A replica killed mid-pass could leave
  its idle Postgres backend, and the retention advisory lock on it, alive on the server for the OS keepalive's two hours,
  and every new replica skipped until the next day. API connections now set server-side TCP keepalives
  (`PG_TCP_KEEPALIVES_IDLE_S`, `PG_TCP_KEEPALIVES_INTERVAL_S`, `PG_TCP_KEEPALIVES_COUNT`, defaults 60/10/6), so such a
  backend and its locks go about two minutes after the peer, and a retention pass that finds the lock held asks again
  every `SESSION_RETENTION_LOCK_RETRY_MIN` minutes (default 10), up to twelve times.
- The purge of deleted sessions' rows (`SESSION_PURGE_DAYS`) removes rows again: choosing the sessions to purge was one
  query that Postgres planned as a scan of the whole events table, which hit the statement timeout on every pass
  (`session_retention.purge_pass_failed`). It now walks deleted sessions a page at a time, along a new index
  (`idx_sessions_deleted_walk`, built concurrently at startup), and asks each on its own, by index. And a retention pass
  no longer holds its lock past the stall alarm (`leader.hold_exceeded`): each hold stops after
  `SESSION_RETENTION_HOLD_BUDGET_SEC` seconds (default 300) and the pass continues in a new hold 30 seconds later, until
  the day's `SESSION_RETENTION_BATCH` is spent.
- An on-behalf review of a pull request that changes two or more `SKILL.md` files can approve again: Brain's
  skill-read guard (`BRAIN_BLOCK_SKILL_SUBAGENTS`) turned its second pass away, since that pass names the files the
  review read, and an approval needs the second pass. The guard no longer applies to a session that acts as a user
  (`withhold_sandbox_keys`); every other run keeps it.
- A session's queue is drained by one drain at a time (a lease on the session row, the new column
  `claw_sessions.pending_drain_until`, added on start). Two drains running together -- a turn's completion and the
  sweeper's, or two workers' reports waking an idle assistant a moment apart -- each started a turn: the second
  started the next queued message on top of the first, whose `say` was then refused as `turn_superseded`, or the same
  message again, which failed on a duplicate run id (`sweeper.orphaned_pending_drain_failed`). A message the owner
  sends while a queued one is being dispatched now waits for that dispatch and is queued behind it, instead of
  starting a turn the dispatch then took the session from. In the assistant's session the user's queued messages go
  before queued worker reports. `POST /v1/sessions/{id}/messages` on a busy session now also answers the `message_id`
  the queued message's turn will carry, and the assistant's `AssistantSay` session event names the turn that said it
  (`turn_message_id`).
- The review instructions that `gh_pr_get` returns (`review_instructions`) no longer open with a skill's frontmatter
  (`name: pr-review ...`), which sent the model looking for a skill that is not in its session and made it say so. The
  default instructions are the rules and steps alone, a repository skill's own frontmatter is left out too, and
  `examples/skills/pr-review/SKILL.md` is still a valid skill: it is the same text behind its frontmatter. The
  instructions also tell the model to answer in the language the person wrote in, in natural wording, with plain words
  ("approved", "merged", "commented", "waiting for your confirmation") instead of the names of tools or of their states
  such as `dry_run`, and to say that nothing happened on GitHub when writes are switched off. These answer rules, with
  the last `VERDICT:` line, are put in front of a repository's own review skill as well, not only in the default
  instructions. Tool names stay in the logs and the audit rows.
- Reading a skill no longer starts a sandbox. With `PROGRESSIVE_SKILLS_ENABLED`, the prompt told the model to open
  `/workspace/.skills/<name>/SKILL.md` with the `read` tool, which made Brain provision a sandbox for a file read:
  a turn that called an MCP tool and then needed the skill waited for a pod, and on a cluster that could not
  schedule one (all sandbox nodes unschedulable) the user watched a progress bar for minutes before Brain gave up
  after ~15 minutes. A skill is instructions for the model, so Brain now serves it: the listed skills are loaded
  with a new `load_skill` tool (`name`, optional `file`) from Brain's own staged copy, with no sandbox, and the
  prompt says so instead of giving a path to read. SKILL.md comes back with the skill's other files and the sandbox
  path its scripts run from. The sandbox is for running things: a skill's files, scripts included, are still
  written into it the first time a sandbox tool names `.skills`, so running a script starts a sandbox as before, and
  a model that reads a `.skills` path with `read` or `bash` still gets the file. `load_skill` is offered only when
  the prompt lists skills, is allowed in plan mode and for the `readonly` and `explore` sub-agents, and is subject
  to `tools_allowlist`: a run whose list does not name it (every list written before the tool existed) is not
  offered it, and gets the skill hint from before, which reads SKILL.md with `read` from the path on each line, as
  its skills were read until now; a list that names `load_skill` gets the sandbox-free load. It is in the default
  `HITL_AUTO_ALLOW`, so turning approval on does not start asking about every skill the model loads. A skill longer than the loop's 6000-character tool-result cap is not cut by it, which would
  have sent the model back to `read` or `bash` for the rest: `load_skill` returns a file in parts of up to 16000
  characters, each saying the `offset` of the next, and has a bound of its own that leaves a part and the skill's
  file list whole.
- A sandbox that cannot start is now told to the user early and ended early. While a sandbox is held up, either
  queued in the platform or admitted with nothing yet willing to run its pod, the turn's progress event says so
  as soon as the platform reports it, instead of one "Waiting in queue (position 0)" and then ten minutes of nothing
  (`log`, plus additive `waiting` = `queued` | `unscheduled` and `waitReason`: one line in our words, such as how many
  nodes cannot take the sandbox and why, never the platform's pool ids, namespaces, pod names or taint keys, which stay
  in the Brain log; the queue's own short phrases are repeated as written). A sandbox the platform admitted whose pod no node has taken and for which no node is being added,
  for `SANDBOX_UNSCHEDULABLE_TIMEOUT_SECONDS` (default 300, chart `secret.sandboxUnschedulableTimeoutSeconds`, `0` turns
  it off), now ends with the new reason `sandbox_unschedulable` saying what was observed, and its workload is stopped;
  before, it was waited on for the whole of `SANDBOX_START_TIMEOUT_SECONDS` (15 minutes) once the platform called it
  NotReady, and for `SANDBOX_PENDING_TIMEOUT_SECONDS` (3 hours) while it called it Pending. The platform's own message
  on such a pod ("0/7 nodes are available ...", "pod didn't trigger scale-up ...") says why it is stuck and does not
  exempt it; a scale-up the platform reports as triggered, or a message it has not said before, restarts the clock.
  A sandbox still in the platform's queue, one with a scale-up under way and one that is pulling an image keep their
  existing, longer limits, and multi-node clusters and hosted applications are unchanged. When opening a
  run's sandbox ends on `sandbox_unschedulable`, `sandbox_start_timeout` or `sandbox_pending_timeout`, the run no longer
  provisions another for the rest of that turn (the model used to read a bare "did not become ready", call the tool
  again, and make the user wait the whole time twice): the tool error tells the model the sandbox is unavailable and to
  report the reason to the user, a further attempt is refused with the same error, and the workload the failed open left
  is stopped and its binding reaped even though the run goes on.
- The assistant's Router (behind `CLAW_ASSISTANT_ENABLED`) could not act on the items it was shown. Its list and a
  worker's report named an item only as `#3` while the tools took only the item's id, so in an evaluation against a
  real model a follow-up or a stop was refused as `item_not_found` three times in four. `say`, `work_send`,
  `work_stop` and `work_recall` now take the item's `item_id` or its number (`#3`, `3`) among the caller's own items
  (a number is per user, and another user's item is still not found), both are shown in the list and in a report's
  header, and a reference that names nothing is refused as `item_not_found`, `invalid_item_ref` or
  `ambiguous_item_ref`. The Router is told to call `work_create`, `work_send` and `work_stop` without a `say` in the
  same step and to speak after their results, so it no longer announces what a refused call did not do. The message
  it is answering is followed by a `[Reply language: X]` line (Chinese, Japanese, Korean or English, read from the
  user's own words with what they quote left out, or from their last ones when a worker's report woke it; a message
  in another language gets no line, and only one with no wording of its own, such as `ok`, `retry #2` or `done` (at most
  one Latin word, and no letter of another script), looks back;
  only the first and last 2000 characters of a long message are read, so a message of megabytes costs what a short
  one does), so item titles in another language no longer decide the language of a reply. The line is on the request only: the
  conversation turn written when the run completes holds the user's words from the run row, as they were sent. A
  turn that ends with plain text and no `say`, which reached nobody, has its text delivered as a `say`. The
  evaluation in `claw/packages/api/test/e2e/assistant-router-eval.ts` measures all of this against a real model.
- A caller authenticated by an identity provider's access token (`CLAW_IDENTITY_TOKEN_AUTH_ENABLED`) now has
  the platform key and the virtual key SaFE holds for the token's subject, in the SaFE deployment mode. SaFE is never
  shown the person's token: the API exchanges it at the provider (RFC 8693 service delegation, subject token type
  access token) for a token for SaFE's audience that names the API as the party acting for the person
  (`CLAW_IDENTITY_TOKEN_DELEGATION_AUDIENCE` and `_SCOPE`, default `primus-safe` and `safe.api`), and asks SaFE's
  `POST /api/v1/auth/verify` with that, only for a token it has already accepted and that carries no actor. Only keys
  for the token's own `sub` are used, and the answer is kept per person for at most the life the delegated token has
  left, not per token and not for a fixed time. Before, such a caller had no model key (a turn failed with "Could not
  resolve authentication method"), no key to create a sandbox with, and `GET /v1/me` answered 401. A SaFE that does
  not accept the delegated token, or a provider that refuses the exchange, leaves the caller without keys; one that
  cannot be reached, or answers 200 with something that is not an answer, is a 503. The provider's refusal of one subject token (`invalid_grant`: that device's grant is signed out, or the token has expired inside the clock tolerance) is kept for that token alone for 30 seconds, so the person's other tokens still get keys; only a refusal about the API's own client (`unauthorized_client`, `invalid_target`, `invalid_scope`) is kept per person. The MCP models tool no longer forwards such a caller's token to SaFE (it sends the platform key). A SaFE 5xx is no longer remembered as a failed verification of a cookie or key for 30
  seconds. See `claw/docs/identity-client.md`.
- A sandbox rebuilt from the workspace snapshot is still a git repository. `.git` was on the
  snapshot's exclude list, so after the idle window the files came back and the history did not,
  and every commit that had not been pushed was lost while the conversation still remembered
  making it. `.git` is now snapshotted (S3 and the shared disk alike) except git's own transient
  files (`*.lock`, `tmp_*` under `.git/objects`); `node_modules` and the rest of the list stay
  excluded. A repository is carried whole or not at all: one over `WORKSPACE_GIT_MAX_BYTES`
  (default 300 MiB) or `WORKSPACE_GIT_MAX_FILES` (default 2000, since the upload is one request
  per file) is left out, and the run emits a `workspace_git_skipped` sandbox event that names it.
  A workspace's repositories are also bounded together (`WORKSPACE_GIT_TOTAL_MAX_BYTES`, 1 GiB, and
  `WORKSPACE_GIT_TOTAL_MAX_FILES`, 10000; the largest go first), and both snapshot destinations
  emit the event, once per change of which repositories were left out and why. A repository left
  out of a sync (over a bound, or one the sandbox cannot measure within
  `WORKSPACE_GIT_PROBE_TIMEOUT_SEC`, default 60; 8 on a SIGTERM sync) keeps the copy the last
  snapshot held: S3 does not prune its objects, and the shared-disk sync carries it forward. The
  rest of the workspace is still saved and S3 keeps its upload delta. A `find` that only met an
  unreadable directory no longer counts as an unfinished measurement. `WORKSPACE_GIT_MAX_BYTES=0` restores the old behaviour. A restore recreates the
  empty `refs/` and `objects/` directories an object store cannot hold, the file list and zip
  download hide `.git`, per-message archives do not copy it, and the resume hint no longer tells
  the model its commits are gone.
- A session no longer becomes unusable after a turn that called a tool whose name
  reads as a credential field (for example `mcp__*__apikey_*`). Brain's redactor
  replaced such a tool's whole `argumentsDetail` entry with the string
  `"<redacted>"`; that string was stored with the turn and replayed to the model as
  the call's input, the model endpoint answered 400 ("function.arguments must be a
  JSON object") to the whole request, and every later turn of the session failed
  the same way within two seconds. The entry now stays an object with every value
  still masked; `reconstructHistory` turns any stored non-object input (including
  rows already written) into one; both model providers send object inputs on the
  wire and store streamed calls whose arguments decode to `[]` or `null` as
  objects; and a 400 of that kind repairs the history and retries once
  (`claw_brain_llm_tool_args_rejected_total`, `claw_brain_llm_tool_input_repaired_total`).
- `deploy/upgrade.sh` no longer drops `PG_SSL_NO_VERIFY`. Only `deploy.sh`
  read it, so the first upgrade of a deployment installed with it re-rendered
  the API at verify-full, and against a PGO-managed database every new API pod
  failed its TLS handshake. It is now recorded in `values.<ns>.env` like the
  other operator knobs and forwarded on every render.
- A sandbox that never came up is no longer recorded as `agent_error`, and is no
  longer retried. Under lazy sandbox creation the provisioning give-up reaches the
  task runner wrapped in `SandboxAttachError`, and the runner matched the give-up by
  its class alone: the run failed as `agent_error` instead of its provisioning code
  (`sandbox_workload_terminal`, `sandbox_gone`, ...), and a give-up whose message
  named a retryable status was naked back into the queue it had just given up on.
  The runner now finds the give-up anywhere in the cause chain.
- Parking a session whose hands handle was deleted no longer fails and retries
  every sweep. NATS KV answers `get` on a deleted key with its delete marker, a
  empty value, and `parkHandsHandle` parsed it as a handle ("Unexpected end of
  JSON input") while `parkHandsAfterRun` skipped it as unreadable. Both now read a
  delete or purge marker as `gone`.
- `GET /v1/runs` no longer answers 500 when a query parameter is given twice.
  A repeated key parses to an array, and the handler read every parameter as a
  string, so `?ids=a&ids=b` — and the same for `state` and `since` — reached a
  `TypeError` and reported the server as broken rather than the request. Any
  repeated parameter is now a 400 (`repeated_query_parameter`).
- The prompt-cache loss counter no longer misses the turn after a NATS
  redelivery, no longer reports the anchor breakpoint's fixed distance as a
  broken marker chain, no longer claims the provider reported cache fields it
  did not, and compares gaps against the TTL the deployment configured rather
  than a hardcoded five minutes. Its metric labels are now `over_ttl` /
  `under_ttl`. A SIGTERM arriving inside a turn's tool batch now persists that
  turn's cache-use timestamp rather than the previous turn boundary's, so a
  resumed run does not read a long-running tool call as an expired cache
  entry. Three ways that timestamp still went wrong are closed with it: a
  resumed run's first new tool batch had no checkpoint of its own to carry the
  timestamp and dropped it, a run that never opened a sandbox wrote no SIGTERM
  checkpoint at all because the KV write was gated on having one, and a
  context compaction discarded the cache entry without the runner hearing about
  it, so a SIGTERM wrote the pre-compaction timestamp back and the resumed run
  reported a cache loss that had not happened. A run SIGTERMed during its
  **first** tool batch still writes no checkpoint at all — that case resumes
  with no timestamp, which reads as "no evidence", the detector's
  under-reporting default.
- Checkpoints are no longer written through the redactor that masks events, so
  a resumed run replays what was actually sent. History already in
  `claw_conversation_turns` keeps its `<redacted>` markers; that path is
  unchanged here.
- `upgrade.sh` no longer strips security settings it did not know about.
  `render_chart` rendered with chart defaults for anything a caller did not
  pass, so an upgrade removed the checkpoint key, reset the checkpoint format
  and dropped the per-workload NATS credentials — on a fleet already writing
  sealed checkpoints, that is data loss rather than a rollback.

- Prompt-cache token accounting on the OpenAI path. An OpenAI-shaped
  `prompt_tokens` already contains the cached portion, where Anthropic's
  `input_tokens` is only the uncached remainder; the OpenAI provider passed the
  inclusive number through as `input_tokens` while also reporting the cached
  portion separately, so every consumer that adds the cache fields back on
  counted those tokens twice. A cache hit ratio computed as
  `cache_read / (input + cache_read + cache_create)` therefore asymptoted to
  0.5 as caching improved — observed at ~0.49 on a fleet whose cache was in
  fact working at ~96%. `input_tokens` is now normalized to the uncached
  remainder on both paths.

### Changed
- `secret.yaml` gains `LLM_DEBUG_RESPONSE_HEADERS` (empty by default). It
  changes the rendered secret's checksum, so the first upgrade carrying it
  **rolls api and brain once** even though the value does nothing yet.
- The LiteLLM deploy wrapper no longer passes the master key and database URL to
  Helm when `secrets.existingSecret` is set, so they stay out of the release
  values. Revisions written before this change still hold them; see
  "Credentials already in the release history" in `deploy/litellm/README.md`.

- **Affects existing dashboards and alerts.** The `provider` label and the
  OpenAI-path token-accounting fix in this release both alter series already
  being scraped, and both take effect the moment a Brain pod restarts: the
  label splits every existing series in three of the cache metrics, and the
  accounting fix steps `kind="input"` down to the uncached remainder. Queries
  that `sum()` before dividing keep working and simply become correct;
  anything matching an exact label set, or comparing across the upgrade
  boundary, needs revisiting. There is no setting that restores the old
  numbers — they were wrong.

### Added

- Outbound run notifications, off by default (`CLAW_NOTIFICATIONS_ENABLED`).
  A user subscribes an https URL through `/v1/notification-subscriptions` and
  receives `run.completed` / `run.failed` events for runs started by a trigger
  and for runs that took at least `NOTIFY_MIN_RUN_SECONDS` (default 60) in a
  session created with `config.notify_on_finish: true` (sessions without it
  are never announced as long runs). Events
  go through a database outbox with retry, a stable `event_id` for receiver-side
  dedup, and an HMAC-SHA256 signature over `<timestamp>.<body>`
  (`X-Claw-Timestamp`, `X-Claw-Signature`, `X-Claw-Event-Id`). Subscription URLs
  must be https and must not resolve to a private address unless the host is in
  `NOTIFY_WEBHOOK_ALLOWED_HOSTS`.
- `terminal.failure_reason` on `GET /v1/runs`: Claw's own code for how the run
  failed. `class` and `kill_reason` report a run whose sandbox never became usable
  as `failed` / `""`, exactly like an agent that ran and broke; the provisioning
  codes listed in `claw/docs/run-api.md` are what tell a dispatcher that nothing
  executed.
- `run_id` on the responses that start a run, so a caller can read back the run
  it just began. `POST /v1/sessions` with a `message` reports it at
  `data.message.run_id`, and `POST /v1/sessions/{id}/messages` at the top level
  when the message is dispatched rather than queued. Both previously returned
  only a session ID and a message ID, neither of which names a run: a session
  owns many runs, so a caller polling `/v1/runs` had to guess which entry was
  its own. A message accepted while the session is busy still answers
  `{"queued": true}` with no `run_id` — its run row is opened later, when the
  queue drains — and `POST /v1/sessions` without a `message` starts no run and
  reports none. Additive; no existing field changed.
- `session_id` on every `/v1/runs` result, and a `?session_ids=` filter for
  enumerating the runs of one or more sessions. This is a collection filter for
  discovery and reconciliation, not a second way of naming a run: it returns
  every run a session owns, so `requested` counts sessions asked about rather
  than runs to expect back. At most 350 session IDs and 1000 returned runs per
  call, each refused (`too_many_ids`, `too_many_runs`) rather than trimmed.
  See [`claw/docs/run-api.md`](claw/docs/run-api.md).
- Initial public release of PrimusClaw: the Claw agent harness (`claw/`), the
  Agent Sandbox control-plane fork (`sandbox/`), the long-term memory plane
  (`memory/`), and the whole-stack installer.
- Deployment-level sandbox lifetime settings: `brain.sessionTimeout` and
  `brain.maxSessionDuration` in the Claw chart, set at install time with
  `AGENT_SANDBOX_SESSION_TIMEOUT` / `AGENT_SANDBOX_MAX_SESSION_DURATION`.
  Both take Go durations (`6h`, `48h`). Both are persisted to
  `deploy/values.<namespace>.env`, so an upgrade re-renders with the value the
  install chose. Leaving them unset changes nothing: the sandbox template's own
  values, and then the built-in fallbacks (`15m` idle, `24h` lifetime), still
  apply.
- An `IdleReclaimRequested` Kubernetes Event on the Sandbox, recording the idle
  timeout a reclaim was measured against and the last activity it saw, so a
  operator can tell an idle reclaim from any other deletion after the fact.
- A `provider` label (`anthropic` | `openai`) on `claw_brain_llm_tokens_total`,
  `claw_brain_llm_cache_turns_total` and `claw_brain_llm_cache_write_tokens_total`.
  What a wire protocol can observe differs — the self-hosted OpenAI-shaped
  backend reports no cache writes at all, and no TTL breakdown — so a fleet
  that speaks both, during a rollout or after a backend switch, previously
  summed measurements together with blind spots and gave the reader no way to
  notice.
  The Brain dashboard's "Prompt Cache Hit Ratio" panel gained a per-provider
  token series so the split is visible, and its description now names the
  arithmetic signature of the failure the label exists to catch.

<!--
Template for the next release. Drop the sections that do not apply.

## [x.y.z] - YYYY-MM-DD

### Added
### Changed
### Deprecated
### Removed
### Fixed
### Security

Call out anything that changes behaviour for an existing deployment under
**Changed**, with the setting that restores the old behaviour where one exists.
Feature flags that default off are the usual case — see CLAW_MEMORY_ENABLED and
CLAW_SKILL_EVOLUTION_ENABLED in claw/.env.example for the pattern.
-->
