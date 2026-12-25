"""python3 tests/test_picamera.py, on a Pi: pieye with a pretend IMX708, and with a camera that has no autofocus."""
import os
import pathlib
import sys
import tempfile
import time
import types

try:
    import numpy as np
    from libcamera import controls as lc
except ImportError:                      # not a Pi: GitHub's tests, run with pytest, pass this file by
    if "pytest" in sys.modules:
        sys.modules["pytest"].skip("needs a Pi's libcamera", allow_module_level=True)
    raise

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "pifacet")]
os.environ["HOME"] = tempfile.mkdtemp()
did = []


class Request:
    def __init__(self, cam):
        self.cam = cam

    def make_array(self, name):
        w, h = self.cam.sizes[name]
        return np.zeros((h * 3 // 2, w), np.uint8)

    def get_metadata(self):
        Pretend.asked += 1
        return {"AfState": 1 if Pretend.asked < Pretend.sharp_at else 2, "LensPosition": 2.0}

    def release(self):
        pass


class Pretend:
    model, asked, sharp_at = "imx708", 0, 0

    _cm = types.SimpleNamespace(_cms=None)

    @staticmethod
    def global_camera_info():
        Pretend._cm._cms = "started"
        return [{"Model": Pretend.model}]

    @staticmethod
    def load_tuning_file(name):
        return name

    def __init__(self, tuning=None):
        assert self._cm._cms is None, "libcamera is running: it won't read this tuning"
        did.append(("open", tuning))
        self.camera_properties = {"Model": self.model}
        self.camera_controls = {"AfMode": 1, "HdrMode": 1} if self.model.startswith("imx708") else {"HdrMode": 1}

    def create_video_configuration(self, **k):
        self.sizes = {n: k[n]["size"] for n in ("main", "lores")}
        did.append(("mode", k.get("sensor")))
        return k

    def set_controls(self, c):
        did.append(("set", c))

    def capture_request(self):
        time.sleep(0.02)
        return Request(self)

    def configure(self, c): pass
    def start(self): pass
    def stop(self): pass
    def close(self): did.append(("close",))


fake = types.ModuleType("picamera2")
fake.Picamera2 = Pretend
sys.modules["picamera2"] = fake
import pieye  # noqa: E402

pieye.Camera.sensor_hdr = staticmethod(lambda on: did.append(("hdr", on)))


class Quiet:
    def update(self): pass


def app(model, **cam):
    Pretend.model = model
    did.clear()
    a = object.__new__(pieye.App)
    a.cfg = pieye.Config(tempfile.mkdtemp() + "/config.json")
    a.cfg.cam.update(cam)
    a.cam, a.announcer = pieye.Camera(a.cfg), Quiet()
    time.sleep(0.4)
    return a


def last_set(key):
    return [d[1][key] for d in did if d[0] == "set" and key in d[1]][-1]


def test_imx708():
    a = app("imx708", wide=True)
    assert did[:3] == [("hdr", False), ("open", "imx708_wide.json"), ("mode", {"output_size": (2304, 1296), "bit_depth": 10})], did[:3]
    assert last_set("AfMode") == lc.AfModeEnum.Continuous and last_set("AfRange") == lc.AfRangeEnum.Normal
    j = a.cam.json()
    assert j["focus"] == "auto" and j["focus_at"] == 50 and j["wide"] is True and j["hdr"] == "off" and j["sizes"][-1]["id"] == "qhd"
    a.update_camera({"focus": "fixed", "focus_cm": 25})
    time.sleep(0.2)
    assert last_set("AfMode") == lc.AfModeEnum.Manual and last_set("LensPosition") == 4
    assert ("set", {"LensPosition": 4}) in did, "sent again once the lens has stopped looking"
    did.clear()
    a.update_camera({"hdr": "on"})
    time.sleep(0.2)
    assert did[:3] == [("close",), ("hdr", True), ("open", "imx708_wide.json")] and last_set("HdrMode") == lc.HdrModeEnum.Off
    did.clear()
    a.update_camera({"hdr": "night", "size": "qhd"})
    time.sleep(0.3)
    assert ("hdr", False) in did and last_set("HdrMode") == lc.HdrModeEnum.Night and a.cam.size == (2304, 1296)
    for bad in ({"focus": "sharp"}, {"hdr": True}, {"focus_cm": "near"}):
        try:
            a.update_camera(bad)
            raise SystemExit(f"took {bad}")
        except ValueError:
            pass


def test_a_lens_that_sits_differently():
    t = {"algorithms": [{"rpi.awb": {}}, {"rpi.af": {"map": [0.0, 420, 35.0, 920]}}]}
    was, Pretend.load_tuning_file = Pretend.load_tuning_file, staticmethod(lambda name: did.append(("file", name)) or t)
    try:
        a = app("imx708_wide", focus_zero=9)
    finally:
        Pretend.load_tuning_file = was
    assert ("file", "imx708_wide.json") in did and ("open", t) in did
    assert t["algorithms"][1]["rpi.af"]["map"] == [0.0, 549, 35.0, 1049] and a.cam.json()["focus_zero"] == 9
    did.clear()
    a.update_camera({"focus_zero": 0})
    time.sleep(0.2)
    assert ("open", None) in did, "back to Raspberry Pi's own"


def test_a_picture_waits_for_focus():
    a = app("imx708_wide")
    assert ("open", None) in did and "wide" not in a.cam.json()          # it says it's wide: tuned already
    Pretend.sharp_at = Pretend.asked + 40                                  # looks for a while (every pretend camera so far counts)
    time.sleep(0.05)
    t = time.monotonic()
    assert a.cam.fresh_jpeg() and 0.2 < time.monotonic() - t < 1.4 and not a.cam.focusing
    Pretend.sharp_at = 10 ** 9                                             # never sharp: the picture comes anyway
    time.sleep(0.1)
    t = time.monotonic()
    assert a.cam.fresh_jpeg() and 1.4 < time.monotonic() - t < 2
    Pretend.sharp_at = 0


def test_a_camera_without_autofocus():
    a = app("ov5647", size="qhd")
    assert did[:2] == [("open", None), ("mode", None)] and a.cam.size == (1920, 1080)
    j = a.cam.json()
    assert "focus" not in j and "wide" not in j and j["sizes"][-1]["id"] == "fhd" and not any("AfMode" in d[1] for d in did if d[0] == "set")


if __name__ == "__main__":
    for n, f in list(globals().items()):
        if n.startswith("test_"):
            f()
            print("ok", n, flush=True)
    os._exit(0)
