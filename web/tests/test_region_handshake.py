"""Unit tests for RegionHandshake's ground-terrain-texture parsing.

Stdlib unittest only. Run from web/ as:
    python3 -m unittest discover -s tests -p 'test_*.py' -v
"""
import os
import struct
import sys
import unittest
import uuid

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import bridge


def terrain_tail(detail_ids, start_height, height_range, *, truncate_to=None):
    """Build the RegionInfo tail parse_region_handshake_terrain expects,
    starting right after WaterHeight: BillableFactor, CacheID, the 4 unused
    TerrainBase UUIDs, the 4 detail UUIDs, then start-height and height-range floats."""
    body = struct.pack("<f", 0.0)                      # BillableFactor
    body += uuid.uuid4().bytes                          # CacheID
    body += bytes(64)                                   # TerrainBase0-3, zeros as OpenSim sends
    for d in detail_ids:
        body += uuid.UUID(d).bytes
    body += struct.pack("<ffff", *start_height)
    body += struct.pack("<ffff", *height_range)
    if truncate_to is not None:
        body = body[:truncate_to]
    return body


class ParseRegionHandshakeTerrain(unittest.TestCase):
    def test_parses_four_textures_and_corner_heights(self):
        ids = [str(uuid.uuid4()) for _ in range(4)]
        data = terrain_tail(ids, [0, 10, 20, 30], [5, 5, 5, 5])
        terrain, err = bridge.parse_region_handshake_terrain(data, 0)
        self.assertIsNone(err)
        self.assertEqual(terrain["textureIds"], ids)
        self.assertEqual(terrain["startHeight"], [0, 10, 20, 30])
        self.assertEqual(terrain["heightRange"], [5, 5, 5, 5])

    def test_all_zero_texture_ids_use_bundled_defaults(self):
        # The real viewer pre-populates these slots with its library defaults
        # (indra/newview/llvlcomposition.cpp's constructor + setDetailAssetID
        # treating a null/zero UUID as "leave this slot at its default"). Ours
        # resolve to the bridge's bundled local PNGs (TERRAIN_DETAIL_LOCAL_FILES,
        # served by serve_texture without touching the grid), so unlike LL's
        # proprietary library assets they cannot 404 -- every intact packet
        # yields a real elevation-blended ground, never the placeholder.
        data = terrain_tail([bridge.ZERO_UUID_STR] * 4, [0, 0, 0, 0], [10, 10, 10, 10])
        terrain, err = bridge.parse_region_handshake_terrain(data, 0)
        self.assertIsNone(err)
        self.assertEqual(terrain["textureIds"], list(bridge.DEFAULT_TERRAIN_TEXTURE_IDS))

    def test_partial_zero_texture_ids_only_substitute_the_unset_slots(self):
        real_id = str(uuid.uuid4())
        ids = [real_id, bridge.ZERO_UUID_STR, bridge.ZERO_UUID_STR, bridge.ZERO_UUID_STR]
        data = terrain_tail(ids, [0, 0, 0, 0], [10, 10, 10, 10])
        terrain, err = bridge.parse_region_handshake_terrain(data, 0)
        self.assertIsNone(err)
        self.assertEqual(terrain["textureIds"], [real_id, *bridge.DEFAULT_TERRAIN_TEXTURE_IDS[1:]])

    def test_truncated_packet_reports_error_not_exception(self):
        ids = [str(uuid.uuid4()) for _ in range(4)]
        data = terrain_tail(ids, [0, 10, 20, 30], [5, 5, 5, 5], truncate_to=100)
        terrain, err = bridge.parse_region_handshake_terrain(data, 0)
        self.assertIsNone(terrain)
        self.assertIsNotNone(err)

    def test_offset_into_larger_buffer(self):
        # In the real handler this tail follows RegionFlags..WaterHeight
        # already consumed from the same buffer, so pos is nonzero.
        prefix = b"\x00" * 37
        ids = [str(uuid.uuid4()) for _ in range(4)]
        data = prefix + terrain_tail(ids, [1, 2, 3, 4], [9, 9, 9, 9])
        terrain, err = bridge.parse_region_handshake_terrain(data, len(prefix))
        self.assertIsNone(err)
        self.assertEqual(terrain["textureIds"], ids)


class BundledTerrainDefaults(unittest.TestCase):
    def test_every_default_id_resolves_to_png_bytes(self):
        for texture_id in bridge.DEFAULT_TERRAIN_TEXTURE_IDS:
            data = bridge.local_terrain_detail_bytes(texture_id)
            self.assertIsNotNone(data, texture_id)
            self.assertTrue(data.startswith(b"\x89PNG"), texture_id)
            self.assertGreater(len(data), 1000)

    def test_unknown_id_resolves_to_none(self):
        self.assertIsNone(bridge.local_terrain_detail_bytes(str(uuid.uuid4())))
        self.assertIsNone(bridge.local_terrain_detail_bytes(bridge.ZERO_UUID_STR))

    def test_mapping_covers_all_four_slots(self):
        self.assertEqual(len(bridge.TERRAIN_DETAIL_LOCAL_FILES), 4)
        for i, texture_id in enumerate(bridge.DEFAULT_TERRAIN_TEXTURE_IDS):
            self.assertIn(texture_id, bridge.TERRAIN_DETAIL_LOCAL_FILES)


if __name__ == "__main__":
    unittest.main()
