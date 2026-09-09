"""Numerical cross-check for the numpy-vectorized vertex/normal/UV decode in
bridge._decode_mesh_asset.

That block used to be three separate per-vertex Python loops turning
u16-quantized buffers into floats (scale + offset, plus the SL->Three.js
axis swap). It is now three numpy array ops. The reference implementation
below is the original loop-based algorithm, kept only here, so a change to
the vectorized version that quietly gets an axis, a sign, or a truncation
length wrong shows up as a numeric mismatch.

Run from web/ as:
    python3 -m unittest discover -s tests -p 'test_*.py' -v
"""
import os
import random
import struct
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import llsd
import bridge


def _reference_decode_face(pos_bytes, idx_bytes, norm_bytes, tc_bytes, min_pos, max_pos, min_tc, max_tc):
    """The pre-numpy algorithm, verbatim, as an independent ground truth."""
    rx, ry, rz = (max_pos[i] - min_pos[i] for i in range(3))
    ru, rv = (max_tc[i] - min_tc[i] for i in range(2))

    num_verts = len(pos_bytes) // 6
    u16_pos = struct.unpack(f"<{num_verts * 3}H", pos_bytes[:num_verts * 6])
    positions = []
    for i in range(num_verts):
        vx = (u16_pos[i * 3 + 0] / 65535.0) * rx + min_pos[0]
        vy = (u16_pos[i * 3 + 1] / 65535.0) * ry + min_pos[1]
        vz = (u16_pos[i * 3 + 2] / 65535.0) * rz + min_pos[2]
        positions.extend([round(vx, 5), round(vz, 5), round(-vy, 5)])

    num_indices = len(idx_bytes) // 2
    indices = list(struct.unpack(f"<{num_indices}H", idx_bytes[:num_indices * 2]))

    normals = []
    if norm_bytes:
        num_norms = len(norm_bytes) // 6
        u16_norm = struct.unpack(f"<{num_norms * 3}H", norm_bytes[:num_norms * 6])
        for i in range(min(num_norms, num_verts)):
            nx = (u16_norm[i * 3 + 0] / 65535.0) * 2.0 - 1.0
            ny = (u16_norm[i * 3 + 1] / 65535.0) * 2.0 - 1.0
            nz = (u16_norm[i * 3 + 2] / 65535.0) * 2.0 - 1.0
            normals.extend([round(nx, 4), round(nz, 4), round(-ny, 4)])

    uvs = []
    if tc_bytes:
        num_tcs = len(tc_bytes) // 4
        u16_tc = struct.unpack(f"<{num_tcs * 2}H", tc_bytes[:num_tcs * 4])
        for i in range(min(num_tcs, num_verts)):
            u = (u16_tc[i * 2 + 0] / 65535.0) * ru + min_tc[0]
            v = (u16_tc[i * 2 + 1] / 65535.0) * rv + min_tc[1]
            uvs.extend([round(u, 5), round(v, 5)])

    return positions, indices, normals, uvs


def _build_mesh_asset(pos_bytes, idx_bytes, norm_bytes, tc_bytes, min_pos, max_pos, min_tc, max_tc):
    """A minimal single-LOD mesh asset: the LOD entry is the face list
    inline (no offset/size slice), which _decode_mesh_asset accepts directly
    -- no zlib/skin machinery needed to exercise the vertex decode."""
    face = {
        "Position": pos_bytes,
        "TriangleList": idx_bytes,
        "PositionDomain": {"Min": list(min_pos), "Max": list(max_pos)},
        "TexCoord0Domain": {"Min": list(min_tc), "Max": list(max_tc)},
    }
    if norm_bytes:
        face["Normal"] = norm_bytes
    if tc_bytes:
        face["TexCoord0"] = tc_bytes
    return llsd.format_binary({"high_lod": [face]})


class MeshVertexDecodeMatchesReferenceTest(unittest.TestCase):
    def _check(self, num_verts, num_norms, num_tcs, num_indices, seed):
        rng = random.Random(seed)
        pos_bytes = struct.pack(f"<{num_verts * 3}H", *(rng.randrange(65536) for _ in range(num_verts * 3)))
        idx_bytes = struct.pack(f"<{num_indices}H", *(rng.randrange(num_verts) for _ in range(num_indices)))
        norm_bytes = struct.pack(f"<{num_norms * 3}H", *(rng.randrange(65536) for _ in range(num_norms * 3))) if num_norms else b""
        tc_bytes = struct.pack(f"<{num_tcs * 2}H", *(rng.randrange(65536) for _ in range(num_tcs * 2))) if num_tcs else b""
        min_pos = [rng.uniform(-5, 0) for _ in range(3)]
        max_pos = [min_pos[i] + rng.uniform(0.1, 5) for i in range(3)]
        min_tc = [rng.uniform(-1, 0) for _ in range(2)]
        max_tc = [min_tc[i] + rng.uniform(0.1, 2) for i in range(2)]

        raw = _build_mesh_asset(pos_bytes, idx_bytes, norm_bytes, tc_bytes, min_pos, max_pos, min_tc, max_tc)
        decoded = bridge._decode_mesh_asset(raw)
        self.assertIsNotNone(decoded)
        face_out = decoded["faces"][0]

        exp_pos, exp_idx, exp_norm, exp_uv = _reference_decode_face(
            pos_bytes, idx_bytes, norm_bytes, tc_bytes, min_pos, max_pos, min_tc, max_tc)

        self.assertEqual(face_out["indices"], exp_idx)
        self.assertEqual(len(face_out["positions"]), len(exp_pos))
        for e, a in zip(exp_pos, face_out["positions"]):
            self.assertAlmostEqual(e, a, places=9)
        self.assertEqual(len(face_out["normals"]), len(exp_norm))
        for e, a in zip(exp_norm, face_out["normals"]):
            self.assertAlmostEqual(e, a, places=9)
        self.assertEqual(len(face_out["uvs"]), len(exp_uv))
        for e, a in zip(exp_uv, face_out["uvs"]):
            self.assertAlmostEqual(e, a, places=9)

    def test_typical_face(self):
        self._check(num_verts=37, num_norms=37, num_tcs=37, num_indices=60, seed=1)

    def test_single_vertex(self):
        self._check(num_verts=1, num_norms=1, num_tcs=1, num_indices=1, seed=2)

    def test_missing_normals_and_uvs(self):
        self._check(num_verts=12, num_norms=0, num_tcs=0, num_indices=15, seed=3)

    def test_normals_shorter_than_positions(self):
        """A truncated Normal/TexCoord0 block must only fill the first N
        vertices, matching the original min(num_norms, num_verts) cap."""
        self._check(num_verts=20, num_norms=5, num_tcs=8, num_indices=30, seed=4)

    def test_large_face(self):
        self._check(num_verts=500, num_norms=500, num_tcs=500, num_indices=900, seed=5)


if __name__ == "__main__":
    unittest.main()
