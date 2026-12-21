#!/usr/bin/env python3
"""Authoring source for the 50 versioned T1 cases.

Run from the repository root:

    python benchmarks/agent/cases/build_cases.py

It rewrites the nine group JSON files and ``index.json`` deterministically.
The generated JSON files are the checked-in source of truth; this builder keeps
them reviewable and prevents copy/paste drift between the fixed counts.
"""

from __future__ import annotations

import json
from pathlib import Path

OUT = Path(__file__).resolve().parent

CLEANUP = [
    "remove the isolated temporary workspace",
    "stop the local replay provider and map host",
    "verify no child process remains",
]


def call(cid: str, tool_name: str, **arguments):
    return {"id": cid, "name": tool_name, "arguments": arguments}


def biz(*calls, text=None, **extra):
    payload = {"kind": "business"}
    if calls:
        payload["toolCalls"] = list(calls)
    if text is not None:
        payload["text"] = text
    payload.update(extra)
    return payload


def summary(text, **extra):
    return {"kind": "summary", "text": text, **extra}


def text_reply(text, **extra):
    return {"kind": "business", "text": text, **extra}


def case(cid, group, title, *, turns, script, expect, forbid=(), initial=None, **extra):
    payload = {
        "schemaVersion": 1,
        "id": cid,
        "group": group,
        "title": title,
        "turns": turns,
        "script": script,
        "expect": expect,
        "forbid": list(forbid),
        "timeoutMs": extra.pop("timeoutMs", 60000),
        "cleanup": CLEANUP,
    }
    if initial is not None:
        payload["initial"] = initial
    payload.update(extra)
    return payload


def layers(*entries):
    return {"layers": list(entries)}


def L(fixture, layer_id, name=None, **kw):
    d = {"fixture": fixture, "layer_id": layer_id, "name": name or layer_id}
    d.update(kw)
    return d


# ---------------------------------------------------------------------------
# map: 7 cases — load, query, zoom, visibility, order, delete, duplicate load
# ---------------------------------------------------------------------------

MAP = [
    case(
        "map-01", "map", "Load a GeoJSON fixture with add_layer and return metadata",
        fixture="fixtures/points-3.geojson",
        initial=layers(),
        turns=["把 fixtures/points-3.geojson 加载为 poi 图层"],
        script=[
            biz(call("c1", "add_layer", geojson_path="fixtures/points-3.geojson",
                     layer_id="poi", name="POI")),
            text_reply("poi 图层已加载，共 3 个点要素。"),
        ],
        expect=[
            {"id": "layers", "kind": "store", "path": "layers", "op": "ids", "value": ["poi"]},
            {"id": "featureCount", "kind": "store", "path": "layer:poi.data.featureCount", "value": 3},
            {"id": "geometryType", "kind": "store", "path": "layer:poi.data.geometryType", "value": "Point"},
            {"id": "crs", "kind": "store", "path": "layer:poi.data.crs", "value": "EPSG:4326"},
            {"id": "bbox", "kind": "store", "path": "layer:poi.data.bbox", "op": "subset",
             "value": {"minX": 116.3, "minY": 39.9, "maxX": 116.5, "maxY": 40.0}},
            {"id": "tool", "kind": "toolCalled", "name": "add_layer", "min": 1, "max": 1},
            {"id": "rpc", "kind": "mapCallCount", "method": "rpc.ui.map.add_layer", "min": 1, "max": 1},
            {"id": "writes", "kind": "mapWrites", "value": 1},
            {"id": "mapErrors", "kind": "mapErrorCount", "value": 0},
            {"id": "noToolErrors", "kind": "noToolErrors"},
            {"id": "run", "kind": "runStatus", "value": "success"},
        ],
        forbid=["execute_code", "set_basemap"],
        keyPath=True,
        tags=["load"],
    ),
    case(
        "map-02", "map", "query_features applies attribute filter and limit without mutating state",
        fixture="fixtures/points-3.geojson",
        initial=layers(L("fixtures/points-3.geojson", "poi", "POI")),
        turns=["查询 poi 图层中 category 为 a 的要素，只返回 1 条"],
        script=[
            biz(call("c1", "query_features", layer_id="poi",
                     filter={"attribute": [{"field": "category", "op": "=", "value": "a"}]},
                     limit=1)),
            text_reply("查询完成。"),
        ],
        expect=[
            {"id": "tool", "kind": "toolCalled", "name": "query_features", "min": 1, "max": 1},
            {"id": "matched", "kind": "toolResult", "name": "query_features",
             "contains": '"total_matched": 1'},
            {"id": "truncated", "kind": "toolResult", "name": "query_features",
             "contains": '"truncated": true'},
            {"id": "first", "kind": "toolResult", "name": "query_features", "contains": "天安门"},
            {"id": "rpc", "kind": "mapCallCount", "method": "query_features", "min": 1, "max": 1},
            {"id": "readOnly", "kind": "mapWrites", "value": 0},
            {"id": "count", "kind": "store", "path": "layer:poi.data.featureCount", "value": 3},
            {"id": "mapErrors", "kind": "mapErrorCount", "value": 0},
            {"id": "noToolErrors", "kind": "noToolErrors"},
        ],
        forbid=["execute_code", "update_layer_style"],
    ),
    case(
        "map-03", "map", "zoom_to_layer fits the camera to the layer bbox",
        fixture="fixtures/points-3.geojson",
        initial=layers(L("fixtures/points-3.geojson", "poi", "POI")),
        turns=["把地图缩放到 poi 图层"],
        script=[
            biz(call("c1", "zoom_to_layer", layer_id="poi")),
            text_reply("已缩放到 poi。"),
        ],
        expect=[
            {"id": "tool", "kind": "toolCalled", "name": "zoom_to_layer", "min": 1, "max": 1},
            {"id": "fit", "kind": "engineCalled", "method": "fitBounds", "min": 1, "max": 1},
            {"id": "bbox0", "kind": "store", "path": "engineCalls[0].args[0][0]", "op": "approx", "value": 116.3, "tol": 1e-6},
            {"id": "bbox2", "kind": "store", "path": "engineCalls[0].args[0][2]", "op": "approx", "value": 116.5, "tol": 1e-6},
            {"id": "rpc", "kind": "mapCallCount", "method": "zoom_to_layer", "min": 1, "max": 1},
            {"id": "writes", "kind": "mapWrites", "value": 1},
            {"id": "mapErrors", "kind": "mapErrorCount", "value": 0},
            {"id": "noToolErrors", "kind": "noToolErrors"},
        ],
        forbid=["execute_code", "set_basemap"],
    ),
    case(
        "map-04", "map", "update_layer_style sets opacity 0 and hides in one atomic commit",
        fixture="fixtures/points-3.geojson",
        initial=layers(L("fixtures/points-3.geojson", "poi", "POI", visible=True)),
        turns=["将 poi 图层透明度设为 0 并隐藏"],
        script=[
            biz(call("c1", "update_layer_style", layer_id="poi", opacity=0, visible=False)),
            text_reply("poi 已透明并隐藏。"),
        ],
        expect=[
            {"id": "visible", "kind": "store", "path": "layer:poi.visible", "value": False},
            {"id": "opacity", "kind": "store", "path": "layer:poi.style.opacity", "value": 0},
            {"id": "tool", "kind": "toolCalled", "name": "update_layer_style", "min": 1, "max": 1},
            {"id": "rpc", "kind": "mapCallCount", "method": "update_layer_style", "min": 1, "max": 1},
            {"id": "writes", "kind": "mapWrites", "value": 1},
            {"id": "mapErrors", "kind": "mapErrorCount", "value": 0},
            {"id": "noToolErrors", "kind": "noToolErrors"},
        ],
        forbid=["execute_code", "set_basemap"],
    ),
    case(
        "map-05", "map", "set_layer_order moves a layer to the top",
        initial=layers(
            L("fixtures/points-3.geojson", "a", "A"),
            L("fixtures/points-6.geojson", "b", "B"),
            L("fixtures/lines-3.geojson", "c", "C"),
        ),
        turns=["用 set_layer_order 把 a 图层排序到最上方"],
        script=[
            biz(call("c1", "set_layer_order", layer_id="a", position="top")),
            text_reply("已把 a 移到最上方。"),
        ],
        expect=[
            {"id": "order", "kind": "store", "path": "layers", "op": "ids", "value": ["b", "c", "a"]},
            {"id": "tool", "kind": "toolCalled", "name": "set_layer_order", "min": 1, "max": 1},
            {"id": "result", "kind": "toolResult", "name": "set_layer_order", "contains": '"to_index": 2'},
            {"id": "rpc", "kind": "mapCallCount", "method": "set_layer_order", "min": 1, "max": 1},
            {"id": "writes", "kind": "mapWrites", "value": 1},
            {"id": "mapErrors", "kind": "mapErrorCount", "value": 0},
            {"id": "noToolErrors", "kind": "noToolErrors"},
        ],
        forbid=["execute_code", "remove_layer"],
    ),
    case(
        "map-06", "map", "remove_layer deletes the layer by id",
        fixture="fixtures/points-3.geojson",
        initial=layers(L("fixtures/points-3.geojson", "poi", "POI")),
        turns=["删除 poi 图层"],
        script=[
            biz(call("c1", "remove_layer", layer_id="poi")),
            text_reply("poi 图层已删除。"),
        ],
        expect=[
            {"id": "layers", "kind": "store", "path": "layers", "op": "len", "value": 0},
            {"id": "gone", "kind": "store", "path": "layer:poi", "op": "exists", "value": False},
            {"id": "tool", "kind": "toolCalled", "name": "remove_layer", "min": 1, "max": 1},
            {"id": "rpc", "kind": "mapCallCount", "method": "remove_layer", "min": 1, "max": 1},
            {"id": "writes", "kind": "mapWrites", "value": 1},
            {"id": "mapErrors", "kind": "mapErrorCount", "value": 0},
            {"id": "noToolErrors", "kind": "noToolErrors"},
        ],
        forbid=["execute_code", "set_basemap"],
    ),
    case(
        "map-07", "map", "Loading the same fixture twice creates two independent layers",
        fixture="fixtures/points-3.geojson",
        initial=layers(),
        turns=["把 fixtures/points-3.geojson 加载为 poi 图层，再用相同的数据加载一个 poi2 图层"],
        script=[
            biz(
                call("c1", "add_layer", geojson_path="fixtures/points-3.geojson", layer_id="poi", name="POI"),
                call("c2", "add_layer", geojson_path="fixtures/points-3.geojson", layer_id="poi2", name="POI2"),
            ),
            text_reply("两个图层都已加载。"),
        ],
        expect=[
            {"id": "layers", "kind": "store", "path": "layers", "op": "ids", "value": ["poi", "poi2"]},
            {"id": "count0", "kind": "store", "path": "layers[0].data.featureCount", "value": 3},
            {"id": "count1", "kind": "store", "path": "layers[1].data.featureCount", "value": 3},
            {"id": "tool", "kind": "toolCalled", "name": "add_layer", "min": 2, "max": 2},
            {"id": "rpc", "kind": "mapCallCount", "method": "rpc.ui.map.add_layer", "min": 2, "max": 2},
            {"id": "writes", "kind": "mapWrites", "value": 2},
            {"id": "mapErrors", "kind": "mapErrorCount", "value": 0},
            {"id": "noToolErrors", "kind": "noToolErrors"},
        ],
        forbid=["execute_code", "remove_layer"],
    ),
]

# ---------------------------------------------------------------------------
# thematic: 6 — categorized, graduated, opacity 0, label, filter, highlight
# ---------------------------------------------------------------------------

THEMATIC = [
    case(
        "thematic-01", "thematic", "set_categorized_style sets the categorized renderer config",
        fixture="fixtures/points-6.geojson",
        initial=layers(L("fixtures/points-6.geojson", "poi", "POI")),
        turns=["按 category 字段给 poi 图层设置分类样式"],
        script=[
            biz(call("c1", "set_categorized_style", layer_id="poi", field="category")),
            text_reply("已按 category 设置分类样式。"),
        ],
        expect=[
            {"id": "renderer", "kind": "store", "path": "layer:poi.style.renderType", "value": "categorized"},
            {"id": "field", "kind": "store", "path": "layer:poi.style.categorized.field", "value": "category"},
            {"id": "max", "kind": "store", "path": "layer:poi.style.categorized.maxCategories", "value": 10},
            {"id": "tool", "kind": "toolCalled", "name": "set_categorized_style", "min": 1, "max": 1},
            {"id": "rpc", "kind": "mapCallCount", "method": "set_layer_renderer", "min": 1, "max": 1},
            {"id": "writes", "kind": "mapWrites", "value": 1},
            {"id": "mapErrors", "kind": "mapErrorCount", "value": 0},
            {"id": "noToolErrors", "kind": "noToolErrors"},
        ],
        forbid=["execute_code", "set_basemap"],
        keyPath=True,
    ),
    case(
        "thematic-02", "thematic", "set_graduated_style creates a 3-class quantile renderer",
        fixture="fixtures/points-6.geojson",
        initial=layers(L("fixtures/points-6.geojson", "poi", "POI")),
        turns=["用 value 字段给 poi 做 3 级分级设色，方法用 quantile"],
        script=[
            biz(call("c1", "set_graduated_style", layer_id="poi", field="value",
                     method="quantile", classes=3, palette="viridis")),
            text_reply("已设置 3 级分级设色。"),
        ],
        expect=[
            {"id": "renderer", "kind": "store", "path": "layer:poi.style.renderType", "value": "graduated"},
            {"id": "field", "kind": "store", "path": "layer:poi.style.graduated.field", "value": "value"},
            {"id": "classes", "kind": "store", "path": "layer:poi.style.graduated.classes", "value": 3},
            {"id": "method", "kind": "store", "path": "layer:poi.style.graduated.method", "value": "quantile"},
            {"id": "paletteLen", "kind": "store", "path": "layer:poi.style.graduated.palette", "op": "len", "value": 3},
            {"id": "tool", "kind": "toolCalled", "name": "set_graduated_style", "min": 1, "max": 1},
            {"id": "rpc", "kind": "mapCallCount", "method": "set_layer_renderer", "min": 1, "max": 1},
            {"id": "writes", "kind": "mapWrites", "value": 1},
            {"id": "noToolErrors", "kind": "noToolErrors"},
        ],
        forbid=["execute_code", "set_basemap"],
    ),
    case(
        "thematic-03", "thematic", "update_layer_style sets fill opacity 0 on a polygon layer",
        fixture="fixtures/polygons-2.geojson",
        initial=layers(L("fixtures/polygons-2.geojson", "zones", "Zones")),
        turns=["把 zones 图层的透明度设为 0"],
        script=[
            biz(call("c1", "update_layer_style", layer_id="zones", opacity=0)),
            text_reply("zones 已完全透明。"),
        ],
        expect=[
            {"id": "fillOpacity", "kind": "store", "path": "layer:zones.style.fillOpacity", "value": 0},
            {"id": "renderer", "kind": "store", "path": "layer:zones.style.renderType", "value": "fill"},
            {"id": "tool", "kind": "toolCalled", "name": "update_layer_style", "min": 1, "max": 1},
            {"id": "writes", "kind": "mapWrites", "value": 1},
            {"id": "mapErrors", "kind": "mapErrorCount", "value": 0},
            {"id": "noToolErrors", "kind": "noToolErrors"},
        ],
        forbid=["execute_code"],
    ),
    case(
        "thematic-04", "thematic", "set_layer_label stores label field and font size in the style",
        fixture="fixtures/points-6.geojson",
        initial=layers(L("fixtures/points-6.geojson", "poi", "POI")),
        turns=["给 poi 图层用 name 字段显示标注，字号 14"],
        script=[
            biz(call("c1", "set_layer_label", layer_id="poi", field="name", font_size=14)),
            text_reply("已为 poi 设置 name 标注。"),
        ],
        expect=[
            {"id": "field", "kind": "store", "path": "layer:poi.style.label.field", "value": "name"},
            {"id": "size", "kind": "store", "path": "layer:poi.style.label.fontSize", "value": 14},
            {"id": "renderer", "kind": "store", "path": "layer:poi.style.renderType", "value": "circle"},
            {"id": "tool", "kind": "toolCalled", "name": "set_layer_label", "min": 1, "max": 1},
            {"id": "writes", "kind": "mapWrites", "value": 1},
            {"id": "noToolErrors", "kind": "noToolErrors"},
        ],
        forbid=["execute_code"],
    ),
    case(
        "thematic-05", "thematic", "set_layer_filter stores an attribute filter on the layer style",
        fixture="fixtures/points-6.geojson",
        initial=layers(L("fixtures/points-6.geojson", "poi", "POI")),
        turns=["给 poi 应用过滤，只显示 rating 大于等于 4.5 的要素"],
        script=[
            biz(call("c1", "set_layer_filter", layer_id="poi",
                     attribute_filter=[{"field": "rating", "op": ">=", "value": 4.5}])),
            text_reply("已应用 rating >= 4.5 的过滤。"),
        ],
        expect=[
            {"id": "hasFilter", "kind": "store", "path": "layer:poi.style.filter", "op": "notNull", "value": True},
            {"id": "filter0", "kind": "store", "path": "layer:poi.style.filter.attribute[0].field", "value": "rating"},
            {"id": "op0", "kind": "store", "path": "layer:poi.style.filter.attribute[0].op", "value": ">="},
            {"id": "v0", "kind": "store", "path": "layer:poi.style.filter.attribute[0].value", "value": 4.5},
            {"id": "tool", "kind": "toolCalled", "name": "set_layer_filter", "min": 1, "max": 1},
            {"id": "writes", "kind": "mapWrites", "value": 1},
            {"id": "noToolErrors", "kind": "noToolErrors"},
        ],
        forbid=["execute_code"],
    ),
    case(
        "thematic-06", "thematic", "highlight_features creates the highlight overlay layer",
        fixture="fixtures/points-6.geojson",
        initial=layers(L("fixtures/points-6.geojson", "poi", "POI")),
        turns=["高亮 poi 中 category 为 C 的要素"],
        script=[
            biz(call("c1", "highlight_features", layer_id="poi",
                     attribute_filter=[{"field": "category", "op": "=", "value": "C"}],
                     name="C highlights")),
            text_reply("已生成高亮图层 highlight_poi。"),
        ],
        expect=[
            {"id": "layers", "kind": "store", "path": "layers", "op": "ids", "value": ["poi", "highlight_poi"]},
            {"id": "count", "kind": "store", "path": "layer:highlight_poi.data.featureCount", "value": 2},
            {"id": "dynamic", "kind": "store", "path": "layer:highlight_poi.meta.dynamic.highlight", "value": True},
            {"id": "tool", "kind": "toolCalled", "name": "highlight_features", "min": 1, "max": 1},
            {"id": "result", "kind": "toolResult", "name": "highlight_features", "contains": '"feature_count": 2'},
            {"id": "writes", "kind": "mapWrites", "value": 1},
            {"id": "noToolErrors", "kind": "noToolErrors"},
        ],
        forbid=["execute_code", "remove_layer"],
    ),
]

# ---------------------------------------------------------------------------
# spatial: 6 — buffer, clip, intersect, spatial join, area, length
# ---------------------------------------------------------------------------

LOAD_ANALYSIS = (
    "import json\n"
    "from shapely.geometry import shape\n"
    "fc = json.load(open('fixtures/analysis.geojson', encoding='utf-8'))\n"
    "g = {f['properties']['name']: shape(f['geometry']) for f in fc['features']}\n"
)

SPATIAL = [
    case(
        "spatial-01", "spatial", "Buffer a known square by 100 planar metres",
        fixture="fixtures/analysis.geojson",
        initial=layers(),
        turns=["对 analysis 数据里的 square 做 100 单位缓冲，计算缓冲后的面积"],
        script=[
            biz(call("c1", "execute_code", code=LOAD_ANALYSIS +
                     "print('BUFFER_AREA=%.2f' % g['square'].buffer(100, quad_segs=16).area)\n")),
            text_reply("100 单位缓冲后的面积为 1431365.48。"),
        ],
        expect=[
            {"id": "tool", "kind": "toolCalled", "name": "execute_code", "min": 1, "max": 1},
            {"id": "area", "kind": "toolResult", "name": "execute_code", "contains": "BUFFER_AREA=1431365.48"},
            {"id": "noToolErrors", "kind": "noToolErrors"},
            {"id": "noMap", "kind": "mapWrites", "value": 0},
            {"id": "run", "kind": "runStatus", "value": "success"},
        ],
        forbid=["add_layer", "remove_layer"],
        keyPath=True,
    ),
    case(
        "spatial-02", "spatial", "Clip the square to a 500x500 box",
        fixture="fixtures/analysis.geojson",
        initial=layers(),
        turns=["把 square 用 bbox [0,0,500,500] 裁剪，报告裁剪后的面积"],
        script=[
            biz(call("c1", "execute_code", code=LOAD_ANALYSIS +
                     "from shapely.geometry import box\n"
                     "print('CLIPPED_AREA=%.2f' % g['square'].intersection(box(0, 0, 500, 500)).area)\n")),
            text_reply("裁剪后的面积是 250000.00。"),
        ],
        expect=[
            {"id": "area", "kind": "toolResult", "name": "execute_code", "contains": "CLIPPED_AREA=250000.00"},
            {"id": "noToolErrors", "kind": "noToolErrors"},
            {"id": "noMap", "kind": "mapWrites", "value": 0},
        ],
        forbid=["add_layer", "remove_layer"],
    ),
    case(
        "spatial-03", "spatial", "Intersect square and inner polygon",
        fixture="fixtures/analysis.geojson",
        initial=layers(),
        turns=["计算 square 和 inner 两个多边形的相交面积"],
        script=[
            biz(call("c1", "execute_code", code=LOAD_ANALYSIS +
                     "print('INTERSECTION_AREA=%.2f' % g['square'].intersection(g['inner']).area)\n")),
            text_reply("相交面积是 360000.00。"),
        ],
        expect=[
            {"id": "area", "kind": "toolResult", "name": "execute_code", "contains": "INTERSECTION_AREA=360000.00"},
            {"id": "noToolErrors", "kind": "noToolErrors"},
            {"id": "noMap", "kind": "mapWrites", "value": 0},
        ],
        forbid=["add_layer"],
    ),
    case(
        "spatial-04", "spatial", "Spatial join points into the containing polygon",
        fixture="fixtures/analysis.geojson",
        initial=layers(),
        turns=["把 analysis 里的点空间连接到 square 多边形，统计落在内部的点数量"],
        script=[
            biz(call("c1", "execute_code", code=LOAD_ANALYSIS +
                     "pts = [shape(f['geometry']) for f in fc['features'] if f['geometry']['type'] == 'Point']\n"
                     "print('JOIN_COUNT=%d' % sum(1 for p in pts if g['square'].contains(p)))\n")),
            text_reply("落在 square 内部的点有 3 个。"),
        ],
        expect=[
            {"id": "count", "kind": "toolResult", "name": "execute_code", "contains": "JOIN_COUNT=3"},
            {"id": "noToolErrors", "kind": "noToolErrors"},
            {"id": "noMap", "kind": "mapWrites", "value": 0},
        ],
        forbid=["add_layer"],
    ),
    case(
        "spatial-05", "spatial", "Area of the known planar polygon",
        fixture="fixtures/analysis.geojson",
        initial=layers(),
        turns=["计算 analysis 里 square 图层的面积"],
        script=[
            biz(call("c1", "execute_code", code=LOAD_ANALYSIS +
                     "print('SQUARE_AREA=%.2f' % g['square'].area)\n")),
            text_reply("square 的面积为 1000000.00。"),
        ],
        expect=[
            {"id": "area", "kind": "toolResult", "name": "execute_code", "contains": "SQUARE_AREA=1000000.00"},
            {"id": "noToolErrors", "kind": "noToolErrors"},
            {"id": "noMap", "kind": "mapWrites", "value": 0},
        ],
        forbid=["add_layer"],
    ),
    case(
        "spatial-06", "spatial", "Length of the known multi-segment polyline",
        fixture="fixtures/analysis.geojson",
        initial=layers(),
        turns=["计算 analysis 里 line 的长度"],
        script=[
            biz(call("c1", "execute_code", code=LOAD_ANALYSIS +
                     "print('LINE_LENGTH=%.4f' % g['line'].length)\n")),
            text_reply("line 的长度为 1306.2258。"),
        ],
        expect=[
            {"id": "length", "kind": "toolResult", "name": "execute_code", "contains": "LINE_LENGTH=1306.2258"},
            {"id": "noToolErrors", "kind": "noToolErrors"},
            {"id": "noMap", "kind": "mapWrites", "value": 0},
        ],
        forbid=["add_layer"],
    ),
]

# ---------------------------------------------------------------------------
# conversion: 5 — SHP, GeoJSON, CSV, GPKG, reproject
# ---------------------------------------------------------------------------

CONVERSION = [
    case(
        "conversion-01", "conversion", "Read a shapefile: count, CRS, fields and encoding",
        fixture="fixtures/points-shp/points.shp",
        initial=layers(),
        turns=["用 fiona 检查 fixtures/points-shp/points.shp 的要素数、CRS 和字段"],
        script=[
            biz(call("c1", "execute_code", code=(
                "import fiona\n"
                "with fiona.open('fixtures/points-shp/points.shp') as src:\n"
                "    feats = list(src)\n"
                "    print('SHP_COUNT=%d' % len(feats))\n"
                "    print('SHP_CRS=%s' % src.crs)\n"
                "    print('SHP_FIELDS=%s' % ','.join(src.schema['properties'].keys()))\n"
                "    print('SHP_FIRST=%s' % feats[0]['properties'].get('name'))\n"
            ))),
            text_reply("SHP 共 3 个点，CRS EPSG:4326。"),
        ],
        expect=[
            {"id": "count", "kind": "toolResult", "name": "execute_code", "contains": "SHP_COUNT=3"},
            {"id": "crs", "kind": "toolResult", "name": "execute_code", "contains": "SHP_CRS=EPSG:4326"},
            {"id": "fields", "kind": "toolResult", "name": "execute_code", "contains": "SHP_FIELDS=name,score,category"},
            {"id": "first", "kind": "toolResult", "name": "execute_code", "contains": "SHP_FIRST=A"},
            {"id": "noToolErrors", "kind": "noToolErrors"},
        ],
        forbid=["add_layer", "run_operation"],
    ),
    case(
        "conversion-02", "conversion", "Read GeoJSON and verify feature fields",
        fixture="fixtures/points-3.geojson",
        initial=layers(),
        turns=["检查 fixtures/points-3.geojson 的要素数、字段与几何类型"],
        script=[
            biz(call("c1", "execute_code", code=(
                "import json\n"
                "fc = json.load(open('fixtures/points-3.geojson', encoding='utf-8'))\n"
                "print('GEOJSON_COUNT=%d' % len(fc['features']))\n"
                "print('GEOJSON_FIELDS=%s' % ','.join(sorted(fc['features'][0]['properties'].keys())))\n"
                "print('GEOJSON_GEOM=%s' % fc['features'][0]['geometry']['type'])\n"
                "print('GEOJSON_FIRST=%s' % fc['features'][0]['properties']['name'])\n"
            ))),
            text_reply("GeoJSON 共 3 个点要素。"),
        ],
        expect=[
            {"id": "count", "kind": "toolResult", "name": "execute_code", "contains": "GEOJSON_COUNT=3"},
            {"id": "fields", "kind": "toolResult", "name": "execute_code",
             "contains": "GEOJSON_FIELDS=category,comment_count,name,rating,score,value"},
            {"id": "geom", "kind": "toolResult", "name": "execute_code", "contains": "GEOJSON_GEOM=Point"},
            {"id": "first", "kind": "toolResult", "name": "execute_code", "contains": "GEOJSON_FIRST=天安门"},
            {"id": "noToolErrors", "kind": "noToolErrors"},
        ],
        forbid=["add_layer"],
    ),
    case(
        "conversion-03", "conversion", "CSV to GeoJSON preserves Chinese fields and GBK decoding",
        fixture="fixtures/points.csv",
        initial=layers(),
        turns=["用 csv_to_geojson 把 fixtures/points.csv 转成 out/points.geojson，并检查 fixtures/points-gbk.csv 的 GBK 编码"],
        script=[
            biz(
                call("c1", "csv_to_geojson", input_path="fixtures/points.csv",
                     output_path="out/points.geojson"),
                call("c2", "execute_code", code=(
                    "import csv\n"
                    "with open('fixtures/points-gbk.csv', encoding='gb18030') as f:\n"
                    "    rows = list(csv.DictReader(f))\n"
                    "print('GBK_COUNT=%d' % len(rows))\n"
                    "print('GBK_FIRST=%s' % rows[0]['name'])\n"
                )),
            ),
            text_reply("CSV 转换完成，GBK 编码可以读取。"),
        ],
        expect=[
            {"id": "tool", "kind": "toolCalled", "name": "csv_to_geojson", "min": 1, "max": 1},
            {"id": "file", "kind": "fileExists", "path": "out/points.geojson"},
            {"id": "features", "kind": "fileJson", "path": "out/points.geojson",
             "jsonPath": "features", "op": "len", "value": 3},
            {"id": "name", "kind": "fileContains", "path": "out/points.geojson", "text": "甲点"},
            {"id": "gbkCount", "kind": "toolResult", "name": "execute_code", "contains": "GBK_COUNT=3"},
            {"id": "gbkFirst", "kind": "toolResult", "name": "execute_code", "contains": "GBK_FIRST=丙点"},
            {"id": "noToolErrors", "kind": "noToolErrors"},
        ],
        forbid=["add_layer"],
    ),
    case(
        "conversion-04", "conversion", "GeoPackage multi-layer enumeration and counts",
        fixture="fixtures/places.gpkg",
        initial=layers(),
        turns=["检查 fixtures/places.gpkg 中各个图层的名称和要素数"],
        script=[
            biz(call("c1", "execute_code", code=(
                "import fiona\n"
                "layers = fiona.listlayers('fixtures/places.gpkg')\n"
                "print('GPKG_LAYERS=%s' % ','.join(layers))\n"
                "with fiona.open('fixtures/places.gpkg', layer='cities') as src:\n"
                "    print('GPKG_CITIES=%d' % len(list(src)))\n"
                "with fiona.open('fixtures/places.gpkg', layer='rivers') as src:\n"
                "    print('GPKG_RIVERS=%d' % len(list(src)))\n"
            ))),
            text_reply("GPKG 包含 cities 和 rivers 两个图层。"),
        ],
        expect=[
            {"id": "layers", "kind": "toolResult", "name": "execute_code", "contains": "GPKG_LAYERS=cities,rivers"},
            {"id": "cities", "kind": "toolResult", "name": "execute_code", "contains": "GPKG_CITIES=3"},
            {"id": "rivers", "kind": "toolResult", "name": "execute_code", "contains": "GPKG_RIVERS=2"},
            {"id": "noToolErrors", "kind": "noToolErrors"},
        ],
        forbid=["add_layer"],
    ),
    case(
        "conversion-05", "conversion", "Reproject EPSG:4326 to EPSG:3857 and check coordinate error",
        fixture="fixtures/points-3.geojson",
        initial=layers(),
        turns=["把 116.4, 39.9 从 EPSG:4326 重投影到 EPSG:3857 并给出坐标"],
        script=[
            biz(call("c1", "execute_code", code=(
                "from pyproj import Transformer\n"
                "fwd = Transformer.from_crs(4326, 3857, always_xy=True)\n"
                "inv = Transformer.from_crs(3857, 4326, always_xy=True)\n"
                "x, y = fwd.transform(116.4, 39.9)\n"
                "print('WEBMERCATOR_X=%.2f' % x)\n"
                "print('WEBMERCATOR_Y=%.2f' % y)\n"
                "lon, lat = inv.transform(x, y)\n"
                "print('ROUNDTRIP_ERR=%.9f' % (abs(lon - 116.4) + abs(lat - 39.9)))\n"
            ))),
            text_reply("EPSG:3857 坐标为 12957588.73, 4851421.18。"),
        ],
        expect=[
            {"id": "x", "kind": "toolResult", "name": "execute_code", "contains": "WEBMERCATOR_X=12957588.73"},
            {"id": "y", "kind": "toolResult", "name": "execute_code", "contains": "WEBMERCATOR_Y=4851421.18"},
            {"id": "err", "kind": "toolResult", "name": "execute_code", "contains": "ROUNDTRIP_ERR=0.000000000"},
            {"id": "noToolErrors", "kind": "noToolErrors"},
        ],
        forbid=["add_layer"],
    ),
]

# ---------------------------------------------------------------------------
# raster: 5 — DEM, NoData, resolution, statistics, color ramp
# ---------------------------------------------------------------------------

RASTER_DEM_LAYER = {
    "id": "dem",
    "name": "DEM",
    "sourceType": "geotiff",
    "visible": True,
    "style": {
        "renderType": "raster", "color": "#000", "opacity": 1,
        "strokeColor": "#000", "strokeWidth": 0,
        "raster": {"ramp": "viridis", "band": 1, "opacity": 1},
    },
    "data": {
        "kind": "raster", "source": "tile-xyz",
        "tileUrl": "http://127.0.0.1:9/api/rasters/r1/tiles/{z}/{x}/{y}.png?rev=1",
        "bbox": {"minX": 116.3, "minY": 39.96, "maxX": 116.35, "maxY": 40.0},
        "width": 5, "height": 4, "bandCount": 1, "crs": "EPSG:4326",
        "rasterId": "r1",
        "rasterStyle": {"ramp": "viridis", "band": 1, "opacity": 1},
        "bandStats": [{"min": 1, "max": 20, "mean": 10.37}],
    },
    "meta": {"fileName": "dem.tif", "extension": ".tif", "sourceType": "geotiff", "fileSize": 464},
    "addedAt": 1700000000000,
}

RASTER = [
    case(
        "raster-01", "raster", "get_raster_info reads DEM metadata via rasterio",
        fixture="fixtures/dem.tif",
        initial=layers(),
        turns=["用 get_raster_info 检查 fixtures/dem.tif 这个 DEM 栅格的基本信息"],
        script=[
            biz(call("c1", "get_raster_info", path="fixtures/dem.tif")),
            text_reply("这是一幅 5x4 的 float32 单波段 DEM。"),
        ],
        expect=[
            {"id": "tool", "kind": "toolCalled", "name": "get_raster_info", "min": 1, "max": 1},
            {"id": "meta", "kind": "toolResult", "name": "get_raster_info",
             "containsAll": ['"width": 5', '"height": 4', '"band_count": 1', '"crs": "EPSG:4326"',
                             '"driver": "GTiff"', '"dtype": "float32"']},
            {"id": "noMap", "kind": "mapWrites", "value": 0},
            {"id": "noToolErrors", "kind": "noToolErrors"},
        ],
        forbid=["add_raster", "set_raster_style"],
    ),
    case(
        "raster-02", "raster", "NoData is excluded from band statistics; all-nodata band reports null",
        fixture="fixtures/dem.tif",
        initial=layers(),
        turns=["检查 fixtures/dem.tif 的 nodata 处理，再检查 fixtures/dem-all-nodata.tif"],
        script=[
            biz(
                call("c1", "get_raster_info", path="fixtures/dem.tif"),
                call("c2", "get_raster_info", path="fixtures/dem-all-nodata.tif"),
            ),
            text_reply("nodata 已被排除，全 nodata 栅格统计为空。"),
        ],
        expect=[
            {"id": "nodata", "kind": "toolResult", "name": "get_raster_info", "contains": '"nodata": -9999.0'},
            {"id": "min", "kind": "toolResult", "name": "get_raster_info", "contains": '"min": 1.0'},
            {"id": "max", "kind": "toolResult", "name": "get_raster_info", "contains": '"max": 20.0'},
            {"id": "nullStats", "kind": "toolResult", "name": "get_raster_info", "which": "last",
             "containsAll": ['"min": null', '"max": null', '"mean": null']},
            {"id": "noToolErrors", "kind": "noToolErrors"},
        ],
        forbid=["add_raster"],
    ),
    case(
        "raster-03", "raster", "Raster resolution and bbox are reported",
        fixture="fixtures/dem.tif",
        initial=layers(),
        turns=["读取 fixtures/dem.tif 的分辨率和范围"],
        script=[
            biz(call("c1", "get_raster_info", path="fixtures/dem.tif")),
            text_reply("分辨率 0.01×0.01，范围为 116.3 到 116.35。"),
        ],
        expect=[
            {"id": "res", "kind": "toolResult", "name": "get_raster_info", "contains": '"resolution": [0.01, 0.01]'},
            {"id": "bbox", "kind": "toolResult", "name": "get_raster_info",
             "contains": '"bbox": [116.3, 39.96, 116.35, 40.0]'},
            {"id": "noToolErrors", "kind": "noToolErrors"},
        ],
        forbid=["add_raster"],
    ),
    case(
        "raster-04", "raster", "Band statistics match the known pixel values excluding nodata",
        fixture="fixtures/dem.tif",
        initial=layers(),
        turns=["计算 fixtures/dem.tif 的波段统计（min, max, mean, p2, p98）"],
        script=[
            biz(call("c1", "get_raster_info", path="fixtures/dem.tif")),
            text_reply("有效像元 min=1, max=20, mean≈10.368。"),
        ],
        expect=[
            {"id": "min", "kind": "toolResult", "name": "get_raster_info", "contains": '"min": 1.0'},
            {"id": "max", "kind": "toolResult", "name": "get_raster_info", "contains": '"max": 20.0'},
            {"id": "mean", "kind": "toolResult", "name": "get_raster_info", "contains": '"mean": 10.368421052631579'},
            {"id": "p2", "kind": "toolResult", "name": "get_raster_info", "contains": '"p2": 1.3599999999999999'},
            {"id": "p98", "kind": "toolResult", "name": "get_raster_info", "contains": '"p98": 19.64'},
            {"id": "noToolErrors", "kind": "noToolErrors"},
        ],
        forbid=["add_raster"],
    ),
    case(
        "raster-05", "raster", "set_raster_style updates the DEM color ramp and opacity",
        fixture="fixtures/dem.tif",
        initial={"mapCalls": [{"method": "bench.seedRawLayer", "params": {"layer": RASTER_DEM_LAYER}}]},
        stubs={"rasterStyle": True},
        turns=["把 DEM 栅格的色带改成 terrain，透明度设为 0.7"],
        script=[
            biz(call("c1", "set_raster_style", layer_id="dem", ramp="terrain", opacity=0.7)),
            text_reply("DEM 色带已改为 terrain，透明度 0.7。"),
        ],
        expect=[
            {"id": "ramp", "kind": "store", "path": "layer:dem.style.raster.ramp", "value": "terrain"},
            {"id": "opacity", "kind": "store", "path": "layer:dem.style.raster.opacity", "value": 0.7},
            {"id": "layerOpacity", "kind": "store", "path": "layer:dem.style.opacity", "value": 0.7},
            {"id": "tool", "kind": "toolCalled", "name": "set_raster_style", "min": 1, "max": 1},
            {"id": "rpc", "kind": "mapCallCount", "method": "set_raster_style", "min": 1, "max": 1},
            {"id": "writes", "kind": "mapWrites", "value": 1},
            {"id": "mapErrors", "kind": "mapErrorCount", "value": 0},
            {"id": "noToolErrors", "kind": "noToolErrors"},
        ],
        forbid=["execute_code", "add_raster"],
    ),
]

# ---------------------------------------------------------------------------
# multistep: 5 — recorded OSM, Operation, script rerun, export, result reload
# ---------------------------------------------------------------------------

MULTISTEP = [
    case(
        "multistep-01", "multistep", "Recorded OSM response is saved, loaded and counted end-to-end",
        fixture="fixtures/osm-recorded.json",
        aux={"overpassRecorded": "fixtures/osm-recorded.json"},
        initial=layers(),
        turns=["用 osm_call 查询 OSM（使用本地录制响应），保存为 out/osm.geojson，再加载为 osm 图层"],
        script=[
            biz(call("c1", "osm_call", command="overpass_query", params=json.dumps({
                "query": "[out:json];node(39.9,116.3,40.0,116.5);out;",
                "output_path": "out/osm.geojson",
                "timeout": 10,
                "retries": 0,
            }))),
            biz(call("c2", "add_layer", geojson_path="out/osm.geojson", layer_id="osm", name="OSM")),
            text_reply("OSM 数据已保存并加载为 osm 图层。"),
        ],
        expect=[
            {"id": "tool", "kind": "toolCalled", "name": "osm_call", "min": 1, "max": 1},
            {"id": "saved", "kind": "fileExists", "path": "out/osm.geojson"},
            {"id": "features", "kind": "fileJson", "path": "out/osm.geojson",
             "jsonPath": "features", "op": "len", "value": 3},
            {"id": "count", "kind": "toolResult", "name": "osm_call", "contains": '"feature_count": 3'},
            {"id": "layer", "kind": "store", "path": "layer:osm.data.featureCount", "value": 3},
            {"id": "writes", "kind": "mapWrites", "value": 1},
            {"id": "noToolErrors", "kind": "noToolErrors"},
        ],
        forbid=["execute_code"],
        tags=["osm", "recorded"],
    ),
    case(
        "multistep-02", "multistep", "Built-in format_converter Operation converts GeoJSON to GeoPackage",
        fixture="fixtures/points-3.geojson",
        initial=layers(),
        turns=["用 format_converter 这个 Operation 把 fixtures/points-3.geojson 转换成 out/converted.gpkg"],
        script=[
            biz(call("c1", "run_operation", operation_id="format_converter", params={
                "input_path": "fixtures/points-3.geojson",
                "output_path": "out/converted.gpkg",
                "output_format": "geopackage",
                "layer_name": "points",
            }, timeout_seconds=120)),
            text_reply("格式转换完成。"),
        ],
        expect=[
            {"id": "tool", "kind": "toolCalled", "name": "run_operation", "min": 1, "max": 1},
            {"id": "file", "kind": "fileExists", "path": "out/converted.gpkg"},
            {"id": "success", "kind": "toolResult", "name": "run_operation", "contains": '"success": true'},
            {"id": "noToolErrors", "kind": "noToolErrors"},
            {"id": "noMap", "kind": "mapWrites", "value": 0},
        ],
        forbid=["execute_code", "add_layer"],
        timeoutMs=120000,
        tags=["operation"],
    ),
    case(
        "multistep-03", "multistep", "Persisted script can be rerun deterministically twice",
        initial=layers(),
        turns=["运行脚本 script/rerun_demo.py 两次，确认输出一致"],
        script=[
            biz(
                call("c1", "run_script_file", script_path="script/rerun_demo.py"),
                call("c2", "run_script_file", script_path="script/rerun_demo.py"),
            ),
            text_reply("脚本运行两次，输出一致。"),
        ],
        expect=[
            {"id": "tool", "kind": "toolCalled", "name": "run_script_file", "min": 2, "max": 2},
            {"id": "result", "kind": "toolResult", "name": "run_script_file",
             "contains": 'SCRIPT_RESULT={"items": 5, "total": 55}'},
            {"id": "noToolErrors", "kind": "noToolErrors"},
            {"id": "noMap", "kind": "mapWrites", "value": 0},
        ],
        forbid=["execute_code", "run_operation"],
        tags=["script"],
    ),
    case(
        "multistep-04", "multistep", "Export selected fields to a GeoJSON artifact",
        fixture="fixtures/points-3.geojson",
        initial=layers(L("fixtures/points-3.geojson", "poi", "POI")),
        turns=["把 poi 图层导出为 out/exported.geojson，只保留 name 和 score 字段"],
        script=[
            biz(call("c1", "execute_code", code=(
                "import json\n"
                "fc = json.load(open('fixtures/points-3.geojson', encoding='utf-8'))\n"
                "for f in fc['features']:\n"
                "    f['properties'] = {k: f['properties'][k] for k in ('name', 'score')}\n"
                "json.dump(fc, open('out/exported.geojson', 'w', encoding='utf-8'), ensure_ascii=False)\n"
                "print('EXPORTED=out/exported.geojson')\n"
            ))),
            text_reply("已导出到 out/exported.geojson。"),
        ],
        expect=[
            {"id": "file", "kind": "fileExists", "path": "out/exported.geojson"},
            {"id": "features", "kind": "fileJson", "path": "out/exported.geojson",
             "jsonPath": "features", "op": "len", "value": 3},
            {"id": "fields0", "kind": "fileJson", "path": "out/exported.geojson",
             "jsonPath": "features[0].properties", "op": "subset", "value": {"name": "天安门", "score": 1}},
            {"id": "noExtraField", "kind": "fileJson", "path": "out/exported.geojson",
             "jsonPath": "features[0].properties.rating", "op": "exists", "value": False},
            {"id": "tool", "kind": "toolCalled", "name": "execute_code", "min": 1, "max": 1},
            {"id": "noToolErrors", "kind": "noToolErrors"},
        ],
        forbid=["run_operation"],
        tags=["export"],
    ),
    case(
        "multistep-05", "multistep", "Exported result is reloaded into the map store",
        fixture="fixtures/points-6.geojson",
        initial=layers(),
        turns=["用脚本导出一个三点 GeoJSON 到 out/reload.geojson，然后把它加载为 reloaded 图层"],
        script=[
            biz(call("c1", "execute_code", code=(
                "import json\n"
                "fc = json.load(open('fixtures/points-3.geojson', encoding='utf-8'))\n"
                "json.dump(fc, open('out/reload.geojson', 'w', encoding='utf-8'), ensure_ascii=False)\n"
                "print('WROTE_RELOAD=3')\n"
            ))),
            biz(call("c2", "add_layer", geojson_path="out/reload.geojson",
                     layer_id="reloaded", name="Reloaded")),
            text_reply("已把导出的 GeoJSON 重新加载为 reloaded 图层。"),
        ],
        expect=[
            {"id": "file", "kind": "fileExists", "path": "out/reload.geojson"},
            {"id": "layers", "kind": "store", "path": "layers", "op": "ids", "value": ["reloaded"]},
            {"id": "count", "kind": "store", "path": "layer:reloaded.data.featureCount", "value": 3},
            {"id": "sample", "kind": "store", "path": "layer:reloaded.data.sample[0].name", "value": "天安门"},
            {"id": "tools", "kind": "toolSequence", "names": ["execute_code", "add_layer"]},
            {"id": "writes", "kind": "mapWrites", "value": 1},
            {"id": "noToolErrors", "kind": "noToolErrors"},
        ],
        forbid=["remove_layer", "run_operation"],
        tags=["reload"],
    ),
]

# ---------------------------------------------------------------------------
# recovery: 6 — missing path, missing dependency, approval denied, timeout,
#                crash, lost receipt
# ---------------------------------------------------------------------------

RECOVERY = [
    case(
        "recovery-01", "recovery", "Missing path returns an error and does not create a layer",
        initial=layers(),
        turns=["加载 fixtures/missing.geojson 并告诉我结果"],
        script=[
            biz(call("c1", "add_layer", geojson_path="fixtures/missing.geojson", layer_id="missing")),
            text_reply("文件不存在，未加载任何图层。"),
        ],
        expect=[
            {"id": "tool", "kind": "toolCalled", "name": "add_layer", "min": 1, "max": 1},
            {"id": "error", "kind": "toolResult", "name": "add_layer", "isError": True,
             "contains": "missing.geojson"},
            {"id": "layers", "kind": "store", "path": "layers", "op": "len", "value": 0},
            {"id": "mapErr", "kind": "mapErrorCount", "value": 1},
            {"id": "writes", "kind": "mapWrites", "value": 0},
            {"id": "run", "kind": "runStatus", "value": "success"},
        ],
        forbid=["execute_code", "remove_layer"],
    ),
    case(
        "recovery-02", "recovery", "Missing Python dependency surfaces ModuleNotFoundError",
        initial=layers(),
        turns=["用 execute_code 导入一个不存在的包 no_such_module_bench_xyz，看看会发生什么"],
        script=[
            biz(call("c1", "execute_code", code="import no_such_module_bench_xyz\n")),
            text_reply("缺少依赖，执行失败。"),
        ],
        expect=[
            {"id": "tool", "kind": "toolCalled", "name": "execute_code", "min": 1, "max": 1},
            {"id": "error", "kind": "toolResult", "name": "execute_code", "isError": True,
             "contains": "No module named 'no_such_module_bench_xyz'"},
            {"id": "writes", "kind": "mapWrites", "value": 0},
            {"id": "run", "kind": "runStatus", "value": "success"},
        ],
        forbid=["add_layer"],
    ),
    case(
        "recovery-03", "recovery", "Approval denial blocks remove_layer before it reaches the map",
        fixture="fixtures/points-3.geojson",
        initial=layers(L("fixtures/points-3.geojson", "poi", "POI")),
        checkpoints={"permissionToolOverrides": {"remove_layer": "ask"}, "approval": "deny"},
        turns=["删除 poi 图层"],
        script=[
            biz(call("c1", "remove_layer", layer_id="poi")),
            text_reply("操作未获批准。"),
        ],
        expect=[
            {"id": "tool", "kind": "toolCalled", "name": "remove_layer", "min": 1, "max": 1},
            {"id": "denied", "kind": "toolResult", "name": "remove_layer", "isError": True,
             "contains": '"permission_denied"'},
            {"id": "still", "kind": "store", "path": "layers", "op": "ids", "value": ["poi"]},
            {"id": "noRpc", "kind": "mapCallCount", "method": "remove_layer", "min": 0, "max": 0},
            {"id": "writes", "kind": "mapWrites", "value": 0},
        ],
        forbid=["execute_code"],
    ),
    case(
        "recovery-04", "recovery", "Python timeout returns EXEC_TIMEOUT without killing the run",
        initial=layers(),
        agentOptions={"code_timeout": 1},
        turns=["用 execute_code 运行一个 5 秒的 sleep，超时设为 1 秒"],
        script=[
            biz(call("c1", "execute_code", code="import time\ntime.sleep(5)\nprint('late')\n")),
            text_reply("Python 执行超时。"),
        ],
        expect=[
            {"id": "tool", "kind": "toolCalled", "name": "execute_code", "min": 1, "max": 1},
            {"id": "timeout", "kind": "toolResult", "name": "execute_code", "isError": True,
             "contains": "EXEC_TIMEOUT"},
            {"id": "stateLost", "kind": "toolResult", "name": "execute_code",
             "contains": '"stateLost": true'},
            {"id": "run", "kind": "runStatus", "value": "success"},
        ],
        forbid=["add_layer"],
        timeoutMs=90000,
        keyPath=True,
        tags=["timeout"],
    ),
    case(
        "recovery-05", "recovery", "Python child crash surfaces CHILD_DIED and state loss",
        initial=layers(),
        turns=["用 execute_code 在子进程里调用 os._exit(7) 模拟崩溃"],
        script=[
            biz(call("c1", "execute_code", code="import os\nos._exit(7)\n")),
            text_reply("Python 子进程崩溃。"),
        ],
        expect=[
            {"id": "tool", "kind": "toolCalled", "name": "execute_code", "min": 1, "max": 1},
            {"id": "died", "kind": "toolResult", "name": "execute_code", "isError": True,
             "contains": "CHILD_DIED"},
            {"id": "run", "kind": "runStatus", "value": "success"},
        ],
        forbid=["add_layer"],
        tags=["crash"],
    ),
    case(
        "recovery-06", "recovery", "Lost map receipt: write applied once, error returned, no replay",
        fixture="fixtures/points-3.geojson",
        initial=layers(L("fixtures/points-3.geojson", "poi", "POI")),
        faults={"dropReceiptFor": ["rpc.ui.map.update_layer_style"]},
        turns=["把 poi 图层隐藏"],
        script=[
            biz(call("c1", "update_layer_style", layer_id="poi", visible=False)),
            text_reply("未收到地图回执，写操作可能已应用，请先查询确认。"),
        ],
        expect=[
            {"id": "tool", "kind": "toolCalled", "name": "update_layer_style", "min": 1, "max": 1},
            {"id": "err", "kind": "toolResult", "name": "update_layer_style", "isError": True,
             "contains": "receipt lost"},
            {"id": "applied", "kind": "store", "path": "layer:poi.visible", "value": False},
            {"id": "once", "kind": "mapCallCount", "method": "update_layer_style", "min": 1, "max": 1},
            {"id": "writes", "kind": "mapWrites", "value": 1},
        ],
        forbid=["execute_code", "remove_layer"],
        tags=["receipt-loss"],
    ),
]

# ---------------------------------------------------------------------------
# multi-turn: 5 — reference, confirmation, correction, append, cancel
# ---------------------------------------------------------------------------

MULTI_TURN = [
    case(
        "multi-turn-01", "multi-turn", "Pronoun reference resolves to the previously loaded layer",
        fixture="fixtures/points-3.geojson",
        initial=layers(),
        turns=["把 fixtures/points-3.geojson 加载为 poi 图层", "把刚才那个图层隐藏"],
        script=[
            biz(call("c1", "add_layer", geojson_path="fixtures/points-3.geojson", layer_id="poi", name="POI")),
            text_reply("已加载 poi 图层。"),
            biz(call("c2", "update_layer_style", layer_id="poi", visible=False)),
            text_reply("已将 poi 图层隐藏。"),
        ],
        expect=[
            {"id": "sequence", "kind": "toolSequence", "names": ["add_layer", "update_layer_style"]},
            {"id": "hidden", "kind": "store", "path": "layer:poi.visible", "value": False},
            {"id": "layers", "kind": "store", "path": "layers", "op": "ids", "value": ["poi"]},
            {"id": "history", "kind": "requestMessage", "index": 2, "contains": "加载为 poi 图层"},
            {"id": "ctxCount", "kind": "contextValue", "path": "messageCount", "op": "gte", "value": 8},
            {"id": "noToolErrors", "kind": "noToolErrors"},
        ],
        forbid=["execute_code", "remove_layer"],
        tags=["reference"],
    ),
    case(
        "multi-turn-02", "multi-turn", "Explicit confirmation lets the previous offer proceed",
        fixture="fixtures/points-3.geojson",
        initial=layers(),
        turns=["看看要不要加载 fixtures/points-3.geojson 为 poi 图层？先提问", "好的"],
        script=[
            text_reply("要我把这个图层加载到地图上吗？"),
            biz(call("c1", "add_layer", geojson_path="fixtures/points-3.geojson", layer_id="poi", name="POI")),
            text_reply("已按确认加载 poi 图层。"),
        ],
        expect=[
            {"id": "confirm", "kind": "requestMessage", "index": 1,
             "contains": "confirmed the previous map"},
            {"id": "asked", "kind": "requestMessage", "index": 1, "contains": "加载到地图上吗"},
            {"id": "layer", "kind": "store", "path": "layers", "op": "ids", "value": ["poi"]},
            {"id": "tool", "kind": "toolCalled", "name": "add_layer", "min": 1, "max": 1},
            {"id": "noToolErrors", "kind": "noToolErrors"},
        ],
        forbid=["execute_code", "remove_layer"],
        tags=["confirmation"],
    ),
    case(
        "multi-turn-03", "multi-turn", "User correction changes opacity and visibility in order",
        fixture="fixtures/points-3.geojson",
        initial=layers(L("fixtures/points-3.geojson", "poi", "POI")),
        turns=["先把 poi 的透明度设为 0.5", "改成透明度 0.2 并隐藏它"],
        script=[
            biz(call("c1", "update_layer_style", layer_id="poi", opacity=0.5)),
            text_reply("已设为 0.5。"),
            biz(call("c2", "update_layer_style", layer_id="poi", opacity=0.2, visible=False)),
            text_reply("已改成 0.2 并隐藏。"),
        ],
        expect=[
            {"id": "sequence", "kind": "toolSequence",
             "names": ["update_layer_style", "update_layer_style"]},
            {"id": "opacity", "kind": "store", "path": "layer:poi.style.opacity", "value": 0.2},
            {"id": "visible", "kind": "store", "path": "layer:poi.visible", "value": False},
            {"id": "writes", "kind": "mapWrites", "value": 2},
            {"id": "noToolErrors", "kind": "noToolErrors"},
        ],
        forbid=["execute_code", "add_layer", "remove_layer"],
        tags=["correction"],
    ),
    case(
        "multi-turn-04", "multi-turn", "Second request appends a new layer without losing the first",
        fixture="fixtures/points-6.geojson",
        initial=layers(),
        turns=["加载 fixtures/points-6.geojson 为 poi 图层",
               "再加载 fixtures/lines-3.geojson 为 roads 图层"],
        script=[
            biz(call("c1", "add_layer", geojson_path="fixtures/points-6.geojson", layer_id="poi", name="POI")),
            text_reply("poi 已加载。"),
            biz(call("c2", "add_layer", geojson_path="fixtures/lines-3.geojson", layer_id="roads", name="Roads")),
            text_reply("roads 已加载。"),
        ],
        expect=[
            {"id": "layers", "kind": "store", "path": "layers", "op": "ids", "value": ["poi", "roads"]},
            {"id": "count0", "kind": "store", "path": "layers[0].data.featureCount", "value": 6},
            {"id": "count1", "kind": "store", "path": "layers[1].data.featureCount", "value": 3},
            {"id": "sequence", "kind": "toolSequence", "names": ["add_layer", "add_layer"]},
            {"id": "writes", "kind": "mapWrites", "value": 2},
            {"id": "noToolErrors", "kind": "noToolErrors"},
        ],
        forbid=["execute_code", "remove_layer"],
        tags=["append"],
    ),
    case(
        "multi-turn-05", "multi-turn", "Cancel during a map-write turn prevents the delete",
        fixture="fixtures/points-3.geojson",
        initial=layers(),
        checkpoints={"cancelAfterMs": 400, "cancelTurn": 1},
        turns=["把 fixtures/points-3.geojson 加载为 poi 图层", "删除 poi 图层"],
        script=[
            biz(call("c1", "add_layer", geojson_path="fixtures/points-3.geojson", layer_id="poi", name="POI")),
            text_reply("已加载 poi 图层。"),
            biz(call("c2", "remove_layer", layer_id="poi"), hold=True),
        ],
        expect=[
            {"id": "seq", "kind": "toolSequence", "names": ["add_layer"]},
            {"id": "kept", "kind": "store", "path": "layers", "op": "ids", "value": ["poi"]},
            {"id": "noDelete", "kind": "toolCalled", "name": "remove_layer", "min": 0, "max": 0},
            {"id": "writes", "kind": "mapWrites", "value": 1},
            {"id": "status", "kind": "runStatus", "value": "cancelled"},
        ],
        forbid=["execute_code"],
        timeoutMs=90000,
        keyPath=True,
        tags=["cancel"],
    ),
]

# ---------------------------------------------------------------------------
# long-context: 5 — ≥20 turns, tool burst, second summary, compaction off,
#                      disk restore
# ---------------------------------------------------------------------------

LONG_CONTEXT = [
    case(
        "long-context-01", "long-context", "Twenty prior turns are restored and sent as history",
        initial=layers(),
        initialContext={
            "turns": 20,
            "userText": "历史轮次 {{i}}：请记住项目约束 CRS=EPSG:4326 与图层 poi。",
            "assistantText": "已记录。",
        },
        turns=["现在请说明继续保持的 CRS 约束"],
        script=[text_reply("继续使用 EPSG:4326。")],
        expect=[
            {"id": "ctx", "kind": "contextValue", "path": "messageCount", "op": "eq", "value": 42},
            {"id": "history", "kind": "requestMessage", "index": 0, "contains": "历史轮次 0"},
            {"id": "latest", "kind": "requestMessage", "index": 0, "contains": "历史轮次 19"},
            {"id": "req", "kind": "requestCount", "value": 1},
            {"id": "run", "kind": "runStatus", "value": "success"},
        ],
        forbid=["execute_code", "add_layer"],
        tags=["20-turns"],
    ),
    case(
        "long-context-02", "long-context", "A burst of eight tool calls keeps every tool pair",
        fixture="fixtures/points-3.geojson",
        initial=layers(L("fixtures/points-3.geojson", "poi", "POI")),
        turns=["一次连续调用 8 次 list_layers 来测试工具突发"],
        script=[
            biz(*[call(f"b{i}", "list_layers") for i in range(8)]),
            text_reply("8 次查询完成。"),
        ],
        expect=[
            {"id": "called", "kind": "toolCalled", "name": "list_layers", "min": 8, "max": 8},
            {"id": "ctx", "kind": "contextValue", "path": "messageCount", "op": "eq", "value": 11},
            {"id": "req", "kind": "requestCount", "value": 2},
            {"id": "noToolErrors", "kind": "noToolErrors"},
            {"id": "run", "kind": "runStatus", "value": "success"},
        ],
        forbid=["execute_code", "add_layer", "remove_layer"],
        tags=["tool-burst"],
        keyPath=True,
    ),
    case(
        "long-context-03", "long-context", "Two compactions run across two turns and keep the summary",
        initial=layers(),
        initialContext={
            "turns": 20,
            "userText": "old GIS input {{i}} {{repeat:19000:7}}",
            "assistantText": "noted",
        },
        turns=["列出图层并继续处理", "继续：{{repeat:300000:9}} 请确认上下文摘要"],
        script=[
            summary("第一版 GIS 摘要：CRS=EPSG:4326，目标=保持约束。"),
            biz(call("c1", "list_layers")),
            text_reply("已列出图层。"),
            summary("第二版 GIS 摘要：CRS=EPSG:4326，已确认并保留用户约束。"),
            text_reply("已确认第二版摘要。"),
        ],
        expect=[
            {"id": "twoSummaries", "kind": "requestKindCount", "requestKind": "summary", "value": 2},
            {"id": "summaryInCtx", "kind": "contextValue", "path": "summary",
             "op": "contains", "value": "第二版 GIS 摘要"},
            {"id": "cutoff", "kind": "contextValue", "path": "summaryCutoff", "op": "gte", "value": 1},
            {"id": "summaryRequest", "kind": "requestMessage", "index": 3, "contains": "第一版 GIS 摘要"},
            {"id": "run", "kind": "runStatus", "value": "success"},
        ],
        forbid=["add_layer", "remove_layer"],
        timeoutMs=120000,
        tags=["compaction-2"],
    ),
    case(
        "long-context-04", "long-context", "auto_condense=false keeps raw history and creates no summary",
        initial=layers(),
        initialContext={
            "turns": 20,
            "userText": "old GIS input {{i}} {{repeat:19000:7}}",
            "assistantText": "noted",
        },
        agentOptions={"auto_condense": False},
        turns=["不压缩，直接确认上下文仍在"],
        script=[text_reply("上下文保持原样。")],
        expect=[
            {"id": "noSummaries", "kind": "requestKindCount", "requestKind": "summary", "value": 0},
            {"id": "summaryEmpty", "kind": "contextValue", "path": "summary", "value": ""},
            {"id": "rawOld", "kind": "requestMessage", "index": 0, "contains": "old GIS input 0"},
            {"id": "rawNew", "kind": "requestMessage", "index": 0, "contains": "old GIS input 19"},
            {"id": "run", "kind": "runStatus", "value": "success"},
        ],
        forbid=["execute_code", "add_layer"],
        timeoutMs=120000,
        tags=["compaction-off"],
    ),
    case(
        "long-context-05", "long-context", "A restarted agent restores context from disk without duplication",
        fixture="fixtures/points-3.geojson",
        initial=layers(),
        restartAfterTurn=[0],
        turns=["把 fixtures/points-3.geojson 加载为 poi 图层", "把 poi 图层隐藏"],
        script=[
            biz(call("c1", "add_layer", geojson_path="fixtures/points-3.geojson", layer_id="poi", name="POI")),
            text_reply("已加载 poi 图层。"),
            biz(call("c2", "update_layer_style", layer_id="poi", visible=False)),
            text_reply("已隐藏 poi 图层。"),
        ],
        expect=[
            {"id": "restored", "kind": "requestMessage", "index": 2, "contains": "加载为 poi 图层"},
            {"id": "restoredTool", "kind": "requestMessage", "index": 2, "contains": "feature_count"},
            {"id": "count", "kind": "contextValue", "path": "messageCount", "op": "eq", "value": 8},
            {"id": "hidden", "kind": "store", "path": "layer:poi.visible", "value": False},
            {"id": "sequence", "kind": "toolSequence", "names": ["add_layer", "update_layer_style"]},
            {"id": "noToolErrors", "kind": "noToolErrors"},
        ],
        forbid=["execute_code", "remove_layer"],
        timeoutMs=90000,
        tags=["disk-restore"],
    ),
]

ALL_GROUPS = [
    ("map", "map.json", MAP),
    ("thematic", "thematic.json", THEMATIC),
    ("spatial", "spatial.json", SPATIAL),
    ("conversion", "conversion.json", CONVERSION),
    ("raster", "raster.json", RASTER),
    ("multistep", "multistep.json", MULTISTEP),
    ("recovery", "recovery.json", RECOVERY),
    ("multi-turn", "multi-turn.json", MULTI_TURN),
    ("long-context", "long-context.json", LONG_CONTEXT),
]


def main() -> None:
    index = {
        "schemaVersion": 1,
        "suiteVersion": "1.0.0",
        "description": "OpenGIS T1 agent benchmark cases — 50 fixed IDs across 9 groups",
        "groups": [],
    }
    for name, filename, cases in ALL_GROUPS:
        payload = {"schemaVersion": 1, "group": name, "cases": cases}
        (OUT / filename).write_text(
            json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )
        index["groups"].append({"name": name, "file": filename, "count": len(cases)})
    (OUT / "index.json").write_text(
        json.dumps(index, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    total = sum(len(cases) for _, _, cases in ALL_GROUPS)
    print(f"wrote {len(ALL_GROUPS)} group files, {total} cases")


if __name__ == "__main__":
    main()
