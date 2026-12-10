# Sandbox start-time benchmark

`start_bench.py` measures the time from the create request to the sandbox reaching `running`, for one cluster and one template. It uses only the Python standard library and the E2B control plane API; it is independent of the sandbox service code.

## Method

- Each sandbox is created with `POST /v2/sandboxes` and `agent-sandbox.io/async: "true"`, then polled on `GET /ext/v1/sandboxes/{id}` until `state` is `running`. The measured time is the elapsed time from just before the create request to the first poll that reports `running`, so it includes the poll interval (default 0.5 s).
- One warm-up round runs first and is not measured. By default its concurrency is the largest level, so the image is pulled to the nodes the measured rounds use.
- Each concurrency level (default 1, 10, 50) runs `--rounds` rounds (default 3). The statistics are computed over all successful sandboxes of the level: average, p50, p95 (nearest rank) and max. Failed sandboxes (create error, `ended`, a final poll status such as 401, 403 or 404, client timeout) are counted in `fail`, listed in the JSON file by the control plane `reason` and `message`, and excluded from the timings.
- Every sandbox is deleted as soon as it runs. A delete the control plane does not accept (anything other than 200, 202, 204 or 404) is reported on stderr. On Ctrl-C or SIGTERM the workers stop polling, every sandbox still alive is deleted, and the exit code is 130 with no result file; the sandbox timeout (`--sandbox-lifetime`, default 30 min) bounds anything that could not be deleted.

## Usage

```bash
export E2B_API_KEY=ak-xxxx
export E2B_API_URL=https://<safe-host>

# Print the plan and create nothing.
python3 start_bench.py run --cluster ccs300 --template <template-id> --kind gpu --workspace <workspace-id> --dry-run

# Run and write start-bench-<cluster>-<template>-<time>.json.
python3 start_bench.py run --cluster ccs300 --template <template-id> --kind gpu --workspace <workspace-id>

# Merge result files into one Markdown table.
python3 start_bench.py table start-bench-*.json
```

## Limits

- `--kind gpu` caps the concurrency at `--gpu-cap` (default 4) sandboxes, for the measured levels and for `--warmup-concurrency`. Levels above the cap are lowered to it and duplicates are dropped, so the default levels run as 1 and 4. Raise the cap only when the GPUs are free. The counts (`--gpu-cap`, `--warmup-concurrency`, `--rounds`) must be at least 1.
- The key's quota applies: the built-in user quota is 8 concurrent sandboxes and 8 GPUs, so a level of 10 or 50 needs a caller with a higher quota.
- Run it in a quiet window. A warm-up or a cold image makes many nodes pull the image at once; keep the concurrency low when the image is large or the link between clusters is shared.
- Rerun it for every cluster and template on each control-plane release and publish the merged table.

## Tests

```bash
python3 -m unittest discover -s tests
```
