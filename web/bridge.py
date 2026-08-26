#!/usr/bin/env python3
"""
Minimal OpenSim/CraftSim <-> browser bridge.

Browsers can't speak raw UDP, and the real OpenSim/SecondLife protocol
(movement, chat, object updates, touch, sit) is UDP (LLUDP), not HTTP.
This process is the missing piece: it logs in via the grid's XML-RPC
login service, opens a UDP circuit to the simulator using the exact
wire format from indra/llmessage + scripts/messages/message_template.msg
in this repo, and re-exposes a tiny JSON protocol to the browser over
a hand-rolled WebSocket server (stdlib only, no pip deps needed).

Textures are fetched via the sim's "GetTexture" HTTP capability (negotiated
through the CAPS seed URL from login) and decoded from JPEG2000 to PNG with
Pillow, since the browser can't decode JP2 itself and this server's GetTexture
handler ignores the LLSD/SL "?format=png" negotiation and always returns raw
JP2. Requires: apt-get install python3-pil (pulls in libopenjp2).

Run: python3 web/bridge.py
Then open http://localhost:8080/ in a browser.
"""
import asyncio
import base64
import hashlib
import http.client
import io
import json
import mimetypes
import os
import socket
import struct
import uuid as uuidlib
import xml.etree.ElementTree as ET
import xml.sax.saxutils as saxutils

from PIL import Image

WEB_DIR = os.path.dirname(os.path.abspath(__file__))
PORT = 8080  # single port for both the static page and the WebSocket,
             # so only one port needs to be open through any firewall/NAT

# Texture fetching is keyed by UUID only (not per-session): the last agent
# to log in via this bridge is who we fetch textures as. Fine for the
# one-guest-at-a-time use case this tool targets.
LAST_LOGGED_IN_SESSION = None
TEXTURE_PNG_CACHE = {}  # texture uuid -> PNG bytes

# --------------------------------------------------------------------------
# LLUDP wire format constants (verified against this repo's own viewer
# source: indra/llmessage/message.cpp, lltemplatemessagebuilder.cpp,
# lltemplatemessagereader.cpp, lldatapacker.cpp, llcommon/indra_constants.h,
# and scripts/messages/message_template.msg)
# --------------------------------------------------------------------------
FLAG_ZEROCODE = 0x80
FLAG_RELIABLE = 0x40
FLAG_RESENT = 0x20
FLAG_ACK = 0x10

MSG_LOW = 0        # marker, not a real frequency byte count
FREQ_HIGH, FREQ_MEDIUM, FREQ_LOW = 1, 2, 4

# (frequency, number) for every message we send or parse
MSG = {
    "UseCircuitCode": (FREQ_LOW, 3),
    "CompleteAgentMovement": (FREQ_LOW, 249),
    "AgentUpdate": (FREQ_HIGH, 4),
    "ChatFromViewer": (FREQ_LOW, 80),
    "ChatFromSimulator": (FREQ_LOW, 139),
    "PacketAck": (FREQ_LOW, 0xFFFB),      # "Fixed" 0xFFFFFFFB -> low freq, low 16 bits
    "StartPingCheck": (FREQ_HIGH, 1),
    "CompletePingCheck": (FREQ_HIGH, 2),
    "ObjectUpdate": (FREQ_HIGH, 12),
    "ObjectUpdateCompressed": (FREQ_HIGH, 13),
    "ImprovedTerseObjectUpdate": (FREQ_HIGH, 15),
    "KillObject": (FREQ_HIGH, 16),
    "ObjectGrab": (FREQ_LOW, 117),
    "ObjectDeGrab": (FREQ_LOW, 119),
    "AgentRequestSit": (FREQ_HIGH, 6),
    "AgentSit": (FREQ_HIGH, 7),
    "LogoutRequest": (FREQ_LOW, 252),
    "AgentMovementComplete": (FREQ_LOW, 250),
    "RegionHandshake": (FREQ_LOW, 148),
    "RegionHandshakeReply": (FREQ_LOW, 149),
    "AvatarAppearance": (FREQ_LOW, 158),
}
NUM_TO_NAME = {}
for _name, (_freq, _num) in MSG.items():
    NUM_TO_NAME[(_freq, _num)] = _name

PCODE_AVATAR = 0x2F  # LL_PCODE_LEGACY_AVATAR = 0x20 | LL_PCODE_LEGACY(15)

# ETextureIndex face slots for pre-composited ("baked") avatar textures,
# from llappearance/llavatarappearancedefines.h. A generous face count is
# used when walking the TextureEntry override chain below -- it only
# bounds how many local slots we track, not anything on the wire.
TEX_HEAD_BAKED, TEX_UPPER_BAKED, TEX_LOWER_BAKED = 8, 9, 10
TEX_FACE_COUNT = 64
PCODE_VOLUME = 9     # LL_PCODE_VOLUME (generic prim/mesh)

CTRL_AT_POS = 0x1
CTRL_AT_NEG = 0x2
CTRL_LEFT_POS = 0x4
CTRL_LEFT_NEG = 0x8
CTRL_UP_POS = 0x10
CTRL_UP_NEG = 0x20
CTRL_FLY = 0x2000
CTRL_STAND_UP = 0x10000
CTRL_SIT_ON_GROUND = 0x20000

CHAT_TYPE_NORMAL = 1

ZERO_UUID = b"\x00" * 16
ZERO_UUID_STR = "00000000-0000-0000-0000-000000000000"


def uuid_to_bytes(s):
    return uuidlib.UUID(s).bytes


def bytes_to_uuid(b):
    return str(uuidlib.UUID(bytes=b))


# --------------------------------------------------------------------------
# Packet framing
# --------------------------------------------------------------------------
def zero_decode(data: bytes) -> bytes:
    """Reverse the LL zero-code RLE. First 6 header bytes are untouched."""
    if len(data) < 6 or not (data[0] & FLAG_ZEROCODE):
        return data
    out = bytearray(data[:6])
    out[0] &= ~FLAG_ZEROCODE
    i = 6
    n = len(data)
    while i < n:
        b = data[i]
        i += 1
        out.append(b)
        if b == 0:
            if i >= n:
                break  # truncated packet: no count byte follows the zero
            count = data[i]
            i += 1
            out.extend(b"\x00" * (count - 1))
    return bytes(out)


def encode_msgnum(freq, num):
    if freq == FREQ_HIGH:
        return bytes([num])
    if freq == FREQ_MEDIUM:
        return bytes([0xFF, num & 0xFF])
    return bytes([0xFF, 0xFF]) + struct.pack(">H", num & 0xFFFF)


def build_packet(name, seq, body: bytes, reliable=False):
    freq, num = MSG[name]
    flags = FLAG_RELIABLE if reliable else 0
    header = bytes([flags]) + struct.pack(">I", seq) + b"\x00"
    return header + encode_msgnum(freq, num) + body


def variable_field(data: bytes, prefix_bytes=1):
    n = len(data)
    if prefix_bytes == 1:
        return struct.pack("<B", n) + data
    return struct.pack("<H", n) + data


# --------------------------------------------------------------------------
# The bridge's per-browser session: XML-RPC login + one UDP circuit
# --------------------------------------------------------------------------
class Session:
    def __init__(self, ws, loop):
        self.ws = ws
        self.loop = loop
        self.sock = None
        self.seq = 0
        self.agent_id = None
        self.session_id = None
        self.circuit_code = None
        self.sim_host = None
        self.self_local_id = None
        self.objects = {}  # local_id -> dict(full_id, pcode, pos, rot, scale)
        self.keys = 0       # current AgentUpdate control-flag bitmask from browser
        self.yaw = 0.0
        self.alive = False
        self._send_task = None
        self.get_texture_url = None

    def next_seq(self):
        self.seq += 1
        return self.seq

    async def send(self, name, body, reliable=False):
        pkt = build_packet(name, self.next_seq(), body, reliable)
        await self.loop.sock_sendto(self.sock, pkt, self.sim_host)

    async def to_browser(self, obj):
        try:
            await self.ws.send(json.dumps(obj))
        except Exception:
            pass

    # ---------------- login ----------------
    def xmlrpc_login(self, login_uri, first, last, passwd):
        esc = saxutils.escape
        req = f"""<?xml version="1.0"?>
<methodCall>
<methodName>login_to_simulator</methodName>
<params><param><value><struct>
<member><name>first</name><value>{esc(first)}</value></member>
<member><name>last</name><value>{esc(last)}</value></member>
<member><name>passwd</name><value>{esc(passwd)}</value></member>
<member><name>start</name><value>last</value></member>
<member><name>channel</name><value>craftstorm-web</value></member>
<member><name>version</name><value>0.1</value></member>
<member><name>platform</name><value>Web</value></member>
<member><name>mac</name><value>00:00:00:00:00:00</value></member>
<member><name>options</name><value><array><data></data></array></value></member>
</struct></value></param></params>
</methodCall>"""
        host = login_uri.split("://", 1)[1]
        hostname, _, rest = host.partition(":")
        port_str, _, _ = rest.partition("/")
        port = int(port_str) if port_str else 80
        conn = http.client.HTTPConnection(hostname, port, timeout=15)
        conn.request("POST", "/", body=req, headers={"Content-Type": "text/xml"})
        resp = conn.getresponse()
        data = resp.read()
        conn.close()
        return self._parse_xmlrpc_struct(data)

    def _parse_xmlrpc_struct(self, xml_bytes):
        root = ET.fromstring(xml_bytes)
        struct_el = root.find(".//struct")
        result = {}
        for member in struct_el.findall("member"):
            name = member.find("name").text
            value_el = member.find("value")
            result[name] = self._xmlrpc_value(value_el)
        return result

    def _xmlrpc_value(self, value_el):
        child = list(value_el)
        if not child:
            return (value_el.text or "").strip()
        tag = child[0].tag
        if tag == "struct":
            out = {}
            for m in child[0].findall("member"):
                out[m.find("name").text] = self._xmlrpc_value(m.find("value"))
            return out
        if tag == "array":
            return [self._xmlrpc_value(v) for v in child[0].find("data").findall("value")]
        return (child[0].text or "").strip()

    async def do_login(self, login_uri, first, last, passwd):
        loop = asyncio.get_event_loop()
        try:
            result = await loop.run_in_executor(None, self.xmlrpc_login, login_uri, first, last, passwd)
        except Exception as e:
            await self.to_browser({"type": "error", "message": f"could not reach {login_uri}: {e}"})
            return
        if result.get("login") != "true":
            await self.to_browser({"type": "error", "message": result.get("message", "login failed")})
            return

        self.agent_id = result["agent_id"]
        self.session_id = result["session_id"]
        self.circuit_code = int(result["circuit_code"])
        sim_ip = result["sim_ip"]
        sim_port = int(result["sim_port"])
        self.sim_host = (sim_ip, sim_port)

        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.sock.setblocking(False)
        self.sock.connect(self.sim_host)

        await self.to_browser({
            "type": "login_ok",
            "firstName": result.get("first_name", first),
            "lastName": result.get("last_name", last),
            "region": result.get("region_x", ""),
            "startPos": result.get("start_location", ""),
        })

        global LAST_LOGGED_IN_SESSION
        LAST_LOGGED_IN_SESSION = self

        self.alive = True
        asyncio.ensure_future(self._recv_loop())
        await self._handshake()
        self._send_task = asyncio.ensure_future(self._agent_update_loop())

        seed_cap = result.get("seed_capability")
        if seed_cap:
            asyncio.ensure_future(self._negotiate_caps(seed_cap))

    def _negotiate_caps_blocking(self, seed_cap):
        body = b'<?xml version="1.0" encoding="UTF-8"?><llsd><array><string>GetTexture</string></array></llsd>'
        host = seed_cap.split("://", 1)[1]
        hostname, _, rest = host.partition(":")
        port_str, _, path = rest.partition("/")
        port = int(port_str) if port_str else 80
        conn = http.client.HTTPConnection(hostname, port, timeout=15)
        conn.request("POST", "/" + path, body=body, headers={"Content-Type": "application/llsd+xml"})
        resp = conn.getresponse()
        data = resp.read()
        status = resp.status
        retry_after = resp.getheader("Retry-After")
        conn.close()
        if status != 200:
            # The sim's SeedCapRequest answers 503+Retry-After while the
            # agent's caps object is still activating, right in the window
            # this fires after login -- not a real failure, just early.
            return None, float(retry_after) if retry_after else 2.0
        root = ET.fromstring(data)
        # LLSD-XML map is a flat <key>/<value> child sequence; walk it in pairs.
        map_el = root.find(".//map")
        children = list(map_el) if map_el is not None else []
        for i in range(0, len(children) - 1, 2):
            if children[i].tag == "key" and children[i].text == "GetTexture":
                return children[i + 1].text, None
        return None, None

    async def _negotiate_caps(self, seed_cap):
        loop = asyncio.get_event_loop()
        for _attempt in range(6):
            try:
                url, retry_after = await loop.run_in_executor(None, self._negotiate_caps_blocking, seed_cap)
            except Exception as e:
                print(f"[bridge] CAPS negotiation failed: {e}")
                return
            if url:
                self.get_texture_url = url
                print(f"[bridge] GetTexture capability: {url}")
                return
            if retry_after is None:
                return  # sim answered 200 but didn't offer GetTexture; nothing to retry
            await asyncio.sleep(retry_after)
        print("[bridge] CAPS negotiation gave up after repeated retries")

    async def _handshake(self):
        body = struct.pack("<I", self.circuit_code) + uuid_to_bytes(self.session_id) + uuid_to_bytes(self.agent_id)
        await self.send("UseCircuitCode", body, reliable=True)
        await asyncio.sleep(0.2)
        body = uuid_to_bytes(self.agent_id) + uuid_to_bytes(self.session_id) + struct.pack("<I", self.circuit_code)
        await self.send("CompleteAgentMovement", body, reliable=True)

    # ---------------- outgoing browser -> sim ----------------
    async def send_chat(self, message, channel=0):
        body = uuid_to_bytes(self.agent_id) + uuid_to_bytes(self.session_id)
        body += variable_field(message.encode("utf-8") + b"\x00", 2)
        body += struct.pack("<B", CHAT_TYPE_NORMAL)
        body += struct.pack("<i", channel)
        await self.send("ChatFromViewer", body, reliable=True)

    async def send_agent_update(self):
        import math
        yaw = self.yaw
        # body-rotation quaternion around Z axis, packed as (x,y,z) like the wire format
        qz = math.sin(yaw / 2.0)
        qw = math.cos(yaw / 2.0)
        body_rot = struct.pack("<fff", 0.0, 0.0, qz)  # w implied by unpackFromVector3 on sim side
        head_rot = body_rot
        cam_at_x, cam_at_y = math.sin(yaw), math.cos(yaw)
        body = uuid_to_bytes(self.agent_id) + uuid_to_bytes(self.session_id)
        body += body_rot
        body += head_rot
        body += struct.pack("<B", 0)  # State
        body += struct.pack("<fff", 0.0, 0.0, 0.0)      # CameraCenter (sim ignores if 0; kept minimal)
        body += struct.pack("<fff", cam_at_x, cam_at_y, 0.0)  # CameraAtAxis
        body += struct.pack("<fff", cam_at_y, -cam_at_x, 0.0)  # CameraLeftAxis
        body += struct.pack("<fff", 0.0, 0.0, 1.0)      # CameraUpAxis
        # Feeds ScenePresence.DrawDistance, which gates ObjectsCullingByDistance
        # (off by default, but not guaranteed) -- keep it well past the
        # client's own fog/render distance so a region with culling enabled
        # doesn't silently shrink the world to less than what's on screen.
        body += struct.pack("<f", 128.0)                 # Far
        body += struct.pack("<I", self.keys)             # ControlFlags
        body += struct.pack("<B", 0)                      # Flags
        await self.send("AgentUpdate", body)

    async def _agent_update_loop(self):
        try:
            while self.alive:
                await self.send_agent_update()
                await asyncio.sleep(0.1)
        except Exception:
            pass

    async def send_touch(self, local_id):
        agent = uuid_to_bytes(self.agent_id) + uuid_to_bytes(self.session_id)
        grab_body = agent + struct.pack("<I", local_id) + struct.pack("<fff", 0, 0, 0)
        grab_body += struct.pack("<B", 0)  # 0 SurfaceInfo blocks
        await self.send("ObjectGrab", grab_body, reliable=True)
        await asyncio.sleep(0.15)
        degrab_body = agent + struct.pack("<I", local_id)
        degrab_body += struct.pack("<B", 0)
        await self.send("ObjectDeGrab", degrab_body, reliable=True)

    async def send_sit(self, target_full_id):
        agent = uuid_to_bytes(self.agent_id) + uuid_to_bytes(self.session_id)
        body = agent + uuid_to_bytes(target_full_id) + struct.pack("<fff", 0, 0, 0)
        await self.send("AgentRequestSit", body, reliable=True)
        await asyncio.sleep(0.1)
        await self.send("AgentSit", agent, reliable=True)

    async def send_stand(self):
        self.keys |= CTRL_STAND_UP
        await self.send_agent_update()
        self.keys &= ~CTRL_STAND_UP

    async def logout(self):
        self.alive = False
        if self._send_task:
            self._send_task.cancel()
            self._send_task = None
        if self.agent_id and self.sock:
            body = uuid_to_bytes(self.agent_id) + uuid_to_bytes(self.session_id)
            try:
                await self.send("LogoutRequest", body, reliable=True)
            except Exception:
                pass
        if self.sock:
            self.sock.close()
            self.sock = None

    # ---------------- incoming sim -> browser ----------------
    async def _recv_loop(self):
        loop = asyncio.get_event_loop()
        while self.alive:
            try:
                data = await loop.sock_recv(self.sock, 4096)
            except Exception:
                break
            self._handle_packet(data)

    def _handle_packet(self, raw):
        if len(raw) < 6:
            return
        if raw[0] & FLAG_ACK:
            # Appended acks trail the packet as [U32 id]*n + [U8 n], stripped
            # before zero-decoding (see LLMessageSystem::checkMessages).
            n = raw[-1]
            trimmed = len(raw) - 1 - n * 4
            if trimmed < 6:
                return
            raw = raw[:trimmed]
        name = None
        try:
            data = zero_decode(raw)
            body_flags = data[0]
            pos = 6 + data[5]  # extra-header bytes, if any, precede the msgnum
            if data[pos] != 0xFF:
                freq, num, pos = FREQ_HIGH, data[pos], pos + 1
            elif data[pos + 1] != 0xFF:
                freq, num, pos = FREQ_MEDIUM, data[pos + 1], pos + 2
            else:
                num = struct.unpack(">H", data[pos + 2:pos + 4])[0]
                freq, pos = FREQ_LOW, pos + 4
            name = NUM_TO_NAME.get((freq, num))

            if body_flags & FLAG_RELIABLE:
                seq = struct.unpack(">I", data[1:5])[0]
                asyncio.ensure_future(self._ack(seq))

            if name == "StartPingCheck":
                ping_id = data[pos]
                asyncio.ensure_future(self.send("CompletePingCheck", bytes([ping_id])))
            elif name == "ChatFromSimulator":
                self._handle_chat(data, pos)
            elif name == "ObjectUpdateCompressed":
                self._handle_object_update_compressed(data, pos)
            elif name == "ImprovedTerseObjectUpdate":
                self._handle_terse_update(data, pos)
            elif name == "ObjectUpdate":
                self._handle_object_update_full(data, pos)
            elif name == "KillObject":
                self._handle_kill_object(data, pos)
            elif name == "AgentMovementComplete":
                self._handle_movement_complete(data, pos)
            elif name == "RegionHandshake":
                self._handle_region_handshake(data, pos)
            elif name == "AvatarAppearance":
                self._handle_avatar_appearance(data, pos)
        except Exception as e:
            print(f"[bridge] parse error in {name}: {e}")

    async def _ack(self, seq):
        try:
            await self.send("PacketAck", struct.pack("<B", 1) + struct.pack("<I", seq))
        except Exception:
            pass

    def _read_variable(self, data, pos, prefix_bytes):
        if prefix_bytes == 1:
            n = data[pos]
            pos += 1
        else:
            n = struct.unpack("<H", data[pos:pos + 2])[0]
            pos += 2
        val = data[pos:pos + n]
        return val, pos + n

    def _handle_chat(self, data, pos):
        from_name, pos = self._read_variable(data, pos, 1)
        source_id = bytes_to_uuid(data[pos:pos + 16]); pos += 16
        pos += 16  # OwnerID
        pos += 1  # SourceType
        pos += 1  # ChatType
        pos += 1  # Audible
        pos += 12  # Position (vec3)
        message, pos = self._read_variable(data, pos, 2)
        asyncio.ensure_future(self.to_browser({
            "type": "chat",
            "from": from_name.rstrip(b"\x00").decode("utf-8", "replace"),
            "sourceId": source_id,
            "message": message.rstrip(b"\x00").decode("utf-8", "replace"),
        }))

    def _handle_movement_complete(self, data, pos):
        pos += 16 + 16  # AgentID, SessionID
        x, y, z = struct.unpack_from("<fff", data, pos)
        asyncio.ensure_future(self.to_browser({"type": "self_pos", "pos": [x, y, z]}))

    def _handle_region_handshake(self, data, pos):
        pos += 4  # RegionFlags
        pos += 1  # SimAccess
        sim_name, pos = self._read_variable(data, pos, 1)
        pos += 16  # SimOwner
        pos += 1  # IsEstateManager (BOOL, 1 byte)
        water_height = struct.unpack_from("<f", data, pos)[0]
        asyncio.ensure_future(self.to_browser({
            "type": "region",
            "simName": sim_name.rstrip(b"\x00").decode("utf-8", "replace"),
            "waterHeight": water_height,
        }))
        agent = uuid_to_bytes(self.agent_id) + uuid_to_bytes(self.session_id)
        asyncio.ensure_future(self.send("RegionHandshakeReply", agent + struct.pack("<I", 0), reliable=True))

    def _handle_avatar_appearance(self, data, pos):
        avatar_id = bytes_to_uuid(data[pos:pos + 16]); pos += 16
        pos += 1  # IsTrial (BOOL)
        te_blob, pos = self._read_variable(data, pos, 2)
        faces = self._unpack_te_uuid_field(te_blob, TEX_FACE_COUNT)
        if faces is None:
            return

        def face_uuid(idx):
            u = bytes_to_uuid(faces[idx])
            return None if u == ZERO_UUID_STR else u

        asyncio.ensure_future(self.to_browser({
            "type": "avatar_tex",
            "avatarId": avatar_id,
            "isSelf": avatar_id == self.agent_id,
            "head": face_uuid(TEX_HEAD_BAKED),
            "upper": face_uuid(TEX_UPPER_BAKED),
            "lower": face_uuid(TEX_LOWER_BAKED),
        }))

    @staticmethod
    def _unpack_te_uuid_field(buf, count):
        """Port of unpack_TEField<LLUUID> (llprimitive.cpp): a default value
        followed by a chain of (face-index-bitmask, override value) pairs,
        terminated by a zero bitmask. Only the LLUUID field -- the first one
        in a TextureEntry blob -- is needed here."""
        size = 16
        n = len(buf)
        if size > n:
            return None
        p = 0
        default_val = buf[p:p + size]; p += size
        dest = [default_val] * count
        while p < n:
            index_flags = 0
            while True:
                if p >= n:
                    return dest
                sbit = buf[p]; p += 1
                index_flags = (index_flags << 7) | (sbit & 0x7F)
                if not (sbit & 0x80):
                    break
            if index_flags == 0:
                break
            if p + size > n:
                return dest
            value = buf[p:p + size]; p += size
            for idx in range(count):
                if index_flags & (1 << idx):
                    dest[idx] = value
        return dest

    def _quat_from_vec3(self, x, y, z):
        t = 1.0 - (x * x + y * y + z * z)
        w = t ** 0.5 if t > 0 else 0.0
        return [x, y, z, w]

    def _handle_object_update_compressed(self, data, pos):
        pos += 8 + 2  # RegionHandle(U64) + TimeDilation(U16)
        num_objects = data[pos]; pos += 1
        for _ in range(num_objects):
            flags_unused = struct.unpack_from("<I", data, pos)[0]; pos += 4  # UpdateFlags
            blob, pos = self._read_variable(data, pos, 2)
            try:
                obj = self._parse_compressed_blob(blob)
            except Exception:
                continue
            if obj:
                self.objects[obj["localId"]] = obj
                asyncio.ensure_future(self.to_browser({"type": "object", **obj}))

    def _parse_compressed_blob(self, b):
        p = 0
        full_id = bytes_to_uuid(b[p:p + 16]); p += 16
        local_id = struct.unpack_from("<I", b, p)[0]; p += 4
        pcode = b[p]; p += 1
        p += 1  # State
        p += 4  # CRC
        p += 1  # Material
        p += 1  # ClickAction
        scale = list(struct.unpack_from("<fff", b, p)); p += 12
        position = list(struct.unpack_from("<fff", b, p)); p += 12
        rot_vec = struct.unpack_from("<fff", b, p); p += 12
        rot = self._quat_from_vec3(*rot_vec)
        obj = {
            "fullId": full_id, "localId": local_id, "pcode": pcode,
            "scale": scale, "pos": position, "rot": rot,
            "isAvatar": pcode == PCODE_AVATAR,
            "isSelf": full_id == self.agent_id,
            "parentId": 0,
        }
        # Everything past here (Owner UUID onward) is a long chain of
        # optional, flag-gated fields we don't otherwise care about; a
        # parse slip here must never take down position/rotation above,
        # since those are already trustworthy and object dicts are
        # length-prefixed at the outer message level anyway.
        try:
            obj["parentId"], obj["textureId"] = self._extract_compressed_extras(b, p)
        except Exception:
            obj["textureId"] = None
        return obj

    def _extract_compressed_extras(self, b, p):
        """Returns (parentId, defaultTextureId). Position/rotation for
        linked children and seated avatars are relative to this ParentID
        (a local ID), not absolute -- capturing it lets the browser
        reparent the mesh in the three.js scene graph, which composes
        the relative transform (including rotation) for free."""
        p += 4  # SpecialCode (flags bitfield)
        flags = struct.unpack_from("<I", b, p - 4)[0]
        p += 16  # Owner UUID
        parent_id = 0
        if flags & 0x80:
            p += 12  # Omega (vec3)
        if flags & 0x20:
            parent_id = struct.unpack_from("<I", b, p)[0]
            p += 4  # ParentID
        if flags & 0x2:
            p += 1  # TreeData
        elif flags & 0x1:
            p += 4  # redundant ScratchPadSize field on the wire
            n = struct.unpack_from("<I", b, p)[0]; p += 4
            p += n
        if flags & 0x4:
            _, p = self._read_cstring(b, p)  # hover Text
            p += 4  # Color4U
        if flags & 0x200:
            _, p = self._read_cstring(b, p)  # MediaURL
        if flags & 0x8:
            p += 86  # legacy particle system block (fixed size)
        num_params = b[p]; p += 1
        for _ in range(num_params):
            p += 2  # param_type
            n = struct.unpack_from("<I", b, p)[0]; p += 4
            p += n
        if flags & 0x10:
            p += 16 + 4 + 1 + 4  # SoundUUID, Gain, SoundFlags, SoundRadius
        if flags & 0x100:
            _, p = self._read_cstring(b, p)  # NameValue
        te_len = struct.unpack_from("<I", b, p)[0]; p += 4
        if te_len < 16:
            return parent_id, None
        return parent_id, bytes_to_uuid(b[p:p + 16])

    @staticmethod
    def _read_cstring(b, p):
        end = b.index(b"\x00", p)
        return b[p:end], end + 1

    def _handle_object_update_full(self, data, pos):
        # Full uncompressed ObjectUpdate: rarer path, same fixed-size trailing
        # binary blob (60 or 76 bytes, all F32, see llviewerobject.cpp).
        pos += 8 + 2
        num_objects = data[pos]; pos += 1
        for _ in range(num_objects):
            local_id = struct.unpack_from("<I", data, pos)[0]; pos += 4
            pos += 1  # State
            full_id = bytes_to_uuid(data[pos:pos + 16]); pos += 16
            pos += 4  # CRC
            pcode = data[pos]; pos += 1
            pos += 1  # Material
            pos += 1  # ClickAction
            scale = list(struct.unpack_from("<fff", data, pos)); pos += 12
            objdata, pos = self._read_variable(data, pos, 1)
            parent_id = struct.unpack_from("<I", data, pos)[0]; pos += 4  # ParentID
            pos += 4  # UpdateFlags
            # PathCurve,ProfileCurve(1+1) PathBegin,PathEnd(2+2)
            # PathScaleX/Y,PathShearX/Y(1*4) PathTwist,PathTwistBegin,
            # PathRadiusOffset,PathTaperX,PathTaperY,PathRevolutions,PathSkew(1*7)
            # ProfileBegin,ProfileEnd,ProfileHollow(2*3)
            pos += 2 + 4 + 4 + 7 + 6
            _te, pos = self._read_variable(data, pos, 2)   # TextureEntry
            _ta, pos = self._read_variable(data, pos, 1)   # TextureAnim
            _nv, pos = self._read_variable(data, pos, 2)   # NameValue
            _dd, pos = self._read_variable(data, pos, 2)   # Data
            _tx, pos = self._read_variable(data, pos, 1)   # Text
            pos += 4  # TextColor
            _mu, pos = self._read_variable(data, pos, 1)   # MediaURL
            _ps, pos = self._read_variable(data, pos, 1)   # PSBlock
            _ep, pos = self._read_variable(data, pos, 1)   # ExtraParams
            pos += 16 + 16 + 4 + 1 + 4  # Sound, OwnerID, Gain, Flags, Radius
            pos += 1 + 12 + 12  # JointType, JointPivot, JointAxisOrAnchor
            position, rot = [0, 0, 0], [0, 0, 0, 1]
            n = len(objdata)
            if n in (60, 76):
                off = 16 if n == 76 else 0
                position = list(struct.unpack_from("<fff", objdata, off))
                rv = struct.unpack_from("<fff", objdata, off + 36)
                rot = self._quat_from_vec3(*rv)
            obj = {
                "fullId": full_id, "localId": local_id, "pcode": pcode,
                "scale": scale, "pos": position, "rot": rot,
                "isAvatar": pcode == PCODE_AVATAR,
                "isSelf": full_id == self.agent_id,
                "parentId": parent_id,
            }
            # Avatars (and any object new/edited within the last 5min, or
            # physical/attached/mesh) arrive here rather than over
            # ObjectUpdateCompressed -- see SceneObjectGroup.IsViewerCachable
            # on the sim side -- so this is the common case for anything
            # actively in view, not a rare fallback.
            if not obj["isAvatar"] and len(_te) >= 16:
                obj["textureId"] = bytes_to_uuid(_te[0:16])
            self.objects[local_id] = obj
            asyncio.ensure_future(self.to_browser({"type": "object", **obj}))

    def _handle_terse_update(self, data, pos):
        pos += 8 + 2
        num_objects = data[pos]; pos += 1
        for _ in range(num_objects):
            blob, pos = self._read_variable(data, pos, 1)
            _te, pos = self._read_variable(data, pos, 2)  # TextureEntry (unused)
            try:
                p = 0
                local_id = struct.unpack_from("<I", blob, p)[0]; p += 4
                p += 1  # State
                agent_flag = blob[p]; p += 1
                if agent_flag:
                    p += 16  # collision plane vec4
                position = list(struct.unpack_from("<fff", blob, p)); p += 12
                p += 6  # velocity (u16*3, ignored)
                p += 6  # acceleration (u16*3, ignored)
                tx, ty, tz, tw = struct.unpack_from("<HHHH", blob, p)
                rot = [self._u16_to_f32(tx, -1, 1), self._u16_to_f32(ty, -1, 1),
                       self._u16_to_f32(tz, -1, 1), self._u16_to_f32(tw, -1, 1)]
            except Exception:
                continue
            prev = self.objects.get(local_id, {})
            obj = dict(prev)
            obj.update({"localId": local_id, "pos": position, "rot": rot})
            if "fullId" not in obj:
                continue
            self.objects[local_id] = obj
            asyncio.ensure_future(self.to_browser({"type": "object", **obj}))

    @staticmethod
    def _u16_to_f32(ival, lower, upper):
        return ival / 65535.0 * (upper - lower) + lower

    def _handle_kill_object(self, data, pos):
        num = data[pos]; pos += 1
        for _ in range(num):
            local_id = struct.unpack_from("<I", data, pos)[0]; pos += 4
            self.objects.pop(local_id, None)
            asyncio.ensure_future(self.to_browser({"type": "kill", "localId": local_id}))


# --------------------------------------------------------------------------
# Minimal stdlib WebSocket server (RFC 6455, text frames only)
# --------------------------------------------------------------------------
WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"


async def read_http_request(reader):
    """Read one HTTP request line + headers (no body). Returns
    (method, path, headers) or None if the connection closed early."""
    try:
        req = await reader.readuntil(b"\r\n\r\n")
    except (asyncio.IncompleteReadError, ConnectionResetError):
        return None
    lines = req.decode("latin1").split("\r\n")
    try:
        method, path, _ = lines[0].split(" ", 2)
    except ValueError:
        return None
    headers = {}
    for line in lines[1:]:
        if ":" in line:
            k, v = line.split(":", 1)
            headers[k.strip().lower()] = v.strip()
    return method, path, headers


async def ws_handshake(headers, writer):
    key = headers.get("sec-websocket-key")
    if not key:
        return False
    accept = base64.b64encode(hashlib.sha1((key + WS_GUID).encode()).digest()).decode()
    resp = (
        "HTTP/1.1 101 Switching Protocols\r\n"
        "Upgrade: websocket\r\n"
        "Connection: Upgrade\r\n"
        f"Sec-WebSocket-Accept: {accept}\r\n\r\n"
    )
    writer.write(resp.encode())
    await writer.drain()
    return True


async def serve_static(path, writer):
    clean = os.path.normpath("/" + path.split("?", 1)[0]).lstrip("/")
    if clean == "":
        clean = "index.html"
    full = os.path.join(WEB_DIR, clean)
    if (not os.path.abspath(full).startswith(WEB_DIR)
            or not os.path.isfile(full)
            or full.endswith(".py")):
        body = b"404 Not Found"
        writer.write(b"HTTP/1.1 404 Not Found\r\nContent-Length: %d\r\nConnection: close\r\n\r\n" % len(body) + body)
        await writer.drain()
        return
    with open(full, "rb") as f:
        body = f.read()
    ctype = mimetypes.guess_type(full)[0] or "application/octet-stream"
    header = (
        f"HTTP/1.1 200 OK\r\nContent-Type: {ctype}\r\n"
        f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n"
    ).encode()
    writer.write(header + body)
    await writer.drain()


def _fetch_and_decode_texture(get_texture_url, texture_id):
    conn_host = get_texture_url.split("://", 1)[1]
    hostname, _, rest = conn_host.partition(":")
    port_str, _, path = rest.partition("/")
    port = int(port_str) if port_str else 80
    conn = http.client.HTTPConnection(hostname, port, timeout=20)
    conn.request("GET", f"/{path}?texture_id={texture_id}")
    resp = conn.getresponse()
    raw = resp.read()
    conn.close()
    if resp.status != 200:
        raise RuntimeError(f"GetTexture returned {resp.status}")
    im = Image.open(io.BytesIO(raw)).convert("RGBA")
    out = io.BytesIO()
    im.save(out, format="PNG")
    return out.getvalue()


async def serve_texture(texture_id, writer):
    png = TEXTURE_PNG_CACHE.get(texture_id)
    if png is None:
        session = LAST_LOGGED_IN_SESSION
        if not session or not session.get_texture_url:
            writer.write(b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            await writer.drain()
            return
        loop = asyncio.get_event_loop()
        try:
            png = await loop.run_in_executor(None, _fetch_and_decode_texture, session.get_texture_url, texture_id)
        except Exception as e:
            print(f"[bridge] texture fetch failed for {texture_id}: {e}")
            writer.write(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            await writer.drain()
            return
        TEXTURE_PNG_CACHE[texture_id] = png
    header = (
        f"HTTP/1.1 200 OK\r\nContent-Type: image/png\r\n"
        f"Cache-Control: max-age=86400\r\nContent-Length: {len(png)}\r\nConnection: close\r\n\r\n"
    ).encode()
    writer.write(header + png)
    await writer.drain()


async def ws_recv(reader):
    hdr = await reader.readexactly(2)
    b0, b1 = hdr
    opcode = b0 & 0x0F
    masked = b1 & 0x80
    length = b1 & 0x7F
    if length == 126:
        length = struct.unpack(">H", await reader.readexactly(2))[0]
    elif length == 127:
        length = struct.unpack(">Q", await reader.readexactly(8))[0]
    mask = await reader.readexactly(4) if masked else None
    payload = await reader.readexactly(length)
    if mask:
        payload = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
    if opcode == 0x8:  # close
        return None
    if opcode == 0x1:  # text
        return payload.decode("utf-8", "replace")
    return ""


def ws_frame(text: str) -> bytes:
    payload = text.encode("utf-8")
    n = len(payload)
    if n < 126:
        header = struct.pack("BB", 0x81, n)
    elif n < 65536:
        header = struct.pack(">BBH", 0x81, 126, n)
    else:
        header = struct.pack(">BBQ", 0x81, 127, n)
    return header + payload


class WSConn:
    def __init__(self, writer):
        self.writer = writer

    async def send(self, text):
        self.writer.write(ws_frame(text))
        await self.writer.drain()


async def handle_conn(reader, writer):
    req = await read_http_request(reader)
    if req is None:
        writer.close()
        return
    method, path, headers = req
    if headers.get("upgrade", "").lower() != "websocket":
        try:
            clean_path = path.split("?", 1)[0]
            if clean_path.startswith("/texture/"):
                texture_id = clean_path[len("/texture/"):]
                try:
                    texture_id = str(uuidlib.UUID(texture_id))
                except ValueError:
                    writer.write(b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                    await writer.drain()
                else:
                    await serve_texture(texture_id, writer)
            else:
                await serve_static(path, writer)
        finally:
            writer.close()
        return
    if not await ws_handshake(headers, writer):
        writer.close()
        return
    await handle_ws_client(reader, writer)


async def handle_ws_client(reader, writer):
    ws = WSConn(writer)
    loop = asyncio.get_event_loop()
    session = Session(ws, loop)
    print("[bridge] browser connected")
    try:
        while True:
            msg = await ws_recv(reader)
            if msg is None:
                break
            try:
                cmd = json.loads(msg)
            except json.JSONDecodeError:
                continue
            try:
                await dispatch(session, cmd)
            except Exception as e:
                print(f"[bridge] dispatch error for {cmd.get('type')}: {e}")
                await session.to_browser({"type": "error", "message": str(e)})
    except (asyncio.IncompleteReadError, ConnectionResetError):
        pass
    finally:
        await session.logout()
        writer.close()
        print("[bridge] browser disconnected")


async def dispatch(session: Session, cmd: dict):
    t = cmd.get("type")
    if t == "login":
        await session.do_login(cmd["loginUri"], cmd["first"], cmd["last"], cmd["passwd"])
    elif t == "chat":
        await session.send_chat(cmd.get("message", ""), cmd.get("channel", 0))
    elif t == "move":
        session.keys = int(cmd.get("keys", 0))
        session.yaw = float(cmd.get("yaw", 0.0))
    elif t == "touch":
        await session.send_touch(int(cmd["localId"]))
    elif t == "sit":
        await session.send_sit(cmd["fullId"])
    elif t == "stand":
        await session.send_stand()


async def main():
    server = await asyncio.start_server(handle_conn, "0.0.0.0", PORT)
    print(f"[bridge] serving page + websocket on http://0.0.0.0:{PORT}/")
    async with server:
        await server.serve_forever()


if __name__ == "__main__":
    asyncio.run(main())
