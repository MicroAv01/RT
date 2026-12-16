"""Presence-only connector.

Holds a login-independent "this machine is online" socket to the server. It is meant to be
run from a SYSTEM start-up task (see install_presence_autostart in __main__.py), so a locked,
signed-out or freshly booted computer still shows online in the console even when the normal
per-user agent ("RT Agent") is not running.

It deliberately does nothing else: no screen capture, no input, no window. That is what makes
it safe to run with no desktop/session attached. The live-support agent is a separate process
and is completely unaffected by anything here.
"""

from __future__ import annotations

import asyncio
import json
import logging

import websockets
from websockets.asyncio.client import connect

try:  # VERSION lives with the agent; never let its import chain crash the presence process
    from .agent import VERSION
except Exception:  # pragma: no cover
    VERSION = "0.3.0"

log = logging.getLogger("rt.presence")

HEARTBEAT_SECONDS = 60


def presence_ws_url(server: str) -> str:
    server = server.rstrip("/")
    if server.startswith("https://"):
        return "wss://" + server[len("https://"):] + "/api/ws/presence"
    if server.startswith("http://"):
        return "ws://" + server[len("http://"):] + "/api/ws/presence"
    return server


async def _run(server: str, device_token: str) -> None:
    backoff = 1.0
    url = presence_ws_url(server)
    while True:
        try:
            async with connect(url, ping_interval=20, ping_timeout=40, max_size=4096,
                               open_timeout=20) as ws:
                await ws.send(json.dumps({"type": "hello", "device_token": device_token,
                                          "version": VERSION}))
                backoff = 1.0
                log.info("presence connected")

                async def heartbeat() -> None:
                    while True:
                        await asyncio.sleep(HEARTBEAT_SECONDS)
                        await ws.send(json.dumps({"type": "ping"}))

                hb = asyncio.create_task(heartbeat())
                try:
                    async for _ in ws:
                        pass  # the server just holds the socket; inbound frames are ignored
                finally:
                    hb.cancel()
        except asyncio.CancelledError:
            raise
        except Exception as e:  # network blip, server restart, DNS: keep trying forever
            log.info("presence connection lost: %s", e)
        await asyncio.sleep(backoff)
        backoff = min(backoff * 2, 30)


def run_presence(server: str, device_token: str) -> int:
    try:
        asyncio.run(_run(server, device_token))
    except KeyboardInterrupt:
        pass
    return 0
