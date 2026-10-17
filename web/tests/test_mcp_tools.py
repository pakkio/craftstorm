"""Unit tests for the bridge MCP tool catalog (POST /mcp).

Stdlib unittest only (no pytest on this box). Run from web/ as:
    python3 -m unittest discover -s tests -p 'test_*.py' -v
"""
import asyncio
import json
import sys
import os
import unittest
from types import SimpleNamespace

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import bridge


def make_session(**overrides):
    """Logged-in fake session recording action calls."""
    calls = []
    base = {
        "alive": True,
        "agent_id": "11111111-2222-3333-4444-555555555555",
        "objects": {
            7: {"localId": 7, "fullId": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
                "name": "Cube", "shape": "box", "pos": [10.0, 20.0, 30.0],
                "isAvatar": False, "omega": [0.0, 0.0, 1.5],
                "textureAnim": {"mode": 1, "face": -1, "sizeX": 1, "sizeY": 1,
                                "start": 0.0, "length": 0.0, "rate": 1.0}},
            9: {"localId": 9, "fullId": "99999999-8888-7777-6666-555555555555",
                "name": "Syra", "pos": [11.0, 21.0, 25.0], "isAvatar": True},
        },
        "region_size": [256, 256],
        "region_handle": 12345,
        "avatar_anims": {
            "99999999-8888-7777-6666-555555555555": [
                ("cccccccc-dddd-eeee-ffff-000000000010", 3)],
        },
        "object_anims": {
            "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee": [
                ("cccccccc-dddd-eeee-ffff-000000000011", 1)],
        },
    }

    async def send_teleport_local(x, y, z):
        calls.append(("teleport", x, y, z))

    async def send_touch(local_id):
        calls.append(("touch", local_id))

    async def send_sit(full_id):
        calls.append(("sit", full_id))

    async def send_stand():
        calls.append(("stand",))

    async def wait_object_properties(full_id, timeout=10.0):
        calls.append(("props", full_id, timeout))
        return {"fullId": full_id, "name": "Name", "desc": "Desc"}

    base.update({
        "send_teleport_local": send_teleport_local,
        "send_touch": send_touch,
        "send_sit": send_sit,
        "send_stand": send_stand,
        "wait_object_properties": wait_object_properties,
        "_calls": calls,
    })
    base.update(overrides)
    return SimpleNamespace(**base)


class ToolDefsTest(unittest.TestCase):
    def test_catalog_has_all_tools_with_schemas(self):
        defs = {d["name"]: d for d in bridge._mcp_tool_defs()}
        for name in ("bridge_status", "agent_info", "scene_summary", "list_objects",
                     "send_chat", "send_im", "object_details", "teleport_to",
                     "touch_object", "sit_on", "stand_up", "object_properties",
                     "list_animations", "anim_clip_info"):
            self.assertIn(name, defs, f"missing tool {name}")
            self.assertIn("description", defs[name])
            self.assertIn("inputSchema", defs[name])
        for name in ("object_details", "teleport_to", "sit_on", "object_properties",
                     "anim_clip_info"):
            self.assertIn("required", defs[name]["inputSchema"])

    def test_unknown_tool_errors(self):
        text, is_error = asyncio.run(bridge._mcp_call_tool("nope", {}))
        self.assertTrue(is_error)
        self.assertIn("unknown tool", text)


class LoggedOutTest(unittest.TestCase):
    def test_action_tools_refuse_when_logged_out(self):
        old = bridge.LAST_LOGGED_IN_SESSION
        bridge.LAST_LOGGED_IN_SESSION = None
        try:
            for name, args in (
                ("object_details", {"localId": 7}),
                ("teleport_to", {"x": 1, "y": 2, "z": 3}),
                ("touch_object", {"localId": 7}),
                ("sit_on", {"fullId": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"}),
                ("stand_up", {}),
                ("object_properties", {"fullId": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"}),
                ("list_animations", {}),
            ):
                text, is_error = asyncio.run(bridge._mcp_call_tool(name, args))
                self.assertTrue(is_error, name)
                self.assertIn("not logged in", text, name)
        finally:
            bridge.LAST_LOGGED_IN_SESSION = old


class ObjectDetailsTest(unittest.TestCase):
    def test_round_trips_cached_entry(self):
        old = bridge.LAST_LOGGED_IN_SESSION
        bridge.LAST_LOGGED_IN_SESSION = make_session()
        try:
            text, is_error = asyncio.run(bridge._mcp_call_tool("object_details", {"localId": 7}))
            self.assertFalse(is_error, text)
            body = json.loads(text)
            self.assertEqual(body["localId"], 7)
            self.assertEqual(body["object"]["name"], "Cube")
            self.assertEqual(body["object"]["pos"], [10.0, 20.0, 30.0])
        finally:
            bridge.LAST_LOGGED_IN_SESSION = old

    def test_unknown_and_bad_ids(self):
        old = bridge.LAST_LOGGED_IN_SESSION
        bridge.LAST_LOGGED_IN_SESSION = make_session()
        try:
            for args in ({"localId": 4242}, {"localId": "abc"}, {}):
                _, is_error = asyncio.run(bridge._mcp_call_tool("object_details", args))
                self.assertTrue(is_error, args)
        finally:
            bridge.LAST_LOGGED_IN_SESSION = old


class TeleportToTest(unittest.TestCase):
    def test_sends_clamped_position(self):
        old = bridge.LAST_LOGGED_IN_SESSION
        s = make_session()
        bridge.LAST_LOGGED_IN_SESSION = s
        try:
            text, is_error = asyncio.run(
                bridge._mcp_call_tool("teleport_to", {"x": 9000, "y": -5, "z": 30}))
            self.assertFalse(is_error, text)
            body = json.loads(text)
            self.assertTrue(body["teleported"])
            # Clamped to region borders like the browser /tp path.
            self.assertEqual(body["pos"], [255.5, 0.5, 30.0])
            self.assertEqual(s._calls, [("teleport", 255.5, 0.5, 30.0)])
        finally:
            bridge.LAST_LOGGED_IN_SESSION = old

    def test_bad_coords_and_missing_handle(self):
        old = bridge.LAST_LOGGED_IN_SESSION
        try:
            bridge.LAST_LOGGED_IN_SESSION = make_session()
            _, is_error = asyncio.run(bridge._mcp_call_tool("teleport_to", {"x": "a", "y": 2, "z": 3}))
            self.assertTrue(is_error)
            bridge.LAST_LOGGED_IN_SESSION = make_session(region_handle=0)
            text, is_error = asyncio.run(bridge._mcp_call_tool("teleport_to", {"x": 1, "y": 2, "z": 3}))
            self.assertTrue(is_error)
            self.assertIn("region handle", text)
        finally:
            bridge.LAST_LOGGED_IN_SESSION = old


class TouchTest(unittest.TestCase):
    def test_by_local_id_and_full_id(self):
        old = bridge.LAST_LOGGED_IN_SESSION
        s = make_session()
        bridge.LAST_LOGGED_IN_SESSION = s
        try:
            text, is_error = asyncio.run(bridge._mcp_call_tool("touch_object", {"localId": 7}))
            self.assertFalse(is_error, text)
            self.assertEqual(json.loads(text)["localId"], 7)
            text, is_error = asyncio.run(bridge._mcp_call_tool(
                "touch_object", {"fullId": "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE"}))
            self.assertFalse(is_error, text)
            self.assertEqual(s._calls, [("touch", 7), ("touch", 7)])
            _, is_error = asyncio.run(bridge._mcp_call_tool("touch_object", {"localId": 4242}))
            self.assertTrue(is_error)
            _, is_error = asyncio.run(bridge._mcp_call_tool("touch_object", {}))
            self.assertTrue(is_error)
        finally:
            bridge.LAST_LOGGED_IN_SESSION = old


class SitStandTest(unittest.TestCase):
    def test_sit_validates_uuid_and_stands(self):
        old = bridge.LAST_LOGGED_IN_SESSION
        s = make_session()
        bridge.LAST_LOGGED_IN_SESSION = s
        try:
            text, is_error = asyncio.run(bridge._mcp_call_tool(
                "sit_on", {"fullId": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"}))
            self.assertFalse(is_error, text)
            text, is_error = asyncio.run(bridge._mcp_call_tool("stand_up", {}))
            self.assertFalse(is_error, text)
            self.assertEqual(s._calls, [("sit", "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"), ("stand",)])
            _, is_error = asyncio.run(bridge._mcp_call_tool("sit_on", {"fullId": "not-a-uuid"}))
            self.assertTrue(is_error)
        finally:
            bridge.LAST_LOGGED_IN_SESSION = old


class ObjectPropertiesToolTest(unittest.TestCase):
    def test_returns_sim_reply(self):
        old = bridge.LAST_LOGGED_IN_SESSION
        s = make_session()
        bridge.LAST_LOGGED_IN_SESSION = s
        try:
            text, is_error = asyncio.run(bridge._mcp_call_tool(
                "object_properties", {"fullId": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"}))
            self.assertFalse(is_error, text)
            self.assertEqual(json.loads(text)["name"], "Name")
            _, is_error = asyncio.run(bridge._mcp_call_tool(
                "object_properties", {"fullId": "bogus"}))
            self.assertTrue(is_error)
        finally:
            bridge.LAST_LOGGED_IN_SESSION = old

    def test_timeout_surfaces_as_error(self):
        async def never(full_id, timeout=10.0):
            raise asyncio.TimeoutError()

        old = bridge.LAST_LOGGED_IN_SESSION
        s = make_session(wait_object_properties=never)
        bridge.LAST_LOGGED_IN_SESSION = s
        try:
            text, is_error = asyncio.run(bridge._mcp_call_tool(
                "object_properties", {"fullId": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"}))
            self.assertTrue(is_error)
            self.assertIn("timed out", text)
        finally:
            bridge.LAST_LOGGED_IN_SESSION = old


class PropWaiterTest(unittest.IsolatedAsyncioTestCase):
    async def test_resolve_delivers_and_cleans_up(self):
        s = SimpleNamespace(_prop_waiters={})
        loop = asyncio.get_event_loop()
        f1, f2 = loop.create_future(), loop.create_future()
        s._prop_waiters["abc"] = [f1, f2]
        bridge._resolve_prop_waiters(s, "ABC", {"name": "N"})
        self.assertEqual(await f1, {"name": "N"})
        self.assertEqual(await f2, {"name": "N"})
        self.assertNotIn("abc", s._prop_waiters)
        # Unknown id and broken session never raise.
        bridge._resolve_prop_waiters(s, "zzz", {})
        bridge._resolve_prop_waiters(object(), "abc", {})

    async def test_wait_success_through_fake_sender(self):
        async def fake_send(full_id):
            bridge._resolve_prop_waiters(s, full_id, {"fullId": full_id, "name": "Hit"})

        s = SimpleNamespace(_prop_waiters={}, send_request_object_properties=fake_send)
        props = await bridge.Session.wait_object_properties(s, "AbC", timeout=5.0)
        self.assertEqual(props["name"], "Hit")
        self.assertEqual(s._prop_waiters, {})

    async def test_wait_timeout_cleans_up(self):
        async def quiet_send(full_id):
            return None

        s = SimpleNamespace(_prop_waiters={}, send_request_object_properties=quiet_send)
        with self.assertRaises(asyncio.TimeoutError):
            await bridge.Session.wait_object_properties(s, "abc", timeout=0.05)
        self.assertEqual(s._prop_waiters, {})


class AnimFlagHelperTest(unittest.TestCase):
    def test_spinning(self):
        self.assertTrue(bridge._mcp_is_spinning({"omega": [0, 0, 1.5]}))
        self.assertFalse(bridge._mcp_is_spinning({"omega": [0.0, 0.0, 0.0]}))
        self.assertFalse(bridge._mcp_is_spinning({}))
        self.assertFalse(bridge._mcp_is_spinning({"omega": "bogus"}))
        self.assertFalse(bridge._mcp_is_spinning({"omega": None}))

    def test_tex_animated(self):
        self.assertTrue(bridge._mcp_is_tex_animated({"textureAnim": {"mode": 1, "rate": 2.0}}))
        self.assertFalse(bridge._mcp_is_tex_animated({"textureAnim": {"mode": 0, "rate": 1.0}}))
        self.assertFalse(bridge._mcp_is_tex_animated({"textureAnim": {"mode": 1, "rate": 0.0}}))
        self.assertFalse(bridge._mcp_is_tex_animated({}))
        self.assertFalse(bridge._mcp_is_tex_animated({"textureAnim": None}))


class ListObjectsFlagsTest(unittest.TestCase):
    def test_animation_flags_present(self):
        old = bridge.LAST_LOGGED_IN_SESSION
        bridge.LAST_LOGGED_IN_SESSION = make_session()
        try:
            text, is_error = asyncio.run(bridge._mcp_call_tool("list_objects", {}))
            self.assertFalse(is_error, text)
            by_id = {o["localId"]: o for o in json.loads(text)["objects"]}
            self.assertTrue(by_id[7]["spinning"])
            self.assertTrue(by_id[7]["texAnim"])
            self.assertEqual(by_id[7]["playingAnims"], 1)
            self.assertFalse(by_id[9]["spinning"])
            self.assertFalse(by_id[9]["texAnim"])
            self.assertEqual(by_id[9]["playingAnims"], 1)
        finally:
            bridge.LAST_LOGGED_IN_SESSION = old

    def test_max_scale_filters_by_largest_axis(self):
        # A scene search by name only works once something has been
        # touched/selected (see list_objects's own tool description) -- most
        # objects never have a name, so finding an unclicked small object
        # (an animesh critter, a decoration) has to go by size instead.
        objects = {
            1: {"localId": 1, "fullId": "a", "shape": "mesh", "pos": [0, 0, 0],
                "isAvatar": False, "scale": [0.3, 0.2, 0.15]},   # small
            2: {"localId": 2, "fullId": "b", "shape": "box", "pos": [0, 0, 0],
                "isAvatar": False, "scale": [5.0, 5.0, 3.0]},    # large
            3: {"localId": 3, "fullId": "c", "shape": "sculpt", "pos": [0, 0, 0],
                "isAvatar": False},                              # no scale at all
        }
        old = bridge.LAST_LOGGED_IN_SESSION
        bridge.LAST_LOGGED_IN_SESSION = make_session(objects=objects)
        try:
            text, is_error = asyncio.run(bridge._mcp_call_tool("list_objects", {"max_scale": 1.0}))
            self.assertFalse(is_error, text)
            ids = {o["localId"] for o in json.loads(text)["objects"]}
            self.assertEqual(ids, {1})
        finally:
            bridge.LAST_LOGGED_IN_SESSION = old


class ListAnimationsTest(unittest.TestCase):
    def test_all_targets(self):
        old = bridge.LAST_LOGGED_IN_SESSION
        bridge.LAST_LOGGED_IN_SESSION = make_session()
        try:
            text, is_error = asyncio.run(bridge._mcp_call_tool("list_animations", {}))
            self.assertFalse(is_error, text)
            body = json.loads(text)
            self.assertEqual(body["count"], 2)
            by_full = {t["fullId"]: t for t in body["targets"]}
            av = by_full["99999999-8888-7777-6666-555555555555"]
            self.assertTrue(av["isAvatar"])
            self.assertEqual(av["localId"], 9)
            self.assertEqual(av["anims"], [{"id": "cccccccc-dddd-eeee-ffff-000000000010", "seq": 3}])
            ob = by_full["aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"]
            self.assertFalse(ob["isAvatar"])
            self.assertEqual(ob["localId"], 7)
        finally:
            bridge.LAST_LOGGED_IN_SESSION = old

    def test_single_idle_and_unknown(self):
        old = bridge.LAST_LOGGED_IN_SESSION
        s = make_session(object_anims={})
        bridge.LAST_LOGGED_IN_SESSION = s
        try:
            text, is_error = asyncio.run(bridge._mcp_call_tool(
                "list_animations", {"fullId": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"}))
            self.assertFalse(is_error, text)
            self.assertEqual(json.loads(text)["anims"], [])
            _, is_error = asyncio.run(bridge._mcp_call_tool(
                "list_animations", {"fullId": "00000000-0000-0000-0000-000000000000"}))
            self.assertTrue(is_error)
        finally:
            bridge.LAST_LOGGED_IN_SESSION = old


class AnimClipInfoTest(unittest.TestCase):
    CLIP_ID = "cccccccc-dddd-eeee-ffff-000000000020"

    def test_cached_clip_metadata(self):
        bridge.ANIM_CLIP_CACHE[self.CLIP_ID] = {
            "duration": 2.5, "loop": True, "loopIn": 0.0, "loopOut": 2.5,
            "priority": 4,
            "joints": {
                "mHead": {"pr": 4, "r": [[0.0, 0, 0, 0, 1], [1.0, 0, 0, 0, 1]]},
                "mPelvis": {"pr": 4, "p": [[0.0, 0, 0.9, 0]]},
            },
        }
        try:
            text, is_error = asyncio.run(
                bridge._mcp_call_tool("anim_clip_info", {"animId": self.CLIP_ID}))
            self.assertFalse(is_error, text)
            body = json.loads(text)
            self.assertTrue(body["cached"])
            self.assertEqual(body["duration"], 2.5)
            self.assertTrue(body["loop"])
            self.assertEqual(body["jointCount"], 2)
            self.assertEqual(body["joints"], ["mHead", "mPelvis"])
            self.assertEqual(body["rotKeys"], 2)
            self.assertEqual(body["posKeys"], 1)
        finally:
            bridge.ANIM_CLIP_CACHE.pop(self.CLIP_ID, None)

    def test_bad_and_uncached_ids(self):
        _, is_error = asyncio.run(bridge._mcp_call_tool("anim_clip_info", {"animId": "bogus"}))
        self.assertTrue(is_error)
        text, is_error = asyncio.run(bridge._mcp_call_tool(
            "anim_clip_info", {"animId": "cccccccc-dddd-eeee-ffff-000000000099"}))
        self.assertTrue(is_error)
        self.assertIn("not cached", text)

    def test_works_logged_out(self):
        old = bridge.LAST_LOGGED_IN_SESSION
        bridge.LAST_LOGGED_IN_SESSION = None
        bridge.ANIM_CLIP_CACHE[self.CLIP_ID] = {"duration": 1.0, "loop": False,
                                                "joints": {"mHead": {"pr": 1, "r": []}}}
        try:
            text, is_error = asyncio.run(
                bridge._mcp_call_tool("anim_clip_info", {"animId": self.CLIP_ID}))
            self.assertFalse(is_error, text)
        finally:
            bridge.ANIM_CLIP_CACHE.pop(self.CLIP_ID, None)
            bridge.LAST_LOGGED_IN_SESSION = old


if __name__ == "__main__":
    unittest.main()


class ClearCacheToolTest(unittest.TestCase):
    def test_clears_disk_and_memory_caches_without_error(self):
        """The tool used to name a memory cache that does not exist, so it failed
        after deleting the disk caches and left the others populated."""
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            saved = (bridge.TEXTURE_CACHE_DIR, bridge.MESH_CACHE_DIR, bridge.OBJECT_CACHE_DIR, bridge.ANIM_CACHE_DIR,
                     bridge.LAST_LOGGED_IN_SESSION)
            dirs = [os.path.join(d, n) for n in ("t", "m", "o", "a")]
            for p in dirs:
                os.makedirs(p)
            (bridge.TEXTURE_CACHE_DIR, bridge.MESH_CACHE_DIR, bridge.OBJECT_CACHE_DIR, bridge.ANIM_CACHE_DIR) = dirs
            bridge.LAST_LOGGED_IN_SESSION = None
            bridge.MESH_JSON_CACHE["m"] = b"x"
            bridge.MESH_GZ_CACHE["m"] = b"x"
            bridge.ANIM_CLIP_CACHE["a"] = {}
            try:
                text, is_error = asyncio.run(bridge._mcp_call_tool("clear_cache", {}))
                self.assertFalse(is_error, text)
                self.assertFalse(bridge.MESH_JSON_CACHE or bridge.MESH_GZ_CACHE or bridge.ANIM_CLIP_CACHE)
                self.assertFalse(any(os.path.exists(p) for p in dirs))
            finally:
                (bridge.TEXTURE_CACHE_DIR, bridge.MESH_CACHE_DIR, bridge.OBJECT_CACHE_DIR, bridge.ANIM_CACHE_DIR,
                 bridge.LAST_LOGGED_IN_SESSION) = saved
