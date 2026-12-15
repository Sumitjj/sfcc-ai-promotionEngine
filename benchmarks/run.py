"""Measure the Python promotion reads over Windows loopback HTTP."""

import argparse
import ctypes
import ctypes.wintypes as wt
import hashlib
import http.client
import itertools
import json
import math
import os
import platform
import queue
import signal
import statistics
import subprocess
import sys
import tempfile
import threading
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from time import perf_counter_ns

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
ROWS = 120
PAGE = 50
CONCURRENCIES = (1, 16)
TIMEOUT = 8
SAMPLE_INTERVAL = 0.05
WORKLOADS = {
    "warm_catalog": "/api/promotions/list",
    "detail_no_catalog": "/api/promotions/get",
}


def fixture_data():
    docs = [
        {
            "id": f"bench-{i:03d}",
            "name": {"default": f"Loopback promotion {i:03d}", "fr-FR": f"Promotion test {i:03d}"},
            "enabled": i % 4 != 0,
            "archived": i % 9 == 0,
            "promotionClass": ("order", "product", "shipping")[i % 3],
            "lastModified": "2026-01-01T00:00:00.000Z",
            "c_channel": ("Web", "Store", "Partner")[i % 3],
            "c_rank": i,
        }
        for i in range(ROWS)
    ]
    return {
        "site": {
            "short_code": "mock0001",
            "organization_id": "f_ecom_mock_s01",
            "site_id": "BenchSite",
        },
        "oauth": {"access_token": "fixture-token", "expires_in": 1800},
        "promotions": docs,
        "pages": [
            {
                "total": ROWS,
                "offset": offset,
                "hits": [
                    {"hit": {"id": doc["id"], "lastModified": doc["lastModified"]}}
                    for doc in docs[offset : offset + PAGE]
                ],
            }
            for offset in range(0, ROWS, PAGE)
        ],
    }


def encoded(data):
    return json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode()


class Counters(ctypes.Structure):
    _fields_ = [
        ("cb", wt.DWORD),
        ("PageFaultCount", wt.DWORD),
        *(
            (name, ctypes.c_size_t)
            for name in (
                "PeakWorkingSetSize",
                "WorkingSetSize",
                "QuotaPeakPagedPoolUsage",
                "QuotaPagedPoolUsage",
                "QuotaPeakNonPagedPoolUsage",
                "QuotaNonPagedPoolUsage",
                "PagefileUsage",
                "PeakPagefileUsage",
            )
        ),
    ]


class RSS:
    """Windows process working set (resident bytes), against the actual server PID."""

    def __init__(self, pid):
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        psapi = ctypes.WinDLL("psapi", use_last_error=True)
        self.close_handle = kernel.CloseHandle
        self.close_handle.argtypes = [wt.HANDLE]
        self.close_handle.restype = wt.BOOL
        self.read_counters = psapi.GetProcessMemoryInfo
        self.read_counters.argtypes = [wt.HANDLE, ctypes.POINTER(Counters), wt.DWORD]
        self.read_counters.restype = wt.BOOL
        open_process = kernel.OpenProcess
        open_process.argtypes = [wt.DWORD, wt.BOOL, wt.DWORD]
        open_process.restype = wt.HANDLE
        self.handle = open_process(0x0400 | 0x0010, False, pid)  # QUERY_INFORMATION | VM_READ
        if not self.handle:
            raise ctypes.WinError(ctypes.get_last_error())

    def read(self):
        counters = Counters()
        counters.cb = ctypes.sizeof(counters)
        if not self.read_counters(self.handle, ctypes.byref(counters), counters.cb):
            raise ctypes.WinError(ctypes.get_last_error())
        return counters.WorkingSetSize

    def close(self):
        self.close_handle(self.handle)


@contextmanager
def child(fixture_path, cwd, inputs):
    # No app, proxy, Redis, LLM or auth configuration is inherited.
    env = {
        key: os.environ[key] for key in ("SystemRoot", "WINDIR", "TEMP", "TMP") if key in os.environ
    }
    args = [sys.executable, "-B", str(HERE / "python_server.py"), str(fixture_path)]
    env["PYTHONPATH"] = str(inputs / "backend")

    with subprocess.Popen(
        args,
        cwd=cwd,
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
        creationflags=subprocess.CREATE_NEW_PROCESS_GROUP,
    ) as process:
        ready = queue.Queue()
        events = []

        def drain():
            assert process.stdout is not None
            for line in process.stdout:
                # Bound retained diagnostics even if the child logs every failing request.
                if len(events) < 20:
                    events.append(line.strip())
                if line.startswith("BENCH_READY "):
                    ready.put(json.loads(line.removeprefix("BENCH_READY ")))
            ready.put(None)

        reader = threading.Thread(target=drain, daemon=True)
        reader.start()
        announcement = None
        try:
            try:
                announcement = ready.get(timeout=20)
            except queue.Empty:
                announcement = None
            if announcement is None:
                raise RuntimeError(f"python did not start: {events}")
            yield announcement, events
        finally:
            if process.poll() is None:
                # The Windows .venv redirector may create a second process. Address its
                # entire process group so it cannot leave the actual server running.
                try:
                    process.send_signal(signal.CTRL_BREAK_EVENT)
                    process.wait(timeout=5)
                except (OSError, subprocess.TimeoutExpired):
                    actual_pid = announcement["pid"] if announcement else process.pid
                    if actual_pid != process.pid:
                        try:
                            os.kill(actual_pid, signal.SIGTERM)
                        except ProcessLookupError:
                            pass
                    process.kill()
                    process.wait(timeout=5)
            reader.join(timeout=2)


def read_stats(port):
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=TIMEOUT)
    try:
        connection.request("GET", "/__benchmark/stats")
        response = connection.getresponse()
        assert response.status == 200
        return json.loads(response.read())
    finally:
        connection.close()


class Lane:
    """One persistent, non-pipelined HTTP/1.1 connection per closed-loop worker."""

    def __init__(self, port, path):
        self.connection = http.client.HTTPConnection("127.0.0.1", port, timeout=TIMEOUT)
        self.path = path

    def request(self, case):
        started = perf_counter_ns()
        try:
            body, expected = case
            self.connection.request(
                "POST",
                self.path,
                body=body,
                headers={"Content-Type": "application/json", "Accept-Encoding": "identity"},
            )
            response = self.connection.getresponse()
            payload = response.read()
            return perf_counter_ns() - started, response.status, payload, expected, None
        except (OSError, http.client.HTTPException) as exc:
            self.connection.close()
            return perf_counter_ns() - started, None, b"", case[1], type(exc).__name__

    def close(self):
        self.connection.close()


def batch(pool, lanes, cases, rss=None):
    start = threading.Barrier(len(lanes) + 1, timeout=10)

    def worker(lane, assigned):
        start.wait()
        return [lane.request(case) for case in assigned], perf_counter_ns()

    futures = [pool.submit(worker, lane, cases[i :: len(lanes)]) for i, lane in enumerate(lanes)]
    sampler_stop = threading.Event()
    samples = []
    sample_errors = []

    def sample():
        while not sampler_stop.is_set():
            try:
                samples.append(rss.read())
            except OSError as exc:
                sample_errors.append(str(exc))
                return
            sampler_stop.wait(SAMPLE_INTERVAL)

    sampler = None
    if rss:
        sampler = threading.Thread(target=sample, daemon=True)
        sampler.start()
    try:
        started = perf_counter_ns()
        start.wait()
        chunks = [future.result() for future in futures]
        return (
            list(itertools.chain.from_iterable(chunk[0] for chunk in chunks)),
            (max(chunk[1] for chunk in chunks) - started) / 1e9,
            samples,
        )
    finally:
        if sampler is not None:
            sampler_stop.set()
            sampler.join(timeout=2)
            if sample_errors:
                raise RuntimeError(f"RSS sampling failed: {sample_errors}")


def validate(records, workload, docs, expected_source=None):
    errors = Counter()
    cache = Counter()
    status_counts = Counter()
    latencies = []
    wire_sizes = Counter()
    for duration, status, payload, expected, transport_error in records:
        status_counts[str(status)] += 1
        if transport_error or status != 200:
            errors[transport_error or f"HTTP {status}"] += 1
            continue
        try:
            data = json.loads(payload)
            if workload == "warm_catalog":
                assert data["total"] == ROWS and data["hits"] == docs, "catalog mismatch"
                meta = data["cache"]
                assert meta["source"] == expected_source, "unexpected cache source"
                assert not meta["stale"] and meta["enrichmentLevel"] == "full", "catalog freshness"
                if expected_source == "cache":
                    assert meta["storage"] == "memory", "unexpected cache storage"
                cache[
                    (meta["source"], meta["storage"], meta["enrichmentLevel"], meta["stale"])
                ] += 1
            else:
                assert data["promotionId"] == expected, "promotion ID mismatch"
                assert data["promotion"] == docs[int(expected.rsplit("-", 1)[1])], "detail mismatch"
                assert data["call"]["status"] == 200, "detail trace status"
                assert data["call"]["response"] == data["promotion"], "detail trace body"
        except (AssertionError, KeyError, TypeError, ValueError) as exc:
            errors[f"contract: {str(exc) or type(exc).__name__}"] += 1
            continue
        latencies.append(duration / 1e6)
        wire_sizes[len(payload)] += 1
    return {
        "requests": len(records),
        "successes": len(latencies),
        "errors": dict(errors),
        "status_counts": dict(status_counts),
        "response_body_byte_counts": dict(wire_sizes),
        "cache_observations": [
            {"source": source, "storage": storage, "enrichment": level, "stale": stale, "count": n}
            for (source, storage, level, stale), n in cache.items()
        ],
    }, latencies


def delta(after, before):
    return {key: value - before[key] for key, value in after.items()}


def check_counts(counts, **expected):
    wanted = dict.fromkeys(("oauth", "search", "detail", "unexpected"), 0) | expected
    if counts != wanted:
        raise RuntimeError(f"Upstream counts {counts}; expected {wanted}")


def measure(workload, trial, fixture_path, temp, fixture, n):
    stack = "python"
    cwd = temp / f"{trial}-{workload}-{stack}"
    cwd.mkdir()
    docs = fixture["promotions"]
    path = WORKLOADS[workload]

    def cases(count, offset=0):
        if workload == "warm_catalog":
            return [(b"{}", None)] * count
        ids = [docs[(i + offset) % ROWS]["id"] for i in range(count)]
        return [(encoded({"promotionId": identity}), identity) for identity in ids]

    with child(fixture_path, cwd, temp / "inputs") as (info, events):
        rss = RSS(info["pid"])
        try:
            return measure_child(stack, workload, trial, n, rss, info, events, docs, path, cases)
        finally:
            rss.close()


def measure_child(stack, workload, trial, n, rss, info, events, docs, path, cases):
    port = info["port"]
    startup_rss = rss.read()
    initial = read_stats(port)
    check_counts(initial)
    lane = Lane(port, path)
    catalog = workload == "warm_catalog"
    try:
        prime, _ = validate([lane.request(cases(1)[0])], workload, docs, "refreshed")
    finally:
        lane.close()
    if prime["errors"]:
        raise RuntimeError(f"{stack} {workload} failed priming: {prime['errors']}; {events}")
    after_prime = read_stats(port)
    prime["upstream_calls"] = delta(after_prime, initial)
    check_counts(
        prime["upstream_calls"],
        oauth=1,
        search=math.ceil(ROWS / PAGE) if catalog else 0,
        detail=ROWS if catalog else 1,
    )

    result = {
        "stack": stack,
        "workload": workload,
        "trial": trial,
        "runtime": {k: v for k, v in info.items() if k not in ("port", "pid")},
        "rss_startup_bytes": startup_rss,
        "prime": prime,
        "batches": [],
    }
    concs = CONCURRENCIES if trial % 2 else CONCURRENCIES[::-1]
    for concurrency in concs:
        lanes = [Lane(port, path) for _ in range(concurrency)]
        try:
            with ThreadPoolExecutor(max_workers=concurrency) as pool:
                before = read_stats(port)
                warm_records, _, _ = batch(pool, lanes, cases(64))
                warm, _ = validate(warm_records, workload, docs, "cache")
                if warm["errors"]:
                    raise RuntimeError(
                        f"{stack} {workload} failed warmup: {warm['errors']}; {events}"
                    )
                before_timed = read_stats(port)
                warm["upstream_calls"] = delta(before_timed, before)
                check_counts(warm["upstream_calls"], detail=0 if catalog else 64)
                before_rss = rss.read()
                measured, seconds, samples = batch(pool, lanes, cases(n, offset=64), rss)
                after_rss = rss.read()
                after_timed = read_stats(port)
        finally:
            for lane in lanes:
                lane.close()
        stats, latency = validate(measured, workload, docs, "cache")
        counts = delta(after_timed, before_timed)
        try:
            check_counts(counts, detail=0 if catalog else n)
        except RuntimeError as exc:
            stats["upstream_assertion_error"] = str(exc)
        ordered = sorted(latency)
        stats.update(
            {
                "concurrency": concurrency,
                "warmup": warm,
                "wall_seconds": seconds,
                "successful_requests_per_second": len(latency) / seconds,
                "latency_avg_ms": statistics.mean(latency) if latency else None,
                "latency_p95_ms": ordered[math.ceil(0.95 * len(latency)) - 1] if latency else None,
                "latency_p99_ms": ordered[math.ceil(0.99 * len(latency)) - 1] if latency else None,
                "rss_before_bytes": before_rss,
                "rss_after_bytes": after_rss,
                "rss_peak_sampled_bytes": max(before_rss, after_rss, *samples),
                "rss_samples_during_batch": len(samples),
                "upstream_calls": counts,
            }
        )
        result["batches"].append(stats)
        print(
            f"{stack:6} {workload:17} trial={trial} c={concurrency:<2} "
            f"ok={len(latency)}/{n} rps={stats['successful_requests_per_second']:.1f}",
            flush=True,
        )
    return result


def fingerprints(snapshot=None):
    files = [
        ("python_app", sorted((ROOT / "backend" / "app").rglob("*.py"))),
        ("python_lock", [ROOT / "backend" / "uv.lock"]),
    ]
    digests = {}
    for name, paths in files:
        sha = hashlib.sha256()
        for path in paths:
            relative = path.relative_to(ROOT)
            contents = path.read_bytes()
            sha.update(relative.as_posix().encode() + b"\0")
            sha.update(hashlib.sha256(contents).digest())
            if snapshot is not None:
                target = snapshot / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(contents)
        digests[name] = sha.hexdigest()
    return digests


def summarize(runs):
    result = []
    for stack, workload, concurrency in itertools.product(
        ("python",), WORKLOADS, CONCURRENCIES
    ):
        batches = [
            b
            for run in runs
            if run["stack"] == stack and run["workload"] == workload
            for b in run["batches"]
            if b["concurrency"] == concurrency
        ]
        if not batches:
            continue
        medians = {}
        for metric in (
            "latency_avg_ms",
            "latency_p95_ms",
            "latency_p99_ms",
            "successful_requests_per_second",
            "rss_peak_sampled_bytes",
        ):
            values = [b[metric] for b in batches if b[metric] is not None]
            medians[metric] = statistics.median(values) if values else None
        rates = [b["successful_requests_per_second"] for b in batches]
        upstream = {
            key: sum(b["upstream_calls"][key] for b in batches)
            for key in ("oauth", "search", "detail", "unexpected")
        }
        result.append(
            {
                "stack": stack,
                "workload": workload,
                "concurrency": concurrency,
                "batches": len(batches),
                "medians": medians,
                "rps_range": [min(rates), max(rates)],
                "errors": sum(b["requests"] - b["successes"] for b in batches),
                "requests": sum(b["requests"] for b in batches),
                "timed_upstream_calls": upstream,
            }
        )
    return result


def human(report):
    run = report["parameters"]
    versions = {child["stack"]: child["runtime"]["version"] for child in report["runs"]}

    def fmt(number, precision):
        return f"{number:.{precision}f}" if number is not None else "n/a"

    lines = [
        "# Loopback legacy promotion reads",
        "",
        f"Run: {report['started_utc']} · {report['host']['platform']} · "
        f"{report['host']['logical_cpus']} logical CPUs · "
        f"Python {versions.get('python', 'n/a')}",
        "",
        f"{run['records']} promotions; {run['trials']} paired trials; "
        f"{run['timed_requests_per_batch']} timed requests per batch. "
        "Each metric is the median of batch metrics; RSS is the median of sampled batch peaks. "
        "Upstream counts and errors are summed across batches.",
    ]
    for workload, route in WORKLOADS.items():
        lines += ["", f"## {workload} — `{route}`", ""]
        for entry in report["summary"]:
            if entry["workload"] != workload:
                continue
            m = entry["medians"]
            lo, hi = entry["rps_range"]
            calls = entry["timed_upstream_calls"]
            lines.append(
                f"- {entry['stack'].title()}, c={entry['concurrency']}: "
                f"{fmt(m['successful_requests_per_second'], 0)} req/s (range {lo:.0f}–{hi:.0f}), "
                f"avg {fmt(m['latency_avg_ms'], 2)} ms, p95 {fmt(m['latency_p95_ms'], 2)} ms, "
                f"p99 {fmt(m['latency_p99_ms'], 2)} ms, "
                f"{m['rss_peak_sampled_bytes'] / 2**20:.1f} MiB RSS, "
                f"{entry['errors']}/{entry['requests']} errors; upstream "
                f"OAuth/search/detail/unexpected: "
                f"{calls['oauth']}/{calls['search']}/{calls['detail']}/{calls['unexpected']}."
            )
    lines += [
        "",
        "See `README.md` for methodology and caveats, and the JSON for per-batch evidence.",
    ]
    if report["failure"]:
        lines += ["", f"Run failed: {report['failure']}"]
    return "\n".join(lines) + "\n"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--smoke", action="store_true", help="One short trial with separate evidence."
    )
    opts = parser.parse_args()
    if os.name != "nt":
        parser.error("this runner currently measures Windows RSS via GetProcessMemoryInfo")
    if Path(sys.prefix).resolve() != (ROOT / "backend" / ".venv").resolve():
        parser.error("run with the locked backend .venv interpreter")
    n, trials = (32, 1) if opts.smoke else (480, 3)
    started = datetime.now(UTC)
    fixture = fixture_data()
    fixture_bytes = encoded(fixture)
    report = {
        "schema_version": 1,
        "started_utc": started.isoformat(),
        "host": {
            "platform": platform.platform(),
            "architecture": platform.machine(),
            "logical_cpus": os.cpu_count(),
            "processor": platform.processor(),
        },
        "parameters": {
            "records": ROWS,
            "search_page_size": PAGE,
            "trials": trials,
            "concurrencies": CONCURRENCIES,
            "timed_requests_per_batch": n,
            "warmup_requests_per_batch": 64,
            "socket_timeout_seconds": TIMEOUT,
            "rss_sample_interval_seconds": SAMPLE_INTERVAL,
            "rss_method": "GetProcessMemoryInfo.WorkingSetSize",
            "fixture_sha256": hashlib.sha256(fixture_bytes).hexdigest(),
            "fixture_bytes": len(fixture_bytes),
        },
        "fingerprints": {},
        "runs": [],
        "failure": None,
    }
    try:
        with tempfile.TemporaryDirectory(prefix=".loopback-", dir=HERE) as name:
            temp = Path(name)
            # Keep every child in all three trials on identical app bytes even if
            # the surrounding workspace is being edited during the measurement.
            report["fingerprints"] = fingerprints(temp / "inputs")
            if fingerprints() != report["fingerprints"]:
                raise RuntimeError("application or lock files changed while taking the snapshot")
            fixture_path = temp / "fixture.json"
            fixture_path.write_bytes(fixture_bytes)
            for trial in range(1, trials + 1):
                workloads = tuple(WORKLOADS)
                if trial % 2 == 0:
                    workloads = workloads[::-1]
                for workload in workloads:
                    report["runs"].append(measure(workload, trial, fixture_path, temp, fixture, n))
        if any(
            batch["errors"] or "upstream_assertion_error" in batch
            for child_run in report["runs"]
            for batch in child_run["batches"]
        ):
            raise RuntimeError("one or more measured batches failed; see batch evidence")
    except Exception as exc:
        report["failure"] = str(exc)
        raise
    finally:
        report["elapsed_seconds"] = (datetime.now(UTC) - started).total_seconds()
        report["summary"] = summarize(report["runs"])
        stem = "smoke" if opts.smoke else "results"
        (HERE / f"{stem}.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        (HERE / f"{stem}.md").write_text(human(report), encoding="utf-8")


if __name__ == "__main__":
    main()
