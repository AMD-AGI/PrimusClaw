#!/usr/bin/env python3
# SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Sandbox start-time benchmark.

Measures the time from the create request to the sandbox reaching running, for
one cluster and one template, at several concurrency levels. It talks to the
E2B control plane over HTTP only and uses the Python standard library.

Subcommands:
  run    run the benchmark and write a JSON result file
  table  merge result files into one Markdown table
"""

import argparse
import concurrent.futures
import datetime
import http.client
import json
import math
import os
import signal
import sys
import threading
import time
import urllib.error
import urllib.request

ASYNC_KEY = "agent-sandbox.io/async"
WORKSPACE_KEY = "agent-sandbox.io/workspace"
BENCH_KEY = "bench"
DEFAULT_GPU_CAP = 4
# DELETE statuses that mean the sandbox is gone or going.
DELETE_OK = (200, 202, 204, 404)
# Poll statuses that will not change by waiting.
POLL_FINAL = (401, 403, 404)
# STOP is set on interrupt so workers leave their poll loops and delete their sandbox.
STOP = threading.Event()


def percentile(values, pct):
    """Return the nearest-rank percentile of values, or None when values is empty."""
    if not values:
        return None
    ordered = sorted(values)
    rank = max(1, math.ceil(pct / 100.0 * len(ordered)))
    return ordered[rank - 1]


def summarize(durations):
    """Return avg, p50, p95 and max of a list of durations in seconds."""
    if not durations:
        return {"avg": None, "p50": None, "p95": None, "max": None}
    return {
        "avg": sum(durations) / len(durations),
        "p50": percentile(durations, 50),
        "p95": percentile(durations, 95),
        "max": max(durations),
    }


def parse_levels(text):
    """Parse a comma separated list of positive integers."""
    levels = [int(part) for part in text.split(",") if part.strip()]
    if not levels or any(level < 1 for level in levels):
        raise ValueError("levels must be positive integers: %r" % text)
    return levels


def effective_levels(levels, kind, gpu_cap):
    """Clamp levels to gpu_cap for the gpu kind and drop duplicates, keeping order."""
    out = []
    for level in levels:
        if kind == "gpu":
            level = min(level, gpu_cap)
        if level not in out:
            out.append(level)
    return out


def fmt_seconds(value):
    """Format seconds with one decimal, or a dash when there is no value."""
    return "-" if value is None else "%.1f" % value


def render_table(rows):
    """Render result rows as a Markdown table."""
    lines = [
        "| cluster | template | concurrency | n | ok | fail | avg (s) | p50 (s) | p95 (s) | max (s) |",
        "|---|---|---|---|---|---|---|---|---|---|",
    ]
    for row in rows:
        stats = row["stats"]
        lines.append(
            "| %s | %s | %d | %d | %d | %d | %s | %s | %s | %s |"
            % (
                row["cluster"],
                row["template"],
                row["concurrency"],
                row["n"],
                row["ok"],
                row["fail"],
                fmt_seconds(stats["avg"]),
                fmt_seconds(stats["p50"]),
                fmt_seconds(stats["p95"]),
                fmt_seconds(stats["max"]),
            )
        )
    return "\n".join(lines)


class Client:
    """Minimal E2B control plane client."""

    def __init__(self, api_url, api_key, request_timeout=30):
        """Store the API endpoint, key and request timeout."""
        self.api_url = api_url.rstrip("/")
        self.api_key = api_key
        self.request_timeout = request_timeout

    def call(self, method, path, body=None):
        """Send one request and return (status, parsed JSON or None)."""
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(self.api_url + path, data=data, method=method)
        req.add_header("X-API-Key", self.api_key)
        if data is not None:
            req.add_header("Content-Type", "application/json")
        try:
            with urllib.request.urlopen(req, timeout=self.request_timeout) as resp:
                return resp.status, _decode(resp.read())
        except urllib.error.HTTPError as err:
            return err.code, _decode(err.read())
        except http.client.HTTPException as err:
            # A malformed response is handled like any other transport error.
            raise OSError("http error: %s" % err) from err

    def create(self, template, workspace, lifetime_sec):
        """Create a sandbox asynchronously and return (status, body)."""
        metadata = {ASYNC_KEY: "true", BENCH_KEY: "start-bench"}
        if workspace:
            metadata[WORKSPACE_KEY] = workspace
        return self.call(
            "POST",
            "/v2/sandboxes",
            {"templateID": template, "timeout": lifetime_sec, "metadata": metadata},
        )

    def state(self, sandbox_id):
        """Return (status, detail) of a sandbox in any state."""
        return self.call("GET", "/ext/v1/sandboxes/" + sandbox_id)

    def delete(self, sandbox_id):
        """Delete a sandbox; a failed delete is reported on stderr and does not stop the run."""
        try:
            status, body = self.call("DELETE", "/sandboxes/" + sandbox_id)
        except OSError as err:
            print("warning: delete of %s failed: %s" % (sandbox_id, err), file=sys.stderr)
            return
        if status not in DELETE_OK:
            print(
                "warning: delete of %s returned http %s %s" % (sandbox_id, status, error_text(body)),
                file=sys.stderr,
            )


def _decode(raw):
    """Decode a JSON object body, returning None for an empty, invalid or non-object body."""
    try:
        value = json.loads(raw) if raw else None
    except ValueError:
        return None
    return value if isinstance(value, dict) else None


def error_text(body):
    """Return "reason: message" from a control plane error body, or an empty string."""
    if not body:
        return ""
    reason = body.get("reason") or body.get("error_code") or ""
    message = str(body.get("message") or "")[:200]
    return "%s: %s" % (reason, message) if reason and message else reason or message


class Tracker:
    """Thread safe set of created sandbox ids, so cleanup can delete leftovers."""

    def __init__(self):
        """Create an empty tracker."""
        self._lock = threading.Lock()
        self._ids = set()

    def add(self, sandbox_id):
        """Record a created sandbox id."""
        with self._lock:
            self._ids.add(sandbox_id)

    def discard(self, sandbox_id):
        """Forget a sandbox id after it is deleted."""
        with self._lock:
            self._ids.discard(sandbox_id)

    def snapshot(self):
        """Return a copy of the tracked sandbox ids."""
        with self._lock:
            return list(self._ids)


def start_one(client, tracker, args):
    """Create one sandbox, wait for running and delete it; return (seconds, error)."""
    begin = time.monotonic()
    try:
        status, body = client.create(args.template, args.workspace, args.sandbox_lifetime)
    except OSError as err:
        return None, "create failed: %s" % err
    if status not in (200, 201, 202) or not body or not body.get("sandboxID"):
        return None, ("create http %s %s" % (status, error_text(body))).strip()
    sandbox_id = body["sandboxID"]
    tracker.add(sandbox_id)
    try:
        if status == 202 or body.get("state") == "pending":
            deadline = begin + args.start_timeout
            while True:
                if STOP.is_set():
                    return None, "interrupted"
                try:
                    code, detail = client.state(sandbox_id)
                except OSError:
                    code, detail = 0, None
                state = (detail or {}).get("state")
                if code == 200 and state == "running":
                    break
                if code == 200 and state == "ended":
                    return None, "ended: %s" % (detail or {}).get("endReason", "")
                if code in POLL_FINAL:
                    return None, ("poll http %s %s" % (code, error_text(detail))).strip()
                if time.monotonic() >= deadline:
                    return None, "client timeout after %ds" % args.start_timeout
                STOP.wait(args.poll_interval)
        return time.monotonic() - begin, None
    finally:
        client.delete(sandbox_id)
        tracker.discard(sandbox_id)


def run_round(client, tracker, args, concurrency):
    """Start concurrency sandboxes at once and return (durations, errors)."""
    durations, errors = [], []
    with concurrent.futures.ThreadPoolExecutor(max_workers=concurrency) as pool:
        futures = [pool.submit(start_one, client, tracker, args) for _ in range(concurrency)]
        try:
            for future in futures:
                seconds, error = future.result()
                if error:
                    errors.append(error)
                else:
                    durations.append(seconds)
        except BaseException:
            # Wake the workers so the pool shutdown does not wait for their poll deadline.
            STOP.set()
            raise
    return durations, errors


def _raise_interrupt(signum, frame):
    """Handle SIGTERM like Ctrl-C so the cleanup in cmd_run runs."""
    raise KeyboardInterrupt


def positive_int(text):
    """Argparse type for an integer of at least 1."""
    value = int(text)
    if value < 1:
        raise argparse.ArgumentTypeError("must be at least 1: %r" % text)
    return value


def build_plan(args):
    """Return the effective concurrency levels for the run."""
    return effective_levels(parse_levels(args.levels), args.kind, args.gpu_cap)


def cmd_run(args):
    """Run warm-up and measured rounds, print the table and write the result file."""
    levels = build_plan(args)
    warmup = args.warmup_concurrency or max(levels)
    if args.kind == "gpu":
        warmup = min(warmup, args.gpu_cap)
    total = warmup + args.rounds * sum(levels)
    print(
        "plan: cluster=%s template=%s kind=%s levels=%s rounds=%d warmup=%d sandboxes=%d"
        % (args.cluster, args.template, args.kind, levels, args.rounds, warmup, total)
    )
    if args.dry_run:
        return 0
    api_key = os.environ.get("E2B_API_KEY", "")
    if not api_key or not args.api_url:
        print("error: set E2B_API_KEY and --api-url (or E2B_API_URL)", file=sys.stderr)
        return 2

    client = Client(args.api_url, api_key)
    tracker = Tracker()
    rows = []
    STOP.clear()
    previous = signal.signal(signal.SIGTERM, _raise_interrupt)
    try:
        print("warm-up round, concurrency %d (not measured)" % warmup)
        _, errors = run_round(client, tracker, args, warmup)
        if errors:
            print("warm-up errors: %s" % sorted(set(errors)), file=sys.stderr)
        for level in levels:
            durations, errors = [], []
            for index in range(args.rounds):
                STOP.wait(args.pause_sec)
                print("concurrency %d round %d/%d" % (level, index + 1, args.rounds))
                got, bad = run_round(client, tracker, args, level)
                durations += got
                errors += bad
            rows.append(
                {
                    "cluster": args.cluster,
                    "template": args.template,
                    "kind": args.kind,
                    "concurrency": level,
                    "n": len(durations) + len(errors),
                    "ok": len(durations),
                    "fail": len(errors),
                    "stats": summarize(durations),
                    "errors": sorted(set(errors)),
                    "samples": durations,
                }
            )
    except KeyboardInterrupt:
        print("interrupted; sandboxes deleted, no result file written", file=sys.stderr)
        return 130
    finally:
        STOP.set()
        for sandbox_id in tracker.snapshot():
            client.delete(sandbox_id)
        signal.signal(signal.SIGTERM, previous)

    print(render_table(rows))
    out = args.out or "start-bench-%s-%s-%s.json" % (
        args.cluster,
        args.template,
        datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ"),
    )
    with open(out, "w") as handle:
        json.dump({"rows": rows}, handle, indent=2)
    print("wrote %s" % out)
    return 0


def cmd_table(args):
    """Merge result files into one Markdown table."""
    rows = []
    for path in args.files:
        with open(path) as handle:
            rows += json.load(handle)["rows"]
    rows.sort(key=lambda r: (r["cluster"], r["template"], r["concurrency"]))
    print(render_table(rows))
    return 0


def main(argv=None):
    """Parse arguments and dispatch to a subcommand."""
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    sub = parser.add_subparsers(dest="command", required=True)

    run = sub.add_parser("run", help="run the benchmark")
    run.add_argument("--api-url", default=os.environ.get("E2B_API_URL", ""))
    run.add_argument("--cluster", required=True, help="cluster name used in the result table")
    run.add_argument("--template", required=True, help="E2B template id")
    run.add_argument("--kind", choices=("cpu", "gpu"), required=True)
    run.add_argument("--workspace", default="", help="workspace id for the sandbox metadata")
    run.add_argument("--levels", default="1,10,50", help="concurrency levels")
    run.add_argument("--rounds", type=positive_int, default=3, help="rounds per level")
    run.add_argument("--gpu-cap", type=positive_int, default=DEFAULT_GPU_CAP, help="max concurrency for the gpu kind")
    run.add_argument("--warmup-concurrency", type=positive_int, default=0, help="warm-up concurrency, default the largest level")
    run.add_argument("--pause-sec", type=float, default=5.0, help="pause before each round")
    run.add_argument("--poll-interval", type=float, default=0.5)
    run.add_argument("--start-timeout", type=positive_int, default=900, help="client side wait for running, seconds")
    run.add_argument("--sandbox-lifetime", type=positive_int, default=1800, help="sandbox timeout, seconds")
    run.add_argument("--out", default="")
    run.add_argument("--dry-run", action="store_true", help="print the plan and create nothing")
    run.set_defaults(func=cmd_run)

    table = sub.add_parser("table", help="merge result files")
    table.add_argument("files", nargs="+")
    table.set_defaults(func=cmd_table)

    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
