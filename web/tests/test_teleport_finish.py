import asyncio
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import bridge


class Stop(Exception):
    pass


class TeleportFinish(unittest.TestCase):
    def test_binary_sizes_of_a_large_region(self):
        """What the grid sent for a 1024 m region, as logged."""
        session = bridge.Session.__new__(bridge.Session)
        session.sock = None
        sent = []

        async def to_browser(msg):
            sent.append(msg)
            if msg["type"] == "region_changed":
                raise Stop   # everything after this needs a live sim

        session.to_browser = to_browser
        info = {"SimIP": b"\x94\xfb\xf5\xd9", "SimPort": 9204,
                "RegionHandle": b"\x00\x03\xe4\x00\x00\x03\xe8\x00",
                "RegionSizeX": b"\x00\x00\x04\x00", "RegionSizeY": b"\x00\x00\x04\x00"}
        async def run():
            # Patched inside the loop: asyncio itself needs real sockets to start.
            with mock.patch.object(bridge.socket, "socket"):
                await session._complete_teleport(info)

        with self.assertRaises(Stop):
            asyncio.run(run())
        self.assertEqual(session.sim_host, ("148.251.245.217", 9204))
        self.assertEqual(session.region_size, [1024, 1024])
        self.assertEqual(sent[-1]["regionSize"], [1024, 1024])


if __name__ == "__main__":
    unittest.main()
