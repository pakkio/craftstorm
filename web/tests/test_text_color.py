import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from bridge import _text_color


def test_opaque_red():
    # OpenSim sends 255 - alpha in the last byte: 0 means fully opaque.
    assert _text_color(bytes([255, 0, 0, 0])) == [255, 0, 0, 1.0]


def test_half_transparent_green():
    assert _text_color(bytes([0, 255, 0, 128])) == [0, 255, 0, 0.498]


def test_missing_bytes():
    assert _text_color(b"\x01\x02") is None
