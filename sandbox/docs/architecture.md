# Agent Sandbox Architecture

End-to-end view of how clients reach a sandbox and what runs inside the Pod.

```mermaid
flowchart TB
    subgraph Clients["Client access layer"]
        SDK["E2B SDK"]
        HTTP["HTTP API"]
    end

    subgraph Platform["Platform services"]
        WM["Workload Manager<br/>+ image builder"]
        Router["Router<br/>+ SSRF protection<br/>+ port proxy"]
        Store["Sandbox CR store<br/>+ process-log audit"]
    end

    SDK & HTTP -->|control plane| WM
    SDK & HTTP -->|data plane| Router

    WM -->|K8s API| Pod
    Router -->|HTTP| Pod
    Store -.->|session state / audit| Router

    subgraph Pod["Sandbox Pod"]
        subgraph EnvD["EnvD (runtime agent)"]
            Exec["Command<br/>execution"]
            Files["File<br/>operations"]
            Term["Terminal<br/>sessions"]
            GPU["GPU<br/>status"]
            Egress["Egress proxy"]
            Policy["Policy engine"]
            Reload["Policy hot reload"]
        end
        Work["Workload container(s)"]
    end
```

## Components

| Component | Role |
| --- | --- |
| **E2B SDK / HTTP API** | Client entry points for the management and sandbox APIs. |
| **Workload Manager** | Control plane: templates, plus on-demand image building, and the E2B API, the only sandbox create and delete path. A sandbox runs as a SaFE Workload, or as a Sandbox CR built from its template with the direct backend (see [E2B.md](./E2B.md#backends)). |
| **Router** | Unified API gateway: routes data-plane invocations to the target Pod, with SSRF protection and port proxying. |
| **Sandbox CR / process-log audit** | Session and lifecycle state live on Sandbox custom resources (CRStore). Audit events are written to process logs. A background GC deletes sandboxes past their `maxSessionDuration`; nothing reclaims a sandbox for being idle. |
| **EnvD** | In-Pod runtime agent (port `8080`) exposing command execution, file operations, terminal sessions and GPU status, plus an egress proxy with a policy engine and hot policy reload. |
| **Workload container(s)** | The user's base image / sidecars running alongside EnvD. |

## Request planes

- **Control plane** — templates, the E2B sandbox lifecycle (`/sandboxes`, `/ext/v1/sandboxes`) and sandbox keys (`/ext/v1/keys`), served by the Workload Manager.
- **Data plane** — code execution, files, sessions, terminal and GPU, served by EnvD and fronted by the Router.
- **Port forward** — direct access to a sandbox port via the Router's port proxy.

See [API.md](./API.md) for the concrete HTTP routes.
