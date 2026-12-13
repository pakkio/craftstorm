"""Worn attachments must never be distance-killed: they sit at the lagged server avatar, not the camera."""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import bridge  # noqa: E402


class AvatarAttachmentTest(unittest.TestCase):
    def test_walks_parent_chain_to_an_avatar(self):
        s = bridge.Session.__new__(bridge.Session)
        s.objects = {
            1: {"isAvatar": True, "pos": [0, 0, 0]},
            2: {"parentId": 1, "pos": [0, 0, 0]},
            3: {"parentId": 2, "pos": [0, 0, 0]},
            4: {"parentId": 0, "pos": [5, 5, 5]},
            5: {"parentId": 99, "pos": [0, 0, 0]},
        }
        self.assertTrue(s._is_avatar_attachment(1))
        self.assertTrue(s._is_avatar_attachment(2))
        self.assertTrue(s._is_avatar_attachment(3))
        self.assertFalse(s._is_avatar_attachment(4))
        self.assertFalse(s._is_avatar_attachment(5))
        self.assertFalse(s._is_avatar_attachment(404))


if __name__ == "__main__":
    unittest.main()
