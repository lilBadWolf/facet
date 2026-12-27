#!/usr/bin/env python3
"""Puts cards.css and cards.js into every dashboard page, between their marks (and people.js, the LD2450's
view, into the two that show one). The pages are single
files (two are built into firmware), so each carries its own copy, and the app's pages get web/cards.css
and web/cards.js; change the ones here, then run this.

    python dashboards/sync.py            write them
    python dashboards/sync.py --check    say which are out of date (exit 1)
"""
import pathlib
import re
import sys

HERE = pathlib.Path(__file__).resolve().parent
PI = HERE.parents[1] / "claude-tools" / "pifacet"
PAGES = [HERE.parent / "firmware-sensebot/main/dashboard.html", HERE.parent / "firmware-eyebot/main/dashboard.html",
         PI / "pisensors.html", PI / "pistats.html"]

# The app's pages load them as files: the script as a module.
WEB = HERE.parent / "web"
FILES = {WEB / "cards.css": "/* Made from dashboards/cards.css by dashboards/sync.py: change it there. */\n{css}\n",
         WEB / "cards.js": "// Made from dashboards/cards.js by dashboards/sync.py: change it there.\n{js}\n\nexport { cardLayout };\n"}

# The tool server's dashboard, in its own repository beside this one.
MCP = HERE.parents[1] / "facet-mcp/src/main/resources/static"
if MCP.exists():
    FILES |= {MCP / path.name: form.replace("dashboards/", "facet/dashboards/") for path, form in list(FILES.items())}


def main(check):
    stale = 0
    for page in PAGES:
        if not page.exists():
            continue
        raw = page.read_bytes().decode()
        nl = "\r\n" if "\r\n" in raw else "\n"
        old = new = raw.replace("\r\n", "\n")
        for name in ("cards.css", "cards.js", "people.js"):
            if name == "people.js" and "/* people.js (" not in new:
                continue                                     # only the pages with a people-tracking radar
            body = (HERE / name).read_text(encoding="utf-8").strip()
            new, n = re.subn(rf"(/\* {re.escape(name)} \(facet/dashboards, by sync\.py\) \*/\n).*?(/\* end {re.escape(name)} \*/)",
                             lambda m: m[1] + body + "\n" + m[2], new, flags=re.S)
            if n != 1:
                sys.exit(f"{page}: {n} places for {name}")
        if new != old:
            stale += 1
            print("out of date:" if check else "updated:", page)
            if not check:
                page.write_bytes(new.replace("\n", nl).encode())
    body = {name: (HERE / f"cards.{name}").read_text(encoding="utf-8").strip() for name in ("css", "js")}
    for path, form in FILES.items():
        new = form.replace("{css}", body["css"]).replace("{js}", body["js"])
        if not path.exists() or path.read_bytes().decode().replace("\r\n", "\n") != new:
            stale += 1
            print("out of date:" if check else "updated:", path)
            if not check:
                path.write_bytes(new.encode())
    return 1 if check and stale else 0


if __name__ == "__main__":
    sys.exit(main("--check" in sys.argv))
