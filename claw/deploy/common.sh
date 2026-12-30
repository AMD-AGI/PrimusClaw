#!/usr/bin/env bash
# Copyright Advanced Micro Devices, Inc.
# SPDX-License-Identifier: MIT

# ═══════════════════════════════════════════════════════════════════════════
# Shared variables and helper functions for deploy.sh / upgrade.sh.
# Source this file — do NOT execute directly.
#
# Usage (in deploy.sh / upgrade.sh):
#   SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
#   source "$SCRIPT_DIR/common.sh"
# ═══════════════════════════════════════════════════════════════════════════

# ── Environment defaults ─────────────────────────────────────────────────
NAMESPACE="${NAMESPACE:-primus-claw}"
# REGISTRY and REPOSITORY name the image, $REGISTRY/$REPOSITORY:$TAG; both are settled after the values file is read (below).
REGISTRY="${REGISTRY:-}"
REPOSITORY="${REPOSITORY:-}"
TAG="${TAG:-}"
STORAGE_CLASS="${STORAGE_CLASS:-}"
DOMAIN="${DOMAIN:-}"
INGRESS_PATH="${INGRESS_PATH:-/claw-api}"
CLAW_DEPLOY_ROOT="${CLAW_DEPLOY_ROOT:-}"

# Shared volume asset paths (derived from CLAW_DEPLOY_ROOT)
NODE_TARBALL_NAME="${NODE_TARBALL_NAME:-node-v22.15.0-linux-x64.tar.xz}"
NODE_TARBALL_URL="${NODE_TARBALL_URL:-https://nodejs.org/dist/v22.15.0/${NODE_TARBALL_NAME}}"
HARNESS_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

# Helm chart is the single source of truth for every Claw manifest (API,
# Brain, Secret, Services, Ingress, PostgresCluster).
# deploy.sh installs the full release; upgrade.sh renders individual
# templates from it via render_chart (see below).
CLAW_CHART_DIR="${CLAW_CHART_DIR:-$SCRIPT_DIR/charts/claw}"

# ── Logging ──────────────────────────────────────────────────────────────
_SCRIPT_LABEL="${_SCRIPT_LABEL:-claw}"
log()  { echo "[$_SCRIPT_LABEL] $(date +%H:%M:%S) $*"; }
fail() { echo "[$_SCRIPT_LABEL] ERROR: $*" >&2; exit 1; }

# ── NATS prod-user retirement, as a durable cluster fact ─────────────────
# shellcheck source=./nats-prod-retirement.sh
source "$SCRIPT_DIR/nats-prod-retirement.sh"

# ── StorageClass selection ───────────────────────────────────────────────
# Chooses the StorageClass for the PostgresCluster + NATS PVCs. Honors an
# explicit STORAGE_CLASS env; otherwise lists `kubectl get sc` and prompts.
# Non-interactive (no TTY) falls back to the cluster default SC (or the first
# listed). An empty listing leaves STORAGE_CLASS unset (k8s default applies).
select_storage_class() {
  if [ -n "${STORAGE_CLASS:-}" ]; then
    log "storage class: $STORAGE_CLASS (from env)"
    return 0
  fi

  local names default_sc
  names="$(kubectl get sc --no-headers 2>/dev/null | awk '{print $1}' || true)"
  if [ -z "$names" ]; then
    log "WARN: no StorageClass found via 'kubectl get sc'; leaving STORAGE_CLASS unset (cluster default applies)."
    return 0
  fi
  default_sc="$(kubectl get sc --no-headers 2>/dev/null | awk '/\(default\)/{print $1; exit}' || true)"

  # Non-interactive (CI / piped stdin): use the cluster default, else the first.
  if [ ! -t 0 ]; then
    STORAGE_CLASS="${default_sc:-${names%%$'\n'*}}"
    log "storage class: $STORAGE_CLASS (non-interactive default)"
    return 0
  fi

  echo "Available StorageClasses${default_sc:+ (cluster default: $default_sc)}:" >&2
  local opt
  PS3="Select StorageClass by number: "
  select opt in $names; do
    if [ -n "$opt" ]; then STORAGE_CLASS="$opt"; break; fi
    echo "Invalid selection; enter a listed number." >&2
  done
  log "storage class: $STORAGE_CLASS (selected)"
}

# ── Per-env values loader ────────────────────────────────────────────────
# Source deploy/values.<NAMESPACE>.env (gitignored) so deploy.sh can feed
# env-specific values (S3_*, AUTH_INTERNAL_TOKEN, ...) into the Helm chart.
#
# Bootstrap policy:
#   * File exists  -> trust it verbatim (preserves USER_ENV_ENCRYPTION_KEY
#                     across redeploys; shell env vars are IGNORED).
#   * File missing -> create it from current shell env vars; auto-generate
#                     USER_ENV_ENCRYPTION_KEY when shell didn't provide one.
#                     Persisted to disk (chmod 600) so future deploys are
#                     reproducible and the encryption key is never silently
#                     regenerated. **WARNING**: if you previously deployed
#                     this namespace, restore the original file from your
#                     secret store BEFORE re-running — a fresh key makes
#                     existing per-user encrypted env vars unreadable.
_VALUES_FILE="${SCRIPT_DIR}/values.${NAMESPACE}.env"
if [ "${DRY_RUN:-false}" = "true" ] && [ ! -f "$_VALUES_FILE" ]; then
  _VALUES_FILE="$(mktemp "/tmp/claw-dry-run-values.${NAMESPACE}.XXXXXX.env")"
  _EPHEMERAL_VALUES_FILE="$_VALUES_FILE"
  cat >"$_VALUES_FILE" <<EOF
AUTH_INTERNAL_TOKEN="${AUTH_INTERNAL_TOKEN:-dry-run-auth-token}"
DOMAIN="${DOMAIN:-dry-run.example}"
S3_ENDPOINT="${S3_ENDPOINT:-https://s3.dry-run.example}"
S3_API_ENDPOINT="${S3_API_ENDPOINT:-https://s3.dry-run.example}"
S3_ACCESS_KEY="${S3_ACCESS_KEY:-dry-run-access}"
S3_SECRET_KEY="${S3_SECRET_KEY:-dry-run-secret}"
USER_ENV_ENCRYPTION_KEY="${USER_ENV_ENCRYPTION_KEY:-01234567890123456789012345678901}"
CLAW_DEPLOY_ROOT="${CLAW_DEPLOY_ROOT:-}"
BRAIN_REPLICAS="${BRAIN_REPLICAS:-3}"
AGENT_SANDBOX_MAX_SESSION_DURATION="${AGENT_SANDBOX_MAX_SESSION_DURATION:-}"
BG_SHELL_ENABLED="${BG_SHELL_ENABLED:-}"
BASH_MAX_TIMEOUT_SEC="${BASH_MAX_TIMEOUT_SEC:-}"
SANDBOX_KEEPALIVE_TARGET_CEILING="${SANDBOX_KEEPALIVE_TARGET_CEILING:-}"
SANDBOX_KEEPALIVE_RECONCILE_RESERVE="${SANDBOX_KEEPALIVE_RECONCILE_RESERVE:-}"
HANDS_CHILD_UID_MIN="${HANDS_CHILD_UID_MIN:-}"
HANDS_CHILD_UID_MAX="${HANDS_CHILD_UID_MAX:-}"
HANDS_CHILD_ISOLATION="${HANDS_CHILD_ISOLATION:-}"
SANDBOX_KEEPALIVE_IDLE_DEADLINE_SEC="${SANDBOX_KEEPALIVE_IDLE_DEADLINE_SEC:-}"
EOF
  chmod 600 "$_VALUES_FILE"
  log "dry-run: using ephemeral placeholder values"
fi
if [ ! -f "$_VALUES_FILE" ]; then
  log "values file $_VALUES_FILE not found — bootstrapping from shell env (one-time)"
  _BOOT_USER_ENV_KEY="${USER_ENV_ENCRYPTION_KEY:-}"
  if [ -z "$_BOOT_USER_ENV_KEY" ]; then
    _BOOT_USER_ENV_KEY="$(openssl rand -base64 32)"
    log "  USER_ENV_ENCRYPTION_KEY: auto-generated (preserved in $_VALUES_FILE — back it up)"
    log "  WARN: if NAMESPACE=$NAMESPACE has prior installs, abort now and restore the original values file; this fresh key cannot decrypt existing per-user env vars."
  else
    log "  USER_ENV_ENCRYPTION_KEY: inherited from shell env (persisted to $_VALUES_FILE)"
  fi
  # AUTH_INTERNAL_TOKEN must match the SaFE apiserver token, so it is left for
  # the operator to supply (the post-source guard fails if it stays empty).
  _BOOT_AUTH_TOKEN="${AUTH_INTERNAL_TOKEN:-}"
  if [ -n "$_BOOT_AUTH_TOKEN" ]; then
    log "  AUTH_INTERNAL_TOKEN: inherited from shell env (persisted to $_VALUES_FILE)"
  fi
  cat > "$_VALUES_FILE" <<EOF
# Auto-generated by deploy/common.sh on $(date -Iseconds) for NAMESPACE=${NAMESPACE}.
# CRITICAL: USER_ENV_ENCRYPTION_KEY (per-user env decryption) below must NEVER
# change after the first install — a new value makes existing encrypted rows
# unusable (rotation playbook — claw/docs/user-env-vars-design.md §8.3). Back
# up this file to your team's secret store before running a second deploy.
#
# DOMAIN is required (cluster ingress host). Empty S3_ fields are
# auto-discovered at deploy time from the minio namespace; fill in to override.

AUTH_INTERNAL_TOKEN="${_BOOT_AUTH_TOKEN}"
DOMAIN="${DOMAIN:-}"
S3_ENDPOINT="${S3_ENDPOINT:-}"
S3_API_ENDPOINT="${S3_API_ENDPOINT:-}"
S3_ACCESS_KEY="${S3_ACCESS_KEY:-}"
S3_SECRET_KEY="${S3_SECRET_KEY:-}"

USER_ENV_ENCRYPTION_KEY="${_BOOT_USER_ENV_KEY}"

CLAW_DEPLOY_ROOT="${CLAW_DEPLOY_ROOT:-}"
BRAIN_REPLICAS="${BRAIN_REPLICAS:-3}"

# Sandbox run ceiling, as a Go duration ("48h"). Empty means "whatever the
# chart already says", which is what an install that does not set it gets. They live here rather than only in the shell because
# upgrade.sh re-renders the Brain Deployment from this file alone -- a value
# passed once on the deploy command line and not written down is a value the
# next upgrade silently reverts.
AGENT_SANDBOX_MAX_SESSION_DURATION="${AGENT_SANDBOX_MAX_SESSION_DURATION:-}"

# Doorbell dispatch and the eight admission ceilings. Empty means the chart
# default -- "0" for a ceiling, true for API dispatch, true for Brain
# execution -- and forwards no --set at all, so the shipped default stands.
# Both switches ship ON, so blank is not a canary: leaving RUN_DOORBELL_DISPATCH
# empty gives every API replica doorbell dispatch. Write "false" to hold it off.
# Recorded here for the same reason as the two above: upgrade.sh re-renders
# from this file alone, so a ceiling staged through the chart and not written
# down is reverted by the next ordinary upgrade, mid-canary and with no error.
RUN_DOORBELL_DISPATCH="${RUN_DOORBELL_DISPATCH:-}"
BRAIN_DOORBELL_EXECUTION="${BRAIN_DOORBELL_EXECUTION:-}"

# The API's assertion that every Brain able to receive a task takes a durable
# SQL holder before its execution gate. Empty means the chart default, which is
# on. A fleet rolling up from a release that predates the holder must set this
# to false before the first new API replica starts and blank it again once
# every API and Brain replica is new -- asserted early, a reaper closes
# deliveries that are about to execute. API-only; the Brain never reads it.
RUN_FAT_PREPARING_RECONCILE="${RUN_FAT_PREPARING_RECONCILE:-}"
ADMIT_SOFT_RUNS="${ADMIT_SOFT_RUNS:-}"
ADMIT_HARD_RUNS="${ADMIT_HARD_RUNS:-}"
ADMIT_SOFT_SANDBOXES="${ADMIT_SOFT_SANDBOXES:-}"
ADMIT_HARD_SANDBOXES="${ADMIT_HARD_SANDBOXES:-}"
ADMIT_SOFT_GPU_NODES="${ADMIT_SOFT_GPU_NODES:-}"
ADMIT_HARD_GPU_NODES="${ADMIT_HARD_GPU_NODES:-}"
ADMIT_TREE_MAX_NODES="${ADMIT_TREE_MAX_NODES:-}"
ADMIT_TREE_MAX_DEPTH="${ADMIT_TREE_MAX_DEPTH:-}"

# Background shells, and the foreground bash ceiling in seconds. Empty means
# the chart default, which is off, and the code default the flag implies. They
# live here for the same reason the lifetimes do: upgrade.sh re-renders the
# Brain Deployment from this file alone, so an enablement passed once on the
# command line is one the next upgrade silently reverts.
BG_SHELL_ENABLED="${BG_SHELL_ENABLED:-}"
BASH_MAX_TIMEOUT_SEC="${BASH_MAX_TIMEOUT_SEC:-}"
SANDBOX_KEEPALIVE_TARGET_CEILING="${SANDBOX_KEEPALIVE_TARGET_CEILING:-}"
SANDBOX_KEEPALIVE_RECONCILE_RESERVE="${SANDBOX_KEEPALIVE_RECONCILE_RESERVE:-}"
HANDS_CHILD_UID_MIN="${HANDS_CHILD_UID_MIN:-}"
HANDS_CHILD_UID_MAX="${HANDS_CHILD_UID_MAX:-}"
HANDS_CHILD_ISOLATION="${HANDS_CHILD_ISOLATION:-}"
SANDBOX_KEEPALIVE_IDLE_DEADLINE_SEC="${SANDBOX_KEEPALIVE_IDLE_DEADLINE_SEC:-}"

# "true" keeps the API's PG connection encrypted but skips server-certificate
# validation, which a PGO-managed database needs: no trust store carries its
# CA. Empty means the chart default, verify-full. Recorded here because
# upgrade.sh re-renders the API from this file alone.
PG_SSL_NO_VERIFY="${PG_SSL_NO_VERIFY:-}"

# Name of an existing ConfigMap in the namespace holding PEM certificates for a
# private CA, and the key in it (empty key means the chart default, ca.crt).
# Empty ConfigMap means no extra CA. Recorded here because upgrade.sh
# re-renders api and brain from this file alone.
EXTRA_CA_CERTS_CONFIGMAP="${EXTRA_CA_CERTS_CONFIGMAP:-}"
EXTRA_CA_CERTS_KEY="${EXTRA_CA_CERTS_KEY:-}"

# "true" mounts Secret primus-claw-grant-signing-key into api and sends grants
# to the sandbox Router (grantSigningKey.* in the chart). Empty means off.
# Recorded here because upgrade.sh re-renders api and brain from this file alone.
GRANT_SIGNING_KEY_ENABLED="${GRANT_SIGNING_KEY_ENABLED:-}"
EOF
  chmod 600 "$_VALUES_FILE"
  unset _BOOT_USER_ENV_KEY _BOOT_AUTH_TOKEN
fi
# Shell-env override policy for auto-discovered fields:
#   * file has a NON-EMPTY value -> file wins (operator-pinned)
#   * file leaves the field EMPTY -> shell env wins (CLI ergonomics) ->
#                                    resolve_*_from_cluster fills the rest
# USER_ENV_ENCRYPTION_KEY is intentionally NOT in this list: file is
# always authoritative to prevent accidental key rotation.
_SHELL_DOMAIN="${DOMAIN:-}"
_SHELL_AUTH_INTERNAL_TOKEN="${AUTH_INTERNAL_TOKEN:-}"
_SHELL_S3_ENDPOINT="${S3_ENDPOINT:-}"
_SHELL_S3_API_ENDPOINT="${S3_API_ENDPOINT:-}"
_SHELL_S3_ACCESS_KEY="${S3_ACCESS_KEY:-}"
_SHELL_S3_SECRET_KEY="${S3_SECRET_KEY:-}"
# Fields the file may leave blank for the shell to answer, and which the run
# that answers one records for every run after it: the Doorbell switches and
# admission ceilings, the background-shell runtime's enablement, bash ceiling,
# keepalive bounds and child-UID range, the API's PG certificate policy, and
# the grant signing key, and the sandbox E2B templates and endpoints.
# Adding a key here is all it takes to give it the whole
# capture -> file-wins -> write-back cycle below.
CLAW_RECORDED_KEYS="AGENT_SANDBOX_MAX_SESSION_DURATION
RUN_DOORBELL_DISPATCH BRAIN_DOORBELL_EXECUTION RUN_FAT_PREPARING_RECONCILE
ADMIT_SOFT_RUNS ADMIT_HARD_RUNS ADMIT_SOFT_SANDBOXES ADMIT_HARD_SANDBOXES
ADMIT_SOFT_GPU_NODES ADMIT_HARD_GPU_NODES ADMIT_TREE_MAX_NODES ADMIT_TREE_MAX_DEPTH
BG_SHELL_ENABLED BASH_MAX_TIMEOUT_SEC
SANDBOX_KEEPALIVE_TARGET_CEILING SANDBOX_KEEPALIVE_RECONCILE_RESERVE
SANDBOX_KEEPALIVE_IDLE_DEADLINE_SEC
HANDS_CHILD_UID_MIN HANDS_CHILD_UID_MAX HANDS_CHILD_ISOLATION
PG_SSL_NO_VERIFY
EXTRA_CA_CERTS_CONFIGMAP EXTRA_CA_CERTS_KEY
GRANT_SIGNING_KEY_ENABLED
E2B_HANDS_TEMPLATE E2B_REVIEW_TEMPLATE E2B_CLUSTER_TEMPLATES E2B_HANDS_ENV_NAMES
E2B_API_URL E2B_SANDBOX_URL SANDBOX_NAMESPACE SANDBOX_ROUTER_URL SANDBOX_ADMIN_URL"
for _recorded_key in $CLAW_RECORDED_KEYS; do
  eval "_SHELL_${_recorded_key}=\${${_recorded_key}:-}"
done

set -a
# shellcheck disable=SC1090
source "$_VALUES_FILE"

# The image. Unset, it is a release: docker.io/rocm/primusclaw:<TAG>, TAG claw-<version> (claw-latest the newest). A
# REGISTRY of your own, or a build of main (REGISTRY=docker.io/primussafe TAG=<build>), keeps one repository per image:
# $REGISTRY/claw:<TAG>, unless REPOSITORY names another.
if [ -z "$REGISTRY" ]; then
  REGISTRY=docker.io/rocm
  REPOSITORY="${REPOSITORY:-primusclaw}"
fi
REPOSITORY="${REPOSITORY:-claw}"
set +a

case "${CLAW_DEPLOY_MODE:-safe}" in
  safe) ;;
  *) fail "CLAW_DEPLOY_MODE=${CLAW_DEPLOY_MODE} is not supported: Claw creates every sandbox through the sandbox control plane (E2B_API_URL). Remove CLAW_DEPLOY_MODE from ${_VALUES_FILE} and from the environment or deployment profile (a profile copied from deploy/profile.example.env exports CLAW_DEPLOY_MODE=\"kubernetes\")." ;;
esac
# The deployed Secret records the mode the namespace was installed in. A release
# that left CLAW_DEPLOY_MODE unset installed the kubernetes (BYOK) mode.
_deployed_mode="$(kubectl get secret primus-claw-secrets -n "$NAMESPACE" --ignore-not-found \
  -o jsonpath='{.data.CLAW_DEPLOY_MODE}' 2>/dev/null | base64 -d 2>/dev/null || true)"
case "${_deployed_mode:-safe}" in
  safe) ;;
  *) fail "primus-claw-secrets in $NAMESPACE records CLAW_DEPLOY_MODE=${_deployed_mode}: this namespace was installed in the kubernetes (BYOK) mode, which this release does not run. Its BYOK users and their sessions do not carry over. Install into a new namespace with the sandbox control plane and SaFE or the identity provider, or, to move this namespace, delete the CLAW_DEPLOY_MODE key from primus-claw-secrets and re-run deploy.sh." ;;
esac
unset _deployed_mode

# Backfill BRAIN_CHECKPOINT_KEY.
#
# The block above only writes a values file that does not exist yet, so a
# namespace installed before this key existed sources a file without it. Append
# rather than regenerate: this key must be stable for as long as any sealed
# checkpoint is still within the bucket's 24h TTL, and rewriting the file would
# also disturb USER_ENV_ENCRYPTION_KEY and AUTH_INTERNAL_TOKEN, neither of which
# may ever change.
#
# Generated even while checkpointWriteVersion is 3, so that flipping to 4 later
# is a one-line change rather than a key-distribution exercise. An unused key
# costs nothing; discovering at cutover that there isn't one costs a rollout.
if [ -z "${BRAIN_CHECKPOINT_KEY:-}" ]; then
  BRAIN_CHECKPOINT_KEY="$(openssl rand -base64 32)"
  if [ -w "$_VALUES_FILE" ]; then
    echo "BRAIN_CHECKPOINT_KEY=\"$BRAIN_CHECKPOINT_KEY\"" >> "$_VALUES_FILE"
    log "  BRAIN_CHECKPOINT_KEY: auto-generated (preserved in $_VALUES_FILE — back it up)"
  fi
fi
export BRAIN_CHECKPOINT_KEY

# Reinstate shell-supplied values where the file left the field blank.
[ -z "${DOMAIN:-}" ]              && DOMAIN="$_SHELL_DOMAIN"
[ -z "${AUTH_INTERNAL_TOKEN:-}" ] && AUTH_INTERNAL_TOKEN="$_SHELL_AUTH_INTERNAL_TOKEN"
[ -z "${S3_ENDPOINT:-}" ]         && S3_ENDPOINT="$_SHELL_S3_ENDPOINT"
[ -z "${S3_API_ENDPOINT:-}" ]     && S3_API_ENDPOINT="$_SHELL_S3_API_ENDPOINT"
[ -z "${S3_ACCESS_KEY:-}" ]       && S3_ACCESS_KEY="$_SHELL_S3_ACCESS_KEY"
[ -z "${S3_SECRET_KEY:-}" ]       && S3_SECRET_KEY="$_SHELL_S3_SECRET_KEY"
for _recorded_key in $CLAW_RECORDED_KEYS; do
  # Say when the policy above discards something. These keys carry the Doorbell
  # switches and the background-shell enablement, and a kill-switch flipped on
  # the command line and dropped in silence looks exactly like one that took
  # effect: the values file already pins the opposite, nothing below writes (the
  # write-back only fills blanks), and upgrade.sh prints no effective-value
  # summary -- so the only clue left is a rendered manifest that did not move.
  # Advisory, not fatal: "file wins" is the documented contract for this whole
  # class, and re-running deploy.sh with a stale value still in the shell has to
  # keep working.
  #
  # The six explicit fields just above are deliberately not covered: they are
  # auto-discovered credentials and endpoints, and naming a discarded
  # AUTH_INTERNAL_TOKEN or S3_SECRET_KEY would put it in the log.
  eval "_recorded_shell=\${_SHELL_${_recorded_key}}
        _recorded_file=\${${_recorded_key}:-}"
  if [ -n "$_recorded_shell" ] && [ -n "$_recorded_file" ] \
     && [ "$_recorded_shell" != "$_recorded_file" ]; then
    log "WARN: $_recorded_key=\"$_recorded_shell\" from the shell is IGNORED -- $_VALUES_FILE pins \"$_recorded_file\". Edit that file (or pass the value to helm directly) to change it."
  fi
  # Exported: deploy.sh builds its values JSON from the environment, and a
  # field the file left blank was never exported by sourcing it.
  case " SANDBOX_NAMESPACE SANDBOX_ROUTER_URL SANDBOX_ADMIN_URL " in
    *" $_recorded_key "*)
      # A blank namespace or endpoint stays unset, so the default in deploy.sh applies.
      eval "_recorded_value=\${_SHELL_${_recorded_key}}"
      if [ -z "${!_recorded_key:-}" ] && [ -n "$_recorded_value" ]; then
        printf -v "$_recorded_key" '%s' "$_recorded_value"
      fi
      if [ -n "${!_recorded_key:-}" ]; then export "$_recorded_key"; else unset "$_recorded_key"; fi
      ;;
    *)
      eval "[ -n \"\${${_recorded_key}:-}\" ] || ${_recorded_key}=\"\${_SHELL_${_recorded_key}}\""
      eval "export ${_recorded_key}"
      ;;
  esac
done

# Write the shell's choice back, so the run that turns a knob on is the only
# run that has to name it. This mirrors the override policy just above: the
# shell only reaches here when the file had nothing to say, so persisting it
# never overwrites an operator-pinned value -- it fills in the blank the shell
# just answered. Two shapes of blank exist: a file written before these knobs
# existed has no line at all, and a file written by an install that set neither
# has the key with an empty value.
#
# Not during a dry-run: a preview that edits the values file is a side effect,
# and scripts/release-tests/dry-run-no-side-effects.sh says so.
if [ "${DRY_RUN:-false}" != "true" ]; then
  for _recorded_key in $CLAW_RECORDED_KEYS; do
    eval "_recorded_val=\${$_recorded_key:-}"
    [ -n "$_recorded_val" ] || continue
    if grep -q "^${_recorded_key}=\(\"\"\)\?$" "$_VALUES_FILE"; then
      sed -i "s|^${_recorded_key}=.*\$|${_recorded_key}=\"${_recorded_val}\"|" "$_VALUES_FILE"
      log "$_recorded_key: recorded in $_VALUES_FILE"
    elif ! grep -q "^${_recorded_key}=" "$_VALUES_FILE"; then
      printf '\n# Recorded so the next upgrade re-renders with it.\n%s="%s"\n' \
        "$_recorded_key" "$_recorded_val" >> "$_VALUES_FILE"
      log "$_recorded_key: recorded in $_VALUES_FILE"
    fi
  done
  unset _recorded_val
fi
# A blank management Router in the values file is the default of the Sandbox namespace, which an upgrade writes over the
# Secret's. A file that does not name it leaves the Secret's own.
if [ -z "${SANDBOX_ADMIN_URL:-}" ] && grep -q '^SANDBOX_ADMIN_URL=' "$_VALUES_FILE"; then
  export SANDBOX_ADMIN_URL="http://agent-sandbox-router.${SANDBOX_NAMESPACE:-agent-sandbox-system}.svc.cluster.local:8080"
fi
unset _SHELL_DOMAIN _SHELL_AUTH_INTERNAL_TOKEN _SHELL_S3_ENDPOINT \
      _SHELL_S3_API_ENDPOINT _SHELL_S3_ACCESS_KEY _SHELL_S3_SECRET_KEY
for _recorded_key in $CLAW_RECORDED_KEYS; do
  unset "_SHELL_${_recorded_key}"
done
unset _recorded_key _recorded_shell _recorded_file
# Defaults for any placeholder not provided by the values file. Fallback to
# the literal "<KEY>" so render output keeps the placeholder, and the
# deploy.sh guard fails loudly rather than silently shipping empty secrets.
#
# AUTH_INTERNAL_TOKEN must match the SaFE apiserver token; operator-supplied,
# fail fast when missing.
if [ -z "${AUTH_INTERNAL_TOKEN:-}" ]; then
  fail "AUTH_INTERNAL_TOKEN is required (must match the SaFE apiserver token). Set it in $_VALUES_FILE or pass AUTH_INTERNAL_TOKEN=..."
fi
# DOMAIN (cluster ingress host) must be provided explicitly; deploy.sh fails
# fast on the "<DOMAIN>" placeholder below.
DOMAIN="${DOMAIN:-<DOMAIN>}"
S3_ENDPOINT="${S3_ENDPOINT:-<S3_ENDPOINT>}"
S3_API_ENDPOINT="${S3_API_ENDPOINT:-<S3_API_ENDPOINT>}"
S3_ACCESS_KEY="${S3_ACCESS_KEY:-<S3_ACCESS_KEY>}"
S3_SECRET_KEY="${S3_SECRET_KEY:-<S3_SECRET_KEY>}"
BRAIN_REPLICAS="${BRAIN_REPLICAS:-3}"
USER_ENV_ENCRYPTION_KEY="${USER_ENV_ENCRYPTION_KEY:-<USER_ENV_ENCRYPTION_KEY>}"

# ── Work dir for rendered manifests ──────────────────────────────────────
WORK_DIR=$(mktemp -d)
cleanup_deploy_temp_files() {
  rm -rf "${WORK_DIR:-}"
  if [ -n "${_EPHEMERAL_VALUES_FILE:-}" ]; then
    rm -f "$_EPHEMERAL_VALUES_FILE"
  fi
}
trap cleanup_deploy_temp_files EXIT

# ── Render one chart template to a file via `helm template --show-only` ──
# The chart is the single source of truth; callers that apply a single object
# imperatively (upgrade.sh api/brain, deploy.sh PostgresCluster) render
# just that template here.
#
# secret / ingress / postgres are disabled so their `required` guards never
# fire while rendering an unrelated Deployment/CronJob/CRD. Image coordinates
# use --set-string so an all-digit TAG (e.g. 202607131200) is not coerced to a
# number. Extra --set args (e.g. postgres.enabled=true) are forwarded by the
# caller and, being later on the command line, override the defaults below.
#
# helm template does NOT stamp metadata.namespace onto rendered objects, so the
# imperative kubectl_apply below always passes -n "$NAMESPACE".
# Every recorded knob -- sandbox lifetimes, the Doorbell switches and admission
# ceilings, the background-shell runtime's flags -- rides along here rather than
# at each call site. Both deploy.sh and upgrade.sh render through this, and
# upgrade.sh re-renders the whole Deployment every time -- so a value only some
# callers pass is a value the next upgrade silently drops. Empty stays unset,
# which leaves the chart default: the sandbox template's own numbers for the
# lifetimes, and the shipped default for every other knob forwarded below.
# ── Security values that must survive a re-render ────────────────────────
#
# render_chart renders one template with chart DEFAULTS for everything it is
# not told about. That is fine for a knob whose default is the desired value
# and catastrophic for one an operator turned on: a routine `upgrade.sh` would
# otherwise strip BRAIN_CHECKPOINT_KEY out of the Deployment, reset
# CHECKPOINT_WRITE_VERSION to 3, and drop the per-workload NATS credentials so
# every component silently reverted to the shared all-access user. On a fleet
# already writing v4 that is not a rollback, it is data loss: the sealed
# checkpoints stay in the bucket and nothing can open them.
#
# Read from the cluster rather than from a values file. The file that has these
# is not the one every entrypoint sources -- deploy.sh knows the NATS creds
# file, upgrade.sh does not -- and "the operator must remember to pass them" is
# precisely the failure being fixed. What is deployed is the authority on what
# should stay deployed.
#
# Every read below tells "not deployed yet" apart from "the cluster could not be
# asked", and refuses to render on the second. `kubectl get` exits non-zero for
# both a missing object and an API server that timed out, refused the
# credential, or was mid-outage, so the exit status alone cannot separate them
# -- which is why the old `|| true` was indistinguishable from "absent".
# --ignore-not-found separates them: an object that does not exist becomes exit
# 0 with no output, leaving every non-zero status to mean a real failure.
#
# Fail-open here is the specific regression this function exists to prevent,
# arrived at the other way round. One timed-out kubectl and the upgrade renders
# with CHECKPOINT_WRITE_VERSION back at 3 and no per-workload NATS credentials
# -- every component silently returned to the shared all-access user, sealed
# checkpoints stranded in the bucket, and no error anywhere.

# Read one field into _PRESERVED_VALUE. Returns non-zero only when the query
# itself failed; an object that is simply absent is empty and successful.
#
# Sets a global instead of printing, because the caller must be able to tell a
# failure from empty output -- inside `v=$(...)` a `return 1` is a subshell's,
# and the reason for it would be lost with the subshell.
_preserved_get() {
  local raw
  if ! raw="$(kubectl get "$1" "$2" -n "$NAMESPACE" --ignore-not-found \
              -o jsonpath="$3" 2>/dev/null)"; then
    echo "[$_SCRIPT_LABEL] ERROR: could not read $1/$2 in $NAMESPACE" >&2
    return 1
  fi
  _PRESERVED_VALUE="$raw"
}

# The same, base64-decoded, for Secret data.
_preserved_secret() {
  _preserved_get secret "$1" "{.data.$2}" || return 1
  [ -n "$_PRESERVED_VALUE" ] || return 0
  _PRESERVED_VALUE="$(printf '%s' "$_PRESERVED_VALUE" | base64 -d 2>/dev/null)"
}

_preserve_security_values() {
  local out=() v
  _preserved_secret primus-claw-brain-checkpoint BRAIN_CHECKPOINT_KEY || return 1
  v="$_PRESERVED_VALUE"
  [ -n "$v" ] && out+=(--set-string "secret.brainCheckpointKey=$v")

  _preserved_get deployment primus-claw-brain \
    '{range .spec.template.spec.containers[0].env[?(@.name=="CHECKPOINT_WRITE_VERSION")]}{.value}{end}' \
    || return 1
  v="$_PRESERVED_VALUE"
  [ -n "$v" ] && out+=(--set-string "brain.checkpointWriteVersion=$v")

  # Username and password are read and restored as a PAIR. Restoring the
  # password alone leaves the chart's default username (api/brain/reaper/ops)
  # next to a password that belongs to whatever the operator actually named the
  # user, and NATS then rejects every connection from that workload -- an
  # upgrade that authenticates nobody, produced by the code whose job is to
  # keep the deployment working. The username is only forwarded when the
  # password came back too: half a credential is not one.
  local c u
  for c in api brain reaper ops; do
    _preserved_secret "primus-claw-nats-$c" NATS_PASSWORD || return 1
    v="$_PRESERVED_VALUE"
    [ -n "$v" ] || continue
    out+=(--set-string "secret.natsUsers.$c.password=$v")
    _preserved_secret "primus-claw-nats-$c" NATS_USER || return 1
    u="$_PRESERVED_VALUE"
    [ -n "$u" ] && out+=(--set-string "secret.natsUsers.$c.user=$u")
  done
  # An empty array must produce zero lines, not one empty one. `printf '%s\n'`
  # with no arguments still prints a newline, and mapfile turns that into a
  # single empty element, which reaches helm as an empty positional argument
  # and fails the render -- on exactly the first-time upgrade where nothing has
  # been preserved yet, i.e. the path this function exists to keep working.
  [ ${#out[@]} -eq 0 ] && return 0
  printf '%s\n' "${out[@]}"
}

# ── Are all four built-in NATS identities actually provisioned? ──────────
#
# The gate on retiring the legacy all-access `prod` user. Retirement is
# one-way per cluster: the moment the user is gone, anything still
# authenticating as it stops working.
#
# A connection census cannot answer this on its own, which is the trap. reaper
# is a CronJob and ops runs only during an upgrade, so neither is reliably
# connected when anyone looks -- a census taken between sweeps shows api and
# brain, and concluding "everything is migrated" from that retires prod out
# from under the two workloads that were not running. So check what is
# PROVISIONED rather than what happens to be connected: every one of the four
# must be named in NATS_PER_USER_WORKLOADS and must have a password, because
# those two together are what make the chart render its Secret and the workload
# adopt its own identity. Anything missing keeps using the shared credential,
# and retiring prod would cut it off.
#
# Prints the missing identities and returns non-zero; prints nothing and
# returns 0 when all four are covered.
_missing_nats_identities() {
  local workloads="${NATS_PER_USER_WORKLOADS:-}" missing=() c var
  local -A named=()
  local w
  for w in ${workloads//,/ }; do
    [ -n "$w" ] && named["$w"]=1
  done
  for c in api brain reaper ops; do
    var="NATS_PASSWORD_$(echo "$c" | tr '[:lower:]' '[:upper:]')"
    if [ -z "${named[$c]:-}" ]; then
      missing+=("$c (not in NATS_PER_USER_WORKLOADS)")
    elif [ -z "${!var:-}" ]; then
      missing+=("$c (no $var)")
    fi
  done
  [ ${#missing[@]} -eq 0 ] && return 0
  printf '%s\n' "${missing[@]}"
  return 1
}

# ── Is an identity ADOPTED, or merely configured? ────────────────────────
#
# The check above reads the operator's own inputs, which is the weaker half of
# the question: the environment says what the next render will contain, not
# what the cluster is running. Export the four passwords and set
# NATS_RETIRE_PROD in one invocation and every input is present while nothing
# has been deployed -- the workloads are still authenticating as prod, and
# retiring it is one-way. So the evidence has to come from the cluster and
# from the NATS server, not from this shell.
#
# Three independent things must hold for each identity:
#
#   provisioned  the Secret primus-claw-nats-<c> exists and holds the same
#                password that is configured here. A mismatch means the
#                cluster is a render behind, and the credential the workload
#                actually has is not the one about to become the only way in.
#   adopted      the live workload spec reads that Secret and its rollout is
#                complete, so the running pods hold it. api and brain are
#                Deployments; reaper is a CronJob whose spec is the evidence
#                (it need not have run); ops has no workload at all -- it is
#                the credential upgrade.sh borrows, so the Secret and the
#                probe are everything there is to check.
#   functional   NATS accepts that user and password. This is the half no
#                amount of Kubernetes inspection can answer: nats-values.yaml
#                may not have been applied, or the user may exist with a
#                different password, and in both cases the workload is still
#                running on prod without knowing it.
#
# Fails closed. A probe that cannot reach the cluster is not evidence that
# retirement is safe, and this is the one decision where "unknown" and "no"
# have to mean the same thing.
#
# Prints one line per identity that is not adopted, and returns non-zero.

# Quote a value for the `sh -c` that runs inside the nats-box pod. Passwords
# are operator-supplied and go into a command line; without this a quote in
# one silently changes what runs there.
_shq() { printf "'%s'" "${1//\'/\'\\\'\'}"; }

# Prints the decoded value; returns non-zero only when the query failed.
# Absent Secret is empty and successful (--ignore-not-found), so a caller can
# tell "never deployed" from "could not ask" -- which here decide the same
# thing, but for reasons the operator has to be told apart.
_nats_secret_value() {
  local raw
  raw="$(kubectl get secret "$1" -n "$NAMESPACE" --ignore-not-found \
         -o jsonpath="{.data.$2}" 2>/dev/null)" || return 1
  [ -n "$raw" ] || return 0
  printf '%s' "$raw" | base64 -d 2>/dev/null
}

# The two strategies upgrade.sh's nats_kv_put uses, in the same order: the
# long-running nats-box when the chart deployed one, a throwaway pod when it
# did not.
_nats_box_exec() {
  local cmd="$1" pod
  pod=$(kubectl get pods -n "$NAMESPACE" \
    -l "app.kubernetes.io/name=nats-box,app.kubernetes.io/instance=primus-claw-nats" \
    -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)
  if [ -z "$pod" ]; then
    pod=$(kubectl get pods -n "$NAMESPACE" 2>/dev/null \
      | awk '$1 ~ /^primus-claw-nats-box/ && $3 == "Running" {print $1; exit}' || true)
  fi
  if [ -n "$pod" ]; then
    kubectl exec -n "$NAMESPACE" "$pod" -- sh -c "$cmd"
    return $?
  fi
  kubectl run "nats-adoption-probe-$$" --rm -i --restart=Never \
    -n "$NAMESPACE" --image="${NATS_BOX_IMAGE:-docker.io/natsio/nats-box:0.14.5}" \
    --command -- sh -c "$cmd"
}

# host:port with any credentials stripped. The stored URL may already carry
# user:pass, and nats://user:pass@user:pass@host is the shape the CLI rejects
# without saying why -- the bug nats_kv_put documents.
#
# A read that FAILED is not an absent Secret. Falling back to the default
# hostport there would probe a server the deployment may not use: on a cluster
# whose Secret names an external NATS, the default resolves to a different
# server (or to nothing), and whichever answer that gives is evidence about the
# wrong endpoint. "Authenticated" against the wrong server is the dangerous
# direction -- it reads as proof the identity is adopted, and the next step
# deletes the all-access user every workload may still be using.
_nats_server_hostport() {
  local url rest
  url="$(_nats_secret_value primus-claw-secrets NATS_URL)" || return 1
  [ -n "$url" ] || url="nats://primus-claw-nats.${NAMESPACE}.svc.cluster.local:4222"
  rest="${url#nats://}"
  printf '%s\n' "${rest##*@}"
}

# Does NATS accept this user and password?
#
# `nats rtt` is a protocol-level round trip: it proves the server authenticated
# the connection without requiring a single subject permission. Anything that
# publishes or subscribes would confuse "these credentials are refused" with
# "this user is not allowed on that subject" -- opposite answers, and the
# second one is what a correctly least-privileged user is supposed to give.
#
# Three answers, not two: 0 accepted, 1 refused, 2 could not be asked. The
# third exists because the endpoint has to be read from the cluster first, and
# collapsing "could not read it" into either of the others is wrong in both
# directions -- into 0 it invents an adoption, into 1 it reports NATS as having
# refused a credential it was never shown.
_nats_auth_probe() {
  local user="$1" pass="$2" hostport url
  hostport="$(_nats_server_hostport)" || return 2
  url="nats://${user}:${pass}@${hostport}"
  _nats_box_exec "nats rtt --server=$(_shq "$url")" >/dev/null 2>&1
}

# Which Secret and key does a container env var actually read?
#
# The reference NAME alone is not adoption, and that is the hole this closes.
# A pod spec can mention primus-claw-nats-<c> on some unrelated variable while
# NATS_USER and NATS_PASSWORD still come from primus-claw-secrets -- the shared
# prod credential -- and a check that only asks "is this Secret referenced
# anywhere in the spec" passes that spec unchanged, then reports the workload
# has adopted its own identity. So ask about the two variables that actually
# authenticate, and about the key each of them reads: a NATS_PASSWORD wired to
# the right Secret but the wrong key authenticates as nobody, and one wired to
# primus-claw-secrets authenticates as prod.
#
# Container-level env is the right place to look: it overrides the same name
# arriving through envFrom, which is how the chart replaces the shared
# credential without primus-claw-secrets changing.
#
# Prints one `<secret>/<key>` per matching container entry, space-separated.
# Returns non-zero only when the query itself failed.
_nats_env_ref() {   # <kind> <object> <containers jsonpath> <env var>
  kubectl get "$1" "$2" -n "$NAMESPACE" --ignore-not-found \
    -o jsonpath="{range $3[?(@.name==\"$4\")]}{.valueFrom.secretKeyRef.name}/{.valueFrom.secretKeyRef.key}{\" \"}{end}" \
    2>/dev/null
}

# Do NATS_USER and NATS_PASSWORD both come from this component's own Secret,
# in every container that sets them? Prints why not, and returns non-zero.
_nats_creds_from_own_secret() {   # <kind> <object> <containers jsonpath> <component>
  local kind="$1" obj="$2" path="$3" c="$4" var refs tok want
  for var in NATS_USER NATS_PASSWORD; do
    if ! refs="$(_nats_env_ref "$kind" "$obj" "$path" "$var")"; then
      echo "the $obj $kind could not be read from $NAMESPACE, so which credential it uses is unknown"
      return 1
    fi
    want="primus-claw-nats-$c/$var"
    if [ -z "${refs// /}" ]; then
      echo "the $obj $kind does not set $var from a Secret, so it is still using the shared credential from primus-claw-secrets"
      return 1
    fi
    for tok in $refs; do
      if [ "$tok" != "$want" ]; then
        echo "the $obj $kind reads $var from $tok rather than $want, so it is not authenticating as its own identity"
        return 1
      fi
    done
  done
  return 0
}

# Prints why this component's workload has not adopted its identity, and
# returns non-zero. Silent and 0 when it has.
_nats_workload_adoption() {
  local c="$1" name
  case "$c" in
    api|brain)
      name="primus-claw-$c"
      _nats_creds_from_own_secret deployment "$name" \
        '.spec.template.spec.containers[*].env' "$c" || return 1
      # Rollout completeness, by the same four conditions `kubectl rollout
      # status` waits on. The obvious pair -- every replica updated, at least
      # one ready -- is satisfied in the middle of a rolling update: with
      # maxUnavailable 0 the new ReplicaSet can hold both replicas with one
      # Ready while the old ReplicaSet still has a Ready pod serving on the old
      # credential. `status.replicas` counts pods across every ReplicaSet the
      # Deployment owns, so it is the field that says whether any old pod is
      # left; `updatedReplicas` alone cannot, because it only ever describes
      # the new one.
      local want have ready total gen seen unverifiable=()
      _dep() {
        kubectl get deployment "$name" -n "$NAMESPACE" -o jsonpath="{$1}" 2>/dev/null
      }
      # Read one field into _DEP_VALUE, recording anything that is not a count.
      #
      # Empty means three different things, and reading all of them as 0 is how
      # a gate ends up passing on no evidence at all. Kubernetes omits a
      # zero-valued status counter, so an absent updatedReplicas/readyReplicas/
      # replicas genuinely is zero. An absent generation, observedGeneration or
      # spec.replicas is not a zero: it means the Deployment could not be read,
      # or the controller has never written a status. And a kubectl that failed
      # -- unreachable API server, expired credential, a timeout -- prints
      # nothing either, which is the emptiest evidence of all: the cluster was
      # never successfully asked, so nothing it "returned" is a count. That case
      # shows up only in the exit status, so the exit status is what is checked
      # first. Non-numeric is never a count, whichever field it came from --
      # `[ "$seen" -lt "$gen" ]` on a word is an error, and an error swallowed
      # here reads as "no blocker".
      _dep_field() {
        local v
        if ! v="$(_dep "$1")"; then
          unverifiable+=("the query for $1 failed")
          _DEP_VALUE=0
          return 0
        fi
        case "$v" in
          "")       if [ "$2" = required ]; then
                      unverifiable+=("$1 was not reported")
                    fi
                    _DEP_VALUE=0 ;;
          *[!0-9]*) unverifiable+=("$1 came back as \"$v\", which is not a count")
                    _DEP_VALUE=0 ;;
          *)        _DEP_VALUE="$v" ;;
        esac
      }
      _dep_field .spec.replicas required;          want="$_DEP_VALUE"
      _dep_field .status.updatedReplicas count;    have="$_DEP_VALUE"
      _dep_field .status.readyReplicas count;      ready="$_DEP_VALUE"
      _dep_field .status.replicas count;           total="$_DEP_VALUE"
      _dep_field .metadata.generation required;    gen="$_DEP_VALUE"
      _dep_field .status.observedGeneration required; seen="$_DEP_VALUE"
      if [ ${#unverifiable[@]} -ne 0 ]; then
        local why; why="$(IFS='; '; printf '%s' "${unverifiable[*]}")"
        echo "the $name Deployment's rollout cannot be verified ($why), and an unverified rollout is not a finished one"
        return 1
      fi
      local state="$have/$want updated, $ready ready, $total pods, generation $seen/$gen observed"
      if [ "$seen" -lt "$gen" ]; then
        echo "the $name Deployment has been changed since the controller last acted on it ($state), so what is running is not what the spec asks for"
        return 1
      fi
      # Scaled to zero on purpose is a finished rollout: there is nothing left
      # to wait for and nothing left holding a credential. Pods still owned say
      # otherwise -- that is a scale-down in progress, and they are serving.
      if [ "$want" = "0" ]; then
        if [ "$total" != "0" ]; then
          echo "the $name Deployment is scaled to zero but still owns $total pod(s) ($state), which are serving on whatever credential they started with"
          return 1
        fi
        return 0
      fi
      if [ "$have" != "$want" ]; then
        echo "the $name rollout has not finished ($state), so pods on the old credential are still serving"
        return 1
      fi
      if [ "$total" != "$have" ]; then
        echo "the $name Deployment still owns pods from an older ReplicaSet ($state): they hold the shared credential and are still taking traffic"
        return 1
      fi
      if [ "$ready" != "$have" ]; then
        echo "the $name rollout is not complete ($state): a replacement pod is not Ready yet, so the update can still roll back onto the old credential"
        return 1
      fi
      ;;
    reaper)
      _nats_creds_from_own_secret cronjob primus-claw-workspace-reaper \
        '.spec.jobTemplate.spec.template.spec.containers[*].env' reaper || return 1
      ;;
    ops) : ;;
  esac
  return 0
}

_unadopted_nats_identities() {
  local unadopted=() c var configured user pass why probe
  for c in api brain reaper ops; do
    var="NATS_PASSWORD_$(echo "$c" | tr '[:lower:]' '[:upper:]')"
    configured="${!var:-}"
    if ! user="$(_nats_secret_value "primus-claw-nats-$c" NATS_USER)" \
       || ! pass="$(_nats_secret_value "primus-claw-nats-$c" NATS_PASSWORD)"; then
      unadopted+=("$c (the primus-claw-nats-$c Secret could not be read from $NAMESPACE, so whether this identity is deployed is unknown)")
      continue
    fi
    if [ -z "$user" ] || [ -z "$pass" ]; then
      unadopted+=("$c (no primus-claw-nats-$c Secret in $NAMESPACE: this identity has never been deployed)")
      continue
    fi
    if [ -n "$configured" ] && [ "$configured" != "$pass" ]; then
      unadopted+=("$c (the deployed Secret holds a different password than $var: the cluster is a render behind)")
      continue
    fi
    if ! why="$(_nats_workload_adoption "$c")"; then
      unadopted+=("$c ($why)")
      continue
    fi
    probe=0
    _nats_auth_probe "$user" "$pass" || probe=$?
    if [ "$probe" = "2" ]; then
      unadopted+=("$c (the NATS endpoint could not be read from primus-claw-secrets in $NAMESPACE, so '$user' was never checked against the server this deployment actually uses)")
      continue
    fi
    if [ "$probe" != "0" ]; then
      unadopted+=("$c (NATS refused '$user': the user is not in the applied nats-values.yaml, its password differs, or the server could not be reached)")
      continue
    fi
  done
  [ ${#unadopted[@]} -eq 0 ] && return 0
  printf '%s\n' "${unadopted[@]}"
  return 1
}

# The whole gate, in the order that costs least: what is configured here,
# then what the cluster and the server say. Prints every blocker it found and
# returns non-zero; prints nothing and returns 0 when prod may be retired.
nats_retirement_blockers() {
  local out
  if ! out="$(_missing_nats_identities)"; then
    printf '%s\n' "$out"
    return 1
  fi
  if ! out="$(_unadopted_nats_identities)"; then
    printf '%s\n' "$out"
    return 1
  fi
  return 0
}

render_chart() {
  local template="$1" dst="$2"; shift 2
  local preserved=() preserved_out
  # Explicit values from the caller come after these, so a deliberate --set
  # still wins over what happens to be deployed.
  #
  # Captured with `$(...)` rather than read straight from a process
  # substitution, because `mapfile < <(...)` reports the status of mapfile --
  # a function that gave up because the cluster was unreachable would look
  # exactly like one that found nothing to preserve.
  if ! preserved_out="$(_preserve_security_values)"; then
    fail "could not read the deployed security settings from $NAMESPACE (see above). Rendering now would reset CHECKPOINT_WRITE_VERSION and drop the per-workload NATS credentials, putting every component back on the shared all-access user. Fix cluster access and re-run."
  fi
  # Empty output must produce zero arguments, not one empty one: `mapfile`
  # on an empty here-string still yields a single empty element, which reaches
  # helm as an empty positional argument and fails the render.
  [ -n "$preserved_out" ] && mapfile -t preserved <<<"$preserved_out"
  # EXTRA_ENV_* / EXTRA_SECRET_ENV_* / EXTRA_CONFIGMAP_MOUNTS_* / EXTRA_SECRET_MOUNTS_* from the values file,
  # as a Helm values file: arbitrary values survive --set quoting only through a file.
  local extra_values
  extra_values="$(mktemp)"
  if ! python3 "$(dirname "${BASH_SOURCE[0]}")/extra-values.py" > "$extra_values"; then
    rm -f "$extra_values"
    fail "EXTRA_ENV_* / EXTRA_SECRET_ENV_* / EXTRA_CONFIGMAP_MOUNTS_* / EXTRA_SECRET_MOUNTS_* in $_VALUES_FILE are malformed or collide (see above)."
  fi
  # The E2B templates and endpoints, as a values file: E2B_CLUSTER_TEMPLATES and
  # E2B_HANDS_ENV_NAMES are comma-separated, and --set splits on commas.
  local e2b_values
  e2b_values="$(mktemp)"
  python3 - "$e2b_values" <<'PY'
import json, os, sys
def pick(pairs):
    return {k: os.environ[v] for k, v in pairs if os.environ.get(v)}
values = {}
e2b = pick([("handsTemplate", "E2B_HANDS_TEMPLATE"), ("reviewTemplate", "E2B_REVIEW_TEMPLATE"),
            ("handsEnvNames", "E2B_HANDS_ENV_NAMES")])
cluster = os.environ.get("E2B_CLUSTER_TEMPLATES") or os.environ.get("E2B_MULTI_NODE_TEMPLATES")
if cluster:
    e2b["clusterTemplates"] = cluster
if e2b:
    values["brain"] = {"e2b": e2b}
grant = pick([("e2bApiUrl", "E2B_API_URL"), ("e2bSandboxUrl", "E2B_SANDBOX_URL")])
if grant:
    values["grantSigningKey"] = grant
with open(sys.argv[1], "w", encoding="utf-8") as f:
    json.dump(values, f)
PY
  helm template primus-claw "$CLAW_CHART_DIR" \
    -n "$NAMESPACE" \
    -f "$extra_values" \
    -f "$e2b_values" \
    --set secret.create=false \
    --set ingress.enabled=false \
    --set postgres.enabled=false \
    --set-string image.registry="$REGISTRY" \
    --set-string image.repository="$REPOSITORY" \
    --set-string image.tag="$TAG" \
    ${AGENT_SANDBOX_MAX_SESSION_DURATION:+--set-string brain.maxSessionDuration="$AGENT_SANDBOX_MAX_SESSION_DURATION"} \
    ${RUN_DOORBELL_DISPATCH:+--set features.runDoorbellDispatch="$RUN_DOORBELL_DISPATCH"} \
    ${BRAIN_DOORBELL_EXECUTION:+--set features.brainDoorbellExecution="$BRAIN_DOORBELL_EXECUTION"} \
    ${RUN_FAT_PREPARING_RECONCILE:+--set features.runFatPreparingReconcile="$RUN_FAT_PREPARING_RECONCILE"} \
    ${ADMIT_SOFT_RUNS:+--set-string api.admitSoftRuns="$ADMIT_SOFT_RUNS"} \
    ${ADMIT_HARD_RUNS:+--set-string api.admitHardRuns="$ADMIT_HARD_RUNS"} \
    ${ADMIT_SOFT_SANDBOXES:+--set-string api.admitSoftSandboxes="$ADMIT_SOFT_SANDBOXES"} \
    ${ADMIT_HARD_SANDBOXES:+--set-string api.admitHardSandboxes="$ADMIT_HARD_SANDBOXES"} \
    ${ADMIT_SOFT_GPU_NODES:+--set-string api.admitSoftGpuNodes="$ADMIT_SOFT_GPU_NODES"} \
    ${ADMIT_HARD_GPU_NODES:+--set-string api.admitHardGpuNodes="$ADMIT_HARD_GPU_NODES"} \
    ${ADMIT_TREE_MAX_NODES:+--set-string api.admitTreeMaxNodes="$ADMIT_TREE_MAX_NODES"} \
    ${ADMIT_TREE_MAX_DEPTH:+--set-string api.admitTreeMaxDepth="$ADMIT_TREE_MAX_DEPTH"} \
    ${SANDBOX_ADMIN_URL:+--set-string secret.sandboxAdminUrl="$SANDBOX_ADMIN_URL"} \
    ${BG_SHELL_ENABLED:+--set-string features.backgroundShell="$BG_SHELL_ENABLED"} \
    ${BASH_MAX_TIMEOUT_SEC:+--set-string brain.bashMaxTimeoutSec="$BASH_MAX_TIMEOUT_SEC"} \
    ${SANDBOX_KEEPALIVE_TARGET_CEILING:+--set-string features.keepaliveTargetCeiling="$SANDBOX_KEEPALIVE_TARGET_CEILING"} \
    ${SANDBOX_KEEPALIVE_RECONCILE_RESERVE:+--set-string features.keepaliveReconcileReserve="$SANDBOX_KEEPALIVE_RECONCILE_RESERVE"} \
    ${SANDBOX_KEEPALIVE_IDLE_DEADLINE_SEC:+--set-string features.keepaliveIdleDeadlineSec="$SANDBOX_KEEPALIVE_IDLE_DEADLINE_SEC"} \
    ${HANDS_CHILD_UID_MIN:+--set-string features.childUidMin="$HANDS_CHILD_UID_MIN"} \
    ${HANDS_CHILD_UID_MAX:+--set-string features.childUidMax="$HANDS_CHILD_UID_MAX"} \
    ${HANDS_CHILD_ISOLATION:+--set-string features.childIsolation="$HANDS_CHILD_ISOLATION"} \
    ${PG_SSL_NO_VERIFY:+--set postgres.sslNoVerify="$PG_SSL_NO_VERIFY"} \
    ${EXTRA_CA_CERTS_CONFIGMAP:+--set-string tls.extraCACertsConfigMap="$EXTRA_CA_CERTS_CONFIGMAP"} \
    ${EXTRA_CA_CERTS_KEY:+--set-string tls.extraCACertsKey="$EXTRA_CA_CERTS_KEY"} \
    ${GRANT_SIGNING_KEY_ENABLED:+--set grantSigningKey.enabled="$([ "${GRANT_SIGNING_KEY_ENABLED,,}" = true ] && echo true || echo false)"} \
    ${preserved[@]+"${preserved[@]}"} \
    "$@" \
    --show-only "templates/$template" > "$dst" || { rm -f "$extra_values" "$e2b_values"; return 1; }
  rm -f "$extra_values" "$e2b_values"
  # An EXTRA_SECRET_ENV_* name the chart renders into this container as well is
  # only visible in what helm just rendered: the chart's own env depends on this
  # render (NATS credentials read back from the cluster, a CA ConfigMap).
  local extra_target=""
  case "$template" in
    api-deployment.yaml)   extra_target=API ;;
    brain-deployment.yaml) extra_target=BRAIN ;;
  esac
  if [ -n "$extra_target" ] \
     && ! python3 "$(dirname "${BASH_SOURCE[0]}")/extra-values.py" --check-rendered "$extra_target" "$dst"; then
    fail "EXTRA_SECRET_ENV_${extra_target}_* in $_VALUES_FILE names an env var the chart already renders in $template (see above)."
  fi
}

# ── kubectl apply wrapper ────────────────────────────────────────────────
DRY_RUN="${DRY_RUN:-false}"

# The eight ceilings reach a pod only through the shared Secret, and
# render_chart never renders it: it passes --set secret.create=false and
# --show-only, under which secret.yaml is empty. A merge patch on stringData
# sets the eight keys and leaves the rest of the Secret -- the cluster-resolved
# credentials among them -- as they are.
#
# All eight every time, blank written as "0", rather than only the ones with a
# value. A blank means the chart default and the chart default is "0":
# secret.yaml renders `| default 0` for each of these, so a full deploy already
# writes "0" for a blank and only this patch used to disagree. Omitting a blank
# made clearing a ceiling unrepresentable on the upgrade path -- nothing else
# rewrites this Secret there -- so an operator who blanked the ceilings as step
# R1 of the rollback (claw/docs/doorbell-rollout.md) left the old numbers in the
# Secret while the Deployment rolled with the new switch. The pod then read a
# non-zero ceiling with dispatch off, which is the one state the startup gate
# refuses, and the rollback became a CrashLoopBackOff. Setting "0" explicitly
# works either way and is what the procedure says to do; writing the ceilings
# down as "0" here is what makes blanking them mean the same thing.
#
# The Doorbell values are deliberately absent: they render as container-level
# env on each Deployment, so the apply that follows this carries them.
patch_admission_secret() {
  local payload
  payload="$(python3 - <<'PY'
import json, os
keys = {
    "ADMIT_SOFT_RUNS", "ADMIT_HARD_RUNS",
    "ADMIT_SOFT_SANDBOXES", "ADMIT_HARD_SANDBOXES",
    "ADMIT_SOFT_GPU_NODES", "ADMIT_HARD_GPU_NODES",
    "ADMIT_TREE_MAX_NODES", "ADMIT_TREE_MAX_DEPTH",
}
ceilings = {k: (os.environ.get(k) or "0") for k in sorted(keys)}
# The management Router is patched only when it is configured; otherwise the Secret keeps its own.
admin_url = os.environ.get("SANDBOX_ADMIN_URL")
print(json.dumps({"stringData": {**ceilings, **({"SANDBOX_ADMIN_URL": admin_url} if admin_url else {})}}))
PY
)"
  [ -n "$payload" ] || fail "could not build the admission Secret patch"
  if $DRY_RUN; then
    log "[dry-run] kubectl patch secret primus-claw-secrets -n $NAMESPACE"
    kubectl patch secret primus-claw-secrets -n "$NAMESPACE" --type=merge -p "$payload" --dry-run=client
  else
    kubectl patch secret primus-claw-secrets -n "$NAMESPACE" --type=merge -p "$payload"
  fi
}

# All Claw objects are namespace-scoped. helm-rendered manifests carry no
# metadata.namespace, so pin the target ns here (previously the flat manifests
# baked in namespace: <NAMESPACE>).
kubectl_apply() {
  if $DRY_RUN; then
    log "[dry-run] kubectl apply -n $NAMESPACE -f $1"
    kubectl apply -n "$NAMESPACE" -f "$1" --dry-run=client
  else
    kubectl apply -n "$NAMESPACE" -f "$1"
  fi
}

# ── Deploy Hands binary to shared storage ─────────────────────────────────
# A sandbox runs the Hands binary on the mount only if its sha256 is the one of the
# binary the Brain that starts it carries (Brain hashes its own /app/hands-binary
# at start; see sandbox/hands-digest.ts in the Brain package). A file of any other
# build is never run: the sandbox downloads from Brain instead, ~90MB each. So the
# mount has to hold Brain's own bytes, and the one place that is certain to hold
# them is a Ready Brain pod. The source is therefore that pod's /app/hands-binary,
# never the API pod (an API that is not rolled with Brain is another build) and never
# a TAG somebody typed. It reads only after Brain's rollout has completed: until then
# there are pods of two builds, and nothing that is checked before that point (a count
# of Ready pods by tag, the Deployment's revision before its controller has seen the
# spec) says which are the new ones. Most callers have waited for that already; the
# wait is repeated here (immediate then) for the one that cannot know, --only-hands
# after a rollout somebody else started.
#
# Which pod is "the Brain that runs" is decided by the Deployment's revision, not by
# its tag: a tag can be pushed again (claw-latest, latest), and then the pods of the
# build being replaced carry the same brain-version label as the pods replacing them.
# The revision names the ReplicaSet that is current, and so the pods that are.
#
# Layout:  $CLAW_DEPLOY_ROOT/$NAMESPACE/hands-binary
# Brain reads the same path via config.ts (LOCAL_MODE_HANDS_BINARY).
#
# Skipped entirely when CLAW_DEPLOY_ROOT is empty (Brain serves binary via HTTP).
# A failed copy only warns: the old file then does not match Brain's, and sandboxes
# fall back to Brain HTTP, which works.

# The tag Brain's Deployment is set to run: the brain-version label of its pod
# template, which the chart sets to image.tag. Empty when there is no Deployment.
brain_deployed_tag() {
  kubectl get deployment/primus-claw-brain -n "$NAMESPACE" \
    -o jsonpath='{.spec.template.metadata.labels.brain-version}' 2>/dev/null || true
}

# The revision of Brain's Deployment, which moves with every change of its pod
# template (a new image, a rollback, a changed env), tag or no tag.
brain_deployed_revision() {
  kubectl get deployment/primus-claw-brain -n "$NAMESPACE" \
    -o jsonpath='{.metadata.annotations.deployment\.kubernetes\.io/revision}' 2>/dev/null || true
}

# A Ready Brain pod of revision $1: the pods of the ReplicaSet that carries it.
# Prints its name, or nothing.
brain_ready_pod_of_revision() {
  local hash
  hash=$(kubectl get rs -n "$NAMESPACE" -l component=primus-claw-brain \
    -o jsonpath="{range .items[*]}{.metadata.annotations.deployment\.kubernetes\.io/revision}{' '}{.metadata.labels.pod-template-hash}{'\n'}{end}" \
    2>/dev/null | awk -v r="$1" '$1 == r { print $2; exit }' || true)
  [ -n "$hash" ] || return 0
  kubectl get pods -n "$NAMESPACE" \
    -l "component=primus-claw-brain,pod-template-hash=$hash" \
    -o jsonpath="{range .items[*]}{.metadata.name}{' '}{range .status.containerStatuses[?(@.name=='brain')]}{.ready}{end}{'\n'}{end}" \
    2>/dev/null | awk '$2 == "true" { print $1; exit }' || true
}

# One attempt to put the binary of the Brain that runs on the mount. Returns 0 when
# it did, 1 when it could not (a warning says why), 2 when Brain was rolled again
# while it ran, so that what it wrote, or was about to write, is another build's.
_hands_copy_attempt() {
  local bin_dir="$1" bin_dst="$2"
  local rev tag brain_pod tmp="$bin_dir/.hands-binary.$$"

  rev=$(brain_deployed_revision)
  tag=$(brain_deployed_tag)
  if [ -z "$rev" ]; then
    log "  WARN: no Brain Deployment found. Sandboxes will use the Brain HTTP fallback."
    return 1
  fi
  # A Ready pod of the revision the Deployment is at. Callers come here once the
  # rollout has completed (`kubectl rollout status`, which also waits for the
  # controller to have seen the latest spec), so that revision is the only one
  # left; it is still asked for by revision, because a tag can be pushed again and
  # then every pod of the old build has the same brain-version label.
  brain_pod=$(brain_ready_pod_of_revision "$rev")
  if [ -z "$brain_pod" ]; then
    log "  WARN: no Ready Brain pod of revision $rev (brain-version=${tag:-unknown}). Sandboxes will use the Brain HTTP fallback."
    return 1
  fi

  # Written beside the target and renamed over it: a sandbox that copies the file
  # while this runs sees the old one or the new one, never half of either.
  # Every step is inside a condition, so a mount this host cannot write costs a
  # warning and not the run (a rollback calls this, and must go on to re-point
  # brain.min_version).
  log "  Copying hands-binary from $brain_pod (revision $rev, brain-version=${tag:-unknown}) → $bin_dst ..."
  if ! { mkdir -p "$bin_dir" \
         && kubectl -n "$NAMESPACE" exec "$brain_pod" -c brain -- cat /app/hands-binary > "$tmp" \
         && [ -s "$tmp" ] \
         && chmod +x "$tmp"; }; then
    rm -f "$tmp"
    log "  WARN: copying hands-binary out of $brain_pod failed. Sandboxes will use the Brain HTTP fallback until it is rewritten."
    return 1
  fi
  # Brain may have been rolled again while the copy ran (a second upgrade, a
  # rollback). Renaming these bytes over what that run wrote would put the mount
  # out of step with the Brain that runs, so they are dropped, not renamed.
  if [ "$(brain_deployed_revision)" != "$rev" ]; then
    rm -f "$tmp"
    return 2
  fi
  if ! mv -f "$tmp" "$bin_dst"; then
    rm -f "$tmp"
    log "  WARN: could not move the copy of hands-binary into $bin_dst. Sandboxes will use the Brain HTTP fallback until it is rewritten."
    return 1
  fi
  # And once more after the rename: a run that rolled Brain between the check above
  # and the rename has already written its own file, which this one has just
  # replaced. The file on the mount is then the other run's Brain's no longer.
  [ "$(brain_deployed_revision)" = "$rev" ] || return 2
  log "  hands-binary deployed → $bin_dst ($(wc -c < "$bin_dst") bytes)"
  return 0
}

deploy_shared_assets() {
  if [ -z "$CLAW_DEPLOY_ROOT" ]; then
    log "CLAW_DEPLOY_ROOT empty — Brain serves hands-binary via HTTP, skip shared asset deploy."
    return 0
  fi

  local bin_dir="$CLAW_DEPLOY_ROOT/$NAMESPACE"
  local bin_dst="$bin_dir/hands-binary"

  log "Deploying hands-binary to $bin_dst ..."
  if $DRY_RUN; then
    log "[dry-run] copy /app/hands-binary out of a Ready Brain pod → $bin_dst"
    return 0
  fi

  # `kubectl rollout status` waits for the controller to have seen the latest spec,
  # for the new pods to be Ready and for the old ones to be gone.
  if ! kubectl rollout status deployment/primus-claw-brain -n "$NAMESPACE" --timeout=360s >/dev/null; then
    log "  WARN: Brain's rollout did not complete (or there is no Brain Deployment), so the hands-binary on the mount is left as it is. Once Brain has rolled out, run: bash deploy/upgrade.sh -n $NAMESPACE --only-hands (TAG = the tag Brain runs)."
    return 0
  fi

  # No lock is taken, so two runs on one namespace can overlap; each one that finds
  # Brain rolled under it copies again for the Brain that runs now, which is how
  # the last writer ends up holding the right file.
  local attempt rc
  for attempt in 1 2 3; do
    rc=0
    _hands_copy_attempt "$bin_dir" "$bin_dst" || rc=$?
    [ "$rc" -eq 2 ] || return 0
    log "  Brain was rolled again while hands-binary was copied; copying again for the Brain that runs now (attempt $attempt of 3) ..."
  done
  log "  WARN: Brain kept changing under the copy, so hands-binary on the mount may not be the Brain's that runs. Once the rollout settles, run: bash deploy/upgrade.sh -n $NAMESPACE --only-hands (TAG = the tag Brain runs)."
}

# ── Auto-discover S3_* values from the minio namespace ──────────────────
# WARN-only by design: minio is treated as an optional dependency (operator
# may run an external S3, or migrate clusters). A missing/inaccessible minio
# release should NOT abort the deploy — we keep the literal "<KEY>"
# placeholder so the existing placeholder guard in deploy.sh surfaces a
# clear error pointing operators to deploy/values.<ns>.env.
#
# Override knobs (env vars; defaults match the standard helm release):
#   MINIO_NAMESPACE     (default: minio)
#   MINIO_SECRET_NAME   (default: minio)        # Bitnami chart's root secret
#   MINIO_SVC_NAME      (default: minio)        # in-cluster ClusterIP svc DNS
#   MINIO_SVC_PORT      (default: 9000)         # S3 API port
#
# Endpoint policy (per ops decision): use the in-cluster svc DNS form,
#   http://${MINIO_SVC_NAME}.${MINIO_NAMESPACE}.svc.cluster.local:${MINIO_SVC_PORT}
# This keeps S3 traffic on the cluster network (no NodePort dependency).
resolve_minio_secrets_from_cluster() {
  local mns="${MINIO_NAMESPACE:-minio}"
  local msec="${MINIO_SECRET_NAME:-minio}"
  local msvc="${MINIO_SVC_NAME:-minio}"
  local mport="${MINIO_SVC_PORT:-9000}"

  if [ -z "${S3_ACCESS_KEY:-}" ] || [ "$S3_ACCESS_KEY" = "<S3_ACCESS_KEY>" ]; then
    log "Resolving S3_ACCESS_KEY from secret ${mns}/${msec} (.data.rootUser) ..."
    local ak
    ak="$(kubectl get secret -n "$mns" "$msec" \
      -o jsonpath='{.data.rootUser}' 2>/dev/null | base64 -d 2>/dev/null || true)"
    if [ -n "$ak" ]; then
      S3_ACCESS_KEY="$ak"
      log "  S3_ACCESS_KEY=<redacted, ${#ak} chars>"
    else
      log "  WARN: could not read S3_ACCESS_KEY from ${mns}/${msec}. Placeholder kept; supply via deploy/values.${NAMESPACE}.env if minio is external/unreachable."
    fi
  else
    log "S3_ACCESS_KEY provided by values.${NAMESPACE}.env (skip cluster lookup)."
  fi

  if [ -z "${S3_SECRET_KEY:-}" ] || [ "$S3_SECRET_KEY" = "<S3_SECRET_KEY>" ]; then
    log "Resolving S3_SECRET_KEY from secret ${mns}/${msec} (.data.rootPassword) ..."
    local sk
    sk="$(kubectl get secret -n "$mns" "$msec" \
      -o jsonpath='{.data.rootPassword}' 2>/dev/null | base64 -d 2>/dev/null || true)"
    if [ -n "$sk" ]; then
      S3_SECRET_KEY="$sk"
      log "  S3_SECRET_KEY=<redacted, ${#sk} chars>"
    else
      log "  WARN: could not read S3_SECRET_KEY from ${mns}/${msec}. Placeholder kept; supply via deploy/values.${NAMESPACE}.env if minio is external/unreachable."
    fi
  else
    log "S3_SECRET_KEY provided by values.${NAMESPACE}.env (skip cluster lookup)."
  fi

  # S3_ENDPOINT defaults to in-cluster svc DNS; no kubectl needed.
  if [ -z "${S3_ENDPOINT:-}" ] || [ "$S3_ENDPOINT" = "<S3_ENDPOINT>" ]; then
    S3_ENDPOINT="http://${msvc}.${mns}.svc.cluster.local:${mport}"
    log "S3_ENDPOINT defaults to in-cluster svc DNS: $S3_ENDPOINT"
  else
    log "S3_ENDPOINT provided by values.${NAMESPACE}.env (skip): $S3_ENDPOINT"
  fi

  # S3_API_ENDPOINT mirrors S3_ENDPOINT unless explicitly overridden.
  if [ -z "${S3_API_ENDPOINT:-}" ] || [ "$S3_API_ENDPOINT" = "<S3_API_ENDPOINT>" ]; then
    S3_API_ENDPOINT="$S3_ENDPOINT"
    log "S3_API_ENDPOINT defaults to S3_ENDPOINT: $S3_API_ENDPOINT"
  else
    log "S3_API_ENDPOINT provided by values.${NAMESPACE}.env (skip): $S3_API_ENDPOINT"
  fi
}

# ── Wait for pods with target image tag to be Ready ──────────────────────
wait_pods_ready() {
  local component="$1" kind="$2" timeout="${3:-180}"
  local elapsed=0
  log "  Waiting for $component pods (tag=$TAG) to be Ready (timeout ${timeout}s) ..."
  while [ "$elapsed" -lt "$timeout" ]; do
    local ready
    ready=$(kubectl get pods -n "$NAMESPACE" \
      -l "component=$component" \
      -o jsonpath="{range .items[*]}{range .spec.containers[*]}{.image}{end}{' '}{range .status.containerStatuses[*]}{.ready}{end}{'\n'}{end}" \
      2>/dev/null | grep "$TAG" | grep -c "true" || true)
    local desired
    desired=$(kubectl get "$kind/$component" -n "$NAMESPACE" \
      -o jsonpath='{.spec.replicas}' 2>/dev/null || echo "1")
    if [ "$ready" -ge "$desired" ]; then
      log "  $component: $ready/$desired pods Ready."
      return 0
    fi
    sleep 5
    elapsed=$((elapsed + 5))
  done
  return 1
}
