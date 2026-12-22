#!/usr/bin/env python3
"""Writes an Xcursor theme whose every cursor is one transparent pixel, for the kiosk's compositor
(cage draws its own arrow even with a touchscreen alone). Run: python3 invisible_cursor.py DIR
-> DIR/default/cursors/*; then XCURSOR_PATH=DIR. Cage ignores XCURSOR_THEME and always loads the
theme named "default", so that's its name, in a folder of its own (with no default theme on the
path, wlroots falls back to its built-in arrow)."""
import os
import struct
import sys

NAMES = ["default", "left_ptr", "arrow", "top_left_arrow", "pointer", "hand1", "hand2", "text", "xterm",
         "ibeam", "wait", "watch", "progress", "left_ptr_watch", "crosshair", "move", "grab", "grabbing",
         "not-allowed", "help", "context-menu", "all-scroll", "col-resize", "row-resize"]


def cursor():
    size = 24                      # nominal size; one transparent pixel at it
    image = struct.pack("<9I", 36, 0xFFFD0002, size, 1, 1, 1, 0, 0, 0) + struct.pack("<I", 0)
    header = struct.pack("<4sIII", b"Xcur", 16, 0x10000, 1)
    toc = struct.pack("<III", 0xFFFD0002, size, 16 + 12)
    return header + toc + image


def main():
    root = os.path.join(sys.argv[1] if len(sys.argv) > 1 else os.path.expanduser("~/.local/share/pifacet-cursor"), "default")
    os.makedirs(os.path.join(root, "cursors"), exist_ok=True)
    with open(os.path.join(root, "index.theme"), "w") as f:
        f.write("[Icon Theme]\nName=default\nComment=No cursor (piFacet kiosk)\n")
    data = cursor()
    for name in NAMES:
        with open(os.path.join(root, "cursors", name), "wb") as f:
            f.write(data)
    print(root)


if __name__ == "__main__":
    main()
