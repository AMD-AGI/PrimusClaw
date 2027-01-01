# Sandbox session lifecycle and user-process detection

This document describes how a Claw session uses a sandbox, how the Pod is managed, and how Claw decides that no user task process remains in the sandbox. Detection does not use Hyperloom, process-name allowlists, InferaDeployment or RayJob phase, or the sandbox idle-GC file stamp.

## Keepalive contract

Brain decides idle reclaim from **user tasks registered in the sandbox Pod through Claw `POST /api/execute`**.

- **Tracked**: EnvD `POST /api/execute` invoked by Claw via the Router (Hands start, Hands `spawn`, and `setsid` / `nohup` under that tree).
- **Not tracked**: other EnvD HTTP APIs (`/api/session` tmux, `/api/terminal`, files, GPU query), processes that never went through execute, and processes started by the image entrypoint. Work on those paths does not block the idle reclaim.
- **Multi-node**: only whether the launch script in the sandbox (and descendants registered through execute) is still running. InferaDeployment and RayJob status are not read. After the launch script exits, local jobs are empty even if the remote cluster is still running.
- **Cluster teardown**: a multi-node GPU workload is still released on **message terminal** (complete / failed / cancelled). Remote phase does not extend the sandbox idle clock.

## Topology

One Claw sandbox Workload maps to one Pod:

- The `envd-injector` init container copies `envd` and related binaries onto a shared volume and exits.
- The only runtime container is `codeinterpreter`. Its command `exec`s `/shared/bin/envd`. EnvD is PID 1 for the life of the container.
- Annotation `primus-safe.main.container=codeinterpreter`. `RestartPolicy` is `Never`.

The agent (prompt) runs in **brain**, not in the container. Brain reaches the Pod through the sandbox Router, which proxies `POST /api/execute` to EnvD. Hands is started the same way (`/tmp/.hands-binary`) and stays resident. User commands are children on that execute path (Hands `spawn`, or `setsid` / `nohup` in a shell).

EnvD is a long-lived HTTP server. User commands exiting does not stop EnvD. The `codeinterpreter` container stopping means EnvD itself exited (crash, OOM, node loss), not that user work finished.

Multi-node GPU work is a **separate** E2B cluster sandbox, created from the cluster template of its backend (`E2B_CLUSTER_TEMPLATES`) only when the prompt has `--nodes >= 2` and an explicit `--mn-backend`. `ray.init()` inside the container is not a platform RayJob. Idle detection does not use that Workload's phase.

## Current management flow

```mermaid
sequenceDiagram
    participant Brain
    participant CP as Sandbox control plane (E2B API)
    participant Router
    participant EnvD
    participant Hands

    Brain->>CP: POST /sandboxes
    Brain->>CP: GET /ext/v1/sandboxes/{id} until phase Running
    Brain->>Router: POST /api/execute start Hands
    Router->>EnvD: execute
    EnvD->>Hands: /tmp/.hands-binary
    Brain->>Brain: hands.<sid> ready, keepalive true
    loop keepalive is true
        Brain->>Router: control-plane status read
        Note over Brain: no command in the container, no LastActivity refresh
    end
    Brain->>Brain: park Hands, keepalive false
```

### Create

1. Brain parses the task (workspace, image, timeout, optional multi-node flags).
2. Brain creates the sandbox through the control plane's E2B API (`POST /sandboxes`, the Hands template). The control plane creates the Workload and its Pod.
3. Brain waits on `GET /ext/v1/sandboxes/{id}` until the phase is `Running`.
4. Brain starts Hands through Router → EnvD execute and writes `hands.<sid>` in KV.

### While the session uses the sandbox

- Tool calls and shells go Router → EnvD `/api/execute` (after Hands is up, also `spawn` inside the container).
- EnvD `execute` uses `Setpgid` so HTTP `CommandContext` cancellation does not kill the whole `setsid` process group.
- While an HTTP execute is in flight, the Router proxies to EnvD; it does **not** refresh Redis `LastActivity` for lifetime policy.

### Keepalive and reclaim (current)

Brain owns sandbox lifetime. There is **no** sandbox controlplane idle-GC switch: the controller is not wired, and `--enable-idle-gc` / `ENABLE_SANDBOX_IDLE_GC` are not accepted. An idle Sandbox is held until Brain reclaim or its own `ShutdownTime` / sandbox `timeout`.

Brain keepalive (default interval 60s) pings sandboxes with `keepalive: true` via a control-plane status read (no container exec). Soft / unknown control-plane states are not treated as keepalive failures.

After a task parks, `keepalive` is set false. Keepalive then probes EnvD `GET /api/jobs`. That count includes only user tasks registered through `/api/execute`. Hands `/internal/shells/active` is not the authority for idle. The reuse window starts at `quiescedAt` (first confirmed empty roster); destroy still requires a sync `count == 0`.

### Stop

Brain `destroyHands` kills the sandbox (`DELETE /sandboxes/{id}`) and clears KV. The same message-terminal path kills that message's multi-node cluster sandboxes, found by their `primus-claw/message-id` label. Teardown follows message terminal, not whether the remote Workload is still Running.

## What "no user task process" means

| Kind | User task process | Not counted |
|------|-------------------|-------------|
| Running Hands tools (foreground or Hands background) | yes | |
| `setsid` / `nohup` started under this session's `/api/execute` tree | yes | |
| Multi-node launch script and descendants registered through execute | yes | |
| EnvD (PID 1) | | infrastructure |
| Hands binary | | infrastructure |
| Router health check / keepalive execute | | not a user job |
| Zombie (`Z`) | | ignored |
| EnvD `/api/session`, `/api/terminal`, and other non-execute APIs | | out of contract; not kept alive |
| Processes not started through `/api/execute` | | out of contract; not kept alive |
| InferaDeployment / RayJob phase, replicas still running on the cluster | | not a signal |
| Hyperloom / `ray.init()` identified by name | | not a signal |

The agent process lives in brain. "User work in the sandbox has ended" means **every user-task PID registered through `/api/execute` has exited** (for multi-node, the launch script has exited). EnvD may still be running. A remote GPU Workload may still be running.

## How EnvD tracks those PIDs

### Why the execute child PID is not enough

Each `/api/execute` starts one command and waits for **that** process. After `setsid` the shell can exit, HTTP returns, and detached work is reparented to PID 1. EnvD no longer holds a per-request handle for those PIDs. `Setpgid` only stops the Go runtime from killing the detached group when the request context ends; it does not keep a job list.

PID 1 already reaps orphans. Mixing every session's orphans, Hands, and probes into one list cannot close out jobs, so EnvD does not classify the whole PID namespace by process name.

### Per-execute subreaper shim

Linux `PR_SET_CHILD_SUBREAPER` makes a process the reaper of orphans in its descendant tree. EnvD wraps each `/api/execute` in a shim:

```
envd (PID 1, always running)
  └── job shim (CHILD_SUBREAPER)
        ├── user command or Hands
        └── setsid children (adopted by the shim, not PID 1)
```

- HTTP can return as soon as the shell exits. Request cancellation does not stop the shim or its descendants. A command timeout sends SIGTERM to the shim, which stops only the primary process group; work that detached itself with `setsid` is not part of that group and keeps running.
- The shim stays alive until every user descendant of that job has exited, or until the job is purged.
- EnvD records the **shim PID** (the Hands start job marks the Hands PID as infrastructure).
- `GET /api/jobs` includes `pod_uid` and `instance_id`. A changed identity is a replaced sandbox, not idle. A signaled shim sets `tracking_lost`; that is unknown, not empty. It is never unset: the descendants it is about were re-parented away from every supervisor the roster walk starts at, so nothing EnvD can observe will account for them again, and a job starting later does not speak for them. A sandbox that has lost tracking is left to its own timeout rather than reclaimed as idle.

**User work remains**: a live tracked non-Hands shim exists, or the Hands job shim still has a non-zombie PID other than Hands.

**No user work remains**: only Hands (and idle shims) remain. Brain keepalive pings, container probes, and live-work reads send `untracked` execute and are not user jobs.

EnvD exposes `GET /api/jobs` for the roster and `DELETE /api/jobs` to end every tracked user job, the work its commands detached included (SIGUSR1 to each shim; the Hands supervisor is spared). Brain's idle reclaim reads only the `GET`. The `DELETE` is the deliberate call for a caller that means to empty the roster rather than to end one command; a request timeout never does that. Neither path scans the container `/proc` or queries InferaDeployment / RayJob.

A probe failure (timeout, 502) is **unknown**: no reclaim, and the session is not marked failed.

HTTP 404 / 405 / 501 on `GET /api/jobs` means this EnvD has no jobs roster (typical of a sandbox started before this change). Brain does not idle-reclaim that sandbox. The workload `timeout` stops it.

`Setpgid` remains so HTTP cancellation does not kill detached work. The shim supplies the missing roster.

## Reclaim and failure

Brain owns sandbox lifetime. Sandbox controlplane idle-GC is not available (not wired; no enable flag). Redis `LastActivity` is list/sort metadata only and is not refreshed for lifetime policy.

### Sandbox failure, returned to the frontend

When the **sandbox** Workload reaches a terminal phase (Failed / Stopped / Succeeded / Terminated / Cancelled, including OOM, non-zero container exit, platform `timeout`), the **sandbox is failed**, not idle-reclaimed:

- Brain raises `SandboxProvisionTerminalError` (or the keepalive probe takes the same failure path after `terminal`).
- It emits `sandboxStatus` (`status: failed` plus a stable `reason`; the event Brain publishes for a sandbox that ended after it was usable also carries `disrupted`, see "Container exit is failure").
- Session `exec_complete` carries `failed: true` and `failure_reason`, and the chat stream gets readable failure text.

That terminal phase is the sandbox Pod / codeinterpreter, not InferaDeployment or RayJob. The create-wait path already does this. A container fault after Running takes the same path and does not enter QUIESCED.

### The idle clock scans only Running

`GET /api/jobs` and the idle clock run **only after the sandbox Workload is Running**.

- **Pending** (queued, unschedulable): no idle release.
- A sandbox that is not yet Running does not enter DRAINING / QUIESCED.
- Pending ends only by becoming Running, a sandbox terminal failure, or the Pending timeout below.

When there is no in-flight message or tool call and `GET /api/jobs` shows no user tasks, Brain parks with `keepalive:false` and `idleSince`, and records `quiescedAt` on the first confirmed empty roster. After `SANDBOX_IDLE_REUSE_SECONDS` (default 15 minutes) from that quiesce stamp, a destroy pass **must** sync-probe `count == 0` again before CAS `ready` → `closing`. A new message clears idle markers. `unavailable` and `tracking_lost` do not trigger reclaim (workload hard timeout is the backstop). Multi-node GPU clusters are torn down after the sandbox stops (or immediately on `sessionDeleted` parks).

A turn that saved its workspace parks (while it still holds its run) before it reports the save over, because that report releases the API's hold on the sandbox (`claw_sessions.workspace_save_until`). The API's orphan sweep does not stop an entry that has no `idleSince` yet (nobody has parked it: a run holds it, it is being created, or its run ended a moment ago); it waits for the park, counted from the end of the session's last run, for at most one background-work verdict lifetime (30 minutes), so a Brain that died before parking does not keep the sandbox for good; a sweep that cannot read that end time does not stop the sandbox and asks again on its next tick. An unparked entry that is `closing`, being reclaimed, dead (`terminalReason`) or left by a session delete is not waited for, nor is one for a session no run of which has ended. Cancel and session delete do not consult it.

Reclaim and reuse compete on one CAS: `ready` → `closing`. A handle in `closing` is not reused. Stale jobs answers are discarded when the sandbox identity or idle generation changes.

```
Pending      queued; no jobs scan; no idle clock
  │ Running
  ▼
ACTIVE       in-flight message, or jobs non-empty
  │ park after the turn
  ▼
DRAINING     poll EnvD GET /api/jobs (Running only)
  │ empty → record quiescedAt, enter QUIESCED
  │ sandbox terminal → session failure to the frontend
  │ unknown / tracking_lost → stay DRAINING
  ▼
QUIESCED     the idle window, from quiescedAt
  │ new message CAS-es keepalive on → ACTIVE, clock cleared
  │ idle window elapsed → CAS to CLOSING, then destroyHands
  ▼
CLOSING      not reusable; retry stop until the workload is gone
```

That window means the **sandbox is Running, every user-task PID registered through `/api/execute` has exited, and there is no new message**. A still-running remote cluster does not extend this clock. `ttlSecondsAfterFinished` does not implement it. The sandbox `timeout` is a hard cap on a Running Workload.

### Pending timeout (existing; not the idle window)

Claw has a separate queue cap, unrelated to the idle window:

| Config | Default | Role |
|--------|---------|------|
| `SANDBOX_IDLE_REUSE_SECONDS` | **15 minutes** (`900`) | Running sandbox, empty `GET /api/jobs`, no in-flight message. Clock starts at `quiescedAt`. Then CAS `ready`→`closing` and `destroyHands`. The API's orphan sweep reads the same setting and does not stop a parked sandbox inside the window (a finished turn's DAG row being terminal is the normal state of a sandbox waiting for the next message); after the window either side may reclaim it. Each parked sandbox holds its workload for up to this long after the session's last turn, so this is also the capacity knob: lower it to return workloads sooner at the cost of more cold starts. |
| `WAITING_ITEM_SANDBOX_RELEASE_SECONDS` (API) | **15 minutes** (`900`, at least `60`) | Background shells keep a parked sandbox for as long as they run, except the sandbox of a work item's worker whose item waits for a person (`needs_you`) or is `done`: once nothing is queued for its session and its last run and the item's last change are this long ago, the API's orphan sweep stops it like any other orphan. The item and the session stay; the next turn (the person's answer) starts a fresh sandbox. |
| `SANDBOX_PENDING_TIMEOUT_SECONDS` | **3 hours** | Sandbox Workload **phase=Pending** queued longer than this → terminal failure `sandbox_pending_timeout` to the frontend. For the sandbox a run opens, the same ceiling bounds a wait for capacity after admission: a node being added (`TriggeredScaleUp`), or an autoscaler that says capacity can come (an account at the scheduler's per-user limit, a node being given back, a pool at its limit that releases an idle node; the list is `CAPACITY_WAIT_PHRASES` in `sandbox/workload-stall.ts`). A request that names its own `timeout` waits at most that timeout less `SANDBOX_MIN_RUN_SECONDS`. The clock stops after leaving Pending (scheduled). Image pull is not Pending. `0` sets no Claw ceiling; the sandbox control plane still ends a sandbox pending for 24 hours (`agent-sandbox.io/pending-timeout` is sent as 86400). |
| `SANDBOX_MIN_RUN_SECONDS` | **1 hour** (`3600`) | How much of a request's own `timeout` is kept for the run when its sandbox waits for capacity: it waits at most `timeout` less this (half of a `timeout` shorter than twice this), and never past `SANDBOX_PENDING_TIMEOUT_SECONDS`. A caller that gave the run a `timeout` stops waiting for it once that timeout has passed, so a wait for capacity is spent out of the run's own time; this keeps some of it. |
| `SANDBOX_START_TIMEOUT_SECONDS` | **15 minutes** (`900`) | Workload has left Pending (scheduled) but is still not ready for longer than this → terminal failure `sandbox_start_timeout`, workload stopped. Catches a container that can never start (for example an image that cannot be pulled), which the platform does not report as a distinct state. The clock restarts if the workload falls back to Pending. `0` disables it. |
| `SANDBOX_UNSCHEDULABLE_TIMEOUT_SECONDS` | **5 minutes** (`300`) | The platform has **admitted** the sandbox (queue position 0) but nothing has taken its pod -- no address, start time or container, which is what a pod no node will accept looks like -- and no node is being added for it, for longer than this → terminal failure `sandbox_unschedulable` with a one-line reason in the message (how many nodes cannot take it and why; the platform's own text, with its pool ids, namespaces, pod names and taint keys, goes to the Brain log, not to the user), workload stopped, and the model told the sandbox is unavailable for the rest of the turn (it is not opened again). The platform's message on an unplaced pod (`0/N nodes are available ...`, `pod didn't trigger scale-up ...`) says why it is stuck and does **not** exempt it; progress is a scale-up the platform reports as triggered (`TriggeredScaleUp`) or a message it has not said earlier in the stall, and either restarts the clock. The platform keeps only its newest scheduling event on the workload, and the scheduler goes on repeating its own after the autoscaler's single `TriggeredScaleUp`, so a scale-up that has been seen stays in force through the scheduler's account that follows it; it ends when the autoscaler says `NotTriggerScaleUp`, when the platform withdraws its message, or when a pod is taken. Measures an unbroken absence of progress: the clock starts at the first such read and clears the moment a pod is taken. Does **not** cover a sandbox still in the platform's queue, an admitted one with a scale-up under way (which can take longer), or an admitted one the autoscaler says capacity can come for (`NotTriggerScaleUp` for a reason that ends on its own, such as every account at the scheduler's per-user limit or a node still being given back; a `SchedulingGated` pod too): those are waits for capacity, on `SANDBOX_PENDING_TIMEOUT_SECONDS` bounded by the request's own `timeout` (see `SANDBOX_MIN_RUN_SECONDS`). A refusal no wait settles (no pool serves the workspace, the pod fits no node of a pool, more nodes at once than a pool may hold, an account someone has to authorize or repair first) still ends at this limit. Nor one that is starting (`SANDBOX_START_TIMEOUT_SECONDS`), nor hosted applications or multi-node clusters. A cluster whose nodes scale up without the platform saying so should raise it or set `0`. While either kind is waiting the user gets a `sandboxStatus` progress event naming the reason (a wait the platform has said nothing about -- no message, which is also how a workload looks before it has been synced -- is announced once it has lasted 30 seconds) (`log`, plus `waiting` = `queued` \| `unscheduled` and `waitReason`). `0` disables it. |
| `SANDBOX_POLL_TIMEOUT_MS` | 1 hour | Ends only when the sandbox **status is unreadable** (sustained 5xx, network failure, no phase), reason `sandbox_status_unreadable`. Readable Pending does not trigger it. |
| Sandbox `timeout` | value on the task request (e.g. 46800s) | Hard cap from **StartTime**, the first time the Workload is Running, excluding queue time and the start of its pods. |
| `RUN_QUEUE_MAX_SEC` (API) | 2 hours | Task row never claimed by a worker; not sandbox Workload Pending. |

### Container exit is failure

EnvD exiting stops `codeinterpreter`. That is an abnormal sandbox death and fails to the frontend as above.

| Observation | Session result |
|-------------|----------------|
| Pending | no idle release; wait until Pending timeout or sandbox failure |
| jobs empty, sandbox Workload Running | idle path, the idle window from `quiescedAt`, not failure |
| new message or new execute inside the window | clock reset |
| jobs non-empty, Running | keep the sandbox |
| launch script exited, Infera/RayJob still running | same as jobs empty; not kept alive |
| work only on `/api/session` or other non-execute APIs | same as jobs empty; not kept alive |
| Pod/container Failed, OOMKilled, non-zero exit | **failure to the frontend** (`sandbox_container_failed`, `disrupted: false`) |
| The platform took the pod away: node lost, preemption, drain, a node-pressure eviction | **failure to the frontend** (`disrupted: true`; the `reason` is whatever the workload's words give, often `sandbox_container_failed` too) |
| The sandbox `timeout` stops a still-running sandbox Workload | **failure to the frontend** (`sandbox_timed_out`) |
| EnvD jobs API unreachable | unknown, wait (and only if already Running) |
| `GET /api/jobs` is 404 / 405 / 501 | no Brain idle reclaim; workload timeout stops the sandbox |
| jobs `tracking_lost` | unknown, wait; not idle |
| Workload absent (GC / 404) | stop/release the handle; not a frontend sandbox failure |
| Pod UID or EnvD instance id changed | **failure to the frontend** (`sandbox_instance_replaced`) |
| EnvD exited 0 without Brain stop | **failure to the frontend** (`sandbox_envd_exited`) |
| Pending longer than `SANDBOX_PENDING_TIMEOUT_SECONDS` | **failure to the frontend** (`sandbox_pending_timeout`) |
| Admitted but no node takes the pod for `SANDBOX_UNSCHEDULABLE_TIMEOUT_SECONDS` | **failure to the frontend** (`sandbox_unschedulable`) |

On failure: session terminal ack, a stable `failure_reason`, stop the sandbox Workload, clear `hands.<sid>`. Do not enter QUIESCED.

The failed event Brain publishes for such a sandbox (`sandboxStatus`, `status: failed`, from the keepalive: a pinged sandbox, an idle
sandbox found by the expiry probe or by the background probe) always carries a boolean `disrupted`, and `false` is written out.
`reason: sandbox_container_failed` covers both a pod the platform took away and a container that failed by itself, and `disrupted`
says whether SaFE's record shows the first:

- `true`: SaFE's record of the workload says the platform took the pod (its node lost, a preemption, a drain, a node-pressure
  eviction that names no container of the pod).
- `false`: SaFE's record does not say the platform took the pod. That is the container's own failure (OOM, a non-zero exit, an
  eviction for what the pod itself used: past its ephemeral-storage limit, or a container using more than it requested), or a
  record that says nothing either way (no terminal condition, and the sandbox was not ended as `workload_finished`). Also `false`
  for a verdict that is not read from a workload (`sandbox_instance_replaced`). So `false` alone does not mean the application
  failed.

It is the reading the sandbox state's `disrupted` and the app runner use, `workloadDisrupted()`: the terminal condition's message
(or, for a sandbox the control plane ended as `workload_finished`, its end reason), never the workload's top-level message, which
the scheduler writes and never clears. The field states a platform fact; what to make of it is each consumer's decision. A consumer
tells an event from a Claw before the field existed (no `disrupted`) from one whose SaFE record does not say the platform took the
sandbox by the field being there. The failed event of a sandbox that never became usable (the create path, `task.ended_without_sandbox`) does not
carry it.

## Platform mapping (container terminal)

The Sandbox ResourceTemplate must list Sandbox `Succeeded` / `Failed` conditions **before** `Ready=False`, so a dead Pod becomes Workload `K8sSucceeded` / `K8sFailed` rather than staying `NotReady`. Brain `get()` treats failed/stopped/succeeded/completed/cancelled/terminated as `terminal`.

OOM and crash reasons belong on the Workload so brain can distinguish `sandbox_container_failed` from `sandbox_timed_out`. A long or zero `ttlSecondsAfterFinished` is leak cleanup only, not the idle clock.

Brain reads how a sandbox the control plane ended came to its end from the fields of `GET /ext/v1/sandboxes/{id}`:

| Detail of the ended sandbox | Code |
|-----------------------------|------|
| `endReason` is `expired`: the sandbox ran until its deadline | `sandbox_timed_out` |
| `endReason` is `killed`, `reclaimed` or `missing` | absent, not a failure |
| `endPod.phase` is `Failed`, or `endPod.exitCode` is not 0 | `sandbox_container_failed` |
| `endPod.phase` is `Succeeded`, or `endPod.exitCode` is 0 | `sandbox_envd_exited` |
| `endPod` reports neither | `sandbox_workload_terminal` |

The rows apply in this order. A control plane that does not write `expired` reports a deadline as `workload_finished` with the
Workload's timeout message, which reads as `sandbox_timed_out` too, and a detail without `endPod` is read from the text of its end
reason.

## Acceptance

| State | jobs API | sandbox Workload | Action |
|-------|----------|------------------|--------|
| queued / unschedulable | not scanned | Pending | no idle release |
| Pending longer than 3 hours (default) | — | Pending | failure to the frontend `sandbox_pending_timeout` |
| turn parked, execute tree empty | empty | Running | record `quiescedAt`, idle reclaim |
| new message inside the window | — | Running | ACTIVE, clock cleared |
| detached command still running via execute | non-empty | Running | keep |
| launch-script PID exited | empty | Running | start the idle window; do not query Infera/RayJob |
| work only on the tmux session API | empty | Running | idle reclaim |
| The control plane reports sandbox Failed / OOM / container exit | — | Failed | failure to the frontend |
| platform timeout | — | Stopped (timeout) | failure to the frontend |
| Router briefly unreachable | unknown | Running | wait, do not reclaim |
| jobs API 404 / 405 / 501 | absent | Running | no Brain reclaim; workload timeout |
| jobs tracking_lost | unknown | Running | wait, do not reclaim |
| Workload absent | — | absent | stop/release handle; not a frontend failure |
| Pod replaced under the same name | — | Running or terminal | failure `sandbox_instance_replaced` |
| EnvD exit 0 without Brain stop | — | Succeeded | failure `sandbox_envd_exited` |
| reclaim vs new message | empty | Running | CAS `closing`; loser does not reuse |

## What a session's sandbox has changed

`GET /v1/sessions/:id/changes` answers "what did the agent change?" from the sandbox that is running, with
`git`, through Hands. Creator only (an administrator is not the creator, since this runs commands in the
creator's sandbox); another user's session and a missing one are the same `404 {"ok": false, "error": "session not
found"}`.

```
GET /v1/sessions/:id/changes
-> 200 { ok, session_id, generated_at, truncated,
         repos: [ { path, branch, head, truncated,
                    totals: { files, additions, deletions },
                    files: [ { path, status: "M"|"A"|"D"|"R"|"?", additions, deletions, binary } ] } ] }

GET /v1/sessions/:id/changes?repo=<path>&file=<path>
-> 200 { ok, patch, truncated }       one file's unified diff, at most 64 KB, credentials masked (token shapes, and the value after a credential-named variable, flag or field)
```

- **Every git work tree under `/workspace`, up to two levels down** (`node_modules`, `.skills` and `.cache` are
  not entered), at most 20 of them and 200 files each; past a limit `truncated` is true and the totals are lower
  bounds. `status` is git's, folded to one letter (`R` a staged rename, `?` untracked). `additions` /
  `deletions` come from `git diff --numstat HEAD` (a repository with no commit yet is diffed against the empty
  tree); an untracked file counts as added by its lines (`deletions` 0), a binary file has `null` and
  `binary: true`, and an untracked file over 5 MB has `additions: null`. `branch` is `null` on a detached HEAD
  and `head` is empty before the first commit.
- **A sandbox that is not running is `409 {"ok": false, "error": "sandbox_not_running"}`**, and nothing is started
  to find out. The route reads the registry entry Brain wrote when the sandbox became ready (it must be `ready`
  and name an address and a token) and talks to that sandbox only. No entry, a pending one, an address nobody
  answers or a token that is no longer the sandbox's all read as "not running"; it never dispatches a turn,
  opens a run or touches the session. `502 changes_unavailable` means the sandbox answered and the command
  failed; `429` means too many patch requests for the session are already in flight.
- **Read-only, and quiet beside the agent.** Git is run with `GIT_OPTIONAL_LOCKS=0` (it does not take the index lock,
  so it cannot collide with the agent's own git), without an fsmonitor hook, an external diff or a text
  conversion from the repository's config, and with literal pathspecs. Concurrent summary requests for one
  session share one run.
- **Nothing the caller sends reaches git unless the listing produced it.** The scripts take no input. For the
  patch form, `repo` must be a canonical path under `/workspace` and `file` a canonical path (relative, or
  absolute under the repository) with no `..` or `.` segment, no control characters and no more than 1024
  characters, else `400`; and both must then be exactly a repository and a changed file of the live listing, else
  `404 repo_not_found` / `file_not_found`. What is passed to git is the listing's own string, single-quoted, after
  `--`. A file named like an option, a glob or shell text is diffed as a name.

## Reading a session's files while its workspace is saved

A turn ends on the session (`exec_complete`) before Brain uploads its `/workspace` to the object store, so for as long as
the upload takes (a second or two for a small workspace, up to an hour for one that cloned a large repository) the session is
idle and its files in the store trail it. Both file routes say so instead of passing a half-saved tree off as the
session's files:

```
GET /v1/sessions/:id/files
-> 200 { ok, data: [ { path, size, last_modified } ], saving }
        saving: null                            no save is running
                { message_id, since }           the turn `message_id` ended at `since` and its save is still running
                (absent)                        the save state could not be read: not the same answer as null

GET /v1/sessions/:id/files/<path>        (and <path>/stream)
-> 200   the file (Range supported), or a folder as a zip
-> 409 { ok: false, error: "workspace_saving", retryable: true, retry_after_seconds: 2, saving: { message_id, since } }
         with the header `Retry-After: 2`: the file is not in the store, and the last turn's save is still running
-> 404 { ok: false, error: "file not found" }
         the file is not in the store and no save is running (it finished, none followed the turn, or the one that did
         is older than two hours, which is a save whose Brain died with it)
-> 500   the save state could not be read; the answer to "is it there?" is not known, so it is not a 404
```

- **A client that needs a file the last turn wrote asks again on `409 workspace_saving`**, after `Retry-After` seconds
  (2), for as long as the answer stays 409. The answer changes when the save ends, however it ends, to 200 if the file
  was uploaded and to 404 if it was not, and a 404 after that is final. The same wait is readable from the listing's `saving`.
- **Do not delete the session while its save runs.** The delete removes the session's prefix and destroys the sandbox the
  save uploads from, so what had not been uploaded is lost: a result that was read with a 404 and followed by a delete is
  a result that never arrived. Wait for `saving` to go null, or for the file to be served, first.
- A file that is already in the store, from this turn or an earlier one, is served while a later save runs; the
  409 is for a file that is not there. The listing's `saving` is what says that the copy served may be about to be
  replaced. A folder path is zipped from what has been uploaded so far, as it was; `POST /v1/sessions/:id/zip-tasks` for a
  folder with nothing in it yet is still `404 no files found`.
- **Brain stops the save of a session that is deleted while it runs.** The delete marks the session on every Brain
  replica and destroys its sandbox a moment later; a save that began before the mark has its uploads fail with the
  sandbox gone. After a failed round of uploads Brain asks whether the session was deleted, and if so stops at once, logs
  `s3.sync_stopped_session_deleted` at info level, and reports the save finished with nothing kept
  (`workspaceSave` outcome `empty`), instead of repeating the round twice more and logging `s3.sync.exhausted` at error
  level; the session's events get no `workspace_sync_empty` or `workspace_sync_partial` for it. A save that fails before
  its first round of uploads (the sandbox does not answer the probe or the listing) is reported as failed, as it was.

## Interactive terminal claim

A shell opened in a browser terminal is not on the EnvD jobs roster, and the sandbox a plain chat turn used is stopped when that turn's run ends. Left alone, a terminal opened after a turn finds no sandbox, and one started for it is reclaimed within moments.

Two owner-only routes cover this:

- `POST /v1/sessions/:id/sandbox` brings up or reuses the session's sandbox without a model turn. It takes the session gate the way a message does and dispatches a sandbox-only run (`mode: "script"` with an empty script, which Brain provisions a sandbox for up front), so provisioning, reuse, credentials and admission are a turn's own. A turn or earlier call that already holds the gate means nothing is dispatched and the answer is `busy` (a turn that never calls a tool never opens a sandbox); the caller asks again, which is idempotent. Body `{"refresh": true}` distrusts a binding on record. Disable with `SESSION_SANDBOX_START_ENABLED=false` (the route then answers 404).
- `POST /v1/sessions/:id/sandbox/keepalive` renews the claim; at most one write per session every 10 s.

Both write `termhold.<session>` in the registry bucket: an absolute `until` a short time ahead (`SESSION_SANDBOX_HOLD_SECONDS`, default 300, capped by `BRAIN_REGISTRY_TTL_MS` because the bucket drops keys that are not rewritten). While it is in force, Brain's idle reclaim, the API's last-user stop and the orphan-handle sweep decline to stop the sandbox; session delete and cancel do not consult it. Nobody deletes the claim: a client that goes away stops renewing and it lapses, after which ordinary idle reclaim and the orphan sweep apply. A claim that cannot be read holds, like the other unknowns on those paths.

## A session bound to a repository

`POST /v1/sessions` accepts `config.repo = { "url": "https://<host>/<owner>/<name>[.git]", "branch": "<name>" }`
(`branch` optional; empty or absent means the remote's default). Anything else under `config.repo`, a url
with credentials, a query, a fragment, whitespace, or any path but `/<owner>/<name>`, a branch that is not a
plain ref name, or an unknown key, is a `400` whose `error` starts with `config.repo`. The value is stored in
`config` as sent, and every turn of the session is handed it (`ExecuteRequest.repo`), because the sandbox a
turn runs in may be a new one.

Whenever Brain opens the sandbox of a bound session it makes `/workspace/<name>` a working tree of the
repository **before the model is asked anything**, and puts a short `[Repository]` block (path, branch, state,
what failed) and the repository's own `AGENTS.md` / `CLAUDE.md` (at most 32 KB together, cut with a marker) at
the end of the turn's prompt. A session with no `config.repo` opens no sandbox for this and its prompt is
unchanged.

| `/workspace/<name>` | What happens |
|---|---|
| absent | `git clone` into a hidden sibling, moved into place only when it is whole; with a `branch`, switched to it if the remote has it (otherwise the default branch stays and the block says so) |
| has a `.git` (a restored snapshot, or a sandbox that is still up) | `git fetch` once per sandbox, nothing else (a turn after the first in a sandbox makes a single Hands call: the tree's state and the instruction files come back with the probe): the branch is not switched and nothing is merged or reset, so a commit, a branch or an edit made earlier is as it was left. A `.git` whose `origin` is a different repository is left alone and reported |
| files but no `.git` | the repository's `.git` is placed beside the files and the index rebuilt from it; the files stay and show as local changes. If the rebuild fails, the `.git` is taken out again, so the next turn sees the tree as it was |

No token is ever put in a URL, a command line or a log. The sandbox's global git config is given
`credential.helper = !gh auth git-credential`, which asks the `gh` the sandbox already has for the user's own
`GH_TOKEN` at the moment git needs it, so a plain `git push` works afterwards. A clone or fetch that fails does
not fail the run: the reason (secrets scrubbed) is written into the `[Repository]` block for the agent to
relay. A clone has Hands' 100-second foreground limit; a repository that needs longer fails with that reason.

## Placing a session's sandboxes on labelled nodes

`POST /v1/sessions` accepts an optional top-level `placement`:

```json
{
  "name": "release-test",
  "placement": { "nodeLabels": { "example.com/preemptible": "false" } },
  "message": {
    "content": "...",
    "workspaceId": "<workspace>",
    "image": "<image>",
    "resource": { "cpu": "8", "memory": "64Gi", "gpu": "8" },
    "timeout": 43200
  }
}
```

Every sandbox the session creates then requires a node that carries every listed label. The example keeps
a long run off nodes the platform may reclaim at short notice: in a workspace whose nodes are labelled
`example.com/preemptible=true` or `=false`, the session's sandboxes are scheduled only on the `false`
nodes, and wait in Pending when those are full rather than run on a `true` node.

Each entry is sent in the create's `agent-sandbox.io/node-labels` metadata, which the control plane sets as the workload's required node affinity
(`<key> In [<value>]`). The placement is kept with the session (`config.placement`) and applied to every
sandbox the session creates: the first turn's, a sandbox rebuilt after an idle reclaim or a lost container,
a queued message's, a run reclaimed by another Brain, and the sandboxes of the session's tasks, DAG nodes and
application runs. A multi-node turn's GPU cluster (the RayJob or InferaDeployment workload created before its
sandbox) carries the same `customerLabels`, so every pod of the cluster requires the labels too. It cannot be
changed after the session is created.

| Rule | Refused with `400` and an `error` starting with `placement` |
|---|---|
| `placement` is an object whose only field is `nodeLabels`, an object of label key to label value | any other shape or field |
| a key is a Kubernetes label key: an optional DNS-subdomain prefix and `/`, then a name of 1-63 characters, alphanumeric at both ends with `-`, `_` or `.` inside | anything else |
| a value is one label value: a string of 1-63 characters, alphanumeric at both ends with `-`, `_` or `.` inside, no whitespace (the platform would read `"a b"` as "a or b") | a number or boolean (send `"false"`, not `false`), an empty string, whitespace |
| at most 8 entries | a ninth |
| not a key the platform reads itself: `kubernetes.io/hostname`, `specified-nodes`, `excluded-nodes`, `autopilot.amd.com/w`, `autopilot.amd.com/namespace`, `safe-exec.amd.com/w`, or any key starting with `primus-safe.` (the workspace id label among them) | any of those |

`placement` absent, `null`, `{}` or `{"nodeLabels": {}}` means no placement: nothing is stored and the workload
request is exactly what it was before the field existed. `config.placement` is server-managed and refused
when a client sends it. Brain checks the placement again
before it creates a sandbox or a multi-node cluster, and fails the run with `sandbox_placement_invalid`
instead of creating either without it.

A sandbox or cluster that already exists is reused or adopted only when it was created with the same
placement. A session's sandbox whose spec was recorded without the placement is rebuilt rather than reused;
a multi-node cluster a redelivered message left behind is adopted only when its `customerLabels` match, and
is otherwise deleted and created again; an application run's live sandbox is adopted only when its
`customerLabels` match, and is otherwise stopped and replaced. A session without a placement reuses and
adopts exactly as before. When upgrading, roll out Brain before the API, so that no Brain that predates
`placement` receives a request carrying one.
