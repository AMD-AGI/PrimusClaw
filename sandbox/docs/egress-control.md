# Egress Control Guide

Egress control restricts the outbound traffic of a running sandbox to the LLM gateway hosts and opens it again on request. This guide shows how a user turns it on for a template, switches the policy of a sandbox, and checks the result. The reference for the routes and the Pod behavior is [Egress control](E2B.md#egress-control) in E2B.md.

This page uses these placeholders:

| Placeholder | Meaning |
|---|---|
| `<safe-host>` | Public SaFE host that serves the control plane |
| `<workspace-id>` | SaFE workspace the template and the sandbox belong to |
| `<control-plane-namespace>` | Namespace that holds user templates |
| `<llm-host>` | A host listed in `SANDBOX_EGRESS_LLM_HOSTS` on the control plane |

## Policies

| Policy | Outbound traffic |
|---|---|
| `default` | Not restricted. A new sandbox starts with this policy, except one of a [sandbox key](E2B.md#sandbox-keys) issued with `egressPolicy: "llm-only"`. |
| `llm-only` | TCP only to the hosts in `SANDBOX_EGRESS_LLM_HOSTS`, and traffic to the sandbox's own addresses (`127.0.0.1`, `::1` and its pod IP). Only the names of these hosts are resolved. Other traffic is rejected and open connections are cut. |

Every path of a listed host is reachable under `llm-only`. Traffic to any other host is rejected, whether it addresses the host by name or by IP, over HTTP or HTTPS. Another loopback address, such as `127.0.0.2`, and a link-local address count as another host: a program in the sandbox that serves others in it listens on `127.0.0.1` or the pod IP.

Over IPv6 a sandbox reaches only its own addresses under `llm-only`. On a node without ip6tables the sidecar removes the IPv6 routes of the sandbox to other hosts, and a switch back to `default` does not bring them back; IPv4 is not affected. There, a sandbox with a global IPv6 address refuses the switch with `503 sandbox_unavailable`.

Under `llm-only` the egress sidecar answers the DNS queries of the sandbox. It resolves the IPv4 and IPv6 addresses of the listed hosts, gives an empty answer for other record types of these hosts, and answers `NXDOMAIN` for every other name, also for a cluster service that is not listed. No query for another name leaves the sandbox. A query to an IPv6 nameserver is rejected. A DNS socket that was open before the switch to `llm-only` can be cut, like the other open connections; a new one works.

The sidecar looks up the listed hosts at the nameservers of the Pod, with its search domains, so `SANDBOX_EGRESS_LLM_HOSTS` may also hold the short name of a cluster service. A client that tries the search domains for a listed host gets the answer to each name it asks for, and the proxy applies the search domains and `ndots` as the C library does, so both reach the same host. A listed wildcard, such as `*.example.com`, lets every name one level below it be looked up. The sidecar takes the nameservers, the search domains and `ndots` from `/etc/resolv.conf` before the sandbox container starts, keeps them when it restarts, and reads no `/etc/hosts`.

## Requirements

- A SaFE API key (`ak-...`), sent as `X-API-Key`.
- A workspace that accepts Sandbox workloads. On virtual-kubelet nodes, the nodes have to admit a container that adds `NET_ADMIN` and `NET_RAW`, which the egress sidecar needs. The [`sandbox-pod-guardrails`](../deploy/k8s/admission/sandbox-pod-guardrails.yaml) policy refuses it in the namespaces listed under `virtual-kubelet.namespaces`.
- A control plane with `SANDBOX_EGRESS_LLM_HOSTS` set. Without it the control plane refuses `llm-only`.
- A sandbox Pod template of the cluster whose envd-injector image contains the egress sidecar.

```bash
export E2B_API_KEY=ak-xxxx
export E2B_API_URL=https://<safe-host>
```

## Step 1: Create a template with egress control

Set `egressControl: true` in the template spec. A template name is unique across users and cannot start with `e2b-`.

```bash
curl -s -X POST "$E2B_API_URL/ext/v1/templates" \
  -H "X-API-Key: $E2B_API_KEY" -H "Content-Type: application/json" \
  -d '{
    "name": "my-egress",
    "workspace": "<workspace-id>",
    "spec": {
      "template": {
        "fromImage": "python:3.11-slim",
        "egressControl": true,
        "resources": {
          "requests": {"cpu": "1", "memory": "2Gi"},
          "limits": {"cpu": "2", "memory": "4Gi"}
        }
      }
    }
  }'
```

The response status is `201`. Sandboxes created from the template afterwards carry the egress sidecar.

## Step 2: Create a sandbox

```bash
curl -s -X POST "$E2B_API_URL/sandboxes" \
  -H "X-API-Key: $E2B_API_KEY" -H "Content-Type: application/json" \
  -d '{
    "templateID": "my-egress",
    "timeout": 600,
    "metadata": {"agent-sandbox.io/workspace": "<workspace-id>"}
  }'
```

The response carries `sandboxID`.

```bash
export SBX_ID=sbx-xxxx
```

## Step 3: Switch the policy

A sandbox starts with open egress. Set `llm-only` before running code that must not reach other hosts.

```bash
curl -s -X PUT "$E2B_API_URL/ext/v1/sandboxes/$SBX_ID/network" \
  -H "X-API-Key: $E2B_API_KEY" -H "Content-Type: application/json" \
  -d '{"policy": "llm-only"}'
```

Read the current state:

```bash
curl -s "$E2B_API_URL/ext/v1/sandboxes/$SBX_ID/network" -H "X-API-Key: $E2B_API_KEY"
```

The response is `{"policy": "llm-only", "version": 1, "supported": true}`. `version` increases with every switch. `supported: false` means the sandbox has no egress control.

Open egress again:

```bash
curl -s -X PUT "$E2B_API_URL/ext/v1/sandboxes/$SBX_ID/network" \
  -H "X-API-Key: $E2B_API_KEY" -H "Content-Type: application/json" \
  -d '{"policy": "default"}'
```

A Workload session takes the same switch with `PATCH /v1/sandbox/sessions/{id}/policy` (see [API.md](API.md#egress-control)).

## Step 4: Verify

Run these commands in the sandbox, for example with the E2B SDK `sbx.commands.run`:

```bash
# An LLM host: the request reaches the server and returns an HTTP status
curl -sS -m 8 -o /dev/null -w "%{http_code}\n" https://<llm-host>/

# Any other host under llm-only: the name is not resolved
curl -sS -m 8 -o /dev/null https://example.com/

# The same host by address: the connection is reset
curl -sS -m 8 -o /dev/null --resolve example.com:443:203.0.113.1 https://example.com/
```

A TCP connect to a rejected host can still succeed, because the transparent proxy accepts the connection and then decides by host name. Check with an HTTP request, not with a bare connect.

## Change an existing template

A user template is updated with `PUT /ext/v1/templates/<control-plane-namespace>/<name>`. The spec is replaced as a whole, so read the template first, change `egressControl`, and send the complete spec.

```bash
curl -s "$E2B_API_URL/ext/v1/templates/<control-plane-namespace>/my-egress" \
  -H "X-API-Key: $E2B_API_KEY"

curl -s -X PUT "$E2B_API_URL/ext/v1/templates/<control-plane-namespace>/my-egress" \
  -H "X-API-Key: $E2B_API_KEY" -H "Content-Type: application/json" \
  -d '{
    "spec": {
      "template": {
        "fromImage": "python:3.11-slim",
        "egressControl": true,
        "resources": {
          "requests": {"cpu": "1", "memory": "2Gi"},
          "limits": {"cpu": "2", "memory": "4Gi"}
        }
      }
    }
  }'
```

A change applies to sandboxes created afterwards. A running sandbox keeps the egress setting it was created with, and the egress-control annotation of its Workload cannot change. A sandbox created without `egressControl` is replaced by a new sandbox from the updated template.

## Errors

| Status | Code | Meaning |
|---|---|---|
| 400 | `invalid_policy` | The policy is neither `llm-only` nor `default` |
| 403 | `egress_policy_not_allowed` | A sandbox key issued with `egressPolicy: "llm-only"` sets `default` |
| 404 | `sandbox_not_found` | The sandbox does not exist or belongs to another caller |
| 409 | `egress_unsupported` | The sandbox has no egress control |
| 501 | `egress_unavailable` | The control plane has no egress control configured |
| 503 | `sandbox_unavailable` | The sandbox did not confirm the change after a retry. The policy may already be recorded; read the state with `GET /ext/v1/sandboxes/{id}/network`. |

## Behavior notes

- A recreated Pod (eviction, reschedule) starts with open egress and version 0. The recorded policy is applied again with the next Router request or the next `GET /ext/v1/sandboxes/{id}/network`.
- Packages needed at run time are installed in the template steps, or while the policy is `default`.
- The owner of a sandbox and a `system-admin` identity key may read and switch the policy. Another key gets `404 sandbox_not_found`.
- A [sandbox key](E2B.md#sandbox-keys) issued with `egressPolicy: "llm-only"` creates sandboxes that are `llm-only` before they can be reached, and cannot open them: `default` returns `403 egress_policy_not_allowed`. Install the packages such a sandbox needs in the template steps. The start command of the image runs before the switch, and a recreated Pod starts as described above.
