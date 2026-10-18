"""Resilience of the two per-session UDP loops in bridge.py.

Both loops used to swallow a single exception and stop for good:
_agent_update_loop wrapped its whole `while` in `except Exception: pass`, and
_recv_loop did `except Exception: break`. Because AgentUpdate is the only
carrier of movement ControlFlags, one transient send error left the avatar
permanently unable to move -- silently, while chat and object updates kept
flowing so the session still looked healthy. These tests pin the recovery.

Run from web/ as:
    python3 -m unittest discover -s tests -p 'test_*.py' -v
"""
import asyncio
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import bridge


class FakeSession:
    """Duck-typed stand-in: the loops only touch these few attributes."""

    def __init__(self, fail_on=(), stop_after=6):
        self.alive = True
        self.sent = 0
        self.handled = []
        self.fail_on = set(fail_on)
        self.stop_after = stop_after
        self.attempts = 0
        self.sock = type("Sock", (), {"recv": lambda self, n: (_ for _ in ()).throw(BlockingIOError())})()

    async def send_agent_update(self):
        self.attempts += 1
        if self.attempts in self.fail_on:
            raise ConnectionRefusedError(111, "Connection refused")
        self.sent += 1
        if self.sent >= self.stop_after:
            self.alive = False

    async def _handle_packet(self, data):
        self.handled.append(data)
        if len(self.handled) >= self.stop_after:
            self.alive = False


def run(coro, timeout=5):
    return asyncio.run(asyncio.wait_for(coro, timeout))


class AgentUpdateLoopTest(unittest.TestCase):
    def test_keeps_sending_after_a_failed_send(self):
        s = FakeSession(fail_on=(2, 3), stop_after=5)
        run(bridge.Session._agent_update_loop(s))
        # Without recovery the loop stopped at the first failure and sent once.
        self.assertEqual(s.sent, 5)
        self.assertEqual(s.attempts, 7)

    def test_stops_when_session_ends(self):
        s = FakeSession(stop_after=2)
        run(bridge.Session._agent_update_loop(s))
        self.assertEqual(s.sent, 2)
        self.assertFalse(s.alive)

    def test_cancellation_still_stops_the_loop(self):
        """logout() cancels this task; retrying must not defeat that."""

        async def go():
            s = FakeSession(stop_after=10**6)
            task = asyncio.ensure_future(bridge.Session._agent_update_loop(s))
            await asyncio.sleep(0.05)
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task

        run(go())


class RecvLoopTest(unittest.TestCase):
    def test_keeps_receiving_after_a_failed_recv(self):
        calls = {"n": 0}

        class Loop:
            async def sock_recv(self, sock, n):
                calls["n"] += 1
                if calls["n"] in (2, 3):
                    raise OSError(105, "No buffer space available")
                return b"packet-%d" % calls["n"]

        s = FakeSession(stop_after=4)
        orig = bridge.asyncio.get_event_loop
        bridge.asyncio.get_event_loop = lambda: Loop()
        try:
            run(bridge.Session._recv_loop(s))
        finally:
            bridge.asyncio.get_event_loop = orig
        # Four packets still delivered despite two errors in the middle.
        self.assertEqual(len(s.handled), 4)
        self.assertNotIn(b"packet-2", s.handled)

    def test_gives_up_after_a_sustained_failure_run(self):
        """A permanently dead socket must not spin forever."""

        class Loop:
            async def sock_recv(self, sock, n):
                raise OSError(9, "Bad file descriptor")

        s = FakeSession(stop_after=10**6)
        orig = bridge.asyncio.get_event_loop
        bridge.asyncio.get_event_loop = lambda: Loop()
        try:
            run(bridge.Session._recv_loop(s), timeout=30)
        finally:
            bridge.asyncio.get_event_loop = orig
        self.assertEqual(s.handled, [])


if __name__ == "__main__":
    unittest.main()
