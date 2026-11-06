"""Opening a document kept in inventory: the notecard header the grid adds is stripped, the format is told
apart by content, and the file is served on a short-lived link that cannot run script in the bridge's origin."""
import asyncio
import io
import os
import sys
import time
import unittest
import uuid
import zipfile
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import bridge

PDF = b"%PDF-1.7\n1 0 obj\n<<>>\nendobj\n"


def _zip(entries):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for name, content in entries.items():
            z.writestr(name, content)
    return buf.getvalue()


def _wrapped(data):
    """What the grid's ViewerAsset handler returns for a notecard whose bytes are not a notecard."""
    return (b"Linden text version 2\n{\nLLEmbeddedItems version 1\n{\ncount 0\n}\nText length "
            + str(len(data)).encode() + b"\n" + data + b"}")


DOCX_FILE = _zip({"[Content_Types].xml": "<Types/>", "word/document.xml": "<w:document/>"})
XLSX_FILE = _zip({"[Content_Types].xml": "<Types/>", "xl/workbook.xml": "<workbook/>"})
PPTX_FILE = _zip({"[Content_Types].xml": "<Types/>", "ppt/presentation.xml": "<p/>"})
ODS_FILE = _zip({"mimetype": "application/vnd.oasis.opendocument.spreadsheet", "content.xml": "<x/>"})
PNG = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR"


def _session():
    s = bridge.Session.__new__(bridge.Session)
    s.agent_id = str(uuid.uuid4())
    s.viewer_asset_url = "http://sim/cap/viewer"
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


class UnwrapAndSniff(unittest.TestCase):
    def test_the_notecard_header_is_stripped_exactly(self):
        for data in (PDF, DOCX_FILE, bytes(range(256)) * 3, b"x}", b"}{}"):
            self.assertEqual(bridge._unwrap_notecard(_wrapped(data)), data)

    def test_data_that_is_not_wrapped_is_left_alone(self):
        self.assertEqual(bridge._unwrap_notecard(PDF), PDF)
        self.assertEqual(bridge._unwrap_notecard(b""), b"")
        broken = b"Linden text version 2\n{\nText length 999\nshort"
        self.assertEqual(bridge._unwrap_notecard(broken), broken, "a length beyond the data is not trusted")

    def test_each_format_is_told_apart_by_content(self):
        self.assertEqual(bridge._sniff_document(PDF), ("PDF", "application/pdf"))
        self.assertEqual(bridge._sniff_document(DOCX_FILE)[0], "Word document")
        self.assertEqual(bridge._sniff_document(XLSX_FILE)[0], "Excel workbook")
        self.assertEqual(bridge._sniff_document(PPTX_FILE)[0], "PowerPoint presentation")
        self.assertEqual(bridge._sniff_document(ODS_FILE),
                         ("OpenDocument spreadsheet", "application/vnd.oasis.opendocument.spreadsheet"))
        self.assertEqual(bridge._sniff_document(b"hello\nworld"), ("Text file", "text/plain; charset=utf-8"))

    def test_other_data_is_not_a_document(self):
        self.assertIsNone(bridge._sniff_document(b""))
        self.assertIsNone(bridge._sniff_document(PNG))
        self.assertIsNone(bridge._sniff_document(_zip({"readme.txt": "hi"})))
        self.assertIsNone(bridge._sniff_document(b"PK\x03\x04 but not a zip"))

    def test_html_is_never_served_as_html(self):
        found = bridge._sniff_document(b"<html><script>alert(1)</script></html>")
        self.assertEqual(found[1], "text/plain; charset=utf-8")


class DownloadLinks(unittest.TestCase):
    def setUp(self):
        bridge._DOWNLOADS.clear()

    def _get(self, token, extra=""):
        w = FakeWriter()
        asyncio.run(bridge.serve_inv_document(w, "/inv_document?token=" + token + "&agent_id=x" + extra))
        head, _, body = w.buf.partition(b"\r\n\r\n")
        lines = head.decode().split("\r\n")
        headers = {}
        for line in lines[1:]:
            key, _, value = line.partition(": ")
            headers[key.lower()] = value
        return lines[0], headers, body

    def test_a_pdf_opens_inline_and_can_be_forced_to_download(self):
        token = bridge._issue_download_token(_session(), "report.pdf", "application/pdf", PDF)
        status, headers, body = self._get(token)
        self.assertEqual(status, "HTTP/1.1 200 OK")
        self.assertEqual(body, PDF)
        self.assertEqual(headers["content-type"], "application/pdf")
        self.assertTrue(headers["content-disposition"].startswith("inline"))
        self.assertEqual(headers["x-content-type-options"], "nosniff")
        self.assertNotIn("content-security-policy", headers, "Chrome will not start its PDF viewer under sandbox")
        self.assertTrue(self._get(token, "&download=1")[1]["content-disposition"].startswith("attachment"))

    def test_other_formats_always_download_and_are_sandboxed(self):
        token = bridge._issue_download_token(_session(), "plan.docx", "application/x-docx", DOCX_FILE)
        headers = self._get(token)[1]
        self.assertTrue(headers["content-disposition"].startswith("attachment"))
        self.assertEqual(headers["content-security-policy"], "sandbox")

    def test_a_link_can_be_fetched_again_until_it_expires(self):
        token = bridge._issue_download_token(_session(), "report.pdf", "application/pdf", PDF)
        self.assertEqual(self._get(token)[0], "HTTP/1.1 200 OK")
        self.assertEqual(self._get(token)[0], "HTTP/1.1 200 OK", "a PDF viewer asks more than once")
        later = time.monotonic() + bridge.DOCUMENT_DOWNLOAD_TTL + 1
        with mock.patch.object(bridge.time, "monotonic", return_value=later):
            self.assertEqual(self._get(token)[0], "HTTP/1.1 404 Not Found")
        self.assertEqual(self._get("nope")[0], "HTTP/1.1 404 Not Found")

    def test_the_store_is_bounded(self):
        tokens = [bridge._issue_download_token(_session(), "f%d.pdf" % i, "application/pdf", PDF)
                  for i in range(bridge.DOCUMENT_DOWNLOAD_MAX + 5)]
        self.assertEqual(len(bridge._DOWNLOADS), bridge.DOCUMENT_DOWNLOAD_MAX)
        self.assertNotIn(tokens[0], bridge._DOWNLOADS, "the oldest go first")
        self.assertIn(tokens[-1], bridge._DOWNLOADS)

    def test_awkward_names_cannot_break_the_header(self):
        header = bridge._content_disposition('evil"\r\nX-Injected: 1/../name.pdf', False)
        self.assertNotIn("\r", header)
        self.assertNotIn("\n", header)
        self.assertEqual(header.count('"'), 2)


class OpenFromInventory(unittest.TestCase):
    def setUp(self):
        bridge._DOWNLOADS.clear()

    def _open(self, status, body, item=None):
        s = _session()
        s.inv_items = {"item1": item if item is not None else {"asset_id": str(uuid.uuid4()), "name": "report.pdf"}}
        calls = []

        def get(param, asset_id):
            calls.append((param, asset_id))
            return status, body
        s._viewer_asset_get_blocking = get
        asyncio.run(s.inv_document("item1"))
        return s.sent[-1], calls

    def test_a_pdf_is_fetched_unwrapped_and_linked(self):
        msg, calls = self._open(200, _wrapped(PDF))
        self.assertEqual(calls[0][0], "notecard_id")
        self.assertTrue(msg["ok"], msg)
        self.assertEqual(msg["label"], "PDF")
        self.assertEqual(msg["size"], len(PDF))
        self.assertEqual(bridge._DOWNLOADS[msg["token"]][3], PDF, "the link serves the original bytes")

    def test_a_word_file_is_served_with_its_own_type(self):
        msg, _ = self._open(200, _wrapped(DOCX_FILE), {"asset_id": str(uuid.uuid4()), "name": "plan.docx"})
        self.assertTrue(msg["ok"])
        self.assertEqual(msg["label"], "Word document")
        self.assertIn("wordprocessingml", msg["mime"])

    def test_an_ordinary_notecard_named_like_a_document_is_refused(self):
        msg, _ = self._open(200, _wrapped(PNG))
        self.assertFalse(msg["ok"])
        self.assertIn("not a PDF", msg["message"])

    def test_the_grids_refusal_is_reported(self):
        msg, _ = self._open(403, b"")
        self.assertFalse(msg["ok"])
        self.assertIn("not allowed", msg["message"])

    def test_an_unknown_item_and_a_hidden_asset(self):
        s = _session()
        s.inv_items = {}
        asyncio.run(s.inv_document("missing"))
        self.assertFalse(s.sent[-1]["ok"])
        msg, _ = self._open(200, b"", {"asset_id": bridge.ZERO_UUID_STR, "name": "x.pdf"})
        self.assertIn("does not reveal", msg["message"])

    def test_the_websocket_command(self):
        s = _session()
        got = []

        async def inv_document(item_id):
            got.append(item_id)
        s.inv_document = inv_document
        asyncio.run(bridge.dispatch(s, {"type": "inv_document", "itemId": "abc"}))
        asyncio.run(bridge.dispatch(s, {"type": "inv_document"}))
        self.assertEqual(got, ["abc"])


if __name__ == "__main__":
    unittest.main()
