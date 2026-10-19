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


class FakeSock:
    """Scripted non-blocking socket: bytes are returned, exceptions raised, then BlockingIOError."""

    def __init__(self, script=()):
        self.script = list(script)

    def recv(self, n):
        if not self.script:
            raise BlockingIOError()
        item = self.script.pop(0)
        if isinstance(item, Exception):
            raise item
        return item


class FakeLoop:
    """add_reader fires at once; the scripted socket decides what the loop then reads."""

    def add_reader(self, sock, cb):
        cb()

    def remove_reader(self, sock):
        pass


class FakeProactorLoop:
    """Windows' ProactorEventLoop: no add_reader, reads go through sock_recv."""

    def add_reader(self, sock, cb):
        raise NotImplementedError

    async def sock_recv(self, sock, n):
        while True:
            try:
                return sock.recv(n)
            except BlockingIOError:
                await asyncio.sleep(0.001)


class FakeSession:
    """Duck-typed stand-in: the loops only touch these few attributes."""

    def __init__(self, fail_on=(), stop_after=6):
        self.alive = True
        self.sent = 0
        self.handled = []
        self.fail_on = set(fail_on)
        self.stop_after = stop_after
        self.attempts = 0
        self.sock = FakeSock()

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
    def _run_loop(self, s, timeout=10, loop_cls=None):
        orig = bridge.asyncio.get_event_loop
        bridge.asyncio.get_event_loop = loop_cls or FakeLoop
        try:
            run(bridge.Session._recv_loop(s), timeout=timeout)
        finally:
            bridge.asyncio.get_event_loop = orig

    def test_keeps_receiving_after_a_failed_recv(self):
        s = FakeSession(stop_after=4)
        s.sock = FakeSock([b"packet-1", OSError(105, "No buffer space available"),
                           OSError(105, "No buffer space available"),
                           b"packet-4", b"packet-5", b"packet-6"])
        self._run_loop(s)
        # Four packets still delivered despite two errors in the middle.
        self.assertEqual(len(s.handled), 4)
        self.assertEqual(s.handled[0], b"packet-1")

    def test_gives_up_after_a_sustained_failure_run(self):
        """A permanently dead socket must not spin forever."""
        s = FakeSession(stop_after=10**6)
        s.sock = FakeSock([OSError(9, "Bad file descriptor")] * 1000)
        self._run_loop(s, timeout=30)
        self.assertEqual(s.handled, [])

    def test_reads_everything_queued_in_one_wakeup(self):
        s = FakeSession(stop_after=300)
        s.sock = FakeSock([b"p%d" % i for i in range(300)])
        self._run_loop(s)
        self.assertEqual(len(s.handled), 300)

    def test_proactor_loop_without_add_reader_still_receives(self):
        """add_reader raises NotImplementedError on Windows' default loop; the
        session must still get every packet (and recover from a failed recv)."""
        s = FakeSession(stop_after=3)
        s.sock = FakeSock([b"packet-1", OSError(10055, "No buffer space"), b"packet-2", b"packet-3"])
        self._run_loop(s, loop_cls=FakeProactorLoop)
        self.assertEqual(s.handled, [b"packet-1", b"packet-2", b"packet-3"])


if __name__ == "__main__":
    unittest.main()
