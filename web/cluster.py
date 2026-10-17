#!/usr/bin/env python3
"""Run N bridge.py shards behind one public port.

One bridge.py is one Python process, so every user's UDP circuit, WebSocket
and decode work share one core. This launcher starts N of them on loopback
and puts a small byte-level front on the public port. Users are sticky:

  * The first page load of a browser is redirected once with a `cs_shard`
    cookie naming the least-loaded shard. Every later request of that browser
    -- the WebSocket and the /texture, /mesh, /anim, /sound fetches that need
    the session's caps -- carries the cookie and lands on the same shard.
  * A request without the cookie (curl, MCP clients) goes to the least-loaded
    shard.

The shards share CRAFTSTORM_CACHE_DIR (textures, meshes, anims, objects), so
an asset one shard decoded is a disk hit for the others; bridge.py serialises
concurrent fetches of the same asset across shards with file locks.

    python3 cluster.py                 # CRAFTSTORM_SHARDS shards (default: 8, fewer on small hosts)
    BRIDGE_PORT=8088 CRAFTSTORM_SHARDS=4 python3 cluster.py

Assets (/texture, /mesh, /anim, /sound) are cached in the front itself: they
are addressed by UUID, so one copy serves every user. A request for an asset
nobody has asked for yet goes to one shard; users asking for the same asset
meanwhile wait for that one answer instead of each reaching a shard.
CRAFTSTORM_FRONT_CACHE_MB sizes the cache (default 1024, 0 disables).

The front only copies bytes, but it is still one Python process; behind a
big public deployment prefer nginx with `hash $cookie_cs_shard` (see
nginx.cluster.conf.sample) and run the shards with BRIDGE_PORT/BRIDGE_HOST.
HTTPS: set BRIDGE_TLS_CERT / BRIDGE_TLS_KEY as for bridge.py; the front
terminates TLS and talks plain HTTP to the shards over loopback.
"""
import asyncio
import os
from collections import OrderedDict
import signal
import ssl
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
PORT = int(os.environ.get("BRIDGE_PORT", "8088"))
TLS_PORT = int(os.environ.get("BRIDGE_TLS_PORT", "8443"))
# 8 measured best for 200 users on a 32-core host (tests/loadtest/sweep.py):
# 12 was slower again. Capped by the core count on smaller machines.
SHARDS = int(os.environ.get("CRAFTSTORM_SHARDS", str(max(1, min(8, (os.cpu_count() or 2) - 1)))))
SHARD_BASE_PORT = int(os.environ.get("CRAFTSTORM_SHARD_BASE_PORT", "18100"))
# CRAFTSTORM_COMPILED=1 runs the shards from the Cython build (./build_bridge_c.sh).
BRIDGE_SCRIPT = "bridge_compiled.py" if os.environ.get("CRAFTSTORM_COMPILED") == "1" else "bridge.py"
COOKIE = "cs_shard"
ASSET_PREFIXES = ("/texture/", "/mesh/", "/anim/", "/sound/")
CACHE_BYTES = int(os.environ.get("CRAFTSTORM_FRONT_CACHE_MB", "1024")) * 1048576
MAX_ASSET_RESPONSE = 64 * 1048576
MAX_HEAD = 64 * 1024

ws_load = []            # live WebSocket pipes per shard
shard_up = []           # False while a shard is down / restarting
rr = [0]


def log(msg):
    print(f"[cluster {time.strftime('%Y-%m-%d %H:%M:%S')}] {msg}", flush=True)


def _die_with_parent():
    """Linux: SIGTERM this shard if the front dies (even by SIGKILL), so a
    crashed front never leaves orphan shards holding the ports."""
    try:
        import ctypes
        ctypes.CDLL("libc.so.6", use_errno=True).prctl(1, signal.SIGTERM)   # PR_SET_PDEATHSIG
    except Exception:
        pass


def pick_shard():
    live = [i for i in range(SHARDS) if shard_up[i]] or list(range(SHARDS))
    best = min(ws_load[i] for i in live)
    ties = [i for i in live if ws_load[i] == best]
    rr[0] += 1
    return ties[rr[0] % len(ties)]


def parse_head(head):
    lines = head.decode("latin-1").split("\r\n")
    parts = lines[0].split(" ")
    headers = {}
    for ln in lines[1:]:
        k, sep, v = ln.partition(":")
        if sep:
            headers[k.strip().lower()] = v.strip()
    return (parts[0], parts[1] if len(parts) > 1 else "/"), headers


def cookie_shard(headers):
    for item in headers.get("cookie", "").split(";"):
        k, _, v = item.strip().partition("=")
        if k == COOKIE and v.isdigit():
            return int(v) % SHARDS
    return None


class ResponseCache:
    """Byte-bounded LRU of complete HTTP responses."""

    def __init__(self, limit):
        self.limit, self.size, self.d = limit, 0, OrderedDict()
        self.hits = self.misses = self.coalesced = 0

    def get(self, key):
        v = self.d.get(key)
        if v is not None:
            self.d.move_to_end(key)
        return v

    def put(self, key, data):
        if self.limit <= 0 or len(data) > self.limit // 4:
            return
        old = self.d.pop(key, None)
        if old is not None:
            self.size -= len(old)
        self.d[key] = data
        self.size += len(data)
        while self.size > self.limit and self.d:
            _, ev = self.d.popitem(last=False)
            self.size -= len(ev)


cache = ResponseCache(CACHE_BYTES)
inflight = {}           # cache key -> Future[bytes | None]


def asset_key(path, headers):
    """Cache key: the URL without ?agent_id= (bytes do not depend on who asks),
    split by gzip for meshes, the one route whose body varies by encoding."""
    base, _, query = path.partition("?")
    params = sorted(p for p in query.split("&") if p and not p.startswith("agent_id="))
    gz = base.startswith("/mesh/") and "gzip" in headers.get("accept-encoding", "").lower()
    return f"{base}?{'&'.join(params)}{'|gz' if gz else ''}"


def cacheable(resp):
    return resp.startswith(b"HTTP/1.1 200") and b"immutable" in resp[:600]


async def fetch_from_shard(idx, head):
    """One request/response against a shard (they answer Connection: close)."""
    r, w = await asyncio.open_connection("127.0.0.1", SHARD_BASE_PORT + idx)
    try:
        w.write(head)
        await w.drain()
        buf = bytearray()
        while len(buf) <= MAX_ASSET_RESPONSE:
            chunk = await r.read(262144)
            if not chunk:
                break
            buf += chunk
        return bytes(buf)
    finally:
        w.close()


async def serve_asset(writer, head, path, headers, idx):
    key = asset_key(path, headers)
    resp = cache.get(key)
    if resp is not None:
        cache.hits += 1
    else:
        fut = inflight.get(key)
        if fut is not None:
            cache.coalesced += 1
            try:
                resp = await asyncio.wait_for(asyncio.shield(fut), 90)
            except (asyncio.TimeoutError, Exception):
                resp = None
        if resp is None:
            owner = fut is None
            if owner:
                fut = asyncio.get_running_loop().create_future()
                inflight[key] = fut
                cache.misses += 1
            try:
                resp = await asyncio.wait_for(fetch_from_shard(idx, head), 90)
            except (OSError, asyncio.TimeoutError):
                resp = b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            finally:
                if not resp:
                    resp = b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                if owner:
                    inflight.pop(key, None)
                    ok = cacheable(resp) if resp else False
                    if ok:
                        cache.put(key, resp)
                    if not fut.done():
                        fut.set_result(resp if ok else None)      # waiters retry on their own if not
    writer.write(resp)
    await writer.drain()


async def pipe(src, dst):
    try:
        while True:
            data = await src.read(65536)
            if not data:
                break
            dst.write(data)
            await dst.drain()
    except (ConnectionError, asyncio.IncompleteReadError, OSError):
        pass
    finally:
        try:
            dst.close()
        except Exception:
            pass


async def handle(reader, writer):
    back_w = None
    idx = None
    is_ws = False
    try:
        try:
            head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 30)
        except (asyncio.IncompleteReadError, asyncio.LimitOverrunError, asyncio.TimeoutError):
            return
        if len(head) > MAX_HEAD:
            return
        (method, path), headers = parse_head(head[:-4])
        is_ws = headers.get("upgrade", "").lower() == "websocket"
        idx = cookie_shard(headers)
        if idx is None and not is_ws and method == "GET" and path.split("?", 1)[0] in ("/", "/index.html"):
            # Hand this browser a shard once; the cookie keeps it there.
            chosen = pick_shard()
            writer.write((
                "HTTP/1.1 302 Found\r\n"
                f"Location: {path}\r\n"
                f"Set-Cookie: {COOKIE}={chosen}; Path=/; Max-Age=86400; SameSite=Lax\r\n"
                "Cache-Control: no-store\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").encode())
            await writer.drain()
            return
        if idx is None or not shard_up[idx]:
            idx = pick_shard()
        if not is_ws and method == "GET" and path.startswith(ASSET_PREFIXES):
            await serve_asset(writer, head, path, headers, idx)
            return
        try:
            back_r, back_w = await asyncio.open_connection("127.0.0.1", SHARD_BASE_PORT + idx)
        except OSError:
            writer.write(b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            await writer.drain()
            return
        if is_ws:
            ws_load[idx] += 1
        back_w.write(head)
        await back_w.drain()
        await asyncio.gather(pipe(reader, back_w), pipe(back_r, writer))
    except (ConnectionError, OSError):
        pass
    finally:
        if is_ws and idx is not None:
            ws_load[idx] -= 1
        for w in (writer, back_w):
            if w is not None:
                try:
                    w.close()
                except Exception:
                    pass


async def supervise(i, stop):
    """Keep shard i running; restart with backoff if it dies."""
    env = dict(os.environ, BRIDGE_PORT=str(SHARD_BASE_PORT + i), BRIDGE_HOST="127.0.0.1",
               BRIDGE_TLS_CERT="", BRIDGE_TLS_KEY="", CRAFTSTORM_SHARD=str(i))
    delay = 1.0
    while not stop.is_set():
        started = time.monotonic()
        proc = await asyncio.create_subprocess_exec(
            sys.executable, os.path.join(HERE, BRIDGE_SCRIPT), env=env, preexec_fn=_die_with_parent)
        # Up once its port accepts connections.
        for _ in range(100):
            try:
                _, w = await asyncio.open_connection("127.0.0.1", SHARD_BASE_PORT + i)
                w.close()
                shard_up[i] = True
                break
            except OSError:
                if proc.returncode is not None:
                    break
                await asyncio.sleep(0.2)
        log(f"shard {i} up on 127.0.0.1:{SHARD_BASE_PORT + i} (pid {proc.pid})")
        waiter = asyncio.ensure_future(proc.wait())
        stopper = asyncio.ensure_future(stop.wait())
        await asyncio.wait({waiter, stopper}, return_when=asyncio.FIRST_COMPLETED)
        shard_up[i] = False
        if stop.is_set():
            if proc.returncode is None:
                proc.terminate()
                try:
                    await asyncio.wait_for(proc.wait(), 10)
                except asyncio.TimeoutError:
                    proc.kill()
            return
        stopper.cancel()
        # Its browsers are gone with it; they reconnect through the front.
        delay = 1.0 if time.monotonic() - started > 60 else min(delay * 2, 30)
        log(f"shard {i} exited ({proc.returncode}); restarting in {delay:.0f}s")
        await asyncio.sleep(delay)


async def main():
    global ws_load, shard_up
    ws_load = [0] * SHARDS
    shard_up = [False] * SHARDS
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, stop.set)
        except NotImplementedError:
            pass
    sup = [asyncio.ensure_future(supervise(i, stop)) for i in range(SHARDS)]
    servers = [await asyncio.start_server(handle, "0.0.0.0", PORT)]
    log(f"front on http://0.0.0.0:{PORT}/ -> {SHARDS} shards")
    cert, key = os.environ.get("BRIDGE_TLS_CERT", ""), os.environ.get("BRIDGE_TLS_KEY", "")
    if cert and key:
        ctx = ssl.create_default_context(ssl.Purpose.CLIENT_AUTH)
        ctx.load_cert_chain(cert.split(",")[0].strip(), key.split(",")[0].strip())
        servers.append(await asyncio.start_server(handle, "0.0.0.0", TLS_PORT, ssl=ctx))
        log(f"front on https://0.0.0.0:{TLS_PORT}/")
    async def stats():
        while True:
            await asyncio.sleep(30)
            log(f"asset cache: {cache.hits} hits, {cache.misses} misses, {cache.coalesced} coalesced, "
                f"{cache.size // 1048576} MB in {len(cache.d)} entries; ws per shard {ws_load}")
    stats_task = asyncio.ensure_future(stats())
    await stop.wait()
    stats_task.cancel()
    log("stopping")
    for s in servers:
        s.close()
    await asyncio.gather(*sup)


if __name__ == "__main__":
    asyncio.run(main())
