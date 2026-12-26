#!/usr/bin/env python
"""Render the ModTrace sidebar mark for Chromium and Windows with Pillow."""
from pathlib import Path
from PIL import Image, ImageDraw, ImageColor

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "extension/icons"
OUT.mkdir(parents=True, exist_ok=True)
SIZES = (16, 20, 24, 32, 40, 48, 64, 96, 128, 256)


def render(size):
    scale = 8
    width = size * scale
    image = Image.new("RGBA", (width, width))
    draw = ImageDraw.Draw(image)
    # Sky to panel, using Landscape.vue and style.css.
    top, bottom = map(ImageColor.getrgb, ("#344477", "#181d29"))
    for y in range(width):
        t = (1 - y / width) ** 2
        color = tuple(round(a * t + b * (1 - t)) for a, b in zip(top, bottom))
        draw.line((0, y, width - 1, y), fill=color)
    mask = Image.new("L", image.size)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, width - 1, width - 1), width * .235, 255)
    image.putalpha(mask)
    draw.rounded_rectangle((0, 0, width - 1, width - 1), width * .235,
                           outline="#495980", width=max(1, width // 110))

    # App.vue brand paths. Widen the stems and align the baseline at tray sizes.
    if size <= 24:
        left = [(1,13), (5.4,3), (7.8,8), (6.2,11.5), (5.3,9.3), (3.8,13)]
        right = [(5.8,13), (10.7,3), (15,13), (12,13), (10.6,9), (8.7,13)]
        unit = width / 16
    else:
        left = [(5,31), (15,8), (21,20), (17,28), (15,23), (11,31)]
        right = [(16,31), (27,8), (37,31), (30,31), (27,22), (22,31)]
        unit = width / 42
    for points, color in ((left, "#91a9ff"), (right, "#d5e3ff")):
        draw.polygon([(round(x * unit), round(y * unit)) for x, y in points], color)
    return image.resize((size, size), Image.Resampling.LANCZOS)


icons = {size: render(size) for size in SIZES}
for size in (16, 32, 48, 128):
    icons[size].save(OUT / f"icon{size}.png")
icons[256].save(ROOT / "router/desktop/ModTrace.ico", sizes=[i.size for i in icons.values()],
                append_images=list(icons.values()))
