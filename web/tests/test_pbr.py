"""PBR (glTF) materials: wire parsing, overrides, asset decoding, texture format."""
import asyncio
import io
import json
import os
import struct
import sys
import unittest
import uuid

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import llsd
from PIL import Image

import bridge

MAT, TEX, FULL = (str(uuid.uuid4()) for _ in range(3))


def material_param(entries):
    body = bytes([len(entries)]) + b"".join(bytes([te]) + uuid.UUID(m).bytes for te, m in entries)
    return struct.pack("<HI", 0x80, len(body)) + body


def compressed(entries, local_id=77, full_id=FULL):
    b = uuid.UUID(full_id).bytes + struct.pack("<I", local_id) + bytes([9, 0])
    b += struct.pack("<I", 0) + bytes(2) + struct.pack("<9f", 1, 1, 1, 128, 128, 30, 0, 0, 0)
    b += struct.pack("<I", 0) + bytes(16)
    b += (bytes([1]) + material_param(entries)) if entries else bytes(1)
    return b + bytes(23) + struct.pack("<I", 16) + bytes(16)


def update(session, entries, **kw):
    blob = compressed(entries, **kw)
    body = bytes(10) + b"\x01" + struct.pack("<IH", 0, len(blob)) + blob
    asyncio.run(session._handle_object_update_compressed(body, 0))


def override(session, notation, method=16757):
    session._handle_generic_streaming(struct.pack("<HH", method, len(notation)) + notation, 0)


class PbrTest(unittest.TestCase):
    def setUp(self):
        self.s = bridge.Session(None, None)
        self.s._publish_object = lambda obj: None

    def test_material_ids_per_face(self):
        obj = self.s._parse_compressed_blob(compressed([(0, MAT), (3, TEX), (1, bridge.ZERO_UUID_STR)]))
        self.assertEqual(obj["pbr"], [[0, MAT], [3, TEX]])

    def test_truncated_param_is_ignored(self):
        self.assertIsNone(bridge._parse_render_materials(bytes([2]) + bytes(17)))
        self.assertIsNone(bridge._parse_render_materials(b""))

    def test_override_survives_the_next_update_and_empty_clears_it(self):
        update(self.s, [(0, MAT)])
        override(self.s, b"{'id':i77,'te':[i0],'od':[{'bc':[r1,r0.5,r0,r1],'tex':[!,u" + TEX.encode() + b"]}]}")
        want = {"0": {"bc": [1.0, 0.5, 0.0, 1.0], "tex": [None, TEX]}}
        self.assertEqual(self.s.objects[77]["pbrOv"], want)
        json.dumps(self.s.objects[77])
        update(self.s, [(0, MAT)])
        self.assertEqual(self.s.objects[77]["pbrOv"], want)
        override(self.s, b"{'id':i77,'od':[],'te':[]}")
        self.assertNotIn("pbrOv", self.s.objects[77])
        update(self.s, [(0, MAT)])
        self.assertNotIn("pbrOv", self.s.objects[77])

    def test_override_before_the_object(self):
        override(self.s, b"{'id':i77,'te':[i0],'od':[{'rf':r0.25}]}")
        update(self.s, [(0, MAT)])
        self.assertEqual(self.s.objects[77]["pbrOv"], {"0": {"rf": 0.25}})

    def test_reused_local_id_drops_the_override(self):
        update(self.s, [(0, MAT)])
        override(self.s, b"{'id':i77,'te':[i0],'od':[{'rf':r0.25}]}")
        update(self.s, [(0, MAT)], full_id=str(uuid.uuid4()))
        self.assertNotIn("pbrOv", self.s.objects[77])

    def test_other_streaming_methods_are_ignored(self):
        override(self.s, b"{'id':i77,'te':[i0],'od':[{'rf':r0.25}]}", method=1)
        self.assertEqual(self.s.pbr_overrides, {})

    def test_capability_is_requested(self):
        self.assertIn("ModifyMaterialParams", bridge.Session.CAPS_WANTED)

    def asset(self, material, **doc):
        data = {"asset": {"version": "2.0"}, "materials": [material], **doc}
        return {"version": "1.1", "type": "GLTF 2.0", "data": json.dumps(data)}

    def test_asset_decoding(self):
        a = self.asset({
            "pbrMetallicRoughness": {"baseColorFactor": [1, 0.5, 0.25, 1], "metallicFactor": 0, "roughnessFactor": 0.3,
                                     "baseColorTexture": {"index": 0}},
            "normalTexture": {"index": 0, "extensions": {"KHR_texture_transform": {"scale": [2, 3], "rotation": 0.5}}},
            "alphaMode": "MASK", "doubleSided": True,
        }, images=[{"uri": TEX}], textures=[{"source": 0}])
        for raw in (llsd.format_binary(a), llsd.format_xml(a)):
            m = bridge._decode_material_asset(raw)
            self.assertEqual(m["tex"], [TEX, TEX, None, None])
            self.assertEqual((m["bc"], m["mf"], m["rf"]), ([1, 0.5, 0.25, 1], 0, 0.3))
            self.assertEqual((m["am"], m["ac"], m["ds"]), (2, 0.5, True))
            self.assertEqual(m["ti"][1], {"o": [0, 0], "s": [2, 3], "r": 0.5})
            self.assertEqual(m["ti"][0], {"o": [0, 0], "s": [1, 1], "r": 0})

    def test_asset_defaults_and_rejects(self):
        m = bridge._decode_material_asset(llsd.format_binary(self.asset({})))
        self.assertEqual((m["tex"], m["bc"], m["ec"], m["mf"], m["rf"], m["am"]),
                         ([None] * 4, [1, 1, 1, 1], [0, 0, 0], 1, 1, 0))
        for bad in (b"garbage", b"", llsd.format_binary({"type": "x"}), llsd.format_binary([1]),
                    llsd.format_binary({"version": "1.1", "type": "GLTF 2.0", "data": "{}"})):
            with self.assertRaises(ValueError):
                bridge._decode_material_asset(bad)

    def test_data_format_keeps_rgb_under_zero_alpha(self):
        self.assertEqual(bridge.parse_texture_params("/texture/x?edge=1024&format=data")[1], "data")
        out = bridge._encode_for_browser(Image.new("RGBA", (64, 64), (200, 100, 50, 0)), 1024, "data")
        self.assertEqual(bridge._texture_content_type(out), "image/jpeg")
        px = Image.open(io.BytesIO(out)).getpixel((8, 8))
        for got, want in zip(px, (200, 100, 50)):
            self.assertAlmostEqual(got, want, delta=3)


if __name__ == "__main__":
    unittest.main()
