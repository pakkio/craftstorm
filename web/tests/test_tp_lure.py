import asyncio
import json
import struct
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import bridge


def _build_im_packet(from_id, session_id, dialog, im_id, from_name, message, from_group=0):
    body = bridge.uuid_to_bytes(from_id)
    body += bridge.uuid_to_bytes(session_id)
    body += struct.pack("<B", from_group)
    body += bridge.uuid_to_bytes("00000000-0000-0000-0000-000000000001")  # ToAgentID
    body += struct.pack("<I", 0)  # ParentEstateID
    body += bridge.uuid_to_bytes("00000000-0000-0000-0000-000000000000")  # RegionID
    body += struct.pack("<fff", 128.0, 128.0, 25.0)
    body += struct.pack("<B", 0)  # Offline
    body += struct.pack("<B", dialog)
    body += bridge.uuid_to_bytes(im_id)
    body += struct.pack("<I", 123456)  # Timestamp
    body += bridge.variable_field(from_name.encode("utf-8") + b"\x00", 1)
    body += bridge.variable_field(message.encode("utf-8") + b"\x00", 2)
    return body


class TpLureProtocolTest(unittest.TestCase):
    def _make_session(self):
        sent_udp = []
        sent_ws = []

        class FakeWS:
            async def send(self, msg):
                sent_ws.append(json.loads(msg) if isinstance(msg, str) else msg)

        s = bridge.Session(FakeWS(), asyncio.get_running_loop())
        s.alive = True
        s.agent_id = "11111111-1111-1111-1111-111111111111"
        s.session_id = "22222222-2222-2222-2222-222222222222"
        s.sock = object()

        async def fake_send(name, body, reliable=False):
            sent_udp.append((name, body, reliable))

        s.send = fake_send
        return s, sent_udp, sent_ws

    def test_start_lure_and_accept_wire_format(self):
        async def run():
            s, sent_udp, _ = self._make_session()
            target = "33333333-3333-3333-3333-333333333333"
            lure = "44444444-4444-4444-4444-444444444444"

            await s.send_start_lure(target, "Come over!")
            self.assertEqual(len(sent_udp), 1)
            name, body, reliable = sent_udp[0]
            self.assertEqual(name, "StartLure")
            self.assertTrue(reliable)
            self.assertEqual(bridge.bytes_to_uuid(body[0:16]), s.agent_id)
            self.assertEqual(bridge.bytes_to_uuid(body[16:32]), s.session_id)
            self.assertEqual(body[32], 0)  # LureType
            mlen = body[33]
            self.assertEqual(body[34:34 + mlen].rstrip(b"\x00"), b"Come over!")
            pos = 34 + mlen
            self.assertEqual(body[pos], 1)  # TargetData count
            self.assertEqual(bridge.bytes_to_uuid(body[pos + 1:pos + 17]), target)

            await s.send_teleport_lure_request(lure)
            name2, body2, rel2 = sent_udp[1]
            self.assertEqual(name2, "TeleportLureRequest")
            self.assertTrue(rel2)
            self.assertEqual(bridge.bytes_to_uuid(body2[0:16]), s.agent_id)
            self.assertEqual(bridge.bytes_to_uuid(body2[16:32]), s.session_id)
            self.assertEqual(bridge.bytes_to_uuid(body2[32:48]), lure)
            self.assertEqual(struct.unpack_from("<I", body2, 48)[0], 4)

        asyncio.run(run())

    def test_inbound_lure_and_tp_request_forwarded_to_browser(self):
        async def run():
            s, _, sent_ws = self._make_session()
            peer = "55555555-5555-5555-5555-555555555555"
            lure = "66666666-6666-6666-6666-666666666666"

            pkt_offer = _build_im_packet(peer, s.session_id, 22, lure, "Alice", "Join me!")
            s._handle_im(pkt_offer, 0)
            pkt_req = _build_im_packet(peer, s.session_id, 26, lure, "Bob", "TP please")
            s._handle_im(pkt_req, 0)
            pkt_dec = _build_im_packet(peer, s.session_id, 24, lure, "Alice", "")
            s._handle_im(pkt_dec, 0)
            await asyncio.sleep(0)

            self.assertEqual(len(sent_ws), 3)
            self.assertEqual(sent_ws[0]["type"], "tp_offer")
            self.assertEqual(sent_ws[0]["lureId"], lure)
            self.assertEqual(sent_ws[0]["from"], "Alice")
            self.assertEqual(sent_ws[1]["type"], "tp_request")
            self.assertEqual(sent_ws[1]["from"], "Bob")
            self.assertEqual(sent_ws[2]["type"], "tp_reply")
            self.assertEqual(sent_ws[2]["accepted"], False)

        asyncio.run(run())


if __name__ == "__main__":
    unittest.main()
