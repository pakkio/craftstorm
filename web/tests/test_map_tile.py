import asyncio
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import bridge


class Writer:
    def __init__(self):
        self.data = b""

    def write(self, b):
        self.data += b

    async def drain(self):
        pass


class MapTile(unittest.TestCase):
    def get(self, path, tile=b"\xff\xd8\xffjpeg"):
        writer = Writer()
        with mock.patch.object(bridge, "_map_grids", {bridge._map_grid_key("http://Grid.example:9203/")}), \
             mock.patch.object(bridge, "_fetch_map_tile", return_value=tile) as fetch:
            asyncio.run(bridge.serve_map_tile(writer, path))
        return writer.data, fetch

    def test_tile_from_a_logged_in_grid(self):
        data, fetch = self.get("/maptile/1000/1001?grid=grid.example%3A9203")
        self.assertTrue(data.startswith(b"HTTP/1.1 200"))
        self.assertTrue(data.endswith(b"\xff\xd8\xffjpeg"))
        fetch.assert_called_once_with("grid.example:9203", 1000, 1001)

    def test_other_hosts_are_never_fetched(self):
        for path in ("/maptile/1/1?grid=internal.host%3A80", "/maptile/1/1", "/maptile/a/1?grid=grid.example%3A9203"):
            data, fetch = self.get(path)
            self.assertTrue(data.startswith(b"HTTP/1.1 404"), path)
            fetch.assert_not_called()


if __name__ == "__main__":
    unittest.main()
