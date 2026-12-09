#!/usr/bin/env bash
# SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
# SPDX-License-Identifier: Apache-2.0

# run-hyperloom-contract.sh — Run the Hyperloom sandbox contract suite against
# this tree's E2B control plane and Router data plane.
#
# Builds envd and test/e2bcontract, starts the server as root (sudo -n) with a
# fresh grant, waits for its harness env file, then runs the suite twice:
#   - the local leg (-k local) in parallel under pytest-xdist;
#   - the e2b leg (-k e2b) serially, since its tests list every sandbox a key sees.
# The server, every envd and the work directory are removed on exit.
#
# Inputs (environment):
#   HYPERLOOM_DIR   Hyperloom checkout (required)
#   PYTHON          Python with the suite's dependencies (default: python3)
#   LOG_DIR         where logs and JUnit reports go (default: sandbox/bin/e2b-contract)
#   READY_TIMEOUT   seconds to wait for the server env file (default: 120)
#   PYTEST_ARGS     extra arguments for both pytest legs

set -euo pipefail

sandbox_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
: "${HYPERLOOM_DIR:?HYPERLOOM_DIR must name a Hyperloom checkout}"
HYPERLOOM_DIR="$(cd "$HYPERLOOM_DIR" && pwd)"
PYTHON="${PYTHON:-python3}"
LOG_DIR="${LOG_DIR:-$sandbox_dir/bin/e2b-contract}"
READY_TIMEOUT="${READY_TIMEOUT:-120}"
read -r -a extra_args <<<"${PYTEST_ARGS:-}"
suite="src/hyperloom/sandbox/tests/contract"

[ -d "$HYPERLOOM_DIR/$suite" ] || { echo "error: $HYPERLOOM_DIR/$suite not found" >&2; exit 1; }
sudo -n true 2>/dev/null || { echo "error: passwordless sudo is required (unshare, chroot)" >&2; exit 1; }

rm -rf "$LOG_DIR"
mkdir -p "$LOG_DIR"
LOG_DIR="$(cd "$LOG_DIR" && pwd)"
work="$(mktemp -d "${TMPDIR:-/tmp}/e2bcontract.XXXXXX")"
bin="$work/bin"
env_file="$work/harness.env"
server_pid=""

# stop_server sends SIGTERM to the server, then SIGKILL to it and any envd left behind.
stop_server() {
  if [ -n "$server_pid" ] && ps -p "$server_pid" >/dev/null 2>&1; then
    sudo -n pkill -TERM -f "^$bin/e2bcontract " || true
    for _ in $(seq 1 60); do
      ps -p "$server_pid" >/dev/null 2>&1 || break
      sleep 0.5
    done
    sudo -n pkill -KILL -f "^$bin/e2bcontract " || true
  fi
  sudo -n pkill -KILL -f "^unshare .*$work/sandboxes/" || true
  server_pid=""
}

# cleanup stops everything, keeps the sandbox logs and removes the work directory.
cleanup() {
  local rc=$?
  stop_server
  if [ -d "$work/sandboxes" ]; then
    mkdir -p "$LOG_DIR/sandboxes"
    sudo -n find "$work/sandboxes" -maxdepth 1 -name '*.log' -exec cp {} "$LOG_DIR/sandboxes/" \; || true
    sudo -n chown -R "$(id -u):$(id -g)" "$LOG_DIR" || true
  fi
  sudo -n rm -rf --one-file-system "$work" || true
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

echo "==> building envd and e2bcontract"
mkdir -p "$bin"
(cd "$sandbox_dir" && go build -o "$bin/envd" ./cmd/envd && go build -o "$bin/e2bcontract" ./test/e2bcontract)

echo "==> starting e2bcontract (logs: $LOG_DIR/server.log)"
sudo -n "$bin/e2bcontract" -envd "$bin/envd" -workdir "$work/sandboxes" -env-out "$env_file" \
  >"$LOG_DIR/server.log" 2>&1 &
server_pid=$!
for _ in $(seq 1 $((READY_TIMEOUT * 2))); do
  [ -f "$env_file" ] && break
  if ! ps -p "$server_pid" >/dev/null 2>&1; then
    echo "error: e2bcontract exited before it was ready" >&2
    cat "$LOG_DIR/server.log" >&2
    exit 1
  fi
  sleep 0.5
done
[ -f "$env_file" ] || { echo "error: e2bcontract not ready after ${READY_TIMEOUT}s" >&2; cat "$LOG_DIR/server.log" >&2; exit 1; }
sed 's/^\(HYPERLOOM_SANDBOX_KEY_[A-Z]*\)=.*/\1=***/' "$env_file"

# run_leg runs one pytest leg from the Hyperloom root and returns its status.
run_leg() {
  local name="$1"
  shift
  echo "==> pytest $name leg"
  (cd "$HYPERLOOM_DIR" && "$PYTHON" -m pytest "$suite" -p no:cacheprovider -q -rfEs \
    --junitxml="$LOG_DIR/$name.xml" "$@" "${extra_args[@]}") 2>&1 | tee "$LOG_DIR/$name.log"
  return "${PIPESTATUS[0]}"
}

local_rc=0
run_leg local -n auto -k local || local_rc=$?
e2b_rc=0
(set -a && . "$env_file" && set +a && run_leg e2b -p no:xdist -k e2b) || e2b_rc=$?

echo "==> local leg: $(tail -n 1 "$LOG_DIR/local.log")"
echo "==> e2b leg:   $(tail -n 1 "$LOG_DIR/e2b.log")"
echo "==> logs in $LOG_DIR"
[ "$local_rc" -eq 0 ] && [ "$e2b_rc" -eq 0 ]
