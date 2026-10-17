#!/usr/bin/env python3
"""Find the best cluster settings for this machine.

Phase 1: shard count (decode workers fixed). Phase 2: decode workers at the
best shard count. Phase 3: best settings again with a warm cache.
Appends one JSON line per run to --out and prints a table at the end.

    python3 sweep.py --users 200 --out sweep.jsonl
"""
import argparse
import json
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))


def run(label, mode, shards, dw, users, args, cache_dir=""):
    cmd = [sys.executable, os.path.join(HERE, "run.py"), "--mode", mode, "--users", str(users),
           "--duration", str(args.duration), "--ramp", str(args.ramp), "--label", label,
           "--port", str(args.port), "--sim-http", str(args.sim_http)]
    if mode == "cluster":
        cmd += ["--shards", str(shards)]
    if dw is not None:
        cmd += ["--decode-workers", str(dw)]
    if cache_dir:
        cmd += ["--cache-dir", cache_dir]
    out = subprocess.run(cmd, capture_output=True, text=True)
    try:
        res = json.loads(out.stdout)
    except ValueError:
        res = {"label": label, "error": (out.stderr or out.stdout)[-300:]}
    res["errors_total"] = sum(res.get("errors", {}).values()) if isinstance(res.get("errors"), dict) else None
    with open(args.out, "a") as f:
        f.write(json.dumps(res) + "\n")
    print(f"{label}: p50={res.get('rtt_p50_ms')} p95={res.get('rtt_p95_worst_proc_ms')} max={res.get('rtt_max_ms')} "
          f"tex95={res.get('tex_p95_ms')} cores={res.get('bridge_cpu_cores_avg')} "
          f"logged={res.get('counts', {}).get('logged_in')} err={res.get('errors_total')}", flush=True)
    return res


def score(r):
    """Lower is better: tail latency, with failures ruled out."""
    if "error" in r or not r.get("counts") or r["counts"].get("logged_in", 0) < r.get("users", 1) \
            or r["counts"].get("tex_fail", 0) or r["counts"].get("mesh_fail", 0):
        return float("inf")
    return (r["rtt_p95_worst_proc_ms"] or 1e9) + (r["tex_p95_ms"] or 0)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--users", type=int, default=200)
    ap.add_argument("--duration", type=float, default=90)
    ap.add_argument("--ramp", type=float, default=30)
    ap.add_argument("--shard-counts", default="2,4,6,8,12")
    ap.add_argument("--worker-counts", default="0,1,2,4")
    ap.add_argument("--port", type=int, default=18100)
    ap.add_argument("--sim-http", type=int, default=19000)
    ap.add_argument("--out", default="sweep.jsonl")
    args = ap.parse_args()

    results = [run("single(1 bridge, dw=2)", "single", 1, 2, args.users, args)]
    p1 = []
    for n in map(int, args.shard_counts.split(",")):
        p1.append((n, run(f"shards={n} dw=2", "cluster", n, 2, args.users, args)))
    best_n = min(p1, key=lambda x: score(x[1]))[0]
    print(f"== best shard count: {best_n}", flush=True)
    p2 = []
    for dw in map(int, args.worker_counts.split(",")):
        if dw == 2:
            p2.append((dw, dict(p1)[best_n]))        # already measured
        else:
            p2.append((dw, run(f"shards={best_n} dw={dw}", "cluster", best_n, dw, args.users, args)))
    best_dw = min(p2, key=lambda x: score(x[1]))[0]
    print(f"== best decode workers: {best_dw}", flush=True)
    cache = tempfile.mkdtemp(prefix="cs-warm-")
    run(f"shards={best_n} dw={best_dw} COLD (fills cache)", "cluster", best_n, best_dw, args.users, args, cache)
    run(f"shards={best_n} dw={best_dw} WARM cache", "cluster", best_n, best_dw, args.users, args, cache)
    print(f"== recommended: CRAFTSTORM_SHARDS={best_n} CRAFTSTORM_DECODE_WORKERS={best_dw}", flush=True)


if __name__ == "__main__":
    main()
