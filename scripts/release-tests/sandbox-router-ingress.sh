#!/usr/bin/env bash
# Copyright Advanced Micro Devices, Inc.
# SPDX-License-Identifier: MIT

# sandbox-router-ingress.sh
#
# Render tests for the sandbox chart's namespace admission and its optional
# static-prefix Ingress:
#   - defaults render no Ingress, no Namespace RBAC and no selector env;
#   - an enabled Ingress renders exactly one rule with exactly one Prefix path,
#     backed by the chart's own router Service and port;
#   - a namespace selector renders the env var and get/list/watch on namespaces;
#   - workspace SAR renders create on subjectaccessreviews, and defaults do not;
#   - the multi-cluster values render their env vars, and defaults do not;
#   - an upstream-only Router behind the upstream Ingress gets the managing URL
#     of that Ingress's host, and no other Router gets one;
#   - the upstream Ingress renders the hop path, and the invocations path only
#     with upstream-only or a selector; it refuses to render without its inputs;
#   - an enabled Ingress without a selector refuses to render.
#
# The renders are parsed as YAML, not grepped, so "exactly one" is a count of
# objects and paths rather than of matching lines.

set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
chart_dir="$repo_root/sandbox/deploy/helm"

for tool in helm python3; do
  command -v "$tool" >/dev/null 2>&1 || {
    echo "error: $tool is required for the sandbox router ingress tests" >&2
    exit 1
  }
done
python3 -c 'import yaml' 2>/dev/null || {
  echo "error: python3 PyYAML is required for the sandbox router ingress tests" >&2
  exit 1
}

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

render() {
  local out="$1"
  shift
  helm template sbx "$chart_dir" --namespace sandbox-test \
    --set security.allowInsecureNoAuth=true \
    "$@" >"$out"
}

# check <render> <case> -- runs the Python assertions for one case.
check() {
  python3 - "$1" "$2" <<'PY'
import sys
import yaml

path, case = sys.argv[1], sys.argv[2]
docs = [d for d in yaml.safe_load_all(open(path)) if d]

def kind(k):
    return [d for d in docs if d.get("kind") == k]

def fail(msg):
    print(f"  FAIL [{case}]: {msg}", file=sys.stderr)
    sys.exit(1)

def env_of_controlplane():
    deps = [d for d in kind("Deployment") if d["metadata"]["name"] == "agent-sandbox-controlplane"]
    if len(deps) != 1:
        fail(f"expected one controlplane Deployment, got {len(deps)}")
    return {e["name"]: e.get("value") for e in deps[0]["spec"]["template"]["spec"]["containers"][0].get("env", [])}

def namespace_rules():
    out = []
    for cr in kind("ClusterRole"):
        for r in cr.get("rules", []):
            if "namespaces" in r.get("resources", []):
                out.append(r)
    return out

def sar_rules():
    out = []
    for cr in kind("ClusterRole"):
        for r in cr.get("rules", []):
            if "subjectaccessreviews" in r.get("resources", []):
                out.append(r)
    return out

if case == "defaults":
    if kind("Ingress"):
        fail("default values rendered an Ingress")
    if namespace_rules():
        fail("default values granted access to namespaces")
    if "NAMESPACE_SELECTOR" in env_of_controlplane():
        fail("default values set NAMESPACE_SELECTOR")
    if sar_rules():
        fail("default values granted subjectaccessreviews")
    for name in ("SANDBOX_CLUSTER_ID", "SANDBOX_CLUSTER_ROUTES", "SANDBOX_UPSTREAM_PUBLIC_KEY", "SANDBOX_MANAGING_URL"):
        if name in env_of_controlplane():
            fail(f"default values set {name}")

elif case == "cluster":
    deps = [d for d in kind("Deployment") if d["metadata"]["name"] == "agent-sandbox-controlplane"]
    env = {e["name"]: e for e in deps[0]["spec"]["template"]["spec"]["containers"][0].get("env", [])}
    if env.get("SANDBOX_CLUSTER_ID", {}).get("value") != "test-cluster":
        fail(f"SANDBOX_CLUSTER_ID: {env.get('SANDBOX_CLUSTER_ID')}")
    if env.get("SANDBOX_CLUSTER_ROUTES", {}).get("value") != "cluster-a=https://sandbox.example.com/cluster-a,cluster-b=https://sandbox.example.com/cluster-b":
        fail(f"SANDBOX_CLUSTER_ROUTES: {env.get('SANDBOX_CLUSTER_ROUTES')}")
    ref = env.get("SANDBOX_UPSTREAM_PUBLIC_KEY", {}).get("valueFrom", {}).get("secretKeyRef", {})
    if ref != {"name": "envd-router-upstream", "key": "public.pem"}:
        fail(f"SANDBOX_UPSTREAM_PUBLIC_KEY is not public.pem of the named Secret: {env.get('SANDBOX_UPSTREAM_PUBLIC_KEY')}")

elif case in ("upstream", "upstream-invocations"):
    ings = [d for d in kind("Ingress") if d["metadata"]["name"] == "agent-sandbox-upstream"]
    if len(ings) != 1:
        fail(f"expected the upstream Ingress, got {[d['metadata']['name'] for d in kind('Ingress')]}")
    ing = ings[0]
    if ing["spec"].get("ingressClassName") != "example-class":
        fail("ingressClassName not taken from values")
    # Hops stream file bodies and long execs whichever class serves the Ingress.
    notes = ing["metadata"].get("annotations") or {}
    for prefix in ("higress.io/", "nginx.ingress.kubernetes.io/"):
        for key, value in (("proxy-body-size", "0"), ("proxy-buffering", "off")):
            if notes.get(prefix + key) != value:
                fail(f"upstream Ingress annotation {prefix + key}={notes.get(prefix + key)!r}, want {value!r}")
    # nginx treats an unset timeout as 60 s, so the chart sets one day plus 60 s for it; Higress sets none.
    for key in ("proxy-read-timeout", "proxy-send-timeout"):
        if notes.get("nginx.ingress.kubernetes.io/" + key) != "86460":
            fail(f"upstream Ingress annotation nginx {key}={notes.get('nginx.ingress.kubernetes.io/' + key)!r}, want '86460'")
        if "higress.io/" + key in notes:
            fail(f"upstream Ingress sets the Higress {key}")
    rules = ing["spec"]["rules"]
    if len(rules) != 1 or rules[0].get("host") != "sandbox.example.com":
        fail(f"expected one rule for the managing host: {rules}")
    paths = rules[0]["http"]["paths"]
    want = ["/internal/v1/dataplane/"] + (["/v1/namespaces/"] if case == "upstream-invocations" else [])
    if [p["path"] for p in paths] != want or any(p["pathType"] != "Prefix" for p in paths):
        fail(f"upstream paths {[(p['path'], p['pathType']) for p in paths]}, want Prefix {want}")
    svcs = [s for s in kind("Service")
            if s["metadata"].get("labels", {}).get("app.kubernetes.io/component") == "router"]
    for p in paths:
        backend = p["backend"]["service"]
        if backend["name"] != svcs[0]["metadata"]["name"] or backend["port"]["number"] != svcs[0]["spec"]["ports"][0]["port"]:
            fail(f"backend {backend} is not the chart's router Service")

elif case.startswith("managing-url="):
    want = case.split("=", 1)[1] or None
    got = env_of_controlplane().get("SANDBOX_MANAGING_URL")
    if got != want:
        fail(f"SANDBOX_MANAGING_URL={got!r}, want {want!r}")

elif case.startswith("identity-urls="):
    want = [v or None for v in case.split("=", 1)[1].split(",")]
    env = env_of_controlplane()
    got = [env.get("IDENTITY_INTROSPECT_URL"), env.get("IDENTITY_TOKEN_URL")]
    if got != want:
        fail(f"identity endpoints {got!r}, want {want!r}")

elif case == "sar":
    rules = sar_rules()
    if len(rules) != 1 or rules[0]["apiGroups"] != ["authorization.k8s.io"] or rules[0]["verbs"] != ["create"]:
        fail(f"workspace SAR RBAC is not exactly create on authorization.k8s.io subjectaccessreviews: {rules}")
    if env_of_controlplane().get("ENABLE_WORKSPACE_SAR") != "true":
        fail("ENABLE_WORKSPACE_SAR is not true")

elif case == "selector":
    if kind("Ingress"):
        fail("a selector alone rendered an Ingress")
    rules = namespace_rules()
    if len(rules) != 1 or sorted(rules[0]["verbs"]) != ["get", "list", "watch"] or rules[0]["apiGroups"] != [""]:
        fail(f"namespace RBAC is not exactly get/list/watch on core namespaces: {rules}")
    if env_of_controlplane().get("NAMESPACE_SELECTOR") != "example.com/sandbox=enabled":
        fail("NAMESPACE_SELECTOR did not carry the selector")
    # Only readiness may wait for the namespace cache: a startup probe on
    # /health/ready restarts the control plane when the cache cannot sync.
    c0 = [d for d in kind("Deployment") if d["metadata"]["name"] == "agent-sandbox-controlplane"][0]["spec"]["template"]["spec"]["containers"][0]
    probes = {p: c0.get(p, {}).get("httpGet", {}).get("path") for p in ("startupProbe", "readinessProbe", "livenessProbe")}
    if probes != {"startupProbe": "/health/live", "readinessProbe": "/health/ready", "livenessProbe": "/health/live"}:
        fail(f"probe paths: {probes}")

elif case == "ingress":
    ings = kind("Ingress")
    if len(ings) != 1:
        fail(f"expected exactly one Ingress, got {len(ings)}")
    ing = ings[0]
    if ing["metadata"]["name"] != "claw-router-entry":
        fail(f"Ingress name not taken from values: {ing['metadata']['name']}")
    if ing["metadata"].get("namespace") != "sandbox-test":
        fail("Ingress is not in the release namespace")
    if ing["spec"].get("ingressClassName") != "example-class":
        fail("ingressClassName not taken from values")
    if ing["metadata"].get("annotations") != {"example.com/source-allow": "192.0.2.0/24"}:
        fail(f"annotations not passed through verbatim: {ing['metadata'].get('annotations')}")
    rules = ing["spec"]["rules"]
    if len(rules) != 1:
        fail(f"expected one rule, got {len(rules)}")
    if rules[0].get("host") != "sandbox.example.com":
        fail("host not taken from values")
    paths = rules[0]["http"]["paths"]
    if len(paths) != 1:
        fail(f"expected exactly one path, got {len(paths)}")
    p = paths[0]
    if p["path"] != "/v1/namespaces/" or p["pathType"] != "Prefix":
        fail(f"path is not the Prefix /v1/namespaces/: {p}")
    svcs = [s for s in kind("Service")
            if s["metadata"].get("labels", {}).get("app.kubernetes.io/component") == "router"]
    if len(svcs) != 1:
        fail(f"expected one router Service, got {len(svcs)}")
    backend = p["backend"]["service"]
    if backend["name"] != svcs[0]["metadata"]["name"]:
        fail(f"backend {backend['name']} is not the chart's router Service {svcs[0]['metadata']['name']}")
    if backend["port"]["number"] != svcs[0]["spec"]["ports"][0]["port"]:
        fail("backend port is not the router Service port")
    if len(namespace_rules()) != 1:
        fail("an enabled Ingress must come with namespace RBAC")

elif case == "public":
    ings = [d for d in kind("Ingress") if d["metadata"]["name"] == "agent-sandbox-public"]
    if len(ings) != 1:
        fail(f"expected the public Ingress, got {[d['metadata']['name'] for d in kind('Ingress')]}")
    paths = [p["path"] for p in ings[0]["spec"]["rules"][0]["http"]["paths"]]
    want = ["/sandboxes", "/v2/sandboxes", "/ext/v1/sandboxes", "/files", "/ext/v1/files", "/process.Process", "/filesystem.Filesystem", "/ext/v1/templates", "/v1/templates", "/ext/v1/keys"]
    if paths != want:
        fail(f"public paths {paths}")
    if ings[0]["spec"]["rules"][0]["host"] != "sandbox.example.com":
        fail("public host was not taken from values")

else:
    fail("unknown case")
print(f"  ok: {case}")
PY
}

render "$tmp/defaults.yaml"
check "$tmp/defaults.yaml" defaults

render "$tmp/selector.yaml" --set-string router.config.namespaceSelector=example.com/sandbox=enabled
check "$tmp/selector.yaml" selector

render "$tmp/sar.yaml" --set controlplane.config.rbac.workspaceSAR=true
check "$tmp/sar.yaml" sar

cluster=(--set-string router.config.clusterId=test-cluster
  --set-string 'router.config.clusterRoutes=cluster-a=https://sandbox.example.com/cluster-a\,cluster-b=https://sandbox.example.com/cluster-b'
  --set-string router.config.upstreamPublicKeySecret=envd-router-upstream)
render "$tmp/cluster.yaml" "${cluster[@]}"
check "$tmp/cluster.yaml" cluster

upstream=(--set-string router.config.clusterId=test-cluster
  --set-string router.config.upstreamPublicKeySecret=envd-router-upstream
  --set router.upstreamIngress.enabled=true
  --set-string router.upstreamIngress.className=example-class
  --set-string router.upstreamIngress.host=sandbox.example.com)
render "$tmp/upstream.yaml" "${upstream[@]}"
check "$tmp/upstream.yaml" upstream
check "$tmp/upstream.yaml" managing-url=

render "$tmp/upstream-invocations.yaml" "${upstream[@]}" \
  --set router.upstreamIngress.invocations=true --set router.config.upstreamOnly=true
check "$tmp/upstream-invocations.yaml" upstream-invocations
check "$tmp/upstream-invocations.yaml" managing-url=https://sandbox.example.com

render "$tmp/upstream-selector.yaml" "${upstream[@]}" \
  --set router.upstreamIngress.invocations=true --set router.config.enableAuth=true \
  --set-string controlplane.config.identity.introspectUrl=https://identity.example/oauth/introspect \
  --set-string router.config.namespaceSelector=example.com/sandbox=enabled
check "$tmp/upstream-selector.yaml" upstream-invocations
check "$tmp/upstream-selector.yaml" managing-url=

# Every spelling the Router reads as true turns the managing URL on.
for spelling in True 1; do
  render "$tmp/upstream-only-$spelling.yaml" "${upstream[@]}" --set-string "router.config.upstreamOnly=$spelling"
  check "$tmp/upstream-only-$spelling.yaml" managing-url=https://sandbox.example.com
done
render "$tmp/upstream-only-false.yaml" "${upstream[@]}" --set-string router.config.upstreamOnly=false
check "$tmp/upstream-only-false.yaml" managing-url=

# With auth on, identity endpoints that are both empty are those of the managing host.
check "$tmp/upstream-invocations.yaml" identity-urls=,
render "$tmp/upstream-identity.yaml" "${upstream[@]}" --set router.config.upstreamOnly=true \
  --set router.config.enableAuth=true
check "$tmp/upstream-identity.yaml" identity-urls=https://sandbox.example.com/oauth/introspect,https://sandbox.example.com/oauth/token
render "$tmp/upstream-identity-set.yaml" "${upstream[@]}" --set router.config.upstreamOnly=true \
  --set router.config.enableAuth=true \
  --set-string controlplane.config.identity.introspectUrl=https://identity.example/oauth/introspect \
  --set-string controlplane.config.identity.tokenUrl=https://identity.example/oauth/token
check "$tmp/upstream-identity-set.yaml" identity-urls=https://identity.example/oauth/introspect,https://identity.example/oauth/token
render "$tmp/upstream-identity-introspect.yaml" "${upstream[@]}" --set router.config.upstreamOnly=true \
  --set router.config.enableAuth=true \
  --set-string controlplane.config.identity.introspectUrl=https://identity.example/oauth/introspect
check "$tmp/upstream-identity-introspect.yaml" identity-urls=https://identity.example/oauth/introspect,

render "$tmp/ingress.yaml" \
  --set-string router.config.namespaceSelector=example.com/sandbox=enabled \
  --set router.ingress.enabled=true \
  --set router.ingress.name=claw-router-entry \
  --set router.ingress.className=example-class \
  --set router.ingress.host=sandbox.example.com \
  --set-string 'router.ingress.annotations.example\.com/source-allow=192.0.2.0/24'
check "$tmp/ingress.yaml" ingress

# refused <name> <expected error text> <helm args...> -- the render must fail,
# and for the stated reason.
refused() {
  local name="$1" want="$2"
  shift 2
  if render "$tmp/refused.yaml" "$@" 2>"$tmp/refused.err"; then
    echo "  FAIL [$name]: rendered, want refused" >&2
    exit 1
  fi
  grep -qF "$want" "$tmp/refused.err" || {
    echo "  FAIL [$name]: refused for the wrong reason:" >&2
    cat "$tmp/refused.err" >&2
    exit 1
  }
  echo "  ok: $name refused"
}

auth=(--set router.config.enableAuth=true
  --set-string controlplane.config.identity.introspectUrl=https://identity.example/oauth/introspect
  --set-string router.config.namespaceSelector=example.com/sandbox=enabled)

render "$tmp/public.yaml" "${auth[@]}" \
  --set router.publicIngress.enabled=true \
  --set-string 'router.publicIngress.hosts[0]=sandbox.example.com'
check "$tmp/public.yaml" public

for path in / /v1 /v2 /api /internal /internal/v1/grants /metrics /v1/namespaces /v1/code-interpreter /v1/sandbox /v1/templatesx /ext/v1 /ext/v1/templatesx /ext/v1/filesx /api/files; do
  refused "public-path=$path" "must name a specific route" "${auth[@]}" \
    --set router.publicIngress.enabled=true \
    --set-string 'router.publicIngress.hosts[0]=sandbox.example.com' \
    --set-string "router.publicIngress.paths[0]=$path"
done

# Without caller auth the Workload Manager treats /v1 callers as system-admin.
refused public-v1-no-auth "requires router.config.enableAuth" \
  --set security.allowInsecureNoAuth=true \
  --set router.publicIngress.enabled=true \
  --set-string 'router.publicIngress.hosts[0]=sandbox.example.com'

refused public-ext-templates-no-auth "requires router.config.enableAuth" \
  --set security.allowInsecureNoAuth=true \
  --set router.publicIngress.enabled=true \
  --set-string 'router.publicIngress.hosts[0]=sandbox.example.com' \
  --set-string 'router.publicIngress.paths[0]=/ext/v1/templates'

# A public /v1 path without a selector would reach every namespace.
refused public-v1-no-selector "requires router.config.namespaceSelector" \
  --set router.config.enableAuth=true \
  --set-string controlplane.config.identity.introspectUrl=https://identity.example/oauth/introspect \
  --set router.publicIngress.enabled=true \
  --set-string 'router.publicIngress.hosts[0]=sandbox.example.com'

# The E2B paths alone need neither.
render "$tmp/public-e2b.yaml" --set security.allowInsecureNoAuth=true \
  --set router.publicIngress.enabled=true \
  --set-string 'router.publicIngress.hosts[0]=sandbox.example.com' \
  --set 'router.publicIngress.paths={/sandboxes,/files}'

# An Ingress without a selector would expose every namespace.
refused no-selector "router.ingress.enabled requires router.config.namespaceSelector" \
  --set router.ingress.enabled=true

# A blank selector is a mistake, not "serve every namespace".
refused blank-selector "router.config.namespaceSelector is only whitespace" \
  --set-string 'router.config.namespaceSelector=  '

# A prefix wider than the namespaced routes would expose unadmitted ones.
for path in / /v1/ /v1/namespaces; do
  refused "ingress-path=$path" "router.ingress.path must start with /v1/namespaces/" \
    --set-string router.config.namespaceSelector=example.com/sandbox=enabled \
    --set router.ingress.enabled=true --set-string "router.ingress.path=$path"
done

# The upstream Ingress serves hops for this cluster, so it needs the cluster id,
# the managing Router's key and the managing host.
refused upstream-no-host "router.upstreamIngress.enabled requires router.upstreamIngress.host" \
  --set-string router.config.clusterId=test-cluster \
  --set-string router.config.upstreamPublicKeySecret=envd-router-upstream \
  --set router.upstreamIngress.enabled=true
refused upstream-no-cluster-id "router.upstreamIngress.enabled requires router.config.clusterId" \
  --set-string router.config.upstreamPublicKeySecret=envd-router-upstream \
  --set router.upstreamIngress.enabled=true --set-string router.upstreamIngress.host=sandbox.example.com
refused upstream-no-key "router.upstreamIngress.enabled requires router.config.upstreamPublicKeySecret" \
  --set-string router.config.clusterId=test-cluster \
  --set router.upstreamIngress.enabled=true --set-string router.upstreamIngress.host=sandbox.example.com

# Invocations on the upstream Ingress would otherwise expose every namespace.
refused upstream-invocations-open "router.upstreamIngress.invocations requires router.config.upstreamOnly or router.config.namespaceSelector" \
  --set-string router.config.clusterId=test-cluster \
  --set-string router.config.upstreamPublicKeySecret=envd-router-upstream \
  --set router.upstreamIngress.enabled=true --set-string router.upstreamIngress.host=sandbox.example.com \
  --set router.upstreamIngress.invocations=true

# With upstream-only off, invocations reach the namespaced /v1 API, which needs caller auth.
refused upstream-invocations-no-auth "router.upstreamIngress.invocations requires router.config.enableAuth" \
  --set-string router.config.clusterId=test-cluster \
  --set-string router.config.upstreamPublicKeySecret=envd-router-upstream \
  --set-string router.config.namespaceSelector=example.com/sandbox=enabled \
  --set router.config.enableAuth=false --set security.allowInsecureNoAuth=true \
  --set router.upstreamIngress.enabled=true --set-string router.upstreamIngress.host=sandbox.example.com \
  --set router.upstreamIngress.invocations=true
