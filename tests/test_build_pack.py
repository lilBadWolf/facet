import json, subprocess, sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

def test_pack_builds_and_is_consistent():
    sys.path.insert(0, str(ROOT / "tools"))
    import build_pack
    pack = build_pack.build()
    ids = [p["id"] for p in pack["personas"]]
    assert pack["settings"]["default_persona"] in ids
    assert len(ids) == len(set(ids))
    assert "{expressions}" not in pack["settings"]["style_rules"]
    for p in pack["personas"]:
        assert p["face"]["rig"] in build_pack.RIGS
        assert isinstance(p["idle_lines"], list)
    json.dumps(pack)  # serializable


def test_published_pack_has_no_personal_setup():
    # Without personas/_settings.local.yaml: generic defaults only.
    sys.path.insert(0, str(ROOT / "tools"))
    import build_pack
    text = json.dumps(build_pack.build(local=False))
    import re
    # No address on a home network, no machine's .local name, no personal services.
    assert not re.search(r"\b(?:192\.168|10)\.\d{1,3}\.\d{1,3}\b|\b[\w-]+\.local\b", text)
    assert "Plex" not in text


def test_local_settings_merge_key_by_key():
    sys.path.insert(0, str(ROOT / "tools"))
    import build_pack
    base = {"omlx": {"base_url": "a", "api_key": ""}, "tools": {"url": "", "max_rounds": 3}}
    out = build_pack.merge(base, {"omlx": {"base_url": "b"}, "tools": {"url": "x"}})
    assert out == {"omlx": {"base_url": "b", "api_key": ""}, "tools": {"url": "x", "max_rounds": 3}}
