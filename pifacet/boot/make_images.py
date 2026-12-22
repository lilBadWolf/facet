"""The boot box's pictures, drawn with the standard library only (no PIL on a fresh Pi):
box.png (the outline), fill.png (the bar, with its scan stripes) and cover.png (one background
pixel the script stretches over the part of the bar not filled yet). Sizes match pifacet.script.
  python3 make_images.py <dir>
"""
import struct
import sys
import zlib
from pathlib import Path

LIME, INK, BG = (0x9B, 0xE0, 0x7A), (0x0E, 0x1A, 0x0C), (0x09, 0x09, 0x07)
BW, BH, BORDER, RADIUS = 360, 80, 3, 6


def png(path, w, h, pixel):
    rows = b"".join(b"\0" + b"".join(bytes(pixel(x, y)) for x in range(w)) for y in range(h))
    chunk = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d))
    Path(path).write_bytes(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0))
                           + chunk(b"IDAT", zlib.compress(rows, 9)) + chunk(b"IEND", b""))


def inside(x, y, x0, y0, x1, y1, r):
    """Is pixel (x, y) inside the rounded rectangle [x0, x1) x [y0, y1) with corner radius r?"""
    if not (x0 <= x < x1 and y0 <= y < y1):
        return False
    cx = min(max(x + .5, x0 + r), x1 - r)
    cy = min(max(y + .5, y0 + r), y1 - r)
    return (x + .5 - cx) ** 2 + (y + .5 - cy) ** 2 <= r * r


def box(x, y):
    on = inside(x, y, 0, 0, BW, BH, RADIUS) and not inside(x, y, BORDER, BORDER, BW - BORDER, BH - BORDER,
                                                         RADIUS - BORDER)
    return (*LIME, 255) if on else (0, 0, 0, 0)


STRIPE = tuple(round(l * .6 + i * .4) for l, i in zip(LIME, INK))   # INK at 40% over the lime


def fill(x, y):
    return (*(STRIPE if x >= 3 and (x - 3) % 5 < 2 else LIME), 255)


out = Path(sys.argv[1] if len(sys.argv) > 1 else ".")
png(out / "box.png", BW, BH, box)
png(out / "fill.png", BW - 10, BH - 10, fill)
png(out / "cover.png", 1, 1, lambda x, y: (*BG, 255))
