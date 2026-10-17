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

    python3 cluster.py                 # CRAFTSTORM_SHARDS shards (default: cores - 1)
    BRIDGE_PORT=8088 CRAFTSTORM_SHARDS=4 python3 cluster.py

The front only copies bytes, but it is still one Python process; behind a
big public deployment prefer nginx with `hash $cookie_cs_shard` (see
nginx.cluster.conf.sample) and run the shards with BRIDGE_PORT/BRIDGE_HOST.
HTTPS: set BRIDGE_TLS_CERT / BRIDGE_TLS_KEY as for bridge.py; the front
terminates TLS and talks plain HTTP to the shards over loopback.
"""
import asyncio
import os
import signal
import ssl
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
PORT = int(os.environ.get("BRIDGE_PORT", "8088"))
TLS_PORT = int(os.environ.get("BRIDGE_TLS_PORT", "8443"))
SHARDS = int(os.environ.get("CRAFTSTORM_SHARDS", str(max(1, (os.cpu_count() or 2) - 1))))
SHARD_BASE_PORT = int(os.environ.get("CRAFTSTORM_SHARD_BASE_PORT", "18100"))
COOKIE = "cs_shard"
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
            sys.executable, os.path.join(HERE, "bridge.py"), env=env, preexec_fn=_die_with_parent)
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
    await stop.wait()
    log("stopping")
    for s in servers:
        s.close()
    await asyncio.gather(*sup)


if __name__ == "__main__":
    asyncio.run(main())
