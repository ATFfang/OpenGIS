"""Verify catalog discovery and run the standard GIS tools through OperationStore."""

import csv
import tempfile
import unittest
from pathlib import Path

import geopandas as gpd
import numpy as np
import rasterio
from rasterio.transform import from_origin
from shapely.geometry import MultiPoint, Point, Polygon, box

from opengis_backend.operations.store import OperationStore
from opengis_backend.tools.builtin.display import _load_geojson_from_path


class StandardOperationsTest(unittest.TestCase):
    def setUp(self):
        workspace = tempfile.TemporaryDirectory()
        self.addCleanup(workspace.cleanup)
        self.path = Path(workspace.name).resolve()
        self.store = OperationStore.from_workspace(self.path)
        self.write("points", [Point(1, 3), Point(3, 1)])
        self.write("multi", [MultiPoint([(1, 3), (3, 1)])])
        self.write("zones", [box(0, 0, 2, 4), box(2, 0, 4, 4)])
        self.write("mask", [box(1, 1, 3, 3)])
        self.write("invalid", [Polygon([(0, 0), (3, 3), (0, 3), (3, 0), (0, 0)])])
        (self.path / "xy.csv").write_text("id,x,y\na,1,2\nb,3,2\nc,bad,7\n", encoding="utf-8")
        with rasterio.open(self.path / "dem.tif", "w", driver="GTiff", count=1, width=4, height=4,
                           dtype="float32", transform=from_origin(0, 4, 1, 1), crs="EPSG:3857") as target:
            target.write(np.tile(np.arange(4, dtype="float32"), (4, 1)), 1)

    def write(self, name, geometries):
        gpd.GeoDataFrame({"value": list(range(1, len(geometries) + 1))}, geometry=geometries,
                         crs="EPSG:3857").to_file(self.path / f"{name}.gpkg", index=False)

    def run_tool(self, name, **params):
        record = self.store.run(name, params)
        output = record["output"]
        self.assertTrue(output["success"])
        path = self.path / output["output_path"]
        self.assertTrue(path.is_file())
        return path, output

    def test_all_thirty_entries_and_preference_contract(self):
        self.assertEqual(len(self.store.list(limit=200)), 30)
        ids = {tool["id"] for tool in self.store.list(limit=200)}
        self.assertTrue({"format_converter", "kernel_density", "advanced_clustering", "buffer"} <= ids)
        self.assertIn("resampling", self.store.load("project_raster")["preference_fields"])
        self.assertEqual(self.store.load("buffer")["toolbox"]["subcategory"], "proximity")

    def test_all_new_vector_and_table_tools(self):
        samples = {
            "project_vector": dict(input_path="points.gpkg", target_crs="EPSG:4326"),
            "define_projection": dict(input_path="points.gpkg", target_crs="EPSG:32631"),
            "check_geometry": dict(input_path="invalid.gpkg"),
            "repair_geometry": dict(input_path="invalid.gpkg"),
            "merge_layers": dict(input_paths=["points.gpkg", "points.gpkg"]),
            "dissolve": dict(input_path="zones.gpkg"),
            "multipart_to_singlepart": dict(input_path="multi.gpkg"),
            "calculate_geometry_attributes": dict(input_path="zones.gpkg", measurements=["area_m2"]),
            "xy_table_to_point": dict(input_path="xy.csv", x_field="x", y_field="y", source_crs="EPSG:3857"),
            "buffer": dict(input_path="points.gpkg", distance_m=1),
            "multiple_ring_buffer": dict(input_path="points.gpkg", distances_m=[1, 2]),
            "clip_vector": dict(input_path="zones.gpkg", other_path="mask.gpkg"),
            "intersect": dict(input_path="zones.gpkg", other_path="mask.gpkg"),
            "erase": dict(input_path="zones.gpkg", other_path="mask.gpkg"),
            "union_overlay": dict(input_path="zones.gpkg", other_path="mask.gpkg"),
            "select_features": dict(input_path="points.gpkg", conditions=[{"field": "value", "op": "gt", "value": 1}]),
            "spatial_join": dict(input_path="points.gpkg", other_path="zones.gpkg", predicate="within"),
            "generate_near_table": dict(input_path="points.gpkg", other_path="multi.gpkg"),
            "summarize_within": dict(input_path="zones.gpkg", other_path="points.gpkg"),
            "summary_statistics": dict(input_path="points.gpkg", statistics=[{"field": "value", "stat": "sum"}]),
            "generate_tessellation": dict(bounds=[0, 0, 4, 4], crs="EPSG:3857", size=2),
        }
        results = {}
        for name, params in samples.items():
            with self.subTest(tool=name):
                results[name] = self.run_tool(name, **params)[0]

        self.assertEqual(gpd.read_file(results["project_vector"]).crs.to_epsg(), 4326)
        self.assertEqual(gpd.read_file(results["define_projection"]).geometry.iloc[0], Point(1, 3))
        self.assertTrue(gpd.read_file(results["repair_geometry"]).is_valid.all())
        self.assertEqual(len(gpd.read_file(results["merge_layers"])), 4)
        self.assertEqual(len(gpd.read_file(results["dissolve"])), 1)
        self.assertEqual(len(gpd.read_file(results["multipart_to_singlepart"])), 2)
        self.assertEqual(gpd.read_file(results["calculate_geometry_attributes"]).area_m2.tolist(), [8, 8])
        self.assertEqual(len(gpd.read_file(results["xy_table_to_point"])), 2)
        projected, _ = _load_geojson_from_path(str(results["buffer"]))
        self.assertEqual(len(projected["features"]), 2)
        self.assertEqual(projected["features"][0]["geometry"]["type"], "Polygon")
        self.assertEqual(gpd.read_file(results["select_features"]).value.tolist(), [2])
        self.assertAlmostEqual(gpd.read_file(results["clip_vector"]).area.sum(), 4)
        self.assertAlmostEqual(gpd.read_file(results["intersect"]).area.sum(), 4)
        self.assertAlmostEqual(gpd.read_file(results["erase"]).area.sum(), 12)
        self.assertAlmostEqual(gpd.read_file(results["union_overlay"]).area.sum(), 16)
        self.assertEqual(gpd.read_file(results["summarize_within"]).feature_count.tolist(), [1, 1])
        with results["summary_statistics"].open() as handle:
            self.assertEqual(float(next(csv.DictReader(handle))["value_sum_1"]), 3)

    def test_all_new_raster_tools(self):
        samples = {
            "project_raster": dict(target_crs="EPSG:32631"),
            "resample_raster": dict(cell_size=2),
            "extract_by_mask": dict(mask_path="mask.gpkg"),
            "raster_calculator": dict(operator="add", value=2),
            "zonal_statistics_as_table": dict(zones_path="zones.gpkg"),
            "slope": {},
        }
        results = {}
        for name, params in samples.items():
            with self.subTest(tool=name):
                results[name] = self.run_tool(name, input_path="dem.tif", **params)[0]
        with rasterio.open(results["project_raster"]) as dataset:
            self.assertEqual(dataset.crs.to_epsg(), 32631)
        with rasterio.open(results["resample_raster"]) as dataset:
            self.assertEqual((dataset.width, dataset.height), (2, 2))
        with rasterio.open(results["extract_by_mask"]) as dataset:
            self.assertEqual((dataset.width, dataset.height), (2, 2))
        with rasterio.open(results["raster_calculator"]) as dataset:
            self.assertEqual(dataset.read(1)[0].tolist(), [2, 3, 4, 5])
        with rasterio.open(results["slope"]) as dataset:
            self.assertAlmostEqual(float(dataset.read(1)[1, 1]), 45)
        with results["zonal_statistics_as_table"].open() as handle:
            self.assertEqual([float(row["mean"]) for row in csv.DictReader(handle)], [0.5, 2.5])

    def test_reused_tools_and_project_copy(self):
        conversion = self.store.run("format_converter", {
            "input_path": "points.gpkg", "output_format": "geojson", "output_path": "converted.geojson",
        })
        self.assertEqual(conversion["status"], "success")
        density = self.store.run("kernel_density", {
            "input_path": "points.gpkg", "output_dir": "density", "bandwidth_meters": 2,
            "cell_size_meters": 1, "auto_bandwidth": False,
        })
        self.assertEqual(density["status"], "success")
        clustering = self.store.run("advanced_clustering", {
            "input_path": "points.gpkg", "output_dir": "clusters", "method": "dbscan",
            "min_samples": 1, "eps_meters": 2,
        })
        self.assertEqual(clustering["status"], "success")
        copied = self.store.copy_to_workspace("buffer")
        self.assertEqual(copied["scope"], "workspace")
        self.run_tool("buffer", input_path="points.gpkg", distance_m=2)
