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


def test_the_firmware_knows_whose_it_is():
    src = (ROOT / "firmware-sensebot/main/usb.c").read_text(encoding="utf-8")
    fns = "".join(re.search(rf"\n{f}.*?\n}}\n", src, re.S)[0] for f in (r"bool usb_owned\(void\)\n", r"void usb_byte\(uint8_t c\)\n"))
    head = """#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#define portENTER_CRITICAL(x)
#define portEXIT_CRITICAL(x)
#define xTaskNotifyGive(x)
static int64_t now = 1, s_asked, s_owned_until; static volatile int64_t s_until; static void *s_task;
static int64_t esp_timer_get_time(void) { return now; }
""" + "\n".join(re.findall(r"#define \w+_US .*", src))
    main = """
static uint8_t buf[300]; static int n;                      // as in improv.c
static void in(uint8_t c) { LOOP }
static void say(const char *s) { while (*s) in(*s++); }
static void at(void) { printf("%d%d ", s_until > now, usb_owned()); }
int main(void) {
    at(); say("x\\0"); say("\\r\\nSENSE\\n"); at(); say("SENSE\\nMINE\\n"); at();
    now += 59 * 1000000LL; at(); now += 2 * 1000000LL; at();
    say("MINE\\n"); at(); say("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaMINE\\n"); say("FREE\\n"); at(); say("MIN\\nE\\n"); at(); }
"""
    loop = re.search(r"        if \(n < 6\) usb_byte.*?            continue;\n        }\n", (ROOT / "firmware-sensebot/main/improv.c").read_text(encoding="utf-8"), re.S)[0]
    main = main.replace("LOOP", loop.replace("continue;", "return;").replace("//", "\n//").replace(")\n        if", ")\n        if"))
    with tempfile.TemporaryDirectory() as d:
        (pathlib.Path(d) / "c.c").write_text(head + fns + main)
        subprocess.run(["cc", "-Wall", "-fsanitize=address,undefined", d + "/c.c", "-o", d + "/c"], check=True)
        got = subprocess.run([d + "/c"], capture_output=True, text=True, check=True).stdout.split()
    assert got == ["00", "10", "11", "01", "00", "01", "00", "00"], got


def test_who_comes_and_goes():
    from senseusb import RadarWatch
    said = []
    w = RadarWatch(said.append)
    bot, here, gone = {"ip": "", "quiet_min": 5, "occupied": False}, {"ok": True, "present": True}, {"ok": True, "present": False}
    w.step(0, {**bot, "ip": "10.0.0.2"}, here)                 # on Wi-Fi it tells them itself
    w.step(1, bot, None)
    w.step(2, bot, gone)
    assert said == []
    w.step(3, bot, here)
    w.step(4, bot, here)
    assert said == ["arrived"]
    w.step(64, bot, here)
    w.step(363, bot, gone)
    assert said == ["arrived", "here"]
    w.step(365, bot, gone)
    w.step(900, bot, gone)
    assert said == ["arrived", "here", "empty"]
    w = RadarWatch(said.append)                                # taking over with someone there: no second hello
    w.step(0, {**bot, "occupied": True}, here)
    w.step(1, {**bot, "report": False}, gone)
    assert len(said) == 3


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
        assert asked[0] == b"SENSE\nMINE\n" and u.get("info")["name"] == "Bot" and u.get("radar") == {"ok": True}
        assert len(u.get("gps")["sats"]) == 60 and u.damaged == 1 and u.get("climate") is None and set(changes) == {d + "/usb-1"}
        u.free(1)
        time.sleep(5.5)
        assert asked[-1] == b"SENSE\nFREE\n" and 50 < u.free_s <= 60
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
