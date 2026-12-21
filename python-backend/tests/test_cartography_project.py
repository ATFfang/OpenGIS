import asyncio
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event
from unittest import TestCase

import rasterio
from PIL import Image

from opengis_backend.cartography.project import capture_root
from opengis_backend.tools.builtin import cartography  # noqa: F401
from opengis_backend.tools.context import ToolContext
from opengis_backend.tools.registry import ToolRegistry


class CartographyProjectTest(TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.workspace = Path(temp.name).resolve()
        self.ctx = ToolContext(meta={"workspace_path": str(self.workspace)}, request_fn=self.render)
        self.requests = 0

    def run_tool(self, name, **args):
        result = asyncio.run(ToolRegistry().execute(name, args, context=self.ctx))
        self.assertTrue(result["success"], result)
        return result["data"]

    async def render(self, method, args):
        self.assertEqual(method, "rpc.ui.map.capture_for_layout")
        self.requests += 1
        width, height = args["width_px"], args["height_px"]
        stage = capture_root(self.workspace) / ("." + args["staging_id"])
        Image.new("RGB", (width, height), "#397c8a").save(stage / "map.png")
        return {"success": True, "metadata": {
            "schemaVersion": 1, "widthPx": width, "heightPx": height, "projection": "EPSG:3857",
            "camera": {"pitch": 0, "bearing": 0}, "layers": [], "warnings": [],
            "measurement": {"sampleWidthFraction": 0.2, "endpoints": [[-0.01, 0], [0.01, 0]],
                            "northVector": [0, -1]},
            "footprint": [[-1, 1], [1, 1], [1, -1], [-1, -1]], "attributions": [],
        }}

    def capture(self, size):
        result = self.run_tool("map_capture", width_px=size[0], height_px=size[1])
        self.assertTrue(result["success"], result)
        return result["capture_id"]

    def test_registry_capture_compose_and_revise(self):
        settings = {"dpi": 72, "title": "Original"}
        plan = self.run_tool("map_compose", action="plan", settings=settings)
        capture_id = self.capture(plan["capture_px"])
        first = self.run_tool("map_compose", action="export", settings=settings | {"capture_id": capture_id})
        self.assertTrue(first["success"], first)
        self.assertTrue((self.workspace / first["outputs"]["pdf"]).is_file())
        second = self.run_tool("map_compose", action="update", layout_id=first["layout_id"], revision=1,
                               settings={"title": "Revised", "format": "png", "legend_font_size": 7})
        self.assertTrue(second["success"], second)
        self.assertEqual(second["revision"], 2)
        self.assertEqual(second["settings"]["capture_id"], capture_id)
        self.assertEqual(list(second["outputs"]), ["png"])
        self.assertEqual(self.requests, 1)
        self.assertTrue((self.workspace / first["outputs"]["png"]).is_file())
        stale = self.run_tool("map_compose", action="update", layout_id=first["layout_id"],
                              revision=1, settings={"title": "Stale"})
        self.assertEqual(stale["error"], "STALE_REVISION")
        changed = self.run_tool("map_compose", action="update", layout_id=first["layout_id"],
                                revision=2, settings={"dpi": 100})
        self.assertEqual(changed["error"], "RECAPTURE_REQUIRED")
        self.assertNotEqual(changed["plan"]["capture_px"], plan["capture_px"])
        latest = self.run_tool("map_compose", action="get", layout_id=first["layout_id"])
        self.assertEqual(latest["revision"], 2)

    def test_atlas_series_and_geotiff(self):
        settings = {"dpi": 72, "template": "atlas"}
        plan = self.run_tool("map_compose", action="plan", settings=settings)
        capture = self.capture(plan["capture_px"])
        inset = self.capture(plan["inset_px"])
        record = self.run_tool("map_compose", action="series", settings=settings, pages=[
            {"capture_id": capture, "inset_capture_id": inset, "title": "One"},
            {"capture_id": capture, "inset_capture_id": inset, "title": "Two"},
        ])
        self.assertTrue(record["success"], record)
        pdf = (self.workspace / record["outputs"]["pdf"]).read_bytes()
        self.assertRegex(pdf, rb"/Count 2\b")
        tiff = self.run_tool("map_compose", action="geotiff", settings={"capture_id": capture})
        self.assertTrue(tiff["success"], tiff)
        with rasterio.open(self.workspace / tiff["outputs"]["tif"]) as dataset:
            self.assertEqual(dataset.crs.to_epsg(), 3857)
            self.assertEqual((dataset.width, dataset.height), plan["capture_px"])
            self.assertAlmostEqual(dataset.bounds.left, -111319.49, delta=0.1)

    def test_legacy_report_and_cancel(self):
        old = self.workspace / ".opengis" / "layout-composer.json"
        old.parent.mkdir()
        old.write_text(json.dumps({"layout": {"elements": [{"id": "main", "type": "map-frame"}]}}))
        report = self.run_tool("map_compose", action="legacy_report")
        self.assertEqual(report["elements"][0]["migration"], "recapture")
        self.assertTrue(old.exists())
        cancelled = Event()
        cancelled.set()
        self.ctx.meta["operation_cancel_event"] = cancelled
        result = self.run_tool("map_capture", width_px=600, height_px=400)
        self.assertEqual(result["error"], "CANCELLED")
        self.assertEqual(self.requests, 0)
