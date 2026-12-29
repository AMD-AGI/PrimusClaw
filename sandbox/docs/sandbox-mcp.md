# Agent Sandbox MCP Server

The Agent Sandbox MCP server offers the operations of the Sandbox Router as MCP tools. The description of every tool states what it does and who may call it. The Router enforces the access rules.

The server is served by the Router at `/sandbox/mcp`. Its code is in `sandbox/pkg/router/mcp.go`; the tools are listed in `sandbox/pkg/router/mcp_tools.json`.

## Transport

The server speaks Streamable HTTP with stateless JSON-RPC 2.0: each client message is a `POST` to `/sandbox/mcp`, answered with one JSON response. Notifications are answered with `202` and no body. Batch requests are refused.

The server negotiates protocol versions `2025-06-18`, `2025-03-26` and `2024-11-05`. `initialize` answers with the version the client asks for when it is one of these, and with `2025-06-18` otherwise.

A `tools/call` whose `params._meta.progressToken` is set and whose `Accept` header includes `text/event-stream` is answered as an event stream. The stream carries a `notifications/progress` message every 20 seconds while the call runs, and then the result.

## Authentication

The Router must run with `--enable-auth`. Without it the endpoint answers `503` with the code `sandbox_mcp_unavailable`.

The request carries a platform API key (`ak-...`) or access token, or a sandbox key (`e2b_...`), in `Authorization: Bearer` or in `X-API-KEY`. When both headers are set, the bearer token is used. The identity provider checks a platform credential. The grant records of the Router's cluster check an `e2b_` key. A request without an accepted credential is answered `401`.

A tool call runs the route it names inside the Router and forwards only the credential that was checked, as a bearer token. The route applies its own access rules, so a tool allows exactly what its REST route allows. The Router does not take identity headers from the MCP client.

A call whose upstream answer ends before it is complete returns an error result.

## Clients

Connect an MCP client to the Router's URL with the path `/sandbox/mcp`. In-cluster that is the Router Service, for example `http://agent-sandbox-router.agent-sandbox-system.svc.cluster.local:8080/sandbox/mcp`. From outside the cluster, port-forward the Service:

```bash
kubectl -n agent-sandbox-system port-forward svc/agent-sandbox-router 8080:8080
```

The Ingresses of the Helm chart do not route `/sandbox/mcp`. Access through an Ingress needs a separately configured rule for that path. Such a rule exposes every tool, including the policy and quota tools.

Read tools carry `readOnlyHint: true`. Tools that remove or replace something carry `destructiveHint: true`. The MCP client asks the user for confirmation; the server does not.

Clients that hold writes for approval may identify this server by the URL path `/sandbox/mcp`, under any prefix, or by the name `agent-sandbox`.

Tool calls run inside the Router, so the routes a tool uses need no Ingress path of their own.

## Tools

The server lists 29 tools.

### Sandboxes

| Tool | Endpoint | Access |
| :--- | :--- | :--- |
| `sandbox_create` | `POST /sandboxes` | Platform API key, or sandbox key within its limits |
| `sandbox_list` | `GET /ext/v1/sandboxes` | The caller's sandboxes; `allUsers` for `system-admin` and `system-admin-readonly` |
| `sandbox_get` | `GET /ext/v1/sandboxes/{id}` | Sandbox owner, `system-admin`, or the creating sandbox key |
| `sandbox_set_timeout` | `POST /sandboxes/{id}/timeout` | Sandbox owner, `system-admin`, or the creating sandbox key |
| `sandbox_kill` | `DELETE /sandboxes/{id}` | Sandbox owner, `system-admin`, or the creating sandbox key |

`sandbox_create` returns while the sandbox is pending. `sandbox_get` reports its state, why it is pending and why it ended. `sandbox_create` sends an `Idempotency-Key` taken from its required `idempotencyKey` argument, so a repeated create returns the first sandbox. The key must be 1 to 255 characters of a-z, 0-9, or -; it is returned as `idempotencyKey`. The answer leaves out `envdAccessToken` and `sshPrivateKey` and names them in `omittedCredentials`. The user gets them by repeating the create over the REST API with the same `Idempotency-Key` and a body equal to the one the tool sent: the create's arguments, with `metadata` holding `agent-sandbox.io/async: "true"` and, when a workspace was given, `agent-sandbox.io/workspace`. The image and resources of a sandbox are set at its create.

### Templates

| Tool | Endpoint | Access |
| :--- | :--- | :--- |
| `template_create` | `POST /ext/v1/templates` | Platform API key; public templates and restricted fields need `system-admin` |
| `template_list` | `GET /ext/v1/templates` | Own and public templates; all for `system-admin` and `system-admin-readonly` |
| `template_get` | `GET /ext/v1/templates/{namespace}/{name}` | Own and public templates; all for `system-admin` and `system-admin-readonly` |
| `template_update` | `PUT /ext/v1/templates/{namespace}/{name}` | Template owner; `system-admin` for public and other users' templates |
| `template_delete` | `DELETE /ext/v1/templates/{namespace}/{name}` | Template owner; `system-admin` for public and other users' templates |

`template_update` replaces the whole spec.

### Sandbox keys

| Tool | Endpoint | Access |
| :--- | :--- | :--- |
| `sandbox_key_create` | `POST /ext/v1/keys` | Platform API key (`ak-...`); caller must belong to the target workspace |
| `sandbox_key_list` | `GET /ext/v1/keys` | Platform API key (`ak-...`) |
| `sandbox_key_revoke` | `DELETE /ext/v1/keys/{keyId}` | Platform API key (`ak-...`) of the key owner |
| `sandbox_key_list_sandboxes` | `GET /ext/v1/keys/{keyId}/sandboxes` | Platform API key (`ak-...`) of the key owner |
| `sandbox_key_kill_sandbox` | `DELETE /ext/v1/keys/{keyId}/sandboxes/{sandboxId}` | Platform API key (`ak-...`) of the key owner |

`sandbox_key_create` takes an optional `templates` list of 1 to 16 template IDs. A key issued with `templates` can only create sandboxes from those templates; any other template ID is rejected with `403 template_not_allowed`. `sandbox_key_list` returns the bound templates of each key.

### Egress policy

| Tool | Endpoint | Access |
| :--- | :--- | :--- |
| `sandbox_get_network` | `GET /ext/v1/sandboxes/{id}/network` | Sandbox owner, `system-admin`, or the creating sandbox key |
| `sandbox_set_network` | `PUT /ext/v1/sandboxes/{id}/network` | Same; an `llm-only` sandbox key cannot set `default` |

The policy is `llm-only` or `default`. The template of the sandbox needs `egressControl: true`.

### Policy templates

| Tool | Endpoint | Access |
| :--- | :--- | :--- |
| `admin_owner_policy_list` | `GET /v1/admin/owner-policy/templates` | `system-admin` |
| `admin_owner_policy_get` | `GET /v1/admin/owner-policy/templates/{name}` | `system-admin` |
| `admin_owner_policy_put` | `PUT /v1/admin/owner-policy/templates/{name}` | `system-admin` |
| `admin_owner_policy_delete` | `DELETE /v1/admin/owner-policy/templates/{name}` | `system-admin` |

### User quotas

| Tool | Endpoint | Access |
| :--- | :--- | :--- |
| `admin_user_quota_get` | `GET /v1/admin/owner-policy/owners/{userId}` | `system-admin` |
| `admin_user_quota_put` | `PUT /v1/admin/owner-policy/owners/{userId}` | `system-admin` |
| `admin_user_quota_delete` | `DELETE /v1/admin/owner-policy/owners/{userId}` | `system-admin` |
| `admin_default_quota_get` | `GET /v1/admin/owner-policy/default` | `system-admin` |
| `admin_default_quota_put` | `PUT /v1/admin/owner-policy/default` | `system-admin` |

Each tool takes an optional `workspace`. A quota applies to later creates and extensions; running sandboxes are kept. A quota set names at least one field; a field left out is inherited. The fields and their inheritance are in `sandbox/docs/E2B.md`, "Quotas" and "Managing quotas".

### Diagnostics

| Tool | Endpoint in the sandbox | Access |
| :--- | :--- | :--- |
| `sandbox_health` | `GET /health` | Sandbox owner or `system-admin` |
| `sandbox_gpu_status` | `GET /api/gpu/status` | Sandbox owner or `system-admin` |
| `sandbox_jobs_status` | `GET /api/jobs` | Sandbox owner or `system-admin` |

A sandbox created by a sandbox key is served only to a `system-admin` on these routes.
