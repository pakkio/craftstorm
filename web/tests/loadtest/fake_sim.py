#!/usr/bin/env python3
"""Stub OpenSim for load-testing bridge.py without a real grid.

One process speaks everything a bridge session needs from a sim:
  * HTTP: XML-RPC login, the seed capability, GetTexture (JPEG2000) and
    GetMesh2 (LLSD mesh) caps, served from a small pre-built asset pool.
  * UDP (LLUDP): UseCircuitCode / CompleteAgentMovement -> AgentMovementComplete
    + RegionHandshake + the scene (prims as ObjectUpdateCompressed, one avatar
    per login), then scripted avatar movement as ImprovedTerseObjectUpdate.
    ChatFromViewer is echoed as ChatFromSimulator (the load clients use it as
    an end-to-end latency probe).

Not modelled: terrain LayerData, animations, EventQueue, inventory, voice.
Avatar names are Load<i> Test; client i is avatar i (uuid5 of the name).

    python3 fake_sim.py [--http-port 19000] [--udp-port 19001] [--prims 300]
"""
import argparse
import asyncio
import os
import random
import struct
import sys
import time
import uuid
from xml.sax.saxutils import escape

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(os.path.dirname(HERE)))
import bridge  # noqa: E402  (message table + packet helpers)
import llsd  # noqa: E402

NS = uuid.UUID("12345678-1234-5678-1234-567812345678")
REGION_HANDLE = (256000 << 32) | 256000
AVATAR_LOCAL_BASE = 100
PRIM_LOCAL_BASE = 1000
TERSE_PER_PACKET = 18
TICK = 0.1


def agent_uuid(i):
    return str(uuid.uuid5(NS, f"Load{i} Test"))


def avatar_index(first, last):
    return int(first[4:]) if first.startswith("Load") and first[4:].isdigit() else abs(hash(first)) % 1000


class Pools:
    """Assets generated once at start-up."""

    def __init__(self, n_tex, n_mesh, rng):
        import numpy as np
        import imagecodecs
        t0 = time.time()
        self.tex_ids = [str(uuid.uuid5(NS, f"tex{i}")) for i in range(n_tex)]
        self.tex = {}
        for i, tid in enumerate(self.tex_ids):
            size = 1024 if i % 2 == 0 else 512
            y, x = np.mgrid[0:size, 0:size].astype(np.float32) / size
            ph = rng.random() * 6
            img = np.stack([
                (np.sin(x * (3 + i) + ph) * 0.5 + 0.5),
                (np.cos(y * (4 + i % 5) + ph) * 0.5 + 0.5),
                ((x * y + i / n_tex) % 1.0)], axis=2)
            img += np.random.default_rng(i).normal(0, 0.03, img.shape)    # a little grain
            arr = (np.clip(img, 0, 1) * 255).astype(np.uint8)
            self.tex[tid] = imagecodecs.jpeg2k_encode(arr, level=40, codecformat="j2k")
        self.mesh_ids = [str(uuid.uuid5(NS, f"mesh{i}")) for i in range(n_mesh)]
        self.mesh = {mid: self._mesh_asset(random.Random(i)) for i, mid in enumerate(self.mesh_ids)}
        print(f"[fake_sim] asset pool: {n_tex} textures "
              f"({sum(map(len, self.tex.values())) // 1024} KiB), {n_mesh} meshes, {time.time() - t0:.1f}s", flush=True)

    @staticmethod
    def _mesh_asset(rng, faces=3, verts=2500):
        out = []
        for _ in range(faces):
            pos = struct.pack(f"<{verts * 3}H", *(rng.randrange(65536) for _ in range(verts * 3)))
            norm = struct.pack(f"<{verts * 3}H", *(rng.randrange(65536) for _ in range(verts * 3)))
            tc = struct.pack(f"<{verts * 2}H", *(rng.randrange(65536) for _ in range(verts * 2)))
            idx = struct.pack(f"<{verts * 3}H", *(rng.randrange(verts) for _ in range(verts * 3)))
            out.append({"Position": pos, "Normal": norm, "TexCoord0": tc, "TriangleList": idx,
                        "PositionDomain": {"Min": [-1, -1, -1], "Max": [1, 1, 1]},
                        "TexCoord0Domain": {"Min": [0, 0], "Max": [1, 1]}})
        return llsd.format_binary({"high_lod": out})


# ---------------------------------------------------------------- packets
def pkt(name, body, seq=1, reliable=False):
    return bridge.build_packet(name, seq, body, reliable)


def vfield(data, n=1):
    return struct.pack("<B" if n == 1 else "<H", len(data)) + data


def prim_blob(full_id, local_id, pos, scale, tex_id, mesh_id=None):
    u = bridge.uuid_to_bytes
    b = u(full_id) + struct.pack("<I", local_id) + bytes([9, 0])
    b += struct.pack("<I", 1000 + local_id) + bytes([0, 0])         # CRC, Material, ClickAction
    b += struct.pack("<fff", *scale) + struct.pack("<fff", *pos) + struct.pack("<fff", 0, 0, 0)
    b += struct.pack("<I", 0) + bytes(16)                          # flags, owner
    if mesh_id:
        params = u(mesh_id) + bytes([5])                           # PARAMS_SCULPT, type 5 = mesh
        b += bytes([1]) + struct.pack("<HI", 0x30, len(params)) + params
    else:
        b += bytes([0])
    vol = bytearray(23)
    vol[0], vol[16] = 16, 1                                        # path line, profile square
    vol[3:5] = struct.pack("<H", 50000)                            # path end counts down
    vol[5], vol[6] = 200, 200                                      # path scale counts down
    vol[19:21] = struct.pack("<H", 0)
    b += bytes(vol)
    te = u(tex_id)
    return b + struct.pack("<I", len(te)) + te


def avatar_blob(full_id, local_id, pos, first, last):
    u = bridge.uuid_to_bytes
    b = u(full_id) + struct.pack("<I", local_id) + bytes([bridge.PCODE_AVATAR, 0])
    b += struct.pack("<I", 7) + bytes([0, 0])
    b += struct.pack("<fff", 0.45, 0.6, 1.9) + struct.pack("<fff", *pos) + struct.pack("<fff", 0, 0, 0)
    b += struct.pack("<I", 0x100) + bytes(16)                      # flags: has NameValue
    nv = (f"FirstName STRING RW SV {first}\nLastName STRING RW SV {last}").encode() + b"\x00"
    b += bytes([0]) + nv
    b += bytes(23)
    te = bytes(16)
    return b + struct.pack("<I", len(te)) + te


def compressed_packet(blobs):
    body = struct.pack("<QH", REGION_HANDLE, 0) + bytes([len(blobs)])
    for flags, blob in blobs:
        body += struct.pack("<I", flags) + vfield(blob, 2)
    return pkt("ObjectUpdateCompressed", body)


def terse_blob(local_id, pos, rot_z):
    c, s = 0.0, 0.0
    qz = int(max(0, min(65535, (rot_z * 0.5 + 0.5) * 65535)))
    b = struct.pack("<IBB", local_id, 0, 1) + bytes(16)             # state, agent flag, collision plane
    b += struct.pack("<fff", *pos) + bytes(12)                      # position, vel+acc (u16 x3 each)
    b += struct.pack("<HHHH", 32768, 32768, qz, 65535)
    b += bytes(6)                                                   # angular velocity
    return b


def terse_packet(entries):
    body = struct.pack("<QH", REGION_HANDLE, 0) + bytes([len(entries)])
    for local_id, pos, rz in entries:
        body += vfield(terse_blob(local_id, pos, rz), 1) + vfield(b"", 2)
    return pkt("ImprovedTerseObjectUpdate", body)


def chat_from_sim(text):
    body = vfield(b"Probe\x00") + bytes(16) + bytes(16) + bytes([0, 1, 1]) + struct.pack("<fff", 128, 128, 25)
    return pkt("ChatFromSimulator", body + vfield(text.encode() + b"\x00", 2))


def region_handshake():
    body = struct.pack("<IB", 0, 13) + vfield(b"LoadRegion\x00") + bytes(16) + bytes([0]) + struct.pack("<f", 20.0)
    body += struct.pack("<f", 1.0) + bytes(16) + bytes(64) + struct.pack("<ffff", 0, 0, 0, 0) + struct.pack("<ffff", 20, 20, 20, 20)
    return pkt("RegionHandshake", body, reliable=True)


def movement_complete(agent_id, session_id, pos):
    u = bridge.uuid_to_bytes
    body = u(agent_id) + u(session_id) + struct.pack("<fff", *pos) + struct.pack("<fff", 1, 0, 0)
    body += struct.pack("<QI", REGION_HANDLE, int(time.time())) + vfield(b"LoadSim 1.0\x00", 2)
    return pkt("AgentMovementComplete", body, reliable=True)


# ------------------------------------------------------------------- sim
class Sim(asyncio.DatagramProtocol):
    def __init__(self, args, pools):
        self.args = args
        self.pools = pools
        rng = random.Random(7)
        self.prims = []
        for i in range(args.prims):
            lid = PRIM_LOCAL_BASE + i
            pos = (128 + rng.uniform(-60, 60), 128 + rng.uniform(-60, 60), 22 + rng.uniform(0, 8))
            mesh = pools.mesh_ids[i % len(pools.mesh_ids)] if i % 5 == 0 else None
            blob = prim_blob(str(uuid.uuid5(NS, f"prim{i}")), lid, pos,
                             (rng.uniform(.5, 4), rng.uniform(.5, 4), rng.uniform(.5, 4)),
                             pools.tex_ids[i % len(pools.tex_ids)], mesh)
            self.prims.append((0, blob))
        self.circuits = {}          # addr -> dict(agent, session, idx)
        self.by_code = {}
        self.avatars = {}           # idx -> [x, y, heading, moving]
        self.transport = None
        self.stats = dict(udp_in=0, udp_out=0, logins=0, tex=0, mesh=0)

    def connection_made(self, transport):
        self.transport = transport

    def send(self, addr, data):
        self.transport.sendto(data, addr)
        self.stats["udp_out"] += 1

    def broadcast(self, data):
        for addr in self.circuits:
            self.transport.sendto(data, addr)
        self.stats["udp_out"] += len(self.circuits)

    def datagram_received(self, data, addr):
        self.stats["udp_in"] += 1
        if len(data) < 8:
            return
        mn = data[6 + data[5]]
        if mn == 4:                                   # AgentUpdate: the 10 Hz firehose
            return
        if mn != 0xFF:
            return
        freq_b = data[6 + data[5] + 1]
        if freq_b == 0xFF:
            num = struct.unpack(">H", data[6 + data[5] + 2:6 + data[5] + 4])[0]
            name = bridge.NUM_TO_NAME.get((bridge.FREQ_LOW, num))
            body = data[6 + data[5] + 4:]
        else:
            name = bridge.NUM_TO_NAME.get((bridge.FREQ_MEDIUM, freq_b))
            body = data[6 + data[5] + 2:]
        if name == "UseCircuitCode":
            code = struct.unpack_from("<I", body)[0]
            info = self.by_code.get(code)
            if info:
                self.circuits[addr] = info
        elif name == "CompleteAgentMovement":
            info = self.circuits.get(addr)
            if info:
                asyncio.get_running_loop().create_task(self.enter(addr, info))
        elif name == "ChatFromViewer":
            info = self.circuits.get(addr)
            if info:
                n = struct.unpack_from("<H", body, 32)[0]
                self.send(addr, chat_from_sim(body[34:34 + n].rstrip(b"\x00").decode("utf-8", "replace")))

    async def enter(self, addr, info):
        idx = info["idx"]
        av = self.avatars.setdefault(idx, [128 + random.uniform(-8, 8), 128 + random.uniform(-8, 8), random.uniform(0, 6.28), False])
        pos = (av[0], av[1], 25.0)
        self.send(addr, movement_complete(info["agent"], info["session"], pos))
        self.send(addr, region_handshake())
        await asyncio.sleep(0.05)
        # Whole scene: prims (the sim would normally cache-announce these).
        for i in range(0, len(self.prims), 6):
            self.send(addr, compressed_packet(self.prims[i:i + 6]))
            await asyncio.sleep(0)
        # Everyone already here, then this newcomer to everyone.
        blobs = [(0, self.avatar_blob(i)) for i in self.avatars]
        for i in range(0, len(blobs), 6):
            self.send(addr, compressed_packet(blobs[i:i + 6]))
        newcomer = compressed_packet([(0, self.avatar_blob(idx))])
        for a in list(self.circuits):
            if a != addr:
                self.send(a, newcomer)

    def avatar_blob(self, idx):
        av = self.avatars[idx]
        return avatar_blob(agent_uuid(idx), AVATAR_LOCAL_BASE + idx, (av[0], av[1], 25.0), f"Load{idx}", "Test")

    async def move_loop(self):
        rng = random.Random(3)
        while True:
            t0 = time.monotonic()
            entries = []
            for idx, av in self.avatars.items():
                if rng.random() < 0.01:
                    av[3] = not av[3]                      # start/stop walking
                if rng.random() < 0.05:
                    av[2] += rng.uniform(-1.0, 1.0)
                if av[3]:
                    import math
                    av[0] = min(250, max(5, av[0] + math.cos(av[2]) * 0.35))
                    av[1] = min(250, max(5, av[1] + math.sin(av[2]) * 0.35))
                    entries.append((AVATAR_LOCAL_BASE + idx, (av[0], av[1], 25.0), math.sin(av[2] / 2)))
            if self.circuits:
                for i in range(0, len(entries), TERSE_PER_PACKET):
                    self.broadcast(terse_packet(entries[i:i + TERSE_PER_PACKET]))
            await asyncio.sleep(max(0, TICK - (time.monotonic() - t0)))

    async def stats_loop(self):
        while True:
            await asyncio.sleep(10)
            print(f"[fake_sim] circuits={len(self.circuits)} avatars={len(self.avatars)} {self.stats}", flush=True)

    # ---- HTTP
    async def http(self, reader, writer):
        try:
            head = await reader.readuntil(b"\r\n\r\n")
            lines = head.decode("latin-1").split("\r\n")
            method, path, _ = lines[0].split(" ", 2)
            hdr = {k.lower(): v.strip() for k, _, v in (l.partition(":") for l in lines[1:] if ":" in l)}
            body = await reader.readexactly(int(hdr.get("content-length", 0)))
            status, ctype, out = 200, "text/plain", b""
            base = f"http://127.0.0.1:{self.args.http_port}"
            if path.startswith("/cap/tex"):
                tid = path.split("texture_id=")[-1]
                await asyncio.sleep(0.02)
                self.stats["tex"] += 1
                out, ctype = self.pools.tex.get(tid, b""), "image/x-j2c"
                status = 200 if out else 404
            elif path.startswith("/cap/mesh"):
                mid = path.split("mesh_id=")[-1]
                await asyncio.sleep(0.02)
                self.stats["mesh"] += 1
                out, ctype = self.pools.mesh.get(mid, b""), "application/vnd.ll.mesh"
                status = 200 if out else 404
            elif path.startswith("/seed"):
                caps = {"GetTexture": f"{base}/cap/tex", "GetMesh2": f"{base}/cap/mesh"}
                out = ("<llsd><map>" + "".join(f"<key>{k}</key><string>{v}</string>" for k, v in caps.items())
                       + "</map></llsd>").encode()
                ctype = "application/llsd+xml"
            else:                                           # XML-RPC login
                text = body.decode("utf-8", "replace")
                first = text.split("<name>first</name><value>")[1].split("<")[0]
                last = text.split("<name>last</name><value>")[1].split("<")[0]
                idx = avatar_index(first, last)
                code = 100000 + idx
                info = dict(idx=idx, agent=agent_uuid(idx), session=str(uuid.uuid4()))
                self.by_code[code] = info
                self.stats["logins"] += 1
                fields = {"login": "true", "first_name": first, "last_name": last, "agent_id": info["agent"],
                          "session_id": info["session"], "circuit_code": code,
                          "sim_ip": "127.0.0.1", "sim_port": self.args.udp_port,
                          "seed_capability": f"{base}/seed/{idx}", "region_x": 256000, "region_y": 256000,
                          "start_location": "last", "message": "ok"}
                members = "".join(f"<member><name>{k}</name><value><string>{escape(str(v))}</string></value></member>"
                                  for k, v in fields.items())
                out = (f"<?xml version=\"1.0\"?><methodResponse><params><param><value><struct>{members}"
                       "</struct></value></param></params></methodResponse>").encode()
                ctype = "text/xml"
            writer.write((f"HTTP/1.1 {status} OK\r\nContent-Type: {ctype}\r\nContent-Length: {len(out)}\r\n"
                          "Connection: close\r\n\r\n").encode() + out)
            await writer.drain()
        except (asyncio.IncompleteReadError, ConnectionError, OSError):
            pass
        finally:
            writer.close()


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--http-port", type=int, default=19000)
    ap.add_argument("--udp-port", type=int, default=19001)
    ap.add_argument("--prims", type=int, default=300)
    ap.add_argument("--textures", type=int, default=24)
    ap.add_argument("--meshes", type=int, default=12)
    args = ap.parse_args()
    pools = await asyncio.get_running_loop().run_in_executor(None, Pools, args.textures, args.meshes, random.Random(1))
    sim = Sim(args, pools)
    loop = asyncio.get_running_loop()
    await loop.create_datagram_endpoint(lambda: sim, local_addr=("127.0.0.1", args.udp_port))
    await asyncio.start_server(sim.http, "127.0.0.1", args.http_port)
    print(f"[fake_sim] ready http={args.http_port} udp={args.udp_port} prims={args.prims}", flush=True)
    await asyncio.gather(sim.move_loop(), sim.stats_loop())


if __name__ == "__main__":
    asyncio.run(main())
