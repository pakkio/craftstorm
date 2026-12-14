"""Plain GETs share one connection; anything unsafe to reuse still closes."""
import asyncio
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import bridge


class KeepAliveTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.server = await asyncio.start_server(bridge.handle_conn, "127.0.0.1", 0)
        port = self.server.sockets[0].getsockname()[1]
        self.reader, self.writer = await asyncio.open_connection("127.0.0.1", port)

    async def asyncTearDown(self):
        self.writer.close()
        self.server.close()

    async def _get(self, path, extra=b""):
        self.writer.write(b"GET " + path + b" HTTP/1.1\r\nHost: x\r\n" + extra + b"\r\n")
        head = await asyncio.wait_for(self.reader.readuntil(b"\r\n\r\n"), 5)
        length = int(head.split(b"Content-Length: ")[1].split(b"\r\n")[0])
        await asyncio.wait_for(self.reader.readexactly(length), 5)
        return head

    async def test_requests_share_a_connection(self):
        for path in (b"/index.html", b"/missing", b"/index.html"):
            self.assertIn(b"Connection: keep-alive", await self._get(path))

    async def test_client_asking_to_close_is_obeyed(self):
        head = await self._get(b"/index.html", b"Connection: close\r\n")
        self.assertIn(b"Connection: close", head)
        self.assertEqual(await asyncio.wait_for(self.reader.read(), 5), b"")

    async def test_idle_connection_is_dropped(self):
        old, bridge.KEEPALIVE_IDLE_SECONDS = bridge.KEEPALIVE_IDLE_SECONDS, 0.2
        try:
            await self._get(b"/index.html")
            self.assertEqual(await asyncio.wait_for(self.reader.read(), 5), b"")
        finally:
            bridge.KEEPALIVE_IDLE_SECONDS = old


if __name__ == "__main__":
    unittest.main()
