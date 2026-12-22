#!/usr/bin/env python3
"""Keeps the face on the screen: once a minute it asks the kiosk's page to evaluate "1" through
Chromium's DevTools port (127.0.0.1:9222). Two misses running (the page gone, or its renderer stuck,
as when the GPU process wedges overnight and the screen goes white) restart pifacet-kiosk.
Standard library only (a minimal WebSocket client). Runs as root (pifacet-watchdog.service).
"""
import base64
import json
import os
import socket
import subprocess
import time
import urllib.request

CDP = "127.0.0.1", 9222
FACE = "127.0.0.1:8080"
EVERY, MISSES, GRACE = 60, 2, 120      # seconds between checks, misses before a restart, after a (re)start


def page_ws():
    with urllib.request.urlopen(f"http://{CDP[0]}:{CDP[1]}/json", timeout=5) as r:
        pages = json.load(r)
    page = next((p for p in pages if p.get("type") == "page" and FACE in p.get("url", "")), None)
    return page and page["webSocketDebuggerUrl"]


def ws_eval(url, expr="1", timeout=10):
    """One Runtime.evaluate over a bare WebSocket: True when the page answers in time."""
    path = url.split(f"{CDP[1]}", 1)[1]
    s = socket.create_connection(CDP, timeout=timeout)
    try:
        key = base64.b64encode(os.urandom(16)).decode()
        s.sendall((f"GET {path} HTTP/1.1\r\nHost: {CDP[0]}:{CDP[1]}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                   f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n").encode())
        head = b""
        while b"\r\n\r\n" not in head:
            chunk = s.recv(1024)
            if not chunk:
                return False
            head += chunk
        if b" 101 " not in head.split(b"\r\n", 1)[0]:
            return False
        msg = json.dumps({"id": 1, "method": "Runtime.evaluate", "params": {"expression": expr, "returnByValue": True}}).encode()
        mask = os.urandom(4)
        frame = bytes([0x81]) + (bytes([0x80 | len(msg)]) if len(msg) < 126 else bytes([0x80 | 126]) + len(msg).to_bytes(2, "big"))
        s.sendall(frame + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(msg)))
        data = head.split(b"\r\n\r\n", 1)[1]
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if b'"id":1' in data:
                return True
            s.settimeout(max(0.1, deadline - time.monotonic()))
            chunk = s.recv(65536)
            if not chunk:
                return False
            data += chunk
        return False
    finally:
        s.close()


def kiosk_up_for():
    out = subprocess.run(["systemctl", "show", "-p", "ActiveState,ActiveEnterTimestampMonotonic", "pifacet-kiosk"],
                         capture_output=True, text=True).stdout
    d = dict(line.split("=", 1) for line in out.splitlines() if "=" in line)
    if d.get("ActiveState") != "active":
        return None
    return time.clock_gettime(time.CLOCK_MONOTONIC) - int(d.get("ActiveEnterTimestampMonotonic", 0) or 0) / 1e6


def main():
    misses = 0
    while True:
        time.sleep(EVERY)
        up = kiosk_up_for()
        if up is None or up < GRACE:      # stopped on purpose, or still starting
            misses = 0
            continue
        try:
            url = page_ws()
            ok = bool(url) and ws_eval(url)
            why = "the face page isn't open" if not url else "the face page stopped answering"
        except (OSError, ValueError) as e:
            ok, why = False, f"the browser isn't answering ({e.__class__.__name__})"
        misses = 0 if ok else misses + 1
        if misses >= MISSES:
            print(f"{why}: restarting pifacet-kiosk", flush=True)
            subprocess.run(["systemctl", "restart", "pifacet-kiosk"])
            misses = 0


if __name__ == "__main__":
    main()
