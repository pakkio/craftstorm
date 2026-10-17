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

    def test_pack_transform_defers_unusual_input(self):
        for obj in ({"localId": "5", "pos": [1, 2, 3], "rot": [0, 0, 0, 1]},
                    {"localId": 5, "pos": ["1", 2, 3]},
                    {"localId": True, "pos": [1.0, 2.0, 3.0]},
                    [1, 2, 3]):
            self.assertIs(csfast.pack_transform(obj), NotImplemented, obj)

    def test_bridge_uses_the_extension(self):
        self.assertIs(bridge.bytes_to_uuid, csfast.bytes_to_uuid)
        self.assertIs(bridge._terse_parse, csfast.terse_parse)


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
