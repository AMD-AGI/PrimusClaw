#!/usr/bin/env bash
# Copyright Advanced Micro Devices, Inc.
# SPDX-License-Identifier: MIT

set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

mkdir -p "$tmp/repo/sandbox/deploy/scripts" "$tmp/repo/claw/deploy" "$tmp/repo/deploy" "$tmp/bin"
cp "$repo_root/deploy/deploy.sh" "$tmp/repo/deploy/deploy.sh"
cp "$repo_root/deploy/profile-loader.sh" "$tmp/repo/deploy/profile-loader.sh"

cat >"$tmp/bin/kubectl" <<'EOF'
#!/usr/bin/env bash
if [[ "$*" == *"current-context"* ]]; then echo release-test; fi
exit 0
EOF
chmod +x "$tmp/bin/kubectl"

cat >"$tmp/repo/sandbox/deploy/scripts/install.sh" <<'EOF'
#!/usr/bin/env bash
printf 'IDENTITY_INTROSPECT_URL=%s\n' "${IDENTITY_INTROSPECT_URL:-}" >"$CAPTURE"
printf 'IDENTITY_TOKEN_URL=%s\n' "${IDENTITY_TOKEN_URL:-}" >>"$CAPTURE"
printf 'ALLOW_INSECURE_NO_AUTH=%s\n' "${ALLOW_INSECURE_NO_AUTH:-}" >>"$CAPTURE"
printf 'EGRESS_ENABLED=%s\n' "${EGRESS_ENABLED:-}" >>"$CAPTURE"
printf 'EGRESS_EXTRA_BLOCKED_CIDRS=%s\n' "${EGRESS_EXTRA_BLOCKED_CIDRS:-}" >>"$CAPTURE"
printf 'DRY_RUN=%s\n' "${DRY_RUN:-}" >>"$CAPTURE"
printf 'SANDBOX_EXTRA_CA_CONFIGMAP=%s\n' "${SANDBOX_EXTRA_CA_CONFIGMAP:-}" >>"$CAPTURE"
printf 'SANDBOX_EXTRA_CA_NAMESPACES=%s\n' "${SANDBOX_EXTRA_CA_NAMESPACES:-}" >>"$CAPTURE"
EOF
chmod +x "$tmp/repo/sandbox/deploy/scripts/install.sh"

cat >"$tmp/repo/claw/deploy/deploy.sh" <<'EOF'
#!/usr/bin/env bash
printf 'SANDBOX_ROUTER_AUTH_ENABLED=%s\n' "${SANDBOX_ROUTER_AUTH_ENABLED:-}" >"$CAPTURE.claw"
printf 'E2B_API_URL=%s\n' "${E2B_API_URL:-}" >>"$CAPTURE.claw"
printf 'SANDBOX_ADMIN_URL=%s\n' "${SANDBOX_ADMIN_URL:-}" >>"$CAPTURE.claw"
printf 'SANDBOX_NAMESPACE=%s\n' "${SANDBOX_NAMESPACE:-}" >>"$CAPTURE.claw"
exit 0
EOF
chmod +x "$tmp/repo/claw/deploy/deploy.sh"

common_env=(
  "PATH=$tmp/bin:$PATH"
  "STORAGE_CLASS=release-sc"
  "ANTHROPIC_BASE_URL=https://llm.example"
  "OPENAI_BASE_URL=https://llm.example"
  "LLM_API_STYLE=anthropic"
  "SANDBOX_EGRESS_ENABLED=false"
  "SANDBOX_EGRESS_EXTRA_BLOCKED_CIDRS=10.0.0.0/8,192.168.0.0/16"
)

capture="$tmp/safe.env"
env "${common_env[@]}" CAPTURE="$capture" IDENTITY_INTROSPECT_URL="https://identity.example/oauth/introspect" \
  bash "$tmp/repo/deploy/deploy.sh" --yes --skip-litellm --skip-sandbox-check >/dev/null
grep -qx 'IDENTITY_INTROSPECT_URL=https://identity.example/oauth/introspect' "$capture"
grep -qx 'IDENTITY_TOKEN_URL=' "$capture"
grep -qx 'ALLOW_INSECURE_NO_AUTH=' "$capture"
grep -qx 'EGRESS_ENABLED=false' "$capture"
grep -qx 'EGRESS_EXTRA_BLOCKED_CIDRS=10.0.0.0/8,192.168.0.0/16' "$capture"
grep -qx 'SANDBOX_EXTRA_CA_CONFIGMAP=' "$capture"
# A Router installed with auth tells Claw so.
grep -qx 'SANDBOX_ROUTER_AUTH_ENABLED=true' "$capture.claw"
# Claw reaches the E2B API of the Router installed here.
grep -qx 'E2B_API_URL=http://agent-sandbox-router.agent-sandbox-system.svc.cluster.local:8080' "$capture.claw"
# Claw derives the management Router from the namespace, so only an explicit URL is passed and recorded.
grep -qx 'SANDBOX_ADMIN_URL=' "$capture.claw"
grep -qx 'SANDBOX_NAMESPACE=agent-sandbox-system' "$capture.claw"

capture="$tmp/extra-ca.env"
env "${common_env[@]}" CAPTURE="$capture" IDENTITY_INTROSPECT_URL="https://auth.example/oauth/introspect" IDENTITY_TOKEN_URL="https://auth.example/oauth/token" \
  SANDBOX_EXTRA_CA_CONFIGMAP=org-ca SANDBOX_WORKLOAD_NAMESPACE=agents \
  bash "$tmp/repo/deploy/deploy.sh" --yes --skip-litellm --skip-sandbox-check >/dev/null
grep -qx 'IDENTITY_TOKEN_URL=https://auth.example/oauth/token' "$capture"
grep -qx 'SANDBOX_EXTRA_CA_CONFIGMAP=org-ca' "$capture"
grep -qx 'SANDBOX_EXTRA_CA_NAMESPACES=agents' "$capture"

cat >"$tmp/profile.env" <<'EOF'
IDENTITY_INTROSPECT_URL=https://profile-identity.example/oauth/introspect
STORAGE_CLASS=profile-sc
EOF
chmod 600 "$tmp/profile.env"
capture="$tmp/profile-capture.env"
env "${common_env[@]}" CAPTURE="$capture" \
  bash "$tmp/repo/deploy/deploy.sh" --config "$tmp/profile.env" \
  --yes --skip-litellm --skip-sandbox-check >/dev/null
grep -qx 'IDENTITY_INTROSPECT_URL=https://profile-identity.example/oauth/introspect' "$capture"
grep -qx 'DRY_RUN=' "$capture"

cat >"$tmp/unsafe-profile.env" <<'EOF'
IDENTITY_INTROSPECT_URL=https://profile-identity.example/oauth/introspect
DRY_RUN=true
REPO_ROOT=/tmp/not-the-repository
EOF
set +e
env "${common_env[@]}" CAPTURE="$tmp/unsafe-profile-capture.env" \
  bash "$tmp/repo/deploy/deploy.sh" --config "$tmp/unsafe-profile.env" \
  --yes --skip-litellm --skip-sandbox-check >/dev/null 2>&1
profile_control_rc=$?
set -e
if [[ "$profile_control_rc" -ne 2 ]]; then
  echo "deploy.sh accepted a command variable from the deployment profile" >&2
  exit 1
fi

set +e
env "${common_env[@]}" CAPTURE="$tmp/unreadable.env" \
  bash "$tmp/repo/deploy/deploy.sh" --config "$tmp/does-not-exist.env" \
  --yes --skip-litellm --skip-sandbox-check >/dev/null 2>&1
profile_rc=$?
set -e
if [[ "$profile_rc" -ne 2 ]]; then
  echo "deploy.sh did not propagate an unreadable profile error (rc=$profile_rc)" >&2
  exit 1
fi

capture="$tmp/insecure.env"
env "${common_env[@]}" CAPTURE="$capture" \
  bash "$tmp/repo/deploy/deploy.sh" --yes --skip-litellm --skip-sandbox-check --insecure-sandbox >/dev/null
grep -qx 'IDENTITY_INTROSPECT_URL=' "$capture"
grep -qx 'ALLOW_INSECURE_NO_AUTH=true' "$capture"
grep -qx 'SANDBOX_ROUTER_AUTH_ENABLED=false' "$capture.claw"

capture="$tmp/explicit-router-auth.env"
env "${common_env[@]}" CAPTURE="$capture" IDENTITY_INTROSPECT_URL="https://identity.example/oauth/introspect" SANDBOX_ROUTER_AUTH_ENABLED=false \
  SANDBOX_NAMESPACE=sbx-system \
  bash "$tmp/repo/deploy/deploy.sh" --yes --skip-litellm --skip-sandbox-check >/dev/null
grep -qx 'SANDBOX_ROUTER_AUTH_ENABLED=false' "$capture.claw"
grep -qx 'E2B_API_URL=http://agent-sandbox-router.sbx-system.svc.cluster.local:8080' "$capture.claw"

capture="$tmp/explicit-e2b.env"
env "${common_env[@]}" CAPTURE="$capture" IDENTITY_INTROSPECT_URL="https://identity.example/oauth/introspect" \
  E2B_API_URL=https://e2b.example SANDBOX_ADMIN_URL=https://admin.example \
  bash "$tmp/repo/deploy/deploy.sh" --yes --skip-litellm --skip-sandbox-check >/dev/null
grep -qx 'E2B_API_URL=https://e2b.example' "$capture.claw"
grep -qx 'SANDBOX_ADMIN_URL=https://admin.example' "$capture.claw"

if env "${common_env[@]}" CAPTURE="$tmp/missing.env" \
  bash "$tmp/repo/deploy/deploy.sh" --yes --skip-litellm --skip-sandbox-check >/dev/null 2>&1; then
  echo "deploy.sh accepted a missing Sandbox authentication choice" >&2
  exit 1
fi

echo "deploy auth forwarding: ok"
