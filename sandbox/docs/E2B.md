# E2B API

Agent Sandbox serves the [E2B](https://e2b.dev) control plane and data plane, so the official E2B SDK can create and use sandboxes on SaFE. Each sandbox is a SaFE Workload named by its sandbox id, or a Sandbox CR with the [direct backend](#backends).

The E2B API is the only way to create, list and delete a sandbox. Templates are managed under `/ext/v1/templates`. The `/v1` routes that remain serve session policy and logs, and the per-sandbox data plane under `/v1/namespaces/{ns}/code-interpreters/{id}/invocations/*`.

## Extensions

The E2B fields and status codes keep their E2B meaning. Agent Sandbox extends the API only in these places:

| Extension      | Where                                                                                        |
| -------------- | -------------------------------------------------------------------------------------------- |
| Metadata keys  | Keys under the `agent-sandbox.io/` prefix (see [Metadata keys](#metadata-keys))              |
| Routes         | `/ext/v1/sandboxes` and `/ext/v1/files` (see [Extension routes](#extension-routes)), `/ext/v1/templates` (see [User templates](#user-templates)), `/ext/v1/keys` (see [Sandbox keys](#sandbox-keys)) |
| Create fields  | `image`, `resources` (see [Image and resources](#image-and-resources)), `mounts` (see [Mounts](#mounts)), `topology` (see [Cluster create](#cluster-create)); `image`, `resources` and `mounts` are also metadata keys |
| Response field | `sshPrivateKey` (see [Cluster create](#cluster-create))                                      |

Metadata without the `agent-sandbox.io/` prefix is caller metadata, stored and returned as given. A client that uses none of the extensions runs against the official E2B SDK unchanged; the SDK conformance tests and the Hyperloom contract suite run in CI against the control plane.

## Backends

`controlplane.config.sandboxBackend` (`SANDBOX_BACKEND`) selects where a sandbox runs:

| Value            | Sandbox                                                                                    |
| ---------------- | ------------------------------------------------------------------------------------------ |
| `safe` (default) | A SaFE Workload in the caller's workspace                                                  |
| `direct`         | A Sandbox CR in the namespace named by the caller's workspace, built from the template in the control-plane namespace of this cluster |

With `direct`, the workspace namespace must exist and be admitted by `router.config.namespaceSelector`: a create in a namespace the selector does not admit returns `403 namespace_not_admitted`, and `503 namespace_admission_unavailable` while the namespace cache has not synced. A template with a warm pool takes a pod through a SandboxClaim only when the workspace is the control-plane namespace and the account has no max pod size there (see [Quotas](#quotas)). The Sandbox shuts down at the timeout counted from the time its pod runs, the `endAt` the API reports. The create applies `envs`, the timeout and `agent-sandbox.io/label.<key>` labels to the Sandbox and its pod; a pod taken from a warm pool keeps the labels it was created with. `agent-sandbox.io/priority` and `agent-sandbox.io/node-labels` are not applied. A create that needs SaFE (`topology`, a sealed template, a privileged sandbox, Docker in Pod, `mounts`, `image` or `resources`), and a create with a [sandbox key](#sandbox-keys), returns `400 safe_backend_required`.

## Access

| Item          | Value                                                               |
| ------------- | ------------------------------------------------------------------- |
| Control plane | `https://<safe-host>/sandboxes`, `https://<safe-host>/v2/sandboxes` |
| Data plane    | `https://<safe-host>` (envd, routed by sandbox id)                  |
| API key       | SaFE API key (`ak-...`), sent as `X-API-Key`                        |
| SDK           | E2B Python SDK 2.51 or later                                        |

```bash
export E2B_API_KEY=ak-xxxx
export E2B_API_URL=https://<safe-host>
export E2B_SANDBOX_URL=https://<safe-host>
```

The data plane uses the `envdAccessToken` returned at create or connect. The SDK sends it as `X-Access-Token` together with `E2b-Sandbox-Id`.

### Public paths

The public Ingress forwards these path prefixes to the Router as they are, with no prefix added or stripped. `E2B_API_URL` and `E2B_SANDBOX_URL` are the host only; the SDK appends the paths.

| Path prefix              | Purpose                                                              | Example                                             |
| ------------------------ | -------------------------------------------------------------------- | --------------------------------------------------- |
| `/sandboxes`             | E2B control plane                                                    | `https://<safe-host>/sandboxes`                     |
| `/v2/sandboxes`          | E2B control plane (SDK 2.51+ create and connect)                     | `https://<safe-host>/v2/sandboxes`                  |
| `/ext/v1/sandboxes`      | Sandbox extension routes (see [Extension routes](#extension-routes)) | `https://<safe-host>/ext/v1/sandboxes`              |
| `/files`                 | Data plane file read and write                                       | `https://<safe-host>/files?path=/etc/os-release`    |
| `/ext/v1/files`          | Data plane file upload, download, listing and delete (see [Extension routes](#extension-routes)) | `https://<safe-host>/ext/v1/files?path=.` |
| `/process.Process`       | Data plane process RPC                                               | `https://<safe-host>/process.Process/Start`         |
| `/filesystem.Filesystem` | Data plane filesystem RPC                                            | `https://<safe-host>/filesystem.Filesystem/ListDir` |
| `/ext/v1/templates`      | Template management (see [API.md](API.md#template-examples))         | `https://<safe-host>/ext/v1/templates`              |
| `/ext/v1/keys`           | Sandbox keys (see [Sandbox keys](#sandbox-keys))                     | `https://<safe-host>/ext/v1/keys`                   |

Other `/v1` routes (`/v1/namespaces/...`, `/v1/sandbox/...`, `/v1/admin/...`) are served by the Router Service inside the cluster only.

### Data plane inside the sandbox cluster

A client Pod in the same cluster as its sandboxes can send the data plane to the Router Service of that cluster. The control plane stays on `https://<safe-host>`.

```bash
export E2B_API_URL=https://<safe-host>
export E2B_SANDBOX_URL=http://agent-sandbox-router.agent-sandbox-system.svc:8080
```

The cluster Router sends the access token to the managing Router, which checks it and returns a ticket valid for that sandbox. File and process traffic then stays inside the cluster. An upstream-only cluster Router behind the upstream Ingress serves this with no further setting.

| Case                              | Response                  |
| --------------------------------- | ------------------------- |
| Sandbox runs on another cluster   | `421 wrong_cluster`       |
| Managing Router cannot be reached | `502 sandbox_unavailable` |
| Access token no longer valid      | Refused within 30 seconds |

### Compatibility aliases

The Router forwards these routes as the standard route on the right, with the same body and response. New callers use the standard route.

| Alias                                 | Standard route                   |
| ------------------------------------- | -------------------------------- |
| `PATCH /sandboxes/{id}`               | `POST /sandboxes/{id}/timeout`   |
| `PATCH /v2/sandboxes/{id}`            | `POST /sandboxes/{id}/timeout`   |
| `POST /v2/sandboxes/{id}/timeout`     | `POST /sandboxes/{id}/timeout`   |
| `GET /v2/sandboxes/{id}`              | `GET /sandboxes/{id}`            |
| `DELETE /v2/sandboxes/{id}`           | `DELETE /sandboxes/{id}`         |
| `GET /v2/sandboxes/{id}/metrics`      | `GET /sandboxes/{id}/metrics`    |
| `/v1/templates/*`                     | `/ext/v1/templates/*`            |

## Keys

| Key                     | Issued by          | Scope                                                      |
| ----------------------- | ------------------ | ---------------------------------------------------------- |
| SaFE API key (`ak-...`) | SaFE console       | Owner quota of the caller; templates from the owner policy |
| Grant key (`e2b_...`)   | Claw sandbox grant | Role quota and templates of the grant, within the quota of the account that owns the grant |
| Sandbox key (`e2b_...`) | `POST /ext/v1/keys` with a SaFE API key | One workspace, the mounts and caps the key was issued with (see [Sandbox keys](#sandbox-keys)) |

A key is sent as `X-API-Key` or as `Authorization: Bearer <key>`. On the E2B routes `X-API-Key` wins when both are present. On the `/v1` management routes the order is reversed: the bearer token wins and `X-API-Key` is the fallback. A grant key is refused on `/v1` and is never sent to the identity provider.

A SaFE API key is checked with RFC 7662 token introspection at the identity provider. The first create or timeout call creates an owner record for the caller. Before that, list returns no sandboxes and get, connect, and kill return 404.

A SaFE API key limited to scopes is accepted only when its scopes include `sandbox.api`; any other scoped key returns `401 invalid_key`. The rule holds for every credential whose introspection carries scopes, whatever its `token_type`, except a user access token (`token_type` `access_token`), whose scopes do not limit it here. A key with `sandbox.api` does here everything its account may do, and SaFE, which reads `safe.api` and `safe.read`, allows it nothing. A key without scopes is accepted as before. The control plane sends `scoped_keys=true` at introspection and at the token exchange of the Workload assertion, so the identity provider reports a scoped key only when the introspection client holds `identity.scoped_keys`; without it every scoped key is inactive. Where Workloads carry an identity assertion, a create with a scoped key also needs an identity provider that takes `scoped_keys` at the token exchange.

### Sandbox keys

A sandbox key is a key an account issues for one task. It creates sandboxes as that account, in one workspace, and mounts only the directories it was issued with. It is meant to be handed to code that must not hold the account's SaFE API key, such as a process inside a sandbox.

| Method | Path                     | Response                                                                 |
| ------ | ------------------------ | ------------------------------------------------------------------------ |
| POST   | `/ext/v1/keys`           | `201` with the key; `key` is in this answer only                         |
| GET    | `/ext/v1/keys`           | `200` with a JSON array of the caller's keys, without `key`              |
| DELETE | `/ext/v1/keys/{id}`      | `204`; the key is revoked and its sandboxes are ended, and its record is deleted once their Workloads are gone; `500 sandbox_delete_failed` while a sandbox of the key is not ended or its Workload is not being deleted; `404 key_not_found` for a key of another account and for a key whose record is deleted |
| GET    | `/ext/v1/keys/{id}/sandboxes` | `200` with a JSON array of the sandboxes of the key, with the query and pages of `GET /ext/v1/sandboxes` |
| DELETE | `/ext/v1/keys/{id}/sandboxes/{sandboxID}` | `204`; the sandbox is ended as `DELETE /sandboxes/{sandboxID}` ends it; `404 sandbox_not_found` for a sandbox the key does not hold |

These routes take a SaFE API key. A grant key and a sandbox key get `403 keys_not_allowed`.

```bash
curl -s -X POST "$E2B_API_URL/ext/v1/keys" -H "X-API-Key: $SAFE_API_KEY" -H 'Content-Type: application/json' -d '{
  "name": "ticket-1",
  "workspace": "<workspace>",
  "ttlSeconds": 86400,
  "maxSandboxes": 2,
  "maxGpus": 0,
  "mounts": [
    { "path": "/shared/models", "mode": "ro" },
    { "path": "/shared/tickets/t-1", "mode": "rw" }
  ]
}'
```

```json
{
  "id": "key-0123456789abcdef0123",
  "key": "e2b_...",
  "name": "ticket-1",
  "workspace": "<workspace>",
  "mounts": [
    { "path": "/shared/models", "mode": "ro" },
    { "path": "/shared/tickets/t-1", "mode": "rw" }
  ],
  "maxSandboxes": 2,
  "maxGpus": 0,
  "expiresAt": "2026-01-02T00:00:00Z",
  "state": "active",
  "sandboxes": 0
}
```

| Field          | Meaning                                                                                              |
| -------------- | ---------------------------------------------------------------------------------------------------- |
| `workspace`    | Required. The only workspace the key creates sandboxes in; the caller must be able to use it (`403 user_not_in_workspace`) |
| `name`         | Optional label: 1 to 63 letters, digits, `.`, `_` and `-`                                             |
| `ttlSeconds`   | Lifetime of the key in seconds, from 1 to 2592000 (30 days). Absent is the larger of one day and the max lifetime of a sandbox of the account in the workspace (see [Quotas](#quotas)) plus one hour, at most 30 days: with the built-in quotas one day for a user, and 3 days and one hour for a `system-admin`. A max lifetime of 0 (unlimited) counts as the built-in one of the role, so a create that sets a longer `timeout` needs a key with a longer `ttlSeconds`: a sandbox ends when its key expires. A given value is used as it is |
| `mounts`       | The only directories the key may mount, under the path rules of [Mounts](#mounts); `mode` is the most a create may ask for |
| `templates`    | Optional list of 1 to 16 template ids: the only templates the key creates from. Each is checked when the key is issued, as a create with the key checks it: a [user template](#user-templates) the account may use, for the workspace of the key, with `workspaceStorage: "off"`, without hostPath volumes, and with `egressControl: true` where the key has an `egressPolicy`. A template without an image, or without a cpu or memory that its `overrides` do not let a create set either, returns `403 template_not_allowed`. Absent, the key creates from every such template of the account and every public one, so the image and resource limits (`overrides`) of one template do not bind it. A template is named and not copied: a later change of the template applies to the key |
| `maxSandboxes`, `maxGpus` | Sandboxes and GPUs the key holds at a time; each is at most the caller's quota, and absent is the caller's quota |
| `egressPolicy` | Optional; the only value is `llm-only`. Every sandbox of a key with it is switched to `llm-only` before it can be reached, and the key cannot set `default` (`403 egress_policy_not_allowed`). It needs a template with `egressControl: true`. A key without it creates sandboxes with `default` and sets either policy (see [Egress control](#egress-control)) |
| `state`        | `active`, `revoked` or `expired`                                                                     |
| `sandboxes`    | Sandboxes the key holds at the time of the answer                                                    |

The body is one JSON object of at most 1 MiB (`413 invalid_key_request` past it) whose fields are those of the table, spelled as written and each set once. A field the table does not list, a field set twice, a value of the wrong type, and any other malformed request return `400 invalid_key_request`. An account holds at most 256 usable keys (`429 key_limit_exceeded`). The keys of the account are counted before the key is recorded and again after it: a key that takes the account past 256 is removed and refused, so requests that arrive at the same moment, on any replica of the control plane, stay within the limit, and more of them than the limit requires may be refused.

A create with a sandbox key:

- runs in the workspace of the key. Metadata `agent-sandbox.io/workspace` is optional and must name it (`400 workspace_mismatch`).
- takes a [user template](#user-templates) the issuing account may use (its own, or a public one) with `workspaceStorage: "off"` and without hostPath volumes, registered for the workspace of the key. Any other user template returns `403 template_not_allowed`, a template of another workspace `403 workspace_not_allowed`, and a template of the owner policy `404 template_not_found`. A key issued with `templates` takes one of these only; any other id returns `403 template_not_allowed`, whether it exists or not.
- with a key issued with `egressPolicy: "llm-only"`, takes a template with `egressControl: true` (`403 template_not_allowed`), and its sandbox is `running` once it confirmed `llm-only`. The control plane switches the sandbox after its Workload runs; until then its access token gets `502 sandbox_unavailable`. A sandbox that cannot restrict its egress fails the create with `409 egress_unsupported`, and one that does not confirm the policy within 30 seconds with `503 sandbox_unavailable`, or with `503 pending_timeout` when its pending timeout ends first; each is ended and its Workload deleted. A control plane that cannot switch to `llm-only` refuses the create (`501 egress_unavailable`). The start command of the image runs with open egress until the switch. The sandbox confirms the policy through envd, which runs in the sandbox container: allow only trusted images in `overrides.image`.
- mounts only paths the key lists, each exactly as listed: a directory below or above a listed path is refused, and `rw` needs a path listed `rw`. Anything else returns `403 mounts_not_allowed`.
- may set its own image and resources, in the body or in metadata, within the `overrides` of the template (see [Image and resources](#image-and-resources)); the GPU count it sets counts against `maxGpus` of the key and the quota of the account.
- cannot be privileged (`403 privileged_not_allowed`), cannot request Docker in Pod (`403 docker_in_pod_not_allowed`) and sets no env vars the template does not accept.
- is checked against the account again: the SaFE API key that issued the sandbox key must still be active for the same account (`403 platform_key_rejected`) and the account must still be able to use the workspace (`403 user_not_in_workspace`). Deleting that API key, or removing the account from the workspace, stops every sandbox key issued with it from creating. The check of the API key is answered from the introspection cache and the check of the workspace from the authorization cache, each for up to 30 seconds after an answer that allowed it: within that time a create with the sandbox key still passes.
- stays within the max lifetime recorded on the key when it was issued and within the max lifetime the account has in the workspace of the key at the time of the create, whichever is smaller; a create with a longer `timeout`, or without one, gets that limit as its timeout. An extension is held to the same two limits at the time of the extension, with the sandbox key and with a `system-admin` key, and is checked against the account as a create is; without an applied owner policy it is refused (`503 owner_policy_not_applied`, `500 owner_policy_invalid`).
- runs until the key expires at most. When the Workload runs and its timeout ends after `expiresAt` of the key, the control plane shortens it to `expiresAt` and keeps a timeout that ends earlier, and an extension is lowered to it, so `endAt` and `timeoutAt` are the time the sandbox ends. An extension within the last second of the key returns `403 timeout_not_allowed`.
- needs the SaFE Workload backend: `direct` returns `400 safe_backend_required`.
- creates the Workload as the issuing account, with that account's identity assertion.

A sandbox key lists, reads, connects to, extends and kills only the sandboxes it created, and reads and sets their egress policy (see [Egress control](#egress-control)). The issuing account does not see them in its own list; it reads their count on `GET /ext/v1/keys`, lists them with `GET /ext/v1/keys/{id}/sandboxes`, ends one with `DELETE /ext/v1/keys/{id}/sandboxes/{sandboxID}` or with `DELETE /sandboxes/{sandboxID}`, and ends them all with `DELETE /ext/v1/keys/{id}`. It does not read, connect to or extend them, and the invocation route `/v1/namespaces/{namespace}/code-interpreters/{name}/invocations` answers `404` for them, as for a session that does not exist, to the account that issued the key; a caller of another account gets `403 caller_not_session_owner`, as for any session it does not own, and a `system-admin` is served. A deployment without caller authentication serves them on that route as any other session. The policy routes `GET` and `PATCH /v1/sandbox/sessions/{sandboxID}/policy` answer `404` for them to every caller but a `system-admin`. At `expiresAt` the key stops working and its sandboxes are ended.

`DELETE /ext/v1/keys/{id}` revokes the key at once and ends its sandboxes. The control-plane replica that serves the request cancels the creates of the key it is still placing and deletes their Workloads before it answers. A create with the key holds the record of its sandbox while it places its Workload, on any replica (`placingUntil` on the sandbox: set before the Workload is placed, renewed every 10 seconds, valid for 30 seconds and removed when the placement returned). A create that cannot set it within 10 seconds fails and places no Workload. It places none once the key is revoked or expired (`401`) or its sandbox is ended (`404 sandbox_not_found`); a replica that finds so at a renewal, or that could not renew for 20 seconds, cancels its placement and deletes its Workload, and a sandbox whose key is revoked or expired when its Workload runs is not started. The revoke waits until no placement holds a sandbox of the key, at most until the hold lapses. It then reads the Workload of each sandbox of the key that ended within the last hour, and deletes again one that is not finished and not being deleted. It does not wait for a Workload to be gone. It answers `204` when none of its sandboxes is left, none is being placed, and each such Workload is gone, finished or being deleted. While a sandbox could not be ended, is still being placed when the request ends after 60 seconds, or has a Workload that is not being deleted or cannot be read, it answers `500 sandbox_delete_failed`: the key stays revoked, its sandboxes still count against the quota of the account, and a repeat of the request ends what is left. The record of a revoked or expired key is deleted once the key holds no sandbox and the Workload of every sandbox it ended within the last hour is gone: by the revoke that finds it so, and otherwise by the reclaim the control plane runs every 30 seconds, which also deletes such a Workload again. Until then the key is listed as `revoked` or `expired` and a repeat of the revoke answers `204`. `GET /ext/v1/keys` lists the keys whose record exists. A key whose record is deleted is an unknown key (`401 invalid_key`) and its id an unknown id (`404 key_not_found`); the record of its ended sandboxes is deleted with it.

Each key record and each Claw grant carries the label `agent-sandbox.io/sandbox-key-account`, a hash of the account, and the keys and the usage of an account are read with it. The reclaim adds the label to a record that lacks it, and the control plane reads the records of an account from every grant record until a reclaim has found the label on every key record and every Claw grant.

A sandbox key is refused on `/ext/v1/templates` and `/v1`, and SaFE does not accept it.

#### Example: one template and a key per task

1. The account creates one template, once, with its SaFE API key: the workspace's storage off, and `overrides` that bound the image and resources a create may ask for. The template carries everything the sandboxes share; the `team-base` template of [User templates](#user-templates) is one.

2. For each task the account issues a key that lists the directories of the task (the request above) and hands `key` to the task. The task holds no SaFE API key.

3. The task creates its sandboxes with the key. Each create states its own image and resources, within the `overrides` of the template, and mounts directories the key lists. The task creates no template.

```python
from e2b import Sandbox

sbx = Sandbox.create(
    "team-base",
    api_key="e2b_...",
    metadata={
        "agent-sandbox.io/image": "harbor.example.com/team/worker:2",
        "agent-sandbox.io/resources": "cpu=8,memory=32Gi",
        "agent-sandbox.io/mounts": "/shared/models:ro,/shared/tickets/t-1:rw",
    },
    request_timeout=900,
)
```

4. The task reads the state of a sandbox it created with the key, in any state (see [Extension routes](#extension-routes)).

```bash
curl -s -H "X-API-Key: $SANDBOX_KEY" "$E2B_API_URL/ext/v1/sandboxes/<sandbox-id>"
```

5. When the task is over the account revokes the key, which ends the sandboxes the key still holds.

```bash
curl -s -X DELETE -H "X-API-Key: $SAFE_API_KEY" "$E2B_API_URL/ext/v1/keys/key-0123456789abcdef0123"
```

The SaFE API key that issues a sandbox key is stored with the key record, encrypted with `GRANT_DATA_KEY`, as the platform key of a Claw grant is, and is removed when the sandbox key is revoked or expires. The `SandboxGrant` CRD in `deploy/crds/runtime/` carries the `sandboxKey` field the record uses; apply it before the control plane that issues keys.

## Workspace

A sandbox runs in a SaFE workspace the caller belongs to.

- With workspace SAR off, a caller listed on one SaFE User workspace uses that workspace. Several workspaces, or a system-admin, set metadata `agent-sandbox.io/workspace`.
- With workspace SAR on, every caller sets metadata `agent-sandbox.io/workspace`. An omitted workspace returns `400 workspace_required`. The control plane does not list Workspaces.
- A `system-admin` always sets metadata `agent-sandbox.io/workspace` and may choose any workspace.
- A workspace the caller does not belong to returns `403 user_not_in_workspace`.
- The workspace allows the `Sandbox` workload scope; otherwise SaFE refuses the sandbox Workload.

Create metadata is free-form: every key is stored and returned as given. The platform keys (`agent-sandbox.io/node-name`, `owner-user-id`, `same-node`, `preferred-node`, `nodes`, `signing-public-key`, `cluster-kind`, `ssh-key-sealed`, `egress-policy`) are written by the control plane only; a create that sets one returns `403 metadata_reserved` naming the keys. The same names without the `agent-sandbox.io/` prefix are ordinary keys.

## Templates

The operator defines the templates open to SaFE API keys in the owner policy (`E2B_OWNER_POLICY`). Ask the operator for the template ids of a deployment.

A template id has the form `e2b-<name>-g<gpus>`, one per GPU count listed for the template, or `e2b-<name>` when no GPU count is listed.

A template fixes:

- the image, pinned by digest; the caller cannot change it unless the template sets `overrides`;
- the startup steps and environment;
- `acceptedEnvs`: the only environment variables a caller may pass; others return `403 env_not_allowed`;
- `sealed`, `inputs`, `outputs`: the sealed mode and its directories;
- `priority`: the SaFE Workload priority of its sandboxes and the highest one a create may ask for, `0`, `1` or `2` (see [Metadata keys](#metadata-keys));
- `cluster`: a sandbox of one or more pods grouped in roles (see [Cluster templates](#cluster-templates)).
- `egressControl`: whether the outbound traffic of its sandboxes can be switched at run time (see [Egress control](#egress-control)).
- `sessionTimeout`: how long its sandboxes may stay idle, a duration such as `"45m"`; `"0s"` turns idle observation off (see [Idle sandboxes](#idle-sandboxes)).

Sealed rules:

| Target                    | Read | Write |
| ------------------------- | ---- | ----- |
| `inputs` directories      | no   | yes   |
| `outputs` directories     | yes  | no    |
| other paths               | no   | no    |
| commands                  | no   | no    |

A template that is not sealed allows commands and file access in the sandbox.

### GPU template size

A template with GPU counts (an owner policy template, or a Claw grant template with `perGpuCount`, `per_gpu_count` in the app manifest) is registered once per count. The count comes only from that list. CPU, memory, pod storage and `/dev/shm` come from the template spec when it sets them, so a sandbox can ask for what it needs instead of a whole node's share per card and leave room on the node for CPU sandboxes:

```json
{
  "fromImage": "<image>@sha256:<digest>",
  "resources": {
    "requests": { "cpu": "16", "memory": "448Gi" },
    "limits": { "ephemeral-storage": "400Gi" }
  },
  "gpu": { "sharedMemory": "128Gi" }
}
```

`resources` is the Kubernetes container `resources` (in the `{"template": {...}}` form it sits inside `template`); `gpu` sits at the top of the spec in both forms. Each of `cpu`, `memory` and `ephemeral-storage` is resolved on its own:

| The spec sets           | Request             | Limit               |
| ----------------------- | ------------------- | ------------------- |
| `requests` and `limits` | as given            | as given            |
| `requests` only         | as given            | the request         |
| `limits` only           | the limit           | as given            |
| neither                 | per card x GPUs     | per card x GPUs     |

Per card is 24 CPU, 224Gi memory and 187.5Gi pod storage. `/dev/shm` is `gpu.sharedMemory` when set, else 125Gi per card, lowered to the memory limit when that is smaller (shared memory counts against the container's memory). A spec without `resources` or `gpu` gets exactly the per-card size, as before. The values apply to every GPU count of the template, so give each shape its own template, for example:

| Template      | GPUs | CPU | Memory |
| ------------- | ---- | --- | ------ |
| DS TP2        | 2    | 16  | 448Gi  |
| GLM TP4       | 4    | 24  | 1200Gi |
| MiniMax TP4   | 4    | 24  | 1400Gi |
| Kimi TP8      | 8    | 32  | 1792Gi |

A SaFE Workload takes one CPU and one memory value per sandbox: it is sent the limit.

The grant (or the owner policy write) is refused with `400` (`invalid_grant`, or `invalid_owner_policy`) and nothing is registered when a value is zero, negative or not a quantity, a request exceeds its limit, `gpu.sharedMemory` exceeds the memory limit, `resources` on a GPU template names anything other than `cpu`, `memory` and `ephemeral-storage` (the GPU count is not set there), `gpu` sets a key other than `sharedMemory`, `count`, `product` and `resourceName`, or a template without GPU counts sets `gpu.sharedMemory`. A template without GPU counts keeps its `resources` as written; its `cpu`, `memory` and `ephemeral-storage` are checked the same way.

`gpu.count`, `gpu.product` and `gpu.resourceName` (the CodeInterpreter `gpu` fields) are accepted and ignored, as before: the card count is `perGpuCount` and the resource is `amd.com/gpu`. A policy stored with them keeps applying.

### Overrides

A template may let a create replace its image and resources with the top-level spec field `overrides`:

```json
{
  "fromImage": "<image>@sha256:<digest>",
  "overrides": {
    "image": { "allowed": true, "registries": ["docker.io/rocm/primusclaw", "harbor.x/primus-claw"] },
    "resources": {
      "max": { "cpu": "96", "memory": "1024Gi", "ephemeral-storage": "400Gi" },
      "gpuCounts": [0, 1, 2, 4, 8]
    }
  }
}
```

| Field                        | Meaning                                                                                       |
| ---------------------------- | --------------------------------------------------------------------------------------------- |
| `image.allowed`              | `true` lets a create set `image`                                                              |
| `image.registries`           | An entry with a path (`host/project`) admits that image and images under it followed by `/`, `:` or `@`; a bare host entry admits images under it followed by `/`. An empty list admits no image |
| `resources.max`              | Upper bound of `cpu`, `memory` and `ephemeral-storage`; a resource not listed cannot be set    |
| `resources.gpuCounts`        | The GPU counts a create may choose                                                            |

The grant (or the owner policy write) is refused with `400` (`invalid_grant`, or `invalid_owner_policy`) when `overrides` is set on a sealed template, a registry entry is empty, a `max` value is not a positive quantity or names a resource other than `cpu`, `memory` and `ephemeral-storage`, or a GPU count is negative or above 64. On a grant, every GPU count in `gpuCounts` must also be within the attestation `maxGpusPerSandbox`.

A [user template](#user-templates) sets `overrides` with the same fields, at the top of its `spec`.

### Cluster templates

A template with the top-level spec field `cluster` creates one SaFE Workload of the given kind, whose pods are grouped in roles, instead of one sandbox pod. A cluster may be a single pod (one role with `replicas: 1`):

```json
{
  "fromImage": "<image>@sha256:<digest>",
  "cluster": {
    "kind": "RayJob",
    "acceptedEnvs": ["MODEL"],
    "service": { "port": 8000 },
    "roles": [
      { "name": "head", "replicas": 1, "gpus": 8, "cpu": "64", "memory": "512Gi", "ssh": true,
        "entryPoint": "ray start --head --block" },
      { "name": "worker", "replicas": 1, "maxReplicas": 16, "gpus": 8, "gpuCounts": [4],
        "cpu": "64", "memory": "512Gi", "max": { "cpu": "96", "memory": "1024Gi" },
        "ssh": true, "acceptedEnvs": ["NCCL_DEBUG"], "entryPoint": "ray start --address=$HEAD --block" }
    ]
  }
}
```

| Field                   | Meaning                                                                                                   |
| ----------------------- | --------------------------------------------------------------------------------------------------------- |
| `kind`                  | Workload kind: `RayJob`, `InferaDeployment`, `SGLangRouter` or `Atom`                                     |
| `roles`                 | 1 to 8 roles; each role is one Workload resource with its own replicas, size and entry point             |
| `service.port`          | Port of the ClusterIP Service in front of the cluster; `0` or unset picks a port from 20000 to 24999      |
| `service.extraSelectors`| Extra pod labels the Service selects                                                                      |
| `options`               | Kind options a create may replace; `InferaDeployment` reads `backendFramework` and `kvTransferBackend`, other kinds read none |
| `acceptedEnvs`          | Env names a create may set for every pod through `topology.env`; `*` accepts any name the control plane does not set |

Role fields:

| Field              | Meaning                                                                                              |
| ------------------ | ---------------------------------------------------------------------------------------------------- |
| `name`             | DNS label, unique in the template                                                                    |
| `replicas`         | Default pod count, at least 1                                                                        |
| `maxReplicas`      | Largest pod count a create may ask for; unset keeps `replicas` fixed                                 |
| `gpus`             | GPUs per pod                                                                                         |
| `gpuCounts`        | Other GPU counts per pod a create may choose                                                         |
| `cpu`, `memory`    | Size per pod (required)                                                                              |
| `ephemeralStorage` | Pod storage per pod                                                                                  |
| `sharedMemory`     | `/dev/shm` per pod                                                                                   |
| `max`              | Upper bound of `cpu`, `memory` and `ephemeral-storage` a create may ask for; a resource not listed cannot be changed |
| `rdmaResource`     | RDMA resource of the Workload resource                                                               |
| `entryPoint`       | Shell script the pod runs; empty keeps the image entry point                                        |
| `ssh`              | The pod runs sshd for the sandbox SSH key; at most 3 roles                                           |
| `idle`             | The role starts idle (`InferaDeployment` only)                                                       |
| `acceptedEnvs`     | Env names a create may set for this role through `topology.roles.<name>.env`                         |

A role entry point runs with `MN_ROLE` (the role name), `MN_SERVICE_PORT` (the Service port), the role env from the create, on a role with GPUs `ROCR_VISIBLE_DEVICES` (`0` to the role GPU count minus one), and, on an SSH role, `MN_SSH_PORT` (the sshd port of the pod); a pod whose sshd does not start exits with status 1. Every pod gets the template env and its `env` steps, the `topology.env` of the create, `E2B_SANDBOX_ID`, and on a cluster with an SSH role `MN_SSH_AUTHORIZED_KEY`. Neither the cluster nor a role `acceptedEnvs` can list names starting with `MN_` or `E2B_SANDBOX_ID`; the control plane sets them.

The grant (or the owner policy write) is refused with `400` (`invalid_grant`, or `invalid_owner_policy`) when `cluster` is set on a sealed template, `kind` is not listed above, a role name is not a DNS label or is repeated, `replicas` is below 1 or above `maxReplicas`, a role allows more than 256 pods, `gpus` or a `gpuCounts` entry is negative or above 64, `cpu` or `memory` is missing or not a positive quantity, `max` names a resource other than `cpu`, `memory` and `ephemeral-storage`, more than 3 roles set `ssh`, an SSH role allows more than 10 pods (`maxReplicas`, else `replicas`), a role sets `ssh` or `acceptedEnvs` without `entryPoint`, a role `sharedMemory` exceeds its `memory`, `idle` is set on a kind other than `InferaDeployment`, an option is not read by the kind, or an accepted env name is invalid or set by the control plane, the template sets `run` or `workdir` steps in either spec form (cluster pods run the role entry points; put such setup there), or the template sets `overrides.resources` (role resources are set by `topology`). On a grant, the largest GPU total a create may ask for, the sum over roles of the largest of `gpus` and `gpuCounts` times `maxReplicas` (else `replicas`), must be within the attestation `maxGpusPerSandbox`.

Cluster pods run no envd: `commands` and `files` of the SDK do not reach them. Control them over SSH (see [Cluster create](#cluster-create)).

### User templates

A user creates a template for a workspace with `POST /ext/v1/templates` and the `workspace` field (see [API.md](API.md)). Its template id is the template name. A name cannot start with `e2b-`. All user templates share the control-plane namespace, so a name is unique across users and workspaces: a name already taken returns 409. User templates are used with SaFE API keys; a grant key runs only the templates of its role, and any other template id returns `403 template_not_allowed`.

- The template id is matched exactly: first against the owner policy, then against user templates. An id that matches neither returns `404 template_not_found`.
- A caller may use its own templates and public templates. Another user's private template returns `404 template_not_found`; a `system-admin` may use any.
- The sandbox runs in the template workspace. The caller must belong to it, and metadata `agent-sandbox.io/workspace`, when set, must name it (`400 workspace_mismatch`).
- The quota of the caller applies. A user template accepts no environment variables from the caller, except from a `system-admin`.
- A create that sets no GPU count is charged the GPU count of the template.
- A create runs the template it was admitted with. It returns `422 sandbox_refused` when the template was replaced or its spec changed by the time its Workload is created; a repeat of the create uses the template as it is then.
- The spec field `overrides` lets a create replace the image and resources of the template, with the fields of [Overrides](#overrides). A template without it allows no override. The template API returns `400` for `overrides` with an empty registry entry, a `max` value that is not a positive quantity or names a resource other than `cpu`, `memory` and `ephemeral-storage`, or a GPU count that is negative or above 64, and for a `gpu.count` that is negative or above 64. `gpuCounts` may list GPU counts on a template without a `gpu` section.
- The `overrides` of a template apply to every create that uses it: with the SaFE API key of its creator, with a [sandbox key](#sandbox-keys), and, for a public template, with the key of any caller.

One template with `overrides` serves creates that differ in image and size:

```json
{
  "name": "team-base",
  "workspace": "<workspace-id>",
  "spec": {
    "template": {
      "fromImage": "harbor.example.com/team/base:1",
      "workspaceStorage": "off",
      "resources": { "requests": { "cpu": "1", "memory": "2Gi" }, "limits": { "cpu": "2", "memory": "4Gi" } }
    },
    "overrides": {
      "image": { "allowed": true, "registries": ["harbor.example.com/team"] },
      "resources": {
        "max": { "cpu": "32", "memory": "256Gi", "ephemeral-storage": "200Gi" },
        "gpuCounts": [0, 1, 2, 4, 8]
      }
    }
  }
}
```

#### Example: create a template and run a sandbox from it

1. Create the template for a workspace. The template id is the template name.

```bash
curl -s -X POST -H "Authorization: Bearer $E2B_API_KEY" -H "Content-Type: application/json" \
  $E2B_API_URL/ext/v1/templates \
  -d '{
    "name": "my-python",
    "workspace": "<workspace-id>",
    "spec": {
      "template": {
        "fromImage": "python:3.11-slim",
        "steps": [{"type": "run", "args": ["pip install numpy -q"]}],
        "resources": {
          "requests": {"cpu": "1", "memory": "2Gi"},
          "limits": {"cpu": "2", "memory": "4Gi"}
        }
      }
    }
  }'
```

2. Create a sandbox from it, run a command and delete it.

```python
from e2b import Sandbox

sbx = Sandbox.create(
    "my-python",
    timeout=1800,
    metadata={"agent-sandbox.io/workspace": "<workspace-id>"},
    request_timeout=900,
)
print(sbx.commands.run("python -c 'import numpy; print(numpy.__version__)'").stdout)
sbx.files.write("/home/sandbox/hello.txt", "hello")
print(sbx.files.read("/home/sandbox/hello.txt"))
sbx.kill()
```

3. Update or delete the template with the management API (see [API.md](API.md#template-examples)).

```bash
curl -s -X DELETE -H "Authorization: Bearer $E2B_API_KEY" $E2B_API_URL/ext/v1/templates/<control-plane-namespace>/my-python
```

The template namespace is the control-plane namespace; `GET /ext/v1/templates?workspace=<workspace-id>` lists, with their `metadata.namespace`, the templates of the workspace that the caller may read: its own and public ones, or all of them for a `system-admin` or `system-admin-readonly`.

### Managing policy templates

When the policy comes from a ConfigMap (`controlplane.config.identity.ownerPolicyConfigMap`), a `system-admin` manages its templates through the management API. The control plane must run with caller auth; every other caller gets 403.

| Method | Path                                         | Description                         |
| ------ | -------------------------------------------- | ----------------------------------- |
| GET    | `/v1/admin/owner-policy/templates`           | List the policy templates           |
| GET    | `/v1/admin/owner-policy/templates/{name}`    | Get one policy template             |
| PUT    | `/v1/admin/owner-policy/templates/{name}`    | Add or replace one policy template  |
| DELETE | `/v1/admin/owner-policy/templates/{name}`    | Remove one policy template          |

The API is served by the control-plane Router Service only; the public Ingress does not allow `/v1/admin`. Reach it through the Service (for example with `kubectl port-forward`):

```bash
kubectl -n agent-sandbox-system port-forward svc/agent-sandbox-controlplane 8080:80
curl -s -X PUT -H "Authorization: Bearer $ADMIN_KEY" -H "Content-Type: application/json" \
  http://127.0.0.1:8080/v1/admin/owner-policy/templates/measurement \
  -d '{"perGpuCount":[1,8],"spec":{"fromImage":"<image>@sha256:<digest>","sealed":true,"inputs":["/in"],"outputs":["/out"]}}'
```

A write on any replica validates, applies and registers the new policy, then stores it in the ConfigMap, so a rejected policy is not stored and returns the error. An invalid stored document is not rewritten by the API; fix the ConfigMap first. The last template cannot be removed. Every replica watches the named ConfigMap (with a 15s backup resync) and applies it in memory; the leader re-registers the stored templates on every Sync so drifted CodeInterpreters converge. The list response reports `inSync: false` and the last `error` while the answering replica has not applied the stored policy, or while the leader has not registered its templates; a rejected policy is tried again every 5 minutes.

### Managing quotas

A `system-admin` manages the quotas of the same policy on the routes below. They need the same ConfigMap and caller auth as the template routes, and every other caller gets 403.

| Method | Path                                      | Description                                  |
| ------ | ----------------------------------------- | -------------------------------------------- |
| GET    | `/v1/admin/owner-policy/owners/{userId}`  | Get the quota entry of one user              |
| PUT    | `/v1/admin/owner-policy/owners/{userId}`  | Replace the quota entry of one user          |
| DELETE | `/v1/admin/owner-policy/owners/{userId}`  | Remove the quota entry of one user           |
| GET    | `/v1/admin/owner-policy/default`          | Get the default quota of users               |
| PUT    | `/v1/admin/owner-policy/default`          | Replace the default quota of users           |

The query `workspace=<workspace>` selects the section of one workspace; without it the routes use the top-level quotas. The body of a `PUT` holds the fields listed in [Quotas](#quotas) and sets at least one; a field left out is inherited. `GET` and `PUT` answer the stored entry as `quota` (`null` when none is stored) and the resolved quotas as `effective.user` and `effective.admin`:

```json
{"userId": "<user id>", "quota": {"maxGpus": 16},
 "effective": {"user": {"maxSandboxes": 8, "maxGpus": 16, "maxSandboxSeconds": 43200},
               "admin": {"maxSandboxes": -1, "maxGpus": 16, "maxSandboxSeconds": 259200}}}
```

An invalid body returns `400 invalid_quota`. A `DELETE` returns `204`, or `404 quota_not_found` when the user has no entry. The first quota written for a workspace creates its section, and a `DELETE` that leaves the section empty removes it; a workspace with a section is counted on its own (see [Quotas](#quotas)). The user id and the workspace are not checked for existence.

## Idle sandboxes

The controlplane observes idle sandboxes and reclaims none. Its leader replica sweeps the running E2B sandboxes every minute, reads `GET /api/activity` from every envd Pod of each, and logs `idle reclaim candidate` for a sandbox idle for its template's `sessionTimeout` in 3 consecutive sweeps.

| Setting                | Default   | Meaning                                                                      |
| ---------------------- | --------- | ---------------------------------------------------------------------------- |
| `SANDBOX_IDLE_RECLAIM` | `observe` | `observe` logs and counts candidates; `off` runs no observer                 |
| `SANDBOX_IDLE_TIMEOUT` | `30m`     | idle duration of a template without `sessionTimeout`                         |

A sandbox is busy while any of its Pods reports:

- an API request in flight, or one in the idle duration (activity, metrics, jobs and egress reads do not count);
- a tracked user process, or lost process tracking;
- a pane of envd's tmux server running something other than a shell, tmux output in the idle duration, or a tmux server that cannot be inspected;
- a 5-second sample in the idle duration with CPU above 0.1 cores, any GPU above 5% busy, or network above 50 KiB/s.

A sandbox is also busy when a Pod cannot be read, its envd has no `GET /api/activity`, it started running less than the idle duration ago, or the controlplane started less than the idle duration ago. Sandboxes with `primus-claw/` metadata are not judged. A process that waits without CPU, GPU or network use is not activity; set `sessionTimeout: "0s"` on the template of such sandboxes.

Log lines of the observer:

| Message                          | When                                                              | Fields beyond `sandbox`, `user`, `template`                          |
| -------------------------------- | ----------------------------------------------------------------- | -------------------------------------------------------------------- |
| `idle reclaim candidate`         | a sandbox becomes a candidate                                     | `idleFor`, `idleTimeout`, `pods` (each Pod's signal ages and counts) |
| `idle candidate resumed`         | a candidate turns busy again                                      | `reason` (the busy signal), `candidateFor`, `idleFor`, `pods`        |
| `idle candidate unreadable`      | a candidate cannot be read, once until it is read again           | `candidateFor`, `error`                                              |
| `idle candidate ended`           | a candidate is no longer running                                  | `reason` (the grant end reason such as `killed`, `expired`, `missing` or `reclaimed`; `gone` when the grant no longer records it), `endedAt`, `candidateFor`, `idleFor` |
| `idle sweep`                     | every sweep                                                       | counts of running, judged, idle, candidate, new, resumed, ended, unreadable and skipped sandboxes, and `busy` by signal |

Candidates are kept in memory: after a controlplane restart or leader change, a candidate is reported again once it has been observed idle for its idle duration.

The Router exports `sandbox_idle_seconds` (per sandbox, labelled by `sandbox_id`, `user_id` and `template`), `sandbox_idle_candidates`, `sandbox_idle_candidates_total`, `sandbox_idle_candidates_resumed_total` (by `reason`), `sandbox_idle_candidates_ended_total` (by the end reason code, `other` for an unknown one) and `sandbox_idle_read_failures` on `/metrics`.

## Privileged sandboxes

A create requests a privileged sandbox with metadata `agent-sandbox.io/privileged: "true"`, or with `"privileged": true` in the REST body. Both have the same effect.

```python
sbx = Sandbox.create(
    "<template-id>",
    metadata={"agent-sandbox.io/workspace": "<workspace-id>", "agent-sandbox.io/privileged": "true"},
    request_timeout=900,
)
```

- Only a SaFE API key may request it. A grant key gets `403 privileged_not_allowed`.
- The caller needs the `privileged` verb on the workspace: the important users of the workspace, its administrators and system administrators hold it. The control plane checks it with a SubjectAccessReview and returns `403 privileged_not_allowed` (`user may not run privileged sandboxes in workspace <ws>`) to others. With the review turned off, SaFE decides at Workload admission.
- The control plane passes the request to SaFE as the Workload annotation `primus-safe.workload.privileged`. SaFE renders the sandbox containers privileged, with privilege escalation, no capability restriction and no seccomp profile. The sandbox keeps its own PID namespace and hostname.
- SaFE labels the Pod `primus-safe.sandbox.privileged`. A create cannot set that label; it is dropped from user labels.
- On a cluster with the `sandbox-pod-guardrails` policy, the sandbox namespace must be listed in the `privileged.namespaces` parameter, otherwise the Pod is refused. See [multi-cluster.md](./multi-cluster.md).

## Docker in Pod

A create requests a Docker endpoint in the sandbox with metadata `agent-sandbox.io/docker-in-pod: "true"`, or with `"dockerInPod": true` in the REST body. Both have the same effect.

```python
sbx = Sandbox.create(
    "<template-id>",
    metadata={"agent-sandbox.io/workspace": "<workspace-id>", "agent-sandbox.io/docker-in-pod": "true"},
    request_timeout=900,
)
```

- The control plane passes the request to SaFE as the Workload annotation `primus-safe.workload.docker.in.pod`. It needs the SaFE Workload backend; `direct` refuses the create with `safe_backend_required`.
- SaFE sets `DOCKER_HOST` in the sandbox container to the socket it mounts, unless the container already has a `DOCKER_HOST` from the template or the create.
- In a workspace with external capacity, SaFE mounts the Docker socket the node provides for the Pod at `/var/run/docker.sock`. Any caller that may use the workspace may request it, with a SaFE API key or a grant key.
- A [sandbox key](#sandbox-keys) gets `403 docker_in_pod_not_allowed`.
- In any other workspace, SaFE runs a Docker daemon in the sandbox Pod, with its socket at `/var/run/dind/docker.sock`. The daemon takes the `privileged` verb on the workspace. For a SaFE API key whose user holds the verb, the control plane adds the Workload annotation `primus-safe.workload.docker.in.pod.authorized`, and SaFE checks the verb again when the Workload is created and on each update of it, so a timeout change is refused once the user no longer holds the verb. The control plane adds the annotation in a workspace with external capacity too, where SaFE checks the verb at the create only. Without the annotation SaFE's admission denies the Workload and the create returns `422 sandbox_refused` with SaFE's reason. The control plane adds it only with the SubjectAccessReview turned on, and never for a grant key.
- The Docker daemon SaFE runs is limited to the CPU, memory and ephemeral storage the sandbox container is limited to and requests none: the Pod requests what the sandbox asks, and can use up to twice those limits.
- In a sandbox on the host network (a cluster role with `rdmaResource`), that daemon runs in the node's network namespace.
- A template with `egressControl: true` refuses the create with `422 sandbox_refused`.
- A refused create with `agent-sandbox.io/async` returns `202`, and the sandbox ends with `sandbox_refused: ...` as its end reason.
- On a template of several roles, the request and the authorization annotation are written on the one Workload, and SaFE applies them to the Pods of every role.
- On a cluster with the `sandbox-pod-guardrails` policy, the sandbox namespace must allow the hostPath `/var/run/docker.sock` in a workspace with external capacity, and be listed in the `privileged.namespaces` parameter in any other workspace, otherwise the Pod is refused. See [multi-cluster.md](./multi-cluster.md).

## Egress control

A template with `egressControl: true` creates sandboxes whose outbound traffic can be restricted to the LLM hosts and opened again while they run. It is off by default. It is set in the template spec, in the `{"template": {...}}` form inside `template`: in the owner policy, in a grant, or on a user template with `POST /ext/v1/templates` and `PUT /ext/v1/templates/{namespace}/{name}`. A change applies to sandboxes created afterwards. A step-by-step guide is in [egress-control.md](egress-control.md).

- The control plane passes it to SaFE as the Workload annotation `agent-sandbox.io/egress-control: "true"`. SaFE adds the init container `egress-sidecar` (`restartPolicy: Always`) to the sandbox Pod. It holds `NET_ADMIN` and `NET_RAW`, installs the outbound traffic rules and runs the transparent proxy. The sandbox containers keep their capabilities without these two.
- The sidecar applies a policy only from a Router token it verifies: signed by the Router, for this sandbox, and with a version above the applied one.
- A sandbox starts with open egress; one of a [sandbox key](#sandbox-keys) issued with `egressPolicy: "llm-only"` is switched before it can be reached. A sandbox without the sidecar has no egress control. A virtual-kubelet node runs the sidecar when it admits `NET_ADMIN` and `NET_RAW` for it, and the `sandbox-pod-guardrails` policy refuses the sidecar in the namespaces listed under `virtual-kubelet.namespaces`.
- A recreated Pod (eviction, reschedule) starts with open egress and version 0. The recorded mode on the Workload is applied again only when the next Router request or `GET /ext/v1/sandboxes/{id}/network` carries a token to the sidecar. Until then the template start command and background processes have open egress. A sidecar process restart keeps the netns rules of the previous run.
- A privileged sandbox gets the sidecar too. Its containers hold `NET_ADMIN` themselves, so they can change the egress rules.
- On a cluster with the `sandbox-pod-guardrails` policy, the init container `egress-sidecar` may add `NET_ADMIN` and `NET_RAW` only when its image is listed under `egress-sidecar.images` and its namespace under `egress-sidecar.namespaces`.

| Method | Path                                 | Body                                    | Response |
| ------ | ------------------------------------ | --------------------------------------- | -------- |
| GET    | `/ext/v1/sandboxes/{id}/network`     |                                         | `200` `{"policy", "version", "supported"}` |
| PUT    | `/ext/v1/sandboxes/{id}/network`     | `{"policy": "llm-only"}` or `{"policy": "default"}` | `200` with the applied state |

- The role that owns the sandbox and a `system-admin` identity key may call them; another key gets `404 sandbox_not_found`.
- A [sandbox key](#sandbox-keys) issued with `egressPolicy: "llm-only"` reads the policy and sets `llm-only`; `default` returns `403 egress_policy_not_allowed` and changes nothing. Its sandboxes are `llm-only` before they can be reached; metadata `agent-sandbox.io/egress-policy` records that. A `system-admin` sets either policy on such a sandbox.
- `llm-only` allows TCP only to the hosts `SANDBOX_EGRESS_LLM_HOSTS` lists on the control plane, through the transparent proxy, and traffic to the sandbox's own addresses (`127.0.0.1`, `::1` and its pod IP). The sidecar answers DNS: it resolves these hosts only, and any other name gets `NXDOMAIN`. Other outbound traffic is rejected, and open connections are cut. `default` removes the restriction.
- `400 invalid_policy`: a policy other than the two. `409 egress_unsupported`: the sandbox has no egress control. `503 sandbox_unavailable`: the sandbox did not confirm the change after a retry. `501 egress_unavailable`: the control plane has no egress control configured.
- Workload sessions take the same switch with `PATCH /v1/sandbox/sessions/{id}/policy` and `{"runtimePolicy": "llm-only"}` (see [API.md](API.md#egress-control)). For a sandbox of a [sandbox key](#sandbox-keys) that route and its `GET` answer `404` to every caller but a `system-admin`.

## Quotas

The owner policy holds the quota of every account. The quota applies to every sandbox of the account, whichever key created it: the account's SaFE API key, one of its [sandbox keys](#sandbox-keys), or a key of a Claw grant the account owns.

| Field | Limits | Built-in, user | Built-in, `system-admin` |
| ----- | ------ | -------------- | ------------------------ |
| `maxSandboxes` | Sandboxes the account holds at a time; `-1` is unlimited | 8 | unlimited |
| `maxGpus` | GPUs the account holds at a time; `-1` is unlimited | 8 | unlimited |
| `maxSandboxSeconds` | Lifetime of one sandbox, in seconds | 12 hours | 3 days |
| `maxPriority` | Workload priority of a sandbox, `0` to `2` | not set | not set |
| `maxCpu`, `maxMemory`, `maxEphemeralStorage` | Size of one pod of a sandbox, as Kubernetes quantities | not set | not set |

The quotas are written in the policy (`policy.json` of the owner policy ConfigMap, or `E2B_OWNER_POLICY`), next to `templates`:

```json
{
  "templates": [],
  "default": {"maxSandboxes": 32, "maxGpus": 8, "maxSandboxSeconds": 43200, "maxPriority": 1,
              "maxCpu": "64", "maxMemory": "512Gi", "maxEphemeralStorage": "500Gi"},
  "admin": {"maxSandboxSeconds": 259200},
  "owners": {"<user id>": {"maxGpus": 16}},
  "workspaces": {
    "<workspace>": {
      "default": {"maxGpus": 16},
      "admin": {},
      "owners": {"<user id>": {"maxGpus": 64}}
    }
  }
}
```

- `default` is the quota of a user, `admin` that of a `system-admin`, and an entry of `owners` that of one user id. An entry of `workspaces` is the section of one SaFE workspace and holds the same three.
- The quota an account has in a workspace is read field by field, each level over the one before it: the built-in value; `default`, or `admin` for a `system-admin`; the entry of `owners`; then, in the section of the workspace, `default` or `admin`, and the entry of `owners`. A field a level leaves out keeps the value of the level before it.
- A workspace with a section counts the sandboxes and GPUs the account holds in that workspace against the quota of the section. The workspaces without a section count together against the top-level quota. A sandbox counts from its create until it ends, pending or running.
- A sandbox records the workspace it runs in (`workspace` of a sandbox in `status.sandboxes` of the `SandboxGrant`). A sandbox recorded without it counts in the workspace its `agent-sandbox.io/workspace` metadata names when a SaFE API key created it, in the workspace of its sandbox key, and otherwise with the workspaces without a section.
- The template sets the cpu, memory and pod storage of a sandbox, and a create replaces them within the `overrides` of the template (see [Image and resources](#image-and-resources)). A create whose pod is above `maxCpu`, `maxMemory` or `maxEphemeralStorage` returns `403 resources_not_allowed`, and so does one whose cpu or memory neither the template nor the create sets where the account has a max for it; a template quantity of `0` counts as not set. Pod storage is compared by its limit (`ephemeralStorageLimit` when the create sets one), and as 50Gi where neither the template nor the create sets it. On the `direct` backend the sidecars of the template count with the sandbox container, each by its limit or else its request, and a sidecar that sets no cpu or no memory where the account has a max for it is refused the same way; a SaFE Workload does not run the sidecars of the template. A create compared with a max size runs the template that was read for it: it returns `422 sandbox_refused` when the template changed by the time its sandbox is created, and can be repeated. On the `direct` backend it takes no pod of a warm pool, as such a pod may be of the template before its last change, and starts a new one. Each role of a [cluster template](#cluster-templates) is compared on its own, by the values it sets.
- The create timeout and every extension stay within the max lifetime: the `maxSandboxSeconds` the account has in the workspace of the sandbox. For a key with a max lifetime of its own, a sandbox key or a key of a Claw grant, it is the smaller of the two. A `timeout` within it is used as given. A create with a longer one, or without `timeout`, gets the max lifetime of its caller as its timeout; without `timeout` and with an unlimited max lifetime (`maxSandboxSeconds` of 0) it gets the built-in one above for the account it is held to, 12 hours for a user and 3 days for a `system-admin`, and 12 hours for a grant where no owner policy is applied. A longer extension is lowered to the time the sandbox has left within its max lifetime. The deadline that applies is the `endAt` the API reports.
- A create whose Workload priority is above `maxPriority` returns `403 priority_not_allowed`: the priority it asks for, as applied within the template `priority` (see [Metadata keys](#metadata-keys)), or the template `priority` when it asks for none. A create that asks for none on a template without a `priority` is not refused: it runs at priority `1`, or at `maxPriority` when that is lower.
- The quota is read at each create and each extension, so a changed policy applies from the next request. A sandbox that runs is not ended by a lower quota.
- A count below `-1`, a negative `maxSandboxSeconds`, a `maxPriority` outside `0` to `2`, a size that is not a positive quantity, a section with an empty workspace name and an entry of `owners` with an empty user id are refused, and the policy is not applied (`400 invalid_owner_policy` on a write, `500 owner_policy_invalid` on the E2B API).
- The template routes of `/v1/admin/owner-policy/templates` write only `templates` and keep every quota of the policy as it is. The quotas have their own routes (see [Managing quotas](#managing-quotas)).
- The timeout of a create and the max lifetime count from the time the sandbox is running: the start time of its Workload (`startedAt`), which SaFE writes the first time the Workload is `Running`. The Workload is created with the timeout of the create as its `spec.timeout`, so the deadline of a create is `startedAt` plus its timeout. The time before that, queued or starting its pods (an image pull included), is part of neither; the pending timeout bounds it. The timeout of an extension counts from the time of the call.
- A create whose Workload is finished, not found or past that deadline once the sandbox is placed returns `500 sandbox_create_failed`; the sandbox ends with that reason and its Workload is deleted.
- The wait for a sandbox to run is the pending timeout: metadata `agent-sandbox.io/pending-timeout` in seconds (1 to 86400) when set, else the template `pendingTimeoutSec`, else 15 minutes. It counts from the create until the sandbox is running, so the time queued and the time its pods take to start are both part of it. A sandbox not running by then is removed. A synchronous create can ask for at most the Router's maximum wait less 60 seconds (see [Synchronous create](#synchronous-create)). The create returns `503 pending_timeout` with the limit and the last queue state; a replay of its idempotency key returns `410 idempotency_key_spent` with that `pending_timeout` reason in the detail.
- A replay of an idempotency key must repeat the image, resources, `topology`, labels, node labels, priority, async mode, privileged, Docker in Pod, mounts (in any order) and env names of the first create (an empty `resources` or `topology` counts as absent; the image, resources and mounts count the same in the body and in metadata, and a resource counts the same however its quantity is written: `cpu` `4000m` and `4`, `memory` `1Gi` and `1073741824`, `gpu` `+1` and `1`), else it returns `409 idempotency_request_mismatch`. A sandbox created by an earlier control plane has no recorded request digest, and its replay is not compared, or has one that takes the resources as written, and its replay repeats them as written.
- A sandbox that runs until its deadline ends as `expired`. Kill releases the quota at once: the sandbox ends as `killed`, then its Workload is deleted. A failed Workload delete returns `500 sandbox_delete_failed`. `DELETE` of an ended sandbox returns `404 sandbox_not_found`, keeps its end reason and deletes its Workload again (`500 sandbox_delete_failed` when that delete fails), and the control plane deletes a Workload still present within an hour of the sandbox end, whatever the reason.
- A user lists and operates only their own sandboxes. Another user's sandbox returns `404`.
- The sandboxes and GPUs of an account's [sandbox keys](#sandbox-keys) and of the Claw grants the account owns count against the quota of the account, together with its own: a create with the account's SaFE API key, with one of its sandbox keys or with a key of one of its grants returns `429 grant_quota_exceeded` once the total of the workspace section, or of the workspaces without one, reaches the quota. The total is read before the create is charged and again after it: a create that takes the total past the quota is undone, with its sandbox and its idempotency key, and is charged again after a random wait of at most 50 ms, 100 ms and then 200 ms, four times in all; it returns `429 grant_quota_exceeded` when the other sandboxes of the account fill the quota, or when the fourth charge is undone. A create whose sandbox is ended before its charge is undone is not charged again. Creates that run at the same moment on different keys of one account, on any replica of the control plane, therefore never hold more than the quota together, and more of them than the quota requires may be refused; a refused create can be repeated.
- A Claw grant keeps the caps of its roles, the caps of the grant and its GPU-hour budget, and they apply within the quota of the account: its counts, its max lifetime, its max priority and its max pod size. The GPU-hour budget is set on the grant alone. A grant records whether its account is a `system-admin` (annotation `agent-sandbox.io/owner-admin`): when it is issued, and on every create where the control plane checks the owner of the grant against the SaFE API key stored with it, which it does once per create where it reviews the workspace of the owner or attests Workloads; a key that is no longer active for the owner returns `403 platform_key_rejected` there. A create and an extension read the quota of the account by that record, and an extension with a grant key does not call the identity provider. A grant without the record reads it from the stored key once. When that key is no longer active, an extension, with a key of the grant or by a `system-admin`, stays within the max lifetime of a user, and a create returns `403 platform_key_rejected` until the annotation is set on the `SandboxGrant` or a new grant is issued. Where no owner policy is applied, a grant is held to its own caps only.
- A `system-admin` operates every sandbox, including Claw grant sandboxes. An extension stays within both the caller's max lifetime and that of the account the sandbox belongs to, each read in the workspace of the sandbox, whichever key of that account created it. The owner record of an account (`owner-...`) states whether the account is a `system-admin` in the same annotation, written when the account creates or extends a sandbox with its SaFE API key; a record that does not state it is held to the longer max lifetime of a user and a `system-admin`.
- A `system-admin` or `system-admin-readonly` list returns their own sandboxes. The metadata filter `agent-sandbox.io/scope=all` lists every sandbox; those results carry `agent-sandbox.io/owner-user-id`, and the list can filter on it. Other callers ignore that filter.

## Create options

A create that sets none of the fields and metadata keys below behaves as described above.

### Image and resources

A create replaces the image and resources of its template with `image` and `resources` in the REST body, or with metadata `agent-sandbox.io/image` and `agent-sandbox.io/resources`. Both have the same effect, and each is applied when the `overrides` of the template allow it: a template of a grant or of the owner policy (see [Overrides](#overrides)), or a [user template](#user-templates).

```json
{
  "templateID": "<template-id>",
  "image": "docker.io/rocm/primusclaw:<tag>",
  "resources": { "cpu": "32", "memory": "256Gi", "gpu": "2", "ephemeralStorage": "200Gi", "ephemeralStorageLimit": "400Gi" }
}
```

```python
sbx = Sandbox.create(
    "<template-id>",
    metadata={
        "agent-sandbox.io/image": "docker.io/rocm/primusclaw:<tag>",
        "agent-sandbox.io/resources": "cpu=32,memory=256Gi,gpu=2,ephemeralStorage=200Gi,ephemeralStorageLimit=400Gi",
    },
    request_timeout=900,
)
```

`agent-sandbox.io/image` is the image reference. `agent-sandbox.io/resources` is a comma-separated list of `name=value` entries; the names are the fields of `resources` (`cpu`, `memory`, `gpu`, `ephemeralStorage`, `ephemeralStorageLimit`), each at most once. The image and the resources are set separately: a create may set one in the body and the other in metadata.

Each field replaces the template value; an empty field keeps it. `cpu`, `memory` and `ephemeralStorage` are Kubernetes quantities greater than zero and at most the template `max`; `gpu` is a whole number from 0 to 64 listed in `gpuCounts`. `ephemeralStorageLimit` sets an ephemeral-storage limit above the request: it requires `ephemeralStorage` in the same create, is at least that value, and is at most the template `max` of `ephemeral-storage`. The GPU quota is charged for the GPU count the sandbox runs with.

The grant records the `cpu`, `memory` and `ephemeralStorage` a create sets in `status.sandboxes[].resources`, and the sandbox detail and list report `cpuCount`, `memoryMB` and `diskSizeMB` from them in place of the template values.

- A malformed value (not a quantity, zero or negative, a GPU count that is not a whole number from 0 to 64) returns `400 invalid_sandbox`.
- The image set in both the body and metadata, or the resources set in both, returns `400 invalid_sandbox`; so does a `agent-sandbox.io/resources` entry that is not `name=value`, has an empty value, or has a name that is unknown or repeated.
- Any override on a template without `overrides`, on a sealed template, or outside what `overrides` allows returns `403 override_not_allowed`.
### Mounts

A create mounts directories of its workspace into the sandbox with `mounts` in the REST body, or with metadata `agent-sandbox.io/mounts`. Both have the same effect; a create sets one of them.

> **Mounts and the storage of the workspace exclude each other.** A create with mounts needs a template with `workspaceStorage: "off"`, so its sandbox mounts only the directories the create names and none of the volumes the workspace mounts by default. A template with `workspaceStorage` `on` or `readOnly` mounts the volumes of the workspace and accepts no mounts. Choose one per template.

```json
{
  "templateID": "<template-id>",
  "mounts": [
    { "path": "/shared/models", "mode": "ro" },
    { "path": "/shared/tickets/t-1", "mode": "rw" }
  ]
}
```

```python
sbx = Sandbox.create(
    "<template-id>",
    metadata={"agent-sandbox.io/mounts": "/shared/models:ro,/shared/tickets/t-1:rw"},
    request_timeout=900,
)
```

- Each directory is mounted at the same path as on the node. `mode` is `ro` (the default) or `rw`. The metadata value is a comma-separated list of `path` or `path:mode`; an empty entry, an empty value included, or an entry that ends with `:`, is malformed. In the body, `mounts` is set once and is an array of objects whose keys are `path` and `mode` as written, each a string set once. A create sets `mounts` in the body or the metadata key, not both; either counts as set with any value, also `[]`, `null` or an empty string.
- A path is absolute and clean, has at most 4095 bytes, and its segments use letters, digits, `.`, `_` and `-` and have at most 255 bytes each. A create mounts at most 8 directories, no path may equal or contain another, and none may be `/shared/bin` or `/app` (directories of the sandbox runtime), lie under one or contain one (`/shared`), or be a system directory of the node (`/etc`, `/usr`, `/var/lib`, `/run`, `/root`, `/tmp` and the like), lie under one or contain one. A mount may not equal, contain or lie under a path the template mounts (a volume mount or a layer, read from the root of the sandbox); the control plane checks this when it admits the create and again when it builds the Workload. Otherwise the create returns `400 invalid_sandbox`.
- Only a SaFE API key, or a [sandbox key](#sandbox-keys) for the paths it lists, may request mounts, on a user template with `workspaceStorage: "off"` and without hostPath volumes. A grant key, a template of a grant or of the owner policy, and a user template with any other `workspaceStorage` or with a hostPath volume get `403 mounts_not_allowed`.
- Every path must be a directory a `hostpath` volume of the workspace mounts into sandboxes, or a directory under one, and a `rw` path must be under a single such volume that is not read-only and has no `enableUserDir` or `subPath` (no other `hostpath` volume of the workspace, and none of another workspace of the cluster, contains that volume's directory or lies between it and the path). SaFE checks this when it admits the Workload; a create it refuses returns `422 sandbox_refused` with SaFE's reason. In an external workspace the same rules apply, and a path below a volume's directory is mounted only where SaFE runs with `external_execution.user_dir_mounts` on; without it a create names the volume's directory itself, and SaFE refuses a path below it when it dispatches the Workload rather than when it admits it.
- Paths are compared as written. A mount never leaves its volume. On the cluster's own nodes a symbolic link inside the volume is followed when the directory is mounted, as long as it leads to a directory of the same volume, so a workload that can write a directory above a mount path (every workload that mounts the whole volume can) decides which directory of the volume the sandbox gets there. Name paths whose parent directories only trusted workloads write, and no path inside a directory another sandbox mounts `rw`. On external nodes a path with a symbolic link on it is refused.
- The control plane passes the paths to SaFE as the Workload `hostpath` list and the `rw` paths as the annotation `primus-safe.workload.hostpath.readwrite`. On the cluster's own nodes SaFE mounts the volume's directory and reaches each path through `subPath`; a `ro` path is mounted with `recursiveReadOnly: IfPossible`, so file systems mounted below it on the node are read-only too where the node's container runtime supports it. On external nodes each path is a host path of its own, without `subPath` and without `recursiveReadOnly`.
- `ro` is a property of the mount. A privileged container can mount the directory again read-write, so `ro` does not bound a sandbox that is privileged or that runs the privileged Docker daemon of Docker in Pod.
- The sandbox detail and list report the mounts of a pending or running sandbox as metadata `agent-sandbox.io/mounts`, in the `path:mode` form, ordered by path. The mode is the one the create asked for: a `rw` path that SaFE mounts read-only when it dispatches the Workload (a path the workspace no longer lets a sandbox write) is still reported as `rw`. A sandbox that ended reports no mounts.
- The directories are not created, sized or cleaned up by the platform, and sandboxes of one caller that mount the same directory share it.

#### Example: a read-only directory and a read-write directory

1. Create a user template with the workspace's storage off. `template.workspaceStorage` is `on` (the default: the sandbox mounts the workspace's volumes as SaFE mounts them), `readOnly` (the same volumes, read-only) or `off` (none of them).

```bash
curl -s -X POST -H "Authorization: Bearer $E2B_API_KEY" -H "Content-Type: application/json" \
  $E2B_API_URL/ext/v1/templates \
  -d '{
    "name": "my-python-mounts",
    "workspace": "<workspace-id>",
    "spec": {
      "template": {
        "fromImage": "python:3.11-slim",
        "workspaceStorage": "off",
        "resources": {
          "requests": {"cpu": "1", "memory": "2Gi"},
          "limits": {"cpu": "2", "memory": "4Gi"}
        }
      }
    }
  }'
```

2. Create a sandbox that reads `/shared/models` and writes `/shared/tickets/t-1`. Both lie under a `hostpath` volume the workspace mounts into sandboxes (`GET /api/v1/workspaces/<workspace-id>` of SaFE lists the volumes).

```python
from e2b import Sandbox

sbx = Sandbox.create(
    "my-python-mounts",
    metadata={
        "agent-sandbox.io/workspace": "<workspace-id>",
        "agent-sandbox.io/mounts": "/shared/models:ro,/shared/tickets/t-1:rw",
    },
    request_timeout=900,
)
print(sbx.commands.run("ls /shared/models").stdout)
sbx.files.write("/shared/tickets/t-1/result.json", "{}")
sbx.kill()
```

3. In a sandbox that is not privileged, a write under `/shared/models` fails with a read-only file system error, and no other directory of the workspace's volumes is visible in the sandbox. The files written to `/shared/tickets/t-1` stay after the sandbox ends.

#### Deployment

- SaFE must read the annotation `primus-safe.workload.hostpath.readwrite` (AMD-AGI/Primus-SaFE#1122). An earlier SaFE ignores it and mounts every path of the create read-only.
- On a sandbox cluster with the `sandbox-pod-guardrails` policy, the parameter ConfigMap must list, for the workspace namespace, the directory of each `hostpath` volume the workspace mounts into sandboxes; a Pod with a host path outside those roots is refused where the policy binding's `validationActions` include `Deny`, and only reported with the installer's default `Audit,Warn`. See [multi-cluster.md](./multi-cluster.md).

### Metadata keys

| Key                                | Value                  | Effect                                                                 |
| ---------------------------------- | ---------------------- | ---------------------------------------------------------------------- |
| `agent-sandbox.io/label.<key>`     | label value            | Workload label `<key>=<value>`                                         |
| `agent-sandbox.io/node-labels`     | `k=v,k=v`              | Required node labels, merged into the Workload `customerLabels`        |
| `agent-sandbox.io/priority`        | `0`, `1` or `2`        | Workload priority; default the template `priority`, else `1`           |
| `agent-sandbox.io/async`           | `true` or `false`      | `true` returns `202` before the sandbox is running                     |

A value below that is invalid, reserved or not allowed is not applied; the key is kept as plain metadata and the create goes on. `agent-sandbox.io/mounts`, `agent-sandbox.io/image` and `agent-sandbox.io/resources` are not among these keys: a malformed value fails the create (see [Mounts](#mounts) and [Image and resources](#image-and-resources)).

- `label.<key>`: applied when the key is a Kubernetes qualified name, the value a label value, and the key matches an entry of `controlplane.config.e2bLabelKeyPrefixes` (`E2B_LABEL_KEY_PREFIXES`, comma-separated): an entry ending in `/` (`team/`) matches every key under it; any other entry (`primus-claw/session-id`) matches that key and the keys under it. List the exact keys a deployment needs. With no entries configured no `label.*` key is applied. Labels the platform writes (`primus-safe.*`, `agent-sandbox.io/*`, `primus-claw/owner-session-id`) are reserved, and `primus-claw/session-id` is reserved for grant keys. Any other allowed label carries the value the caller states: a reader that takes a label as identity checks the owner label `primus-safe.user.id`. The E2B list returns only the caller's own sandboxes.
- `node-labels`: applied when each key and value is a Kubernetes label key and value, a key appears once, and no key is reserved (`excluded-nodes`, `specified-nodes`, `kubernetes.io/hostname`, `autopilot.amd.com/w`, `safe-exec.amd.com/w`, keys starting with `primus-safe.`); else none is applied.
- `priority`: applied when it is an integer from 0 to 2. It sets the SaFE Workload priority, at most the template `priority` (else `1`): a higher value is lowered to it. Without it the Workload takes the template `priority`, else `1`. A resulting priority above the `maxPriority` of the account is refused with `403 priority_not_allowed` (see [Quotas](#quotas)). A template `priority` outside 0 to 2 refuses the create with `500 template_spec_invalid`. SaFE admits priority `2` only for an owner who may set high priority in the workspace.
- `async`: on when it is `true`.
- A sealed template applies no `label.*`, `node-labels` or `priority` metadata; its sandboxes take the template `priority`, else `1`, and the `maxPriority` of the account applies to them as to any create.
- `agent-sandbox.io/cluster-kind` and `agent-sandbox.io/ssh-key-sealed` are written by the control plane; a create that sets them returns `403 metadata_reserved`. `cluster-kind` is returned in `metadata`; `ssh-key-sealed` is never returned.

### Synchronous create

A create without `agent-sandbox.io/async: "true"` returns `201` once the sandbox runs, so the call stays open while the sandbox is placed. A node that has to start first, a GPU queue or an image pull can take longer than ten minutes. The Router holds the call open for as long as the create's pending wait needs, and no longer:

| The create sets                                | The Router waits for the answer                                                                                                                                           |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent-sandbox.io/pending-timeout`             | the pending timeout plus 60 seconds, which the control plane needs to end a sandbox that is not running and answer `503 pending_timeout`; at least 10 minutes             |
| no pending timeout                             | up to the default below. The Router does not see the template, whose `pendingTimeoutSec` (else 15 minutes) ends the wait in the control plane                                |
| an idempotency key (the `Idempotency-Key` header, or the metadata key `agent-sandbox.io/idempotency-key`), on a synchronous create | the default below, or the pending timeout the replay itself sets plus 60 seconds when that is longer. The control plane waits for the original sandbox and does not compare the two, so a replay of a longer original is cut unless it repeats that pending timeout |
| `agent-sandbox.io/async: "true"`               | 10 minutes, as for any other call: the call returns before the sandbox runs, with or without a key                                                                        |

The default is one hour plus 60 seconds, 3660 seconds, for a create that sets no pending timeout, and the floor for one that carries an idempotency key. A template whose `pendingTimeoutSec` is above one hour is cut at the default unless the create sets `pending-timeout`: the Router does not see the template, and the control plane keeps placing the sandbox. A create that sets a pending timeout is held for that timeout plus 60 seconds, up to one day plus 60 seconds. There is no setting for the default. The flag `--max-create-wait` is accepted and ignored. Every other call to the control plane is cut after 10 minutes with `504 upstream_timeout`.

A client has to set its own timeout on a synchronous create: a client that sets none waits for the answer of the Router, at most the default or the pending timeout plus 60 seconds above.

- The timeouts of the ingress in front of the Router depend on its class. On Higress the chart sets no timeout annotation, and `deploy/scripts/install.sh` disables the stream idle timeout of the gateway on the routes `agent-sandbox-public`, `agent-sandbox-router` (when the router host is served) and `agent-sandbox-upstream` (when `UPSTREAM_INGRESS_HOST` is set); an Ingress installed without `install.sh` keeps the idle timeout of the gateway, 180 seconds on a default install. On nginx the chart sets `proxy-read-timeout` and `proxy-send-timeout` to 86460 seconds, one day plus 60 seconds, the longest the Router holds a call; nginx applies 60 seconds when they are unset. A create whose `pending-timeout` plus 60 seconds elapses ends with `503 pending_timeout` from the Router; read the sandbox on the [extension routes](#extension-routes).
- The Router reads the body of an E2B create to find its metadata: a body larger than 1 MiB is refused with `413 invalid_sandbox`, and one that takes longer than 15 seconds to arrive with `408 request_timeout`.
- A template whose `pendingTimeoutSec` is above one hour is not refused: the Router does not read the template, so the call ends at the default with `504 upstream_timeout` while the sandbox is still being placed. Set `pending-timeout` to the template's wait, which also replaces it.
- A `504 upstream_timeout` on a create, or a client that gave up (for instance the SDK's own `request_timeout`), does not stop the placement. Repeat the same create with the same idempotency key (the `Idempotency-Key` header, or the metadata key `agent-sandbox.io/idempotency-key`) and the same `pending-timeout` when the original set one above one hour: the replay is held for the default, or for the pending timeout it repeats plus 60 seconds when that is longer, and returns the sandbox with `201`, or `410 idempotency_key_spent` with the end reason if it ended. A replay that sets a shorter pending timeout, or none, is cut at the default while the original is still being placed. Do not create another. A pending sandbox is not in `GET /sandboxes`; `GET /ext/v1/sandboxes/{id}` reports it.

The E2B Python SDK (2.67.1) cannot read the `202` reply of an async create, so a caller that uses the SDK creates synchronously. It sets `pending-timeout` and an SDK `request_timeout` of at least that plus 60 seconds (the SDK's default is 60 seconds), and an idempotency key it can repeat:

```python
from e2b import Sandbox

sbx = Sandbox.create(
    "<template-id>",
    timeout=1800,
    metadata={
        "agent-sandbox.io/pending-timeout": "1800",
        "agent-sandbox.io/idempotency-key": "<key of a-z, 0-9 and ->",
    },
    request_timeout=1860,
)
```

### Async create

With `agent-sandbox.io/async: "true"` the create returns `202 Accepted` once the quota is charged. The body carries `sandboxID`, `templateID`, `envdAccessToken`, `metadata` and `state: "pending"`. The control plane keeps placing the sandbox with the same pending timeout; a sandbox that fails or is not running in time is ended.

- The Python E2B SDK (`Sandbox.create`) parses only a `201` body, so it raises `Body of the request is None` on the `202`. Read the answer from the raw response instead: `post_v2_sandboxes.sync_detailed(...)` returns the status code and `json.loads(res.content)["sandboxID"]`, or send `POST /v2/sandboxes` directly. The JavaScript SDK parses the `202` body.
- A replay of the idempotency key returns `202` with `state: "pending"` while the sandbox is pending, `201` once it runs, and `410 idempotency_key_spent` after it ended.
- `DELETE /sandboxes/{id}` of a pending sandbox ends it as `killed` and removes its Workload.
- The placement is cancelled on the control-plane replica that runs it. With several replicas, a `DELETE` served by another replica ends the sandbox; a Workload the placement submits afterwards is deleted when the placement finds the sandbox ended, or by the leftover sweep. The placement of a sandbox of a [sandbox key](#sandbox-keys) finds so at its next renewal, within 10 seconds.
- The E2B routes find only a running sandbox: `GET /sandboxes/{id}`, `POST /sandboxes/{id}/connect`, `POST /sandboxes/{id}/timeout`, metrics and logs return `404 sandbox_not_found` for a pending or ended sandbox, and `GET /sandboxes` does not list it. Its state is read on the [extension routes](#extension-routes).

### Extension routes

These routes are not part of the E2B API. They take the same keys as the E2B routes and report a sandbox in every state, created with or without `async`.

| Method | Path                           | Response                                                                 |
| ------ | ------------------------------ | ------------------------------------------------------------------------ |
| GET    | `/ext/v1/sandboxes/{id}`       | `200` with the sandbox detail in any state; `404 sandbox_not_found` for a sandbox of another role or user |
| GET    | `/ext/v1/sandboxes`            | `200` with a JSON array, as `GET /sandboxes`; `state` also takes `pending` |

`/ext/v1/files` reads and writes files in the sandbox workspace with the data-plane headers of the E2B file API (`E2b-Sandbox-Id` and `X-Access-Token`). Paths are relative to the workspace root.

| Method | Path                           | Response                                                                 |
| ------ | ------------------------------ | ------------------------------------------------------------------------ |
| POST   | `/ext/v1/files`                | Upload, as JSON Base64 or multipart                                      |
| GET    | `/ext/v1/files/{path}`         | The file bytes                                                           |
| GET    | `/ext/v1/files?path={dir}`     | `200` `{"files": [{name, size, mode, is_dir, mtime}]}`                   |
| DELETE | `/ext/v1/files/{path}`         | `204`; a directory is deleted with its contents                          |

The detail is the `GET /sandboxes/{id}` body with these fields:

| `state`   | Extra fields                                                                                                 |
| --------- | ------------------------------------------------------------------------------------------------------------ |
| `pending` | no `endAt` and no `timeoutAt`, since the timeout counts from running; `startedAt` is the create time; `queuePosition`: the Workload queue position, when known; `pendingReason`: the Workload status text, up to 4096 bytes; `workloadPhase`: the Workload phase, when known; `pendingPods` and `pods`: the Workload pods |
| `running` | `timeoutAt`: the deadline, equal to `endAt`; `workloadPhase` and `pods`, when the Workload is read           |
| `ended`   | `endReason`: the end reason, such as `killed`, `expired`, `pending_timeout: ...`, `sandbox_create_failed: ...` or `workload_finished: ...`; `endPod`: the pod the sandbox ended with, when known; `endAt` is the end time; `timeoutAt`: the deadline it had while it ran |

Each `pendingPods` entry carries `name`, `phase`, `node`, `hostIP`, `podIP`, `startTime` and `containerCount`, each when SaFE reports it. A pod with a node, an IP, a start time or containers has been scheduled.

Each `pods` entry carries `name`, `phase`, `node`, `hostIP`, `podIP`, `startTime`, `endTime`, `message` (the pod failure message) and `containers`, each when SaFE reports it; a container carries `name` and, once terminated, `exitCode`, `reason` (such as `OOMKilled`) and `message`.

`endPod` is the failed pod that ended last, else the pod that ended last: `name`, `node`, `phase`, `message`, and the `exitCode` and `reason` of its first container that exited non-zero, else of its first container that reports an exit code. It is recorded for a create that failed and for a sandbox ended as `workload_finished`, or as `expired` with its Workload still present.

A running sandbox whose Workload reaches `Failed`, `Succeeded` or `Stopped` is ended by the control plane, on the next read of the sandbox (its detail, or a list with the sandbox on its page) or the next grant reconcile: it ends as `workload_finished: <failure text>`, its quota is released, and its Workload is deleted. The failure text names the Workload phase and the failure SaFE reports, such as a container exit or a lost node. A Workload whose `status.endTime` is at or after the deadline of the sandbox ends the sandbox as `expired` instead: the sandbox ran until its deadline. A running sandbox whose Workload is not found ends on the next read or reconcile after its deadline as `expired`, and on the next reconcile before its deadline as `missing`.

A command that still runs when its sandbox is ended has up to 10 seconds to finish, under the egress policy of the sandbox, and is killed then. This holds for `DELETE /sandboxes/{id}`, for the revoke of a sandbox key and for the end of the timeout. The sandbox is no longer listed in that time, and its envd takes no new request.

The times of a sandbox are those of its SaFE Workload:

| Field       | While it runs                                                                  | Once it ended                                                                 |
| ----------- | ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| `startedAt` | the Workload's `status.startTime`                                              | the same                                                                      |
| `timeoutAt` | the deadline SaFE stops the Workload at: `status.startTime` plus `spec.timeout` | the deadline it had when it ended                                             |
| `endAt`     | equal to `timeoutAt`                                                           | the Workload's `status.endTime` for a sandbox ended as `workload_finished`, or as `expired` with its Workload still present; `timeoutAt` for one ended as `expired` with its Workload not found; else the time the control plane ended it |

`POST /sandboxes/{id}/timeout` moves the deadline to the time of the call plus the new timeout, and `timeoutAt` and `endAt` follow it. The GPU time of a sandbox counts from `startedAt` to `endAt`. A sandbox of the `direct` backend, and one that never ran, has no Workload times: `startedAt` is the time the control plane recorded it running, else its create time, and `timeoutAt` is set only once it runs.

`GET /sandboxes` lists running sandboxes. The `state` query takes `running` and `paused`, comma-separated or repeated; no sandbox is paused. `GET /ext/v1/sandboxes` also takes `pending` and lists a pending sandbox with the fields above. Ended sandboxes are not listed: a list reads the Workload of each running sandbox on its page, eight at a time and each within 5 seconds, reports the times above, and ends and leaves out a sandbox whose Workload finished, so a page can hold fewer sandboxes than its `limit`. A sandbox whose Workload is not read in that time is listed with the times on its record. The `metadata` query matches caller metadata, including `agent-sandbox.io/label.<key>`, for example `GET /ext/v1/sandboxes?metadata=agent-sandbox.io%2Flabel.primus-claw%2Fsession%3Ds1&state=running,pending`.

`GET /sandboxes/{id}/metrics` returns the sandbox's resource samples from the last hour, one every 5 seconds, within the optional `start` and `end` query bounds in Unix seconds. Each sample has the E2B fields (`cpuCount`, `cpuUsedPct`, `memUsed`, `memTotal`, `memCache`, `diskUsed`, `diskTotal`) and, for a GPU sandbox, `gpus` with `busyPct`, `vramUsed` and `vramTotal` per GPU. `GET /sandboxes/metrics?sandbox_ids=a,b` (at most 100 distinct ids) returns `{"sandboxes": {"<id>": sample}}` with the newest sample of each named running sandbox the key may read; other ids are left out. For a multi-node sandbox the samples of its envd Pods are added up per 5-second interval: counts and bytes are summed, `cpuUsedPct` is weighted by `cpuCount`, and `gpus` lists every Pod's GPUs with their `pod`. Each such sample carries `podCount`, the sandbox's envd Pods, and `podsReported`, the Pods whose samples it adds up; a Pod that cannot be read within 3 seconds, or has no sample in the interval, is left out of it, and the newest sample leaves out a Pod whose newest sample is more than 10 seconds older than the others. The batch route answers within 15 seconds. The Router exports the newest sample of each sandbox Pod in its cluster on `/metrics` as `sandbox_*` series with a `pod` label. `GET /sandboxes/{id}/logs` returns `200` with empty `logs` and `logEntries`.

### Cluster create

A create on a cluster template may change its roles with `topology`, within the template bounds. A create without `topology` runs the template defaults.

```json
{
  "templateID": "<cluster-template-id>",
  "topology": {
    "roles": {
      "worker": { "replicas": 4, "gpus": 4, "cpu": "96", "env": { "NCCL_DEBUG": "INFO" } }
    },
    "options": {},
    "env": { "MODEL": "<model>" }
  }
}
```

| Field                         | Meaning                                                                                   |
| ----------------------------- | ----------------------------------------------------------------------------------------- |
| `roles.<name>.replicas`       | Pod count, from 1 to the role `maxReplicas`                                               |
| `roles.<name>.gpus`           | GPUs per pod: the role `gpus` or a value in its `gpuCounts`                                |
| `roles.<name>.cpu`, `memory`, `ephemeralStorage` | Size per pod, at most the role `max`                                   |
| `roles.<name>.sharedMemory`   | `/dev/shm` per pod, at most the role memory                                               |
| `roles.<name>.multinode`      | The role pods form one group spanning `replicas` nodes; the create decides, the template does not bound it. Read only by `InferaDeployment` |
| `roles.<name>.env`            | Env exported in the role entry point; names must be in the role `acceptedEnvs`            |
| `options`                     | Replaces template options of the same key; a key the template does not set is refused     |
| `env`                         | Env for every pod; names must be in the cluster `acceptedEnvs`                            |

- A role name not in the template, `topology` on a template without `cluster`, `resources` on a cluster template, `multinode` on a kind other than `InferaDeployment`, a value that is not a positive quantity, or a value with a control character returns `400 invalid_sandbox`.
- A value outside the template bounds, an option the template does not set, or a `memory` below the role `sharedMemory` returns `403 override_not_allowed`; an env name not accepted returns `403 env_not_allowed`.
- The GPU quota is charged for the sum of `replicas` x `gpus` over all roles.
- The cluster is running once every role has as many live pods as `replicas`. The pending timeout and `async` apply as for one pod.

Every pod of an SSH role that is not `multinode` runs sshd on the same port. A role with `rdmaResource` runs on the host network, so two of its pods on one node collide on that port and the second pod fails; such a role with more than one replica sizes each pod to take a whole node.

When a role sets `ssh`, the control plane generates an SSH key pair per sandbox. The private key is returned as `sshPrivateKey` (PEM) only by the create and by a replay of its idempotency key; connect, get, list and the extension routes do not return it. It is stored sealed, never appears in `metadata`, logs or error bodies, and ends with the sandbox.

`GET /sandboxes/{id}` of a running cluster sandbox carries `cluster`:

```json
{
  "cluster": {
    "kind": "RayJob",
    "serviceURL": "http://<sandbox-id>.<workspace>.svc.cluster.local:8000",
    "sshUser": "root",
    "roles": {
      "head":   [{ "name": "<pod>", "ip": "10.0.0.8", "node": "<node>", "index": 0, "sshPort": 25010 }],
      "worker": [{ "name": "<pod>", "ip": "10.0.0.9", "node": "<node>", "index": 0, "sshPort": 25020 }]
    }
  }
}
```

| Field            | Meaning                                                                              |
| ---------------- | ------------------------------------------------------------------------------------ |
| `kind`           | Workload kind                                                                        |
| `serviceURL`     | In-cluster URL of the cluster Service                                                |
| `sshUser`        | SSH user of the pods; set when a role runs sshd                                      |
| `roles.<name>`   | Live pods of the role, ordered by `index`                                            |
| `index`          | Ordinal of the pod in a `multinode` role; `0` otherwise                              |
| `sshPort`        | sshd port of the pod; set on an SSH role                                             |

Connect with `ssh -i <key> -p <sshPort> <sshUser>@<ip>` from a host that reaches the pod network.

## Example

```python
from e2b import Sandbox

sbx = Sandbox.create(
    "<template-id>",
    timeout=1800,
    metadata={"agent-sandbox.io/workspace": "<workspace-id>"},
    # envs={"<ACCEPTED_ENV>": "<value>"},
    request_timeout=900,
)
print(sbx.sandbox_id)

# Template that is not sealed
print(sbx.commands.run("echo hello").stdout)

# Sealed template: write inputs, read outputs
# sbx.files.write("<input-dir>/spec.json", "{}")
# print(sbx.files.read("<output-dir>/result.json"))

sbx.set_timeout(3600)
print([s.sandbox_id for s in Sandbox.list().next_items()])
sbx.kill()
```

Control plane with curl:

```bash
curl -s -H "X-API-Key: $E2B_API_KEY" $E2B_API_URL/sandboxes
curl -s -X POST -H "X-API-Key: $E2B_API_KEY" -H "Content-Type: application/json" \
  -d '{"templateID":"<template-id>","timeout":1800}' $E2B_API_URL/sandboxes
curl -s -X POST -H "X-API-Key: $E2B_API_KEY" -H "Content-Type: application/json" \
  -d '{"timeout":3600}' $E2B_API_URL/sandboxes/<sandboxID>/timeout
curl -s -X DELETE -H "X-API-Key: $E2B_API_KEY" $E2B_API_URL/sandboxes/<sandboxID>
```

## SDK versions

The control plane is read by E2B Python SDK 2.51 and later, including 2.67.x. Since 2.67.0 the SDK's models require two keys in every sandbox detail (`GET /sandboxes/{id}`) and every item of the lists (`GET /sandboxes`, `GET /v2/sandboxes`), and read them with no default, so a body without them raises `KeyError` in `Sandbox.get_info()` and `Sandbox.list()`:

| Key                      | E2B meaning                                                                                                      | Value here |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------- | ---------- |
| `pausedRetentionSeconds` | Seconds a sandbox may stay paused and unused before it is deleted; `null` when no retention is set               | `null`     |
| `expiresAt`              | When the paused sandbox will be deleted (date-time); `null` while it runs or pauses and when no retention is set | `null`     |

A sandbox here is read and listed only while it runs, nothing pauses it, and there is no paused retention, so both keys are always `null`. `expiresAt` is not the end of a running sandbox: that is `endAt`. Pause and `set_paused_retention()` are not served. The create and connect body has neither key. `pkg/e2b/testdata/e2b_required_keys.json` lists the keys each SDK version reads, per schema, and the tests check every body against it and read the handler's responses with the real SDK (2.66.0 and 2.67.0 in CI).

## SDK networking

The E2B SDK uses the pyqwest HTTP client, which resolves names with its own resolver and trusts its bundled CA set. On hosts that rely on the system resolver or a private CA, build its transports with system DNS and the CA chain before importing `e2b`:

```python
import pyqwest

CA = open("/path/to/ca-chain.pem", "rb").read()

def _with_system_dns(cls):
    """Build pyqwest transports with system DNS and the given CA chain."""
    def make(*args, **kwargs):
        kwargs["use_system_dns"] = True
        kwargs["tls_ca_cert"] = CA
        kwargs["tls_include_system_certs"] = True
        return cls(*args, **kwargs)
    return make

pyqwest.HTTPTransport = _with_system_dns(pyqwest.HTTPTransport)
pyqwest.SyncHTTPTransport = _with_system_dns(pyqwest.SyncHTTPTransport)

from e2b import Sandbox
```

## Errors

| Status | Code                    | Meaning                                           |
| ------ | ----------------------- | ------------------------------------------------- |
| 401    | `invalid_key`           | Key is unknown, inactive, or expired              |
| 403    | `timeout_not_allowed`   | The sandbox has no time left in its max lifetime  |
| 400    | `workspace_mismatch`    | Workspace metadata differs from the template's    |
| 400    | `workspace_required`    | The caller must set metadata `agent-sandbox.io/workspace` |
| 400    | `template_name_reserved` | A user template name starts with `e2b-`          |
| 400    | `template_field_not_allowed` | A non-admin caller set a restricted template field |
| 403    | `template_not_allowed`  | Template is not allowed for the caller; a grant key gets it for any template its role does not hold |
| 403    | `metadata_reserved`     | Create metadata sets a key the control plane writes |
| 400    | `safe_backend_required` | The create needs the SaFE backend and the direct backend serves it |
| 403    | `env_not_allowed`       | Environment variable is not accepted              |
| 400    | `invalid_sandbox`       | A create field or metadata value is malformed |
| 408    | `request_timeout`       | The body of a create took longer than 15 seconds to arrive |
| 413    | `invalid_sandbox`       | The body of a create is larger than 1 MiB         |
| 403    | `override_not_allowed`  | Image, resource or topology override is outside the template bounds |
| 403    | `priority_not_allowed`  | The priority of the create or of its template is above the max priority of the account |
| 403    | `resources_not_allowed` | A pod of the sandbox is above the max cpu, memory or pod storage of the account |
| 403    | `mounts_not_allowed`    | The create sets mounts with a grant key, with a sandbox key that does not list them, or on a template that is not a user template with `workspaceStorage: "off"` and without hostPath volumes |
| 403    | `keys_not_allowed`      | A grant key or a sandbox key called `/ext/v1/keys` |
| 403    | `docker_in_pod_not_allowed` | A create with a sandbox key requests Docker in Pod |
| 403    | `egress_policy_not_allowed` | A sandbox key issued with `egressPolicy: "llm-only"` sets the egress policy to `default` |
| 400    | `invalid_key_request`   | A sandbox key request is malformed, or asks for more than the quota of the account |
| 413    | `invalid_key_request`   | The body of a sandbox key request is larger than 1 MiB |
| 404    | `key_not_found`         | No sandbox key of the caller has this id, or its record is deleted |
| 429    | `key_limit_exceeded`    | The account holds 256 usable sandbox keys         |
| 403    | `platform_key_rejected` | The SaFE API key that issued the sandbox key is no longer active |
| 403    | `user_not_in_workspace` | Caller is not a member of the workspace           |
| 403    | `sealed_denied`         | Path or call is outside the sealed allow-list     |
| 404    | `template_not_found`    | No template the caller may use has this id        |
| 404    | `sandbox_not_found`     | Sandbox does not exist, belongs to another user, or is not running (E2B routes) |
| 409    | `idempotency_request_mismatch` | A replay of the idempotency key differs from the first create |
| 410    | `idempotency_key_spent` | Key already ended; the detail carries the reason  |
| 500    | `sandbox_delete_failed` | The Workload delete failed; the sandbox is ended and a repeated `DELETE` deletes it again. On `DELETE /ext/v1/keys/{id}`: a sandbox of the key is not ended, is still being placed, or has a Workload that is not being deleted; the key is revoked and a repeated `DELETE` ends what is left |
| 422    | `sandbox_refused`       | The cluster refused the sandbox Pod or its SaFE Workload (for example an admission webhook denied it); the detail carries the refusal. Retrying the same request fails the same way. Also a create whose user template changed after it was admitted, which can be repeated |
| 500    | `owner_policy_invalid`  | Owner policy was rejected; the cause is in the control plane log |
| 503    | `owner_policy_not_applied` | Owner policy is missing or not applied yet     |
| 503    | `pending_timeout`       | Sandbox was not running within the pending timeout |
| 503    | `identity_unavailable`  | Identity or the user record cannot be read        |
| 504    | `upstream_timeout`      | The gateway stopped waiting; a create is still pending in the control plane, so repeat it with the same idempotency key, or read it on `GET /ext/v1/sandboxes`, before creating another |

A create that waits for a free GPU stays pending until the Workload is scheduled; a larger `request_timeout` keeps the call open while it waits, up to the limits of a [synchronous create](#synchronous-create).
