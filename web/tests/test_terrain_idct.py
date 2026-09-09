"""Numerical cross-check for bridge._idct_patch's numpy rewrite.

_idct_patch used to be a triple-nested pure-Python loop (~65k float ops per
patch at size=32, all synchronous inline work on the one asyncio thread
handling every session). It is now two numpy matmuls. The reference
implementation below is the original loop-based algorithm, kept only here,
so a change to the numpy version that quietly produces different numbers
(wrong axis, wrong transpose, wrong DC scaling) shows up as a numeric
mismatch rather than shipping unnoticed -- there was no coverage of this
path before.

Run from web/ as:
    python3 -m unittest discover -s tests -p 'test_*.py' -v
"""
import os
import random
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import bridge


def _reference_idct_patch(coeffs, size):
    """The pre-numpy algorithm, verbatim, as an independent ground truth."""
    decopy = bridge._build_zigzag(size)
    dequant = bridge._build_dequantize(size)
    icos = bridge._build_icos(size)
    block = [coeffs[decopy[n]] * dequant[n] for n in range(size * size)]
    temp = [0.0] * (size * size)
    for col in range(size):
        base = block[col]
        for n in range(size):
            total = bridge.OO_SQRT2 * base
            for u in range(1, size):
                total += block[u * size + col] * icos[u * size + n]
            temp[n * size + col] = total
    oosob = 2.0 / size
    out = [0.0] * (size * size)
    for line in range(size):
        row = line * size
        base = temp[row]
        for n in range(size):
            total = bridge.OO_SQRT2 * base
            for u in range(1, size):
                total += temp[row + u] * icos[u * size + n]
            out[row + n] = total * oosob
    return out


class IdctPatchMatchesReferenceTest(unittest.TestCase):
    def _check(self, size, coeffs):
        expected = _reference_idct_patch(coeffs, size)
        decopy_idx, dequant, idct_matrix = bridge._get_patch_tables(size)
        actual = bridge._idct_patch(coeffs, size, decopy_idx, dequant, idct_matrix)
        self.assertEqual(len(actual), size * size)
        for e, a in zip(expected, actual):
            self.assertAlmostEqual(e, a, places=9)

    def test_all_zero_coefficients(self):
        for size in (16, 32):
            self._check(size, [0] * (size * size))

    def test_dc_only(self):
        for size in (16, 32):
            coeffs = [0] * (size * size)
            coeffs[0] = 1000
            self._check(size, coeffs)

    def test_single_high_frequency_coefficient(self):
        for size in (16, 32):
            coeffs = [0] * (size * size)
            coeffs[size * size - 1] = -37
            self._check(size, coeffs)

    def test_random_signed_coefficients(self):
        rng = random.Random(20260909)
        for size in (16, 32):
            coeffs = [rng.randint(-2000, 2000) for _ in range(size * size)]
            self._check(size, coeffs)

    def test_table_cache_reused_across_calls(self):
        """_get_patch_tables caches by size; a second call must return
        arrays that still produce correct (not stale/mutated) results."""
        first = bridge._get_patch_tables(16)
        second = bridge._get_patch_tables(16)
        self.assertIs(first[0], second[0])
        self.assertIs(first[1], second[1])
        self.assertIs(first[2], second[2])
        self._check(16, [5] * (16 * 16))


if __name__ == "__main__":
    unittest.main()
