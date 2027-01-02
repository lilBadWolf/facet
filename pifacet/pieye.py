#!/usr/bin/env python3
"""pieye: a Raspberry Pi's camera as an EyeBot.

It serves what firmware-eyebot serves, so the tool server, the EyeBot dashboard and RTSP players
treat a Pi camera like any EyeBot:

  /             the EyeBot dashboard (firmware-eyebot/main/dashboard.html, copied next to this file)
  /capture      one JPEG                     /stream    MJPEG, up to 3 viewers
  /api/info     what it is and how it's doing
  /api/camera, /api/device, /api/pin, /api/restart   changes, behind X-Facet-Pin once a PIN is set
  rtsp://<pi>:554/   Motion JPEG over RTP (RFC 2435), UDP or TCP, up to 3 viewers

It announces _facet._tcp (kind=camera), _http._tcp and _rtsp._tcp through avahi (a service file
it rewrites when the name or room changes), and watches for movement on the small "lores" picture
the camera makes anyway: arrivals POST the tool server's /presence with "look": true, as an
EyeBot's do. Wi-Fi stays NetworkManager's: the dashboard shows it but doesn't change it.

Needs python3-picamera2 and python3-simplejpeg (apt). Run: python3 pieye.py [--port 8081]
"""
import argparse
import hmac
import html
import json
import logging
import os
import queue
import random
import re
import select
import socket
import struct
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np
import simplejpeg

from near import Beacon
from senseusb import RadarWatch, SenseUsb
from tracker import Tracker, merged
from lidar import Lidar
from roomeyes import Eyes, house_servers
from whois import Who
from deduce import World
from ups import Ups

log = logging.getLogger("pieye")
HERE = os.path.dirname(os.path.abspath(__file__))
VERSION = "pieye 1.0"
STARTED = time.monotonic()

SIZES = [
    ("vga", "640x480", (640, 480)),
    ("svga", "800x600", (800, 600)),
    ("hd", "1280x720 (wide)", (1280, 720)),
    ("sxga", "1296x972", (1296, 972)),
    ("fhd", "1920x1080 (wide)", (1920, 1080)),
    ("qhd", "2304x1296 (wide)", (2304, 1296)),      # an IMX708 only
]
SIZE = {k: v for k, _, v in SIZES}
# With an IMX708 (Camera Module 3): focus by itself or fixed at a distance, bright and dark together (HDR),
# and the wide lens's own tuning, for boards that don't say they're wide. focus_zero: where the lens is
# when far things are sharp, in 1/metres, for a module whose lens sits differently from Raspberry Pi's.
CHOICES = {"focus": ("auto", "fixed"), "focus_range": ("normal", "macro", "full"), "hdr": ("off", "on", "night")}
CAMERA_DEFAULTS = {"focus": "auto", "focus_cm": 100, "focus_range": "normal", "hdr": "off", "wide": False, "focus_zero": 0,
                   "size": "svga", "quality": 12, "brightness": 0, "contrast": 0, "saturation": 0,
                   "hmirror": False, "vflip": False, "motion": True, "sensitivity": 2, "quiet_min": 5,
                   "tools": "http://127.0.0.1:8282"}
OWN_TOOLS = "http://127.0.0.1:8282"


def tools_base(url=OWN_TOOLS):
    """The Pi's own tool server sleeps while the main one answers, where modelgate runs it: then this
    is the main one. Any other address is used as it is."""
    if url.rstrip("/") != OWN_TOOLS:
        return url
    try:
        with urllib.request.urlopen("http://127.0.0.1:1234/health", timeout=3) as r:
            return json.load(r)["tools"]["url"] or url
    except (OSError, ValueError, KeyError, TypeError):
        return url


DEVICE_DEFAULTS = {"name": "piFacet camera", "room": "", "desc": "", "pin": ""}
RANGES = {"quality": (10, 40), "brightness": (-2, 2), "contrast": (-2, 2), "saturation": (-2, 2),
          "sensitivity": (1, 3), "quiet_min": (1, 30), "focus_cm": (5, 500), "focus_zero": (0, 15)}
MAX_STREAMS = 3
FPS = 15
IDLE_FPS = 6        # nobody watching: enough for the motion check, less work for the Pi


class Config:
    """Settings in one JSON file: {"camera": {...}, "device": {...}}."""

    def __init__(self, path):
        self.path = path
        self.lock = threading.Lock()
        try:
            with open(path) as f:
                saved = json.load(f)
        except (OSError, ValueError):
            saved = {}
        self.cam = {**CAMERA_DEFAULTS, **saved.get("camera", {})}
        self.dev = {**DEVICE_DEFAULTS, **saved.get("device", {})}
        if self.cam["size"] not in SIZE:
            self.cam["size"] = CAMERA_DEFAULTS["size"]

    def save(self):
        os.makedirs(os.path.dirname(self.path), exist_ok=True)
        tmp = self.path + ".tmp"
        with open(tmp, "w") as f:
            json.dump({"camera": self.cam, "device": self.dev}, f, indent=1)
        os.chmod(tmp, 0o600)   # it holds the PIN
        os.replace(tmp, self.path)


def jpeg_quality(esp_quality):
    """The dashboard's quality is an ESP32 camera's (10 sharp .. 40 small); simplejpeg's is 0..100."""
    return max(25, min(95, 100 - 2 * int(esp_quality)))


def encode_yuv420(arr, w, h, quality):
    """One YUV420 picamera2 array (rows padded to its stride) -> JPEG, without converting to RGB."""
    y = arr[:h, :w]
    halves = arr.reshape((arr.shape[0] * 2, arr.strides[0] // 2))
    u = halves[2 * h: 2 * h + h // 2, :w // 2]
    v = halves[2 * h + h // 2: 3 * h, :w // 2]
    return simplejpeg.encode_jpeg_yuv_planes(y, u, v, quality)


def shifted(tuning, zero):
    """An IMX708's tuning with its focus scale (1/metres to lens positions) starting at `zero`."""
    for a in tuning["algorithms"]:
        if "rpi.af" in a:
            m = a["rpi.af"]["map"]               # [1/m, position, 1/m, position, ...], a straight line
            by = zero * (m[-1] - m[1]) / (m[-2] - m[0])
            a["rpi.af"]["map"] = [round(v + by) if i % 2 else v for i, v in enumerate(m)]
    return tuning


# ---- the camera ------------------------------------------------------------------------------
class Camera:
    """One thread owns the camera. Every frame gives a 32x24 brightness grid (for motion); frames
    are JPEG-encoded only while someone watches or has just asked for a picture."""

    def __init__(self, cfg):
        self.cfg = cfg
        self.cond = threading.Condition()
        self.jpeg, self.seq = None, 0
        self.grid, self.grid_seq = None, 0
        self.want = 0.0          # when a picture was last asked for (monotonic)
        self.watchers = 0        # MJPEG streams + playing RTSP clients
        self.fps = 0.0
        self.ok = False
        self.sensor = "not found"
        self.lens = self.hdr = self.focusing = False     # what this camera can do, and if it's looking for focus
        self.focus_at = None     # cm, where the lens is now
        self.reopen = False      # HDR or the lens's tuning changed: these are chosen before it opens
        self.size = SIZE[cfg.cam["size"]]
        self.reconfigure = True  # size or orientation changed: restart the camera
        self.controls_dirty = True
        self.picam = None
        threading.Thread(target=self.run, name="camera", daemon=True).start()

    def watch(self, n):
        with self.cond:
            self.watchers += n

    def controls(self):
        c = self.cfg.cam
        out = {"Brightness": c["brightness"] * 0.12, "Contrast": 1 + c["contrast"] * 0.25,
               "Saturation": 1 + c["saturation"] * 0.3}
        if self.lens or self.hdr:
            from libcamera import controls as lc
        if self.lens and c["focus"] == "fixed":
            out.update(AfMode=lc.AfModeEnum.Manual, LensPosition=100 / c["focus_cm"])      # in 1/metres
        elif self.lens:
            out.update(AfMode=lc.AfModeEnum.Continuous, AfSpeed=lc.AfSpeedEnum.Fast,
                       AfRange={"normal": lc.AfRangeEnum.Normal, "macro": lc.AfRangeEnum.Macro, "full": lc.AfRangeEnum.Full}[c["focus_range"]])
        if self.hdr:                             # an IMX708 does "on" itself (sensor_hdr)
            on = lc.HdrModeEnum.Off if self.imx708 else lc.HdrModeEnum.SingleExposure
            out["HdrMode"] = {"off": lc.HdrModeEnum.Off, "on": on, "night": lc.HdrModeEnum.Night}[c["hdr"]]
        return out

    @property
    def imx708(self):
        return self.sensor.startswith("imx708")

    @staticmethod
    def sensor_hdr(on):
        """The IMX708's own HDR, set while nothing has it open."""
        try:
            from picamera2.devices.imx708 import IMX708
            with IMX708(0) as cam:
                cam.set_sensor_hdr_mode(on)
        except Exception as e:
            log.warning("HDR: %s", e)

    def open(self):
        from libcamera import Transform
        from picamera2 import Picamera2
        c = self.cfg.cam
        if self.picam and self.reopen:
            self.picam.close()
            self.picam = None
        self.reopen = False
        if self.picam is None:
            model = next((str(i.get("Model", "")) for i in Picamera2.global_camera_info()), "")
            if model.startswith("imx708"):
                self.sensor_hdr(c["hdr"] == "on")
            wide = model == "imx708" and c["wide"]
            zero = c["focus_zero"] if model.startswith("imx708") else 0
            tuning = Picamera2.load_tuning_file(f"{'imx708_wide' if wide else model}.json") if wide or zero else None
            Picamera2._cm._cms = None            # asking for the model started libcamera, which reads the tuning only then
            self.picam = Picamera2(tuning=shifted(tuning, zero) if zero else tuning) if tuning else Picamera2()
            self.sensor = str(self.picam.camera_properties.get("Model", "camera"))
            self.lens, self.hdr = "AfMode" in self.picam.camera_controls, "HdrMode" in self.picam.camera_controls
            self.focusing, self.focus_at = False, None
        else:
            self.picam.stop()
        size = SIZE[c["size"] if self.imx708 or c["size"] != "qhd" else "fhd"]
        # Left to choose, small pictures come from the IMX708's 1536x864 mode: only the middle of its view.
        whole = {"sensor": {"output_size": (2304, 1296), "bit_depth": 10}} if self.imx708 else {}
        frame_us = 1_000_000 // FPS
        config = self.picam.create_video_configuration(
            main={"size": size, "format": "YUV420"},
            lores={"size": (128, 96), "format": "YUV420"},
            transform=Transform(hflip=int(c["hmirror"]), vflip=int(c["vflip"])),
            controls={"FrameDurationLimits": (frame_us, frame_us)},
            buffer_count=4, **whole)
        self.picam.configure(config)
        self.picam.start()
        self.size = size
        self.ok = True
        log.info("%s camera at %dx%d", self.sensor, *size)

    def run(self):
        while True:
            try:
                self.loop()
            except Exception as e:   # a cable knocked loose, the camera busy: keep trying
                log.error("camera: %s", e)
                self.ok = False
                try:
                    if self.picam:
                        self.picam.close()
                except Exception:
                    pass
                self.picam = None
                self.reconfigure = True
                time.sleep(10)

    def loop(self):
        frames, window, rate = 0, time.monotonic(), 0
        place, again = None, 0
        while True:
            if place and again:                  # a distance sent along with "stop focusing" is ignored
                again -= 1
                if not again:
                    self.picam.set_controls(place)
            if self.reconfigure:
                self.reconfigure = False
                self.open()
                self.controls_dirty = True
                rate = FPS
            if self.controls_dirty:
                self.controls_dirty = False
                now = self.controls()
                self.picam.set_controls(now)
                place = {"LensPosition": now["LensPosition"]} if "LensPosition" in now else None
                again = 5
            want = FPS if self.watchers or time.monotonic() - self.want < 3 else IDLE_FPS
            if want != rate:
                rate = want
                us = 1_000_000 // rate
                self.picam.set_controls({"FrameDurationLimits": (us, us)})
            req = self.picam.capture_request()
            try:
                if self.lens:
                    m = req.get_metadata()
                    self.focusing = self.cfg.cam["focus"] == "auto" and m.get("AfState") == 1      # scanning
                    at = m.get("LensPosition")
                    self.focus_at = round(100 / at) if at else None                                # None: far away
                now = time.monotonic()
                lores = req.make_array("lores")
                grid = lores[:96, :128].reshape(24, 4, 32, 4).mean(axis=(1, 3), dtype=np.float32)
                jpeg = None
                if self.watchers or now - self.want < 3:
                    w, h = self.size
                    jpeg = encode_yuv420(req.make_array("main"), w, h, jpeg_quality(self.cfg.cam["quality"]))
            finally:
                req.release()
            with self.cond:
                self.grid = grid
                self.grid_seq += 1
                if jpeg:
                    self.jpeg = jpeg
                    self.seq += 1
                self.cond.notify_all()
            frames += 1
            if now - window >= 2:
                self.fps = frames / (now - window)
                frames, window = 0, now

    def next_jpeg(self, after, timeout=2.0):
        """The first JPEG newer than seq `after`: (jpeg, seq), or (None, after) on a timeout."""
        self.want = time.monotonic()
        end = self.want + timeout
        with self.cond:
            while self.jpeg is None or self.seq == after:
                left = end - time.monotonic()
                if left <= 0:
                    return None, after
                self.cond.wait(left)
            return self.jpeg, self.seq

    def fresh_jpeg(self, timeout=3.0):
        """A new picture; one that's still finding its focus gets a moment to (something just held up)."""
        end = time.monotonic() + 1.5
        jpeg, seq = self.next_jpeg(self.seq, timeout)
        while jpeg and self.focusing and time.monotonic() < end:
            jpeg, seq = self.next_jpeg(seq, timeout)
        return jpeg

    def next_grid(self, after, timeout=1.0):
        end = time.monotonic() + timeout
        with self.cond:
            while self.grid is None or self.grid_seq == after:
                left = end - time.monotonic()
                if left <= 0:
                    return None, after
                self.cond.wait(left)
            return self.grid, self.grid_seq

    def json(self):
        c = self.cfg.cam
        out = {k: c[k] for k in ("size", "quality", "brightness", "contrast", "saturation", "hmirror", "vflip",
                                 "motion", "sensitivity", "quiet_min", "tools")}
        out.update(ok=self.ok, sensor=self.sensor, fps=round(self.fps, 1),
                   sizes=[{"id": k, "label": label} for k, label, _ in SIZES if k != "qhd" or self.imx708])
        if self.lens:                            # the dashboard shows only what this camera can do
            out.update({k: c[k] for k in ("focus", "focus_cm", "focus_range", "focus_zero")}, focus_at=self.focus_at, focusing=self.focusing)
        if self.hdr or self.imx708:
            out["hdr"] = c["hdr"]
        if self.sensor == "imx708":
            out["wide"] = c["wide"]
        return out


# ---- motion ----------------------------------------------------------------------------------
THR = {1: 25, 2: 18, 3: 12}         # brightness change (0..255) that counts a cell as changed
MIN_CELLS = {1: 46, 2: 23, 3: 12}   # changed cells (of 768) that count as movement
CELLS = 32 * 24


class Motion:
    """firmware-eyebot's motion check, on the camera's lores picture: a 32x24 grid against a slow
    background; movement two checks running -> "arrived", then "here" each minute it goes on,
    "empty" after the quiet minutes. A whole-picture change (a light) resets the background."""

    def __init__(self, cam, cfg):
        self.cam, self.cfg = cam, cfg
        self.score = 0.0
        self.last_motion = 0.0
        self.occupied = False
        self.last_event = self.last_result = ""
        self.last_report = 0.0
        self.events = queue.Queue(8)
        threading.Thread(target=self.watch, name="motion", daemon=True).start()
        threading.Thread(target=self.reporter, name="report", daemon=True).start()

    def json(self):
        now = time.monotonic()
        return {"enabled": self.cfg.cam["motion"], "score": round(self.score, 1),
                "moving": bool(self.last_motion and now - self.last_motion < 2), "occupied": self.occupied,
                "since_s": int(now - self.last_motion) if self.last_motion else -1,
                "last_event": self.last_event, "last_result": self.last_result,
                "last_report_s": int(now - self.last_report) if self.last_report else -1}

    def tell(self, event):
        try:
            self.events.put_nowait(event)
        except queue.Full:
            pass

    def watch(self):
        bg, hits, last, last_here = None, 0, 0, 0.0
        while True:
            c = self.cfg.cam
            now = time.monotonic()
            if not c["motion"] or not self.cam.ok:
                bg, self.score, self.occupied = None, 0.0, False
                time.sleep(1)
                continue
            if self.occupied and now - self.last_motion > c["quiet_min"] * 60:
                self.occupied = False
                self.tell("empty")
            grid, last = self.cam.next_grid(last)
            if grid is None:
                continue
            if bg is None:
                bg, hits = grid.copy(), 0
                continue
            changed = int((np.abs(grid - bg) > THR[c["sensitivity"]]).sum())
            bg += (grid - bg) * 0.05
            self.score = changed * 100.0 / CELLS
            if changed > CELLS * 3 // 4:
                bg, hits = None, 0
                continue
            hits = hits + 1 if changed >= MIN_CELLS[c["sensitivity"]] else 0
            if hits >= 2:
                self.last_motion = now
                if not self.occupied:
                    self.occupied, last_here = True, now
                    self.tell("arrived")
                elif now - last_here > 60:
                    last_here = now
                    self.tell("here")
            time.sleep(0.15)

    def reporter(self):
        while True:
            self.report(self.events.get())

    def report(self, event):
        self.last_event, self.last_report = event, time.monotonic()
        self.last_result = tell_tools(self.cfg, {"event": event, "look": True})
        log.info("motion: %s -> %s", event, self.last_result)


def tell_tools(cfg, body):
    """A presence event to the tool server; how it went."""
    c, d = cfg.cam, cfg.dev
    if not c["tools"]:
        return "no tool server set"
    q = urllib.parse.urlencode({"client": d["name"], "room": d["room"]}, quote_via=urllib.parse.quote)
    req = urllib.request.Request(f"{tools_base(c['tools'])}/presence?{q}", method="POST",
                                 data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            return "sent" if r.status == 200 else f"tool server answered {r.status}"
    except urllib.error.HTTPError as e:
        return f"tool server answered {e.code}"
    except Exception:
        return "couldn't reach the tool server"


# ---- RTSP: Motion JPEG over RTP (RFC 2435), like firmware-eyebot/main/rtsp.c -------------------
RTP_PAYLOAD = 1400


def jpeg_parse(d):
    """What RFC 2435 needs from a baseline JPEG: (type, w8, h8, q0, q1, dri, scan) or None."""
    n = len(d)
    if n < 4 or d[0] != 0xFF or d[1] != 0xD8:
        return None
    q, typ, w8, h8, dri = [None, None], 255, 0, 0, 0
    i = 2
    while i + 4 <= n:
        if d[i] != 0xFF:
            return None
        m = d[i + 1]
        if m == 0xFF:
            i += 1
            continue
        if m in (0xD8, 0x01) or 0xD0 <= m <= 0xD7:
            i += 2
            continue
        ln = (d[i + 2] << 8) | d[i + 3]
        if ln < 2 or i + 2 + ln > n:
            return None
        s = d[i + 4: i + 2 + ln]
        if m == 0xDB:                                  # DQT: 8-bit tables only
            for k in range(0, len(s) - 64, 65):
                if s[k] >> 4:
                    return None
                if (s[k] & 15) < 2:
                    q[s[k] & 15] = s[k + 1: k + 65]
        elif m == 0xC0:                                # baseline SOF
            if len(s) < 15 or s[5] != 3:
                return None
            h, w = (s[1] << 8) | s[2], (s[3] << 8) | s[4]
            w8, h8 = min(255, (w + 7) // 8), min(255, (h + 7) // 8)
            typ = {0x21: 0, 0x22: 1}.get(s[7], 255)
        elif 0xC1 <= m <= 0xCF and m not in (0xC4, 0xC8, 0xCC):
            return None
        elif m == 0xDD and len(s) >= 2:
            dri = (s[0] << 8) | s[1]
        elif m == 0xDA:                                # the scan runs to EOI
            start = i + 2 + ln
            end = d.rfind(b"\xff\xd9", start)
            if end < 0 or typ == 255 or q[0] is None or not w8:
                return None
            return (typ + (64 if dri else 0), w8, h8, q[0], q[1] or q[0], dri, d[start:end])
        i += 2 + ln
    return None


def header(req, name):
    m = re.search(rf"^{name}:\s*(.*?)\r?$", req, re.I | re.M)
    return m.group(1) if m else ""


class RtspClient:
    def __init__(self, server, sock, peer):
        self.server, self.sock, self.peer = server, sock, peer
        self.tcp, self.channel, self.udp, self.dest = False, 0, None, None
        self.playing = False
        self.seq = random.getrandbits(16)
        self.ssrc = random.getrandbits(32)
        self.session = "%08X" % random.getrandbits(32)

    def send_frame(self, jpeg):
        j = jpeg_parse(jpeg)
        if not j:
            return True
        typ, w8, h8, q0, q1, dri, scan = j
        ts = int(time.monotonic() * 90000) & 0xFFFFFFFF
        off, total = 0, len(scan)
        while off < total:
            p = bytearray(struct.pack(">BBBBBBBB", 0, (off >> 16) & 255, (off >> 8) & 255, off & 255, typ, 255, w8, h8))
            if dri:
                p += struct.pack(">HH", dri, 0xFFFF)
            if off == 0:
                p += b"\x00\x00\x00\x80" + q0 + q1
            chunk = min(total - off, RTP_PAYLOAD - len(p))
            last = off + chunk == total
            rtp = struct.pack(">BBHII", 0x80, 26 | (0x80 if last else 0), self.seq, ts, self.ssrc) + p + scan[off:off + chunk]
            self.seq = (self.seq + 1) & 0xFFFF
            try:
                if self.tcp:
                    self.sock.sendall(struct.pack(">cBH", b"$", self.channel, len(rtp)) + rtp)
                else:
                    self.udp.sendto(rtp, self.dest)
            except OSError:
                return False
            off += chunk
        return True

    def respond(self, cseq, status, extra="", body=""):
        out = f"RTSP/1.0 {status}\r\nCSeq: {cseq}\r\nServer: EyeBot\r\n{extra}"
        out += f"Content-Length: {len(body.encode())}\r\n\r\n{body}" if body else "\r\n"
        self.sock.sendall(out.encode())

    def handle(self, req):
        method = req.split(" ", 1)[0]
        cseq = header(req, "CSeq") or "0"
        sess = f"Session: {self.session};timeout=60\r\n"
        ip = self.sock.getsockname()[0]
        base = f"rtsp://{ip}{'' if self.server.port == 554 else ':%d' % self.server.port}/"
        if method == "OPTIONS":
            self.respond(cseq, "200 OK", "Public: OPTIONS, DESCRIBE, SETUP, PLAY, TEARDOWN, GET_PARAMETER\r\n")
        elif method == "DESCRIBE":
            sdp = (f"v=0\r\no=- {self.ssrc} 1 IN IP4 {ip}\r\ns={self.server.cfg.dev['name']}\r\nc=IN IP4 0.0.0.0\r\n"
                   "t=0 0\r\na=control:*\r\nm=video 0 RTP/AVP 26\r\na=control:track1\r\n")
            self.respond(cseq, "200 OK", f"Content-Base: {base}\r\nContent-Type: application/sdp\r\n", sdp)
        elif method == "SETUP":
            tr = header(req, "Transport")
            il = re.search(r"interleaved=(\d+)(?:-(\d+))?", tr)
            cp = re.search(r"client_port=(\d+)(?:-(\d+))?", tr)
            if "/TCP" in tr or il:
                self.tcp = True
                a = int(il.group(1)) if il else 0
                b = int(il.group(2)) if il and il.group(2) else a + 1
                self.channel = a
                self.respond(cseq, "200 OK", f"Transport: RTP/AVP/TCP;unicast;interleaved={a}-{b}\r\n{sess}")
            elif cp:
                self.tcp = False
                a = int(cp.group(1))
                b = int(cp.group(2)) if cp.group(2) else a + 1
                self.dest = (self.peer[0], a)
                if not self.udp:
                    self.udp = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
                    self.udp.bind(("", 0))
                sp = self.udp.getsockname()[1]
                self.respond(cseq, "200 OK", f"Transport: RTP/AVP;unicast;client_port={a}-{b};server_port={sp}-{sp + 1}\r\n{sess}")
            else:
                self.respond(cseq, "461 Unsupported Transport")
        elif method == "PLAY":
            self.respond(cseq, "200 OK", f"Range: npt=0.000-\r\n{sess}")
            if not self.playing:
                self.playing = True
                self.server.cam.watch(1)
                log.info("RTSP: %s playing (%s)", self.peer[0], "TCP" if self.tcp else "UDP")
        elif method == "TEARDOWN":
            self.respond(cseq, "200 OK", sess)
            return False
        elif method in ("GET_PARAMETER", "SET_PARAMETER"):
            self.respond(cseq, "200 OK", sess)
        else:
            self.respond(cseq, "501 Not Implemented")
        return True

    def run(self):
        cam = self.server.cam
        buf, last, alive = b"", cam.seq, True
        try:
            while alive:
                if self.playing:
                    jpeg, last = cam.next_jpeg(last, 0.5)
                    if jpeg and not self.send_frame(jpeg):
                        break
                    readable = select.select([self.sock], [], [], 0)[0]
                else:
                    readable = select.select([self.sock], [], [], 60)[0]
                    if not readable:
                        break                           # set up and never played
                if not readable:
                    continue
                data = self.sock.recv(4096)
                if not data:
                    break
                buf += data
                while buf and alive:
                    if buf[:1] == b"$":                 # RTCP from the player over TCP: skip it
                        if len(buf) < 4 or len(buf) < 4 + struct.unpack(">H", buf[2:4])[0]:
                            break
                        buf = buf[4 + struct.unpack(">H", buf[2:4])[0]:]
                        continue
                    end = buf.find(b"\r\n\r\n")
                    if end < 0:
                        if len(buf) > 8192:
                            alive = False
                        break
                    req = buf[:end + 4].decode("latin-1")
                    body = int(header(req, "Content-Length") or 0)
                    if len(buf) < end + 4 + body:
                        break
                    buf = buf[end + 4 + body:]
                    alive = self.handle(req)
        except OSError:
            pass
        finally:
            if self.playing:
                cam.watch(-1)
            if self.udp:
                self.udp.close()
            self.sock.close()
            with self.server.lock:
                self.server.clients -= 1


class RtspServer:
    def __init__(self, cam, cfg, port):
        self.cam, self.cfg, self.port = cam, cfg, port
        self.clients, self.lock = 0, threading.Lock()
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.sock.bind(("", port))
        self.sock.listen(4)
        threading.Thread(target=self.accept, name="rtsp", daemon=True).start()

    def accept(self):
        while True:
            sock, peer = self.sock.accept()
            with self.lock:
                full = self.clients >= MAX_STREAMS
                if not full:
                    self.clients += 1
            if full:
                sock.close()
                continue
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            threading.Thread(target=RtspClient(self, sock, peer).run, name="rtsp-client", daemon=True).start()


# ---- the network, as the dashboard shows it --------------------------------------------------
_wifi_cache = (0.0, None)


def wifi_json():
    """Joined network, signal and address. NetworkManager owns Wi-Fi here, so "manage" is false."""
    global _wifi_cache
    if time.monotonic() - _wifi_cache[0] < 10 and _wifi_cache[1]:
        return _wifi_cache[1]
    ssid, rssi, ip = "", 0, ""
    try:
        out = subprocess.run(["iw", "dev", "wlan0", "link"], capture_output=True, text=True, timeout=3).stdout
        m = re.search(r"SSID: (.+)", out)
        ssid = m.group(1).strip() if m else ""
        m = re.search(r"signal: (-?\d+)", out)
        rssi = int(m.group(1)) if m else 0
    except (OSError, subprocess.SubprocessError):
        pass
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("192.0.2.1", 9))                 # no packet is sent: it only picks the route
            ip = s.getsockname()[0]
    except OSError:
        pass
    info = {"current": ssid or ("wired" if ip else ""), "rssi": rssi, "ip": ip, "networks": [], "manage": False}
    _wifi_cache = (time.monotonic(), info)
    return info


def mem_free():
    try:
        with open("/proc/meminfo") as f:
            for line in f:
                if line.startswith("MemAvailable:"):
                    return int(line.split()[1]) * 1024
    except OSError:
        pass
    return 0


# ---- a SenseBot on the USB cable -------------------------------------------------------------
# Its readings count as this Pi's own, ahead of anything wired here. Plugged in, its radios are off
# (senseusb.py), so they're announced as this Pi's, and RadarWatch tells who comes and goes. While its
# Wi-Fi is on, it does both itself.
USB = SenseUsb()
TRACKER = Tracker()      # an LD2450 on this Pi's pins: where people are
LIDAR = Lidar(keep=os.path.expanduser("~/.config/pieye/room.json"))      # an LD19 on a USB port: how far everything is, all round


def usb_caps(announce=False):
    own = ["presence"] if (TRACKER.ok if announce else TRACKER.at) else []
    if announce and (USB.get("info") or {}).get("ip"):
        return own
    return [c for c, what in (("climate", "climate"), ("presence", "radar"), ("distance", "distance"), ("location", "gps")) if USB.get(what) or c in own]


def watch_radar(cfg):
    def tell(event):
        said = tell_tools(cfg, {"event": event, "sensor": True, "facet": socket.gethostname()})
        if event != "here" or said != "sent":
            log.info("radar: %s -> %s", event, said)
    w = RadarWatch(tell)
    while True:
        w.step(time.monotonic(), USB.get("info"), merged(USB.get("radar"), TRACKER.json()))
        time.sleep(0.5)


# ---- climate: a DHT22 (or DHT11) on the kernel's dht11 driver --------------------------------
# dtoverlay=dht11,gpiopin=N gives an IIO device named "dht11@N" whose files read in thousandths
# (24500 = 24.5 °C). The sensor wants 2 s between reads and fails a read now and then (EIO), so
# a reading is kept for a while and a failed one tried again.
class Climate:
    KEEP, GAP = 30, 2.2

    def __init__(self):
        self.dev = next((d for d in sorted(os.listdir("/sys/bus/iio/devices")) if self._name(d).startswith("dht"))
                        if os.path.isdir("/sys/bus/iio/devices") else None, None)
        self.last, self.at, self.tried = None, 0.0, 0.0
        self.lock = threading.Lock()

    @staticmethod
    def _name(d):
        try:
            with open(f"/sys/bus/iio/devices/{d}/name") as f:
                return f.read().strip()
        except OSError:
            return ""

    def _read(self, what):
        with open(f"/sys/bus/iio/devices/{self.dev}/{what}") as f:
            return int(f.read()) / 1000

    def read(self):
        """{"temperature_c", "humidity", "age"} or None (no sensor, or no good reading lately)."""
        u = USB.get("climate")
        if u and u.get("temperature_c") is not None:
            return {k: u[k] for k in ("temperature_c", "humidity", "age")}
        if not self.dev:
            return None
        with self.lock:
            for _ in range(4):
                if self.last and time.monotonic() - self.at < self.KEEP:
                    break
                time.sleep(max(0.0, self.GAP - (time.monotonic() - self.tried)))
                self.tried = time.monotonic()
                try:
                    t, h = self._read("in_temp_input"), self._read("in_humidityrelative_input")
                    if -40 <= t <= 80 and 0 <= h <= 100:      # the sensor's range: anything else is a bad read
                        self.last, self.at = {"temperature_c": round(t, 1), "humidity": round(h, 1)}, time.monotonic()
                except (OSError, ValueError):
                    pass
            if not self.last or time.monotonic() - self.at > 300:
                return None
            return {**self.last, "age": round(time.monotonic() - self.at)}


CLIMATE = Climate()
UPS = Ups().start()          # the battery under it, when its wires are on


# ---- location: the GPS through gpsd ----------------------------------------------------------
# The house doesn't move: two minutes of good fixes, averaged, are saved (~/.config/pieye/
# location.json) and kept, and the town is looked up once for them (OpenStreetMap's Nominatim,
# sent the place rounded to ~1 km, never the exact one). Facets say where they are by town, so
# that's what /api/location leads with. A new average more than 500 m away replaces the saved one.
class Location:
    NEED, MOVED = 120, 500

    def __init__(self, path):
        self.path = path
        self.saved = None            # {"lat", "lon", "eph", "at", "place"}
        self.fix = None              # the latest fix: {"lat", "lon", "eph", "mode", "at"}
        self.sats = (0, 0)           # used, seen
        self.sky = []                # [{"id": "G12", "el", "az", "snr", "used"}], for a sky plot
        self.alt = None              # metres above sea level, from the last 3D fix (kept)
        self.hdop = None
        self._time, self._time_at = None, 0
        self.gpsd = False
        self.on_change = lambda: None
        self._sum = []
        try:
            with open(path) as f:
                self.saved = json.load(f)
        except (OSError, ValueError):
            pass
        threading.Thread(target=self._watch, daemon=True, name="gps").start()
        if self.saved and self.saved.get("town_from") != "tools":
            threading.Thread(target=self._retown, daemon=True, name="town").start()

    def _retown(self):
        """A place named before the tool server could: ask it once (it may still be starting)."""
        for _ in range(10):
            time.sleep(30)
            try:
                q = urllib.parse.urlencode({"lat": f"{self.saved['lat']:.4f}", "lon": f"{self.saved['lon']:.4f}"})
                with urllib.request.urlopen(tools_base() + "/town?" + q, timeout=20) as r:
                    place = json.load(r).get("place", "")
            except (OSError, ValueError):
                continue
            if place:
                self.saved.update(place=place, town_from="tools")
                try:
                    with open(self.path, "w") as f:
                        json.dump(self.saved, f)
                except OSError:
                    pass
                self.on_change()
            return

    def available(self):
        return bool(self.saved and self.saved.get("place")) or (self.fix is not None and time.monotonic() - self.fix["at"] < 30)

    def _watch(self):
        while True:
            try:
                with socket.create_connection(("127.0.0.1", 2947), timeout=10) as s:
                    s.sendall(b'?WATCH={"enable":true,"json":true}\n')
                    self.gpsd = True
                    buf = b""
                    while True:
                        chunk = s.recv(4096)
                        if not chunk:
                            break
                        buf += chunk
                        while b"\n" in buf:
                            line, buf = buf.split(b"\n", 1)
                            self._message(line)
            except (OSError, ValueError) as err:
                log.debug("gpsd: %s", err)
            self.gpsd = False
            time.sleep(15)

    def _message(self, line):
        try:
            m = json.loads(line)
        except ValueError:
            return
        if m.get("class") == "SKY":
            sats = m.get("satellites") or []
            if m.get("hdop") is not None:
                self.hdop = m["hdop"]
            self.sats = (sum(1 for x in sats if x.get("used")), len(sats))
            self.sky = [{"id": self._sat_id(x), "el": x.get("el"), "az": x.get("az"), "snr": round(x["ss"]) if x.get("ss") else 0,
                         "used": bool(x.get("used"))} for x in sats if "PRN" in x]
        if m.get("class") != "TPV" or m.get("mode", 0) < 2 or "lat" not in m:
            return
        if m.get("mode") == 3 and (m.get("altMSL") if m.get("altMSL") is not None else m.get("alt")) is not None:
            self.alt = m["altMSL"] if m.get("altMSL") is not None else m["alt"]
        was = self.available()
        eph = m.get("eph") or 999
        self.fix = {"lat": m["lat"], "lon": m["lon"], "eph": eph, "mode": m["mode"], "at": time.monotonic()}
        if m["mode"] == 3 and eph < 150:
            self._sum.append((m["lat"], m["lon"], eph))
            if len(self._sum) >= self.NEED:
                lat = sum(x[0] for x in self._sum) / len(self._sum)
                lon = sum(x[1] for x in self._sum) / len(self._sum)
                e = sum(x[2] for x in self._sum) / len(self._sum)
                self._sum = []
                if not self.saved or self._metres(lat, lon, self.saved["lat"], self.saved["lon"]) > self.MOVED \
                        or (e < self.saved.get("eph", 999) * 0.7):
                    threading.Thread(target=self._save, args=(lat, lon, e), daemon=True).start()
        else:
            self._sum = []
        if self.available() != was:
            self.on_change()

    # gpsd's gnssid -> the NMEA talker letter the SenseBot uses (G GPS, S SBAS, E Galileo, B BeiDou,
    # J QZSS, R GLONASS).
    SYS = {0: "G", 1: "S", 2: "E", 3: "B", 4: "I", 5: "J", 6: "R"}

    @classmethod
    def _sat_id(cls, x):
        sys_ = cls.SYS.get(x.get("gnssid"), "G" if x["PRN"] <= 32 else "S")
        return f"{sys_}{x.get('svid', x['PRN'])}"

    def clock(self):
        """The Pi's clock lock from chrony: {source, stratum, offset_us, leap}, cached 5 s; None without it.
        source is GPS (a SenseBot's pulse, pulseclock.py), PPS (one on the header) or an internet server."""
        now = time.monotonic()
        if now - self._time_at < 5:
            return self._time
        self._time_at = now
        try:
            out = subprocess.run(["chronyc", "-c", "tracking"], capture_output=True, text=True, timeout=3).stdout.strip().split(",")
            self._time = {"source": out[1], "stratum": int(out[2]), "offset_us": round(float(out[5]) * 1e6, 3), "leap": out[13]}
        except (OSError, ValueError, IndexError, subprocess.SubprocessError):
            self._time = None
        return self._time

    @staticmethod
    def _metres(la1, lo1, la2, lo2):
        import math
        x = math.radians(lo2 - lo1) * math.cos(math.radians((la1 + la2) / 2))
        return math.hypot(x, math.radians(la2 - la1)) * 6371000

    def _save(self, lat, lon, eph):
        place = self.saved.get("place") if self.saved and self._metres(lat, lon, self.saved["lat"], self.saved["lon"]) < 2000 else ""
        if not place:
            place = self._town(lat, lon)
        self.saved = {"lat": round(lat, 6), "lon": round(lon, 6), "eph": round(eph, 1), "at": int(time.time()), "place": place,
                      "town_from": "tools"}
        try:
            os.makedirs(os.path.dirname(self.path), exist_ok=True)
            with open(self.path, "w") as f:
                json.dump(self.saved, f)
        except OSError as err:
            log.warning("can't keep the location: %s", err)
        log.info("location saved (within %.0f m)%s", eph, ", town found" if place else "")
        self.on_change()

    @staticmethod
    def _town(lat, lon):
        """ "Town, ST" for a place: the tool server here first (GeoNames, offline, the same name a
        SenseBot gets), else Nominatim, sent rounded to two decimals (~1 km)."""
        try:
            q = urllib.parse.urlencode({"lat": f"{lat:.4f}", "lon": f"{lon:.4f}"})
            with urllib.request.urlopen(tools_base() + "/town?" + q, timeout=20) as r:
                place = json.load(r).get("place", "")
            if place:
                return place
        except (OSError, ValueError):
            pass
        q = urllib.parse.urlencode({"lat": f"{lat:.2f}", "lon": f"{lon:.2f}", "format": "jsonv2", "zoom": 10, "addressdetails": 1})
        req = urllib.request.Request("https://nominatim.openstreetmap.org/reverse?" + q, headers={"User-Agent": "piFacet/1.0"})
        try:
            with urllib.request.urlopen(req, timeout=15) as r:
                a = json.load(r).get("address", {})
        except (OSError, ValueError) as err:
            log.info("couldn't look up the town: %s", err)
            return ""
        town = a.get("city") or a.get("town") or a.get("village") or a.get("hamlet") or a.get("municipality") or a.get("county") or ""
        region = (a.get("ISO3166-2-lvl4") or "").split("-")[-1] if a.get("country_code") == "us" else a.get("state") or a.get("country") or ""
        return ", ".join(x for x in (town, region) if x)

    def _usb(self, g):
        """The SenseBot's GPS, in this one's words."""
        sats = g.get("sats") or []
        out = {"gpsd": True, "fix": bool(g.get("fix")), "sats_used": g.get("used", 0), "sats_seen": len(sats), "averaging": 0,
               "sats": sats, "place": g.get("place") or (self.saved or {}).get("place", ""), "time": self.clock(),
               "gps_from": "piFacet"}
        for k in ("here", "alt_m", "hdop", "pps", "antenna"):
            if g.get(k) is not None:
                out[k] = round(g[k], 1) if k in ("alt_m", "hdop") else g[k]
        saved = g.get("saved") or self.saved
        if saved:
            out["saved"] = {"lat": saved["lat"], "lon": saved["lon"]}
        return out

    def read(self):
        g = USB.get("gps")
        if g:
            return self._usb(g)
        now = time.monotonic()
        live = self.fix if self.fix and now - self.fix["at"] < 30 else None
        out = {"gpsd": self.gpsd, "fix": bool(live), "sats_used": self.sats[0], "sats_seen": self.sats[1]}
        if live:
            out.update(here={"lat": round(live["lat"], 5), "lon": round(live["lon"], 5)}, eph=round(live["eph"], 1), mode=live["mode"])
        if self.saved:
            out.update(place=self.saved.get("place", ""), saved={"lat": self.saved["lat"], "lon": self.saved["lon"],
                                                                  "eph": self.saved.get("eph"), "at": self.saved.get("at")})
        out["averaging"] = len(self._sum)
        out["sats"] = self.sky
        if self.alt is not None:
            out["alt_m"] = round(self.alt, 1)
        if live and self.hdop is not None:
            out["hdop"] = round(self.hdop, 1)
        out["time"] = self.clock()
        return out


LOCATION = Location(os.path.expanduser("~/.config/pieye/location.json"))


# ---- mDNS through avahi ----------------------------------------------------------------------
class Announcer:
    def __init__(self, cfg, http_port, rtsp_port, path):
        self.cfg, self.http_port, self.rtsp_port, self.path = cfg, http_port, rtsp_port, path
        # What was here before a restart is announced until it has had the time to be found again: a lidar
        # left out for a few seconds can stay left out on the other side, where the second change got lost.
        self.before = []
        try:
            with open(path) as f:
                self.before = (re.search(r"caps=([^<]*)", f.read()) or ["", ""])[1].split(",")
        except OSError:
            pass
        self.update()
        threading.Timer(30, self.settled).start()

    def settled(self):
        self.before = []
        self.update()

    def update(self):
        d, c, e = self.cfg.dev, self.cfg.cam, html.escape
        caps = "camera,stream,rtsp" + (",motion" if c["motion"] else "") + (",climate" if CLIMATE.dev else "") \
            + (",location" if LOCATION.available() else "")
        caps = ",".join(dict.fromkeys(caps.split(",") + usb_caps(announce=True) + (["lidar"] if LIDAR.at else [])
                                      + [c for c in self.before if c]))
        txt = {"kind": "camera", "room": d["room"], "desc": d["desc"], "caps": caps, "snap": "/capture", "api": "1",
               "facet": socket.gethostname()}      # the face on this Pi's screen looks through it first
        records = "".join(f"<txt-record>{e(k)}={e(v)}</txt-record>" for k, v in txt.items())
        xml = ('<?xml version="1.0" standalone="no"?>\n<!DOCTYPE service-group SYSTEM "avahi-service.dtd">\n'
               f"<!-- written by pieye: changes here are replaced -->\n<service-group>\n  <name>{e(d['name'])}</name>\n"
               f"  <service><type>_facet._tcp</type><port>{self.http_port}</port>{records}</service>\n"
               f"  <service><type>_http._tcp</type><port>{self.http_port}</port></service>\n"
               f"  <service><type>_rtsp._tcp</type><port>{self.rtsp_port}</port></service>\n</service-group>\n")
        try:
            with open(self.path) as f:
                if f.read() == xml:
                    return
        except OSError:
            pass
        try:
            with open(self.path, "w") as f:   # avahi notices the change by itself
                f.write(xml)
        except OSError as err:
            log.warning("can't announce over mDNS (%s): run install.sh once", err)


# ---- HTTP ------------------------------------------------------------------------------------
class Pin:
    def __init__(self, cfg):
        self.cfg, self.fails, self.locked = cfg, 0, 0.0
        self.lock = threading.Lock()

    def check(self, got):
        """None when allowed, else (status, error)."""
        pin = self.cfg.dev["pin"]
        if not pin:
            return None
        with self.lock:
            if time.monotonic() < self.locked:
                return 429, "too many wrong PINs: try again in a minute"
            if got and hmac.compare_digest(got.encode(), pin.encode()):
                self.fails = 0
                return None
            if got:
                self.fails += 1
                if self.fails >= 5:
                    self.fails, self.locked = 0, time.monotonic() + 60
            return 401, "wrong PIN" if got else "needs the PIN"


class App:
    def __init__(self, args):
        self.cfg = Config(args.config)
        self.cam = Camera(self.cfg)
        self.motion = Motion(self.cam, self.cfg)
        self.rtsp = RtspServer(self.cam, self.cfg, args.rtsp_port)
        self.announcer = Announcer(self.cfg, args.port, args.rtsp_port, args.avahi)
        USB.on_change = TRACKER.on_change = LIDAR.on_change = self.announcer.update
        LOCATION.on_change = self.announcer.update   # "location" joins the caps once there's a place
        threading.Thread(target=watch_radar, args=(self.cfg,), daemon=True, name="radar").start()
        self.pin = Pin(self.cfg)
        Beacon(lambda: self.cfg.dev["name"])         # a Facet passing by knows it's near this one
        LIDAR.room.people = lambda: [(p["x_cm"] * 10, p["y_cm"] * 10) for p in (TRACKER.json() or {}).get("tracker", {}).get("people", [])]
        self.eyes = Eyes(LIDAR.room, self.cam.fresh_jpeg, self.view, os.path.expanduser("~/.config/pieye/eyes.json"), house_servers).start()
        self.who = Who(lambda: TRACKER.who if TRACKER.ok else [], self.cam.fresh_jpeg, self.view, lambda: self.eyes.cfg).start()
        self.world = World(self.who.here, LIDAR.room.json, lambda: (USB.get("radar") or {}).get("present"), self.eyes.posture, LIDAR.room.seat, self.who.left).start()
        self.streams = 0
        self.lock = threading.Lock()
        self.port = args.port
        with open(os.path.join(HERE, "dashboard.html"), "rb") as f:
            self.dashboard = f.read()

    def view(self):
        """The camera's picture, as roomeyes needs it. Turned upside down isn't mirrored; only one of the two is."""
        c = self.cfg.cam
        return {"ok": self.cam.ok, "size": self.cam.size, "mirrored": bool(c["hmirror"]) != bool(c["vflip"])}

    def info(self, host_ip):
        d = self.cfg.dev
        rtsp = f"rtsp://{host_ip}{'' if self.rtsp.port == 554 else ':%d' % self.rtsp.port}/"
        return {"device": "pieye", "kind": "camera", "name": d["name"], "host": socket.gethostname(),
                "room": d["room"], "desc": d["desc"], "firmware": VERSION, "pin": bool(d["pin"]),
                "snap": "/capture", "rtsp": rtsp, "viewers": self.cam.watchers,
                "uptime": int(time.monotonic() - STARTED), "mem": mem_free(),
                "camera": self.cam.json(), "ups": UPS.json(), "motion": self.motion.json(), "wifi": wifi_json(),
                # the sensors wired here (a GPS counts once gpsd runs, before it has a fix)
                "caps": list(dict.fromkeys([c for c, on in (("climate", CLIMATE.dev), ("location", LOCATION.gpsd or LOCATION.available()))
                                            if on] + usb_caps() + (["lidar"] if LIDAR.at else []))),
                "usb": {**USB.get("info"), "damaged": USB.damaged, "wifi_s": USB.free_s} if USB.get("info") else None}

    def update_camera(self, body):
        changes = {}
        for k, v in body.items():
            if k == "size":
                if v not in SIZE:
                    raise ValueError("unknown size")
            elif k in RANGES:
                if isinstance(v, bool) or not isinstance(v, (int, float)):
                    raise ValueError(f"{k} takes a number")
                lo, hi = RANGES[k]
                v = max(lo, min(hi, round(v, 1) if k == "focus_zero" else int(v)))
            elif k in CHOICES:
                if v not in CHOICES[k]:
                    raise ValueError(f"{k} is one of {', '.join(CHOICES[k])}")
            elif k in ("hmirror", "vflip", "motion", "wide"):
                v = bool(v)
            elif k == "tools":
                v = str(v).strip().rstrip("/")
                u = urllib.parse.urlsplit(v)
                if v and (u.scheme not in ("http", "https") or not u.netloc or " " in v):
                    raise ValueError("the tool server is an http:// address")
            else:
                continue                         # "light" and the like: nothing to light here
            changes[k] = v
        with self.cfg.lock:
            old = dict(self.cfg.cam)
            self.cfg.cam.update(changes)
            self.cfg.save()
        if any(old[k] != self.cfg.cam[k] for k in ("size", "hmirror", "vflip")):
            self.cam.reconfigure = True
        if any(old[k] != self.cfg.cam[k] for k in ("wide", "focus_zero")) or (self.cam.imx708 and old["hdr"] != self.cfg.cam["hdr"]):
            self.cam.reopen = self.cam.reconfigure = True
        if any(old[k] != self.cfg.cam[k] for k in ("brightness", "contrast", "saturation", "focus", "focus_cm", "focus_range", "hdr")):
            self.cam.controls_dirty = True
        if old["motion"] != self.cfg.cam["motion"]:
            self.announcer.update()
        return self.cam.json()

    def update_device(self, body):
        name = str(body.get("name", self.cfg.dev["name"])).strip()
        room = str(body.get("room", self.cfg.dev["room"])).strip()
        desc = str(body.get("desc", self.cfg.dev["desc"])).strip()
        if not name or len(name) > 32 or len(room) > 32 or len(desc) > 80:
            raise ValueError("name 1-32 characters, room up to 32, what it shows up to 80")
        with self.cfg.lock:
            self.cfg.dev.update(name=name, room=room, desc=desc)
            self.cfg.save()
        self.announcer.update()
        return {"name": name, "room": room, "desc": desc}

    def set_pin(self, body):
        pin = str(body.get("pin", ""))
        if pin and not re.fullmatch(r"\d{4,8}", pin):
            raise ValueError("a PIN is 4 to 8 digits")
        with self.cfg.lock:
            self.cfg.dev["pin"] = pin
            self.cfg.save()
        return {"pin": bool(pin)}


def make_handler(app):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        server_version = "EyeBot"

        def log_message(self, fmt, *a):
            pass

        def cors(self):
            self.send_header("Access-Control-Allow-Origin", "*")

        def send(self, status, body, ctype="application/json", extra=None):
            if isinstance(body, (dict, list)):
                body = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.cors()
            for k, v in (extra or {}).items():
                self.send_header(k, v)
            self.end_headers()
            self.wfile.write(body)

        def body(self):
            n = int(self.headers.get("Content-Length") or 0)
            if n > 4096:
                raise ValueError("too long")
            raw = self.rfile.read(n) if n else b"{}"
            data = json.loads(raw or b"{}")
            if not isinstance(data, dict):
                raise ValueError("expected a JSON object")
            return data

        def do_OPTIONS(self):
            self.send_response(204)
            self.cors()
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Facet-Pin")
            self.send_header("Content-Length", "0")
            self.end_headers()

        def do_GET(self):
            path = urllib.parse.urlsplit(self.path).path
            if path in ("/", "/index.html"):
                self.send(200, app.dashboard, "text/html; charset=utf-8")
            elif path == "/capture":
                jpeg = app.cam.fresh_jpeg()
                if jpeg:
                    self.send(200, jpeg, "image/jpeg", {"Content-Disposition": "inline; filename=capture.jpg"})
                else:
                    self.send(503, {"error": "the camera isn't working"})
            elif path == "/stream":
                self.stream()
            elif path == "/api/info":
                self.send(200, app.info(self.connection.getsockname()[0]))
            elif path == "/api/ups":
                u = UPS.json()
                self.send(200 if u else 503, u or {"error": "no UPS"})
            elif path == "/api/climate":
                r = CLIMATE.read()
                if r:
                    self.send(200, {**r, "room": app.cfg.dev["room"], "name": app.cfg.dev["name"]})
                else:
                    self.send(503, {"error": "no temperature sensor" if not CLIMATE.dev else "the sensor isn't reading"})
            elif path == "/api/location":
                self.send(200, {**LOCATION.read(), "room": app.cfg.dev["room"], "name": app.cfg.dev["name"]})
            elif path in ("/api/radar", "/api/distance"):
                r = merged(USB.get("radar"), TRACKER.json()) if path == "/api/radar" else USB.get("distance")
                if r and r.get("tracker"):
                    r = {**r, "tracker": {**r["tracker"], "people": app.who.named(r["tracker"]["people"])}}
                self.send(200 if r else 503, r or {"error": "no such sensor on this Pi or a SenseBot on its USB, or it isn't reading"})
            elif path == "/api/lidar":
                r = LIDAR.json()
                if r and "room" in urllib.parse.urlsplit(self.path).query:
                    r = {**r, "room": {**LIDAR.room.json(), **app.world.json()}}
                self.send(200 if r else 503, r or {"error": "no lidar on this Pi's USB, or it has never been heard"})
            elif path == "/api/eyes":                    # how the camera stands by the lidar, and how its last look went
                self.send(200, app.eyes.json())
            elif path == "/api/scan":
                self.send(400, {"error": "Wi-Fi on a Pi is NetworkManager's: use nmcli or raspi-config"})
            else:
                self.send(404, {"error": "not found"})

        def do_POST(self):
            path = urllib.parse.urlsplit(self.path).path
            denied = app.pin.check(self.headers.get("X-Facet-Pin", ""))
            if denied:
                self.send(denied[0], {"error": denied[1]})
                return
            try:
                if path == "/api/camera":
                    self.send(200, app.update_camera(self.body()))
                elif path == "/api/device":
                    self.send(200, app.update_device(self.body()))
                elif path == "/api/pin":
                    self.send(200, app.set_pin(self.body()))
                elif path == "/api/usb":                 # {"wifi": minutes}: the SenseBot's own Wi-Fi for a while
                    n = self.body().get("wifi")
                    if isinstance(n, bool) or not isinstance(n, (int, float)) or not 0 <= n <= 60:
                        raise ValueError("wifi is 0 to 60 minutes")
                    USB.free(n)
                    self.send(200, {"wifi_s": USB.free_s})
                elif path == "/api/room":                # {"id", "name"}: what a thing on the map is called; {"id", "wrong": true}: not what the camera guessed; {"forget": true}
                    b = self.body()
                    if isinstance(b.get("id"), int) and b.get("wrong") is True:
                        LIDAR.room.refuse(b["id"])
                    elif b.get("forget") is True:
                        LIDAR.room.forget()
                    elif isinstance(b.get("id"), int) and isinstance(b.get("name"), str):
                        LIDAR.room.name(b["id"], b["name"])
                    else:
                        raise ValueError("id and name, or forget")
                    self.send(200, {"ok": True})
                elif path == "/api/eyes":                # {"pose": {...}}, {"auto": bool}, {"look": true}
                    self.send(200, app.eyes.set(self.body()))
                elif path == "/api/wifi":
                    self.send(400, {"error": "Wi-Fi on a Pi is NetworkManager's: use nmcli or raspi-config"})
                elif path == "/api/restart":
                    self.send(200, {"restarting": True})
                    threading.Timer(0.5, os._exit, (0,)).start()   # systemd starts it again
                else:
                    self.send(404, {"error": "not found"})
            except ValueError as e:
                self.send(400, {"error": str(e)})

        def stream(self):
            with app.lock:
                if app.streams >= MAX_STREAMS:
                    self.send(503, {"error": f"{MAX_STREAMS} people are watching already"})
                    return
                app.streams += 1
            app.cam.watch(1)
            try:
                self.send_response(200)
                self.send_header("Content-Type", "multipart/x-mixed-replace; boundary=frame")
                self.send_header("Cache-Control", "no-store")
                self.cors()
                self.end_headers()
                last = 0
                while True:
                    jpeg, last = app.cam.next_jpeg(last, 5)
                    if jpeg is None:
                        break
                    self.wfile.write(b"--frame\r\nContent-Type: image/jpeg\r\nContent-Length: %d\r\n\r\n" % len(jpeg)
                                     + jpeg + b"\r\n")
            except (OSError, ValueError):
                pass
            finally:
                app.cam.watch(-1)
                with app.lock:
                    app.streams -= 1
                self.close_connection = True

    return Handler


def main():
    p = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    p.add_argument("--port", type=int, default=8081)
    p.add_argument("--rtsp-port", type=int, default=554)
    p.add_argument("--config", default=os.path.expanduser("~/.config/pieye/config.json"))
    p.add_argument("--avahi", default="/etc/avahi/services/pieye.service")
    args = p.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")
    app = App(args)
    server = ThreadingHTTPServer(("", args.port), make_handler(app))
    server.daemon_threads = True
    log.info("serving on :%d, RTSP on :%d", args.port, args.rtsp_port)
    server.serve_forever()


if __name__ == "__main__":
    main()
