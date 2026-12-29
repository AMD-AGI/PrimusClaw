# Claw Deployment Guide

Complete deployment guide for deploying Claw into the
`primus-claw` Kubernetes namespace.

## Architecture

```
Browser / MCP Client
        │ HTTPS
        ▼
   Higress Ingress (/claw-api)
        │
        ▼
┌──────────────── primus-claw namespace ────────────────┐
│  primus-claw-api (Deployment)                         │
│    ├── PostgreSQL (PGO) ── primus-claw database       │
│    ├── NATS JetStream (claw-nats, 3-node cluster)     │
│    └── MinIO (minio ns, cross-namespace)              │
│                                                       │
│  primus-claw-brain (Deployment)                       │
│    ├── NATS JetStream consumer                        │
│    ├── Sandbox control plane (E2B API)                │
│    └── LiteLLM Gateway (LLM proxy)                    │
└───────────────────────────────────────────────────────┘
```

## Prerequisites

| Dependency   | Requirement                                              |
|--------------|----------------------------------------------------------|
| Kubernetes   | 1.27+, `kubectl` configured                             |
| Helm         | 3.x (`helm repo add nats https://nats-io.github.io/k8s/helm/charts/`) |
| PostgreSQL   | PGO-managed cluster in `primus-claw` with Secret `primus-claw-pguser-postgres` |
| MinIO        | Running in `minio` namespace, accessible at `minio.minio.svc.cluster.local:9000`, with the `S3_BUCKET` bucket (default `claw`) already created — no script creates it |
| Container image | A release, `docker.io/rocm/primusclaw:claw-<version>` (the default), or `<REGISTRY>/claw:<TAG>` of your own, built and pushed |
| Ingress      | Higress ingress controller installed                     |
| Sandbox namespace | The namespace named by `secret.sandboxNamespace` must already exist. Sandboxes without a request-supplied `workspace_id` are created there by the agent-sandbox router; the chart does not create it, and install fails early if it is missing. Defaults to `default`. |

## Quick Start (One-Click)

```bash
# 1. Copy/fill per-env values (contains secrets; do not commit)
cp deploy/values.example.env deploy/values.primus-claw.env

# 2. Deploy everything: a release, docker.io/rocm/primusclaw:claw-$VERSION, where
#    VERSION is the X.Y.Z of a claw-vX.Y.Z tag on the GitHub Releases page
VERSION=X.Y.Z   # replace with that X.Y.Z
TAG=claw-$VERSION bash deploy/deploy.sh
#    or an image of your own, myregistry.com/team/claw:v1.0.0
REGISTRY=myregistry.com/team TAG=v1.0.0 bash deploy/deploy.sh
```

### Upgrade Note: BYOK Verification Protocol

Manual `.env` or non-Helm deployments upgrading to this version must set
`BYOK_VERIFY_API_STYLE`. Use `openai` for LiteLLM and other OpenAI-compatible
gateways, or `anthropic` for the native Anthropic API. Helm and the one-click
deployment script populate this value automatically.

### Upgrade Note: Multi-Node Topology Handoff

Multi-node sandboxes now also receive their cluster topology as a file,
`/tmp/claw-topology/topology.json` (directory mode 0700, outside the synced
workspace), named by `TOPOLOGY_HANDOFF_FILE`. The older `HYPERLOOM_MN_EXT_*`,
`INFERENCE_OPTIMIZER_MN_BACKEND` and `INFERENCE_OPTIMIZER_NODES` variables are
still set while `LEGACY_TOPOLOGY_ENV` is `true` (the default). Do not set
`LEGACY_TOPOLOGY_ENV=false` until every reader of the topology has moved to the
file: the released reader does not read it yet, so turning the flag off breaks
multi-node runs.

atomesh and sglangrouter sandboxes receive neither the file nor those variables.
They get the whole cluster as one JSON node list in `HYPERLOOM_MN_NODE_LIST`
(the InferenceSuite multi-node input: framework, model, the router service URL
and the prefill / decode engine URLs, router / prefill / decode hosts, GPUs per
node, SSH port, user and key path, transfer backend, optional per-role topology
and args, `launch_mode: in_place`), and no other multi-node variable. A
Hyperloom that does not read the node list cannot drive these clusters.

An infera cluster of `infera.engine.sglang` engines gets the same node list
(`frontend: infera`, `launch_mode: direct`) in addition to the topology file and
the variables above; a reader that knows the node list prefers it.

### Upgrade Note: Multi-Node Default Timeout

The multi-node workload lifetime used when a request carries no timeout is now
configurable through `MULTI_NODE_DEFAULT_TIMEOUT_SECONDS` and defaults to
`86400` (24h), replacing the previously hardcoded `90000` (25h). The value is
the total lifetime, so any graceful-shutdown allowance has to be part of it. To
keep the old behaviour on an existing deployment, set
`MULTI_NODE_DEFAULT_TIMEOUT_SECONDS=90000`.

### Upgrade Note: Sandboxes Through the E2B API

Claw creates, finds, waits on, stops and reads every sandbox through the
sandbox control plane's E2B API, with the requesting user's key. Hands, app,
review and multi-node cluster sandboxes are E2B sandboxes.
`CLAW_DEPLOY_MODE=kubernetes` is refused at start-up, and `deploy.sh` and
`upgrade.sh` refuse a namespace whose `primus-claw-secrets` records it. A
release that left `CLAW_DEPLOY_MODE` unset installed the kubernetes (BYOK)
mode; its BYOK users and their sessions do not carry over.

Before upgrading Claw:

1. Upgrade the sandbox control plane to the release that lists pending
   sandboxes and records `endPod`, and apply its SandboxGrant CRD first
   (`sandbox/deploy/crds/runtime/sandboxgrant-crd.yaml`).
2. Set the control plane's `E2B_LABEL_KEY_PREFIXES`
   (`controlplane.config.e2bLabelKeyPrefixes`) to include `primus-claw/` and
   `team`. Teardown lists a session's sandboxes by the `primus-claw/session-id`,
   `primus-claw/message-id`, `primus-claw/component` and
   `primus-claw/mn-backend` labels. The control plane puts only labels under
   these prefixes on the sandbox pods: without them a Hands pod carries neither
   `primus-claw/component` nor `team`, so the Hands NetworkPolicies
   (`networkPolicy.sandboxEgress` / `sandboxIngress`, selecting
   `primus-claw/component: hands`) do not select it, and
   `sandbox-pod-guardrails` may not treat it as a sandbox pod.
3. Register the E2B templates Claw uses and set them in `values.<ns>.env`:
   `E2B_HANDS_TEMPLATE`, `E2B_REVIEW_TEMPLATE`, `E2B_CLUSTER_TEMPLATES`
   and `E2B_HANDS_ENV_NAMES` (`brain.e2b.*`). These, `E2B_API_URL` and
   `E2B_SANDBOX_URL` are recorded in `values.<ns>.env` and re-rendered by
   `upgrade.sh`.

Settings:

| Setting | Read by | Meaning |
|---|---|---|
| `E2B_API_URL` (`grantSigningKey.e2bApiUrl`) | api, brain | Control plane base URL; empty uses `SAFE_API_URL`. |
| `SANDBOX_ROUTER_URL` (`secret.sandboxRouterUrl`) | brain | Required. Exec, the jobs probe and the port proxy go through the Router only; Brain refuses to start without it. |
| `SAFE_API_URL` | api, brain | Sign-in under `CLAW_AUTH_PROVIDER=safe`, `/v1/me`, images, MCP models and the workspace detail of an app run. |

`AUTH_INTERNAL_TOKEN` is required: `deploy.sh` stops when neither
`values.<ns>.env` nor the environment sets it.

An app run's sandbox is created from the Hands template, so the env it boots
with is cut to `E2B_HANDS_ENV_NAMES`; the app's start command still receives
the whole `sandbox_spec.env`. An image entrypoint that reads another variable
at boot does not see it.

The browser terminal (`/v1/sessions/:id/terminal`, its ticket and WebSocket
routes and the `TERMINAL_*` settings) is removed: an E2B sandbox has no web
terminal. The API no longer creates `claw_terminal_tickets`; an existing table
is left as it is.

The script performs these steps in order:

1. **PGO** — `helm install primus-pgo` into the namespace (skip with `--skip-pgo`)
2. **NATS** — `helm upgrade --install primus-claw-nats` (3-node JetStream cluster)
3. **PostgreSQL** — create the PostgresCluster, wait for it, grant on the app database
4. **Helm chart** — Secret → Services → API → Brain → Ingress
5. **Rollout wait** — `kubectl rollout status` for the API and Brain Deployments
6. **Health check** — `curl` API `/health` endpoint
7. **Lifecycle rules** — Prints manual command for `minio-lifecycle.py`

The script does **not** create the S3 bucket. MinIO is provisioned out-of-band
(see the note at the top of `deploy.sh`), and nothing in this repository issues
a `CreateBucket` — so the bucket named by `S3_BUCKET` (default `claw`) has to
exist before the first session runs, or workspace sync has nowhere to write.

### Deploy Script Flags

| Flag                | Effect                                        |
|---------------------|-----------------------------------------------|
| `--dry-run`            | Print what would be applied, no changes made      |
| `--skip-pgo`           | Skip the PGO operator install (reuse existing)    |
| `--skip-nats`          | Skip NATS Helm install (reuse existing)           |
| `--skip-pg`            | Skip PostgresCluster creation, readiness and grants |
| `--skip-lifecycle`     | Skip lifecycle rules reminder                     |
| `--skip-shared-assets` | Skip writing hands-binary to the shared volume (a sandbox then uses the file there only while it is Brain's own binary) |

## Configuration Reference

### ConfigMap (`claw-config`)

| Variable                       | Description                              | Default                                              |
|--------------------------------|------------------------------------------|------------------------------------------------------|
| `NATS_URL`                     | NATS JetStream endpoint                  | `nats://claw-nats.primus-claw.svc.cluster.local:4222` |
| `POSTGRES_DB`                  | Target database name                     | `primus-claw`                                        |
| `POSTGRES_SSLMODE`             | PG SSL mode                              | `require`                                            |
| `SAFE_API_URL`                 | SaFE platform base URL                   | `https://cluster.example.com`                |
| `SANDBOX_NAMESPACE`            | SaFE sandbox namespace; the default workspace of a sandbox, also the one `GET /v1/me` names as `sandbox.defaultWorkspaceId` when the caller has it | `example-sandbox`                                     |
| `SANDBOX_CPU_NAMESPACE`        | Optional. A separate SaFE workspace for sandboxes that ask for no GPU (`gpu` absent or 0); `SANDBOX_NAMESPACE` is then the GPU workspace. A sandbox that asks for a GPU never goes here, even when a request names this workspace, and neither does a multi-node cluster; the Hands sandbox of a multi-node run goes next to its cluster, whatever it asks for. A workspace a request names still wins otherwise. `GET /v1/me` names this one as the default, reports in `sandbox.cpu` whether the caller can have a sandbox in it, and the API stamps no default workspace on tasks (Brain picks per sandbox). Set it on api and brain (`EXTRA_ENV_API_` / `EXTRA_ENV_BRAIN_`) | unset: one workspace for every sandbox |
| `SANDBOX_ALLOWED_NAMESPACES`   | Optional. The SaFE workspaces a sandbox may be created in, comma or space separated: those whose network policies isolate a sandbox. `SANDBOX_NAMESPACE` and `SANDBOX_CPU_NAMESPACE` are always included. A request naming another workspace (a message, a session, a DAG node sandbox, an application run or its grant, an A2A send) is refused with 400 `sandbox_workspace_not_allowed`, and Brain refuses to create a sandbox or multi-node cluster there; the workspace Brain falls back to on its own (`default` when `SANDBOX_NAMESPACE` is unset) is always allowed. Set it on api and brain (`EXTRA_ENV_API_` / `EXTRA_ENV_BRAIN_`) | unset: every workspace |
| `ANTHROPIC_BASE_URL`           | LLM gateway URL                          | `https://cluster.example.com/llm-gateway`   |
| `S3_ENDPOINT`                  | MinIO / S3 endpoint                      | `http://minio.minio.svc.cluster.local:9000`          |
| `S3_SANDBOX_ENDPOINT`          | S3 endpoint as sandboxes reach it, for presigned URLs (default: `S3_API_ENDPOINT`) | `https://cluster.example.com` |
| `S3_BUCKET`                    | S3 bucket name                           | `claw`                                               |
| `MAX_TURNS`                    | Agent loop max turns                     | `2000`                                               |
| `MAX_CONCURRENT`               | Max concurrent Brain sessions            | `3`                                                  |
| `API_PORT`                     | API listen port                          | `8200`                                               |
| `MCP_TOOL_CATALOG_FILE`        | Optional path to a **full** MCP tool catalog JSON that *replaces* the built-in `TOOL_CATALOG` (one place to configure for that deployment). Unset, missing, unreadable, invalid, or a file that weakens a built-in write keeps the built-in table. Re-read when the file's mtime changes (api and brain; the router's allowlist uses the live catalog each turn). Set on **api and brain**. | unset |

#### MCP tool catalog file (optional ConfigMap)

To change catalogued MCP tools without rebuilding Claw, mount a ConfigMap that holds the **complete** catalog (every server Claw needs, not a partial overlay) and point both pods at the file. Example with built-in tools plus SaFE ops-read: [`examples/mcp-tool-catalog.ops-read.json`](examples/mcp-tool-catalog.ops-read.json).

In `values.<ns>.env` (consumed by `upgrade.sh` / `deploy.sh`). The whole ConfigMap is mounted as a directory; point the env at the key file inside it:

```bash
EXTRA_CONFIGMAP_MOUNTS_API=claw-mcp-tool-catalog:/etc/claw/mcp-tool-catalog
EXTRA_CONFIGMAP_MOUNTS_BRAIN=claw-mcp-tool-catalog:/etc/claw/mcp-tool-catalog
EXTRA_ENV_API_MCP_TOOL_CATALOG_FILE=/etc/claw/mcp-tool-catalog/mcp-tool-catalog.json
EXTRA_ENV_BRAIN_MCP_TOOL_CATALOG_FILE=/etc/claw/mcp-tool-catalog/mcp-tool-catalog.json
```

Create or replace the ConfigMap from the example:

```bash
kubectl -n <ns> create configmap claw-mcp-tool-catalog \
  --from-file=mcp-tool-catalog.json=claw/deploy/examples/mcp-tool-catalog.ops-read.json \
  --dry-run=client -o yaml | kubectl apply -f -
```

A file that demotes a built-in write, drops a built-in server, removes a built-in `notForRouter`/`askFirst` entry, newly marks a built-in write as `releasable`, or uses wildcard tool names is rejected. A bad reload keeps the last accepted catalog for that path when one exists (otherwise the built-in table). Logged on api/brain.

### Secret (`primus-claw-secrets`)

| Key                    | Description                                          |
|------------------------|------------------------------------------------------|
| `AUTH_INTERNAL_TOKEN`  | Required. Shared secret used only for Brain↔Hands / Brain↔API auth and SaFE auth headers; must match the SaFE apiserver token |
| `ANTHROPIC_AUTH_TOKEN` | LLM gateway auth token                               |
| `OPENAI_API_KEY`       | OpenAI API key (for LiteLLM routing)                 |
| `S3_ACCESS_KEY`        | MinIO access key                                     |
| `S3_SECRET_KEY`        | MinIO secret key                                     |

### Sandbox and TLS Chart Values

| Value | Description |
|-------|-------------|
| `secret.sandboxRouterUrl` / `secret.sandboxNamespace` | Rendered as `SANDBOX_ROUTER_URL` and `SANDBOX_NAMESPACE`. `sandboxNamespace` is the fallback for requests that carry no `workspace_id`, not the only namespace sandboxes can land in. |
| `secret.litellmApiBase` / `secret.safeDefaultWorkspace` | Defaults used in generated optimization prompts. If `litellmApiBase` is empty, callers of `claw_build_geak_prompt` must pass `api_base`. |
| `secret.workspacePersistBase` | Shared-filesystem checkpoint root. Empty disables filesystem sync and leaves S3 as durable fallback. |
| `secret.multiNodeDefaultTimeoutSeconds` / `secret.sandboxDefaultTimeoutSeconds` | Total lifetime when a request supplies no timeout. Defaults do not receive an additional shutdown buffer. |
| `defaultSandbox.image` / `.cpu` / `.memory` | Seeded by the API migration into the `resources` table as the `type='default'` row when that row is absent. This is the bottom of the image/size resolution chain (`metadata` > plugin row > default). The row is always seeded, because `cpu`/`memory` bottom out here too and a request that names only an image still needs them; leaving `image` empty just means every caller must pass `sandbox_image` itself. Editing the row afterwards wins; the seed only fills an empty table. |
| `tls.insecureSkipVerify` | Sets `NODE_TLS_REJECT_UNAUTHORIZED=0` on api and brain, disabling certificate verification for *every* outbound connection. Off by default. To reach an endpoint behind a private CA, add the anchor instead: either bake it into the image trust store (the runtime stage already wires `NODE_EXTRA_CA_CERTS`) or set `tls.extraCACertsConfigMap`. |
| `tls.extraCACertsConfigMap` / `tls.extraCACertsKey` | Name of an existing ConfigMap (and the key in it, default `ca.crt`) holding PEM certificates for a private CA. Mounted read-only into api and brain at `/etc/claw-ca/ca.crt` with `NODE_EXTRA_CA_CERTS` pointing at it, so no image rebuild is needed. A key that is not in the ConfigMap fails the pod mount, so a rollout stops visibly. Set it with `EXTRA_CA_CERTS_CONFIGMAP` / `EXTRA_CA_CERTS_KEY` in `values.<ns>.env`, which `upgrade.sh` re-renders from; a bare `helm upgrade --set` is dropped by the next `upgrade.sh`. Replaces the image's own `NODE_EXTRA_CA_CERTS` value in those containers. Empty by default. |
| `grantSigningKey.enabled` | Mounts the Secret `grantSigningKey.secretName` (default `primus-claw-grant-signing-key`, key `signing-key.pem`) read-only into api at `/var/run/claw/grant` with `GRANT_SIGNING_KEY_FILE` pointing at it, and sets `AGENT_SANDBOX_GRANT_URL` (`grantSigningKey.url`) in api and brain. Set it with `GRANT_SIGNING_KEY_ENABLED` in `values.<ns>.env`, which `upgrade.sh` re-renders from; a bare `helm upgrade --set` is dropped by the next `upgrade.sh`. The mount path is the chart's own, so `EXTRA_SECRET_MOUNTS_API` cannot take it. Off by default. |
| `api.extraEnv` / `brain.extraEnv`, `api.extraVolumes` / `brain.extraVolumes`, `api.extraVolumeMounts` / `brain.extraVolumeMounts` | Generic pass-through for settings with no dedicated key: Kubernetes `EnvVar`, `Volume` and `VolumeMount` lists appended to the api or brain pod. `extraEnv` renders after every other env entry of the container. `upgrade.sh` and `deploy.sh` build them from `EXTRA_ENV_API_<NAME>` / `EXTRA_ENV_BRAIN_<NAME>` (plain value), `EXTRA_SECRET_ENV_API_<NAME>` / `EXTRA_SECRET_ENV_BRAIN_<NAME>` (`<secret>:<key>`, rendered as `valueFrom.secretKeyRef`; refused when the name is set twice in one container, by `EXTRA_ENV_*` or by the chart's own render, before anything is applied) and `EXTRA_CONFIGMAP_MOUNTS_API` / `EXTRA_CONFIGMAP_MOUNTS_BRAIN` (`<configmap>:<mount-path>`, read-only) and `EXTRA_SECRET_MOUNTS_API` / `EXTRA_SECRET_MOUNTS_BRAIN` (`<secret>:<mount-path>`, read-only) in `values.<ns>.env`, and refuse a mount path used twice in one container or already mounted there by the chart (`charts/claw/mount-paths.json`) before anything is applied; a bare `helm upgrade --set` is dropped by the next `upgrade.sh`. Empty by default. |
| `postgres.sslNoVerify` | Sends `POSTGRES_SSLMODE=no-verify` to api, keeping the PG connection encrypted while skipping server-certificate validation. Off by default, so api validates the certificate. Turn it on (`PG_SSL_NO_VERIFY=true`, recorded in `values.<ns>.env` so `upgrade.sh` keeps it) against a PGO-managed database, whose CA is absent from the image trust store; the alternative is adding that CA to the trust store and leaving this off. |

### NetworkPolicies

Off by default. Under an engine that enforces NetworkPolicies (Calico, Cilium,
kube-router, ...), `networkPolicy` in `charts/claw/values.yaml` renders:

| Policy | Namespace | What it does |
|---|---|---|
| `default-deny` | release | Nothing in or out of any pod unless allowed below. |
| `allow-ingress-pod-network` | release | Ingress from `networkPolicy.ingressCIDRs` (typically the pod network). |
| `allow-egress` | release | Own namespace; `egressNamespaces` (any port); `egressNamespacePorts`; DNS (kube-dns and `dnsIPs`); `egressCIDRs`; public addresses (outside `privateCIDRs`, so no cloud metadata) on `publicEgressPorts`. |
| `claw-sandbox-egress` | each of `sandboxEgress.namespaces` | Egress of the Hands pods only: DNS, `sandboxEgress.egressPods` (the agent-sandbox control plane), `sandboxEgress.egressCIDRs`, public addresses on `sandboxEgress.publicEgressPorts`. The Kubernetes API, in-cluster databases, cloud metadata and Azure's host endpoint (168.63.129.16, in the default `privateCIDRs`) are not reachable. |
| `claw-sandbox-ingress` | each of `sandboxEgress.namespaces` | With `sandboxIngress.enabled`: ingress of the Hands pods only from `sandboxIngress.fromPods` (default: the agent-sandbox control plane), `sandboxIngress.fromCIDRs`, and this release's Brain and API pods when they reach Hands directly (`admitClaw: auto`: without `secret.sandboxHandsViaRouter`), on any port. Kubelet probes come from the node, which kube-router, Calico and Cilium let through. Without it any pod of the cluster can connect to a sandbox's envd. |

Ingress is by CIDR on purpose: a gateway on the host network has no pod
identity (it arrives from the node address, or from the node's overlay address
on another node), and an engine that learns a new pod's address a second or two
after it starts (kube-router) refuses a selector-matched client's first
connection. The sandbox ingress policy is the exception: its client is the
long-lived agent-sandbox control plane, refused only for that moment after it
rolls; use `sandboxIngress.fromCIDRs` instead where that matters. `deploy.sh` reads the lists from the values file named by
`NETWORK_POLICY_VALUES_FILE`; `upgrade.sh` does not touch NetworkPolicies.

```yaml
# NETWORK_POLICY_VALUES_FILE, example values for a flannel cluster
networkPolicy:
  enabled: true
  ingressCIDRs: [10.244.0.0/16]
  dnsIPs: [169.254.20.10]
  egressNamespaces: [primus-safe, primus-identity, agent-sandbox-system]
  egressNamespacePorts: [{namespace: minio, ports: [9000]}]
  egressCIDRs: [{cidr: 192.0.2.0/24, ports: [80, 443, 6443]}]
  publicEgressPorts: [80, 443, 5671, 22]
  sandboxEgress:
    enabled: true
    namespaces: [default]
    egressPods:
      - {namespace: agent-sandbox-system, podLabels: {app: agent-sandbox-controlplane}, ports: [8080, 8081]}
    egressCIDRs: [{cidr: 192.0.2.0/24, ports: [80, 443]}]
  sandboxIngress:
    enabled: true
```

### PostgreSQL Connection

PG credentials come from the PGO-managed Secret `primus-claw-pguser-postgres`
(keys: `host`, `port`, `user`, `password`). The `entrypoint.sh` assembles
`DATABASE_URL` at container startup from `POSTGRES_*` env vars.

TLS is on by default: `POSTGRES_SSLMODE` defaults to `require`, which
node-postgres treats as `verify-full`, so the server certificate is validated
against the image trust store. A PGO-managed database signs its certificate with
its own generated CA, which that store does not carry, and the connection then
fails with `SELF_SIGNED_CERT_IN_CHAIN`. Either add the PGO CA (`ca.crt` in the
`<cluster>-cluster-cert` Secret) to the trust store, or set
`postgres.sslNoVerify` to stay encrypted without validating.

## NATS Helm Values

The NATS cluster is deployed via Helm with values in `deploy/nats-values.yaml`:

- Release name: `claw-nats` (Service: `claw-nats.primus-claw.svc:4222`)
- 3 replicas with JetStream enabled (50Gi file store)
- Image: `nats:2.12.6-alpine`

To customize, edit `nats-values.yaml` before running `deploy.sh`.

## Day-2 Operations

### Scale API

```bash
kubectl scale deployment primus-claw-api -n primus-claw --replicas=4
# Or let HPA handle it (configured: min=2, max=5, targetCPU=70%)
```

### Scale Brain

```bash
kubectl scale deployment primus-claw-brain -n primus-claw --replicas=5
```

### Rolling Restart

```bash
kubectl rollout restart deployment/primus-claw-api -n primus-claw
kubectl rollout restart deployment/primus-claw-brain -n primus-claw
```

### Doorbell Dispatch and Admission Ceilings

Before rolling an API image that ships `RUN_DOORBELL_DISPATCH=true`, apply or
re-apply the NATS values for the environment. `deploy/deploy.sh` without
`--skip-nats` renders `deploy/nats-values.yaml`, waits for the NATS Helm upgrade,
and only then applies the API Deployment. `deploy/upgrade.sh` does not touch
NATS, so use it only after the NATS values apply has completed separately.
Without the new `DOORBELL_FLOOR` KV grants, API startup fails and the pods
crash-loop.

`features.runDoorbellDispatch` ships on, while the eight `api.admit*` ceilings
ship at `"0"`. The runtime capability floor keeps dispatch on the fat path until
the fleet explicitly asserts support. Raising ceilings and rolling Doorbell back
follow a strict order -- clear the ceilings first, disable Doorbell second, or
the API refuses to start. See [`../docs/doorbell-rollout.md`](../docs/doorbell-rollout.md).

`features.brainDoorbellExecution` is the Brain-side kill-switch and renders the
same `RUN_DOORBELL_DISPATCH` variable on the Brain deployment. It ships **on**,
and a rollback of `features.runDoorbellDispatch` must leave it on: a Brain
reading it false claims no doorbell row, so the queued backlog the rollback is
waiting to drain would strand instead.

### Grafana Dashboard

`charts/claw/dashboards/claw-brain.json` is a Grafana dashboard for the Brain's
Prometheus metrics — 87 panels across 10 rows, each carrying a description saying what
it measures, how to read it, and what is normal versus what should worry you.

Install it with the chart, as ConfigMaps a Grafana sidecar discovers:

```yaml
grafanaDashboard:
  enabled: true
  folder: Claw                 # omit to leave them in Grafana's General folder
  datasourceUid: <prom-uid>    # the datasource that scrapes Brain /metrics
```

Or import the JSON by hand — Grafana UI, Dashboards -> New -> Import -> Upload JSON —
in which case the `${DS_PROMETHEUS}` input prompts for the datasource instead.

The chart route needs `datasourceUid` because a sidecar import never prompts; the
placeholder is substituted at render time. The dashboard JSON must stay inside
`charts/claw/`, since `.Files.Glob` cannot read a path that escapes the chart and fails
by rendering an empty ConfigMap rather than by erroring.

**A label collision worth knowing about.** The Brain and API label their own
metrics `service="claw-brain"` / `service="claw-api"` (prom-client
`setDefaultLabels`), and a ServiceMonitor overwrites `service` with the
Kubernetes Service name — `primus-claw-brain` / `primus-claw-api` — because
scrape-time labels win. Enabling `serviceMonitor` therefore changes the value of
that label. The shipped dashboard does not depend on it: `claw_*` metric names
are unique, so its queries carry no `service` selector, and the generic
`process_*` / `nodejs_*` series match both spellings. Queries you write yourself
should do the same rather than pin one value.

**Scraping.** The Deployments carry `prometheus.io/scrape` annotations, and no operator
reads them — that convention only works with a plain Prometheus whose scrape config was
written to relabel on it. On an operator-managed cluster the annotations are inert, so
the pods look instrumented, `/metrics` answers, and every panel is empty. Turn on the
ServiceMonitors instead:

```yaml
serviceMonitor:
  enabled: true
  labels:
    release: kube-prometheus-stack   # whatever label your Prometheus selects on
```

That creates one ServiceMonitor per component against the `http` port of the
`primus-claw-api` and `primus-claw-brain` Services. The VictoriaMetrics Operator's
Prometheus converter is on by default and turns them into VMServiceScrapes, so the same
object covers both ecosystems — except where that operator runs namespace-scoped
(`WATCH_NAMESPACE` set) and this release deploys outside its namespace, in which case it
never sees them and you need a scrape object it does see. It is off by default because
the `monitoring.coreos.com` CRDs may not be installed; enabling it without them makes the
apply fail, which is deliberate — rendering nothing when scraping was explicitly asked
for is the failure this setting exists to prevent.

Two things bite when installing the dashboard outside `helm install`:

- **`kubectl apply` cannot take it.** The JSON is ~250KB, and `kubectl apply` stores the
  whole object in the `kubectl.kubernetes.io/last-applied-configuration` annotation,
  which is capped at 256KB. Piping `helm template` into `kubectl apply` therefore fails
  with `metadata.annotations: Too long`. Use `kubectl apply --server-side`, which does not
  write that annotation. `helm install` and `helm upgrade` are unaffected — they track
  state in the release secret, not in an annotation.
- **No sidecar, no import.** The ConfigMap is only picked up by a Grafana whose deployment
  runs a dashboard sidecar. On a Grafana managed by grafana-operator there is usually no
  sidecar, and the equivalent is a `GrafanaDashboard` CR carrying the same JSON, with the
  `__inputs` entry resolved by `spec.datasources` instead of by
  `grafanaDashboard.datasourceUid`:

  ```yaml
  spec:
    datasources:
      - inputName: DS_PROMETHEUS
        datasourceName: <your Prometheus datasource NAME, not its uid>
  ```

Thresholds and panel maxima assume the upstream defaults — `MAX_CONCURRENT=3`,
`MAX_RESIDENT=6` (a delivery residency ceiling of 9), `brain.replicas=3`,
`WORKSPACE_SYNC_NORMAL_SLOTS=4`, `terminationGracePeriodSeconds=300`. Panels whose scale
depends on one of these say so in their description; adjust the maxima if your
deployment overrides them.

### Rollback

```bash
kubectl rollout undo deployment/primus-claw-api -n primus-claw
kubectl rollout undo deployment/primus-claw-brain -n primus-claw
```

#### Rolling back to a release from before `claw_task_artifacts`

The release that added `claw_task_artifacts` moved each code-change attempt's
manifest and retention there and dropped `manifest`, `manifest_digest`,
`retention_state`, `hold_until`, `released_at` and `settled_at` from
`claw_code_change_attempts`. An earlier release does not start without those
columns, and with them added back empty it sees no hold: its session delete and
its archived-session retention then delete sessions whose artifacts are held.

So roll the API back in this order:

1. Note its replica count, then scale the API of the newer release to 0:
   `kubectl scale deployment primus-claw-api -n primus-claw --replicas=0`.
2. Run, in one transaction, the statements below. They add the columns back with
   each attempt's retention, manifest in the earlier shape and the digest it had
   before the upgrade, and drop `claw_task_artifacts`; the next upgrade moves
   everything again.
3. `kubectl rollout undo deployment/primus-claw-api -n primus-claw`. The undo does
   not change the replica count, so the API is still at 0.
4. Scale it back to the count from step 1, for example
   `kubectl scale deployment primus-claw-api -n primus-claw --replicas=4`; an HPA
   takes over again from there.

```sql
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE claw_code_change_attempts IN ACCESS EXCLUSIVE MODE;
LOCK TABLE claw_task_artifacts IN ACCESS EXCLUSIVE MODE;
ALTER TABLE claw_code_change_attempts
  ADD COLUMN manifest JSONB, ADD COLUMN manifest_digest TEXT, ADD COLUMN retention_state TEXT,
  ADD COLUMN hold_until TIMESTAMPTZ, ADD COLUMN released_at TIMESTAMPTZ, ADD COLUMN settled_at TIMESTAMPTZ;
UPDATE claw_code_change_attempts a
   SET retention_state = t.retention_state, hold_until = t.hold_until, released_at = t.released_at, settled_at = t.settled_at,
       manifest = CASE WHEN t.manifest IS NOT NULL THEN
         (t.manifest->'code_change') || jsonb_build_object('version', 1, 'run_id', t.manifest->'run_id', 'artifacts', t.manifest->'artifacts') END
  FROM claw_task_artifacts t WHERE t.task_id = a.run_id;
UPDATE claw_code_change_attempts a
   SET manifest_digest = 'sha256:' || encode(sha256(convert_to(
         '{"artifacts":[' || COALESCE((SELECT string_agg('{"kind":' || (x->'kind')::text || ',"name":' || (x->'name')::text
              || ',"sha256":' || (x->'sha256')::text || ',"size":' || (x->'size')::text || '}', ',' ORDER BY n)
            FROM jsonb_array_elements(a.manifest->'artifacts') WITH ORDINALITY e(x, n)), '')
         || '],"attempt":' || (a.manifest->'attempt')::text || ',"base_commit":' || (a.manifest->'base_commit')::text
         || ',"change_id":' || (a.manifest->'change_id')::text || ',"outcome":' || (a.manifest->'outcome')::text
         || ',"run_id":' || (a.manifest->'run_id')::text || ',"spec_digest":' || (a.manifest->'spec_digest')::text
         || ',"version":1,"violations":[' || COALESCE((SELECT string_agg(v::text, ',' ORDER BY n)
            FROM jsonb_array_elements(a.manifest->'violations') WITH ORDINALITY e(v, n)), '') || ']}', 'UTF8')), 'hex')
 WHERE a.manifest IS NOT NULL;
CREATE INDEX idx_code_change_attempts_held ON claw_code_change_attempts(hold_until) WHERE retention_state = 'held';
DROP TABLE claw_task_artifacts;
COMMIT;
```

### Check Status

```bash
kubectl get pods -n primus-claw -l app=claw
kubectl logs -n primus-claw -l component=api --tail=50
kubectl logs -n primus-claw -l component=brain --tail=50
```

## Health Endpoints

| Component | Endpoint                | Port |
|-----------|-------------------------|------|
| API       | `GET /health`           | 8200 |
| Brain     | `GET /health`           | 8100 |
| NATS      | `GET /healthz` (monitoring) | 8222 |

## MinIO Lifecycle Rules

After deployment, configure S3 object expiry rules for user uploads:

```bash
bash -c 'set -a && source .env && set +a && \
  cd claw && python3 deploy/minio-lifecycle.py'
```

Requires `boto3` (`pip install boto3`). See `deploy/minio-lifecycle.py` for user-upload tag tiers and `imports/staging/` prefix expiry on the plugins bucket (or merged when `S3_BUCKET` equals `S3_PLUGINS_BUCKET`).

## Troubleshooting

| Symptom | Check |
|---------|-------|
| API pods CrashLoopBackOff | `kubectl logs -n primus-claw -l component=api` — likely DB connection issue |
| Brain not consuming tasks | Verify NATS: `kubectl exec -n primus-claw claw-nats-0 -- nats stream ls` |
| S3 upload failures | Verify MinIO connectivity: `kubectl exec -n primus-claw <api-pod> -- curl -s http://minio.minio.svc.cluster.local:9000/minio/health/live` |
| NATS connection refused | Check `claw-nats` pods: `kubectl get pods -n primus-claw -l app.kubernetes.io/instance=claw-nats` |
| PG auth failure | Verify Secret: `kubectl get secret primus-claw-pguser-postgres -n primus-claw -o jsonpath='{.data.host}' \| base64 -d` |

## File Manifest

| File | Purpose |
|------|---------|
| `deploy.sh` | One-click deployment script (installs the chart; bootstraps PostgresCluster from the chart template) |
| `upgrade.sh` | Rolling upgrade script (renders API/Brain from the chart via `helm template --show-only`) |
| `build.sh` | Claw image build script |
| `charts/claw/` | Helm chart — single source of truth for every manifest (API, Brain, Secret, Services, Ingress, PostgresCluster) |
| `nats-values.yaml` | NATS Helm values |
| `minio-lifecycle.py` | S3 bucket lifecycle rules script (boto3) |
| `charts/claw/dashboards/claw-brain.json` | Grafana dashboard for the Brain metrics (installed by the chart when `grafanaDashboard.enabled`, or imported by hand) |
| `charts/claw/templates/networkpolicy.yaml` | NetworkPolicies for the release namespace and the sandbox namespaces (`networkPolicy.enabled`, `networkPolicy.sandboxEgress.enabled`; see NetworkPolicies) |
| `charts/claw/templates/servicemonitor.yaml` | Prometheus Operator ServiceMonitors for API and Brain (`serviceMonitor.enabled`) |
| `charts/claw/values.schema.json` | JSON Schema for the Doorbell switch and the eight admission ceilings, enforced by `helm lint`/`template`/`upgrade` |
| `charts/claw/templates/admission-preflight.yaml` | Render-time refusal of a soft ceiling above its hard ceiling, and of any ceiling set while Doorbell dispatch is off |
| `promql/rollout-gates.test.yaml` | `promtool test rules` fixture for the rollout gates in `../docs/doorbell-rollout.md`, under both scrape modes |
