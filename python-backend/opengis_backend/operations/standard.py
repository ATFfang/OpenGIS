"""Implementations for the standard OpenGIS toolbox Operations."""

from __future__ import annotations

import argparse
import json
from pathlib import Path

from .standard_raster import run_raster
from .standard_vector import run_vector

RASTER_OPERATIONS = {
    "project_raster", "resample_raster", "extract_by_mask", "raster_calculator",
    "zonal_statistics_as_table", "slope",
}


def run_cli(operation: str, *, input_flag: str, output_flag: str) -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument(input_flag, dest="input", required=True, type=Path)
    parser.add_argument(output_flag, dest="output", required=True, type=Path)
    args = parser.parse_args()
    try:
        payload = json.loads(args.input.read_text(encoding="utf-8"))
        workspace = Path(payload["workspace"]).resolve(strict=True)
        directory = args.output.resolve().parent
        if not directory.is_relative_to(workspace):
            raise ValueError("Operation output must be inside the workspace")

        def source(value: str) -> Path:
            path = (workspace / value).resolve(strict=True)
            if not path.is_relative_to(workspace) or not path.is_file():
                raise ValueError("Operation inputs must be files inside the workspace")
            return path

        execute = run_raster if operation in RASTER_OPERATIONS else run_vector
        result, count = execute(operation, payload["params"], source, directory)
        rel = result.relative_to(workspace).as_posix()
        kind = {".tif": "raster", ".csv": "table"}.get(result.suffix, "vector")
        output = {"success": True, "output_path": rel, "output_kind": kind,
                  "output_files": sorted(p.relative_to(workspace).as_posix()
                                         for p in directory.glob("result.*")),
                  "feature_count": count}
    except Exception as error:
        output = {"success": False, "error": str(error) or type(error).__name__}
    args.output.write_text(json.dumps(output, ensure_ascii=False), encoding="utf-8")
    if not output["success"]:
        raise SystemExit(1)
