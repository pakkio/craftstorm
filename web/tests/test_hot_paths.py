"""Hot-path optimisations: uuid formatting, one object-cache writer, throttled visibility rebuild."""
import os
import sys
import tempfile
import time
import unittest
import uuid

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import bridge  # noqa: E402


class BytesToUuidTest(unittest.TestCase):
    def test_matches_uuid_module(self):
        for _ in range(500):
            b = os.urandom(16)
            self.assertEqual(bridge.bytes_to_uuid(b), str(uuid.UUID(bytes=b)))
        self.assertEqual(bridge.bytes_to_uuid(bytes(16)), "00000000-0000-0000-0000-000000000000")

    def test_wrong_length_still_raises_valueerror(self):
        for n in (0, 8, 15, 17):
            with self.assertRaises(ValueError):
                bridge.bytes_to_uuid(bytes(n))


class ObjectCacheFreshTest(unittest.TestCase):
    def test_fresh_only_when_recently_written(self):
        with tempfile.TemporaryDirectory() as d:
            old = bridge.OBJECT_CACHE_DIR
            bridge.OBJECT_CACHE_DIR = d
            try:
                self.assertFalse(bridge._object_cache_fresh("r1", 60))      # no file yet
                bridge._object_cache_store("r1", {"1": {"crc": 1, "obj": {}}})
                self.assertTrue(bridge._object_cache_fresh("r1", 60))
                path = bridge._object_cache_path("r1")
                os.utime(path, (time.time() - 120, time.time() - 120))
                self.assertFalse(bridge._object_cache_fresh("r1", 60))
            finally:
                bridge.OBJECT_CACHE_DIR = old


class VisibilityThrottleTest(unittest.TestCase):
    def test_rebuild_stamps_time_and_resets_dirty(self):
        s = bridge.Session(None, None)
        s.objects = {1: {"localId": 1, "pos": [10.0, 10.0, 5.0]}}
        self.assertEqual(s._visibility_rebuilt_at, 0.0)
        s._rebuild_visibility_cells()
        self.assertFalse(s._visibility_cells_dirty)
        self.assertGreater(s._visibility_rebuilt_at, 0.0)
        self.assertIn(1, list(s._visibility_cell_ids([10.0, 10.0, 5.0], 10)))

    def test_min_interval_is_a_class_default(self):
        self.assertGreaterEqual(bridge.Session.VISIBILITY_REBUILD_MIN_INTERVAL, 0.25)


if __name__ == "__main__":
    unittest.main()


class LogoutReleasesSocketReaderTest(unittest.IsolatedAsyncioTestCase):
    async def test_logout_leaves_no_stale_selector_entry(self):
        """Closing the UDP socket under a suspended sock_recv left a stale selector
        entry; a later connection reusing that fd number was never registered
        with epoll and its data sat unread."""
        import socket
        loop = asyncio.get_running_loop()
        s = bridge.Session(None, loop)
        s.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.sock.bind(("127.0.0.1", 0))
        s.sock.setblocking(False)
        s.alive = True
        fd = s.sock.fileno()
        s._recv_task = asyncio.ensure_future(s._recv_loop())
        await asyncio.sleep(0.05)                          # recv loop is now suspended in sock_recv
        # Windows' ProactorEventLoop has no selector (and no add_reader) at all.
        selector = loop._selector if isinstance(loop, asyncio.SelectorEventLoop) else None
        if selector is not None:
            self.assertIn(fd, selector.get_map())
        await s.logout()
        if selector is not None:
            self.assertNotIn(fd, selector.get_map())       # reader removed before the close
        self.assertTrue(s._recv_task is None)
        self.assertIsNone(s.sock)


import asyncio  # noqa: E402  (used by the test above)
