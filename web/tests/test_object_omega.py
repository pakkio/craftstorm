"""Unit tests for llTargetOmega parsing (bridge forwards, browser integrates).

Run from web/ as:
    python3 -m unittest discover -s tests -p 'test_*.py' -v
"""
import struct
import sys
import os
import unittest
import uuid

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import bridge


def compressed_blob(*, flags, omega=None, local_id=4242):
    """Minimal valid ObjectUpdateCompressed record body."""
    full_id = uuid.uuid4().bytes
    b = full_id + struct.pack("<I", local_id) + bytes([9, 0])
    b += struct.pack("<I", 0) + bytes([0, 0])          # CRC, Material, ClickAction
    b += struct.pack("<fff", 1, 1, 1)                   # Scale
    b += struct.pack("<fff", 128, 128, 30)              # Pos
    b += struct.pack("<fff", 0, 0, 0)                   # Rot vec3
    assert len(b) == 64
    b += struct.pack("<I", flags)                       # SpecialCode
    b += bytes(16)                                      # Owner UUID
    if flags & 0x80:
        b += struct.pack("<fff", *(omega or (0.0, 0.0, 0.0)))
    b += bytes(23)                                      # volume params
    b += struct.pack("<I", 16) + bytes(16)              # TextureEntry (zero UUID)
    return b


def full_objdata(*, n=60, omega=(0.0, 0.0, 2.5)):
    """60/76-byte full ObjectUpdate ObjectData block."""
    body = struct.pack("<fff", 1, 2, 3)      # pos
    body += struct.pack("<fff", 0, 0, 0)     # vel
    body += struct.pack("<fff", 0, 0, 0)     # acc
    body += struct.pack("<fff", 0, 0, 1)     # theta
    body += struct.pack("<fff", *omega)      # omega
    assert len(body) == 60
    return (bytes(16) + body) if n == 76 else body


class CompressedOmegaTest(unittest.TestCase):
    def test_nonzero_omega_parsed(self):
        s = bridge.Session(None, None)
        obj = s._parse_compressed_blob(compressed_blob(flags=0x80, omega=(1.5, 0.0, 0.0)))
        self.assertEqual(obj["localId"], 4242)
        self.assertEqual(obj["omega"], [1.5, 0.0, 0.0])

    def test_zero_omega_is_authoritative_stop(self):
        s = bridge.Session(None, None)
        obj = s._parse_compressed_blob(compressed_blob(flags=0x80, omega=(0.0, 0.0, 0.0)))
        self.assertIn("omega", obj)
        self.assertEqual(obj["omega"], [0.0, 0.0, 0.0])

    def test_absent_flag_means_no_key(self):
        s = bridge.Session(None, None)
        obj = s._parse_compressed_blob(compressed_blob(flags=0x0))
        self.assertNotIn("omega", obj)


class FullOmegaTest(unittest.TestCase):
    def test_60_and_76_byte_records(self):
        self.assertEqual(bridge.Session._parse_full_omega(full_objdata(n=60), 60), [0.0, 0.0, 2.5])
        self.assertEqual(bridge.Session._parse_full_omega(full_objdata(n=76), 76), [0.0, 0.0, 2.5])

    def test_bad_lengths_return_none(self):
        self.assertIsNone(bridge.Session._parse_full_omega(full_objdata(n=60), 48))
        self.assertIsNone(bridge.Session._parse_full_omega(b"short", 60))
        self.assertIsNone(bridge.Session._parse_full_omega(b"", 76))


def ta_block(*, mode=1, face=-1, size_x=0, size_y=0, start=0.0, length=0.0, rate=1.0):
    return bytes([mode, face & 0xFF, size_x, size_y]) + struct.pack("<fff", start, length, rate)


class TextureAnimParseTest(unittest.TestCase):
    def test_exact_block_decodes(self):
        r = bridge.Session._parse_texture_anim(ta_block(mode=1, face=-1, size_x=4, size_y=2,
                                                         start=1.5, length=8.0, rate=2.0))
        self.assertEqual(r, {"mode": 1, "face": -1, "sizeX": 4, "sizeY": 2,
                             "start": 1.5, "length": 8.0, "rate": 2.0})

    def test_mode_zero_is_authoritative_stop(self):
        r = bridge.Session._parse_texture_anim(ta_block(mode=0))
        self.assertIsNotNone(r)
        self.assertEqual(r["mode"], 0)

    def test_short_or_absent_is_none(self):
        self.assertIsNone(bridge.Session._parse_texture_anim(b""))
        self.assertIsNone(bridge.Session._parse_texture_anim(None))
        self.assertIsNone(bridge.Session._parse_texture_anim(bytes(10)))
        self.assertIsNone(bridge.Session._parse_texture_anim(bytes(20)))


if __name__ == "__main__":
    unittest.main()
