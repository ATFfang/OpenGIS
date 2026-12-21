import re

from tempfile import TemporaryDirectory
from pathlib import Path
from unittest import TestCase
from PIL import Image

from opengis_backend.cartography.layout import LayoutError, _scale_mm, compose_map, plan_layout


def capture(tmp_path):
    plan = plan_layout()
    path = tmp_path / "capture.png"
    Image.new("RGB", plan.capture_px, "#397c8a").save(path)
    width, height = plan.capture_px
    metadata = {
        "schemaVersion": 1,
        "captureId": "synthetic-capture",
        "widthPx": width,
        "heightPx": height,
        "projection": "EPSG:3857",
        "camera": {"center": [0, 0], "zoom": 8, "pitch": 0, "bearing": 30, "pixelRatio": 2},
        "footprint": [[-1, 1], [1, 1], [1, -1], [-1, -1]],
        "measurement": {
            "sampleWidthFraction": 0.2,
            "endpoints": [[-0.015, 0], [0.015, 0]],
            "northVector": [-5, -8.66],
        },
        "layers": [{
            "id": "points",
            "name": "Sample",
            "renderer": "deck-scatter",
            "opacity": 0.8,
            "strokeWidth": 1,
            "strokeColor": "#171717",
            "legend": {
                "title": "Sample",
                "geometry": "multipoint",
                "entries": [{"label": "Sites", "color": "#252525"}],
                "ramp": None,
            },
        }],
        "attributions": ["<a href='https://example.com'>Sample source</a>"],
        "warnings": [],
    }
    return path, metadata, plan


class CartographyLayoutTest(TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.path, self.metadata, self.plan = capture(self.root)
        self.output = self.root / "out"

    def test_compose_png_pdf_and_preview(self):
        result = compose_map(self.path, self.metadata, self.plan, self.output, title="Regional sites")
        self.assertEqual(result["warnings"], [])
        with Image.open(result["outputs"]["png"]) as page:
            self.assertEqual(page.size, (3508, 2480))
            self.assertAlmostEqual(page.info["dpi"][0], 300, delta=0.01)
            self.assertEqual(page.getpixel((1000, 900))[:3], (57, 124, 138))
        with Image.open(result["preview"]) as preview:
            self.assertLess(preview.width, 3508)
        pdf = result["outputs"]["pdf"].read_bytes()
        pattern = rb"/MediaBox\s*\[\s*0\s+0\s+([\d.]+)\s+([\d.]+)"
        dimensions = re.search(pattern, pdf)
        self.assertIsNotNone(dimensions)
        for actual, expected in zip(dimensions.groups(), (841.89, 595.28)):
            self.assertAlmostEqual(float(actual), expected, delta=0.01)

    def test_scale_and_tilt(self):
        mm, meters = _scale_mm(self.metadata, self.plan.frame_mm[2])
        self.assertEqual(meters, 2000)
        self.assertAlmostEqual(mm, 26.35, delta=0.02)
        self.metadata["camera"]["pitch"] = 45
        self.metadata["measurement"] = None
        result = compose_map(self.path, self.metadata, self.plan, self.output, formats=("png",))
        self.assertEqual(len(result["warnings"]), 2)

    def test_preflight_reports_recapture_and_overflow(self):
        with self.assertRaisesRegex(LayoutError, "Capture the frame"):
            compose_map(self.path, self.metadata, plan_layout(orientation="portrait"), self.output)
        with self.assertRaises(LayoutError) as error:
            compose_map(self.path, self.metadata, self.plan, self.output, title="Overflow " * 70)
        self.assertEqual(error.exception.code, "LAYOUT_OVERFLOW")
        self.assertFalse(self.output.exists())

    def test_chinese_font_in_pdf(self):
        font = Path("/System/Library/Fonts/Hiragino Sans GB.ttc")
        if not font.is_file():
            self.skipTest("macOS Chinese test font is unavailable")
        result = compose_map(self.path, self.metadata, self.plan, self.output,
                             title="区域点位分布图", font_path=font, formats=("pdf",))
        self.assertTrue(result["outputs"]["pdf"].exists())

    def test_dense_legend_fits_academic_sidebar(self):
        plan = plan_layout(template="academic", dpi=72)
        Image.new("RGB", plan.capture_px, "#397c8a").save(self.path)
        self.metadata["widthPx"], self.metadata["heightPx"] = plan.capture_px
        self.metadata["layers"][0]["legend"]["entries"] = [
            {"label": f"Line {i}", "color": "#252525"} for i in range(30)
        ]
        self.metadata["layers"].append({
            "legend": {"title": "Density", "geometry": "point", "entries": [],
                       "ramp": {"label": "count", "colors": ["#223355", "#7799cc"], "domain": None}},
        })
        result = compose_map(self.path, self.metadata, plan, self.output, formats=("png",))
        self.assertTrue(result["outputs"]["png"].is_file())
