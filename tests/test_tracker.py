"""python tests/test_tracker.py (or pytest), on Linux: the LD2450 reader, on the Pi and in the firmware."""
import os
import pathlib
import re
import subprocess
import sys
import tempfile
import threading
import time
import tty

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "pifacet")]

# The manual's example: x -782 mm, y 1713 mm, -16 cm/s; and a second person, right of it and still.
ONE = bytes.fromhex("aaff0300" "0e03b18610004001" + "00" * 16 + "55cc")
TWO = bytes.fromhex("aaff0300" "0e03b18610004001" "e883d08700004001" + "00" * 8 + "55cc")
NONE = bytes.fromhex("aaff0300" + "00" * 24 + "55cc")


def test_people():
    from tracker import people
    assert people(ONE) == [{"id": 1, "x_cm": -78, "y_cm": 171, "cm": 188, "speed_cms": -16}]
    assert people(TWO)[1] == {"id": 2, "x_cm": 100, "y_cm": 200, "cm": 224, "speed_cms": 0}
    assert people(NONE) == []


def test_split():
    from tracker import split
    assert split(b"\x01\xaa" + ONE + TWO + ONE[:9]) == ([ONE, TWO], ONE[:9])
    assert split(ONE[:-1] + b"\x00" + TWO)[0] == [TWO] and split(b"xyz\xaa\xff\x03") == ([], b"\xaa\xff\x03")


def test_merged():
    from tracker import merged
    still = {"ok": True, "present": True, "state": "still", "still_cm": 150, "move_gates": [1]}
    quiet = {"ok": True, "present": False, "state": "nobody", "move_gates": [1]}
    nobody = {"ok": True, "present": False, "state": "nobody", "tracker": {"ok": True, "people": []}}
    mover = {"ok": True, "present": True, "state": "moving", "move_cm": 188, "tracker": {"ok": True, "people": [1]}}
    assert merged(still, None) == still and merged(None, mover) == mover and merged(None, None) is None
    assert merged(still, nobody) == {**still, "tracker": nobody["tracker"]}
    assert merged(quiet, mover) == {**mover, "move_gates": [1]}


def test_firmware_reads_the_same():
    src = (ROOT / "firmware-sensebot/main/radar.c").read_text(encoding="utf-8")
    fn = re.search(r"static void track_read.*?\n}\n", src, re.S)[0]
    typ = re.search(r"typedef struct \{[^}]*\} person_t;", src)[0]
    with tempfile.TemporaryDirectory() as d:
        frame = ",".join(map(str, TWO))
        (pathlib.Path(d) / "c.c").write_text(f"#include <stdint.h>\n#include <stdio.h>\n{typ}\n{fn}\nint main(void){{uint8_t f[]={{{frame}}};person_t w[3];"
                                             'track_read(f,w);for(int i=0;i<3;i++)printf("%d,%d,%d ",w[i].x,w[i].y,w[i].speed);}')
        subprocess.run(["cc", d + "/c.c", "-o", d + "/c"], check=True)
        assert subprocess.run([d + "/c"], capture_output=True, text=True).stdout.split() == ["-782,1713,-16", "1000,2000,0", "0,0,0"]


def test_on_a_port():
    from tracker import Tracker
    radar, side = os.openpty()
    tty.setraw(side)
    heard = []

    def listen():
        while True:
            try:
                heard.append(os.read(radar, 100))
            except OSError:
                return
    threading.Thread(target=listen, daemon=True).start()
    t = Tracker(os.ttyname(side), wait=1)
    changes = []
    t.on_change = lambda: changes.append(t.ok)
    time.sleep(0.5)
    assert t.json() is None
    for f in (TWO[:11], TWO[11:], ONE, TWO):
        os.write(radar, f)
        time.sleep(0.2)
    time.sleep(0.5)
    r = t.json()
    assert r["state"] == "moving and still" and r["move_cm"] == 188 and r["still_cm"] == 224 and r["detect_cm"] == 188
    assert r["tracker"]["frames"] == 3 and len(r["tracker"]["people"]) == 2 and changes == [True]
    assert b"\xfd\xfc\xfb\xfa\x02\x00\x90\x00\x04\x03\x02\x01" in b"".join(heard)
    time.sleep(4)
    assert t.json() == {"ok": False, "present": False, "tracker": {"ok": False, "frames": 3, "people": []}} and changes == [True, False]


if __name__ == "__main__":
    for n, f in list(globals().items()):
        if n.startswith("test_"):
            f()
            print("ok", n, flush=True)
    os._exit(0)
