#!/usr/bin/env python3
"""Desktop shell for the CraftStorm web viewer.

Runs bridge.py's server in a background thread and shows the page in a native
WebView2 window (pywebview) instead of the user's browser.

Run: python web/desktop.py
"""
import asyncio
import os
import socket
import sys
import threading
import time

import webview

# A --windowed exe has no console: sys.stdout/stderr are None and bridge._log
# would crash. Send them to a log file instead.
if sys.stdout is None or sys.stderr is None:
    _log_dir = os.path.join(os.environ.get("LOCALAPPDATA", "."), "CraftStorm")
    os.makedirs(_log_dir, exist_ok=True)
    sys.stdout = sys.stderr = open(os.path.join(_log_dir, "craftstorm.log"), "a", buffering=1, encoding="utf-8")

import bridge


def _serve():
    asyncio.run(bridge.main())


def _wait_for_port(port, timeout=30):
    end = time.time() + timeout
    while time.time() < end:
        try:
            with socket.create_connection(("127.0.0.1", port), 0.5):
                return True
        except OSError:
            time.sleep(0.2)
    return False


if __name__ == "__main__":
    threading.Thread(target=_serve, daemon=True).start()
    if not _wait_for_port(bridge.PORT):
        raise SystemExit("bridge server failed to start")
    webview.create_window("CraftStorm", f"http://127.0.0.1:{bridge.PORT}/", width=1440, height=900)
    webview.start()
