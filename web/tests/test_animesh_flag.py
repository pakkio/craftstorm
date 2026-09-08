"""Unit tests for the animated-object (animesh) flag in ObjectUpdate extras.

LLExtendedMeshParams (param type 0x70) packs one U32 of flags; bit 0 is
ANIMATED_MESH_ENABLED_FLAG. The web viewer needs it to rig an idle animesh
the way indra's control avatar does, instead of waiting for an
ObjectAnimation that may never come.

Run from web/ as:
    python3 -m unittest discover -s tests -p 'test_*.py' -v
"""
import os
import struct
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import bridge


def compressed_extras(params):
    """ObjectUpdateCompressed tail from SpecialCode onwards, no optional
    blocks (flags=0), then `params` as [(type, payload), ...], then the
    volume params and a minimal TextureEntry so the parser reaches its
    final return."""
    b = struct.pack("<I", 0)              # SpecialCode: no omega/parent/tree/text/media/ps/sound/namevalue
    b += bytes(16)                        # Owner UUID
    b += bytes([len(params)])             # ExtraParams count
    for ptype, payload in params:
        b += struct.pack("<H", ptype) + struct.pack("<I", len(payload)) + payload
    b += bytes(23)                        # path/profile volume params
    b += struct.pack("<I", 16) + bytes(16)  # TextureEntry: one null texture
    return b


def extras(params):
    s = bridge.Session(None, None)
    return s._extract_compressed_extras(compressed_extras(params), 0)


class AnimeshFlagTest(unittest.TestCase):
    def test_extended_mesh_with_bit0_marks_animated(self):
        out = extras([(0x70, struct.pack("<I", 0x1))])
        self.assertTrue(out["isMesh"])
        self.assertEqual(out["shape"], "mesh")
        self.assertTrue(out["animated"])

    def test_extended_mesh_without_bit0_is_plain_mesh(self):
        out = extras([(0x70, struct.pack("<I", 0x0))])
        self.assertTrue(out["isMesh"])
        self.assertFalse(out["animated"])

    def test_other_bits_do_not_count(self):
        out = extras([(0x70, struct.pack("<I", 0x2))])
        self.assertFalse(out["animated"])

    def test_plain_mesh_param_is_not_animated(self):
        out = extras([(0x60, bytes(4))])
        self.assertTrue(out["isMesh"])
        self.assertFalse(out["animated"])

    def test_no_params_defaults_false(self):
        out = extras([])
        self.assertFalse(out["isMesh"])
        self.assertFalse(out["animated"])

    def test_short_payload_is_ignored(self):
        out = extras([(0x70, b"\x01")])
        self.assertTrue(out["isMesh"])
        self.assertFalse(out["animated"])


if __name__ == "__main__":
    unittest.main()
