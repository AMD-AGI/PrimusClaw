# SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Tests for start_bench; the run tests use a local fake control plane."""

import contextlib
import http.server
import io
import json
import os
import signal
import sys
import tempfile
import threading
import time
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

import start_bench  # noqa: E402


class Fake:
    """Behavior and record of one fake control plane."""

    def __init__(self, **overrides):
        """Set the default behavior: async create, running on the second poll."""
        self.create_status = 202
        self.create_body = None
        self.poll_status = 200
        self.running_after = 2
        self.delete_status = 204
        self.garbage_create = False
        self.polls = {}
        self.deleted = []
        self.counter = 0
        self.lock = threading.Lock()
        self.__dict__.update(overrides)


def make_server(fake):
    """Start a fake control plane serving fake and return the server."""

    class Handler(http.server.BaseHTTPRequestHandler):
        """Serve async create, state and delete."""

        def log_message(self, *args):
            """Silence the default request logging."""

        def _send(self, status, body):
            """Write a JSON response with the given status."""
            raw = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_POST(self):
            """Handle a sandbox create."""
            self.rfile.read(int(self.headers.get("Content-Length", 0)))
            if fake.garbage_create:
                self.wfile.write(b"NOT HTTP\r\n\r\n")
                return
            if fake.create_body is not None:
                self._send(fake.create_status, fake.create_body)
                return
            with fake.lock:
                fake.counter += 1
                sandbox_id = "sb-%d" % fake.counter
            self._send(fake.create_status, {"sandboxID": sandbox_id, "state": "pending"})

        def do_GET(self):
            """Report a sandbox as running after running_after polls."""
            sandbox_id = self.path.rsplit("/", 1)[1]
            if fake.poll_status != 200:
                self._send(fake.poll_status, {"code": fake.poll_status, "reason": "sandbox_not_found"})
                return
            with fake.lock:
                fake.polls[sandbox_id] = fake.polls.get(sandbox_id, 0) + 1
                running = fake.polls[sandbox_id] >= fake.running_after
            self._send(200, {"sandboxID": sandbox_id, "state": "running" if running else "pending"})

        def do_DELETE(self):
            """Record a sandbox deletion."""
            with fake.lock:
                fake.deleted.append(self.path.rsplit("/", 1)[1])
            self._send(fake.delete_status, {"code": fake.delete_status, "reason": "delete_failed", "message": "boom"})

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def run_bench(fake, *extra):
    """Run the benchmark against fake and return (exit code, rows, stderr)."""
    server = make_server(fake)
    os.environ["E2B_API_KEY"] = "ak-test"
    err = io.StringIO()
    with tempfile.TemporaryDirectory() as tmp, contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(err):
        out = os.path.join(tmp, "result.json")
        argv = [
            "run",
            "--api-url", "http://127.0.0.1:%d" % server.server_port,
            "--cluster", "test",
            "--template", "tpl",
            "--kind", "cpu",
            "--levels", "1,3",
            "--rounds", "1",
            "--pause-sec", "0",
            "--poll-interval", "0.01",
            "--out", out,
        ] + list(extra)
        rc = start_bench.main(argv)
        rows = []
        if os.path.exists(out):
            with open(out) as handle:
                rows = json.load(handle)["rows"]
    server.shutdown()
    server.server_close()
    return rc, rows, err.getvalue()


class StatsTest(unittest.TestCase):
    """Pure functions."""

    def test_percentile_nearest_rank(self):
        """Check nearest-rank percentiles."""
        values = list(range(1, 21))
        self.assertEqual(start_bench.percentile(values, 95), 19)
        self.assertEqual(start_bench.percentile(values, 50), 10)
        self.assertIsNone(start_bench.percentile([], 95))

    def test_summarize(self):
        """Check the summary statistics."""
        stats = start_bench.summarize([1.0, 2.0, 3.0])
        self.assertAlmostEqual(stats["avg"], 2.0)
        self.assertEqual(stats["max"], 3.0)
        self.assertIsNone(start_bench.summarize([])["p95"])

    def test_gpu_levels_are_capped_and_deduplicated(self):
        """Check the GPU concurrency cap."""
        self.assertEqual(start_bench.effective_levels([1, 10, 50], "gpu", 4), [1, 4])
        self.assertEqual(start_bench.effective_levels([1, 10, 50], "cpu", 4), [1, 10, 50])

    def test_parse_levels_rejects_zero(self):
        """Check that zero levels are rejected."""
        with self.assertRaises(ValueError):
            start_bench.parse_levels("1,0")

    def test_error_text_prefers_reason_over_numeric_code(self):
        """Check the error text built from a control plane error body."""
        body = {"code": 429, "reason": "quota_exceeded", "message": "too many sandboxes"}
        self.assertEqual(start_bench.error_text(body), "quota_exceeded: too many sandboxes")
        self.assertEqual(start_bench.error_text({"error_code": "invalid_key"}), "invalid_key")
        self.assertEqual(start_bench.error_text(None), "")


class ArgumentTest(unittest.TestCase):
    """Argument handling that makes no API calls."""

    def run_main(self, *argv):
        """Run main and return (exit code, stdout, stderr)."""
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            try:
                rc = start_bench.main(list(argv))
            except SystemExit as exit_info:
                rc = exit_info.code
        return rc, out.getvalue(), err.getvalue()

    def test_dry_run_creates_nothing(self):
        """Check that dry run prints the plan and returns 0."""
        rc, out, _ = self.run_main("run", "--cluster", "c", "--template", "t", "--kind", "gpu", "--dry-run")
        self.assertEqual(rc, 0)
        self.assertIn("levels=[1, 4]", out)

    def test_gpu_warmup_is_capped(self):
        """Check that an explicit warm-up concurrency is capped for the gpu kind."""
        _, out, _ = self.run_main(
            "run", "--cluster", "c", "--template", "t", "--kind", "gpu", "--warmup-concurrency", "50", "--dry-run"
        )
        self.assertIn("warmup=4", out)
        _, out, _ = self.run_main(
            "run", "--cluster", "c", "--template", "t", "--kind", "cpu", "--warmup-concurrency", "50", "--dry-run"
        )
        self.assertIn("warmup=50", out)

    def test_non_positive_values_are_rejected(self):
        """Check that zero or negative counts are refused by the parser."""
        base = ["run", "--cluster", "c", "--template", "t", "--kind", "gpu", "--dry-run"]
        for flag in ("--gpu-cap", "--warmup-concurrency", "--rounds"):
            for value in ("0", "-1"):
                rc, _, err = self.run_main(*base, flag, value)
                self.assertEqual(rc, 2, (flag, value))
                self.assertIn("must be at least 1", err)


class RunTest(unittest.TestCase):
    """End to end runs against the fake control plane."""

    def test_run_against_fake_server(self):
        """Run the benchmark end to end and check every sandbox is deleted."""
        fake = Fake()
        rc, rows, _ = run_bench(fake)
        self.assertEqual(rc, 0)
        self.assertEqual([row["concurrency"] for row in rows], [1, 3])
        self.assertTrue(all(row["fail"] == 0 and row["ok"] == row["n"] for row in rows))
        self.assertEqual(len(fake.deleted), 3 + 1 + 3)

    def test_create_failure_keeps_the_reason(self):
        """Check that a refused create is recorded with the server reason and message."""
        body = {"code": 429, "reason": "quota_exceeded", "message": "too many sandboxes"}
        rc, rows, _ = run_bench(Fake(create_status=429, create_body=body))
        self.assertEqual(rc, 0)
        self.assertEqual(rows[0]["ok"], 0)
        self.assertEqual(rows[0]["errors"], ["create http 429 quota_exceeded: too many sandboxes"])

    def test_failed_delete_is_reported(self):
        """Check that a delete answered with an HTTP error is reported on stderr."""
        fake = Fake(delete_status=500)
        rc, rows, err = run_bench(fake)
        self.assertEqual(rc, 0)
        self.assertIn("warning: delete of sb-", err)
        self.assertIn("http 500 delete_failed: boom", err)

    def test_missing_sandbox_delete_is_not_a_warning(self):
        """Check that a 404 on delete is not reported."""
        _, _, err = run_bench(Fake(delete_status=404))
        self.assertNotIn("warning", err)

    def test_final_poll_status_fails_fast(self):
        """Check that a 404 while polling ends the sandbox at once, not at the timeout."""
        begin = time.monotonic()
        _, rows, _ = run_bench(Fake(poll_status=404), "--start-timeout", "60")
        self.assertLess(time.monotonic() - begin, 20)
        self.assertEqual(rows[0]["errors"], ["poll http 404 sandbox_not_found"])

    def test_malformed_response_is_a_failure_not_a_crash(self):
        """Check that a response that is not HTTP fails one sandbox and the run continues."""
        rc, rows, _ = run_bench(Fake(garbage_create=True))
        self.assertEqual(rc, 0)
        self.assertEqual(rows[0]["ok"], 0)
        self.assertTrue(rows[0]["errors"][0].startswith("create failed"))

    def test_sigterm_cleans_up_without_waiting_for_the_timeout(self):
        """Check that SIGTERM deletes the sandboxes and returns before the poll deadline."""
        fake = Fake(running_after=10**9)
        threading.Timer(0.5, os.kill, (os.getpid(), signal.SIGTERM)).start()
        begin = time.monotonic()
        rc, rows, err = run_bench(fake, "--start-timeout", "120")
        self.assertEqual(rc, 130)
        self.assertEqual(rows, [])
        self.assertLess(time.monotonic() - begin, 20)
        self.assertIn("interrupted", err)
        self.assertGreaterEqual(len(fake.deleted), 1)


if __name__ == "__main__":
    unittest.main()
