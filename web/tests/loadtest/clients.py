#!/usr/bin/env python3
"""Simulated browsers for the load test (talks to the bridge/cluster front).

Each client behaves like the web UI: loads the page (picking up the shard
cookie), opens the WebSocket, logs in, then fetches the textures and meshes it
is told about through /texture and /mesh exactly as the page does, while it
walks, stops, sits, stands and clicks (touch) at random. Every few seconds it
sends a chat "ping" that the fake sim echoes back; the round trip through the
bridge's event loop is the latency we report.

    python3 clients.py --host 127.0.0.1 --port 8088 --first 0 --count 50 \
        --duration 60 --sim-http 19000 --out result.json
"""
import argparse
import asyncio
import base64
import json
import os
import random
import re
import struct
import time

CTRL_AT_POS = 1


def ws_encode(text):
    payload = text.encode()
    mask = os.urandom(4)
    n = len(payload)
    head = bytes([0x81])
    if n < 126:
        head += bytes([0x80 | n])
    elif n < 65536:
        head += bytes([0x80 | 126]) + struct.pack(">H", n)
    else:
        head += bytes([0x80 | 127]) + struct.pack(">Q", n)
    return head + mask + bytes(b ^ mask[i & 3] for i, b in enumerate(payload))


async def ws_read(reader):
    b0, b1 = await reader.readexactly(2)
    n = b1 & 0x7F
    if n == 126:
        n = struct.unpack(">H", await reader.readexactly(2))[0]
    elif n == 127:
        n = struct.unpack(">Q", await reader.readexactly(8))[0]
    data = await reader.readexactly(n)
    return b0 & 0x0F, data


async def http_get(host, port, path, cookie=None, read_body=True):
    r, w = await asyncio.open_connection(host, port)
    w.write((f"GET {path} HTTP/1.1\r\nHost: {host}\r\nAccept-Encoding: gzip\r\n" + (f"Cookie: {cookie}\r\n" if cookie else "")
             + "Connection: close\r\n\r\n").encode())
    await w.drain()
    head = await r.readuntil(b"\r\n\r\n")
    status = int(head.split(b" ", 2)[1])
    body = await r.read() if read_body else b""
    w.close()
    return status, head.decode("latin-1"), body


class Stats:
    def __init__(self):
        self.rtt = []
        self.login_s = []
        self.errors = {}
        self.counts = dict(ws_msgs=0, ws_bytes=0, tex_ok=0, tex_fail=0, mesh_ok=0, mesh_fail=0,
                           logged_in=0, pings=0, touches=0, sits=0, moves=0, tex_bytes=0)
        self.tex_ms = []
        self.mesh_ms = []

    def err(self, what):
        self.errors[what] = self.errors.get(what, 0) + 1


class Client:
    def __init__(self, i, args, stats, assets_sem):
        self.i, self.args, self.s = i, args, stats
        self.sem = assets_sem
        self.agent = None
        self.seen_tex, self.seen_mesh = set(), set()
        self.held = set()          # assets this browser keeps across page loads (IndexedDB)
        self.local_ids = []
        self.cookie = None
        self.writer = None
        self.t_ping = {}

    async def send(self, obj):
        self.writer.write(ws_encode(json.dumps(obj)))
        await self.writer.drain()

    async def fetch_asset(self, kind, aid, edge=None, fmt=None):
        edge = edge or random.choice([128, 256, 256, 512])
        fmt = fmt if fmt is not None else random.choice(["", "", "&format=webp"])
        path = (f"/texture/{aid}?agent_id={self.agent}&edge={edge}{fmt}" if kind == "tex"
                else f"/mesh/{aid}?agent_id={self.agent}")
        async with self.sem:
            t0 = time.monotonic()
            for attempt in range(40):               # 503 = caps not negotiated yet
                try:
                    status, _, body = await asyncio.wait_for(
                        http_get(self.args.host, self.args.port, path, self.cookie), 30)
                except Exception as e:
                    self.s.err(f"{kind} {type(e).__name__}")
                    return
                if status != 503:
                    break
                await asyncio.sleep(0.5)
        ms = (time.monotonic() - t0) * 1000
        if status == 200:
            self.s.counts[f"{kind}_ok"] += 1
            if kind == "tex":
                self.s.counts["tex_bytes"] += len(body)
                self.s.tex_ms.append(ms)
                if edge < 512 and random.random() < 0.3:
                    # Camera moved closer: the page asks for the sharper version later.
                    asyncio.get_event_loop().call_later(
                        random.uniform(3, 20), lambda: asyncio.ensure_future(self.fetch_asset("tex", aid, 512, "")))
            else:
                self.s.mesh_ms.append(ms)
        else:
            self.s.counts[f"{kind}_fail"] += 1
            self.s.err(f"{kind} http {status}")

    def scan(self, obj):
        for o in obj.get("objects", []):
            if isinstance(o, dict):
                lid = o.get("localId")
                if lid is not None and 1000 <= lid < 5000 and lid not in self.local_ids:
                    self.local_ids.append(lid)
                for t in o.get("textureIds") or ([o["textureId"]] if o.get("textureId") else []):
                    if t and t not in self.seen_tex:
                        self.seen_tex.add(t)
                        if t not in self.held or random.random() < 0.2:      # browser cache, mostly
                            self.held.add(t)
                            asyncio.ensure_future(self.fetch_asset("tex", t))
                sid = o.get("sculptId")
                if sid and o.get("isMesh") and sid not in self.seen_mesh:
                    self.seen_mesh.add(sid)
                    if sid not in self.held or random.random() < 0.2:
                        self.held.add(sid)
                        asyncio.ensure_future(self.fetch_asset("mesh", sid))

    async def reader_loop(self, reader):
        while True:
            op, data = await ws_read(reader)
            if op == 8:
                return
            if op != 1:
                continue
            self.s.counts["ws_msgs"] += 1
            self.s.counts["ws_bytes"] += len(data)
            if b'"objects"' in data[:40] and b'"type":"objects"' in data[:40]:
                try:
                    self.scan(json.loads(data))
                except ValueError:
                    pass
            elif b'"type":"chat"' in data[:20]:
                m = re.search(rb'ping-(\d+)-(\d+)', data)
                if m and int(m.group(1)) == self.i:
                    t0 = self.t_ping.pop(int(m.group(2)), None)
                    if t0 is not None:
                        self.s.rtt.append((time.monotonic() - t0) * 1000)
            elif b'"type":"error"' in data[:20]:
                self.s.err("bridge error " + data[:120].decode("utf-8", "replace"))
            elif b'"type":"login_ok"' in data[:30]:
                self.s.counts["logged_in"] += 1
                self.logged_in.set()

    async def behave(self, until):
        rng = random.Random(self.i * 7919 + int(time.time()) % 97)
        n = 0
        sitting = False
        while time.monotonic() < until:
            await asyncio.sleep(rng.uniform(0.15, 1.2))
            roll = rng.random()
            if sitting and roll < 0.5:
                await self.send({"type": "stand"}); sitting = False
            elif roll < 0.35:
                await self.send({"type": "move", "keys": CTRL_AT_POS, "yaw": rng.uniform(0, 6.28),
                                 "cameraPos": [rng.uniform(60, 200), rng.uniform(60, 200), 30]})
                self.s.counts["moves"] += 1
            elif roll < 0.45:
                await self.send({"type": "move", "keys": 0, "yaw": 0.0, "cameraPos": [128, 128, 30]})
            elif roll < 0.65 and self.local_ids:
                await self.send({"type": "touch", "localId": rng.choice(self.local_ids)})
                self.s.counts["touches"] += 1
            elif roll < 0.73 and not sitting:
                await self.send({"type": "sit", "fullId": self.agent})
                sitting = True
                self.s.counts["sits"] += 1
            elif roll < 0.80:
                await self.send({"type": "set_draw_distance", "meters": rng.choice([64, 96, 128, 192, 256])})
            elif roll < 0.88 and self.local_ids:
                await self.send({"type": "request_object_properties", "fullId": self.agent})
            if rng.random() < 0.35:
                n += 1
                self.t_ping[n] = time.monotonic()
                self.s.counts["pings"] += 1
                await self.send({"type": "chat", "message": f"ping-{self.i}-{n}", "channel": 0})

    async def run(self, start_at, until):
        await asyncio.sleep(start_at)
        while time.monotonic() < until - 5:
            life = min(until, time.monotonic() + random.uniform(45, 90))
            await self.session(life)
            self.s.counts["sessions"] = self.s.counts.get("sessions", 0) + 1

    async def session(self, until):
        a = self.args
        self.seen_tex, self.seen_mesh, self.local_ids = set(), set(), []
        try:
            status, head, _ = await http_get(a.host, a.port, "/", self.cookie, read_body=False)
            m = re.search(r"Set-Cookie: (cs_shard=\d+)", head)
            if m:
                self.cookie = m.group(1)
            reader, self.writer = await asyncio.open_connection(a.host, a.port)
            key = base64.b64encode(os.urandom(16)).decode()
            self.writer.write((f"GET / HTTP/1.1\r\nHost: {a.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                               f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n"
                               + (f"Cookie: {self.cookie}\r\n" if self.cookie else "") + "\r\n").encode())
            await self.writer.drain()
            await reader.readuntil(b"\r\n\r\n")
            self.logged_in = asyncio.Event()
            rl = asyncio.ensure_future(self.reader_loop(reader))
            t0 = time.monotonic()
            import uuid
            self.agent = str(uuid.uuid5(uuid.UUID("12345678-1234-5678-1234-567812345678"), f"Load{self.i} Test"))
            await self.send({"type": "login", "first": f"Load{self.i}", "last": "Test", "passwd": "x",
                             "loginUri": f"http://127.0.0.1:{a.sim_http}/", "startType": "last"})
            await asyncio.wait_for(self.logged_in.wait(), 60)
            self.s.login_s.append(time.monotonic() - t0)
            await self.send({"type": "set_draw_distance", "meters": 128})
            await self.behave(until)
            rl.cancel()
            self.writer.close()
        except Exception as e:
            self.s.err(f"client {type(e).__name__}: {str(e)[:60]}")
            await asyncio.sleep(2)


def pct(v, p):
    if not v:
        return None
    v = sorted(v)
    return round(v[min(len(v) - 1, int(len(v) * p / 100))], 1)


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8088)
    ap.add_argument("--sim-http", type=int, default=19000)
    ap.add_argument("--first", type=int, default=0)
    ap.add_argument("--count", type=int, default=50)
    ap.add_argument("--duration", type=float, default=60)
    ap.add_argument("--ramp", type=float, default=20, help="seconds over which logins are spread")
    ap.add_argument("--out", default="")
    args = ap.parse_args()
    stats = Stats()
    sem = asyncio.Semaphore(6 * max(1, args.count))        # ~6 parallel asset fetches per browser
    t_end = time.monotonic() + args.ramp + args.duration
    clients = [Client(args.first + k, args, stats, asyncio.Semaphore(6)) for k in range(args.count)]
    main_task = asyncio.ensure_future(asyncio.gather(
        *(c.run(args.ramp * k / max(1, args.count), t_end) for k, c in enumerate(clients)), return_exceptions=True))
    import signal
    def cut_off():
        # Say what was still pending, so a slow wind-down is diagnosable from the result file.
        where = {}
        for t in asyncio.all_tasks():
            if t is main_task or t.done():
                continue
            coro, chain = t.get_coro(), []
            while coro is not None:                      # whole await chain, outermost first
                fr = getattr(coro, "cr_frame", None)
                if fr is not None:
                    chain.append(f"{fr.f_code.co_name}:{fr.f_lineno}")
                coro = getattr(coro, "cr_await", None)
            key = " > ".join(chain[:7]) or "?"
            where[key] = where.get(key, 0) + 1
        for k, v in sorted(where.items(), key=lambda kv: -kv[1])[:6]:
            stats.err(f"pending at cutoff: {k} x{v}")
        main_task.cancel()
    asyncio.get_running_loop().add_signal_handler(signal.SIGTERM, cut_off)   # runner's hard stop: still report
    try:
        await main_task
    except asyncio.CancelledError:
        stats.err("cut off by runner deadline")
    res = dict(counts=stats.counts, errors=stats.errors,
               rtt_ms=dict(n=len(stats.rtt), p50=pct(stats.rtt, 50), p95=pct(stats.rtt, 95), p99=pct(stats.rtt, 99),
                           max=round(max(stats.rtt), 1) if stats.rtt else None),
               login_s=dict(p50=pct(stats.login_s, 50), max=round(max(stats.login_s), 2) if stats.login_s else None),
               tex_ms=dict(n=len(stats.tex_ms), p50=pct(stats.tex_ms, 50), p95=pct(stats.tex_ms, 95)),
               mesh_ms=dict(n=len(stats.mesh_ms), p50=pct(stats.mesh_ms, 50), p95=pct(stats.mesh_ms, 95)))
    print(json.dumps(res))
    if args.out:
        with open(args.out, "w") as f:
            json.dump(res, f)


if __name__ == "__main__":
    asyncio.run(main())
