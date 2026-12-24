"""python tests/test_senseusb.py (or pytest), on Linux: the USB reader against a pretend SenseBot on a pty."""
import binascii
import json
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


def line(what, ms, o):
    body = f"@{what} {ms} {json.dumps(o, separators=(',', ':'))}".encode()
    return b"\n" + body + b" *%04x\n" % binascii.crc_hqx(body, 0xFFFF)


def test_lines():
    from senseusb import parse
    good = line("radar", 12, {"ok": True, "s": "a } b"}).strip()
    assert parse(good) == ("radar", 12, {"ok": True, "s": "a } b"})
    assert parse(good.replace(b"12", b"13")) is None and parse(b"I (123) net: joined") is None and parse(b"@radar") is None


def test_crc_is_the_firmwares():
    src = (ROOT / "firmware-sensebot/main/usb.c").read_text()
    fn = re.search(r"static uint16_t crc16.*?\n}\n", src, re.S)[0]
    with tempfile.TemporaryDirectory() as d:
        (pathlib.Path(d) / "c.c").write_text("#include <stdint.h>\n#include <stdio.h>\n#include <string.h>\n" + fn
                                             + 'int main(int c,char**v){printf("%04x",crc16(v[1],strlen(v[1])));}')
        subprocess.run(["cc", d + "/c.c", "-o", d + "/c"], check=True)
        for t in ("@gps 5 {}", '@radar 99 {"ok":true,"gates":[1,2,3]}'):
            assert int(subprocess.run([d + "/c", t], capture_output=True, text=True).stdout, 16) == binascii.crc_hqx(t.encode(), 0xFFFF)


def test_plugged_in_read_and_pulled_out():
    from senseusb import SenseUsb
    with tempfile.TemporaryDirectory() as d:
        bot, side = os.openpty()
        tty.setraw(side)
        os.symlink(os.ttyname(side), d + "/usb-1")
        asked = []

        def play():
            while True:
                try:
                    got = os.read(bot, 100)
                except OSError:
                    return
                asked.append(got)
                try:
                    os.write(bot, b"I (55) net: half a log li" + line("info", 1, {"name": "Bot", "ip": ""}) + line("radar", 2, {"ok": True})
                             + line("radar", 3, {"ok": False}).replace(b"false", b"fa1se") + line("gps", 4, {"sats": [{"id": "G1"}] * 60}))
                except OSError:
                    return
        threading.Thread(target=play, daemon=True).start()
        u = SenseUsb(d + "/usb-*", retry=1)
        changes = []
        u.on_change = lambda: changes.append(u.port)
        time.sleep(3)
        assert asked[0] == b"SENSE\n" and u.get("info")["name"] == "Bot" and u.get("radar") == {"ok": True}
        assert len(u.get("gps")["sats"]) == 60 and u.damaged == 1 and u.get("climate") is None and changes == [d + "/usb-1"]
        os.unlink(d + "/usb-1")
        os.close(bot)
        os.close(side)
        time.sleep(3)
        assert u.port == "" and u.get("radar") is None and changes[-1] == ""


if __name__ == "__main__":
    for n, f in list(globals().items()):
        if n.startswith("test_"):
            f()
            print("ok", n, flush=True)
    os._exit(0)
