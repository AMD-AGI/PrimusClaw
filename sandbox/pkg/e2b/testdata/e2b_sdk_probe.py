# SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
# SPDX-License-Identifier: Apache-2.0
"""Reads a running E2B-compatible control plane with the real e2b Python SDK.

usage: e2b_sdk_probe.py <base-url> <api-key> <sandbox-id> <created.json>

The caller (TestE2BPythonSDKParsesOurBodies) runs this once per SDK version, each
in its own virtualenv, against the handler's own responses. It exits non-zero
with the SDK's own error (a KeyError on a required key, for SDK 2.67.0 and a
body without pausedRetentionSeconds / expiresAt) on the first body the SDK cannot read.
"""
import json
import sys
import urllib.request
from datetime import datetime
from importlib.metadata import version

from e2b import Sandbox
from e2b.api.client.models import ListedSandbox, Sandbox as ClientSandbox, SandboxDetail

base, key, sandbox_id, created_path = sys.argv[1:5]
sdk = version("e2b")
numeric = tuple(int(p) for p in sdk.split(".")[:3])
conn = {"api_key": key, "api_url": base}


def raw(path):
    req = urllib.request.Request(base + path, headers={"X-API-Key": key})
    with urllib.request.urlopen(req, timeout=30) as resp:
        return json.loads(resp.read())


def check(cond, what):
    if not cond:
        print(f"FAIL e2b {sdk}: {what}", file=sys.stderr)
        sys.exit(1)


# The generated models, on the raw bodies: GET /sandboxes/{id}, and the v1 and
# v2 lists. The SDK itself only lists on /v2, but both are served.
detail = SandboxDetail.from_dict(raw("/sandboxes/" + sandbox_id))
check(detail.sandbox_id == sandbox_id, "SandboxDetail sandbox id")
for path in ("/sandboxes", "/v2/sandboxes"):
    listed = [ListedSandbox.from_dict(item) for item in raw(path)]
    check([s.sandbox_id for s in listed] == [sandbox_id], f"ListedSandbox on {path}")
    check(isinstance(listed[0].end_at, datetime), f"ListedSandbox end_at on {path}")

# The create and connect body is the Sandbox schema, unchanged since before 2.66.
with open(created_path, encoding="utf-8") as f:
    created = ClientSandbox.from_dict(json.load(f))
check(created.sandbox_id == sandbox_id, "Sandbox (create) sandbox id")

# The SDK calls a user makes: get_info and list.
info = Sandbox.get_info(sandbox_id, **conn)
check(info.sandbox_id == sandbox_id, "get_info sandbox id")
check(info.state.value == "running", "get_info state")
check(isinstance(info.end_at, datetime), "get_info end_at")
items = Sandbox.list(**conn).next_items()
check([s.sandbox_id for s in items] == [sandbox_id], "list items")

if numeric >= (2, 67, 0):
    # No pause and no retention here: both keys are null, never a made-up time.
    check(detail.paused_retention_seconds is None, "SandboxDetail.paused_retention_seconds is None")
    check(detail.expires_at is None, "SandboxDetail.expires_at is None")
    check(info.paused_expires_at is None, "get_info paused_expires_at is None")
    check(items[0].paused_expires_at is None, "list paused_expires_at is None")

print(f"OK e2b {sdk}")
