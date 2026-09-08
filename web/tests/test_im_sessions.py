"""Unit tests for IM session tracking: invites, session sends, leaves.

Run from web/ as:
    python3 -m unittest discover -s tests -p 'test_*.py' -v
"""
import asyncio
import os
import struct
import sys
import unittest
import uuid

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import bridge


def im_packet(*, frm, session, dialog, name="Alba Recaldini", text="hello"):
    """Inbound ImprovedInstantMessage body starting at AgentData."""
    b = uuid.UUID(frm).bytes + uuid.UUID(session).bytes
    b += bytes([0])                                   # FromGroup
    b += uuid.UUID("99999999-9999-9999-9999-999999999999").bytes  # ToAgent (us)
    b += struct.pack("<I", 0)                         # ParentEstateID
    b += uuid.UUID("88888888-8888-8888-8888-888888888888").bytes  # RegionID
    b += struct.pack("<fff", 1.0, 2.0, 3.0)           # Position
    b += bytes([0])                                   # Offline
    b += bytes([dialog])                              # Dialog
    b += uuid.UUID("77777777-7777-7777-7777-777777777777").bytes  # ID
    b += struct.pack("<I", 12345)                     # Timestamp
    nb = (name + "\x00").encode()
    mb = (text + "\x00").encode()
    b += bytes([len(nb)]) + nb
    b += struct.pack("<H", len(mb)) + mb
    return b


class ImSessionTest(unittest.IsolatedAsyncioTestCase):
    def make_session(self):
        s = bridge.Session(None, None)
        s.alive = True
        s.agent_id = "11111111-2222-3333-4444-555555555555"
        s.session_id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
        s.sent = []
        s.cam_pos = [10.0, 20.0, 30.0]

        async def fake_to_browser(obj):
            s.sent.append(obj)
        s.to_browser = fake_to_browser
        return s

    async def test_invite_records_session_and_forwards(self):
        s = self.make_session()
        frm = "22222222-2222-2222-2222-222222222222"
        sess = "33333333-3333-3333-3333-333333333333"
        s._handle_im(im_packet(frm=frm, session=sess, dialog=13), 0)
        await asyncio.sleep(0.05)
        self.assertEqual(s.im_sessions[sess], {"peer": frm, "name": "Alba Recaldini"})
        self.assertEqual(len(s.sent), 1)
        msg = s.sent[0]
        self.assertEqual(msg["type"], "im")
        self.assertEqual(msg["sessionId"], sess)
        self.assertTrue(msg["invite"])

    async def test_p2p_invite_records_session(self):
        s = self.make_session()
        sess = "44444444-4444-4444-4444-444444444444"
        s._handle_im(im_packet(frm="22222222-2222-2222-2222-222222222222",
                               session=sess, dialog=14), 0)
        await asyncio.sleep(0.05)
        self.assertIn(sess, s.im_sessions)
        self.assertTrue(s.sent[0]["invite"])

    async def test_session_send_forwarded_with_session(self):
        s = self.make_session()
        sess = "55555555-5555-5555-5555-555555555555"
        s._handle_im(im_packet(frm="22222222-2222-2222-2222-222222222222",
                               session=sess, dialog=17, text="still here"), 0)
        await asyncio.sleep(0.05)
        self.assertIn(sess, s.im_sessions)
        msg = s.sent[0]
        self.assertEqual(msg["sessionId"], sess)
        self.assertEqual(msg["message"], "still here")
        self.assertNotIn("invite", msg)

    async def test_leave_drops_session(self):
        s = self.make_session()
        frm = "22222222-2222-2222-2222-222222222222"
        sess = "66666666-6666-6666-6666-666666666666"
        s.im_sessions[sess] = {"peer": frm, "name": "Alba Recaldini"}
        s._handle_im(im_packet(frm=frm, session=sess, dialog=18, text=""), 0)
        await asyncio.sleep(0.05)
        self.assertNotIn(sess, s.im_sessions)
        self.assertTrue(s.sent[0]["left"])

    async def test_plain_message_unchanged(self):
        s = self.make_session()
        s._handle_im(im_packet(frm="22222222-2222-2222-2222-222222222222",
                               session="77777777-7777-7777-7777-777777777777",
                               dialog=0, text="plain"), 0)
        await asyncio.sleep(0.05)
        self.assertEqual(s.im_sessions, {})
        msg = s.sent[0]
        self.assertNotIn("sessionId", msg)
        self.assertEqual(msg["message"], "plain")

    async def test_typing_still_dropped(self):
        s = self.make_session()
        s._handle_im(im_packet(frm="22222222-2222-2222-2222-222222222222",
                               session="77777777-7777-7777-7777-777777777777",
                               dialog=41, text=""), 0)
        await asyncio.sleep(0.05)
        self.assertEqual(s.sent, [])
        self.assertEqual(s.im_sessions, {})


class SendImTest(unittest.IsolatedAsyncioTestCase):
    def make_session(self):
        class Loop:
            async def sock_sendto(self, sock, pkt, host):
                packets.append(pkt)

        packets = []
        s = bridge.Session(None, Loop())
        s.sock = object()
        s.sim_host = ("127.0.0.1", 9000)
        s.agent_id = "11111111-2222-3333-4444-555555555555"
        s.session_id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
        s.cam_pos = [10.0, 20.0, 30.0]
        return s, packets

    async def test_session_send_carries_dialog_and_session(self):
        s, packets = self.make_session()
        to = "22222222-2222-2222-2222-222222222222"
        sess = "33333333-3333-3333-3333-333333333333"
        await s.send_im(to, "reply", dialog=17, session_id=sess)
        # 6-byte header + 4-byte low-frequency message number (ff ff 00 fe).
        body = packets[-1][10:]
        off = 32 + 1 + 16 + 4 + 16 + 12 + 1
        self.assertEqual(body[off], 17)
        self.assertEqual(body[off + 1:off + 17], uuid.UUID(sess).bytes)

    async def test_plain_send_unchanged(self):
        s, packets = self.make_session()
        await s.send_im("22222222-2222-2222-2222-222222222222", "hi")
        body = packets[-1][10:]
        off = 32 + 1 + 16 + 4 + 16 + 12 + 1
        self.assertEqual(body[off], 0)


if __name__ == "__main__":
    unittest.main()
