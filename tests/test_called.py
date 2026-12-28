"""tests/called.json against the board's called_by (firmware/main/text.c), compiled here; web/eyebot.js
is checked against the same cases by eyebot.test.js. Skipped where there's no C compiler."""
import json, shutil, subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
CC = shutil.which("gcc") or shutil.which("clang") or shutil.which("cc")
HEAD = "#define _GNU_SOURCE\n" + "".join(f"#include <{h}.h>\n" for h in ("ctype", "stdbool", "stdio", "stdlib", "string", "strings"))


@pytest.mark.skipif(not CC, reason="no C compiler")
def test_the_board_hears_its_name_as_the_app_does(tmp_path):
    text = (ROOT / "firmware/main/text.c").read_text(encoding="utf-8")
    src = tmp_path / "called.c"
    src.write_text(HEAD + text[text.index("// ---- was that for me?"):] + (ROOT / "tests/called.c").read_text(encoding="utf-8"), encoding="utf-8")
    subprocess.run([CC, "-Wall", "-Werror", "-fsanitize=address,undefined", "-g", str(src), "-o", str(tmp_path / "called")], check=True)
    long = " ".join(["word"] * 120)
    cases = json.loads((ROOT / "tests/called.json").read_text(encoding="utf-8"))
    cases += [[["House"], f"House, {long}", long], [["House"], long, None], [["House"], f"{long}, House", long], [[""], "Hey you", None]]
    for names, said, want in cases:
        got = subprocess.run([str(tmp_path / "called"), said, *names], check=True, capture_output=True, text=True).stdout
        assert got == ("none" if want is None else ">" + want), (names, said)
