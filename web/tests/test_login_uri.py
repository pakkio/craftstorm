"""The login URI may be typed without a scheme ("craft.edu3d.it:9203"): urlsplit would read the host as the scheme and
leave no hostname, which used to surface as "expected string or bytes-like object, got 'NoneType'"."""
import os
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import bridge

REPLY = (b'<?xml version="1.0"?><methodResponse><params><param><value><struct>'
         b'<member><name>login</name><value><string>false</string></value></member>'
         b'</struct></value></param></params></methodResponse>')


class FakeConnection:
    made = []

    def __init__(self, host, port, timeout=None):
        FakeConnection.made.append((type(self).__name__, host, port))

    def request(self, method, path, body=None, headers=None):
        FakeConnection.last_path = path

    def getresponse(self):
        class R:
            def read(self_inner):
                return REPLY
        return R()

    def close(self):
        pass


class FakeHttps(FakeConnection):
    pass


def _session():
    return bridge.Session.__new__(bridge.Session)


class LoginUri(unittest.TestCase):
    def setUp(self):
        FakeConnection.made = []

    def _login(self, uri):
        with mock.patch.object(bridge.http.client, "HTTPConnection", FakeConnection), \
             mock.patch.object(bridge.http.client, "HTTPSConnection", FakeHttps):
            return _session().xmlrpc_login(uri, "A", "B", "pw")

    def test_a_host_and_port_without_a_scheme_is_http(self):
        self.assertEqual(self._login("craft.edu3d.it:9203")["login"], "false")
        self.assertEqual(FakeConnection.made, [("FakeConnection", "craft.edu3d.it", 9203)])

    def test_a_plain_host_goes_to_port_80(self):
        self._login("craft.edu3d.it")
        self.assertEqual(FakeConnection.made, [("FakeConnection", "craft.edu3d.it", 80)])

    def test_surrounding_spaces_are_ignored(self):
        self._login("  http://craft.edu3d.it:9203/  ")
        self.assertEqual(FakeConnection.made, [("FakeConnection", "craft.edu3d.it", 9203)])

    def test_https_is_kept(self):
        self._login("https://grid.example.org/")
        self.assertEqual(FakeConnection.made, [("FakeHttps", "grid.example.org", 443)])

    def test_nothing_at_all_is_a_clear_error(self):
        for bad in ("", "   ", "http://"):
            with self.assertRaises(ValueError, msg=repr(bad)):
                self._login(bad)


if __name__ == "__main__":
    unittest.main()
