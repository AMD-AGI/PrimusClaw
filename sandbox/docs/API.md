# Agent Sandbox API

All traffic enters through the **Router** gateway under `/v1`. Two planes:

- **Management API** — templates and sandbox lifecycle. Reverse-proxied to the Workload Manager (`pkg/router/server.go`).
- **Sandbox API** — code execution, files, sessions, terminal, GPU. Proxied to the in-Pod `envd` runtime (`pkg/envd/server.go`).

> This document is summarized from the API spec and verified against the current code.

## Service Endpoints

| Access     | Base URL                                                                    |
| ---------- | --------------------------------------------------------------------------- |
| In-cluster | `http://agent-sandbox-router.agent-sandbox-system.svc.cluster.local:8080`   |
| Public     | `https://<safe-host>` (path prefixes below only)                            |

The public Ingress forwards these path prefixes to the Router unchanged:

| Path prefix                                                          | Purpose                              |
| -------------------------------------------------------------------- | ------------------------------------ |
| `/ext/v1/templates`                                                  | Template management                  |
| `/ext/v1/keys`                                                       | [Sandbox keys](#sandbox-keys)        |
| `/sandboxes`, `/v2/sandboxes`                                        | E2B control plane ([E2B.md](E2B.md)) |
| `/files`, `/ext/v1/files`, `/process.Process`, `/filesystem.Filesystem` | E2B data plane                    |

The other routes in this document (`/v1/namespaces/...`, `/v1/sandbox/...`, `/v1/admin/...`) are reached through the in-cluster Service.
Compatibility aliases and their standard routes are listed in [E2B.md](E2B.md#compatibility-aliases).

## Authentication

When the Router runs with `--enable-auth`, every `/v1/*` request must carry
`Authorization: Bearer <credential>`: a platform API key (`ak-...`) or an access
token issued by the identity provider for this service. The credential is
validated through identity provider token introspection.

The credential can also be sent as `X-API-Key`. A [sandbox key](#sandbox-keys)
(`e2b_...`) is accepted on the E2B routes only.

Missing or invalid credentials return `401` with `{"error": "...", "code": "..."}`.
An identity provider that cannot answer returns `503` (`caller_auth_unavailable`).

## Typical Flow

```
1. POST   /ext/v1/templates                              create a template (one-time)
2. POST   /sandboxes                                  create a sandbox (E2B API) -> sandboxID
3. <Sandbox API> + x-session-id: <sandboxID>          execute / files / etc.
4. DELETE /sandboxes/{sandboxID}                      delete the sandbox
```

Sandboxes are created and deleted only through the E2B API ([E2B.md](E2B.md)).
The session id of a sandbox is its E2B `sandboxID`. In a `/v1/sandbox/sessions`
path it is one segment; a `<namespace>/<name>` id is either two segments
(`/sessions/{namespace}/{name}`) or one percent-encoded segment
(`/sessions/{namespace}%2F{name}`).

---

## Management API

Source: `pkg/router/server.go`

| Method | Path                                   | Description                           |
| ------ | -------------------------------------- | ------------------------------------- |
| GET    | `/health`, `/v1/health`                | Health check                          |
| POST   | `/ext/v1/templates`                    | Create a template                     |
| POST   | `/ext/v1/templates/stream`             | Create a template (SSE)               |
| GET    | `/ext/v1/templates`                    | List templates (filter / page / sort) |
| GET    | `/ext/v1/templates/{namespace}/{name}` | Get a template                        |
| PUT    | `/ext/v1/templates/{namespace}/{name}` | Update a template (full spec replace) |
| DELETE | `/ext/v1/templates/{namespace}/{name}` | Delete a template (cascades WarmPool) |
| POST   | `/ext/v1/keys`                         | Issue a sandbox key                   |
| GET    | `/ext/v1/keys`                         | List the caller's sandbox keys        |
| DELETE | `/ext/v1/keys/{id}`                    | Revoke a sandbox key, end its sandboxes |
| GET    | `/ext/v1/keys/{id}/sandboxes`          | List the sandboxes of a sandbox key   |
| DELETE | `/ext/v1/keys/{id}/sandboxes/{sandboxID}` | End one sandbox of a sandbox key   |
| GET    | `/v1/sandbox/sessions/{id}/policy`     | Get egress policy                     |
| PATCH  | `/v1/sandbox/sessions/{id}/policy`     | Update egress policy                  |
| GET    | `/v1/sandbox/sessions/{id}/logs`       | Get session logs                      |

`{id}` is the session id (see Typical Flow).

Any caller may create a private template and update or delete its own private templates. Changing the `public` flag, changing a public template, and changing another user's template require the `system-admin` role. A create with `"public": true` from a caller other than `system-admin` stores a private template. A caller reads its own templates and public templates; reading another user's private template returns 403.

A template created with `workspace` is stored in the control-plane namespace with that workspace and can be used by E2B creates in it (see [E2B.md](E2B.md#user-templates)); its name cannot start with `e2b-`. Without `workspace`, the template is stored in `namespace`, `default` when empty. With caller authentication, a caller other than `system-admin`:

- always creates workspace templates and cannot set another `namespace` (400);
- names a workspace it may use, or gets 403 `user_not_in_workspace`;
- may omit `workspace` when its User lists one workspace; with several, or with workspace SubjectAccessReview on, it gets 400 `workspace_required`;
- updates a workspace template only while it belongs to that workspace. Deleting is not limited;
- cannot send `dockerfile` or set these spec fields on create or update (400 `template_field_not_allowed`): volumes other than `emptyDir`, `environment[].valueFrom`, `template.sidecars`, `template.imagePullSecrets`, `template.runtimeClassName`, `template.labels`, `template.annotations`, an `authMode` other than `envd`, a `runtimePolicy` other than `agent-default`, `allowedInternalHosts`, and `warmPoolSize` above 0 on a template in the control-plane namespace.

`GET /ext/v1/templates?workspace=<name>` lists the templates of one workspace.

### Create a template (minimal)

```http
POST /ext/v1/templates
Content-Type: application/json

{ "name": "python-311-runc", "namespace": "default",
  "spec": { "template": { "fromImage": "python:3.11-slim" } } }
```

Key `spec` fields: `template.fromImage` (required), `template.runtimeClassName`
(`""`=runc, `kata-qemu`=VM isolation), `template.resources`, `template.steps`
(`run`/`env`/`workdir`), `template.sidecars`, `gpu` (`count` up to 64, `product`,
`resourceName`, `sharedMemory`), `warmPoolSize` (default `0`),
`maxSessionDuration` (default `24h`), `authMode` (`envd`|`none`),
`template.egressControl` (default `false`, see [Egress control](#egress-control)),
`template.workspaceStorage` (`on`|`off`|`readOnly`, default `on`: whether a sandbox
mounts the volumes of its workspace; `off` is what a create with mounts needs, and
a sandbox created with mounts has none of those volumes, see [E2B.md](E2B.md#mounts)),
`overrides` (`image.allowed`, `image.registries`, `resources.max`,
`resources.gpuCounts`: the image and resources an E2B create may replace, none when
left out; a value that breaks a rule of [E2B.md](E2B.md#overrides) returns 400).

`sessionTimeout` is still accepted and recorded on the Sandbox, and nothing
acts on it: a sandbox is not reclaimed for being idle. `maxSessionDuration` is
what ends one.

### Egress control

`template.egressControl: true` gives each sandbox created from the template afterwards an egress sidecar, so its outbound traffic can be switched while it runs; any caller may set it on create and update. Without it a sandbox has open egress and refuses a switch with 409. See [E2B.md](E2B.md#egress-control).

```http
PATCH /v1/sandbox/sessions/{id}/policy
Content-Type: application/json

{ "runtimePolicy": "llm-only" }
```

`runtimePolicy` is `llm-only` or `default` and must be the only field for a sandbox Workload session. The owner or a `system-admin` may switch it; `GET` returns `sessionId`, `runtimePolicy`, `policyVersion` and `egressSupported`. For a sandbox of a sandbox key (see [E2B.md](E2B.md#sandbox-keys)) both answer 404 to every caller but a `system-admin`. A sandbox without egress control answers 409; a switch the sandbox did not confirm answers 503.

### Template examples

The examples use `$BASE` for the Router address and `$KEY` for a platform API key (`ak-...`). With caller authentication, a caller other than `system-admin` creates workspace templates (the `workspace` form below) and sets no `namespace`; the examples that set `namespace` are for a `system-admin` or a deployment without caller authentication.

```bash
export BASE=https://<safe-host>
export KEY=ak-xxxx
```

**Template with steps, environment and resources**

`steps` run at Pod startup before EnvD. Each step has a `type` (`run`, `env` or `workdir`) and `args`. `environment` and `resources` follow the Kubernetes container fields.

```bash
curl -s -X POST $BASE/ext/v1/templates \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{
    "name": "python-data",
    "namespace": "default",
    "spec": {
      "template": {
        "fromImage": "python:3.11-slim",
        "steps": [
          {"type": "run", "args": ["pip install numpy pandas -q"]},
          {"type": "env", "args": ["PYTHONPATH=/home/sandbox"]},
          {"type": "workdir", "args": ["/home/sandbox"]}
        ],
        "environment": [{"name": "TZ", "value": "UTC"}],
        "resources": {
          "requests": {"cpu": "1", "memory": "2Gi"},
          "limits": {"cpu": "2", "memory": "4Gi"}
        }
      },
      "maxSessionDuration": "2h"
    }
  }'
```

A successful create returns `201` with the stored template (`metadata`, `spec`, `status`).

**GPU template**

```bash
curl -s -X POST $BASE/ext/v1/templates \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{
    "name": "rocm-gpu",
    "namespace": "default",
    "spec": {
      "template": {"fromImage": "<image>@sha256:<digest>"},
      "gpu": {"count": 1, "resourceName": "amd.com/gpu", "sharedMemory": "64Gi"}
    }
  }'
```

**Workspace template**

A template with `workspace` is stored in the control-plane namespace and can be used by E2B creates in that workspace (see [E2B.md](E2B.md#user-templates)). Its name does not start with `e2b-`.

```bash
curl -s -X POST $BASE/ext/v1/templates \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{
    "name": "my-python",
    "workspace": "<workspace-id>",
    "spec": {"template": {"fromImage": "python:3.11-slim"}}
  }'
```

**Public template (system-admin)**

```bash
curl -s -X POST $BASE/ext/v1/templates \
  -H "Authorization: Bearer $ADMIN_KEY" -H "Content-Type: application/json" \
  -d '{
    "name": "python-shared",
    "namespace": "default",
    "public": true,
    "spec": {"template": {"fromImage": "python:3.11-slim"}}
  }'
```

**Template built from a Dockerfile (system-admin)**

When the control plane has an image builder configured, it builds the image from `dockerfile` and uses the result as `template.fromImage`; a build failure returns `422` with the build error. Without a builder, `dockerfile` is ignored and the template uses `spec.template.fromImage`.

```bash
curl -s -X POST $BASE/ext/v1/templates \
  -H "Authorization: Bearer $ADMIN_KEY" -H "Content-Type: application/json" \
  -d '{
    "name": "python-custom",
    "namespace": "default",
    "dockerfile": "FROM python:3.11-slim\nRUN pip install requests",
    "spec": {"template": {"fromImage": "python:3.11-slim"}}
  }'
```

**Template with a warm pool**

With `warmPoolSize` above 0 the create waits up to 3 minutes for the first warm pod and validates the template. `201` carries the template with `build_status`, `build_duration` and `build_log`; a failing build returns `422` with the same fields and an `error`. The template is stored before the warm pod starts, so it remains after a `422`; a create with the same name returns `409` until the template is deleted. A template in the control-plane namespace or with a workspace sets no `warmPoolSize` above 0 unless the caller is `system-admin`.

```bash
curl -s -X POST $BASE/ext/v1/templates \
  -H "Authorization: Bearer $ADMIN_KEY" -H "Content-Type: application/json" \
  -d '{
    "name": "python-warm",
    "namespace": "default",
    "spec": {"template": {"fromImage": "python:3.11-slim"}, "warmPoolSize": 2}
  }'
```

`POST /ext/v1/templates/stream` takes the same body and streams the build progress as SSE.

**Create errors**

| Status | Code                      | Cause                                              |
| ------ | ------------------------- | -------------------------------------------------- |
| 400    | `template_name_reserved`  | A workspace template name starts with `e2b-`       |
| 400    | `workspace_required`      | The caller must name a workspace                   |
| 400    | `template_field_not_allowed` | A non-admin caller set a restricted spec field  |
| 403    | `user_not_in_workspace`   | The caller does not belong to the workspace        |
| 409    |                           | A template with this name already exists           |
| 422    |                           | Image build or warm pod validation failed          |

**List, get, update and delete**

```bash
# List: own and public templates, newest first
curl -s -H "Authorization: Bearer $KEY" "$BASE/ext/v1/templates?limit=20&sortBy=name&order=asc"

# List the templates of one workspace
curl -s -H "Authorization: Bearer $KEY" "$BASE/ext/v1/templates?workspace=<workspace-id>"

# Get one template
curl -s -H "Authorization: Bearer $KEY" $BASE/ext/v1/templates/default/python-data

# Update: the spec is replaced as a whole
curl -s -X PUT $BASE/ext/v1/templates/default/python-data \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"spec": {"template": {"fromImage": "python:3.12-slim"}}}'

# Delete
curl -s -X DELETE -H "Authorization: Bearer $KEY" $BASE/ext/v1/templates/default/python-data
```

List query parameters:

| Parameter   | Description                                         |
| ----------- | --------------------------------------------------- |
| `namespace` | Exact namespace                                     |
| `workspace` | Exact template workspace                            |
| `name`      | Name contains the value                             |
| `userId`    | Exact creator user id                               |
| `userName`  | Creator name contains the value                     |
| `public`    | `true` for public only, `false` for private only    |
| `limit`     | Page size, default `100`                            |
| `offset`    | Page offset, default `0`                            |
| `sortBy`    | `createdAt` (default) or `name`                     |
| `order`     | `desc` (default) or `asc`                           |

The list response is `{"totalCount": <n>, "items": [...]}`. Update returns `200` with the template, and delete returns `204`; a get, update or delete of a missing template returns `404`. `PUT` accepts `"public": true|false` from a `system-admin` to change visibility.

### Sandbox keys

A sandbox key is a short-lived key for one task. An account issues it with its SaFE API key and hands it to code that must not hold that key, such as an agent inside a sandbox. The holder:

- creates sandboxes in one workspace, and lists, reads, connects to, extends and kills only the ones it created;
- mounts only the directories the key lists, each up to its mode;
- stays within the sandbox and GPU limits of the key, until the key expires or is revoked;
- cannot manage templates or keys, and is not accepted by SaFE.

`/ext/v1/keys` takes a SaFE API key; a sandbox key or a grant key gets `403 keys_not_allowed`.

**Request body of `POST /ext/v1/keys`**

| Field          | Required | Description                                                                 |
| -------------- | -------- | --------------------------------------------------------------------------- |
| `workspace`    | yes      | The only workspace the key creates sandboxes in                             |
| `name`         | no       | Label: 1 to 63 letters, digits, `.`, `_` and `-`                            |
| `ttlSeconds`   | no       | Lifetime, 1 to 2592000 (30 days). Default: the larger of one day and the max sandbox lifetime of the account in this workspace plus one hour, at most 30 days |
| `mounts`       | no       | The directories the key may mount: `path`, and `mode` `ro` (default) or `rw` |
| `templates`    | no       | 1 to 16 template ids: the only templates the key creates from. Default: every template the account may use in the workspace |
| `maxSandboxes` | no       | Sandboxes the key holds at a time. Default: the quota of the account in this workspace |
| `maxGpus`      | no       | GPUs the key holds at a time. Default: the quota of the account in this workspace |
| `egressPolicy` | no       | `llm-only` restricts the outbound traffic of every sandbox of the key; the key cannot open it |

A key cannot be extended or changed. Its sandboxes end when it expires, so `ttlSeconds` covers the whole task.

**Example: a key for one task**

```bash
# 1. Once, with the SaFE API key: a template without the storage of the workspace
curl -s -X POST $BASE/ext/v1/templates \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{
    "name": "task-python",
    "workspace": "<workspace-id>",
    "spec": {
      "template": {
        "fromImage": "python:3.12-slim",
        "workspaceStorage": "off",
        "resources": {
          "requests": {"cpu": "2", "memory": "4Gi"},
          "limits": {"cpu": "2", "memory": "4Gi"}
        }
      }
    }
  }'

# 2. For each task, with the SaFE API key: issue a key. The directories exist before the create.
curl -s -X POST $BASE/ext/v1/keys \
  -H "X-API-Key: $KEY" -H "Content-Type: application/json" \
  -d '{
    "name": "task-1",
    "workspace": "<workspace-id>",
    "ttlSeconds": 14400,
    "maxSandboxes": 1,
    "maxGpus": 0,
    "mounts": [
      {"path": "/shared/models", "mode": "ro"},
      {"path": "/shared/tasks/task-1", "mode": "rw"}
    ]
  }'
# -> 201 {"id": "key-...", "key": "e2b_...", "expiresAt": "...", "state": "active", ...}
#    "key" is in this answer only.

# 3. In the task, with the sandbox key: create a sandbox
curl -s -X POST $BASE/sandboxes \
  -H "X-API-Key: $SANDBOX_KEY" -H "Content-Type: application/json" \
  -d '{
    "templateID": "task-python",
    "timeout": 3600,
    "metadata": {"agent-sandbox.io/mounts": "/shared/models:ro,/shared/tasks/task-1:rw"}
  }'

# 4. After the task, with the SaFE API key: list the keys, then revoke this one, which ends its sandboxes
curl -s -H "X-API-Key: $KEY" $BASE/ext/v1/keys
curl -s -X DELETE -H "X-API-Key: $KEY" $BASE/ext/v1/keys/<key-id>
```

| Status | Code                        | Meaning                                                                   |
| ------ | --------------------------- | ------------------------------------------------------------------------- |
| 400    | `invalid_key_request`       | The body of `POST /ext/v1/keys` is malformed                              |
| 403    | `keys_not_allowed`          | A sandbox key or a grant key called `/ext/v1/keys`                        |
| 403    | `user_not_in_workspace`     | The account cannot use the workspace                                      |
| 404    | `key_not_found`             | The key does not exist or belongs to another account                      |
| 429    | `key_limit_exceeded`        | The account holds 256 usable keys                                         |
| 403    | `mounts_not_allowed`        | A create names a directory, or a mode, the key does not list              |
| 403    | `template_not_allowed`      | A create names a template the key cannot use, such as one with the workspace's storage on or one that is not in `templates` of the key |
| 403    | `egress_policy_not_allowed` | A key with `llm-only` sets `default`                                      |
| 429    | `grant_quota_exceeded`      | A create passes `maxSandboxes` or `maxGpus` of the key, or the quota of the account |
| 401    | `grant_revoked`, `grant_expired`, `invalid_key` | The sandbox key is revoked, expired or unknown        |

[E2B.md](E2B.md#sandbox-keys) has the complete rules: mount paths, lifetimes, quotas, egress control and revocation.

---

## Sandbox API

All sandbox requests are proxied to the Pod through the gateway:

```
{METHOD} /v1/namespaces/{namespace}/code-interpreters/{name}/invocations/{endpoint}
```

Below, `{base}` denotes that prefix; `{endpoint}` is one of the routes below.
Methods supported: `GET, POST, DELETE, PUT, PATCH`.

Headers: credentials (Cookie or `Authorization: Bearer ak-...`) plus
`x-session-id` set to the sandbox id. A request without `x-session-id` returns
`400`; a session that does not exist returns `404`. The Router caps concurrency
at 1000 (`429` when exceeded).

Endpoints (source: `pkg/envd/server.go`):

| Category   | Method | Endpoint                       | Description                         |
| ---------- | ------ | ------------------------------ | ----------------------------------- |
| Health     | GET    | `/health`                      | Sandbox health check                |
| Execute    | POST   | `/api/execute`                 | Run a command synchronously         |
|            | POST   | `/api/execute/stream`          | Run a command, streamed via SSE     |
| Files      | POST   | `/api/files`                   | Upload (JSON Base64 or multipart)   |
|            | GET    | `/api/files/{path}`            | Download a file                     |
|            | GET    | `/api/files?path={dir}`        | List a directory                    |
|            | DELETE | `/api/files/{path}`            | Delete a file or directory          |
| Session    | POST   | `/api/session/create`          | Create a persistent shell session   |
|            | POST   | `/api/session/{id}/exec`       | Execute a command in the session    |
|            | GET    | `/api/session/{id}/output`     | Get session output                  |
|            | DELETE | `/api/session/{id}`            | Destroy the session                 |
| Terminal   | POST   | `/api/terminal/{id}/send_keys` | Send a key sequence                 |
|            | GET    | `/api/terminal/{id}/screen`    | Capture a terminal snapshot         |
| GPU        | GET    | `/api/gpu/status`              | Query AMD GPU status                |

### Execute (synchronous)

```http
POST {base}/api/execute
x-session-id: sess_xxx

{ "command": ["python3", "-c", "print(1+1)"], "timeout": "30s",
  "working_dir": "project/src", "env": { "MY_VAR": "value" } }
```

- `command` (`[]string`, required), `timeout` (default `60s`), `working_dir`
  (relative to workspace `/home/sandbox`; path traversal rejected with `400`),
  `env` (merged into the environment), `untracked` (omit this execute from
  `GET /api/jobs` user-process accounting), `hands` (this execute starts the
  resident Hands supervisor, so the roster accounts for the descendants it
  spawns rather than counting the supervisor itself as user work). `untracked`
  wins where both are set: an execute off the roster has nothing to account for.
- Response (always `200`): `{ stdout, stderr, exit_code, duration, start_time, end_time }`.
  Check `exit_code` for success. Notable codes: `124` timeout, `126` not
  executable, `127` not found, `137` OOM-killed. A command that reaches its
  `timeout` reports `124` even when the process is stopped with SIGKILL.

### Execute (streaming, SSE)

Same request body as above; `timeout` defaults to `300s`. Response is
`text/event-stream` with events: `start` (`{pid}`), `data`
(`{stdout}` or `{stderr}`), `end` (`{exit_code, exited, status}`; `status` is
`completed`/`failed`). Use `flush=True` to get line-by-line output.

### Files

- **Upload (JSON)**: `Content-Type: application/json`, body
  `{ path, content (base64), mode? }` → `201`. Body limit 32 MB (~24 MB raw).
- **Upload (multipart)**: `Content-Type: multipart/form-data`, fields `path` +
  `file` → `201`. Limit 32 MB. Same endpoint; the server picks the mode by `Content-Type`.
- **Download**: `GET {base}/api/files/{path}` → raw bytes.
- **List**: `GET {base}/api/files?path={dir}` → `{ files: [{name, size, mode, is_dir, mtime}] }`.
- **Delete**: `DELETE {base}/api/files/{path}` → `204` (recursive for dirs; cannot delete workspace root).

All paths are relative to the workspace; parent dirs are auto-created; traversal (`../`) is rejected.

### Persistent sessions (tmux)

State (cwd, env vars, background processes) persists across calls within a sandbox.

- **Create**: `POST {base}/api/session/create` → `{ "terminal_id": "ce429cf2" }` (default 200x50).
- **Exec**: `POST {base}/api/session/{id}/exec`, body `{ command (string), timeout?, working_dir? }`
  → `{ output, exit_code }` (`exit_code` `-1` = output-wait timeout; the command keeps running).
  Note: here `command` is a **string** (unlike `/api/execute`).
- **Output**: `GET {base}/api/session/{id}/output` → `{ output }` (poll long-running commands).
- **Destroy**: `DELETE {base}/api/session/{id}` → `204`.

### Interactive terminal

Same `id` as the session.

- **Send keys**: `POST {base}/api/terminal/{id}/send_keys`, body `{ "keys": ["print(1)", "Enter"] }`
  → `204`. Special keys: `Enter`, `Tab`, `Escape`, `Up`, `Down`, `C-c`, `C-d`.
  Plain text does not auto-append Enter; sending is async (wait ~0.3–1s before reading the screen).
- **Screen**: `GET {base}/api/terminal/{id}/screen` → `{ content, cursor_x, cursor_y, width, height }`.

### GPU status

`GET {base}/api/gpu/status` → always `200`.

```json
{ "available": true,
  "devices": [{ "id": 0, "name": "AMD Instinct MI300X",
    "memory_total": "206158430208", "memory_used": "2147483648",
    "utilization": 0, "temperature": 42 }],
  "rocm_version": "6.2.0" }
```

`available` is `false` (and `devices` is `null`) when no AMD GPU / `rocm-smi` is present.

### Tracked jobs

`GET {base}/api/jobs` → always `200`. Answers whether user work is still
running, so a caller can tell an idle sandbox from a busy one.

```json
{ "user_processes": true, "user_process_count": 2, "tracking_lost": false,
  "pod_uid": "…", "instance_id": "…" }
```

Each tracked execute runs under a supervisor that adopts its descendants, so a
task that detaches itself with `setsid` or `nohup` is still counted. The count
excludes the resident Hands supervisor, whose own process is infrastructure, but
includes everything Hands spawned.

`tracking_lost` reports that a supervisor died before its tree could be
accounted for: its descendants were re-parented away and can no longer be seen,
so `user_process_count` being `0` is not evidence that the sandbox is idle. It
is never unset, because nothing this endpoint can observe will ever account for
those processes again. Treat a sandbox in that state as inconclusive and leave
it to its own timeout.

`pod_uid` and `instance_id` identify the pod and the EnvD process that answered,
so a caller can tell that a reply came from the sandbox it asked about rather
than from a replacement that took its name.

---

## Errors & Status Codes

All errors return `{ "error": "..." }`.

| Code | Meaning      | Typical cause                                                        |
| ---- | ------------ | ------------------------------------------------------------------- |
| 200  | OK           | Execution (any `exit_code`), queries, GPU status                    |
| 201  | Created      | File upload                                                          |
| 204  | No Content   | Delete, send_keys                                                    |
| 400  | Bad Request  | Missing field, bad JSON, path traversal, base64 error, file too big |
| 401  | Unauthorized | Auth failed                                                         |
| 404  | Not Found    | Session expired / not found, file/template not found                |
| 405  | Not Allowed  | Wrong HTTP method for the endpoint                                  |
| 429  | Too Many Req | Concurrency limit (1000) exceeded                                    |
| 500  | Server Error | K8s op failed, session/file error                                   |
| 502  | Bad Gateway  | Sandbox unreachable / not ready                                     |
| 504  | Gateway Timeout | Sandbox response timed out (~2 min)                              |
