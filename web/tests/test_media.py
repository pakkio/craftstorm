"""Media on a prim: URL selection, YouTube embed rewrite, framing rules."""
import os
import sys
import unittest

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


if __name__ == "__main__":
    unittest.main()
