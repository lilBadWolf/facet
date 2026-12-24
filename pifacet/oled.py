#!/usr/bin/env python3
"""piFacet's little OLED (a 128x64 SSD1306 on I2C): what the Facet is doing when it's doing
something, and the rest of the time a slow round of pages, with a showpiece now and then.

  booting    the roulette wheel spinning (the main screen shows the loading bar)
  listening  rings that swell with the microphone
  thinking   dots in orbit
  speaking   the voice as bars, scrolling, under the persona's name
  otherwise  the time, the room's temperature and humidity (with the last two hours), the Pi's
             CPU, memory and heat, the persona and address, the GPS sky (when gpsd is there), and a
             roulette wheel with the ball rolling (with a warp-in when this starts)

Where it comes from: the face's state over the kiosk's debugging port (window.facetState(), app.js),
the boot steps from the face's server (/boot), the climate from pieye (/api/climate), the
satellites from gpsd (127.0.0.1:2947), the rest from /proc. Asleep, the screen dims. Run: python3 oled.py [--bus 1] [--addr 0x3c]
I2C at 400 kHz (dtparam=i2c_arm_baudrate=400000 in config.txt) lets the wheel turn at 20 fps; at
the default 100 kHz a full frame takes ~0.1 s.
"""
import argparse
import asyncio
import json
import math
import os
import random
import socket
import time
from collections import deque

import numpy as np
from aiohttp import ClientSession, ClientTimeout, WSMsgType
from PIL import Image, ImageDraw, ImageFont

W, H = 128, 64
FONTS = "/usr/share/fonts/truetype/dejavu/"
FPS_ANIM, FPS_STILL = 20, 4


def font(name, size):
    try:
        return ImageFont.truetype(FONTS + name, size)
    except OSError:
        return ImageFont.load_default()


BIG = font("DejaVuSans-Bold.ttf", 34)
MID = font("DejaVuSans-Bold.ttf", 15)
SMALL = font("DejaVuSans.ttf", 10)
TINY = font("DejaVuSansMono.ttf", 9)


# ---- the panel ------------------------------------------------------------------------------
class Oled:
    """An SSD1306 over /dev/i2c-N: only the pages that changed are sent."""

    def __init__(self, bus, addr):
        import fcntl
        self.fd = os.open(f"/dev/i2c-{bus}", os.O_RDWR)
        fcntl.ioctl(self.fd, 0x0703, addr)                  # I2C_SLAVE
        self.last = [None] * 8
        self.contrast = None
        for c in (0xAE, 0xD5, 0x80, 0xA8, 0x3F, 0xD3, 0x00, 0x40, 0x8D, 0x14, 0x20, 0x00,
                  0xA1, 0xC8, 0xDA, 0x12, 0xD9, 0xF1, 0xDB, 0x40, 0xA4, 0xA6):
            self.cmd(c)
        self.set_contrast(0xCF)
        self.show(Image.new("1", (W, H)))
        self.cmd(0xAF)

    def cmd(self, *b):
        os.write(self.fd, bytes([0x00, *b]))

    def set_contrast(self, v):
        if v != self.contrast:
            self.contrast = v
            self.cmd(0x81, v)

    def show(self, img):
        a = np.asarray(img, dtype=np.uint8).reshape(8, 8, W)          # page, bit, column
        pages = (a << np.arange(8, dtype=np.uint8)[None, :, None]).sum(axis=1).astype(np.uint8)
        for p in range(8):
            row = pages[p].tobytes()
            if row == self.last[p]:
                continue
            self.last[p] = row
            self.cmd(0x21, 0, W - 1, 0x22, p, p)
            for i in range(0, W, 32):
                os.write(self.fd, b"\x40" + row[i:i + 32])

    def off(self):
        self.cmd(0xAE)


# ---- what it knows --------------------------------------------------------------------------
class World:
    def __init__(self):
        self.face = None              # {"state", "persona", "level", "mic", "awake"} or None
        self.boot = None              # {"share", "what"} while the Pi is starting
        self.booted = False
        self.climate = None           # {"temperature_c", "humidity", "room"}
        self.temps = deque(maxlen=60)  # (time, °F), one every 2 minutes
        self.cpu = 0.0
        self.mem = (0, 1)
        self.soc = 0.0
        self.ip = ""
        self.levels = deque([0.0] * 32, maxlen=32)
        self.gps = None               # {"mode", "sats", "hdop", "at"} while gpsd answers
        self.session = None

    async def http(self):
        if self.session is None or self.session.closed:
            self.session = ClientSession(timeout=ClientTimeout(total=8))
        return self.session

    async def get(self, url):
        try:
            async with (await self.http()).get(url) as r:
                return await r.json() if r.status == 200 else None
        except Exception:
            return None

    async def watch_boot(self):
        while not self.booted:
            b = await self.get("http://127.0.0.1:8080/boot")
            if b:
                wait = next((s["label"] for s in b["steps"] if not s["ready"]), "")
                self.boot = {"share": b["share"], "what": wait}
                if b["share"] >= 1:
                    await asyncio.sleep(1.5)
                    self.booted, self.boot = True, None
            elif time.monotonic() > 300:             # no face server after 5 minutes: carry on without
                self.booted, self.boot = True, None
            await asyncio.sleep(1)

    async def watch_climate(self):
        last_kept = 0
        while True:
            c = await self.get("http://127.0.0.1:8081/api/climate")
            if c and "temperature_c" in c:
                self.climate = c
                if time.time() - last_kept > 120:
                    last_kept = time.time()
                    self.temps.append((last_kept, c["temperature_c"] * 9 / 5 + 32))
            await asyncio.sleep(60)

    async def watch_pi(self):
        prev = None
        while True:
            with open("/proc/stat") as f:
                v = [int(x) for x in f.readline().split()[1:]]
            idle, total = v[3] + v[4], sum(v)
            if prev:
                dt = total - prev[1]
                self.cpu = 100 * (1 - (idle - prev[0]) / dt) if dt else 0
            prev = (idle, total)
            m = {}
            with open("/proc/meminfo") as f:
                for line in f:
                    k, val = line.split(":")
                    m[k] = int(val.split()[0])
            self.mem = (m["MemTotal"] - m["MemAvailable"], m["MemTotal"])
            try:
                with open("/sys/class/thermal/thermal_zone0/temp") as f:
                    self.soc = int(f.read()) / 1000
            except OSError:
                pass
            try:
                with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
                    s.connect(("192.0.2.1", 9))           # no packet is sent: this only picks the route
                    self.ip = s.getsockname()[0]
            except OSError:
                self.ip = ""
            await asyncio.sleep(2)

    async def watch_gps(self):
        """Satellites and the fix from gpsd (or a SenseBot plugged in by USB): SKY reports (with the satellite list now and then) and TPV."""
        while True:
            try:
                r, w = await asyncio.wait_for(asyncio.open_connection("127.0.0.1", 2947), 5)
                w.write(b'?WATCH={"enable":true,"json":true}\n')
                await w.drain()
                g = {"mode": 0, "sats": [], "hdop": None, "at": time.monotonic()}
                while True:
                    line = await asyncio.wait_for(r.readline(), 30)
                    if not line:
                        raise ConnectionError
                    j = json.loads(line)
                    if j.get("class") == "TPV":
                        g["mode"] = j.get("mode", 0)
                    elif j.get("class") == "SKY":
                        if "hdop" in j:
                            g["hdop"] = j["hdop"]
                        if "satellites" in j:
                            g["sats"] = [(x["az"], x["el"], x.get("ss", 0) or 0, x.get("used", False))
                                         for x in j["satellites"] if "az" in x and "el" in x]
                    else:
                        continue
                    g["at"] = time.monotonic()
                    self.gps = dict(g)
            except Exception:                        # none here: a SenseBot's on the USB cable, through pieye
                loc = await self.get("http://127.0.0.1:8081/api/location")
                self.gps = {"mode": 3 if loc["fix"] else 1, "hdop": loc.get("hdop"), "at": time.monotonic(),
                            "sats": [(s["az"], s["el"], s.get("snr") or 0, bool(s.get("used"))) for s in loc.get("sats", [])
                                     if s.get("az") is not None and s.get("el") is not None]} if loc and loc.get("gpsd") else None
                await asyncio.sleep(2 if self.gps else 10)

    async def watch_face(self):
        """The face's state, ten times a second, over the kiosk's debugging port."""
        while True:
            try:
                pages = await self.get("http://127.0.0.1:9222/json")
                page = next((p for p in pages or [] if p.get("type") == "page"), None)
                if not page:
                    raise ConnectionError
                async with (await self.http()).ws_connect(page["webSocketDebuggerUrl"], max_msg_size=0) as ws:
                    n = 0
                    while True:
                        n += 1
                        await ws.send_str(json.dumps({"id": n, "method": "Runtime.evaluate", "params": {
                            "expression": "window.facetState ? window.facetState() : null", "returnByValue": True}}))
                        while True:
                            msg = await asyncio.wait_for(ws.receive(), 5)
                            if msg.type != WSMsgType.TEXT:
                                raise ConnectionError
                            j = json.loads(msg.data)
                            if j.get("id") == n:
                                break
                        self.face = j.get("result", {}).get("result", {}).get("value")
                        lvl = (self.face or {}).get("level", 0) if (self.face or {}).get("state") == "speaking" else 0
                        self.levels.append(lvl)
                        await asyncio.sleep(0.1)
            except Exception:
                self.face = None
                await asyncio.sleep(3)


# ---- drawing --------------------------------------------------------------------------------
def canvas():
    img = Image.new("1", (W, H))
    return img, ImageDraw.Draw(img)


def text_w(d, s, f):
    return d.textlength(s, font=f)


def centered(d, y, s, f, fill=1):
    d.text(((W - text_w(d, s, f)) / 2, y), s, font=f, fill=fill)


def header(d, s):
    d.rectangle((0, 0, W - 1, 10), fill=1)
    d.text((3, 0), s.upper(), font=TINY, fill=0)


def boot_page(world, t):
    """While the Pi starts: the roulette wheel spinning (the main screen has the bar)."""
    return wheel_page(world, t)


def listening_page(world, t):
    img, d = canvas()
    mic = min(1.0, (world.face or {}).get("mic", 0) * 3)
    cx, cy = W // 2, 30
    for i in range(4):
        r = ((t * 18 + i * 9) % 36) + 4 + mic * 6
        d.ellipse((cx - r, cy - r, cx + r, cy + r), outline=1)
    rr = 5 + mic * 5
    d.ellipse((cx - rr, cy - rr, cx + rr, cy + rr), fill=1)
    d.rectangle((0, 53, W - 1, H - 1), fill=0)
    centered(d, 53, "LISTENING", TINY)
    return img


def thinking_page(world, t):
    img, d = canvas()
    cx, cy = W // 2, 28
    for i in range(6):
        a = t * 3.2 + i * math.tau / 6
        tail = (math.sin(t * 3.2 - i) + 1) / 2
        r = 1.5 + 2.5 * tail
        x, y = cx + 20 * math.cos(a), cy + 12 * math.sin(a)
        d.ellipse((x - r, y - r, x + r, y + r), fill=1)
    centered(d, 52, (world.face or {}).get("persona", "") or "thinking", TINY)
    return img


def speaking_page(world, t):
    img, d = canvas()
    name = (world.face or {}).get("persona", "")
    centered(d, 0, name or "speaking", SMALL)
    mid = 37
    for i, lv in enumerate(world.levels):
        h = max(1, int(min(1.0, lv * 2.5) * 22))
        x = i * 4
        d.rectangle((x, mid - h, x + 2, mid + h), fill=1)
    return img


def clock_page(world, t):
    img, d = canvas()
    now = time.localtime()
    hm = time.strftime("%I:%M", now).lstrip("0")
    centered(d, 4, hm, BIG)
    centered(d, 46, time.strftime("%p  %a %b ", now) + str(now.tm_mday), SMALL)
    return img


def climate_page(world, t):
    img, d = canvas()
    c = world.climate
    if not c:
        centered(d, 24, "no climate yet", SMALL)
        return img
    f = c["temperature_c"] * 9 / 5 + 32
    d.text((2, 0), (c.get("room") or "Inside").upper(), font=TINY, fill=1)
    s = f"{f:.0f}°"
    d.text((2, 8), s, font=BIG, fill=1)
    d.text((4 + text_w(d, s, BIG), 12), "F", font=SMALL, fill=1)
    # a droplet, and the humidity beside it
    x0, y0 = 88, 14
    d.polygon([(x0 + 5, y0), (x0 + 1, y0 + 8), (x0 + 9, y0 + 8)], fill=1)
    d.ellipse((x0, y0 + 4, x0 + 10, y0 + 14), fill=1)
    d.text((x0 + 13, y0 + 1), f"{c['humidity']:.0f}%", font=SMALL, fill=1)
    pts = list(world.temps)
    if len(pts) >= 2:
        lo, hi = min(p[1] for p in pts), max(p[1] for p in pts)
        span = max(hi - lo, 1.0)
        xy = [(int(i * (W - 1) / (len(pts) - 1)), 62 - int((v - lo) / span * 10)) for i, (_, v) in enumerate(pts)]
        d.line(xy, fill=1)
        d.text((W - 1 - text_w(d, f"{lo:.0f}-{hi:.0f}", TINY), 40), f"{lo:.0f}-{hi:.0f}", font=TINY, fill=1)
    else:
        d.text((88, 40), "2h trend", font=TINY, fill=1)
    return img


def bar(d, y, label, share, right):
    d.text((0, y), label, font=TINY, fill=1)
    d.rectangle((24, y + 2, 84, y + 8), outline=1)
    d.rectangle((24, y + 2, 24 + int(60 * min(1, max(0, share))), y + 8), fill=1)
    d.text((W - text_w(d, right, TINY), y), right, font=TINY, fill=1)


def pi_page(world, t):
    img, d = canvas()
    header(d, "piFacet")
    used, total = world.mem
    bar(d, 14, "CPU", world.cpu / 100, f"{world.cpu:.0f}%")
    bar(d, 26, "MEM", used / total, f"{used / 2 ** 20:.1f}G")
    hot = world.soc * 9 / 5 + 32
    bar(d, 38, "HOT", (world.soc - 30) / 55, f"{hot:.0f}°F")
    up = int(time.monotonic())
    d.text((0, 51), f"up {up // 3600}h {up % 3600 // 60}m", font=TINY, fill=1)
    return img


def who_page(world, t):
    img, d = canvas()
    f = world.face or {}
    header(d, "on screen")
    centered(d, 16, (f.get("persona") or "Facet")[:14], MID)
    centered(d, 35, "awake" if f.get("awake") else "asleep", SMALL)
    centered(d, 52, world.ip or socket.gethostname(), TINY)
    return img


def sky_page(world, t):
    """The GPS sky from straight below: north up, the horizon the outer ring, 30° and 60° up the
    inner ones. Used for the fix: filled; heard: a ring; only expected there: a dot. A sweep goes
    round and each satellite it passes that's heard pings."""
    img, d = canvas()
    g = world.gps or {"mode": 0, "sats": [], "hdop": None}
    cx, cy, R = 31, 32, 30
    for k in (1.0, 2 / 3, 1 / 3):
        r = R * k
        d.ellipse((cx - r, cy - r, cx + r, cy + r), outline=1)
    for x in range(cx - R, cx + R + 1, 3):                    # dotted crosshair
        d.point((x, cy), fill=1)
    for y in range(cy - R, cy + R + 1, 3):
        d.point((cx, y), fill=1)
    d.rectangle((cx - 3, 0, cx + 3, 8), fill=0)
    d.text((cx - 2, -1), "N", font=TINY, fill=1)
    sweep = (t * 1.3) % math.tau
    d.line((cx, cy, cx + R * math.sin(sweep), cy - R * math.cos(sweep)), fill=1)
    for az, el, ss, used in g["sats"]:
        a, r = math.radians(az), R * (90 - max(0, min(90, el))) / 90
        x, y = cx + r * math.sin(a), cy - r * math.cos(a)
        if used or ss > 0:
            d.ellipse((x - 3, y - 3, x + 3, y + 3), fill=0, outline=1)
            if used:
                d.ellipse((x - 2, y - 2, x + 2, y + 2), fill=1)
            since = (sweep - a) % math.tau
            if since < 0.8:                                   # the ping, just behind the sweep
                p = 4 + since * 8
                d.ellipse((x - p, y - p, x + p, y + p), outline=1)
        else:
            d.rectangle((x - 1, y - 1, x, y), fill=1)
    used = sum(1 for s in g["sats"] if s[3])
    heard = sum(1 for s in g["sats"] if s[2] > 0 or s[3])
    x0 = 68
    d.text((x0, 0), "GPS", font=TINY, fill=1)
    fix = {2: "2D FIX", 3: "3D FIX"}.get(g["mode"], "NO FIX")
    d.text((x0, 10), fix, font=MID, fill=1)
    d.text((x0, 28), f"{used} used", font=SMALL, fill=1)
    d.text((x0, 40), f"{heard}/{len(g['sats'])} heard", font=SMALL, fill=1)
    if g["hdop"] is not None and g["mode"] >= 2:
        d.text((x0, 53), f"hdop {g['hdop']:.1f}", font=TINY, fill=1)
    elif not heard:
        d.text((x0, 53), "searching" + "." * (int(t * 2) % 4), font=TINY, fill=1)
    return img


# A roulette wheel, seen from a little above: 37 pockets (one zero) turning one way, the ball the
# other way round the track. It slows, drops, bounces into a pocket, rides the wheel round while
# the pocket flashes, and goes again. All from the time alone, so any t draws its frame.
POCKETS, CYCLE = 37, 13.0
RX, RY, CX, CY = 58, 24, 64, 30


def _pt(a, r, dy=0):
    return CX + r * RX * math.cos(a), CY + r * RY * math.sin(a) + dy


def _ring(d, r, dy=0, width=1, half=None):
    n = 64
    last = n // 2 if half == "front" else n             # the near half only (the far half is hidden)
    pts = [_pt(i * math.tau / n, r, dy) for i in range(last + 1)]
    d.line(pts, fill=1, width=width)


def _ball(tc, wheel_at):
    """The ball's angle and radius at tc seconds into the cycle (wheel_at: the wheel's angle then)."""
    roll, drop, v0 = 6.0, 0.9, 7.5
    def rolling(x):                                      # slowing down, the other way from the wheel
        return 1.3 - v0 * (x - x * x / (2 * roll * 1.15))
    if tc < roll:
        return rolling(tc), 0.97, False
    # where it settles: the nearest pocket, measured on the wheel, so it rides round with it after
    land = rolling(roll)
    pocket = round((land - wheel_at(roll)) / (math.tau / POCKETS))
    rel = pocket * math.tau / POCKETS + math.tau / POCKETS / 2
    if tc < roll + drop:
        k = (tc - roll) / drop
        bounce = abs(math.sin(k * math.pi * 3)) * (1 - k) * 0.09
        a = land + (rel + wheel_at(tc) - land) * (k * k)
        return a, 0.97 - 0.12 * k + bounce, False
    return rel + wheel_at(tc), 0.85, pocket % POCKETS


def wheel_page(world, t):
    img, d = canvas()
    tc = t % CYCLE
    spin = lambda x: (t - tc + x) * 0.55                # the wheel turns steadily
    w = spin(tc)
    seg = math.tau / POCKETS
    # the bowl's depth: the near half of the rim again, a few pixels down
    _ring(d, 1.0, 4, half="front")
    for x in (CX - RX, CX + RX):
        d.line((x, CY, x, CY + 4), fill=1)
    _ring(d, 1.0, width=1)
    _ring(d, 0.93)
    ball_a, ball_r, won = _ball(tc, spin)
    flash = won is not False and int(t * 4) % 2 == 0
    for i in range(POCKETS):
        a0, a1 = w + i * seg, w + (i + 1) * seg
        outer, inner = [_pt(a0, 0.9), _pt(a1, 0.9)], [_pt(a1, 0.72), _pt(a0, 0.72)]
        dark = i % 2 == 1 and i != 0                     # the "black" pockets filled; the zero left open
        if won is not False and i == won:
            dark = flash
        if dark:
            d.polygon(outer + inner, fill=1)
        else:
            d.line((outer[0], inner[1]), fill=1)
    _ring(d, 0.72)
    # the cone and the turret, turning with the wheel
    _ring(d, 0.5)
    for k in range(4):
        a = w * 1.0 + k * math.tau / 4
        x1, y1 = _pt(a, 0.36)
        d.line((CX, CY, x1, y1), fill=1, width=2)
        d.ellipse((x1 - 2, y1 - 2, x1 + 2, y1 + 2), fill=1)
    d.ellipse((CX - 3, CY - 3, CX + 3, CY + 3), fill=1)
    # the ball: white, ringed in black, so it shows over a filled pocket
    bx, by = _pt(ball_a, ball_r)
    d.ellipse((bx - 4, by - 4, bx + 4, by + 4), fill=0)
    d.ellipse((bx - 3, by - 3, bx + 3, by + 3), fill=1)
    return img


class Intro:
    """Warp speed through stars, then the roulette wheel drops out of hyperspace."""
    LENGTH = 5.5

    def __init__(self):
        self.stars = [[random.uniform(-1, 1), random.uniform(-1, 1), random.uniform(0.2, 3)] for _ in range(70)]

    def frame(self, t, dt):
        img, d = canvas()
        speed = 3.5 if t < 3.2 else max(0.0, 3.5 - (t - 3.2) * 3)
        for s in self.stars:
            z0 = s[2]
            s[2] -= speed * dt
            if s[2] <= 0.05:
                s[:] = [random.uniform(-1, 1), random.uniform(-1, 1), 3]
                continue
            x0, y0 = W / 2 + s[0] / z0 * 40, H / 2 + s[1] / z0 * 40
            x1, y1 = W / 2 + s[0] / s[2] * 40, H / 2 + s[1] / s[2] * 40
            d.line((x0, y0, x1, y1), fill=1)
        if t > 3.2:
            g = wheel_page(None, t)
            # the wheel grows in from a point (scale by drawing a shrunken copy until full)
            k = min(1.0, (t - 3.2) / 1.0)
            if k < 1:
                gs = g.resize((max(1, int(W * k)), max(1, int(H * k))))
                img.paste(gs, ((W - gs.width) // 2, (H - gs.height) // 2))
            else:
                img = Image.composite(g, img, g)
        return img


ROUND = [(clock_page, 9), (climate_page, 9), (pi_page, 7), (sky_page, 10), (wheel_page, 14), (who_page, 6),
         (climate_page, 7)]
ANIMATED = {wheel_page, boot_page, listening_page, thinking_page, speaking_page, sky_page}


def wanted(page, world):
    """A page with nothing to show is skipped: the sky without gpsd."""
    return page is not sky_page or world.gps is not None


def slide(a, b, k):
    """Page a sliding up and out as b comes in from below (k: 0 to 1)."""
    out = Image.new("1", (W, H))
    off = int(H * (1 - (1 - k) ** 3))
    out.paste(a, (0, -off))
    out.paste(b, (0, H - off))
    return out


async def run(oled, world):
    intro, t0, prev = Intro(), time.monotonic(), time.monotonic()
    i, page_at = 0, t0 + Intro.LENGTH
    while True:
        now = time.monotonic()
        t, dt = now - t0, now - prev
        prev = now
        f = world.face or {}
        state = f.get("state")
        oled.set_contrast(0xCF if f.get("awake") or state in ("listening", "speaking", "thinking") else 0x30)
        live = (boot_page if world.boot else
                {"listening": listening_page, "thinking": thinking_page, "speaking": speaking_page}.get(state))
        if t < Intro.LENGTH and not world.boot:
            img, fps = intro.frame(t, dt), FPS_ANIM
        elif live:
            img, fps = live(world, t), FPS_ANIM
        else:
            page, secs = ROUND[i % len(ROUND)]
            if now - page_at > secs:
                old = page(world, t)
                i += 1
                while not wanted(ROUND[i % len(ROUND)][0], world):
                    i += 1
                page_at = now
                page, secs = ROUND[i % len(ROUND)]
                for k in range(1, 9):                     # the slide between pages
                    oled.show(slide(old, page(world, t + k / FPS_ANIM), k / 8))
                    await asyncio.sleep(1 / FPS_ANIM)
            img = page(world, t)
            fps = FPS_ANIM if page in ANIMATED else FPS_STILL
        oled.show(img)
        await asyncio.sleep(max(0.0, 1 / fps - (time.monotonic() - now)))


async def main():
    p = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    p.add_argument("--bus", type=int, default=1)
    p.add_argument("--addr", type=lambda s: int(s, 0), default=0x3C)
    p.add_argument("--still", help="draw one page to this PNG (scaled up) and exit: boot, clock, climate, pi, sky, wheel, who, listening, thinking, speaking, intro")
    a = p.parse_args()
    world = World()
    if a.still:
        return await still(world, a.still)
    oled = Oled(a.bus, a.addr)
    tasks = [asyncio.create_task(c) for c in (world.watch_boot(), world.watch_climate(), world.watch_pi(), world.watch_face(),
                                                         world.watch_gps())]
    try:
        await run(oled, world)
    finally:
        for t in tasks:
            t.cancel()
        oled.off()


async def still(world, what):
    """For checking the look without the panel: one frame of a page, 4x, as a PNG."""
    tasks = [asyncio.create_task(c) for c in (world.watch_climate(), world.watch_pi())]
    await asyncio.sleep(2.5)
    world.temps.extend([(0, 74.0), (0, 75.2), (0, 75.8), (0, 76.4), (0, 75.9), (0, 76.1)])
    world.face = {"state": "speaking", "persona": "Yes Man", "level": 0.3, "mic": 0.2, "awake": True}
    world.boot = {"share": 0.46, "what": "voice and listening"}
    world.levels.extend(abs(math.sin(i * 0.7)) * 0.35 for i in range(32))
    world.gps = {"mode": 3, "hdop": 1.1, "sats": [(48, 12, 0, False), (213, 23, 31, True), (39, 58, 38, True),
                 (120, 70, 27, True), (300, 35, 22, False), (250, 5, 0, False), (170, 40, 33, True), (80, 30, 0, False)]}
    pages = {"boot": boot_page, "clock": clock_page, "climate": climate_page, "pi": pi_page, "sky": sky_page,
             "wheel": wheel_page,
             "who": who_page, "listening": listening_page, "thinking": thinking_page, "speaking": speaking_page}
    for name in what.split(","):
        if name == "intro":
            intro = Intro()
            for k in range(int(4.0 * 20)):
                img = intro.frame(k / 20, 1 / 20)
        else:
            img = pages[name](world, 2.7)
        img.convert("L").resize((W * 4, H * 4), Image.NEAREST).save(f"/tmp/oled-{name}.png")
    for t in tasks:
        t.cancel()


if __name__ == "__main__":
    asyncio.run(main())
