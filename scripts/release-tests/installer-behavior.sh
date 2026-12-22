#!/usr/bin/env bash
# Copyright Advanced Micro Devices, Inc.
# SPDX-License-Identifier: MIT

set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/bin"

cat >"$tmp/bin/kubectl" <<'EOF'
#!/usr/bin/env bash
[[ -n "${MOCK_KUBECTL_LOG:-}" ]] && printf '%s\n' "$*" >>"$MOCK_KUBECTL_LOG"
case "$*" in
  *"--kubeconfig="*"get secret envd-router-identity"*"public"*)
    printf '%s' "${MOCK_UPSTREAM_PUBLIC_B64:-}"
    exit 0
    ;;
  *"config current-context"*) echo release-test ;;
  *"get deploy agent-sandbox-controlplane"*)
    ready="${MOCK_READY:-false}"
    applied=false
    [[ -f "${MOCK_HELM_APPLIED:-/nonexistent}" ]] && applied=true
    if [[ "$ready" != "true" && "$applied" != "true" ]]; then
      exit 1
    fi
    case "$*" in
      *managed-by*instance*)
        # Idempotency skip path wants readyReplicas == desired.
        [[ "$ready" == "true" ]] && printf 'Helm|agent-sandbox|1|1' || printf 'Helm|agent-sandbox|1|0'
        ;;
      *managed-by*) printf 'Helm' ;;
      *instance*) printf 'agent-sandbox' ;;
      *) ;; # bare existence check
    esac
    ;;
  *"get ingress agent-sandbox-public"*)
    [[ -n "${MOCK_INGRESS_HOST:-}" ]] || exit 1
    case "$*" in
      *managed-by*release-name*) printf 'Helm|agent-sandbox|%s' "${NAMESPACE}" ;;
      *release-namespace*) printf '%s' "${NAMESPACE}" ;;
      *release-name*) printf 'agent-sandbox' ;;
      *managed-by*) printf 'Helm' ;;
      *ingressClassName*) printf 'higress' ;;
      *rules*) printf '%s' "${MOCK_INGRESS_HOST}" ;;
      *) exit 1 ;;
    esac
    ;;
  *"get secret envd-router-identity"*) exit 1 ;;
  *"get secret agent-sandbox-identity-client"*)
    case "${MOCK_IDENTITY_SECRET:-}" in
      "") echo 'Error from server (NotFound): secrets "agent-sandbox-identity-client" not found' >&2; exit 1 ;;
      forbidden) echo 'Error from server (Forbidden): secrets "agent-sandbox-identity-client" is forbidden' >&2; exit 1 ;;
      empty) [[ "$*" == *client_id* ]] || printf 'secret/agent-sandbox-identity-client' ;;
      *)
        [[ "$*" == *client_id* ]] && printf 'c3ZjLWV4aXN0aW5n' || printf 'secret/agent-sandbox-identity-client'
        ;;
    esac
    ;;
  *"create -f -"*) command cat >"${MOCK_CREATED_SECRET:-/dev/null}" ;;
  *"get ns "*) exit 1 ;;
  *"get configmap"*)
    case "$*" in
      *"-n ${MOCK_CA_NS:-} "*) printf '%s' "${MOCK_CA_DATA:-}" ;;
      *) exit 1 ;;
    esac
    ;;
  *"create secret generic envd-router-identity"*)
    printf 'apiVersion: v1\nkind: Secret\nmetadata:\n  name: envd-router-identity\n'
    ;;
  *"label --local -f -"*)
    input="$(cat)"
    printf '%s\n' "$input"
    ;;
  *"apply -f -"*) cat >/dev/null ;;
  *"run smoke-"*) echo ok ;;
esac
exit 0
EOF
chmod +x "$tmp/bin/kubectl"

cat >"$tmp/bin/openssl" <<'EOF'
#!/usr/bin/env bash
if [[ "${1:-}" == "version" ]]; then echo "OpenSSL mock"; exit 0; fi
if [[ "${1:-}" == "genrsa" ]]; then
  out=""
  for ((i=1; i<=$#; i++)); do
    [[ "${!i}" == "-out" ]] && { j=$((i+1)); out="${!j}"; }
  done
  printf '%s\n' '-----BEGIN RSA PRIVATE KEY-----' 'mock' '-----END RSA PRIVATE KEY-----' >"$out"
  exit 0
fi
if [[ "${1:-}" == "rsa" ]]; then
  out=""
  for ((i=1; i<=$#; i++)); do
    [[ "${!i}" == "-out" ]] && { j=$((i+1)); out="${!j}"; }
  done
  printf '%s\n' '-----BEGIN PUBLIC KEY-----' 'mock' '-----END PUBLIC KEY-----' >"$out"
  exit 0
fi
exit 1
EOF
chmod +x "$tmp/bin/openssl"

cat >"$tmp/bin/helm" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >"$HELM_CAPTURE"
touch "$MOCK_HELM_APPLIED"
for ((i=1; i<=$#; i++)); do
  if [[ "${!i}" == "--values" ]]; then
    j=$((i+1))
    cp "${!j}" "$HELM_VALUES_CAPTURE"
  fi
done
exit 0
EOF
chmod +x "$tmp/bin/helm"

cat >"$tmp/bin/curl" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
chmod +x "$tmp/bin/curl"

capture="$tmp/helm.args"
values_capture="$tmp/helm-values.json"
output="$tmp/install.log"

env PATH="$tmp/bin:$PATH" \
  MOCK_READY=true \
  AUTO_INSTALL_HELM=false \
  NAMESPACE=release-test \
  bash "$repo_root/sandbox/deploy/scripts/install.sh" >"$output"
grep -q 'fully ready.*skipping' "$output"
[[ ! -e "$capture" ]] || {
  echo "ready installer path unexpectedly invoked Helm" >&2
  exit 1
}

if ! env PATH="$tmp/bin:$PATH" \
  HELM_CAPTURE="$capture" \
  HELM_VALUES_CAPTURE="$values_capture" \
  MOCK_HELM_APPLIED="$tmp/helm.applied" \
  RBAC_SUBJECT_PREFIX="primus:" \
  IDENTITY_INTROSPECT_URL="https://identity.example/oauth/introspect" \
  FORCE_SANDBOX=true \
  AUTO_INSTALL_HELM=false \
  NAMESPACE=release-test \
  bash "$repo_root/sandbox/deploy/scripts/install.sh" >"$output" 2>&1; then
  command cat "$output" >&2
  exit 1
fi

grep -q -- '--set-string controlplane.config.rbac.subjectPrefix=primus:' "$capture"
grep -q -- 'safeApiUrl' "$capture" && {
  echo "installer still passes safeApiUrl Helm sets" >&2
  exit 1
}
grep -q -- '--set router.config.enableAuth=true' "$capture"
grep -q -- '--set controlplane.config.identity.introspectUrl=https://identity.example/oauth/introspect' "$capture"
grep -q -- 'workspaceSAR\|attestWorkloads' "$capture" && {
  echo "installer turned on a switch that was not set" >&2
  exit 1
}

if ! env PATH="$tmp/bin:$PATH" \
  HELM_CAPTURE="$capture" \
  HELM_VALUES_CAPTURE="$values_capture" \
  MOCK_HELM_APPLIED="$tmp/helm.applied" \
  IDENTITY_INTROSPECT_URL="https://identity.example/oauth/introspect" \
  ENABLE_WORKSPACE_SAR=true \
  ENABLE_WORKLOAD_ASSERTION=true \
  FORCE_SANDBOX=true \
  AUTO_INSTALL_HELM=false \
  NAMESPACE=release-test \
  bash "$repo_root/sandbox/deploy/scripts/install.sh" >"$output" 2>&1; then
  command cat "$output" >&2
  exit 1
fi
grep -q -- '--set controlplane.config.rbac.workspaceSAR=true' "$capture"
grep -q -- '--set controlplane.config.identity.attestWorkloads=true' "$capture"
grep -q -- '--set redis\.' "$capture" && {
  echo "installer still passes redis.* Helm sets" >&2
  exit 1
}
python3 - "$values_capture" <<'PY'
import json
import sys

with open(sys.argv[1], encoding="utf-8") as f:
    values = json.load(f)
assert "redis" not in values
assert values["egress"]["enabled"] is True
PY
if grep -q '════════.*storageClassName\|════════.*redis' "$capture"; then
  echo "section formatting leaked into a Helm value" >&2
  exit 1
fi

# Extra CA ConfigMap: forwarded to the chart when present, and a missing or
# certificate-less one stops the install before Helm runs.
ca_env=(
  PATH="$tmp/bin:$PATH"
  HELM_CAPTURE="$capture"
  HELM_VALUES_CAPTURE="$values_capture"
  MOCK_HELM_APPLIED="$tmp/helm.applied"
  IDENTITY_INTROSPECT_URL="https://auth.example/oauth/introspect"
  FORCE_SANDBOX=true
  AUTO_INSTALL_HELM=false
  NAMESPACE=release-test
  SANDBOX_EXTRA_CA_CONFIGMAP=org-ca
  SANDBOX_EXTRA_CA_NAMESPACES=sandboxes
  MOCK_CA_NS=sandboxes
)
rm -f "$capture"
if ! env "${ca_env[@]}" MOCK_CA_DATA='{"ca.crt":"-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----"}' \
  bash "$repo_root/sandbox/deploy/scripts/install.sh" >"$output" 2>&1; then
  command cat "$output" >&2
  exit 1
fi
grep -q -- '--set-string controlplane.config.sandboxExtraCAConfigMap=org-ca' "$capture"

rm -f "$capture"
if env "${ca_env[@]}" MOCK_CA_NS=elsewhere \
  bash "$repo_root/sandbox/deploy/scripts/install.sh" >"$output" 2>&1; then
  echo "installer accepted a missing extra CA ConfigMap" >&2
  exit 1
fi
grep -q 'SANDBOX_EXTRA_CA_CONFIGMAP=org-ca not found in namespace sandboxes' "$output"
[[ ! -e "$capture" ]] || { echo "missing CA ConfigMap still reached Helm" >&2; exit 1; }

if env "${ca_env[@]}" MOCK_CA_DATA='{"ca.crt":"hello"}' \
  bash "$repo_root/sandbox/deploy/scripts/install.sh" >"$output" 2>&1; then
  echo "installer accepted an extra CA ConfigMap without a certificate" >&2
  exit 1
fi
grep -q 'ConfigMap sandboxes/org-ca holds no PEM certificate' "$output"
[[ ! -e "$capture" ]] || { echo "certificate-less CA ConfigMap still reached Helm" >&2; exit 1; }

rm -f "$capture"
if ! env PATH="$tmp/bin:$PATH" \
  HELM_CAPTURE="$capture" \
  HELM_VALUES_CAPTURE="$values_capture" \
  MOCK_HELM_APPLIED="$tmp/helm.applied" \
  MOCK_INGRESS_HOST=sandbox.example.com \
  IDENTITY_INTROSPECT_URL="https://identity.example/oauth/introspect" \
  FORCE_SANDBOX=true \
  AUTO_INSTALL_HELM=false \
  NAMESPACE=release-test \
  bash "$repo_root/sandbox/deploy/scripts/install.sh" >"$output" 2>&1; then
  command cat "$output" >&2
  exit 1
fi
grep -q 'keeping Helm-managed public Ingress https://sandbox.example.com' "$output"
grep -qF -- '--set router.publicIngress.enabled=true' "$capture"
grep -qF -- '--set-string router.publicIngress.hosts[0]=sandbox.example.com' "$capture"
grep -q 'public Ingress is rendered by Helm at https://sandbox.example.com' "$output"
grep -qF -- '--set router.publicIngress.paths={/sandboxes,/v2/sandboxes,/ext/v1/sandboxes,/ext/v1/keys,/files,/ext/v1/files,/process.Process,/filesystem.Filesystem}' "$capture"

# With caller auth and a namespace selector the host also serves /ext/v1/templates and, through router.ingress, /v1/namespaces/.
rm -f "$capture"
if ! env PATH="$tmp/bin:$PATH" \
  HELM_CAPTURE="$capture" \
  HELM_VALUES_CAPTURE="$values_capture" \
  MOCK_HELM_APPLIED="$tmp/helm.applied" \
  MOCK_INGRESS_HOST=sandbox.example.com \
  INGRESS_HOST=sandbox.example.com \
  IDENTITY_INTROSPECT_URL="https://identity.example/oauth/introspect" \
  NAMESPACE_SELECTOR="kubernetes.io/metadata.name in (release-test,sandboxes)" \
  E2B_LABEL_KEY_PREFIXES="primus-claw/,team" \
  E2B_OWNER_POLICY_CONFIGMAP=e2b-owner-policy \
  CONTROLPLANE_REPLICAS=2 \
  CONTROLPLANE_CA_CONFIGMAP=auth-ca-bundle \
  SANDBOX_GRANT_SECRET=sandbox-grant \
  GRANT_ALLOWED_SERVICEACCOUNTS="system:serviceaccount:claw:default" \
  FORCE_SANDBOX=true \
  AUTO_INSTALL_HELM=false \
  NAMESPACE=release-test \
  bash "$repo_root/sandbox/deploy/scripts/install.sh" >"$output" 2>&1; then
  command cat "$output" >&2
  exit 1
fi
grep -qF -- '--set-string router.config.namespaceSelector=kubernetes.io/metadata.name in (release-test\,sandboxes)' "$capture"
grep -qF -- '--set-string controlplane.config.e2bLabelKeyPrefixes=primus-claw/\,team' "$capture"
grep -qF -- '--set router.publicIngress.paths={/sandboxes,/v2/sandboxes,/ext/v1/sandboxes,/ext/v1/keys,/files,/ext/v1/files,/process.Process,/filesystem.Filesystem,/ext/v1/templates,/v1/templates}' "$capture"
grep -qF -- '--set router.ingress.enabled=true' "$capture"
grep -qF -- '--set-string router.ingress.host=sandbox.example.com' "$capture"
grep -qF -- '--set-string router.ingress.annotations.higress\.io/route-priority=100' "$capture"
grep -qF -- '--set-string controlplane.config.identity.ownerPolicyConfigMap=e2b-owner-policy' "$capture"
grep -qF -- '--set controlplane.replicas=2' "$capture"
grep -qF -- '--set-string controlplane.caBundleConfigMap=auth-ca-bundle' "$capture"
python3 - "$values_capture" <<'PY'
import json
import sys

env = json.load(open(sys.argv[1]))["controlplane"]["extraEnv"]
assert env == [
    {"name": "GRANT_DATA_KEY", "valueFrom": {"secretKeyRef": {"name": "sandbox-grant", "key": "data-key"}}},
    {"name": "GRANT_JWKS", "valueFrom": {"secretKeyRef": {"name": "sandbox-grant", "key": "jwks"}}},
    {"name": "GRANT_ALLOWED_SERVICEACCOUNTS", "value": "system:serviceaccount:claw:default"},
], env
PY

# Without caller auth the public Ingress also serves the E2B routes only.
rm -f "$capture"
if ! env PATH="$tmp/bin:$PATH" \
  HELM_CAPTURE="$capture" \
  HELM_VALUES_CAPTURE="$values_capture" \
  MOCK_HELM_APPLIED="$tmp/helm.applied" \
  MOCK_INGRESS_HOST=sandbox.example.com \
  INGRESS_HOST=sandbox.example.com \
  ALLOW_INSECURE_NO_AUTH=true \
  FORCE_SANDBOX=true \
  AUTO_INSTALL_HELM=false \
  NAMESPACE=release-test \
  bash "$repo_root/sandbox/deploy/scripts/install.sh" >"$output" 2>&1; then
  command cat "$output" >&2
  exit 1
fi
grep -qF -- '--set router.publicIngress.paths={/sandboxes,/v2/sandboxes,/ext/v1/sandboxes,/ext/v1/keys,/files,/ext/v1/files,/process.Process,/filesystem.Filesystem}' "$capture"

# The fast path does not run Helm, so a host the release does not serve fails.
if env PATH="$tmp/bin:$PATH" \
  MOCK_READY=true \
  MOCK_INGRESS_HOST=sandbox.example.com \
  INGRESS_HOST=other.example.com \
  AUTO_INSTALL_HELM=false \
  NAMESPACE=release-test \
  bash "$repo_root/sandbox/deploy/scripts/install.sh" >"$output" 2>&1; then
  echo "fast path reported a host the release does not serve" >&2
  exit 1
fi
grep -q 'Rerun with FORCE_SANDBOX=1' "$output"
grep -q 'public Ingress is rendered by Helm' "$output" && {
  echo "fast path printed success for an unrendered host" >&2
  exit 1
}

if ! env PATH="$tmp/bin:$PATH" \
  MOCK_READY=true \
  MOCK_INGRESS_HOST=sandbox.example.com \
  INGRESS_HOST=sandbox.example.com \
  AUTO_INSTALL_HELM=false \
  NAMESPACE=release-test \
  bash "$repo_root/sandbox/deploy/scripts/install.sh" >"$output" 2>&1; then
  command cat "$output" >&2
  exit 1
fi
grep -q 'public Ingress is rendered by Helm at https://sandbox.example.com' "$output"

# Remote cluster: the managing Router's public key is copied, its private key
# is not, and the multi-cluster settings reach the chart, also on a control
# plane that is already Ready.
rm -f "$capture" "$tmp/kubectl.log"
touch "$tmp/managing.kubeconfig"
if ! env PATH="$tmp/bin:$PATH" \
  HELM_CAPTURE="$capture" \
  HELM_VALUES_CAPTURE="$values_capture" \
  MOCK_HELM_APPLIED="$tmp/helm.applied" \
  MOCK_KUBECTL_LOG="$tmp/kubectl.log" \
  MOCK_UPSTREAM_PUBLIC_B64="$(printf '%s\n' '-----BEGIN PUBLIC KEY-----' 'mock' '-----END PUBLIC KEY-----' | base64 -w0)" \
  IDENTITY_INTROSPECT_URL="https://identity.example/oauth/introspect" \
  IDENTITY_CLIENT_SECRET_NAME=agent-sandbox-identity-client-managing \
  SANDBOX_CLUSTER_ID=test-cluster \
  SANDBOX_UPSTREAM_KEY_SRC_KUBECONFIG="$tmp/managing.kubeconfig" \
  SANDBOX_UPSTREAM_ONLY=true \
  UPSTREAM_INGRESS_HOST=sandbox.example.com \
  UPSTREAM_INGRESS_INVOCATIONS=true \
  MOCK_READY=true \
  AUTO_INSTALL_HELM=false \
  NAMESPACE=release-test \
  bash "$repo_root/sandbox/deploy/scripts/install.sh" >"$output" 2>&1; then
  command cat "$output" >&2
  exit 1
fi
grep -qF -- '--set-string router.config.clusterId=test-cluster' "$capture"
grep -qF -- '--set-string router.config.upstreamPublicKeySecret=envd-router-upstream' "$capture"
grep -qF -- '--set-string router.config.upstreamOnly=true' "$capture"
grep -qF -- '--set router.upstreamIngress.enabled=true' "$capture"
grep -qF -- '--set-string router.upstreamIngress.host=sandbox.example.com' "$capture"
grep -qF -- '--set-string router.upstreamIngress.className=higress' "$capture"
grep -qF -- '--set router.upstreamIngress.invocations=true' "$capture"
grep -qF -- '--set-string controlplane.config.identity.clientSecret=agent-sandbox-identity-client-managing' "$capture"
grep -qF -- '--set controlplane.config.identity.introspectUrl=https://identity.example/oauth/introspect' "$capture"
grep -qF -- 'controlplane.config.identity.tokenUrl=' "$capture" && {
  echo "installer set a token endpoint next to an introspection endpoint that names another host" >&2
  exit 1
}
grep -q 'create secret generic envd-router-upstream --from-file=public.pem=' "$tmp/kubectl.log"
grep -- '--kubeconfig=' "$tmp/kubectl.log" | grep -qE 'private|-o (yaml|json)( |$)' && {
  echo "installer read or wrote the managing Router's private key" >&2
  exit 1
}

# Remote cluster without identity endpoints: both are those of the managing host.
rm -f "$capture"
if ! env PATH="$tmp/bin:$PATH" \
  HELM_CAPTURE="$capture" \
  HELM_VALUES_CAPTURE="$values_capture" \
  MOCK_HELM_APPLIED="$tmp/helm.applied" \
  IDENTITY_CLIENT_SECRET_NAME=agent-sandbox-identity-client-managing \
  SANDBOX_CLUSTER_ID=test-cluster \
  SANDBOX_UPSTREAM_KEY_SECRET=envd-router-upstream \
  SANDBOX_UPSTREAM_ONLY=true \
  UPSTREAM_INGRESS_HOST=sandbox.example.com \
  MOCK_READY=true \
  AUTO_INSTALL_HELM=false \
  NAMESPACE=release-test \
  bash "$repo_root/sandbox/deploy/scripts/install.sh" >"$output" 2>&1; then
  command cat "$output" >&2
  exit 1
fi
grep -qF -- '--set controlplane.config.identity.introspectUrl=https://sandbox.example.com/oauth/introspect' "$capture"
grep -qF -- '--set controlplane.config.identity.tokenUrl=https://sandbox.example.com/oauth/token' "$capture"

# Managing control plane: the routes reach the values file with their commas.
rm -f "$capture"
if ! env PATH="$tmp/bin:$PATH" \
  HELM_CAPTURE="$capture" \
  HELM_VALUES_CAPTURE="$values_capture" \
  MOCK_HELM_APPLIED="$tmp/helm.applied" \
  IDENTITY_INTROSPECT_URL="https://identity.example/oauth/introspect" \
  SANDBOX_CLUSTER_ID=managing \
  SANDBOX_CLUSTER_ROUTES="cluster-a=https://sandbox.example.com/cluster-a,cluster-b=https://sandbox.example.com/cluster-b" \
  MOCK_READY=true \
  AUTO_INSTALL_HELM=false \
  NAMESPACE=release-test \
  bash "$repo_root/sandbox/deploy/scripts/install.sh" >"$output" 2>&1; then
  command cat "$output" >&2
  exit 1
fi
grep -qF -- '--set-string router.config.clusterId=managing' "$capture"
grep -q -- 'upstreamPublicKeySecret\|upstreamIngress' "$capture" && {
  echo "managing install set a remote-cluster value" >&2
  exit 1
}
python3 - "$values_capture" <<'PY'
import json
import sys

with open(sys.argv[1], encoding="utf-8") as f:
    values = json.load(f)
want = "cluster-a=https://sandbox.example.com/cluster-a,cluster-b=https://sandbox.example.com/cluster-b"
assert values["router"]["config"]["clusterRoutes"] == want, values
PY

# Invocations on the upstream Ingress need upstream-only; the installer sets no selector.
rm -f "$capture"
if env PATH="$tmp/bin:$PATH" \
  HELM_CAPTURE="$capture" \
  HELM_VALUES_CAPTURE="$values_capture" \
  MOCK_HELM_APPLIED="$tmp/helm.applied" \
  IDENTITY_INTROSPECT_URL="https://identity.example/oauth/introspect" \
  SANDBOX_CLUSTER_ID=test-cluster \
  SANDBOX_UPSTREAM_KEY_SECRET=envd-router-upstream \
  UPSTREAM_INGRESS_HOST=sandbox.example.com \
  UPSTREAM_INGRESS_INVOCATIONS=true \
  FORCE_SANDBOX=true \
  AUTO_INSTALL_HELM=false \
  NAMESPACE=release-test \
  bash "$repo_root/sandbox/deploy/scripts/install.sh" >"$output" 2>&1; then
  echo "installer accepted upstream invocations without SANDBOX_UPSTREAM_ONLY=true" >&2
  exit 1
fi
grep -q 'UPSTREAM_INGRESS_INVOCATIONS=true requires SANDBOX_UPSTREAM_ONLY=true' "$output"
[[ ! -e "$capture" ]] || { echo "refused upstream invocations still reached Helm" >&2; exit 1; }

# The upstream Ingress serves hops for this cluster only.
if env PATH="$tmp/bin:$PATH" \
  HELM_CAPTURE="$capture" \
  MOCK_HELM_APPLIED="$tmp/helm.applied" \
  IDENTITY_INTROSPECT_URL="https://identity.example/oauth/introspect" \
  UPSTREAM_INGRESS_HOST=sandbox.example.com \
  FORCE_SANDBOX=true \
  AUTO_INSTALL_HELM=false \
  NAMESPACE=release-test \
  bash "$repo_root/sandbox/deploy/scripts/install.sh" >"$output" 2>&1; then
  echo "installer accepted an upstream Ingress without a cluster id and key" >&2
  exit 1
fi
grep -q 'UPSTREAM_INGRESS_HOST requires SANDBOX_CLUSTER_ID and the managing Router key' "$output"

# Upstream-only refuses every direct call, so the control plane needs the hop receiver to start.
# The control plane reads the value with strconv.ParseBool, so every spelling of true counts.
for value in true 1 TRUE; do
  if env PATH="$tmp/bin:$PATH" \
    HELM_CAPTURE="$capture" \
    MOCK_HELM_APPLIED="$tmp/helm.applied" \
    IDENTITY_INTROSPECT_URL="https://identity.example/oauth/introspect" \
    SANDBOX_UPSTREAM_ONLY="$value" \
    FORCE_SANDBOX=true \
    AUTO_INSTALL_HELM=false \
    NAMESPACE=release-test \
    bash "$repo_root/sandbox/deploy/scripts/install.sh" >"$output" 2>&1; then
    echo "installer accepted SANDBOX_UPSTREAM_ONLY=$value without a cluster id and key" >&2
    exit 1
  fi
  grep -q 'SANDBOX_UPSTREAM_ONLY=true requires SANDBOX_CLUSTER_ID and the managing Router key' "$output"
done

# A value the control plane cannot parse stops it at startup.
if env PATH="$tmp/bin:$PATH" \
  HELM_CAPTURE="$capture" \
  MOCK_HELM_APPLIED="$tmp/helm.applied" \
  IDENTITY_INTROSPECT_URL="https://identity.example/oauth/introspect" \
  SANDBOX_UPSTREAM_ONLY=yes \
  FORCE_SANDBOX=true \
  AUTO_INSTALL_HELM=false \
  NAMESPACE=release-test \
  bash "$repo_root/sandbox/deploy/scripts/install.sh" >"$output" 2>&1; then
  echo "installer accepted SANDBOX_UPSTREAM_ONLY=yes" >&2
  exit 1
fi
grep -q 'SANDBOX_UPSTREAM_ONLY must be true or false' "$output"
[[ ! -e "$capture" ]] || { echo "refused upstream-only values still reached Helm" >&2; exit 1; }

# Identity client: with IDENTITY_ADMIN_TOKEN and no client Secret, the installer registers the control plane through
# the identity provider's admin API (a stand-in here) and creates the Secret from the answer.
cat >"$tmp/identity-admin.py" <<'EOF'
import json, sys
from http.server import BaseHTTPRequestHandler, HTTPServer

log_path, clients_path = sys.argv[1], sys.argv[2]


class Handler(BaseHTTPRequestHandler):
    def reply(self, code, body):
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def record(self):
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0)).decode()
        with open(log_path, "a") as f:
            f.write(json.dumps({"method": self.command, "path": self.path, "auth": self.headers.get("Authorization"),
                                "body": json.loads(body) if body else None}) + "\n")
        return self.headers.get("Authorization") == "Bearer admin-token"

    def do_GET(self):
        if self.path.startswith("/redirect/"):
            self.send_response(302)
            self.send_header("Location", "http://127.0.0.1:9" + self.path[len("/redirect"):])
            self.end_headers()
            return
        if not self.record():
            return self.reply(401, {"code": "unauthorized"})
        self.reply(200, json.load(open(clients_path)))

    def do_POST(self):
        if self.path.startswith("/redirect/"):
            self.send_response(302)
            self.send_header("Location", "http://127.0.0.1:9" + self.path[len("/redirect"):])
            self.end_headers()
            return
        if not self.record():
            return self.reply(401, {"code": "unauthorized"})
        if self.path.endswith("/rotate-secret"):
            return self.reply(200, {"clientId": self.path.split("/")[-2], "secret": "f" * 64})
        self.reply(200, {"clientId": "svc-0123456789abcdef", "secret": "e" * 64})

    def log_message(self, *args):
        pass


server = HTTPServer(("127.0.0.1", 0), Handler)
print(server.server_port, flush=True)
server.serve_forever()
EOF
echo '[]' >"$tmp/identity-clients.json"
python3 "$tmp/identity-admin.py" "$tmp/identity-admin.log" "$tmp/identity-clients.json" >"$tmp/identity-admin.port" &
identity_pid=$!
trap 'kill "$identity_pid" 2>/dev/null; rm -rf "$tmp"' EXIT
for _ in $(seq 50); do [[ -s "$tmp/identity-admin.port" ]] && break; sleep 0.1; done
identity_url="http://127.0.0.1:$(command cat "$tmp/identity-admin.port")/identity"

# run_identity_install <env...>: runs a full install with authentication on; the created Secret lands in $created.
created="$tmp/identity-secret.json"
run_identity_install() {
  rm -f "$capture" "$created" "$tmp/kubectl.log" "$tmp/identity-admin.log"
  env PATH="$tmp/bin:$PATH" \
    HELM_CAPTURE="$capture" \
    HELM_VALUES_CAPTURE="$values_capture" \
    MOCK_HELM_APPLIED="$tmp/helm.applied" \
    MOCK_KUBECTL_LOG="$tmp/kubectl.log" \
    MOCK_CREATED_SECRET="$created" \
    IDENTITY_INTROSPECT_URL="https://identity.example/oauth/introspect" \
    FORCE_SANDBOX=true \
    AUTO_INSTALL_HELM=false \
    NAMESPACE=release-test \
    "$@" bash "$repo_root/sandbox/deploy/scripts/install.sh" >"$output" 2>&1
}

# A new client: registered with the control plane's audiences, scope and detail type, named after the cluster.
if ! run_identity_install IDENTITY_ADMIN_URL="$identity_url" IDENTITY_ADMIN_TOKEN=admin-token SANDBOX_CLUSTER_ID=test-cluster; then
  command cat "$output" >&2
  exit 1
fi
python3 - "$tmp/identity-admin.log" "$created" <<'EOF'
import json, sys
calls = [json.loads(l) for l in open(sys.argv[1])]
assert [(c["method"], c["path"]) for c in calls] == [("GET", "/identity/api/v1/service-clients"), ("POST", "/identity/api/v1/service-clients")], calls
assert all(c["auth"] == "Bearer admin-token" for c in calls), calls
assert calls[1]["body"] == {"name": "agent-sandbox-controlplane-test-cluster",
                            "allowedAudiences": ["agent-sandbox", "agent-sandbox-admission"],
                            "allowedScopes": ["identity.introspect"], "credentialSubjects": True,
                            "authorizationDetailTypes": ["agent-sandbox-workload"]}, calls[1]
secret = json.load(open(sys.argv[2]))
assert secret["metadata"] == {"name": "agent-sandbox-identity-client", "namespace": "release-test",
                              "labels": {"app": "agent-sandbox", "component": "identity-client"}}, secret
assert secret["stringData"] == {"client_id": "svc-0123456789abcdef", "client_secret": "e" * 64}, secret
EOF
grep -q 'identity client Secret agent-sandbox-identity-client holds service client agent-sandbox-controlplane-test-cluster' "$output"
grep -qE 'admin-token|eeeeeeee' "$tmp/kubectl.log" "$output" && { echo "installer exposed the token or the client secret" >&2; exit 1; }

# A client of that name already exists: its secret is rotated, and no second client is registered.
echo '[{"clientId":"svc-aaaaaaaaaaaaaaaa","name":"other"},{"clientId":"svc-1111111111111111","name":"agent-sandbox-controlplane-test-cluster"}]' >"$tmp/identity-clients.json"
if ! run_identity_install IDENTITY_ADMIN_URL="$identity_url/" IDENTITY_ADMIN_TOKEN=admin-token SANDBOX_CLUSTER_ID=test-cluster; then
  command cat "$output" >&2
  exit 1
fi
python3 - "$tmp/identity-admin.log" "$created" <<'EOF'
import json, sys
calls = [(c["method"], c["path"]) for c in map(json.loads, open(sys.argv[1]))]
assert calls == [("GET", "/identity/api/v1/service-clients"),
                 ("POST", "/identity/api/v1/service-clients/svc-1111111111111111/rotate-secret")], calls
assert json.load(open(sys.argv[2]))["stringData"] == {"client_id": "svc-1111111111111111", "client_secret": "f" * 64}
EOF
echo '[]' >"$tmp/identity-clients.json"

# IDENTITY_CLIENT_NAME names the client.
run_identity_install IDENTITY_ADMIN_URL="$identity_url" IDENTITY_ADMIN_TOKEN=admin-token IDENTITY_CLIENT_NAME=sandbox-a \
  || { command cat "$output" >&2; exit 1; }
grep -q '"name": "sandbox-a"' "$tmp/identity-admin.log"

# A Secret that holds a client id is kept, and the identity provider is not asked.
run_identity_install MOCK_IDENTITY_SECRET=present IDENTITY_ADMIN_URL="$identity_url" IDENTITY_ADMIN_TOKEN=admin-token \
  SANDBOX_CLUSTER_ID=test-cluster || { command cat "$output" >&2; exit 1; }
[[ ! -e "$tmp/identity-admin.log" && ! -e "$created" ]] || { echo "installer registered over an existing client Secret" >&2; exit 1; }
grep -q 'identity client Secret agent-sandbox-identity-client exists, skip' "$output"

# A Secret without a client id is not overwritten.
if run_identity_install MOCK_IDENTITY_SECRET=empty IDENTITY_ADMIN_URL="$identity_url" IDENTITY_ADMIN_TOKEN=admin-token \
  SANDBOX_CLUSTER_ID=test-cluster; then
  echo "installer accepted a client Secret without client_id" >&2
  exit 1
fi
grep -q 'holds no client_id' "$output"
# A refused Secret read stops before the identity provider is asked.
if run_identity_install MOCK_IDENTITY_SECRET=forbidden IDENTITY_ADMIN_URL="$identity_url" IDENTITY_ADMIN_TOKEN=admin-token \
  SANDBOX_CLUSTER_ID=test-cluster; then
  echo "installer went on after a refused Secret read" >&2
  exit 1
fi
grep -q 'cannot read Secret release-test/agent-sandbox-identity-client' "$output"
[[ ! -e "$tmp/identity-admin.log" && ! -e "$created" && ! -e "$capture" ]] || {
  echo "a refused Secret read still reached the identity provider, created the Secret, or reached Helm" >&2
  exit 1
}

# Without a token the installer only says how to provide the Secret.
run_identity_install || { command cat "$output" >&2; exit 1; }
grep -q 'set IDENTITY_ADMIN_URL and IDENTITY_ADMIN_TOKEN to register the control plane' "$output"
[[ ! -e "$tmp/identity-admin.log" ]] || { echo "installer called the identity provider without a token" >&2; exit 1; }

# A token needs the admin URL and a client name, and a refused registration stops before Helm.
run_identity_install IDENTITY_ADMIN_TOKEN=admin-token SANDBOX_CLUSTER_ID=test-cluster \
  && { echo "installer accepted IDENTITY_ADMIN_TOKEN without IDENTITY_ADMIN_URL" >&2; exit 1; }
grep -q 'IDENTITY_ADMIN_TOKEN needs IDENTITY_ADMIN_URL' "$output"
run_identity_install IDENTITY_ADMIN_URL="$identity_url" IDENTITY_ADMIN_TOKEN=admin-token \
  && { echo "installer accepted IDENTITY_ADMIN_TOKEN without a client name" >&2; exit 1; }
grep -q 'IDENTITY_ADMIN_TOKEN needs IDENTITY_CLIENT_NAME or SANDBOX_CLUSTER_ID' "$output"
run_identity_install IDENTITY_ADMIN_URL="$identity_url" IDENTITY_ADMIN_TOKEN=wrong-token SANDBOX_CLUSTER_ID=test-cluster \
  && { echo "installer went on after a refused registration" >&2; exit 1; }
grep -q 'HTTP 401' "$output"
grep -q 'cannot register service client agent-sandbox-controlplane-test-cluster' "$output"
[[ ! -e "$capture" && ! -e "$created" ]] || { echo "a refused registration still reached Helm or created the Secret" >&2; exit 1; }

# A redirect from the identity provider is refused so the system-admin token is never sent to another host.
redirect_url="http://127.0.0.1:$(command cat "$tmp/identity-admin.port")/redirect/identity"
if run_identity_install IDENTITY_ADMIN_URL="$redirect_url" IDENTITY_ADMIN_TOKEN=admin-token SANDBOX_CLUSTER_ID=test-cluster; then
  echo "installer followed a redirect from the identity provider" >&2
  exit 1
fi
grep -q 'HTTP 302' "$output"
grep -q 'cannot register service client agent-sandbox-controlplane-test-cluster' "$output"
[[ ! -e "$created" && ! -e "$capture" ]] || { echo "a redirected registration still created the Secret or reached Helm" >&2; exit 1; }

echo "installer behavior: ok"
