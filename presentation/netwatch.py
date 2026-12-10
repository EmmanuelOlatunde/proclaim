"""Reprint Proclaim's addresses when the machine's network changes.

The server itself never needs a restart: it binds 0.0.0.0, so joining a new
Wi-Fi network simply starts reaching the same running process. What goes stale
is the text the operator is looking at. This module watches the ranked address
list and prints a short block only when it actually changes, so a Wi-Fi switch
shows up in the terminal that is already open.

Opt-in on purpose: only start.sh and portable.py set PROCLAIM_NET_WATCH=1, so
tests, `manage.py check` and migrations never spawn a thread.
"""
import os
import sys
import threading
import time

from . import netinfo

INTERVAL_SECONDS = 5.0
ENV_FLAG = "PROCLAIM_NET_WATCH"


def snapshot(port=None):
    """(primary_url, signature, options) for the machine as it is right now.

    Nothing is cached: connection_options() re-reads the interfaces on every
    call, which is what makes an address change visible at all.
    """
    if port is None:
        port = netinfo.server_port()
    options = netinfo.connection_options(port)
    primary = netinfo.primary_url(port)
    return primary, netinfo.address_signature(options, primary), options


def changed(previous, current):
    return previous[1] != current[1]


def start(port=None, interval=INTERVAL_SECONDS, stream=None):
    """Start the watcher if the environment asks for it.

    Returns ``(thread, stop_event)``, or None when disabled. Callers normally
    ignore the result; the pair exists so a test can stop what it started.
    """
    if os.environ.get(ENV_FLAG) != "1":
        return None
    stop = threading.Event()
    thread = threading.Thread(
        target=_watch,
        args=(port, interval, stream or sys.stdout, stop),
        name="proclaim-netwatch",
        daemon=True,
    )
    thread.start()
    return thread, stop


def _watch(port, interval, stream, stop):
    try:
        previous = snapshot(port)
    except Exception:  # noqa: BLE001 — a broken lookup must not kill the server
        return
    while not stop.wait(interval):
        try:
            current = snapshot(port)
        except Exception:  # noqa: BLE001 — transient during a Wi-Fi switch
            continue
        if changed(previous, current):
            announce(stream, current)
            previous = current


def announce(stream, current):
    stamp = time.strftime("%H:%M:%S")
    print("", file=stream)
    print("  [%s] Network changed — the phone should use:" % stamp, file=stream)
    for line in netinfo.format_address_block(current[2], current[0], include_hostname=True):
        print(line, file=stream)
    print("  The server is still running; nothing needs a restart.", file=stream)
    stream.flush()
