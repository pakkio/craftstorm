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

MCP is disabled by default. To expose POST /mcp, start with a strong token:
MCP_TOKEN='replace-with-a-secret' python3 web/bridge.py
"""
import admin_console
import asyncio
import base64
import concurrent.futures
import hashlib
import hmac
import http.client
import io
import ipaddress
import json
import math
import mimetypes
import os
import posixpath
import socket
import ssl
import struct
import re
import urllib.parse
import urllib.request
import uuid as uuidlib
import xml.etree.ElementTree as ET
import xml.sax.saxutils as saxutils
import zipfile
import zlib
from collections import OrderedDict

import shutil
import subprocess
import tempfile

from PIL import Image, PngImagePlugin
import imagecodecs
import numpy as np
import time
import datetime
import gzip
import llsd
try:                       # C versions of the hottest byte-level functions (make build-fast)
    import csfast
except ImportError:
    csfast = None
try:                       # several times faster than json for the per-user object stream
    import orjson
except ImportError:        # optional: the stdlib path below produces equivalent JSON
    orjson = None

def _log(msg):
    # stdout only. This used to *also* append to /tmp/bridge.log, which is the
    # very file the launch command already pipes stdout into
    # (`python3 bridge.py 2>&1 | tee -a /tmp/bridge.log`) -- so every line was
    # written twice, by two independent writers appending to one file. Where
    # the log goes is the launcher's business; redirect stdout to move it.
    ts = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    print(f"[{ts}] {msg}", flush=True)

def _jdumps(obj):
    """Compact JSON as bytes. orjson when available; any value it rejects
    (ints past 64 bits, non-string keys) falls back to the stdlib encoder."""
    if orjson is not None:
        try:
            return orjson.dumps(obj)
        except TypeError:
            pass
    return json.dumps(obj, separators=(",", ":")).encode("utf-8")


# One log line per object-update datagram was ~90% of all log output under
# load and a measurable share of CPU; set CRAFTSTORM_LOG_PACKETS=1 to get it back.
LOG_PACKETS = os.environ.get("CRAFTSTORM_LOG_PACKETS", "0") == "1"

WEB_DIR = os.path.dirname(os.path.abspath(__file__))
PORT = int(os.environ.get("BRIDGE_PORT", "8088"))  # single port for both the static page and the WebSocket
BIND_HOST = os.environ.get("BRIDGE_HOST", "0.0.0.0")  # cluster.py shards bind 127.0.0.1 behind the front
# Optional HTTPS listener (same page + WebSocket, as wss://). Browsers only
# grant the microphone -- i.e. voice -- to a secure origin, so a remote
# viewer needs this. Enabled when both files are set, e.g. the host's
# Let's Encrypt pair:
#   BRIDGE_TLS_CERT=/etc/letsencrypt/live/<host>/fullchain.pem
#   BRIDGE_TLS_KEY=/etc/letsencrypt/live/<host>/privkey.pem
# then open https://<host>:8443/ (BRIDGE_TLS_PORT overrides the port).
# Several host names: comma-separated, cert and key lists in the same order;
# the certificate whose names match the browser's SNI is served, the first
# one otherwise.
TLS_CERT = os.environ.get("BRIDGE_TLS_CERT", "")
TLS_KEY = os.environ.get("BRIDGE_TLS_KEY", "")
TLS_PAIRS = [(c.strip(), k.strip()) for c, k in zip(TLS_CERT.split(","), TLS_KEY.split(",")) if c.strip() and k.strip()]
TLS_PORT = int(os.environ.get("BRIDGE_TLS_PORT", "8443"))

# --------------------------------------------------------------------------
# On-disk caches (the viewer equivalent is indra/newview/llvocache.cpp).
#
# Everything below used to live only in this process, so every restart paid the
# full cost again: ~11k RequestMultipleObjects ids and a JPEG2000 decode per
# texture. Both are keyed so that stale entries can never be served:
#   textures - by UUID, under a format version, because the encoder's output
#              changed (512px cap, JPEG when opaque) and older files would
#              otherwise be served forever;
#   objects  - by grid host + region name, and each entry carries the CRC the
#              sim announced. Local ids and CRCs are only meaningful within one
#              region session, so after a region restart the CRCs simply stop
#              matching and every object falls back to a normal request.
# --------------------------------------------------------------------------
CACHE_DIR = os.path.expanduser(os.environ.get("CRAFTSTORM_CACHE_DIR", "~/.craftstorm-cache"))
# Texture budget. 512 was still ~1MB of VRAM per texture once decoded (RGBA),
# and a busy region holds several hundred of them. The cap is part of the cache
# key so changing it cannot serve images encoded at the previous size.
# 256px is fine for surfaces but destroys sign lettering, which is exactly the
# content that has to stay readable; 512 keeps text legible and is still ~13x
# smaller than the original full-resolution PNG output.
MAX_TEXTURE_EDGE = int(os.environ.get("CRAFTSTORM_TEXTURE_SIZE", "512"))
JPEG_QUALITY = int(os.environ.get("CRAFTSTORM_TEXTURE_QUALITY", "88"))
# v3: alpha PNGs carry the cutout marker (see _alpha_is_mask). v2 entries are
# migrated on first read instead of refetched (_texture_cache_load).
TEXTURE_CACHE_VERSION = f"v3-{MAX_TEXTURE_EDGE}q{JPEG_QUALITY}"
TEXTURE_CACHE_PREV_DIR = os.path.join(CACHE_DIR, "textures", f"v2-{MAX_TEXTURE_EDGE}q{JPEG_QUALITY}")
MESH_CACHE_VERSION = "v3"     # bump whenever _decode_mesh_asset's output changes (v3: joint overrides)
ANIM_CACHE_VERSION = "v1"      # bump whenever _decode_anim_asset's output changes
TEXTURE_CACHE_DIR = os.path.join(CACHE_DIR, "textures", TEXTURE_CACHE_VERSION)
MESH_CACHE_DIR = os.path.join(CACHE_DIR, "meshes", MESH_CACHE_VERSION)
ANIM_CACHE_DIR = os.path.join(CACHE_DIR, "anims", ANIM_CACHE_VERSION)
MATERIAL_CACHE_DIR = os.path.join(CACHE_DIR, "materials", "v1")   # decoded glTF materials, served at /material/<id>
SOUND_CACHE_DIR = os.path.join(CACHE_DIR, "sounds")   # raw Ogg assets, served at /sound/<id>
# Bump when the decoding of anything stored in an object entry changes: cached
# entries are replayed verbatim and are never re-parsed, so a decoder fix would
# otherwise keep serving values produced by the old, wrong parser.
OBJECT_CACHE_VERSION = "v8"     # v3: animated (animesh) flag; v4: attached sound; v5: animesh flag also from compressed updates; v6: media on a prim (mediaUrl); v7: textureAnim from compressed updates; v8: PBR materials (pbr, pbrOv)
OBJECT_CACHE_DIR = os.path.join(CACHE_DIR, "objects", OBJECT_CACHE_VERSION)
OBJECT_CACHE_SAVE_INTERVAL = 60.0
CACHE_MAX_AGE_DAYS = float(os.environ.get("CRAFTSTORM_CACHE_MAX_AGE_DAYS", "7"))


def _tmp_path(path):
    """A temp name no other writer can share: pid alone is not enough, since
    several threads (one per session saving a busy region) write the same file."""
    return f"{path}.{os.getpid()}.{uuidlib.uuid4().hex[:8]}.tmp"


def _cache_touch(path):
    """Mark an entry as used.

    Eviction is by last *use*, not creation, so a texture that is still being
    looked at every day must never age out. atime is unreliable (relatime and
    noatime mounts both lie about it), so refresh mtime explicitly on each hit
    and treat mtime as the last-used stamp everywhere.
    """
    try:
        os.utime(path, None)
    except OSError:
        pass


def _cache_sweep():
    """Delete cache entries untouched for CACHE_MAX_AGE_DAYS. Returns (files, bytes)."""
    if CACHE_MAX_AGE_DAYS <= 0:
        return 0, 0
    cutoff = time.time() - CACHE_MAX_AGE_DAYS * 86400
    removed = freed = 0
    for root in (TEXTURE_CACHE_DIR, MESH_CACHE_DIR, OBJECT_CACHE_DIR, ANIM_CACHE_DIR, SOUND_CACHE_DIR, MATERIAL_CACHE_DIR,
                 MEDIA_SNAPSHOT_DIR):
        for dirpath, _dirnames, filenames in os.walk(root):
            for name in filenames:
                path = os.path.join(dirpath, name)
                try:
                    st = os.stat(path)
                    if st.st_mtime >= cutoff:
                        continue
                    size = st.st_size
                    os.remove(path)
                except OSError:
                    continue
                removed += 1
                freed += size
        # Leave the tree tidy: drop shard directories the sweep emptied.
        for dirpath, _dirnames, filenames in os.walk(root, topdown=False):
            if dirpath != root and not os.listdir(dirpath):
                try:
                    os.rmdir(dirpath)
                except OSError:
                    pass
    return removed, freed


def _texture_cache_path(texture_id, ext, variant=None):
    # Shard on the first byte so a busy grid does not build one flat directory
    # with tens of thousands of entries in it. A variant is a lower-resolution
    # or WebP/sculpt encoding, stored next to the full-size entry as
    # <id>.<edge><format>.<ext>; None is the full-size "auto" encoding.
    tag = f".{variant[0]}{variant[1]}" if variant else ""
    return os.path.join(TEXTURE_CACHE_DIR, texture_id[:2], f"{texture_id}{tag}.{ext}")


def _texture_variant(edge, format):
    """None for the full-size auto encoding, else the (edge, format) key."""
    return None if (edge == MAX_TEXTURE_EDGE and format == "auto") else (edge, format)


def _texture_cache_load(texture_id, variant=None):
    for ext in (("jpg", "png", "webp") if variant else ("jpg", "png")):
        path = _texture_cache_path(texture_id, ext, variant)
        try:
            with open(path, "rb") as f:
                data = f.read()
        except OSError:
            continue
        _cache_touch(path)
        return data
    return None if variant else _texture_cache_migrate(texture_id)


def _texture_cache_migrate(texture_id):
    """Carry a v2 entry into v3: JPEGs unchanged, PNGs re-marked if cutout.

    The v2 PNG is already downscaled, so a cutout whose seam LANCZOS softened
    past the tolerance stays a blend -- exactly what v2 served. Refetching
    every cached texture from the grid instead would be far costlier.
    """
    for ext in ("jpg", "png"):
        old = os.path.join(TEXTURE_CACHE_PREV_DIR, texture_id[:2], f"{texture_id}.{ext}")
        try:
            with open(old, "rb") as f:
                data = f.read()
        except OSError:
            continue
        if ext == "png":
            try:
                im = Image.open(io.BytesIO(data))
                im.load()
                if im.mode == "RGBA" and _alpha_is_mask(im.getchannel("A")):
                    info = PngImagePlugin.PngInfo()
                    info.add_text(PNG_ALPHA_MASK_KEY, "mask")
                    out = io.BytesIO()
                    im.save(out, format="PNG", optimize=True, pnginfo=info)
                    data = out.getvalue()
            except Exception:
                pass   # serve the old bytes; worst case it stays a blend
        _texture_cache_store(texture_id, data)
        try:
            os.remove(old)
        except OSError:
            pass
        return data
    return None


def _texture_cache_store(texture_id, data, variant=None):
    ext = "png" if data[:4] == b"\x89PNG" else "webp" if data[8:12] == b"WEBP" else "jpg"
    path = _texture_cache_path(texture_id, ext, variant)
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        # Write-then-rename so a crash mid-write cannot leave a truncated image
        # that would be served as valid on the next run.
        tmp = _tmp_path(path)
        with open(tmp, "wb") as f:
            f.write(data)
        os.replace(tmp, path)
    except OSError as e:
        _log(f"texture cache write failed for {texture_id[:8]}: {e}")


def _mesh_cache_path(mesh_id):
    return os.path.join(MESH_CACHE_DIR, mesh_id[:2], f"{mesh_id}.json.gz")


def _mesh_cache_load(mesh_id):
    path = _mesh_cache_path(mesh_id)
    try:
        with gzip.open(path, "rb") as f:
            data = f.read()
    except (OSError, EOFError):
        return None
    _cache_touch(path)
    return data


def _mesh_cache_store(mesh_id, data):
    path = _mesh_cache_path(mesh_id)
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = _tmp_path(path)
        with gzip.open(tmp, "wb", compresslevel=6) as f:
            f.write(data)
        os.replace(tmp, path)
    except OSError as e:
        _log(f"mesh cache write failed for {mesh_id[:8]}: {e}")


def _anim_cache_path(anim_id):
    return os.path.join(ANIM_CACHE_DIR, anim_id[:2], f"{anim_id}.json.gz")


def _anim_cache_load(anim_id):
    path = _anim_cache_path(anim_id)
    try:
        with gzip.open(path, "rb") as f:
            data = f.read()
    except (OSError, EOFError):
        return None
    _cache_touch(path)
    return data


def _anim_cache_store(anim_id, data):
    path = _anim_cache_path(anim_id)
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = _tmp_path(path)
        with gzip.open(tmp, "wb", compresslevel=6) as f:
            f.write(data)
        os.replace(tmp, path)
    except OSError as e:
        _log(f"anim cache write failed for {anim_id[:8]}: {e}")


def _text_color(raw):
    """llSetText colour off the wire: R, G, B and then 255 - alpha (OpenSim
    stores transparency there, the viewer flips it back). -> [r, g, b, a]
    with r, g, b 0..255 and a 0..1, or None if the bytes are missing."""
    if raw is None or len(raw) < 4:
        return None
    return [raw[0], raw[1], raw[2], round((255 - raw[3]) / 255.0, 3)]


def _parse_group_notice(message, bucket):
    """IM_GROUP_NOTICE: Message is "subject|body"; BinaryBucket is
    U8 has_attachment, U8 asset type, 16-byte group id, then the attachment
    name (zero terminated)."""
    subject, sep, body = (message or "").partition("|")
    if not sep:
        subject, body = "", message or ""
    group_id = ""
    attachment = ""
    if len(bucket) >= 18:
        group_id = bytes_to_uuid(bucket[2:18])
        if bucket[0]:
            attachment = bucket[18:].split(b"\x00", 1)[0].decode("utf-8", "replace").strip()
    return {"subject": subject.strip(), "message": body.strip(),
            "groupId": group_id, "attachment": attachment}


def _parse_buddy_list(raw):
    """Login reply "buddy-list" (array of {buddy_id, buddy_rights_has,
    buddy_rights_given}) -> {uuid: {"name": "", "online": False, ...}}."""
    out = {}
    for item in raw or []:
        if not isinstance(item, dict):
            continue
        bid = str(item.get("buddy_id") or "").strip().lower()
        if not bid:
            continue
        def _int(v):
            try:
                return int(v)
            except (TypeError, ValueError):
                return 0
        out[bid] = {"name": "", "online": False,
                    "rightsHas": _int(item.get("buddy_rights_has")),
                    "rightsGiven": _int(item.get("buddy_rights_given"))}
    return out


def _parse_agent_block_list(data, pos):
    """Online/OfflineNotification body: U8 count, then that many UUIDs."""
    out = []
    if pos >= len(data):
        return out
    n = data[pos]
    pos += 1
    for _ in range(n):
        if pos + 16 > len(data):
            break
        out.append(bytes_to_uuid(bytes(data[pos:pos + 16])))
        pos += 16
    return out


def _parse_uuid_name_reply(data, pos):
    """UUIDNameReply body: U8 count, then {ID, FirstName(var1), LastName(var1)}."""
    out = []
    if pos >= len(data):
        return out
    n = data[pos]
    pos += 1
    for _ in range(n):
        if pos + 16 > len(data):
            break
        aid = bytes_to_uuid(bytes(data[pos:pos + 16]))
        pos += 16
        parts = []
        for _k in range(2):
            if pos >= len(data):
                return out
            ln = data[pos]
            pos += 1
            parts.append(bytes(data[pos:pos + ln]).rstrip(b"\x00").decode("utf-8", "replace").strip())
            pos += ln
        out.append((aid, " ".join(p for p in parts if p)))
    return out


def _login_credential(passwd):
    """What a viewer keeps to log in again without the password: "$1$" + the
    MD5 of the password, the form Firestorm saves and every OpenSim login
    service accepts as-is (LLLoginService only hashes a passwd that does not
    already start with "$1$"). Empty password -> nothing to save."""
    if not passwd:
        return ""
    if passwd.startswith("$1$"):
        return passwd
    return "$1$" + hashlib.md5(passwd.encode("utf-8")).hexdigest()


def _object_cache_path(region_key):
    safe = "".join(c if c.isalnum() or c in "-._" else "_" for c in region_key)
    # gzip: a full region is ~20MB of JSON and the file is rewritten whenever
    # the cache is dirty, so the compression pays for itself in I/O alone.
    return os.path.join(OBJECT_CACHE_DIR, f"{safe}.json.gz")


def _object_cache_load(region_key):
    path = _object_cache_path(region_key)
    try:
        with gzip.open(path, "rt") as f:
            raw = json.load(f)
    except (OSError, ValueError, EOFError):
        return {}
    _cache_touch(path)
    out = {}
    for lid, entry in raw.items():
        try:
            out[int(lid)] = entry
        except (TypeError, ValueError):
            continue
    return out


def _object_cache_fresh(region_key, within):
    """True when the region's object-cache file was rewritten less than
    `within` seconds ago. Every session in a region holds the same objects,
    so one writer per interval is enough; without this each of N sessions
    gzipped and rewrote the whole file every minute."""
    try:
        return time.time() - os.path.getmtime(_object_cache_path(region_key)) < within
    except OSError:
        return False


def _object_cache_store(region_key, entries):
    path = _object_cache_path(region_key)
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = _tmp_path(path)
        with gzip.open(tmp, "wt", compresslevel=6) as f:
            json.dump(entries, f, separators=(",", ":"))
        os.replace(tmp, path)
    except (OSError, TypeError) as e:
        _log(f"object cache write failed for {region_key}: {e}")

LAST_LOGGED_IN_SESSION = None
# Every live WS session, so HTTP asset routes can serve the right
# capability URL per client instead of one user's URL for another user.
# LAST_LOGGED_IN_SESSION is kept as a backwards-compatible alias for the
# most recent alive session (existing tests set it directly).
ACTIVE_SESSIONS = set()


def _make_cap_conn(parsed):
    """HTTPSConnection for https URLs, HTTPConnection otherwise."""
    if (parsed.scheme or "").lower() == "https":
        return http.client.HTTPSConnection(parsed.hostname, parsed.port or 443, timeout=20)
    return http.client.HTTPConnection(parsed.hostname, parsed.port or 80, timeout=20)


def _cap_path(parsed, extra_query=""):
    """Request path preserving the capability's own query string."""
    path = parsed.path or "/"
    queries = []
    if parsed.query:
        queries.append(parsed.query)
    if extra_query:
        queries.append(extra_query.lstrip("?&"))
    if queries:
        path += "?" + "&".join(queries)
    return path


def _active_session(agent_id=None):
    """Most recent alive session, or the one matching agent_id when given."""
    if agent_id:
        try:
            aid = str(agent_id).lower()
        except Exception:
            aid = ""
        for s in list(ACTIVE_SESSIONS):
            try:
                if s and getattr(s, "alive", False) and str(getattr(s, "agent_id", "") or "").lower() == aid:
                    return s
            except Exception:
                continue
    for s in list(ACTIVE_SESSIONS):
        try:
            if s and getattr(s, "alive", False) and getattr(s, "agent_id", None):
                return s
        except Exception:
            continue
    s = LAST_LOGGED_IN_SESSION
    try:
        if s is not None and getattr(s, "alive", False) and getattr(s, "agent_id", None):
            return s
    except Exception:
        pass
    return None
# In-memory image caches. Unbounded dicts here are a slow server-side leak: a
# busy region serves thousands of distinct (texture, edge, format) variants per
# session, each up to ~1MB. LRU caps keep hot textures in RAM while old ones
# fall back to the on-disk cache / refetch path.
TEXTURE_CACHE_MAX_ENTRIES = int(os.environ.get("CRAFTSTORM_TEX_MEM_CACHE", "512"))
MESH_CACHE_MAX_ENTRIES = int(os.environ.get("CRAFTSTORM_MESH_MEM_CACHE", "256"))
TEXTURE_PNG_CACHE = OrderedDict()  # (texture uuid, edge, format) -> encoded image bytes
MESH_JSON_CACHE = OrderedDict()  # mesh uuid -> JSON bytes


def _mem_cache_get(cache, key, cap):
    try:
        value = cache.get(key)
    except Exception:
        return None
    if value is None:
        return None
    try:
        cache.move_to_end(key)
    except Exception:
        pass
    return value


def _mem_cache_put(cache, key, value, cap):
    try:
        cache[key] = value
        cache.move_to_end(key)
        while len(cache) > cap:
            cache.popitem(last=False)
    except Exception:
        pass

IN_FLIGHT_MESHES = {}    # mesh uuid -> asyncio.Future
IN_FLIGHT_MESH_GZ = {}   # cache id -> Future of the gzip bytes being prepared
ANIM_CLIP_CACHE = OrderedDict()  # anim uuid -> decoded compact clip dict
ANIM_CACHE_MAX_ENTRIES = int(os.environ.get("CRAFTSTORM_ANIM_MEM_CACHE", "128"))
IN_FLIGHT_ANIMS = {}     # anim uuid -> asyncio.Future
IN_FLIGHT_TEXTURES = {}  # texture uuid -> asyncio.Future

TEXTURE_EXECUTOR = concurrent.futures.ThreadPoolExecutor(max_workers=16, thread_name_prefix="texfetch")
MESH_EXECUTOR = concurrent.futures.ThreadPoolExecutor(max_workers=16, thread_name_prefix="meshfetch")
TEXTURE_FETCH_TIMEOUT = 25

# --------------------------------------------------------------------------
# CPU-bound decoding runs in worker processes, not threads. JPEG2000, mesh
# LLSD and .anim decoding hold the GIL, so on a thread pool a burst of decodes
# stalled the one event loop that also services every user's UDP circuit and
# WebSocket. Only bytes cross the process boundary: the fetch stays in a
# thread (it needs the Session and its caps), the decode of the fetched bytes
# runs in the pool. CRAFTSTORM_DECODE_WORKERS=0 keeps the old in-thread path.
# --------------------------------------------------------------------------
DECODE_WORKERS = int(os.environ.get("CRAFTSTORM_DECODE_WORKERS", str(max(1, min(12, (os.cpu_count() or 2) - 1)))))
_DECODE_POOL = None


def _decode_worker_init():
    import signal
    signal.signal(signal.SIGINT, signal.SIG_IGN)   # Ctrl-C belongs to the parent


def _get_decode_pool():
    global _DECODE_POOL
    if DECODE_WORKERS <= 0:
        return None
    if _DECODE_POOL is None:
        import multiprocessing
        # spawn, not fork: this process is multithreaded by now.
        _DECODE_POOL = concurrent.futures.ProcessPoolExecutor(
            max_workers=DECODE_WORKERS, mp_context=multiprocessing.get_context("spawn"),
            initializer=_decode_worker_init)
    return _DECODE_POOL


async def _run_decode(fn, *args):
    """Run a pure bytes-in/bytes-out decode in the process pool, falling back
    to a thread if the pool is disabled or broke (a worker killed by the OOM
    killer breaks the whole pool; rebuild it for the next call)."""
    global _DECODE_POOL
    loop = asyncio.get_event_loop()
    pool = _get_decode_pool()
    if pool is not None:
        try:
            return await loop.run_in_executor(pool, fn, *args)
        except concurrent.futures.process.BrokenProcessPool:
            _log("decode pool broke; rebuilding and retrying in a thread")
            _DECODE_POOL = None
            try:
                pool.shutdown(wait=False)
            except Exception:
                pass
    return await loop.run_in_executor(MESH_EXECUTOR, fn, *args)


# --------------------------------------------------------------------------
# Cross-process fetch lock. Shards (cluster.py) share the on-disk cache, so
# two of them can ask the grid for the same asset at once. An flock on one of
# LOCK_SLOTS lock files (slot = hash of the asset key, so files never pile up)
# lets the second shard wait and then find the first one's result on disk.
# flock dies with its process, so a crashed shard cannot wedge the others.
# --------------------------------------------------------------------------
LOCK_DIR = os.path.join(CACHE_DIR, "locks")
LOCK_SLOTS = 4096
LOCK_WAIT = 30.0


class _FetchLock:
    def __init__(self, key):
        self._key = key
        self._fd = None

    async def __aenter__(self):
        try:
            import fcntl
            slot = zlib.crc32(self._key.encode()) % LOCK_SLOTS
            os.makedirs(LOCK_DIR, exist_ok=True)
            fd = os.open(os.path.join(LOCK_DIR, f"{slot:04x}.lock"), os.O_CREAT | os.O_RDWR, 0o644)
        except (ImportError, OSError):
            return self                       # no flock here: just don't coordinate
        deadline = time.monotonic() + LOCK_WAIT
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                self._fd = fd
                return self
            except BlockingIOError:
                if time.monotonic() > deadline:
                    os.close(fd)              # give up waiting; fetch anyway
                    return self
                await asyncio.sleep(0.05)
            except OSError:
                os.close(fd)
                return self

    async def __aexit__(self, *exc):
        if self._fd is not None:
            os.close(self._fd)                # closing the fd drops the flock
            self._fd = None

# --------------------------------------------------------------------------
# MCP (Model Context Protocol) endpoint: POST /mcp, Streamable-HTTP style.
#
# The sim itself already serves its own MCP catalog at /mcp-craftsim on :80
# (see OpenSim/ApplicationPlugins/McpServer); this is the *bridge's* catalog:
# what this process natively knows -- login/session state, the object stream
# it holds for the browser, and the one action it can take for others (chat).
# Same Bearer token as the sim's endpoint so a single token drives both.
# Stateless: one JSON-RPC message per POST, no session ids, stdlib only like
# the rest of this file.
# --------------------------------------------------------------------------
# MCP is opt-in. There is deliberately no fallback credential: this bridge
# binds on all interfaces and MCP tools can inspect session data and send chat.
MCP_AUTH_TOKEN = os.environ.get("MCP_TOKEN")
MCP_SERVER_NAME = "craftstorm-bridge"
MCP_SERVER_VERSION = "0.4"
MCP_PROTOCOL_VERSION = "2024-11-05"
MCP_START_TIME = time.time()
MCP_MAX_BODY = 1048576  # refuse absurd POST bodies before reading them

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
    # Friends list: names and online state (message_template.msg).
    "UUIDNameRequest": (FREQ_LOW, 235),
    "UUIDNameReply": (FREQ_LOW, 236),
    "OnlineNotification": (FREQ_LOW, 322),
    "OfflineNotification": (FREQ_LOW, 323),
    "LoadURL": (FREQ_LOW, 194),           # llLoadURL from a script (e.g. after a touch)
    "ScriptDialog": (FREQ_LOW, 190),      # llDialog / llTextBox
    "ScriptDialogReply": (FREQ_LOW, 191),
    "ScriptQuestion": (FREQ_LOW, 188),    # llRequestPermissions
    "ScriptAnswerYes": (FREQ_LOW, 132),
    "AlertMessage": (FREQ_LOW, 134),
    "PacketAck": (FREQ_LOW, 0xFFFB),      # "Fixed" 0xFFFFFFFB -> low freq, low 16 bits
    "StartPingCheck": (FREQ_HIGH, 1),
    "CompletePingCheck": (FREQ_HIGH, 2),
    "ObjectUpdate": (FREQ_HIGH, 12),
    "ObjectUpdateCompressed": (FREQ_HIGH, 13),
    "ObjectUpdateCached": (FREQ_HIGH, 14),
    "ImprovedTerseObjectUpdate": (FREQ_HIGH, 15),
    "KillObject": (FREQ_HIGH, 16),
    "RequestMultipleObjects": (FREQ_MEDIUM, 3),
    "ObjectGrab": (FREQ_LOW, 117),
    "SetAlwaysRun": (FREQ_LOW, 88),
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
    "TeleportLocationRequest": (FREQ_LOW, 63),
    "TeleportLocal": (FREQ_LOW, 64),
    "StartLure": (FREQ_LOW, 70),
    "TeleportLureRequest": (FREQ_LOW, 71),
    "TeleportFailed": (FREQ_LOW, 74),
    "MapBlockRequest": (FREQ_LOW, 407),
    "MapNameRequest": (FREQ_LOW, 408),
    "MapBlockReply": (FREQ_LOW, 409),
    "ImprovedInstantMessage": (FREQ_LOW, 254),
    "AvatarAnimation": (FREQ_HIGH, 20),
    # In-world sound (llPlaySound/llTriggerSound/llLoopSound/llPreloadSound)
    "SoundTrigger": (FREQ_HIGH, 29),
    "AttachedSound": (FREQ_MEDIUM, 13),
    "AttachedSoundGainChange": (FREQ_MEDIUM, 14),
    "PreloadSound": (FREQ_MEDIUM, 15),
    "ObjectAnimation": (FREQ_HIGH, 30),
    "GenericStreamingMessage": (FREQ_HIGH, 31),   # PBR (glTF) material overrides
    "SimulatorViewerTimeMessage": (FREQ_LOW, 150),
    "RezObject": (FREQ_LOW, 293),
    "DeRezObject": (FREQ_LOW, 291),
    "RezSingleAttachmentFromInv": (FREQ_LOW, 395),
    # Object editor (ui/editor.js)
    "MultipleObjectUpdate": (FREQ_MEDIUM, 2),
    "ObjectName": (FREQ_LOW, 107),
    "ObjectDescription": (FREQ_LOW, 108),
    "ObjectSelect": (FREQ_LOW, 110),
    "ObjectDeselect": (FREQ_LOW, 111),
    "ObjectFlagUpdate": (FREQ_LOW, 94),
    "ObjectExtraParams": (FREQ_LOW, 99),
    # Object contents (task inventory) and the Xfer download that carries it
    "RequestTaskInventory": (FREQ_LOW, 289),
    "ReplyTaskInventory": (FREQ_LOW, 290),
    "RequestXfer": (FREQ_LOW, 156),
    "SendXferPacket": (FREQ_HIGH, 18),
    "ConfirmXferPacket": (FREQ_HIGH, 19),
}
NUM_TO_NAME = {}
for _name, (_freq, _num) in MSG.items():
    NUM_TO_NAME[(_freq, _num)] = _name

# Prim parameter quantisation (indra/llmath/llvolume.h)
# indra/llprimitive/object_flags.h. Only the bit we actually test, named, so it
# cannot drift back into a magic number: 0x10 was used here, which is
# FLAGS_OBJECT_ANY_OWNER -- set on essentially every object in a public region,
# so every prim read as phantom and nothing ever collided.
FLAGS_PHANTOM = 1 << 10
FLAGS_USE_PHYSICS = 1 << 0          # object_flags.h
FLAGS_TEMPORARY_ON_REZ = 1 << 29
FLAGS_SCRIPTED = 1 << 6             # object_flags.h
FLAGS_HANDLE_TOUCH = 1 << 7         # object_flags.h

CUT_QUANTA = 0.00002
SCALE_QUANTA = 0.01
SHEAR_QUANTA = 0.01
TAPER_QUANTA = 0.01
HOLLOW_QUANTA = 0.00002
REV_QUANTA = 0.015

PCODE_AVATAR = 0x2F  # LL_PCODE_LEGACY_AVATAR = 0x20 | LL_PCODE_LEGACY(15)

# ETextureIndex face slots for pre-composited ("baked") avatar textures,
# from llappearance/llavatarappearancedefines.h. A generous face count is
# used when walking the TextureEntry override chain below -- it only
# bounds how many local slots we track, not anything on the wire.
TEX_HEAD_BAKED, TEX_UPPER_BAKED, TEX_LOWER_BAKED = 8, 9, 10
TEX_EYES_BAKED, TEX_SKIRT_BAKED, TEX_HAIR_BAKED = 11, 19, 20  # Bakes-on-Mesh slots (see llavatarappearancedefines.h)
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

# PBR (glTF) materials. Method id: LLGenericStreamingMessage, METHOD_GLTF_MATERIAL_OVERRIDE.
GENERIC_STREAMING_GLTF_OVERRIDE = 16757
PBR_MAX_FACES = 45   # LLGLTFMaterialList::applyOverrideMessage


def _parse_render_materials(buf):
    """LLRenderMaterialParams: U8 count, then (U8 face, UUID) each ->
    [[face, id], ...] without null ids, or None."""
    if len(buf) < 18 or len(buf) < 1 + 17 * buf[0]:
        return None
    out = []
    for i in range(buf[0]):
        at = 1 + 17 * i
        mid = bytes_to_uuid(buf[at + 1:at + 17])
        if mid != ZERO_UUID_STR and buf[at] < PBR_MAX_FACES:
            out.append([buf[at], mid])
    return out or None

# The four grid-standard terrain textures every viewer already ships with,
# used to pre-populate LLVLComposition before any RegionHandshake arrives
# (indra/newview/llvlcomposition.cpp's constructor). Its own
# setDetailAssetID() then treats a null/zero incoming UUID as "leave this
# slot alone" (indra/newview/llvlcomposition.cpp: `if (id.isNull()) return;`)
# -- per slot, not all-or-nothing -- so an unconfigured slot keeps showing
# one of these defaults, not nothing. A region that only sets slot 0 still
# renders recognisable ground everywhere else; this bridge used to treat
# "all four zero" as "no terrain data at all" and hand the client a flat
# green placeholder instead, which is the wrong condition to check.
# indra/llcommon/indra_constants.cpp, in ASSET_COUNT / SW,SE,NW,NE order:
DEFAULT_TERRAIN_TEXTURE_IDS = (
    "0bc58228-74a0-7e83-89bc-5c23464bcec5",  # TERRAIN_DIRT_DETAIL
    "63338ede-0037-c4fd-855b-015d77112fc8",  # TERRAIN_GRASS_DETAIL
    "303cd381-8560-7579-23f1-f0a880799740",  # TERRAIN_MOUNTAIN_DETAIL
    "53a2f406-4895-1d13-d541-d2e3b86bc19c",  # TERRAIN_ROCK_DETAIL
)

# Bundled stand-ins for the four grid-standard terrain detail textures above.
# Most OpenSim installs don't carry LL's exact library content, so the real
# UUIDs 404 over GetTexture every time (confirmed against this grid) and the
# client used to paint failed slots white-then-green. These tileable
# procedurals (dirt/grass/mountain/rock roles, no proprietary bytes) ship in
# web/assets and are served straight from disk for the matching UUIDs -- so
# unlike LL's library assets they cannot 404, and every region, configured
# or not, renders a real elevation-blended ground.
TERRAIN_DETAIL_LOCAL_FILES = {
    DEFAULT_TERRAIN_TEXTURE_IDS[0]: "terrain_detail_dirt.png",
    DEFAULT_TERRAIN_TEXTURE_IDS[1]: "terrain_detail_grass.png",
    DEFAULT_TERRAIN_TEXTURE_IDS[2]: "terrain_detail_mountain.png",
    DEFAULT_TERRAIN_TEXTURE_IDS[3]: "terrain_detail_rock.png",
}
_TERRAIN_DETAIL_MEM = {}


def local_terrain_detail_bytes(texture_id):
    """PNG bytes for a default terrain detail UUID, or None for anything else."""
    name = TERRAIN_DETAIL_LOCAL_FILES.get(texture_id)
    if name is None:
        return None
    data = _TERRAIN_DETAIL_MEM.get(name)
    if data is None:
        try:
            with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "assets", name), "rb") as f:
                data = f.read()
        except OSError:
            return None
        if data[:4] != b"\x89PNG":
            return None
        _TERRAIN_DETAIL_MEM[name] = data
    return data


def uuid_to_bytes(s):
    return uuidlib.UUID(s).bytes


def attachment_id_from_state(state):
    """Recover the SL attachment point number from an ObjectUpdate's State
    byte (indra_constants.h: ATTACHMENT_ID_FROM_STATE / AGENT_ATTACH_MASK).

    An attached prim's State field isn't the point number directly -- it's
    the number's two nibbles swapped, a wire-format quirk carried over from
    when State was still doing double duty for other per-shape data (tree
    species, glow, ...) on objects that were never worn. Un-swapping gives 0
    for anything that isn't attached (ordinary State bytes don't happen to
    produce a nonzero swap for the points actually in use), and 1-38+ for a
    real attachment point (1=Chest, 2=Skull, ... per avatar_lad.xml) that
    app.js maps to a skeleton joint plus that point's own fixed offset.
    """
    return ((state & 0xF0) >> 4) | ((state & 0x0F) << 4)


def bytes_to_uuid(b):
    # Formats the hex directly: building a uuid.UUID just to print it was the
    # single hottest line when a scene's object updates were parsed.
    if len(b) != 16:
        raise ValueError("bytes is not a 16-char string")      # what uuid.UUID(bytes=) raised
    h = b.hex()
    return f"{h[:8]}-{h[8:12]}-{h[12:16]}-{h[16:20]}-{h[20:]}"


_bytes_to_uuid_py = bytes_to_uuid
if csfast is not None:
    bytes_to_uuid = csfast.bytes_to_uuid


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
    """Per-patch-size tables for _idct_patch, as numpy arrays.

    decopy_idx: (size,size) int array -- decopy_idx[row,col] is the zigzag
        scan-order slot holding the coefficient for spatial position
        (row,col), so coeffs_arr[decopy_idx] gathers a de-zigzagged block in
        one shot.
    dequant: (size,size) float array, same layout.
    idct_matrix: (size,size) float array with row 0 held at OO_SQRT2 instead
        of _build_icos's cos(0)=1 -- the standard DCT-III orthonormal
        weighting for the DC term. The 2D inverse transform is then the
        matrix product idct_matrix.T @ block @ idct_matrix (see _idct_patch).
    """
    tables = _PATCH_TABLE_CACHE.get(size)
    if tables is None:
        decopy_idx = np.array(_build_zigzag(size), dtype=np.int64).reshape(size, size)
        dequant = np.array(_build_dequantize(size), dtype=np.float64).reshape(size, size)
        idct_matrix = np.array(_build_icos(size), dtype=np.float64).reshape(size, size)
        idct_matrix[0, :] = OO_SQRT2
        tables = (decopy_idx, dequant, idct_matrix)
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


def _idct_patch(coeffs, size, decopy_idx, dequant, idct_matrix):
    """2D inverse DCT-III of one terrain patch, via numpy matmul.

    This is the same separable transform the pure-Python triple-nested-loop
    version used to compute by hand (one 1D IDCT along columns, then along
    rows) -- reformulated as two matrix products so OpenBLAS does the O(n^3)
    work in C instead of the interpreter doing it one float at a time. At
    size=32 that was ~65k Python-level float ops per patch, all synchronous
    inline work on the one asyncio thread handling every session; here it's
    two 32x32 matmuls.
    """
    coeffs_arr = np.asarray(coeffs, dtype=np.float64)
    block = coeffs_arr[decopy_idx] * dequant
    oosob = 2.0 / size
    out = oosob * (idct_matrix.T @ block @ idct_matrix)
    return out.ravel().tolist()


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
def _terse_parse_py(data, pos, count):
    """Pure-Python twin of csfast.terse_parse (the C version is the fast path).

    Reads `count` object blocks of an ImprovedTerseObjectUpdate: a 1-byte-length
    blob then a 2-byte-length TextureEntry that is skipped. Returns
    (entries, new_pos, err): an entry per object -- None where the blob was too
    short, else (local_id, x, y, z, qx, qy, qz, qw); err 0 ok, 1 ran off the end
    reading a blob length, 2 reading a TextureEntry length.
    """
    entries = []
    n_data = len(data)
    for _ in range(count):
        if pos >= n_data:
            return entries, pos, 1
        n = data[pos]; pos += 1
        blob = data[pos:pos + n]; pos += n
        if pos + 2 > n_data:
            return entries, pos, 2
        m = struct.unpack_from("<H", data, pos)[0]; pos += 2 + m
        try:
            p = 0
            local_id = struct.unpack_from("<I", blob, p)[0]; p += 4
            p += 1  # State
            agent_flag = blob[p]; p += 1
            if agent_flag:
                p += 16  # collision plane vec4
            x, y, z = struct.unpack_from("<fff", blob, p); p += 12
            p += 6  # velocity (u16*3, ignored)
            p += 6  # acceleration (u16*3, ignored)
            tx, ty, tz, tw = struct.unpack_from("<HHHH", blob, p)
        except Exception:
            entries.append(None)
            continue
        entries.append((local_id, x, y, z,
                        tx / 65535.0 * 2.0 + -1.0, ty / 65535.0 * 2.0 + -1.0,
                        tz / 65535.0 * 2.0 + -1.0, tw / 65535.0 * 2.0 + -1.0))
    return entries, pos, 0


_terse_parse = csfast.terse_parse if csfast is not None else _terse_parse_py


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
        self.is_estate_manager = False  # from RegionHandshake; gates the admin console
        self.self_local_id = None
        self.region_handle = 0     # from AgentMovementComplete; teleport needs it
        self.objects = {}  # local_id -> dict(full_id, pcode, pos, rot, scale)
        # ObjectUpdateCached bookkeeping: the sim announces static content by
        # local id + CRC only, expecting the viewer to have it on disk. This
        # bridge has no such cache, so every announcement is a miss that has
        # to be turned back into a RequestMultipleObjects. See
        # _handle_object_update_cached.
        self.object_crcs = {}        # local_id -> CRC of the data we asked for
        self._cache_miss_queue = []  # local ids waiting to be requested
        self.pbr_overrides = {}      # local_id -> {"ov": {face: override}, "fullId"}
        self._cache_miss_sent = {}   # local_id -> monotonic time of last request
        self._cache_miss_task = None
        # Objects known to the bridge but withheld from the browser because
        # they are out of draw distance. Measured arrival order from the sim is
        # *not* distance-sorted (flat mean distance across every decile of the
        # stream), so the nearest-first ordering has to be imposed here.
        self._sent_to_browser = set()  # local ids the browser currently holds
        self._visibility_task = None
        # Region cells turn the 4Hz visibility pass from a full-region scan
        # into a lookup of only the cells intersecting the draw radius.
        self._visibility_cells = {}
        self._visibility_cells_dirty = True        # Object bursts are batched for one browser frame. The client expands
        # the batch back into budgeted messages, avoiding JSON/WebSocket task
        # overhead without reintroducing a long main-thread upsert burst.
        self._browser_objects = {}
        self._browser_transforms = {}
        self._browser_flush_task = None
        self.region_key = None       # grid host + region name, once known
        self.region_size = [256, 256]  # from login response; see do_login
        self.disk_objects = {}       # local_id -> {"crc": n, "obj": {...}} from disk
        self._cache_task = None
        self._cache_dirty = False
        self.keys = 0       # current AgentUpdate control-flag bitmask from browser
        self.yaw = 0.0
        self.cam_pos = None  # set once the browser reports its camera
        # Pending object-properties requests: fullId.lower() -> [Future, ...].
        # The browser path is fire-and-forget, but the MCP object_properties
        # tool needs request/response, so waiters rendezvous here (see
        # wait_object_properties and _resolve_prop_waiters).
        self._prop_waiters = {}
        # Animation state: fullId -> [(anim asset UUID, sequence id)].
        # AvatarAnimation/ObjectAnimation carry the FULL playing set (not
        # deltas), so these are overwritten whole on every message.
        self.avatar_anims = {}
        self.object_anims = {}
        # IM sessions: session uuid -> {"peer": agent uuid, "name": display
        # name}. Recorded from inbound session invites/sends (dialogs 13/14/17)
        # so replies go back inside the same session instead of as stray
        # session-less messages -- and so the sim's session traffic is never
        # silently dropped for this avatar.
        self.im_sessions = {}
        self.alive = False
        self._send_task = None
        self.get_texture_url = None
        self.set_display_name_url = None
        self.first_name = None
        self.last_name = None
        self.display_name = None  # current display name, if ever changed via set_display_name
        self.get_display_names_url = None
        self.provision_voice_url = None    # WebRTC voice (wolfvoice via sim relay)
        self.voice_signaling_url = None
        self.sim_features_url = None
        self.sim_features = None
        # Media on a prim (web pages on faces): ObjectMedia cap, last media
        # version seen per localId, and the viewer page's host (for framing checks).
        self.object_media_url = None
        self.physics_data_url = None
        self._media_versions = {}
        self._media_sem = asyncio.Semaphore(2)
        self.page_host = ""
        self.fetch_inventory_url = None
        self.viewer_asset_url = None
        self.update_nc_agent_url = None
        self.update_nc_task_url = None
        self.new_file_inv_url = None
        self.task_contents_waiting = {}   # task fullId -> localId asked for
        self.xfers = {}                   # xfer id -> {"chunks": [...], "localId": .., "taskId": ..}
        self.task_items = {}              # (localId, itemId) -> parsed item, to read/save it later
        self.inventory_root = None
        self.inv_items = {}      # item_id -> full LLSD item, needed to rez/wear it
        self.display_names = {}            # agent uuid -> display name
        self.friends = {}                  # buddy uuid -> {name, online, rights}
        self._pending_display_names = set()
        self._display_name_task = None
        # Session-owned background tasks (capability proxies). A slow voice
        # HTTP call must not block movement/control on the WS reader loop.
        self._background_tasks = set()

    def next_seq(self):
        self.seq += 1
        return self.seq

    async def send(self, name, body, reliable=False):
        pkt = build_packet(name, self.next_seq(), body, reliable)
        await self.loop.sock_sendto(self.sock, pkt, self.sim_host)

    async def to_browser(self, obj):
        try:
            # Compact separators save ~5-10% on every frame's object traffic
            # with zero protocol change (same JSON, less whitespace).
            data = _jdumps(obj)
            # The real socket frames bytes directly; other transports (tests) take text.
            await self.ws.send(data if isinstance(self.ws, WSConn) else data.decode("utf-8"))
        except Exception:
            pass

    def _queue_browser_object(self, obj):
        local_id = obj["localId"]
        self._browser_objects[local_id] = obj
        self._browser_transforms.pop(local_id, None)
        self._schedule_browser_flush()

    def _queue_browser_transform(self, obj):
        local_id = obj["localId"]
        queued_object = self._browser_objects.get(local_id)
        if queued_object is not None:
            queued_object["pos"] = obj.get("pos")
            queued_object["rot"] = obj.get("rot")
            return
        self._browser_transforms[local_id] = {
            "localId": local_id, "pos": obj.get("pos"), "rot": obj.get("rot"),
        }
        self._schedule_browser_flush()

    def _schedule_browser_flush(self):
        if self._browser_flush_task is None or self._browser_flush_task.done():
            self._browser_flush_task = asyncio.ensure_future(self._flush_browser_updates())

    async def _flush_browser_updates(self):
        # One display refresh is enough to combine packets in the same UDP
        # burst while retaining interaction latency.
        try:
            await asyncio.sleep(1 / 60)
            while True:
                objects, transforms = self._browser_objects, self._browser_transforms
                self._browser_objects, self._browser_transforms = {}, {}
                if objects:
                    await self.to_browser({"type": "objects", "objects": list(objects.values())})
                if transforms:
                    # Hot path: pack transforms as flat arrays (~45% smaller than
                    # dicts). The client expands both forms, so mixed-version tabs
                    # keep working during deploys.
                    packed = []
                    for t in transforms.values():
                        p = pack_transform(t)
                        packed.append(p if p is not None else t)
                    await self.to_browser({"type": "object_transforms", "objects": packed})
                if not self._browser_objects and not self._browser_transforms:
                    break
                # Updates arrived during the awaits above: loop immediately
                # without another 1/60s delay rather than stranding them.
        finally:
            self._browser_flush_task = None
            if self._browser_objects or self._browser_transforms:
                self._schedule_browser_flush()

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
<member><name>options</name><value><array><data><value><string>inventory-root</string></value><value><string>buddy-list</string></value></data></array></value></member>
</struct></value></param></params>
</methodCall>"""
        login_uri = _resolve_grid_uri(login_uri)
        parsed_login = urllib.parse.urlsplit(login_uri)
        if not parsed_login.hostname:
            raise ValueError("login URI has no host name")
        login_path = _cap_path(parsed_login) if parsed_login.path or parsed_login.query else "/"
        if (parsed_login.scheme or "").lower() == "https":
            conn = http.client.HTTPSConnection(parsed_login.hostname, parsed_login.port or 443, timeout=15)
        else:
            conn = http.client.HTTPConnection(parsed_login.hostname, parsed_login.port or 80, timeout=15)
        conn.request("POST", login_path, body=req, headers={"Content-Type": "text/xml"})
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
        try:
            roots = result.get("inventory-root") or []
            self.inventory_root = roots[0].get("folder_id") if roots else None
        except Exception:
            self.inventory_root = None
        self.friends = _parse_buddy_list(result.get("buddy-list"))
        self._grid_key = _map_grid_key(login_uri)
        _map_grids.add(self._grid_key)
        if isinstance(start, str) and start.startswith("uri:"):
            rname = start[4:].split("&", 1)[0].strip()
            if rname:
                _remember_grid_region(self._grid_key, rname)
        self.circuit_code = int(result["circuit_code"])
        sim_ip = result["sim_ip"]
        sim_port = int(result["sim_port"])
        self.sim_host = (sim_ip, sim_port)

        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.sock.setblocking(False)
        self.sock.connect(self.sim_host)

        # Varregion size rides along in the login response (LLLoginResponse).
        # The browser needs it to clamp prediction at region borders the sim
        # enforces but the client cannot see -- without it the avatar walks
        # off into the void while the server stays clamped behind.
        try:
            region_size = [int(float(result.get("region_size_x", 256))),
                           int(float(result.get("region_size_y", 256)))]
        except (TypeError, ValueError):
            region_size = [256, 256]
        self.region_size = region_size

        # A new login must not inherit the previous session's scene: clear
        # server-side state and tell the browser to drop rendered objects.
        # Queue clearing alone leaves already-rendered meshes on screen.
        self.objects = {}
        self.object_crcs = {}
        self.pbr_overrides = {}
        self._cache_miss_queue = []
        self._cache_miss_sent = {}
        self._sent_to_browser = set()
        self._visibility_cells = {}
        self._visibility_cells_dirty = True
        self._browser_objects = {}
        self._browser_transforms = {}
        self.display_names = {}
        self._pending_display_names = set()
        self.avatar_anims = {}
        self.object_anims = {}
        self.im_sessions = {}
        await self.to_browser({"type": "scene_reset", "reason": "login"})

        await self.to_browser({
            "type": "login_ok",
            # For the browser's saved-accounts list (one-click login).
            "credential": _login_credential(passwd),
            "firstName": result.get("first_name", first),
            "lastName": result.get("last_name", last),
            "agentId": self.agent_id,
            "region": result.get("region_x", ""),
            "startPos": result.get("start_location", ""),
            "regionSize": region_size,
        })

        global LAST_LOGGED_IN_SESSION
        LAST_LOGGED_IN_SESSION = self
        ACTIVE_SESSIONS.add(self)

        self.alive = True
        self._recv_task = asyncio.ensure_future(self._recv_loop())
        await self._handshake()
        self._send_task = asyncio.ensure_future(self._agent_update_loop())
        # Friends: the login reply only carries ids. Names come from
        # UUIDNameReply (and display names), online state from the sim's
        # OnlineNotification / OfflineNotification once we are in the region.
        _log(f"friends: {len(self.friends)} in buddy list")
        self._push_friends()
        if self.friends:
            asyncio.ensure_future(self.request_friend_names())
            for fid in self.friends:
                self.queue_display_name(fid)
        self._visibility_task = asyncio.ensure_future(self._visibility_loop())

        seed_cap = result.get("seed_capability")
        if seed_cap:
            asyncio.ensure_future(self._negotiate_caps(seed_cap))

    CAPS_WANTED = ("GetTexture", "SetDisplayName", "GetDisplayNames", "GetMesh", "GetMesh2", "ViewerAsset",
                   "ProvisionVoiceAccountRequest", "VoiceSignalingRequest", "ChatSessionRequest",
                   # No URL is needed from this one: merely REQUESTING the name
                   # makes the sim set CapsFlags.ObjectAnim, without which it
                   # never sends ObjectAnimation packets at all -- every animesh
                   # cycler in the region (tavern cats, horses, ...) fired for
                   # hours with zero packets until this string was added.
                   "ObjectAnimation",
                   # Same trick: asking for this one sets CapsFlags.PBR, without
                   # which the sim never sends the per-face PBR overrides.
                   "ModifyMaterialParams",
                   # Inventory window (Ctrl+I): folder listing.
                   "FetchInventoryDescendents2",
                   # Appearance: which of these the grid offers decides how a
                   # changed outfit gets re-baked (server-side vs viewer upload).
                   "UpdateAvatarAppearance", "UploadBakedTexture",
                   # Saving notecards (inventory and object contents)
                   "UpdateNotecardAgentInventory", "UpdateNotecardTaskInventory",
                   # Uploading a document (PDF, Office, OpenDocument) into inventory.
                   "NewFileAgentInventory",
                   # Long-poll event queue: OpenSim delivers ParcelProperties
                   # (parcel name, music stream URL) only through it.
                   "EventQueueGet",
                   # What the region supports (mesh, WebRTC voice, physics
                   # shapes, ...). Read once after the seed reply and passed to
                   # the browser as a `sim_features` message.
                   "SimulatorFeatures",
                   # Media on a prim: per-face web page URLs (GET verb).
                   "ObjectMedia",
                   # Physics shape type of one object: "None" is walk-through.
                   "GetObjectPhysicsData")

    def _negotiate_caps_blocking(self, seed_cap):
        names = "".join(f"<string>{n}</string>" for n in self.CAPS_WANTED)
        body = f'<?xml version="1.0" encoding="UTF-8"?><llsd><array>{names}</array></llsd>'.encode()
        parsed = urllib.parse.urlsplit(seed_cap)
        if (parsed.scheme or "").lower() == "https":
            conn = http.client.HTTPSConnection(parsed.hostname, parsed.port or 443, timeout=15)
        else:
            conn = http.client.HTTPConnection(parsed.hostname, parsed.port or 80, timeout=15)
        conn.request("POST", _cap_path(parsed), body=body, headers={"Content-Type": "application/llsd+xml"})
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

    def _fetch_sim_features_blocking(self, url):
        parsed = urllib.parse.urlsplit(url)
        conn = _make_cap_conn(parsed)
        try:
            conn.request("GET", _cap_path(parsed), headers={"Accept": "application/llsd+xml"})
            resp = conn.getresponse()
            raw = resp.read()
            if resp.status != 200:
                raise RuntimeError(f"SimulatorFeatures returned {resp.status}")
        finally:
            conn.close()
        return _llsd_to_jsonable(llsd.parse(raw))

    # --- Media on a prim -------------------------------------------------
    def _note_object_media(self, obj):
        """Fetch an object's per-face media when its MediaURL version changes.

        MediaURL in an object update is only a version stamp ("x-mv:..."); the
        URLs come from the ObjectMedia capability. Fetched once per version, at
        most two at a time; replayed from the caps handler for objects that
        arrived before the capability was known.
        """
        lid = obj["localId"]
        fid = obj.get("fullId")
        version = obj.get("mediaUrl")
        if not fid or not version or self._media_versions.get(lid) == version:
            return
        self._media_versions[lid] = version
        if self.object_media_url:
            asyncio.ensure_future(self._fetch_object_media(lid, fid, version))

    def _object_media_blocking(self, fid):
        body = ('<?xml version="1.0" encoding="UTF-8"?><llsd><map>'
                '<key>verb</key><string>GET</string>'
                f'<key>object_id</key><uuid>{fid}</uuid></map></llsd>').encode()
        parsed = urllib.parse.urlsplit(self.object_media_url)
        conn = _make_cap_conn(parsed)
        try:
            conn.request("POST", _cap_path(parsed), body=body,
                         headers={"Content-Type": "application/llsd+xml", "Accept": "application/llsd+xml"})
            resp = conn.getresponse()
            raw = resp.read()
            if resp.status != 200:
                raise RuntimeError(f"HTTP {resp.status}")
        finally:
            conn.close()
        return _llsd_to_jsonable(llsd.parse(raw))

    async def _fetch_object_media(self, lid, fid, version):
        loop = asyncio.get_event_loop()
        async with self._media_sem:
            try:
                data = await loop.run_in_executor(None, self._object_media_blocking, fid)
            except Exception as e:
                _log(f"ObjectMedia {fid}: {e}")
                return
            if self._media_versions.get(lid) != version:
                return  # superseded by a newer version while we waited
            faces = []
            entries = data.get("object_media_data") if isinstance(data, dict) else None
            for face, entry in enumerate(entries or []):
                url = _media_face_url(entry)
                if not url:
                    continue
                src = _media_embed_url(url)
                frameable = await loop.run_in_executor(None, _frame_check, src, self.page_host)
                width = int(entry.get("width_pixels") or 0)
                height = int(entry.get("height_pixels") or 0)
                item = {"face": face, "url": src, "originalUrl": url, "frameable": frameable,
                        "width": width, "height": height}
                if not frameable:
                    snapshot = await loop.run_in_executor(None, _media_snapshot_register, src, width, height)
                    if snapshot:
                        item["snapshot"] = snapshot
                faces.append(item)
            _log(f"ObjectMedia {fid}: {len(faces)} face(s)")
            await self.to_browser({"type": "object_media", "localId": lid, "fullId": fid, "faces": faces})

    async def _send_sim_features(self, url):
        """Fetch the region's SimulatorFeatures map and forward it to the browser.
        Informational: a failure is logged and never affects the session."""
        loop = asyncio.get_event_loop()
        try:
            features = await loop.run_in_executor(None, self._fetch_sim_features_blocking, url)
        except Exception as e:
            _log(f"SimulatorFeatures fetch failed: {e}")
            return
        if not isinstance(features, dict):
            _log("SimulatorFeatures: reply was not a map")
            return
        self.sim_features = features
        _log(f"SimulatorFeatures: {len(features)} keys")
        await self.to_browser({"type": "sim_features", "features": features})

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
                self.get_display_names_url = found.get("GetDisplayNames")
                self.get_mesh_url = found.get("GetMesh2") or found.get("GetMesh") or found.get("ViewerAsset")
                self.provision_voice_url = found.get("ProvisionVoiceAccountRequest")
                self.voice_signaling_url = found.get("VoiceSignalingRequest")
                self.chat_session_url = found.get("ChatSessionRequest")
                self.fetch_inventory_url = found.get("FetchInventoryDescendents2")
                self.viewer_asset_url = found.get("ViewerAsset")
                self.update_nc_agent_url = found.get("UpdateNotecardAgentInventory")
                self.update_nc_task_url = found.get("UpdateNotecardTaskInventory")
                self.new_file_inv_url = found.get("NewFileAgentInventory")
                self.update_appearance_url = found.get("UpdateAvatarAppearance")
                self.upload_baked_url = found.get("UploadBakedTexture")
                self.event_queue_url = found.get("EventQueueGet")
                self.sim_features_url = found.get("SimulatorFeatures")
                self.object_media_url = found.get("ObjectMedia")
                self.physics_data_url = found.get("GetObjectPhysicsData")
                if self.object_media_url:
                    # Objects that announced media before the caps arrived.
                    for o in list(self.objects.values()):
                        if o.get("mediaUrl"):
                            self._media_versions.pop(o["localId"], None)
                            self._note_object_media(o)
                if self.sim_features_url:
                    asyncio.ensure_future(self._send_sim_features(self.sim_features_url))
                if self.update_appearance_url:
                    asyncio.ensure_future(self._request_server_bake())
                if self.event_queue_url and not getattr(self, "_eq_task", None):
                    self._eq_task = asyncio.ensure_future(self._event_queue_loop())
                _log(f"appearance caps: UpdateAvatarAppearance={bool(self.update_appearance_url)} "
                     f"UploadBakedTexture={bool(self.upload_baked_url)} FetchInventoryDescendents2={bool(self.fetch_inventory_url)}")
                _log(f"capabilities: GetTexture={bool(self.get_texture_url)} GetMesh={bool(self.get_mesh_url)} "
                      f"SetDisplayName={bool(self.set_display_name_url)} GetDisplayNames={bool(self.get_display_names_url)} "
                      f"Voice={bool(self.provision_voice_url and self.voice_signaling_url)}")
                if self.get_display_names_url and self._pending_display_names:
                    asyncio.ensure_future(self._resolve_display_names())
                await self.to_browser({"type": "voice_caps",
                                       "provision": bool(self.provision_voice_url),
                                       "signaling": bool(self.voice_signaling_url),
                                       "chatSession": bool(self.chat_session_url)})
                return
            if retry_after is None:
                _log("CAPS negotiation: sim answered 200 but offered none of the requested capabilities")
                return
            _log(f"CAPS 503 retry after {retry_after}s (attempt {_attempt+1}/6)")
            await asyncio.sleep(retry_after)
        _log("CAPS negotiation gave up after repeated retries")

    def _get_display_names_blocking(self, cap_url, agent_ids):
        """GET the GetDisplayNames capability for a batch of agent ids.

        The name tag showed the legacy FirstName/LastName from the object's
        NameValue block, which is the only name LLUDP carries -- display names
        live behind this capability entirely, so setting one had no visible
        effect on anyone's tag, including your own.
        """
        query = "&".join(f"ids={i}" for i in agent_ids)
        parsed = urllib.parse.urlsplit(cap_url)
        if (parsed.scheme or "").lower() == "https":
            conn = http.client.HTTPSConnection(parsed.hostname, parsed.port or 443, timeout=15)
        else:
            conn = http.client.HTTPConnection(parsed.hostname, parsed.port or 80, timeout=15)
        sep = "&" if parsed.query else "?"
        conn.request("GET", f"{parsed.path}{'?' + parsed.query if parsed.query else ''}{sep}{query}")
        resp = conn.getresponse()
        data = resp.read()
        status = resp.status
        conn.close()
        if status != 200:
            raise RuntimeError(f"GetDisplayNames returned {status}")
        parsed_llsd = llsd.parse(data)
        out = {}
        for agent in (parsed_llsd or {}).get("agents", []) or []:
            aid = str(agent.get("id"))
            name = (agent.get("display_name") or "").strip()
            legacy = " ".join(x for x in (agent.get("legacy_first_name"),
                                          agent.get("legacy_last_name")) if x).strip()
            out[aid] = {"displayName": name or legacy,
                        "username": agent.get("username") or "",
                        "legacyName": legacy}
        return out

    def queue_display_name(self, agent_id):
        """Ask for an avatar's display name once, the first time we see them."""
        if not agent_id or agent_id in self.display_names:
            return
        self._pending_display_names.add(agent_id)
        if self.get_display_names_url and (
                self._display_name_task is None or self._display_name_task.done()):
            self._display_name_task = asyncio.ensure_future(self._resolve_display_names())

    async def _resolve_display_names(self):
        loop = asyncio.get_event_loop()
        while self.alive and self._pending_display_names:
            # The capability takes a batch, and avatars arrive in bursts when a
            # region comes into view, so coalesce rather than one GET each.
            batch = list(self._pending_display_names)[:32]
            self._pending_display_names.difference_update(batch)
            try:
                found = await loop.run_in_executor(
                    None, self._get_display_names_blocking, self.get_display_names_url, batch)
            except Exception as e:
                _log(f"GetDisplayNames failed for {len(batch)} ids: {e}")
                return
            for aid, info in found.items():
                self.display_names[aid] = info["displayName"]
                await self.to_browser({"type": "display_name", "avatarId": aid,
                                       "isSelf": aid == self.agent_id, **info})
            if found:
                _log(f"display names resolved for {len(found)} avatars")
            await asyncio.sleep(0.1)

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
        parsed = urllib.parse.urlsplit(cap_url)
        if (parsed.scheme or "").lower() == "https":
            conn = http.client.HTTPSConnection(parsed.hostname, parsed.port or 443, timeout=15)
        else:
            conn = http.client.HTTPConnection(parsed.hostname, parsed.port or 80, timeout=15)
        conn.request("POST", _cap_path(parsed), body=body, headers={"Content-Type": "application/llsd+xml"})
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
            # The sim does not push the new name back over LLUDP, so the tag
            # would keep showing the old one until the next login. Drop the
            # cached value and re-resolve through the capability.
            self.display_names.pop(self.agent_id, None)
            self.queue_display_name(self.agent_id)
        await self.to_browser({"type": "display_name_result", "ok": ok,
                                 "message": "" if ok else f"sim returned HTTP {status}"})

    def _cap_post_blocking(self, cap_url, body_xml):
        # Generic LLSD-XML capability POST (voice provision/signaling).
        # Returns (http status, raw bytes). Runs in an executor, like the rest.
        data = body_xml.encode("utf-8") if isinstance(body_xml, str) else (body_xml or b"")
        parsed = urllib.parse.urlsplit(cap_url)
        path = parsed.path or "/"
        if parsed.query:
            path += "?" + parsed.query
        conn = _make_cap_conn(parsed)
        conn.request("POST", path, body=data, headers={"Content-Type": "application/llsd+xml"})
        resp = conn.getresponse()
        payload = resp.read()
        status = resp.status
        conn.close()
        return status, payload

    async def _request_server_bake(self, delay=3.0):
        """Ask the sim to bake our outfit (Server-Side Baking), as an SSB
        viewer does after login. The browser never composites or uploads
        bakes, so without this the account keeps whatever its last real
        viewer left behind -- or the default "not baked" texture, which is
        what a web-only account showed on its face. cof_version 0 skips the
        sim's outfit-version check: we don't track the outfit folder."""
        await asyncio.sleep(delay)
        url = self.update_appearance_url
        if not url or not self.alive:
            return
        try:
            loop = asyncio.get_event_loop()
            status, payload = await loop.run_in_executor(
                None, self._cap_post_blocking, url, llsd.format_xml({"cof_version": 0}))
            _log(f"server bake requested: HTTP {status} {payload[:80]!r}")
        except Exception as e:
            _log(f"server bake request failed: {e!r}")

    async def send_physics_shape(self, full_id):
        """Tell the browser one object's physics shape type (0 prim, 1 none,
        2 convex hull). One id per request: OpenSim's handler writes broken
        XML for a longer list."""
        if not self.physics_data_url:
            return
        try:
            full_id = str(uuidlib.UUID(str(full_id)))
            body = llsd.format_xml({"object_ids": [uuidlib.UUID(full_id)]})
            status, raw = await asyncio.get_event_loop().run_in_executor(
                None, self._cap_post_blocking, self.physics_data_url, body)
            if status != 200:
                raise RuntimeError(f"HTTP {status}")
            entry = next(iter(llsd.parse(raw).values()), None)
            if entry is None:
                return
            shape = int(entry["PhysicsShapeType"])
        except Exception as e:
            _log(f"physics shape {str(full_id)[:8]} failed: {e}")
            return
        _log(f"physics shape {full_id[:8]} = {shape}")
        await self.to_browser({"type": "physics_shape", "fullId": full_id, "shape": shape})

    async def voice_cap(self, req_id, cap, body):
        # Browser -> sim voice capability proxy for WebRTC voice. The browser
        # builds LLSD-XML (the sim parses it with OSDParser.DeserializeLLSDXml)
        # and parses the LLSD-XML reply itself; this bridge only carries the
        # bytes, so no voice session state lives here. Media flows browser <->
        # wolfvoice directly and never touches this process.
        urls = {"ProvisionVoiceAccountRequest": self.provision_voice_url,
                "VoiceSignalingRequest": self.voice_signaling_url,
                "ChatSessionRequest": getattr(self, "chat_session_url", None)}
        cap_url = urls.get(cap)
        if not cap_url:
            await self.to_browser({"type": "voice_cap_response", "id": req_id,
                                   "ok": False, "status": 0,
                                   "message": f"grid has no {cap} capability"})
            return
        loop = asyncio.get_event_loop()
        try:
            status, payload = await loop.run_in_executor(
                None, self._cap_post_blocking, cap_url, body or "")
        except Exception as e:
            _log(f"voice_cap {cap} request failed: {e}")
            await self.to_browser({"type": "voice_cap_response", "id": req_id,
                                   "ok": False, "status": 0, "message": str(e)})
            return
        try:
            text = payload.decode("utf-8", "replace")
        except Exception:
            text = ""
        _log(f"voice_cap {cap}: HTTP {status} ({len(payload)} bytes)")
        await self.to_browser({"type": "voice_cap_response", "id": req_id,
                               "ok": 200 <= status < 300, "status": status, "body": text})

    async def _handshake(self):
        _log(f"handshake UseCircuitCode->{self.sim_host} circuit {self.circuit_code}")
        body = struct.pack("<I", self.circuit_code) + uuid_to_bytes(self.session_id) + uuid_to_bytes(self.agent_id)
        await self.send("UseCircuitCode", body, reliable=True)
        await asyncio.sleep(0.2)
        body = uuid_to_bytes(self.agent_id) + uuid_to_bytes(self.session_id) + struct.pack("<I", self.circuit_code)
        await self.send("CompleteAgentMovement", body, reliable=True)
        _log("handshake CompleteAgentMovement sent")

    # ---------------- inventory: read a notecard / script ----------------
    @staticmethod
    def _notecard_text(raw: bytes) -> str:
        """Linden notecard asset -> its text. Format (llnotecard.cpp):
        'Linden text version 2 { LLEmbeddedItems version 1 { count N ... }
        Text length <bytes>\n<text>}'. Anything unexpected falls back to the
        raw bytes so nothing is silently lost."""
        txt = raw.decode("utf-8", "replace")
        marker = "Text length "
        i = txt.find(marker)
        if i < 0:
            return txt
        j = txt.find("\n", i)
        try:
            n = int(txt[i + len(marker):j].strip())
        except ValueError:
            return txt
        body = raw[len(txt[:j + 1].encode("utf-8")):]
        return body[:n].decode("utf-8", "replace")

    def _viewer_asset_get_blocking(self, param, asset_id):
        parsed = urllib.parse.urlsplit(self.viewer_asset_url)
        conn = _make_cap_conn(parsed)
        conn.request("GET", _cap_path(parsed, f"{param}={asset_id}"))
        resp = conn.getresponse()
        data = resp.read()
        conn.close()
        return resp.status, data

    async def inv_asset(self, item_id):
        """Fetch a notecard or script's text for the inventory viewer. Script
        code needs modify permission (as in the viewer); the grid enforces its
        own rules as well and its refusal is passed on."""
        it = self.inv_items.get(item_id)
        reply = {"type": "inv_asset", "itemId": item_id}
        if not it:
            await self.to_browser({**reply, "ok": False, "message": "item not loaded"}); return
        inv_type = int(it.get("inv_type", -1))
        kinds = {7: ("notecard_id", "notecard"), 10: ("lsltext_id", "script")}
        if inv_type not in kinds:
            await self.to_browser({**reply, "ok": False, "message": "only notecards and scripts have text"}); return
        param, kind = kinds[inv_type]
        owner_mask = self._inv_perm(it, "owner_mask")
        if kind == "script" and not owner_mask & 0x4000:
            await self.to_browser({**reply, "ok": False, "kind": kind,
                                   "message": "you need modify permission to see this script's code"}); return
        asset_id = str(it.get("asset_id") or "")
        if not asset_id or asset_id == ZERO_UUID_STR:
            await self.to_browser({**reply, "ok": False, "kind": kind,
                                   "message": "the grid does not reveal this item's content to you"}); return
        if not self.viewer_asset_url:
            await self.to_browser({**reply, "ok": False, "kind": kind,
                                   "message": "this grid offers no ViewerAsset capability"}); return
        loop = asyncio.get_event_loop()
        try:
            status, data = await loop.run_in_executor(None, self._viewer_asset_get_blocking, param, asset_id)
        except Exception as e:
            await self.to_browser({**reply, "ok": False, "kind": kind, "message": str(e)}); return
        if status != 200:
            _log(f"inventory asset {kind} {item_id[:8]}: HTTP {status}")
            await self.to_browser({**reply, "ok": False, "kind": kind,
                                   "message": f"the grid refused ({'not allowed' if status in (401, 403) else 'HTTP ' + str(status)})"}); return
        text = self._notecard_text(data) if kind == "notecard" else data.decode("utf-8", "replace")
        await self.to_browser({**reply, "ok": True, "kind": kind, "text": text})

    async def inv_document(self, item_id):
        """Open a document kept in inventory (PDF, Office, OpenDocument): fetch the notecard-typed asset,
        strip the notecard header the grid adds, and answer with a short-lived link to the file."""
        it = self.inv_items.get(item_id)
        reply = {"type": "inv_document_ready", "itemId": item_id}
        if not it:
            await self.to_browser({**reply, "ok": False, "message": "item not loaded"}); return
        asset_id = str(it.get("asset_id") or "")
        if not asset_id or asset_id == ZERO_UUID_STR:
            await self.to_browser({**reply, "ok": False, "message": "the grid does not reveal this item's content to you"}); return
        if not self.viewer_asset_url:
            await self.to_browser({**reply, "ok": False, "message": "this grid offers no ViewerAsset capability"}); return
        loop = asyncio.get_event_loop()
        try:
            status, data = await loop.run_in_executor(None, self._viewer_asset_get_blocking, "notecard_id", asset_id)
        except Exception as e:
            await self.to_browser({**reply, "ok": False, "message": str(e)}); return
        if status != 200:
            await self.to_browser({**reply, "ok": False,
                                   "message": f"the grid refused ({'not allowed' if status in (401, 403) else 'HTTP ' + str(status)})"}); return
        data = _unwrap_notecard(data)
        found = _sniff_document(data)
        if found is None:
            await self.to_browser({**reply, "ok": False, "message": "this item is not a PDF, Office, OpenDocument or text file"}); return
        label, mime = found
        name = str(it.get("name") or "document")
        token = _issue_download_token(self, name, mime, data)
        await self.to_browser({**reply, "ok": True, "token": token, "agentId": str(self.agent_id), "name": name,
                               "label": label, "mime": mime, "size": len(data)})

    # ---------------- object contents (task inventory) ----------------
    async def obj_contents(self, local_id):
        """Ask the sim for an object's contents. It answers ReplyTaskInventory
        with the name of a temporary file holding the listing, which then
        comes over Xfer (see _handle_send_xfer_packet)."""
        st = self.objects.get(int(local_id)) or {}
        if st.get("fullId"):
            self.task_contents_waiting[st["fullId"]] = int(local_id)
        body = uuid_to_bytes(self.agent_id) + uuid_to_bytes(self.session_id) + struct.pack("<I", int(local_id))
        await self.send("RequestTaskInventory", body, reliable=True)

    async def _handle_reply_task_inventory(self, data, pos):
        task_id = bytes_to_uuid(data[pos:pos + 16]); pos += 16
        _serial = struct.unpack_from("<h", data, pos)[0]; pos += 2
        fname, pos = self._read_variable(data, pos, 1)
        fname = fname.rstrip(b"\x00")
        local_id = self.task_contents_waiting.pop(task_id, None)
        if local_id is None:
            local_id = next((lid for lid, o in self.objects.items() if o.get("fullId") == task_id), None)
        if not fname:
            await self.to_browser({"type": "obj_contents", "localId": local_id, "items": []})
            return
        xfer_id = int.from_bytes(os.urandom(8), "little")
        self.xfers[xfer_id] = {"chunks": [], "localId": local_id, "taskId": task_id}
        body = struct.pack("<Q", xfer_id) + variable_field(fname + b"\x00", 1)
        body += struct.pack("<BBB", 0, 1, 0)            # FilePath LL_PATH_NONE, delete when done, small packets
        body += ZERO_UUID + struct.pack("<h", -1)      # no VFile
        await self.send("RequestXfer", body, reliable=True)

    async def _handle_send_xfer_packet(self, data, pos):
        xfer_id, packet = struct.unpack_from("<QI", data, pos); pos += 12
        chunk, pos = self._read_variable(data, pos, 2)
        await self.send("ConfirmXferPacket", struct.pack("<QI", xfer_id, packet), reliable=False)
        x = self.xfers.get(xfer_id)
        if x is None:
            return
        num = packet & 0x7FFFFFFF
        if num == 0:
            chunk = chunk[4:]                          # first packet starts with the total size
        x["chunks"].append((num, chunk))
        if packet & 0x80000000:                        # last packet
            self.xfers.pop(xfer_id, None)
            raw = b"".join(c for _, c in sorted(x["chunks"]))
            items = self._parse_task_inventory(raw.decode("utf-8", "replace"))
            for it in items:
                self.task_items[(x["localId"], it["id"])] = it
            await self.to_browser({"type": "obj_contents", "localId": x["localId"],
                                   "items": [{k: v for k, v in it.items() if k != "raw"} for it in items]})

    @staticmethod
    def _parse_task_inventory(text):
        """The legacy text listing (llinventory.cpp importLegacyStream): nested
        'inv_item 0 { key value ... permissions 0 { ... } }' blocks."""
        items, stack, cur = [], [], None
        for line in text.splitlines():
            parts = line.strip().split(None, 1)
            if not parts:
                continue
            key, val = parts[0], (parts[1] if len(parts) > 1 else "")
            if key == "{":
                continue
            if key == "}":
                if stack:
                    stack.pop()
                if not stack and cur is not None:
                    items.append(cur); cur = None
                continue
            if key in ("inv_item", "inv_object"):
                cur = {"kind": key} if key == "inv_item" else None
                stack = [key]
                continue
            if key in ("permissions", "sale_info"):
                stack.append(key)
                continue
            if cur is None:
                continue
            cur[key] = val.rstrip("|")
        out = []
        for c in items:
            owner_mask = int(c.get("owner_mask", "0"), 16) if c.get("owner_mask") else 0
            out.append({"id": c.get("item_id"), "name": c.get("name", ""), "desc": c.get("desc", ""),
                        "type": c.get("type", ""), "invType": c.get("inv_type", ""),
                        "assetId": c.get("asset_id") or "", "ownerMask": owner_mask})
        return out

    async def obj_item_text(self, local_id, item_id):
        """Read a notecard or script inside an object (same rules as inventory)."""
        it = self.task_items.get((int(local_id), item_id))
        reply = {"type": "inv_asset", "itemId": item_id, "localId": int(local_id)}
        if not it:
            await self.to_browser({**reply, "ok": False, "message": "contents not loaded"}); return
        kinds = {"notecard": ("notecard_id", "notecard"), "lsltext": ("lsltext_id", "script"), "script": ("lsltext_id", "script")}
        k = kinds.get(it["invType"]) or kinds.get(it["type"])
        if not k:
            await self.to_browser({**reply, "ok": False, "message": "only notecards and scripts have text"}); return
        param, kind = k
        if kind == "script" and not it["ownerMask"] & 0x4000:
            await self.to_browser({**reply, "ok": False, "kind": kind, "message": "you need modify permission to see this script's code"}); return
        if not it["assetId"] or it["assetId"] == ZERO_UUID_STR:
            await self.to_browser({**reply, "ok": False, "kind": kind, "message": "the grid does not reveal this item's content to you"}); return
        if not self.viewer_asset_url:
            await self.to_browser({**reply, "ok": False, "kind": kind, "message": "this grid offers no ViewerAsset capability"}); return
        loop = asyncio.get_event_loop()
        try:
            status, data = await loop.run_in_executor(None, self._viewer_asset_get_blocking, param, it["assetId"])
        except Exception as e:
            await self.to_browser({**reply, "ok": False, "kind": kind, "message": str(e)}); return
        if status != 200:
            await self.to_browser({**reply, "ok": False, "kind": kind, "message": f"the grid refused (HTTP {status})"}); return
        text = self._notecard_text(data) if kind == "notecard" else data.decode("utf-8", "replace")
        await self.to_browser({**reply, "ok": True, "kind": kind, "text": text})

    # ---------------- saving a notecard ----------------
    @staticmethod
    def _notecard_asset(text: str) -> bytes:
        body = text.encode("utf-8")
        return (b"Linden text version 2\n{\nLLEmbeddedItems version 1\n{\ncount 0\n}\nText length "
                + str(len(body)).encode() + b"\n" + body + b"}\n")

    async def save_notecard(self, item_id, text, local_id=None):
        """Two steps, as the viewer does: ask the Update*Notecard capability
        for an uploader URL, then POST the new notecard asset to it."""
        reply = {"type": "notecard_saved", "itemId": item_id, "localId": local_id}
        if local_id is None:
            cap, req = self.update_nc_agent_url, {"item_id": uuidlib.UUID(item_id)}
        else:
            obj = self.objects.get(int(local_id)) or {}
            cap = self.update_nc_task_url
            req = {"item_id": uuidlib.UUID(item_id), "task_id": uuidlib.UUID(obj.get("fullId") or ZERO_UUID_STR)}
        if not cap:
            await self.to_browser({**reply, "ok": False, "message": "this grid offers no notecard-saving capability"}); return
        loop = asyncio.get_event_loop()
        try:
            status, payload = await loop.run_in_executor(None, self._cap_post_blocking, cap, llsd.format_xml(req))
            first = llsd.parse_xml(payload) if status == 200 else {}
            uploader = first.get("uploader")
            if not uploader:
                raise RuntimeError(first.get("message") or f"HTTP {status} (no permission to change it?)")
            status2, payload2 = await loop.run_in_executor(None, self._cap_post_raw_blocking, uploader, self._notecard_asset(text))
            done = llsd.parse_xml(payload2) if status2 == 200 else {}
            if done.get("state") != "complete":
                raise RuntimeError(done.get("message") or done.get("error") or f"upload HTTP {status2}")
        except Exception as e:
            _log(f"notecard save {item_id[:8]} failed: {e}")
            await self.to_browser({**reply, "ok": False, "message": str(e)}); return
        _log(f"notecard save {item_id[:8]} ok -> {done.get('new_asset')}")
        await self.to_browser({**reply, "ok": True, "message": "Saved"})

    def _cap_post_raw_blocking(self, url, data):
        parsed = urllib.parse.urlsplit(url)
        conn = _make_cap_conn(parsed)
        conn.request("POST", _cap_path(parsed), body=data, headers={"Content-Type": "application/octet-stream"})
        resp = conn.getresponse()
        payload = resp.read()
        conn.close()
        return resp.status, payload

    # ---------------- uploading a document ----------------
    @staticmethod
    def _cap_error_message(reply, fallback):
        """The text of a capability error reply: {"error": {"message": ...}} or a bare message."""
        if isinstance(reply, dict):
            err = reply.get("error")
            if isinstance(err, dict) and err.get("message"):
                return str(err["message"])
            if isinstance(err, str) and err:
                return err
            if reply.get("message"):
                return str(reply["message"])
        return fallback

    async def upload_document(self, name, data, folder_id=None):
        """Store a PDF / Word / Excel / PowerPoint / OpenDocument / text file in inventory as a notecard-typed
        item holding the file byte for byte (a text file is wrapped into a real notecard); the sim checks
        the content and adds the extension.
        Two steps, as for any upload: ask NewFileAgentInventory for an uploader URL, then POST the bytes.
        Returns {"itemId", "assetId"}; raises RuntimeError with the sim's reason on failure."""
        cap = self.new_file_inv_url
        if not cap:
            raise RuntimeError("this grid offers no file-upload capability")
        folder = uuidlib.UUID(folder_id) if folder_id else uuidlib.UUID(ZERO_UUID_STR)
        req = {
            "folder_id": folder, "asset_type": "notecard", "inventory_type": "notecard",
            "name": name, "description": "", "next_owner_mask": 0x7FFFFFFF, "group_mask": 0,
            "everyone_mask": 0, "expected_upload_cost": 0,
        }
        loop = asyncio.get_event_loop()
        status, payload = await loop.run_in_executor(None, self._cap_post_blocking, cap, llsd.format_xml(req))
        first = llsd.parse_xml(payload) if status == 200 else {}
        uploader = first.get("uploader") if isinstance(first, dict) else None
        if not uploader:
            raise RuntimeError(self._cap_error_message(first, f"HTTP {status}"))
        status2, payload2 = await loop.run_in_executor(None, self._cap_post_raw_blocking, uploader, data)
        done = llsd.parse_xml(payload2) if status2 == 200 else {}
        if not isinstance(done, dict) or done.get("state") != "complete":
            raise RuntimeError(self._cap_error_message(done, f"upload HTTP {status2}"))
        _log(f"document upload {name[:40]!r} ok ({len(data)} bytes) -> {done.get('new_asset')}")
        return {"itemId": str(done.get("new_inventory_item") or ""), "assetId": str(done.get("new_asset") or "")}

    # ---------------- object editor (ui/editor.js) ----------------
    async def obj_select(self, local_id, select=True):
        """Select/deselect like the viewer's edit tool: the sim answers a
        select with ObjectProperties (owner, permissions), which is what
        tells the editor whether the object can be changed at all."""
        body = uuid_to_bytes(self.agent_id) + uuid_to_bytes(self.session_id)
        body += struct.pack("<B", 1) + struct.pack("<I", int(local_id))
        await self.send("ObjectSelect" if select else "ObjectDeselect", body, reliable=True)

    async def obj_edit(self, local_id, pos=None, rot=None, scale=None, linked=True, name=None, desc=None):
        """Move/rotate/resize (MultipleObjectUpdate) and rename/redescribe.
        Coordinates are sim metres; a root prim's position is region-local
        and moves the whole linkset (UPD_LINKED_SETS), a child's is relative
        to its root. Scale only ever resizes this one prim."""
        local_id = int(local_id)
        agent = uuid_to_bytes(self.agent_id) + uuid_to_bytes(self.session_id)
        blocks = []
        if pos is not None or rot is not None:
            utype, data = 0, b""
            if pos is not None:
                utype |= 0x01
                data += struct.pack("<fff", *[float(v) for v in pos])
            if rot is not None:
                x, y, z, w = [float(v) for v in rot]
                if w < 0:
                    x, y, z = -x, -y, -z   # LLQuaternion::packToVector3: w is implied >= 0
                utype |= 0x02
                data += struct.pack("<fff", x, y, z)
            if linked:
                utype |= 0x08
            blocks.append(struct.pack("<IB", local_id, utype) + variable_field(data, 1))
        if scale is not None:
            sx, sy, sz = [max(0.01, min(256.0, float(v))) for v in scale]
            blocks.append(struct.pack("<IB", local_id, 0x04) + variable_field(struct.pack("<fff", sx, sy, sz), 1))
        if blocks:
            await self.send("MultipleObjectUpdate", agent + struct.pack("<B", len(blocks)) + b"".join(blocks), reliable=True)
        if name is not None:
            body = agent + struct.pack("<B", 1) + struct.pack("<I", local_id)
            body += variable_field(str(name).encode("utf-8")[:62] + b"\x00", 1)
            await self.send("ObjectName", body, reliable=True)
        if desc is not None:
            body = agent + struct.pack("<B", 1) + struct.pack("<I", local_id)
            body += variable_field(str(desc).encode("utf-8")[:126] + b"\x00", 1)
            await self.send("ObjectDescription", body, reliable=True)
        _log(f"object edit {local_id} pos={pos} rot={rot} scale={scale} name={name!r} desc={desc!r}")

    async def obj_flags(self, local_id, physical, temporary, phantom):
        """Physical / temporary / phantom (ObjectFlagUpdate). CastsShadows is
        obsolete and always sent false, as the viewer does."""
        body = uuid_to_bytes(self.agent_id) + uuid_to_bytes(self.session_id)
        body += struct.pack("<IBBBB", int(local_id), 1 if physical else 0, 1 if temporary else 0,
                            1 if phantom else 0, 0)
        body += struct.pack("<B", 0)   # no ExtraPhysics blocks
        _log(f"object flags {local_id} physical={physical} temporary={temporary} phantom={phantom}")
        await self.send("ObjectFlagUpdate", body, reliable=True)

    async def obj_extra(self, local_id, flexible=None, light=None):
        """Flexible / light (ObjectExtraParams). A value of False turns the
        feature off; a dict turns it on with those settings."""
        blocks = []
        if flexible is not None:
            if flexible is False:
                blocks.append((0x10, False, b"\x00" * 16))
            else:
                f = flexible
                soft = max(0, min(3, int(f.get("softness", 2))))
                tens = max(0.0, min(10.0, float(f.get("tension", 1.0))))
                drag = max(0.0, min(10.0, float(f.get("drag", 2.0))))
                grav = max(-10.0, min(10.0, float(f.get("gravity", 0.3))))
                wind = max(0.0, min(10.0, float(f.get("wind", 0.0))))
                force = [float(v) for v in (f.get("force") or [0, 0, 0])]
                data = struct.pack("<BBBB", (int(tens * 10.01) & 0x7F) | ((soft & 2) << 6),
                                   (int(drag * 10.01) & 0x7F) | ((soft & 1) << 7),
                                   int((grav + 10.0) * 10.01) & 0xFF, int(wind * 10.01) & 0xFF)
                data += struct.pack("<fff", *force)
                blocks.append((0x10, True, data))
        if light is not None:
            if light is False:
                blocks.append((0x20, False, b"\x00" * 16))
            else:
                c = [max(0, min(255, int(round(float(v) * 255)))) for v in (light.get("color") or [1, 1, 1])]
                inten = max(0, min(255, int(round(float(light.get("intensity", 1.0)) * 255))))
                data = struct.pack("<BBBB", c[0], c[1], c[2], inten)
                data += struct.pack("<fff", max(0.0, min(20.0, float(light.get("radius", 10.0)))),
                                    max(0.0, min(180.0, float(light.get("cutoff", 0.0)))),
                                    max(0.0, min(2.0, float(light.get("falloff", 0.75)))))
                blocks.append((0x20, True, data))
        if not blocks:
            return
        body = uuid_to_bytes(self.agent_id) + uuid_to_bytes(self.session_id) + struct.pack("<B", len(blocks))
        for ptype, in_use, data in blocks:
            body += struct.pack("<IHBI", int(local_id), ptype, 1 if in_use else 0, len(data)) + variable_field(data, 1)
        _log(f"object extra params {local_id} flexible={flexible} light={light}")
        await self.send("ObjectExtraParams", body, reliable=True)

    # ---------------- inventory (Ctrl+I window) ----------------
    async def inv_fetch(self, folder_id):
        """List one folder through FetchInventoryDescendents2 (lazy: the
        browser asks for a folder when it is opened)."""
        folder_id = folder_id or self.inventory_root
        if not self.fetch_inventory_url or not folder_id:
            await self.to_browser({"type": "inv_error", "folderId": folder_id,
                                   "message": "this grid offers no inventory capability" if not self.fetch_inventory_url
                                   else "no inventory root from login"})
            return
        req = {"folders": [{"folder_id": uuidlib.UUID(folder_id), "owner_id": uuidlib.UUID(self.agent_id),
                            "fetch_folders": True, "fetch_items": True, "sort_order": 0}]}
        loop = asyncio.get_event_loop()
        try:
            status, payload = await loop.run_in_executor(
                None, self._cap_post_blocking, self.fetch_inventory_url, llsd.format_xml(req))
            if status != 200:
                raise RuntimeError(f"HTTP {status}")
            reply = llsd.parse_xml(payload)
            f = (reply.get("folders") or [{}])[0]
        except Exception as e:
            _log(f"inventory fetch {str(folder_id)[:8]} failed: {e}")
            await self.to_browser({"type": "inv_error", "folderId": folder_id, "message": str(e)})
            return
        folders = [{"id": str(c.get("category_id") or c.get("folder_id")), "name": c.get("name", ""),
                    "type": c.get("type_default", c.get("preferred_type", -1))}
                   for c in (f.get("categories") or [])]
        items = []
        for it in (f.get("items") or []):
            iid = str(it.get("item_id"))
            self.inv_items[iid] = it
            perms = it.get("permissions") or {}
            items.append({"id": iid, "name": it.get("name", ""), "desc": it.get("desc", ""),
                          "type": it.get("type"), "invType": it.get("inv_type"),
                          "assetId": str(it.get("asset_id") or ""), "flags": it.get("flags", 0),
                          "ownerMask": perms.get("owner_mask", 0)})
        await self.to_browser({"type": "inv_folder", "folderId": str(folder_id),
                               "isRoot": str(folder_id) == str(self.inventory_root),
                               "folders": folders, "items": items})

    def _inv_perm(self, it, key):
        return int((it.get("permissions") or {}).get(key, 0)) & 0xFFFFFFFF

    async def inv_rez(self, item_id, pos):
        """Rez an inventory object in front of the avatar (RezObject)."""
        it = self.inv_items.get(item_id)
        if not it:
            await self.to_browser({"type": "inv_result", "ok": False, "message": "item not loaded"})
            return
        if int(it.get("inv_type", -1)) != 6:   # INVTYPE_OBJECT
            await self.to_browser({"type": "inv_result", "ok": False, "message": "only objects can be rezzed"})
            return
        x, y, z = (float(v) for v in pos)
        perms = it.get("permissions") or {}
        sale = it.get("sale_info") or {}
        body = uuid_to_bytes(self.agent_id) + uuid_to_bytes(self.session_id) + ZERO_UUID
        # RezData: raycast bypassed, start == end == the drop point.
        body += ZERO_UUID + struct.pack("<B", 1)
        body += struct.pack("<fff", x, y, z + 1.0) + struct.pack("<fff", x, y, z)
        body += ZERO_UUID + struct.pack("<BBB", 0, 0, 0)
        body += struct.pack("<IIII", int(it.get("flags", 0)) & 0xFFFFFFFF, self._inv_perm(it, "group_mask"),
                            self._inv_perm(it, "everyone_mask"), self._inv_perm(it, "next_owner_mask"))
        # InventoryData
        body += uuid_to_bytes(item_id) + uuid_to_bytes(str(it.get("parent_id")))
        body += uuid_to_bytes(str(perms.get("creator_id") or ZERO_UUID_STR))
        body += uuid_to_bytes(str(perms.get("owner_id") or self.agent_id))
        body += uuid_to_bytes(str(perms.get("group_id") or ZERO_UUID_STR))
        body += struct.pack("<IIIII", self._inv_perm(it, "base_mask"), self._inv_perm(it, "owner_mask"),
                            self._inv_perm(it, "group_mask"), self._inv_perm(it, "everyone_mask"),
                            self._inv_perm(it, "next_owner_mask"))
        body += struct.pack("<B", 1 if perms.get("is_owner_group") else 0)
        body += ZERO_UUID   # TransactionID
        body += struct.pack("<bb", int(it.get("type", 6)), int(it.get("inv_type", 6)))
        body += struct.pack("<I", int(it.get("flags", 0)) & 0xFFFFFFFF)
        body += struct.pack("<Bi", int(sale.get("sale_type", 0)), int(sale.get("sale_price", 0)))
        body += variable_field(str(it.get("name", "")).encode("utf-8")[:62] + b"\x00", 1)
        body += variable_field(str(it.get("desc", "")).encode("utf-8")[:126] + b"\x00", 1)
        body += struct.pack("<iI", int(it.get("created_at", 0)), 0)
        _log(f"inventory rez {item_id[:8]} '{it.get('name', '')}' at ({x:.1f},{y:.1f},{z:.1f})")
        await self.send("RezObject", body, reliable=True)
        await self.to_browser({"type": "inv_result", "ok": True, "message": f"Rezzing {it.get('name', '')}"})

    async def inv_wear(self, item_id):
        """Attach an inventory object, added to what is already worn."""
        it = self.inv_items.get(item_id)
        if not it:
            await self.to_browser({"type": "inv_result", "ok": False, "message": "item not loaded"})
            return
        inv_type = int(it.get("inv_type", -1))
        if inv_type == 18:   # INVTYPE_WEARABLE: clothing/body parts need an outfit rebake
            await self.to_browser({"type": "inv_result", "ok": False,
                                   "message": "wearing clothing/body parts is not supported in the web viewer yet"})
            return
        if inv_type != 6:
            await self.to_browser({"type": "inv_result", "ok": False, "message": "only objects can be worn"})
            return
        body = uuid_to_bytes(self.agent_id) + uuid_to_bytes(self.session_id)
        body += uuid_to_bytes(item_id) + uuid_to_bytes(self.agent_id)
        body += struct.pack("<B", 0x80)   # point 0 = the object's own default, 0x80 = add, don't replace
        body += struct.pack("<IIII", int(it.get("flags", 0)) & 0xFFFFFFFF, self._inv_perm(it, "group_mask"),
                            self._inv_perm(it, "everyone_mask"), self._inv_perm(it, "next_owner_mask"))
        body += variable_field(str(it.get("name", "")).encode("utf-8")[:62] + b"\x00", 1)
        body += variable_field(str(it.get("desc", "")).encode("utf-8")[:126] + b"\x00", 1)
        _log(f"inventory wear {item_id[:8]} '{it.get('name', '')}'")
        await self.send("RezSingleAttachmentFromInv", body, reliable=True)
        await self.to_browser({"type": "inv_result", "ok": True, "message": f"Wearing {it.get('name', '')}"})

    # ---------------- outgoing browser -> sim ----------------
    async def send_chat(self, message, channel=0):
        _log(f"chat out ch={channel} '{message[:80]}' agent {self.agent_id[:8] if self.agent_id else '?'}")
        body = uuid_to_bytes(self.agent_id) + uuid_to_bytes(self.session_id)
        body += variable_field(message.encode("utf-8") + b"\x00", 2)
        body += struct.pack("<B", CHAT_TYPE_NORMAL)
        body += struct.pack("<i", channel)
        await self.send("ChatFromViewer", body, reliable=True)

    async def send_im(self, to_agent_id, message, dialog=0, session_id=None):
        # Dialog 0 = MESSAGE_FROM_AGENT, the plain 1:1 IM (llinstantmessage.h;
        # note libomv names some session dialogs differently -- SessionAdd 13
        # is the viewer's SESSION_INVITE, SessionOfflineAdd 14 is
        # SESSION_P2P_INVITE -- but the wire values match). ParentEstateID/
        # RegionID/EstateID are unknown on this single-region circuit, so they
        # go as zero -- OpenSim routes 1:1 IMs off AgentID/SessionID plus its
        # own recipient lookup. Replies inside an established session pass
        # dialog=17 with that session's id so the other side (and the sim's
        # session fan-out) recognise them as continuations, not new contacts.
        try:
            to_bytes = uuid_to_bytes(to_agent_id)
        except Exception:
            raise ValueError(f"bad agent UUID: {to_agent_id}")
        if not self.agent_id or not self.session_id:
            raise RuntimeError("not logged in")
        try:
            dialog = int(dialog)
        except (TypeError, ValueError):
            dialog = 0
        dialog = max(0, min(255, dialog))
        if session_id:
            try:
                session_bytes = uuid_to_bytes(session_id)
            except Exception:
                raise ValueError(f"bad session UUID: {session_id}")
        else:
            session_bytes = uuid_to_bytes(str(uuidlib.uuid4()))
        message = str(message or "")
        if not message.strip():
            raise ValueError("message must not be empty")
        from_name = f"{self.first_name} {self.last_name}".strip() or "Someone"
        pos = self._ref_pos()
        body = uuid_to_bytes(self.agent_id) + uuid_to_bytes(self.session_id)
        body += struct.pack("<B", 0)                        # FromGroup FALSE
        body += to_bytes                                     # ToAgentID
        body += struct.pack("<I", 0)                         # ParentEstateID
        body += uuid_to_bytes("00000000-0000-0000-0000-000000000000")
        body += struct.pack("<fff", pos[0], pos[1], pos[2])  # Position
        body += struct.pack("<B", 0)                         # Offline
        body += struct.pack("<B", dialog)                    # Dialog
        body += session_bytes                                # ID (im session)
        body += struct.pack("<I", int(time.time()))          # Timestamp
        body += variable_field(from_name.encode("utf-8") + b"\x00", 1)
        body += variable_field(message.encode("utf-8") + b"\x00", 2)
        body += variable_field(b"", 2)                       # BinaryBucket
        body += struct.pack("<I", 0)                         # EstateBlock.EstateID
        body += struct.pack("<B", 0)                         # MetaData: 0 blocks
        _log(f"im out to={to_agent_id[:8]} dialog={dialog} '{message[:80]}'")
        await self.send("ImprovedInstantMessage", body, reliable=True)

    def _parse_anim_list(self, data, pos):
        """Sender UUID + AnimationList block shared by Avatar/ObjectAnimation.

        Returns (sender_full_id, [(anim_id, seq_id)], pos). Zero-UUID entries
        (stops) are dropped -- the playing set is what the browser needs.
        """
        sender_id = bytes_to_uuid(data[pos:pos + 16]); pos += 16
        count = data[pos]; pos += 1
        anims = []
        for _ in range(count):
            anim_id = bytes_to_uuid(data[pos:pos + 16]); pos += 16
            seq_id = struct.unpack_from("<i", data, pos)[0]; pos += 4
            if anim_id != ZERO_UUID_STR:
                anims.append((anim_id, seq_id))
        return sender_id, anims, pos

    def _handle_avatar_animation(self, data, pos):
        try:
            sender_id, anims, pos = self._parse_anim_list(data, pos)
            # Skip the trailing AnimationSourceList + PhysicalAvatarEventList.
            nsrc = data[pos]; pos += 1
            pos += 16 * nsrc
            nphys = data[pos]; pos += 1
            for _ in range(nphys):
                _, pos = self._read_variable(data, pos, 1)
            self.avatar_anims[sender_id] = anims
            local_id = None
            for lid, o in self.objects.items():
                if o.get("isAvatar") and o.get("fullId") == sender_id:
                    local_id = lid
                    break
            for anim_id, _ in anims:
                if anim_id not in ANIM_CLIP_CACHE and anim_id not in IN_FLIGHT_ANIMS:
                    asyncio.ensure_future(_ensure_anim_clip(self, anim_id))
            asyncio.ensure_future(self.to_browser({
                "type": "avatar_anim", "fullId": sender_id, "localId": local_id,
                "anims": [{"id": aid, "seq": seq} for aid, seq in anims],
            }))
        except Exception as e:
            _log(f"Error handling AvatarAnimation: {e}")

    def _handle_object_animation(self, data, pos):
        try:
            sender_id, anims, _ = self._parse_anim_list(data, pos)
            self.object_anims[sender_id] = anims
            local_id = None
            for lid, o in self.objects.items():
                if not o.get("isAvatar") and o.get("fullId") == sender_id:
                    local_id = lid
                    break
            for anim_id, _ in anims:
                if anim_id not in ANIM_CLIP_CACHE and anim_id not in IN_FLIGHT_ANIMS:
                    asyncio.ensure_future(_ensure_anim_clip(self, anim_id))
            asyncio.ensure_future(self.to_browser({
                "type": "object_anim", "fullId": sender_id, "localId": local_id,
                "anims": [{"id": aid, "seq": seq} for aid, seq in anims],
            }))
        except Exception as e:
            _log(f"Error handling ObjectAnimation: {e}")

    def _handle_im(self, data, pos):
        # Inbound ImprovedInstantMessage. Plain agent messages (dialog 0) are
        # forwarded as before. Session dialogs are tracked, not dropped:
        # 13/14 invite/P2P-invite opens (and names) a session, 17 carries its
        # traffic, 18 closes it -- this is what lets anyone open a real IM
        # session with this avatar instead of timing out on the invite.
        # Anything else (typing pings, busy replies, group/Lure/inventory
        # dialogs the browser has no UI for) stays logged-and-dropped.
        from_id = bytes_to_uuid(data[pos:pos + 16]); pos += 16
        session_id = bytes_to_uuid(data[pos:pos + 16]); pos += 16
        from_group = data[pos]; pos += 1
        pos += 16  # ToAgentID (us)
        pos += 4   # ParentEstateID
        pos += 16  # RegionID
        pos += 12  # Position
        pos += 1   # Offline
        dialog = data[pos]; pos += 1
        im_id = bytes_to_uuid(data[pos:pos + 16]); pos += 16  # ID (LureID / IM session)
        pos += 4   # Timestamp
        from_name, pos = self._read_variable(data, pos, 1)
        message, pos = self._read_variable(data, pos, 2)
        fname = from_name.rstrip(b"\x00").decode("utf-8", "replace")
        mtxt = message.rstrip(b"\x00").decode("utf-8", "replace")
        if dialog == 22:   # IM_LURE_USER: inbound teleport offer
            _log(f"tp offer in from={fname} lure={im_id[:8]} msg='{mtxt[:80]}'")
            asyncio.ensure_future(self.to_browser({
                "type": "tp_offer",
                "from": fname,
                "fromId": from_id,
                "lureId": im_id,
                "message": mtxt,
            }))
            return
        if dialog == 26:   # IM_TELEPORT_REQUEST: someone asked for a TP to us
            _log(f"tp request in from={fname} msg='{mtxt[:80]}'")
            asyncio.ensure_future(self.to_browser({
                "type": "tp_request",
                "from": fname,
                "fromId": from_id,
                "sessionId": im_id,
                "message": mtxt,
            }))
            return
        if dialog in (23, 24):   # IM_LURE_ACCEPTED / IM_LURE_DECLINED
            _log(f"tp lure reply dialog={dialog} from={fname}")
            asyncio.ensure_future(self.to_browser({
                "type": "tp_reply",
                "from": fname,
                "fromId": from_id,
                "accepted": dialog == 23,
                "message": mtxt,
            }))
            return
        if dialog in (13, 14):
            self.im_sessions[session_id] = {"peer": from_id, "name": fname or "Someone"}
            _log(f"im session invite dialog={dialog} from={fname} session={session_id[:8]}")
            asyncio.ensure_future(self.to_browser({
                "type": "im",
                "from": fname,
                "fromId": from_id,
                "message": mtxt,
                "sessionId": session_id,
                "invite": True,
            }))
            return
        if dialog == 17:
            self.im_sessions.setdefault(session_id, {"peer": from_id, "name": fname or "Someone"})
            _log(f"im session msg from={fname} session={session_id[:8]} msg='{mtxt[:120]}'")
            asyncio.ensure_future(self.to_browser({
                "type": "im",
                "from": fname,
                "fromId": from_id,
                "message": mtxt,
                "sessionId": session_id,
            }))
            return
        if dialog == 18:
            self.im_sessions.pop(session_id, None)
            _log(f"im session leave from={fname} session={session_id[:8]}")
            asyncio.ensure_future(self.to_browser({
                "type": "im",
                "from": fname,
                "fromId": from_id,
                "message": "",
                "sessionId": session_id,
                "left": True,
            }))
            return
        if dialog in (32, 33):   # IM_GROUP_NOTICE / IM_GROUP_NOTICE_REQUESTED
            try:
                bucket, _ = self._read_variable(data, pos, 2)
            except Exception:
                bucket = b""
            note = _parse_group_notice(mtxt, bytes(bucket))
            _log(f"group notice from={fname} group={note['groupId'][:8]} subject='{note['subject'][:80]}'")
            asyncio.ensure_future(self.to_browser({
                "type": "group_notice",
                "from": fname,
                "fromId": from_id,
                **note,
            }))
            return
        if dialog != 0 or from_group:
            _log(f"im in dialog={dialog} group={from_group} from={fname} (dropped)")
            return
        _log(f"im in from={fname} msg='{mtxt[:120]}'")
        asyncio.ensure_future(self.to_browser({
            "type": "im",
            "from": fname,
            "fromId": from_id,
            "message": mtxt,
        }))

    # ---------------- friends ----------------
    def _push_friends(self):
        friends = [{"id": fid, "name": f.get("name") or "", "online": bool(f.get("online"))}
                   for fid, f in self.friends.items()]
        asyncio.ensure_future(self.to_browser({"type": "friends", "friends": friends}))

    def _handle_friend_presence(self, data, pos, online):
        changed = False
        for fid in _parse_agent_block_list(data, pos):
            f = self.friends.get(fid)
            if f is not None and f.get("online") != online:
                f["online"] = online
                changed = True
        if changed:
            self._push_friends()

    def _handle_uuid_name_reply(self, data, pos):
        changed = False
        for aid, name in _parse_uuid_name_reply(data, pos):
            f = self.friends.get(aid)
            if f is not None and name and f.get("name") != name:
                f["name"] = name
                changed = True
        if changed:
            self._push_friends()

    async def request_friend_names(self):
        ids = list(self.friends)
        for i in range(0, len(ids), 50):
            batch = ids[i:i + 50]
            body = bytes([len(batch)]) + b"".join(uuid_to_bytes(x) for x in batch)
            await self.send("UUIDNameRequest", body, reliable=True)

    async def send_agent_update(self):
        import math
        yaw = self.yaw
        # Three.js uses local -Z as forward; OpenSim avatars use local +X.
        # After the scene's (x, y, z) -> (x, z, -y) frame conversion, Three
        # yaw maps to OpenSim yaw + PI/2. Sending the raw Three yaw made visual
        # east become simulator south, stranding the real avatar at Y=0 while
        # the browser prediction walked along the rock path.
        sim_yaw = (yaw + math.pi * 1.5) % (math.pi * 2.0) - math.pi
        # Body-rotation quaternion around Z, packed as xyz with positive w
        # implied by the wire decoder. Wrapping above keeps cos(angle/2) >= 0.
        qz = math.sin(sim_yaw / 2.0)
        body_rot = struct.pack("<fff", 0.0, 0.0, qz)  # w implied by unpackFromVector3 on sim side
        head_rot = body_rot
        cam_at_x, cam_at_y = -math.sin(yaw), math.cos(yaw)
        body = uuid_to_bytes(self.agent_id) + uuid_to_bytes(self.session_id)
        body += body_rot
        body += head_rot
        body += struct.pack("<B", 0)  # State
        # CameraCenter drives the sim's own update-queue priority: OpenSim sorts
        # pending object updates by distance from this point. Falling back to a
        # hardcoded region centre meant that until the browser sent its first
        # move, the sim prioritised objects ~178m from an avatar spawned near a
        # corner -- so the initial flood, the part that actually hurts, arrived
        # in an order uncorrelated with what was in front of you. Track the
        # avatar until the browser reports a real camera.
        cx, cy, cz = self.cam_pos if self.cam_pos else self._ref_pos()
        body += struct.pack("<fff", cx, cy, cz)      # CameraCenter
        body += struct.pack("<fff", cam_at_x, cam_at_y, 0.0)  # CameraAtAxis
        body += struct.pack("<fff", -cam_at_y, cam_at_x, 0.0)  # CameraLeftAxis
        body += struct.pack("<fff", 0.0, 0.0, 1.0)      # CameraUpAxis
        # Feeds ScenePresence.DrawDistance, which gates ObjectsCullingByDistance.
        # Matching it to our own draw distance lets the sim cull upstream instead
        # of us paying to receive, parse and then discard the far half of the
        # region -- with a margin so objects just past the edge are already in
        # flight by the time walking forward brings them into range.
        body += struct.pack("<f", self.DROP_DISTANCE)    # Far
        body += struct.pack("<I", self.keys)             # ControlFlags
        body += struct.pack("<B", 0)                      # Flags
        await self.send("AgentUpdate", body)

    async def _agent_update_loop(self):
        # This task is the only thing that ever tells the sim which movement
        # keys are held -- nothing else sends ControlFlags. It used to wrap the
        # whole loop in `except Exception: pass`, so a single failed send ended
        # it for good: the avatar could not move again for the rest of the
        # session, silently, while chat and object updates carried on and made
        # the session look healthy. A connected UDP socket reports an earlier
        # ICMP port-unreachable as ECONNREFUSED on the *next* send, so one
        # transient failure here is both plausible and survivable. Log it and
        # keep sending. CancelledError derives from BaseException, so logout's
        # cancel() still stops the loop instead of being retried forever.
        fails = 0
        while self.alive:
            try:
                await self.send_agent_update()
                fails = 0
            except Exception as e:
                fails += 1
                if fails == 1 or fails % 50 == 0:
                    _log(f"agent update send failed ({fails} in a row): {e!r}")
            await asyncio.sleep(0.1)

    async def send_delete(self, local_id):
        """Delete an object, as the viewer's Delete: DeRezObject with
        destination 6 (DeRezAction.Delete). The sim checks the permission and
        moves it to the owner's Trash; a refused delete simply does nothing."""
        _log(f"delete localId={local_id}")
        body = uuid_to_bytes(self.agent_id) + uuid_to_bytes(self.session_id)
        body += ZERO_UUID + struct.pack("<B", 6) + ZERO_UUID      # GroupID, Destination, DestinationID
        body += uuidlib.uuid4().bytes + struct.pack("<BB", 1, 0)  # TransactionID, PacketCount, PacketNumber
        body += struct.pack("<B", 1) + struct.pack("<I", local_id)
        await self.send("DeRezObject", body, reliable=True)

    async def send_touch(self, local_id):
        _log(f"touch localId={local_id} agent {self.agent_id[:8] if self.agent_id else '?'}")
        agent = uuid_to_bytes(self.agent_id) + uuid_to_bytes(self.session_id)
        # One SurfaceInfo block (UV, ST, FaceIndex=0, Pos, Normal, Binormal) so
        # scripts calling llDetectedTouchFace/Pos work on every OpenSim build.
        surf = struct.pack("<B", 1) + struct.pack("<fff fff i fff fff fff",
            0, 0, 0,  0, 0, 0,  0,  0, 0, 0,  0, 0, 1,  1, 0, 0)
        grab_body = agent + struct.pack("<I", local_id) + struct.pack("<fff", 0, 0, 0) + surf
        await self.send("ObjectGrab", grab_body, reliable=True)
        await asyncio.sleep(0.15)
        degrab_body = agent + struct.pack("<I", local_id) + surf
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

    async def set_always_run(self, run):
        if run == getattr(self, "always_run", False) or not self.alive or not self.agent_id:
            return
        self.always_run = run
        agent = uuid_to_bytes(self.agent_id) + uuid_to_bytes(self.session_id)
        await self.send("SetAlwaysRun", agent + struct.pack("<B", int(run)), reliable=True)

    async def send_stand(self):
        _log(f"stand agent {self.agent_id[:8] if self.agent_id else '?'}")
        self.keys |= CTRL_STAND_UP
        await self.send_agent_update()
        self.keys &= ~CTRL_STAND_UP

    async def send_teleport_local(self, x, y, z, handle=None, timeout=6.0):
        """Same-region teleport (TeleportLocationRequest -> TeleportLocal).

        The browser cannot simply move its own playerPos: the sim keeps sending
        the agent's real position, and the client would be snapped straight back
        to it. The move has to be asked for here so the sim is the one that
        relocates the agent.
        """
        if not self.alive or not self.agent_id or not self.sock:
            return
        if not self.region_handle:
            _log("teleport: no region handle yet, ignoring")
            await self.to_browser({"type": "teleport_result", "ok": False, "reason": "region not ready yet"})
            return
        _log(f"teleport local to ({x:.1f},{y:.1f},{z:.1f})")
        # The sim answers TeleportLocal or TeleportFailed; silence (dropped
        # request, invalid spot it just ignores) would otherwise look like
        # nothing happened at all.
        self._tp_seq = getattr(self, "_tp_seq", 0) + 1
        seq = self._tp_seq

        async def _watchdog():
            await asyncio.sleep(timeout)
            if getattr(self, "_tp_seq", 0) == seq:
                _log("teleport: no answer from the sim")
                await self.to_browser({"type": "teleport_result", "ok": False, "reason": "no answer from the sim"})
        asyncio.ensure_future(_watchdog())
        body = uuid_to_bytes(self.agent_id) + uuid_to_bytes(self.session_id)
        body += struct.pack("<Q", handle if handle else self.region_handle)
        body += struct.pack("<fff", x, y, z)          # Position
        body += struct.pack("<fff", 1.0, 0.0, 0.0)    # LookAt
        await self.send("TeleportLocationRequest", body, reliable=True)

    async def send_start_lure(self, target_id, message=""):
        """Offer a teleport to `target_id` (StartLure -> recipient sees IM_LURE_USER)."""
        if not self.alive or not self.agent_id or not self.session_id or not self.sock:
            raise RuntimeError("not logged in")
        target_bytes = uuid_to_bytes(target_id)
        msg = (str(message or "").strip() or "Join me here!")[:250]
        body = uuid_to_bytes(self.agent_id) + uuid_to_bytes(self.session_id)
        body += struct.pack("<B", 0)                              # Info.LureType (sim fills)
        body += variable_field(msg.encode("utf-8") + b"\x00", 1)  # Info.Message
        body += struct.pack("<B", 1) + target_bytes               # TargetData (count=1)
        _log(f"start lure to={target_id[:8]} msg='{msg[:60]}'")
        await self.send("StartLure", body, reliable=True)

    async def send_teleport_lure_request(self, lure_id):
        """Accept an incoming teleport offer (TeleportLureRequest, TELEPORT_FLAGS_VIA_LURE=4)."""
        if not self.alive or not self.agent_id or not self.session_id or not self.sock:
            raise RuntimeError("not logged in")
        lure_bytes = uuid_to_bytes(lure_id)
        body = uuid_to_bytes(self.agent_id) + uuid_to_bytes(self.session_id)
        body += lure_bytes + struct.pack("<I", 4)                 # LureID + TELEPORT_FLAGS_VIA_LURE
        _log(f"accept lure id={lure_id[:8]}")
        await self.send("TeleportLureRequest", body, reliable=True)

    async def send_teleport_region(self, gx, gy, x, y, z):
        """Teleport to another region, in-session (no relogin).

        gx, gy are the region's grid coordinates (what MapBlockReply reports);
        the region handle is their metre position packed X<<32 | Y. The sim
        answers with a TeleportFinish event (event queue) naming the new sim's
        address and seed capability; _complete_teleport follows it. Hypergrid
        destinations work the same way once linked (a map search for
        'host:port:Region' creates the link and returns its grid position).
        """
        try:
            handle = ((int(gx) * 256) << 32) | (int(gy) * 256)
        except (TypeError, ValueError):
            await self.to_browser({"type": "teleport_result", "ok": False, "reason": "bad region position"})
            return
        _log(f"teleport to region grid=({gx},{gy}) handle={handle} pos=({x:.0f},{y:.0f},{z:.0f})")
        # Crossing grids (Hypergrid) goes through the gatekeeper and is slow.
        await self.send_teleport_local(x, y, z, handle=handle, timeout=45.0)

    @staticmethod
    def _llsd_handle(v):
        """RegionHandle in an event-queue body: 8 big-endian bytes (binary) or an integer."""
        if isinstance(v, (bytes, bytearray)):
            return int.from_bytes(bytes(v)[:8], "big")
        try:
            return int(v)
        except (TypeError, ValueError):
            return 0

    async def _complete_teleport(self, info):
        """Follow a TeleportFinish: move the UDP circuit to the new sim and
        restart everything that was bound to the old one (the same steps a
        login performs after the XML-RPC reply, minus the XML-RPC)."""
        try:
            ip_raw = info.get("SimIP")
            if isinstance(ip_raw, (bytes, bytearray)) and len(ip_raw) == 4:
                sim_ip = ".".join(str(b) for b in ip_raw)
            else:
                sim_ip = str(ip_raw)
            # Unsigned values (port, sizes) may arrive as big-endian binary,
            # like the handle; int() on those bytes failed the whole teleport.
            sim_port = self._llsd_handle(info.get("SimPort"))
            seed = info.get("SeedCapability")
            handle = self._llsd_handle(info.get("RegionHandle"))
            rsx = self._llsd_handle(info.get("RegionSizeX")) or 256
            rsy = self._llsd_handle(info.get("RegionSizeY")) or 256
        except Exception as e:
            _log(f"teleport finish unreadable: {e!r} {info!r}")
            await self.to_browser({"type": "teleport_result", "ok": False, "reason": "bad TeleportFinish from the sim"})
            return
        _log(f"teleport finish -> {sim_ip}:{sim_port} handle={handle} size={rsx}x{rsy}")
        self._tp_seq = getattr(self, "_tp_seq", 0) + 1   # cancels the watchdog
        # Stop everything tied to the old circuit.
        for name in ("_send_task", "_visibility_task", "_cache_task", "_cache_miss_task"):
            t = getattr(self, name, None)
            if t:
                t.cancel()
                setattr(self, name, None)
        recv_task = getattr(self, "_recv_task", None)
        self._recv_task = None
        if recv_task is not None and recv_task is not asyncio.current_task():
            recv_task.cancel()
            await asyncio.gather(recv_task, return_exceptions=True)
        if self.sock:
            self.sock.close()
            self.sock = None
        # New circuit.
        self.sim_host = (sim_ip, sim_port)
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.sock.setblocking(False)
        self.sock.connect(self.sim_host)
        self.region_handle = handle
        self._tp_arriving = True
        self.region_size = [rsx, rsy]
        self.region_key = None
        self.objects = {}
        self.object_crcs = {}
        self.pbr_overrides = {}
        self._cache_miss_queue = []
        self._cache_miss_sent = {}
        self._sent_to_browser = set()
        self._visibility_cells = {}
        self._visibility_cells_dirty = True
        self._browser_objects = {}
        self._browser_transforms = {}
        self.avatar_anims = {}
        self.object_anims = {}
        await self.to_browser({"type": "scene_reset", "reason": "teleport"})
        await self.to_browser({"type": "region_changed", "regionSize": [rsx, rsy], "handle": str(handle)})
        self.alive = True
        self._recv_task = asyncio.ensure_future(self._recv_loop())
        await self._handshake()
        self._send_task = asyncio.ensure_future(self._agent_update_loop())
        self._visibility_task = asyncio.ensure_future(self._visibility_loop())
        self.event_queue_url = None
        self._eq_task = None
        if seed:
            asyncio.ensure_future(self._negotiate_caps(seed))

    async def send_request_object_properties(self, target_full_id):
        _log(f"request object properties {target_full_id}")
        if not self.alive or not self.agent_id or not self.sock:
            return
        agent = uuid_to_bytes(self.agent_id) + uuid_to_bytes(self.session_id)
        body = agent + struct.pack("<I", 0) + uuid_to_bytes(target_full_id)
        await self.send("RequestObjectPropertiesFamily", body, reliable=False)

    async def wait_object_properties(self, full_id, timeout=10.0):
        """Request an object's name/desc and wait for the sim's reply.

        The sim answers with ObjectPropertiesFamily (or ObjectProperties);
        both handlers resolve registered waiters via _resolve_prop_waiters
        while still forwarding to the browser as before. Raises
        asyncio.TimeoutError when the sim stays silent.
        """
        key = str(full_id).lower()
        loop = asyncio.get_event_loop()
        fut = loop.create_future()
        self._prop_waiters.setdefault(key, []).append(fut)
        try:
            await self.send_request_object_properties(full_id)
            return await asyncio.wait_for(fut, timeout)
        finally:
            lst = self._prop_waiters.get(key)
            if lst:
                try:
                    lst.remove(fut)
                except ValueError:
                    pass
                if not lst:
                    self._prop_waiters.pop(key, None)
            if not fut.done():
                fut.cancel()

    async def logout(self):
        _log(f"logout agent {self.agent_id[:8] if self.agent_id else '?'} alive={self.alive}")
        self.alive = False
        for task in list(getattr(self, "_background_tasks", ())):
            try:
                task.cancel()
            except Exception:
                pass
        if getattr(self, "_background_tasks", None):
            try:
                await asyncio.gather(*self._background_tasks, return_exceptions=True)
            except Exception:
                pass
            self._background_tasks.clear()
        try:
            ACTIVE_SESSIONS.discard(self)
        except Exception:
            pass
        if self._send_task:
            self._send_task.cancel()
            self._send_task = None
        if self._cache_miss_task:
            self._cache_miss_task.cancel()
            self._cache_miss_task = None
        if self._visibility_task:
            self._visibility_task.cancel()
            self._visibility_task = None
        if self._cache_task:
            self._cache_task.cancel()
            self._cache_task = None
        if self.region_key and self._cache_dirty and not _object_cache_fresh(self.region_key, 15.0):
            try:
                snapshot = self._cache_snapshot()
                await asyncio.get_event_loop().run_in_executor(
                    None, _object_cache_store, self.region_key, snapshot)
                _log(f"object cache saved {len(snapshot)} entries for {self.region_key}")
            except Exception as e:
                _log(f"object cache save on logout failed: {e}")
        if self.agent_id and self.sock:
            body = uuid_to_bytes(self.agent_id) + uuid_to_bytes(self.session_id)
            try:
                await self.send("LogoutRequest", body, reliable=True)
            except Exception:
                pass
        # The receive loop holds an event-loop reader on this socket. Closing
        # the socket under it leaves asyncio's selector holding a stale entry for
        # the fd number; when the OS hands that number to a new connection,
        # add_reader() only swaps the callback and never registers the new socket
        # with epoll, so that connection's data sits unread forever. Cancel the
        # loop first so it removes its own reader, then close.
        recv_task = getattr(self, "_recv_task", None)
        self._recv_task = None
        if recv_task is not None and recv_task is not asyncio.current_task():
            recv_task.cancel()
            await asyncio.gather(recv_task, return_exceptions=True)
        if self.sock:
            self.sock.close()
            self.sock = None

    # ---------------- incoming sim -> browser ----------------
    async def _recv_loop(self):
        # Same failure shape as _agent_update_loop above: `except Exception:
        # break` meant one transient recv error permanently stopped every
        # inbound packet -- no object updates, no chat, no position
        # corrections -- without a single line in the log to say so. Retry,
        # and only give up after a sustained run of failures. A socket closed
        # at logout ends the loop through self.alive first.
        #
        # One persistent reader callback wakes this loop; datagrams are then
        # read straight off the non-blocking socket. loop.sock_recv() instead
        # registered and removed a reader and built a future for every single
        # datagram, which was a top cost under load. logout() cancels this task
        # before closing the socket, and the finally below removes the reader,
        # so the selector never keeps a stale entry for a recycled fd.
        loop = asyncio.get_event_loop()
        sock = self.sock
        ready = asyncio.Event()
        fails = 0

        def failed(e):
            nonlocal fails
            fails += 1
            if fails == 1 or fails % 50 == 0:
                _log(f"sim recv failed ({fails} in a row): {e!r}")
            if fails >= 200:
                _log("sim recv: giving up after 200 consecutive failures")
                return True
            return False

        try:
            loop.add_reader(sock, ready.set)
        except NotImplementedError:
            # Windows' default ProactorEventLoop (desktop.py, or bridge.py run
            # natively) has no add_reader: every inbound packet was lost. There
            # sock_recv is the loop's own overlapped-I/O path, with none of the
            # per-datagram reader churn the selector loop pays for it.
            while self.alive:
                try:
                    data = await loop.sock_recv(sock, 4096)
                except Exception as e:
                    if failed(e):
                        return
                    await asyncio.sleep(0.05)
                    continue
                fails = 0
                await self._handle_packet(data)
            return
        try:
            while self.alive:
                await ready.wait()
                ready.clear()
                for _ in range(256):
                    if not self.alive:
                        return
                    try:
                        data = sock.recv(4096)
                    except (BlockingIOError, InterruptedError):
                        break
                    except Exception as e:
                        if failed(e):
                            return
                        await asyncio.sleep(0.05)
                        ready.set()
                        break
                    fails = 0
                    await self._handle_packet(data)
                else:
                    ready.set()               # 256 in a row: let other tasks run, then continue
                    await asyncio.sleep(0)
        finally:
            try:
                loop.remove_reader(sock)
            except Exception:
                pass

    async def _handle_packet(self, raw):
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
            elif name in ("OnlineNotification", "OfflineNotification"):
                self._handle_friend_presence(data, pos, name == "OnlineNotification")
            elif name == "UUIDNameReply":
                self._handle_uuid_name_reply(data, pos)
            elif name == "LoadURL":
                self._handle_load_url(data, pos)
            elif name == "ScriptDialog":
                self._handle_script_dialog(data, pos)
            elif name == "ScriptQuestion":
                self._handle_script_question(data, pos)
            elif name == "AlertMessage":
                self._handle_alert_message(data, pos)
            elif name == "AvatarAnimation":
                self._handle_avatar_animation(data, pos)
            elif name in ("SoundTrigger", "AttachedSound", "AttachedSoundGainChange", "PreloadSound"):
                self._handle_sound(name, data, pos)
            elif name == "ObjectAnimation":
                self._handle_object_animation(data, pos)
            elif name == "GenericStreamingMessage":
                self._handle_generic_streaming(data, pos)
            elif name == "ImprovedInstantMessage":
                self._handle_im(data, pos)
            elif name == "ObjectUpdateCompressed":
                await self._handle_object_update_compressed(data, pos)
            elif name == "ObjectUpdateCached":
                await self._handle_object_update_cached(data, pos)
            elif name == "ImprovedTerseObjectUpdate":
                await self._handle_terse_update(data, pos)
            elif name == "ObjectUpdate":
                await self._handle_object_update_full(data, pos)
            elif name == "KillObject":
                self._handle_kill_object(data, pos)
            elif name == "AgentMovementComplete":
                self._handle_movement_complete(data, pos)
            elif name == "TeleportLocal":
                self._handle_teleport_local(data, pos)
            elif name == "TeleportFailed":
                pos += 16  # AgentID
                reason, pos = self._read_variable(data, pos, 1)
                reason = reason.rstrip(b"\x00").decode("utf-8", "replace") or "refused by the sim"
                _log(f"teleport failed: {reason}")
                self._tp_seq = getattr(self, "_tp_seq", 0) + 1   # cancels the watchdog
                asyncio.ensure_future(self.to_browser({"type": "teleport_result", "ok": False, "reason": reason}))
            elif name == "MapBlockReply":
                self._handle_map_block_reply(data, pos)
            elif name == "RegionHandshake":
                self._handle_region_handshake(data, pos)
            elif name == "AvatarAppearance":
                self._handle_avatar_appearance(data, pos)
            elif name == "LayerData":
                await self._handle_layer_data(data, pos)
            elif name == "ObjectPropertiesFamily":
                self._handle_object_properties_family(data, pos)
            elif name == "ReplyTaskInventory":
                await self._handle_reply_task_inventory(data, pos)
            elif name == "SendXferPacket":
                await self._handle_send_xfer_packet(data, pos)
            elif name == "ObjectProperties":
                self._handle_object_properties(data, pos)
            elif name == "SimulatorViewerTimeMessage":
                self._handle_viewer_time(data, pos)
        except Exception as e:
            print(f"[bridge] parse error in {name}: {e}")

    async def _ack(self, seq):
        try:
            await self.send("PacketAck", struct.pack("<B", 1) + struct.pack("<I", seq))
        except Exception:
            pass

    def _event_queue_poll_blocking(self, ack):
        """One EventQueueGet long-poll. Returns (status, parsed LLSD or None)."""
        parsed = urllib.parse.urlsplit(self.event_queue_url)
        if (parsed.scheme or "").lower() == "https":
            conn = http.client.HTTPSConnection(parsed.hostname, parsed.port or 443, timeout=70)
        else:
            conn = http.client.HTTPConnection(parsed.hostname, parsed.port or 80, timeout=70)
        req = {"done": False}
        if ack is not None:
            req["ack"] = ack
        try:
            conn.request("POST", _cap_path(parsed), llsd.format_xml(req),
                         {"Content-Type": "application/llsd+xml"})
            resp = conn.getresponse()
            raw = resp.read()
        finally:
            conn.close()
        if resp.status != 200 or not raw:
            return resp.status, None
        return 200, llsd.parse(raw)

    async def _event_queue_loop(self):
        """Poll the event queue for the session's lifetime. Only
        ParcelProperties is acted on (parcel name + music URL to the browser);
        every other event is acknowledged and ignored, as before this loop
        existed nothing read them at all."""
        loop = asyncio.get_event_loop()
        ack = None
        errors = 0
        _log("event queue: polling")
        while self.alive and self.event_queue_url:
            try:
                status, res = await loop.run_in_executor(None, self._event_queue_poll_blocking, ack)
            except Exception as e:
                errors += 1
                if errors in (1, 10) or errors % 100 == 0:
                    _log(f"event queue poll error ({errors}): {e!r}")
                await asyncio.sleep(min(30, 1 + errors))
                continue
            if status in (404, 410):          # queue gone (region left / logout)
                _log(f"event queue closed: HTTP {status}")
                break
            if status != 200:                 # 502/499: poll timed out empty
                continue
            errors = 0
            ack = res.get("id", ack) if isinstance(res, dict) else ack
            for ev in (res.get("events") or []) if isinstance(res, dict) else []:
                try:
                    if ev.get("message") == "TeleportFinish":
                        infos = (ev.get("body") or {}).get("Info") or [{}]
                        # This queue belongs to the old region: stop polling it
                        # and let _complete_teleport start the new one.
                        self.event_queue_url = None
                        self._eq_task = None
                        asyncio.ensure_future(self._complete_teleport(infos[0]))
                        return
                    if ev.get("message") == "ParcelProperties":
                        self._handle_parcel_properties(ev.get("body") or {})
                    elif ev.get("message") == "ChatterBoxInvitation":
                        self._handle_chatterbox_invitation(ev.get("body") or {})
                    elif ev.get("message") == "ChatterBoxSessionAgentListUpdates":
                        body = ev.get("body") or {}
                        asyncio.ensure_future(self.to_browser({
                            "type": "voice_call_agents",
                            "sessionId": str(body.get("session_id") or ""),
                        }))
                except Exception as e:
                    _log(f"event queue: {ev.get('message')} handling failed: {e}")

    def _handle_chatterbox_invitation(self, body):
        voice = body.get("voice")
        if not isinstance(voice, dict):
            return
        sid = str(body.get("session_id") or "")
        from_name = str(body.get("from_name") or body.get("session_name") or "Someone")
        from_id = str(body.get("from_id") or "")
        ch_uri = str(voice.get("channel_uri") or sid)
        creds = str(voice.get("channel_credentials") or "")
        _log(f"voice call invite from={from_name} session={sid[:8]} channel={ch_uri[:8]}")
        asyncio.ensure_future(self.to_browser({
            "type": "voice_call_invite",
            "sessionId": sid,
            "from": from_name,
            "fromId": from_id,
            "channelUri": ch_uri,
            "credentials": creds,
        }))

    def _handle_parcel_properties(self, body):
        pd = (body.get("ParcelData") or [{}])[0]
        music = str(pd.get("MusicURL") or "").strip()
        name = str(pd.get("Name") or "")
        if music:
            # Whitelist for the /music relay: only URLs the sim handed us.
            self.music_urls = getattr(self, "music_urls", set())
            self.music_urls.add(music)
        if (name, music) != getattr(self, "_last_parcel", None):
            self._last_parcel = (name, music)
            _log(f"parcel '{name}' music={music or '-'}")
        asyncio.ensure_future(self.to_browser({
            "type": "parcel", "name": name, "musicUrl": music,
            "localId": pd.get("LocalID")}))

    def _handle_sound(self, name, data, pos):
        """Forward in-world sound events to the browser, which fetches the
        Ogg asset from /sound/<id> and plays it positionally."""
        if name == "SoundTrigger":
            sound_id = bytes_to_uuid(data[pos:pos + 16])
            object_id = bytes_to_uuid(data[pos + 32:pos + 48])
            parent_id = bytes_to_uuid(data[pos + 48:pos + 64])
            handle = struct.unpack_from("<Q", data, pos + 64)[0]
            x, y, z, gain = struct.unpack_from("<ffff", data, pos + 72)
            msg = {"type": "sound_trigger", "soundId": sound_id, "objectId": object_id,
                   "parentId": parent_id, "handle": str(handle),
                   "pos": [round(x, 2), round(y, 2), round(z, 2)], "gain": round(gain, 3)}
        elif name == "AttachedSound":
            sound_id = bytes_to_uuid(data[pos:pos + 16])
            object_id = bytes_to_uuid(data[pos + 16:pos + 32])
            gain, flags = struct.unpack_from("<fB", data, pos + 48)
            msg = {"type": "attached_sound", "soundId": sound_id, "objectId": object_id,
                   "gain": round(gain, 3), "flags": flags}
        elif name == "AttachedSoundGainChange":
            object_id = bytes_to_uuid(data[pos:pos + 16])
            gain = struct.unpack_from("<f", data, pos + 16)[0]
            msg = {"type": "sound_gain", "objectId": object_id, "gain": round(gain, 3)}
        else:  # PreloadSound: Variable block of (ObjectID, OwnerID, SoundID)
            n = data[pos]
            ids = []
            for i in range(n):
                q = pos + 1 + i * 48
                if q + 48 > len(data):
                    break
                ids.append(bytes_to_uuid(data[q + 32:q + 48]))
            msg = {"type": "sound_preload", "soundIds": ids}
        asyncio.ensure_future(self.to_browser(msg))

    def _read_variable(self, data, pos, prefix_bytes):
        if prefix_bytes == 1:
            n = data[pos]
            pos += 1
        else:
            n = struct.unpack("<H", data[pos:pos + 2])[0]
            pos += 2
        val = data[pos:pos + n]
        return val, pos + n

    @staticmethod
    def _txt(b):
        return b.rstrip(b"\x00").decode("utf-8", "replace")

    def _handle_script_dialog(self, data, pos):
        """llDialog / llTextBox: object, message, channel and the button labels."""
        try:
            object_id = bytes_to_uuid(data[pos:pos + 16]); pos += 16
            first, pos = self._read_variable(data, pos, 1)
            last, pos = self._read_variable(data, pos, 1)
            obj_name, pos = self._read_variable(data, pos, 1)
            message, pos = self._read_variable(data, pos, 2)
            channel = struct.unpack_from("<i", data, pos)[0]; pos += 4
            pos += 16  # ImageID
            count = data[pos]; pos += 1
            buttons = []
            for _ in range(count):
                label, pos = self._read_variable(data, pos, 1)
                buttons.append(self._txt(label))
        except Exception as e:
            _log(f"ScriptDialog parse failed: {e}")
            return
        owner = (self._txt(first) + " " + self._txt(last)).strip()
        textbox = buttons == ["!!llTextBox!!"]
        _log(f"script dialog obj={self._txt(obj_name)} ch={channel} buttons={len(buttons)} textbox={textbox}")
        asyncio.ensure_future(self.to_browser({
            "type": "script_dialog", "objectId": object_id, "name": self._txt(obj_name), "owner": owner,
            "message": self._txt(message), "channel": channel, "buttons": buttons, "textbox": textbox}))

    def _handle_script_question(self, data, pos):
        """llRequestPermissions: ask the user which of the requested permissions to grant."""
        try:
            task_id = bytes_to_uuid(data[pos:pos + 16]); pos += 16
            item_id = bytes_to_uuid(data[pos:pos + 16]); pos += 16
            obj_name, pos = self._read_variable(data, pos, 1)
            owner, pos = self._read_variable(data, pos, 1)
            questions = struct.unpack_from("<i", data, pos)[0]
        except Exception as e:
            _log(f"ScriptQuestion parse failed: {e}")
            return
        _log(f"script question obj={self._txt(obj_name)} mask={questions:#x}")
        asyncio.ensure_future(self.to_browser({
            "type": "script_question", "taskId": task_id, "itemId": item_id, "name": self._txt(obj_name),
            "owner": self._txt(owner), "questions": questions}))

    def _handle_alert_message(self, data, pos):
        try:
            message, pos = self._read_variable(data, pos, 1)
        except Exception:
            return
        text = self._txt(message)
        _log(f"alert: {text[:120]}")
        asyncio.ensure_future(self.to_browser({"type": "alert", "message": text}))

    async def send_script_dialog_reply(self, object_id, channel, index, label):
        agent = uuid_to_bytes(self.agent_id) + uuid_to_bytes(self.session_id)
        body = agent + uuid_to_bytes(object_id) + struct.pack("<ii", int(channel), int(index))
        body += variable_field(str(label).encode("utf-8") + b"\x00", 1)
        _log(f"script dialog reply ch={channel} idx={index} label={str(label)[:40]!r}")
        await self.send("ScriptDialogReply", body, reliable=True)

    async def send_script_answer(self, task_id, item_id, questions):
        agent = uuid_to_bytes(self.agent_id) + uuid_to_bytes(self.session_id)
        body = agent + uuid_to_bytes(task_id) + uuid_to_bytes(item_id) + struct.pack("<i", int(questions))
        _log(f"script answer mask={int(questions):#x}")
        await self.send("ScriptAnswerYes", body, reliable=True)

    def _handle_load_url(self, data, pos):
        """llLoadURL: the script offers a page. The browser asks the user before opening it."""
        try:
            obj_name, pos = self._read_variable(data, pos, 1)
            pos += 16 + 16 + 1  # ObjectID, OwnerID, OwnerIsGroup
            message, pos = self._read_variable(data, pos, 1)
            url, pos = self._read_variable(data, pos, 1)
        except Exception as e:
            _log(f"LoadURL parse failed: {e}")
            return
        url = url.rstrip(b"\x00").decode("utf-8", "replace")
        if not url.lower().startswith(("http://", "https://")):
            _log(f"LoadURL ignored (not http/https): {url[:80]!r}")
            return
        name = obj_name.rstrip(b"\x00").decode("utf-8", "replace")
        msg = message.rstrip(b"\x00").decode("utf-8", "replace")
        _log(f"load url from={name} url={url[:120]}")
        asyncio.ensure_future(self.to_browser({"type": "load_url", "name": name, "message": msg, "url": url}))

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

    async def send_map_name_request(self, name):
        """Ask the grid for regions whose name starts with `name`."""
        if not self.alive or not self.agent_id or not self.sock:
            return
        agent = uuid_to_bytes(self.agent_id) + uuid_to_bytes(self.session_id)
        # Flags=2 is the viewer's normal layer flag; EstateID/Godlike are
        # filled in by the sim.
        body = agent + struct.pack("<II", 2, 0) + b"\x00"
        body += variable_field(name.encode("utf-8") + b"\x00", 1)
        self._map_browse_until = 0.0
        await self.send("MapNameRequest", body, reliable=False)

    async def send_map_browse_request(self, radius=32):
        """Ask for every region within `radius` grid cells of this one (the
        map window's picture list)."""
        if not self.alive or not self.agent_id or not self.sock or not self.region_handle:
            return
        gx, gy = (self.region_handle >> 32) // 256, (self.region_handle & 0xFFFFFFFF) // 256
        body = uuid_to_bytes(self.agent_id) + uuid_to_bytes(self.session_id)
        body += struct.pack("<IIB", 2, 0, 0)  # Flags, EstateID, Godlike
        body += struct.pack("<HHHH", max(0, gx - radius), min(65535, gx + radius),
                            max(0, gy - radius), min(65535, gy + radius))
        # The answer is an ordinary MapBlockReply, possibly several packets.
        self._map_browse_until = time.monotonic() + 8.0
        await self.send("MapBlockRequest", body, reliable=True)

    def _handle_map_block_reply(self, data, pos):
        pos += 16 + 4  # AgentData: AgentID, Flags
        count = data[pos]; pos += 1
        regions = []
        for _ in range(count):
            x, y = struct.unpack_from("<HH", data, pos); pos += 4
            nlen = data[pos]; pos += 1
            rname = data[pos:pos + nlen].rstrip(b"\x00").decode("utf-8", "replace"); pos += nlen
            access, flags = struct.unpack_from("<BI", data, pos); pos += 5
            water, agents = struct.unpack_from("<BB", data, pos); pos += 2
            image = bytes_to_uuid(data[pos:pos + 16]); pos += 16  # MapImageID
            regions.append({"name": rname, "x": x, "y": y, "agents": agents,
                            "image": None if image == ZERO_UUID_STR else image})
        for r in regions:
            _log(f"map region '{r['name']}' at ({r['x']},{r['y']}) agents={r['agents']}")
            if r.get("name"):
                _remember_grid_region(getattr(self, "_grid_key", ""), r["name"])
        # Trailing Size block (OpenSim var regions): metres per side, per entry.
        sized = data[pos] if pos < len(data) else 0
        if sized == len(regions) and pos + 1 + 4 * sized <= len(data):
            for i, r in enumerate(regions):
                sx, sy = struct.unpack_from("<HH", data, pos + 1 + 4 * i)
                if sx and sy:
                    r["sizeX"], r["sizeY"] = sx, sy
        browse = time.monotonic() < getattr(self, "_map_browse_until", 0.0)
        asyncio.ensure_future(self.to_browser({"type": "map_blocks", "regions": regions, "browse": browse}))

    def _handle_teleport_local(self, data, pos):
        """Sim's confirmation of a same-region teleport (Info: AgentID,
        LocationID, Position, LookAt, TeleportFlags)."""
        pos += 16 + 4  # AgentID, LocationID
        x, y, z = struct.unpack_from("<fff", data, pos)
        _log(f"teleport local complete pos=({x:.1f},{y:.1f},{z:.1f})")
        self.cam_pos = [x, y, z]
        self._tp_seq = getattr(self, "_tp_seq", 0) + 1   # cancels the watchdog
        asyncio.ensure_future(self.to_browser({"type": "self_pos", "pos": [x, y, z]}))
        asyncio.ensure_future(self.to_browser({"type": "teleport_result", "ok": True, "pos": [x, y, z]}))

    def _handle_movement_complete(self, data, pos):
        pos += 16 + 16  # AgentID, SessionID
        x, y, z = struct.unpack_from("<fff", data, pos)
        # Position(12) + LookAt(12) then RegionHandle -- the only message we
        # parse that carries it, and TeleportLocationRequest cannot be built
        # without it.
        self.region_handle = struct.unpack_from("<Q", data, pos + 24)[0]
        if getattr(self, "_tp_arriving", False):
            self._tp_arriving = False
            asyncio.ensure_future(self.to_browser({"type": "teleport_result", "ok": True, "pos": [x, y, z]}))
        _log(f"movement complete pos=({x:.1f},{y:.1f},{z:.1f}) handle={self.region_handle}")
        self.cam_pos = [x, y, z]
        asyncio.ensure_future(self.to_browser({"type": "self_pos", "pos": [x, y, z]}))
        # Voice positions are global metres (region origin + local), so the
        # browser needs the handle too, not just the local position.
        asyncio.ensure_future(self.to_browser({"type": "region_handle", "handle": self.region_handle}))

    async def _handle_layer_data(self, data, pos):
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
        decopy_idx, dequant, idct_matrix = _get_patch_tables(patch_size)
        n_patches = 0
        while True:
            ph = _decode_patch_header(reader, b_large)
            if ph is None:
                break
            # _idct_patch is now two numpy matmuls (see its docstring), but a
            # packet can still bundle several patches back to back with no
            # await point between them, so this stays chunked for headroom
            # under very dense terrain traffic.
            if n_patches:
                await asyncio.sleep(0)
            coeffs = _decode_patch_coeffs(reader, patch_size, ph["wbits"])
            block = _idct_patch(coeffs, patch_size, decopy_idx, dequant, idct_matrix)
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
        self.is_estate_manager = bool(data[pos]); pos += 1  # IsEstateManager (BOOL, 1 byte)
        water_height = struct.unpack_from("<f", data, pos)[0]; pos += 4
        sname = sim_name.rstrip(b"\x00").decode("utf-8", "replace")
        _log(f"region handshake sim='{sname}' water={water_height:.1f}")
        # The region name is the first point at which the object cache can be
        # keyed, so load it here rather than at login.
        self.region_key = f"{self.sim_host[0]}_{sname}"
        asyncio.ensure_future(self._load_object_cache())

        terrain, terrain_err = parse_region_handshake_terrain(data, pos)
        if terrain_err:
            _log(f"region handshake: no terrain texture block ({terrain_err}), using placeholder ground")

        region_msg = {
            "type": "region",
            "simName": sname,
            "waterHeight": water_height,
        }
        if terrain:
            region_msg["terrain"] = terrain
        asyncio.ensure_future(self.to_browser(region_msg))
        # The page shows its admin console panel only for estate managers.
        asyncio.ensure_future(self.to_browser({"type": "admin", "isAdmin": self.is_estate_manager}))
        agent = uuid_to_bytes(self.agent_id) + uuid_to_bytes(self.session_id)
        asyncio.ensure_future(self.send("RegionHandshakeReply", agent + struct.pack("<I", 0), reliable=True))

        # Send AgentThrottle so the simulator allocates bandwidth to the Land/terrain queue
        agent_bytes = agent + struct.pack("<I", self.circuit_code)
        gen = struct.pack("<I", 0)
        # 7 floats in BPS: Resend, Land, Wind, Cloud, Task, Texture, Asset
        throttles = struct.pack("<fffffff", 150000.0, 150000.0, 20000.0, 20000.0, 400000.0, 400000.0, 200000.0)
        throttle_block = gen + bytes([len(throttles)]) + throttles
        asyncio.ensure_future(self.send("AgentThrottle", agent_bytes + throttle_block, reliable=True))

    def _handle_viewer_time(self, data, pos):
        """SimulatorViewerTimeMessage: the sim's day/night clock.

        The modern LL viewer now gets sun/moon position from the Extended
        Environment Protocol instead (llviewermessage.cpp's process_time_synch
        decodes SunDirection/SunPhase and explicitly discards them -- "the
        real values are provided elsewhere"). That's a viewer-side capability
        fetch + day-cycle-track system with no OpenSim equivalent here, so for
        an OpenSim grid this legacy message is not a fallback, it is the only
        source: OpenSim's sun module broadcasts exactly this, on exactly this
        schedule, as its actual day/night clock. SunDirection arrives already
        computed by the sim (whatever day length/tilt that region is
        configured with), so it's forwarded as-is rather than re-derived from
        SunPhase with our own arc formula.
        """
        sun = parse_viewer_time(data, pos)
        # A sim with no sun module still sends this packet on schedule, with
        # SunDirection left at zeros. That is not a usable direction, and
        # forwarding it drove the client's sky bodies onto the camera (see
        # applySunUpdate in app.js). Drop it here so the client never has to
        # reason about it, and log the first one so this is diagnosable
        # instead of looking like "no day/night messages at all" -- which is
        # exactly how it read before, because nothing on this path logged.
        if max(abs(c) for c in sun["direction"]) < 1e-6:
            if not getattr(self, "_warned_zero_sun", False):
                self._warned_zero_sun = True
                _log("viewer time: SunDirection is all zeros (no sun module on this sim); "
                     "not forwarding day/night updates")
            return
        if not getattr(self, "_logged_sun", False):
            self._logged_sun = True
            _log(f"viewer time: sun dir={[round(c, 3) for c in sun['direction']]} "
                 f"phase={sun['phase']:.3f} secPerDay={sun['secPerDay']}")
        asyncio.ensure_future(self.to_browser({"type": "sun", **sun}))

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
            "eyes": face_uuid(TEX_EYES_BAKED),
            "skirt": face_uuid(TEX_SKIRT_BAKED),
            "hair": face_uuid(TEX_HAIR_BAKED),
        }))
        _log(f"avatar tex {avatar_id[:8]} isSelf={avatar_id==self.agent_id} head={face_uuid(TEX_HEAD_BAKED)}")

    @staticmethod
    def _unpack_te_field(buf, pos, size, count):
        """Port of unpack_TEField (llprimitive.cpp packTEField): a default
        value followed by a chain of (face-index-bitmask, override value)
        pairs, terminated by a zero bitmask.

        Returns (values, next_pos) so the fields can be walked in order --
        the blob packs image_ids, colors, scale_s, scale_t, offset_s,
        offset_t, image_rot, bump, media_flags, glow, material_id -- rather
        than only decoding the first one.
        """
        n = len(buf)
        if pos + size > n:
            return None, pos
        default_val = buf[pos:pos + size]; pos += size
        dest = [default_val] * count
        while pos < n:
            index_flags = 0
            while True:
                if pos >= n:
                    return dest, pos
                sbit = buf[pos]; pos += 1
                index_flags = (index_flags << 7) | (sbit & 0x7F)
                if not (sbit & 0x80):
                    break
            if index_flags == 0:
                break
            if pos + size > n:
                return dest, pos
            value = buf[pos:pos + size]; pos += size
            for idx in range(count):
                if index_flags & (1 << idx):
                    dest[idx] = value
        return dest, pos

    @staticmethod
    def _unpack_te_uuid_field(buf, count):
        """The texture-id field, which is the first one in the blob."""
        if 16 > len(buf):
            return None
        values, _pos = Session._unpack_te_field(buf, 0, 16, count)
        return values

    @staticmethod
    def _extract_face_colors(te_blob, max_faces=32):
        """Per-face RGBA from the TextureEntry's colour field.

        This is where a prim's own transparency lives, and it was never read:
        only the texture ids were. A veil made see-through by lowering the
        object's alpha carries a perfectly opaque texture, so with the colour
        dropped it reached the browser solid.

        Colours are the second field, and are stored bitwise-inverted on the
        wire -- llprimitive.cpp packs colors[i] = 255 - c[i], alpha included.
        """
        if not te_blob or len(te_blob) < 16:
            return []
        ids, pos = Session._unpack_te_field(te_blob, 0, 16, max_faces)
        if ids is None:
            return []
        colors, _pos = Session._unpack_te_field(te_blob, pos, 4, max_faces)
        if colors is None:
            return []
        out = []
        for c in colors:
            if len(c) < 4:
                out.append(None)
                continue
            out.append([round((255 - c[0]) / 255.0, 4), round((255 - c[1]) / 255.0, 4),
                        round((255 - c[2]) / 255.0, 4), round((255 - c[3]) / 255.0, 4)])
        # Trim the trailing run of plain opaque white so the common case adds
        # nothing to the message.
        while out and out[-1] == [1.0, 1.0, 1.0, 1.0]:
            out.pop()
        return out

    @staticmethod
    def _extract_face_tex_transforms(te_blob, max_faces=32):
        """Per-face texture repeat / offset / rotation from the TextureEntry.

        Never read until now: only the ids and the colour field were. That is
        why a poster a builder rotated 180 degrees in the build tool came out
        upside down here, and why a face given a negative repeat (SL's way of
        mirroring a texture) came out unmirrored -- and why twiddling the box
        geometry's global UV constants could never fix either, since the
        rotation is per *face*, not per build.

        Fields follow ids and colors in packTEField order. Repeats are plain
        F32; offsets are S16 over -1..1; the rotation is S16 over a full turn
        (llprimitive.cpp packTEMessage).

        Returns one [repeatU, repeatV, offsetU, offsetV, rot] per face, or []
        when every face is the identity transform, so the common case adds
        nothing to the message.
        """
        if not te_blob or len(te_blob) < 16:
            return []
        ids, pos = Session._unpack_te_field(te_blob, 0, 16, max_faces)
        if ids is None:
            return []
        _colors, pos = Session._unpack_te_field(te_blob, pos, 4, max_faces)
        if _colors is None:
            return []
        scale_s, pos = Session._unpack_te_field(te_blob, pos, 4, max_faces)
        scale_t, pos = Session._unpack_te_field(te_blob, pos, 4, max_faces)
        offset_s, pos = Session._unpack_te_field(te_blob, pos, 2, max_faces)
        offset_t, pos = Session._unpack_te_field(te_blob, pos, 2, max_faces)
        image_rot, pos = Session._unpack_te_field(te_blob, pos, 2, max_faces)
        if not all((scale_s, scale_t, offset_s, offset_t, image_rot)):
            return []

        def f32(b):
            return struct.unpack("<f", b)[0] if len(b) == 4 else 1.0

        def s16(b):
            return struct.unpack("<h", b)[0] if len(b) == 2 else 0

        out = []
        for i in range(max_faces):
            try:
                ru, rv = f32(scale_s[i]), f32(scale_t[i])
                ou = s16(offset_s[i]) / 32767.0
                ov = s16(offset_t[i]) / 32767.0
                rot = s16(image_rot[i]) / 32768.0 * math.pi * 2.0
            except Exception:
                return out
            out.append([round(ru, 5), round(rv, 5), round(ou, 5), round(ov, 5), round(rot, 5)])
        while out and out[-1] == [1.0, 1.0, 0.0, 0.0, 0.0]:
            out.pop()
        return out

    def _quat_from_vec3(self, x, y, z):
        t = 1.0 - (x * x + y * y + z * z)
        w = t ** 0.5 if t > 0 else 0.0
        return [x, y, z, w]
    @staticmethod
    def _parse_full_omega(objdata, n):
        """Angular velocity from a full ObjectUpdate ObjectData block.
        Layout per LLViewerObject::processUpdateMessage (60-byte records, or
        76 with a 16-byte avatar collision plane first): pos(12) vel(12)
        acc(12) theta(12) omega(12) after the `off` base. Returns [x,y,z]
        rad/s in the object-local frame, or None when the block is too short
        to contain one. Zeros are meaningful (spin stopped), not missing.
        """
        if n not in (60, 76):
            return None
        off = 16 if n == 76 else 0
        if len(objdata) < off + 60:
            return None
        try:
            return list(struct.unpack_from("<fff", objdata, off + 48))
        except Exception:
            return None

    # llSetTextureAnim block (TA_BLOCK_SIZE = 16): U8 mode, S8 face, U8 sizeX,
    # U8 sizeY, F32 start, F32 length, F32 rate. Layout per
    # LLTextureAnim::packTAMessage (indra/llprimitive/lltextureanim.cpp); a
    # short block means "off" exactly like the viewer's unpackTAMessage.
    TA_ON = 0x01

    @staticmethod
    def _parse_texture_anim(ta):
        """Decode a TextureAnim variable block into a plain dict.

        Returns None when the block is absent/short (caller keeps whatever the
        object had -- compressed updates carry no TA block at all). A present
        block with mode&ON==0 is returned as-is: that is the script/sim's
        authoritative "animation stopped".
        """
        if not ta or len(ta) != 16:
            return None
        try:
            mode = ta[0]
            face = struct.unpack_from("<b", ta, 1)[0]
            size_x, size_y = ta[2], ta[3]
            start, length, rate = struct.unpack_from("<fff", ta, 4)
            return {"mode": mode, "face": face, "sizeX": size_x, "sizeY": size_y,
                    "start": start, "length": length, "rate": rate}
        except Exception:
            return None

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

        Also unwraps the modern variable block
        ([syssize, 68-byte system, partsize, 18-byte part + optional
        glow(2)/blend(2)]) and returns the trailing glow/blend fields when
        present (LL_PART_DATA_GLOW=0x10000 / LL_PART_DATA_BLEND=0x20000 in
        partFlags, see indra/llmessage/llpartdata.cpp). Returns dict with
        friendly fields or None if CRC==0 / parse fails."""
        if len(block) != 86:
            # also try new format with leading syssize headers; unwrap if possible
            if len(block) > 86 and len(block) >= 4:
                # new format: S32 syssize + system + S32 partsize + part; parse fully
                # so trailing glow/blend bytes are preserved, not dropped.
                try:
                    syssize = struct.unpack_from("<i", block, 0)[0]
                    if syssize == 68 and len(block) >= 4 + 68 + 4:
                        partsize = struct.unpack_from("<i", block, 4 + 68)[0]
                        part_off = 4 + 68 + 4
                        if 0 <= partsize <= 64 and len(block) >= part_off + partsize:
                            return Session._parse_ps_block_parts(
                                block[4:4 + 68], block[part_off:part_off + partsize])
                        # unknown part size: fall back to legacy reconstruction
                        sys_part = block[4:4+68] + block[4+68+4:4+68+4+18]
                        if len(sys_part) == 86:
                            return Session._parse_legacy_ps_block(sys_part)
                except Exception:
                    pass
            return None
        return Session._parse_ps_block_parts(block[:68], block[68:86])

    @staticmethod
    def _parse_ps_block_parts(sys_bytes, part_bytes):
        """Shared core: 68-byte system section + 18..22-byte part section."""
        try:
            p = 0
            crc = struct.unpack_from("<I", sys_bytes, p)[0]; p += 4
            if crc == 0:
                return None
            flags = struct.unpack_from("<I", sys_bytes, p)[0]; p += 4
            pattern = sys_bytes[p]; p += 1
            max_age, p = Session._read_fixed(sys_bytes, p, 8, 8, False)
            start_age, p = Session._read_fixed(sys_bytes, p, 8, 8, False)
            inner_angle, p = Session._read_fixed(sys_bytes, p, 3, 5, False)
            outer_angle, p = Session._read_fixed(sys_bytes, p, 3, 5, False)
            burst_rate, p = Session._read_fixed(sys_bytes, p, 8, 8, False)
            burst_radius, p = Session._read_fixed(sys_bytes, p, 8, 8, False)
            burst_speed_min, p = Session._read_fixed(sys_bytes, p, 8, 8, False)
            burst_speed_max, p = Session._read_fixed(sys_bytes, p, 8, 8, False)
            burst_count = sys_bytes[p]; p += 1
            ang_vel = []
            for _ in range(3):
                v, p = Session._read_fixed(sys_bytes, p, 8, 7, True)
                ang_vel.append(v)
            accel = []
            for _ in range(3):
                v, p = Session._read_fixed(sys_bytes, p, 8, 7, True)
                accel.append(v)
            part_image_id = bytes_to_uuid(sys_bytes[p:p+16]); p += 16
            target_id = bytes_to_uuid(sys_bytes[p:p+16]); p += 16
            q = 0
            part_flags = struct.unpack_from("<I", part_bytes, q)[0]; q += 4
            part_max_age, q = Session._read_fixed(part_bytes, q, 8, 8, False)
            start_color = [part_bytes[q]/255.0, part_bytes[q+1]/255.0, part_bytes[q+2]/255.0, part_bytes[q+3]/255.0]; q += 4
            end_color = [part_bytes[q]/255.0, part_bytes[q+1]/255.0, part_bytes[q+2]/255.0, part_bytes[q+3]/255.0]; q += 4
            start_scale_x, q = Session._read_fixed(part_bytes, q, 3, 5, False)
            start_scale_y, q = Session._read_fixed(part_bytes, q, 3, 5, False)
            end_scale_x, q = Session._read_fixed(part_bytes, q, 3, 5, False)
            end_scale_y, q = Session._read_fixed(part_bytes, q, 3, 5, False)
            # Trailing extended part data (new format only): glow then blend.
            start_glow, end_glow = 0.0, 0.0
            blend_src, blend_dst = 7, 9  # SOURCE_ALPHA / ONE_MINUS_SOURCE_ALPHA
            if (part_flags & 0x10000) and len(part_bytes) >= q + 2:
                start_glow = part_bytes[q] / 255.0
                end_glow = part_bytes[q + 1] / 255.0
                q += 2
            if (part_flags & 0x20000) and len(part_bytes) >= q + 2:
                blend_src = part_bytes[q]
                blend_dst = part_bytes[q + 1]
                q += 2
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
                "startGlow": start_glow,
                "endGlow": end_glow,
                "blendSrc": blend_src,
                "blendDst": blend_dst,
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
            _resolve_prop_waiters(self, object_id, {"fullId": object_id, "name": name, "desc": desc})
            asyncio.ensure_future(self.to_browser({
                "type": "object_properties",
                "fullId": object_id,
                "name": name,
                "desc": desc,
            }))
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
                _base_mask, owner_mask = struct.unpack_from("<II", data, pos)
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
                _resolve_prop_waiters(self, object_id, {
                    "fullId": object_id, "name": name, "desc": desc,
                    "touchName": touch_name, "sitName": sit_name,
                })
                asyncio.ensure_future(self.to_browser({
                    "type": "object_properties",
                    "fullId": object_id,
                    "name": name,
                    "desc": desc,
                    "touchName": touch_name,
                    "sitName": sit_name,
                    "ownerId": owner_id,
                    "creatorId": creator_id,
                    "ownerMask": owner_mask,
                    # PERM_MODIFY 0x4000; group-owned objects are left to the sim to refuse.
                    "canModify": bool(owner_mask & 0x4000) and owner_id == self.agent_id,
                }))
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

    async def _handle_object_update_compressed(self, data, pos):
        pos += 8 + 2  # RegionHandle(U64) + TimeDilation(U16)
        num_objects = data[pos]; pos += 1
        if LOG_PACKETS:
            _log(f"ObjectUpdateCompressed {num_objects} objs")
        for obj_index in range(num_objects):
            if obj_index and obj_index % self.PACKET_YIELD_EVERY == 0:
                await asyncio.sleep(0)
            update_flags = struct.unpack_from("<I", data, pos)[0]; pos += 4  # UpdateFlags
            blob, pos = self._read_variable(data, pos, 2)
            try:
                obj = self._parse_compressed_blob(blob)
            except Exception as e:
                _log(f"compressed parse error: {e}")
                continue
            if obj:
                obj["isPhantom"] = bool(update_flags & FLAGS_PHANTOM)
                obj["isPhysical"] = bool(update_flags & FLAGS_USE_PHYSICS)
                obj["isTemporary"] = bool(update_flags & FLAGS_TEMPORARY_ON_REZ)
                obj["handleTouch"] = bool(update_flags & FLAGS_HANDLE_TOUCH)
                obj["isScripted"] = bool(update_flags & FLAGS_SCRIPTED)
                self._attach_pbr_override(obj)
                self.objects[obj["localId"]] = obj
                self._publish_object(obj)

    # Batch size and pacing for the cache-miss pump. ObjectData is a Variable
    # block (U8 count), so 255 entries is the protocol ceiling, but at 5 bytes
    # each that overruns the ~1200-byte datagram the sim expects; 100 keeps a
    # request near 550 bytes including the 32-byte AgentData block.
    # Request fast, release slow. These ids cost 5 bytes each upstream and only
    # populate self.objects, so pulling the whole region in quickly is cheap --
    # and it is what lets _visibility_loop actually do its job: it can only
    # release nearest-first if it has a backlog to sort. Throttling here instead
    # starved that sort and objects reached the browser in raw sim order.
    CACHE_MISS_BATCH = 100
    CACHE_MISS_INTERVAL = 0.05
    CACHE_MISS_RETRY = 15.0

    async def _handle_object_update_cached(self, data, pos):
        """Turn the sim's "you already have these" announcements into requests.

        A real viewer keeps an on-disk object cache per region and answers
        ObjectUpdateCached by looking each local id up by CRC, only asking the
        sim for the ones it is missing or has a stale CRC for. Everything
        static in a region -- buildings, signs, columns, pathways, trees,
        grass, rocks -- is announced this way and *never* sent as a full
        ObjectUpdate unless asked for, which is why ignoring this message left
        exactly that class of object invisible while avatars and recently
        edited prims (which the sim considers non-cachable, see
        SceneObjectGroup.IsViewerCachable) still rendered.

        With no cache of our own every announcement is a CacheMissType 0
        ("viewer doesn't have it") miss, so the ids are queued and drained by
        _cache_miss_loop rather than answered inline: a busy region announces
        hundreds of objects per second and one datagram per object would just
        get dropped by the sim's inbound throttle.
        """
        pos += 8 + 2  # RegionHandle(U64) + TimeDilation(U16)
        num_objects = data[pos]; pos += 1
        queued = 0
        from_disk = 0
        for obj_index in range(num_objects):
            if obj_index and obj_index % self.PACKET_YIELD_EVERY == 0:
                await asyncio.sleep(0)
            local_id, crc, _flags = struct.unpack_from("<III", data, pos); pos += 12
            # Already have the object at this CRC -> nothing to ask for. A
            # changed CRC means the sim edited it since, so re-request.
            if local_id in self.objects and self.object_crcs.get(local_id) == crc:
                continue
            # This is the point a real viewer's disk cache pays off: the sim has
            # told us the id and CRC, and if last session stored that exact CRC
            # the object is unchanged and needs no round-trip at all.
            cached = self.disk_objects.get(local_id)
            # Linden trees/grass cached before the species was sent: ask again,
            # otherwise they keep the wrong size and no leaf texture.
            if cached and cached.get("obj", {}).get("pcode") in (PCODE_TREE, PCODE_TREE_NEW, PCODE_GRASS) \
                    and "species" not in cached["obj"]:
                cached = None
            if cached and cached.get("crc") == crc:
                self.objects[local_id] = cached["obj"]
                # The sim repeats no overrides for an object we say we hold.
                self.pbr_overrides.setdefault(local_id, {
                    "ov": cached["obj"].get("pbrOv") or {}, "fullId": cached["obj"].get("fullId")})
                self.object_crcs[local_id] = crc
                from_disk += 1
                # The sim sends no update for this object, so nothing else will
                # ask for its media. The URLs are not cached, only the version.
                if cached["obj"].get("mediaUrl"):
                    self._note_object_media(cached["obj"])
                continue
            last = self._cache_miss_sent.get(local_id)
            if last is not None and (time.monotonic() - last) < self.CACHE_MISS_RETRY:
                continue
            self.object_crcs[local_id] = crc
            self._cache_miss_sent[local_id] = time.monotonic()
            self._cache_miss_queue.append(local_id)
            queued += 1
        if from_disk:
            self._cache_dirty = True
            self._visibility_cells_dirty = True
        if queued or from_disk:
            _log(f"ObjectUpdateCached {num_objects} objs, {queued} misses queued, "
                 f"{from_disk} served from disk cache")
        if queued:
            if self._cache_miss_task is None or self._cache_miss_task.done():
                self._cache_miss_task = asyncio.ensure_future(self._cache_miss_loop())

    # Draw distance, in metres, and the hysteresis band before an object that
    # drifted out of range is dropped from the browser again -- without the gap
    # an object sitting exactly at the boundary would churn (and re-fetch its
    # textures) on every step the avatar takes.
    # Tunable without editing code: CRAFTSTORM_DRAW_DISTANCE=120 python3 bridge.py
    # Nexus is a 1024m varregion (64x64 terrain patches) whose build sits well
    # away from the 5,5 spawn corner -- measured median object distance is 380m,
    # so a tight radius here shows an almost empty world. 50m is the default
    # because it is what keeps the browser responsive; raise it for a fuller
    # scene at the cost of frame rate. 50m left the world looking empty here,
    # so the default is 100m.
    DRAW_DISTANCE = float(os.environ.get("CRAFTSTORM_DRAW_DISTANCE", "100"))
    DROP_DISTANCE = DRAW_DISTANCE * 1.5
    VISIBILITY_INTERVAL = 0.25
    VISIBILITY_BUDGET = 60  # objects released to the browser per tick
    VISIBILITY_CELL_SIZE = 64
    # The rebuild scans every object in the region. Any prim update marks the
    # index dirty, so during a scene load or a busy region it ran every tick;
    # the first rebuild after a quiet spell is still immediate, later ones wait.
    VISIBILITY_REBUILD_MIN_INTERVAL = 1.0
    _visibility_rebuilt_at = 0.0
    DROP_CHECK_INTERVAL = 1.0
    _drop_checked_at = 0.0

    def _ref_pos(self):
        """Reference point for distance tests: the browser's live camera if
        known (10Hz, tracks the view even when the server avatar is stuck),
        else the avatar, else a region-centre guess. Gating on the camera is
        what keeps the draw-distance bubble following the user as they walk:
        gating on the server avatar instead stranded visibility wherever the
        sim last moved it (e.g. clamped at a region border the prediction
        walked past), and matches the sim's own interest list, which is also
        driven by the AgentUpdate CameraCenter."""
        if self.cam_pos:
            return self.cam_pos
        me = self.objects.get(self.self_local_id)
        if me and me.get("pos"):
            return me["pos"]
        return [128.0, 128.0, 25.0]

    @staticmethod
    def _dist(a, b):
        return math.dist(a[:3], b[:3])

    @staticmethod
    def _rotate(v, q):
        """Rotate vector v by quaternion q=(x,y,z,w)."""
        qx, qy, qz, qw = q
        tx = 2.0 * (qy * v[2] - qz * v[1])
        ty = 2.0 * (qz * v[0] - qx * v[2])
        tz = 2.0 * (qx * v[1] - qy * v[0])
        return [v[0] + qw * tx + (qy * tz - qz * ty),
                v[1] + qw * ty + (qz * tx - qx * tz),
                v[2] + qw * tz + (qx * ty - qy * tx)]

    def _abs_pos(self, obj, _depth=0):
        """Absolute region position of an object.

        Only root prims carry region coordinates; a child prim's Pos is an
        offset in its parent's frame. Distance-testing the raw field treats
        every child prim as if it sat at the region origin -- which on this
        grid is 85% of all objects, and made the draw-distance gate a no-op
        that passed everything. Returns None while the parent is still unknown,
        so the object stays held rather than being placed at a wrong distance.
        """
        if _depth == 0 and _cs_abs_pos is not None:
            r = _cs_abs_pos(self.objects, obj)
            if r is not NotImplemented:
                return r
        pos = obj.get("pos")
        if not pos:
            return None
        parent_id = obj.get("parentId") or 0
        if not parent_id or _depth > 4:
            return pos
        parent = self.objects.get(parent_id)
        if not parent:
            return None
        ppos = self._abs_pos(parent, _depth + 1)
        if ppos is None:
            return None
        prot = parent.get("rot") or [0.0, 0.0, 0.0, 1.0]
        off = self._rotate(pos[:3], prot)
        return [ppos[0] + off[0], ppos[1] + off[1], ppos[2] + off[2]]

    def _rebuild_visibility_cells(self):
        cell_size = self.VISIBILITY_CELL_SIZE
        cells = _cs_rebuild_cells(self.objects, cell_size) if _cs_rebuild_cells is not None else NotImplemented
        if cells is NotImplemented:
            cells = {}
            for local_id, obj in self.objects.items():
                if obj.get("isAvatar"):
                    continue
                pos = self._abs_pos(obj)
                if not pos:
                    continue
                key = (math.floor(pos[0] / cell_size), math.floor(pos[1] / cell_size))
                cells.setdefault(key, []).append(local_id)
        self._visibility_cells = cells
        self._visibility_cells_dirty = False
        self._visibility_rebuilt_at = time.monotonic()

    def _visibility_cell_ids(self, ref, radius):
        cell_size = self.VISIBILITY_CELL_SIZE
        min_x = math.floor((ref[0] - radius) / cell_size)
        max_x = math.floor((ref[0] + radius) / cell_size)
        min_y = math.floor((ref[1] - radius) / cell_size)
        max_y = math.floor((ref[1] + radius) / cell_size)
        for x in range(min_x, max_x + 1):
            for y in range(min_y, max_y + 1):
                yield from self._visibility_cells.get((x, y), ())

    # Diagnostic: what an avatar is actually wearing, as the sim reports it.
    # Worn prims are the one class of object whose reported position is a
    # small joint-relative offset rather than a region coordinate, so they
    # are easy to misread on both sides of the bridge; this prints the raw
    # truth once per worn object so the browser's handling can be checked
    # against it. Capped so a region full of avatars cannot flood the log.
    _ATTACH_LOG_LIMIT = 80

    def _log_if_attachment(self, obj):
        if getattr(self, "_attach_logged", None) is None:
            self._attach_logged = set()
            self._avatar_ids = set()
        if obj.get("isAvatar"):
            self._avatar_ids.add(obj["localId"])
            return
        parent_id = obj.get("parentId") or 0
        if not parent_id or parent_id not in self._avatar_ids:
            return
        lid = obj["localId"]
        if lid in self._attach_logged or len(self._attach_logged) >= self._ATTACH_LOG_LIMIT:
            return
        self._attach_logged.add(lid)
        scale = [round(float(x), 3) for x in (obj.get("scale") or [])]
        pos = [round(float(x), 3) for x in (obj.get("pos") or [])]
        _log(f"attachment lid={lid} parent={parent_id} point={obj.get('attachPoint')} "
             f"scale={scale} pos={pos} mesh={obj.get('sculptId') and obj['sculptId'][:8]} "
             f"sculptType={obj.get('sculptType')} isMesh={obj.get('isMesh')}")

    def _publish_object(self, obj):
        """Send an object to the browser now, or leave it for _visibility_loop.

        Avatars are never withheld: there are only a handful of them, and an
        invisible-but-audible NPC is worse than a slightly heavier scene.
        """
        local_id = obj["localId"]
        if not obj.get("isAvatar"):
            self._visibility_cells_dirty = True
            if obj.get("mediaUrl"):
                self._note_object_media(obj)
        if obj.get("isAvatar") and obj.get("fullId"):
            self.queue_display_name(obj["fullId"])
        self._log_if_attachment(obj)
        if obj.get("isSelf"):
            # Only place this is learned; without it _ref_pos's avatar branch
            # is dead and the gate depends entirely on the browser's camera.
            self.self_local_id = local_id
        if obj.get("isAvatar") or obj.get("isSelf"):
            self._sent_to_browser.add(local_id)
            self._queue_browser_object(obj)
            return
        if local_id in self._sent_to_browser:
            # Already on screen: movement and property updates go straight out.
            self._queue_browser_object(obj)
            return
        # First sighting: hold it. Releasing here would republish in sim arrival
        # order, which measurement showed is unrelated to distance -- the whole
        # point of _visibility_loop is that the *first* things the browser
        # builds are the ones the avatar is standing next to.
        self._prefetch_assets(obj)

    def _prefetch_assets(self, obj):
        """Warm the caches for a held object the browser is about to be sent."""
        if not PREFETCH:
            return
        try:
            pos = self._abs_pos(obj)
            if not pos or self._dist(pos, self._ref_pos()) > self.DRAW_DISTANCE:
                return
            for tid in obj.get("textureIds") or ():
                _prefetch_enqueue("tex", tid, self)
            if obj.get("sculptId") and obj.get("isMesh"):
                _prefetch_enqueue("mesh", obj["sculptId"], self)
        except Exception:
            pass

    async def _load_object_cache(self):
        loop = asyncio.get_event_loop()
        self.disk_objects = await loop.run_in_executor(
            None, _object_cache_load, self.region_key)
        if self.disk_objects:
            _log(f"object cache loaded {len(self.disk_objects)} entries for {self.region_key}")
        if self._cache_task is None:
            self._cache_task = asyncio.ensure_future(self._object_cache_loop())

    async def _object_cache_loop(self):
        """Flush the object cache periodically so a crash costs at most a minute."""
        loop = asyncio.get_event_loop()
        while self.alive:
            await asyncio.sleep(OBJECT_CACHE_SAVE_INTERVAL)
            if self._cache_dirty:
                self._cache_dirty = False
                if _object_cache_fresh(self.region_key, OBJECT_CACHE_SAVE_INTERVAL * 0.9):
                    continue            # another session (or shard) just wrote it
                await loop.run_in_executor(None, _object_cache_store,
                                           self.region_key, self._cache_snapshot())

    def _cache_snapshot(self):
        """Objects worth persisting: those whose CRC the sim actually told us.

        Without a CRC an entry can never be validated against a future
        ObjectUpdateCached, so storing it would only grow the file.
        """
        out = {}
        for local_id, obj in self.objects.items():
            crc = self.object_crcs.get(local_id)
            if crc is None or obj.get("isAvatar"):
                continue
            out[str(local_id)] = {"crc": crc, "obj": obj}
        return out

    def _release_with_parents(self, local_id, _depth=0):
        """Send an object, its root first.

        app.js attaches a child prim to its parent's mesh so the linkset's
        transforms compose; a child whose parent never arrives is parked in
        pendingChildren and never renders. A radius cut across a large linkset
        does exactly that -- a child can sit inside the draw distance while its
        root is outside -- so ancestors ride along regardless of their own
        distance, and are sent before the child that pulled them in.
        """
        obj = self.objects.get(local_id)
        if not obj or local_id in self._sent_to_browser or _depth > 4:
            return
        parent_id = obj.get("parentId") or 0
        if parent_id:
            self._release_with_parents(parent_id, _depth + 1)
        self._sent_to_browser.add(local_id)
        self._queue_browser_object(obj)

    def _drop_scan(self, ref):
        """Sent objects to kill for being past DROP_DISTANCE; also forgets
        sent ids that no longer have an object."""
        if _cs_drop_scan is not None:
            r = _cs_drop_scan(self.objects, self._sent_to_browser, ref, self.DROP_DISTANCE)
            if r is not NotImplemented:
                kill, stale = r
                for lid in stale:
                    self._sent_to_browser.discard(lid)
                return kill
        kill = []
        # Roots that still have visible children must stay: killing one
        # would strand its subtree in the browser's scene graph.
        held_parents = set()
        for lid in tuple(self._sent_to_browser):
            o = self.objects.get(lid)
            if o is None:
                # Defensive: kill path or a missed discard left a
                # tombstone; stop scanning it forever.
                self._sent_to_browser.discard(lid)
                continue
            if o.get("parentId"):
                held_parents.add(o["parentId"])
        # Visible objects are a bounded set, so checking their drop
        # distance stays cheap.
        for local_id in tuple(self._sent_to_browser):
            obj = self.objects.get(local_id)
            if obj is None:
                self._sent_to_browser.discard(local_id)
                continue
            if obj.get("isAvatar"):
                continue
            pos = self._abs_pos(obj)
            if not pos:
                continue
            d = self._dist(pos, ref)
            if d > self.DROP_DISTANCE and local_id not in held_parents:
                kill.append(local_id)
        return kill

    def _is_avatar_attachment(self, local_id):
        """True for an avatar or anything worn on one. Worn objects are placed
        by the lagged server avatar while the gate measures from the predicted
        camera, so a distance kill would strip and re-stream them mid-flight."""
        for _ in range(8):
            obj = self.objects.get(local_id)
            if not obj:
                return False
            if obj.get("isAvatar"):
                return True
            local_id = obj.get("parentId") or 0
            if not local_id:
                return False
        return False

    def _release_scan(self, ref):
        """(distance, local_id) of withheld objects inside DRAW_DISTANCE.
        Withheld objects come only from cells intersecting the draw radius
        rather than every region prim."""
        ids = list(self._visibility_cell_ids(ref, self.DRAW_DISTANCE))
        if _cs_release_scan is not None:
            r = _cs_release_scan(self.objects, ids, self._sent_to_browser, ref, self.DRAW_DISTANCE)
            if r is not NotImplemented:
                return r
        pending = []
        for local_id in ids:
            if local_id in self._sent_to_browser:
                continue
            obj = self.objects.get(local_id)
            if not obj:
                continue
            pos = self._abs_pos(obj)
            if pos:
                d = self._dist(pos, ref)
                if d <= self.DRAW_DISTANCE:
                    pending.append((d, local_id))
        return pending

    async def _visibility_loop(self):
        """Release withheld objects nearest-first as the avatar moves.

        Everything the sim sends is kept in self.objects; this decides what the
        browser is actually asked to render. Objects that fall outside
        DROP_DISTANCE are killed so walking around a region keeps the scene
        bounded instead of accumulating every prim ever seen.
        """
        while self.alive:
            await asyncio.sleep(self.VISIBILITY_INTERVAL)
            try:
                ref = self._ref_pos()
                if self._visibility_cells_dirty and (
                        time.monotonic() - self._visibility_rebuilt_at >= self.VISIBILITY_REBUILD_MIN_INTERVAL):
                    self._rebuild_visibility_cells()
                # Dropping far objects does not need the 4 Hz the release pass runs at:
                # this scan touches every object already sent, so run it about once a
                # second. The release pass below stays at full rate.
                now = time.monotonic()
                run_drop_pass = now - self._drop_checked_at >= self.DROP_CHECK_INTERVAL
                if run_drop_pass:
                    self._drop_checked_at = now
                if run_drop_pass:
                    for local_id in self._drop_scan(ref):
                        if self._is_avatar_attachment(local_id):
                            continue
                        self._sent_to_browser.discard(local_id)
                        self._browser_objects.pop(local_id, None)
                        self._browser_transforms.pop(local_id, None)
                        asyncio.ensure_future(
                            self.to_browser({"type": "kill", "localId": local_id}))
                pending = self._release_scan(ref)
                if not pending:
                    continue
                pending.sort()  # nearest first
                for _d, local_id in pending[:self.VISIBILITY_BUDGET]:
                    self._release_with_parents(local_id)
            except Exception as e:
                _log(f"visibility loop error: {e}")

    async def _cache_miss_loop(self):
        """Drain queued cache misses as paced RequestMultipleObjects packets."""
        while self.alive and self._cache_miss_queue:
            batch = self._cache_miss_queue[:self.CACHE_MISS_BATCH]
            del self._cache_miss_queue[:self.CACHE_MISS_BATCH]
            body = uuid_to_bytes(self.agent_id) + uuid_to_bytes(self.session_id)
            body += struct.pack("<B", len(batch))
            for local_id in batch:
                body += struct.pack("<BI", 0, local_id)  # CacheMissType 0 = full
            try:
                await self.send("RequestMultipleObjects", body, reliable=True)
            except Exception as e:
                _log(f"RequestMultipleObjects send failed: {e}")
                return
            await asyncio.sleep(self.CACHE_MISS_INTERVAL)

    def _parse_compressed_blob(self, b):
        """Parse one 100+-byte record from an ObjectUpdateCompressed message.
        Unpacks the fixed header, then delegates the trailing variable blocks
        to _extract_compressed_extras for TE/particle/parent data.

        Field order is the OUT_FULL_COMPRESSED branch of
        LLViewerObject::processUpdateMessage (indra/newview/llviewerobject.cpp):
        the block's own UpdateFlags field is read by the caller, so the Data
        blob itself starts at FullID and runs
            FullID(16) LocalID(4) PCode(1) State(1) CRC(4) Material(1)
            ClickAction(1) Scale(12) Pos(12) Rot(12)
        with Rot packed as a 3-float vector (the w is recovered from the norm).
        Note the ordering: Scale comes *before* Pos, and there is no velocity
        in this format at all.
        """
        if len(b) < 64:
            return None
        p = 0
        full_id = bytes_to_uuid(b[p:p + 16]); p += 16
        local_id = struct.unpack_from("<I", b, p)[0]; p += 4
        pcode = b[p]; p += 1
        state = b[p]; p += 1
        crc = struct.unpack_from("<I", b, p)[0]; p += 4
        material = b[p]; p += 1
        click_action = b[p]; p += 1
        scale_raw = struct.unpack_from("<fff", b, p); p += 12
        pos_raw = struct.unpack_from("<fff", b, p); p += 12
        rot_raw = struct.unpack_from("<fff", b, p); p += 12
        rot = self._quat_from_vec3(*rot_raw)
        # Remember the CRC we actually hold, so a later ObjectUpdateCached
        # announcing the same value is recognised as a hit and not re-requested.
        self.object_crcs[local_id] = crc
        self._cache_dirty = True
        # Default shape from pcode
        shape = self._shape_from_pcode(pcode)
        obj = {
            "fullId": full_id, "localId": local_id, "pcode": pcode,
            "scale": list(scale_raw), "pos": list(pos_raw), "rot": rot,
            "isAvatar": pcode == PCODE_AVATAR,
            # Linden tree/plant: the State byte is its species (trees.xml).
            **({"species": state} if pcode in (PCODE_TREE, PCODE_TREE_NEW, PCODE_GRASS) else {}),
            "isSelf": full_id == self.agent_id,
            "shape": shape,
            "clickAction": click_action,
            # Meaningless unless this turns out to be parented to an avatar
            # (app.js is the one that knows that), so always decoded and left
            # for the client to use or ignore.
            "attachPoint": attachment_id_from_state(state),
        }
        try:
            extras = self._extract_compressed_extras(b, p)
            obj["parentId"] = extras.get("parentId", 0)
            # Looping sound state; None (no HAS_SOUND flag) stops a loop.
            obj["sound"] = extras.get("sound")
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
            # Animated-object (animesh) checkbox, from the extended mesh params.
            # The full-update path always carried it; this one dropped it, so an
            # idle animesh sent as a compressed update was never rigged.
            if extras.get("animated"):
                obj["animated"] = True
            if extras.get("volumeParams"):
                obj["volumeParams"] = extras["volumeParams"]
            if extras.get("faceColors"):
                obj["faceColors"] = extras["faceColors"]
            if extras.get("faceTexTransforms"):
                obj["faceTexTransforms"] = extras["faceTexTransforms"]
            if extras.get("pbr"):
                obj["pbr"] = extras["pbr"]
            if extras.get("mediaUrl"):
                obj["mediaUrl"] = extras["mediaUrl"]
            if extras.get("textureAnim") is not None:
                obj["textureAnim"] = extras["textureAnim"]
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
                if extras.get("textColor"):
                    obj["textColor"] = extras["textColor"]
            # llTargetOmega angular velocity (rad/s, object-local frame): when
            # flags&0x80 the sim appends it right after Owner (fixed offsets:
            # 64-byte header + SpecialCode(4) + Owner(16) = Omega at 84..96).
            # Parsed here instead of inside _extract_compressed_extras so none
            # of its offset logic is touched. Zeros are stored, not dropped:
            # an exactly-zero omega is the sim's authoritative "spin stopped"
            # (the viewer resets its accumulated spin on it too).
            try:
                if len(b) >= 96 and (struct.unpack_from("<I", b, 64)[0] & 0x80):
                    obj["omega"] = list(struct.unpack_from("<fff", b, 84))
            except Exception:
                pass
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
            text_color = None
            if flags & 0x4:
                try:
                    text_raw, p = self._read_cstring(b, p)  # hover Text
                    t_str = text_raw.decode("utf-8", "replace").strip()
                    if t_str:
                        text = t_str
                except Exception:
                    return {"parentId": parent_id, "textureId": None, "textureIds": [], "particle": None, "shape": None}
                if p + 4 > len(b): return {"parentId": parent_id, "textureId": None, "textureIds": [], "particle": None, "shape": None}
                text_color = _text_color(b[p:p + 4])
                p += 4  # Color4U
            media_url = None
            if flags & 0x200:
                try:
                    mu_raw, p = self._read_cstring(b, p)  # MediaURL
                    media_url = mu_raw.decode("utf-8", "replace").strip() or None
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
            animated = False
            light = None
            flexible = None
            pbr = None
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
                        lr, lg, lb, la = b[p], b[p+1], b[p+2], b[p+3]
                        lrad = struct.unpack_from("<f", b, p + 4)[0]
                        lcut = struct.unpack_from("<f", b, p + 8)[0]
                        lfall = struct.unpack_from("<f", b, p + 12)[0]
                        light = {"color": [lr / 255.0, lg / 255.0, lb / 255.0], "intensity": la / 255.0, "radius": lrad, "cutoff": lcut, "falloff": lfall}
                    elif param_type == 0x80:  # PARAMS_RENDER_MATERIAL
                        pbr = _parse_render_materials(b[p:p + n])
                    elif param_type == 0x10 and n >= 4:  # PARAMS_FLEXIBLE
                        ftens = (b[p] & 0x7F) / 10.0
                        fdrag = (b[p + 1] & 0x7F) / 10.0
                        fgrav = b[p + 2] / 10.0 - 10.0
                        fwind = b[p + 3] / 10.0
                        flexible = {"tension": ftens, "drag": fdrag, "gravity": fgrav, "wind": fwind}
                    elif param_type in (0x53, 0x60, 0x70):  # PARAMS_MESH / PARAMS_EXTENDED_MESH
                        shape = "mesh"
                        is_mesh = True
                        # LLExtendedMeshParams packs one U32 of flags; bit 0 is
                        # ANIMATED_MESH_ENABLED_FLAG -- the "animated object"
                        # (animesh) checkbox. Lives on the linkset root. Without
                        # it the viewer only rigs a mesh once an animation is
                        # reported, so an idle animesh sat as a static bake.
                        if param_type == 0x70 and n >= 4:
                            animated = bool(struct.unpack_from("<I", b, p)[0] & 0x1)
                except Exception:
                    pass
                p += n
            sound = None
            if flags & 0x10:
                if p + 25 > len(b): return {"parentId": parent_id, "textureId": None, "textureIds": [], "particle": particle, "shape": shape, "text": text}
                sound = _parse_sound_fields(b, p)   # SoundUUID, Gain, SoundFlags, SoundRadius
                p += 16 + 4 + 1 + 4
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
                # Quantisation and, crucially, the inversions come from
                # LLVolumeMessage::unpackPathParams / unpackProfileParams.
                # Both "end" fields are stored counting down, and the path
                # scale counts down from 200 -- decoding them as plain values
                # made every prim report pathEnd/profileEnd = 0, i.e. "cut
                # everything away", and inverted every taper.
                if _cs_volume_params is not None:
                    volume_params = _cs_volume_params(b, p)
                else:
                    def _u16(off):
                        return struct.unpack_from("<H", b, p + off)[0]

                    def _s8(off):
                        return struct.unpack_from("<b", b, p + off)[0]

                    p_beg = min(_u16(1) * CUT_QUANTA, 1.0)
                    p_end = min((50000 - _u16(3)) * CUT_QUANTA, 1.0)
                    p_scalex = (200 - b[p + 5]) * SCALE_QUANTA
                    p_scaley = (200 - b[p + 6]) * SCALE_QUANTA
                    shear_x = _s8(7) * SHEAR_QUANTA
                    shear_y = _s8(8) * SHEAR_QUANTA
                    p_twist = _s8(9) * SCALE_QUANTA
                    p_twist_begin = _s8(10) * SCALE_QUANTA
                    radius_offset = _s8(11) * SCALE_QUANTA
                    taper_x = _s8(12) * TAPER_QUANTA
                    taper_y = _s8(13) * TAPER_QUANTA
                    revolutions = b[p + 14] * REV_QUANTA + 1.0
                    skew = _s8(15) * SCALE_QUANTA
                    prof_beg = min(_u16(17) * CUT_QUANTA, 1.0)
                    prof_end = 1.0 - min(_u16(19) * CUT_QUANTA, 1.0)
                    prof_hollow = min(_u16(21) * HOLLOW_QUANTA, 1.0)
                    volume_params = {
                        "pathCurve": path_curve, "profileCurve": profile_curve,
                        "pathBegin": round(p_beg, 5), "pathEnd": round(p_end, 5),
                        "pathScaleX": round(p_scalex, 4), "pathScaleY": round(p_scaley, 4),
                        "pathTwist": round(p_twist, 4), "pathTwistBegin": round(p_twist_begin, 4),
                        "shearX": round(shear_x, 4), "shearY": round(shear_y, 4),
                        "radiusOffset": round(radius_offset, 4),
                        "taperX": round(taper_x, 4), "taperY": round(taper_y, 4),
                        "revolutions": round(revolutions, 4), "skew": round(skew, 4),
                        "profileBegin": round(prof_beg, 5), "profileEnd": round(prof_end, 5),
                        "profileHollow": round(prof_hollow, 5),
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
            if _cs_te_extract is not None:
                texture_ids, face_colors, face_tex = _cs_te_extract(texture_blob)
            else:
                texture_ids = self._extract_texture_ids(texture_blob, 32)
                face_colors = self._extract_face_colors(texture_blob, 32)
                face_tex = self._extract_face_tex_transforms(texture_blob, 32)
            texture_id = bytes_to_uuid(texture_blob[0:16]) if te_len >= 16 else None
            if texture_id == ZERO_UUID_STR:
                texture_id = texture_ids[0] if texture_ids else None
            # llSetTextureAnim block: flag 0x40, U32 length then the 16-byte
            # TA block, straight after the TextureEntry (OpenSim
            # ObjectUpdateCompressed layout). Without this, prims the sim
            # sends compressed (e.g. flying-seagull rings) never animate.
            texture_anim = None
            if flags & 0x40:
                try:
                    q = p + te_len
                    if q + 4 <= len(b):
                        ta_len = struct.unpack_from("<I", b, q)[0]
                        if ta_len == 16 and q + 4 + ta_len <= len(b):
                            texture_anim = self._parse_texture_anim(bytes(b[q + 4:q + 4 + ta_len]))
                except Exception:
                    texture_anim = None
            return {
                "textureAnim": texture_anim,
                "parentId": parent_id, "textureId": texture_id, "textureIds": texture_ids,
                "particle": particle, "shape": shape,
                "sculptId": sculpt_id, "sculptType": sculpt_type, "sculptFlags": sculpt_flags,
                "isMesh": is_mesh, "animated": animated, "light": light, "flexible": flexible, "volumeParams": volume_params,
                "sound": sound,
                "faceColors": face_colors,
                "faceTexTransforms": face_tex,
                "pbr": pbr,
                "firstName": first_name, "lastName": last_name, "name": obj_name, "title": obj_title, "text": text,
                "textColor": text_color,
                "mediaUrl": media_url,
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

    # A single UDP datagram can carry up to 255 objects (Variable U8 count),
    # each needing a dozen-plus struct.unpack calls plus sub-parsers (sculpt/
    # light/flexible extra params, particle systems, texture entries...). At
    # full occupancy that is milliseconds of pure-Python work with no await
    # point in it, during which this one asyncio thread cannot service any
    # other session's packets, acks, or the browser flush. Yielding every
    # PACKET_YIELD_EVERY objects lets the loop interleave that other work
    # without reordering anything *within* this packet -- the loop below
    # still runs start-to-finish in this coroutine, just with checkpoints.
    PACKET_YIELD_EVERY = int(os.environ.get("CRAFTSTORM_PACKET_YIELD_EVERY", "8"))

    async def _handle_object_update_full(self, data, pos):
        pos += 8 + 2
        num_objects = data[pos]; pos += 1
        if LOG_PACKETS:
            _log(f"ObjectUpdate full {num_objects} objs")
        for obj_index in range(num_objects):
            if obj_index and obj_index % self.PACKET_YIELD_EVERY == 0:
                await asyncio.sleep(0)
            local_id = struct.unpack_from("<I", data, pos)[0]; pos += 4
            state = data[pos]; pos += 1
            full_id = bytes_to_uuid(data[pos:pos + 16]); pos += 16
            pos += 4  # CRC
            pcode = data[pos]; pos += 1
            pos += 1  # Material
            click_action = data[pos]; pos += 1  # ClickAction
            scale = list(struct.unpack_from("<fff", data, pos)); pos += 12
            objdata, pos = self._read_variable(data, pos, 1)
            parent_id = struct.unpack_from("<I", data, pos)[0]; pos += 4  # ParentID
            update_flags = struct.unpack_from("<I", data, pos)[0]; pos += 4  # UpdateFlags
            path_curve = data[pos]; profile_curve = data[pos+1]
            shape = self._shape_from_pcode(pcode) or self._shape_from_path_profile(path_curve, profile_curve)
            # Same quantisation as the compressed path -- see the note there.
            # In this block PathCurve and ProfileCurve are adjacent, so the
            # offsets differ, but the inversions are identical.
            p_beg = min(struct.unpack_from("<H", data, pos + 2)[0] * CUT_QUANTA, 1.0)
            p_end = min((50000 - struct.unpack_from("<H", data, pos + 4)[0]) * CUT_QUANTA, 1.0)
            p_scalex = (200 - data[pos + 6]) * SCALE_QUANTA
            p_scaley = (200 - data[pos + 7]) * SCALE_QUANTA
            shear_x = struct.unpack_from("<b", data, pos + 8)[0] * SHEAR_QUANTA
            shear_y = struct.unpack_from("<b", data, pos + 9)[0] * SHEAR_QUANTA
            p_twist = struct.unpack_from("<b", data, pos + 10)[0] * SCALE_QUANTA
            p_twist_begin = struct.unpack_from("<b", data, pos + 11)[0] * SCALE_QUANTA
            radius_offset = struct.unpack_from("<b", data, pos + 12)[0] * SCALE_QUANTA
            taper_x = struct.unpack_from("<b", data, pos + 13)[0] * TAPER_QUANTA
            taper_y = struct.unpack_from("<b", data, pos + 14)[0] * TAPER_QUANTA
            revolutions = data[pos + 15] * REV_QUANTA + 1.0
            skew = struct.unpack_from("<b", data, pos + 16)[0] * SCALE_QUANTA
            prof_beg = min(struct.unpack_from("<H", data, pos + 17)[0] * CUT_QUANTA, 1.0)
            prof_end = 1.0 - min(struct.unpack_from("<H", data, pos + 19)[0] * CUT_QUANTA, 1.0)
            prof_hollow = min(struct.unpack_from("<H", data, pos + 21)[0] * HOLLOW_QUANTA, 1.0)
            volume_params = {
                "pathCurve": path_curve, "profileCurve": profile_curve,
                "pathBegin": round(p_beg, 5), "pathEnd": round(p_end, 5),
                "pathScaleX": round(p_scalex, 4), "pathScaleY": round(p_scaley, 4),
                "pathTwist": round(p_twist, 4), "pathTwistBegin": round(p_twist_begin, 4),
                "shearX": round(shear_x, 4), "shearY": round(shear_y, 4),
                "radiusOffset": round(radius_offset, 4),
                "taperX": round(taper_x, 4), "taperY": round(taper_y, 4),
                "revolutions": round(revolutions, 4), "skew": round(skew, 4),
                "profileBegin": round(prof_beg, 5), "profileEnd": round(prof_end, 5),
                "profileHollow": round(prof_hollow, 5),
            }
            pos += 2 + 4 + 4 + 7 + 6
            _te, pos = self._read_variable(data, pos, 2)   # TextureEntry
            _ta, pos = self._read_variable(data, pos, 1)   # TextureAnim
            _nv, pos = self._read_variable(data, pos, 2)   # NameValue
            _dd, pos = self._read_variable(data, pos, 2)   # Data
            _tx, pos = self._read_variable(data, pos, 1)   # Text
            _tc = _text_color(data[pos:pos + 4])
            pos += 4  # TextColor
            _mu, pos = self._read_variable(data, pos, 1)   # MediaURL
            _ps, pos = self._read_variable(data, pos, 1)   # PSBlock
            _ep, pos = self._read_variable(data, pos, 1)   # ExtraParams
            sculpt_id = None
            sculpt_type = 0
            sculpt_flags = 0
            is_mesh = False
            animated = False
            light = None
            flexible = None
            pbr = None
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
                            lr, lg, lb, la = _ep[ep_p], _ep[ep_p+1], _ep[ep_p+2], _ep[ep_p+3]
                            lrad = struct.unpack_from("<f", _ep, ep_p + 4)[0]
                            lcut = struct.unpack_from("<f", _ep, ep_p + 8)[0]
                            lfall = struct.unpack_from("<f", _ep, ep_p + 12)[0]
                            light = {"color": [lr / 255.0, lg / 255.0, lb / 255.0], "intensity": la / 255.0, "radius": lrad, "cutoff": lcut, "falloff": lfall}
                        elif ptype == 0x80:
                            pbr = _parse_render_materials(_ep[ep_p:ep_p + sz])
                        elif ptype == 0x10 and sz >= 4:
                            ftens = (_ep[ep_p] & 0x7F) / 10.0
                            fdrag = (_ep[ep_p + 1] & 0x7F) / 10.0
                            fgrav = _ep[ep_p + 2] / 10.0 - 10.0
                            fwind = _ep[ep_p + 3] / 10.0
                            flexible = {"tension": ftens, "drag": fdrag, "gravity": fgrav, "wind": fwind}
                        elif ptype in (0x53, 0x60, 0x70):
                            shape = "mesh"
                            is_mesh = True
                            if ptype == 0x70 and sz >= 4:  # see _extract_compressed_extras
                                animated = bool(struct.unpack_from("<I", _ep, ep_p)[0] & 0x1)
                        ep_p += sz
                except Exception:
                    pass
            # Sound, OwnerID, Gain, Flags, Radius: the object's attached
            # (llLoopSound) sound. Null sound -> None, which stops a loop.
            snd_id = bytes_to_uuid(data[pos:pos + 16])
            snd_gain, snd_flags, snd_radius = struct.unpack_from("<fBf", data, pos + 32)
            full_sound = None if snd_id == ZERO_UUID_STR else {
                "id": snd_id, "gain": round(snd_gain, 3), "flags": snd_flags, "radius": round(snd_radius, 2)}
            pos += 16 + 16 + 4 + 1 + 4
            pos += 1 + 12 + 12  # JointType, JointPivot, JointAxisOrAnchor
            position, rot = [0, 0, 0], [0, 0, 0, 1]
            n = len(objdata)
            omega = None
            if n in (60, 76):
                off = 16 if n == 76 else 0
                position = list(struct.unpack_from("<fff", objdata, off))
                rv = struct.unpack_from("<fff", objdata, off + 36)
                rot = self._quat_from_vec3(*rv)
                omega = self._parse_full_omega(objdata, n)
            particle = None
            if len(_ps) >= 86:
                try:
                    # Keep the complete variable block: modern OpenSim uses
                    # [system-size, 68-byte system, part-size, 18-byte part].
                    # Slicing the first 86 bytes misaligns every field.
                    particle = self._parse_legacy_ps_block(_ps)
                except Exception:
                    pass
            texture_ids = self._extract_texture_ids(_te, 32) if _te else []
            texture_id = bytes_to_uuid(_te[0:16]) if len(_te) >= 16 else None
            if texture_id == ZERO_UUID_STR:
                texture_id = texture_ids[0] if texture_ids else None
            texture_anim = self._parse_texture_anim(_ta)
            obj = {
                "fullId": full_id, "localId": local_id, "pcode": pcode,
                "scale": scale, "pos": position, "rot": rot,
                "isAvatar": pcode == PCODE_AVATAR,
            # Linden tree/plant: the State byte is its species (trees.xml).
            **({"species": state} if pcode in (PCODE_TREE, PCODE_TREE_NEW, PCODE_GRASS) else {}),
                "isSelf": full_id == self.agent_id,
                "parentId": parent_id,
                "sound": full_sound,
                "isPhantom": bool(update_flags & FLAGS_PHANTOM),
                "isPhysical": bool(update_flags & FLAGS_USE_PHYSICS),
                "isTemporary": bool(update_flags & FLAGS_TEMPORARY_ON_REZ),
                "handleTouch": bool(update_flags & FLAGS_HANDLE_TOUCH),
                "isScripted": bool(update_flags & FLAGS_SCRIPTED),
                "attachPoint": attachment_id_from_state(state),
                "shape": shape,
                "clickAction": click_action,
                "textureId": texture_id,
                "textureIds": texture_ids,
                "particle": particle,
                "sculptId": sculpt_id,
                "sculptType": sculpt_type,
                "sculptFlags": sculpt_flags,
                "isMesh": is_mesh,
                "animated": animated,
                "light": light,
                "flexible": flexible,
                "volumeParams": volume_params,
            }
            if pbr:
                obj["pbr"] = pbr
            if omega is not None:
                # Authoritative spin state (zeros = stopped), like compressed.
                obj["omega"] = omega
            if texture_anim is not None:
                # Present even when mode&ON==0: that is the authoritative stop.
                # Absent/short block -> key omitted -> browser keeps old state.
                obj["textureAnim"] = texture_anim
            if len(_tx) > 0:
                txt = _tx.rstrip(b"\x00").decode("utf-8", "replace").strip()
                if txt:
                    obj["text"] = txt
                    if _tc:
                        obj["textColor"] = _tc
            if len(_mu) > 0:
                mu = _mu.rstrip(b"\x00").decode("utf-8", "replace").strip()
                if mu:
                    obj["mediaUrl"] = mu
            if len(_nv) > 0:
                nvs = self._parse_name_values(_nv)
                if obj["isAvatar"]:
                    first = nvs.get("FirstName")
                    last = nvs.get("LastName")
                    if first or last:
                        obj["firstName"] = first
                        obj["lastName"] = last
                    # Active group title ("" once the avatar hides it).
                    obj["title"] = nvs.get("Title") or ""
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
                face_colors = self._extract_face_colors(_te, 32)
                if face_colors:
                    obj["faceColors"] = face_colors
                face_tex = self._extract_face_tex_transforms(_te, 32)
                if face_tex:
                    obj["faceTexTransforms"] = face_tex
            # particle system in PSBlock variable
            if len(_ps) > 0:
                particle = self._parse_legacy_ps_block(_ps) if len(_ps) == 86 else None
                # Modern PSBlocks are length-prefixed; the parser unwraps them
                # when it receives the complete payload.
                if particle is None and len(_ps) >= 86:
                    particle = self._parse_legacy_ps_block(_ps)
                if particle is None and len(_ps) > 0:
                    # fallback: generic flag so frontend still shows something
                    particle = {"hasParticles": True, "rawLen": len(_ps)}
                if particle:
                    obj["particle"] = particle
            self._attach_pbr_override(obj)
            self.objects[local_id] = obj
            self._publish_object(obj)

    def _attach_pbr_override(self, obj):
        """Object updates carry the material ids but never the overrides (those
        come once, in their own message), so each rebuilt dict gets them back."""
        rec = self.pbr_overrides.get(obj["localId"])
        if rec is None:
            return
        if rec["fullId"] is None:
            rec["fullId"] = obj["fullId"]       # the message beat the object
        elif rec["fullId"] != obj["fullId"]:
            del self.pbr_overrides[obj["localId"]]   # local id reused
            return
        if rec["ov"] and obj.get("pbr"):
            obj["pbrOv"] = rec["ov"]

    def _handle_generic_streaming(self, data, pos):
        """GenericStreamingMessage: Method(U16) + Data(Variable 2). The only
        method in use is the glTF material override, LLSD notation
        {'id':local id,'te':[faces],'od':[override per face]}. The lists replace
        everything known for the object; empty ones clear it."""
        method = struct.unpack_from("<H", data, pos)[0]
        payload, _ = self._read_variable(data, pos + 2, 2)
        if method != GENERIC_STREAMING_GLTF_OVERRIDE:
            return
        msg = llsd.parse(payload)
        if not isinstance(msg, dict) or not isinstance(msg.get("te"), list):
            return
        local_id = int(msg["id"]) & 0xFFFFFFFF
        ov = {}
        for te, od in zip(msg["te"], msg.get("od") or []):
            if isinstance(od, dict) and od and 0 <= int(te) < PBR_MAX_FACES:
                ov[str(int(te))] = _llsd_to_jsonable(od)
        obj = self.objects.get(local_id)
        self.pbr_overrides[local_id] = {"ov": ov, "fullId": obj.get("fullId") if obj else None}
        if obj is None or (obj.get("pbrOv") or {}) == ov:
            return
        obj.pop("pbrOv", None)
        if ov and obj.get("pbr"):
            obj["pbrOv"] = ov
        self._cache_dirty = True
        if local_id in self._sent_to_browser:
            self._queue_browser_object(obj)

    async def _handle_terse_update(self, data, pos):
        pos += 8 + 2
        num_objects = data[pos]; pos += 1
        entries, _pos, err = _terse_parse(data, pos, num_objects)
        for obj_index, entry in enumerate(entries):
            if obj_index and obj_index % self.PACKET_YIELD_EVERY == 0:
                await asyncio.sleep(0)
            if entry is None:
                continue                      # blob too short to hold a transform
            local_id = entry[0]
            position = [entry[1], entry[2], entry[3]]
            rot = [entry[4], entry[5], entry[6], entry[7]]
            obj = self.objects.get(local_id)
            if obj is None or "fullId" not in obj:
                continue
            # Update in place: copying the whole object dict per movement tick
            # was a top cost, and the queues hold the same dict anyway.
            obj["localId"] = local_id
            obj["pos"] = position
            obj["rot"] = rot
            if not obj.get("isAvatar"):
                self._visibility_cells_dirty = True
            if obj.get("isSelf"):
                # Self movement is authoritative camera correction, not a
                # scene-object rebuild.
                asyncio.ensure_future(self.to_browser({"type": "self_pos", "pos": position}))
            elif local_id in self._sent_to_browser:
                # Terse updates contain only transform state. Sending the
                # complete texture/shape dictionary for each animation tick
                # needlessly reparses and re-upserts the object in the tab.
                self._queue_browser_transform(obj)
            else:
                self._publish_object(obj)
        # Objects before the malformed spot were applied above, as the old loop did.
        if err == 1:
            raise IndexError("terse update: ran off the end reading an object length")
        if err == 2:
            raise struct.error("terse update: ran off the end reading a TextureEntry length")

    @staticmethod
    def _u16_to_f32(ival, lower, upper):
        return ival / 65535.0 * (upper - lower) + lower

    def _handle_kill_object(self, data, pos):
        num = data[pos]; pos += 1
        for _ in range(num):
            local_id = struct.unpack_from("<I", data, pos)[0]; pos += 4
            _log(f"kill object localId={local_id}")
            gone = self.objects.pop(local_id, None)
            if gone and gone.get("fullId"):
                self.avatar_anims.pop(gone["fullId"], None)
                self.object_anims.pop(gone["fullId"], None)
                # A gone avatar takes its IM sessions with it, so a later
                # /im resolves fresh instead of answering a dead session.
                for sid in [s for s, e in self.im_sessions.items()
                            if e.get("peer") == gone["fullId"]]:
                    self.im_sessions.pop(sid, None)
            self._visibility_cells_dirty = True
            self._browser_objects.pop(local_id, None)
            self._browser_transforms.pop(local_id, None)
            self._sent_to_browser.discard(local_id)
            # Forget the cached-update bookkeeping too, so a later
            # ObjectUpdateCached for this id counts as a fresh miss.
            self.object_crcs.pop(local_id, None)
            self._cache_miss_sent.pop(local_id, None)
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


def _media_face_url(entry):
    """The page a media face shows: current_url, else home_url; http(s) only."""
    if not isinstance(entry, dict):
        return None
    for key in ("current_url", "home_url"):
        url = str(entry.get(key) or "").strip()
        if url and url.lower().startswith(("http://", "https://")):
            return url
    return None


_YT_ID = re.compile(r"[A-Za-z0-9_-]{6,20}")
_YT_LIST = re.compile(r"[A-Za-z0-9_-]{10,64}")


def _media_embed_url(url):
    """YouTube watch / youtu.be links -> the /embed/ form, which allows framing."""
    try:
        p = urllib.parse.urlsplit(url)
    except ValueError:
        return url
    host = (p.hostname or "").lower()
    q = urllib.parse.parse_qs(p.query)
    if host in ("youtube.com", "www.youtube.com", "m.youtube.com") and p.path == "/watch":
        vid = (q.get("v") or [None])[0]
    elif host == "youtu.be":
        vid = p.path.lstrip("/").split("/")[0] or None
    else:
        return url
    if not vid or not _YT_ID.fullmatch(vid):
        return url
    out = f"https://www.youtube.com/embed/{vid}"
    lst = (q.get("list") or [None])[0]
    if lst and _YT_LIST.fullmatch(lst):
        out += f"?list={lst}"
    return out


def _headers_allow_framing(headers, page_host):
    """Would a browser let a page on page_host put this response in an iframe?

    CSP frame-ancestors wins when present (browsers then ignore X-Frame-Options);
    otherwise X-Frame-Options DENY/SAMEORIGIN refuses (the viewer is never the
    same origin as the site)."""
    host = (page_host or "").lower()
    for csp in (headers.get_all("Content-Security-Policy") or []):
        for directive in csp.split(";"):
            parts = directive.strip().split()
            if parts and parts[0].lower() == "frame-ancestors":
                sources = [s.lower() for s in parts[1:]]
                if "*" in sources:
                    return True
                return bool(host) and any(host in s for s in sources)
    xfo = (headers.get("X-Frame-Options") or "").strip().upper()
    return xfo not in ("DENY", "SAMEORIGIN")


def _public_create_connection(address, timeout=socket._GLOBAL_DEFAULT_TIMEOUT, source_address=None, **_kw):
    """socket.create_connection that only reaches public addresses, connecting to
    the address it checked. At this level it covers redirects and DNS rebinding too."""
    host, port = address
    addresses = [info[4][0] for info in socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)]
    if not addresses or not all(_ip_is_public(a) for a in addresses):
        raise OSError(f"{host} is not a public address")
    failure = None
    for ip in addresses:
        try:
            return socket.create_connection((ip, port), timeout)
        except OSError as e:
            failure = e
    raise failure


class _PublicHTTPConnection(http.client.HTTPConnection):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._create_connection = _public_create_connection


class _PublicHTTPSConnection(http.client.HTTPSConnection):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._create_connection = _public_create_connection


class _PublicHTTPHandler(urllib.request.HTTPHandler):
    def http_open(self, req):
        return self.do_open(_PublicHTTPConnection, req)


class _PublicHTTPSHandler(urllib.request.HTTPSHandler):
    def https_open(self, req):
        return self.do_open(_PublicHTTPSConnection, req, context=ssl.create_default_context())


def _public_only_opener():
    """http(s) to public addresses and nothing else: no proxies from the
    environment, and no ftp or file handlers for a redirect to land on."""
    opener = urllib.request.OpenerDirector()
    for handler in (urllib.request.UnknownHandler(), urllib.request.HTTPDefaultErrorHandler(),
                    urllib.request.HTTPRedirectHandler(), urllib.request.HTTPErrorProcessor(),
                    _PublicHTTPHandler(), _PublicHTTPSHandler()):
        opener.add_handler(handler)
    return opener


_FRAME_CHECK_OPENER = _public_only_opener()
_FRAME_CHECK_CACHE = {}
_FRAME_CHECK_TTL = 3600.0


def _frame_check(url, page_host, timeout=8.0):
    """GET the page's headers once an hour and decide whether it can be framed.
    A network failure answers True: let the browser try rather than hide it. That
    includes a URL or redirect naming a private address, which this host must not
    fetch for whoever built the prim: the browser is the only one to try it."""
    key = (url, page_host)
    now = time.time()
    hit = _FRAME_CHECK_CACHE.get(key)
    if hit and now - hit[1] < _FRAME_CHECK_TTL:
        return hit[0]
    ok = True
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (CraftStorm media check)"})
        with _FRAME_CHECK_OPENER.open(req, timeout=timeout) as resp:
            ok = _headers_allow_framing(resp.headers, page_host)
    except Exception as e:
        _log(f"media frame check {url}: {e}")
    _FRAME_CHECK_CACHE[key] = (ok, now)
    return ok


# --- Media on a prim: pictures of pages that refuse framing ------------------
#
# A page that sends X-Frame-Options cannot go in an iframe, but nothing stops a
# browser opening it directly. So a headless Chromium on this machine opens it,
# and the client draws the capture on the prim's face as a normal texture.
#
# Prim media URLs are chosen by whoever built the prim, so Chromium is treated as
# running hostile pages on behalf of strangers:
#  * only URLs a sim announced can be rendered: the route takes a key, never a URL;
#  * every request goes through _SnapshotProxy, which refuses anything but public
#    addresses on ports 80/443 and connects to the address it checked itself, so
#    redirects, subresources and DNS rebinding cannot reach this host's services;
#  * it runs as an unprivileged user with an empty environment and a profile that
#    is deleted afterwards, one render at a time, with time and byte limits.
#
# Everything lives in the shared cache directory, so cluster.py shards share it: a
# URL one shard registered can be fetched from any other, and one render serves all.
MEDIA_SNAPSHOT_DIR = os.path.join(CACHE_DIR, "media_snapshots")
MEDIA_SNAPSHOT_ENABLED = os.environ.get("CRAFTSTORM_MEDIA_SNAPSHOT", "1") != "0"
MEDIA_SNAPSHOT_USER = os.environ.get("CRAFTSTORM_MEDIA_SNAPSHOT_USER", "nobody")
MEDIA_SNAPSHOT_TTL = float(os.environ.get("CRAFTSTORM_MEDIA_SNAPSHOT_TTL", "300"))
MEDIA_SNAPSHOT_RETRY = 60.0       # after a failure, do not try again for this long
MEDIA_SNAPSHOT_TIMEOUT = 45.0     # whole render, including Chromium startup
MEDIA_SNAPSHOT_MAX_BYTES = 64 * 1024 * 1024   # per render, through the proxy
MEDIA_SNAPSHOT_MAX_SOURCES = 4096
MEDIA_SNAPSHOT_MAX_KEPT = 256
MEDIA_SNAPSHOT_PORTS = (80, 443)
# Captured taller than needed, then cut back: cookie notices and similar bars are
# pinned to the bottom of the window, so they land in the part that is thrown away.
MEDIA_SNAPSHOT_BOTTOM_CROP = 160
# The page is laid out this many CSS pixels wide: 1024 keeps a desktop layout, so a
# page like the Calendar shows three events at once instead of one. It is captured
# at twice the density so the picture is MEDIA_SNAPSHOT_OUTPUT pixels of real detail.
MEDIA_SNAPSHOT_VIEWPORT = int(os.environ.get("CRAFTSTORM_MEDIA_SNAPSHOT_VIEWPORT", "1024"))
MEDIA_SNAPSHOT_SCALE = 2      # 1024 CSS px x 2 = 2048 px, exactly the output: no resampling
MEDIA_SNAPSHOT_OUTPUT = max(256, min(2048, int(os.environ.get("CRAFTSTORM_MEDIA_SNAPSHOT_OUTPUT", "2048"))))
MEDIA_SNAPSHOT_RENDER = "3"   # in the key: a change to how pages are rendered is a new picture
_MEDIA_SNAPSHOT_KEY = re.compile(r"[0-9a-f]{32}\.jpg")
_MEDIA_SNAPSHOT_TASKS = {}                # key -> render in progress in this process
_MEDIA_SNAPSHOT_SEM = None


def _media_snapshot_path(key, ext):
    """<hash>.json: what to render; .jpg: the picture, its mtime being when it was
    rendered; .failed: its mtime being the last failure."""
    return os.path.join(MEDIA_SNAPSHOT_DIR, key[:-len(".jpg")] + ext)


def _media_snapshot_write(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = _tmp_path(path)
    with open(tmp, "wb") as f:
        f.write(data)
    os.replace(tmp, path)


def _media_snapshot_prune(ext, keep):
    """Keep the store bounded, oldest first; prims can name any number of URLs."""
    try:
        entries = [e for e in os.scandir(MEDIA_SNAPSHOT_DIR) if e.name.endswith(ext)]
        if len(entries) <= keep:
            return
        entries.sort(key=lambda e: e.stat().st_mtime)
        for entry in entries[:len(entries) - keep]:
            os.remove(entry.path)
    except OSError:
        pass


def _media_snapshot_source(key):
    """(url, width, height) if this key was registered by any shard, else None.
    The file is ours, but it still names a URL for Chromium, so it is checked again."""
    if not _MEDIA_SNAPSHOT_KEY.fullmatch(key):
        return None
    try:
        with open(_media_snapshot_path(key, ".json"), encoding="utf-8") as f:
            source = json.load(f)
        url, width, height = source["url"], int(source["width"]), int(source["height"])
    except (OSError, ValueError, KeyError, TypeError):
        return None
    return (url, width, height) if _media_snapshot_url_ok(url) else None


def _media_snapshot_load(key):
    """(jpeg bytes, time rendered), or None."""
    try:
        path = _media_snapshot_path(key, ".jpg")
        rendered = os.path.getmtime(path)
        with open(path, "rb") as f:
            return f.read(), rendered
    except OSError:
        return None


def _media_snapshot_age(key, ext):
    """Seconds since this file was written; None if it does not exist."""
    try:
        return time.time() - os.path.getmtime(_media_snapshot_path(key, ext))
    except OSError:
        return None


def _chromium_path():
    if not MEDIA_SNAPSHOT_ENABLED:
        return None
    configured = os.environ.get("CRAFTSTORM_CHROMIUM")
    if configured:
        return configured
    for name in ("chromium", "chromium-browser", "google-chrome", "chrome"):
        found = shutil.which(name)
        if found:
            return found
    return None


def _media_snapshot_url_ok(url):
    """A URL Chromium may be given: plain http(s) on a standard port, no credentials."""
    if not isinstance(url, str) or len(url) > 2048 or re.search(r"[\s\x00-\x1f\x7f]", url):
        return False
    try:
        u = urllib.parse.urlsplit(url)
        port = u.port
    except ValueError:
        return False
    if u.scheme not in ("http", "https") or not u.hostname or u.username or u.password:
        return False
    return port is None or port in MEDIA_SNAPSHOT_PORTS


def _ip_is_public(address):
    try:
        ip = ipaddress.ip_address(address.split("%", 1)[0])
    except ValueError:
        return False
    mapped = getattr(ip, "ipv4_mapped", None)
    if mapped is not None:
        ip = mapped
    return ip.is_global and not ip.is_multicast


async def _public_addresses(host, port):
    """Addresses to connect to, or [] if the name fails to resolve or ANY of its
    addresses is not public: a name that mixes both is not worth trusting."""
    try:
        infos = await asyncio.get_event_loop().getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except (OSError, UnicodeError):
        return []
    addresses = [info[4][0] for info in infos]
    if not addresses or not all(_ip_is_public(a) for a in addresses):
        return []
    return addresses


class _SnapshotProxy:
    """The only way out for the headless browser: a forward proxy on loopback that
    reaches public addresses only. Lives for exactly one render."""

    def __init__(self, main_host, max_bytes=MEDIA_SNAPSHOT_MAX_BYTES):
        self.main_host = (main_host or "").lower()
        self.main_host_connected = False
        self.remaining = max_bytes
        self.port = None
        self._server = None
        self._writers = set()

    async def __aenter__(self):
        self._server = await asyncio.start_server(self._handle, "127.0.0.1", 0, limit=65536)
        self.port = self._server.sockets[0].getsockname()[1]
        return self

    async def __aexit__(self, *exc):
        self._server.close()
        for w in list(self._writers):
            try:
                w.close()
            except Exception:
                pass

    @staticmethod
    def _parse_target(method, target):
        """(host, port, origin-form path); path is None for a CONNECT tunnel."""
        if method == "CONNECT":
            u = urllib.parse.urlsplit("//" + target)
            return u.hostname, u.port or 443, None
        u = urllib.parse.urlsplit(target)
        if u.scheme != "http":
            return None, None, None
        path = (u.path or "/") + (f"?{u.query}" if u.query else "")
        return u.hostname, u.port or 80, path

    async def _connect(self, host, port):
        if port not in MEDIA_SNAPSHOT_PORTS:
            return None
        for address in await _public_addresses(host, port):
            try:
                return await asyncio.wait_for(asyncio.open_connection(address, port), 10.0)
            except (OSError, asyncio.TimeoutError):
                continue
        return None

    async def _pump(self, reader, writer):
        try:
            while self.remaining > 0:
                chunk = await asyncio.wait_for(reader.read(65536), 20.0)
                if not chunk:
                    return
                self.remaining -= len(chunk)
                writer.write(chunk)
                await writer.drain()
        except (OSError, asyncio.TimeoutError, asyncio.IncompleteReadError):
            pass
        finally:
            try:
                writer.close()
            except Exception:
                pass

    async def _handle(self, reader, writer):
        self._writers.add(writer)
        upstream = None
        try:
            head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 10.0)
            lines = head.decode("latin-1").split("\r\n")
            method, target, _version = lines[0].split(" ", 2)
            host, port, path = self._parse_target(method, target)
            upstream = await self._connect(host, port) if host else None
            if upstream is None:
                writer.write(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                await writer.drain()
                return
            up_reader, up_writer = upstream
            self._writers.add(up_writer)
            if host.lower() == self.main_host:
                self.main_host_connected = True
            if path is None:
                writer.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                await writer.drain()
            else:
                kept = [l for l in lines[1:] if l and not l.lower().startswith(("proxy-", "connection:"))]
                request = "\r\n".join([f"{method} {path} HTTP/1.1", *kept, "Connection: close", "", ""])
                up_writer.write(request.encode("latin-1"))
                await up_writer.drain()
            await asyncio.gather(self._pump(reader, up_writer), self._pump(up_reader, writer))
        except (OSError, ValueError, asyncio.TimeoutError, asyncio.LimitOverrunError,
                asyncio.IncompleteReadError):
            pass
        finally:
            self._writers.discard(writer)
            try:
                writer.close()
            except Exception:
                pass
            if upstream is not None:
                self._writers.discard(upstream[1])
                try:
                    upstream[1].close()
                except Exception:
                    pass


def _media_snapshot_size(width, height):
    """Picture size: the shape of the face's media settings (square when unset),
    with the longer side MEDIA_SNAPSHOT_OUTPUT pixels. The settings' own size is
    ignored: it is what the page is laid out at in a desktop viewer, not how sharp
    the picture on a big wall should be."""
    w, h = int(width or 0) or 1024, int(height or 0) or 1024
    ratio = max(0.25, min(4.0, h / w))
    out = MEDIA_SNAPSHOT_OUTPUT
    if ratio >= 1:
        return max(256, round(out / ratio)), out
    return out, max(256, round(out * ratio))


def _media_snapshot_register(url, width=0, height=0):
    """Allow this URL to be rendered; returns the path the client fetches, or None."""
    if not _chromium_path() or not _media_snapshot_url_ok(url):
        return None
    w, h = _media_snapshot_size(width, height)
    key = hashlib.sha256(f"{MEDIA_SNAPSHOT_RENDER}|{url}|{w}|{h}".encode()).hexdigest()[:32] + ".jpg"
    try:
        _media_snapshot_write(_media_snapshot_path(key, ".json"),
                              json.dumps({"url": url, "width": w, "height": h}).encode())
    except OSError as e:
        _log(f"media snapshot register {url}: {e}")
        return None
    _media_snapshot_prune(".json", MEDIA_SNAPSHOT_MAX_SOURCES)
    return f"/media-snapshot/{key}"


def _media_snapshot_to_jpeg(png, width, height):
    """Check the capture and encode it. A one-colour image means nothing rendered."""
    image = Image.open(io.BytesIO(png))
    if image.width * image.height > 16_000_000:
        raise ValueError(f"capture too large: {image.size}")
    image = image.convert("RGB")
    wanted = round(image.width * height / width)
    if image.height > wanted:
        image = image.crop((0, 0, image.width, wanted))   # see MEDIA_SNAPSHOT_BOTTOM_CROP
    if all(low == high for low, high in image.getextrema()):
        raise ValueError("capture is blank")
    if image.size != (width, height):
        image = image.resize((width, height), Image.LANCZOS)
    out = io.BytesIO()
    image.save(out, "JPEG", quality=85)
    return out.getvalue()


def _media_snapshot_args(url, width, height, profile, shot, proxy_port):
    return [
        "--headless=new", "--disable-gpu", "--hide-scrollbars", "--mute-audio",
        "--no-first-run", "--no-default-browser-check", "--incognito",
        "--disable-extensions", "--disable-sync", "--disable-background-networking",
        "--disable-component-update", "--disable-default-apps", "--disable-dev-shm-usage",
        "--disable-quic", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
        f"--proxy-server=http://127.0.0.1:{proxy_port}", "--proxy-bypass-list=<-loopback>",
        f"--user-data-dir={profile}", f"--force-device-scale-factor={MEDIA_SNAPSHOT_SCALE}",
        f"--window-size={MEDIA_SNAPSHOT_VIEWPORT},"
        f"{round(MEDIA_SNAPSHOT_VIEWPORT * height / width) + MEDIA_SNAPSHOT_BOTTOM_CROP}",
        "--virtual-time-budget=10000", f"--screenshot={shot}", url,
    ]


def _media_snapshot_identity(workdir):
    """Who Chromium runs as. Never root: if the user cannot be found, do not render."""
    if not hasattr(os, "geteuid") or os.geteuid() != 0:
        return {}
    import pwd
    user = pwd.getpwnam(MEDIA_SNAPSHOT_USER)
    os.chown(workdir, user.pw_uid, user.pw_gid)
    return {"user": user.pw_uid, "group": user.pw_gid, "extra_groups": []}


def _kill_process_group(proc):
    try:
        if hasattr(os, "killpg"):
            os.killpg(proc.pid, 9)
        else:
            proc.kill()
    except (OSError, ProcessLookupError):
        pass


async def _render_media_snapshot(url, width, height):
    chromium = _chromium_path()
    if not chromium:
        raise RuntimeError("no headless browser installed")
    if not _media_snapshot_url_ok(url):
        raise ValueError("URL not allowed")
    u = urllib.parse.urlsplit(url)
    if not await _public_addresses(u.hostname, u.port or 443):
        raise ValueError("address is not public")
    loop = asyncio.get_event_loop()
    workdir = tempfile.mkdtemp(prefix="craftstorm-snapshot-")
    try:
        identity = _media_snapshot_identity(workdir)
        profile = os.path.join(workdir, "profile")
        shot = os.path.join(workdir, "shot.png")
        env = {"HOME": workdir, "TMPDIR": workdir, "PATH": os.defpath, "LANG": "en_US.UTF-8"}
        async with _SnapshotProxy(u.hostname) as proxy:
            proc = await asyncio.create_subprocess_exec(
                chromium, *_media_snapshot_args(url, width, height, profile, shot, proxy.port),
                env=env, cwd=workdir, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL, start_new_session=True, **identity)
            try:
                await asyncio.wait_for(proc.wait(), MEDIA_SNAPSHOT_TIMEOUT)
            except asyncio.TimeoutError:
                raise RuntimeError("render timed out")
            finally:
                _kill_process_group(proc)
        if not proxy.main_host_connected:
            raise RuntimeError("could not reach the site")
        if not os.path.isfile(shot) or os.path.getsize(shot) > 32 * 1024 * 1024:
            raise RuntimeError(f"no usable capture (exit {proc.returncode})")
        with open(shot, "rb") as f:
            png = f.read()
        return await loop.run_in_executor(None, _media_snapshot_to_jpeg, png, width, height)
    finally:
        shutil.rmtree(workdir, ignore_errors=True)


async def _media_snapshot_refresh(key, source):
    global _MEDIA_SNAPSHOT_SEM
    if _MEDIA_SNAPSHOT_SEM is None:
        _MEDIA_SNAPSHOT_SEM = asyncio.Semaphore(1)
    url, width, height = source
    # The semaphore queues this shard's renders, the lock queues all shards': one
    # Chromium at a time on the host, and whoever waited finds the result on disk.
    async with _MEDIA_SNAPSHOT_SEM:
        async with _FetchLock("media-snapshot"):
            age = _media_snapshot_age(key, ".jpg")
            if age is not None and age < MEDIA_SNAPSHOT_TTL:
                return
            failed = _media_snapshot_age(key, ".failed")
            if failed is not None and failed < MEDIA_SNAPSHOT_RETRY:
                return
            started = time.time()
            try:
                jpeg = await _render_media_snapshot(url, width, height)
                _media_snapshot_write(_media_snapshot_path(key, ".jpg"), jpeg)
            except Exception as e:
                _log(f"media snapshot {url}: {e}")
                try:
                    _media_snapshot_write(_media_snapshot_path(key, ".failed"), b"")
                except OSError:
                    pass
                return
    try:
        os.remove(_media_snapshot_path(key, ".failed"))
    except OSError:
        pass
    _media_snapshot_prune(".jpg", MEDIA_SNAPSHOT_MAX_KEPT)
    _log(f"media snapshot {url}: {len(jpeg)} bytes in {time.time() - started:.1f}s")


def _media_snapshot_start(key, source):
    """The render in progress for this key, starting one unless it just failed."""
    task = _MEDIA_SNAPSHOT_TASKS.get(key)
    if task is not None:
        return task
    failed = _media_snapshot_age(key, ".failed")
    if failed is not None and failed < MEDIA_SNAPSHOT_RETRY:
        return None
    task = asyncio.ensure_future(_media_snapshot_refresh(key, source))
    _MEDIA_SNAPSHOT_TASKS[key] = task
    task.add_done_callback(lambda _t: _MEDIA_SNAPSHOT_TASKS.pop(key, None))
    return task


async def serve_media_snapshot(key, writer):
    """The picture for a registered key. A stale picture is served straight away
    while a new one renders behind it; only the first request has to wait."""
    loop = asyncio.get_event_loop()
    source = await loop.run_in_executor(None, _media_snapshot_source, key)
    if source is None:
        writer.write(b"HTTP/1.1 404 Not Found\r\nCache-Control: no-store, no-cache\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
        await writer.drain()
        return
    entry = await loop.run_in_executor(None, _media_snapshot_load, key)
    if entry is None or time.time() - entry[1] >= MEDIA_SNAPSHOT_TTL:
        task = _media_snapshot_start(key, source)
        if entry is None and task is not None:
            await asyncio.shield(task)
            entry = await loop.run_in_executor(None, _media_snapshot_load, key)
    if entry is None:
        writer.write(b"HTTP/1.1 503 Service Unavailable\r\nCache-Control: no-store, no-cache\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
        await writer.drain()
        return
    header = (f"HTTP/1.1 200 OK\r\nContent-Type: image/jpeg\r\nCache-Control: no-cache\r\n"
              f"Content-Length: {len(entry[0])}\r\nConnection: close\r\n\r\n").encode()
    writer.write(header + entry[0])
    await writer.drain()


def _llsd_to_jsonable(value, depth=0):
    """LLSD -> plain JSON types. UUIDs and dates become strings, binary becomes
    its length (never its bytes), and depth is capped, so a hostile or odd region
    reply cannot produce something the browser cannot parse or that is huge."""
    if depth > 8:
        return None
    if isinstance(value, dict):
        return {str(k): _llsd_to_jsonable(v, depth + 1) for k, v in list(value.items())[:256]}
    if isinstance(value, (list, tuple)):
        return [_llsd_to_jsonable(v, depth + 1) for v in list(value)[:256]]
    if isinstance(value, (bool, int, str)) or value is None:
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, (bytes, bytearray)):
        return f"<binary {len(value)} bytes>"
    if isinstance(value, (datetime.datetime, datetime.date)):
        return value.isoformat()
    return str(value)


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
        writer.write(b"HTTP/1.1 404 Not Found\r\nCache-Control: no-store, no-cache\r\nContent-Length: %d\r\nConnection: close\r\n\r\n" % len(body) + body)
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
    elif full.endswith(".webmanifest"):
        ctype = "application/manifest+json"
    else:
        ctype = mimetypes.guess_type(full)[0] or "application/octet-stream"
    header = (
        f"HTTP/1.1 200 OK\r\nContent-Type: {ctype}\r\n"
        f"Cache-Control: no-store\r\n"
        f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n"
    ).encode()
    writer.write(header + body)
    await writer.drain()


def _fetch_texture_bytes(base_url, texture_id):
    parsed = urllib.parse.urlsplit(base_url)
    conn = _make_cap_conn(parsed)
    conn.request("GET", _cap_path(parsed, f"texture_id={texture_id}"))
    resp = conn.getresponse()
    raw = resp.read()
    conn.close()
    return resp.status, raw


def _fetch_and_decode_texture(get_texture_url, texture_id, max_edge=MAX_TEXTURE_EDGE, format="auto",
                              viewer_asset_url=None):
    raw = _fetch_texture_raw(get_texture_url, texture_id, viewer_asset_url)
    return _decode_texture_raw(raw, texture_id, max_edge, format)


ASSET_FALLBACK_URL = os.environ.get("CRAFTSTORM_ASSET_FALLBACK_URL", "").rstrip("/")


def _fetch_asset_fallback(asset_id):
    """Raw asset data straight from the grid asset service (thread)."""
    if not re.fullmatch(r"[0-9a-fA-F-]{36}", asset_id):
        return 400, b""
    with urllib.request.urlopen(f"{ASSET_FALLBACK_URL}/assets/{asset_id}/data", timeout=10) as r:
        return r.status, r.read()


def _fetch_texture_raw(get_texture_url, texture_id, viewer_asset_url=None):
    """Network half of the texture path (thread). Returns the JPEG2000 bytes."""
    status, raw = _fetch_texture_bytes(get_texture_url, texture_id)
    # Some grids' legacy GetTexture handler 404s textures that the modern
    # ViewerAsset cap (what current viewers use) serves fine -- flags at Hydra
    # on Craft-World were invisible here but shown by the desktop viewer.
    va_status = None
    if (status != 200 or not raw) and viewer_asset_url and viewer_asset_url != get_texture_url:
        va_status, va_raw = _fetch_texture_bytes(viewer_asset_url, texture_id)
        if va_status == 200 and va_raw:
            status, raw = va_status, va_raw
    fb_status = None
    if (status != 200 or not raw) and ASSET_FALLBACK_URL:
        # The sim 404s some assets Robust holds (NPC bakes). Same-host deploys can
        # set CRAFTSTORM_ASSET_FALLBACK_URL=http://localhost:<Robust private port>.
        try:
            fb_status, fb_raw = _fetch_asset_fallback(texture_id)
        except Exception:
            fb_status, fb_raw = None, b""
        if fb_status == 200 and fb_raw:
            _log(f"texture {texture_id[:8]} served from asset fallback (caps: {status}/{va_status})")
            status, raw = fb_status, fb_raw
    if status != 200:
        raise RuntimeError(f"GetTexture returned {status}"
                           + (f", ViewerAsset returned {va_status}" if va_status is not None else ", no ViewerAsset cap")
                           + (f", asset fallback returned {fb_status}" if fb_status is not None else ""))
    return raw


def _decode_texture_raw(raw, texture_id, max_edge=MAX_TEXTURE_EDGE, format="auto"):
    """CPU half of the texture path: bytes in, browser-ready bytes out. Pure,
    so it can run in the decode process pool."""
    import io
    try:
        arr = None if format == "sculpt" else _decode_jpeg2000_reduced(raw, max_edge)
        if arr is None:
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
    except Exception as j2k_err:
        if _is_jpeg2000(raw):
            # Strict OpenJPEG (imagecodecs) refuses a codestream that stops
            # mid-tile. The viewer decodes those fine -- llimagej2coj.cpp sets
            # opj_decoder_set_strict_mode(OPJ_FALSE) -- and the grid does hold
            # such assets (a 2048-byte sculpt map for the boat near the
            # landing point). Fall back to the tolerant decoder.
            try:
                im = _decode_jpeg2000_lenient(raw)
            except Exception as lenient_err:
                try:
                    im = _decode_jpeg2000_partial(raw)
                except Exception as partial_err:
                    raise RuntimeError(f"{j2k_err}; lenient: {lenient_err}; partial decode: {partial_err}") from j2k_err
            _log(f"texture {texture_id[:8]} decoded as partial JPEG2000 ({len(raw)} bytes)")
        else:
            try:
                im = Image.open(io.BytesIO(raw)).convert("RGBA")
            except Exception:
                # Neither JPEG2000 nor anything PIL knows: keep the bytes so the
                # format can be identified instead of guessed at.
                try:
                    d = os.path.join(CACHE_DIR, "undecodable")
                    os.makedirs(d, exist_ok=True)
                    with open(os.path.join(d, f"{texture_id}.bin"), "wb") as fh:
                        fh.write(raw)
                except Exception:
                    pass
                raise RuntimeError(f"{j2k_err} (len={len(raw)}, head={raw[:16].hex()})") from j2k_err
    return _encode_for_browser(im, max_edge, format)


def _is_jpeg2000(raw):
    return raw[:4] == b"\xff\x4f\xff\x51" or raw[4:8] == b"jP  "


def _j2k_long_edge(raw):
    """Long edge from the SIZ marker (bare codestream, or inside a JP2), else 0."""
    at = raw.find(b"\xff\x4f\xff\x51", 0, 4096)
    if at < 0 or len(raw) < at + 24:
        return 0
    xsiz, ysiz, x0, y0 = struct.unpack_from(">IIII", raw, at + 8)
    return max(xsiz - x0, ysiz - y0)


def _decode_jpeg2000_reduced(raw, max_edge):
    """Decode only the wavelet levels the browser will see, or None to take the
    full-resolution path. A 1024px asset served at 512 skips the finest level
    (~4x less work), a 2048px one two levels (~15x); full decode then resize
    threw that work away. Only worth it when at least one level is skipped:
    at full resolution imagecodecs is the faster of the two decoders."""
    long_edge = _j2k_long_edge(raw)
    if not long_edge:
        return None
    import j2k_lenient
    if j2k_lenient.reduce_factor(long_edge, max_edge) < 1 or not j2k_lenient.available():
        return None
    try:
        return j2k_lenient.decode(raw, max_edge)
    except Exception:
        return None


def _decode_jpeg2000_lenient(raw):
    """In-process lenient decode via OpenJPEG's own library (see j2k_lenient.py).
    Works on Windows, where opj_decompress is normally not installed."""
    import j2k_lenient
    arr = j2k_lenient.decode(raw)
    n = arr.shape[2]
    if n >= 4:
        return Image.fromarray(arr[:, :, :4], "RGBA")
    if n == 3:
        return Image.fromarray(arr, "RGB").convert("RGBA")
    return Image.fromarray(arr[:, :, 0], "L").convert("RGBA")


def _decode_jpeg2000_partial(raw):
    """Decode a truncated JPEG2000 asset the way the viewer does.

    imagecodecs exposes no way to turn OpenJPEG's strict mode off, so this
    shells out to opj_decompress -allow-partial (Debian/Ubuntu package
    libopenjp2-tools). Missing packets decode as zero coefficients, i.e. a
    lower-resolution image rather than no image, which is exactly what the
    official viewer shows for the same bytes.
    """
    exe = shutil.which("opj_decompress")
    if not exe:
        raise RuntimeError("opj_decompress not installed (apt install libopenjp2-tools)")
    with tempfile.TemporaryDirectory(prefix="craftstorm-j2k-") as d:
        src = os.path.join(d, "in.j2c" if raw[:4] == b"\xff\x4f\xff\x51" else "in.jp2")
        dst = os.path.join(d, "out.png")
        with open(src, "wb") as f:
            f.write(raw)
        proc = subprocess.run([exe, "-allow-partial", "-i", src, "-o", dst],
                              capture_output=True, text=True, timeout=20)
        if proc.returncode != 0 or not os.path.exists(dst):
            tail = (proc.stderr or proc.stdout).strip().splitlines()[-1:] or ["no output"]
            raise RuntimeError(f"opj_decompress exit {proc.returncode}: {tail[0]}")
        im = Image.open(dst)
        im.load()
        return im.convert("RGBA")


# Sim textures are authored at up to 2048x2048 and re-encoding them 1:1 as PNG
# produced a median 478KB / p90 1.9MB / max 8.8MB per texture -- 807MB across a
# single session, which is what actually starves the browser (and leaves nearby
# surfaces untextured while it chews through the backlog). Cap the long edge and
# pick the cheaper of the two encodings instead.
#
# format='webp' is the stepping stone toward GPU-compressed (KTX2/Basis)
# delivery: same negotiation path (client ?format=, server Content-Type sniff,
# per-format cache keys), ~25-35% smaller than JPEG at the same quality, and
# decodable by every modern browser's ImageBitmap with no wasm transcoder.
# Alpha textures stay PNG regardless -- the client's opacity signal is the
# Content-Type (png => blend), and WebP-with-alpha would misreport as opaque.
# Full KTX2 still needs: BasisU transcoder + ETC1S/UASTC encode here + WebGL
# compressed-texture upload there; see web/assets/texture_format.js TODO.
WEBP_QUALITY = int(os.environ.get("CRAFTSTORM_WEBP_QUALITY", "85"))


# Alpha that is only ever "hole" or "solid" (foliage, fences, manes, lace) is
# a cutout, not a translucency: the browser can draw it with alphaTest and no
# blending, so it skips the per-frame back-to-front sort and the overdraw of
# blended layers. Such PNGs carry a tEXt marker and are served as
# "image/png; alpha=mask" (see _texture_content_type). Classified on the
# ORIGINAL alpha: the LANCZOS downscale softens every cutout edge, which the
# client's alphaTest re-thresholds anyway. A little soft fringe is tolerated
# (anti-aliased edges), real gradients are not.
PNG_ALPHA_MASK_KEY = "craftstorm-alpha"
ALPHA_MASK_MAX_MID_FRACTION = 0.005


def _alpha_is_mask(alpha):
    hist = alpha.histogram()
    total = sum(hist)
    if not total:
        return False
    mid = sum(hist[9:247])
    return mid <= total * ALPHA_MASK_MAX_MID_FRACTION


def _png_is_alpha_mask(png):
    """True when an encoded PNG carries the cutout marker (written before IDAT)."""
    end = png.find(b"IDAT")
    head = png[:end] if end > 0 else png[:1024]
    return (PNG_ALPHA_MASK_KEY.encode() + b"\x00mask") in head


def _texture_content_type(data):
    # Sniff the bytes: PNG magic => png, RIFF....WEBP => webp, else jpeg.
    # Hardcoding would mislabel and break strict ImageBitmap paths.
    if data[:4] == b"\x89PNG":
        # Always name the alpha mode: a bare "image/png" is what bridges
        # from before cutout detection sent, and the client refetches those
        # once from its IndexedDB cache to pick up the flag.
        return "image/png; alpha=mask" if _png_is_alpha_mask(data) else "image/png; alpha=blend"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    return "image/jpeg"


def _encode_for_browser(im, max_edge=MAX_TEXTURE_EDGE, format="auto"):
    """Downscale to max_edge and encode as PNG (alpha) / WebP or JPEG (opaque)."""
    w, h = im.size
    src_alpha = im.getchannel("A") if im.mode == "RGBA" else None
    is_mask = (format != "sculpt" and src_alpha is not None
               and src_alpha.getextrema()[0] < 255 and _alpha_is_mask(src_alpha))
    if max(w, h) > max_edge:
        scale = max_edge / float(max(w, h))
        im = im.resize((max(1, int(w * scale)), max(1, int(h * scale))), Image.LANCZOS)
    # A fully opaque alpha channel is pure overhead, and JPEG is several times
    # smaller than PNG for the photographic content most prim faces carry.
    alpha = im.getchannel("A") if im.mode == "RGBA" else None
    out = io.BytesIO()
    if format == "sculpt":
        # A sculpt map is geometry, not a picture: R/G/B are vertex X/Y/Z.
        # JPEG's ringing would wobble the surface, and the alpha channel is
        # meaningless -- the viewer never looks at it, and creators routinely
        # upload maps with alpha 0 everywhere. The browser reads the pixels
        # back through a 2D canvas, which premultiplies and so zeroes RGB
        # wherever alpha is 0, collapsing the whole prim to a point. Strip
        # it here so what the browser sees is exactly the RGB the map holds.
        im.convert("RGB").save(out, format="PNG", optimize=True)
    elif format == "data":
        # A PBR map (normal, occlusion/roughness/metallic, or the colour of an
        # opaque material): the channels are numbers and the alpha means nothing.
        # An alpha channel kept here would zero the RGB under it when the browser
        # premultiplies, and chroma subsampling would smear normals.
        im.convert("RGB").save(out, format="JPEG", quality=92, subsampling=0, optimize=True)
    elif alpha is not None and alpha.getextrema()[0] < 255:
        info = None
        if is_mask:
            info = PngImagePlugin.PngInfo()
            info.add_text(PNG_ALPHA_MASK_KEY, "mask")
        im.save(out, format="PNG", optimize=True, pnginfo=info)
    elif format == "webp":
        try:
            im.convert("RGB").save(out, format="WEBP", quality=WEBP_QUALITY, method=4)
        except Exception:
            im.convert("RGB").save(out, format="JPEG", quality=JPEG_QUALITY, optimize=True)
    else:
        im.convert("RGB").save(out, format="JPEG", quality=JPEG_QUALITY, optimize=True)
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


# Which slices to try for each requested level, best first. Firestorm draws
# four levels by on-screen size; a missing level falls back to the nearest
# one that exists ("low" keeps its old order so cached files stay valid).
_MESH_LOD_ORDER = {
    "high": ("high_lod", "medium_lod", "low_lod", "lowest_lod", "lod"),
    "medium": ("medium_lod", "high_lod", "low_lod", "lowest_lod", "lod"),
    "low": ("low_lod", "lowest_lod", "medium_lod", "high_lod", "lod"),
    "lowest": ("lowest_lod", "low_lod", "medium_lod", "high_lod", "lod"),
}


def _mesh_lod_key(mesh_id, lod):
    """(normalised lod, cache id). High keeps the bare id as its cache key so
    existing disk caches stay valid."""
    lod = lod if lod in _MESH_LOD_ORDER else "high"
    return lod, (mesh_id if lod == "high" else f"{mesh_id}_{lod}")


def _decode_mesh_asset(raw_bytes, lod="high"):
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

    def parse_slice(val):
        """A header entry is {offset, size} into the zlib'd blobs that follow
        the header; each blob is its own LLSD document once inflated."""
        if not (isinstance(val, dict) and "size" in val):
            return None
        offset = int(val.get("offset", 0))
        size = int(val.get("size", 0))
        if size <= 0:
            return None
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
            return llsd.parse(decomp)
        except Exception:
            try:
                return llsd.parse_binary_nohdr(decomp)
            except Exception:
                return None

    # Extract the requested LOD slice: the highest by default; lod="low" asks
    # for the cheap far-away version (low, then lowest, then whatever exists)
    # that the browser swaps in beyond its mesh LOD distance.
    lod_model = None
    lod_order = _MESH_LOD_ORDER.get(lod, _MESH_LOD_ORDER["high"])
    for lod_key in lod_order:
        if lod_key in parsed_header:
            val = parsed_header[lod_key]
            if isinstance(val, dict) and "size" in val:
                lod_model = parse_slice(val)
                if lod_model:
                    break
            elif isinstance(val, (list, dict)):
                lod_model = val
                break

    # The "skin" slice is what makes a mesh *rigged*: the wearer's skeleton
    # drives it, and the prim's own scale/position/rotation are ignored
    # entirely (LLDrawPoolAvatar renders rigged faces through
    # bind_shape_matrix -> per-joint inverse_bind_matrix -> the live joint,
    # never through the volume's transform). Dropping it, as this decoder
    # did until v2, left every mesh outfit/body/hair rendered as a static
    # prim sized by its prim scale and parked at its attachment offset --
    # which is what "clothes floating off the body, too big, wrong spot"
    # and "avatar looks half naked" (the outfit never lands on the body)
    # both were. Matrices are passed through untouched, in LLMatrix4's
    # row-major [i*4+j] layout and SL's Z-up frame; app.js converts.
    skin_out = None
    skin_sd = parse_slice(parsed_header.get("skin")) if "skin" in parsed_header else None
    if isinstance(skin_sd, dict):
        try:
            names = [str(n) for n in skin_sd.get("joint_names", [])]
            bind = [float(x) for x in skin_sd.get("bind_shape_matrix", [])]
            inv = [[float(x) for x in m] for m in skin_sd.get("inverse_bind_matrix", [])
                   if len(m) == 16]
            identity = [1.0, 0, 0, 0, 0, 1.0, 0, 0, 0, 0, 1.0, 0, 0, 0, 0, 1.0]
            if names and len(bind) == 16:
                if len(inv) != len(names):
                    # Short or over-long: keep the rig rather than dropping it
                    # back to a static prim, which is the far more visible
                    # failure. A joint with no matrix binds at identity, so it
                    # holds still relative to the avatar instead of exploding.
                    _log(f"mesh skin: {len(inv)} inverse binds for {len(names)} joints, padding")
                    inv = (inv + [identity] * len(names))[:len(names)]
                skin_out = {
                    "jointNames": names,
                    "bindShapeMatrix": bind,
                    "inverseBindMatrix": inv,
                }
                if "pelvis_offset" in skin_sd:
                    skin_out["pelvisOffset"] = float(skin_sd["pelvis_offset"])
                # Joint position overrides. A mesh uploaded with "include
                # joint positions" ships the skeleton it was actually built
                # against here, and the viewer moves the wearer's joints to
                # match before skinning -- that is how a mesh body sets its
                # own proportions. Without it, a mesh authored on a rig that
                # is not the stock skeleton renders at the authored rig's
                # scale on a stock-sized avatar, which is exactly the "worn
                # mesh is far too big and swallows the avatar" symptom.
                alt = [[float(x) for x in m] for m in
                       skin_sd.get("alt_inverse_bind_matrix", []) if len(m) == 16]
                if alt and len(alt) == len(names):
                    skin_out["altInverseBindMatrix"] = alt
                _log(f"mesh skin: {len(names)} joints, "
                     f"joint overrides: {'yes' if skin_out.get('altInverseBindMatrix') else 'no'}")
            else:
                _log(f"mesh skin block rejected: {len(names)} joints, bind len {len(bind)}")
        except Exception as e:
            _log(f"mesh skin block unreadable: {e}")
            skin_out = None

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

        # Vertex/normal/UV are fixed-stride u16-quantized buffers -- the same
        # "scale + offset over a known-length array" shape as the terrain
        # patches, so the same fix applies: decode the whole buffer as one
        # numpy array instead of a per-vertex Python loop. A mesh can carry
        # thousands of vertices per face, and this runs on every distinct
        # mesh fetched (MESH_EXECUTOR threads, so it never blocked the main
        # loop, but it did gate how fast a busy pool works through a burst
        # of GetMesh fetches on region entry).
        num_verts = len(pos_bytes) // 6
        u16_pos = np.frombuffer(pos_bytes[:num_verts * 6], dtype="<u2").reshape(num_verts, 3).astype(np.float64)
        xyz = u16_pos / 65535.0 * np.array([rx, ry, rz]) + np.array(min_pos[:3])
        # Three.js coordinates: SL (x, y, z) -> Three.js (x, z, -y)
        positions = np.round(np.column_stack([xyz[:, 0], xyz[:, 2], -xyz[:, 1]]), 5).ravel().tolist()

        num_indices = len(idx_bytes) // 2
        indices = list(struct.unpack(f"<{num_indices}H", idx_bytes[:num_indices * 2]))

        normals = []
        norm_raw = face.get("Normal")
        if norm_raw:
            norm_bytes = bytes(norm_raw)
            num_norms = min(len(norm_bytes) // 6, num_verts)
            if num_norms:
                u16_norm = np.frombuffer(norm_bytes[:num_norms * 6], dtype="<u2").reshape(num_norms, 3).astype(np.float64)
                nxyz = u16_norm / 65535.0 * 2.0 - 1.0
                normals = np.round(np.column_stack([nxyz[:, 0], nxyz[:, 2], -nxyz[:, 1]]), 4).ravel().tolist()

        uvs = []
        tc_raw = face.get("TexCoord0")
        if tc_raw:
            tc_bytes = bytes(tc_raw)
            num_tcs = min(len(tc_bytes) // 4, num_verts)
            if num_tcs:
                u16_tc = np.frombuffer(tc_bytes[:num_tcs * 4], dtype="<u2").reshape(num_tcs, 2).astype(np.float64)
                uv = u16_tc / 65535.0 * np.array([ru, rv]) + np.array(min_tc[:2])
                uvs = np.round(uv, 5).ravel().tolist()

        face_out = {
            "positions": positions,
            "indices": indices,
            "normals": normals,
            "uvs": uvs
        }
        if skin_out is not None and face.get("Weights"):
            si, sw = _decode_mesh_weights(bytes(face.get("Weights")), num_verts)
            if si is not None:
                face_out["skinIndex"] = si
                face_out["skinWeight"] = sw
        faces_out.append(face_out)

    out = {"faces": faces_out}
    if skin_out is not None and any("skinIndex" in f for f in faces_out):
        out["skin"] = skin_out
    return out


def _decode_mesh_weights(wb, num_verts):
    """Port of the Weights unpack in LLModel::unpackVolumeFaces (llmodel.cpp).

    Per vertex: up to four (joint index u8, weight u16/65535) pairs. A vertex
    with fewer than four influences is closed by a 0xFF byte; one with exactly
    four has no terminator at all (the writer omits it, the reader stops at
    four), so the two conditions have to be checked in that order. Returns
    (skinIndex, skinWeight) as flat 4-per-vertex lists, weights renormalised
    to sum to 1 -- three.js's skinning shader does no normalisation itself.
    """
    n = len(wb)
    idx = 0
    skin_index = []
    skin_weight = []
    for _v in range(num_verts):
        joints = [0, 0, 0, 0]
        weights = [0.0, 0.0, 0.0, 0.0]
        cur = 0
        while cur < 4 and idx < n:
            joint = wb[idx]; idx += 1
            if joint == 0xFF:
                break
            if idx + 2 > n:
                return None, None
            influence = wb[idx] | (wb[idx + 1] << 8); idx += 2
            joints[cur] = joint
            weights[cur] = min(max(influence / 65535.0, 0.001), 0.999)
            cur += 1
        total = sum(weights)
        if total > 0:
            weights = [round(w / total, 4) for w in weights]
        else:
            weights = [1.0, 0.0, 0.0, 0.0]
        skin_index.extend(joints)
        skin_weight.extend(weights)
    return skin_index, skin_weight


def _mesh_candidates(session, mesh_id):
    urls = []
    if getattr(session, "get_mesh_url", None):
        urls.append((session.get_mesh_url, f"?mesh_id={mesh_id}", True))
    if getattr(session, "get_texture_url", None):
        urls.append((session.get_texture_url, f"?texture_id={mesh_id}", False))
        urls.append((session.get_texture_url, f"?mesh_id={mesh_id}", False))
    return urls


def _fetch_mesh_raw(base_url, query):
    """Network half of the mesh path (thread). Returns (status, bytes)."""
    parsed = urllib.parse.urlsplit(base_url)
    conn = _make_cap_conn(parsed)
    try:
        conn.request("GET", _cap_path(parsed, query.lstrip("?")))
        resp = conn.getresponse()
        return resp.status, resp.read()
    finally:
        conn.close()


def _decode_mesh_json(raw, lod="high"):
    """CPU half of the mesh path: asset bytes -> JSON bytes, or None when the
    asset is invalid. Pure, so it can run in the decode process pool."""
    decoded = _decode_mesh_asset(raw, lod)
    if decoded and decoded.get("faces"):
        return _jdumps(decoded)
    return None


def _fetch_and_decode_mesh(session, mesh_id, lod="high"):
    last_err = None
    for base_url, query, is_mesh_cap in _mesh_candidates(session, mesh_id):
        try:
            status, raw = _fetch_mesh_raw(base_url, query)
            if status == 200:
                out = _decode_mesh_json(raw, lod)
                if out:
                    return out
                elif is_mesh_cap:
                    _log(f"GetMesh 200 returned invalid/unsupported mesh data ({len(raw)} bytes) for {mesh_id[:8]}")
                    break
        except Exception as e:
            last_err = e
            continue
    raise RuntimeError(f"Mesh fetch failed across endpoints: {last_err}")


async def _fetch_and_decode_mesh_async(session, mesh_id, lod="high"):
    """_fetch_and_decode_mesh with the decode moved to the process pool."""
    loop = asyncio.get_event_loop()
    last_err = None
    for base_url, query, is_mesh_cap in _mesh_candidates(session, mesh_id):
        try:
            status, raw = await loop.run_in_executor(MESH_EXECUTOR, _fetch_mesh_raw, base_url, query)
            if status == 200:
                out = await _run_decode(_decode_mesh_json, raw, lod)
                if out:
                    return out
                elif is_mesh_cap:
                    _log(f"GetMesh 200 returned invalid/unsupported mesh data ({len(raw)} bytes) for {mesh_id[:8]}")
                    break
        except Exception as e:
            last_err = e
            continue
    raise RuntimeError(f"Mesh fetch failed across endpoints: {last_err}")


# --------------------------------------------------------------------------
# Skeletal animation (.anim) decode.
#
# Binary layout per LLKeyframeMotion::deserialize
# (indra/llcharacter/llkeyframemotion.cpp) over a nameless
# LLDataPackerBinaryBuffer (sequential little-endian, C strings are
# NUL-terminated):
#   U16 version, U16 sub_version (1.0 current; 0.1 is the old packing with
#     F32 times and euler-angle keys, still seen on the grid)
#   S32 base_priority, F32 duration, string emote_name,
#   F32 loop_in, F32 loop_out, S32 loop, F32 ease_in, F32 ease_out,
#   U32 hand_pose, U32 num_joints,
#   per joint: string name, S32 joint_priority,
#     S32 num_rot_keys, per key: U16 time_q + U16 x,y,z in [-1,1]
#       (old: F32 time + F32 euler XYZ degrees via mayaQ ZYX),
#     S32 num_pos_keys, per key: U16 time_q + U16 x,y,z in +/-5m
#       (old: F32 time + F32 vec3, clamped to +/-5m),
#   followed by an IK-constraints tail which is never consumed here.
#
# Deliberate deviations from the C++ loader, all fail-open instead of
# fail-closed: unknown joints are skipped (not fatal to the whole asset),
# non-finite header floats reject the asset, per-key counts are capped so a
# corrupt length prefix cannot allocate the tab to death. Ease durations and
# the emote/hand pose are parsed for cursor correctness and then dropped --
# v1 plays every track at full weight (see web/assets/anim_clip.js).
# --------------------------------------------------------------------------
ANIM_MAX_JOINTS = 216
ANIM_MAX_KEYS_PER_CURVE = 8192
ANIM_MAX_TOTAL_KEYS = 200000
ANIM_MAX_DURATION = 60.0
ANIM_MAX_STRING = 256


class _AnimTruncated(Exception):
    pass


class _AnimReader:
    def __init__(self, data):
        self.d = data
        self.p = 0

    def need(self, n):
        if self.p + n > len(self.d):
            raise _AnimTruncated()

    def u16(self):
        self.need(2)
        v = struct.unpack_from("<H", self.d, self.p)[0]
        self.p += 2
        return v

    def s32(self):
        self.need(4)
        v = struct.unpack_from("<i", self.d, self.p)[0]
        self.p += 4
        return v

    def u32(self):
        self.need(4)
        v = struct.unpack_from("<I", self.d, self.p)[0]
        self.p += 4
        return v

    def f32(self):
        self.need(4)
        v = struct.unpack_from("<f", self.d, self.p)[0]
        self.p += 4
        if not math.isfinite(v):
            raise ValueError("non-finite float in anim asset")
        return v

    def vec3(self):
        return (self.f32(), self.f32(), self.f32())

    def cstring(self):
        end = self.d.find(b"\x00", self.p, self.p + ANIM_MAX_STRING + 1)
        if end < 0:
            raise _AnimTruncated()
        s = self.d[self.p:end].decode("utf-8", "replace")
        self.p = end + 1
        return s


def _anim_u16(ival, lower, upper):
    """U16_to_F32 (indra/llmath/llquantize.h), including the snap-to-zero."""
    v = ival / 65535.0 * (upper - lower) + lower
    if abs(v) < (upper - lower) / 65535.0:
        v = 0.0
    return v


def _anim_quat_from_vec(x, y, z):
    t = 1.0 - (x * x + y * y + z * z)
    w = math.sqrt(t) if t > 0 else 0.0
    n = math.sqrt(x * x + y * y + z * z + w * w)
    if n > 0:
        x, y, z, w = x / n, y / n, z / n, w / n
    return (x, y, z, w)


def _anim_quat_mul(a, b):
    ax, ay, az, aw = a
    bx, by, bz, bw = b
    return (aw * bx + ax * bw + ay * bz - az * by,
            aw * by - ax * bz + ay * bw + az * bx,
            aw * bz + ax * by - ay * bx + az * bw,
            aw * bw - ax * bx - ay * by - az * bz)


def _anim_maya_q(x_deg, y_deg, z_deg):
    """mayaQ ZYX (indra/llmath/llquaternion.cpp): ret = zQ * yQ * xQ."""
    def axis_q(deg, ax):
        h = math.radians(deg) / 2.0
        s, c = math.sin(h), math.cos(h)
        return (s * ax[0], s * ax[1], s * ax[2], c)

    return _anim_quat_mul(_anim_quat_mul(
        axis_q(z_deg, (0.0, 0.0, 1.0)),
        axis_q(y_deg, (0.0, 1.0, 0.0))),
        axis_q(x_deg, (1.0, 0.0, 0.0)))


def _decode_anim_asset(raw_bytes):
    """Decode .anim bytes to a compact clip dict, or None when unusable."""
    if not raw_bytes or len(raw_bytes) < 32:
        return None
    try:
        r = _AnimReader(raw_bytes)
        version, sub = r.u16(), r.u16()
        old_version = (version == 0 and sub == 1)
        if not old_version and (version != 1 or sub != 0):
            _log(f"anim: unsupported version {version}.{sub}")
            return None
        priority = r.s32()
        duration = r.f32()
        if not (0 < duration <= ANIM_MAX_DURATION):
            return None
        r.cstring()  # emote_name (parsed, unused in v1)
        loop_in, loop_out = r.f32(), r.f32()
        loop = bool(r.s32())
        ease_in, ease_out = r.f32(), r.f32()
        r.u32()  # hand_pose (parsed, unused in v1)
        num_joints = r.u32()
        if num_joints == 0 or num_joints > ANIM_MAX_JOINTS:
            return None
        joints = {}
        total_keys = 0
        for _ in range(num_joints):
            name = r.cstring()
            joint_prio = r.s32()
            rot_keys, pos_keys = {}, {}
            nrot = r.s32()
            if nrot < 0 or nrot > ANIM_MAX_KEYS_PER_CURVE:
                return None
            for _ in range(nrot):
                if old_version:
                    t = r.f32()
                    ex, ey, ez = r.vec3()
                    q = _anim_maya_q(ex, ey, ez)
                else:
                    tq, qx, qy, qz = r.u16(), r.u16(), r.u16(), r.u16()
                    t = _anim_u16(tq, 0.0, duration)
                    q = _anim_quat_from_vec(
                        _anim_u16(qx, -1.0, 1.0),
                        _anim_u16(qy, -1.0, 1.0),
                        _anim_u16(qz, -1.0, 1.0))
                if not (0 <= t <= duration):
                    return None
                rot_keys[round(t, 3)] = [round(v, 4) for v in q]
            npos = r.s32()
            if npos < 0 or npos > ANIM_MAX_KEYS_PER_CURVE:
                return None
            for _ in range(npos):
                if old_version:
                    t = r.f32()
                    px, py, pz = r.vec3()
                    px = min(5.0, max(-5.0, px))
                    py = min(5.0, max(-5.0, py))
                    pz = min(5.0, max(-5.0, pz))
                else:
                    tq, qx, qy, qz = r.u16(), r.u16(), r.u16(), r.u16()
                    t = _anim_u16(tq, 0.0, duration)
                    px, py, pz = (_anim_u16(qx, -5.0, 5.0),
                                  _anim_u16(qy, -5.0, 5.0),
                                  _anim_u16(qz, -5.0, 5.0))
                if not (0 <= t <= duration):
                    return None
                pos_keys[round(t, 3)] = [round(px, 3), round(py, 3), round(pz, 3)]
            total_keys += len(rot_keys) + len(pos_keys)
            if total_keys > ANIM_MAX_TOTAL_KEYS:
                return None
            # mScreen/mRoot must never animate (viewer rejects the asset for
            # these; skipping the joint keeps the rest of a dance playable).
            if name in ("mScreen", "mRoot") or (not rot_keys and not pos_keys):
                continue
            entry = {"pr": joint_prio}
            if rot_keys:
                entry["r"] = [[t] + v for t, v in sorted(rot_keys.items())]
            if pos_keys:
                entry["p"] = [[t] + v for t, v in sorted(pos_keys.items())]
            joints[name] = entry
        if not joints:
            return None
        return {"duration": round(duration, 3), "loop": loop,
                "loopIn": round(loop_in, 3), "loopOut": round(loop_out, 3),
                "easeIn": round(ease_in, 3), "easeOut": round(ease_out, 3),
                "priority": priority, "joints": joints}
    except (_AnimTruncated, ValueError, struct.error):
        return None
    except Exception as e:
        _log(f"anim decode failed: {e}")
        return None


def _anim_cap_combos(session):
    """Ordered (base_url, param) candidates for generic asset fetches.

    ViewerAsset is the modern generic cap (?asset_id=); older sims only
    answer the legacy per-type params, and this bridge already relies on the
    GetTexture handler serving arbitrary assets (?texture_id=) as its mesh
    fallback -- so every combination is tried and the first one that yields
    decodable animation bytes wins and is memoized on the session.
    """
    bases = []
    for attr in ("get_mesh_url", "get_texture_url"):
        url = getattr(session, attr, None)
        if url and url not in bases:
            bases.append(url)
    return [(b, p) for b in bases for p in ("asset_id", "mesh_id", "texture_id")]


ANIM_FETCH_TIMEOUT = 15


def _fetch_anim_asset(session, anim_id, decode=None):
    """Blocking fetch+decode of one .anim asset. Runs in an executor."""
    sentinel = object()
    memo = getattr(session, "_anim_cap", sentinel)
    if memo is None:
        raise RuntimeError("no working animation asset cap on this session")
    combos = [memo] if memo is not sentinel else _anim_cap_combos(session)
    if not combos:
        raise RuntimeError("no asset caps yet")
    last_err = "no candidate worked"
    # A response means the cap is reachable.  A missing/bad individual asset
    # must not disable animation loading for the rest of the session.
    had_response = False
    for base_url, param in combos:
        try:
            parsed = urllib.parse.urlsplit(base_url)
            conn = _make_cap_conn(parsed)
            conn.request("GET", _cap_path(parsed, f"{param}={anim_id}"))
            resp = conn.getresponse()
            raw = resp.read()
            conn.close()
            had_response = True
            if resp.status != 200 or not raw:
                last_err = f"{param} -> HTTP {resp.status}"
                continue
            clip = (decode or _decode_anim_asset)(raw)
            if not clip:
                last_err = f"{param} -> 200 but not an animation"
                continue
            session._anim_cap = (base_url, param)
            return clip
        except Exception as e:
            last_err = str(e)
            continue
    # Only memoize a permanently bad cap after every candidate failed before
    # producing an HTTP response.  404s are ordinary for stale AO entries.
    if not had_response:
        session._anim_cap = None
    raise RuntimeError(f"animation fetch failed across endpoints: {last_err}")


async def _ensure_anim_clip(session, anim_id):
    """Memory -> disk -> network for one clip. Returns the clip or None."""
    clip = _mem_cache_get(ANIM_CLIP_CACHE, anim_id, ANIM_CACHE_MAX_ENTRIES)
    if clip is not None:
        return clip
    loop = asyncio.get_event_loop()

    def _load_disk():
        raw = _anim_cache_load(anim_id)
        if not raw:
            return None
        try:
            clip = json.loads(raw.decode("utf-8"))
            return clip if isinstance(clip, dict) and clip.get("joints") else None
        except Exception:
            return None

    clip = await loop.run_in_executor(MESH_EXECUTOR, _load_disk)
    if clip is not None:
        _mem_cache_put(ANIM_CLIP_CACHE, anim_id, clip, ANIM_CACHE_MAX_ENTRIES)
        return clip
    future = IN_FLIGHT_ANIMS.get(anim_id)
    if future is None:
        future = loop.create_future()
        IN_FLIGHT_ANIMS[anim_id] = future

        async def _do_fetch():
            try:
                async with _FetchLock(f"anim:{anim_id}"):
                    clip = await loop.run_in_executor(MESH_EXECUTOR, _load_disk)
                    if clip is None:
                        # Fetch in a thread, decode in the process pool.
                        raw = await loop.run_in_executor(
                            MESH_EXECUTOR, _fetch_anim_asset, session, anim_id, lambda raw: raw)
                        clip = await _run_decode(_decode_anim_asset, raw)
                        if not clip:
                            raise RuntimeError("200 but not an animation")
                        await loop.run_in_executor(
                            MESH_EXECUTOR, _anim_cache_store, anim_id,
                            json.dumps(clip, separators=(",", ":")).encode("utf-8"))
                _mem_cache_put(ANIM_CLIP_CACHE, anim_id, clip, ANIM_CACHE_MAX_ENTRIES)
                if not future.done():
                    future.set_result(clip)
            except Exception as ex:
                if not future.done():
                    future.set_exception(ex)
            finally:
                IN_FLIGHT_ANIMS.pop(anim_id, None)

        asyncio.create_task(_do_fetch())
    try:
        return await future
    except Exception as e:
        _log(f"anim fetch failed for {anim_id[:8]}: {e}")
        return None


def _parse_sound_fields(b, p):
    """SoundUUID, Gain F32, Flags U8, Radius F32 (compressed update order)."""
    sid = bytes_to_uuid(b[p:p + 16])
    if sid == ZERO_UUID_STR:
        return None
    gain, flags, radius = struct.unpack_from("<fBf", b, p + 16)
    return {"id": sid, "gain": round(gain, 3), "flags": flags, "radius": round(radius, 2)}


# --------------------------------------------------------------------------
# PBR (glTF) materials
# --------------------------------------------------------------------------
MATERIAL_MEM_CACHE = OrderedDict()
MATERIAL_MEM_MAX = 1024
IN_FLIGHT_MATERIALS = {}
MATERIAL_ASSET_MAX = 256 * 1024


def _gltf_num(v, default):
    return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) else default


def _gltf_vec(v, default):
    if not isinstance(v, list) or len(v) < len(default):
        return list(default)
    return [_gltf_num(v[i], d) for i, d in enumerate(default)]


def _decode_material_asset(raw):
    """Material asset -> the flat form the browser uses, with the same keys as
    an override (LLGLTFMaterial::applyOverrideLLSD). The asset is LLSD
    {version, type: "GLTF 2.0", data: "<glTF JSON>"} whose image uris are
    texture UUIDs. Raises ValueError when it is not one."""
    if len(raw) > MATERIAL_ASSET_MAX:
        raise ValueError("material asset too large")
    try:
        asset = llsd.parse(raw)
        if asset.get("type") != "GLTF 2.0" or asset.get("version") not in ("1.0", "1.1"):
            raise ValueError("not a glTF material asset")
        doc = json.loads(asset["data"])
        mat = doc["materials"][0]
        pbr = mat.get("pbrMetallicRoughness") or {}
        images, textures = doc.get("images") or [], doc.get("textures") or []

        def slot(info):
            info = info if isinstance(info, dict) else {}
            tid = None
            try:
                tid = str(uuidlib.UUID(images[textures[info["index"]]["source"]]["uri"]))
            except (KeyError, IndexError, TypeError, ValueError, AttributeError):
                pass
            xf = (info.get("extensions") or {}).get("KHR_texture_transform") or {}
            return (None if tid == ZERO_UUID_STR else tid,
                    {"o": _gltf_vec(xf.get("offset"), (0.0, 0.0)), "s": _gltf_vec(xf.get("scale"), (1.0, 1.0)),
                     "r": _gltf_num(xf.get("rotation"), 0.0)})

        # Order of LLGLTFMaterial::TextureInfo
        slots = [slot(pbr.get("baseColorTexture")), slot(mat.get("normalTexture")),
                 slot(pbr.get("metallicRoughnessTexture")), slot(mat.get("emissiveTexture"))]
        return {
            "tex": [t for t, _ in slots], "ti": [x for _, x in slots],
            "bc": _gltf_vec(pbr.get("baseColorFactor"), (1.0, 1.0, 1.0, 1.0)),
            "ec": _gltf_vec(mat.get("emissiveFactor"), (0.0, 0.0, 0.0)),
            "mf": _gltf_num(pbr.get("metallicFactor"), 1.0), "rf": _gltf_num(pbr.get("roughnessFactor"), 1.0),
            "am": {"BLEND": 1, "MASK": 2}.get(mat.get("alphaMode"), 0),
            "ac": _gltf_num(mat.get("alphaCutoff"), 0.5), "ds": bool(mat.get("doubleSided", False)),
        }
    except ValueError:
        raise
    except Exception as e:
        raise ValueError(f"bad material asset: {e}") from e


def _fetch_material(session, material_id):
    """Blocking: disk cache, then the grid. Returns JSON bytes."""
    path = os.path.join(MATERIAL_CACHE_DIR, material_id[:2], f"{material_id}.json")
    try:
        with open(path, "rb") as f:
            data = f.read()
        _cache_touch(path)
        return data
    except OSError:
        pass
    raw, why = b"", "no ViewerAsset cap"
    if getattr(session, "viewer_asset_url", None):
        status, raw = session._viewer_asset_get_blocking("material_id", material_id)
        if status != 200:
            raw, why = b"", f"ViewerAsset returned {status}"
    if not raw and ASSET_FALLBACK_URL:
        _status, raw = _fetch_asset_fallback(material_id)
    if not raw:
        raise RuntimeError(why)
    data = json.dumps(_decode_material_asset(raw), separators=(",", ":")).encode()
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = _tmp_path(path)
        with open(tmp, "wb") as f:
            f.write(data)
        os.replace(tmp, path)
    except OSError as e:
        _log(f"material cache write failed for {material_id[:8]}: {e}")
    return data


async def serve_material(material_id, writer, agent_id=None):
    data = _mem_cache_get(MATERIAL_MEM_CACHE, material_id, MATERIAL_MEM_MAX)
    if data is None:
        session = _active_session(agent_id)
        if not session or not session.alive or not (getattr(session, "viewer_asset_url", None) or ASSET_FALLBACK_URL):
            await _asset_error(writer, AssetHTTPError(503))   # caps not negotiated yet: the client retries
            return
        fut = IN_FLIGHT_MATERIALS.get(material_id)
        if fut is None:
            fut = asyncio.get_event_loop().run_in_executor(MESH_EXECUTOR, _fetch_material, session, material_id)
            IN_FLIGHT_MATERIALS[material_id] = fut
        try:
            data = await fut
        except Exception as e:
            _log(f"material {material_id[:8]}: {e}")
            await _asset_error(writer, AssetHTTPError(404))
            return
        finally:
            IN_FLIGHT_MATERIALS.pop(material_id, None)
        _mem_cache_put(MATERIAL_MEM_CACHE, material_id, data, MATERIAL_MEM_MAX)
    writer.write((f"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                  f"Cache-Control: {ASSET_CACHE_CONTROL}\r\nContent-Length: {len(data)}\r\nConnection: close\r\n\r\n").encode() + data)
    await writer.drain()


SOUND_MEM_CACHE = OrderedDict()
SOUND_MEM_MAX = 64
IN_FLIGHT_SOUNDS = {}


def _fetch_sound_asset(session, sound_id):
    """Blocking fetch of one sound asset (Ogg Vorbis bytes, as stored)."""
    bases = []
    for attr in ("viewer_asset_url", "get_mesh_url", "get_texture_url"):
        url = getattr(session, attr, None)
        if url and url not in bases:
            bases.append(url)
    last_err = "no asset caps yet"
    for base_url in bases:
        for param in ("sound_id", "asset_id"):
            try:
                parsed = urllib.parse.urlsplit(base_url)
                conn = _make_cap_conn(parsed)
                conn.request("GET", _cap_path(parsed, f"{param}={sound_id}"))
                resp = conn.getresponse()
                raw = resp.read()
                conn.close()
                if resp.status == 200 and raw[:4] == b"OggS":
                    return raw
                last_err = f"{param} -> HTTP {resp.status}" + ("" if resp.status != 200 else " (not Ogg)")
            except Exception as e:
                last_err = str(e)
    raise RuntimeError(f"sound fetch failed: {last_err}")


def _sound_cache_path(sound_id):
    return os.path.join(SOUND_CACHE_DIR, sound_id[:2], f"{sound_id}.ogg")


def _sound_disk_load(sound_id):
    path = _sound_cache_path(sound_id)
    try:
        with open(path, "rb") as f:
            data = f.read()
        _cache_touch(path)
        return data
    except OSError:
        return None


def _sound_disk_store(sound_id, data):
    path = _sound_cache_path(sound_id)
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = _tmp_path(path)
        with open(tmp, "wb") as f:
            f.write(data)
        os.replace(tmp, path)
    except OSError as e:
        _log(f"sound cache write failed for {sound_id[:8]}: {e}")


async def serve_sound(sound_id, writer, agent_id=None):
    loop = asyncio.get_event_loop()
    data = _mem_cache_get(SOUND_MEM_CACHE, sound_id, SOUND_MEM_MAX)
    if data is None:
        data = await loop.run_in_executor(MESH_EXECUTOR, _sound_disk_load, sound_id)
    if data is None:
        session = _active_session(agent_id)
        if not session or not session.alive:
            writer.write(b"HTTP/1.1 503 Service Unavailable\r\nCache-Control: no-store, no-cache\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            await writer.drain()
            return
        fut = IN_FLIGHT_SOUNDS.get(sound_id)
        if fut is None:
            fut = loop.run_in_executor(MESH_EXECUTOR, _fetch_sound_asset, session, sound_id)
            IN_FLIGHT_SOUNDS[sound_id] = fut
        try:
            data = await fut
            loop.run_in_executor(MESH_EXECUTOR, _sound_disk_store, sound_id, data)
            _log(f"sound fetched {sound_id[:8]} {len(data)} bytes")
        except Exception as e:
            _log(f"sound {sound_id[:8]}: {e}")
            data = None
        finally:
            IN_FLIGHT_SOUNDS.pop(sound_id, None)
        if data is None:
            writer.write(b"HTTP/1.1 404 Not Found\r\nCache-Control: no-store, no-cache\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            await writer.drain()
            return
    _mem_cache_put(SOUND_MEM_CACHE, sound_id, data, SOUND_MEM_MAX)
    header = (f"HTTP/1.1 200 OK\r\nContent-Type: audio/ogg\r\n"
              f"Cache-Control: {ASSET_CACHE_CONTROL}\r\nContent-Length: {len(data)}\r\nConnection: close\r\n\r\n").encode()
    writer.write(header + data)
    await writer.drain()


async def serve_music(url, writer, agent_id=None):
    """Relay a parcel music stream (Icecast/Shoutcast, usually plain http)
    to the browser. The page is https, so it may not open an http stream
    itself (mixed content). Only URLs the sim sent as some parcel's MusicURL
    are relayed -- this is not an open proxy."""
    session = _active_session(agent_id)
    allowed = set()
    for s in list(ACTIVE_SESSIONS):
        allowed |= getattr(s, "music_urls", set())
    if session:
        allowed |= getattr(session, "music_urls", set())
    if url not in allowed:
        writer.write(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
        await writer.drain()
        return
    target = url
    for _hop in range(4):
        u = urllib.parse.urlsplit(target)
        if u.scheme not in ("http", "https") or not u.hostname:
            break
        port = u.port or (443 if u.scheme == "https" else 80)
        try:
            r, w = await asyncio.wait_for(asyncio.open_connection(
                u.hostname, port, ssl=(ssl.create_default_context() if u.scheme == "https" else None),
                server_hostname=(u.hostname if u.scheme == "https" else None)), 15)
        except Exception as e:
            _log(f"music connect failed {u.hostname}: {e!r}")
            break
        path = (u.path or "/") + (f"?{u.query}" if u.query else "")
        w.write((f"GET {path} HTTP/1.0\r\nHost: {u.hostname}\r\nUser-Agent: CraftStorm\r\n"
                 f"Icy-MetaData: 0\r\nAccept: */*\r\nConnection: close\r\n\r\n").encode())
        await w.drain()
        try:
            head = await asyncio.wait_for(r.readuntil(b"\r\n\r\n"), 15)
        except Exception as e:
            _log(f"music no response from {u.hostname}: {e!r}")
            w.close()
            break
        lines = head.decode("latin-1").split("\r\n")
        parts = lines[0].split(" ", 2)
        code = int(parts[1]) if len(parts) > 1 and parts[1].isdigit() else 0
        hdrs = {}
        for ln in lines[1:]:
            k, _, v = ln.partition(":")
            hdrs[k.strip().lower()] = v.strip()
        if code in (301, 302, 303, 307, 308) and hdrs.get("location"):
            w.close()
            target = urllib.parse.urljoin(target, hdrs["location"])
            continue
        if code != 200:
            _log(f"music HTTP {code} from {u.hostname}")
            w.close()
            break
        ctype = hdrs.get("content-type", "audio/mpeg")
        writer.write((f"HTTP/1.1 200 OK\r\nContent-Type: {ctype}\r\nCache-Control: no-store\r\n"
                      f"Connection: close\r\n\r\n").encode())
        try:
            while True:
                chunk = await r.read(16384)
                if not chunk:
                    break
                writer.write(chunk)
                await writer.drain()
        except Exception:
            pass   # browser stopped listening, or the stream ended
        finally:
            w.close()
        return
    writer.write(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
    await writer.drain()


def _query_param(path, name):
    try:
        qs = path.split("?", 1)[1] if "?" in path else ""
        for part in qs.split("&"):
            k, _, v = part.partition("=")
            if k == name:
                return urllib.parse.unquote(v)
    except Exception:
        pass
    return None


async def serve_anim(anim_id, writer, agent_id=None):
    clip = _mem_cache_get(ANIM_CLIP_CACHE, anim_id, ANIM_CACHE_MAX_ENTRIES)
    if clip is None:
        clip = await asyncio.get_event_loop().run_in_executor(
            MESH_EXECUTOR, _anim_cache_load, anim_id)
        if clip is not None:
            try:
                clip = json.loads(clip.decode("utf-8"))
            except Exception:
                clip = None
        if isinstance(clip, dict) and clip.get("joints"):
            _mem_cache_put(ANIM_CLIP_CACHE, anim_id, clip, ANIM_CACHE_MAX_ENTRIES)
            _log(f"anim disk hit {anim_id[:8]}")
    if clip is None:
        session = _active_session(agent_id)
        if not session or not session.alive:
            writer.write(b"HTTP/1.1 503 Service Unavailable\r\nCache-Control: no-store, no-cache\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            await writer.drain()
            return
        clip = await _ensure_anim_clip(session, anim_id)
        if clip is None:
            writer.write(b"HTTP/1.1 404 Not Found\r\nCache-Control: no-store, no-cache\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            await writer.drain()
            return
    else:
        _log(f"anim cache hit {anim_id[:8]}")
    json_bytes = json.dumps(clip, separators=(",", ":")).encode("utf-8")
    header = (
        f"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
        f"Cache-Control: {ASSET_CACHE_CONTROL}\r\nContent-Length: {len(json_bytes)}\r\nConnection: close\r\n\r\n"
    ).encode()
    writer.write(header + json_bytes)
    await writer.drain()


# --------------------------------------------------------------------------
# Asset prefetch. The sim announces a region's objects well before the
# visibility loop releases them to the browser; the textures and meshes of the
# ones inside the draw distance are fetched and decoded in the meantime, a few
# at a time, so the browser's own requests find them in cache. Everything goes
# through the same _get_texture/_get_mesh paths (and their in-flight de-dup),
# so a prefetch and a real request for the same asset share one fetch.
# --------------------------------------------------------------------------
PREFETCH = os.environ.get("CRAFTSTORM_PREFETCH", "1") != "0"
PREFETCH_CONCURRENCY = int(os.environ.get("CRAFTSTORM_PREFETCH_CONCURRENCY", "3"))
_PREFETCH_SEEN = OrderedDict()
_PREFETCH_SEEN_MAX = 20000
_PREFETCH_Q = None


def _prefetch_enqueue(kind, asset_id, session):
    global _PREFETCH_Q
    if not PREFETCH or not asset_id or asset_id == ZERO_UUID_STR:
        return
    key = (kind, asset_id)
    if key in _PREFETCH_SEEN:
        return
    if kind == "tex" and (asset_id, MAX_TEXTURE_EDGE, "auto") in TEXTURE_PNG_CACHE:
        return
    if kind == "mesh" and asset_id in MESH_JSON_CACHE:
        return
    _PREFETCH_SEEN[key] = True
    if len(_PREFETCH_SEEN) > _PREFETCH_SEEN_MAX:
        _PREFETCH_SEEN.popitem(last=False)
    if _PREFETCH_Q is None:
        _PREFETCH_Q = asyncio.Queue(maxsize=4000)
        for _ in range(max(1, PREFETCH_CONCURRENCY)):
            asyncio.ensure_future(_prefetch_worker())
    try:
        _PREFETCH_Q.put_nowait((kind, asset_id, session))
    except asyncio.QueueFull:
        _PREFETCH_SEEN.pop(key, None)


async def _prefetch_worker():
    while True:
        kind, asset_id, session = await _PREFETCH_Q.get()
        if not getattr(session, "alive", False):
            _PREFETCH_SEEN.pop((kind, asset_id), None)
            continue
        try:
            if kind == "tex":
                await _get_texture(asset_id, MAX_TEXTURE_EDGE, "auto", session=session)
            else:
                await _get_mesh(asset_id, session=session)
        except AssetHTTPError as err:
            if err.status == 503:                    # caps not negotiated yet: try again on the next sighting
                _PREFETCH_SEEN.pop((kind, asset_id), None)
        except Exception:
            pass


MESH_GZ_CACHE = OrderedDict()   # cache id -> gzip(JSON) bytes, ready to send as Content-Encoding: gzip


def _mesh_cache_load_gz(mesh_id):
    """The stored .json.gz file as it is on disk, without decompressing it."""
    path = _mesh_cache_path(mesh_id)
    try:
        with open(path, "rb") as f:
            data = f.read()
    except OSError:
        return None
    _cache_touch(path)
    return data


async def _get_mesh(mesh_id, agent_id=None, lod="high", session=None):
    """Decoded mesh JSON for one asset: memory -> disk -> grid. Raises
    AssetHTTPError. Shared by the HTTP route and the prefetcher."""
    lod, cache_id = _mesh_lod_key(mesh_id, lod)
    json_bytes = _mem_cache_get(MESH_JSON_CACHE, cache_id, MESH_CACHE_MAX_ENTRIES)
    if json_bytes is None:
        # Decoded LLSD mesh geometry is expensive to rebuild and was previously
        # memory-only, so every restart re-fetched and re-decoded every asset.
        json_bytes = await asyncio.get_event_loop().run_in_executor(
            MESH_EXECUTOR, _mesh_cache_load, cache_id)
        if json_bytes:
            _mem_cache_put(MESH_JSON_CACHE, cache_id, json_bytes, MESH_CACHE_MAX_ENTRIES)
            _log(f"mesh disk hit {mesh_id[:8]} {len(json_bytes)} bytes")
    if json_bytes is None:
        session = session or _active_session(agent_id)
        if not session or (not getattr(session, "get_mesh_url", None) and not getattr(session, "get_texture_url", None)):
            _log(f"mesh miss {mesh_id[:8]} no GetMesh/GetTexture CAP yet -> 503")
            raise AssetHTTPError(503)

        loop = asyncio.get_event_loop()
        future = IN_FLIGHT_MESHES.get(cache_id)
        if future is None:
            future = loop.create_future()
            IN_FLIGHT_MESHES[cache_id] = future
            async def _do_mesh_fetch():
                try:
                    _log(f"mesh fetch {mesh_id[:8]}...")
                    async def _fetch_decode():
                        async with _FetchLock(f"mesh:{cache_id}"):
                            hit = await loop.run_in_executor(MESH_EXECUTOR, _mesh_cache_load, cache_id)
                            if hit:
                                return hit
                            out = await _fetch_and_decode_mesh_async(session, mesh_id, lod)
                            await loop.run_in_executor(MESH_EXECUTOR, _mesh_cache_store, cache_id, out)
                            return out
                    data = await asyncio.wait_for(_fetch_decode(), TEXTURE_FETCH_TIMEOUT)
                    _mem_cache_put(MESH_JSON_CACHE, cache_id, data, MESH_CACHE_MAX_ENTRIES)
                    _log(f"mesh ok {mesh_id[:8]} {len(data)} bytes")
                    if not future.done():
                        future.set_result(data)
                except Exception as ex:
                    if not future.done():
                        future.set_exception(ex)
                finally:
                    IN_FLIGHT_MESHES.pop(cache_id, None)
            asyncio.create_task(_do_mesh_fetch())

        try:
            json_bytes = await future
        except asyncio.TimeoutError:
            _log(f"mesh fetch timed out for {mesh_id}")
            raise AssetHTTPError(504)
        except Exception as e:
            _log(f"mesh fetch failed for {mesh_id}: {e}")
            raise AssetHTTPError(404)
    else:
        _log(f"mesh cache hit {mesh_id[:8]}")
    return json_bytes


async def _get_mesh_gz(mesh_id, agent_id=None, lod="high"):
    """The same mesh, gzip-compressed once and kept, so a browser that accepts
    gzip gets a few hundred KB instead of several MB of JSON."""
    lod, cache_id = _mesh_lod_key(mesh_id, lod)
    loop = asyncio.get_event_loop()
    gz = _mem_cache_get(MESH_GZ_CACHE, cache_id, MESH_CACHE_MAX_ENTRIES)
    if gz is None:
        # The disk entry already is gzip: send it as it lies.
        gz = await loop.run_in_executor(MESH_EXECUTOR, _mesh_cache_load_gz, cache_id)
    if gz is None:
        future = IN_FLIGHT_MESH_GZ.get(cache_id)
        if future is None:
            future = loop.create_future()
            IN_FLIGHT_MESH_GZ[cache_id] = future
            try:
                json_bytes = await _get_mesh(mesh_id, agent_id, lod)
                # A fresh fetch has just stored the .json.gz: reuse it rather
                # than compressing the same bytes a second time.
                gz = await loop.run_in_executor(MESH_EXECUTOR, _mesh_cache_load_gz, cache_id)
                if gz is None:
                    gz = await loop.run_in_executor(MESH_EXECUTOR, gzip.compress, json_bytes, 6)
                future.set_result(gz)
            except BaseException as e:
                future.set_exception(e)
                future.exception()   # mark retrieved when nobody else awaits
                raise
            finally:
                IN_FLIGHT_MESH_GZ.pop(cache_id, None)
        else:
            gz = await future
    _mem_cache_put(MESH_GZ_CACHE, cache_id, gz, MESH_CACHE_MAX_ENTRIES)
    return gz


async def serve_mesh(mesh_id, writer, agent_id=None, lod="high", gzip_ok=False):
    try:
        if gzip_ok:
            body, enc = await _get_mesh_gz(mesh_id, agent_id, lod), "Content-Encoding: gzip\r\n"
        else:
            body, enc = await _get_mesh(mesh_id, agent_id, lod), ""
    except AssetHTTPError as err:
        await _asset_error(writer, err)
        return
    header = (
        f"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n{enc}Vary: Accept-Encoding\r\n"
        f"Cache-Control: {ASSET_CACHE_CONTROL}\r\nContent-Length: {len(body)}\r\nConnection: close\r\n\r\n"
    ).encode()
    writer.write(header + body)
    await writer.drain()


def parse_texture_edge(path, default=MAX_TEXTURE_EDGE):
    """Extract ?edge= from a /texture/<uuid> request path, clamped to valid range."""
    edge, _ = parse_texture_params(path)
    return edge


def parse_texture_params(path, default_edge=MAX_TEXTURE_EDGE):
    """Extract (?edge=, ?format=) from a /texture/<uuid> request path.

    format is 'webp' or 'sculpt' only when explicitly requested; anything else
    means the legacy auto behavior (PNG for alpha, JPEG otherwise). 'sculpt'
    is what the browser asks for when the bytes are a sculpt map rather than
    a surface texture: lossless, alpha stripped (see _encode_for_browser).
    Kept separate from
    the cache key normalization in serve_texture so unit tests can cover
    parsing without touching the network.
    """
    edge, fmt = default_edge, "auto"
    if "?" not in path:
        return edge, fmt
    query = path.split("?", 1)[1]
    for part in query.split("&"):
        if part.startswith("edge="):
            try:
                edge = max(128, min(MAX_TEXTURE_EDGE, int(part[5:])))
            except ValueError:
                edge = default_edge
        elif part.startswith("format="):
            if part[7:].lower() in ("webp", "sculpt", "data"):
                fmt = part[7:].lower()
    return edge, fmt


def pack_transform(obj):
    """Compact a terse transform into [localId,x,y,z,qx,qy,qz,qw].

    The per-tick transform path is the hottest wire traffic (every moving
    avatar/physical object). Dicts with string keys cost ~2x the bytes of a
    flat array; positions round to mm and quats to 4dp with no visible error.
    """
    pos = obj.get("pos") or [0, 0, 0]
    rot = obj.get("rot") or [0, 0, 0, 1]
    try:
        return [
            int(obj["localId"]),
            round(float(pos[0]), 3), round(float(pos[1]), 3), round(float(pos[2]), 3),
            round(float(rot[0]), 4), round(float(rot[1]), 4),
            round(float(rot[2]), 4), round(float(rot[3]), 4),
        ]
    except (KeyError, TypeError, ValueError, IndexError):
        return None


_cs_abs_pos = _cs_rebuild_cells = _cs_drop_scan = _cs_release_scan = None
_cs_te_extract = _cs_volume_params = None
if csfast is not None and hasattr(csfast, "volume_params"):
    _cs_abs_pos, _cs_rebuild_cells = csfast.abs_pos, csfast.rebuild_cells
    _cs_drop_scan, _cs_release_scan = csfast.drop_scan, csfast.release_scan
    _cs_te_extract, _cs_volume_params = csfast.te_extract, csfast.volume_params
    csfast.configure_quanta(CUT_QUANTA, SCALE_QUANTA, SHEAR_QUANTA, TAPER_QUANTA, HOLLOW_QUANTA, REV_QUANTA)

_pack_transform_py = pack_transform
if csfast is not None:
    def pack_transform(obj, _fast=csfast.pack_transform, _slow=_pack_transform_py):
        r = _fast(obj)
        return _slow(obj) if r is NotImplemented else r


def unpack_transform(packed):
    """Inverse of pack_transform; accepts legacy dicts unchanged."""
    if isinstance(packed, dict):
        return packed
    if isinstance(packed, (list, tuple)) and len(packed) == 8:
        lid, x, y, z, qx, qy, qz, qw = packed
        return {"localId": int(lid), "pos": [x, y, z], "rot": [qx, qy, qz, qw]}
    return None


def parse_viewer_time(data, pos):
    """Parse SimulatorViewerTimeMessage's TimeInfo block (wire order per
    scripts/messages/message_template.msg): UsecSinceStart(U64),
    SecPerDay(U32), SecPerYear(U32), SunDirection(3xF32), SunPhase(F32),
    SunAngVelocity(3xF32, unused here so left unparsed).
    """
    pos += 8    # UsecSinceStart
    sec_per_day = struct.unpack_from("<I", data, pos)[0]; pos += 4
    pos += 4    # SecPerYear
    sun_dir = struct.unpack_from("<fff", data, pos); pos += 12
    sun_phase = struct.unpack_from("<f", data, pos)[0]; pos += 4
    return {"direction": list(sun_dir), "phase": sun_phase, "secPerDay": sec_per_day}


def parse_region_handshake_terrain(data, pos):
    """Parse the ground-texture tail of RegionHandshake's RegionInfo block.

    Picks up exactly where _handle_region_handshake's own parsing (RegionFlags
    through WaterHeight) leaves off. Field order follows LLViewerRegion::
    unpackRegionHandshake() (indra/newview/llviewerregion.cpp): BillableFactor,
    CacheID, TerrainBase0-3 (UUID x4, unused), TerrainDetail0-3 (UUID x4), TerrainStartHeight00/01/10/11
    (F32 x4), TerrainHeightRange00/01/10/11 (F32 x4). LLVLComposition's corner
    enum maps SOUTHWEST=0 (wire "00"), SOUTHEAST=1 ("01"), NORTHWEST=2 ("10"),
    NORTHEAST=3 ("11"), so the returned start/range arrays are [SW, SE, NW, NE].
    A zero/unset slot is substituted with the matching DEFAULT_TERRAIN_TEXTURE_IDS
    entry, same as the real viewer's own per-slot fallback -- a region that
    only configures slot 0 is a common, valid case, not "no terrain data".
    This holds for all four slots at once too: the defaults resolve to the
    bridge's bundled local PNGs (see TERRAIN_DETAIL_LOCAL_FILES, served by
    serve_texture without ever touching the grid), never to LL's proprietary
    library assets, so unlike those they cannot 404 -- every region whose
    packet is intact gets a real elevation-blended ground instead of the
    client's flat procedural placeholder.

    Returns (terrain_dict_or_None, error_or_None). None only for a packet too
    short for this tail (or an old/nonstandard sim that never included it) --
    reported as an error string for the caller to log, with no exception
    raised, so the region message still goes out with just water height and
    the client keeps its placeholder ground.
    """
    try:
        pos += 4    # BillableFactor
        pos += 16   # CacheID
        pos += 64   # TerrainBase0-3 (obsolete, sent as zeros)
        detail_ids = []
        for _ in range(4):
            detail_ids.append(bytes_to_uuid(data[pos:pos + 16])); pos += 16
        start_height = list(struct.unpack_from("<ffff", data, pos)); pos += 16
        height_range = list(struct.unpack_from("<ffff", data, pos)); pos += 16
    except (struct.error, IndexError, ValueError) as e:
        # ValueError: bytes_to_uuid on a short slice past a truncated buffer
        # (Python slicing itself never raises -- a too-short packet just
        # yields a too-short bytes object, caught here instead of at the
        # slice). Whatever the cause, this must never escape: the caller
        # still has to send the region message (sim name, water height) it
        # already parsed before calling this.
        return None, str(e)
    detail_ids = [d if d != ZERO_UUID_STR else DEFAULT_TERRAIN_TEXTURE_IDS[i]
                  for i, d in enumerate(detail_ids)]
    return {
        "textureIds": detail_ids,
        "startHeight": start_height,   # [SW, SE, NW, NE]
        "heightRange": height_range,   # [SW, SE, NW, NE]
    }, None


class AssetHTTPError(Exception):
    """Carries the HTTP status an asset route should answer with."""
    def __init__(self, status):
        super().__init__(status)
        self.status = status


_ASSET_ERROR_LINES = {
    503: b"HTTP/1.1 503 Service Unavailable\r\nCache-Control: no-store, no-cache\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
    504: b"HTTP/1.1 504 Gateway Timeout\r\nCache-Control: no-store, no-cache\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
    404: b"HTTP/1.1 404 Not Found\r\nCache-Control: no-store, no-cache\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
}

# Assets are addressed by UUID, so their bytes never change under one URL; a
# shared cache (the cluster front, nginx, a CDN) may keep them for the same
# week the on-disk cache does. The edge/format variants are part of the URL.
ASSET_CACHE_CONTROL = "public, max-age=604800, immutable"


async def _asset_error(writer, err):
    writer.write(_ASSET_ERROR_LINES.get(err.status, _ASSET_ERROR_LINES[404]))
    await writer.drain()


async def _get_texture(texture_id, edge=MAX_TEXTURE_EDGE, format="auto", agent_id=None, session=None):
    """Encoded bytes for one texture variant: memory -> disk -> grid (decode in
    the pool). Raises AssetHTTPError. Shared by the HTTP route and the prefetcher."""
    # Snap up to a power of two so the memory and disk caches hold a handful
    # of sizes per texture, not one per distinct ?edge= a client might send.
    edge = max(128, min(MAX_TEXTURE_EDGE, 1 << (max(edge, 1) - 1).bit_length()))
    if format not in ("webp", "sculpt", "data"):
        format = "auto"
    cache_key = (texture_id, edge, format)
    png = _mem_cache_get(TEXTURE_PNG_CACHE, cache_key, TEXTURE_CACHE_MAX_ENTRIES)
    if png is None:
        # Bundled terrain defaults resolve locally and never touch the grid
        # (see TERRAIN_DETAIL_LOCAL_FILES): most OpenSim installs don't carry
        # LL's library assets, so these UUIDs 404 over GetTexture every time.
        png = local_terrain_detail_bytes(texture_id)
        if png is not None:
            _mem_cache_put(TEXTURE_PNG_CACHE, cache_key, png, TEXTURE_CACHE_MAX_ENTRIES)
            _log(f"texture local default {texture_id[:8]} {len(png)} bytes")
    if png is None:
        # Disk before network: this survives a bridge restart and skips the
        # JPEG2000 decode, which is the expensive half. Lower-res and
        # webp/sculpt variants are on disk too (see _texture_variant); edge is
        # snapped to powers of two above, so that matrix stays small.
        png = await asyncio.get_event_loop().run_in_executor(
            TEXTURE_EXECUTOR, _texture_cache_load, texture_id, _texture_variant(edge, format))
        if png:
            _mem_cache_put(TEXTURE_PNG_CACHE, cache_key, png, TEXTURE_CACHE_MAX_ENTRIES)
            _log(f"texture disk hit {texture_id[:8]} {len(png)} bytes")
    if png is None:
        session = session or _active_session(agent_id)
        if not session or not session.get_texture_url:
            _log(f"texture miss {texture_id[:8]} no CAPS yet -> 503")
            raise AssetHTTPError(503)

        loop = asyncio.get_event_loop()
        future = IN_FLIGHT_TEXTURES.get(cache_key)
        if future is None:
            future = loop.create_future()
            IN_FLIGHT_TEXTURES[cache_key] = future
            async def _do_tex_fetch():
                try:
                    _log(f"texture fetch {texture_id[:8]}...")
                    async def _fetch_decode():
                        # Full-size entries are shared with other shards through the
                        # disk cache: whoever holds the lock fetches, the rest wait
                        # and then find the file.
                        variant = _texture_variant(edge, format)
                        async with _FetchLock(f"tex:{cache_key}"):
                            hit = await loop.run_in_executor(TEXTURE_EXECUTOR, _texture_cache_load, texture_id, variant)
                            if hit:
                                return hit
                            raw = await loop.run_in_executor(
                                TEXTURE_EXECUTOR, _fetch_texture_raw, session.get_texture_url, texture_id,
                                getattr(session, "viewer_asset_url", None))
                            out = await _run_decode(_decode_texture_raw, raw, texture_id, edge, format)
                            await loop.run_in_executor(TEXTURE_EXECUTOR, _texture_cache_store, texture_id, out, variant)
                            return out
                    data = await asyncio.wait_for(_fetch_decode(), TEXTURE_FETCH_TIMEOUT)
                    _mem_cache_put(TEXTURE_PNG_CACHE, cache_key, data, TEXTURE_CACHE_MAX_ENTRIES)
                    _log(f"texture ok {texture_id[:8]} {len(data)} bytes")
                    if not future.done():
                        future.set_result(data)
                except Exception as ex:
                    if not future.done():
                        future.set_exception(ex)
                finally:
                    IN_FLIGHT_TEXTURES.pop(cache_key, None)
            asyncio.create_task(_do_tex_fetch())

        try:
            png = await future
        except asyncio.TimeoutError:
            _log(f"texture fetch timed out for {texture_id} (leaked worker thread, not retried)")
            raise AssetHTTPError(504)
        except Exception as e:
            _log(f"texture fetch failed for {texture_id}: {e}")
            raise AssetHTTPError(404)
    else:
        _log(f"texture cache hit {texture_id[:8]}")
    return png


async def serve_texture(texture_id, writer, edge=MAX_TEXTURE_EDGE, format="auto", agent_id=None):
    try:
        png = await _get_texture(texture_id, edge, format, agent_id)
    except AssetHTTPError as err:
        if err.status == 404:
            # Missing textures are routine in-world (stale ids on old builds), and a
            # 404 prints a red line with a stack trace in every visitor's console.
            # 204 says the same thing quietly; the client treats it as "gone for good".
            writer.write(b"HTTP/1.1 204 No Content\r\nCache-Control: no-store, no-cache\r\nConnection: close\r\n\r\n")
            await writer.drain()
            return
        await _asset_error(writer, err)
        return
    ctype = _texture_content_type(png)
    header = (
        f"HTTP/1.1 200 OK\r\nContent-Type: {ctype}\r\n"
        f"Cache-Control: {ASSET_CACHE_CONTROL}\r\nContent-Length: {len(png)}\r\nConnection: close\r\n\r\n"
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
        # Record the peer's WebSocket close details.  This makes it possible to
        # distinguish a normal browser close (1000) from a proxy/network close
        # while investigating an avatar logout; previously every case looked
        # identical in the bridge log.
        if len(payload) >= 2:
            code = struct.unpack(">H", payload[:2])[0]
            reason = payload[2:].decode("utf-8", "replace")
            _log(f"browser ws close frame code={code} reason={reason!r}")
        else:
            _log("browser ws close frame without status")
        return None
    if opcode == 0x1:  # text
        return payload.decode("utf-8", "replace")
    return ""


def ws_frame(text) -> bytes:
    payload = text if isinstance(text, (bytes, bytearray)) else text.encode("utf-8")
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
        self._send_lock = asyncio.Lock()

    async def send(self, text):
        # Concurrent voice replies and scene updates share one socket;
        # without a lock their frames can interleave mid-write.
        async with self._send_lock:
            self.writer.write(ws_frame(text))
            await self.writer.drain()


def _resolve_prop_waiters(session, full_id, props):
    """Deliver a parsed properties reply to wait_object_properties callers.

    Duck-typed on purpose (only touches session._prop_waiters) so it stays
    unit-testable without a live UDP circuit. Never raises: a broken waiter
    must not break the packet handler or the browser forward.
    """
    try:
        waiters = getattr(session, "_prop_waiters", None)
        if not waiters:
            return
        pending = waiters.pop(str(full_id).lower(), [])
        for fut in pending:
            if not fut.done():
                fut.set_result(props)
    except Exception:
        pass


def _mcp_snapshot():
    """Summarise the bridge's most recent live session, or None when logged out."""
    s = _active_session()
    if s is None or not s.alive or not s.agent_id:
        return None
    me = s.objects.get(s.self_local_id) if s.self_local_id else None
    return {
        "logged_in": True,
        "first_name": s.first_name,
        "last_name": s.last_name,
        "display_name": s.display_name,
        "agent_id": s.agent_id,
        "region_key": s.region_key,
        "object_count": len(s.objects),
        "self_pos": list(me["pos"]) if me and me.get("pos") else None,
        "is_admin": s.is_estate_manager,
    }


def _mcp_is_spinning(obj):
    """True when a cached object carries a nonzero TargetOmega vector."""
    try:
        return any(abs(float(v)) > 1e-9 for v in (obj.get("omega") or []))
    except (TypeError, ValueError):
        return False


def _mcp_is_tex_animated(obj):
    """True when a cached object carries an enabled texture animation."""
    try:
        ta = obj.get("textureAnim") or {}
        return bool(int(ta.get("mode", 0)) & 1) and float(ta.get("rate", 0)) != 0
    except (TypeError, ValueError):
        return False


def _mcp_tool_defs():
    return [
        {
            "name": "clear_cache",
            "description": "Wipe all downloaded geometry, textures, animations, and mesh caches on the bridge and instruct the browser to clear its cache and reload.",
            "inputSchema": {"type": "object", "properties": {}},
        },
        {
            "name": "bridge_status",
            "description": "Bridge process health: uptime, listener port, cache sizes and the live session summary (null when logged out).",
            "inputSchema": {"type": "object", "properties": {}},
        },
        {
            "name": "agent_info",
            "description": "Who this bridge is logged in as (names, agent id, region, position). Null session when logged out.",
            "inputSchema": {"type": "object", "properties": {}},
        },
        {
            "name": "scene_summary",
            "description": "What the bridge currently holds for the browser: region key, object/avatar counts and own position.",
            "inputSchema": {"type": "object", "properties": {}},
        },
        {
            "name": "list_objects",
            "description": "List objects the bridge has received from the sim (localId, fullId, name, shape, scale, pos, isMesh, sculptId, parentId).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "max": {"type": "integer", "description": "Max objects to return (default 50, cap 500)."},
                    "avatars_only": {"type": "boolean", "description": "Only return avatar objects."},
                    "name_filter": {"type": "string", "description": "Case-insensitive substring on the object name. Names are only known once something has been touched/selected in-world -- most objects have none, so this often matches nothing even for a real object; try max_scale instead."},
                    "max_scale": {"type": "number", "description": "Only objects whose largest scale axis (meters) is at most this. Good for finding small things (animesh critters, decorations) in a large scene by size instead of name."},
                },
            },
        },
        {
            "name": "send_chat",
            "description": "Say something in-world as the logged-in agent via ChatFromViewer. Fails when logged out.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "message": {"type": "string", "description": "Chat text."},
                    "channel": {"type": "integer", "description": "Chat channel (default 0 = public)."},
                },
                "required": ["message"],
            },
        },
        {
            "name": "send_im",
            "description": "Send a private instant message to one avatar by UUID via ImprovedInstantMessage. NPCs have no IM inbox and will not answer. Pass sessionId (+ dialog 17) to reply inside an established IM session instead of opening a session-less message.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "targetId": {"type": "string", "description": "Recipient avatar UUID."},
                    "message": {"type": "string", "description": "Message text."},
                    "sessionId": {"type": "string", "description": "Optional IM session UUID to reply inside."},
                    "dialog": {"type": "integer", "description": "Optional dialog byte (0 plain, 17 session send)."},
                },
                "required": ["targetId", "message"],
            },
        },
        {
            "name": "object_details",
            "description": "Full cached object entry by localId (pos, rot, scale, shape, textures, flags) as the bridge holds it. Read-only.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "localId": {"type": "integer", "description": "Object local ID."},
                },
                "required": ["localId"],
            },
        },
        {
            "name": "teleport_to",
            "description": "Same-region teleport to sim coordinates (clamped to region borders) via TeleportLocationRequest. Fails when logged out or before login completes.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "x": {"type": "number", "description": "Sim X (east)."},
                    "y": {"type": "number", "description": "Sim Y (north)."},
                    "z": {"type": "number", "description": "Sim Z (up)."},
                },
                "required": ["x", "y", "z"],
            },
        },
        {
            "name": "touch_object",
            "description": "Touch (grab + release) an object by localId, or by fullId which is resolved against the cached scene. Same packet pair as the browser touch button.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "localId": {"type": "integer", "description": "Object local ID."},
                    "fullId": {"type": "string", "description": "Object UUID (alternative to localId)."},
                },
            },
        },
        {
            "name": "sit_on",
            "description": "Sit on an object by fullId via AgentRequestSit + AgentSit. Same packets as the browser sit button.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "fullId": {"type": "string", "description": "Target object UUID."},
                },
                "required": ["fullId"],
            },
        },
        {
            "name": "stand_up",
            "description": "Stand up (CTRL_STAND_UP agent update). No arguments.",
            "inputSchema": {"type": "object", "properties": {}},
        },
        {
            "name": "object_properties",
            "description": "Ask the sim for an object's proper name/description by fullId and wait for its reply (RequestObjectPropertiesFamily). Times out when the sim stays silent.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "fullId": {"type": "string", "description": "Object UUID."},
                    "timeout": {"type": "number", "description": "Seconds to wait for the sim (default 10, clamped 1-30)."},
                },
                "required": ["fullId"],
            },
        },
        {
            "name": "list_animations",
            "description": "Who is playing what: per-avatar/per-object animation state as last reported by the sim (AvatarAnimation/ObjectAnimation), or one target by fullId. Answers whether an animal/avatar is actually animated sim-side.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "fullId": {"type": "string", "description": "Avatar or object UUID; omit for every target with state."},
                },
            },
        },
        {
            "name": "anim_clip_info",
            "description": "Metadata for a decoded animation clip by anim UUID (duration, loop, priority, joint names and key counts). Clips land in cache when the sim reports them playing.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "animId": {"type": "string", "description": "Animation asset UUID."},
                },
                "required": ["animId"],
            },
        },
        {
            "name": "console_command",
            "description": "Admin only (logged-in avatar must be estate manager). Run an OpenSim server console command via the sim's MCP.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "command": {"type": "string", "description": "Console command line, e.g. 'show region'."},
                },
                "required": ["command"],
            },
        },
        {
            "name": "console_ask",
            "description": "Admin only. Ask a cheap LLM to answer a question about the sim by driving the console tools. Single turn.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "question": {"type": "string"},
                },
                "required": ["question"],
            },
        },
    ]


async def _admin_console_tool(s, name, args):
    """console_command / console_ask: only for a logged-in estate manager."""
    if s is None or not s.alive or not s.agent_id or not s.is_estate_manager:
        return "admin only: log in as an estate manager first", True
    if not admin_console.configured():
        return "console not configured: set CRAFTSIM_MCP_URL (or CRAFTSIM_MCP_PORT) and CRAFTSIM_MCP_TOKEN or CRAFTSIM_MCP_KEY (env or ../.env)", True
    loop = asyncio.get_running_loop()
    if name == "console_command":
        return await loop.run_in_executor(None, admin_console.run_command, str(args.get("command", "")))
    reply, hist = await loop.run_in_executor(None, admin_console.ask, str(args.get("question", "")),
                                             getattr(s, "console_history", None))
    s.console_history = hist[-20:]
    return reply, False


async def _console_reply(session, name, args):
    """Run an admin console tool off the dispatch loop (the LLM can take seconds)."""
    try:
        text, is_err = await _admin_console_tool(session, name, args)
    except Exception as e:
        text, is_err = f"console failed: {e}", True
    await session.to_browser({"type": "console_reply", "text": text, "error": is_err})


async def _mcp_call_tool(name, args):
    """Run one bridge MCP tool. Returns (text, is_error)."""
    s = LAST_LOGGED_IN_SESSION
    if name in ("console_command", "console_ask"):
        return await _admin_console_tool(s, name, args)
    if name == "bridge_status":
        snap = _mcp_snapshot()
        return json.dumps({
            "server": MCP_SERVER_NAME,
            "version": MCP_SERVER_VERSION,
            "uptime_s": int(time.time() - MCP_START_TIME),
            "port": PORT,
            "texture_cache": len(TEXTURE_PNG_CACHE),
            "mesh_cache": len(MESH_JSON_CACHE),
            "anim_cache": len(ANIM_CLIP_CACHE),
            "session": snap,
        }), False
    if name == "agent_info":
        return json.dumps({"session": _mcp_snapshot()}), False
    if name == "scene_summary":
        if s is None or not s.alive or not s.agent_id:
            return json.dumps({"logged_in": False}), False
        avatars = sum(1 for o in s.objects.values() if o.get("isAvatar"))
        me = s.objects.get(s.self_local_id) if s.self_local_id else None
        return json.dumps({
            "logged_in": True,
            "region_key": s.region_key,
            "object_count": len(s.objects),
            "avatar_count": avatars,
            "self_pos": list(me["pos"]) if me and me.get("pos") else None,
        }), False
    if name == "list_objects":
        if s is None or not s.alive or not s.agent_id:
            return "not logged in: the bridge holds no scene right now", True
        try:
            max_n = max(1, min(500, int(args.get("max", 50))))
        except (TypeError, ValueError):
            max_n = 50
        avatars_only = bool(args.get("avatars_only", False))
        filt = (args.get("name_filter") or "").lower()
        # Object names come from ObjectProperties, which the sim only sends
        # once something is touched/selected -- on a scene nobody has poked
        # yet, every object's name is None, so name_filter alone cannot find
        # an unclicked object no matter what word is tried. max_scale exists
        # for exactly that gap: pick out small objects (an animesh bird, a
        # decoration) by size instead, since scale always arrives with the
        # object itself.
        max_scale = args.get("max_scale")
        try:
            max_scale = float(max_scale) if max_scale is not None else None
        except (TypeError, ValueError):
            max_scale = None
        avatar_anims = getattr(s, "avatar_anims", None) or {}
        object_anims = getattr(s, "object_anims", None) or {}
        out = []
        for o in s.objects.values():
            if avatars_only and not o.get("isAvatar"):
                continue
            if filt and filt not in str(o.get("name", "")).lower():
                continue
            scale = o.get("scale")
            if max_scale is not None and (not scale or max(scale) > max_scale):
                continue
            fid = o.get("fullId")
            playing = (avatar_anims.get(fid) or object_anims.get(fid)) if fid else None
            out.append({
                "localId": o.get("localId"),
                "fullId": o.get("fullId"),
                "name": o.get("name"),
                "shape": o.get("shape"),
                "scale": list(scale) if scale else None,
                "pos": list(o["pos"]) if o.get("pos") else None,
                "isAvatar": bool(o.get("isAvatar")),
                "isSelf": bool(o.get("isSelf")),
                "isMesh": bool(o.get("isMesh")),
                "sculptId": o.get("sculptId"),
                "parentId": o.get("parentId") or None,
                "spinning": _mcp_is_spinning(o),
                "texAnim": _mcp_is_tex_animated(o),
                "playingAnims": len(playing or []),
            })
            if len(out) >= max_n:
                break
        return json.dumps({"count": len(out), "objects": out}), False
    if name == "clear_cache":
        try:
            import shutil
            import os
            for root in (TEXTURE_CACHE_DIR, MESH_CACHE_DIR, OBJECT_CACHE_DIR, ANIM_CACHE_DIR, MATERIAL_CACHE_DIR, MEDIA_SNAPSHOT_DIR):
                if os.path.exists(root):
                    shutil.rmtree(root)
            TEXTURE_PNG_CACHE.clear()
            MESH_JSON_CACHE.clear()
            MESH_GZ_CACHE.clear()
            ANIM_CLIP_CACHE.clear()
        except Exception as e:
            return f"error clearing bridge cache: {e}", True
        if s is not None and s.alive:
            await s.to_browser({"type": "clear_cache"})
        return json.dumps({"cleared": True}), False
    if name == "send_chat":
        if s is None or not s.alive or not s.agent_id:
            return "not logged in: cannot send chat", True
        message = str(args.get("message", ""))
        if not message.strip():
            return "message must not be empty", True
        try:
            channel = int(args.get("channel", 0))
        except (TypeError, ValueError):
            channel = 0
        await s.send_chat(message, channel)
        return json.dumps({"sent": True, "channel": channel}), False
    if name == "send_im":
        if s is None or not s.alive or not s.agent_id:
            return "not logged in: cannot send IM", True
        try:
            await s.send_im(args.get("targetId", ""), args.get("message", ""),
                            dialog=args.get("dialog", 0), session_id=args.get("sessionId"))
        except (ValueError, RuntimeError) as e:
            return str(e), True
        return json.dumps({"sent": True, "targetId": args.get("targetId", "")}), False
    if name == "object_details":
        if s is None or not s.alive or not s.agent_id:
            return "not logged in: the bridge holds no scene right now", True
        try:
            local_id = int(args.get("localId"))
        except (TypeError, ValueError):
            return "localId must be an integer", True
        obj = s.objects.get(local_id)
        if obj is None:
            return f"unknown localId: {local_id}", True
        out = {"localId": local_id, "object": obj}
        anims = (getattr(s, "avatar_anims", None) or {}).get(obj.get("fullId")) or \
            (getattr(s, "object_anims", None) or {}).get(obj.get("fullId"))
        if anims:
            out["anims"] = [{"id": aid, "seq": seq} for aid, seq in anims]
        return json.dumps(out, default=str), False
    if name == "teleport_to":
        if s is None or not s.alive or not s.agent_id:
            return "not logged in: cannot teleport", True
        try:
            x, y, z = float(args["x"]), float(args["y"]), float(args["z"])
        except (TypeError, ValueError, KeyError):
            return "x, y and z must be numbers", True
        if not s.region_handle:
            return "no region handle yet: wait for login to complete", True
        try:
            size_x, size_y = float(s.region_size[0]), float(s.region_size[1])
        except (TypeError, ValueError, IndexError):
            size_x, size_y = 256.0, 256.0
        # Same border clamp as the browser's /tp path: the sim enforces these
        # walls and would clamp behind our back otherwise.
        x = min(size_x - 0.5, max(0.5, x))
        y = min(size_y - 0.5, max(0.5, y))
        await s.send_teleport_local(x, y, z)
        return json.dumps({"teleported": True, "pos": [x, y, z]}), False
    if name == "touch_object":
        if s is None or not s.alive or not s.agent_id:
            return "not logged in: cannot touch", True
        local_id = args.get("localId")
        if local_id is None and args.get("fullId"):
            want = str(args.get("fullId")).lower()
            for o in s.objects.values():
                if str(o.get("fullId", "")).lower() == want:
                    local_id = o.get("localId")
                    break
            if local_id is None:
                return f"unknown fullId: {args.get('fullId')}", True
        try:
            local_id = int(local_id)
        except (TypeError, ValueError):
            return "localId must be an integer (or pass fullId)", True
        if local_id not in s.objects:
            return f"unknown localId: {local_id}", True
        await s.send_touch(local_id)
        return json.dumps({"touched": True, "localId": local_id}), False
    if name == "sit_on":
        if s is None or not s.alive or not s.agent_id:
            return "not logged in: cannot sit", True
        try:
            target = str(uuidlib.UUID(str(args.get("fullId", ""))))
        except (ValueError, TypeError, AttributeError):
            return "fullId must be a valid UUID", True
        await s.send_sit(target)
        return json.dumps({"sat": True, "fullId": target}), False
    if name == "stand_up":
        if s is None or not s.alive or not s.agent_id:
            return "not logged in: cannot stand", True
        await s.send_stand()
        return json.dumps({"standing": True}), False
    if name == "object_properties":
        if s is None or not s.alive or not s.agent_id:
            return "not logged in: cannot query properties", True
        try:
            full_id = str(uuidlib.UUID(str(args.get("fullId", ""))))
        except (ValueError, TypeError, AttributeError):
            return "fullId must be a valid UUID", True
        try:
            timeout = float(args.get("timeout", 10.0))
        except (TypeError, ValueError):
            timeout = 10.0
        timeout = min(30.0, max(1.0, timeout))
        try:
            props = await s.wait_object_properties(full_id, timeout)
        except asyncio.TimeoutError:
            return f"timed out waiting for the sim after {timeout:g}s", True
        return json.dumps(props), False
    if name == "list_animations":
        if s is None or not s.alive or not s.agent_id:
            return "not logged in: no animation state right now", True

        def _entry(full_id, anims, is_avatar):
            local_id = None
            for lid, o in s.objects.items():
                if o.get("fullId") == full_id:
                    local_id = lid
                    is_avatar = bool(o.get("isAvatar"))
                    break
            return {"fullId": full_id, "localId": local_id, "isAvatar": is_avatar,
                    "anims": [{"id": aid, "seq": seq} for aid, seq in anims]}

        if args.get("fullId"):
            full_id = str(args.get("fullId"))
            anims = s.avatar_anims.get(full_id)
            is_avatar = True
            if anims is None:
                anims = s.object_anims.get(full_id)
                is_avatar = False
            if anims is None:
                known = any(o.get("fullId") == full_id for o in s.objects.values())
                if not known:
                    return f"unknown fullId: {full_id}", True
                anims = []
            return json.dumps(_entry(full_id, anims, is_avatar)), False
        out = []
        for full_id, anims in s.avatar_anims.items():
            out.append(_entry(full_id, anims, True))
        for full_id, anims in s.object_anims.items():
            out.append(_entry(full_id, anims, False))
        return json.dumps({"count": len(out), "targets": out}), False
    if name == "anim_clip_info":
        try:
            anim_id = str(uuidlib.UUID(str(args.get("animId", ""))))
        except (ValueError, TypeError, AttributeError):
            return "animId must be a valid UUID", True
        clip = ANIM_CLIP_CACHE.get(anim_id)
        if clip is None:
            return ("clip not cached yet; clips are fetched when the sim "
                    "reports them playing (see list_animations)"), True
        joints = clip.get("joints") or {}
        rot_keys = sum(len(j.get("r") or []) for j in joints.values())
        pos_keys = sum(len(j.get("p") or []) for j in joints.values())
        return json.dumps({
            "id": anim_id, "cached": True,
            "duration": clip.get("duration"), "loop": bool(clip.get("loop")),
            "loopIn": clip.get("loopIn"), "loopOut": clip.get("loopOut"),
            "priority": clip.get("priority"),
            "jointCount": len(joints), "joints": sorted(joints),
            "rotKeys": rot_keys, "posKeys": pos_keys,
        }), False
    return f"unknown tool: {name}", True


async def serve_mcp(reader, headers, writer):
    async def _send(status, obj):
        body = b"" if obj is None else json.dumps(obj).encode()
        writer.write(
            f"HTTP/1.1 {status}\r\nContent-Type: application/json\r\n"
            f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n".encode() + body
        )
        await writer.drain()

    if not MCP_AUTH_TOKEN:
        await _send("404 Not Found", None)
        return
    supplied = headers.get("authorization", "")
    expected = f"Bearer {MCP_AUTH_TOKEN}"
    if not hmac.compare_digest(supplied, expected):
        await _send("403 Forbidden", None)
        return
    try:
        length = int(headers.get("content-length", "0"))
    except ValueError:
        length = 0
    if length <= 0 or length > MCP_MAX_BODY:
        await _send("400 Bad Request", None)
        return
    try:
        raw = await reader.readexactly(length)
    except (asyncio.IncompleteReadError, ConnectionResetError):
        return
    try:
        msg = json.loads(raw.decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        await _send("400 Bad Request", {"jsonrpc": "2.0", "id": None,
                                        "error": {"code": -32700, "message": "Parse error"}})
        return
    if isinstance(msg, list):
        await _send("400 Bad Request", {"jsonrpc": "2.0", "id": None,
                                        "error": {"code": -32600, "message": "Batches not supported"}})
        return
    method = msg.get("method")
    msg_id = msg.get("id")
    params = msg.get("params") or {}
    if method == "initialize":
        await _send("200 OK", {"jsonrpc": "2.0", "id": msg_id, "result": {
            "protocolVersion": MCP_PROTOCOL_VERSION,
            "capabilities": {"tools": {"listChanged": False}},
            "serverInfo": {"name": MCP_SERVER_NAME, "version": MCP_SERVER_VERSION},
        }})
    elif method == "notifications/initialized":
        await _send("202 Accepted", None)
    elif method == "tools/list":
        await _send("200 OK", {"jsonrpc": "2.0", "id": msg_id,
                               "result": {"tools": _mcp_tool_defs()}})
    elif method == "tools/call":
        args = params.get("arguments") or {}
        if not isinstance(args, dict):
            args = {}
        try:
            text, is_error = await _mcp_call_tool(params.get("name", ""), args)
        except Exception as e:
            text, is_error = f"tool failed: {e}", True
        result = {"content": [{"type": "text", "text": text}]}
        if is_error:
            result["isError"] = True
        await _send("200 OK", {"jsonrpc": "2.0", "id": msg_id, "result": result})
    elif method in ("ping", "resources/list", "prompts/list"):
        key = {"ping": {}, "resources/list": {"resources": []},
               "prompts/list": {"prompts": []}}[method]
        await _send("200 OK", {"jsonrpc": "2.0", "id": msg_id, "result": key})
    else:
        await _send("200 OK", {"jsonrpc": "2.0", "id": msg_id,
                               "error": {"code": -32601, "message": f"Method not found: {method}"}})


# ---------------- opening a document from inventory ----------------
# A document is a Notecard-typed asset holding the file's bytes. The grid's asset handler wraps any
# notecard that does not start with "Linden text version 2" in a notecard header, so what comes over the
# ViewerAsset capability is  header + file + "}"  and the header names the length in bytes. Strip it, find
# out what the file is, and hand the browser a short-lived link to it.
DOCUMENT_DOWNLOAD_TTL = 300.0
DOCUMENT_DOWNLOAD_MAX = 24            # files held at once across all sessions; the oldest go first
_DOWNLOADS = OrderedDict()            # token -> (session, name, mime, data, expires)

_OOXML_MIMES = {
    "word/document.xml": ("Word document", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
    "xl/workbook.xml": ("Excel workbook", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
    "ppt/presentation.xml": ("PowerPoint presentation", "application/vnd.openxmlformats-officedocument.presentationml.presentation"),
}
_ODF_MIMES = {
    "application/vnd.oasis.opendocument.text": "OpenDocument text",
    "application/vnd.oasis.opendocument.spreadsheet": "OpenDocument spreadsheet",
    "application/vnd.oasis.opendocument.presentation": "OpenDocument presentation",
}


def _unwrap_notecard(data):
    """The bytes inside the notecard header the grid adds. Data that is not wrapped is returned as it is."""
    if not data.startswith(b"Linden text version"):
        return data
    at = data.find(b"Text length ")
    if at < 0:
        return data
    p = at + len(b"Text length ")
    q = p
    while q < len(data) and 0x30 <= data[q] <= 0x39:
        q += 1
    try:
        length = int(data[p:q])
    except ValueError:
        return data
    start = data.find(b"\n", q)
    if start < 0:
        return data
    start += 1
    if length <= 0 or start + length > len(data):
        return data
    return data[start:start + length]


def _sniff_document(data):
    """(label, mime) of a PDF, Office, OpenDocument or text file, or None. Never text/html: a file served
    from the bridge's own origin must not be able to run script there."""
    if not data:
        return None
    if b"%PDF-" in data[:1024]:
        return "PDF", "application/pdf"
    if data[:4] == b"PK\x03\x04":
        try:
            with zipfile.ZipFile(io.BytesIO(data)) as z:
                names = set(z.namelist())
                if "[Content_Types].xml" in names:
                    for part, found in _OOXML_MIMES.items():
                        if part in names:
                            return found
                if "mimetype" in names:
                    mt = z.read("mimetype")[:128].decode("ascii", "replace").strip()
                    for prefix, label in _ODF_MIMES.items():
                        if mt.startswith(prefix):
                            return label, prefix
        except (zipfile.BadZipFile, OSError, KeyError, RuntimeError):
            pass
        return None
    if b"\x00" not in data[:8192] and not data.startswith(b"Linden text version"):
        return "Text file", "text/plain; charset=utf-8"
    return None


def _issue_download_token(session, name, mime, data):
    now = time.monotonic()
    for stale in [t for t, v in _DOWNLOADS.items() if v[4] < now]:
        del _DOWNLOADS[stale]
    while len(_DOWNLOADS) >= DOCUMENT_DOWNLOAD_MAX:
        _DOWNLOADS.popitem(last=False)
    token = os.urandom(16).hex()
    _DOWNLOADS[token] = (session, name, mime, data, now + DOCUMENT_DOWNLOAD_TTL)
    return token


def _content_disposition(name, inline):
    safe = "".join(c if c.isprintable() and c not in '"\\/\r\n' else "_" for c in name)[:150] or "document"
    quoted = urllib.parse.quote(safe, safe="")
    return f'{"inline" if inline else "attachment"}; filename="{safe.encode("ascii", "replace").decode()}"; filename*=UTF-8\'\'{quoted}'


async def serve_inv_document(writer, path):
    token = _query_param(path, "token") or ""
    entry = _DOWNLOADS.get(token)
    if entry is None or entry[4] < time.monotonic():
        body = b"This link has expired."
        writer.write((f"HTTP/1.1 404 Not Found\r\nContent-Type: text/plain\r\nCache-Control: no-store\r\n"
                      f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n").encode() + body)
        await writer.drain()
        return
    _session, name, mime, data, _expires = entry
    is_pdf = mime == "application/pdf"
    inline = is_pdf and _query_param(path, "download") != "1"
    # A PDF is drawn by the browser's own viewer, which is sandboxed already -- and Chrome refuses to start
    # it for a response that carries `Content-Security-Policy: sandbox`. Everything else is a download.
    sandbox = "" if is_pdf else "Content-Security-Policy: sandbox\r\n"
    writer.write((f"HTTP/1.1 200 OK\r\nContent-Type: {mime}\r\nContent-Length: {len(data)}\r\n"
                  f"Content-Disposition: {_content_disposition(name, inline)}\r\n"
                  f"Cache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\n"
                  f"{sandbox}Connection: close\r\n\r\n").encode() + data)
    await writer.drain()


# ---------------- document upload (inventory window: "Upload document") ----------------
# A document can be 10 MB: too big for the websocket (its frames are unmasked in pure Python and it
# has no size cap). So the browser asks over the websocket for a one-time token, then POSTs the file
# to /upload_document?token=... on the same origin (the cluster front keeps it on the same shard).
MAX_DOCUMENT_BYTES = 10 * 1024 * 1024
DOCUMENT_TOKEN_TTL = 120.0
_UPLOAD_TOKENS = {}   # token -> (session, name, folder_id, expires)


def _issue_upload_token(session, name, folder_id):
    now = time.monotonic()
    for stale in [t for t, v in _UPLOAD_TOKENS.items() if v[3] < now]:
        del _UPLOAD_TOKENS[stale]
    token = os.urandom(16).hex()
    _UPLOAD_TOKENS[token] = (session, name, folder_id, now + DOCUMENT_TOKEN_TTL)
    return token


def _take_upload_token(token):
    """One use only: the token is gone after the first look, valid or not."""
    entry = _UPLOAD_TOKENS.pop(token, None)
    if entry is None or entry[3] < time.monotonic():
        return None
    return entry


def _looks_like_document(data):
    """A first sanity check; the sim checks the content properly. A PDF header, a zip archive (Office,
    OpenDocument), UTF-16 text, or anything without NUL bytes (text files have none)."""
    if not data:
        return False
    if b"%PDF-" in data[:1024] or data[:4] == b"PK\x03\x04" or data[:2] in (b"\xff\xfe", b"\xfe\xff"):
        return True
    return b"\x00" not in data[:8192]


async def serve_upload_document(reader, headers, writer, path):
    async def _send(status, obj):
        body = json.dumps(obj).encode()
        writer.write((f"HTTP/1.1 {status}\r\nContent-Type: application/json\r\nCache-Control: no-store\r\n"
                      f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n").encode() + body)
        await writer.drain()

    entry = _take_upload_token(_query_param(path, "token") or "")
    if entry is None:
        await _send("403 Forbidden", {"ok": False, "message": "the upload link expired; try again"})
        return
    session, name, folder_id, _expires = entry
    try:
        length = int(headers.get("content-length", "0"))
    except ValueError:
        length = 0
    if length <= 0 or length > MAX_DOCUMENT_BYTES:
        await _send("400 Bad Request", {"ok": False, "message": "the file must be between 1 byte and 10 MB"})
        return
    try:
        data = await reader.readexactly(length)
    except (asyncio.IncompleteReadError, ConnectionResetError):
        return
    if not _looks_like_document(data):
        await _send("400 Bad Request", {"ok": False,
                    "message": "not a PDF, Word, Excel, PowerPoint, OpenDocument or text file"})
        return
    try:
        result = await session.upload_document(name, data, folder_id)
    except Exception as e:
        _log(f"document upload {name[:40]!r} failed: {e}")
        await _send("502 Bad Gateway", {"ok": False, "message": str(e)})
        return
    await _send("200 OK", {"ok": True, "message": "Uploaded", **result})


# Grids someone has logged in to: the only hosts /maptile will fetch from.
_map_grids = set()
MAP_TILE_MAX_BYTES = 2 * 1024 * 1024

GRID_ALIASES = {
    "craft": "http://craft-world.org:8002/",
    "craft-world": "http://craft-world.org:8002/",
    "craft-world:8002": "http://craft-world.org:8002/",
    "http://craft-world:8002": "http://craft-world.org:8002/",
    "craftsim": "http://craft.edu3d.it:9203/",
    "edu3d": "http://craft.edu3d.it:9203/",
    "osgrid": "http://login.osgrid.org/",
    "kitely": "http://grid.kitely.com:8002/",
    "wolf": "http://grid.wolfterritories.org:8002/",
}

_known_regions_by_grid = {
    "craft.edu3d.it:9203": {"PKC", "pakkio2", "Nexus", "Sandbox"},
    "craft-world.org:8002": {"Medieval Castle", "Medieval Gdr", "Craft", "Welcome"},
}


def _resolve_grid_uri(uri):
    raw = (uri or "").strip()
    key = raw.rstrip("/").lower()
    if key in GRID_ALIASES:
        return GRID_ALIASES[key]
    if raw and "://" not in raw:
        return "http://" + raw
    return raw


def _remember_grid_region(grid_key, name):
    name = (name or "").strip()
    if not grid_key or not name:
        return
    bucket = _known_regions_by_grid.setdefault(grid_key, set())
    if len(bucket) < 500:
        bucket.add(name)


def _map_grid_key(uri):
    """'http://Host:9203/' and 'craftsim' -> 'craft.edu3d.it:9203'."""
    uri = _resolve_grid_uri(uri).lower()
    return urllib.parse.urlsplit(uri).netloc


async def serve_known_regions(writer, path):
    """GET /known_regions?grid=... -> sorted region names for autocomplete."""
    parsed = urllib.parse.urlsplit(path)
    qgrid = urllib.parse.parse_qs(parsed.query).get("grid", [""])[0]
    gkey = _map_grid_key(qgrid)
    names = sorted(_known_regions_by_grid.get(gkey, ()), key=str.lower)
    body = json.dumps({"grid": gkey, "regions": names}).encode("utf-8")
    writer.write(
        b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nCache-Control: no-store\r\n"
        + f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n".encode()
        + body
    )
    await writer.drain()


def _fetch_map_tile(grid, x, y):
    """The grid map service's top-down picture of one 256 m cell, or None."""
    try:
        with urllib.request.urlopen(f"http://{grid}/map-1-{x}-{y}-objects.jpg", timeout=8) as r:
            data = r.read(MAP_TILE_MAX_BYTES + 1)
    except Exception:
        return None
    if len(data) > MAP_TILE_MAX_BYTES or not data.startswith(b"\xff\xd8\xff"):
        return None
    return data


async def serve_map_tile(writer, path):
    """GET /maptile/<x>/<y>?grid=host:port. Proxied because the page is https
    and the grid's map service usually is not."""
    parsed = urllib.parse.urlsplit(path)
    grid = _map_grid_key(urllib.parse.parse_qs(parsed.query).get("grid", [""])[0])
    m = re.fullmatch(r"/maptile/(\d{1,5})/(\d{1,5})", parsed.path)
    data = None
    if m and grid in _map_grids:
        data = await asyncio.get_event_loop().run_in_executor(
            None, _fetch_map_tile, grid, int(m.group(1)), int(m.group(2)))
    if data is None:
        writer.write(b"HTTP/1.1 404 Not Found\r\nCache-Control: no-store\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
    else:
        writer.write(b"HTTP/1.1 200 OK\r\nContent-Type: image/jpeg\r\nCache-Control: max-age=300\r\n"
                     + f"Content-Length: {len(data)}\r\nConnection: close\r\n\r\n".encode() + data)
    await writer.drain()


# How long an idle keep-alive connection waits for the next request.
KEEPALIVE_IDLE_SECONDS = 15


class _KeepAliveWriter:
    """Turns a route's "Connection: close" into keep-alive when the response
    says where it ends (Content-Length, or a 204). Without it every texture and
    mesh paid a new TCP + TLS handshake."""

    def __init__(self, writer):
        self._writer = writer
        self._head_sent = False
        self.reusable = False

    def write(self, data):
        if not self._head_sent:
            self._head_sent = True
            head, sep, body = data.partition(b"\r\n\r\n")
            delimited = b"\r\nContent-Length: " in head or head.startswith(b"HTTP/1.1 204 ")
            if sep and delimited and b"\r\nConnection: close" in head:
                head = head.replace(b"\r\nConnection: close", b"\r\nConnection: keep-alive")
                data = head + sep + body
                self.reusable = True
        self._writer.write(data)

    def __getattr__(self, name):
        return getattr(self._writer, name)


async def _serve_http(method, path, headers, reader, writer):
    clean_path = path.split("?", 1)[0]
    if method == "POST" and clean_path.rstrip("/") == "/mcp":
        await serve_mcp(reader, headers, writer)
    elif method == "POST" and clean_path.rstrip("/") == "/upload_document":
        await serve_upload_document(reader, headers, writer, path)
    elif method == "GET" and clean_path.rstrip("/") == "/inv_document":
        await serve_inv_document(writer, path)
    elif method == "GET" and clean_path.startswith("/maptile/"):
        await serve_map_tile(writer, path)
    elif method == "GET" and clean_path.rstrip("/") == "/known_regions":
        await serve_known_regions(writer, path)
    elif clean_path.startswith("/texture/"):
        texture_id = clean_path[len("/texture/"):]
        try:
            texture_id = str(uuidlib.UUID(texture_id))
        except ValueError:
            writer.write(b"HTTP/1.1 400 Bad Request\r\nCache-Control: no-store, no-cache\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            await writer.drain()
        else:
            # Distance-graded textures (?edge=) + format negotiation
            # (?format=webp). Missing/invalid params mean full auto.
            # ?agent_id= routes multi-user bridges to the right caps.
            edge, fmt = parse_texture_params(path)
            await serve_texture(texture_id, writer, edge, fmt, _query_param(path, "agent_id"))
    elif clean_path.startswith("/anim/"):
        anim_id = clean_path[len("/anim/"):]
        try:
            anim_id = str(uuidlib.UUID(anim_id))
        except ValueError:
            writer.write(b"HTTP/1.1 400 Bad Request\r\nCache-Control: no-store, no-cache\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            await writer.drain()
        else:
            await serve_anim(anim_id, writer, _query_param(path, "agent_id"))
    elif clean_path.startswith("/media-snapshot/"):
        await serve_media_snapshot(clean_path[len("/media-snapshot/"):], writer)
    elif clean_path == "/music":
        await serve_music(_query_param(path, "url") or "", writer, _query_param(path, "agent_id"))
    elif clean_path.startswith("/material/"):
        try:
            material_id = str(uuidlib.UUID(clean_path[len("/material/"):]))
        except ValueError:
            writer.write(b"HTTP/1.1 400 Bad Request\r\nCache-Control: no-store, no-cache\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            await writer.drain()
        else:
            await serve_material(material_id, writer, _query_param(path, "agent_id"))
    elif clean_path.startswith("/sound/"):
        sound_id = clean_path[len("/sound/"):]
        try:
            sound_id = str(uuidlib.UUID(sound_id))
        except ValueError:
            writer.write(b"HTTP/1.1 400 Bad Request\r\nCache-Control: no-store, no-cache\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            await writer.drain()
        else:
            await serve_sound(sound_id, writer, _query_param(path, "agent_id"))
    elif clean_path.startswith("/mesh/"):
        mesh_id = clean_path[len("/mesh/"):]
        try:
            mesh_id = str(uuidlib.UUID(mesh_id))
        except ValueError:
            writer.write(b"HTTP/1.1 400 Bad Request\r\nCache-Control: no-store, no-cache\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            await writer.drain()
        else:
            await serve_mesh(mesh_id, writer, _query_param(path, "agent_id"),
                             _query_param(path, "lod") or "high",
                             "gzip" in headers.get("accept-encoding", "").lower())
    else:
        await serve_static(path, writer)


async def handle_conn(reader, writer):
    try:
        req = await read_http_request(reader)
        while req is not None:
            method, path, headers = req
            if headers.get("upgrade", "").lower() == "websocket":
                break
            # Only a plain GET is safe to follow with another request: any other
            # may leave an unread body in the stream.
            plain_get = (method == "GET" and "content-length" not in headers
                         and "transfer-encoding" not in headers
                         and headers.get("connection", "").lower() != "close")
            out = _KeepAliveWriter(writer) if plain_get else writer
            await _serve_http(method, path, headers, reader, out)
            if not plain_get or not out.reusable:
                req = None
                break
            try:
                req = await asyncio.wait_for(read_http_request(reader), KEEPALIVE_IDLE_SECONDS)
            except asyncio.TimeoutError:
                req = None
        if req is not None and await ws_handshake(req[2], writer):
            await handle_ws_client(reader, writer)
            return
    except (ConnectionResetError, BrokenPipeError, asyncio.IncompleteReadError):
        pass
    except Exception as e:
        _log(f"handle_conn unhandled error: {e}")
    try:
        writer.close()
    except Exception:
        pass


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
            if cmd.get("type") not in ("move", "diag"):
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
        session.page_host = str(cmd.get("pageHost") or "")[:253]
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
    elif t == "console_ask":
        # Desktop admin panel: same gate and path as the MCP console_ask tool.
        asyncio.ensure_future(_console_reply(session, "console_ask", {"question": cmd.get("question", "")}))
    elif t == "console_cmd":
        asyncio.ensure_future(_console_reply(session, "console_command", {"command": cmd.get("command", "")}))
    elif t == "chat":
        _log(f"dispatch chat '{cmd.get('message','')[:40]}'")
        await session.send_chat(cmd.get("message", ""), cmd.get("channel", 0))
    elif t == "im":
        _log(f"dispatch im to={str(cmd.get('targetId',''))[:8]} '{str(cmd.get('message',''))[:40]}'")
        await session.send_im(cmd.get("targetId", ""), cmd.get("message", ""),
                              dialog=cmd.get("dialog", 0), session_id=cmd.get("sessionId"))
    elif t == "set_display_name":
        name = (cmd.get("name") or "").strip()
        if name:
            _log(f"dispatch set_display_name '{name}'")
            await session.set_display_name(name)
    elif t == "voice_cap":
        # WebRTC voice signaling proxy: {id, cap, body (LLSD-XML)}. Reply comes
        # back as voice_cap_response with the same id. Run in a session-owned
        # task: the HTTP POST can take up to 20s and must not head-of-line
        # block movement/control already buffered on the same socket.
        # State-changing ops (chat/touch/sit/move/...) keep awaiting inline
        # to preserve their ordering.
        async def _run_voice_cap():
            try:
                await session.voice_cap(cmd.get("id"), cmd.get("cap", ""), cmd.get("body", ""))
            except Exception as e:
                _log(f"voice_cap background error: {e}")
        task = asyncio.ensure_future(_run_voice_cap())
        session._background_tasks.add(task)
        task.add_done_callback(session._background_tasks.discard)
    elif t == "move":
        session.keys = int(cmd.get("keys", 0))
        session.yaw = float(cmd.get("yaw", 0.0))
        cp = cmd.get("cameraPos")
        if cp and len(cp) == 3:
            session.cam_pos = [float(cp[0]), float(cp[1]), float(cp[2])]
        await session.set_always_run(bool(cmd.get("run")))
    elif t == "set_draw_distance":
        try:
            meters = max(10.0, min(256.0, float(cmd.get("meters", 100))))
        except (TypeError, ValueError):
            return
        # Instance attributes shadow the class defaults, so this is per-session
        # and takes effect on the visibility loop's next tick: widening releases
        # more objects nearest-first, narrowing kills what fell out of range.
        session.DRAW_DISTANCE = meters
        session.DROP_DISTANCE = meters * 1.5
        _log(f"dispatch set_draw_distance {meters:.0f}m")
    elif t == "delete_object":
        await session.send_delete(int(cmd["localId"]))
    elif t == "touch":
        _log(f"dispatch touch {cmd.get('localId')}")
        await session.send_touch(int(cmd["localId"]))
    elif t == "script_dialog_reply":
        await session.send_script_dialog_reply(cmd["objectId"], cmd.get("channel", 0), cmd.get("index", 0), cmd.get("label", ""))
    elif t == "script_answer":
        await session.send_script_answer(cmd["taskId"], cmd["itemId"], cmd.get("questions", 0))
    elif t == "sit":
        _log(f"dispatch sit {cmd.get('fullId')}")
        await session.send_sit(cmd["fullId"])
    elif t == "stand":
        _log("dispatch stand")
        await session.send_stand()
    elif t == "physics_shape":
        task = asyncio.ensure_future(session.send_physics_shape(cmd.get("fullId", "")))
        session._background_tasks.add(task)
        task.add_done_callback(session._background_tasks.discard)
    elif t == "diag":
        # Client-side scene snapshot (see app.js sendSceneDiag). Rendering
        # faults are invisible from here -- this log only ever saw what was
        # *sent* -- so the browser reports what it actually built, and it
        # lands next to the object traffic that produced it.
        # The scene snapshot arrives every 3 s and is several KB: logged at
        # that rate it pushed every real error out of the scrollback. One full
        # snapshot per 30 s; event lines (snaps, walk-throughs) always.
        text = cmd.get('text', '')
        now = time.monotonic()
        if not text.startswith('{"build"') or now - getattr(session, "_last_diag_log", 0) >= 30:
            if text.startswith('{"build"'):
                session._last_diag_log = now
            _log(f"[client-diag] {text}")
    elif t == "map_browse":
        await session.send_map_browse_request()
    elif t == "map_search":
        await session.send_map_name_request(str(cmd.get("name", ""))[:63])
    elif t == "teleport":
        try:
            x, y, z = (float(cmd["x"]), float(cmd["y"]), float(cmd["z"]))
        except (TypeError, ValueError, KeyError):
            return
        _log(f"dispatch teleport ({x:.1f},{y:.1f},{z:.1f})")
        await session.send_teleport_local(x, y, z)
    elif t == "teleport_region":
        try:
            gx, gy = int(cmd["gx"]), int(cmd["gy"])
            x, y, z = (float(cmd.get("x", 128)), float(cmd.get("y", 128)), float(cmd.get("z", 30)))
        except (TypeError, ValueError, KeyError):
            return
        await session.send_teleport_region(gx, gy, x, y, z)
    elif t == "tp_offer":
        try:
            await session.send_start_lure(cmd.get("targetId", ""), cmd.get("message", ""))
        except Exception as e:
            await session.to_browser({"type": "error", "message": f"Teleport offer failed: {e}"})
    elif t == "tp_lure_accept":
        try:
            await session.send_teleport_lure_request(cmd.get("lureId", ""))
        except Exception as e:
            await session.to_browser({"type": "error", "message": f"Accept teleport failed: {e}"})
    elif t == "tp_request":
        try:
            await session.send_im(cmd.get("targetId", ""), cmd.get("message") or "Can I teleport to you?", dialog=26)
        except Exception as e:
            await session.to_browser({"type": "error", "message": f"Teleport request failed: {e}"})
    elif t in ("obj_select", "obj_deselect"):
        if cmd.get("localId") is not None:
            await session.obj_select(cmd["localId"], t == "obj_select")
    elif t == "obj_edit":
        if cmd.get("localId") is not None:
            await session.obj_edit(cmd["localId"], pos=cmd.get("pos"), rot=cmd.get("rot"),
                                   scale=cmd.get("scale"), linked=cmd.get("linked", True),
                                   name=cmd.get("name"), desc=cmd.get("desc"))
    elif t == "obj_contents":
        if cmd.get("localId") is not None:
            await session.obj_contents(cmd["localId"])
    elif t == "obj_item_text":
        if cmd.get("localId") is not None and cmd.get("itemId"):
            await session.obj_item_text(cmd["localId"], cmd["itemId"])
    elif t == "save_notecard":
        if cmd.get("itemId") and isinstance(cmd.get("text"), str):
            await session.save_notecard(cmd["itemId"], cmd["text"], cmd.get("localId"))
    elif t == "inv_document":
        if cmd.get("itemId"):
            await session.inv_document(cmd["itemId"])
    elif t == "upload_document_begin":
        name, size, folder = cmd.get("name"), cmd.get("size"), cmd.get("folderId")
        try:
            folder = str(uuidlib.UUID(folder)) if isinstance(folder, str) and folder else None
        except ValueError:
            folder = None
        if (isinstance(name, str) and name.strip() and isinstance(size, int)
                and not isinstance(size, bool) and 0 < size <= MAX_DOCUMENT_BYTES):
            token = _issue_upload_token(session, name.strip()[:200], folder)
            await session.to_browser({"type": "upload_document_ready", "ok": True, "token": token,
                                      "agentId": str(session.agent_id), "name": name.strip()[:200]})
        else:
            await session.to_browser({"type": "upload_document_ready", "ok": False,
                                      "message": "pick a file between 1 byte and 10 MB"})
    elif t == "obj_flags":
        if cmd.get("localId") is not None:
            await session.obj_flags(cmd["localId"], bool(cmd.get("physical")), bool(cmd.get("temporary")),
                                    bool(cmd.get("phantom")))
    elif t == "obj_extra":
        if cmd.get("localId") is not None:
            await session.obj_extra(cmd["localId"], flexible=cmd.get("flexible"), light=cmd.get("light"))
    elif t == "inv_fetch":
        await session.inv_fetch(cmd.get("folderId"))
    elif t == "inv_rez":
        if cmd.get("itemId") and isinstance(cmd.get("pos"), list) and len(cmd["pos"]) == 3:
            await session.inv_rez(cmd["itemId"], cmd["pos"])
    elif t == "inv_asset":
        if cmd.get("itemId"):
            await session.inv_asset(cmd["itemId"])
    elif t == "inv_wear":
        if cmd.get("itemId"):
            await session.inv_wear(cmd["itemId"])
    elif t == "request_object_properties":
        full_id = cmd.get("fullId")
        if full_id:
            await session.send_request_object_properties(full_id)


async def main():
    removed, freed = await asyncio.get_event_loop().run_in_executor(None, _cache_sweep)
    if removed:
        _log(f"cache sweep: evicted {removed} entries unused for "
             f"{CACHE_MAX_AGE_DAYS:g} days ({freed / 1048576:.1f} MB freed)")
    if MCP_AUTH_TOKEN:
        _log("MCP endpoint enabled at POST /mcp")
    else:
        _log("MCP endpoint disabled; set MCP_TOKEN to enable it")
    servers = []
    for p in (PORT,):
        try:
            s = await asyncio.start_server(handle_conn, BIND_HOST, p)
            servers.append(s)
            _log(f"serving page + websocket on http://{BIND_HOST}:{p}/")
        except Exception as e:
            _log(f"could not bind port {p}: {e}")
    tasks = []
    if TLS_PAIRS:
        try:
            ctxs = []          # [(ctx, cert, key, names)]
            for cert, key in TLS_PAIRS:
                c = ssl.create_default_context(ssl.Purpose.CLIENT_AUTH)
                c.load_cert_chain(cert, key)
                ctxs.append((c, cert, key, _cert_names(cert)))
            default_ctx = ctxs[0][0]
            if len(ctxs) > 1:
                def _pick(sock, server_name, _ctx):
                    name = (server_name or "").lower()
                    for c, _, _, names in ctxs:
                        if name in names:
                            sock.context = c
                            return None
                    return None
                default_ctx.sni_callback = _pick
            s = await asyncio.start_server(handle_conn, BIND_HOST, TLS_PORT, ssl=default_ctx)
            servers.append(s)
            tasks.append(_tls_reload_loop(ctxs))
            names = ", ".join(sorted({n for *_, ns in ctxs for n in ns}))
            _log(f"serving page + websocket on https://{BIND_HOST}:{TLS_PORT}/ ({names})")
        except Exception as e:
            _log(f"could not start HTTPS on port {TLS_PORT}: {e}")
    if not servers:
        _log("fatal: no ports could be bound")
        return
    await asyncio.gather(*(s.serve_forever() for s in servers), *tasks)


def _cert_names(cert_path):
    """DNS names (lower-case) a PEM certificate covers, for SNI matching."""
    try:
        info = ssl._ssl._test_decode_cert(cert_path)
        return {v.lower() for k, v in info.get("subjectAltName", ()) if k == "DNS"}
    except Exception:
        return set()


async def _tls_reload_loop(ctxs):
    """Pick up renewed certificates without a restart. Let's Encrypt
    renews in place; loading the new pair into the live context applies it
    to every handshake from then on (open connections keep the old one)."""
    def stamp(cert, key):
        try:
            return (os.path.getmtime(cert), os.path.getmtime(key))
        except OSError:
            return None
    last = [stamp(cert, key) for _, cert, key, _ in ctxs]
    while True:
        await asyncio.sleep(3600)
        for i, (c, cert, key, _) in enumerate(ctxs):
            now = stamp(cert, key)
            if now and now != last[i]:
                try:
                    c.load_cert_chain(cert, key)
                    last[i] = now
                    _log(f"TLS certificate reloaded: {cert}")
                except Exception as e:
                    _log(f"TLS certificate reload failed for {cert}: {e}")


if __name__ == "__main__":
    asyncio.run(main())
