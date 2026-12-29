"""The board's ear for people talking (firmware/common/ears.c) and its small voice clip (ima.c), compiled
here, against the app's: tests/ears.json, and the hash in clip.test.js. Skipped where there's no C compiler."""
import hashlib, json, re, shutil, struct, subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
CC = shutil.which("gcc") or shutil.which("clang") or shutil.which("cc")
FLAGS = ["-Wall", "-Werror", "-fsanitize=address,undefined", "-g", "-I", str(ROOT / "firmware/common")]


def build(tmp_path, name, main):
    src = tmp_path / f"{name}_main.c"
    src.write_text(main)
    subprocess.run([CC, *FLAGS, str(src), str(ROOT / f"firmware/common/{name}.c"), "-lm", "-o", str(tmp_path / name)], check=True)
    return str(tmp_path / name)


@pytest.mark.skipif(not CC, reason="no C compiler")
def test_the_board_hears_people_as_the_app_does(tmp_path):
    exe = build(tmp_path, "ears", '#include <stdio.h>\n#include "ears.h"\nint main(void) { ears_t e = {0}; float db; int n, heard = 0;\n'
                'while (scanf("%f %d", &db, &n) == 2) while (n--) heard |= ears_feed(&e, db);\nputs(heard ? "yes" : "no"); }\n')
    for s in json.loads((ROOT / "tests/ears.json").read_text()):
        got = subprocess.run([exe], input="\n".join(f"{d} {n}" for d, n in s["frames"]), check=True, capture_output=True, text=True).stdout.strip()
        assert got == ("yes" if s["talking"] else "no"), s["what"]


@pytest.mark.skipif(not CC, reason="no C compiler")
def test_the_board_makes_the_same_small_clip(tmp_path):
    pcm, x = [], 1
    for i in range(30000):
        x = x * 48271 % 2147483647
        tri = abs((i * 7) % 400 - 200) * 100 - 10000
        pcm.append(int(tri * (i % 5000) / 5000) + x % 601 - 300)
    exe = build(tmp_path, "ima", '#include <stdio.h>\n#include <string.h>\n#include "ima.h"\nint main(int c, char **v) { int n, idx = 0; sscanf(v[1], "%d", &n);\n'
                'uint8_t h[IMA_HEAD], b[IMA_BLOCK]; ima_head(h, n, 24000); fwrite(h, 1, sizeof h, stdout);\n'
                'for (int at = 0; at < n; at += IMA_SAMPLES) { int16_t p[IMA_SAMPLES]; memset(p, 0, sizeof p);\n'
                'size_t got = fread(p, 2, IMA_SAMPLES, stdin); (void)got; ima_block(p, &idx, b); fwrite(b, 1, sizeof b, stdout); } }\n')
    out = subprocess.run([exe, "30000"], input=struct.pack("<30000h", *pcm), check=True, capture_output=True).stdout
    want = re.search(r'"([0-9a-f]{64})"', (ROOT / "tests/clip.test.js").read_text()).group(1)
    assert hashlib.sha256(out).hexdigest() == want
