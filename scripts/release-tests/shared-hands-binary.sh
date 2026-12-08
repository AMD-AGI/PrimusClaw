#!/usr/bin/env bash
# Copyright Advanced Micro Devices, Inc.
# SPDX-License-Identifier: MIT

# The hands-binary on the shared mount (CLAW_DEPLOY_ROOT/<ns>/hands-binary) has to be the
# binary of the Brain that runs.
#
# A sandbox runs the mount's file only if its sha256 is the one Brain hashed from its own
# /app/hands-binary; any other file is never run and the sandbox downloads ~90MB from Brain.
# So a deploy path that leaves a file of another build on the mount does not break anything
# loudly: every sandbox just goes to the slow path. Three paths used to do exactly that
# (--only-brain copied from the API pod, which it had not upgraded; --rollback left the
# newer binary; --only-hands wrote the binary of a TAG Brain was not running), and
# deploy.sh copied before the chart was applied, from the API pod of the release being
# replaced. This drives each path against a stateful kubectl and asserts what lands on
# the mount, from which pod, and that nothing that must not run does.

set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
tmp="$(mktemp -d)"
namespace="claw-shared-hands-$$"
values_file="$repo_root/claw/deploy/values.${namespace}.env"
cleanup() {
  rm -rf "$tmp"
  rm -f "$values_file"
}
trap cleanup EXIT

mkdir -p "$tmp/bin" "$tmp/home" "$tmp/state" "$tmp/mount"
mount_file="$tmp/mount/$namespace/hands-binary"
capture="$tmp/kubectl.log"

cat >"$tmp/bin/helm" <<'EOF'
#!/usr/bin/env bash
s="$MOCK_STATE"
case "${1:-}" in
  status) exit "${MOCK_HELM_STATUS:-1}" ;;
  template)
    printf 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: mock\nspec:\n  replicas: 1\n'
    ;;
  upgrade)
    # The chart apply of deploy.sh: Brain now runs MOCK_APPLY_TAG, next to the old pods.
    case " $* " in *" --dry-run "*) exit 0 ;; esac
    if [ -n "${MOCK_APPLY_TAG:-}" ]; then
      tag="$MOCK_APPLY_TAG"; hash="h-$tag"
      rev=$(( $(cat "$s/rev" 2>/dev/null || echo 0) + 1 ))
      cat "$s/brain_tag" >"$s/prev_tag" 2>/dev/null || true
      printf '%s' "$tag" >"$s/brain_tag"; printf '%s' "$rev" >"$s/rev"
      printf '%s %s\n' "$rev" "$hash" >>"$s/rs"
      printf 'brain-%s %s true %s\n' "$hash" "$tag" "$hash" >>"$s/pods"
    fi
    ;;
esac
exit 0
EOF

# A cluster with one Brain Deployment, its ReplicaSets and pods, an API pod that is
# never rolled and a NATS box. Reads are answered from files in $MOCK_STATE, so what a
# path reads depends on what it did before: a rollout adds the new ReplicaSet and its pods
# beside the old ones and only `rollout status` retires the old ones, which is the
# window the copy must not trust. A pod's bytes are named by its ReplicaSet's hash, and
# two ReplicaSets can carry one tag (a tag pushed again), as a real cluster allows.
#   pods: <name> <tag> <ready> <hash>      rs: <revision> <hash>      rev: the Deployment's
cat >"$tmp/bin/kubectl" <<'EOF'
#!/usr/bin/env bash
s="$MOCK_STATE"
args="$*"
printf '%s\n' "$args" >>"$KUBECTL_CAPTURE"
cur_tag() { cat "$s/brain_tag" 2>/dev/null || true; }
cur_rev() { cat "$s/rev" 2>/dev/null || true; }
# Brain is rolled to a new template: a new revision, a ReplicaSet and a pod for it.
# MOCK_NEW_HASH names the ReplicaSet (a tag pushed again keeps its tag and changes it).
roll() {
  local tag="$1" hash="${2:-${MOCK_NEW_HASH:-h-$1}}" rev
  rev=$(( $(cur_rev) + 1 ))
  cur_tag >"$s/prev_tag"
  printf '%s' "$tag" >"$s/brain_tag"; printf '%s' "$rev" >"$s/rev"
  printf '%s %s\n' "$rev" "$hash" >>"$s/rs"
  printf 'brain-%s %s true %s\n' "$hash" "$tag" "$hash" >>"$s/pods"
}
# The controller is slow to act on an applied spec (MOCK_LAG): the template, and so the tag
# label, change at once, but the revision, the ReplicaSet and its pod only appear when
# `rollout status`, which waits for the controller, returns.
finish_lagging_roll() {
  [ -e "$s/pending" ] || return 0
  local tag hash rev
  tag="$(cat "$s/pending")"; hash="${MOCK_NEW_HASH:-h-$tag}"; rev=$(( $(cur_rev) + 1 ))
  printf '%s' "$rev" >"$s/rev"
  printf '%s %s\n' "$rev" "$hash" >>"$s/rs"
  printf 'brain-%s %s true %s\n' "$hash" "$tag" "$hash" >>"$s/pods"
  rm -f "$s/pending"
}
current_hash() { awk -v r="$(cur_rev)" '$1 == r { print $2; exit }' "$s/rs"; }
case "$args" in
  *"config current-context"*) echo release-test; exit 0 ;;
  *"get sc"*) printf 'fast (default)\n'; exit 0 ;;
  *"get deployment/primus-claw-brain"*)
    t="$(cur_tag)"; [ -n "$t" ] || exit 1
    case "$args" in
      *"brain-version"*) printf '%s' "$t" ;;
      *'deployment\.kubernetes\.io/revision'*)
        printf '%s' "$(cur_rev)"
        # MOCK_RETAG_AFTER_READ="<n> <tag>": Brain is rolled right after the n-th read of its revision.
        n=$(( $(cat "$s/reads" 2>/dev/null || echo 0) + 1 )); printf '%s' "$n" >"$s/reads"
        if [ -n "${MOCK_RETAG_AFTER_READ:-}" ] && [ "$n" = "${MOCK_RETAG_AFTER_READ%% *}" ]; then
          roll "${MOCK_RETAG_AFTER_READ#* }"
        fi ;;
      *"spec.replicas"*) printf '1' ;;
      *"containers[0].image"*) printf 'registry.example/claw:%s' "$t" ;;
    esac
    exit 0 ;;
  *"get deployment/"*) exit 1 ;;
  *"get rs "*) awk '{ print $1, $2 }' "$s/rs"; exit 0 ;;
  *"get pods"*)
    case "$args" in
      *"nats-box"*) echo nats-box-0 ;;
      *"component=primus-claw-api"*)
        case "$args" in
          *"spec.containers"*) printf 'registry.example/claw:%s true\n' "${MOCK_APPLY_TAG:-none}" ;;
          *) echo api-old ;;
        esac ;;
      *"pod-template-hash="*)
        want="$(printf '%s' "$args" | sed -n 's/.*pod-template-hash=\([^ ,]*\).*/\1/p')"
        awk -v h="$want" '$4 == h { print $1, $3 }' "$s/pods" ;;
      *"brain-version="*)
        want="$(printf '%s' "$args" | sed -n 's/.*brain-version=\([^ ,]*\).*/\1/p')"
        awk -v t="$want" '$2 == t && $3 == "true" { print "true" }' "$s/pods" ;;
      *"component=primus-claw-brain"*)
        t="$(cur_tag)"; [ -z "$t" ] || printf 'registry.example/claw:%s true\n' "$t" ;;
    esac
    exit 0 ;;
  *"rollout undo"*)
    # Back to the previous revision: its ReplicaSet becomes the newest revision.
    old="$(cur_tag)"; new="$(cat "$s/prev_tag")"; rev=$(( $(cur_rev) + 1 ))
    hash="h-$new"
    awk -v h="$hash" -v r="$rev" '$2 == h { print r, h; next } { print }' "$s/rs" >"$s/rs.new"; mv "$s/rs.new" "$s/rs"
    printf '%s' "$new" >"$s/brain_tag"; printf '%s' "$old" >"$s/prev_tag"; printf '%s' "$rev" >"$s/rev"
    grep -q " $hash\$" "$s/pods" || printf 'brain-%s %s true %s\n' "$hash" "$new" "$hash" >>"$s/pods"
    exit 0 ;;
  *"rollout status"*)
    [ -z "${MOCK_ROLLOUT_FAILS:-}" ] || { echo "error: timed out waiting for the condition" >&2; exit 1; }
    finish_lagging_roll
    h="$(current_hash)"; awk -v h="$h" '$4 == h' "$s/pods" >"$s/pods.new"; mv "$s/pods.new" "$s/pods"
    exit 0 ;;
  "apply "*|*" apply "*)
    case " $args " in *" --dry-run"*) exit 0 ;; esac
    case "$args" in
      *"brain-deployment.yaml"*)
        [ -n "${MOCK_APPLY_TAG:-}" ] || exit 0
        if [ -n "${MOCK_LAG:-}" ]; then
          cur_tag >"$s/prev_tag"; printf '%s' "$MOCK_APPLY_TAG" >"$s/brain_tag"; printf '%s' "$MOCK_APPLY_TAG" >"$s/pending"
        else
          roll "$MOCK_APPLY_TAG"
        fi ;;
    esac
    exit 0 ;;
  "exec "*|*" exec "*)
    case "$args" in
      *"nats kv put"*)
        printf '%s' "$args" | sed -n "s/.*kv put BRAIN_REGISTRY 'brain.min_version' '\([^']*\)'.*/\1/p" >"$s/kv"
        exit 0 ;;
      *"nats kv get"*) cat "$s/kv"; exit 0 ;;
    esac
    # kubectl -n <ns> exec <pod> -c brain -- cat /app/hands-binary
    [ -z "${MOCK_EXEC_FAIL:-}" ] || { echo "error: unable to upgrade connection" >&2; exit 1; }
    pod=""; prev=""
    for a in $args; do [ "$prev" = exec ] && pod="$a"; prev="$a"; done
    h="$(awk -v p="$pod" '$1 == p { print $4 }' "$s/pods")"
    if [ -n "$h" ]; then printf 'HANDS-OF-%s' "${h#h-}"; else printf 'HANDS-OF-UNKNOWN-POD-%s' "$pod"; fi
    # Another run rolls Brain while this copy is being taken.
    if [ -n "${MOCK_RETAG_ON_EXEC:-}" ] && [ ! -e "$s/retagged" ]; then : >"$s/retagged"; roll "$MOCK_RETAG_ON_EXEC"; fi
    exit 0 ;;
  *"get secret"*|*"get deploy"*|*"get statefulset"*|*"get pod"*)
    case " $args " in *" --ignore-not-found "*) exit 0 ;; esac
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

# Brain runs $1 with a Ready pod of it, and ran $2 before (the revision a rollback goes to).
# The old pod of the revision before stays beside it: a copy taken from the wrong pod shows
# up in the file.
cluster() {
  local running="$1" before="${2:-}"
  : >"$capture"
  printf '%s' "$running" >"$tmp/state/brain_tag"
  printf '%s' "$before" >"$tmp/state/prev_tag"
  : >"$tmp/state/kv"
  : >"$tmp/state/reads"
  rm -f "$tmp/state/retagged" "$tmp/state/pending"
  : >"$tmp/state/rs"
  : >"$tmp/state/pods"
  if [ -n "$before" ]; then
    printf '1 h-%s\n' "$before" >>"$tmp/state/rs"
    printf '2' >"$tmp/state/rev"
    printf 'brain-h-%s %s true h-%s\n' "$before" "$before" "$before" >>"$tmp/state/pods"
  else
    printf '1' >"$tmp/state/rev"
  fi
  printf '%s h-%s\n' "$(command cat "$tmp/state/rev")" "$running" >>"$tmp/state/rs"
  printf 'brain-h-%s %s true h-%s\n' "$running" "$running" "$running" >>"$tmp/state/pods"
  rm -rf "$tmp/mount"; mkdir -p "$tmp/mount/$namespace"
  printf 'STALE' >"$mount_file"
}

# run_script <deploy|upgrade> <expected exit: 0|fail> <log name> [env VAR=val ...] -- args...
run_script() {
  local script="$1" want="$2" name="$3"; shift 3
  local envs=()
  while [ "$1" != "--" ]; do envs+=("$1"); shift; done
  shift
  local rc=0
  env HOME="$tmp/home" PATH="$tmp/bin:$PATH" MOCK_STATE="$tmp/state" KUBECTL_CAPTURE="$capture" \
    MOCK_HELM_STATUS=0 NAMESPACE="$namespace" CLAW_DEPLOY_ROOT="$tmp/mount" \
    DOMAIN="shared-hands.example" STORAGE_CLASS="release-test-sc" \
    S3_ACCESS_KEY="ak" S3_SECRET_KEY="sk" AUTH_INTERNAL_TOKEN="release-test-token" "${envs[@]}" \
    bash "$repo_root/claw/deploy/$script.sh" "$@" >"$tmp/$name.log" 2>&1 || rc=$?
  if [ "$want" = 0 ] && [ "$rc" -ne 0 ]; then
    echo "$name: expected success, exit $rc" >&2; command cat "$tmp/$name.log" >&2; exit 1
  fi
  if [ "$want" = fail ] && [ "$rc" -eq 0 ]; then
    echo "$name: expected a refusal, exit 0" >&2; command cat "$tmp/$name.log" >&2; exit 1
  fi
}

mount_is() {
  local phase="$1" want="$2" got
  got="$(command cat "$mount_file" 2>/dev/null || echo '<missing>')"
  [ "$got" = "$want" ] || {
    echo "$phase: the mount holds '$got', want '$want'" >&2
    command cat "$tmp/$phase.log" >&2 || true
    exit 1
  }
  # The copy is written beside the file and renamed over it; nothing may be left behind.
  if compgen -G "$tmp/mount/$namespace/.hands-binary.*" >/dev/null; then
    echo "$phase: a temporary copy was left on the mount" >&2; exit 1
  fi
}

never_exec_on() {
  local phase="$1" pod="$2"
  if grep -q " exec $pod " "$capture"; then
    echo "$phase: hands-binary was read from $pod" >&2; exit 1
  fi
}

# ── --only-brain: the new Brain's binary, not the API pod's, not the old pod's ──
cluster OLD
run_script upgrade 0 only-brain MOCK_APPLY_TAG=NEW TAG=NEW -- -n "$namespace" --only-brain --skip-health
mount_is only-brain "HANDS-OF-NEW"
never_exec_on only-brain api-old
never_exec_on only-brain brain-h-OLD
# The copy waits for the rollout to have completed: only the new pods are left by then.
roll_line="$(grep -n "rollout status deployment/primus-claw-brain" "$capture" | tail -1 | cut -d: -f1)"
cp_line="$(grep -n " exec brain-h-NEW " "$capture" | head -1 | cut -d: -f1)"
[ -n "$roll_line" ] && [ -n "$cp_line" ] && [ "$roll_line" -lt "$cp_line" ] || {
  echo "only-brain: the copy did not follow the Brain rollout (rollout=$roll_line copy=$cp_line)" >&2
  exit 1
}

# ── The whole upgrade: same file, written once the new Brain pods are Ready ──
cluster OLD
run_script upgrade 0 full MOCK_APPLY_TAG=NEW TAG=NEW -- -n "$namespace" --skip-health
mount_is full "HANDS-OF-NEW"
never_exec_on full api-old
grep -q " exec brain-h-NEW " "$capture" || {
  echo "full: hands-binary was not read from a new Brain pod" >&2; exit 1
}

# ── A first install: there is no Brain before the apply, so the file is written after it ──
cluster NEW
: >"$tmp/state/brain_tag"; : >"$tmp/state/rev"; : >"$tmp/state/rs"; : >"$tmp/state/pods"
run_script upgrade 0 first-install MOCK_APPLY_TAG=NEW TAG=NEW -- -n "$namespace" --only-brain --skip-health
mount_is first-install "HANDS-OF-NEW"

# ── --rollback: the reverted Brain's binary replaces the newer one ──
cluster NEW OLD
run_script upgrade 0 rollback -- -n "$namespace" --rollback --skip-health
mount_is rollback "HANDS-OF-OLD"
never_exec_on rollback api-old
# The fleet takes work first: brain.min_version is re-pointed before the copy.
kv_line="$(grep -n "kv put BRAIN_REGISTRY" "$capture" | head -1 | cut -d: -f1)"
cp_line="$(grep -n " exec brain-h-OLD " "$capture" | head -1 | cut -d: -f1)"
[ -n "$kv_line" ] && [ -n "$cp_line" ] && [ "$kv_line" -lt "$cp_line" ] || {
  echo "rollback: the copy did not follow the re-pointing of brain.min_version (kv=$kv_line copy=$cp_line)" >&2
  exit 1
}

# ── --only-hands: rewrites from the Brain that runs, and refuses any other TAG ──
cluster NEW OLD
run_script upgrade 0 only-hands TAG=NEW -- -n "$namespace" --only-hands
mount_is only-hands "HANDS-OF-NEW"

cluster NEW OLD
run_script upgrade fail only-hands-other-tag TAG=OTHER -- -n "$namespace" --only-hands
mount_is only-hands-other-tag "STALE"
grep -q "runs NEW, not TAG=OTHER" "$tmp/only-hands-other-tag.log" || {
  echo "only-hands-other-tag: the refusal does not name the tag Brain runs" >&2
  command cat "$tmp/only-hands-other-tag.log" >&2; exit 1
}

# ── A tag that was pushed again: the pods of the build being replaced carry the same tag ──
# The label cannot tell them apart; the Deployment's revision can. (The old pod is listed
# first, as a name-ordered or creation-ordered listing would have it.)
cluster NEW OLD
: >"$tmp/state/pods"; : >"$tmp/state/rs"
printf 'brain-old-build latest true h-OLDBUILD\nbrain-new-build latest true h-NEWBUILD\n' >"$tmp/state/pods"
printf '1 h-OLDBUILD\n2 h-NEWBUILD\n' >"$tmp/state/rs"
printf 'latest' >"$tmp/state/brain_tag"; printf '2' >"$tmp/state/rev"
run_script upgrade 0 pushed-again TAG=latest -- -n "$namespace" --only-hands
mount_is pushed-again "HANDS-OF-NEWBUILD"
never_exec_on pushed-again brain-old-build

# ── A tag pushed again, rolled by an upgrade: nothing before `rollout status` says which pods are new ──
# wait_for_new_pods_ready counts Ready pods by tag, and the pods being replaced carry the same
# one, so it passes at once; and the controller has not acted on the applied spec yet, so the
# Deployment still reports the old revision. Copying then would take the old build's file.
cluster latest
: >"$tmp/state/pods"; : >"$tmp/state/rs"
printf 'brain-h-OLDBUILD latest true h-OLDBUILD\n' >"$tmp/state/pods"
printf '1 h-OLDBUILD\n' >"$tmp/state/rs"
run_script upgrade 0 reused-tag-rollout MOCK_LAG=1 MOCK_NEW_HASH=h-NEWBUILD MOCK_APPLY_TAG=latest TAG=latest -- -n "$namespace" --only-brain --skip-health
mount_is reused-tag-rollout "HANDS-OF-NEWBUILD"
never_exec_on reused-tag-rollout brain-h-OLDBUILD

# ── --only-hands after a rollout somebody else started (helm by hand): the label is new, the revision not yet ──
cluster OLD
printf 'NEW' >"$tmp/state/brain_tag"; printf 'NEW' >"$tmp/state/pending"
run_script upgrade 0 only-hands-mid-rollout TAG=NEW -- -n "$namespace" --only-hands
mount_is only-hands-mid-rollout "HANDS-OF-NEW"
never_exec_on only-hands-mid-rollout brain-h-OLD

# ── ... and one whose rollout does not complete leaves the mount alone ──
cluster OLD
printf 'NEW' >"$tmp/state/brain_tag"; printf 'NEW' >"$tmp/state/pending"
run_script upgrade 0 only-hands-stuck MOCK_ROLLOUT_FAILS=1 TAG=NEW -- -n "$namespace" --only-hands
mount_is only-hands-stuck "STALE"
grep -q "Brain's rollout did not complete" "$tmp/only-hands-stuck.log" || {
  echo "only-hands-stuck: no warning that the rollout did not complete" >&2; command cat "$tmp/only-hands-stuck.log" >&2; exit 1
}

# ── Paths that leave Brain alone, or are told to leave the mount alone ──
cluster OLD
run_script upgrade 0 only-api MOCK_APPLY_TAG=NEW TAG=NEW -- -n "$namespace" --only-api --skip-health
mount_is only-api "STALE"

cluster OLD
run_script upgrade 0 skip-assets MOCK_APPLY_TAG=NEW TAG=NEW -- -n "$namespace" --only-brain --skip-health --skip-shared-assets
mount_is skip-assets "STALE"

cluster NEW OLD
run_script upgrade 0 rollback-skip -- -n "$namespace" --rollback --skip-health --skip-shared-assets
mount_is rollback-skip "STALE"

cluster OLD
run_script upgrade 0 dry-run MOCK_APPLY_TAG=NEW TAG=NEW -- -n "$namespace" --only-brain --dry-run
mount_is dry-run "STALE"
grep -q "\[dry-run\] copy /app/hands-binary out of a Ready Brain pod" "$tmp/dry-run.log" || {
  echo "dry-run: the shared-asset step is not shown" >&2; command cat "$tmp/dry-run.log" >&2; exit 1
}

# ── A copy that fails costs a warning, never the run ──
# On a rollback that matters most: the key has to be re-pointed first and the run has to
# finish, because the fleet is drained until it is.
cluster OLD
run_script upgrade 0 copy-fails MOCK_EXEC_FAIL=1 MOCK_APPLY_TAG=NEW TAG=NEW -- -n "$namespace" --only-brain --skip-health
mount_is copy-fails "STALE"
grep -q "WARN: copying hands-binary" "$tmp/copy-fails.log" || {
  echo "copy-fails: no warning" >&2; command cat "$tmp/copy-fails.log" >&2; exit 1
}

# ── A copy that another run overtakes is not left on the mount ──
# The run that rolled Brain writes its own file, but this one must not undo it, and when
# it is the last writer it has to leave the file of the Brain that runs: it copies again.
# Brain is rolled while the copy is taken (the bytes in hand are dropped, not renamed)...
cluster OLD
run_script upgrade 0 overtaken MOCK_RETAG_ON_EXEC=LATER MOCK_APPLY_TAG=NEW TAG=NEW -- -n "$namespace" --only-brain --skip-health
mount_is overtaken "HANDS-OF-LATER"
grep -q "copying again for the Brain that runs now (attempt 1 of 3)" "$tmp/overtaken.log" || {
  echo "overtaken: the copy was not taken again" >&2; command cat "$tmp/overtaken.log" >&2; exit 1
}
# ...and between the last look at the tag and the rename, which is the gap a recheck
# before the rename cannot close: the file written is the old Brain's, so it is rewritten.
# (Reads of the revision, per attempt: the start, the check before the rename and the check
# after it; the roll lands right after the second, so only the third can see it.)
cluster NEW OLD
run_script upgrade 0 overtaken-late MOCK_RETAG_AFTER_READ="2 LATER" TAG=NEW -- -n "$namespace" --only-hands
mount_is overtaken-late "HANDS-OF-LATER"
grep -q "copying again for the Brain that runs now (attempt 1 of 3)" "$tmp/overtaken-late.log" || {
  echo "overtaken-late: the file written was not replaced" >&2; command cat "$tmp/overtaken-late.log" >&2; exit 1
}

cluster NEW OLD
run_script upgrade 0 rollback-copy-fails MOCK_EXEC_FAIL=1 -- -n "$namespace" --rollback --skip-health
mount_is rollback-copy-fails "STALE"
[ "$(command cat "$tmp/state/kv")" = "OLD" ] || {
  echo "rollback-copy-fails: brain.min_version was not re-pointed" >&2; exit 1
}

# ── deploy.sh: after the chart is applied and rolled, from the new Brain ──
# The API pod it used to read is the one of the release being replaced.
cluster OLD
run_script deploy 0 deploy MOCK_APPLY_TAG=NEW TAG=NEW -- --skip-pgo --skip-nats --skip-pg --skip-lifecycle
mount_is deploy "HANDS-OF-NEW"
never_exec_on deploy api-old
roll_line="$(grep -n "rollout status deployment/primus-claw-brain" "$capture" | tail -1 | cut -d: -f1)"
cp_line="$(grep -n " exec brain-h-NEW " "$capture" | head -1 | cut -d: -f1)"
[ -n "$roll_line" ] && [ -n "$cp_line" ] && [ "$roll_line" -lt "$cp_line" ] || {
  echo "deploy: the copy did not follow the Brain rollout (rollout=$roll_line copy=$cp_line)" >&2
  exit 1
}

echo "shared hands-binary: every path leaves Brain's own binary on the mount"
