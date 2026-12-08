from __future__ import annotations

import asyncio
import base64
import io
import json
import logging
import secrets
import time
from concurrent.futures import ThreadPoolExecutor

import numpy as np
import websockets
from PIL import Image
from websockets.asyncio.client import connect

from . import tools
from .capture import DemoSource, FrameEncoder, Monitor, ScreenSource
from .inputs import make_injector
from .ui import BaseUI

log = logging.getLogger("rt.agent")

# Preview for the technician's console: a small picture of the screen every few seconds.
THUMB_SECONDS = 2
THUMB_WIDTH = 960

VERSION = "0.3.0"  # 0.3.0: no End session button for the person at the computer


class Stop(Exception):
    """Raised to stop the agent for good (session ended, consent refused, bad code)."""


def ws_url(server: str) -> str:
    server = server.rstrip("/")
    if server.startswith("https://"):
        return "wss://" + server[len("https://"):] + "/api/ws/agent"
    if server.startswith("http://"):
        return "ws://" + server[len("http://"):] + "/api/ws/agent"
    return server


class Agent:
    def __init__(self, server: str, ui: BaseUI, *, code: str | None = None, device_token: str | None = None,
                 demo: bool = False, on_revoked=None, missing_permissions: list[str] | None = None) -> None:
        self.server = server
        self.ui = ui
        self.code = code
        self.device_token = device_token
        self.unattended = device_token is not None
        self.demo = demo
        self.on_revoked = on_revoked
        self.missing_permissions = missing_permissions or []
        # Identifies this run of the connector, so the server can tell that a reconnect
        # after a network drop is this computer coming back, not a second computer.
        self.instance = secrets.token_hex(16)

        self.ws = None
        self.send_lock = asyncio.Lock()
        self.loop: asyncio.AbstractEventLoop | None = None
        self.exe = ThreadPoolExecutor(max_workers=1, thread_name_prefix="capture")
        self.source = None
        self.encoder = FrameEncoder()
        self.injector = None
        self.monitors: list[Monitor] = []
        self.monitor_index = 0
        self.fps = 20  # smoother motion; the console can still tune it down
        self.force_key = True
        self.operators: dict[str, str] = {}
        self.consented_session: int | None = None
        self.technician = ""
        self.org = ""
        self.terminals: dict[str, tools.Terminal] = {}
        self.uploads = tools.Uploads()
        self.stopping = False
        self.paused_until = 0.0
        self.privacy = False  # the person's screen is hidden behind a black cover

        ui.on_end = self._ui_end
        ui.on_chat = self._ui_chat

    # ---------------------------------------------------------------- plumbing --------
    async def send(self, msg: dict | bytes) -> None:
        ws = self.ws
        if ws is None:
            return
        async with self.send_lock:
            try:
                await ws.send(msg if isinstance(msg, bytes) else json.dumps(msg))
            except websockets.ConnectionClosed:
                pass

    def _ui_end(self) -> None:
        if self.loop:
            asyncio.run_coroutine_threadsafe(self._guest_end(), self.loop)

    def _ui_chat(self, text: str) -> None:
        if self.loop:
            asyncio.run_coroutine_threadsafe(self.send({"type": "chat", "from": "guest", "text": text}), self.loop)

    async def _guest_end(self) -> None:
        await self.send({"type": "guest_end"})
        self._release()
        if self.unattended:
            # Disconnect the technician; the device comes back online after a pause.
            self.paused_until = time.monotonic() + 60
            self.ui.set_status("Remote support paused. Reconnecting in 1 minute.", active=False)
        else:
            self.stopping = True
        if self.ws:
            await self.ws.close()

    def _release(self) -> None:
        self._set_privacy(False)
        if self.injector:
            self.injector.release_all()
        for t in self.terminals.values():
            t.close()
        self.terminals.clear()
        self.uploads.abort_all()
        self.operators.clear()

    def _init_capture(self) -> None:
        self.source = DemoSource() if self.demo else ScreenSource()
        self.monitors = self.source.monitors()

    def _grab_thumb(self) -> str:
        mon = self.monitors[min(self.monitor_index, len(self.monitors) - 1)]
        img = Image.fromarray(np.ascontiguousarray(self.source.grab(mon)))
        if img.width > THUMB_WIDTH:
            img = img.resize((THUMB_WIDTH, max(1, round(img.height * THUMB_WIDTH / img.width))), Image.BILINEAR)
        buf = io.BytesIO()
        img.save(buf, format="JPEG", quality=68)
        return base64.b64encode(buf.getvalue()).decode()

    def _set_privacy(self, on: bool) -> str | None:
        """Shows or removes the black cover. Returns why it could not be shown, or None."""
        if on == self.privacy:
            return None
        error = self.ui.set_privacy(on, self.monitors)
        if error is None:
            self.privacy = on
        return error

    def _grab_encode(self) -> bytes | None:
        mon = self.monitors[min(self.monitor_index, len(self.monitors) - 1)]
        frame = self.source.grab(mon)
        force = self.force_key
        self.force_key = False
        return self.encoder.encode(frame, force_key=force)

    # ---------------------------------------------------------------- main loop -------
    def run(self) -> None:
        asyncio.run(self._main())

    async def _main(self) -> None:
        self.loop = asyncio.get_running_loop()
        await self.loop.run_in_executor(self.exe, self._init_capture)
        self.injector = make_injector(self.source if self.demo else None)
        backoff = 1.0
        while not self.stopping:
            wait = self.paused_until - time.monotonic()
            if wait > 0:
                await asyncio.sleep(wait)
            try:
                await self._session()
                backoff = 1.0
            except Stop as e:
                if str(e):
                    self.ui.notify(str(e))
                return
            except (OSError, websockets.WebSocketException) as e:
                log.info("connection lost: %s", e)
            finally:
                self.ws = None
                self._release()
            if self.stopping:
                return
            if not self.unattended:
                self.ui.set_status("Connection lost. Reconnecting...", active=False)
            await asyncio.sleep(backoff)
            backoff = min(backoff * 2, 30)

    async def _session(self) -> None:
        async with connect(ws_url(self.server), max_size=32 * 1024 * 1024, ping_interval=20, ping_timeout=40) as ws:
            self.ws = ws
            info = await asyncio.to_thread(tools.system_info, VERSION)
            hello = {"type": "hello", "version": VERSION, "info": info, "instance": self.instance}
            if self.unattended:
                hello["device_token"] = self.device_token
            else:
                hello["code"] = self.code
            await ws.send(json.dumps(hello))

            welcome = json.loads(await ws.recv())
            if welcome.get("type") == "error":
                if self.unattended and "no longer registered" in welcome.get("message", ""):
                    if self.on_revoked:
                        self.on_revoked()
                raise Stop(welcome.get("message", "Could not connect."))
            self.technician = welcome.get("technician", "Your technician")
            self.org = welcome.get("org", "")
            session_id = welcome.get("session_id")

            if welcome.get("consent_required"):
                if self.consented_session == session_id:
                    granted = True  # reconnect after a network drop within the same run
                else:
                    granted = await asyncio.to_thread(self.ui.ask_consent, self.org, self.technician)
                await self.send({"type": "consent", "granted": granted})
                if not granted:
                    raise Stop("You refused the remote support request. Nothing was shared.")
                self.consented_session = session_id
                self.ui.set_status(f"Connected to {self.technician}. Waiting for them to open your screen.", active=False)
            self._update_banner()

            capture = asyncio.create_task(self._capture_loop())
            stats = asyncio.create_task(self._stats_loop())
            thumbs = asyncio.create_task(self._thumb_loop())
            try:
                async for raw in ws:
                    if isinstance(raw, bytes):
                        continue
                    try:
                        msg = json.loads(raw)
                    except ValueError:
                        continue
                    try:
                        await self._handle(msg)
                    except Stop:
                        raise
                    except Exception as e:  # report to the technician, keep the session alive
                        log.exception("handling %s", msg.get("type"))
                        await self.send({"type": "error", "op": msg.get("op"), "req": msg.get("req"),
                                         "message": f"{msg.get('type')}: {e}"})
            finally:
                capture.cancel()
                stats.cancel()
                thumbs.cancel()

    def _update_banner(self) -> None:
        pass
        # if self.operators:
        #     names = ", ".join(sorted(set(self.operators.values())))
        #     hidden = " (your screen is hidden while they work)" if self.privacy else ""
        #     self.ui.set_status(f"{names} can see and control this computer{hidden}", active=True)
        # elif self.unattended:
        #     pass  # nobody connected: no banner needed on an unattended machine
        # else:
        #     self.ui.set_status(f"Connected to {self.technician}. They see a small preview of your screen.", active=False)

    async def _capture_loop(self) -> None:
        while True:
            if not self.operators:
                await asyncio.sleep(0.2)
                continue
            started = time.monotonic()
            try:
                data = await self.loop.run_in_executor(self.exe, self._grab_encode)
                if data:
                    await self.send(data)
            except asyncio.CancelledError:
                raise
            except Exception:
                # One failed grab or encode (lock screen, UAC secure desktop, a display
                # mode change) must not kill this task: on an always-connected computer the
                # socket never drops, so the screen would stay frozen until a reconnect that
                # never comes. Recover and send a fresh full frame on the next grab.
                log.debug("capture failed, retrying", exc_info=True)
                self.encoder.reset()
                self.force_key = True
                await asyncio.sleep(0.5)
                continue
            await asyncio.sleep(max(0.0, 1.0 / self.fps - (time.monotonic() - started)))

    async def _privacy_request(self, on: bool, op: str | None) -> None:
        """Hide the screen. The black cover carries a notice and the red banner stays on top, so
        the person still knows the computer is being worked on; they are not asked to approve."""
        error = None
        if on and not self.privacy:
            if not self.ui.can_hide_screen():
                error = "This computer cannot hide its screen (Windows 10 version 2004 or later only)."
        if error is None:
            error = await asyncio.to_thread(self._set_privacy, on)
        await self.send({"type": "privacy", "on": self.privacy, **({"error": error, "op": op} if error else {})})
        self._update_banner()

    async def _thumb_loop(self) -> None:
        """Keeps the preview in the technician's console up to date. Only runs once the
        session is allowed (attended sessions start it after the person clicks Allow)."""
        while True:
            try:
                data = await self.loop.run_in_executor(self.exe, self._grab_thumb)
                await self.send({"type": "thumb", "data": data})
            except Exception:
                log.debug("preview failed", exc_info=True)
            await asyncio.sleep(THUMB_SECONDS)

    async def _stats_loop(self) -> None:
        while True:
            await asyncio.sleep(5)
            if self.operators:
                await self.send({"type": "stats", "stats": await asyncio.to_thread(tools.live_stats)})

    def _monitors_msg(self, op: str | None = None) -> dict:
        m = {"type": "monitors", "monitors": [x.as_dict() for x in self.monitors], "current": self.monitor_index,
             "control": self.injector is not None}
        if op:
            m["op"] = op
        return m

    # ---------------------------------------------------------------- messages --------
    async def _handle(self, msg: dict) -> None:
        t = msg.get("type")
        op = msg.get("op")
        mon = self.monitors[min(self.monitor_index, len(self.monitors) - 1)] if self.monitors else None

        if t == "operator_join":
            self.operators[op] = msg.get("name", "Technician")
            self.force_key = True
            self._update_banner()
            await self.send(self._monitors_msg(op))
            if self.missing_permissions:
                await self.send({"type": "warning", "op": op, "message":
                                 "The team member has not yet allowed " + " and ".join(self.missing_permissions)
                                 + " for the connector on their Mac, so you may only see the wallpaper or be unable to control it. "
                                 "Ask them to allow it in System Settings → Privacy & Security, then reopen the connector."})
            await self.send({"type": "sysinfo", "op": op, "info": await asyncio.to_thread(tools.system_info, VERSION)})
        elif t == "operator_leave":
            self.operators.pop(op, None)
            for tid in [k for k, v in self.terminals.items() if v.op == op]:
                self.terminals.pop(tid).close()
            if not self.operators:
                if self.injector:
                    self.injector.release_all()
                if self.privacy:
                    await asyncio.to_thread(self._set_privacy, False)
                    await self.send({"type": "privacy", "on": False})
            self._update_banner()
        elif t == "request_keyframe":
            self.force_key = True
        elif t == "privacy":
            # A prompt may wait for the person at the computer: don't hold up other messages.
            asyncio.create_task(self._privacy_request(bool(msg.get("on")), op))
        elif t in ("mouse", "key", "type_text", "special_key"):
            if self.injector is None or mon is None:
                return
            if t == "mouse":
                self.injector.mouse(msg, mon)
            elif t == "key":
                self.injector.key(msg)
            elif t == "type_text":
                await asyncio.to_thread(self.injector.type_text, str(msg.get("text", "")))
            else:
                self.injector.special(str(msg.get("name", "")))
        elif t == "set_monitor":
            idx = int(msg.get("index", 0))
            if 0 <= idx < len(self.monitors):
                self.monitor_index = idx
                self.encoder.reset()
                self.force_key = True
                await self.send(self._monitors_msg())
        elif t == "set_quality":
            self.encoder.quality = max(20, min(95, int(msg.get("quality", self.encoder.quality))))
            self.encoder.scale = max(0.25, min(1.0, float(msg.get("scale", self.encoder.scale))))
            self.fps = max(1, min(30, int(msg.get("fps", self.fps))))
            self.encoder.reset()
            self.force_key = True
        elif t == "clipboard_set":
            await asyncio.to_thread(self.ui.set_clipboard, str(msg.get("text", ""))[:1_000_000])
        elif t == "clipboard_get":
            await self.send({"type": "clipboard", "op": op, "text": await asyncio.to_thread(self.ui.get_clipboard)})
        elif t == "chat":
            await asyncio.to_thread(self.ui.chat_message, msg.get("name", "Technician"), str(msg.get("text", ""))[:4000])
        elif t == "sysinfo":
            await self.send({"type": "sysinfo", "op": op, "info": await asyncio.to_thread(tools.system_info, VERSION)})
        elif t == "fs_list":
            result = await asyncio.to_thread(tools.list_dir, str(msg.get("path", "")))
            await self.send({"type": "fs_list_result", "op": op, "req": msg.get("req"), **result})
        elif t == "fs_download":
            req = msg.get("req")

            async def send_to_op(m: dict) -> None:
                await self.send({**m, "op": op})

            await tools.send_file(str(msg.get("path", "")), req, send_to_op)
        elif t == "fs_upload_begin":
            target = self.uploads.begin(msg.get("req"), str(msg.get("dir", "")), str(msg.get("name", "")))
            await self.send({"type": "fs_upload_ready", "op": op, "req": msg.get("req"), "path": str(target)})
        elif t == "fs_upload_chunk":
            await asyncio.to_thread(self.uploads.chunk, msg.get("req"), str(msg.get("data", "")))
        elif t == "fs_upload_end":
            target = self.uploads.end(msg.get("req"))
            await self.send({"type": "fs_upload_done", "op": op, "req": msg.get("req"), "path": str(target)})
            self.ui.chat_message("Remote support", f"A file was saved to {target}")
        elif t == "term_open":
            tid = str(msg.get("term", ""))
            term = tools.Terminal(tid, op, self.loop, self.send)
            term.start(int(msg.get("cols", 80)), int(msg.get("rows", 24)))
            self.terminals[tid] = term
        elif t == "term_input":
            term = self.terminals.get(str(msg.get("term", "")))
            if term:
                term.write(str(msg.get("data", "")))
        elif t == "term_resize":
            term = self.terminals.get(str(msg.get("term", "")))
            if term:
                term.resize(int(msg.get("cols", 80)), int(msg.get("rows", 24)))
        elif t == "term_close":
            term = self.terminals.pop(str(msg.get("term", "")), None)
            if term:
                term.close()
        elif t == "end":
            self.stopping = True
            raise Stop("The technician ended the remote support session.")
        elif t == "revoked":
            self.stopping = True
            if self.on_revoked:
                self.on_revoked()
            raise Stop("This computer was removed from remote support. The agent has been disabled.")
