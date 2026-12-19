"""Build web/pack.json from personas/*.yaml.

The pack is the single source of truth for both brains: the browser loads it at
runtime and the firmware embeds the same file at build time.

    python tools/build_pack.py          # writes web/pack.json
    python tools/build_pack.py --check  # validate only

personas/_settings.local.yaml (git-ignored), if present, is merged over _settings.yaml: your
own server addresses and tweaks, kept out of the repo. web/pack.json is generated and
git-ignored too, so it can hold them.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent.parent
PERSONA_DIR = ROOT / "personas"
OUT = ROOT / "web" / "pack.json"

REQUIRED = ("name", "system_prompt")
RIGS = {"facet", "executive", "cowpoke", "starlet", "grinner", "image"}


LOCAL = PERSONA_DIR / "_settings.local.yaml"   # your own setup, git-ignored


def merge(base: dict, over: dict) -> dict:
    """over on top of base; nested sections merge key by key."""
    out = dict(base)
    for k, v in over.items():
        out[k] = merge(out[k], v) if isinstance(v, dict) and isinstance(out.get(k), dict) else v
    return out


def build(local: bool = True) -> dict:
    with open(PERSONA_DIR / "_settings.yaml", encoding="utf-8") as f:
        settings = yaml.safe_load(f)
    if local and LOCAL.exists():
        with open(LOCAL, encoding="utf-8") as f:
            settings = merge(settings, yaml.safe_load(f) or {})
    # Rules are appended to every persona's prompt at runtime by both brains, so personas
    # created in the web Persona Studio get them too.
    settings["style_rules"] = settings["style_rules"].format(expressions=", ".join(settings["expressions"])).strip()

    personas = []
    for path in sorted(PERSONA_DIR.glob("*.yaml")):
        if path.name.startswith("_"):
            continue
        with open(path, encoding="utf-8") as f:
            p = yaml.safe_load(f)
        p.setdefault("id", path.stem)
        missing = [k for k in REQUIRED if not p.get(k)]
        if missing:
            raise SystemExit(f"{path.name}: missing {', '.join(missing)}")
        rig = p.get("face", {}).get("rig")
        if rig not in RIGS:
            raise SystemExit(f"{path.name}: face.rig must be one of {sorted(RIGS)}, got {rig!r}")
        if not isinstance(p.get("available", True), bool):
            raise SystemExit(f"{path.name}: available must be true or false")
        p["system_prompt"] = p["system_prompt"].strip()
        p.setdefault("aliases", [])
        p.setdefault("speed", 1.0)
        p.setdefault("greeting", "")
        lines = p.setdefault("idle_lines", [])
        if not isinstance(lines, list) or not all(isinstance(x, str) and x.strip() for x in lines):
            raise SystemExit(f"{path.name}: idle_lines must be a list of sentences")
        p["idle_lines"] = [x.strip() for x in lines]
        look = p.get("lookup_lines", [])
        if not isinstance(look, list) or not all(isinstance(x, str) and x.strip() for x in look):
            raise SystemExit(f"{path.name}: lookup_lines must be a list of short sentences")
        if look:
            p["lookup_lines"] = [x.strip() for x in look]
        else:
            p.pop("lookup_lines", None)
        personas.append(p)

    order = settings.get("order", [])
    personas.sort(key=lambda p: (order.index(p["id"]) if p["id"] in order else len(order), p["id"]))
    ids = [p["id"] for p in personas]
    if settings["default_persona"] not in ids:
        raise SystemExit(f"default_persona {settings['default_persona']!r} not in {ids}")
    if any(p["id"] == settings["default_persona"] and p.get("available") is False for p in personas):
        raise SystemExit(f"default_persona {settings['default_persona']!r} is marked available: false")
    return {"version": 1, "settings": settings, "personas": personas}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true")
    args = ap.parse_args()
    pack = build()
    if args.check:
        print(f"ok: {len(pack['personas'])} personas")
        return
    OUT.write_text(json.dumps(pack, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"wrote {OUT.relative_to(ROOT)} ({len(pack['personas'])} personas, {OUT.stat().st_size} bytes)")


if __name__ == "__main__":
    sys.exit(main())
