"""Handover regression tests: bridge transport + security fixes (#3, #4, #5, P0)."""
import asyncio
import json
import struct
import sys
import unittest
from unittest import mock

sys.path.insert(0, '/root/craftstorm/web')
import bridge


class FakeWS:
    def __init__(self, block_first_send=False):
        self.sent = []
        self.entered = asyncio.Event()
        self.release = asyncio.Event()
        self.block_first_send = block_first_send

    async def send(self, text):
        self.sent.append(json.loads(text))
        if self.block_first_send and len(self.sent) == 1:
            self.entered.set()
            await self.release.wait()


def make_session(ws=None):
    ws = ws or FakeWS()
    loop = asyncio.new_event_loop()
    asyncio.set_event_loop(loop)
    s = bridge.Session(ws, loop)
    s.alive = True
    return s, loop


class TestFlushSelfRescheduling(unittest.TestCase):
    def test_updates_during_send_are_flushed_in_later_batch(self):
        async def run():
            ws = FakeWS(block_first_send=True)
            s, loop = make_session(ws)
            asyncio.set_event_loop(loop)
            try:
                s._queue_browser_object({'localId': 1})
                await ws.entered.wait()
                s._queue_browser_object({'localId': 2})
                ws.release.set()
                await s._browser_flush_task
                # Give the rescheduled task a chance to run.
                for _ in range(100):
                    if not s._browser_objects and not s._browser_transforms:
                        break
                    await asyncio.sleep(0.02)
                bodies = [m for m in ws.sent if m.get('type') == 'objects']
                ids = [o['localId'] for b in bodies for o in b['objects']]
                self.assertIn(1, ids)
                self.assertIn(2, ids)
                self.assertGreaterEqual(len(bodies), 2)
                self.assertEqual(s._browser_objects, {})
            finally:
                loop.close()
        asyncio.run(run())


class TestKillVisibility(unittest.TestCase):
    def test_kill_discards_visibility_id(self):
        async def run():
            s, loop = make_session()
            try:
                s.objects[33] = {'localId': 33, 'fullId': 'object-33'}
                s._sent_to_browser.add(33)
                s._handle_kill_object(struct.pack('<BI', 1, 33), 0)
                await asyncio.sleep(0)
                self.assertNotIn(33, s.objects)
                self.assertNotIn(33, s._sent_to_browser)
            finally:
                loop.close()
        asyncio.run(run())


class TestVoiceBypass(unittest.TestCase):
    def test_move_processed_while_voice_cap_pending(self):
        async def run():
            entered = asyncio.Event()
            release = asyncio.Event()

            async def slow_voice(req_id, cap, body):
                entered.set()
                await release.wait()

            s, loop = make_session()
            asyncio.set_event_loop(loop)
            try:
                s.voice_cap = slow_voice
                s.keys = 1
                await bridge.dispatch(s, {'type': 'voice_cap', 'id': 'vc1',
                                          'cap': 'ProvisionVoiceAccountRequest', 'body': ''})
                await asyncio.sleep(0)  # background task starts
                await entered.wait()
                await bridge.dispatch(s, {'type': 'move', 'keys': 0, 'yaw': 0})
                # Movement applied even though voice is still blocked.
                self.assertEqual(s.keys, 0)
                release.set()
                await asyncio.gather(*list(s._background_tasks), return_exceptions=True)
            finally:
                loop.close()
        asyncio.run(run())


class TestCapHelpers(unittest.TestCase):
    def test_make_cap_conn_selects_https(self):
        import http.client
        import urllib.parse
        conn = bridge._make_cap_conn(urllib.parse.urlsplit('https://grid.example:12043/caps/x'))
        self.assertIsInstance(conn, http.client.HTTPSConnection)
        conn2 = bridge._make_cap_conn(urllib.parse.urlsplit('http://grid.example:9000/caps/x'))
        self.assertIsInstance(conn2, http.client.HTTPConnection)

    def test_cap_path_preserves_query(self):
        import urllib.parse
        p = urllib.parse.urlsplit('https://grid.example/caps/agent/?cap=abc&foo=1')
        self.assertEqual(bridge._cap_path(p, 'texture_id=XYZ'),
                         '/caps/agent/?cap=abc&foo=1&texture_id=XYZ')

    def test_active_session_routing(self):
        s1, loop1 = make_session()
        s2, loop2 = make_session()
        try:
            s1.alive = True
            s1.agent_id = '11111111-1111-1111-1111-111111111111'
            s2.alive = True
            s2.agent_id = '22222222-2222-2222-2222-222222222222'
            bridge.ACTIVE_SESSIONS.add(s1)
            bridge.ACTIVE_SESSIONS.add(s2)
            self.assertIs(bridge._active_session(str(s2.agent_id).lower()), s2)
            self.assertIn(bridge._active_session('no-such-agent'), (s1, s2))
        finally:
            bridge.ACTIVE_SESSIONS.discard(s1)
            bridge.ACTIVE_SESSIONS.discard(s2)
            loop1.close()
            loop2.close()


if __name__ == '__main__':
    unittest.main()
