#!/usr/bin/env bash
# Copyright Advanced Micro Devices, Inc.
# SPDX-License-Identifier: MIT

# The knobs an operator sets once must survive the reference upgrade path.
#
# deploy.sh takes them from the shell; upgrade.sh does not -- it re-renders the
# Deployment from deploy/values.<ns>.env alone, and that file is the only thing
# carrying an operator's choice forward. A knob that deploy.sh honors but never
# writes down is a knob the very next upgrade silently reverts to the chart
# default, which is exactly the regression this pins.

set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
tmp="$(mktemp -d)"
namespace="claw-values-persist-$$"
values_file="$repo_root/claw/deploy/values.${namespace}.env"
default_namespace="claw-values-default-$$"
default_values_file="$repo_root/claw/deploy/values.${default_namespace}.env"
rollout_namespace="claw-values-rollout-$$"
rollout_values_file="$repo_root/claw/deploy/values.${rollout_namespace}.env"
cleanup() {
  rm -rf "$tmp"
  rm -f "$values_file" "$default_values_file" "$rollout_values_file"
}
trap cleanup EXIT

mkdir -p "$tmp/bin" "$tmp/home"

# The real binary, resolved before the mocked PATH shadows it: a fixed body
# would be independent of every value render_chart forwards, so no assertion
# on a value-derived annotation could ever fail.
real_helm="$(command -v helm || true)"
[ -n "$real_helm" ] || { echo "error: helm is required for the rollout-key coverage" >&2; exit 1; }

cat >"$tmp/bin/helm" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >>"\${HELM_CAPTURE:-/dev/null}"
if [[ "\${1:-}" == "status" ]]; then exit "\${MOCK_HELM_STATUS:-1}"; fi
if [[ "\${1:-}" == "template" ]]; then
  exec "$real_helm" "\$@"
fi
for ((i=1; i<=\$#; i++)); do
  if [[ "\${!i}" == "-f" || "\${!i}" == "--values" ]]; then
    j=\$((i+1))
    cp "\${!j}" "\${HELM_VALUES_CAPTURE:-/dev/null}"
    break
  fi
done
exit 0
EOF

cat >"$tmp/bin/kubectl" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"${KUBECTL_CAPTURE:-/dev/null}"
# $WORK_DIR dies with the subprocess's EXIT trap, so the manifest is copied out
# now or not at all.
if [[ "${1:-}" == "apply" && -n "${KUBECTL_APPLY_BODY:-}" ]]; then
  for ((i=1; i<=$#; i++)); do
    if [[ "${!i}" == "-f" ]]; then j=$((i+1)); cat "${!j}" >>"$KUBECTL_APPLY_BODY"; fi
  done
fi
case "$*" in
  *"config current-context"*) echo release-test ;;
  *"get secret primus-claw-secrets"*"CLAW_DEPLOY_MODE"*)
    [ -n "${MOCK_DEPLOY_MODE:-}" ] && printf '%s' "$MOCK_DEPLOY_MODE" | base64
    exit 0 ;;
  *"get sc"*) printf 'fast (default)\n' ;;
  # wait_pods_ready counts lines that carry both the tag and a ready flag.
  *"get pods"*) printf '%s true\n' "${MOCK_TAG:-none}" ;;
  *"get secret"*|*"get deploy"*|*"get statefulset"*|*"get pod"*)
    # Nothing is deployed yet, which is not the same answer as an unreachable
    # cluster: under --ignore-not-found an absent object is empty and
    # successful, and the render's fail-closed guard reads the difference.
    case " $* " in *" --ignore-not-found "*) exit 0 ;; esac
    exit 1 ;;
esac
exit 0
EOF

cat >"$tmp/bin/openssl" <<'EOF'
#!/usr/bin/env bash
[[ "${1:-}" == "rand" ]] && { echo "0123456789abcdef0123456789abcdef"; exit 0; }
exit 0
EOF

cat >"$tmp/bin/curl" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF

chmod +x "$tmp/bin/helm" "$tmp/bin/kubectl" "$tmp/bin/openssl" "$tmp/bin/curl"

capture="$tmp/helm.args"
values_capture="$tmp/helm-values.json"

# The whole-release install goes through `helm upgrade --install -f <json>`,
# not through render_chart, so a knob wired into only one of the two reaches
# only one of deploy and upgrade. This asserts the install side.
assert_installed_with() {
  local phase="$1" duration="$2"
  python3 - "$values_capture" "$phase" "$duration" <<'PY'
import json, sys
path, phase, duration = sys.argv[1:4]
with open(path, encoding="utf-8") as f:
    values = json.load(f)
brain = values.get("brain", {})
assert brain.get("maxSessionDuration") == duration, f"{phase}: maxSessionDuration={brain.get('maxSessionDuration')!r}"
PY
}

# Assert the knobs reached `helm template` in every render captured so far.
# render_chart feeds both the API and the Brain Deployment, and upgrade.sh
# re-renders both, so "some invocation had it" is too weak a claim -- the value
# has to be on the command line that produces the Brain Deployment.
assert_rendered_with() {
  local phase="$1" duration="$2" found=0
  while read -r line; do
    case "$line" in
      *"--show-only templates/brain-deployment.yaml"*)
        found=1
        case "$line" in
          *"--set-string brain.maxSessionDuration=$duration"*) ;;
          *) echo "$phase: brain render lost maxSessionDuration=$duration" >&2; exit 1 ;;
        esac
        # Rendered only once the operator has set it, and then on every upgrade:
        # a re-render at the chart default would boot the fleet back to off.
        if [ -n "${EXPECT_BG_SHELL:-}" ]; then
          case "$line" in
            *"--set-string features.backgroundShell=$EXPECT_BG_SHELL"*) ;;
            *) echo "$phase: brain render lost features.backgroundShell=$EXPECT_BG_SHELL" >&2; exit 1 ;;
          esac
        fi
        ;;
    esac
  done <"$capture"
  [ "$found" -eq 1 ] || { echo "$phase: no brain-deployment render was captured" >&2; exit 1; }
}

# ── An install that names neither knob ──
# The generated file is the operator's editing surface for the next upgrade, so
# the keys belong in it whether or not this install set them -- empty, meaning
# "no opinion", which has to stay distinct from a value: an empty knob must not
# reach the chart at all, or "unset" would render as the empty string and the
# sandbox template's own numbers would be overwritten with nothing.
: >"$capture"
env HOME="$tmp/home" PATH="$tmp/bin:$PATH" HELM_CAPTURE="$capture" \
  HELM_VALUES_CAPTURE="$values_capture" \
  NAMESPACE="$default_namespace" DOMAIN="persist.example" \
  STORAGE_CLASS="release-test-sc" MOCK_TAG="release-test" TAG="release-test" \
  S3_ACCESS_KEY="ak" S3_SECRET_KEY="sk" AUTH_INTERNAL_TOKEN="release-test-token" \
  bash "$repo_root/claw/deploy/deploy.sh" \
    --skip-pgo --skip-nats --skip-pg --skip-lifecycle --skip-shared-assets \
    >"$tmp/deploy-default.log" 2>&1 || { command cat "$tmp/deploy-default.log" >&2; exit 1; }

for _key in AGENT_SANDBOX_MAX_SESSION_DURATION \
            BG_SHELL_ENABLED BASH_MAX_TIMEOUT_SEC; do
  grep -q "^${_key}=\"\"$" "$default_values_file" || {
    echo "a no-knob install left $_key out of the generated values file" >&2
    command cat "$default_values_file" >&2
    exit 1
  }
done

python3 - "$values_capture" <<'PY'
import json, sys
with open(sys.argv[1], encoding="utf-8") as f:
    values = json.load(f)
brain = values.get("brain", {})
assert "maxSessionDuration" not in brain, f"unset knob reached the chart: {brain!r}"
assert "bashMaxTimeoutSec" not in brain, f"unset knob reached the chart: {brain!r}"
# `values["features"]` does not exist unless something creates it, so an
# enablement wired into the brain loop above would be dropped without a word.
assert "features" not in values, f"unset flag reached the chart: {values.get('features')!r}"
PY

# ── First install: the operator names the knobs once, on the command line ──
: >"$capture"
env HOME="$tmp/home" PATH="$tmp/bin:$PATH" HELM_CAPTURE="$capture" \
  HELM_VALUES_CAPTURE="$values_capture" \
  NAMESPACE="$namespace" DOMAIN="persist.example" STORAGE_CLASS="release-test-sc" \
  TAG="release-test" S3_ACCESS_KEY="ak" S3_SECRET_KEY="sk" AUTH_INTERNAL_TOKEN="release-test-token" \
  AGENT_SANDBOX_MAX_SESSION_DURATION="48h" \
  BG_SHELL_ENABLED="true" \
  BASH_MAX_TIMEOUT_SEC="240" \
  PG_SSL_NO_VERIFY="true" \
  E2B_HANDS_TEMPLATE="tpl-hands" E2B_REVIEW_TEMPLATE="tpl-review" \
  E2B_CLUSTER_TEMPLATES="sglangrouter=tpl-sgl,atom=tpl-atom" E2B_HANDS_ENV_NAMES="A_ENV,B_ENV" \
  E2B_API_URL="https://e2b.example" E2B_SANDBOX_URL="https://sbx.example" \
  bash "$repo_root/claw/deploy/deploy.sh" \
    --skip-pgo --skip-nats --skip-pg --skip-lifecycle --skip-shared-assets \
    >"$tmp/deploy.log" 2>&1 || { command cat "$tmp/deploy.log" >&2; exit 1; }

assert_installed_with "first install" "48h"

grep -q '^AGENT_SANDBOX_MAX_SESSION_DURATION="48h"$' "$values_file" || {
  echo "first install did not persist AGENT_SANDBOX_MAX_SESSION_DURATION" >&2
  command cat "$values_file" >&2
  exit 1
}
for _pair in 'BG_SHELL_ENABLED="true"' 'BASH_MAX_TIMEOUT_SEC="240"' 'PG_SSL_NO_VERIFY="true"'; do
  grep -q "^${_pair}\$" "$values_file" || {
    echo "first install did not persist ${_pair%%=*}" >&2
    command cat "$values_file" >&2
    exit 1
  }
done
python3 - "$values_capture" <<'PY'
import json, sys
with open(sys.argv[1], encoding="utf-8") as f:
    values = json.load(f)
assert values["features"]["backgroundShell"] == "true", values.get("features")
assert values["brain"]["bashMaxTimeoutSec"] == "240", values["brain"]
assert values["postgres"]["sslNoVerify"] is True, values["postgres"]
PY

# ── The upgrade an operator actually runs: `env -i`, no knobs re-passed ──
# The empty environment is the point. If the values file is not carrying the
# choice, there is nowhere else for it to come from.
: >"$capture"
upgrade_apply="$tmp/upgrade-apply.yaml"
env -i HOME="$tmp/home" PATH="$tmp/bin:/usr/bin:/bin" HELM_CAPTURE="$capture" \
  KUBECTL_APPLY_BODY="$upgrade_apply" MOCK_HELM_STATUS=0 TAG="release-test-2" \
  bash "$repo_root/claw/deploy/upgrade.sh" -n "$namespace" --dry-run \
    >"$tmp/upgrade.log" 2>&1 || { command cat "$tmp/upgrade.log" >&2; exit 1; }

assert_rendered_with "upgrade with no env" "48h"

# The E2B settings reach the rendered Deployments on an upgrade that re-passes none of them.
python3 - "$upgrade_apply" <<'PY'
import sys
text = open(sys.argv[1], encoding="utf-8").read()
want = {
    "E2B_HANDS_TEMPLATE": "tpl-hands",
    "E2B_REVIEW_TEMPLATE": "tpl-review",
    "E2B_CLUSTER_TEMPLATES": "sglangrouter=tpl-sgl,atom=tpl-atom",
    "E2B_HANDS_ENV_NAMES": "A_ENV,B_ENV",
    "E2B_API_URL": "https://e2b.example",
    "E2B_SANDBOX_URL": "https://sbx.example",
}
for name, value in want.items():
    needle = f'- name: {name}\n          value: "{value}"'
    assert needle in text, f"upgrade with no env lost {name}={value}"
PY

# Asserted on the rendered API rather than on the helm arguments: a knob
# forwarded under a key the chart does not read passes an argument check and
# still rolls the API back to verify-full, which a PGO database's own CA fails.
grep -A1 -- '- name: POSTGRES_SSLMODE' "$upgrade_apply" | grep -q 'value: no-verify' || {
  echo "upgrade with no env rendered the API without POSTGRES_SSLMODE=no-verify" >&2
  exit 1
}

# ── An install that set neither knob, and a later upgrade that sets one ──
# The file carries the keys, empty. Empty means "the file has no opinion", so
# the shell wins for this run -- and has to be written down, or the run after
# it reverts.
python3 - "$values_file" <<'PY'
import re, sys
path = sys.argv[1]
with open(path, encoding="utf-8") as f:
    text = f.read()
text = re.sub(r'(?m)^(AGENT_SANDBOX_[A-Z_]+)=.*$', r'\1=""', text)
assert '="48h"' not in text, "failed to blank the values file"
with open(path, "w", encoding="utf-8") as f:
    f.write(text)
PY

: >"$capture"
env HOME="$tmp/home" PATH="$tmp/bin:$PATH" HELM_CAPTURE="$capture" \
  MOCK_HELM_STATUS=0 MOCK_TAG="release-test-2b" TAG="release-test-2b" \
  NAMESPACE="$namespace" \
  AGENT_SANDBOX_MAX_SESSION_DURATION="36h" \
  bash "$repo_root/claw/deploy/upgrade.sh" -n "$namespace" --skip-health --skip-shared-assets \
    >"$tmp/fill.log" 2>&1 || { command cat "$tmp/fill.log" >&2; exit 1; }

grep -q '^AGENT_SANDBOX_MAX_SESSION_DURATION="36h"$' "$values_file" || {
  echo "an empty knob in the values file was not filled in from the shell" >&2
  command cat "$values_file" >&2
  exit 1
}

: >"$capture"
env -i HOME="$tmp/home" PATH="$tmp/bin:/usr/bin:/bin" HELM_CAPTURE="$capture" \
  MOCK_HELM_STATUS=0 TAG="release-test-2c" \
  bash "$repo_root/claw/deploy/upgrade.sh" -n "$namespace" --dry-run \
    >"$tmp/upgrade1b.log" 2>&1 || { command cat "$tmp/upgrade1b.log" >&2; exit 1; }

EXPECT_BG_SHELL=true assert_rendered_with "upgrade after filling a blank" "36h"

# ── A values file written before the knobs existed ──
# Every install that predates this feature has one. It has no line to source,
# so the first deploy that sets a knob has to append it, or that deploy is the
# only one the setting ever survives.
python3 - "$values_file" <<'PY'
import re, sys
path = sys.argv[1]
with open(path, encoding="utf-8") as f:
    text = f.read()
text = re.sub(r"(?m)^AGENT_SANDBOX_[A-Z_]+=.*\n", "", text)
assert "AGENT_SANDBOX" not in text, "failed to age the values file"
with open(path, "w", encoding="utf-8") as f:
    f.write(text)
PY

: >"$capture"
env HOME="$tmp/home" PATH="$tmp/bin:$PATH" HELM_CAPTURE="$capture" \
  MOCK_HELM_STATUS=0 MOCK_TAG="release-test-3" TAG="release-test-3" \
  NAMESPACE="$namespace" \
  AGENT_SANDBOX_MAX_SESSION_DURATION="72h" \
  bash "$repo_root/claw/deploy/upgrade.sh" -n "$namespace" --skip-health --skip-shared-assets \
    >"$tmp/backfill.log" 2>&1 || { command cat "$tmp/backfill.log" >&2; exit 1; }

grep -q '^AGENT_SANDBOX_MAX_SESSION_DURATION="72h"$' "$values_file" || {
  echo "pre-existing values file was not back-filled with the new knob" >&2
  command cat "$values_file" >&2
  exit 1
}

: >"$capture"
env -i HOME="$tmp/home" PATH="$tmp/bin:/usr/bin:/bin" HELM_CAPTURE="$capture" \
  MOCK_HELM_STATUS=0 TAG="release-test-4" \
  bash "$repo_root/claw/deploy/upgrade.sh" -n "$namespace" --dry-run \
    >"$tmp/upgrade2.log" 2>&1 || { command cat "$tmp/upgrade2.log" >&2; exit 1; }

assert_rendered_with "upgrade after back-fill" "72h"

# ── The Doorbell switches and the eight admission ceilings ──
# A ceiling staged through the chart and not written into the values file is
# reverted by the next ordinary upgrade, mid-canary and with no error. The
# ceilings additionally reach a pod only through the shared Secret, which
# render_chart never renders, so forwarding them is not on its own enough.
kubectl_capture="$tmp/kubectl.args"
apply_body="$tmp/apply-body.yaml"

rollout_env=(
  RUN_DOORBELL_DISPATCH="true"
  BRAIN_DOORBELL_EXECUTION="false"
  RUN_FAT_PREPARING_RECONCILE="false"
  ADMIT_SOFT_RUNS="11" ADMIT_HARD_RUNS="12"
  ADMIT_SOFT_SANDBOXES="13" ADMIT_HARD_SANDBOXES="14"
  ADMIT_SOFT_GPU_NODES="15" ADMIT_HARD_GPU_NODES="16"
  ADMIT_TREE_MAX_NODES="17" ADMIT_TREE_MAX_DEPTH="18"
)

: >"$capture"
env HOME="$tmp/home" PATH="$tmp/bin:$PATH" HELM_CAPTURE="$capture" \
  HELM_VALUES_CAPTURE="$values_capture" \
  NAMESPACE="$rollout_namespace" DOMAIN="persist.example" \
  STORAGE_CLASS="release-test-sc" MOCK_TAG="release-test" TAG="release-test" \
  S3_ACCESS_KEY="ak" S3_SECRET_KEY="sk" AUTH_INTERNAL_TOKEN="release-test-token" "${rollout_env[@]}" \
  bash "$repo_root/claw/deploy/deploy.sh" \
    --skip-pgo --skip-nats --skip-pg --skip-lifecycle --skip-shared-assets \
    >"$tmp/deploy-rollout.log" 2>&1 || { command cat "$tmp/deploy-rollout.log" >&2; exit 1; }

# Each ceiling gets its own number: a mis-mapped admitTreeMaxDepth is invisible
# to any test that checks two keys.
python3 - "$values_capture" <<'PY'
import json, sys
with open(sys.argv[1], encoding="utf-8") as f:
    values = json.load(f)
features, api = values.get("features", {}), values.get("api", {})
assert features.get("runDoorbellDispatch") is True, features
assert features.get("brainDoorbellExecution") is False, features
assert features.get("runFatPreparingReconcile") is False, features
expected = {
    "admitSoftRuns": "11", "admitHardRuns": "12",
    "admitSoftSandboxes": "13", "admitHardSandboxes": "14",
    "admitSoftGpuNodes": "15", "admitHardGpuNodes": "16",
    "admitTreeMaxNodes": "17", "admitTreeMaxDepth": "18",
}
for key, want in expected.items():
    assert api.get(key) == want, f"{key}={api.get(key)!r}, expected {want!r}"
PY

for _pair in "${rollout_env[@]}"; do
  grep -q "^${_pair%%=*}=\"${_pair#*=}\"$" "$rollout_values_file" || {
    echo "the install did not persist $_pair" >&2
    command cat "$rollout_values_file" >&2
    exit 1
  }
done

# The upgrade an operator runs: empty environment, nothing re-passed.
run_rollout_upgrade() {
  : >"$capture"; : >"$kubectl_capture"; : >"$apply_body"
  env -i HOME="$tmp/home" PATH="$tmp/bin:/usr/bin:/bin" HELM_CAPTURE="$capture" \
    KUBECTL_CAPTURE="$kubectl_capture" KUBECTL_APPLY_BODY="$apply_body" \
    MOCK_HELM_STATUS=0 TAG="$1" \
    bash "$repo_root/claw/deploy/upgrade.sh" -n "$rollout_namespace" --dry-run \
      >"$tmp/upgrade-rollout.log" 2>&1 || { command cat "$tmp/upgrade-rollout.log" >&2; exit 1; }
}

run_rollout_upgrade "release-test-r1"

api_render="$(grep -F -- "--show-only templates/api-deployment.yaml" "$capture" | tail -1)"
[ -n "$api_render" ] || { echo "no api-deployment render was captured" >&2; exit 1; }
for _flag in \
  "--set features.runDoorbellDispatch=true" \
  "--set features.brainDoorbellExecution=false" \
  "--set features.runFatPreparingReconcile=false" \
  "--set-string api.admitSoftRuns=11" "--set-string api.admitHardRuns=12" \
  "--set-string api.admitSoftSandboxes=13" "--set-string api.admitHardSandboxes=14" \
  "--set-string api.admitSoftGpuNodes=15" "--set-string api.admitHardGpuNodes=16" \
  "--set-string api.admitTreeMaxNodes=17" "--set-string api.admitTreeMaxDepth=18"; do
  case "$api_render" in
    *"$_flag"*) ;;
    *) echo "the upgrade render lost $_flag" >&2; exit 1 ;;
  esac
done

# One key-scoped patch, carrying the eight ceilings and nothing else, before
# the apply whose pods must come up on it.
python3 - "$kubectl_capture" <<'PY'
import json, re, sys
lines = open(sys.argv[1], encoding="utf-8").read().splitlines()
patches = [(i, l) for i, l in enumerate(lines) if "patch secret primus-claw-secrets" in l]
assert len(patches) == 1, f"expected one Secret patch, got {len(patches)}"
index, line = patches[0]
assert "--type=merge" in line, line
assert "--dry-run=client" in line, line
applies = [i for i, l in enumerate(lines) if l.startswith("apply ")]
assert applies, "no kubectl apply was captured"
assert index < applies[0], "the Secret patch ran after the Deployment apply"
payload = json.loads(re.search(r"-p (\{.*\})", line).group(1))
assert set(payload) == {"stringData"}, payload
assert payload["stringData"] == {
    "ADMIT_HARD_GPU_NODES": "16", "ADMIT_HARD_RUNS": "12",
    "ADMIT_HARD_SANDBOXES": "14", "ADMIT_SOFT_GPU_NODES": "15",
    "ADMIT_SOFT_RUNS": "11", "ADMIT_SOFT_SANDBOXES": "13",
    "ADMIT_TREE_MAX_DEPTH": "18", "ADMIT_TREE_MAX_NODES": "17",
}, payload["stringData"]
PY

checksum_staged="$(grep -o 'checksum/rollout-config: [^ ]*' "$apply_body" | head -1 || true)"
[ -n "$checksum_staged" ] || {
  echo "the applied API Deployment carries no checksum/rollout-config annotation" >&2
  exit 1
}

# ── A recorded key re-passed on the command line ──
# The file wins, which is the documented contract for this whole class. What
# the contract needs is a word about it: a kill switch flipped on the command
# line and dropped in silence looks exactly like one that took effect, the
# write-back only fills blanks so it writes nothing either, and upgrade.sh
# prints no effective-value summary. Every run above uses `env -i` because that
# is the shape of a real upgrade, so the stale value needs an invocation of its
# own -- and helm is mocked here, so nothing has to be true of a cluster.
: >"$capture"
env -i HOME="$tmp/home" PATH="$tmp/bin:/usr/bin:/bin" HELM_CAPTURE="$capture" \
  MOCK_HELM_STATUS=0 TAG="release-test-r1b" RUN_DOORBELL_DISPATCH="false" \
  bash "$repo_root/claw/deploy/upgrade.sh" -n "$rollout_namespace" --dry-run \
    >"$tmp/upgrade-ignored.log" 2>&1 || { command cat "$tmp/upgrade-ignored.log" >&2; exit 1; }

grep -q 'WARN: RUN_DOORBELL_DISPATCH=.*IGNORED' "$tmp/upgrade-ignored.log" || {
  echo "a shell value the values file pins was discarded without saying so" >&2
  command cat "$tmp/upgrade-ignored.log" >&2
  exit 1
}

ignored_render="$(grep -F -- "--show-only templates/api-deployment.yaml" "$capture" | tail -1)"
case "$ignored_render" in
  *"--set features.runDoorbellDispatch=true"*) ;;
  *) echo "the warning was printed but the file did not win: $ignored_render" >&2; exit 1 ;;
esac

# The shipped defaults: every key blank, so nothing is forwarded and no patch
# is issued -- and the annotation must still differ from the staged render, or
# the ceiling would reach the Secret and never reach a pod.
python3 - "$rollout_values_file" <<'PY'
import re, sys
path = sys.argv[1]
with open(path, encoding="utf-8") as f:
    text = f.read()
text = re.sub(r'(?m)^((?:ADMIT_[A-Z_]+|RUN_DOORBELL_DISPATCH|BRAIN_DOORBELL_EXECUTION|RUN_FAT_PREPARING_RECONCILE))=.*$', r'\1=""', text)
assert '="11"' not in text, "failed to blank the rollout keys"
with open(path, "w", encoding="utf-8") as f:
    f.write(text)
PY

run_rollout_upgrade "release-test-r2"

# Blanking the ceilings has to reach the Secret as "0", not as silence.
#
# This asserted the opposite until the pair was found: that an upgrade with
# every key blank issued no patch at all. That silence is what made a cleared
# ceiling unrepresentable on the upgrade path. render_chart forwards no --set,
# so the Deployment rolls with the cleared values and its rollout-config
# annotation moves, while the Secret those new pods read keeps the numbers from
# before -- and nothing else rewrites that Secret on this path. The pod then
# boots on a non-zero ceiling with dispatch off, the one pair the API's startup
# gate refuses, so a rollback an operator performed by blanking the values file
# ends as a CrashLoopBackOff with no serving API. Setting the keys to "0" by
# hand always worked; what did not was the blank that values.example.env's own
# idiom teaches. A full deploy never had the problem -- secret.yaml renders
# `| default 0`, so a blank has always been "0" there -- and the patch is now
# the same statement on the upgrade path.
python3 - "$kubectl_capture" <<'PY'
import json, re, sys
lines = open(sys.argv[1], encoding="utf-8").read().splitlines()
patches = [(i, l) for i, l in enumerate(lines) if "patch secret primus-claw-secrets" in l]
assert len(patches) == 1, f"expected one Secret patch, got {len(patches)}"
index, line = patches[0]
applies = [i for i, l in enumerate(lines) if l.startswith("apply ")]
assert applies, "no kubectl apply was captured"
assert index < applies[0], "the Secret patch ran after the Deployment apply"
payload = json.loads(re.search(r"-p (\{.*\})", line).group(1))
assert payload["stringData"] == {
    "ADMIT_HARD_GPU_NODES": "0", "ADMIT_HARD_RUNS": "0",
    "ADMIT_HARD_SANDBOXES": "0", "ADMIT_SOFT_GPU_NODES": "0",
    "ADMIT_SOFT_RUNS": "0", "ADMIT_SOFT_SANDBOXES": "0",
    "ADMIT_TREE_MAX_DEPTH": "0", "ADMIT_TREE_MAX_NODES": "0",
}, payload["stringData"]
PY
api_render="$(grep -F -- "--show-only templates/api-deployment.yaml" "$capture" | tail -1)"
case "$api_render" in
  *"--set-string api.admit"*|*"--set features."*)
    echo "an upgrade with no rollout key set still forwarded one: $api_render" >&2
    exit 1 ;;
esac

checksum_default="$(grep -o 'checksum/rollout-config: [^ ]*' "$apply_body" | head -1 || true)"
[ "$checksum_staged" != "$checksum_default" ] || {
  echo "clearing the ceilings did not change checksum/rollout-config, so the pods would not restart" >&2
  exit 1
}

# ── A namespace installed in the removed kubernetes mode ──
# Its Secret records CLAW_DEPLOY_MODE=kubernetes; the upgrade is refused before anything is rendered.
: >"$capture"
if env -i HOME="$tmp/home" PATH="$tmp/bin:/usr/bin:/bin" HELM_CAPTURE="$capture" \
  MOCK_HELM_STATUS=0 MOCK_DEPLOY_MODE="kubernetes" TAG="release-test-mode" \
  bash "$repo_root/claw/deploy/upgrade.sh" -n "$namespace" --dry-run \
    >"$tmp/upgrade-mode.log" 2>&1; then
  echo "an upgrade of a kubernetes-mode namespace was not refused" >&2
  command cat "$tmp/upgrade-mode.log" >&2
  exit 1
fi
grep -q 'primus-claw-secrets.*CLAW_DEPLOY_MODE=kubernetes' "$tmp/upgrade-mode.log" || {
  echo "the refusal does not name the deployed CLAW_DEPLOY_MODE" >&2
  command cat "$tmp/upgrade-mode.log" >&2
  exit 1
}
grep -q -- '--show-only' "$capture" && { echo "a kubernetes-mode namespace was rendered before the refusal" >&2; exit 1; }

# ── Sandbox endpoints ──
# A blank endpoint in the values file renders the default of the Sandbox namespace.
printf '\nSANDBOX_ROUTER_URL=\nSANDBOX_ADMIN_URL=""\n' >>"$default_values_file"
env HOME="$tmp/home" PATH="$tmp/bin:$PATH" HELM_VALUES_CAPTURE="$values_capture" \
  NAMESPACE="$default_namespace" DOMAIN="persist.example" SANDBOX_NAMESPACE="sbx-system" \
  STORAGE_CLASS="release-test-sc" MOCK_TAG="release-test" TAG="release-test" \
  S3_ACCESS_KEY="ak" S3_SECRET_KEY="sk" AUTH_INTERNAL_TOKEN="release-test-token" \
  bash "$repo_root/claw/deploy/deploy.sh" \
    --skip-pgo --skip-nats --skip-pg --skip-lifecycle --skip-shared-assets \
    >"$tmp/deploy-endpoints.log" 2>&1 || { command cat "$tmp/deploy-endpoints.log" >&2; exit 1; }
python3 - "$values_capture" <<'PY'
import json, sys
with open(sys.argv[1], encoding="utf-8") as f:
    secret = json.load(f)["secret"]
want = "http://agent-sandbox-router.sbx-system.svc.cluster.local:8080"
for key in ("sandboxRouterUrl", "sandboxAdminUrl"):
    assert secret.get(key) == want, f"blank endpoint: {key}={secret.get(key)!r}"
PY

# The Sandbox namespace is recorded, so a deploy that does not name it derives the same endpoints.
grep -qx 'SANDBOX_NAMESPACE="sbx-system"' "$default_values_file" || {
  echo "the Sandbox namespace was not recorded in the values file" >&2
  exit 1
}

# An upgrade patches a configured management Router into the Secret, resets it to the default of the Sandbox namespace when
# the values file holds a blank one, and leaves the key alone when the file does not name it.
upgrade_patch() {
  : >"$tmp/kubectl.args"
  : >"$capture"
  env -i HOME="$tmp/home" PATH="$tmp/bin:/usr/bin:/bin" KUBECTL_CAPTURE="$tmp/kubectl.args" HELM_CAPTURE="$capture" \
    MOCK_HELM_STATUS=0 TAG="release-test-endpoint" \
    bash "$repo_root/claw/deploy/upgrade.sh" -n "$default_namespace" --only-api --dry-run \
      >"$tmp/upgrade-endpoint.log" 2>&1 || { command cat "$tmp/upgrade-endpoint.log" >&2; exit 1; }
  grep 'patch secret primus-claw-secrets' "$tmp/kubectl.args" >"$tmp/patch.args"
}
sed -i 's|^SANDBOX_ADMIN_URL=.*$|SANDBOX_ADMIN_URL="https://admin.example"|' "$default_values_file"
upgrade_patch
grep -q '"SANDBOX_ADMIN_URL": "https://admin.example"' "$tmp/patch.args" || {
  echo "an upgrade did not patch the configured SANDBOX_ADMIN_URL" >&2
  exit 1
}
# The rendered API Deployment is given the same address, whose checksum starts pods that read the new Secret.
grep -q 'secret.sandboxAdminUrl=https://admin.example' "$capture" || {
  echo "an upgrade did not render the configured SANDBOX_ADMIN_URL into the API Deployment" >&2
  exit 1
}

sed -i 's|^SANDBOX_ADMIN_URL=.*$|SANDBOX_ADMIN_URL=""|' "$default_values_file"
upgrade_patch
default_admin_url="http://agent-sandbox-router.sbx-system.svc.cluster.local:8080"
grep -q "\"SANDBOX_ADMIN_URL\": \"$default_admin_url\"" "$tmp/patch.args" || {
  echo "an upgrade did not reset a cleared SANDBOX_ADMIN_URL to its default" >&2
  exit 1
}
grep -q "secret.sandboxAdminUrl=$default_admin_url" "$capture" || {
  echo "an upgrade did not render the reset SANDBOX_ADMIN_URL into the API Deployment" >&2
  exit 1
}
grep -qx 'SANDBOX_ADMIN_URL=""' "$default_values_file" || {
  echo "an upgrade recorded the derived SANDBOX_ADMIN_URL" >&2
  exit 1
}
sed -i '/^SANDBOX_ADMIN_URL=/d' "$default_values_file"
upgrade_patch
if grep -q 'sandboxAdminUrl' "$capture" || grep -q 'SANDBOX_ADMIN_URL' "$tmp/patch.args"; then
  echo "an upgrade changed a SANDBOX_ADMIN_URL the values file does not name" >&2
  exit 1
fi

echo "deploy values persistence: ok"
