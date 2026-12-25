#!/bin/bash
# SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
# SPDX-License-Identifier: Apache-2.0

# install.sh — One-shot installer for the agent-sandbox stack (CRDs + namespace + envd identity + Helm release)
#
# This is the validated path used on the the cluster: Helm chart provisions the
# controlplane Deployment; CRDs and the envd router identity Secret are
# bootstrapped outside the chart. Session state lives on Sandbox CRs; audit is
# written to process logs (no Redis).
#
# Usage:
#   IMAGE_TAG=202605041641 \
#   ./install.sh                               # default recommended example
#
# Env overrides (defaults shown):
#   NAMESPACE=agent-sandbox-system
#   RELEASE=agent-sandbox
#   IMAGE_REGISTRY=primussafe/
#   IMAGE_TAG=latest
#   IMAGE_PULL_SECRET=                        # name of pre-created docker-registry secret
#   ENVD_KEY_SOURCE=regen                     # regen | copy | skip
#   ENVD_KEY_SRC_KUBECONFIG=                  # required when ENVD_KEY_SOURCE=copy
#   ENVD_KEY_SRC_NAMESPACE=agent-sandbox-system
#   INSTALL_RUNTIMECLASS=false                # apply Kata RuntimeClass (kata-qemu)
#   INGRESS_HOST=                             # existing public host, e.g. sandbox.example.com; unset keeps a Helm-owned Ingress and does not create one
#   INGRESS_CLASS=higress                     # Ingress class for that host
#   HIGRESS_NAMESPACE=higress-system          # namespace of the Higress gateway (INGRESS_CLASS=higress)
#   INSTALL_DEFAULT_TEMPLATES=false           # apply CodeInterpreter examples
#   TEMPLATES_VARIANT=default                 # default | kata (both use default-templates.yaml)
#   IDENTITY_INTROSPECT_URL=                  # set to enable /v1 authentication (recommended)
#   NAMESPACE_SELECTOR=                       # label selector of the namespaces the Router serves; with IDENTITY_INTROSPECT_URL
#                                             # and INGRESS_HOST the host also serves /ext/v1/templates and /v1/namespaces/
#   E2B_LABEL_KEY_PREFIXES=                   # comma-separated Workload label keys an E2B create may set, e.g. primus-claw/,team
#   E2B_OWNER_POLICY_CONFIGMAP=               # ConfigMap (key policy.json) of the E2B owner policy; requires IDENTITY_INTROSPECT_URL
#   CONTROLPLANE_REPLICAS=                    # control plane replicas; unset keeps the chart default
#   CONTROLPLANE_CA_CONFIGMAP=                # ConfigMap of the PEM CA bundle (key ca-certificates.crt) for the control plane's outbound TLS
#   SANDBOX_GRANT_SECRET=                     # Secret with data-key and jwks keys, exposed as GRANT_DATA_KEY and GRANT_JWKS
#   GRANT_ALLOWED_SERVICEACCOUNTS=            # comma-separated service accounts that may request grants
#   IDENTITY_TOKEN_URL=                       # token endpoint; the process exits only when ENABLE_WORKLOAD_ASSERTION=true and this is unset
#   RBAC_SUBJECT_PREFIX=primus:               # prefix of identity users and groups in SubjectAccessReview
#   IDENTITY_CLIENT_SECRET_NAME=              # client Secret of the identity provider; unset keeps the chart default
#   IDENTITY_ADMIN_URL=                       # base URL of the identity provider's admin API (<url>/api/v1/service-clients)
#   IDENTITY_ADMIN_TOKEN=                     # system-admin bearer token, e.g. an API key (ak-...); with IDENTITY_INTROSPECT_URL and no client Secret,
#                                             # the control plane is registered as a service client and the Secret created
#   IDENTITY_CLIENT_NAME=                     # name of that service client; defaults to agent-sandbox-controlplane-<SANDBOX_CLUSTER_ID>
#   SANDBOX_CLUSTER_ID=                       # multi-cluster: this control plane's SaFE cluster id (see sandbox/docs/multi-cluster.md)
#   SANDBOX_CLUSTER_ROUTES=                   # managing cluster: comma-separated id=baseURL pairs of the remote clusters
#   SANDBOX_UPSTREAM_KEY_SRC_KUBECONFIG=      # remote cluster: kubeconfig of the managing cluster; its Router public key is
#                                             # copied into Secret envd-router-upstream (public.pem only)
#   SANDBOX_UPSTREAM_KEY_SRC_NAMESPACE=agent-sandbox-system
#   SANDBOX_UPSTREAM_KEY_SECRET=              # remote cluster: Secret holding public.pem; defaults to envd-router-upstream
#                                             # when SANDBOX_UPSTREAM_KEY_SRC_KUBECONFIG is set
#   SANDBOX_UPSTREAM_ONLY=                    # remote cluster: true limits /v1 to invocations forwarded by the managing Router
#   UPSTREAM_INGRESS_HOST=                    # remote cluster: managing host the upstream Ingress serves (class INGRESS_CLASS)
#                                             # with SANDBOX_UPSTREAM_ONLY=true and neither IDENTITY_INTROSPECT_URL nor
#                                             # IDENTITY_TOKEN_URL set, they are https://<host>/oauth/introspect and /oauth/token
#   UPSTREAM_INGRESS_INVOCATIONS=false        # true also routes /v1/namespaces/; requires SANDBOX_UPSTREAM_ONLY=true
#   ALLOW_INSECURE_NO_AUTH=false              # true = install WITHOUT auth (dev clusters only)
#   EGRESS_ENABLED=true                       # enable EnvD egress enforcement
#   EGRESS_EXTRA_BLOCKED_CIDRS=               # comma-separated additional CIDRs
#                                             # one of the two above MUST be provided
#   SANDBOX_EGRESS_LLM_HOSTS=                 # comma-separated hosts (or *.name wildcards) egress-controlled sandboxes may reach
#                                             # under llm-only; unset = the hosts of Ingress conductor-litellm in namespace
#                                             # primus-safe (SaFE deployments), if present
#   CONTROLPLANE_INGRESS_CIDRS=               # comma-separated CIDRs the control plane also admits
#                                             # (host-network gateways, node overlay addresses; see
#                                             # controlplane.networkPolicy in values.yaml). Unset = pods only
#   SANDBOX_EXTRA_CA_CONFIGMAP=               # ConfigMap of PEM CA certs mounted into every sandbox
#   SANDBOX_EXTRA_CA_NAMESPACES=default       # comma-separated sandbox namespaces the ConfigMap must exist in
#   SANDBOX_EXTRA_CA_REQUIRED=false           # true = the envd-injector image carries the CA (EXTRA_CA_CERT_URLS)
#   INSTALL_SANDBOX_GUARDRAILS=true           # apply the sandbox-pod-guardrails admission policy (deploy/k8s/admission)
#   SANDBOX_GUARDRAILS_ACTIONS=Audit,Warn     # validationActions of a new binding; Deny,Audit refuses violating Pods
#   SANDBOX_GUARDRAILS_HOSTPATHS=             # new ConfigMap: ns=/root[,/root...][;ns=...], host path roots per namespace
#   SANDBOX_GUARDRAILS_VK_NAMESPACES=         # new ConfigMap: comma-separated namespaces on virtual-kubelet nodes
#   SANDBOX_GUARDRAILS_PRIVILEGED_NAMESPACES= # new ConfigMap: comma-separated namespaces that may run privileged sandboxes
#   SANDBOX_GUARDRAILS_EGRESS_SIDECAR_NAMESPACES= # new ConfigMap: namespaces whose egress-sidecar may add NET_ADMIN/NET_RAW
#   SANDBOX_GUARDRAILS_EGRESS_SIDECAR_IMAGES= # new ConfigMap: exact images of that egress-sidecar (with namespaces above)
#                                             # The ConfigMap and the binding are created only when missing; existing ones are kept.
#   AUTO_INSTALL_HELM=true                    # auto-download helm to HELM_INSTALL_DIR if missing
#   HELM_VERSION=v3.14.0
#   HELM_INSTALL_DIR=$HOME/.local/bin
#   DRY_RUN=false

set -euo pipefail
# Ignore SIGPIPE so a closed/truncated stdout (e.g. output captured by a wrapper)
# turns writes into EPIPE errors instead of killing the installer mid-step.
trap '' PIPE

# ── Config ────────────────────────────────────────────────────────────────────
NAMESPACE="${NAMESPACE:-agent-sandbox-system}"
RELEASE="${RELEASE:-agent-sandbox}"
IMAGE_REGISTRY="${IMAGE_REGISTRY:-}"
IMAGE_TAG="${IMAGE_TAG:-latest}"
# Unset IMAGE_REGISTRY: the release, docker.io/rocm/primusclaw:agent-sandbox-<component>-<IMAGE_TAG>. Set: images of your
# own, one repository per image, <IMAGE_REGISTRY>agent-sandbox-<component>:<IMAGE_TAG>.
if [[ -n "${IMAGE_REGISTRY}" ]]; then
    CONTROLPLANE_REPOSITORY="${IMAGE_REGISTRY}agent-sandbox-controlplane"
    CONTROLPLANE_TAG="${IMAGE_TAG}"
    ENVD_INJECTOR_IMAGE="${IMAGE_REGISTRY}agent-sandbox-envd-injector:${IMAGE_TAG}"
else
    CONTROLPLANE_REPOSITORY="docker.io/rocm/primusclaw"
    CONTROLPLANE_TAG="agent-sandbox-controlplane-${IMAGE_TAG}"
    ENVD_INJECTOR_IMAGE="docker.io/rocm/primusclaw:agent-sandbox-envd-injector-${IMAGE_TAG}"
fi
IMAGE_PULL_SECRET="${IMAGE_PULL_SECRET:-}"
ENVD_KEY_SOURCE="${ENVD_KEY_SOURCE:-regen}"
ENVD_KEY_SRC_KUBECONFIG="${ENVD_KEY_SRC_KUBECONFIG:-}"
ENVD_KEY_SRC_NAMESPACE="${ENVD_KEY_SRC_NAMESPACE:-agent-sandbox-system}"
INSTALL_RUNTIMECLASS="${INSTALL_RUNTIMECLASS:-false}"
INGRESS_HOST="${INGRESS_HOST:-}"
INGRESS_CLASS="${INGRESS_CLASS:-higress}"
HIGRESS_NAMESPACE="${HIGRESS_NAMESPACE:-higress-system}"
INSTALL_DEFAULT_TEMPLATES="${INSTALL_DEFAULT_TEMPLATES:-false}"
TEMPLATES_VARIANT="${TEMPLATES_VARIANT:-default}"
NAMESPACE_SELECTOR="${NAMESPACE_SELECTOR:-}"
E2B_LABEL_KEY_PREFIXES="${E2B_LABEL_KEY_PREFIXES:-}"
E2B_OWNER_POLICY_CONFIGMAP="${E2B_OWNER_POLICY_CONFIGMAP:-}"
CONTROLPLANE_REPLICAS="${CONTROLPLANE_REPLICAS:-}"
CONTROLPLANE_CA_CONFIGMAP="${CONTROLPLANE_CA_CONFIGMAP:-}"
SANDBOX_GRANT_SECRET="${SANDBOX_GRANT_SECRET:-}"
GRANT_ALLOWED_SERVICEACCOUNTS="${GRANT_ALLOWED_SERVICEACCOUNTS:-}"
ROUTER_INGRESS_ANNOTATIONS=(
    'higress\.io/route-priority=100'
    'higress\.io/ignore-path-case=false'
    'higress\.io/proxy-body-size=0'
    'higress\.io/proxy-buffering=off'
    'nginx\.ingress\.kubernetes\.io/proxy-body-size=0'
    'nginx\.ingress\.kubernetes\.io/proxy-buffering=off'
    'nginx\.ingress\.kubernetes\.io/proxy-read-timeout=86460'
    'nginx\.ingress\.kubernetes\.io/proxy-send-timeout=86460'
)
AUTO_INSTALL_HELM="${AUTO_INSTALL_HELM:-true}"
HELM_VERSION="${HELM_VERSION:-v3.14.0}"
HELM_SHA256="${HELM_SHA256:-}"
HELM_INSTALL_DIR="${HELM_INSTALL_DIR:-${HOME}/.local/bin}"
DRY_RUN="${DRY_RUN:-false}"
EGRESS_ENABLED="${EGRESS_ENABLED:-true}"
EGRESS_EXTRA_BLOCKED_CIDRS="${EGRESS_EXTRA_BLOCKED_CIDRS:-}"
SANDBOX_EGRESS_LLM_HOSTS="${SANDBOX_EGRESS_LLM_HOSTS:-}"
CONTROLPLANE_INGRESS_CIDRS="${CONTROLPLANE_INGRESS_CIDRS:-}"
SANDBOX_EXTRA_CA_CONFIGMAP="${SANDBOX_EXTRA_CA_CONFIGMAP:-}"
SANDBOX_EXTRA_CA_NAMESPACES="${SANDBOX_EXTRA_CA_NAMESPACES:-default}"
SANDBOX_EXTRA_CA_REQUIRED="${SANDBOX_EXTRA_CA_REQUIRED:-false}"
IDENTITY_CLIENT_SECRET_NAME="${IDENTITY_CLIENT_SECRET_NAME:-}"
IDENTITY_ADMIN_URL="${IDENTITY_ADMIN_URL:-}"
IDENTITY_ADMIN_TOKEN="${IDENTITY_ADMIN_TOKEN:-}"
IDENTITY_CLIENT_NAME="${IDENTITY_CLIENT_NAME:-}"
SANDBOX_CLUSTER_ID="${SANDBOX_CLUSTER_ID:-}"
SANDBOX_CLUSTER_ROUTES="${SANDBOX_CLUSTER_ROUTES:-}"
SANDBOX_UPSTREAM_KEY_SRC_KUBECONFIG="${SANDBOX_UPSTREAM_KEY_SRC_KUBECONFIG:-}"
SANDBOX_UPSTREAM_KEY_SRC_NAMESPACE="${SANDBOX_UPSTREAM_KEY_SRC_NAMESPACE:-agent-sandbox-system}"
SANDBOX_UPSTREAM_KEY_SECRET="${SANDBOX_UPSTREAM_KEY_SECRET:-}"
if [[ -n "${SANDBOX_UPSTREAM_KEY_SRC_KUBECONFIG}" && -z "${SANDBOX_UPSTREAM_KEY_SECRET}" ]]; then
    SANDBOX_UPSTREAM_KEY_SECRET="envd-router-upstream"
fi
SANDBOX_UPSTREAM_ONLY="${SANDBOX_UPSTREAM_ONLY:-}"
# The control plane reads this with strconv.ParseBool; keep one spelling for the checks below.
case "${SANDBOX_UPSTREAM_ONLY}" in
    "") ;;
    1|t|T|true|TRUE|True) SANDBOX_UPSTREAM_ONLY=true ;;
    0|f|F|false|FALSE|False) SANDBOX_UPSTREAM_ONLY=false ;;
    *) SANDBOX_UPSTREAM_ONLY_INVALID=true ;;
esac
UPSTREAM_INGRESS_HOST="${UPSTREAM_INGRESS_HOST:-}"
UPSTREAM_INGRESS_INVOCATIONS="${UPSTREAM_INGRESS_INVOCATIONS:-false}"
INSTALL_SANDBOX_GUARDRAILS="${INSTALL_SANDBOX_GUARDRAILS:-true}"
SANDBOX_GUARDRAILS_ACTIONS="${SANDBOX_GUARDRAILS_ACTIONS:-Audit,Warn}"
SANDBOX_GUARDRAILS_HOSTPATHS="${SANDBOX_GUARDRAILS_HOSTPATHS:-}"
SANDBOX_GUARDRAILS_VK_NAMESPACES="${SANDBOX_GUARDRAILS_VK_NAMESPACES:-}"
SANDBOX_GUARDRAILS_PRIVILEGED_NAMESPACES="${SANDBOX_GUARDRAILS_PRIVILEGED_NAMESPACES:-}"
SANDBOX_GUARDRAILS_EGRESS_SIDECAR_NAMESPACES="${SANDBOX_GUARDRAILS_EGRESS_SIDECAR_NAMESPACES:-}"
SANDBOX_GUARDRAILS_EGRESS_SIDECAR_IMAGES="${SANDBOX_GUARDRAILS_EGRESS_SIDECAR_IMAGES:-}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="$(dirname "${SCRIPT_DIR}")"
REPO_ROOT="$(dirname "${DEPLOY_DIR}")"
CHART_DIR="${DEPLOY_DIR}/helm"
CORE_CRD_DIR="${REPO_ROOT}/k8s/crds"
RUNTIME_CRD_DIR="${DEPLOY_DIR}/crds/runtime"
NAMESPACE_YAML="${DEPLOY_DIR}/k8s/namespace.yaml"
GUARDRAILS_YAML="${DEPLOY_DIR}/k8s/admission/sandbox-pod-guardrails.yaml"

GREEN='\033[0;32m'; CYAN='\033[0;36m'; YELLOW='\033[1;33m'; RED='\033[0;31m'; NC='\033[0m'
log()  { echo -e "${CYAN}[INFO]${NC} $*"; }
ok()   { echo -e "${GREEN}[OK]${NC}   $*"; }
warn() { echo -e "${YELLOW}[WARN]${NC} $*"; }
err()  { echo -e "${RED}[ERR]${NC}  $*"; exit 1; }
section() { echo -e "\n${YELLOW}════════ $* ════════${NC}"; }

# The upstream Ingress serves hops signed for this cluster, so it needs the
# cluster id and the managing Router key. Its invocations path needs
# upstream-only because this installer sets no namespace selector.
if [[ -n "${UPSTREAM_INGRESS_HOST}" ]] && [[ -z "${SANDBOX_CLUSTER_ID}" || -z "${SANDBOX_UPSTREAM_KEY_SECRET}" ]]; then
    err "UPSTREAM_INGRESS_HOST requires SANDBOX_CLUSTER_ID and the managing Router key (SANDBOX_UPSTREAM_KEY_SRC_KUBECONFIG or SANDBOX_UPSTREAM_KEY_SECRET)"
fi
if [[ "${SANDBOX_UPSTREAM_ONLY_INVALID:-}" == "true" ]]; then
    err "SANDBOX_UPSTREAM_ONLY must be true or false, got ${SANDBOX_UPSTREAM_ONLY}"
fi
if [[ "${SANDBOX_UPSTREAM_ONLY}" == "true" ]] && [[ -z "${SANDBOX_CLUSTER_ID}" || -z "${SANDBOX_UPSTREAM_KEY_SECRET}" ]]; then
    err "SANDBOX_UPSTREAM_ONLY=true requires SANDBOX_CLUSTER_ID and the managing Router key (SANDBOX_UPSTREAM_KEY_SRC_KUBECONFIG or SANDBOX_UPSTREAM_KEY_SECRET): the control plane does not start without the hop receiver"
fi
if [[ "${UPSTREAM_INGRESS_INVOCATIONS}" == "true" && "${SANDBOX_UPSTREAM_ONLY}" != "true" ]]; then
    err "UPSTREAM_INGRESS_INVOCATIONS=true requires SANDBOX_UPSTREAM_ONLY=true: /v1/namespaces/ would otherwise expose every namespace"
fi
# A remote cluster with authentication and no identity endpoint reads both
# from the managing host.
if [[ "${SANDBOX_UPSTREAM_ONLY}" == "true" && -n "${UPSTREAM_INGRESS_HOST}" && "${ALLOW_INSECURE_NO_AUTH:-false}" != "true" \
      && -z "${IDENTITY_INTROSPECT_URL:-}" && -z "${IDENTITY_TOKEN_URL:-}" ]]; then
    IDENTITY_INTROSPECT_URL="https://${UPSTREAM_INGRESS_HOST}/oauth/introspect"
    IDENTITY_TOKEN_URL="https://${UPSTREAM_INGRESS_HOST}/oauth/token"
fi
if [[ -n "${SANDBOX_UPSTREAM_KEY_SRC_KUBECONFIG}" && ! -r "${SANDBOX_UPSTREAM_KEY_SRC_KUBECONFIG}" ]]; then
    err "SANDBOX_UPSTREAM_KEY_SRC_KUBECONFIG=${SANDBOX_UPSTREAM_KEY_SRC_KUBECONFIG} not readable"
fi

# Run cmd or print under DRY_RUN
run() {
    if [[ "${DRY_RUN}" == "true" ]]; then
        echo "  [dry-run] $*"
    else
        eval "$@"
    fi
}

# Download helm v3 to a user-writable dir when not on PATH
ensure_helm() {
    if command -v helm >/dev/null 2>&1; then return 0; fi
    [[ "${DRY_RUN}" != "true" ]] || err "helm is required for dry-run preview; refusing to download tools"
    [[ "${AUTO_INSTALL_HELM}" == "true" ]] || err "helm not found (install helm v3 or set AUTO_INSTALL_HELM=true)"
    local arch tarball url tmpdir checksum
    case "$(uname -m)" in
        x86_64|amd64) arch="amd64" ;;
        aarch64|arm64) arch="arm64" ;;
        *) err "unsupported arch $(uname -m) for helm auto-install" ;;
    esac
    tarball="helm-${HELM_VERSION}-linux-${arch}.tar.gz"
    checksum="${HELM_SHA256}"
    if [[ -z "${checksum}" && "${HELM_VERSION}" == "v3.14.0" ]]; then
        case "${arch}" in
            amd64) checksum="f43e1c3387de24547506ab05d24e5309c0ce0b228c23bd8aa64e9ec4b8206651" ;;
            arm64) checksum="b29e61674731b15f6ad3d1a3118a99d3cc2ab25a911aad1b8ac8c72d5a9d2952" ;;
        esac
    fi
    [[ -n "${checksum}" ]] || err "no Helm checksum for ${HELM_VERSION}/${arch}; set HELM_SHA256"
    url="https://get.helm.sh/${tarball}"
    tmpdir="$(mktemp -d)"
    log "downloading helm ${HELM_VERSION} (${arch}) to ${HELM_INSTALL_DIR}/helm ..."
    curl -fsSL "${url}" -o "${tmpdir}/${tarball}" \
        || err "failed to download helm from ${url}"
    printf '%s  %s\n' "${checksum}" "${tmpdir}/${tarball}" | sha256sum -c - >/dev/null \
        || err "Helm archive checksum verification failed"
    tar -xzf "${tmpdir}/${tarball}" -C "${tmpdir}"
    mkdir -p "${HELM_INSTALL_DIR}"
    install -m 0755 "${tmpdir}/linux-${arch}/helm" "${HELM_INSTALL_DIR}/helm"
    rm -rf "${tmpdir}"
    export PATH="${HELM_INSTALL_DIR}:${PATH}"
    command -v helm >/dev/null || err "helm still not on PATH after install (PATH=${PATH})"
    ok "helm installed: $(helm version --short 2>&1 | command head -1)"
}

# Apply core and runtime CRDs, then require each one to exist.
# kubectl apply is idempotent. The Ready-release shortcut below still calls
# this: a control plane that already reads SandboxPolicy must not skip the
# CRD that was added after the release was first installed.
ensure_crds() {
    [[ -d "${CORE_CRD_DIR}"    ]] || err "missing ${CORE_CRD_DIR}"
    [[ -d "${RUNTIME_CRD_DIR}" ]] || err "missing ${RUNTIME_CRD_DIR}"
    run "kubectl apply -f \"${CORE_CRD_DIR}/\""
    run "kubectl apply -f \"${RUNTIME_CRD_DIR}/\""

    local c
    for c in sandboxes.agents.x-k8s.io \
             sandboxclaims.extensions.agents.x-k8s.io \
             sandboxtemplates.extensions.agents.x-k8s.io \
             sandboxwarmpools.extensions.agents.x-k8s.io \
             codeinterpreters.runtime.agent-sandbox.io \
             clustersandboxpolicies.runtime.agent-sandbox.io \
             sandboxpolicies.runtime.agent-sandbox.io; do
        if [[ "${DRY_RUN}" != "true" ]]; then
            kubectl get crd "$c" >/dev/null 2>&1 || err "CRD $c not Established"
        fi
    done
    ok "7 CRDs Established"
}

# dns_name_ok reports whether value is a lowercase DNS name.
dns_name_ok() {
    local value="$1" mode="$2"
    case "${mode}" in
        label) [[ "${value}" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]] ;;
        domain) [[ "${value}" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$ ]] ;;
        *) return 1 ;;
    esac
}

# egress_llm_host_ok reports whether a host is a DNS name or a one-level wildcard (*.name).
egress_llm_host_ok() {
    dns_name_ok "${1#\*.}" domain
}

# resolve_egress_llm_hosts normalizes SANDBOX_EGRESS_LLM_HOSTS: each item is trimmed, lowercased and
# listed once, and is a DNS name or a one-level wildcard (*.example.com), as the Router and envd accept.
# When it is unset, the hosts come from the LiteLLM Ingress of a SaFE deployment (conductor-litellm in
# primus-safe). An invalid item of an explicit value is an error; an invalid Ingress host is skipped.
# A failure to read the Ingress leaves the hosts empty and the install goes on.
resolve_egress_llm_hosts() {
    local explicit=false raw item host hosts=() seen=","
    if [[ -n "${SANDBOX_EGRESS_LLM_HOSTS}" ]]; then
        explicit=true
        raw="${SANDBOX_EGRESS_LLM_HOSTS//,/$'\n'}"
    elif ! raw="$(kubectl -n primus-safe get ingress conductor-litellm --ignore-not-found \
            -o jsonpath='{range .spec.rules[*]}{.host}{"\n"}{end}')"; then
        warn "Could not read Ingress conductor-litellm in primus-safe; the install continues without egress LLM hosts and the release's controlplane.config.egressLlmHosts becomes empty. Rerun with SANDBOX_EGRESS_LLM_HOSTS set to keep them"
        raw=""
    fi
    while IFS= read -r item; do
        host="${item#"${item%%[![:space:]]*}"}"
        host="${host%"${host##*[![:space:]]}"}"
        host="$(printf '%s' "${host}" | tr 'A-Z' 'a-z')"
        [[ -n "${host}" ]] || continue
        if ! egress_llm_host_ok "${host}"; then
            if [[ "${explicit}" == "true" ]]; then
                err "SANDBOX_EGRESS_LLM_HOSTS must list DNS names or *.name wildcards, got ${host}"
            fi
            warn "Skipping Ingress host ${host}: not a DNS name or a *.name wildcard"
            continue
        fi
        if [[ "${seen}" != *",${host},"* ]]; then
            seen+="${host},"
            hosts+=("${host}")
        fi
    done <<< "${raw}"
    if (( ${#hosts[@]} )); then
        SANDBOX_EGRESS_LLM_HOSTS="$(IFS=,; echo "${hosts[*]}")"
        if [[ "${explicit}" != "true" ]]; then
            log "Egress LLM hosts taken from Ingress conductor-litellm: ${SANDBOX_EGRESS_LLM_HOSTS}"
        fi
    else
        SANDBOX_EGRESS_LLM_HOSTS=""
    fi
}

# validate_image_list checks a comma-separated list of distinct container image references named by var.
validate_image_list() {
    local var="$1" value="$2" img seen=","
    local -a list
    IFS=',' read -r -a list <<<"${value}"
    for img in "${list[@]}"; do
        img="${img// /}"
        [[ -n "${img}" ]] || continue
        [[ "${img}" =~ ^[A-Za-z0-9._:@+/-]+$ ]] || err "${var} must list container image references, got ${img}"
        [[ "${seen}" != *",${img},"* ]] || err "${var} lists ${img} more than once"
        seen+="${img},"
    done
}

# validate_namespace_list checks a comma-separated list of distinct namespaces named by var.
validate_namespace_list() {
    local var="$1" value="$2" ns seen=","
    local -a list
    IFS=',' read -r -a list <<<"${value}"
    for ns in "${list[@]}"; do
        ns="${ns// /}"
        [[ -n "${ns}" ]] || continue
        dns_name_ok "${ns}" label || err "${var} must list namespaces (DNS labels), got ${ns}"
        [[ "${seen}" != *",${ns},"* ]] || err "${var} lists ${ns} more than once"
        seen+="${ns},"
    done
}

# validate_sandbox_guardrails checks the guardrails variables before the cluster is changed.
validate_sandbox_guardrails() {
    [[ "${INSTALL_SANDBOX_GUARDRAILS}" == "true" ]] || return 0
    local action entry ns roots root seen_actions="," seen_ns=","
    local -a actions entries root_list
    IFS=',' read -r -a actions <<<"${SANDBOX_GUARDRAILS_ACTIONS// /}"
    [[ ${#actions[@]} -gt 0 ]] || err "SANDBOX_GUARDRAILS_ACTIONS is empty"
    for action in "${actions[@]}"; do
        case "${action}" in
            Deny|Warn|Audit) ;;
            *) err "SANDBOX_GUARDRAILS_ACTIONS takes Deny, Warn and Audit, got ${action}" ;;
        esac
        [[ "${seen_actions}" != *",${action},"* ]] || err "SANDBOX_GUARDRAILS_ACTIONS lists ${action} more than once"
        seen_actions+="${action},"
    done
    if [[ ",${SANDBOX_GUARDRAILS_ACTIONS// /}," == *",Deny,"* && ",${SANDBOX_GUARDRAILS_ACTIONS// /}," == *",Warn,"* ]]; then
        err "SANDBOX_GUARDRAILS_ACTIONS cannot hold both Deny and Warn"
    fi
    IFS=';' read -r -a entries <<<"${SANDBOX_GUARDRAILS_HOSTPATHS}"
    for entry in "${entries[@]}"; do
        entry="${entry// /}"
        [[ -n "${entry}" ]] || continue
        [[ "${entry}" == *=* ]] || err "SANDBOX_GUARDRAILS_HOSTPATHS entries are ns=/root[,/root...], got ${entry}"
        ns="${entry%%=*}"
        roots="${entry#*=}"
        dns_name_ok "${ns}" label || err "SANDBOX_GUARDRAILS_HOSTPATHS: ${ns} is not a namespace"
        [[ "${seen_ns}" != *",${ns},"* ]] || err "SANDBOX_GUARDRAILS_HOSTPATHS lists ${ns} more than once"
        seen_ns+="${ns},"
        IFS=',' read -r -a root_list <<<"${roots}"
        [[ ${#root_list[@]} -gt 0 ]] || err "SANDBOX_GUARDRAILS_HOSTPATHS: ${ns} lists no root"
        for root in "${root_list[@]}"; do
            [[ "${root}" =~ ^/[A-Za-z0-9._/-]*$ ]] \
                || err "SANDBOX_GUARDRAILS_HOSTPATHS: ${root} is not an absolute path"
        done
    done
    validate_namespace_list SANDBOX_GUARDRAILS_VK_NAMESPACES "${SANDBOX_GUARDRAILS_VK_NAMESPACES}"
    validate_namespace_list SANDBOX_GUARDRAILS_PRIVILEGED_NAMESPACES "${SANDBOX_GUARDRAILS_PRIVILEGED_NAMESPACES}"
    validate_namespace_list SANDBOX_GUARDRAILS_EGRESS_SIDECAR_NAMESPACES "${SANDBOX_GUARDRAILS_EGRESS_SIDECAR_NAMESPACES}"
    validate_image_list SANDBOX_GUARDRAILS_EGRESS_SIDECAR_IMAGES "${SANDBOX_GUARDRAILS_EGRESS_SIDECAR_IMAGES}"
}

# guardrails_params_manifest prints the parameter ConfigMap of sandbox-pod-guardrails from the variables.
guardrails_params_manifest() {
    local entry
    local -a entries
    cat <<EOF
apiVersion: v1
kind: ConfigMap
metadata:
  name: sandbox-pod-guardrails
  namespace: kube-system
  labels:
    app.kubernetes.io/part-of: agent-sandbox
data:
EOF
    IFS=';' read -r -a entries <<<"${SANDBOX_GUARDRAILS_HOSTPATHS}"
    for entry in "${entries[@]}"; do
        entry="${entry// /}"
        [[ -n "${entry}" ]] || continue
        echo "  ${entry%%=*}: \"${entry#*=}\""
    done
    [[ -z "${SANDBOX_GUARDRAILS_VK_NAMESPACES// /}" ]] \
        || echo "  virtual-kubelet.namespaces: \"${SANDBOX_GUARDRAILS_VK_NAMESPACES// /}\""
    [[ -z "${SANDBOX_GUARDRAILS_PRIVILEGED_NAMESPACES// /}" ]] \
        || echo "  privileged.namespaces: \"${SANDBOX_GUARDRAILS_PRIVILEGED_NAMESPACES// /}\""
    [[ -z "${SANDBOX_GUARDRAILS_EGRESS_SIDECAR_NAMESPACES// /}" ]] \
        || echo "  egress-sidecar.namespaces: \"${SANDBOX_GUARDRAILS_EGRESS_SIDECAR_NAMESPACES// /}\""
    [[ -z "${SANDBOX_GUARDRAILS_EGRESS_SIDECAR_IMAGES// /}" ]] \
        || echo "  egress-sidecar.images: \"${SANDBOX_GUARDRAILS_EGRESS_SIDECAR_IMAGES// /}\""
}

# guardrails_binding_manifest prints the binding of sandbox-pod-guardrails with SANDBOX_GUARDRAILS_ACTIONS.
guardrails_binding_manifest() {
    local actions="${SANDBOX_GUARDRAILS_ACTIONS// /}"
    cat <<EOF
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicyBinding
metadata:
  name: sandbox-pod-guardrails
  labels:
    app.kubernetes.io/part-of: agent-sandbox
spec:
  policyName: sandbox-pod-guardrails
  paramRef:
    name: sandbox-pod-guardrails
    namespace: kube-system
    parameterNotFoundAction: Deny
  validationActions: [${actions//,/, }]
EOF
}

# create_if_missing creates the object that manifest_fn prints unless kind/name (in namespace ns) exists.
create_if_missing() {
    local kind="$1" name="$2" ns="$3" manifest_fn="$4" manifest
    local -a ns_args=()
    [[ -z "${ns}" ]] || ns_args=(-n "${ns}")
    if [[ "${DRY_RUN}" == "true" ]]; then
        echo "  [dry-run] create ${kind} ${name} when missing:"
        "${manifest_fn}" | sed 's/^/    /'
        return 0
    fi
    if kubectl "${ns_args[@]}" get "${kind}" "${name}" >/dev/null 2>&1; then
        log "${kind} ${name} exists; kept as is"
        return 0
    fi
    manifest="$(mktemp /tmp/sandbox-guardrails.XXXXXX.yaml)"
    "${manifest_fn}" >"${manifest}"
    kubectl create -f "${manifest}" >/dev/null || { rm -f "${manifest}"; err "failed to create ${kind} ${name}"; }
    rm -f "${manifest}"
    ok "${kind} ${name} created"
}

# ensure_sandbox_guardrails applies the sandbox-pod-guardrails policy and creates its parameter
# ConfigMap and binding when they are missing. The ConfigMap goes first: the binding refuses every
# sandbox Pod while its parameters are missing.
ensure_sandbox_guardrails() {
    if [[ "${INSTALL_SANDBOX_GUARDRAILS}" != "true" ]]; then
        log "sandbox-pod-guardrails skipped (INSTALL_SANDBOX_GUARDRAILS=${INSTALL_SANDBOX_GUARDRAILS})"
        return 0
    fi
    [[ -f "${GUARDRAILS_YAML}" ]] || err "missing ${GUARDRAILS_YAML}"
    if [[ "${DRY_RUN}" != "true" ]] \
       && ! kubectl get --raw /apis/admissionregistration.k8s.io/v1 2>/dev/null \
            | grep -q '"name":"validatingadmissionpolicies"'; then
        warn "the cluster serves no admissionregistration.k8s.io/v1 ValidatingAdmissionPolicy; sandbox-pod-guardrails skipped"
        return 0
    fi
    create_if_missing configmap sandbox-pod-guardrails kube-system guardrails_params_manifest
    run "kubectl apply -f \"${GUARDRAILS_YAML}\""
    create_if_missing validatingadmissionpolicybinding sandbox-pod-guardrails "" guardrails_binding_manifest
    ok "sandbox-pod-guardrails policy applied"
}

# prompt_ingress_host asks for the public host on an interactive terminal.
# Enter leaves the Ingress uncreated. A host already set in the environment is kept.
prompt_ingress_host() {
    [[ -t 0 ]] || return 0
    [[ -z "${INGRESS_HOST}" ]] || return 0
    read -r -p "Public host (for example sandbox.example.com, Enter to skip): " INGRESS_HOST || INGRESS_HOST=""
}

# validate_ingress_host checks INGRESS_HOST and INGRESS_CLASS when a host is set.
validate_ingress_host() {
    [[ -n "${INGRESS_HOST}" ]] || return 0
    dns_name_ok "${INGRESS_HOST}" domain \
        || err "INGRESS_HOST must be a lowercase DNS name, got ${INGRESS_HOST}"
    dns_name_ok "${INGRESS_CLASS}" domain \
        || dns_name_ok "${INGRESS_CLASS}" label \
        || err "INGRESS_CLASS must be a DNS label or name, got ${INGRESS_CLASS}"
}

# helm_ingress_field prints a jsonpath field of the public Ingress when this
# release owns it, and nothing otherwise.
helm_ingress_field() {
    command -v kubectl >/dev/null 2>&1 || return 0
    local owner
    owner="$(kubectl -n "${NAMESPACE}" get ingress agent-sandbox-public \
        -o jsonpath='{.metadata.labels.app\.kubernetes\.io/managed-by}|{.metadata.annotations.meta\.helm\.sh/release-name}|{.metadata.annotations.meta\.helm\.sh/release-namespace}' \
        2>/dev/null || true)"
    [[ "${owner}" == "Helm|${RELEASE}|${NAMESPACE}" ]] || return 0
    kubectl -n "${NAMESPACE}" get ingress agent-sandbox-public -o jsonpath="$1" 2>/dev/null || true
}

# router_ingress_enabled reports whether the public host also serves
# /v1/namespaces/ through router.ingress, which needs caller auth and a selector.
router_ingress_enabled() {
    [[ -n "${INGRESS_HOST}" && -n "${IDENTITY_INTROSPECT_URL:-}" && -n "${NAMESPACE_SELECTOR}" ]]
}

# apply_router_ingress applies the Higress idle timeout for a public host.
# The Ingress object itself is rendered by the Helm release from
# router.publicIngress. It reports success only when that Ingress serves the host.
apply_router_ingress() {
    if [[ -z "${INGRESS_HOST}" ]]; then
        if [[ -n "${UPSTREAM_INGRESS_HOST}" && "${INGRESS_CLASS}" == "higress" ]]; then
            apply_router_idle_timeout
        fi
        log "public Ingress is unchanged (INGRESS_HOST unset)"
        return 0
    fi
    validate_ingress_host
    if [[ "${DRY_RUN}" != "true" ]]; then
        local hosts
        hosts=" $(helm_ingress_field '{.spec.rules[*].host}') "
        [[ "${hosts}" == *" ${INGRESS_HOST} "* ]] \
            || err "the Helm release does not serve INGRESS_HOST=${INGRESS_HOST}. Rerun with FORCE_SANDBOX=1 to render the public Ingress for it."
    fi
    if [[ "${INGRESS_CLASS}" == "higress" ]]; then
        apply_router_idle_timeout
    fi
    ok "public Ingress is rendered by Helm at https://${INGRESS_HOST}"
}

# keep_helm_public_ingress copies the host of an Ingress this release already
# owns when INGRESS_HOST is empty. Helm deletes a release object the new
# render omits, so a re-run that does not name a host must keep the one it has.
keep_helm_public_ingress() {
    [[ -n "${INGRESS_HOST}" ]] && return 0
    [[ "${DRY_RUN}" == "true" ]] && return 0
    local host class
    host="$(helm_ingress_field '{.spec.rules[0].host}')"
    [[ -n "${host}" ]] || return 0
    class="$(helm_ingress_field '{.spec.ingressClassName}')"
    INGRESS_HOST="${host}"
    if [[ -n "${class}" ]]; then
        INGRESS_CLASS="${class}"
    fi
    log "keeping Helm-managed public Ingress https://${INGRESS_HOST}"
}

# Disables the Higress stream idle timeout on the public, router and upstream
# Ingress routes, so the call lifetime is bounded by the clients and the Router,
# not by the gateway. Nginx classes get explicit timeouts from the chart.
apply_router_idle_timeout() {
    dns_name_ok "${HIGRESS_NAMESPACE}" label \
        || err "HIGRESS_NAMESPACE must be a DNS label, got ${HIGRESS_NAMESPACE}"
    local manifest
    manifest="$(mktemp /tmp/sandbox-idle-timeout.XXXXXX.yaml)"
    cat >"${manifest}" <<EOF
apiVersion: networking.istio.io/v1alpha3
kind: EnvoyFilter
metadata:
  name: agent-sandbox-public-idle-timeout
  namespace: ${HIGRESS_NAMESPACE}
  labels:
    app: agent-sandbox
spec:
  workloadSelector:
    labels:
      app: higress-gateway
      higress: ${HIGRESS_NAMESPACE}-higress-gateway
  configPatches:
EOF
    local routes=() route
    if [[ -n "${INGRESS_HOST}" ]]; then
        routes+=( agent-sandbox-public )
        router_ingress_enabled && routes+=( agent-sandbox-router )
    fi
    [[ -n "${UPSTREAM_INGRESS_HOST}" ]] && routes+=( agent-sandbox-upstream )
    for route in "${routes[@]}"; do
        cat >>"${manifest}" <<EOF
  - applyTo: HTTP_ROUTE
    match:
      context: GATEWAY
      routeConfiguration:
        vhost:
          route:
            name: ${NAMESPACE}/${route}
    patch:
      operation: MERGE
      value:
        route:
          idle_timeout: 0s
EOF
    done
    if [[ "${DRY_RUN}" == "true" ]]; then
        echo "  [dry-run] kubectl apply -f ${manifest}"
        cat "${manifest}"
    else
        kubectl apply -f "${manifest}"
    fi
    rm -f "${manifest}"
    ok "router idle timeout disabled (${HIGRESS_NAMESPACE}/agent-sandbox-public-idle-timeout)"
}

# ensure_identity_client registers the control plane as a service client of the identity provider through its admin
# API and stores the returned client_id and client_secret in the identity client Secret. It runs with
# IDENTITY_INTROSPECT_URL and IDENTITY_ADMIN_TOKEN when that Secret is absent. A client of the same name has its secret
# rotated. The registration grants the introspection audience agent-sandbox, the assertion audience
# agent-sandbox-admission and the authorization detail type agent-sandbox-workload (the chart defaults).
ensure_identity_client() {
    local secret="${IDENTITY_CLIENT_SECRET_NAME:-agent-sandbox-identity-client}" name="${IDENTITY_CLIENT_NAME}" manifest
    [[ -n "${IDENTITY_INTROSPECT_URL:-}" ]] || { ok "authentication off, no identity client"; return 0; }
    if [[ "${DRY_RUN}" != "true" ]]; then
        if secret_out="$(kubectl -n "${NAMESPACE}" get secret "${secret}" -o name 2>&1)"; then
            [[ -n "$(kubectl -n "${NAMESPACE}" get secret "${secret}" -o jsonpath='{.data.client_id}')" ]] \
                || err "Secret ${NAMESPACE}/${secret} holds no client_id; fill it or delete it to register the control plane again"
            ok "identity client Secret ${secret} exists, skip"
            return 0
        elif [[ "$secret_out" != *"(NotFound)"* ]]; then
            err "cannot read Secret ${NAMESPACE}/${secret}: ${secret_out}"
        fi
    fi
    if [[ -z "${IDENTITY_ADMIN_TOKEN}" ]]; then
        warn "identity client Secret ${NAMESPACE}/${secret} is missing; the control plane starts once it exists"
        warn "set IDENTITY_ADMIN_URL and IDENTITY_ADMIN_TOKEN to register the control plane, or create the Secret (client_id, client_secret)"
        return 0
    fi
    [[ -n "${IDENTITY_ADMIN_URL}" ]] || err "IDENTITY_ADMIN_TOKEN needs IDENTITY_ADMIN_URL"
    if [[ -z "${name}" ]]; then
        [[ -n "${SANDBOX_CLUSTER_ID}" ]] || err "IDENTITY_ADMIN_TOKEN needs IDENTITY_CLIENT_NAME or SANDBOX_CLUSTER_ID"
        name="agent-sandbox-controlplane-${SANDBOX_CLUSTER_ID}"
    fi
    if [[ "${DRY_RUN}" == "true" ]]; then
        echo "  [dry-run] register service client ${name} at ${IDENTITY_ADMIN_URL} and create Secret ${secret}"
        return 0
    fi
    manifest="$(IDENTITY_ADMIN_URL="${IDENTITY_ADMIN_URL}" IDENTITY_ADMIN_TOKEN="${IDENTITY_ADMIN_TOKEN}" \
        python3 - "${name}" "${NAMESPACE}" "${secret}" <<'PY'
import json, os, sys, urllib.error, urllib.request

name, namespace, secret = sys.argv[1:4]
base = os.environ["IDENTITY_ADMIN_URL"].rstrip("/") + "/api/v1/service-clients"
headers = {"Authorization": "Bearer " + os.environ["IDENTITY_ADMIN_TOKEN"], "Accept": "application/json",
           "Content-Type": "application/json"}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(req.full_url, code, f"redirect to {newurl} refused", headers, fp)


opener = urllib.request.build_opener(NoRedirect)


def call(method, url, body=None):
    """Sends one admin API request and returns its JSON answer; any failure stops the script."""
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with opener.open(req, timeout=30) as resp:
            return json.load(resp)
    except urllib.error.HTTPError as e:
        sys.exit(f"{method} {url}: HTTP {e.code} {e.read(512).decode(errors='replace')}")
    except (urllib.error.URLError, ValueError) as e:
        sys.exit(f"{method} {url}: {e}")


named = [c for c in call("GET", base) if c.get("name") == name]
if len(named) > 1:
    sys.exit(f"{len(named)} service clients are named {name}; remove the extra ones")
if named:
    client = call("POST", f"{base}/{named[0]['clientId']}/rotate-secret")
else:
    client = call("POST", base, {"name": name, "allowedAudiences": ["agent-sandbox", "agent-sandbox-admission"],
                                 "allowedScopes": ["identity.introspect"], "credentialSubjects": True,
                                 "authorizationDetailTypes": ["agent-sandbox-workload"]})
if not client.get("clientId") or not client.get("secret"):
    sys.exit("the identity provider returned no client credential")
print(json.dumps({"apiVersion": "v1", "kind": "Secret", "type": "Opaque",
                  "metadata": {"name": secret, "namespace": namespace,
                               "labels": {"app": "agent-sandbox", "component": "identity-client"}},
                  "stringData": {"client_id": client["clientId"], "client_secret": client["secret"]}}))
print(("rotated" if named else "registered") + " " + client["clientId"], file=sys.stderr)
PY
    )" || err "cannot register service client ${name} at ${IDENTITY_ADMIN_URL}"
    kubectl create -f - <<<"${manifest}" >/dev/null \
        || err "cannot create Secret ${NAMESPACE}/${secret}; run the installer again to register the control plane again"
    ok "identity client Secret ${secret} holds service client ${name}"
}

# ── Idempotency guard: skip when Sandbox is already installed ─────────────────
# Treat Sandbox as installed only when its controlplane Deployment is Ready, so
# a half-broken install is still repaired. FORCE_SANDBOX=1 overrides.
# CRDs are still applied: they are outside the Helm release, and a new CRD
# (SandboxPolicy) has to land on an already-Ready cluster.
# The public Ingress stays with the Helm release. This path does not rewrite it.
# A multi-cluster variable is a change to the release, so it also overrides.
validate_sandbox_guardrails
FORCE_SANDBOX="${FORCE_SANDBOX:-false}"
if [[ -n "${SANDBOX_CLUSTER_ID}${SANDBOX_CLUSTER_ROUTES}${SANDBOX_UPSTREAM_KEY_SRC_KUBECONFIG}${SANDBOX_UPSTREAM_KEY_SECRET}${SANDBOX_UPSTREAM_ONLY}${UPSTREAM_INGRESS_HOST}" ]]; then
    FORCE_SANDBOX=true
fi
if command -v kubectl >/dev/null 2>&1 \
   && [[ "${FORCE_SANDBOX}" != "1" && "${FORCE_SANDBOX}" != "true" && "${DRY_RUN}" != "true" ]]; then
    DEPLOY_STATE="$(kubectl -n "${NAMESPACE}" get deploy agent-sandbox-controlplane \
        -o jsonpath='{.metadata.labels.app\.kubernetes\.io/managed-by}|{.metadata.labels.app\.kubernetes\.io/instance}|{.spec.replicas}|{.status.readyReplicas}' \
        2>/dev/null || true)"
    IFS='|' read -r MANAGED_BY INSTANCE DESIRED READY_REPLICAS <<<"${DEPLOY_STATE}"
    if [[ "${MANAGED_BY}" == "Helm" \
       && "${INSTANCE}" == "${RELEASE}" \
       && "${DESIRED}" =~ ^[1-9][0-9]*$ \
       && "${READY_REPLICAS}" == "${DESIRED}" ]]; then
        ok "Sandbox Helm release ${RELEASE} is fully ready in ${NAMESPACE} — applying CRDs, then skipping the rest (set FORCE_SANDBOX=1 to reinstall)"
        section "CRDs"
        ensure_crds
        section "Sandbox Pod guardrails"
        ensure_sandbox_guardrails
        section "Router Ingress"
        apply_router_ingress
        exit 0
    fi
fi

# ── Step 0: Preflight ─────────────────────────────────────────────────────────
section "Step 0: Preflight"
command -v kubectl >/dev/null || err "kubectl not found"
if [[ "${DRY_RUN}" != "true" ]]; then
    command -v openssl >/dev/null || err "openssl not found"
    command -v curl    >/dev/null || err "curl not found (needed to auto-install helm)"
fi
ensure_helm
kubectl cluster-info >/dev/null 2>&1 || err "kubectl cannot reach cluster, check kubeconfig/context"
resolve_egress_llm_hosts

CTX="$(kubectl config current-context 2>/dev/null || echo '<unknown>')"

# The extra CA ConfigMap is mounted from each sandbox's own namespace. Check it
# here rather than let the first sandbox sit in ContainerCreating.
if [[ -n "${SANDBOX_EXTRA_CA_CONFIGMAP}" ]]; then
    IFS=',' read -r -a EXTRA_CA_NS_LIST <<<"${SANDBOX_EXTRA_CA_NAMESPACES}"
    for ca_ns in "${EXTRA_CA_NS_LIST[@]}"; do
        ca_ns="${ca_ns// /}"
        [[ -n "${ca_ns}" ]] || continue
        if [[ "${DRY_RUN}" == "true" ]]; then
            log "dry-run: would check ConfigMap ${ca_ns}/${SANDBOX_EXTRA_CA_CONFIGMAP} holds a PEM certificate"
            continue
        fi
        CA_DATA="$(kubectl -n "${ca_ns}" get configmap "${SANDBOX_EXTRA_CA_CONFIGMAP}" -o jsonpath='{.data}' 2>/dev/null)" \
            || err "SANDBOX_EXTRA_CA_CONFIGMAP=${SANDBOX_EXTRA_CA_CONFIGMAP} not found in namespace ${ca_ns}; create it (kubectl -n ${ca_ns} create configmap ${SANDBOX_EXTRA_CA_CONFIGMAP} --from-file=ca.crt=<your-ca.pem>) or fix SANDBOX_EXTRA_CA_NAMESPACES"
        [[ "${CA_DATA}" == *"BEGIN CERTIFICATE"* ]] \
            || err "ConfigMap ${ca_ns}/${SANDBOX_EXTRA_CA_CONFIGMAP} holds no PEM certificate; sandboxes would fail to start"
        ok "extra CA ConfigMap ${ca_ns}/${SANDBOX_EXTRA_CA_CONFIGMAP} present"
    done
fi

# Fail-fast if the namespace already has a controlplane Deployment that is NOT helm-managed.
# This catches the case where a user previously ran "kubectl apply -f deploy/k8s/controlplane.yaml"
# (flat manifest path) — that path pins a nodeSelector that breaks scheduling on clusters
# without the profile's configured node label.
if [[ "${DRY_RUN}" != "true" ]] && kubectl -n "${NAMESPACE}" get deploy agent-sandbox-controlplane >/dev/null 2>&1; then
    MANAGER="$(kubectl -n "${NAMESPACE}" get deploy agent-sandbox-controlplane \
                 -o jsonpath='{.metadata.labels.app\.kubernetes\.io/managed-by}' 2>/dev/null)"
    INSTANCE="$(kubectl -n "${NAMESPACE}" get deploy agent-sandbox-controlplane \
                  -o jsonpath='{.metadata.labels.app\.kubernetes\.io/instance}' 2>/dev/null)"
    if [[ "${MANAGER}" != "Helm" ]]; then
        warn "found agent-sandbox-controlplane Deployment NOT managed by Helm (managed-by='${MANAGER:-<none>}')"
        warn "this was likely created via 'kubectl apply -f deploy/k8s/controlplane.yaml' (flat manifest)"
        warn "the flat manifest pins a nodeSelector that breaks new clusters"
        err  "clean up first: kubectl -n ${NAMESPACE} delete deploy,svc,sa,role,rolebinding -l 'app=agent-sandbox-controlplane' && kubectl delete clusterrole,clusterrolebinding agent-sandbox-controlplane"
    elif [[ -n "${INSTANCE}" && "${INSTANCE}" != "${RELEASE}" ]]; then
        err "controlplane Deployment owned by Helm release '${INSTANCE}', not '${RELEASE}'; either set RELEASE=${INSTANCE} or remove the conflicting release"
    fi
fi

log "Cluster context: ${CTX}"
log "Namespace:       ${NAMESPACE}"
log "Release:         ${RELEASE}"
log "Image:           ${CONTROLPLANE_REPOSITORY}:${CONTROLPLANE_TAG}"
log "Envd injector:   ${ENVD_INJECTOR_IMAGE}"
log "Envd keys:       ${ENVD_KEY_SOURCE}"
log "Egress LLM hosts: ${SANDBOX_EGRESS_LLM_HOSTS:-<none>}"
log "Dry-run:         ${DRY_RUN}"

# ── Step 1: CRDs ──────────────────────────────────────────────────────────────
section "Step 1: Apply CRDs"
ensure_crds
section "Step 1b: Sandbox Pod guardrails"
ensure_sandbox_guardrails

# ── Step 2: Namespace ─────────────────────────────────────────────────────────
section "Step 2: Namespace"
if [[ "${DRY_RUN}" != "true" ]] && kubectl get ns "${NAMESPACE}" >/dev/null 2>&1; then
    ok "Namespace ${NAMESPACE} already exists"
else
    run "kubectl apply -f \"${NAMESPACE_YAML}\""
fi

# ── Step 3: envd-router-identity Secret ───────────────────────────────────────
section "Step 3: envd-router-identity Secret"
SECRET_EXISTS=false
if [[ "${DRY_RUN}" != "true" ]] && kubectl -n "${NAMESPACE}" get secret envd-router-identity >/dev/null 2>&1; then
    SECRET_EXISTS=true
fi

case "${ENVD_KEY_SOURCE}" in
    skip)
        if [[ "${SECRET_EXISTS}" == "true" ]]; then
            ok "envd-router-identity exists, skip"
        else
            warn "envd-router-identity missing and ENVD_KEY_SOURCE=skip — controlplane may degrade"
        fi
        ;;
    copy)
        [[ -n "${ENVD_KEY_SRC_KUBECONFIG}" ]] || err "ENVD_KEY_SOURCE=copy requires ENVD_KEY_SRC_KUBECONFIG"
        [[ -r "${ENVD_KEY_SRC_KUBECONFIG}" ]] || err "ENVD_KEY_SRC_KUBECONFIG=${ENVD_KEY_SRC_KUBECONFIG} not readable"
        TMP_SECRET="$(mktemp /tmp/envd-router-identity.XXXXXX.yaml)"
        # Strip cluster-bound fields so the manifest is portable
        kubectl --kubeconfig="${ENVD_KEY_SRC_KUBECONFIG}" \
            -n "${ENVD_KEY_SRC_NAMESPACE}" \
            get secret envd-router-identity -o yaml \
            | python3 -c "
import sys, yaml
d = yaml.safe_load(sys.stdin)
m = d.get('metadata', {})
for k in ('resourceVersion','uid','creationTimestamp','managedFields','ownerReferences'):
    m.pop(k, None)
m['namespace'] = '${NAMESPACE}'
print(yaml.safe_dump(d))
" > "${TMP_SECRET}" || err "failed to read source secret"
        run "kubectl apply -f \"${TMP_SECRET}\""
        rm -f "${TMP_SECRET}"
        ok "envd-router-identity copied from ${ENVD_KEY_SRC_KUBECONFIG}"
        ;;
    regen)
        if [[ "${SECRET_EXISTS}" == "true" ]]; then
            ok "envd-router-identity exists, regen skipped (delete it first to rotate)"
        elif [[ "${DRY_RUN}" == "true" ]]; then
            echo "  [dry-run] create secret envd-router-identity (RSA material not generated)"
        else
            TMP_PRIV="$(mktemp /tmp/envd-priv.XXXXXX.pem)"
            TMP_PUB="$(mktemp  /tmp/envd-pub.XXXXXX.pem)"
            # Either PEM encoding is fine: router/jwt.go reads PKCS#1 (BEGIN RSA
            # PRIVATE KEY, OpenSSL 1.x) and PKCS#8 (BEGIN PRIVATE KEY, the
            # OpenSSL 3.x default), so no conversion is needed here.
            openssl genrsa -out "${TMP_PRIV}" 2048 >/dev/null 2>&1
            openssl rsa -in "${TMP_PRIV}" -pubout -out "${TMP_PUB}" >/dev/null 2>&1
            kubectl -n "${NAMESPACE}" create secret generic envd-router-identity \
                --from-file=private.pem="${TMP_PRIV}" \
                --from-file=public.pem="${TMP_PUB}" \
                --dry-run=client -o yaml \
                | kubectl label --local -f - app=agent-sandbox component=router --dry-run=client -o yaml \
                | kubectl apply -f -
            rm -f "${TMP_PRIV}" "${TMP_PUB}"
            ok "envd-router-identity created (regen)"
        fi
        ;;
    *)
        err "unknown ENVD_KEY_SOURCE=${ENVD_KEY_SOURCE} (use regen|copy|skip)"
        ;;
esac

# Remote cluster: only the public half of the managing Router's key pair is copied.
if [[ -n "${SANDBOX_UPSTREAM_KEY_SRC_KUBECONFIG}" ]]; then
    UPSTREAM_PUB_B64="$(kubectl --kubeconfig="${SANDBOX_UPSTREAM_KEY_SRC_KUBECONFIG}" \
        -n "${SANDBOX_UPSTREAM_KEY_SRC_NAMESPACE}" \
        get secret envd-router-identity -o jsonpath='{.data.public\.pem}')" \
        || err "cannot read envd-router-identity from ${SANDBOX_UPSTREAM_KEY_SRC_KUBECONFIG}"
    TMP_UPSTREAM_PUB="$(mktemp /tmp/envd-upstream-pub.XXXXXX.pem)"
    printf '%s' "${UPSTREAM_PUB_B64}" | base64 -d > "${TMP_UPSTREAM_PUB}" 2>/dev/null || true
    grep -q 'BEGIN PUBLIC KEY' "${TMP_UPSTREAM_PUB}" \
        || { rm -f "${TMP_UPSTREAM_PUB}"; err "envd-router-identity in ${SANDBOX_UPSTREAM_KEY_SRC_KUBECONFIG} holds no public.pem"; }
    if [[ "${DRY_RUN}" == "true" ]]; then
        echo "  [dry-run] create secret ${SANDBOX_UPSTREAM_KEY_SECRET} (public.pem of the managing Router)"
    else
        kubectl -n "${NAMESPACE}" create secret generic "${SANDBOX_UPSTREAM_KEY_SECRET}" \
            --from-file=public.pem="${TMP_UPSTREAM_PUB}" \
            --dry-run=client -o yaml \
            | kubectl label --local -f - app=agent-sandbox component=router --dry-run=client -o yaml \
            | kubectl apply -f -
    fi
    rm -f "${TMP_UPSTREAM_PUB}"
    ok "${SANDBOX_UPSTREAM_KEY_SECRET} holds the managing Router public key"
fi

# ── Step 3c: identity client Secret ───────────────────────────────────────────
section "Step 3c: identity client Secret"
ensure_identity_client

# ── Step 4: Helm install ──────────────────────────────────────────────────────
section "Step 4: Helm install/upgrade"
VALUES_FILE="$(mktemp /tmp/agent-sandbox-values.XXXXXX.json)"
chmod 600 "${VALUES_FILE}"
EGRESS_ENABLED_FOR_VALUES="${EGRESS_ENABLED}" \
EGRESS_CIDRS_FOR_VALUES="${EGRESS_EXTRA_BLOCKED_CIDRS}" \
INGRESS_CIDRS_FOR_VALUES="${CONTROLPLANE_INGRESS_CIDRS}" \
CLUSTER_ROUTES_FOR_VALUES="${SANDBOX_CLUSTER_ROUTES}" \
GRANT_SECRET_FOR_VALUES="${SANDBOX_GRANT_SECRET}" \
GRANT_ACCOUNTS_FOR_VALUES="${GRANT_ALLOWED_SERVICEACCOUNTS}" \
python3 - "${VALUES_FILE}" <<'PY'
import ipaddress
import json
import os
import sys

enabled = os.environ["EGRESS_ENABLED_FOR_VALUES"].lower() == "true"
cidrs = ",".join(item.strip() for item in os.environ["EGRESS_CIDRS_FOR_VALUES"].split(",") if item.strip())
values = {"egress": {"enabled": enabled, "extraBlockedCIDRs": cidrs}}
ingress = [item.strip() for item in os.environ["INGRESS_CIDRS_FOR_VALUES"].split(",") if item.strip()]
for item in ingress:
    try:
        ipaddress.ip_network(item, strict=True)
    except ValueError as exc:
        sys.exit(f"CONTROLPLANE_INGRESS_CIDRS: {item!r} is not a CIDR: {exc}")
# Unset leaves the chart default (pods only). This installer does not reuse the
# release's values, so a re-run must name them again.
if ingress:
    values["controlplane"] = {"networkPolicy": {"extraIngressCIDRs": ingress}}
# The routes go through the values file because --set splits on commas.
routes = os.environ["CLUSTER_ROUTES_FOR_VALUES"].strip()
if routes:
    values["router"] = {"config": {"clusterRoutes": routes}}
# The chart has no grant fields; the grant env goes through controlplane.extraEnv.
grant_env = []
grant_secret = os.environ["GRANT_SECRET_FOR_VALUES"].strip()
if grant_secret:
    for name, key in (("GRANT_DATA_KEY", "data-key"), ("GRANT_JWKS", "jwks")):
        grant_env.append({"name": name, "valueFrom": {"secretKeyRef": {"name": grant_secret, "key": key}}})
grant_accounts = os.environ["GRANT_ACCOUNTS_FOR_VALUES"].strip()
if grant_accounts:
    grant_env.append({"name": "GRANT_ALLOWED_SERVICEACCOUNTS", "value": grant_accounts})
if grant_env:
    values.setdefault("controlplane", {})["extraEnv"] = grant_env
with open(sys.argv[1], "w", encoding="utf-8") as f:
    json.dump(values, f)
PY
trap 'rm -f "${VALUES_FILE:-}"' EXIT

# The public Ingress is part of the release. Ask for the host before helm runs
# so the host is rendered with the release.
prompt_ingress_host
keep_helm_public_ingress
validate_ingress_host

# Build helm --set args
HELM_ARGS=(
    upgrade --install "${RELEASE}" "${CHART_DIR}"
    --namespace "${NAMESPACE}"
    --values "${VALUES_FILE}"
    --set "controlplane.image.repository=${CONTROLPLANE_REPOSITORY}"
    --set "controlplane.image.tag=${CONTROLPLANE_TAG}"
    --set "controlplane.config.envdInjectorImage=${ENVD_INJECTOR_IMAGE}"
)
[[ -n "${IMAGE_PULL_SECRET}"   ]] && HELM_ARGS+=( --set "imagePullSecrets[0].name=${IMAGE_PULL_SECRET}" )
[[ -n "${SANDBOX_EXTRA_CA_CONFIGMAP}" ]] && HELM_ARGS+=(
    --set-string "controlplane.config.sandboxExtraCAConfigMap=${SANDBOX_EXTRA_CA_CONFIGMAP}"
)
[[ "${SANDBOX_EXTRA_CA_REQUIRED}" == "true" ]] && HELM_ARGS+=(
    --set "controlplane.config.sandboxExtraCARequired=true"
)
[[ -n "${SANDBOX_NODE_SELECTOR:-}" ]] && HELM_ARGS+=(
    --set-string "controlplane.config.sandboxNodeSelector=${SANDBOX_NODE_SELECTOR}"
)
if [[ -n "${SANDBOX_CONTROLPLANE_NODE_SELECTOR:-}" ]]; then
    if [[ "${SANDBOX_CONTROLPLANE_NODE_SELECTOR}" != *=* ]]; then
        err "SANDBOX_CONTROLPLANE_NODE_SELECTOR must use key=value syntax"
        exit 2
    fi
    CONTROLPLANE_SELECTOR_KEY="${SANDBOX_CONTROLPLANE_NODE_SELECTOR%%=*}"
    CONTROLPLANE_SELECTOR_VALUE="${SANDBOX_CONTROLPLANE_NODE_SELECTOR#*=}"
    CONTROLPLANE_SELECTOR_KEY="${CONTROLPLANE_SELECTOR_KEY//./\\.}"
    HELM_ARGS+=(
        --set-string "controlplane.nodeSelector.${CONTROLPLANE_SELECTOR_KEY}=${CONTROLPLANE_SELECTOR_VALUE}"
    )
fi

# ── Authentication posture (must be an explicit choice) ───────────────────────
#
# With auth disabled the Router and Workload Manager register no auth middleware
# at all, so anyone who can reach them can create sandboxes and execute code
# inside them. The control plane refuses to start in that state unless the risk is
# acknowledged, and this installer will not pick a side on the operator's behalf.
if [[ -n "${RBAC_SUBJECT_PREFIX:-}" ]]; then
    HELM_ARGS+=( --set-string "controlplane.config.rbac.subjectPrefix=${RBAC_SUBJECT_PREFIX}" )
fi
[[ "${ENABLE_WORKSPACE_SAR:-false}" == "true" ]] && HELM_ARGS+=( --set "controlplane.config.rbac.workspaceSAR=true" )
[[ "${ENABLE_WORKLOAD_ASSERTION:-false}" == "true" ]] && HELM_ARGS+=( --set "controlplane.config.identity.attestWorkloads=true" )
[[ -n "${IDENTITY_CLIENT_SECRET_NAME}" ]] && HELM_ARGS+=( --set-string "controlplane.config.identity.clientSecret=${IDENTITY_CLIENT_SECRET_NAME}" )
[[ -n "${SANDBOX_CLUSTER_ID}" ]] && HELM_ARGS+=( --set-string "router.config.clusterId=${SANDBOX_CLUSTER_ID}" )
[[ -n "${NAMESPACE_SELECTOR}" ]] && HELM_ARGS+=( --set-string "router.config.namespaceSelector=${NAMESPACE_SELECTOR//,/\\,}" )
[[ -n "${SANDBOX_EGRESS_LLM_HOSTS}" ]] && HELM_ARGS+=( --set-string "controlplane.config.egressLlmHosts=${SANDBOX_EGRESS_LLM_HOSTS//,/\\,}" )
[[ -n "${E2B_LABEL_KEY_PREFIXES}" ]] && HELM_ARGS+=( --set-string "controlplane.config.e2bLabelKeyPrefixes=${E2B_LABEL_KEY_PREFIXES//,/\\,}" )
[[ -n "${E2B_OWNER_POLICY_CONFIGMAP}" ]] && HELM_ARGS+=( --set-string "controlplane.config.identity.ownerPolicyConfigMap=${E2B_OWNER_POLICY_CONFIGMAP}" )
if [[ -n "${CONTROLPLANE_REPLICAS}" ]]; then
    [[ "${CONTROLPLANE_REPLICAS}" =~ ^[1-9][0-9]*$ ]] \
        || err "CONTROLPLANE_REPLICAS must be a positive integer, got ${CONTROLPLANE_REPLICAS}"
    HELM_ARGS+=( --set "controlplane.replicas=${CONTROLPLANE_REPLICAS}" )
fi
[[ -n "${CONTROLPLANE_CA_CONFIGMAP}" ]] && HELM_ARGS+=( --set-string "controlplane.caBundleConfigMap=${CONTROLPLANE_CA_CONFIGMAP}" )
[[ -n "${SANDBOX_UPSTREAM_KEY_SECRET}" ]] && HELM_ARGS+=( --set-string "router.config.upstreamPublicKeySecret=${SANDBOX_UPSTREAM_KEY_SECRET}" )
[[ -n "${SANDBOX_UPSTREAM_ONLY}" ]] && HELM_ARGS+=( --set-string "router.config.upstreamOnly=${SANDBOX_UPSTREAM_ONLY}" )
if [[ -n "${UPSTREAM_INGRESS_HOST}" ]]; then
    HELM_ARGS+=(
        --set "router.upstreamIngress.enabled=true"
        --set-string "router.upstreamIngress.host=${UPSTREAM_INGRESS_HOST}"
        --set-string "router.upstreamIngress.className=${INGRESS_CLASS}"
    )
    [[ "${UPSTREAM_INGRESS_INVOCATIONS}" == "true" ]] && HELM_ARGS+=( --set "router.upstreamIngress.invocations=true" )
fi
if [[ -n "${IDENTITY_INTROSPECT_URL:-}" ]]; then
    HELM_ARGS+=(
        --set "router.config.enableAuth=true"
        --set "workloadmanager.config.enableAuth=true"
        --set "controlplane.config.identity.introspectUrl=${IDENTITY_INTROSPECT_URL}"
    )
    if [[ -n "${IDENTITY_TOKEN_URL:-}" ]]; then
        HELM_ARGS+=( --set "controlplane.config.identity.tokenUrl=${IDENTITY_TOKEN_URL}" )
    fi
    ok "authentication ENABLED against ${IDENTITY_INTROSPECT_URL}"
elif [[ "${ALLOW_INSECURE_NO_AUTH:-false}" == "true" ]]; then
    HELM_ARGS+=( --set "security.allowInsecureNoAuth=true" )
    warn "authentication DISABLED (ALLOW_INSECURE_NO_AUTH=true)."
    warn "Any client that can reach the Router can create sandboxes and run code in them."
    warn "Use this only on an isolated development cluster."
else
    err "refusing to install without an explicit authentication choice.
    Either enable authentication:
        IDENTITY_INTROSPECT_URL=https://<identity>/oauth/introspect $0
    or acknowledge an unauthenticated development install:
        ALLOW_INSECURE_NO_AUTH=true $0
    See the 'Production hardening' section of sandbox/README.md."
fi

if [[ -n "${INGRESS_HOST}" ]]; then
    HELM_ARGS+=(
        --set "router.publicIngress.enabled=true"
        --set-string "router.publicIngress.className=${INGRESS_CLASS}"
        --set-string "router.publicIngress.hosts[0]=${INGRESS_HOST}"
    )
    # The chart refuses public /v1 paths without caller auth and a namespace selector.
    # /v1/namespaces/ is served by router.ingress on the same host.
    public_paths="/sandboxes,/v2/sandboxes,/ext/v1/sandboxes,/ext/v1/keys,/files,/ext/v1/files,/process.Process,/filesystem.Filesystem"
    if router_ingress_enabled; then
        public_paths+=",/ext/v1/templates,/v1/templates"
        HELM_ARGS+=(
            --set "router.ingress.enabled=true"
            --set-string "router.ingress.className=${INGRESS_CLASS}"
            --set-string "router.ingress.host=${INGRESS_HOST}"
        )
        for annotation in "${ROUTER_INGRESS_ANNOTATIONS[@]}"; do
            HELM_ARGS+=( --set-string "router.ingress.annotations.${annotation%%=*}=${annotation#*=}" )
        done
    else
        warn "the public Ingress serves the E2B routes only; /ext/v1/templates and /v1/namespaces/ need IDENTITY_INTROSPECT_URL and NAMESPACE_SELECTOR"
    fi
    HELM_ARGS+=( --set "router.publicIngress.paths={${public_paths}}" )
    # An Ingress created by an older installer has no Helm ownership. Adopt it
    # before upgrade, or Helm refuses to take an object it did not create.
    if [[ "${DRY_RUN}" != "true" ]] && kubectl -n "${NAMESPACE}" get ingress agent-sandbox-public >/dev/null 2>&1; then
        MANAGED_INGRESS="$(kubectl -n "${NAMESPACE}" get ingress agent-sandbox-public -o jsonpath='{.metadata.labels.app\.kubernetes\.io/managed-by}' 2>/dev/null || true)"
        if [[ "${MANAGED_INGRESS}" != "Helm" ]]; then
            kubectl -n "${NAMESPACE}" annotate ingress agent-sandbox-public \
                meta.helm.sh/release-name="${RELEASE}" \
                meta.helm.sh/release-namespace="${NAMESPACE}" --overwrite
            kubectl -n "${NAMESPACE}" label ingress agent-sandbox-public \
                app.kubernetes.io/managed-by=Helm --overwrite
            ok "adopted existing router Ingress into Helm release ${RELEASE}"
        fi
    fi
fi

# Run helm with retries. Output is teed to a log so the real helm exit code is
# read from PIPESTATUS (independent of pipefail / a broken downstream pipe),
# and the log can be dumped for diagnosis on final failure.
helm_install() {
    local attempt=1 max="${HELM_MAX_ATTEMPTS:-3}" rc=0 logf
    logf="$(mktemp /tmp/helm-install.XXXXXX.log)"
    while (( attempt <= max )); do
        set +e +o pipefail
        helm "${HELM_ARGS[@]}" 2>&1 | tee "${logf}"
        rc=${PIPESTATUS[0]}
        set -e -o pipefail
        if [[ ${rc} -eq 0 ]]; then
            rm -f "${logf}"
            return 0
        fi
        warn "helm attempt ${attempt}/${max} failed (rc=${rc})"
        (( attempt < max )) && { warn "retrying in 5s ..."; sleep 5; }
        attempt=$(( attempt + 1 ))
    done
    warn "helm install failed after ${max} attempt(s) — last output:"
    tail -40 "${logf}" 2>/dev/null | sed 's/^/    /' || true
    rm -f "${logf}"
    return 1
}

if [[ "${DRY_RUN}" == "true" ]]; then
    echo "  [dry-run] helm ${HELM_ARGS[*]}"
else
    helm_install || err "helm upgrade/install failed; see error above"
fi
ok "Helm release ${RELEASE} applied"

# Verify controlplane resources actually rendered (catches silent chart-template issues)
if [[ "${DRY_RUN}" != "true" ]]; then
    if ! kubectl -n "${NAMESPACE}" get deploy agent-sandbox-controlplane >/dev/null 2>&1; then
        warn "agent-sandbox-controlplane Deployment NOT found after helm install — chart may not have rendered"
        log  "current helm release values:"
        helm -n "${NAMESPACE}" get values "${RELEASE}" 2>&1 | sed 's/^/    /'
        err  "controlplane missing — verify controlplane.enabled=true was propagated"
    fi
    if ! kubectl -n "${NAMESPACE}" get svc workloadmanager >/dev/null 2>&1; then
        err "workloadmanager Service NOT found after helm install"
    fi
    if ! kubectl -n "${NAMESPACE}" get svc agent-sandbox-router >/dev/null 2>&1; then
        err "agent-sandbox-router Service NOT found after helm install"
    fi
    ok "controlplane Deployment + Services confirmed"
fi

# Dump diagnostic info for a failed rollout: recent events, pod status
diagnose_ns() {
    warn "── Diagnostic dump for ns=${NAMESPACE} ──"
    kubectl -n "${NAMESPACE}" get pods -o wide  2>&1 | sed 's/^/  pods:  /'
    kubectl -n "${NAMESPACE}" get events --sort-by=.lastTimestamp 2>&1 \
        | tail -20 | sed 's/^/  evt:   /'
}

# ── Step 5: Wait for readiness ────────────────────────────────────────────────
section "Step 5: Wait for readiness"
if [[ "${DRY_RUN}" == "true" ]]; then
    echo "  [dry-run] skip rollout wait"
else
    log "controlplane rollout ..."
    if ! kubectl -n "${NAMESPACE}" rollout status deploy/agent-sandbox-controlplane --timeout=300s; then
        diagnose_ns
        err "controlplane not Ready in 5m — see diagnostic dump above"
    fi
    ok "all workloads Ready"
fi

# ── Step 6: Smoke test ────────────────────────────────────────────────────────
section "Step 6: Smoke test"
if [[ "${DRY_RUN}" == "true" ]]; then
    echo "  [dry-run] skip smoke test"
else
    set +e
    SMOKE="$(kubectl -n "${NAMESPACE}" run smoke-$$ --rm -i --restart=Never \
        --image=curlimages/curl:latest@sha256:7c12af72ceb38b7432ab85e1a265cff6ae58e06f95539d539b654f2cfa64bb13 --timeout=30s -- \
        curl -sf -m 5 http://workloadmanager:8080/healthz 2>&1)"
    RC=$?
    set -e
    if [[ ${RC} -eq 0 ]]; then
        ok "workloadmanager:8080/healthz reachable: ${SMOKE}"
    else
        warn "smoke test rc=${RC} — check: kubectl -n ${NAMESPACE} logs deploy/agent-sandbox-controlplane"
    fi
fi

# ── Step 7: RuntimeClass kata-qemu (optional) ─────────────────────────────────
section "Step 7: RuntimeClass kata-qemu (optional)"
RUNTIMECLASS_YAML="${DEPLOY_DIR}/k8s/kata/runtimeclass.yaml"
if [[ "${INSTALL_RUNTIMECLASS}" == "true" ]]; then
    [[ -f "${RUNTIMECLASS_YAML}" ]] || err "missing ${RUNTIMECLASS_YAML}"
    run "kubectl apply -f \"${RUNTIMECLASS_YAML}\""
    ok "RuntimeClass kata-qemu applied (worker nodes still need: bash ${SCRIPT_DIR}/install-kata.sh)"
else
    log "skipped (INSTALL_RUNTIMECLASS=false)"
fi

# ── Step 8: Router Ingress (optional) ─────────────────────────────────────────
section "Step 8: Router Ingress (optional)"
apply_router_ingress

# ── Step 9: Default CodeInterpreter templates (optional) ──────────────────────
section "Step 9: Default CodeInterpreter templates (optional)"
case "${TEMPLATES_VARIANT}" in
    default) TEMPLATES_YAML="${DEPLOY_DIR}/examples/default-templates.yaml" ;;
    kata)    TEMPLATES_YAML="${DEPLOY_DIR}/examples/default-templates.yaml" ;;
    *)       err "unknown TEMPLATES_VARIANT=${TEMPLATES_VARIANT} (use default|kata)" ;;
esac
if [[ "${INSTALL_DEFAULT_TEMPLATES}" == "true" ]]; then
    [[ -f "${TEMPLATES_YAML}" ]] || err "missing ${TEMPLATES_YAML}"
    run "kubectl apply -f \"${TEMPLATES_YAML}\""
    ok "Default CodeInterpreter templates applied (variant=${TEMPLATES_VARIANT})"
else
    log "skipped (INSTALL_DEFAULT_TEMPLATES=false)"
fi

# ── Done ──────────────────────────────────────────────────────────────────────
section "Install complete"
if [[ -n "${INGRESS_HOST}" ]]; then
    INGRESS_SUMMARY="router Ingress https://${INGRESS_HOST}/sandboxes"
else
    INGRESS_SUMMARY="router Ingress not created (INGRESS_HOST unset)"
fi
cat <<EOF

  Resources installed:
    - 7 CRDs (sandboxes / sandboxclaims / sandboxtemplates / sandboxwarmpools / codeinterpreters / clustersandboxpolicies / sandboxpolicies)
    - Namespace ${NAMESPACE}
    - ValidatingAdmissionPolicy sandbox-pod-guardrails (INSTALL_SANDBOX_GUARDRAILS=${INSTALL_SANDBOX_GUARDRAILS}; ConfigMap and binding kept when present)
    - Secret envd-router-identity (mode=${ENVD_KEY_SOURCE})
    - Helm release ${RELEASE}:
        Deployment   agent-sandbox-controlplane
        Service      workloadmanager:8080
        Service      agent-sandbox-router:8080
    - RuntimeClass kata-qemu     (INSTALL_RUNTIMECLASS=${INSTALL_RUNTIMECLASS})
    - ${INGRESS_SUMMARY}
    - Default templates          (INSTALL_DEFAULT_TEMPLATES=${INSTALL_DEFAULT_TEMPLATES}, variant=${TEMPLATES_VARIANT})

  Notes:
    - Kata RuntimeClass alone is harmless; runtime binaries still require: sudo bash ${SCRIPT_DIR}/install-kata.sh (per worker node)
    - The public Ingress is part of the Helm release. Paths come from router.publicIngress in the chart. Leave INGRESS_HOST unset to keep an existing Helm-owned Ingress; set it to publish one.

  Uninstall:
    DELETE_CRDS=true bash ${SCRIPT_DIR}/uninstall.sh
EOF
