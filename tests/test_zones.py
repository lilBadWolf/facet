"""The 8x8 laser's picture as the SenseBot makes it (firmware-sensebot/main/zones.h), compiled here.
Skipped where there's no C compiler."""
import json, shutil, subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
CC = shutil.which("gcc") or shutil.which("clang") or shutil.which("cc")
MAIN = r'''
#include <stdlib.h>
#include "zones.h"
int main(void) {
    int16_t mm[64]; uint8_t st[64], n[64]; uint16_t g[64]; char t[ZONES_TEXT];
    for (int i = 0; i < 64; i++) { int a, b, c; if (scanf("%d %d %d", &a, &b, &c) != 3) return 1; mm[i] = a; st[i] = b; n[i] = c; }
    zones_read(mm, st, n, g); zones_text(g, t);
    printf("{\"mm\":%u,\"near\":%u,\"zones\":%s}", zones_middle(g), zones_nearest(g), t);
}'''


@pytest.fixture(scope="module")
def run(tmp_path_factory):
    if not CC:
        pytest.skip("no C compiler")
    d = tmp_path_factory.mktemp("zones")
    (d / "z.c").write_text(MAIN, encoding="utf-8")
    subprocess.run([CC, "-Wall", "-Werror", "-fsanitize=address,undefined", "-I", str(ROOT / "firmware-sensebot/main"), str(d / "z.c"), "-o", str(d / "z")], check=True)

    def go(zones):
        said = subprocess.run([str(d / "z")], input=" ".join(f"{a} {b} {c}" for a, b, c in zones), capture_output=True, text=True, check=True).stdout
        return json.loads(said)
    return go


def test_rows_keep_the_sensors_order(run):
    assert run([(100 + i, 5, 1) for i in range(64)])["zones"]== [100 + i for i in range(64)]


def test_only_sure_targets_count(run):
    z = [(900, 5, 1)] * 64
    z[0], z[1], z[2], z[3], z[4] = (10, 4, 1), (20, 5, 0), (0, 5, 1), (300, 9, 1), (40, 255, 1)
    got = run(z)
    assert got["zones"][:8] == [0, 0, 0, 300, 0, 900, 900, 900] and got["near"] == 300 and got["mm"] == 900


def test_the_middle_ignores_the_table_and_a_stray_zone(run):
    z = [(150, 5, 1) if i >= 48 else (2000, 5, 1) for i in range(64)]     # the two bottom rows: the table it stands on
    z[27] = (30, 5, 1)
    got = run(z)
    assert got["mm"] == 2000 and got["near"] == 30


def test_nothing_in_the_middle_is_no_distance(run):
    inside = lambda i: 2 <= i // 8 <= 5 and 2 <= i % 8 <= 5
    assert run([(0, 255, 0) if inside(i) else (500, 5, 1) for i in range(64)])["mm"] == 0
    assert run([(0, 255, 0)] * 64) == {"mm": 0, "near": 0, "zones": [0] * 64}


def test_the_longest_text_fits(run):
    assert run([(32767, 5, 1)] * 64)["zones"] == [32767] * 64
