"""Process-pool decoding, cross-process fetch lock, and cluster stickiness."""
import asyncio
import io
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import bridge  # noqa: E402


def _png_bytes():
    from PIL import Image
    buf = io.BytesIO()
    Image.new("RGBA", (8, 8), (10, 20, 30, 255)).save(buf, "PNG")
    return buf.getvalue()


class DecodePoolTest(unittest.IsolatedAsyncioTestCase):
    async def test_texture_decode_in_pool_matches_direct(self):
        raw = _png_bytes()    # non-J2K bytes take the Pillow fallback path
        direct = bridge._decode_texture_raw(raw, "t", 512, "auto")
        pooled = await bridge._run_decode(bridge._decode_texture_raw, raw, "t", 512, "auto")
        self.assertEqual(direct, pooled)

    async def test_pool_disabled_falls_back_to_thread(self):
        old = bridge.DECODE_WORKERS
        bridge.DECODE_WORKERS = 0
        try:
            out = await bridge._run_decode(bridge._decode_texture_raw, _png_bytes(), "t", 512, "auto")
        finally:
            bridge.DECODE_WORKERS = old
        self.assertTrue(out)

    async def test_mesh_decode_rejects_garbage(self):
        self.assertIsNone(await bridge._run_decode(bridge._decode_mesh_json, b"not a mesh", "high"))


class FetchLockTest(unittest.IsolatedAsyncioTestCase):
    # Without fcntl (Windows) _FetchLock deliberately does not coordinate: the
    # cross-process lock only matters to the Linux cluster's shards.
    @unittest.skipIf(sys.platform == "win32", "no flock on Windows; _FetchLock is a no-op there")
    async def test_second_holder_waits_for_first(self):
        with tempfile.TemporaryDirectory() as d:
            old = bridge.LOCK_DIR
            bridge.LOCK_DIR = d
            order = []
            try:
                async def worker(name, hold):
                    async with bridge._FetchLock("tex:same"):
                        order.append(f"{name}+")
                        await asyncio.sleep(hold)
                        order.append(f"{name}-")
                await asyncio.gather(worker("a", 0.2), worker("b", 0))
            finally:
                bridge.LOCK_DIR = old
            # Independent file descriptors on one lock file exclude each other
            # exactly like two processes would.
            self.assertEqual(order, ["a+", "a-", "b+", "b-"])


if __name__ == "__main__":
    unittest.main()


class TextureVariantCacheTest(unittest.TestCase):
    def test_variants_are_stored_and_loaded_separately(self):
        with tempfile.TemporaryDirectory() as d:
            old = bridge.TEXTURE_CACHE_DIR
            bridge.TEXTURE_CACHE_DIR = d
            try:
                tid = "ab" + "0" * 30
                full, small, webp = _png_bytes(), b"\xff\xd8small", b"RIFF\0\0\0\0WEBPdata"
                bridge._texture_cache_store(tid, full)
                bridge._texture_cache_store(tid, small, (256, "auto"))
                bridge._texture_cache_store(tid, webp, (512, "webp"))
                self.assertEqual(bridge._texture_cache_load(tid), full)
                self.assertEqual(bridge._texture_cache_load(tid, (256, "auto")), small)
                self.assertEqual(bridge._texture_cache_load(tid, (512, "webp")), webp)
                self.assertIsNone(bridge._texture_cache_load(tid, (128, "auto")))
            finally:
                bridge.TEXTURE_CACHE_DIR = old

    def test_full_size_auto_is_not_a_variant(self):
        self.assertIsNone(bridge._texture_variant(bridge.MAX_TEXTURE_EDGE, "auto"))
        self.assertEqual(bridge._texture_variant(256, "auto"), (256, "auto"))
        self.assertEqual(bridge._texture_variant(bridge.MAX_TEXTURE_EDGE, "webp"), (bridge.MAX_TEXTURE_EDGE, "webp"))
