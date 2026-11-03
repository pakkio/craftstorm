"""SimulatorFeatures: LLSD -> JSON conversion and the sim_features browser message."""
import asyncio
import datetime
import json
import os
import sys
import unittest
import uuid
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import bridge


class LlsdToJsonable(unittest.TestCase):
    def test_scalars_and_containers(self):
        out = bridge._llsd_to_jsonable({"a": 1, "b": [True, "x", 1.5], "c": {"d": None}})
        self.assertEqual(out, {"a": 1, "b": [True, "x", 1.5], "c": {"d": None}})
        json.dumps(out)

    def test_uuid_date_binary_become_strings(self):
        u = uuid.uuid4()
        d = datetime.datetime(2026, 11, 3, 12, 0, 0)
        out = bridge._llsd_to_jsonable({"u": u, "d": d, "b": b"\x00\x01\x02"})
        self.assertEqual(out["u"], str(u))
        self.assertEqual(out["d"], d.isoformat())
        self.assertEqual(out["b"], "<binary 3 bytes>")
        json.dumps(out)

    def test_non_finite_floats_are_dropped(self):
        out = bridge._llsd_to_jsonable({"n": float("nan"), "i": float("inf")})
        self.assertEqual(out, {"n": None, "i": None})
        json.dumps(out, allow_nan=False)

    def test_depth_and_size_are_capped(self):
        deep = cur = {}
        for _ in range(20):
            cur["x"] = {}
            cur = cur["x"]
        json.dumps(bridge._llsd_to_jsonable(deep))
        wide = {str(i): i for i in range(1000)}
        self.assertEqual(len(bridge._llsd_to_jsonable(wide)), 256)


class SendSimFeatures(unittest.TestCase):
    def _session(self):
        sent = []
        s = bridge.Session.__new__(bridge.Session)
        s.sim_features = None

        async def to_browser(obj):
            sent.append(obj)
        s.to_browser = to_browser
        return s, sent

    def test_features_are_forwarded_to_the_browser(self):
        s, sent = self._session()
        feats = {"MeshRezEnabled": True, "VoiceServerType": "webrtc"}
        with mock.patch.object(bridge.Session, "_fetch_sim_features_blocking", return_value=feats):
            asyncio.run(s._send_sim_features("http://sim/cap/x"))
        self.assertEqual(sent, [{"type": "sim_features", "features": feats}])
        self.assertEqual(s.sim_features, feats)

    def test_fetch_failure_is_logged_not_raised(self):
        s, sent = self._session()
        with mock.patch.object(bridge.Session, "_fetch_sim_features_blocking", side_effect=RuntimeError("boom")):
            asyncio.run(s._send_sim_features("http://sim/cap/x"))
        self.assertEqual(sent, [])
        self.assertIsNone(s.sim_features)

    def test_non_map_reply_is_ignored(self):
        s, sent = self._session()
        with mock.patch.object(bridge.Session, "_fetch_sim_features_blocking", return_value=["not", "a", "map"]):
            asyncio.run(s._send_sim_features("http://sim/cap/x"))
        self.assertEqual(sent, [])

    def test_cap_is_requested(self):
        self.assertIn("SimulatorFeatures", bridge.Session.CAPS_WANTED)


class StaticManifest(unittest.TestCase):
    def test_manifest_is_served_with_its_own_mime_type(self):
        class W:
            def __init__(self): self.out = b""
            def write(self, b): self.out += b
            async def drain(self): pass
        w = W()
        asyncio.run(bridge.serve_static("manifest.webmanifest", w))
        self.assertIn(b"200 OK", w.out)
        self.assertIn(b"Content-Type: application/manifest+json", w.out)
        body = w.out.split(b"\r\n\r\n", 1)[1]
        m = json.loads(body)
        self.assertEqual(m["short_name"], "CraftStorm")
        for icon in m["icons"]:
            self.assertTrue(os.path.isfile(os.path.join(bridge.WEB_DIR, icon["src"])), icon["src"])


if __name__ == "__main__":
    unittest.main()
