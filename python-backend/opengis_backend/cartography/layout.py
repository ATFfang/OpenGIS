"""Preflight and render a single map frame at a fixed physical page size."""

from __future__ import annotations

import html
import math
import re
import warnings
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from matplotlib.backends.backend_agg import FigureCanvasAgg
from matplotlib.backends.backend_pdf import PdfPages
from matplotlib.colors import LinearSegmentedColormap, to_rgba
from matplotlib.figure import Figure
from matplotlib.font_manager import FontProperties
from matplotlib.lines import Line2D
from matplotlib.patches import Patch, Rectangle
from PIL import Image
from pyproj import Geod

PAPERS = {"A4": (210, 297), "A3": (297, 420)}
MM_PER_INCH = 25.4
GEOD = Geod(ellps="WGS84")


class LayoutError(ValueError):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


@dataclass(frozen=True)
class LayoutPlan:
    page_mm: tuple[float, float]
    frame_mm: tuple[float, float, float, float]
    dpi: int
    template: str
    inset_mm: tuple[float, float, float, float] | None = None

    @property
    def capture_px(self) -> tuple[int, int]:
        return tuple(_pixels(mm, self.dpi) for mm in self.frame_mm[2:])

    @property
    def inset_px(self) -> tuple[int, int] | None:
        return tuple(_pixels(mm, self.dpi) for mm in self.inset_mm[2:]) if self.inset_mm else None


def _pixels(mm: float, dpi: int) -> int:
    return math.floor(mm * dpi / MM_PER_INCH + 0.5)


def plan_layout(
    paper: str = "A4", orientation: str = "landscape", dpi: int = 300,
    template: str = "standard",
) -> LayoutPlan:
    if paper not in PAPERS or orientation not in {"portrait", "landscape"}:
        raise LayoutError("INVALID_LAYOUT", "Use A4 or A3 and portrait or landscape")
    if type(dpi) is not int or not 72 <= dpi <= 600:
        raise LayoutError("INVALID_LAYOUT", "DPI must be an integer from 72 through 600")
    if template not in {"academic", "standard", "modern", "atlas"}:
        raise LayoutError("INVALID_LAYOUT", "Unknown layout template")
    width, height = PAPERS[paper]
    if orientation == "landscape":
        width, height = height, width
    sidebar = {"academic": 58, "standard": 67, "modern": 72, "atlas": 89}[template]
    top = 30 if template == "modern" else 24
    inset = (width - sidebar + 5, top + 16, sidebar - 15, 43) if template == "atlas" else None
    return LayoutPlan((width, height), (10, top, width - sidebar - 10, height - top - 26), dpi, template, inset)


def _scale_mm(metadata: dict[str, Any], frame_width: float) -> tuple[float, float] | None:
    measure = metadata.get("measurement")
    if not measure or metadata["camera"]["pitch"] != 0:
        return None
    (lon_a, lat_a), (lon_b, lat_b) = measure["endpoints"]
    fraction = measure["sampleWidthFraction"]
    if not 0 < fraction <= 1:
        raise LayoutError("INVALID_METADATA", "Invalid scale sample width")
    _, _, meters = GEOD.inv(lon_a, lat_a, lon_b, lat_b)
    if not math.isfinite(meters) or meters <= 0:
        return None
    meters_per_mm = meters / (frame_width * fraction)
    maximum = min(frame_width * 0.24, 42) * meters_per_mm
    base = 10 ** math.floor(math.log10(maximum))
    length = max(step * base for step in (1, 2, 5) if step * base <= maximum)
    return length / meters_per_mm, length


def _plain_text(value: str) -> str:
    return html.unescape(re.sub(r"<[^>]+>", "", value)).strip()


def compose_map(
    image_path: Path, metadata: dict[str, Any], plan: LayoutPlan, output_dir: Path,
    *, title: str = "", source: str = "", formats: tuple[str, ...] = ("png", "pdf"),
    legend: bool = True, north_arrow: bool = True, scale_bar: bool = True,
    legend_position: str = "right", north_arrow_style: str = "simple",
    legend_font_size: float = 8, title_font_size: float | None = None,
    font_path: Path | None = None,
    inset: tuple[Path, dict[str, Any]] | None = None,
    pdf_book: PdfPages | None = None,
) -> dict[str, Any]:
    """Compose the page and return the preview, outputs and diagnostics."""
    if not formats or not set(formats) <= {"png", "pdf"}:
        raise LayoutError("INVALID_LAYOUT", "Choose PNG, PDF or both")
    if legend_position not in ("right", "bottom-left") or north_arrow_style not in ("simple", "compass"):
        raise LayoutError("INVALID_LAYOUT", "Choose a supported legend position and north arrow style")
    if metadata.get("schemaVersion") != 1:
        raise LayoutError("INVALID_METADATA", "Unsupported capture metadata version")
    if (metadata.get("widthPx"), metadata.get("heightPx")) != plan.capture_px:
        raise LayoutError("RECAPTURE_REQUIRED", f"Capture the frame at {plan.capture_px} pixels")
    page_w, page_h = plan.page_mm
    left, top, frame_w, frame_h = plan.frame_mm
    font = FontProperties(fname=font_path) if font_path else FontProperties()
    # Matplotlib's PDF fonttype 42 keeps TrueType text embedded and selectable.
    from matplotlib import rc_context

    if bool(inset) != bool(plan.inset_mm):
        raise LayoutError("INVALID_LAYOUT", "The atlas template requires a separate inset capture")

    fig = Figure(figsize=(_pixels(page_w, plan.dpi) / plan.dpi,
                          _pixels(page_h, plan.dpi) / plan.dpi),
                 dpi=plan.dpi, facecolor="white")
    canvas = FigureCanvasAgg(fig)
    def draw_frame(path, facts, rect, expected):
        if facts.get("schemaVersion") != 1 or (facts.get("widthPx"), facts.get("heightPx")) != expected:
            raise LayoutError("RECAPTURE_REQUIRED", f"Capture the frame at {expected} pixels")
        with Image.open(path) as image:
            if image.format != "PNG" or image.size != expected:
                raise LayoutError("INVALID_METADATA", "Map PNG dimensions disagree with capture metadata")
            rgba = image.convert("RGBA")
            if rgba.getchannel("A").getbbox() is None:
                raise LayoutError("EMPTY_MAP", "The map is fully transparent")
        x, y, width, height = rect
        axis = fig.add_axes((x / page_w, 1 - (y + height) / page_h, width / page_w, height / page_h))
        axis.imshow(rgba, interpolation="none", aspect="auto")
        axis.set_xticks([])
        axis.set_yticks([])
        for spine in axis.spines.values():
            spine.set_linewidth(0.45)
        return axis

    frame = draw_frame(image_path, metadata, plan.frame_mm, plan.capture_px)
    if inset:
        draw_frame(*inset, plan.inset_mm, plan.inset_px)

    def label(x: float, y: float, value: str, **kwargs):
        return fig.text(x / page_w, 1 - y / page_h, value, va="top",
                        fontproperties=font, parse_math=False, **kwargs)

    checked = []
    if title:
        checked.append((label(left, 9, title, fontsize=title_font_size or {"standard": 17, "modern": 22}.get(plan.template, 14)),
                        (left, 8, page_w - 10, top - 1)))
    credits = metadata.get("attributions", []) + (inset[1].get("attributions", []) if inset else [])
    credit = " · ".join(dict.fromkeys(filter(None, [source, *map(_plain_text, credits)])))
    if credit:
        checked.append((label(left, page_h - 12, credit, fontsize=8, wrap=True),
                        (left, page_h - 13, page_w - 8, page_h - 3)))

    scale = None
    notes = list(metadata.get("warnings", []))
    if inset:
        notes.extend(inset[1].get("warnings", []))
        _, inset_y, inset_w, inset_h = plan.inset_mm
        if scale_bar and (inset_scale := _scale_mm(inset[1], inset_w)):
            length, meters = inset_scale
            x, y = plan.inset_mm[0], inset_y + inset_h + 2
            label(x, y, f"{meters / 1000:g} km" if meters >= 1000 else f"{meters:g} m", fontsize=7)
            fig.add_artist(Line2D([x / page_w, (x + length) / page_w],
                                 [1 - y / page_h] * 2, transform=fig.transFigure,
                                 color="#202020", linewidth=1.5))
    if scale_bar:
        scale = _scale_mm(metadata, frame_w)
        if not scale:
            notes.append("Scale bar omitted because no reliable local scale is available.")
        else:
            length, meters = scale
            x, y = left + 1, top + frame_h + 7
            for x1, x2, y1, y2 in [(x, x + length, y, y), (x, x, y - 1, y + 1),
                                    (x + length, x + length, y - 1, y + 1)]:
                fig.add_artist(Line2D([x1 / page_w, x2 / page_w],
                                     [1 - y1 / page_h, 1 - y2 / page_h],
                                     transform=fig.transFigure, color="#202020", linewidth=1))
            distance = f"{meters / 1000:g} km" if meters >= 1000 else f"{meters:g} m"
            label(x + length / 2, y + 1.5, distance, ha="center", fontsize=8)

    measurement = metadata.get("measurement") or {}
    if north_arrow:
        vector = measurement.get("northVector")
        if metadata["camera"]["pitch"] == 0 and vector and math.hypot(*vector) > 0:
            vx, vy = vector
            norm = math.hypot(vx, vy)
            x, y = page_w - 18, top + 7
            frame.annotate("N", xy=((x + vx / norm * 5) / page_w, 1 - (y + vy / norm * 5) / page_h),
                           xytext=(x / page_w, 1 - y / page_h), xycoords=fig.transFigure,
                           ha="center", va="center", fontproperties=font, fontsize=8,
                           arrowprops={"arrowstyle": "fancy" if north_arrow_style == "compass" else "-|>",
                                       "color": "#202020"},
                           annotation_clip=False)
        else:
            notes.append("North arrow omitted because the capture has no reliable north vector.")

    if legend:
        blocks = [layer for layer in metadata["layers"] if layer.get("legend")]
        x, y = left + frame_w + 5, top + (69 if inset else 16)
        right = page_w - 8
        entries = sum(len(layer["legend"]["entries"]) for layer in blocks)
        overhead = sum(8 + (8.5 if layer["legend"].get("ramp") else 0) for layer in blocks)
        available = frame_h - 12 if legend_position == "bottom-left" else top + frame_h - y
        preferred = max(4.7, legend_font_size * MM_PER_INCH / 72 + 0.8)
        minimum = legend_font_size * MM_PER_INCH / 72 + 0.35
        row_step = max(minimum, min(preferred, (available - overhead) / entries)) if entries else preferred
        entry_font = font.copy()
        entry_font.set_size(legend_font_size)
        if blocks and legend_position == "bottom-left":
            height = overhead + row_step * entries
            if height > frame_h - 12:
                raise LayoutError("LAYOUT_OVERFLOW", "Legend is too tall for the map frame")
            width = min(frame_w - 14, 64)
            x, y, right = left + 8, top + frame_h - height - 6, left + 5 + width - 3
            fig.add_artist(Rectangle(((left + 5) / page_w, 1 - (top + frame_h - 4) / page_h),
                                     width / page_w, (height + 5) / page_h, transform=fig.transFigure,
                                     facecolor=(1, 1, 1, 0.93), edgecolor="#d1d5db", linewidth=0.5,
                                     zorder=2))
        for layer in reversed(blocks):
            block = layer["legend"]
            checked.append((label(x, y, block["title"], fontsize=9, fontweight="bold"),
                            (x - 1, y - 1, right, top + frame_h)))
            y += 5
            ramp = block.get("ramp")
            if ramp and ramp["colors"]:
                colorbar = fig.add_axes((x / page_w, 1 - (y + 2.5) / page_h,
                                         min(30, right - x) / page_w, 2.5 / page_h), zorder=2.5)
                colors = ramp["colors"]
                colorbar.imshow([list(range(128))], aspect="auto",
                                cmap=LinearSegmentedColormap.from_list("map", colors if len(colors) > 1 else colors * 2))
                colorbar.set_axis_off()
                y += 3.5
                domain = ramp.get("domain")
                span = f"{domain[0]:.4g} → {domain[1]:.4g}" if domain else "Low → High"
                caption = f"{ramp['label']} · {span}"
                checked.append((label(x, y, caption, fontsize=7), (x - 1, y - 1, right, top + frame_h)))
                y += 5
            for entry in block["entries"]:
                color = to_rgba(entry["color"])
                opacity = layer.get("opacity", 1)
                color = (*color[:3], color[3] * opacity)
                geometry = block["geometry"]
                if "point" in geometry:
                    handle = Line2D([], [], marker="o", linestyle="none", color=color, markersize=5)
                elif "line" in geometry:
                    handle = Line2D([], [], color=color, linewidth=max(0.5, layer.get("strokeWidth", 1)))
                else:
                    handle = Patch(facecolor=color)
                item = fig.legend([handle], [entry["label"]], loc="upper left",
                                  bbox_to_anchor=(x / page_w, 1 - y / page_h), frameon=False,
                                  borderaxespad=0, borderpad=0, prop=entry_font)
                for item_text in item.get_texts():
                    item_text.set_parse_math(False)
                checked.append((item, (x - 1, y - 1, right, top + frame_h)))
                y += row_step
            y += 3

    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always", UserWarning)
        canvas.draw()
    missing = next((str(item.message) for item in caught if "Glyph" in str(item.message)
                    and "missing" in str(item.message)), None)
    if missing:
        raise LayoutError("FONT_MISSING", missing)
    for artist, (x1, y1, x2, y2) in checked:
        box = artist.get_window_extent(canvas.get_renderer()).transformed(fig.transFigure.inverted())
        if (box.x0 * page_w < x1 - 0.2 or box.x1 * page_w > x2
                or (1 - box.y1) * page_h < y1 - 0.2 or (1 - box.y0) * page_h > y2):
            text = artist.get_text() if hasattr(artist, "get_text") else artist.get_texts()[0].get_text()
            raise LayoutError("LAYOUT_OVERFLOW", f"Page element exceeds its allocated area: {text[:100]}")

    output_dir.mkdir(parents=True, exist_ok=True)
    outputs = {}
    with rc_context({"pdf.fonttype": 42}):
        for extension in dict.fromkeys(formats):
            path = output_dir / f"map.{extension}"
            if extension == "pdf":
                # Raster pages must round to whole pixels. PDF uses exact physical page size.
                fig.set_size_inches(page_w / MM_PER_INCH, page_h / MM_PER_INCH)
            else:
                # Avoid floating-point truncation in the Agg backend.
                fig.set_size_inches((_pixels(page_w, plan.dpi) + 1e-6) / plan.dpi,
                                    (_pixels(page_h, plan.dpi) + 1e-6) / plan.dpi)
            fig.savefig(path, format=extension, dpi=plan.dpi)
            outputs[extension] = path
        preview = output_dir / "preview.png"
        fig.set_size_inches(page_w / MM_PER_INCH, page_h / MM_PER_INCH)
        fig.savefig(preview, dpi=min(120, plan.dpi))
        if pdf_book is not None:
            pdf_book.savefig(fig, dpi=plan.dpi)
    return {"preview": preview, "outputs": outputs, "warnings": notes}
