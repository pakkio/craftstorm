"""Front asset cache, gzip meshes, prefetch queue and the JSON helper."""
import asyncio
import gzip
import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import bridge  # noqa: E402
import cluster  # noqa: E402


class FrontCacheTest(unittest.TestCase):
    def test_key_ignores_agent_id_and_param_order(self):
        h = {}
        a = cluster.asset_key("/texture/abc?agent_id=111&edge=256&format=webp", h)
        b = cluster.asset_key("/texture/abc?format=webp&edge=256&agent_id=222", h)
        self.assertEqual(a, b)
        self.assertNotEqual(a, cluster.asset_key("/texture/abc?edge=128&format=webp", h))

    def test_mesh_key_splits_by_gzip_only(self):
        gz, plain = {"accept-encoding": "gzip, deflate"}, {}
        self.assertNotEqual(cluster.asset_key("/mesh/m?agent_id=1", gz), cluster.asset_key("/mesh/m?agent_id=1", plain))
        self.assertEqual(cluster.asset_key("/texture/t?agent_id=1", gz), cluster.asset_key("/texture/t?agent_id=1", plain))

    def test_only_immutable_200_is_cacheable(self):
        ok = b"HTTP/1.1 200 OK\r\nCache-Control: public, max-age=604800, immutable\r\n\r\nx"
        self.assertTrue(cluster.cacheable(ok))
        self.assertFalse(cluster.cacheable(b"HTTP/1.1 404 Not Found\r\nCache-Control: no-store\r\n\r\n"))
        self.assertFalse(cluster.cacheable(b"HTTP/1.1 200 OK\r\nCache-Control: max-age=60\r\n\r\nx"))

    def test_lru_evicts_oldest_within_byte_budget(self):
        c = cluster.ResponseCache(1000)
        for i in range(5):
            c.put(f"k{i}", b"x" * 200)
        c.get("k1")                       # k1 is now most recent
        c.put("k5", b"x" * 200)
        self.assertLessEqual(c.size, 1000)
        self.assertIsNotNone(c.get("k1"))
        self.assertIsNone(c.get("k0"))

    def test_oversize_response_not_stored(self):
        c = cluster.ResponseCache(1000)
        c.put("big", b"x" * 900)
        self.assertIsNone(c.get("big"))


class FrontCoalescingTest(unittest.IsolatedAsyncioTestCase):
    async def test_concurrent_requests_reach_the_shard_once(self):
        calls = []

        async def fake_fetch(idx, head):
            calls.append(idx)
            await asyncio.sleep(0.05)
            return b"HTTP/1.1 200 OK\r\nCache-Control: public, immutable\r\nContent-Length: 2\r\n\r\nhi"

        class W:
            def __init__(self): self.out = b""
            def write(self, d): self.out += d
            async def drain(self): pass

        old_fetch, old_cache = cluster.fetch_from_shard, cluster.cache
        cluster.fetch_from_shard, cluster.cache = fake_fetch, cluster.ResponseCache(10 ** 6)
        try:
            ws = [W() for _ in range(20)]
            await asyncio.gather(*(cluster.serve_asset(w, b"GET /texture/t?agent_id=%d HTTP/1.1\r\n\r\n" % i,
                                                       f"/texture/t?agent_id={i}", {}, i % 3) for i, w in enumerate(ws)))
            self.assertEqual(len(calls), 1)
            self.assertTrue(all(w.out.endswith(b"hi") for w in ws))
            self.assertEqual(cluster.cache.coalesced, 19)
        finally:
            cluster.fetch_from_shard, cluster.cache = old_fetch, old_cache
            cluster.inflight.clear()

    async def test_failed_owner_does_not_poison_waiters(self):
        n = []

        async def flaky(idx, head):
            n.append(1)
            await asyncio.sleep(0.02)
            if len(n) == 1:
                return b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n"
            return b"HTTP/1.1 200 OK\r\nCache-Control: public, immutable\r\nContent-Length: 2\r\n\r\nok"

        class W:
            def __init__(self): self.out = b""
            def write(self, d): self.out += d
            async def drain(self): pass

        old_fetch, old_cache = cluster.fetch_from_shard, cluster.cache
        cluster.fetch_from_shard, cluster.cache = flaky, cluster.ResponseCache(10 ** 6)
        try:
            a, b = W(), W()
            await asyncio.gather(cluster.serve_asset(a, b"", "/mesh/m", {}, 0), cluster.serve_asset(b, b"", "/mesh/m", {}, 1))
            self.assertIn(b"503", a.out)          # the owner's own answer
            self.assertTrue(b.out.endswith(b"ok"))  # the waiter retried instead of inheriting the 503
        finally:
            cluster.fetch_from_shard, cluster.cache = old_fetch, old_cache
            cluster.inflight.clear()


class GzipMeshTest(unittest.IsolatedAsyncioTestCase):
    async def test_gzip_served_from_the_stored_file_and_roundtrips(self):
        with tempfile.TemporaryDirectory() as d:
            old = bridge.MESH_CACHE_DIR
            bridge.MESH_CACHE_DIR = d
            bridge.MESH_GZ_CACHE.clear(); bridge.MESH_JSON_CACHE.clear()
            try:
                mid = "ab" + "1" * 30
                payload = json.dumps({"faces": [{"positions": [1, 2, 3]}]}).encode()
                bridge._mesh_cache_store(mid, payload)
                gz = await bridge._get_mesh_gz(mid)
                self.assertEqual(gzip.decompress(gz), payload)
                plain = await bridge._get_mesh(mid)
                self.assertEqual(plain, payload)
            finally:
                bridge.MESH_CACHE_DIR = old
                bridge.MESH_GZ_CACHE.clear(); bridge.MESH_JSON_CACHE.clear()


class PrefetchTest(unittest.IsolatedAsyncioTestCase):
    async def test_same_asset_is_queued_once_and_cached_ones_skipped(self):
        bridge._PREFETCH_SEEN.clear()
        old_q, bridge._PREFETCH_Q = bridge._PREFETCH_Q, asyncio.Queue()
        try:
            s = object()
            tid = "11111111-1111-1111-1111-111111111111"
            bridge._prefetch_enqueue("tex", tid, s)
            bridge._prefetch_enqueue("tex", tid, s)
            self.assertEqual(bridge._PREFETCH_Q.qsize(), 1)
            bridge.TEXTURE_PNG_CACHE[("22222222-2222-2222-2222-222222222222", bridge.MAX_TEXTURE_EDGE, "auto")] = b"x"
            bridge._prefetch_enqueue("tex", "22222222-2222-2222-2222-222222222222", s)
            self.assertEqual(bridge._PREFETCH_Q.qsize(), 1)
            bridge._prefetch_enqueue("tex", bridge.ZERO_UUID_STR, s)
            self.assertEqual(bridge._PREFETCH_Q.qsize(), 1)
        finally:
            bridge._PREFETCH_Q = old_q
            bridge._PREFETCH_SEEN.clear()
            bridge.TEXTURE_PNG_CACHE.clear()


class JsonHelperTest(unittest.TestCase):
    def test_matches_stdlib(self):
        obj = {"type": "objects", "objects": [{"localId": 5, "pos": [1.5, 2.0, -3.25], "name": "caffè ☕", "ok": True, "n": None}]}
        self.assertEqual(json.loads(bridge._jdumps(obj)), obj)

    def test_unsupported_values_fall_back(self):
        obj = {1: "int key", "big": 2 ** 70}
        self.assertEqual(json.loads(bridge._jdumps(obj)), {"1": "int key", "big": 2 ** 70})


if __name__ == "__main__":
    unittest.main()
