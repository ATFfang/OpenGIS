from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

import numpy as np
import rasterio
from PIL import Image
from rasterio.transform import from_bounds

from opengis_backend.integrations.gis import raster_service


def render_tile(tmp_path, data, style=None):
    z, x, y = 8, 128, 128
    bounds = raster_service._xyz_bounds_mercator(z, x, y)
    path = tmp_path / "input.tif"
    with rasterio.open(
        path, "w", driver="GTiff", width=256, height=256, count=data.shape[0],
        dtype=data.dtype, crs="EPSG:3857", transform=from_bounds(*bounds, 256, 256),
        nodata=None,
    ) as dataset:
        dataset.write(data)
    registration = raster_service.register_raster(str(path), style=style)
    png = raster_service.render_registered_raster_tile(registration.raster_id, z, x, y)
    return np.asarray(Image.open(BytesIO(png)))


class RasterTileTests(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name)

    def test_default_ramp_renders_gradient(self):
        data = np.arange(256 * 256, dtype=np.float32).reshape(1, 256, 256)
        rgba = render_tile(self.path, data)
        self.assertTrue(np.all(rgba[..., 3] == 255))
        self.assertFalse(np.array_equal(rgba[0, 0, :3], rgba[-1, -1, :3]))

    def test_constant_valid_pixels_are_opaque(self):
        data = np.full((1, 256, 256), 7, dtype=np.float32)
        rgba = render_tile(self.path, data)
        self.assertTrue(np.all(rgba[..., 3] == 255))

    def test_rgb_tiles_retain_native_uint8_colors(self):
        data = np.broadcast_to(np.array([30, 125, 218], dtype=np.uint8)[:, None, None], (3, 256, 256))
        rgba = render_tile(self.path, data, {"mode": "auto"})
        self.assertEqual(tuple(rgba[128, 128]), (30, 125, 218, 255))
