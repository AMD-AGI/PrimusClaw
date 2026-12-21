# Remote Clusters

A managing control plane serves the E2B API for several clusters. It creates
each sandbox as a SaFE Workload in the workspace's cluster. When that cluster is
a remote cluster, the managing Router forwards data-plane calls to the Router of
the remote cluster, which proxies them to envd in the sandbox Pod.

This page uses these placeholders:

| Placeholder | Meaning |
|---|---|
| `<safe-host>` | Public SaFE host that serves the managing control plane |
| `test-cluster` | SaFE cluster id of the remote cluster |
| `<test-cluster-ingress>` | Ingress gateway addresses of the remote cluster |

## Request path

```mermaid
flowchart LR
    Client["E2B client"] -->|"/sandboxes, /files, /process.Process/*"| MR["Managing Router"]
    MR -->|"Workload create"| SaFE["SaFE Workload<br/>cluster test-cluster"]
    MR -->|"https://&lt;safe-host&gt;/test-cluster/internal/v1/dataplane/&lt;sandbox&gt;/..."| FWD["Managing ingress<br/>/test-cluster/(.*) rewrite /$1"]
    FWD --> RI["Remote ingress<br/>host &lt;safe-host&gt;"]
    RI --> RR["Remote Router"]
    RR --> Pod["Sandbox Pod (envd)"]
```

- The managing Router signs a hop token with its RSA key (Secret
  `envd-router-identity`). The token carries the target cluster id.
- The remote Router verifies the token with the managing Router's public key and
  rejects a token for another cluster.
- Code interpreter invocations follow the same route under
  `/v1/namespaces/<namespace>/code-interpreters/<name>/invocations/...`, with an
  invoke token in place of the caller credential.
- The managing Workload Manager treats a Running Workload in a remote cluster as
  ready without a Pod IP.

## Configuration

| Side | `install.sh` variable | Chart value | Router env |
|---|---|---|---|
| Both | `SANDBOX_CLUSTER_ID` | `router.config.clusterId` | `SANDBOX_CLUSTER_ID` |
| Managing | `SANDBOX_CLUSTER_ROUTES` | `router.config.clusterRoutes` | `SANDBOX_CLUSTER_ROUTES` |
| Remote | `SANDBOX_UPSTREAM_KEY_SRC_KUBECONFIG` or `SANDBOX_UPSTREAM_KEY_SECRET` | `router.config.upstreamPublicKeySecret` | `SANDBOX_UPSTREAM_PUBLIC_KEY` |
| Remote | `SANDBOX_UPSTREAM_ONLY` | `router.config.upstreamOnly` | `SANDBOX_UPSTREAM_ONLY` |
| Remote | `UPSTREAM_INGRESS_HOST`, `UPSTREAM_INGRESS_INVOCATIONS` | `router.upstreamIngress` | `SANDBOX_MANAGING_URL`, with upstream-only |

- `SANDBOX_CLUSTER_ID` is the SaFE cluster id of the control plane's own
  cluster. A route whose id equals it is served locally.
- `SANDBOX_CLUSTER_ROUTES` holds comma-separated `id=baseURL` pairs, one per
  remote cluster.
- The upstream key Secret holds the managing Router's public PEM under
  `public.pem`. Setting it enables the hop receiver.
- `SANDBOX_UPSTREAM_ONLY=true` limits `/v1` to invocations forwarded by the
  managing Router.
- With upstream-only and the upstream Ingress, the chart sets
  `SANDBOX_MANAGING_URL=https://<UPSTREAM_INGRESS_HOST>`. The remote Router then
  serves the E2B data plane of its own sandboxes to clients in its cluster
  (see [E2B.md](E2B.md#data-plane-inside-the-sandbox-cluster)).
- A Router with `SANDBOX_MANAGING_URL`, the identity client credentials, and
  neither `IDENTITY_INTROSPECT_URL` nor `IDENTITY_TOKEN_URL` uses
  `<SANDBOX_MANAGING_URL>/oauth/introspect` and
  `<SANDBOX_MANAGING_URL>/oauth/token`. The two endpoints come from the managing
  URL together; when either is set, both are used as set. `install.sh` and the
  chart set both the same way for an upstream-only remote cluster with
  authentication, so `UPSTREAM_INGRESS_HOST` is the one address of the managing
  cluster such a cluster is given.

`install.sh` does not reuse the values of an existing release. Pass every
variable again on a re-run. On a control plane that is already Ready,
`install.sh` skips the Helm upgrade unless a multi-cluster variable is set or
`FORCE_SANDBOX=1` is given.

## Prerequisites

- `test-cluster` is registered in SaFE, and its workspaces name it as their
  cluster.
- The managing ingress forwards `/test-cluster/(.*)` on `<safe-host>` to
  `<test-cluster-ingress>` port 80 and rewrites the path to `/$1`. SaFE creates
  this forward for a registered cluster as the Service, Endpoints and Ingress
  `test-cluster-forward` in the `primus-safe` namespace. Check that it exists:

  ```bash
  kubectl -n primus-safe get ingress,svc,endpoints test-cluster-forward
  ```

- The remote cluster runs the agent-sandbox control plane with authentication
  enabled, at the same image as the managing control plane.

## Set up the remote cluster

Run these steps against the remote cluster.

1. Apply the CRDs from the release being deployed. The chart does not install
   them.

   ```bash
   kubectl apply -f deploy/crds/runtime/
   kubectl apply -f k8s/crds/
   ```

2. Run `install.sh` with the remote cluster variables, next to the
   authentication variables of a normal install:

   ```bash
   SANDBOX_CLUSTER_ID=test-cluster \
   SANDBOX_UPSTREAM_KEY_SRC_KUBECONFIG=<managing-kubeconfig> \
   UPSTREAM_INGRESS_HOST=<safe-host> \
   ./deploy/scripts/install.sh
   ```

   - The installer reads `public.pem` of Secret `envd-router-identity` from the
     managing cluster and writes it to Secret `envd-router-upstream`. Only the
     public key leaves the managing cluster. To manage that Secret yourself, set
     `SANDBOX_UPSTREAM_KEY_SECRET=<secret>` instead.
   - `UPSTREAM_INGRESS_HOST` renders Ingress `agent-sandbox-upstream` with class
     `INGRESS_CLASS` and the path `/internal/v1/dataplane/` to the remote Router.
     The managing ingress keeps the `Host` header, so the rule matches
     `<safe-host>`.
   - The installer applies the sandbox Pod admission policy
     `sandbox-pod-guardrails` (`deploy/k8s/admission/`). On a cluster without
     them it creates the parameter ConfigMap `kube-system/sandbox-pod-guardrails`
     from `SANDBOX_GUARDRAILS_HOSTPATHS`, `SANDBOX_GUARDRAILS_VK_NAMESPACES`,
     `SANDBOX_GUARDRAILS_PRIVILEGED_NAMESPACES`, `SANDBOX_GUARDRAILS_EGRESS_SIDECAR_NAMESPACES`
     and `SANDBOX_GUARDRAILS_EGRESS_SIDECAR_IMAGES`, and the binding with
     `SANDBOX_GUARDRAILS_ACTIONS` (default `Audit,Warn`). An existing ConfigMap
     or binding is kept; edit it in place. `INSTALL_SANDBOX_GUARDRAILS=false`
     skips the policy. After removing the policy (see the header of
     `sandbox-pod-guardrails.yaml`), run the installer with
     `INSTALL_SANDBOX_GUARDRAILS=false`; otherwise it creates the policy again.
   - With `Deny` in the binding's `validationActions`, a sandbox mounts a host
     directory only under the roots the parameter ConfigMap lists for its
     namespace; with `Audit,Warn` a Pod with a host path outside them is
     reported and runs. This covers the `hostpath` volumes of the workspace
     and the directories a create names with `mounts`
     (see [E2B.md](./E2B.md#mounts)): list the directory of each `hostpath`
     volume the workspace mounts into sandboxes.

   After the rollout, the control plane log reports the hop receiver:

   ```text
   INFO dataplane upstream-only resolved upstream_only=false upstream_key=true cluster_id=test-cluster
   ```

3. Optional: route code interpreter invocations. Add
   `SANDBOX_UPSTREAM_ONLY=true UPSTREAM_INGRESS_INVOCATIONS=true` to step 2. The
   Ingress then also routes `/v1/namespaces/`. The installer refuses
   `UPSTREAM_INGRESS_INVOCATIONS=true` without `SANDBOX_UPSTREAM_ONLY=true`,
   because the path would otherwise serve every namespace of the remote cluster.
   With a Helm values file, `router.config.namespaceSelector` also satisfies the
   chart.

## Register the route on the managing control plane

Append the remote cluster to `SANDBOX_CLUSTER_ROUTES`, keep the existing pairs,
and re-run `install.sh` on the managing cluster with its other variables:

```bash
SANDBOX_CLUSTER_ID=<managing-cluster-id> \
SANDBOX_CLUSTER_ROUTES=<existing-pairs>,test-cluster=https://<safe-host>/test-cluster \
./deploy/scripts/install.sh
```

Until a cluster is in this list, the managing Workload Manager waits for a Pod IP
that it cannot see, and a create in that cluster ends at the pending timeout.

## Workload admission

The Workload is created in the managing cluster, so admission there applies to
every remote cluster. A membership policy on Workloads must accept the same
workspace use as the control plane: the workspaces listed on the SaFE User, and
the workspaces whose `spec.teams` name a team of the User. A Gatekeeper policy
that reads Workspaces needs `amd.com/v1` `Workspace` in its sync list.

## Verify

1. Probe the forward without credentials. The call reaches the remote Router and
   returns 401. A 404 means the forward or the remote Ingress is missing.

   ```bash
   curl -s https://<safe-host>/test-cluster/internal/v1/dataplane/x/files
   # {"code":401,"message":"invalid_token: hop token is not valid for this cluster",...}
   ```

   With `UPSTREAM_INGRESS_INVOCATIONS=true`, the invocations path also returns
   401, because upstream-only refuses a call that the managing Router did not
   forward. Without it, the path is not routed and returns 404.

   ```bash
   curl -s https://<safe-host>/test-cluster/v1/namespaces/<workspace-id>/code-interpreters/x/invocations/
   # {"code":"upstream_hop_required",...}
   ```

2. Create a sandbox with the key of a non-admin member, in a workspace that runs
   in `test-cluster`, then run a command and read a file. The environment is the
   one in [E2B.md](E2B.md#access). The create returns within seconds.

   ```python
   from e2b import Sandbox

   sbx = Sandbox.create(
       "<template-id>",
       metadata={"agent-sandbox.io/workspace": "<workspace-id>"},
   )
   print(sbx.commands.run("hostname").stdout)
   print(sbx.files.read("/etc/hostname"))
   sbx.kill()
   ```

## Rollback

| Change | Rollback |
|---|---|
| Managing route | Re-run `FORCE_SANDBOX=1 install.sh` without the `test-cluster` pair in `SANDBOX_CLUSTER_ROUTES` |
| Remote Ingress | Re-run `FORCE_SANDBOX=1 install.sh` without `UPSTREAM_INGRESS_HOST` |
| Remote upstream key | Re-run `FORCE_SANDBOX=1 install.sh` without the upstream key variables, then `kubectl -n agent-sandbox-system delete secret envd-router-upstream` |

Removing the managing route first stops new hops to the remote cluster before its
receiver goes away.
