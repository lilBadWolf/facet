"""Tells a Facet that moves around it's near this piFacet: a short Bluetooth "I'm here" a few times a second.

The same message as the boards send (firmware/common/facet_near.h, which explains it: a number made from
the device's name, no name or room), through BlueZ, so whatever else uses Bluetooth here goes on working.
Nothing connects to it. pieye runs it with the camera's name; alone, `python3 near.py NAME` sends NAME's.
"""
import logging
import struct
import sys
import threading
import time

log = logging.getLogger("near")
PATH = "/org/facet/near"
REF = -59          # dBm one metre away, about


def near_id(name):
    """FNV-1a over the name, lowercase (ASCII), without spaces at the ends: as facet_near.h's."""
    h = 2166136261
    for b in name.strip(" ").encode():
        h = ((h ^ (b + 32 if 65 <= b <= 90 else b)) * 16777619) & 0xFFFFFFFF
    return h or 1


def message(name):
    return b"FN" + struct.pack("<BbI", 1, REF, near_id(name))


class Beacon:
    """Sends name()'s number for as long as the program runs; follows a new name, and Bluetooth coming back."""

    def __init__(self, name):
        self.name = name
        threading.Thread(target=self.run, name="near", daemon=True).start()

    def run(self):
        try:
            import dbus
            import dbus.mainloop.glib
            import dbus.service
            from gi.repository import GLib
        except ImportError as e:
            log.info("no Bluetooth beacon (%s)", e)
            return
        bus = dbus.SystemBus(mainloop=dbus.mainloop.glib.DBusGMainLoop(), private=True)
        iface = "org.bluez.LEAdvertisement1"

        class Advertisement(dbus.service.Object):
            data = b""

            @dbus.service.method("org.freedesktop.DBus.Properties", in_signature="s", out_signature="a{sv}")
            def GetAll(self, _):
                return {"Type": "broadcast", "MinInterval": dbus.UInt32(200), "MaxInterval": dbus.UInt32(300),
                        "ManufacturerData": dbus.Dictionary({dbus.UInt16(0xFFFF): dbus.Array(self.data, signature="y")}, signature="qv")}

            @dbus.service.method(iface)
            def Release(self):
                state["sent"] = None        # bluetoothd stopped it: again at the next look

        ad, state = Advertisement(bus, PATH), {"sent": None, "said": None, "asking": False}

        def failed(e):
            state["asking"] = False
            if str(e) != state["said"]:
                state["said"] = str(e)
                log.warning("Bluetooth beacon: %s", e)

        def look():
            data = message(self.name())
            try:
                adapter = next((p for p, i in dbus.Interface(bus.get_object("org.bluez", "/"), "org.freedesktop.DBus.ObjectManager")
                                .GetManagedObjects().items() if "org.bluez.LEAdvertisingManager1" in i), None)
                if not adapter:
                    raise RuntimeError("no Bluetooth here that can send")
                manager = dbus.Interface(bus.get_object("org.bluez", adapter), "org.bluez.LEAdvertisingManager1")
                owner = bus.get_name_owner("org.bluez")          # another one: bluetoothd restarted, and forgot
                if state["sent"] == (data, owner) or state["asking"]:
                    return True
                if state["sent"] and state["sent"][1] == owner:
                    manager.UnregisterAdvertisement(PATH)
                state["sent"], ad.data, state["asking"] = None, data, True

                def done():
                    state.update(sent=(data, owner), said=None, asking=False)
                    log.info("Bluetooth beacon on for %s", self.name())
                manager.RegisterAdvertisement(PATH, {}, reply_handler=done, error_handler=failed)
            except Exception as e:
                failed(e)
            return True

        look()
        GLib.timeout_add_seconds(20, look)
        GLib.MainLoop().run()


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    Beacon(lambda: sys.argv[1])
    while True:
        time.sleep(60)
