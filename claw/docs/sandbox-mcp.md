# Agent Sandbox MCP Server

The Agent Sandbox MCP server offers the operations of `PrimusClaw/sandbox` as MCP tools. The description of every tool states what it does and who may call it. The Router enforces the access rules.

The server is in `claw/packages/api/src/sandbox-mcp/`. `PHASE_ONE_TOOLS` in `tools.ts` lists the tools it registers.

## Transports

### Streamable HTTP

`@claw/api` serves `/sandbox/mcp`. The caller authenticates to the API as on its other routes, and the Router is sent the SaFE API key of the verified caller.

| Variable | Description |
| :--- | :--- |
| `SANDBOX_ADMIN_URL` | Base URL of the in-cluster Agent Sandbox Router. Chart value `secret.sandboxAdminUrl`; the installers set it from `SANDBOX_NAMESPACE` |
| `SANDBOX_ROUTER_AUTH_ENABLED` | `true` when the Router runs with `--enable-auth`. The endpoint answers `503` otherwise |

Before it serves, the endpoint asks the Router for `/v1/health` without a credential and answers `503 sandbox_mcp_unavailable` unless the Router refuses with `401`. The probe runs again for every request, so a Router that stops refusing callers is not served from an earlier answer. The probe and the tool request may reach different Router replicas: while the replicas are switched to `--enable-auth`, a request can reach a replica that does not authenticate callers, and the sandbox owner check is not applied there. The endpoint is served without this gap once every replica runs with `--enable-auth`.

A caller without a SaFE API key gets `503 router_credentials_unavailable`.

### Stdio

| Variable | Required | Description |
| :--- | :--- | :--- |
| `SANDBOX_BASE_URL` | Yes | Base URL of the Agent Sandbox Router |
| `SANDBOX_API_KEY` | No | Platform API key (`ak-...`) or sandbox key (`e2b_...`) |

```json
{
  "mcpServers": {
    "agent-sandbox": {
      "command": "npx",
      "args": ["tsx", "packages/api/src/sandbox-mcp/stdio.ts"],
      "cwd": "/path/to/PrimusClaw/claw",
      "env": {
        "SANDBOX_BASE_URL": "http://agent-sandbox-router.agent-sandbox-system.svc.cluster.local:8080",
        "SANDBOX_API_KEY": "ak-xxxx"
      }
    }
  }
}
```

The policy, quota and diagnostics tools use `/v1` routes, which the public Ingress does not serve. They need the in-cluster Router Service.

## Tools

Read tools carry `readOnlyHint: true`. Tools that remove or replace something carry `destructiveHint: true`. The MCP client asks the user for confirmation; the server does not. Brain holds every write for approval, whatever name the server has in `mcpServers`, when the entry's `url` ends in `/sandbox/mcp`, under any ingress prefix. A stdio entry has no `url`: name it `agent-sandbox`, or set `requires_approval` on it, otherwise its writes are not held. Brain masks environment values, `run` step scripts, container commands and Dockerfile text in approval cards, logs and events, and in the logged and evented copies of template and owner-policy answers. It recognizes the server by the same `url` rule or by the name `agent-sandbox`. The answer returned to the model is not masked. A plaintext checkpoint (`CHECKPOINT_WRITE_VERSION=3`) stores the masked copies, so a run resumed from one reads those; a sealed checkpoint (version 4) stores the originals.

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

Each tool takes an optional `workspace`. A quota applies to later creates and extensions; running sandboxes are kept. The fields and their inheritance are in `sandbox/docs/E2B.md`, "Quotas" and "Managing quotas".

### Diagnostics

| Tool | Endpoint in the sandbox | Access |
| :--- | :--- | :--- |
| `sandbox_health` | `GET /health` | Sandbox owner or `system-admin` |
| `sandbox_gpu_status` | `GET /api/gpu/status` | Sandbox owner or `system-admin` |
| `sandbox_jobs_status` | `GET /api/jobs` | Sandbox owner or `system-admin` |

A sandbox created by a sandbox key is served only to a `system-admin` on these routes.
