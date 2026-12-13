import asyncio
import struct
import sys
import time
import unittest
import uuid
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import bridge


def block(x, y, name, image):
    raw = name.encode() + b"\x00"
    return (struct.pack("<HHB", x, y, len(raw)) + raw + struct.pack("<BIBB", 13, 0, 20, 2)
            + uuid.UUID(image).bytes)


class MapBlockReply(unittest.TestCase):
    def reply(self, browse_until, tail=b""):
        session = bridge.Session.__new__(bridge.Session)
        session._map_browse_until = browse_until
        sent = []

        async def to_browser(msg):
            sent.append(msg)

        session.to_browser = to_browser
        image = "11111111-2222-3333-4444-555555555555"
        data = (b"\x00" * 20 + b"\x02" + block(1000, 1001, "PKC", image)
                + block(1002, 1001, "Bare", bridge.ZERO_UUID_STR) + tail)

        async def run():
            session._handle_map_block_reply(data, 0)
            await asyncio.sleep(0)

        asyncio.run(run())
        return sent[0], image

    def test_map_image_is_passed_on(self):
        msg, image = self.reply(0.0)
        self.assertEqual([r["image"] for r in msg["regions"]], [image, None])
        self.assertFalse(msg["browse"])

    def test_region_sizes_are_read(self):
        msg, _ = self.reply(0.0, tail=b"\x02" + struct.pack("<HHHH", 1024, 1024, 256, 256))
        self.assertEqual([(r["sizeX"], r["sizeY"]) for r in msg["regions"]], [(1024, 1024), (256, 256)])

    def test_reply_to_a_browse_is_marked(self):
        msg, _ = self.reply(time.monotonic() + 5)
        self.assertTrue(msg["browse"])


if __name__ == "__main__":
    unittest.main()
