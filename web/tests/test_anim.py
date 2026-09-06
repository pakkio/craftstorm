"""Unit tests for skeletal animation: .anim decode, animation messages,
clip serving and playing-state bookkeeping.

Run from web/ as:
    python3 -m unittest discover -s tests -p 'test_*.py' -v
"""
import asyncio
import json
import struct
import sys
import os
import unittest
import uuid
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import bridge


def cstr(s):
    return s.encode("utf-8") + b"\x00"


def q16(t, dur, x, y, z):
    f = lambda v, lo, hi: int(round((v - lo) / (hi - lo) * 65535))
    return struct.pack("<HHHH", f(t, 0, dur), f(x, -1, 1), f(y, -1, 1), f(z, -1, 1))


def p16(t, dur, x, y, z):
    f = lambda v: int(round((v + 5.0) / 10.0 * 65535))
    return struct.pack("<HHHH", int(round(t / dur * 65535)), f(x), f(y), f(z))


def anim_asset(*, joints, duration=2.0, loop=1, version=(1, 0), priority=3):
    b = struct.pack("<HH", *version) + struct.pack("<i", priority)
    b += struct.pack("<f", duration) + cstr("")
    b += struct.pack("<ff", 0.0, duration) + struct.pack("<i", loop)
    b += struct.pack("<ff", 0.0, 0.0) + struct.pack("<I", 0)
    b += struct.pack("<I", len(joints))
    for name, rots, poss in joints:
        b += cstr(name) + struct.pack("<i", 2) + struct.pack("<i", len(rots))
        for t, x, y, z in rots:
            b += q16(t, duration, x, y, z)
        b += struct.pack("<i", len(poss))
        for t, x, y, z in poss:
            b += p16(t, duration, x, y, z)
    return b


def anim_list_packet(sender_id, entries, *, trailing=True):
    """AvatarAnimation-style body: Sender + AnimationList [+ empty tails]."""
    b = uuid.UUID(sender_id).bytes + bytes([len(entries)])
    for aid, seq in entries:
        b += uuid.UUID(aid).bytes + struct.pack("<i", seq)
    if trailing:
        b += bytes([0, 0])  # no sources, no physical events
    return b


class DecodeTest(unittest.TestCase):
    def test_modern_particle_block_is_unwrapped_before_decode(self):
        """OpenSim's variable PSBlock has 68/18 size headers, not 86 flat bytes."""
        legacy = bytearray(86)
        struct.pack_into("<I", legacy, 0, 1234)       # CRC: enabled/nonzero
        legacy[8] = 2                                  # angle pattern
        struct.pack_into("<H", legacy, 15, 128)       # burst rate: 0.5
        legacy[23] = 3                                 # burst count
        legacy[36:52] = uuid.UUID("11111111-2222-3333-4444-555555555555").bytes
        modern = (struct.pack("<i", 68) + legacy[:68]
                  + struct.pack("<i", 18) + legacy[68:])
        parsed = bridge.Session._parse_legacy_ps_block(modern)
        self.assertIsNotNone(parsed)
        self.assertEqual(parsed["crc"], 1234)
        self.assertEqual(parsed["burstPartCount"], 3)
        self.assertEqual(parsed["textureId"], "11111111-2222-3333-4444-555555555555")

    def test_full_clip(self):
        raw = anim_asset(joints=[
            ("mHipLeft", [(0.0, 0, 0, 0), (1.0, 0.5, 0, 0)], []),
            ("mPelvis", [(0.0, 0, 0, 0)], [(0.0, 0, 0.9, 0), (2.0, 0, 0.95, 0)]),
        ])
        clip = bridge._decode_anim_asset(raw)
        self.assertEqual(clip["duration"], 2.0)
        self.assertTrue(clip["loop"])
        self.assertEqual(clip["priority"], 3)
        self.assertEqual([k[0] for k in clip["joints"]["mHipLeft"]["r"]], [0.0, 1.0])
        self.assertAlmostEqual(clip["joints"]["mHipLeft"]["r"][1][1], 0.5, places=2)
        self.assertEqual(clip["joints"]["mPelvis"]["p"][0][2], 0.9)

    def test_old_version_euler_keys(self):
        b = struct.pack("<HH", 0, 1) + struct.pack("<i", 3) + struct.pack("<f", 1.0) + cstr("")
        b += struct.pack("<ff", 0, 1) + struct.pack("<i", 1) + struct.pack("<ff", 0, 0)
        b += struct.pack("<I", 0) + struct.pack("<I", 1)
        b += cstr("mHead") + struct.pack("<i", 2) + struct.pack("<i", 1)
        b += struct.pack("<f", 0.0) + struct.pack("<fff", 0, 0, 90)
        b += struct.pack("<i", 0)
        clip = bridge._decode_anim_asset(b)
        self.assertIn("mHead", clip["joints"])
        self.assertAlmostEqual(clip["joints"]["mHead"]["r"][0][3], 0.7071, places=3)

    def test_rejects(self):
        self.assertIsNone(bridge._decode_anim_asset(b""))
        self.assertIsNone(bridge._decode_anim_asset(struct.pack("<HH", 9, 9) + b"x" * 40))
        self.assertIsNone(bridge._decode_anim_asset(
            struct.pack("<HH", 1, 0) + struct.pack("<i", 3) + struct.pack("<f", 999.0) + cstr("") + b"\x00" * 40))
        # mScreen/mRoot joints are skipped, not fatal; empty result rejects
        raw = anim_asset(joints=[("mRoot", [(0.0, 0, 0, 0)], [])])
        self.assertIsNone(bridge._decode_anim_asset(raw))

    def test_u16_snap_and_helpers(self):
        self.assertEqual(bridge._anim_u16(32767, -1.0, 1.0), 0.0)
        self.assertEqual(bridge._anim_u16(0, 0.0, 2.0), 0.0)
        self.assertAlmostEqual(bridge._anim_u16(65535, 0.0, 2.0), 2.0)
        x, y, z, w = bridge._anim_quat_from_vec(0, 0, 0)
        self.assertEqual((x, y, z, w), (0.0, 0.0, 0.0, 1.0))
        q = bridge._anim_maya_q(0, 0, 90)
        self.assertAlmostEqual(q[3], 0.7071, places=3)

    def test_missing_asset_does_not_disable_known_animation_cap(self):
        class Response:
            status = 404
            def read(self): return b""
        class Connection:
            def __init__(self, *args, **kwargs): pass
            def request(self, *args, **kwargs): pass
            def getresponse(self): return Response()
            def close(self): pass
        session = type("Session", (), {
            "_anim_cap": ("http://assets.example/cap", "asset_id")
        })()
        with patch.object(bridge.http.client, "HTTPConnection", Connection):
            with self.assertRaisesRegex(RuntimeError, "HTTP 404"):
                bridge._fetch_anim_asset(session, "missing-anim")
        self.assertEqual(session._anim_cap, ("http://assets.example/cap", "asset_id"))


class AnimMessageTest(unittest.IsolatedAsyncioTestCase):
    def make_session(self):
        s = bridge.Session(None, None)
        s.alive = True
        s.agent_id = "11111111-2222-3333-4444-555555555555"
        return s

    async def test_avatar_animation_state_and_forward(self):
        s = self.make_session()
        avatar_id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
        anim_id = "cccccccc-dddd-eeee-ffff-000000000001"
        s.objects[11] = {"localId": 11, "fullId": avatar_id, "isAvatar": True}
        sent = []
        # to_browser is async in real code; replace with a coroutine capturing output
        async def fake_to_browser(obj):
            sent.append(obj)
        s.to_browser = fake_to_browser
        s._handle_avatar_animation(anim_list_packet(avatar_id, [(anim_id, 4)]), 0)
        await asyncio.sleep(0.05)
        self.assertEqual(s.avatar_anims[avatar_id], [(anim_id, 4)])
        kinds = [m["type"] for m in sent]
        self.assertIn("avatar_anim", kinds)
        msg = next(m for m in sent if m["type"] == "avatar_anim")
        self.assertEqual(msg["localId"], 11)
        self.assertEqual(msg["anims"], [{"id": anim_id, "seq": 4}])
        # Zero-UUID stops are dropped from the playing set.
        s._handle_avatar_animation(
            anim_list_packet(avatar_id, [("00000000-0000-0000-0000-000000000000", 5)]), 0)
        await asyncio.sleep(0.05)
        self.assertEqual(s.avatar_anims[avatar_id], [])

    async def test_object_animation_resolves_non_avatar(self):
        s = self.make_session()
        obj_id = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff"
        anim_id = "cccccccc-dddd-eeee-ffff-000000000002"
        s.objects[12] = {"localId": 12, "fullId": obj_id, "isAvatar": False}
        sent = []
        async def fake_to_browser(obj):
            sent.append(obj)
        s.to_browser = fake_to_browser
        s._handle_object_animation(anim_list_packet(obj_id, [(anim_id, 1)]), 0)
        await asyncio.sleep(0.05)
        self.assertEqual(s.object_anims[obj_id], [(anim_id, 1)])
        msg = next(m for m in sent if m["type"] == "object_anim")
        self.assertEqual(msg["localId"], 12)

    async def test_kill_clears_anim_state(self):
        s = self.make_session()
        obj_id = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff"
        s.objects[12] = {"localId": 12, "fullId": obj_id, "isAvatar": False}
        s.object_anims[obj_id] = [("x", 1)]
        async def fake_to_browser(obj):
            pass
        s.to_browser = fake_to_browser
        s._handle_kill_object(bytes([1]) + struct.pack("<I", 12), 0)
        self.assertNotIn(obj_id, s.object_anims)
        self.assertNotIn(12, s.objects)

    async def test_agent_update_maps_three_forward_to_sim_cardinals(self):
        class Loop:
            async def sock_sendto(self, sock, pkt, host):
                packets.append(pkt)

        packets = []
        s = bridge.Session(None, Loop())
        s.sock = object()
        s.sim_host = ("127.0.0.1", 9000)
        s.agent_id = "11111111-2222-3333-4444-555555555555"
        s.session_id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
        s.cam_pos = [10.0, 20.0, 30.0]

        # Three yaw 0 faces -Z, which maps to sim north (+Y).
        s.yaw = 0.0
        await s.send_agent_update()
        body = packets[-1][7:]  # packet header + high-frequency message id
        qz = struct.unpack_from("<f", body, 32 + 8)[0]
        at = struct.unpack_from("<fff", body, 32 + 24 + 1 + 12)
        self.assertAlmostEqual(qz, 2 ** -0.5, places=5)
        self.assertEqual(tuple(round(v, 5) for v in at), (0.0, 1.0, 0.0))

        # Three yaw -PI/2 faces +X, identical to sim east (+X).
        s.yaw = -3.141592653589793 / 2
        await s.send_agent_update()
        body = packets[-1][7:]
        qz = struct.unpack_from("<f", body, 32 + 8)[0]
        at = struct.unpack_from("<fff", body, 32 + 24 + 1 + 12)
        self.assertAlmostEqual(qz, 0.0, places=5)
        self.assertEqual(tuple(round(v, 5) for v in at), (1.0, 0.0, 0.0))

    async def test_serve_anim_cache_hit(self):
        anim_id = "cccccccc-dddd-eeee-ffff-000000000003"
        clip = {"duration": 1.0, "loop": True, "loopIn": 0.0, "loopOut": 1.0,
                "easeIn": 0.0, "easeOut": 0.0, "priority": 3,
                "joints": {"mHead": {"pr": 3, "r": [[0.0, 0, 0, 0, 1]]}}}
        bridge.ANIM_CLIP_CACHE[anim_id] = clip
        try:
            out = []

            class Writer:
                def write(self, data):
                    out.append(data)

                async def drain(self):
                    pass

            await bridge.serve_anim(anim_id, Writer())
            body = b"".join(out).split(b"\r\n\r\n", 1)[1]
            self.assertEqual(json.loads(body.decode())["duration"], 1.0)
        finally:
            bridge.ANIM_CLIP_CACHE.pop(anim_id, None)


if __name__ == "__main__":
    unittest.main()
