"""Relay between agents (remote computers) and operators (technicians).

One agent connection per support session. Any number of operators per session;
each operator is one browser window. The server never decodes screen frames: it
forwards the agent's binary messages to every operator of the session as-is.

Wire protocol summary (see docs/PROTOCOL.md for details)
--------------------------------------------------------
Agent  -> server : JSON text {type: ...}; binary screen frames
Server -> agent  : JSON text (operator messages, tagged with "op")
Operator -> server: JSON text only; first message {type:"auth", token}
Server -> operator: JSON text + binary screen frames
"""

from __future__ import annotations

import asyncio
import base64
import binascii
import contextlib
import json
import logging
import secrets
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any

from fastapi import WebSocket, WebSocketDisconnect
from starlette.websockets import WebSocketState

from .config import ORG_NAME, RECONNECT_GRACE_SECONDS
from .db import SessionLocal
from .models import ChatMessage, Device, SupportSession, User
from .security import audit, hash_token, user_from_token

log = logging.getLogger("rt.hub")


def _auto_session_name(info: dict) -> str:
    """A readable session name from the connecting computer: "user · HOSTNAME"."""
    host = str(info.get("hostname", "")).strip()
    user = str(info.get("user", "")).strip()
    if user and host:
        return f"{user} · {host}"
    return host or user or ""

# Operator -> agent message types the server will forward. Anything else is dropped.
OPERATOR_TO_AGENT = {
    "mouse", "key", "type_text", "special_key",
    "set_monitor", "set_quality", "request_keyframe",
    "clipboard_set", "clipboard_get",
    "chat",
    "fs_list", "fs_download", "fs_upload_begin", "fs_upload_chunk", "fs_upload_end",
    "term_open", "term_input", "term_resize", "term_close",
    "sysinfo",
    "privacy",
}

# Longest chat message kept or relayed.
CHAT_MAX_CHARS = 4000

# Largest preview picture kept from a computer (a 480 px wide JPEG is far smaller).
THUMB_MAX_BYTES = 256 * 1024

# Queue depth above which screen frames to a slow operator are dropped.
FRAME_QUEUE_LIMIT = 6


def _now() -> datetime:
    return datetime.now(timezone.utc)


def chat_out(m: ChatMessage) -> dict[str, Any]:
    at = m.at if m.at.tzinfo else m.at.replace(tzinfo=timezone.utc)
    return {"id": m.id, "at": at.isoformat(), "from": m.sender, "user_id": m.user_id, "name": m.name, "text": m.text}


@dataclass(eq=False)
class OperatorConn:
    ws: WebSocket
    user_id: int
    name: str
    op_id: str = field(default_factory=lambda: secrets.token_hex(4))
    queue: asyncio.Queue = field(default_factory=asyncio.Queue)
    dropped_frames: bool = False


@dataclass(eq=False)
class AgentConn:
    ws: WebSocket
    session_id: int
    mode: str
    device_id: int | None
    consent: bool
    info: dict[str, Any] = field(default_factory=dict)
    instance: str = ""  # random id of the connector run (attended reconnects)
    thumb: bytes | None = None  # latest preview picture (JPEG) for the console
    dropped: bool = False  # connection lost, within the reconnect grace window
    connected_at: datetime = field(default_factory=_now)  # when this connection came up
    send_lock: asyncio.Lock = field(default_factory=asyncio.Lock)


@dataclass(eq=False)
class PresenceConn:
    """A login-independent 'this computer is reachable' connection. Held by a SYSTEM task
    so a locked, signed-out or just-booted machine still shows online even when the normal
    per-user agent is not running. It never captures the screen or takes input and is kept
    entirely separate from the agent/session machinery, so the live-support path is unchanged."""
    ws: WebSocket
    device_id: int
    connected_at: datetime = field(default_factory=_now)


class Hub:
    def __init__(self) -> None:
        self.agents: dict[int, AgentConn] = {}  # session_id -> agent
        self.operators: dict[int, dict[str, OperatorConn]] = {}  # session_id -> op_id -> operator
        self.present: dict[int, PresenceConn] = {}  # device_id -> presence connection

    # ---- status used by the REST API -------------------------------------------------
    def activity(self) -> dict:
        """What a restart would interrupt: open technician windows and connected
        support-session computers. Team computers on standby reconnect by themselves."""
        technicians = sum(len(ops) for ops in self.operators.values())
        support = sum(1 for a in self.agents.values() if a.mode == "attended")
        return {"technicians": technicians, "support_sessions": support, "busy": bool(technicians or support)}

    def agent_connected(self, session_id: int) -> bool:
        return session_id in self.agents

    def device_present(self, device_id: int | None) -> bool:
        """True when the device holds a live presence connection (reachable even if the
        per-user agent is not currently connected, e.g. at the lock or sign-in screen)."""
        return device_id is not None and device_id in self.present

    def agent_reconnecting(self, session_id: int) -> bool:
        """True while a dropped connection is still inside its grace window."""
        a = self.agents.get(session_id)
        return bool(a and a.dropped)

    def agent_consent(self, session_id: int) -> bool:
        a = self.agents.get(session_id)
        return bool(a and a.consent)

    def agent_connected_since(self, session_id: int) -> datetime | None:
        """When the current (live, not dropped) connection came up, for uptime display."""
        a = self.agents.get(session_id)
        return a.connected_at if a and not a.dropped else None

    def thumb(self, session_id: int) -> bytes | None:
        a = self.agents.get(session_id)
        return a.thumb if a and a.consent else None

    def operator_count(self, session_id: int) -> int:
        return len(self.operators.get(session_id, {}))

    # ---- helpers ----------------------------------------------------------------------
    async def _send_agent(self, agent: AgentConn, msg: dict[str, Any]) -> None:
        if agent.ws.application_state != WebSocketState.CONNECTED:
            return
        async with agent.send_lock:
            with contextlib.suppress(Exception):
                await agent.ws.send_text(json.dumps(msg))

    def _queue_op(self, op: OperatorConn, msg: dict[str, Any] | bytes) -> None:
        if isinstance(msg, bytes):
            if op.queue.qsize() >= FRAME_QUEUE_LIMIT:
                op.dropped_frames = True
                return
            op.queue.put_nowait(msg)
        else:
            op.queue.put_nowait(json.dumps(msg))

    def _broadcast_ops(self, session_id: int, msg: dict[str, Any] | bytes) -> None:
        for op in list(self.operators.get(session_id, {}).values()):
            self._queue_op(op, msg)

    # ---- chat ---------------------------------------------------------------------------
    @staticmethod
    def _save_chat(session_id: int, sender: str, name: str, text: str, user_id: int | None = None) -> dict[str, Any]:
        """Keeps a chat line so the console can show it (and count it as unread) even when
        no session window is open. Returns it as the console sees it."""
        db = SessionLocal()
        try:
            m = ChatMessage(session_id=session_id, sender=sender, name=name[:120], text=text, user_id=user_id)
            db.add(m)
            db.commit()
            return chat_out(m)
        finally:
            db.close()

    @staticmethod
    def _guest_name(agent: AgentConn) -> str:
        return str(agent.info.get("user") or agent.info.get("hostname") or "Guest")[:120]

    async def send_chat(self, session_id: int, user: User, text: str) -> dict[str, Any] | None:
        """A technician writes from the console. None if the computer is not connected."""
        agent = self.agents.get(session_id)
        if agent is None or not agent.consent:
            return None
        line = self._save_chat(session_id, "technician", user.name, text, user.id)
        await self._send_agent(agent, {"type": "chat", "name": user.name, "text": text})
        self._broadcast_ops(session_id, {"type": "chat", **line})
        return line

    async def push_file(self, session_id: int, name: str, data: bytes) -> bool:
        """Send a file to the computer, server-initiated so no operator socket is needed.
        It lands in the person's Downloads folder (the agent sanitizes the name and picks the
        folder). Returns False if the computer is not connected or consent is still pending."""
        agent = self.agents.get(session_id)
        if agent is None or not agent.consent:
            return False
        req = secrets.token_hex(8)
        await self._send_agent(agent, {"type": "fs_upload_begin", "req": req, "dir": "", "name": name})
        step = 256 * 1024
        for i in range(0, len(data), step):
            await self._send_agent(agent, {"type": "fs_upload_chunk", "req": req,
                                           "data": base64.b64encode(data[i:i + step]).decode()})
        await self._send_agent(agent, {"type": "fs_upload_end", "req": req})
        return True

    async def _operator_sender(self, session_id: int, op: OperatorConn) -> None:
        while True:
            item = await op.queue.get()
            if item is None:
                return
            try:
                if isinstance(item, bytes):
                    await op.ws.send_bytes(item)
                else:
                    await op.ws.send_text(item)
            except Exception:
                return
            # The operator missed delta frames while it was behind: ask for a full frame.
            if op.dropped_frames and op.queue.empty():
                op.dropped_frames = False
                agent = self.agents.get(session_id)
                if agent:
                    await self._send_agent(agent, {"type": "request_keyframe", "op": op.op_id})

    # ---- agent side ---------------------------------------------------------------------
    async def handle_agent(self, ws: WebSocket, ip: str) -> None:
        await ws.accept()
        try:
            hello = json.loads(await asyncio.wait_for(ws.receive_text(), timeout=15))
        except Exception:
            await ws.close(code=4400)
            return
        if hello.get("type") != "hello":
            await ws.close(code=4400)
            return

        db = SessionLocal()
        try:
            sess, device, error = self._resolve_agent(db, hello)
            if error:
                audit(db, "device_auth_failed", detail=error[:500], ip=ip)
                await ws.send_text(json.dumps({"type": "error", "message": error}))
                await ws.close(code=4403)
                return
            assert sess is not None
            if sess.id in self.agents:
                old = self.agents[sess.id]
                instance = str(hello.get("instance") or "")
                # Attended: only the same connector run may take over, e.g. back from a network
                # drop before the server noticed the old connection was dead.
                if sess.mode == "attended" and not (instance and secrets.compare_digest(instance, old.instance)):
                    await ws.send_text(json.dumps({"type": "error", "message": "Another computer is already connected to this session."}))
                    await ws.close(code=4409)
                    return
                # Same computer reconnecting: replace the stale connection.
                with contextlib.suppress(Exception):
                    await old.ws.close(code=4001)

            info = hello.get("info") or {}
            if device is not None:
                device.hostname = str(info.get("hostname", device.hostname))[:255]
                device.os = str(info.get("os", device.os))[:120]
                device.agent_version = str(hello.get("version", ""))[:40]
                device.info = info
                device.last_ip = ip
                device.last_seen = _now()
            else:
                sess.guest_ip = ip
                sess.guest_info = info
                # Name an unnamed support session after the computer, so the team can
                # tell whose PC it is at a glance. A name the technician typed is kept.
                auto = _auto_session_name(info)
                if auto and sess.name in ("", sess.code or "", f"Session {sess.code}"):
                    sess.name = auto[:120]
                if sess.used_at is None:
                    sess.used_at = _now()
                # Once a computer has actually connected, stop the code from expiring so the
                # same computer stays reachable and can reconnect without a fresh code.
                sess.expires_at = None
            db.commit()
            creator: User = sess.creator
            session_id, mode, device_id = sess.id, sess.mode, (device.id if device else None)
            session_name, tech_name = sess.name, creator.name
            audit(db, "agent_connected", session_id=session_id, detail=info.get("hostname", ""), ip=ip)
        finally:
            db.close()

        agent = AgentConn(ws=ws, session_id=session_id, mode=mode, device_id=device_id,
                          consent=(mode == "unattended"), info=info, instance=str(hello.get("instance") or "")[:64])
        self.agents[session_id] = agent
        await self._send_agent(agent, {
            "type": "welcome",
            "session_id": session_id,
            "session_name": session_name,
            "mode": mode,
            "org": ORG_NAME,
            "technician": tech_name,
            "consent_required": mode == "attended",
        })
        self._broadcast_ops(session_id, {"type": "agent_status", "connected": True,
                                         "consent": agent.consent, "info": info})
        # Unattended devices may connect while operators are already waiting.
        for op in list(self.operators.get(session_id, {}).values()):
            if agent.consent:
                await self._send_agent(agent, {"type": "operator_join", "op": op.op_id, "name": op.name})

        try:
            while True:
                msg = await ws.receive()
                if msg["type"] == "websocket.disconnect":
                    break
                if msg.get("bytes") is not None:
                    if agent.consent:
                        self._broadcast_ops(session_id, msg["bytes"])
                elif msg.get("text") is not None:
                    await self._on_agent_text(agent, msg["text"])
        except WebSocketDisconnect:
            pass
        finally:
            if self.agents.get(session_id) is agent:
                # The connection dropped. Do NOT remove the session and do NOT mark it offline
                # yet: give it a grace window to come back on its own (brief drop, sleep/wake).
                self._schedule_offline(session_id, agent, device_id)

    def _schedule_offline(self, session_id: int, agent: AgentConn, device_id: int | None) -> None:
        """A machine's connection dropped. Keep the row and keep showing it connected for a
        grace window; only if this same dead connection is still the current one after the
        window do we tell the console it is offline. A reconnect inside the window replaces
        this object, so no offline is shown. Nothing here removes the session."""
        agent.dropped = True
        self._broadcast_ops(session_id, {"type": "agent_reconnecting"})

        async def grace() -> None:
            await asyncio.sleep(RECONNECT_GRACE_SECONDS)
            if self.agents.get(session_id) is agent:  # still this dead connection: now offline
                del self.agents[session_id]
                self._broadcast_ops(session_id, {"type": "agent_status", "connected": False})
                self._mark_device_seen(device_id)
                self._log_session_event(session_id, "agent_offline",
                                        f"disconnected, no reconnect within {RECONNECT_GRACE_SECONDS}s")
        asyncio.create_task(grace())

    def _log_session_event(self, session_id: int, action: str, reason: str) -> None:
        """One audit line per session state change, with its trigger, so a row going offline
        (or being removed) can always be traced to what fired it."""
        log.info("session %s: %s (%s)", session_id, action, reason)
        db = SessionLocal()
        try:
            audit(db, action, session_id=session_id, detail=reason[:500])
        finally:
            db.close()

    def _resolve_agent(self, db, hello: dict) -> tuple[SupportSession | None, Device | None, str | None]:
        if hello.get("device_token"):
            device = db.query(Device).filter(Device.token_hash == hash_token(str(hello["device_token"]))).first()
            if device is None:
                return None, None, "This computer is no longer registered. Reinstall the agent."
            sess = (db.query(SupportSession)
                    .filter(SupportSession.device_id == device.id, SupportSession.ended_at.is_(None))
                    .first())
            if sess is None:
                return None, None, "This computer has been removed from the console."
            return sess, device, None

        code = str(hello.get("code", "")).upper().strip()
        sess = db.query(SupportSession).filter(SupportSession.code == code).first() if code else None
        if sess is None or sess.mode != "attended":
            return None, None, "That session code is not valid."
        if sess.ended_at is not None:
            return None, None, "This session has ended."
        if sess.expires_at and sess.expires_at.replace(tzinfo=sess.expires_at.tzinfo or timezone.utc) < _now():
            return None, None, "This session code has expired. Ask your technician for a new one."
        return sess, None, None

    def _mark_device_seen(self, device_id: int | None) -> None:
        if device_id is None:
            return
        db = SessionLocal()
        try:
            d = db.get(Device, device_id)
            if d:
                d.last_seen = _now()
                db.commit()
        finally:
            db.close()

    async def handle_presence(self, ws: WebSocket, ip: str) -> None:
        """Presence-only channel (see PresenceConn). Resolves the device by its token, holds
        the socket open, and keeps last_seen fresh. It creates no session, no AgentConn and
        no operator plumbing, so nothing here affects how the normal agent connects, reconnects
        or streams. The console shows the device online while this connection is held."""
        await ws.accept()
        try:
            hello = json.loads(await asyncio.wait_for(ws.receive_text(), timeout=15))
        except Exception:
            await ws.close(code=4400)
            return
        token = str(hello.get("device_token") or "")
        if hello.get("type") != "hello" or not token:
            await ws.close(code=4400)
            return

        db = SessionLocal()
        try:
            device = db.query(Device).filter(Device.token_hash == hash_token(token)).first()
            if device is None:
                with contextlib.suppress(Exception):
                    await ws.send_text(json.dumps({"type": "error", "message": "This computer is no longer registered."}))
                await ws.close(code=4403)
                return
            device_id = device.id
            device.last_seen = _now()
            if ip:
                device.last_ip = ip
            db.commit()
        finally:
            db.close()

        conn = PresenceConn(ws=ws, device_id=device_id)
        old = self.present.get(device_id)
        if old is not None:  # a stale presence connection for the same machine: replace it
            with contextlib.suppress(Exception):
                await old.ws.close(code=4001)
        self.present[device_id] = conn
        with contextlib.suppress(Exception):
            await ws.send_text(json.dumps({"type": "welcome", "org": ORG_NAME}))

        try:
            while True:
                msg = await ws.receive()
                if msg["type"] == "websocket.disconnect":
                    break
                # Any inbound frame is treated purely as a heartbeat; refresh last_seen.
                self._mark_device_seen(device_id)
        except WebSocketDisconnect:
            pass
        finally:
            if self.present.get(device_id) is conn:
                self._schedule_presence_offline(device_id, conn)

    def _schedule_presence_offline(self, device_id: int, conn: PresenceConn) -> None:
        """A presence connection dropped. Hold the online state for the same grace window the
        agent uses, so a brief network blip or a sleep/wake does not flicker the device offline.
        A reconnect inside the window replaces this object, so no flicker is shown."""
        async def grace() -> None:
            await asyncio.sleep(RECONNECT_GRACE_SECONDS)
            if self.present.get(device_id) is conn:
                del self.present[device_id]
                self._mark_device_seen(device_id)
        asyncio.create_task(grace())

    async def _on_agent_text(self, agent: AgentConn, text: str) -> None:
        try:
            msg = json.loads(text)
        except ValueError:
            return
        mtype = msg.get("type")
        sid = agent.session_id

        if mtype == "consent":
            granted = bool(msg.get("granted"))
            agent.consent = granted
            db = SessionLocal()
            try:
                audit(db, "consent_granted" if granted else "consent_declined", session_id=sid)
            finally:
                db.close()
            self._broadcast_ops(sid, {"type": "agent_status", "connected": True, "consent": granted,
                                      "declined": not granted, "info": agent.info})
            if granted:
                for op in list(self.operators.get(sid, {}).values()):
                    await self._send_agent(agent, {"type": "operator_join", "op": op.op_id, "name": op.name})
            return

        if mtype == "guest_end":
            # The person at the remote computer pressed "End session".
            db = SessionLocal()
            try:
                sess = db.get(SupportSession, sid)
                if sess and sess.mode == "attended" and sess.ended_at is None:
                    sess.ended_at = _now()
                    db.commit()
                audit(db, "guest_ended_session", session_id=sid)
            finally:
                db.close()
            self._broadcast_ops(sid, {"type": "guest_ended"})
            return

        if mtype == "thumb":
            # Kept for the console's preview, never relayed to session windows.
            if agent.consent:
                with contextlib.suppress(binascii.Error, ValueError, TypeError):
                    data = base64.b64decode(str(msg.get("data", "")), validate=True)
                    if 0 < len(data) <= THUMB_MAX_BYTES and data[:2] == b"\xff\xd8":
                        agent.thumb = data
            return

        if mtype == "chat":
            # The person at the computer wrote. Kept even before they allow the session.
            text = str(msg.get("text", "")).strip()[:CHAT_MAX_CHARS]
            if text:
                line = self._save_chat(sid, "guest", self._guest_name(agent), text)
                self._broadcast_ops(sid, {"type": "chat", **line})
            return

        if mtype == "info":
            agent.info = msg.get("info") or agent.info

        if not agent.consent and mtype not in ("info", "chat"):
            return

        target = msg.pop("op", None)
        ops = self.operators.get(sid, {})
        if target:
            op = ops.get(target)
            if op:
                self._queue_op(op, msg)
        else:
            self._broadcast_ops(sid, msg)

    # ---- operator side ------------------------------------------------------------------
    async def handle_operator(self, ws: WebSocket, session_id: int, ip: str) -> None:
        await ws.accept()
        try:
            first = json.loads(await asyncio.wait_for(ws.receive_text(), timeout=15))
        except Exception:
            await ws.close(code=4400)
            return

        db = SessionLocal()
        try:
            user = user_from_token(db, str(first.get("token", ""))) if first.get("type") == "auth" else None
            if user is None:
                await ws.send_text(json.dumps({"type": "error", "message": "Not signed in"}))
                await ws.close(code=4401)
                return
            sess = db.get(SupportSession, session_id)
            if sess is None or sess.ended_at is not None:
                await ws.send_text(json.dumps({"type": "error", "message": "This session has ended."}))
                await ws.close(code=4404)
                return
            audit(db, "operator_joined", user_id=user.id, session_id=session_id, ip=ip)
            op = OperatorConn(ws=ws, user_id=user.id, name=user.name)
        finally:
            db.close()

        self.operators.setdefault(session_id, {})[op.op_id] = op
        sender = asyncio.create_task(self._operator_sender(session_id, op))
        agent = self.agents.get(session_id)
        self._queue_op(op, {
            "type": "hello",
            "op": op.op_id,
            "agent_connected": agent is not None,
            "consent": bool(agent and agent.consent),
            "info": agent.info if agent else {},
        })
        if agent and agent.consent:
            await self._send_agent(agent, {"type": "operator_join", "op": op.op_id, "name": op.name})

        try:
            while True:
                text = await ws.receive_text()
                try:
                    msg = json.loads(text)
                except ValueError:
                    continue
                mtype = msg.get("type")
                if mtype == "ping":
                    self._queue_op(op, {"type": "pong", "t": msg.get("t")})
                    continue
                if mtype not in OPERATOR_TO_AGENT:
                    continue
                agent = self.agents.get(session_id)
                if agent is None or not agent.consent:
                    continue
                if mtype == "privacy":
                    # On a support session the connector asks the person at the computer first.
                    db = SessionLocal()
                    try:
                        audit(db, "privacy_on" if msg.get("on") else "privacy_off", user_id=op.user_id,
                              session_id=session_id, ip=ip)
                    finally:
                        db.close()
                if mtype in ("term_open", "fs_download", "fs_upload_begin"):
                    db = SessionLocal()
                    try:
                        audit(db, mtype, user_id=op.user_id, session_id=session_id,
                              detail=str(msg.get("path", ""))[:500], ip=ip)
                    finally:
                        db.close()
                msg["op"] = op.op_id
                if mtype == "chat":
                    text = str(msg.get("text", "")).strip()[:CHAT_MAX_CHARS]
                    if not text:
                        continue
                    msg["name"], msg["text"] = op.name, text
                    line = self._save_chat(session_id, "technician", op.name, text, op.user_id)
                    # Show the message in the other technician windows too.
                    for other in list(self.operators.get(session_id, {}).values()):
                        if other is not op:
                            self._queue_op(other, {"type": "chat", **line})
                await self._send_agent(agent, msg)
        except (WebSocketDisconnect, RuntimeError):
            pass
        finally:
            self.operators.get(session_id, {}).pop(op.op_id, None)
            op.queue.put_nowait(None)
            sender.cancel()
            agent = self.agents.get(session_id)
            if agent:
                await self._send_agent(agent, {"type": "operator_leave", "op": op.op_id})
            db = SessionLocal()
            try:
                audit(db, "operator_left", user_id=op.user_id, session_id=session_id, ip=ip)
            finally:
                db.close()

    # ---- session control ----------------------------------------------------------------
    async def end_session(self, session_id: int, *, revoke_device: bool = False) -> None:
        agent = self.agents.pop(session_id, None)
        if agent:
            await self._send_agent(agent, {"type": "revoked" if revoke_device else "end"})
            with contextlib.suppress(Exception):
                await agent.ws.close(code=4000)
        for op in list(self.operators.get(session_id, {}).values()):
            self._queue_op(op, {"type": "session_ended"})


hub = Hub()
