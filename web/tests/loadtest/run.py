#!/usr/bin/env python3
"""Orchestrate a load run: fake sim + bridge (single or cluster) + N clients.

    python3 run.py --mode single  --users 200
    python3 run.py --mode cluster --users 200 --shards 6

Everything runs on loopback ports (default 18100+) with a throwaway cache
directory; it never touches a real bridge or the default cache. Prints one
JSON summary: merged client-side latency, errors, and the CPU seconds the
bridge process tree burned, so single vs cluster runs are comparable.
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
WEB = os.path.dirname(os.path.dirname(HERE))
PY = sys.executable
CLK = os.sysconf("SC_CLK_TCK")


def tree_cpu(root_pid):
    """(cpu_seconds, process_count) for root_pid and all its descendants."""
    kids, cpu = {}, {}
    for d in os.listdir("/proc"):
        if not d.isdigit():
            continue
        try:
            with open(f"/proc/{d}/stat") as f:
                s = f.read()
            rest = s[s.rindex(")") + 2:].split()
            kids.setdefault(int(rest[1]), []).append(int(d))
            cpu[int(d)] = (int(rest[11]) + int(rest[12]) + int(rest[13]) + int(rest[14])) / CLK
        except (OSError, ValueError):
            continue
    todo, seen = [root_pid], set()
    while todo:
        p = todo.pop()
        if p not in seen:
            seen.add(p)
            todo.extend(kids.get(p, []))
    return sum(cpu.get(p, 0) for p in seen), len(seen)


def merge(results):
    out = dict(counts={}, errors={})
    for r in results:
        for k, v in r["counts"].items():
            out["counts"][k] = out["counts"].get(k, 0) + v
        for k, v in r["errors"].items():
            out["errors"][k] = out["errors"].get(k, 0) + v
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--mode", choices=("single", "cluster"), default="single")
    ap.add_argument("--users", type=int, default=200)
    ap.add_argument("--procs", type=int, default=10, help="client processes")
    ap.add_argument("--shards", type=int, default=6)
    ap.add_argument("--decode-workers", type=int, default=None)
    ap.add_argument("--duration", type=float, default=60)
    ap.add_argument("--ramp", type=float, default=30)
    ap.add_argument("--port", type=int, default=18100)
    ap.add_argument("--sim-http", type=int, default=19000)
    ap.add_argument("--cache-dir", default="", help="reuse this cache dir (warm run)")
    ap.add_argument("--label", default="")
    ap.add_argument("--bridge-dir", default=WEB, help="web/ directory to run bridge.py/cluster.py from (e.g. a git worktree of the old code)")
    args = ap.parse_args()

    tmp = tempfile.mkdtemp(prefix="cs-load-")
    cache = args.cache_dir or os.path.join(tmp, "cache")
    env = dict(os.environ, CRAFTSTORM_CACHE_DIR=cache, BRIDGE_PORT=str(args.port),
               BRIDGE_TLS_CERT="", BRIDGE_TLS_KEY="")
    if args.decode_workers is not None:
        env["CRAFTSTORM_DECODE_WORKERS"] = str(args.decode_workers)
    logs = {n: open(os.path.join(tmp, f"{n}.log"), "w") for n in ("sim", "bridge")}
    procs = []
    try:
        sim = subprocess.Popen([PY, os.path.join(HERE, "fake_sim.py"), "--http-port", str(args.sim_http),
                                "--udp-port", str(args.sim_http + 1)], stdout=logs["sim"], stderr=subprocess.STDOUT)
        procs.append(sim)
        for _ in range(240):
            time.sleep(0.5)
            if "ready" in open(os.path.join(tmp, "sim.log")).read():
                break
        if args.mode == "single":
            cmd = [PY, os.path.join(args.bridge_dir, "bridge.py")]
        else:
            cmd = [PY, os.path.join(args.bridge_dir, "cluster.py")]
            env.update(CRAFTSTORM_SHARDS=str(args.shards), CRAFTSTORM_SHARD_BASE_PORT=str(args.port + 100))
        bridge = subprocess.Popen(cmd, env=env, stdout=logs["bridge"], stderr=subprocess.STDOUT)
        procs.append(bridge)
        time.sleep(8)
        cpu0, _ = tree_cpu(bridge.pid)
        sim0, _ = tree_cpu(sim.pid)
        per = args.users // args.procs
        t0 = time.time()
        cl = []
        for k in range(args.procs):
            out = os.path.join(tmp, f"c{k}.json")
            cl.append((subprocess.Popen(
                [PY, os.path.join(HERE, "clients.py"), "--port", str(args.port), "--sim-http", str(args.sim_http),
                 "--first", str(k * per), "--count", str(per), "--duration", str(args.duration),
                 "--ramp", str(args.ramp), "--out", out],
                stdout=subprocess.DEVNULL, stderr=subprocess.STDOUT), out))
        # Hard stop: a saturated bridge can leave clients waiting on assets long
        # after their scripted end. Whatever they have written by then counts.
        deadline = time.time() + args.ramp + args.duration + 45
        while any(p.poll() is None for p, _ in cl) and time.time() < deadline:
            time.sleep(2)
        stragglers = 0
        for p, _ in cl:
            if p.poll() is None:
                stragglers += 1
                p.terminate()
        time.sleep(1)
        wall = time.time() - t0
        cpu1, nproc = tree_cpu(bridge.pid)
        sim_cpu = tree_cpu(sim.pid)[0] - sim0
        results = [json.load(open(out)) for _, out in cl if os.path.exists(out)]
        rtts = [r["rtt_ms"] for r in results]
        p50s = sorted(r["p50"] for r in rtts if r["p50"] is not None)
        summary = dict(
            label=args.label, mode=args.mode, users=args.users,
            shards=args.shards if args.mode == "cluster" else 1, decode_workers=args.decode_workers,
            wall_s=round(wall), client_procs_reported=len(results), client_stragglers_killed=stragglers, bridge_processes=nproc,
            bridge_cpu_s=round(cpu1 - cpu0), bridge_cpu_cores_avg=round((cpu1 - cpu0) / wall, 2),
            fake_sim_cores_avg=round(sim_cpu / wall, 2),
            rtt_p50_ms=p50s[len(p50s) // 2] if p50s else None,
            rtt_p95_worst_proc_ms=max((r["p95"] or 0) for r in rtts) if rtts else None,
            rtt_max_ms=max((r["max"] or 0) for r in rtts) if rtts else None,
            tex_p95_ms=max((r["tex_ms"]["p95"] or 0) for r in results) if results else None,
            mesh_p95_ms=max((r["mesh_ms"]["p95"] or 0) for r in results) if results else None,
            login_max_s=max((r["login_s"]["max"] or 0) for r in results) if results else None,
            **merge(results))
        print(json.dumps(summary, indent=1))
        shutil.copy(os.path.join(tmp, "bridge.log"), os.path.join(tmp, "..", f"cs-last-{args.mode}.log"))
    finally:
        for p in procs[::-1]:
            p.terminate()
        for p in procs:
            try:
                p.wait(15)
            except subprocess.TimeoutExpired:
                p.kill()
        if not args.cache_dir:
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    main()
