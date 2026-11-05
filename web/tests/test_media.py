"""Media on a prim: URL selection, YouTube embed rewrite, framing rules."""
import asyncio
import io
import os
import socket
import struct
import sys
import time
import types
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import bridge


class Headers:
    def __init__(self, **kv):
        self.kv = {k.replace("_", "-").lower(): v for k, v in kv.items()}

    def get(self, name, default=None):
        v = self.kv.get(name.lower())
        return v[0] if isinstance(v, list) else (v if v is not None else default)

    def get_all(self, name):
        v = self.kv.get(name.lower())
        return None if v is None else (v if isinstance(v, list) else [v])


class MediaTests(unittest.TestCase):
    def test_face_url_prefers_current_then_home_and_needs_http(self):
        f = bridge._media_face_url
        self.assertEqual(f({"current_url": "https://a/", "home_url": "https://b/"}), "https://a/")
        self.assertEqual(f({"current_url": "", "home_url": "https://b/"}), "https://b/")
        self.assertIsNone(f({"current_url": "about:blank"}))
        self.assertIsNone(f({"current_url": "javascript:alert(1)"}))
        self.assertIsNone(f(None))

    def test_youtube_links_become_embeds(self):
        e = bridge._media_embed_url
        self.assertEqual(e("https://www.youtube.com/watch?v=Z8VT5UQsr5E"), "https://www.youtube.com/embed/Z8VT5UQsr5E")
        self.assertEqual(e("https://www.youtube.com/watch?v=GzlpbZCE5xw&list=PLuEJLYPizPI1eITnztHh34A2Gvb-3ImBd&index=30"),
                         "https://www.youtube.com/embed/GzlpbZCE5xw?list=PLuEJLYPizPI1eITnztHh34A2Gvb-3ImBd")
        self.assertEqual(e("https://youtu.be/Z8VT5UQsr5E"), "https://www.youtube.com/embed/Z8VT5UQsr5E")
        self.assertEqual(e("https://it.wikipedia.org/wiki/Capraia_Isola"), "https://it.wikipedia.org/wiki/Capraia_Isola")
        self.assertEqual(e("https://www.youtube.com/watch?v=bad id"), "https://www.youtube.com/watch?v=bad id")

    def test_framing_rules(self):
        allow = bridge._headers_allow_framing
        self.assertTrue(allow(Headers(), "craft.edu3d.it"))
        self.assertFalse(allow(Headers(x_frame_options="SAMEORIGIN"), "craft.edu3d.it"))
        self.assertFalse(allow(Headers(x_frame_options="DENY"), "craft.edu3d.it"))
        # frame-ancestors overrides X-Frame-Options when present
        self.assertTrue(allow(Headers(x_frame_options="SAMEORIGIN",
                                      content_security_policy="default-src 'self'; frame-ancestors 'self' https://craft.edu3d.it"),
                              "craft.edu3d.it"))
        self.assertFalse(allow(Headers(content_security_policy="frame-ancestors 'self'"), "craft.edu3d.it"))
        self.assertTrue(allow(Headers(content_security_policy="frame-ancestors *"), "craft.edu3d.it"))


class DiskCacheMediaTests(unittest.TestCase):
    """A prim served from the disk cache gets no update from the sim, so the
    cache hit itself has to ask for its media."""

    def announce(self, disk_objects):
        session = types.SimpleNamespace(
            PACKET_YIELD_EVERY=100, CACHE_MISS_RETRY=30.0,
            objects={}, object_crcs={}, disk_objects=disk_objects,
            _cache_miss_sent={}, _cache_miss_queue=[], _cache_miss_task=None,
            _cache_dirty=False, _visibility_cells_dirty=False)
        noted = []
        session._note_object_media = noted.append
        session._cache_miss_loop = lambda: asyncio.sleep(0)
        data = bytes(10) + bytes([1]) + struct.pack("<III", 7, 1234, 0)
        asyncio.run(bridge.Session._handle_object_update_cached(session, data, 0))
        return session, noted

    def test_cache_hit_with_media_asks_for_it(self):
        obj = {"localId": 7, "fullId": "f", "mediaUrl": "x-mv:0000000001/x"}
        session, noted = self.announce({7: {"crc": 1234, "obj": obj}})
        self.assertIs(session.objects[7], obj)
        self.assertEqual(noted, [obj])

    def test_cache_hit_without_media_asks_nothing(self):
        _, noted = self.announce({7: {"crc": 1234, "obj": {"localId": 7}}})
        self.assertEqual(noted, [])

    def test_stale_crc_is_not_a_cache_hit(self):
        obj = {"localId": 7, "mediaUrl": "x-mv:1"}
        session, noted = self.announce({7: {"crc": 999, "obj": obj}})
        self.assertEqual(noted, [])
        self.assertNotIn(7, session.objects)


class SnapshotUrlTests(unittest.TestCase):
    def test_only_plain_web_urls_on_standard_ports(self):
        ok = bridge._media_snapshot_url_ok
        self.assertTrue(ok("https://www.craft-world.org/pages/en/events.php"))
        self.assertTrue(ok("http://example.com:80/"))
        for bad in ("file:///etc/passwd", "ftp://example.com/", "https://example.com:9200/",
                    "http://user:pw@example.com/", "https://example.com/a b", "--headless",
                    "javascript:alert(1)", "https://example.com/" + "x" * 3000, "", None):
            self.assertFalse(ok(bad), bad)

    def test_public_addresses_only(self):
        pub = bridge._ip_is_public
        self.assertTrue(pub("148.251.245.217"))
        self.assertTrue(pub("2a01:4f8:192:8241::2"))
        for bad in ("127.0.0.1", "10.0.0.1", "192.168.1.1", "169.254.169.254", "::1", "fe80::1%eth0",
                    "::ffff:127.0.0.1", "100.64.0.1", "224.0.0.1", "0.0.0.0", "not-an-ip"):
            self.assertFalse(pub(bad), bad)

    def test_a_name_with_any_private_address_is_refused(self):
        def infos(*ips):
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, 443)) for ip in ips]

        async def run():
            loop = asyncio.get_event_loop()

            async def mixed(*a, **k):
                return infos("8.8.8.8", "127.0.0.1")

            async def public(*a, **k):
                return infos("8.8.8.8")

            with mock.patch.object(loop, "getaddrinfo", mixed):
                self.assertEqual(await bridge._public_addresses("x.example", 443), [])
            with mock.patch.object(loop, "getaddrinfo", public):
                self.assertEqual(await bridge._public_addresses("x.example", 443), ["8.8.8.8"])
        asyncio.run(run())


class SnapshotProxyTests(unittest.TestCase):
    """The proxy is what keeps a hostile page away from this machine's services."""

    def exchange(self, request, resolve=None):
        async def run():
            hits = []

            async def service(reader, writer):
                hits.append(await reader.read(4096))
                writer.write(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
                await writer.drain()
                writer.close()

            server = await asyncio.start_server(service, "127.0.0.1", 0)
            port = server.sockets[0].getsockname()[1]
            patches = []
            if resolve:
                patches.append(mock.patch.object(bridge, "MEDIA_SNAPSHOT_PORTS", (port,)))
                patches.append(mock.patch.object(bridge, "_public_addresses", resolve))
            for p in patches:
                p.start()
            try:
                async with bridge._SnapshotProxy("site.example") as proxy:
                    r, w = await asyncio.open_connection("127.0.0.1", proxy.port)
                    w.write(request(port).encode())
                    await w.drain()
                    reply = await asyncio.wait_for(r.read(4096), 5)
                    w.close()
                    return reply, hits, proxy.main_host_connected
            finally:
                for p in patches:
                    p.stop()
                server.close()
        return asyncio.run(run())

    def test_connect_to_loopback_is_refused(self):
        reply, hits, connected = self.exchange(lambda p: f"CONNECT 127.0.0.1:{p} HTTP/1.1\r\n\r\n")
        self.assertIn(b"403", reply)
        self.assertEqual(hits, [])
        self.assertFalse(connected)

    def test_plain_http_to_loopback_is_refused(self):
        reply, hits, _ = self.exchange(lambda p: f"GET http://127.0.0.1:{p}/x HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
        self.assertIn(b"403", reply)
        self.assertEqual(hits, [])

    def test_other_ports_are_refused_even_on_public_hosts(self):
        reply, _, _ = self.exchange(lambda p: "CONNECT 8.8.8.8:9200 HTTP/1.1\r\n\r\n")
        self.assertIn(b"403", reply)

    def test_allowed_request_is_forwarded_in_origin_form_without_proxy_headers(self):
        async def resolve(host, port):
            return ["127.0.0.1"]
        reply, hits, connected = self.exchange(
            lambda p: (f"GET http://site.example:{p}/a?b=1 HTTP/1.1\r\nHost: site.example\r\n"
                       "Proxy-Connection: keep-alive\r\n\r\n"),
            resolve)
        self.assertIn(b"ok", reply)
        self.assertTrue(hits[0].startswith(b"GET /a?b=1 HTTP/1.1\r\n"))
        self.assertNotIn(b"Proxy-Connection", hits[0])
        self.assertIn(b"Connection: close", hits[0])
        self.assertTrue(connected)


class SnapshotServingTests(unittest.TestCase):
    def setUp(self):
        for store in (bridge._MEDIA_SNAPSHOT_SOURCES, bridge._MEDIA_SNAPSHOTS,
                      bridge._MEDIA_SNAPSHOT_FAILED, bridge._MEDIA_SNAPSHOT_TASKS):
            store.clear()
        bridge._MEDIA_SNAPSHOT_SEM = None   # a semaphore belongs to one event loop
        p = mock.patch.object(bridge, "_chromium_path", lambda: "/usr/bin/chromium")
        p.start()
        self.addCleanup(p.stop)

    class Writer:
        def __init__(self):
            self.data = b""

        def write(self, b):
            self.data += b

        async def drain(self):
            pass

    def serve(self, key):
        bridge._MEDIA_SNAPSHOT_SEM = None
        w = self.Writer()
        asyncio.run(bridge.serve_media_snapshot(key, w))
        return w.data

    def key(self, url="https://example.com/"):
        return bridge._media_snapshot_register(url, 1024, 1024)[len("/media-snapshot/"):]

    def test_only_registered_keys_are_served(self):
        with mock.patch.object(bridge, "_render_media_snapshot", side_effect=AssertionError("must not render")):
            self.assertIn(b"404", self.serve("0" * 32 + ".jpg"))
            self.assertIn(b"404", self.serve("../../etc/passwd"))

    def test_register_refuses_bad_urls_and_needs_a_browser(self):
        self.assertIsNone(bridge._media_snapshot_register("http://example.com:9200/"))
        with mock.patch.object(bridge, "_chromium_path", lambda: None):
            self.assertIsNone(bridge._media_snapshot_register("https://example.com/"))

    def test_first_request_waits_then_fresh_is_cached(self):
        key = self.key()
        render = mock.AsyncMock(return_value=b"JPEG")
        with mock.patch.object(bridge, "_render_media_snapshot", render):
            self.assertTrue(self.serve(key).endswith(b"JPEG"))
            self.assertTrue(self.serve(key).endswith(b"JPEG"))
        self.assertEqual(render.await_count, 1)

    def test_failure_answers_503_and_is_not_retried_at_once(self):
        key = self.key()
        render = mock.AsyncMock(side_effect=RuntimeError("boom"))
        with mock.patch.object(bridge, "_render_media_snapshot", render):
            self.assertIn(b"503", self.serve(key))
            self.assertIn(b"503", self.serve(key))
        self.assertEqual(render.await_count, 1)

    def test_stale_picture_is_served_while_a_new_one_renders(self):
        key = self.key()
        bridge._MEDIA_SNAPSHOTS[key] = (b"OLD", time.time() - bridge.MEDIA_SNAPSHOT_TTL - 1)
        started = []

        def start(k, source):
            started.append(k)
            return None

        with mock.patch.object(bridge, "_media_snapshot_start", start):
            self.assertTrue(self.serve(key).endswith(b"OLD"))
        self.assertEqual(started, [key])


class SnapshotImageTests(unittest.TestCase):
    def png(self, size, paint):
        image = bridge.Image.new("RGB", size, (255, 255, 255))
        if paint:
            image.putpixel((1, 1), (0, 0, 0))
        out = io.BytesIO()
        image.save(out, "PNG")
        return out.getvalue()

    def test_capture_becomes_a_jpeg_of_the_requested_size(self):
        jpeg = bridge._media_snapshot_to_jpeg(self.png((100, 80), True), 64, 64)
        self.assertEqual(bridge.Image.open(io.BytesIO(jpeg)).size, (64, 64))
        self.assertEqual(jpeg[:2], b"\xff\xd8")

    def test_blank_capture_is_a_failure_not_a_picture(self):
        with self.assertRaises(ValueError):
            bridge._media_snapshot_to_jpeg(self.png((100, 80), False), 64, 64)

    def test_browser_is_forced_through_the_proxy_including_loopback(self):
        args = bridge._media_snapshot_args("https://e.example/", 1024, 768, "/p", "/s.png", 4321)
        self.assertIn("--proxy-server=http://127.0.0.1:4321", args)
        self.assertIn("--proxy-bypass-list=<-loopback>", args)
        self.assertIn("--disable-quic", args)
        self.assertEqual(args[-1], "https://e.example/")


class ObjectMediaSnapshotFieldTests(unittest.TestCase):
    def fetch(self, frameable, snapshot="/media-snapshot/k.jpg"):
        sent = []

        async def to_browser(msg):
            sent.append(msg)

        session = types.SimpleNamespace(
            _media_versions={7: "v"}, _media_sem=None, page_host="craft.edu3d.it", to_browser=to_browser,
            _object_media_blocking=lambda fid: {"object_media_data": [
                None, {"home_url": "https://site.example/", "width_pixels": 800, "height_pixels": 600}]})

        async def run():
            session._media_sem = asyncio.Semaphore(1)
            with mock.patch.object(bridge, "_frame_check", lambda *a: frameable), \
                    mock.patch.object(bridge, "_media_snapshot_register", lambda *a: snapshot):
                await bridge.Session._fetch_object_media(session, 7, "fid", "v")
        asyncio.run(run())
        return sent[0]["faces"][0]

    def test_refused_page_gets_a_picture(self):
        face = self.fetch(False)
        self.assertEqual(face["snapshot"], "/media-snapshot/k.jpg")
        self.assertEqual(face["face"], 1)

    def test_frameable_page_stays_live(self):
        self.assertNotIn("snapshot", self.fetch(True))

    def test_no_browser_means_no_snapshot_field(self):
        self.assertNotIn("snapshot", self.fetch(False, snapshot=None))


if __name__ == "__main__":
    unittest.main()
