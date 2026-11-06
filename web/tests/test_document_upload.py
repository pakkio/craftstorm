"""Uploading a document (PDF, Office, OpenDocument) into inventory through NewFileAgentInventory:
the one-time upload token, the HTTP route, the two-step capability call and the websocket command."""
import asyncio
import json
import os
import sys
import time
import unittest
import uuid
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import bridge
import llsd

PDF = b"%PDF-1.7\n1 0 obj\n<<>>\nendobj\n"
DOCX = b"PK\x03\x04" + b"\x00" * 40


def _session(url="http://sim/cap/new"):
    s = bridge.Session.__new__(bridge.Session)
    s.new_file_inv_url = url
    s.agent_id = str(uuid.uuid4())
    s.sent = []

    async def to_browser(obj):
        s.sent.append(obj)
    s.to_browser = to_browser
    return s


class FakeWriter:
    def __init__(self):
        self.buf = b""

    def write(self, data):
        self.buf += data

    async def drain(self):
        pass

    def json(self):
        head, _, body = self.buf.partition(b"\r\n\r\n")
        return head.split(b"\r\n")[0].decode(), json.loads(body or b"{}")


class FakeReader:
    def __init__(self, data):
        self.data = data

    async def readexactly(self, n):
        return self.data[:n]


class Tokens(unittest.TestCase):
    def setUp(self):
        bridge._UPLOAD_TOKENS.clear()

    def test_a_token_works_once(self):
        s = _session()
        token = bridge._issue_upload_token(s, "a.pdf", None)
        self.assertEqual(len(token), 32)
        self.assertIsNotNone(bridge._take_upload_token(token))
        self.assertIsNone(bridge._take_upload_token(token), "the second use is refused")

    def test_unknown_and_expired_tokens_are_refused(self):
        self.assertIsNone(bridge._take_upload_token("nope"))
        token = bridge._issue_upload_token(_session(), "a.pdf", None)
        with mock.patch.object(bridge.time, "monotonic", return_value=time.monotonic() + bridge.DOCUMENT_TOKEN_TTL + 1):
            self.assertIsNone(bridge._take_upload_token(token))

    def test_expired_tokens_are_swept_when_a_new_one_is_issued(self):
        bridge._UPLOAD_TOKENS["old"] = (_session(), "x", None, time.monotonic() - 1)
        bridge._issue_upload_token(_session(), "a.pdf", None)
        self.assertNotIn("old", bridge._UPLOAD_TOKENS)

    def test_document_sniffing(self):
        self.assertTrue(bridge._looks_like_document(PDF))
        self.assertTrue(bridge._looks_like_document(b"junk" + PDF))
        self.assertTrue(bridge._looks_like_document(DOCX))
        self.assertTrue(bridge._looks_like_document(b"just text"), "text files have no signature")
        self.assertTrue(bridge._looks_like_document("naïve text".encode("utf-16")), "UTF-16 has a byte order mark")
        self.assertFalse(bridge._looks_like_document(b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR"), "NUL bytes mean binary")
        self.assertFalse(bridge._looks_like_document(b""))


class UploadCall(unittest.TestCase):
    def test_two_steps_and_the_request_asks_for_a_notecard(self):
        s = _session()
        item, asset = str(uuid.uuid4()), str(uuid.uuid4())
        calls = []

        def post(cap, body):
            calls.append(("cap", cap, llsd.parse_xml(body)))
            return 200, llsd.format_xml({"uploader": "http://sim/up/1", "state": "upload"})

        def post_raw(url, data):
            calls.append(("raw", url, data))
            return 200, llsd.format_xml({"state": "complete", "new_inventory_item": uuid.UUID(item), "new_asset": asset})

        s._cap_post_blocking = post
        s._cap_post_raw_blocking = post_raw
        out = asyncio.run(s.upload_document("report", PDF, None))

        self.assertEqual(out, {"itemId": item, "assetId": asset})
        self.assertEqual(calls[0][0], "cap")
        req = calls[0][2]
        self.assertEqual(req["asset_type"], "notecard")
        self.assertEqual(req["inventory_type"], "notecard")
        self.assertEqual(req["name"], "report")
        self.assertEqual(str(req["folder_id"]), bridge.ZERO_UUID_STR)
        self.assertEqual(calls[1], ("raw", "http://sim/up/1", PDF))

    def test_a_folder_is_passed_through(self):
        s = _session()
        folder = str(uuid.uuid4())
        seen = {}

        def post(cap, body):
            seen["req"] = llsd.parse_xml(body)
            return 200, llsd.format_xml({"uploader": "http://sim/up/1"})

        s._cap_post_blocking = post
        s._cap_post_raw_blocking = lambda url, data: (200, llsd.format_xml({"state": "complete"}))
        asyncio.run(s.upload_document("a.pdf", PDF, folder))
        self.assertEqual(str(seen["req"]["folder_id"]), folder)

    def test_the_sims_refusal_reaches_the_caller(self):
        s = _session()
        s._cap_post_blocking = lambda cap, body: (200, llsd.format_xml({"uploader": "http://sim/up/1"}))
        s._cap_post_raw_blocking = lambda url, data: (200, llsd.format_xml(
            {"state": "error", "error": {"message": "not a PDF, docx, xlsx, pptx, odt, ods or odp file"}}))
        with self.assertRaises(RuntimeError) as ctx:
            asyncio.run(s.upload_document("a.pdf", b"nope", None))
        self.assertIn("not a PDF", str(ctx.exception))

    def test_a_refused_first_step_reaches_the_caller(self):
        s = _session()
        s._cap_post_blocking = lambda cap, body: (200, llsd.format_xml(
            {"uploader": "", "state": "error", "error": {"message": "Uploader busy processing previous request"}}))
        with self.assertRaises(RuntimeError) as ctx:
            asyncio.run(s.upload_document("a.pdf", PDF, None))
        self.assertIn("busy", str(ctx.exception))

    def test_a_grid_without_the_capability(self):
        s = _session(url=None)
        with self.assertRaises(RuntimeError) as ctx:
            asyncio.run(s.upload_document("a.pdf", PDF, None))
        self.assertIn("no file-upload capability", str(ctx.exception))


class Route(unittest.TestCase):
    def setUp(self):
        bridge._UPLOAD_TOKENS.clear()

    def _post(self, token, body, length=None):
        w = FakeWriter()
        headers = {"content-length": str(len(body) if length is None else length)}
        path = "/upload_document?token=" + token + "&agent_id=x"
        asyncio.run(bridge.serve_upload_document(FakeReader(body), headers, w, path))
        return w.json()

    def test_a_good_upload(self):
        s = _session()
        uploaded = {}

        async def upload(name, data, folder):
            uploaded.update(name=name, data=data, folder=folder)
            return {"itemId": "item", "assetId": "asset"}
        s.upload_document = upload
        token = bridge._issue_upload_token(s, "report.pdf", None)

        status, out = self._post(token, PDF)
        self.assertEqual(status, "HTTP/1.1 200 OK")
        self.assertTrue(out["ok"])
        self.assertEqual(out["itemId"], "item")
        self.assertEqual(uploaded, {"name": "report.pdf", "data": PDF, "folder": None})

    def test_no_token_no_upload(self):
        status, out = self._post("bogus", PDF)
        self.assertEqual(status, "HTTP/1.1 403 Forbidden")
        self.assertFalse(out["ok"])

    def test_the_token_is_spent_even_when_the_file_is_wrong(self):
        token = bridge._issue_upload_token(_session(), "a.pdf", None)
        status, out = self._post(token, b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR")
        self.assertEqual(status, "HTTP/1.1 400 Bad Request")
        self.assertIn("not a PDF", out["message"])
        self.assertEqual(self._post(token, PDF)[0], "HTTP/1.1 403 Forbidden")

    def test_size_limits(self):
        token = bridge._issue_upload_token(_session(), "a.pdf", None)
        status, out = self._post(token, b"", length=0)
        self.assertEqual(status, "HTTP/1.1 400 Bad Request")
        token = bridge._issue_upload_token(_session(), "a.pdf", None)
        status, out = self._post(token, b"", length=bridge.MAX_DOCUMENT_BYTES + 1)
        self.assertEqual(status, "HTTP/1.1 400 Bad Request")

    def test_the_sims_failure_is_reported(self):
        s = _session()

        async def upload(name, data, folder):
            raise RuntimeError("Insufficient permissions to upload")
        s.upload_document = upload
        token = bridge._issue_upload_token(s, "a.pdf", None)
        status, out = self._post(token, PDF)
        self.assertEqual(status, "HTTP/1.1 502 Bad Gateway")
        self.assertIn("Insufficient", out["message"])


class BeginCommand(unittest.TestCase):
    def setUp(self):
        bridge._UPLOAD_TOKENS.clear()

    def _begin(self, **cmd):
        s = _session()
        asyncio.run(bridge.dispatch(s, {"type": "upload_document_begin", **cmd}))
        return s, s.sent[-1]

    def test_ready_message_carries_a_token(self):
        s, msg = self._begin(name=" report.pdf ", size=1234, folderId=None)
        self.assertEqual(msg["type"], "upload_document_ready")
        self.assertTrue(msg["ok"])
        self.assertEqual(msg["name"], "report.pdf")
        entry = bridge._UPLOAD_TOKENS[msg["token"]]
        self.assertIs(entry[0], s)
        self.assertEqual(entry[1:3], ("report.pdf", None))

    def test_a_valid_folder_is_kept_and_a_bad_one_dropped(self):
        folder = str(uuid.uuid4())
        _, msg = self._begin(name="a.pdf", size=10, folderId=folder)
        self.assertEqual(bridge._UPLOAD_TOKENS[msg["token"]][2], folder)
        _, msg = self._begin(name="a.pdf", size=10, folderId="not-a-uuid")
        self.assertIsNone(bridge._UPLOAD_TOKENS[msg["token"]][2])

    def test_bad_requests_get_no_token(self):
        for cmd in ({"name": "a.pdf", "size": 0}, {"name": "a.pdf", "size": bridge.MAX_DOCUMENT_BYTES + 1},
                    {"name": "", "size": 5}, {"name": "a.pdf", "size": "5"}, {"name": "a.pdf", "size": True},
                    {"size": 5}):
            _, msg = self._begin(**cmd)
            self.assertFalse(msg["ok"], cmd)
            self.assertNotIn("token", msg)
        self.assertEqual(len(bridge._UPLOAD_TOKENS), 0)


if __name__ == "__main__":
    unittest.main()
