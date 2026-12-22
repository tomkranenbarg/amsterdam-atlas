#!/usr/bin/env python3
"""Bundle modular src/ files and processed JSON into a single standalone HTML file."""

from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = ROOT / "src"
PROC_DIR = ROOT / "data" / "processed"
DIST_DIR = ROOT / "dist"
DIST_DIR.mkdir(parents=True, exist_ok=True)


def main() -> None:
    areas = json.loads((PROC_DIR / "areas.json").read_text(encoding="utf-8"))
    basemap = json.loads((PROC_DIR / "basemap.json").read_text(encoding="utf-8"))
    streets = json.loads((PROC_DIR / "streets.json").read_text(encoding="utf-8"))

    payload = {
        "areas": areas,
        "basemap": basemap,
        "streets": streets,
    }
    data_json = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    # Escape closing script tag safety just in case
    data_json = data_json.replace("</script>", "<\\/script>")

    html = (SRC_DIR / "index.html").read_text(encoding="utf-8")
    css = (SRC_DIR / "styles.css").read_text(encoding="utf-8")
    overlays_js = (SRC_DIR / "overlays.js").read_text(encoding="utf-8")
    renderer_js = (SRC_DIR / "renderer.js").read_text(encoding="utf-8")
    app_js = (SRC_DIR / "app.js").read_text(encoding="utf-8")

    # Inline stylesheet
    html = html.replace(
        '<link rel="stylesheet" href="styles.css" />',
        f"<style>\n{css}\n</style>",
    )

    # Inline data + scripts
    data_tag = f"<script>window.__AMSTERDAM_DATA__={data_json};</script>"
    html = html.replace("<!--__DATA_SCRIPTS__-->", data_tag)
    html = html.replace(
        '<script src="overlays.js"></script>',
        f"<script>\n{overlays_js}\n</script>",
    )
    html = html.replace(
        '<script src="renderer.js"></script>',
        f"<script>\n{renderer_js}\n</script>",
    )
    html = html.replace(
        '<script src="app.js"></script>',
        f"<script>\n{app_js}\n</script>",
    )

    out_path = DIST_DIR / "amsterdam-map.html"
    out_path.write_text(html, encoding="utf-8")
    size_kb = out_path.stat().st_size / 1024
    print(f"Bundled standalone HTML -> {out_path} ({size_kb:.1f} KB / {size_kb / 1024:.2f} MB)")

    if len(sys.argv) > 1:
        extra = Path(sys.argv[1])
        extra.parent.mkdir(parents=True, exist_ok=True)
        extra.write_text(html, encoding="utf-8")
        print(f"Copied bundle -> {extra}")


if __name__ == "__main__":
    main()
