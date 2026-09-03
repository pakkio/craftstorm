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
through the CAPS seed URL from login) and decoded from JPEG2000 to PNG, since
the browser can't decode JP2 itself and this server's GetTexture handler
ignores the LLSD/SL "?format=png" negotiation and always returns raw JP2.
Decoding goes through imagecodecs (pip install imagecodecs), not Pillow's own
J2K reader: this grid's baked avatar textures are raw J2K codestreams with a
5th component beyond RGBA (an auxiliary mask channel), and Pillow's reader
only maps 1-4 components to an image mode -- anything else it flat-out
rejects ("unable to determine J2K image mode"), and even forcing a mode by
hand still fails at the C-decoder level once it sees the real component
count doesn't match ("broken data stream"). imagecodecs wraps OpenJPEG
directly and returns every decoded component as a plain array, so the extra
one can just be sliced off. Requires: pip install -r web/requirements.txt.

Run: python3 web/bridge.py
Then open http://localhost:8088/ in a browser.
"""
import asyncio
import base64
import concurrent.futures
import hashlib
import http.client
import io
import json
import math
import mimetypes
import os
import posixpath
import socket
import struct
import urllib.parse
import uuid as uuidlib
import xml.etree.ElementTree as ET
import xml.sax.saxutils as saxutils
import zlib

from PIL import Image
import imagecodecs
import time
import datetime
import gzip
import llsd

def _log(msg):
    ts = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    line = f"[{ts}] {msg}"
    print(line, flush=True)
    try:
        with open("/tmp/bridge.log", "a") as f:
            f.write(line + "\n")
    except Exception:
        pass

WEB_DIR = os.path.dirname(os.path.abspath(__file__))
PORT = 8088  # single port for both the static page and the WebSocket

LAST_LOGGED_IN_SESSION = None
TEXTURE_PNG_CACHE = {}  # texture uuid -> PNG bytes
MESH_JSON_CACHE = {}  # mesh uuid -> JSON bytes

IN_FLIGHT_MESHES = {}    # mesh uuid -> asyncio.Future
IN_FLIGHT_TEXTURES = {}  # texture uuid -> asyncio.Future

TEXTURE_EXECUTOR = concurrent.futures.ThreadPoolExecutor(max_workers=16, thread_name_prefix="texfetch")
MESH_EXECUTOR = concurrent.futures.ThreadPoolExecutor(max_workers=16, thread_name_prefix="meshfetch")
TEXTURE_FETCH_TIMEOUT = 25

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
    "AgentThrottle": (FREQ_LOW, 81),
    "AvatarAppearance": (FREQ_LOW, 158),
    "LayerData": (FREQ_HIGH, 11),
    "RequestObjectPropertiesFamily": (FREQ_MEDIUM, 5),
    "ObjectPropertiesFamily": (FREQ_MEDIUM, 10),
    "ObjectProperties": (FREQ_MEDIUM, 9),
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
PCODE_GRASS = 0x5F     # 95 (LL_PCODE_LEGACY_GRASS)
PCODE_TREE_NEW = 0x6F  # 111 (LL_PCODE_TREE_NEW)
PCODE_ROCK = 0x9F      # 159 (LL_PCODE_LEGACY_ROCK)
PCODE_TREE = 0xFF      # 255 (LL_PCODE_LEGACY_TREE)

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
# Terrain (LayerData) decoding -- port of indra/llmessage/patch_code.cpp +
# patch_idct.cpp (the DCT patch coder used for LayerData "L"/"M" packets).
# LLBitPack packs bits MSB-first within each byte; a field wider than 8 bits
# is written/read in <=8-bit chunks that land in successive bytes of a
# little-endian word (see LLBitPack::bitUnpack in llbitpack.h), which is why
# _read_field below reassembles multi-byte fields byte-chunk-by-byte rather
# than as one big-endian value.
# --------------------------------------------------------------------------
END_OF_PATCHES = 97
LAND_LAYER_CODE = ord('L')
AURORA_LAND_LAYER_CODE = ord('M')  # large (var-region) patches, 32x32
OO_SQRT2 = 0.70710678118654752440


class _BitReader:
    __slots__ = ("data", "bitpos", "nbits")

    def __init__(self, data):
        self.data = data
        self.bitpos = 0
        self.nbits = len(data) * 8

    def read_bit(self):
        if self.bitpos >= self.nbits:
            return 0
        byte = self.data[self.bitpos >> 3]
        bit = 7 - (self.bitpos & 7)
        self.bitpos += 1
        return (byte >> bit) & 1

    def read_bits(self, n):
        v = 0
        for _ in range(n):
            v = (v << 1) | self.read_bit()
        return v

    def read_field(self, total_bits):
        """Port of LLBitPack::bitUnpack for fields >8 bits: read in <=8-bit
        chunks, each chunk landing in the next byte of a little-endian word."""
        nbytes = (total_bits + 7) // 8
        val = 0
        remaining = total_bits
        for i in range(nbytes):
            chunk = 8 if remaining > 8 else remaining
            val |= self.read_bits(chunk) << (8 * i)
            remaining -= chunk
        return val


_PATCH_TABLE_CACHE = {}  # patch_size -> (zigzag, dequantize, icos)


def _build_zigzag(size):
    matrix = [0] * (size * size)
    i = j = count = 0
    b_diag = False
    b_right = True
    while i < size and j < size:
        matrix[j * size + i] = count
        count += 1
        if not b_diag:
            if b_right:
                if i < size - 1:
                    i += 1
                else:
                    j += 1
                b_right = False
                b_diag = True
            else:
                if j < size - 1:
                    j += 1
                else:
                    i += 1
                b_right = True
                b_diag = True
        else:
            if b_right:
                i += 1
                j -= 1
                if i == size - 1 or j == 0:
                    b_diag = False
            else:
                i -= 1
                j += 1
                if i == 0 or j == size - 1:
                    b_diag = False
    return matrix


def _build_dequantize(size):
    dq = [0.0] * (size * size)
    for j in range(size):
        for i in range(size):
            dq[j * size + i] = 1.0 + 2.0 * (i + j)
    return dq


def _build_icos(size):
    icos = [0.0] * (size * size)
    oosob = math.pi * 0.5 / size
    for u in range(size):
        for n in range(size):
            icos[u * size + n] = math.cos((2 * n + 1) * u * oosob)
    return icos


def _get_patch_tables(size):
    tables = _PATCH_TABLE_CACHE.get(size)
    if tables is None:
        tables = (_build_zigzag(size), _build_dequantize(size), _build_icos(size))
        _PATCH_TABLE_CACHE[size] = tables
    return tables


def _decode_patch_header(reader, b_large_patch):
    quant_wbits = reader.read_field(8)
    if quant_wbits == END_OF_PATCHES:
        return None
    dc_bits = reader.read_field(32)
    dc_offset = struct.unpack("<f", dc_bits.to_bytes(4, "little"))[0]
    rng = reader.read_field(16)
    if b_large_patch:
        patchids = reader.read_field(32)
        pi, pj = patchids >> 16, patchids & 0xFFFF
    else:
        patchids = reader.read_field(10)
        pi, pj = patchids >> 5, patchids & 0x1F
    wbits = (quant_wbits & 0xF) + 2
    return {"quant_wbits": quant_wbits, "dc_offset": dc_offset, "range": rng, "pi": pi, "pj": pj, "wbits": wbits}


def _decode_patch_coeffs(reader, size, wbits):
    n = size * size
    coeffs = [0] * n
    i = 0
    while i < n:
        if reader.read_bit():
            if reader.read_bit():
                negative = reader.read_bit()
                val = reader.read_field(wbits)
                coeffs[i] = -val if negative else val
            else:
                return coeffs  # end-of-block: remaining coefficients are 0
        i += 1
    return coeffs


def _idct_patch(coeffs, size, decopy, dequant, icos):
    block = [coeffs[decopy[n]] * dequant[n] for n in range(size * size)]
    temp = [0.0] * (size * size)
    for col in range(size):
        base = block[col]
        for n in range(size):
            total = OO_SQRT2 * base
            for u in range(1, size):
                total += block[u * size + col] * icos[u * size + n]
            temp[n * size + col] = total
    oosob = 2.0 / size
    out = [0.0] * (size * size)
    for line in range(size):
        row = line * size
        base = temp[row]
        for n in range(size):
            total = OO_SQRT2 * base
            for u in range(1, size):
                total += temp[row + u] * icos[u * size + n]
            out[row + n] = total * oosob
    return out


def _finalize_heights(block, ph):
    prequant = (ph["quant_wbits"] >> 4) + 2
    quantize = 1 << prequant
    mult = (1.0 / quantize) * ph["range"]
    addval = mult * (1 << (prequant - 1)) + ph["dc_offset"]
    return [v * mult + addval for v in block]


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
            while i < n and data[i] == 0:
                out.append(0)
                out.extend(b"\x00" * 255)
                i += 1
            if i >= n:
                break
            count = data[i]
            i += 1
            if count > 0:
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
        self.cam_pos = [128.0, 128.0, 25.0]
        self.alive = False
        self._send_task = None
        self.get_texture_url = None
        self.set_display_name_url = None
        self.first_name = None
        self.last_name = None
        self.display_name = None  # current display name, if ever changed via set_display_name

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
    def xmlrpc_login(self, login_uri, first, last, passwd, start="last"):
        esc = saxutils.escape
        req = f"""<?xml version="1.0"?>
<methodCall>
<methodName>login_to_simulator</methodName>
<params><param><value><struct>
<member><name>first</name><value>{esc(first)}</value></member>
<member><name>last</name><value>{esc(last)}</value></member>
<member><name>passwd</name><value>{esc(passwd)}</value></member>
<member><name>start</name><value>{esc(start)}</value></member>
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

    async def do_login(self, login_uri, first, last, passwd, start="last"):
        _log(f"login attempt {first} {last} @ {login_uri} (start={start}) from browser")
        loop = asyncio.get_event_loop()
        try:
            result = await loop.run_in_executor(None, self.xmlrpc_login, login_uri, first, last, passwd, start)
        except Exception as e:
            _log(f"login failed (xmlrpc) {first} {last} @ {login_uri}: {e}")
            await self.to_browser({"type": "error", "message": f"could not reach {login_uri}: {e}"})
            return
        if result.get("login") != "true":
            _log(f"login rejected {first} {last}: {result.get('message','login failed')}")
            await self.to_browser({"type": "error", "message": result.get("message", "login failed")})
            return
        _log(f"login ok {result.get('first_name')} {result.get('last_name')} -> {result.get('sim_ip')}:{result.get('sim_port')} region {result.get('where')} agent {result.get('agent_id')}")

        self.agent_id = result["agent_id"]
        self.first_name = result.get("first_name", first)
        self.last_name = result.get("last_name", last)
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

    CAPS_WANTED = ("GetTexture", "SetDisplayName", "GetMesh", "GetMesh2", "ViewerAsset")

    def _negotiate_caps_blocking(self, seed_cap):
        names = "".join(f"<string>{n}</string>" for n in self.CAPS_WANTED)
        body = f'<?xml version="1.0" encoding="UTF-8"?><llsd><array>{names}</array></llsd>'.encode()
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
            return None, float(retry_after) if retry_after else 2.0
        root = ET.fromstring(data)
        map_el = root.find(".//map")
        children = list(map_el) if map_el is not None else []
        found = {}
        for i in range(0, len(children) - 1, 2):
            if children[i].tag == "key" and children[i].text in self.CAPS_WANTED:
                found[children[i].text] = children[i + 1].text
        return found, None

    async def _negotiate_caps(self, seed_cap):
        loop = asyncio.get_event_loop()
        for _attempt in range(6):
            try:
                found, retry_after = await loop.run_in_executor(None, self._negotiate_caps_blocking, seed_cap)
            except Exception as e:
                _log(f"CAPS negotiation failed: {e}")
                return
            if found:
                self.get_texture_url = found.get("GetTexture")
                self.set_display_name_url = found.get("SetDisplayName")
                self.get_mesh_url = found.get("GetMesh2") or found.get("GetMesh") or found.get("ViewerAsset")
                _log(f"capabilities: GetTexture={bool(self.get_texture_url)} GetMesh={bool(self.get_mesh_url)} SetDisplayName={bool(self.set_display_name_url)}")
                return
            if retry_after is None:
                _log("CAPS negotiation: sim answered 200 but offered none of the requested capabilities")
                return
            _log(f"CAPS 503 retry after {retry_after}s (attempt {_attempt+1}/6)")
            await asyncio.sleep(retry_after)
        _log("CAPS negotiation gave up after repeated retries")

    def _set_display_name_blocking(self, cap_url, old_name, new_name):
        # Mirrors LLViewerDisplayName::set (indra/newview/llviewerdisplayname.cpp):
        # POST {"display_name": [old, new]} to the SetDisplayName capability.
        # The People API wants both values to apply the change; the sim answers
        # this POST with just a status (any real success/failure detail comes
        # back later over the event queue, which this bridge doesn't poll --
        # not needed for the change to actually take effect for other viewers).
        esc = saxutils.escape
        body = (
            '<?xml version="1.0" encoding="UTF-8"?><llsd><map>'
            '<key>display_name</key><array>'
            f'<string>{esc(old_name)}</string><string>{esc(new_name)}</string>'
            '</array></map></llsd>'
        ).encode()
        host = cap_url.split("://", 1)[1]
        hostname, _, rest = host.partition(":")
        port_str, _, path = rest.partition("/")
        port = int(port_str) if port_str else 80
        conn = http.client.HTTPConnection(hostname, port, timeout=15)
        conn.request("POST", "/" + path, body=body, headers={"Content-Type": "application/llsd+xml"})
        resp = conn.getresponse()
        data = resp.read()
        status = resp.status
        conn.close()
        return status, data

    async def set_display_name(self, new_name):
        if not self.set_display_name_url:
            _log(f"set_display_name '{new_name}' failed: grid has no SetDisplayName capability")
            await self.to_browser({"type": "display_name_result", "ok": False,
                                    "message": "This grid doesn't support display names."})
            return
        old_name = self.display_name or f"{self.first_name} {self.last_name}"
        loop = asyncio.get_event_loop()
        try:
            status, data = await loop.run_in_executor(
                None, self._set_display_name_blocking, self.set_display_name_url, old_name, new_name)
        except Exception as e:
            _log(f"set_display_name '{new_name}' request failed: {e}")
            await self.to_browser({"type": "display_name_result", "ok": False, "message": str(e)})
            return
        ok = 200 <= status < 300
        _log(f"set_display_name '{old_name}' -> '{new_name}': HTTP {status}")
        if ok:
            self.display_name = new_name
        await self.to_browser({"type": "display_name_result", "ok": ok,
                                "message": "" if ok else f"sim returned HTTP {status}"})

    async def _handshake(self):
        _log(f"handshake UseCircuitCode->{self.sim_host} circuit {self.circuit_code}")
        body = struct.pack("<I", self.circuit_code) + uuid_to_bytes(self.session_id) + uuid_to_bytes(self.agent_id)
        await self.send("UseCircuitCode", body, reliable=True)
        await asyncio.sleep(0.2)
        body = uuid_to_bytes(self.agent_id) + uuid_to_bytes(self.session_id) + struct.pack("<I", self.circuit_code)
        await self.send("CompleteAgentMovement", body, reliable=True)
        _log("handshake CompleteAgentMovement sent")

    # ---------------- outgoing browser -> sim ----------------
    async def send_chat(self, message, channel=0):
        _log(f"chat out ch={channel} '{message[:80]}' agent {self.agent_id[:8] if self.agent_id else '?'}")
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
        cx, cy, cz = self.cam_pos if getattr(self, "cam_pos", None) else (0.0, 0.0, 0.0)
        body += struct.pack("<fff", cx, cy, cz)      # CameraCenter
        body += struct.pack("<fff", cam_at_x, cam_at_y, 0.0)  # CameraAtAxis
        body += struct.pack("<fff", cam_at_y, -cam_at_x, 0.0)  # CameraLeftAxis
        body += struct.pack("<fff", 0.0, 0.0, 1.0)      # CameraUpAxis
        # Feeds ScenePresence.DrawDistance, which gates ObjectsCullingByDistance
        # (off by default, but not guaranteed) -- keep it well past the
        # client's own fog/render distance so a region with culling enabled
        # doesn't silently shrink the world to less than what's on screen.
        body += struct.pack("<f", 512.0)                 # Far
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
        _log(f"touch localId={local_id} agent {self.agent_id[:8] if self.agent_id else '?'}")
        agent = uuid_to_bytes(self.agent_id) + uuid_to_bytes(self.session_id)
        grab_body = agent + struct.pack("<I", local_id) + struct.pack("<fff", 0, 0, 0)
        grab_body += struct.pack("<B", 0)  # 0 SurfaceInfo blocks
        await self.send("ObjectGrab", grab_body, reliable=True)
        await asyncio.sleep(0.15)
        degrab_body = agent + struct.pack("<I", local_id)
        degrab_body += struct.pack("<B", 0)
        await self.send("ObjectDeGrab", degrab_body, reliable=True)
        _log(f"touch done localId={local_id}")

    async def send_sit(self, target_full_id):
        _log(f"sit request target {target_full_id}")
        agent = uuid_to_bytes(self.agent_id) + uuid_to_bytes(self.session_id)
        body = agent + uuid_to_bytes(target_full_id) + struct.pack("<fff", 0, 0, 0)
        await self.send("AgentRequestSit", body, reliable=True)
        await asyncio.sleep(0.1)
        await self.send("AgentSit", agent, reliable=True)
        _log("sit AgentSit sent")

    async def send_stand(self):
        _log(f"stand agent {self.agent_id[:8] if self.agent_id else '?'}")
        self.keys |= CTRL_STAND_UP
        await self.send_agent_update()
        self.keys &= ~CTRL_STAND_UP

    async def send_request_object_properties(self, target_full_id):
        _log(f"request object properties {target_full_id}")
        if not self.alive or not self.agent_id or not self.sock:
            return
        agent = uuid_to_bytes(self.agent_id) + uuid_to_bytes(self.session_id)
        body = agent + struct.pack("<I", 0) + uuid_to_bytes(target_full_id)
        await self.send("RequestObjectPropertiesFamily", body, reliable=False)

    async def logout(self):
        _log(f"logout agent {self.agent_id[:8] if self.agent_id else '?'} alive={self.alive}")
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
            elif name == "LayerData":
                self._handle_layer_data(data, pos)
            elif name == "ObjectPropertiesFamily":
                self._handle_object_properties_family(data, pos)
            elif name == "ObjectProperties":
                self._handle_object_properties(data, pos)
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
        fname = from_name.rstrip(b"\x00").decode("utf-8", "replace")
        mtxt = message.rstrip(b"\x00").decode("utf-8", "replace")
        _log(f"chat in from={fname} src={source_id[:8]} msg='{mtxt[:120]}'")
        asyncio.ensure_future(self.to_browser({
            "type": "chat",
            "from": fname,
            "sourceId": source_id,
            "message": mtxt,
        }))

    def _handle_movement_complete(self, data, pos):
        pos += 16 + 16  # AgentID, SessionID
        x, y, z = struct.unpack_from("<fff", data, pos)
        _log(f"movement complete pos=({x:.1f},{y:.1f},{z:.1f})")
        self.cam_pos = [x, y, z]
        asyncio.ensure_future(self.to_browser({"type": "self_pos", "pos": [x, y, z]}))

    def _handle_layer_data(self, data, pos):
        layer_type = data[pos]; pos += 1
        blob, pos = self._read_variable(data, pos, 2)
        if layer_type not in (LAND_LAYER_CODE, AURORA_LAND_LAYER_CODE):
            return  # wind/cloud/water layers: not terrain, skip for now
        b_large = layer_type == AURORA_LAND_LAYER_CODE
        reader = _BitReader(blob)
        reader.read_field(16)  # group stride -- unused, we lay out our own grid
        patch_size = reader.read_field(8)
        reader.read_field(8)  # group layer_type -- redundant with LayerID.Type
        if patch_size not in (16, 32):
            _log(f"terrain: unsupported patch_size {patch_size}, skipping")
            return
        decopy, dequant, icos = _get_patch_tables(patch_size)
        n_patches = 0
        while True:
            ph = _decode_patch_header(reader, b_large)
            if ph is None:
                break
            coeffs = _decode_patch_coeffs(reader, patch_size, ph["wbits"])
            block = _idct_patch(coeffs, patch_size, decopy, dequant, icos)
            heights = _finalize_heights(block, ph)
            n_patches += 1
            asyncio.ensure_future(self.to_browser({
                "type": "terrain_patch",
                "pi": ph["pi"], "pj": ph["pj"], "size": patch_size,
                "heights": heights,
            }))
        if n_patches:
            _log(f"terrain: decoded {n_patches} patch(es), size={patch_size}")

    def _handle_region_handshake(self, data, pos):
        pos += 4  # RegionFlags
        pos += 1  # SimAccess
        sim_name, pos = self._read_variable(data, pos, 1)
        pos += 16  # SimOwner
        pos += 1  # IsEstateManager (BOOL, 1 byte)
        water_height = struct.unpack_from("<f", data, pos)[0]
        sname = sim_name.rstrip(b"\x00").decode("utf-8", "replace")
        _log(f"region handshake sim='{sname}' water={water_height:.1f}")
        asyncio.ensure_future(self.to_browser({
            "type": "region",
            "simName": sname,
            "waterHeight": water_height,
        }))
        agent = uuid_to_bytes(self.agent_id) + uuid_to_bytes(self.session_id)
        asyncio.ensure_future(self.send("RegionHandshakeReply", agent + struct.pack("<I", 0), reliable=True))

        # Send AgentThrottle so the simulator allocates bandwidth to the Land/terrain queue
        agent_bytes = agent + struct.pack("<I", self.circuit_code)
        gen = struct.pack("<I", 0)
        # 7 floats in BPS: Resend, Land, Wind, Cloud, Task, Texture, Asset
        throttles = struct.pack("<fffffff", 150000.0, 150000.0, 20000.0, 20000.0, 400000.0, 400000.0, 200000.0)
        throttle_block = gen + bytes([len(throttles)]) + throttles
        asyncio.ensure_future(self.send("AgentThrottle", agent_bytes + throttle_block, reliable=True))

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
        _log(f"avatar tex {avatar_id[:8]} isSelf={avatar_id==self.agent_id} head={face_uuid(TEX_HEAD_BAKED)}")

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

    # --- helpers for particles (legacy 86-byte PSBlock) ---
    @staticmethod
    def _read_fixed(buf, p, int_bits, frac_bits, signed):
        total = int_bits + frac_bits + (1 if signed else 0)
        if total <= 8:
            raw = buf[p]; p += 1
        elif total <= 16:
            raw = struct.unpack_from("<H", buf, p)[0]; p += 2
        else:
            raw = struct.unpack_from("<I", buf, p)[0]; p += 4
        val = raw / float(1 << frac_bits)
        if signed:
            val -= float(1 << int_bits)
        return val, p

    @staticmethod
    def _parse_legacy_ps_block(block):
        """Parse legacy 86-byte particle system block (System 68 + Part 18).
        Returns dict with friendly fields or None if CRC==0 / parse fails."""
        if len(block) != 86:
            # also try new format with leading syssize headers; unwrap if possible
            if len(block) > 86 and len(block) >= 4:
                # new format: S32 syssize + system + S32 partsize + part; try legacy fallback
                try:
                    syssize = struct.unpack_from("<i", block, 0)[0]
                    if syssize == 68 and len(block) >= 4 + 68 + 4:
                        # reconstruct legacy block from system+part sections
                        sys_part = block[4:4+68] + block[4+68+4:4+68+4+18]
                        if len(sys_part) == 86:
                            return Session._parse_legacy_ps_block(sys_part)
                except Exception:
                    pass
            return None
        try:
            p = 0
            crc = struct.unpack_from("<I", block, p)[0]; p += 4
            if crc == 0:
                return None
            flags = struct.unpack_from("<I", block, p)[0]; p += 4
            pattern = block[p]; p += 1
            max_age, p = Session._read_fixed(block, p, 8, 8, False)
            start_age, p = Session._read_fixed(block, p, 8, 8, False)
            inner_angle, p = Session._read_fixed(block, p, 3, 5, False)
            outer_angle, p = Session._read_fixed(block, p, 3, 5, False)
            burst_rate, p = Session._read_fixed(block, p, 8, 8, False)
            burst_radius, p = Session._read_fixed(block, p, 8, 8, False)
            burst_speed_min, p = Session._read_fixed(block, p, 8, 8, False)
            burst_speed_max, p = Session._read_fixed(block, p, 8, 8, False)
            burst_count = block[p]; p += 1
            ang_vel = []
            for _ in range(3):
                v, p = Session._read_fixed(block, p, 8, 7, True)
                ang_vel.append(v)
            accel = []
            for _ in range(3):
                v, p = Session._read_fixed(block, p, 8, 7, True)
                accel.append(v)
            part_image_id = bytes_to_uuid(block[p:p+16]); p += 16
            target_id = bytes_to_uuid(block[p:p+16]); p += 16
            part_flags = struct.unpack_from("<I", block, p)[0]; p += 4
            part_max_age, p = Session._read_fixed(block, p, 8, 8, False)
            start_color = [block[p]/255.0, block[p+1]/255.0, block[p+2]/255.0, block[p+3]/255.0]; p += 4
            end_color = [block[p]/255.0, block[p+1]/255.0, block[p+2]/255.0, block[p+3]/255.0]; p += 4
            start_scale_x, p = Session._read_fixed(block, p, 3, 5, False)
            start_scale_y, p = Session._read_fixed(block, p, 3, 5, False)
            end_scale_x, p = Session._read_fixed(block, p, 3, 5, False)
            end_scale_y, p = Session._read_fixed(block, p, 3, 5, False)
            # Map to friendly web params
            return {
                "crc": crc,
                "flags": flags,
                "pattern": pattern,
                "maxAge": max_age,
                "startAge": start_age,
                "innerAngle": inner_angle,
                "outerAngle": outer_angle,
                "burstRate": burst_rate,
                "burstRadius": burst_radius,
                "burstSpeedMin": burst_speed_min,
                "burstSpeedMax": burst_speed_max,
                "burstPartCount": burst_count,
                "angularVelocity": ang_vel,
                "accel": accel,
                "partImageId": None if part_image_id == ZERO_UUID_STR else part_image_id,
                "textureId": None if part_image_id == ZERO_UUID_STR else part_image_id,
                "targetId": None if target_id == ZERO_UUID_STR else target_id,
                "partFlags": part_flags,
                "partMaxAge": part_max_age,
                "startColor": start_color,
                "endColor": end_color,
                "startScale": [start_scale_x, start_scale_y],
                "endScale": [end_scale_x, end_scale_y],
            }
        except Exception:
            return None

    @staticmethod
    def _shape_from_path_profile(path_curve, profile_curve):
        """Basic-prim shape hint from raw PathCurve/ProfileCurve bytes, per the
        real constants in indra/llmath/llvolume.h: profile low nibble is
        CIRCLE=0x00, SQUARE=0x01, ISOTRI/EQUALTRI/RIGHTTRI=0x02-0x04,
        CIRCLE_HALF=0x05; path (ignoring the 0x80 flexible flag) is LINE=0x10
        for straight-extruded prims, CIRCLE/CIRCLE2=0x20/0x21/0x30 for the
        swept-round shapes (sphere/torus/tube/ring), or CIRCLE2=0x40 for cone/pyramid."""
        ptype = profile_curve & 0x0F
        path_base = path_curve & 0x7F
        if path_base == 0x10:  # LINE: straight-extruded prims
            if ptype == 0x00:
                return "cylinder"
            if ptype in (0x02, 0x03, 0x04):
                return "prism"
            if ptype == 0x05:
                return "cylinder_hemi"
            return "box"  # 0x01 SQUARE (box)
        if path_base in (0x20, 0x21, 0x30):  # CIRCLE-ish: swept-round prims
            if ptype == 0x00:
                return "sphere"
            if ptype == 0x01:
                return "tube"
            if ptype in (0x02, 0x03, 0x04):
                return "ring"
            if ptype == 0x05:
                return "sphere_hemi"
            return "sphere"
        if path_base == 0x40:  # CIRCLE2: conical sweeps
            if ptype == 0x00:
                return "cone"
            if ptype == 0x01:
                return "pyramid"
            if ptype in (0x02, 0x03, 0x04):
                return "tetrahedron"
            if ptype == 0x05:
                return "cone_hemi"
            return "cone"
        return "box"

    @staticmethod
    def _shape_from_pcode(pcode):
        pcode_map = {
            1: "box",          # LL_PCODE_CUBE
            2: "prism",        # LL_PCODE_PRISM
            3: "tetrahedron",  # LL_PCODE_TETRAHEDRON
            4: "pyramid",      # LL_PCODE_PYRAMID
            5: "cylinder",     # LL_PCODE_CYLINDER
            6: "cone",         # LL_PCODE_CONE
            7: "sphere",       # LL_PCODE_SPHERE
            8: "torus",        # LL_PCODE_TORUS
            0x15: "cylinder_hemi",
            0x16: "cone_hemi",
            0x17: "sphere_hemi",
            0x18: "torus",
            0x5F: "grass",     # LL_PCODE_LEGACY_GRASS
            0x6F: "tree",      # LL_PCODE_TREE_NEW
            0x9F: "rock",      # LL_PCODE_LEGACY_ROCK
            0xFF: "tree",      # LL_PCODE_LEGACY_TREE
        }
        return pcode_map.get(pcode)

    @staticmethod
    def _parse_name_values(nv_blob):
        """Parse indra NameValue lines: <Name> <Type> <Class> <SendTo> <Data>."""
        if not nv_blob:
            return {}
        text = nv_blob.rstrip(b"\x00").decode("utf-8", "replace")
        res = {}
        for line in text.split("\n"):
            parts = line.split(" ", 4)
            if len(parts) >= 5:
                res[parts[0]] = parts[4].strip()
        return res

    @staticmethod
    def _parse_avatar_name(nv_blob):
        """Avatar objects (unlike generic prims) carry FirstName/LastName in
        their NameValue field, one 'name type class sendto value' record per
        line -- see the format comment atop indra/llmessage/llnamevalue.cpp
        ("AvatarCharacter STRING RW DSV male1") and getNVPair("FirstName")/
        ("LastName") in llvoavatar.cpp. Returns (first, last) or (None, None)."""
        nvs = Session._parse_name_values(nv_blob)
        return nvs.get("FirstName"), nvs.get("LastName")

    def _handle_object_properties_family(self, data, pos):
        try:
            request_flags = struct.unpack_from("<I", data, pos)[0]; pos += 4
            object_id = bytes_to_uuid(data[pos:pos + 16]); pos += 16
            owner_id = bytes_to_uuid(data[pos:pos + 16]); pos += 16
            group_id = bytes_to_uuid(data[pos:pos + 16]); pos += 16
            pos += 20  # BaseMask, OwnerMask, GroupMask, EveryoneMask, NextOwnerMask
            ownership_cost = struct.unpack_from("<i", data, pos)[0]; pos += 4
            sale_type = data[pos]; pos += 1
            sale_price = struct.unpack_from("<i", data, pos)[0]; pos += 4
            category = struct.unpack_from("<I", data, pos)[0]; pos += 4
            last_owner_id = bytes_to_uuid(data[pos:pos + 16]); pos += 16
            name_raw, pos = self._read_variable(data, pos, 1)
            desc_raw, pos = self._read_variable(data, pos, 1)
            name = name_raw.rstrip(b"\x00").decode("utf-8", "replace").strip()
            desc = desc_raw.rstrip(b"\x00").decode("utf-8", "replace").strip()
            self._send_to_browser({
                "type": "object_properties",
                "fullId": object_id,
                "name": name,
                "desc": desc,
            })
        except Exception as e:
            _log(f"Error handling ObjectPropertiesFamily: {e}")

    def _handle_object_properties(self, data, pos):
        try:
            num_objects = data[pos]; pos += 1
            for _ in range(num_objects):
                object_id = bytes_to_uuid(data[pos:pos + 16]); pos += 16
                creator_id = bytes_to_uuid(data[pos:pos + 16]); pos += 16
                owner_id = bytes_to_uuid(data[pos:pos + 16]); pos += 16
                group_id = bytes_to_uuid(data[pos:pos + 16]); pos += 16
                pos += 8  # CreationDate
                pos += 20  # BaseMask, OwnerMask, GroupMask, EveryoneMask, NextOwnerMask
                pos += 1 + 4 + 4  # AggregatePerms, AggregatePermTextures, AggregatePermTexturesOwner
                pos += 1  # OwnershipCost
                pos += 1 + 4 + 4  # SaleType, SalePrice, Category
                pos += 16  # LastOwnerID
                name_raw, pos = self._read_variable(data, pos, 1)
                desc_raw, pos = self._read_variable(data, pos, 1)
                touch_raw, pos = self._read_variable(data, pos, 1)
                sit_raw, pos = self._read_variable(data, pos, 1)
                name = name_raw.rstrip(b"\x00").decode("utf-8", "replace").strip()
                desc = desc_raw.rstrip(b"\x00").decode("utf-8", "replace").strip()
                touch_name = touch_raw.rstrip(b"\x00").decode("utf-8", "replace").strip()
                sit_name = sit_raw.rstrip(b"\x00").decode("utf-8", "replace").strip()
                self._send_to_browser({
                    "type": "object_properties",
                    "fullId": object_id,
                    "name": name,
                    "desc": desc,
                    "touchName": touch_name,
                    "sitName": sit_name,
                })
        except Exception as e:
            _log(f"Error handling ObjectProperties: {e}")

    @staticmethod
    def _extract_texture_ids(te_blob, max_faces=32):
        """Return list of per-face texture UUID strs from a TextureEntry blob."""
        if not te_blob or len(te_blob) < 16:
            return []
        faces = Session._unpack_te_uuid_field(te_blob, max_faces)
        if faces is None:
            return []
        out = []
        for b in faces:
            u = bytes_to_uuid(b)
            out.append(None if u == ZERO_UUID_STR else u)
        # trim trailing Nones for compactness but keep at least 1 if all None
        while out and out[-1] is None:
            out.pop()
        return out

    def _handle_object_update_compressed(self, data, pos):
        pos += 8 + 2  # RegionHandle(U64) + TimeDilation(U16)
        num_objects = data[pos]; pos += 1
        _log(f"ObjectUpdateCompressed {num_objects} objs")
        for _ in range(num_objects):
            flags_unused = struct.unpack_from("<I", data, pos)[0]; pos += 4  # UpdateFlags
            blob, pos = self._read_variable(data, pos, 2)
            try:
                obj = self._parse_compressed_blob(blob)
            except Exception as e:
                _log(f"compressed parse error: {e}")
                continue
            if obj:
                self.objects[obj["localId"]] = obj
                asyncio.ensure_future(self.to_browser({"type": "object", **obj}))

    def _parse_compressed_blob(self, b):
        """Parse one 100+-byte record from an ObjectUpdateCompressed message.
        Unpacks flags, scale, pos, rot, then delegates trailing variable blocks
        to _extract_compressed_extras for TE/particle/parent data."""
        if len(b) < 56:
            return None
        p = 0
        update_flags = struct.unpack_from("<I", b, p)[0]; p += 4
        full_id = bytes_to_uuid(b[p:p + 16]); p += 16
        local_id = struct.unpack_from("<I", b, p)[0]; p += 4
        pcode = b[p]; p += 1
        pos_mode = b[p]; p += 1
        pos_raw = struct.unpack_from("<fff", b, p); p += 12
        vel_raw = struct.unpack_from("<fff", b, p); p += 12
        rot_raw = struct.unpack_from("<fff", b, p); p += 12
        rot = self._quat_from_vec3(*rot_raw)
        scale_raw = struct.unpack_from("<fff", b, p); p += 12
        # Default shape from pcode
        shape = self._shape_from_pcode(pcode)
        obj = {
            "fullId": full_id, "localId": local_id, "pcode": pcode,
            "scale": list(scale_raw), "pos": list(pos_raw), "rot": rot,
            "isAvatar": pcode == PCODE_AVATAR,
            "isSelf": full_id == self.agent_id,
            "shape": shape,
        }
        try:
            extras = self._extract_compressed_extras(b, p)
            obj["parentId"] = extras.get("parentId", 0)
            obj["textureId"] = extras.get("textureId")
            obj["textureIds"] = extras.get("textureIds", [])
            if extras.get("particle"):
                obj["particle"] = extras["particle"]
            if extras.get("sculptId"):
                obj["sculptId"] = extras.get("sculptId")
                obj["sculptType"] = extras.get("sculptType")
                obj["sculptFlags"] = extras.get("sculptFlags")
            if extras.get("light"):
                obj["light"] = extras["light"]
            if extras.get("flexible"):
                obj["flexible"] = extras["flexible"]
            if extras.get("isMesh"):
                obj["isMesh"] = extras["isMesh"]
            if extras.get("volumeParams"):
                obj["volumeParams"] = extras["volumeParams"]
            # propagate shape hint if present
            if extras.get("shape"):
                obj["shape"] = extras["shape"]
            elif shape:
                obj["shape"] = shape
            if extras.get("firstName") or extras.get("lastName"):
                obj["firstName"] = extras["firstName"]
                obj["lastName"] = extras["lastName"]
            if extras.get("name"):
                obj["name"] = extras["name"]
            if extras.get("title"):
                obj["title"] = extras["title"]
            if extras.get("text"):
                obj["text"] = extras["text"]
        except Exception:
            obj["textureId"] = None
            obj["textureIds"] = []
        return obj

    def _extract_compressed_extras(self, b, p):
        """Returns dict with parentId, textureId, textureIds, particle, shape, sculptId, light, flex, name, title, text."""
        try:
            if p + 4 > len(b):
                return {"parentId": 0, "textureId": None, "textureIds": [], "particle": None, "shape": None}
            p += 4  # SpecialCode (flags bitfield)
            flags = struct.unpack_from("<I", b, p - 4)[0]
            if p + 16 > len(b):
                return {"parentId": 0, "textureId": None, "textureIds": [], "particle": None, "shape": None}
            p += 16  # Owner UUID
            parent_id = 0
            if flags & 0x80:
                if p + 12 > len(b): return {"parentId": parent_id, "textureId": None, "textureIds": [], "particle": None, "shape": None}
                p += 12  # Omega (vec3)
            if flags & 0x20:
                if p + 4 > len(b): return {"parentId": parent_id, "textureId": None, "textureIds": [], "particle": None, "shape": None}
                parent_id = struct.unpack_from("<I", b, p)[0]
                p += 4  # ParentID
            is_tree = bool(flags & 0x2)
            if flags & 0x2:
                if p + 1 > len(b): return {"parentId": parent_id, "textureId": None, "textureIds": [], "particle": None, "shape": "tree"}
                p += 1  # TreeData
            elif flags & 0x1:
                if p + 8 > len(b): return {"parentId": parent_id, "textureId": None, "textureIds": [], "particle": None, "shape": None}
                p += 4  # redundant ScratchPadSize field on the wire
                n = struct.unpack_from("<I", b, p)[0]; p += 4
                if p + n > len(b): return {"parentId": parent_id, "textureId": None, "textureIds": [], "particle": None, "shape": None}
                p += n
            text = None
            if flags & 0x4:
                try:
                    text_raw, p = self._read_cstring(b, p)  # hover Text
                    t_str = text_raw.decode("utf-8", "replace").strip()
                    if t_str:
                        text = t_str
                except Exception:
                    return {"parentId": parent_id, "textureId": None, "textureIds": [], "particle": None, "shape": None}
                if p + 4 > len(b): return {"parentId": parent_id, "textureId": None, "textureIds": [], "particle": None, "shape": None}
                p += 4  # Color4U
            if flags & 0x200:
                try:
                    _, p = self._read_cstring(b, p)  # MediaURL
                except Exception:
                    return {"parentId": parent_id, "textureId": None, "textureIds": [], "particle": None, "shape": None}
            particle = None
            if flags & 0x8:
                # legacy particle system block (fixed 86 bytes)
                if p + 86 <= len(b):
                    try:
                        block = b[p:p+86]
                        particle = self._parse_legacy_ps_block(block)
                    except Exception:
                        particle = None
                    p += 86
                else:
                    # truncated particle block — skip what we can
                    p = len(b)
            shape = "tree" if is_tree else None
            sculpt_id = None
            sculpt_type = 0
            sculpt_flags = 0
            is_mesh = False
            light = None
            flexible = None
            if p >= len(b):
                return {"parentId": parent_id, "textureId": None, "textureIds": [], "particle": particle, "shape": shape, "text": text}
            num_params = b[p]; p += 1
            for _ in range(num_params):
                if p + 6 > len(b): break
                param_type = struct.unpack_from("<H", b, p)[0]; p += 2
                n = struct.unpack_from("<I", b, p)[0]; p += 4
                if p + n > len(b): break
                try:
                    if param_type == 0x30 and n >= 17:  # PARAMS_SCULPT: 16 bytes UUID + 1 byte type
                        sculpt_id = bytes_to_uuid(b[p : p + 16])
                        sculpt_type = b[p + 16] & 0x07
                        sculpt_flags = b[p + 16] & 0xF8
                        if sculpt_type in (5, 6):  # LL_SCULPT_TYPE_MESH / GLTF
                            shape = "mesh"
                            is_mesh = True
                        elif sculpt_id and sculpt_id != ZERO_UUID_STR:
                            shape = "sculpt"
                        elif sculpt_type == 4:
                            shape = "cylinder"
                        elif sculpt_type == 2:
                            shape = "torus"
                        elif sculpt_type == 3:
                            shape = "prism"
                        elif sculpt_type == 1:
                            shape = "sphere"
                    elif param_type == 0x20 and n >= 16:  # PARAMS_LIGHT
                        lr, lg, lb, _ = b[p], b[p+1], b[p+2], b[p+3]
                        lrad = struct.unpack_from("<f", b, p + 4)[0]
                        lcut = struct.unpack_from("<f", b, p + 8)[0]
                        lfall = struct.unpack_from("<f", b, p + 12)[0]
                        light = {"color": [lr / 255.0, lg / 255.0, lb / 255.0], "radius": lrad, "cutoff": lcut, "falloff": lfall}
                    elif param_type == 0x10 and n >= 4:  # PARAMS_FLEXIBLE
                        ftens = (b[p] & 0x7F) / 10.0
                        fdrag = (b[p + 1] & 0x7F) / 10.0
                        fgrav = b[p + 2] / 10.0 - 10.0
                        fwind = b[p + 3] / 10.0
                        flexible = {"tension": ftens, "drag": fdrag, "gravity": fgrav, "wind": fwind}
                    elif param_type in (0x53, 0x60, 0x70):  # PARAMS_MESH / PARAMS_EXTENDED_MESH
                        shape = "mesh"
                        is_mesh = True
                except Exception:
                    pass
                p += n
            if flags & 0x10:
                if p + 25 > len(b): return {"parentId": parent_id, "textureId": None, "textureIds": [], "particle": particle, "shape": shape, "text": text}
                p += 16 + 4 + 1 + 4  # SoundUUID, Gain, SoundFlags, SoundRadius
            first_name = last_name = obj_name = obj_title = None
            if flags & 0x100:
                try:
                    nv, p = self._read_cstring(b, p)  # NameValue
                    nvs = self._parse_name_values(nv)
                    first_name = nvs.get("FirstName")
                    last_name = nvs.get("LastName")
                    obj_name = nvs.get("AttachName") or nvs.get("Name")
                    obj_title = nvs.get("Title")
                except Exception:
                    return {"parentId": parent_id, "textureId": None, "textureIds": [], "particle": particle, "shape": shape, "text": text}
            volume_params = None
            if p + 23 <= len(b):
                path_curve = b[p]
                profile_curve = b[p + 16]
                if shape is None:
                    shape = self._shape_from_path_profile(path_curve, profile_curve)
                p_beg = struct.unpack_from("<H", b, p + 1)[0] * 0.00002
                p_end = struct.unpack_from("<H", b, p + 3)[0] * 0.00002
                p_scalex = b[p + 5] * 0.01
                p_scaley = b[p + 6] * 0.01
                p_twist = struct.unpack_from("<b", b, p + 9)[0]
                prof_beg = struct.unpack_from("<H", b, p + 17)[0] * 0.00002
                prof_end = struct.unpack_from("<H", b, p + 19)[0] * 0.00002
                prof_hollow = struct.unpack_from("<H", b, p + 21)[0] * 0.00002
                volume_params = {
                    "pathCurve": path_curve, "profileCurve": profile_curve,
                    "pathBegin": p_beg, "pathEnd": p_end,
                    "pathScaleX": p_scalex, "pathScaleY": p_scaley,
                    "pathTwist": p_twist,
                    "profileBegin": prof_beg, "profileEnd": prof_end,
                    "profileHollow": prof_hollow,
                }
                p += 23
            else:
                return {"parentId": parent_id, "textureId": None, "textureIds": [], "particle": particle, "shape": shape, "text": text}
            if p + 4 > len(b):
                return {"parentId": parent_id, "textureId": None, "textureIds": [], "particle": particle, "shape": shape, "text": text}
            te_len = struct.unpack_from("<I", b, p)[0]; p += 4
            if te_len < 16 or p + te_len > len(b):
                return {"parentId": parent_id, "textureId": None, "textureIds": [], "particle": particle, "shape": shape, "text": text}
            texture_blob = b[p:p+te_len]
            texture_ids = self._extract_texture_ids(texture_blob, 32)
            texture_id = bytes_to_uuid(texture_blob[0:16]) if te_len >= 16 else None
            if texture_id == ZERO_UUID_STR:
                texture_id = texture_ids[0] if texture_ids else None
            return {
                "parentId": parent_id, "textureId": texture_id, "textureIds": texture_ids,
                "particle": particle, "shape": shape,
                "sculptId": sculpt_id, "sculptType": sculpt_type, "sculptFlags": sculpt_flags,
                "isMesh": is_mesh, "light": light, "flexible": flexible, "volumeParams": volume_params,
                "firstName": first_name, "lastName": last_name, "name": obj_name, "title": obj_title, "text": text
            }
        except Exception as e:
            print(f"[bridge] _extract_compressed_extras truncated: {e}")
            return {"parentId": 0, "textureId": None, "textureIds": [], "particle": None, "shape": None}

    @staticmethod
    def _read_cstring(b, p):
        try:
            end = b.index(b"\x00", p)
        except ValueError:
            return b[p:], len(b)
        return b[p:end], end + 1

    def _handle_object_update_full(self, data, pos):
        pos += 8 + 2
        num_objects = data[pos]; pos += 1
        _log(f"ObjectUpdate full {num_objects} objs")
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
            path_curve = data[pos]; profile_curve = data[pos+1]
            shape = self._shape_from_pcode(pcode) or self._shape_from_path_profile(path_curve, profile_curve)
            p_beg = struct.unpack_from("<H", data, pos + 2)[0] * 0.00002
            p_end = struct.unpack_from("<H", data, pos + 4)[0] * 0.00002
            p_scalex = data[pos + 6] * 0.01
            p_scaley = data[pos + 7] * 0.01
            prof_beg = struct.unpack_from("<H", data, pos + 17)[0] * 0.00002
            prof_end = struct.unpack_from("<H", data, pos + 19)[0] * 0.00002
            prof_hollow = struct.unpack_from("<H", data, pos + 21)[0] * 0.00002
            volume_params = {
                "pathCurve": path_curve, "profileCurve": profile_curve,
                "pathBegin": p_beg, "pathEnd": p_end,
                "pathScaleX": p_scalex, "pathScaleY": p_scaley,
                "profileBegin": prof_beg, "profileEnd": prof_end,
                "profileHollow": prof_hollow,
            }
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
            sculpt_id = None
            sculpt_type = 0
            sculpt_flags = 0
            is_mesh = False
            light = None
            flexible = None
            if _ep:
                try:
                    ep_p = 0
                    ep_count = _ep[0]
                    ep_p = 1
                    for _ in range(ep_count):
                        if ep_p+6 > len(_ep): break
                        ptype = struct.unpack_from("<H", _ep, ep_p)[0]; ep_p+=2
                        sz = struct.unpack_from("<I", _ep, ep_p)[0]; ep_p+=4
                        if ptype == 0x30 and sz >= 17:
                            sculpt_id = bytes_to_uuid(_ep[ep_p : ep_p + 16])
                            sculpt_type = _ep[ep_p + 16] & 0x07
                            sculpt_flags = _ep[ep_p + 16] & 0xF8
                            if sculpt_type in (5, 6):
                                shape = "mesh"
                                is_mesh = True
                            elif sculpt_id and sculpt_id != ZERO_UUID_STR:
                                shape = "sculpt"
                            elif sculpt_type == 4:
                                shape = "cylinder"
                            elif sculpt_type == 2:
                                shape = "torus"
                            elif sculpt_type == 3:
                                shape = "prism"
                            elif sculpt_type == 1:
                                shape = "sphere"
                        elif ptype == 0x20 and sz >= 16:
                            lr, lg, lb, _ = _ep[ep_p], _ep[ep_p+1], _ep[ep_p+2], _ep[ep_p+3]
                            lrad = struct.unpack_from("<f", _ep, ep_p + 4)[0]
                            lcut = struct.unpack_from("<f", _ep, ep_p + 8)[0]
                            lfall = struct.unpack_from("<f", _ep, ep_p + 12)[0]
                            light = {"color": [lr / 255.0, lg / 255.0, lb / 255.0], "radius": lrad, "cutoff": lcut, "falloff": lfall}
                        elif ptype == 0x10 and sz >= 4:
                            ftens = (_ep[ep_p] & 0x7F) / 10.0
                            fdrag = (_ep[ep_p + 1] & 0x7F) / 10.0
                            fgrav = _ep[ep_p + 2] / 10.0 - 10.0
                            fwind = _ep[ep_p + 3] / 10.0
                            flexible = {"tension": ftens, "drag": fdrag, "gravity": fgrav, "wind": fwind}
                        elif ptype in (0x53, 0x60, 0x70):
                            shape = "mesh"
                            is_mesh = True
                        ep_p += sz
                except Exception:
                    pass
            pos += 16 + 16 + 4 + 1 + 4  # Sound, OwnerID, Gain, Flags, Radius
            pos += 1 + 12 + 12  # JointType, JointPivot, JointAxisOrAnchor
            position, rot = [0, 0, 0], [0, 0, 0, 1]
            n = len(objdata)
            if n in (60, 76):
                off = 16 if n == 76 else 0
                position = list(struct.unpack_from("<fff", objdata, off))
                rv = struct.unpack_from("<fff", objdata, off + 36)
                rot = self._quat_from_vec3(*rv)
            particle = None
            if len(_ps) >= 86:
                try:
                    particle = self._parse_legacy_ps_block(_ps[:86])
                except Exception:
                    pass
            texture_ids = self._extract_texture_ids(_te, 32) if _te else []
            texture_id = bytes_to_uuid(_te[0:16]) if len(_te) >= 16 else None
            if texture_id == ZERO_UUID_STR:
                texture_id = texture_ids[0] if texture_ids else None
            obj = {
                "fullId": full_id, "localId": local_id, "pcode": pcode,
                "scale": scale, "pos": position, "rot": rot,
                "isAvatar": pcode == PCODE_AVATAR,
                "isSelf": full_id == self.agent_id,
                "parentId": parent_id,
                "shape": shape,
                "textureId": texture_id,
                "textureIds": texture_ids,
                "particle": particle,
                "sculptId": sculpt_id,
                "sculptType": sculpt_type,
                "sculptFlags": sculpt_flags,
                "isMesh": is_mesh,
                "light": light,
                "flexible": flexible,
                "volumeParams": volume_params,
            }
            if len(_tx) > 0:
                txt = _tx.rstrip(b"\x00").decode("utf-8", "replace").strip()
                if txt:
                    obj["text"] = txt
            if len(_nv) > 0:
                nvs = self._parse_name_values(_nv)
                if obj["isAvatar"]:
                    first = nvs.get("FirstName")
                    last = nvs.get("LastName")
                    if first or last:
                        obj["firstName"] = first
                        obj["lastName"] = last
                else:
                    if nvs.get("Title"): obj["title"] = nvs["Title"]
                    if nvs.get("AttachName"): obj["name"] = nvs["AttachName"]
                    elif nvs.get("Name"): obj["name"] = nvs["Name"]
            elif obj["isAvatar"]:
                first, last = self._parse_avatar_name(_nv)
                if first or last:
                    obj["firstName"] = first
                    obj["lastName"] = last
            # Avatars (and any object new/edited within the last 5min, or
            # physical/attached/mesh) arrive here rather than over
            # ObjectUpdateCompressed -- see SceneObjectGroup.IsViewerCachable
            # on the sim side -- so this is the common case for anything
            # actively in view, not a rare fallback.
            if not obj["isAvatar"] and len(_te) >= 16:
                obj["textureId"] = bytes_to_uuid(_te[0:16])
                obj["textureIds"] = self._extract_texture_ids(_te, 32)
            # particle system in PSBlock variable
            if len(_ps) > 0:
                particle = self._parse_legacy_ps_block(_ps) if len(_ps) == 86 else None
                # for variable new-format PSBlock, try generic parse by extracting first 86 if larger
                if particle is None and len(_ps) >= 86:
                    particle = self._parse_legacy_ps_block(_ps[:86])
                if particle is None and len(_ps) > 0:
                    # fallback: generic flag so frontend still shows something
                    particle = {"hasParticles": True, "rawLen": len(_ps)}
                if particle:
                    obj["particle"] = particle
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
            _log(f"kill object localId={local_id}")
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
    # URL paths are always '/'-separated regardless of host OS, so normalize
    # with posixpath (not os.path, which would use '\' on Windows and break
    # both the "" -> index.html fallback and the join below).
    clean = posixpath.normpath("/" + path.split("?", 1)[0]).lstrip("/")
    if clean == "":
        clean = "index.html"
    full = os.path.join(WEB_DIR, *clean.split("/"))
    if (not os.path.abspath(full).startswith(WEB_DIR)
            or not os.path.isfile(full)
            or full.endswith(".py")):
        body = b"404 Not Found"
        writer.write(b"HTTP/1.1 404 Not Found\r\nContent-Length: %d\r\nConnection: close\r\n\r\n" % len(body) + body)
        await writer.drain()
        return
    with open(full, "rb") as f:
        body = f.read()
    # Browsers reject <script type="module"> and dynamic import() unless the
    # response has a JS MIME type; mimetypes.guess_type() is registry-driven
    # on Windows and some machines have .js mapped to text/plain, which fails
    # module loading silently (no console error, script body just never runs).
    if full.endswith((".js", ".mjs")):
        ctype = "text/javascript"
    else:
        ctype = mimetypes.guess_type(full)[0] or "application/octet-stream"
    header = (
        f"HTTP/1.1 200 OK\r\nContent-Type: {ctype}\r\n"
        f"Cache-Control: no-store\r\n"
        f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n"
    ).encode()
    writer.write(header + body)
    await writer.drain()


def _fetch_and_decode_texture(get_texture_url, texture_id):
    parsed = urllib.parse.urlsplit(get_texture_url)
    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    conn = http.client.HTTPConnection(parsed.hostname, port, timeout=20)
    conn.request("GET", f"{parsed.path}?texture_id={texture_id}")
    resp = conn.getresponse()
    raw = resp.read()
    conn.close()
    if resp.status != 200:
        raise RuntimeError(f"GetTexture returned {resp.status}")
    # See the module docstring: this grid's J2K textures can carry more
    # components than Pillow's own reader supports, so decode via
    # imagecodecs/OpenJPEG directly and keep only the leading RGB(A) planes.
    arr = imagecodecs.jpeg2k_decode(raw)
    if arr.ndim == 2:
        im = Image.fromarray(arr, "L").convert("RGBA")
    else:
        n = arr.shape[2]
        if n >= 4:
            im = Image.fromarray(arr[:, :, :4], "RGBA")
        elif n == 3:
            im = Image.fromarray(arr[:, :, :3], "RGB").convert("RGBA")
        else:
            im = Image.fromarray(arr[:, :, 0], "L").convert("RGBA")
    out = io.BytesIO()
    im.save(out, format="PNG")
    return out.getvalue()


def _vec_coords(val, default):
    if val is None:
        return default
    if isinstance(val, (list, tuple)):
        return [float(x) for x in val]
    if isinstance(val, dict):
        return [float(val.get("x", default[0])), float(val.get("y", default[1])), float(val.get("z", default[2]))]
    return default


def _vec2_coords(val, default):
    if val is None:
        return default
    if isinstance(val, (list, tuple)):
        return [float(x) for x in val]
    if isinstance(val, dict):
        return [float(val.get("x", default[0])), float(val.get("y", default[1]))]
    return default


def _decode_mesh_asset(raw_bytes):
    if not raw_bytes:
        return None

    # Handle top-level compression if present
    try:
        if raw_bytes[:2] == b"\x1f\x8b":
            raw_bytes = gzip.decompress(raw_bytes)
        elif raw_bytes[:2] in (b"\x78\x9c", b"\x78\x01", b"\x78\xda", b"\x78\x5e"):
            raw_bytes = zlib.decompress(raw_bytes)
    except Exception:
        pass

    bio = io.BytesIO(raw_bytes)
    parsed_header = None
    header_len = 0
    try:
        parsed_header = llsd.parse(bio)
        header_len = bio.tell()
    except Exception:
        bio.seek(0)
        try:
            parsed_header = llsd.parse_binary_nohdr(bio)
            header_len = bio.tell()
        except Exception as e:
            _log(f"mesh header parse error: {e}")
            return None

    if not isinstance(parsed_header, dict):
        return None

    # Extract highest available LOD slice
    lod_model = None
    for lod_key in ("high_lod", "medium_lod", "low_lod", "lowest_lod", "lod"):
        if lod_key in parsed_header:
            val = parsed_header[lod_key]
            if isinstance(val, dict) and "size" in val:
                offset = int(val.get("offset", 0))
                size = int(val.get("size", 0))
                if size > 0:
                    slice_data = raw_bytes[header_len + offset : header_len + offset + size]
                    decomp = None
                    for wbits in (15 + 32, -15):
                        try:
                            decomp = zlib.decompress(slice_data, wbits)
                            break
                        except Exception:
                            pass
                    if decomp is None:
                        decomp = slice_data
                    try:
                        lod_model = llsd.parse(decomp)
                    except Exception:
                        try:
                            lod_model = llsd.parse_binary_nohdr(decomp)
                        except Exception:
                            lod_model = None
                    if lod_model:
                        break
            elif isinstance(val, (list, dict)):
                lod_model = val
                break

    if not lod_model:
        return None
    if isinstance(lod_model, dict):
        lod_model = [lod_model]
    if not isinstance(lod_model, list):
        return None

    faces_out = []
    for face in lod_model:
        if not isinstance(face, dict):
            continue
        pos_raw = face.get("Position")
        if not pos_raw:
            continue
        pos_bytes = bytes(pos_raw)
        if len(pos_bytes) < 6:
            continue
        idx_raw = face.get("TriangleList")
        if not idx_raw:
            continue
        idx_bytes = bytes(idx_raw)

        min_pos = _vec_coords(face.get("PositionDomain", {}).get("Min") if isinstance(face.get("PositionDomain"), dict) else None, [-0.5, -0.5, -0.5])
        max_pos = _vec_coords(face.get("PositionDomain", {}).get("Max") if isinstance(face.get("PositionDomain"), dict) else None, [0.5, 0.5, 0.5])
        rx = float(max_pos[0] - min_pos[0])
        ry = float(max_pos[1] - min_pos[1])
        rz = float(max_pos[2] - min_pos[2])

        min_tc = _vec2_coords(face.get("TexCoord0Domain", {}).get("Min") if isinstance(face.get("TexCoord0Domain"), dict) else None, [0.0, 0.0])
        max_tc = _vec2_coords(face.get("TexCoord0Domain", {}).get("Max") if isinstance(face.get("TexCoord0Domain"), dict) else None, [1.0, 1.0])
        ru = float(max_tc[0] - min_tc[0])
        rv = float(max_tc[1] - min_tc[1])

        num_verts = len(pos_bytes) // 6
        u16_pos = struct.unpack(f"<{num_verts * 3}H", pos_bytes[:num_verts * 6])

        # Three.js coordinates: SL (x, y, z) -> Three.js (x, z, -y)
        positions = []
        for i in range(num_verts):
            vx = (u16_pos[i * 3 + 0] / 65535.0) * rx + min_pos[0]
            vy = (u16_pos[i * 3 + 1] / 65535.0) * ry + min_pos[1]
            vz = (u16_pos[i * 3 + 2] / 65535.0) * rz + min_pos[2]
            positions.extend([round(vx, 5), round(vz, 5), round(-vy, 5)])

        num_indices = len(idx_bytes) // 2
        indices = list(struct.unpack(f"<{num_indices}H", idx_bytes[:num_indices * 2]))

        normals = []
        norm_raw = face.get("Normal")
        if norm_raw:
            norm_bytes = bytes(norm_raw)
            num_norms = len(norm_bytes) // 6
            u16_norm = struct.unpack(f"<{num_norms * 3}H", norm_bytes[:num_norms * 6])
            for i in range(min(num_norms, num_verts)):
                nx = (u16_norm[i * 3 + 0] / 65535.0) * 2.0 - 1.0
                ny = (u16_norm[i * 3 + 1] / 65535.0) * 2.0 - 1.0
                nz = (u16_norm[i * 3 + 2] / 65535.0) * 2.0 - 1.0
                normals.extend([round(nx, 4), round(nz, 4), round(-ny, 4)])

        uvs = []
        tc_raw = face.get("TexCoord0")
        if tc_raw:
            tc_bytes = bytes(tc_raw)
            num_tcs = len(tc_bytes) // 4
            u16_tc = struct.unpack(f"<{num_tcs * 2}H", tc_bytes[:num_tcs * 4])
            for i in range(min(num_tcs, num_verts)):
                u = (u16_tc[i * 2 + 0] / 65535.0) * ru + min_tc[0]
                v = (u16_tc[i * 2 + 1] / 65535.0) * rv + min_tc[1]
                uvs.extend([round(u, 5), round(v, 5)])

        faces_out.append({
            "positions": positions,
            "indices": indices,
            "normals": normals,
            "uvs": uvs
        })

    return {"faces": faces_out}


def _fetch_and_decode_mesh(session, mesh_id):
    urls_to_try = []
    if getattr(session, "get_mesh_url", None):
        urls_to_try.append((session.get_mesh_url, f"?mesh_id={mesh_id}", True))
    if getattr(session, "get_texture_url", None):
        urls_to_try.append((session.get_texture_url, f"?texture_id={mesh_id}", False))
        urls_to_try.append((session.get_texture_url, f"?mesh_id={mesh_id}", False))

    last_err = None
    for base_url, query, is_mesh_cap in urls_to_try:
        try:
            parsed = urllib.parse.urlsplit(base_url)
            port = parsed.port or (443 if parsed.scheme == "https" else 80)
            conn = http.client.HTTPConnection(parsed.hostname, port, timeout=20)
            conn.request("GET", f"{parsed.path}{query}")
            resp = conn.getresponse()
            raw = resp.read()
            conn.close()
            if resp.status == 200:
                decoded = _decode_mesh_asset(raw)
                if decoded and decoded.get("faces"):
                    return json.dumps(decoded).encode("utf-8")
                elif is_mesh_cap:
                    _log(f"GetMesh 200 returned invalid/unsupported mesh data ({len(raw)} bytes) for {mesh_id[:8]}")
                    break
        except Exception as e:
            last_err = e
            continue
    raise RuntimeError(f"Mesh fetch failed across endpoints: {last_err}")


async def serve_mesh(mesh_id, writer):
    json_bytes = MESH_JSON_CACHE.get(mesh_id)
    if json_bytes is None:
        session = LAST_LOGGED_IN_SESSION
        if not session or (not getattr(session, "get_mesh_url", None) and not getattr(session, "get_texture_url", None)):
            _log(f"mesh miss {mesh_id[:8]} no GetMesh/GetTexture CAP yet -> 503")
            writer.write(b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            await writer.drain()
            return

        loop = asyncio.get_event_loop()
        future = IN_FLIGHT_MESHES.get(mesh_id)
        if future is None:
            future = loop.create_future()
            IN_FLIGHT_MESHES[mesh_id] = future
            async def _do_mesh_fetch():
                try:
                    _log(f"mesh fetch {mesh_id[:8]}...")
                    data = await asyncio.wait_for(
                        loop.run_in_executor(MESH_EXECUTOR, _fetch_and_decode_mesh, session, mesh_id),
                        TEXTURE_FETCH_TIMEOUT,
                    )
                    MESH_JSON_CACHE[mesh_id] = data
                    _log(f"mesh ok {mesh_id[:8]} {len(data)} bytes")
                    if not future.done():
                        future.set_result(data)
                except Exception as ex:
                    if not future.done():
                        future.set_exception(ex)
                finally:
                    IN_FLIGHT_MESHES.pop(mesh_id, None)
            asyncio.create_task(_do_mesh_fetch())

        try:
            json_bytes = await future
        except asyncio.TimeoutError:
            _log(f"mesh fetch timed out for {mesh_id}")
            writer.write(b"HTTP/1.1 504 Gateway Timeout\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            await writer.drain()
            return
        except Exception as e:
            _log(f"mesh fetch failed for {mesh_id}: {e}")
            writer.write(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            await writer.drain()
            return
    else:
        _log(f"mesh cache hit {mesh_id[:8]}")
    header = (
        f"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
        f"Cache-Control: max-age=86400\r\nContent-Length: {len(json_bytes)}\r\nConnection: close\r\n\r\n"
    ).encode()
    writer.write(header + json_bytes)
    await writer.drain()


async def serve_texture(texture_id, writer):
    png = TEXTURE_PNG_CACHE.get(texture_id)
    if png is None:
        session = LAST_LOGGED_IN_SESSION
        if not session or not session.get_texture_url:
            _log(f"texture miss {texture_id[:8]} no CAPS yet -> 503")
            writer.write(b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            await writer.drain()
            return

        loop = asyncio.get_event_loop()
        future = IN_FLIGHT_TEXTURES.get(texture_id)
        if future is None:
            future = loop.create_future()
            IN_FLIGHT_TEXTURES[texture_id] = future
            async def _do_tex_fetch():
                try:
                    _log(f"texture fetch {texture_id[:8]}...")
                    data = await asyncio.wait_for(
                        loop.run_in_executor(TEXTURE_EXECUTOR, _fetch_and_decode_texture, session.get_texture_url, texture_id),
                        TEXTURE_FETCH_TIMEOUT,
                    )
                    TEXTURE_PNG_CACHE[texture_id] = data
                    _log(f"texture ok {texture_id[:8]} {len(data)} bytes")
                    if not future.done():
                        future.set_result(data)
                except Exception as ex:
                    if not future.done():
                        future.set_exception(ex)
                finally:
                    IN_FLIGHT_TEXTURES.pop(texture_id, None)
            asyncio.create_task(_do_tex_fetch())

        try:
            png = await future
        except asyncio.TimeoutError:
            _log(f"texture fetch timed out for {texture_id} (leaked worker thread, not retried)")
            writer.write(b"HTTP/1.1 504 Gateway Timeout\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            await writer.drain()
            return
        except Exception as e:
            _log(f"texture fetch failed for {texture_id}: {e}")
            writer.write(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            await writer.drain()
            return
    else:
        _log(f"texture cache hit {texture_id[:8]}")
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
    try:
        req = await read_http_request(reader)
        if req is None:
            try:
                writer.close()
            except Exception:
                pass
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
                elif clean_path.startswith("/mesh/"):
                    mesh_id = clean_path[len("/mesh/"):]
                    try:
                        mesh_id = str(uuidlib.UUID(mesh_id))
                    except ValueError:
                        writer.write(b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                        await writer.drain()
                    else:
                        await serve_mesh(mesh_id, writer)
                else:
                    await serve_static(path, writer)
            finally:
                try:
                    writer.close()
                except Exception:
                    pass
            return
        if not await ws_handshake(headers, writer):
            try:
                writer.close()
            except Exception:
                pass
            return
        await handle_ws_client(reader, writer)
    except (ConnectionResetError, BrokenPipeError, asyncio.IncompleteReadError):
        pass
    except Exception as e:
        _log(f"handle_conn unhandled error: {e}")


async def handle_ws_client(reader, writer):
    ws = WSConn(writer)
    peer = writer.get_extra_info('peername')
    _log(f"browser connected {peer}")
    loop = asyncio.get_event_loop()
    session = Session(ws, loop)
    try:
        while True:
            msg = await ws_recv(reader)
            if msg is None:
                _log("browser ws close")
                break
            try:
                cmd = json.loads(msg)
            except json.JSONDecodeError:
                _log(f"ws recv invalid json: {msg[:120]}")
                continue
            _log(f"ws recv type={cmd.get('type')} from {peer}")
            try:
                await dispatch(session, cmd)
            except Exception as e:
                _log(f"dispatch error for {cmd.get('type')}: {e}")
                await session.to_browser({"type": "error", "message": str(e)})
    except (asyncio.IncompleteReadError, ConnectionResetError) as e:
        _log(f"browser disconnected (net error): {e}")
    finally:
        await session.logout()
        writer.close()
        _log(f"browser disconnected {peer}")


async def dispatch(session: Session, cmd: dict):
    t = cmd.get("type")
    if t == "login":
        _log(f"dispatch login {cmd.get('first')} {cmd.get('last')} @ {cmd.get('loginUri')}")
        reg = cmd.get("region", "").strip()
        start_type = cmd.get("startType", "custom")
        if start_type == "home":
            start_val = "home"
        elif start_type == "custom" and reg:
            sx = float(cmd.get("startX", 128))
            sy = float(cmd.get("startY", 128))
            sz = float(cmd.get("startZ", 25))
            start_val = f"uri:{reg}&{sx:.0f}&{sy:.0f}&{sz:.0f}"
        else:
            start_val = "last"
        await session.do_login(cmd["loginUri"], cmd["first"], cmd["last"], cmd["passwd"], start_val)
    elif t == "chat":
        _log(f"dispatch chat '{cmd.get('message','')[:40]}'")
        await session.send_chat(cmd.get("message", ""), cmd.get("channel", 0))
    elif t == "set_display_name":
        name = (cmd.get("name") or "").strip()
        if name:
            _log(f"dispatch set_display_name '{name}'")
            await session.set_display_name(name)
    elif t == "move":
        session.keys = int(cmd.get("keys", 0))
        session.yaw = float(cmd.get("yaw", 0.0))
        cp = cmd.get("cameraPos")
        if cp and len(cp) == 3:
            session.cam_pos = [float(cp[0]), float(cp[1]), float(cp[2])]
    elif t == "touch":
        _log(f"dispatch touch {cmd.get('localId')}")
        await session.send_touch(int(cmd["localId"]))
    elif t == "sit":
        _log(f"dispatch sit {cmd.get('fullId')}")
        await session.send_sit(cmd["fullId"])
    elif t == "stand":
        _log("dispatch stand")
        await session.send_stand()
    elif t == "request_object_properties":
        full_id = cmd.get("fullId")
        if full_id:
            await session.send_request_object_properties(full_id)


async def main():
    servers = []
    for p in (PORT,):
        try:
            s = await asyncio.start_server(handle_conn, "0.0.0.0", p)
            servers.append(s)
            _log(f"serving page + websocket on http://0.0.0.0:{p}/")
        except Exception as e:
            _log(f"could not bind port {p}: {e}")
    if not servers:
        _log("fatal: no ports could be bound")
        return
    await asyncio.gather(*(s.serve_forever() for s in servers))


if __name__ == "__main__":
    asyncio.run(main())
