#!/usr/bin/env node
// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT
//
// One real app run (`mode: "app"`) against a deployed Claw, end to end:
//
//   1. registers a temporary plugin whose app manifest runs a small verification
//      program (a POSIX shell script handed over as the manifest's bootstrap file);
//   2. opens a session and starts the app run with an input object and the
//      requested resources (GPUs, CPU, memory, run time);
//   3. waits for the task to end and reads `item.app` from `GET /v1/tasks/{id}`;
//   4. reads the program's report back: the CloudEvent it wrote to its events
//      directory, as stored in the session's history
//      (`GET /v1/chat/sessions/{id}/messages?mode=replay`), and says whether it
//      also arrived on `GET /v1/tasks/{id}/events` (a warning when not: a
//      deployment without `task_id` on app events does not forward it there).
//
// The manifest declares one sandbox role (`subrun`, one CPU template) and the run
// asks for a grant of `max_sandboxes: 1`. With the grant's key the program creates
// one sandbox (async, `POST ${E2B_API_URL}/sandboxes`) and then a second one, waits
// until the first leaves `pending` (`GET ${E2B_API_URL}/ext/v1/sandboxes/{id}`, at most
// CHILD_WAIT_SEC), and reports what it saw. The key is used only inside the program (on
// curl's command line while a request runs; the container runs nothing else) and is
// never written or reported. The sandbox it created is left to the grant's revoke at
// the end of the run. With `SANDBOX_ADMIN_KEY`, the probe reads that sandbox after the
// run (`GET ${SANDBOX_API_URL}/ext/v1/sandboxes/{id}`; only a `system-admin` key reads a
// grant's sandbox) and expects it ended by the revoke; without the key that check is a
// warning.
//
// It passes only when the run ended with `outcome.cause` `exited`, `final` and
// return code 0, the report names this run, the input the program read equals the
// input that was sent, the program saw at least the GPUs that were asked for, and
// its container's `cpu.max` and `memory.max` match `APP_CPU` and `APP_MEMORY_GI` when given;
// and when the grant limits the program was given hold `max_sandboxes: 1` and at most
// the run time asked for, the first create was accepted with a sandbox id, that sandbox
// reached `running`, and the second create was refused with `429 grant_quota_exceeded`;
// and, with `SANDBOX_ADMIN_KEY`, when the first sandbox reads `ended` with `endReason`
// `reclaimed` (what a grant's revoke records) within a minute of the run's end.
// The cgroup checks assume the platform sets a container's limits equal to its requests, as
// SaFE does; on a platform that does not, they fail. It needs a deployment with
// `APP_RUNS_ENABLED=true` that issues grants (`AGENT_SANDBOX_GRANT_URL` and a signing key)
// and allows at least one sandbox per grant (`APP_SANDBOX_CAPS`); anything else fails.
//
// Usage:
//   CLAW_API_URL=https://<host>/<claw-api> API_KEY=ak-... APP_IMAGE=<image> APP_WORKSPACE=<workspace> \
//     node claw/tests/app-run-probe.mjs
//
// Required:
//   CLAW_API_URL      Base URL of the Claw API (no trailing /v1). No default.
//   API_KEY           A key of the user the run is made as. Never printed.
//   APP_IMAGE         Image of the app container, and of the sandbox the program creates; it
//                     needs `sh`, `base64`, `cat`, `tr`, `sed`, `grep`, `head`, `mkdir`, `mv`,
//                     `rm`, `sleep` and `curl` (`nproc` is reported when present).
//   APP_WORKSPACE     Workspace the app container runs in.
// Optional:
//   APP_GPUS          GPUs of the app container (default 0).
//   APP_CPU           CPU of the app container, a plain number.
//   APP_MEMORY_GI     Memory of the app container in GiB, a plain number.
//   APP_MAX_RUNTIME_SEC  Time limit of the run, `resources.grant.max_runtime_sec` (default 1800).
//   APP_STATE_DIR     The manifest's `state_dir` (default `${USER_DATA_PATH}/.claw-apps/${run_id}`).
//   PROBE_WAIT_SEC    How long to wait for the run to end (default: the time limit plus 600).
//   KEEP_SESSION      `1` keeps the session and the plugin for inspection.
//   SANDBOX_ADMIN_KEY A `system-admin` SaFE API key, used only to read the program's sandbox
//                     after the run. Never printed and never handed to the run.
//   SANDBOX_API_URL   Base URL of the sandbox control plane (Claw's `E2B_API_URL`); required
//                     with SANDBOX_ADMIN_KEY.
//
// Exit code: 0 when every check passed, 1 when a check failed, 2 on a usage error.

const env = process.env;
const BASE = (env.CLAW_API_URL || "").replace(/\/+$/, "");
const KEY = env.API_KEY || "";
const IMAGE = env.APP_IMAGE || "";
const WORKSPACE = env.APP_WORKSPACE || "";
const ADMIN_KEY = env.SANDBOX_ADMIN_KEY || "";
const SANDBOX_API = (env.SANDBOX_API_URL || "").replace(/\/+$/, "");

function usage(message) {
  console.error(`ERROR: ${message}`);
  process.exit(2);
}

if (!BASE) usage("set CLAW_API_URL; no endpoint is chosen implicitly");
if (!KEY) usage("set API_KEY (the key of the user the run is made as)");
if (!IMAGE) usage("set APP_IMAGE (the app container's image)");
if (!WORKSPACE) usage("set APP_WORKSPACE (the workspace the app container runs in)");
if (ADMIN_KEY && !SANDBOX_API) usage("set SANDBOX_API_URL (the sandbox control plane) with SANDBOX_ADMIN_KEY");

function numberEnv(name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) usage(`${name} must be a non-negative number`);
  return n;
}

const GPUS = numberEnv("APP_GPUS", 0);
const CPU = numberEnv("APP_CPU", undefined);
const MEMORY_GI = numberEnv("APP_MEMORY_GI", undefined);
const MAX_RUNTIME_SEC = numberEnv("APP_MAX_RUNTIME_SEC", 1800);
const WAIT_SEC = numberEnv("PROBE_WAIT_SEC", MAX_RUNTIME_SEC + 600);
const STATE_DIR = env.APP_STATE_DIR || "${USER_DATA_PATH}/.claw-apps/${run_id}";
const KEEP = env.KEEP_SESSION === "1";
if (!Number.isInteger(GPUS)) usage("APP_GPUS must be a whole number");

const POLL_MS = 5_000;
/** Consecutive failed reads of the task (no answer, 429 or 5xx) the wait rides out before it gives up. */
const MAX_TRANSIENT_READS = 6;
const REPORT_TYPE = "claw.probe.report";
const SANDBOX_ROLE = "subrun";
/** The grant's sandbox cap: one create is accepted, the next is refused. */
const MAX_SANDBOXES = 1;
/** How long the program waits for its sandbox to leave `pending`: 10 minutes, and two less than the run's time limit. */
const CHILD_WAIT_SEC = Math.max(0, Math.min(600, Math.floor(MAX_RUNTIME_SEC) - 120));

// The verification program. It reads the input Claw wrote, looks at the devices
// and limits of its own container, writes one CloudEvent with what it found, and
// ends the run with `exit.json` (`final: true`). It decides nothing about the
// result: the caller checks the report.
const PROGRAM = String.raw`#!/bin/sh
b64() { base64 < "$1" | tr -d '\n'; }
gpus=0
for d in /dev/dri/renderD* /dev/nvidia[0-9]*; do [ -e "$d" ] && gpus=$((gpus + 1)); done
cpu_max=$(cat /sys/fs/cgroup/cpu.max 2>/dev/null || echo unknown)
mem_max=$(cat /sys/fs/cgroup/memory.max 2>/dev/null || echo unknown)
nproc_n=$(nproc 2>/dev/null || echo 0)
input_b64=""
[ -f "$PROBE_INPUT_FILE" ] && input_b64=$(b64 "$PROBE_INPUT_FILE")
limits_b64=$(printf %s "$PROBE_GRANT_LIMITS" | base64 | tr -d '\n')
has_key=false
[ -n "$PROBE_SANDBOX_KEY" ] && has_key=true
has_curl=false
command -v curl >/dev/null 2>&1 && has_curl=true
template=$(printf %s "$PROBE_SANDBOX_TEMPLATES" | sed -n 's/.*"0"[[:space:]]*:[[:space:]]*"\([a-z0-9-]*\)".*/\1/p')
# One async create with the grant's key; prints the HTTP status, 000 when nothing answered.
create() {
  code=000
  if [ "$has_curl" = true ] && [ -n "$E2B_API_URL" ] && [ "$has_key" = true ] && [ -n "$template" ]; then
    code=$(curl -sS -m 60 -o "$1" -w '%{http_code}' -X POST "$E2B_API_URL/sandboxes" \
      -H "X-API-Key: $PROBE_SANDBOX_KEY" -H 'Content-Type: application/json' \
      -d '{"templateID":"'"$template"'","timeout":600,"metadata":{"agent-sandbox.io/async":"true"}}' 2>/dev/null)
  fi
  [ -n "$code" ] || code=000
  printf %s "$code"
}
# The first occurrence of a string field in an answer.
field() {
  grep -o '"'"$1"'"[[:space:]]*:[[:space:]]*"[A-Za-z0-9._-]*"' "$2" 2>/dev/null | head -n 1 \
    | sed 's/.*:[[:space:]]*"\([A-Za-z0-9._-]*\)"/\1/'
}
# The answers carry the sandbox's access token: kept out of the state directory and removed.
tmp="/tmp/app-run-probe.$$"
mkdir -p "$tmp" && : > "$tmp/first" && : > "$tmp/second" && : > "$tmp/child"
first_status=$(create "$tmp/first")
first_reason=$(field reason "$tmp/first")
child_id=$(field sandboxID "$tmp/first")
second_status=$(create "$tmp/second")
second_reason=$(field reason "$tmp/second")
# An accepted async create is not yet placed: wait until the sandbox runs or ends.
child_state=""
child_waited=0
if [ -n "$child_id" ]; then
  while :; do
    curl -sS -m 30 -o "$tmp/child" "$E2B_API_URL/ext/v1/sandboxes/$child_id" -H "X-API-Key: $PROBE_SANDBOX_KEY" >/dev/null 2>&1
    # Only the sandbox's own state takes these values; a nested object's never counts.
    child_state=$(grep -o -E '"state"[[:space:]]*:[[:space:]]*"(pending|running|ended)"' "$tmp/child" 2>/dev/null | head -n 1 \
      | sed 's/.*:[[:space:]]*"\([a-z]*\)"/\1/')
    [ -n "$child_state" ] && [ "$child_state" != pending ] && break
    [ "$child_waited" -ge ${CHILD_WAIT_SEC} ] && break
    sleep 5
    child_waited=$((child_waited + 5))
  done
fi
# The code an end reason starts with ("sandbox_create_failed: ..."); the free text after it is not reported.
child_end_reason=$(grep -o '"endReason"[[:space:]]*:[[:space:]]*"[A-Za-z0-9_]*' "$tmp/child" 2>/dev/null | head -n 1 | sed 's/.*"//')
rm -rf "$tmp"
rc=0
[ -n "$input_b64" ] || rc=3
mkdir -p "$PROBE_EVENTS_DIR"
printf '{"specversion":"1.0","id":"1","source":"app-run-probe","type":"${REPORT_TYPE}","datacontenttype":"application/json","data":{"run_id":"%s","input_b64":"%s","gpu_devices":%d,"nproc":%d,"cpu_max":"%s","memory_max":"%s","grant_limits_b64":"%s","grant":{"sandbox_key":%s,"curl":%s,"e2b_api_url":%s,"template":"%s","first_status":"%s","first_reason":"%s","child_sandbox_id":"%s","child_state":"%s","child_end_reason":"%s","child_waited_sec":%d,"second_status":"%s","second_reason":"%s"}}}\n' \
  "$PROBE_RUN_ID" "$input_b64" "$gpus" "$nproc_n" "$cpu_max" "$mem_max" "$limits_b64" \
  "$has_key" "$has_curl" "$([ -n "$E2B_API_URL" ] && echo true || echo false)" "$template" \
  "$first_status" "$first_reason" "$child_id" "$child_state" "$child_end_reason" "$child_waited" \
  "$second_status" "$second_reason" > "$PROBE_EVENTS_DIR/0000000001.jsonl"
printf '{"final":true,"returncode":%d}\n' "$rc" > exit.json.tmp && mv -f exit.json.tmp exit.json
exit "$rc"
`;

const MANIFEST = {
  schema: "claw.app-manifest/v1",
  name: "app-run-probe",
  version: "0.1.0",
  container: {},
  state_dir: STATE_DIR,
  command: ["sh", "probe.sh"],
  bootstrap: { file: "probe.sh", content_b64: Buffer.from(PROGRAM, "utf8").toString("base64") },
  env_map: {
    run_id: "PROBE_RUN_ID",
    input_file: "PROBE_INPUT_FILE",
    events_dir: "PROBE_EVENTS_DIR",
    grant_limits: "PROBE_GRANT_LIMITS",
    sandbox_keys: { [SANDBOX_ROLE]: "PROBE_SANDBOX_KEY" },
    sandbox_templates: "PROBE_SANDBOX_TEMPLATES",
  },
  events: { dir: "events", format: "cloudevents/v1" },
  // One CPU template from the app's image (Agent Sandbox reads the image of a template from `fromImage`);
  // it runs in the run's workspace.
  sandbox_templates: [{
    name: "probe-child",
    fromImage: IMAGE,
    resources: { requests: { cpu: "1", memory: "1Gi" }, limits: { cpu: "1", memory: "1Gi" } },
  }],
  sandbox_roles: { [SANDBOX_ROLE]: ["probe-child"] },
  restart: { max_restarts: 0, backoff_sec: [10] },
  stop_grace_sec: 30,
  limits: { max_sandboxes: MAX_SANDBOXES, max_runtime_sec: MAX_RUNTIME_SEC, input_max_bytes: 65536 },
};

const nonce = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
const INPUT = { probe: nonce, nested: { list: [1, 2, 3], text: "input handed to the program as a file" } };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function call(method, path, body, headers = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${KEY}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  return { status: res.status, json, text };
}

function must(step, r, ok = [200, 201]) {
  if (!ok.includes(r.status)) {
    throw new Error(`${step}: HTTP ${r.status}: ${(r.text || "").slice(0, 500)}`);
  }
  return r.json;
}

const failures = [];
function check(name, ok, detail) {
  console.log(`${ok ? "[PASS]" : "[FAIL]"} ${name}${detail === undefined ? "" : `: ${detail}`}`);
  if (!ok) failures.push(name);
}

function sameJson(a, b) {
  const canon = (v) => (Array.isArray(v)
    ? v.map(canon)
    : v && typeof v === "object"
      ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])]))
      : v);
  return JSON.stringify(canon(a)) === JSON.stringify(canon(b));
}

/**
 * Listen on `GET /v1/tasks/{id}/events` and resolve `seen()` true once the report
 * event arrives there. A deployment older than `task_id` on app events never
 * forwards it, which the caller reports as a warning.
 */
function watchTaskStream(taskId) {
  const ctl = new AbortController();
  let found = false;
  const done = (async () => {
    try {
      const res = await fetch(`${BASE}/v1/tasks/${encodeURIComponent(taskId)}/events`, {
        headers: { authorization: `Bearer ${KEY}`, accept: "text/event-stream" },
        signal: ctl.signal,
      });
      if (!res.ok || !res.body) return;
      const decoder = new TextDecoder();
      let buf = "";
      for await (const chunk of res.body) {
        buf += decoder.decode(chunk, { stream: true });
        let nl;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line.startsWith("data:")) continue;
          try {
            const d = JSON.parse(line.slice(5));
            if (d?.type === "appEvent" && d.app_task_id === taskId && d.event?.type === REPORT_TYPE) { found = true; return; }
          } catch { /* not JSON */ }
        }
      }
    } catch { /* aborted or the stream broke */ }
  })();
  return {
    async seen(waitMs) {
      await Promise.race([done, sleep(waitMs)]);
      ctl.abort();
      return found;
    },
  };
}

async function readReport(sessionId, taskId) {
  const r = await call("GET", `/v1/chat/sessions/${encodeURIComponent(sessionId)}/messages?mode=replay`);
  const rows = must("read session history", r)?.data ?? [];
  for (const row of rows) {
    const d = row?.data;
    if (d?.type === "appEvent" && d.app_task_id === taskId && d.event?.type === REPORT_TYPE) return d.event;
  }
  return null;
}

async function registerPlugin() {
  const plugin = must("register plugin", await call("POST", "/v1/plugins", {
    name: `app-run-probe-${nonce}`,
    version: "0.1.0",
    description: "Temporary plugin of one app-run probe",
    ttl_seconds: 86400,
    resource: { app: { manifest: MANIFEST } },
  }));
  const id = plugin?.data?.id;
  if (id === undefined || id === null) throw new Error("register plugin: no id in the answer");
  console.log(`plugin ${id} registered`);
  return id;
}

async function createSession() {
  const session = must("create session", await call("POST", "/v1/sessions", { name: `app-run-probe ${nonce}` }));
  const id = session?.data?.session_id;
  if (!id) throw new Error("create session: no session_id in the answer");
  console.log(`session ${id} created`);
  return id;
}

const RESOURCES = {
  image: IMAGE,
  gpus: GPUS,
  workspace: WORKSPACE,
  ...(CPU === undefined ? {} : { cpu: CPU }),
  ...(MEMORY_GI === undefined ? {} : { memory_gi: MEMORY_GI }),
  grant: { max_sandboxes: MAX_SANDBOXES, max_runtime_sec: MAX_RUNTIME_SEC },
};

async function startRun(pluginId, sessionId) {
  const created = must("start app run", await call(
    "POST", `/v1/sessions/${encodeURIComponent(sessionId)}/tasks`,
    { mode: "app", plugin_id: pluginId, input: INPUT, resources: RESOURCES },
    { "idempotency-key": `app-run-probe-${nonce}` },
  ));
  const taskId = created?.task_id;
  if (!taskId) throw new Error("start app run: no task_id in the answer");
  console.log(`app run ${taskId} started with ${JSON.stringify(RESOURCES)}`);
  return taskId;
}

/** Poll the task until it ends. No answer, a 429 or a 5xx is retried; any other answer than 200 fails the probe. */
async function waitForEnd(taskId) {
  const deadline = Date.now() + WAIT_SEC * 1000;
  let seen = "";
  let transient = 0;
  for (;;) {
    const r = await call("GET", `/v1/tasks/${encodeURIComponent(taskId)}`).catch((e) => ({ status: 0, text: String(e) }));
    if (r.status === 0 || r.status === 429 || r.status >= 500) {
      transient += 1;
      console.log(`  ${new Date().toISOString()} read task answered ${r.status || "nothing"} (${transient}/${MAX_TRANSIENT_READS})`);
      if (transient >= MAX_TRANSIENT_READS) must("read task", r);
    } else {
      transient = 0;
      const item = must("read task", r)?.item ?? null;
      const now = `${item?.status}/${item?.app?.sandbox?.state ?? "-"}`;
      if (now !== seen) {
        console.log(`  ${new Date().toISOString()} task ${now} workload=${item?.app?.sandbox?.workload_id || "-"}`);
        seen = now;
      }
      if (["completed", "failed", "cancelled"].includes(item?.status)) return item;
    }
    if (Date.now() > deadline) throw new Error(`the run did not end within ${WAIT_SEC}s (last: ${seen || "no answer"})`);
    await sleep(POLL_MS);
  }
}

function checkOutcome(item) {
  const outcome = item?.app?.outcome ?? null;
  console.log(`outcome ${JSON.stringify(outcome)}; restarts=${item?.app?.restarts}; failure_reason=${item?.failure_reason ?? null}`);
  check("task completed", item?.status === "completed", item?.status);
  check("outcome.cause is exited", outcome?.cause === "exited", outcome?.cause);
  check("outcome.final", outcome?.final === true);
  check("outcome.returncode is 0", outcome?.returncode === 0, outcome?.returncode);
}

/** The events are forwarded at least once before the run ends; the stored copy can trail the task's end by the event consumer's lag. */
async function waitForReport(sessionId, taskId) {
  let report = null;
  const deadline = Date.now() + 60_000;
  while (!(report = await readReport(sessionId, taskId)) && Date.now() < deadline) await sleep(2_000);
  check("report read back from the session history", report !== null);
  return report;
}

function checkReport(taskId, report) {
  const data = report.data ?? {};
  check("report names this run", data.run_id === taskId, data.run_id);
  let input = null;
  try { input = JSON.parse(Buffer.from(String(data.input_b64 ?? ""), "base64").toString("utf8")); } catch { /* checked below */ }
  check("the program read the input that was sent", sameJson(input, INPUT));
  check(`the program sees at least ${GPUS} GPU device(s)`, Number(data.gpu_devices) >= GPUS, data.gpu_devices);
  // The platform sets a container's limits equal to its requests, so the cgroup limits show what was granted.
  if (CPU !== undefined) {
    const [quota, period] = String(data.cpu_max ?? "").split(" ");
    const granted = Number(quota) / Number(period);
    check(`cpu.max grants ${CPU} CPU`, Number.isFinite(granted) && Math.abs(granted - CPU) <= 0.001, data.cpu_max);
  }
  if (MEMORY_GI !== undefined) {
    const want = MEMORY_GI * 2 ** 30;
    const got = Number(data.memory_max);
    check(`memory.max grants ${MEMORY_GI} GiB`, Number.isFinite(got) && Math.abs(got - want) < 4096, data.memory_max);
  }
  const limits = Buffer.from(String(data.grant_limits_b64 ?? ""), "base64").toString("utf8");
  console.log(`container: nproc=${data.nproc} cpu.max=${data.cpu_max} memory.max=${data.memory_max}; grant limits=${limits || "(none)"}`);
  checkGrant(limits, data.grant ?? {});
}

/** The grant step: the limits the program was given, and the two creates it made with the grant's key. */
function checkGrant(limitsText, grant) {
  let limits = null;
  try { limits = JSON.parse(limitsText); } catch { /* checked below */ }
  check(`grant_limits holds max_sandboxes ${MAX_SANDBOXES}`, limits?.max_sandboxes === MAX_SANDBOXES, limitsText || "(none)");
  check(`grant_limits holds at most ${MAX_RUNTIME_SEC}s of run time`,
    Number.isInteger(limits?.max_runtime_sec) && limits.max_runtime_sec > 0 && limits.max_runtime_sec <= MAX_RUNTIME_SEC, limits?.max_runtime_sec);
  check(`the program got a sandbox key for role ${SANDBOX_ROLE}`, grant.sandbox_key === true);
  check("the program got the grant's template name", Boolean(grant.template), grant.template || "(none)");
  check("the program has curl and E2B_API_URL", grant.curl === true && grant.e2b_api_url === true,
    `curl=${grant.curl} E2B_API_URL=${grant.e2b_api_url}`);
  const accepted = ["201", "202"].includes(grant.first_status) && Boolean(grant.child_sandbox_id);
  check("one sandbox created with the grant's key", accepted,
    accepted ? `HTTP ${grant.first_status} ${grant.child_sandbox_id}` : `HTTP ${grant.first_status} ${grant.first_reason || "(no sandbox id)"}`);
  if (!accepted) {
    console.log("[WARN] the sandbox's start and the cap were not judged: the first create was not accepted");
    return;
  }
  check(`the program's sandbox ran within ${CHILD_WAIT_SEC}s`, grant.child_state === "running",
    `${grant.child_state || "(not read)"} ${grant.child_end_reason || ""} after ${grant.child_waited_sec}s`.replace(/ +/g, " "));
  check(`a second sandbox refused past max_sandboxes ${MAX_SANDBOXES}`,
    grant.second_status === "429" && grant.second_reason === "grant_quota_exceeded",
    `HTTP ${grant.second_status} ${grant.second_reason || ""}`.trim());
}

/**
 * The revoke at the end of the run: the sandbox the program created with the grant's key
 * is ended as `reclaimed`, the end reason a grant's revoke records (a failed start or an
 * explicit delete records another). Read with the admin key, the only kind that reads a
 * grant's sandbox; the revoke ends the grant's sandboxes before the run ends, so a short
 * wait covers a slow read. The key is not sent on to another host by a redirect.
 */
async function checkRevoke(childId) {
  if (!ADMIN_KEY) {
    console.log("[WARN] the revoke at the end was not checked (set SANDBOX_ADMIN_KEY and SANDBOX_API_URL to read the program's sandbox)");
    return null;
  }
  if (!childId) {
    console.log("[WARN] the revoke at the end was not checked: the program created no sandbox");
    return null;
  }
  const deadline = Date.now() + 60_000;
  let last = null;
  for (;;) {
    last = await fetch(`${SANDBOX_API}/ext/v1/sandboxes/${encodeURIComponent(childId)}`, {
      headers: { "X-API-Key": ADMIN_KEY },
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    }).then(async (res) => {
      const body = await res.json().catch(() => null);
      return { status: res.status, state: body?.state ?? null, endReason: body?.endReason ?? null, reason: body?.reason ?? null };
    }, (e) => ({ status: 0, state: null, endReason: null, reason: e instanceof Error ? e.name : "error" }));
    if (last.state === "ended" || Date.now() > deadline) break;
    await sleep(POLL_MS);
  }
  check(`the program's sandbox ${childId} is ended by the revoke`, last.state === "ended" && last.endReason === "reclaimed",
    last.state === null ? `HTTP ${last.status} ${last.reason ?? ""}`.trim() : `${last.state} ${last.endReason ?? ""}`.trim());
  return last;
}

async function removeTemporaries(pluginId, sessionId) {
  if (sessionId) {
    const r = await call("DELETE", `/v1/sessions/${encodeURIComponent(sessionId)}`).catch((e) => ({ status: 0, text: String(e) }));
    if (r.status >= 300 || r.status === 0) console.error(`cleanup: deleting session ${sessionId} answered ${r.status}`);
  }
  if (pluginId !== null) {
    const r = await call("DELETE", `/v1/plugins/${encodeURIComponent(pluginId)}`).catch((e) => ({ status: 0, text: String(e) }));
    if (r.status >= 300 || r.status === 0) console.error(`cleanup: deleting plugin ${pluginId} answered ${r.status} (it expires in a day)`);
  }
}

async function main() {
  let pluginId = null;
  let sessionId = null;
  try {
    pluginId = await registerPlugin();
    sessionId = await createSession();
    const taskId = await startRun(pluginId, sessionId);
    const stream = watchTaskStream(taskId);
    const item = await waitForEnd(taskId);
    checkOutcome(item);
    const report = await waitForReport(sessionId, taskId);
    const streamed = await stream.seen(report ? 10_000 : 0);
    console.log(streamed
      ? "[PASS] report streamed on GET /v1/tasks/{id}/events"
      : "[WARN] report not seen on GET /v1/tasks/{id}/events (a deployment without task_id on app events does not forward it)");
    if (report) checkReport(taskId, report);
    const child = report ? await checkRevoke(report.data?.grant?.child_sandbox_id || "") : null;
    console.log(JSON.stringify({
      result: failures.length === 0 ? "pass" : "fail",
      failures,
      plugin_id: pluginId,
      session_id: sessionId,
      task_id: taskId,
      resources: RESOURCES,
      status: item?.status,
      app: item?.app ?? null,
      report: report?.data ?? null,
      report_on_task_stream: streamed,
      child_sandbox_after_run: child,
    }, null, 2));
  } finally {
    if (!KEEP) await removeTemporaries(pluginId, sessionId);
  }
  return failures.length === 0 ? 0 : 1;
}

main().then((code) => process.exit(code), (err) => {
  console.error(`[FAIL] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
