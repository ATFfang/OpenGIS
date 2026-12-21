"""GeoTIFF export of an unrotated, flat Web Mercator map frame."""

from pathlib import Path

import numpy as np
import rasterio
from PIL import Image
from pyproj import Transformer
from rasterio.enums import ColorInterp
from rasterio.transform import from_bounds

from .layout import LayoutError


def export_geotiff(image_path: Path, metadata: dict, destination: Path) -> None:
    camera = metadata["camera"]
    if metadata["projection"] != "EPSG:3857" or camera["pitch"] != 0 or camera["bearing"] != 0:
        raise LayoutError("GEOREFERENCE_UNSUPPORTED", "Capture a flat, north-up Web Mercator map")
    northwest, northeast, southeast, southwest = metadata["footprint"]
    if not (-180 <= northwest[0] < northeast[0] <= 180 and -85.051129 <= southeast[1] < northwest[1] <= 85.051129):
        raise LayoutError("GEOREFERENCE_UNSUPPORTED", "Capture bounds must be inside a single Mercator world")
    if not np.allclose(northeast, (southeast[0], northwest[1]), rtol=0, atol=1e-7) or not np.allclose(
        southwest, (northwest[0], southeast[1]), rtol=0, atol=1e-7
    ):
        raise LayoutError("GEOREFERENCE_UNSUPPORTED", "Capture corners do not form an axis-aligned raster")
    transformer = Transformer.from_crs(4326, 3857, always_xy=True)
    west, north = transformer.transform(*northwest)
    east, south = transformer.transform(*southeast)
    with Image.open(image_path) as image:
        if image.size != (metadata["widthPx"], metadata["heightPx"]):
            raise LayoutError("INVALID_METADATA", "Capture dimensions differ from metadata")
        pixels = np.asarray(image.convert("RGBA"))
    height, width = pixels.shape[:2]
    with rasterio.open(destination, "w", driver="GTiff", width=width, height=height, count=4,
                       dtype="uint8", crs="EPSG:3857", compress="deflate",
                       transform=from_bounds(west, south, east, north, width, height)) as dataset:
        dataset.write(pixels.transpose(2, 0, 1))
        dataset.colorinterp = (ColorInterp.red, ColorInterp.green, ColorInterp.blue, ColorInterp.alpha)
        dataset.update_tags(ATTRIBUTION=" · ".join(metadata.get("attributions", [])))
