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


def cutout_rgba(edge_fraction=0.0, size=128):
    """Left half solid, right half hole; optionally a soft column at the seam."""
    arr = gradient_rgba(255)
    arr = np.resize(arr, (size, size, 4)).copy()
    arr[:, :, 3] = 255
    arr[:, size // 2:, 3] = 0
    soft = int(round(edge_fraction * size))
    if soft:
        arr[:, size // 2:size // 2 + soft, 3] = 128
    return arr


class AlphaMaskEncode(unittest.TestCase):
    def ctype(self, arr, **kw):
        return bridge._texture_content_type(bridge._encode_for_browser(Image.fromarray(arr, "RGBA"), **kw))

    def test_cutout_alpha_is_served_as_mask(self):
        self.assertEqual(self.ctype(cutout_rgba()), "image/png; alpha=mask")

    def test_cutout_downscaled_still_mask(self):
        # Classified on the source alpha, before LANCZOS softens the seam.
        self.assertEqual(self.ctype(cutout_rgba(size=256), max_edge=64), "image/png; alpha=mask")

    def test_gradient_alpha_stays_blend(self):
        arr = gradient_rgba(255)
        arr[:, :, 3] = np.linspace(0, 255, 64, dtype=np.uint8)[None, :]
        self.assertEqual(self.ctype(arr), "image/png; alpha=blend")

    def test_wide_soft_edge_stays_blend(self):
        # 1/128 of every row semi-transparent = 0.8% > tolerance.
        self.assertEqual(self.ctype(cutout_rgba(edge_fraction=1 / 128)), "image/png; alpha=blend")

    def test_uniform_translucency_stays_blend(self):
        self.assertEqual(self.ctype(gradient_rgba(128)), "image/png; alpha=blend")

    def test_opaque_and_sculpt_unchanged(self):
        self.assertEqual(self.ctype(gradient_rgba(255)), "image/jpeg")
        self.assertEqual(self.ctype(cutout_rgba(), format="sculpt"), "image/png; alpha=blend")

    def test_mask_png_decodes_with_alpha_intact(self):
        src = cutout_rgba()
        back = np.asarray(Image.open(io.BytesIO(bridge._encode_for_browser(Image.fromarray(src, "RGBA")))))
        np.testing.assert_array_equal(back[:, :, 3], src[:, :, 3])


class TextureCacheMigration(unittest.TestCase):
    def setUp(self):
        import tempfile
        self.tmp = tempfile.mkdtemp()
        self._saved = (bridge.TEXTURE_CACHE_DIR, bridge.TEXTURE_CACHE_PREV_DIR)
        bridge.TEXTURE_CACHE_DIR = os.path.join(self.tmp, "v3")
        bridge.TEXTURE_CACHE_PREV_DIR = os.path.join(self.tmp, "v2")

    def tearDown(self):
        bridge.TEXTURE_CACHE_DIR, bridge.TEXTURE_CACHE_PREV_DIR = self._saved
        shutil.rmtree(self.tmp, ignore_errors=True)

    def put_v2(self, tid, ext, data):
        d = os.path.join(bridge.TEXTURE_CACHE_PREV_DIR, tid[:2])
        os.makedirs(d, exist_ok=True)
        with open(os.path.join(d, f"{tid}.{ext}"), "wb") as f:
            f.write(data)
        return os.path.join(d, f"{tid}.{ext}")

    def plain_png(self, arr):
        out = io.BytesIO()
        Image.fromarray(arr, "RGBA").save(out, format="PNG")
        return out.getvalue()

    def test_v2_cutout_png_is_marked_and_moved(self):
        old = self.put_v2("aa11", "png", self.plain_png(cutout_rgba()))
        data = bridge._texture_cache_load("aa11")
        self.assertEqual(bridge._texture_content_type(data), "image/png; alpha=mask")
        self.assertFalse(os.path.exists(old))
        self.assertEqual(bridge._texture_cache_load("aa11"), data)   # now a v3 hit

    def test_v2_blend_png_and_jpeg_carry_over_unchanged(self):
        arr = gradient_rgba(255)
        arr[:, :, 3] = np.linspace(0, 255, 64, dtype=np.uint8)[None, :]
        png = self.plain_png(arr)
        self.put_v2("bb22", "png", png)
        self.assertEqual(bridge._texture_cache_load("bb22"), png)
        jpg = bridge._encode_for_browser(Image.fromarray(gradient_rgba(255), "RGBA"))
        self.put_v2("cc33", "jpg", jpg)
        self.assertEqual(bridge._texture_cache_load("cc33"), jpg)

    def test_miss_everywhere_is_none(self):
        self.assertIsNone(bridge._texture_cache_load("dd44"))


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


def detailed_rgb(size):
    """Smooth gradients plus fine grain: something a wavelet decode and a resize
    can actually disagree on."""
    y, x = np.mgrid[0:size, 0:size].astype(np.float32) / size
    img = np.stack([np.sin(x * 9) * 0.5 + 0.5, np.cos(y * 7) * 0.5 + 0.5, (x * y) % 1.0], axis=2)
    img += np.random.default_rng(1).normal(0, 0.03, img.shape)
    return (np.clip(img, 0, 1) * 255).astype(np.uint8)


def psnr(a, b):
    mse = np.mean((a.astype(np.float64) - b.astype(np.float64)) ** 2)
    return 99.0 if mse == 0 else 10 * np.log10(255.0 ** 2 / mse)


class ReducedJpeg2000(unittest.TestCase):
    def setUp(self):
        import j2k_lenient
        if not j2k_lenient.available():
            self.skipTest("no openjp2 >= 2.5 to load")
        self.j2k = j2k_lenient

    def test_reduce_factor_never_drops_below_the_target(self):
        f = self.j2k.reduce_factor
        self.assertEqual(f(1024, 512), 1)
        self.assertEqual(f(2048, 512), 2)
        self.assertEqual(f(2048, 128), 4)
        self.assertEqual(f(1023, 512), 1)     # ceil(1023 / 2) = 512, still enough
        self.assertEqual(f(1022, 512), 0)     # 511 would be upscaled
        self.assertEqual(f(512, 512), 0)
        self.assertEqual(f(1024, 0), 0)

    def test_long_edge_from_codestream_and_jp2(self):
        arr = detailed_rgb(64)[:48]           # 64 wide, 48 high
        for fmt in ("j2k", "jp2"):
            raw = imagecodecs.jpeg2k_encode(arr, level=40, codecformat=fmt)
            self.assertEqual(bridge._j2k_long_edge(raw), 64, fmt)
        self.assertEqual(bridge._j2k_long_edge(b"\x89PNG\r\n\x1a\n" + b"\0" * 64), 0)

    def test_decodes_straight_at_the_served_size(self):
        raw = imagecodecs.jpeg2k_encode(detailed_rgb(1024), level=40, codecformat="j2k")
        self.assertEqual(self.j2k.decode(raw, 512).shape, (512, 512, 3))
        self.assertEqual(self.j2k.decode(raw, 256).shape, (256, 256, 3))
        self.assertEqual(self.j2k.decode(raw).shape, (1024, 1024, 3))

    def test_factor_is_capped_by_the_codestream_levels(self):
        # resolutions=2: one decomposition level, so 1024 can only go to 512.
        raw = imagecodecs.jpeg2k_encode(detailed_rgb(1024), level=40, codecformat="j2k", resolutions=2)
        self.assertEqual(self.j2k.decode(raw, 128).shape, (512, 512, 3))
        out = Image.open(io.BytesIO(bridge._decode_texture_raw(raw, "t", 128, "auto")))
        self.assertEqual(out.size, (128, 128))

    def test_served_texture_matches_the_full_decode(self):
        raw = imagecodecs.jpeg2k_encode(detailed_rgb(1024), level=40, codecformat="j2k")
        reduced = bridge._decode_texture_raw(raw, "t", 512, "auto")
        orig = bridge._decode_jpeg2000_reduced
        bridge._decode_jpeg2000_reduced = lambda raw, max_edge: None
        try:
            full = bridge._decode_texture_raw(raw, "t", 512, "auto")
        finally:
            bridge._decode_jpeg2000_reduced = orig
        a = np.asarray(Image.open(io.BytesIO(reduced)).convert("RGB"))
        b = np.asarray(Image.open(io.BytesIO(full)).convert("RGB"))
        self.assertEqual(a.shape, (512, 512, 3))
        self.assertEqual(a.shape, b.shape)
        self.assertGreater(psnr(a, b), 30)

    def test_alpha_survives_the_reduced_path(self):
        rgba = np.dstack([detailed_rgb(1024), np.full((1024, 1024), 128, np.uint8)])
        raw = imagecodecs.jpeg2k_encode(rgba, level=40, codecformat="j2k")
        out = Image.open(io.BytesIO(bridge._decode_texture_raw(raw, "t", 512, "auto")))
        self.assertEqual((out.format, out.mode, out.size), ("PNG", "RGBA", (512, 512)))
        self.assertLess(abs(int(np.asarray(out)[:, :, 3].mean()) - 128), 3)

    def test_small_textures_and_sculpt_maps_keep_the_full_path(self):
        raw = imagecodecs.jpeg2k_encode(detailed_rgb(1024), level=40, codecformat="j2k")
        orig = bridge._decode_jpeg2000_reduced
        calls = []
        bridge._decode_jpeg2000_reduced = lambda raw, max_edge: calls.append(max_edge)
        try:
            bridge._decode_texture_raw(raw, "t", 512, "sculpt")
        finally:
            bridge._decode_jpeg2000_reduced = orig
        self.assertEqual(calls, [])
        small = imagecodecs.jpeg2k_encode(detailed_rgb(512), level=40, codecformat="j2k")
        self.assertIsNone(bridge._decode_jpeg2000_reduced(small, 512))


if __name__ == "__main__":
    unittest.main()
