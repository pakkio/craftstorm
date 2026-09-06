"""Unit tests for SimulatorViewerTimeMessage (day/night sun sync) parsing.

Stdlib unittest only. Run from web/ as:
    python3 -m unittest discover -s tests -p 'test_*.py' -v
"""
import os
import struct
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import bridge


def viewer_time_body(*, usec=123456789, sec_per_day=14400, sec_per_year=14400 * 365,
                      direction=(0.0, 0.7, 0.71), phase=1.23, ang_vel=(0.0, 0.0, 0.0)):
    """TimeInfo block per message_template.msg: UsecSinceStart(U64),
    SecPerDay(U32), SecPerYear(U32), SunDirection(3xF32), SunPhase(F32),
    SunAngVelocity(3xF32)."""
    body = struct.pack("<Q", usec)
    body += struct.pack("<II", sec_per_day, sec_per_year)
    body += struct.pack("<fff", *direction)
    body += struct.pack("<f", phase)
    body += struct.pack("<fff", *ang_vel)
    return body


class ParseViewerTime(unittest.TestCase):
    def test_parses_direction_phase_and_day_length(self):
        data = viewer_time_body(sec_per_day=7200, direction=(0.1, -0.2, 0.9), phase=2.5)
        sun = bridge.parse_viewer_time(data, 0)
        self.assertEqual(sun["secPerDay"], 7200)
        self.assertAlmostEqual(sun["phase"], 2.5, places=5)
        for got, want in zip(sun["direction"], (0.1, -0.2, 0.9)):
            self.assertAlmostEqual(got, want, places=5)

    def test_offset_into_larger_buffer(self):
        prefix = b"\x00" * 21
        data = prefix + viewer_time_body(sec_per_day=3600, direction=(0, 1, 0), phase=0.0)
        sun = bridge.parse_viewer_time(data, len(prefix))
        self.assertEqual(sun["secPerDay"], 3600)
        self.assertAlmostEqual(sun["direction"][1], 1.0, places=5)

    def test_ang_velocity_tail_not_required_by_caller(self):
        # SunAngVelocity is parsed by nothing downstream; confirm the
        # returned dict doesn't depend on reading past SunPhase.
        data = viewer_time_body(direction=(0.5, 0.5, 0.5), phase=1.0)[:32]  # cut before ang vel
        sun = bridge.parse_viewer_time(data, 0)
        self.assertAlmostEqual(sun["phase"], 1.0, places=5)


if __name__ == "__main__":
    unittest.main()


class ZeroSunDirection(unittest.TestCase):
    """A sim with no sun module still sends this packet, with SunDirection
    left at zeros. That zero vector, forwarded to the client, normalises to
    (0,0,0), which reads as 'sun exactly on the horizon': both sky sprites
    pass their visibility test at once and land on the player's own position,
    covering the view in white. parse_viewer_time still reports it faithfully
    -- the drop decision belongs to the caller (_handle_viewer_time) -- so
    what this pins is that a zero direction stays recognisable as one."""

    def test_zero_direction_is_reported_as_zero_not_normalised_away(self):
        data = viewer_time_body(direction=(0.0, 0.0, 0.0), phase=0.0)
        sun = bridge.parse_viewer_time(data, 0)
        self.assertEqual(sun["direction"], [0.0, 0.0, 0.0])
        self.assertLess(max(abs(c) for c in sun["direction"]), 1e-6)

    def test_real_direction_is_not_mistaken_for_the_zero_case(self):
        data = viewer_time_body(direction=(-0.707, 0.0, 0.707), phase=2.356)
        sun = bridge.parse_viewer_time(data, 0)
        self.assertGreater(max(abs(c) for c in sun["direction"]), 1e-6)
