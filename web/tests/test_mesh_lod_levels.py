import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import bridge


def test_lod_cache_keys():
    assert bridge._mesh_lod_key("abc", "high") == ("high", "abc")
    assert bridge._mesh_lod_key("abc", "low") == ("low", "abc_low")
    assert bridge._mesh_lod_key("abc", "medium") == ("medium", "abc_medium")
    assert bridge._mesh_lod_key("abc", "lowest") == ("lowest", "abc_lowest")
    assert bridge._mesh_lod_key("abc", "bogus") == ("high", "abc")


def test_lod_orders_start_with_their_level():
    for lod, order in bridge._MESH_LOD_ORDER.items():
        assert order[0] == f"{lod}_lod"
