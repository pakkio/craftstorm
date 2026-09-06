"""Sculpt-map texture path: ?format=sculpt and tolerant JPEG2000 decoding.

Stdlib unittest only. Run from web/ as:
    python3 -m unittest discover -s tests -p 'test_*.py' -v
"""
import io
import os
import shutil
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import imagecodecs
import numpy as np
from PIL import Image

import bridge


def gradient_rgba(alpha):
    arr = np.zeros((64, 64, 4), dtype=np.uint8)
    arr[:, :, 0] = np.linspace(0, 255, 64, dtype=np.uint8)[None, :]
    arr[:, :, 1] = np.linspace(0, 255, 64, dtype=np.uint8)[:, None]
    arr[:, :, 2] = 128
    arr[:, :, 3] = alpha
    return arr


class TextureParams(unittest.TestCase):
    def test_sculpt_format_parses_and_others_fall_back(self):
        self.assertEqual(bridge.parse_texture_params("/texture/abc?format=sculpt&cb=1")[1], "sculpt")
        self.assertEqual(bridge.parse_texture_params("/texture/abc?format=webp")[1], "webp")
        self.assertEqual(bridge.parse_texture_params("/texture/abc?format=bogus")[1], "auto")
        self.assertEqual(bridge.parse_texture_params("/texture/abc?cb=1")[1], "auto")


class SculptEncode(unittest.TestCase):
    def test_sculpt_is_lossless_rgb_even_with_zero_alpha(self):
        src = gradient_rgba(0)
        im = Image.fromarray(src, "RGBA")
        out = bridge._encode_for_browser(im, format="sculpt")
        self.assertEqual(out[:4], b"\x89PNG")
        back = Image.open(io.BytesIO(out))
        self.assertEqual(back.mode, "RGB")
        np.testing.assert_array_equal(np.asarray(back), src[:, :, :3])

    def test_auto_keeps_alpha_png_and_opaque_jpeg(self):
        self.assertEqual(bridge._encode_for_browser(Image.fromarray(gradient_rgba(0), "RGBA"))[:4], b"\x89PNG")
        self.assertEqual(bridge._encode_for_browser(Image.fromarray(gradient_rgba(255), "RGBA"))[:2], b"\xff\xd8")


class PartialJpeg2000(unittest.TestCase):
    def test_magic_sniff(self):
        self.assertTrue(bridge._is_jpeg2000(b"\xff\x4f\xff\x51" + b"\0" * 8))
        self.assertTrue(bridge._is_jpeg2000(b"\x00\x00\x00\x0cjP  \r\n\x87\n"))
        self.assertFalse(bridge._is_jpeg2000(b"\x89PNG\r\n\x1a\n"))

    @unittest.skipUnless(shutil.which("opj_decompress"), "libopenjp2-tools not installed")
    def test_truncated_codestream_still_decodes(self):
        full = imagecodecs.jpeg2k_encode(gradient_rgba(255), level=0, codecformat='j2k')  # lossless codestream
        self.assertEqual(full[:4], b"\xff\x4f\xff\x51")
        # Trim only the tail (past the header + first tile-part header, which
        # opj_decompress needs intact to attempt a partial decode at all) --
        # mirrors the real boat asset: full markers, codestream cut mid-tile.
        cut = full[: int(len(full) * 0.9)]
        with self.assertRaises(Exception):
            imagecodecs.jpeg2k_decode(cut)          # strict decoder gives up
        im = bridge._decode_jpeg2000_partial(cut)
        self.assertEqual(im.size, (64, 64))
        rgb = np.asarray(im.convert("RGB")).astype(int)
        ref = gradient_rgba(255)[:, :, :3].astype(int)
        # Low-frequency content survives: the gradients must still run the
        # right way even if the high-frequency packets were lost.
        self.assertGreater(rgb[:, -1, 0].mean() - rgb[:, 0, 0].mean(), 100)
        self.assertGreater(rgb[-1, :, 1].mean() - rgb[0, :, 1].mean(), 100)
        self.assertLess(np.abs(rgb - ref).mean(), 40)


if __name__ == "__main__":
    unittest.main()
