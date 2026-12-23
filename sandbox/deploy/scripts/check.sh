#!/bin/bash
# SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
# SPDX-License-Identifier: Apache-2.0

# check.sh — Read-only health verification for the agent-sandbox install.
#
# Verifies that an agent-sandbox deployment matches the reference shape running
# on the the cluster: 7 CRDs Established, 1 Helm release, controlplane Ready,
# two Services with endpoints, envd-router-identity Secret with the right keys,
# and live /healthz probes returning 200.
#
# This script does NOT modify any resource. Run it after install.sh on a new
# cluster (or any time, as a smoke test) to confirm everything is wired.
#
# Usage:
#   ./check.sh                        # default ns=agent-sandbox-system, release=agent-sandbox
#   NAMESPACE=foo RELEASE=bar ./check.sh
#   SKIP_HEALTHZ=true ./check.sh      # skip in-cluster /healthz curl probes
#
# Exit codes:
#   0 — all PASS
#   1 — at least one FAIL
#   2 — only WARNs (e.g. no CodeInterpreter CR yet)

set -uo pipefail

NAMESPACE="${NAMESPACE:-agent-sandbox-system}"
RELEASE="${RELEASE:-agent-sandbox}"
SKIP_HEALTHZ="${SKIP_HEALTHZ:-false}"
GUARDRAILS_POLICY="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/k8s/admission/sandbox-pod-guardrails.yaml"

GREEN='\033[0;32m'; RED='\033[0;31m'; YELLOW='\033[1;33m'; CYAN='\033[0;36m'; NC='\033[0m'
PASS_CNT=0; FAIL_CNT=0; WARN_CNT=0

# Output helpers — keep each line aligned for easy scanning
pass()  { printf "  ${GREEN}[PASS]${NC} %-55s %s\n" "$1" "${2:-}"; PASS_CNT=$((PASS_CNT+1)); }
fail()  { printf "  ${RED}[FAIL]${NC} %-55s %s\n" "$1" "${2:-}"; FAIL_CNT=$((FAIL_CNT+1)); }
warn_() { printf "  ${YELLOW}[WARN]${NC} %-55s %s\n" "$1" "${2:-}"; WARN_CNT=$((WARN_CNT+1)); }
section() { printf "\n${CYAN}── %s ──${NC}\n" "$1"; }

# Run kubectl with namespace, suppressing not-found noise — caller decides on emptiness
kget() { kubectl -n "${NAMESPACE}" "$@" 2>/dev/null; }

# ── Preflight ─────────────────────────────────────────────────────────────────
section "Preflight"
command -v kubectl >/dev/null 2>&1 \
    && pass "kubectl on PATH" "$(kubectl version --client -o yaml 2>/dev/null | grep gitVersion | head -1 | awk '{print $2}')" \
    || { fail "kubectl missing"; exit 1; }

CTX="$(kubectl config current-context 2>/dev/null || echo '<unknown>')"
pass "cluster context" "${CTX}"

kubectl cluster-info >/dev/null 2>&1 \
    && pass "cluster reachable" \
    || { fail "kubectl cannot reach cluster"; exit 1; }

# ── 1. CRDs (7 expected, Established) ─────────────────────────────────────────
section "1. CRDs"
for c in sandboxes.agents.x-k8s.io \
         sandboxclaims.extensions.agents.x-k8s.io \
         sandboxtemplates.extensions.agents.x-k8s.io \
         sandboxwarmpools.extensions.agents.x-k8s.io \
         codeinterpreters.runtime.agent-sandbox.io \
         clustersandboxpolicies.runtime.agent-sandbox.io \
         sandboxpolicies.runtime.agent-sandbox.io; do
    cond="$(kubectl get crd "$c" -o jsonpath='{.status.conditions[?(@.type=="Established")].status}' 2>/dev/null)"
    if [[ "${cond}" == "True" ]]; then
        pass "CRD ${c}"
    else
        fail "CRD ${c}" "missing or not Established"
    fi
done

# ── 2. Namespace ──────────────────────────────────────────────────────────────
section "2. Namespace"
NS_PHASE="$(kubectl get ns "${NAMESPACE}" -o jsonpath='{.status.phase}' 2>/dev/null)"
[[ "${NS_PHASE}" == "Active" ]] \
    && pass "ns ${NAMESPACE} Active" \
    || fail "ns ${NAMESPACE}" "phase=${NS_PHASE:-<not found>}"

# ── 3. Helm release ───────────────────────────────────────────────────────────
section "3. Helm release"
# Detect helm via release Secret rather than depending on helm CLI being installed
HELM_REV="$(kget get secret -l "owner=helm,name=${RELEASE}" --sort-by=.metadata.creationTimestamp \
              -o jsonpath='{.items[-1:].metadata.labels.version}' 2>/dev/null)"
HELM_STATUS="$(kget get secret -l "owner=helm,name=${RELEASE}" --sort-by=.metadata.creationTimestamp \
                  -o jsonpath='{.items[-1:].metadata.labels.status}' 2>/dev/null)"
if [[ -n "${HELM_REV}" ]]; then
    if [[ "${HELM_STATUS}" == "deployed" ]]; then
        pass "helm release ${RELEASE}" "revision=${HELM_REV} status=deployed"
    else
        fail "helm release ${RELEASE}" "revision=${HELM_REV} status=${HELM_STATUS} (expected deployed)"
    fi
else
    fail "helm release ${RELEASE}" "no helm release Secret found in ns; was this installed via 'kubectl apply' instead of helm?"
fi

# ── 4. Workloads (Deployment) ─────────────────────────────────────────────────
section "4. Workloads"
CP_READY="$(kget get deploy agent-sandbox-controlplane -o jsonpath='{.status.readyReplicas}/{.spec.replicas}')"
CP_IMAGE="$(kget get deploy agent-sandbox-controlplane -o jsonpath='{.spec.template.spec.containers[0].image}')"
CP_MANAGED_BY="$(kget get deploy agent-sandbox-controlplane -o jsonpath='{.metadata.labels.app\.kubernetes\.io/managed-by}')"
if [[ "${CP_READY}" == "1/1" ]]; then
    pass "deploy/agent-sandbox-controlplane" "ready=${CP_READY} image=${CP_IMAGE}"
elif [[ -z "${CP_READY}" || "${CP_READY}" == "/" ]]; then
    fail "deploy/agent-sandbox-controlplane" "not found"
else
    fail "deploy/agent-sandbox-controlplane" "ready=${CP_READY} image=${CP_IMAGE}"
fi
[[ "${CP_MANAGED_BY}" == "Helm" ]] \
    || warn_ "deploy not managed-by Helm" "managed-by=${CP_MANAGED_BY:-<none>} — likely flat-yaml install, will diverge from chart"

# ── 5. Services with endpoints ────────────────────────────────────────────────
section "5. Services + Endpoints"
for svc_port in workloadmanager:8080 agent-sandbox-router:8080; do
    svc="${svc_port%%:*}"
    port="${svc_port##*:}"
    cluster_ip="$(kget get svc "${svc}" -o jsonpath='{.spec.clusterIP}')"
    eps_ips="$(kget get endpoints "${svc}" -o jsonpath='{.subsets[*].addresses[*].ip}' | tr ' ' ',')"
    if [[ -z "${cluster_ip}" ]]; then
        fail "svc/${svc}:${port}" "not found"
    elif [[ -z "${eps_ips}" ]]; then
        fail "svc/${svc}:${port}" "clusterIP=${cluster_ip} but endpoints empty (pod not Ready?)"
    else
        pass "svc/${svc}:${port}" "clusterIP=${cluster_ip} endpoints=${eps_ips}"
    fi
done

# ── 6. Secrets (keys + structure) ─────────────────────────────────────────────
section "6. Secrets"
# envd-router-identity must carry private.pem + public.pem
ENVD_KEYS="$(kget get secret envd-router-identity -o jsonpath='{.data}' \
    | python3 -c 'import sys,json; d=json.loads(sys.stdin.read() or "{}"); print(",".join(sorted(d.keys())))' 2>/dev/null)"
if [[ -z "${ENVD_KEYS}" ]]; then
    fail "secret/envd-router-identity" "not found — controlplane will be degraded"
elif [[ "${ENVD_KEYS}" == *"private.pem"* && "${ENVD_KEYS}" == *"public.pem"* ]]; then
    pass "secret/envd-router-identity" "keys=${ENVD_KEYS}"
else
    fail "secret/envd-router-identity" "missing required keys (got: ${ENVD_KEYS}, want: private.pem,public.pem)"
fi

# ── 7. RBAC + NetworkPolicy (presence check) ──────────────────────────────────
section "7. RBAC + NetworkPolicy"
kget get sa agent-sandbox-controlplane >/dev/null \
    && pass "sa/agent-sandbox-controlplane" \
    || fail "sa/agent-sandbox-controlplane" "not found"

# Read all cluster roles into a variable first to avoid SIGPIPE under pipefail.
# Chart names the ClusterRole "agent-sandbox-controlplane-<release>" (see helm/templates/controlplane.yaml).
ALL_CR="$(kubectl get clusterrole -o name 2>/dev/null || true)"
if [[ "${ALL_CR}" == *"agent-sandbox-controlplane"* ]]; then
    MATCHED_CR="$(echo "${ALL_CR}" | grep "agent-sandbox-controlplane" | tr '\n' ',' | sed 's/,$//')"
    pass "clusterrole agent-sandbox-controlplane*" "${MATCHED_CR}"
else
    fail "clusterrole agent-sandbox-controlplane*" "missing — controlplane lacks permission to manage Sandbox CRs"
fi

kget get networkpolicy agent-sandbox-controlplane >/dev/null \
    && pass "networkpolicy/agent-sandbox-controlplane" \
    || warn_ "networkpolicy/agent-sandbox-controlplane" "missing — not fatal, but ingress is unrestricted"

# ── 8. Pod runtime (restart count) ────────────────────────────────────────────
section "8. Pod runtime"
CP_POD="$(kget get pod -l app=agent-sandbox-controlplane -o jsonpath='{.items[0].metadata.name}')"
if [[ -n "${CP_POD}" ]]; then
    RESTARTS="$(kget get pod "${CP_POD}" -o jsonpath='{.status.containerStatuses[0].restartCount}')"
    if [[ "${RESTARTS}" -le 5 ]] 2>/dev/null; then
        pass "controlplane pod restarts" "pod=${CP_POD} restarts=${RESTARTS}"
    else
        warn_ "controlplane pod restarts" "pod=${CP_POD} restarts=${RESTARTS} (high — investigate logs)"
    fi
else
    fail "controlplane pod" "no pod matches app=agent-sandbox-controlplane"
fi

# ── 9. In-cluster /healthz probe (optional) ──────────────────────────────────
section "9. In-cluster /healthz"
if [[ "${SKIP_HEALTHZ}" == "true" ]]; then
    warn_ "/healthz probe" "skipped (SKIP_HEALTHZ=true)"
else
    SMOKE="$(kubectl -n "${NAMESPACE}" run smoke-$$ --rm -i --restart=Never \
        --image=curlimages/curl --timeout=20s -- \
        curl -sf -m 5 http://workloadmanager:8080/healthz 2>&1 \
        | tail -1)"
    if [[ "${SMOKE}" == *"ok"* || "${SMOKE}" == *"OK"* || "${SMOKE}" =~ ^\{ ]]; then
        pass "workloadmanager:8080/healthz" "${SMOKE}"
    else
        warn_ "workloadmanager:8080/healthz" "unexpected response: ${SMOKE}"
    fi
fi

# ── 10. Permission review (SubjectAccessReview) ───────────────────────────────
section "10. Permission review"
CP_SA="system:serviceaccount:${NAMESPACE}:agent-sandbox-controlplane"
SAR="$(kget get deploy agent-sandbox-controlplane \
    -o jsonpath='{.spec.template.spec.containers[0].env[?(@.name=="ENABLE_WORKSPACE_SAR")].value}' 2>/dev/null || true)"
if [[ "${SAR}" == "true" ]]; then
    if [[ "$(kubectl auth can-i create subjectaccessreviews.authorization.k8s.io --as="${CP_SA}" 2>/dev/null)" == "yes" ]]; then
        pass "controlplane may create SubjectAccessReviews"
    else
        fail "controlplane SubjectAccessReview" "${CP_SA} lacks system:auth-delegator"
    fi
else
    pass "controlplane SubjectAccessReview" "skipped (ENABLE_WORKSPACE_SAR is not true)"
fi
RBAC_PREFIX="$(kget get deploy agent-sandbox-controlplane \
    -o jsonpath='{.spec.template.spec.containers[0].env[?(@.name=="RBAC_SUBJECT_PREFIX")].value}')"
pass "RBAC subject prefix" "${RBAC_PREFIX:-primus: (default)}"

# ── 11. Sandbox Pod guardrails ────────────────────────────────────────────────
section "11. Sandbox Pod guardrails"

# guardrails_spec reads a ValidatingAdmissionPolicy as JSON and prints its spec with the API defaults filled in.
guardrails_spec() {
    python3 -c '
import json, sys
spec = json.load(sys.stdin)["spec"]
match = spec.get("matchConstraints", {})
for key, value in (("matchPolicy", "Equivalent"), ("namespaceSelector", {}), ("objectSelector", {})):
    match.setdefault(key, value)
for rule in match.get("resourceRules", []) + match.get("excludeResourceRules", []):
    rule.setdefault("scope", "*")
print(json.dumps(spec, sort_keys=True))' 2>/dev/null
}

if ! ADMISSION_API="$(kubectl get --raw /apis/admissionregistration.k8s.io/v1 2>/dev/null)"; then
    warn_ "sandbox-pod-guardrails" "the admission API cannot be read"
elif [[ "${ADMISSION_API}" != *'"name":"validatingadmissionpolicies"'* ]]; then
    pass "sandbox-pod-guardrails" "skipped (the cluster serves no ValidatingAdmissionPolicy)"
elif ! GUARDRAILS="$(kubectl get validatingadmissionpolicy sandbox-pod-guardrails --ignore-not-found -o json 2>/dev/null)"; then
    warn_ "sandbox-pod-guardrails" "cannot be read"
elif [[ -z "${GUARDRAILS}" ]]; then
    pass "sandbox-pod-guardrails" "skipped (not installed)"
else
    if ! LIVE_SPEC="$(guardrails_spec <<<"${GUARDRAILS}")" \
       || ! WANT_SPEC="$(kubectl create --dry-run=client -f "${GUARDRAILS_POLICY}" -o json 2>/dev/null | guardrails_spec)"; then
        warn_ "sandbox-pod-guardrails policy" "cannot be compared with this checkout"
    elif [[ "${LIVE_SPEC}" == "${WANT_SPEC}" ]]; then
        pass "sandbox-pod-guardrails policy" "matches this checkout"
    else
        warn_ "sandbox-pod-guardrails policy" "differs from this checkout: ${GUARDRAILS_POLICY}"
    fi
    if ! LLM_HOSTS="$(kget get deploy agent-sandbox-controlplane \
        -o jsonpath='{.spec.template.spec.containers[0].env[?(@.name=="SANDBOX_EGRESS_LLM_HOSTS")].value}')"; then
        warn_ "egress sidecar exemption" "deploy/agent-sandbox-controlplane cannot be read"
    elif ! EGRESS="$(kubectl -n kube-system get configmap sandbox-pod-guardrails \
        -o jsonpath='{.data.egress-sidecar\.namespaces}|{.data.egress-sidecar\.images}' 2>/dev/null)"; then
        warn_ "egress sidecar exemption" "ConfigMap kube-system/sandbox-pod-guardrails cannot be read"
    elif [[ "${EGRESS}" != "|"* && "${EGRESS}" != *"|" ]]; then
        pass "egress sidecar exemption" "namespaces=${EGRESS%%|*} images=${EGRESS#*|}"
    elif [[ -n "${LLM_HOSTS}" ]]; then
        warn_ "egress sidecar exemption" "not set; egressControl sandboxes need egress-sidecar.namespaces and egress-sidecar.images in ConfigMap kube-system/sandbox-pod-guardrails"
    else
        pass "egress sidecar exemption" "not set; the policy does not allow egressControl sandboxes (SANDBOX_EGRESS_LLM_HOSTS is not set)"
    fi
fi

# ── Summary ───────────────────────────────────────────────────────────────────
echo
echo "════════════════════════════════════════════════════════════════════"
printf "  ${GREEN}PASS${NC}=%-4s ${RED}FAIL${NC}=%-4s ${YELLOW}WARN${NC}=%-4s   ns=%s release=%s\n" \
    "${PASS_CNT}" "${FAIL_CNT}" "${WARN_CNT}" "${NAMESPACE}" "${RELEASE}"
echo "════════════════════════════════════════════════════════════════════"

if [[ "${FAIL_CNT}" -gt 0 ]]; then
    echo -e "Verdict: ${RED}FAIL${NC} — sandbox install is broken; see failures above."
    echo -e "${YELLOW}Reminder:${NC} if you just ran install.sh, pods may still be starting — wait a few minutes and re-run check.sh; if it keeps failing, inspect: kubectl -n ${NAMESPACE} get pods && kubectl -n ${NAMESPACE} get events --sort-by=.lastTimestamp | tail -20"
    exit 1
elif [[ "${WARN_CNT}" -gt 0 ]]; then
    echo -e "Verdict: ${YELLOW}OK with warnings${NC} — core is healthy; review WARNs."
    exit 2
else
    echo -e "Verdict: ${GREEN}HEALTHY${NC} — install matches the reference shape."
    exit 0
fi
