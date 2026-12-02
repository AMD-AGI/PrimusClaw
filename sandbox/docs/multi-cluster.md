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

| Side | Setting | Value |
|---|---|---|
| Managing | `SANDBOX_CLUSTER_ROUTES` | Comma-separated `id=baseURL` pairs, one per remote cluster |
| Remote | `SANDBOX_CLUSTER_ID` | The remote cluster's SaFE cluster id |
| Remote | `SANDBOX_UPSTREAM_PUBLIC_KEY` | The managing Router's public PEM. Setting it enables the hop receiver |
| Remote | `router.config.upstreamOnly` | Optional. `true` limits `/v1` to invocations forwarded by the managing Router |

The chart has no dedicated values for the first three settings. Set them through
`router.extraEnv`.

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

2. Copy the managing Router's public key into the remote cluster. Only
   `public.pem` leaves the managing cluster.

   ```bash
   kubectl --context <managing> -n agent-sandbox-system get secret envd-router-identity \
     -o jsonpath='{.data.public\.pem}' | base64 -d > managing-router-public.pem
   kubectl -n agent-sandbox-system create secret generic envd-router-upstream \
     --from-file=public.pem=managing-router-public.pem
   ```

3. Set the cluster id and the upstream key on the Router:

   ```yaml
   router:
     extraEnv:
       - name: SANDBOX_CLUSTER_ID
         value: test-cluster
       - name: SANDBOX_UPSTREAM_PUBLIC_KEY
         valueFrom:
           secretKeyRef:
             name: envd-router-upstream
             key: public.pem
   ```

   After the rollout, the control plane log reports the hop receiver:

   ```text
   INFO dataplane upstream-only resolved upstream_only=false upstream_key=true cluster_id=test-cluster
   ```

4. Expose the remote Router on the remote ingress for the managing host. The
   managing ingress keeps the `Host` header, so the rule matches
   `<safe-host>`.

   ```yaml
   apiVersion: networking.k8s.io/v1
   kind: Ingress
   metadata:
     name: agent-sandbox-upstream
     namespace: agent-sandbox-system
   spec:
     ingressClassName: higress
     rules:
       - host: <safe-host>
         http:
           paths:
             - path: /internal/v1/dataplane/
               pathType: Prefix
               backend:
                 service:
                   name: agent-sandbox-router
                   port:
                     number: 8080
             - path: /v1/namespaces/
               pathType: Prefix
               backend:
                 service:
                   name: agent-sandbox-router
                   port:
                     number: 8080
   ```

   The `/v1/namespaces/` path carries code interpreter invocations. Omit it when
   only E2B sandboxes run in the remote cluster.

5. Optional: set `router.config.upstreamOnly: true` once no caller inside the
   remote cluster uses its Router directly.

## Register the route on the managing control plane

Append the remote cluster to `SANDBOX_CLUSTER_ROUTES` and keep the existing
pairs:

```yaml
router:
  extraEnv:
    - name: SANDBOX_CLUSTER_ROUTES
      value: <existing-pairs>,test-cluster=https://<safe-host>/test-cluster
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

1. Probe the forward without credentials. Both calls reach the remote Router and
   return 401. A 404 means the forward or the remote Ingress is missing.

   ```bash
   curl -s https://<safe-host>/test-cluster/internal/v1/dataplane/x/files
   # {"code":401,"message":"invalid_token: hop token is not valid for this cluster",...}
   curl -s https://<safe-host>/test-cluster/v1/namespaces/<workspace-id>/code-interpreters/x/invocations/
   # {"code":"caller_credentials_missing",...}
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
| Managing route | Remove the `test-cluster` pair from `SANDBOX_CLUSTER_ROUTES` |
| Remote Ingress | `kubectl -n agent-sandbox-system delete ingress agent-sandbox-upstream` |
| Remote upstream key | Remove `SANDBOX_UPSTREAM_PUBLIC_KEY`, then `kubectl -n agent-sandbox-system delete secret envd-router-upstream` |

Removing the managing route first stops new hops to the remote cluster before its
receiver goes away.
