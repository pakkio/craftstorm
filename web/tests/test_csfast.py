"""The C extension must agree with the Python functions it replaces, exactly.

Skipped when csfast is not built (make build-fast): bridge.py then runs the
Python versions, which are the reference these tests compare against.
"""
import os
import random
import struct
import sys
import unittest
import uuid

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import bridge  # noqa: E402

try:
    import csfast
except ImportError:
    csfast = None


def _terse_blob(rng, agent=None, extra=0):
    agent = rng.random() < 0.7 if agent is None else agent
    b = struct.pack("<IBB", rng.getrandbits(32), rng.getrandbits(8), 1 if agent else 0)
    if agent:
        b += rng.randbytes(16)
    b += struct.pack("<fff", rng.uniform(-300, 300), rng.uniform(-300, 300), rng.uniform(-50, 500))
    b += rng.randbytes(12) + struct.pack("<HHHH", *(rng.getrandbits(16) for _ in range(4))) + rng.randbytes(extra)
    return b


def _terse_body(rng, n, damage=False):
    body = b""
    for _ in range(n):
        blob = _terse_blob(rng)
        if damage and rng.random() < 0.3:
            blob = blob[:rng.randrange(0, len(blob))]          # too short to hold a transform
        te = rng.randbytes(rng.randrange(0, 5))
        body += bytes([len(blob)]) + blob + struct.pack("<H", len(te)) + te
    if damage and rng.random() < 0.4:
        body = body[:rng.randrange(0, len(body) + 1)]          # cut anywhere, even mid-length-field
    return body


@unittest.skipIf(csfast is None, "csfast not built")
class CsFastEquivalenceTest(unittest.TestCase):
    def test_bytes_to_uuid(self):
        rng = random.Random(1)
        for _ in range(3000):
            b = rng.randbytes(16)
            self.assertEqual(csfast.bytes_to_uuid(b), str(uuid.UUID(bytes=b)))
            self.assertEqual(csfast.bytes_to_uuid(bytearray(b)), str(uuid.UUID(bytes=b)))
            self.assertEqual(csfast.bytes_to_uuid(memoryview(b)), str(uuid.UUID(bytes=b)))
        for n in (0, 1, 15, 17, 32):
            with self.assertRaises(ValueError):
                csfast.bytes_to_uuid(bytes(n))

    def test_terse_parse_matches_python_on_valid_and_damaged_input(self):
        rng = random.Random(2)
        for i in range(4000):
            n = rng.randrange(0, 25)
            body = _terse_body(rng, n, damage=(i % 2 == 1))
            asked = n + (rng.randrange(0, 3) if i % 3 == 0 else 0)     # sometimes claim more objects than exist
            lead = rng.randbytes(rng.randrange(0, 4))
            data = lead + body
            got = csfast.terse_parse(data, len(lead), asked)
            want = bridge._terse_parse_py(data, len(lead), asked)
            self.assertEqual(got, want, (i, asked, data.hex()))

    def test_terse_parse_rejects_wrong_argument_types(self):
        with self.assertRaises(TypeError):
            csfast.terse_parse("not bytes", 0, 1)

    def test_pack_transform_matches_python(self):
        rng = random.Random(3)

        def f():
            return rng.choice([rng.uniform(-1000, 1000), rng.uniform(-1, 1), rng.randrange(-5, 300),
                               round(rng.uniform(-9, 9), 3) + 0.0005, -0.0, 0.0, 1e-7, -1e-7, 123456.78905])
        for _ in range(6000):
            obj = {"localId": rng.getrandbits(32)}
            r = rng.random()
            if r < 0.85:
                obj["pos"] = rng.choice([list, tuple])([f(), f(), f()])
                obj["rot"] = rng.choice([list, tuple])([f(), f(), f(), f()])
            elif r < 0.9:
                obj["pos"] = None
            elif r < 0.95:
                obj.pop("localId")
            else:
                obj["pos"] = [1, 2]                                    # too short: Python returns None
            want = bridge._pack_transform_py(obj)
            self.assertEqual(bridge.pack_transform(obj), want, obj)    # the wrapper (C fast path + fallback)
            fast = csfast.pack_transform(obj)
            if fast is not NotImplemented:
                self.assertEqual(fast, want, obj)

    def test_rounding_matches_python_round_including_near_ties(self):
        rng = random.Random(21)

        def vals():
            for _ in range(40000):
                nd = rng.choice((3, 4))
                r = rng.random()
                if r < 0.3:
                    x = rng.uniform(-1000, 1000)
                elif r < 0.5:
                    x = rng.randrange(-10**7, 10**7) / 10 ** (nd + 1) + rng.choice((0.0, 5e-14, -5e-14, 1e-9))   # at/near a tie
                elif r < 0.7:
                    x = rng.randrange(-10**6, 10**6) / 10 ** nd           # already rounded
                elif r < 0.85:
                    x = rng.choice((0.0, -0.0, 1e-9, -1e-9, 5e-4, -5e-4, 5e-5, 1e15, -3e17, 2.5e-5))
                else:
                    x = rng.uniform(-1, 1)
                yield nd, x
        for nd, x in vals():
            if nd == 3:
                obj = {"localId": 1, "pos": [x, 0.0, 0.0], "rot": [0.0, 0.0, 0.0, 1.0]}
                got = csfast.pack_transform(obj)[1]
                want = bridge._pack_transform_py(obj)[1]
            else:
                obj = {"localId": 1, "pos": [0.0, 0.0, 0.0], "rot": [x, 0.0, 0.0, 1.0]}
                got = csfast.pack_transform(obj)[4]
                want = bridge._pack_transform_py(obj)[4]
            self.assertEqual(repr(got), repr(want), (nd, repr(x)))       # repr keeps -0.0 distinct

    def test_pack_transform_defers_unusual_input(self):
        for obj in ({"localId": "5", "pos": [1, 2, 3], "rot": [0, 0, 0, 1]},
                    {"localId": 5, "pos": ["1", 2, 3]},
                    {"localId": True, "pos": [1.0, 2.0, 3.0]},
                    [1, 2, 3]):
            self.assertIs(csfast.pack_transform(obj), NotImplemented, obj)

    def test_bridge_uses_the_extension(self):
        self.assertIs(bridge.bytes_to_uuid, csfast.bytes_to_uuid)
        self.assertIs(bridge._terse_parse, csfast.terse_parse)


_CS_NAMES = ("_cs_abs_pos", "_cs_rebuild_cells", "_cs_drop_scan", "_cs_release_scan",
             "_cs_te_extract", "_cs_volume_params")


class _PurePython:
    """Context: bridge.py runs its Python code paths, the reference."""

    def __enter__(self):
        self.saved = {n: getattr(bridge, n) for n in _CS_NAMES}
        for n in _CS_NAMES:
            setattr(bridge, n, None)

    def __exit__(self, *a):
        for n, v in self.saved.items():
            setattr(bridge, n, v)


def _te_field(rng, size, count=32):
    """default value then (mask, value) overrides, sometimes damaged."""
    out = rng.randbytes(size) if rng.random() < 0.7 else bytes(size)
    for _ in range(rng.randrange(0, 4)):
        mask = rng.getrandbits(count) | 1
        enc = b""
        groups = [(mask >> (7 * k)) & 0x7F for k in range((mask.bit_length() + 6) // 7)][::-1]
        for k, g in enumerate(groups):
            enc += bytes([g | (0x80 if k < len(groups) - 1 else 0)])
        out += enc + rng.randbytes(size)
    return out + b"\x00"


def _te_blob(rng):
    parts = [_te_field(rng, 16), _te_field(rng, 4), _te_field(rng, 4), _te_field(rng, 4),
             _te_field(rng, 2), _te_field(rng, 2), _te_field(rng, 2), rng.randbytes(rng.randrange(0, 6))]
    blob = b"".join(parts)
    if rng.random() < 0.3:
        blob = blob[:rng.randrange(0, len(blob) + 1)]
    return blob


def _compressed_blob(rng):
    b = rng.randbytes(16) + struct.pack("<IBBIBB", rng.getrandbits(32), 9, rng.getrandbits(8), rng.getrandbits(32), 3, 0)
    b += struct.pack("<fff", 1, 2, 3) + struct.pack("<fff", 4, 5, 6) + struct.pack("<fff", 0.1, 0.2, 0.3)
    b += struct.pack("<I", 0) + bytes(16)                              # flags (nothing optional) + owner
    b += bytes([0])                                                    # no extra params
    b += rng.randbytes(23)                                             # volume block
    te = _te_blob(rng)
    return b + struct.pack("<I", len(te)) + te


@unittest.skipIf(csfast is None, "csfast not built")
class CsFastCompressedAndVisibilityTest(unittest.TestCase):
    def test_te_extract_matches_python(self):
        rng = random.Random(10)
        S = bridge.Session
        for i in range(4000):
            blob = _te_blob(rng) if i % 5 else rng.randbytes(rng.randrange(0, 60))
            want = (S._extract_texture_ids(blob, 32), S._extract_face_colors(blob, 32),
                    S._extract_face_tex_transforms(blob, 32))
            self.assertEqual(repr(csfast.te_extract(blob)), repr(want), blob.hex())   # repr: NaN != NaN

    def test_parsed_compressed_blob_matches_python(self):
        rng = random.Random(11)
        s = bridge.Session.__new__(bridge.Session)
        s.object_crcs, s.agent_id = {}, "x"
        for i in range(3000):
            blob = _compressed_blob(rng)
            fast = s._parse_compressed_blob(blob)
            with _PurePython():
                want = s._parse_compressed_blob(blob)
            self.assertEqual(repr(fast), repr(want), blob.hex())   # repr: random floats include NaN

    def _scene(self, rng, n=300):
        objs = {}
        for lid in range(1, n + 1):
            o = {"localId": lid, "isAvatar": rng.random() < 0.05,
                 "pos": [rng.uniform(-50, 300), rng.uniform(-50, 300), rng.uniform(0, 80)]}
            r = rng.random()
            if r < 0.35:
                o["parentId"] = rng.choice([rng.randrange(1, n + 1), n + 50, 0, None])
            if rng.random() < 0.8:
                o["rot"] = [rng.uniform(-1, 1) for _ in range(4)]
            if rng.random() < 0.05:
                o["pos"] = None
            objs[lid] = o
        return objs

    def test_abs_pos_cells_and_scans_match_python(self):
        rng = random.Random(12)
        for _ in range(60):
            objs = self._scene(rng)
            s = bridge.Session.__new__(bridge.Session)
            s.objects = objs
            s.VISIBILITY_CELL_SIZE = 64
            s.DRAW_DISTANCE, s.DROP_DISTANCE = 100.0, 150.0
            s._sent_to_browser = {l for l in list(objs) + [9999, 10000] if rng.random() < 0.5}
            ref = [rng.uniform(0, 256), rng.uniform(0, 256), rng.uniform(0, 60)]
            for o in objs.values():
                got = s._abs_pos(o)
                with _PurePython():
                    want = s._abs_pos(o)
                self.assertEqual(got, want)
            s._visibility_cells = {}
            s._rebuild_visibility_cells()
            fast_cells = s._visibility_cells
            with _PurePython():
                s._rebuild_visibility_cells()
            self.assertEqual(fast_cells, s._visibility_cells)
            sent0 = set(s._sent_to_browser)
            fast_kill = s._drop_scan(ref)
            fast_sent = set(s._sent_to_browser)
            s._sent_to_browser = set(sent0)
            with _PurePython():
                want_kill = s._drop_scan(ref)
            self.assertEqual(fast_kill, want_kill)
            self.assertEqual(fast_sent, s._sent_to_browser)
            fast_pending = sorted(s._release_scan(ref))
            with _PurePython():
                want_pending = sorted(s._release_scan(ref))
            self.assertEqual([l for _, l in fast_pending], [l for _, l in want_pending])
            for (a, _), (b, _) in zip(fast_pending, want_pending):
                self.assertAlmostEqual(a, b, places=9)

    def test_visibility_scans_defer_unusual_input(self):
        objs = {1: {"pos": "bad"}}
        self.assertIs(csfast.abs_pos(objs, objs[1]), NotImplemented)
        self.assertIs(csfast.rebuild_cells({1: {"pos": [float("nan"), 0.0, 0.0]}}, 64), NotImplemented)


class TersePythonTwinTest(unittest.TestCase):
    """Runs with or without the extension: the Python twin has to keep the old loop's behaviour."""

    def test_known_packet(self):
        blob = struct.pack("<IBB", 77, 0, 1) + bytes(16) + struct.pack("<fff", 1.5, 2.5, 3.5) + bytes(12) \
            + struct.pack("<HHHH", 0, 65535, 32768, 65535)
        data = bytes([len(blob)]) + blob + struct.pack("<H", 0)
        entries, pos, err = bridge._terse_parse_py(data, 0, 1)
        self.assertEqual((pos, err), (len(data), 0))
        lid, x, y, z, qx, qy, qz, qw = entries[0]
        self.assertEqual((lid, x, y, z), (77, 1.5, 2.5, 3.5))
        self.assertEqual((qx, qy, qw), (-1.0, 1.0, 1.0))
        self.assertAlmostEqual(qz, 0.0, places=4)

    def test_error_codes(self):
        self.assertEqual(bridge._terse_parse_py(b"", 0, 1)[2], 1)
        self.assertEqual(bridge._terse_parse_py(bytes([0]), 0, 1)[2], 2)


if __name__ == "__main__":
    unittest.main()
