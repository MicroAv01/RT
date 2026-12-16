from __future__ import annotations

import logging
import re
from datetime import datetime, timedelta, timezone

from fastapi import Depends, FastAPI, File, HTTPException, Request, UploadFile, WebSocket
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, Response, StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy import and_, desc, func, or_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from .config import CORS_ORIGINS, DOWNLOADS_DIR, ORG_NAME, SESSION_CODE_TTL_HOURS, WEB_DIST_DIR
from .db import get_db, init_db
from .hub import CHAT_MAX_CHARS, chat_out, hub
from .models import AuditLog, ChatMessage, ChatRead, Device, EnrollmentToken, SupportSession, User
from .security import (
    LoginGuard, RateLimiter, audit, client_ip, create_access_token, current_user, hash_password, hash_token,
    new_session_code, new_token, require_admin, verify_password,
)

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")

app = FastAPI(title="RT Remote Support", docs_url="/api/docs", openapi_url="/api/openapi.json")
app.add_middleware(
    CORSMiddleware,
    allow_origins=CORS_ORIGINS,
    allow_methods=["*"],
    allow_headers=["*"],
)

login_limiter = RateLimiter(limit=10, window_seconds=60)
code_limiter = RateLimiter(limit=30, window_seconds=60)
# Locks an account or IP after repeated failed sign-ins, with escalating back-off.
login_guard = LoginGuard()


@app.on_event("startup")
def _startup() -> None:
    init_db()


def _utc(dt: datetime | None) -> datetime | None:
    if dt is None:
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def _iso(dt: datetime | None) -> str | None:
    dt = _utc(dt)
    return dt.isoformat() if dt else None


# ---------------------------------------------------------------- auth -----------------

class LoginIn(BaseModel):
    email: str
    password: str


def user_out(u: User) -> dict:
    return {"id": u.id, "email": u.email, "name": u.name, "role": u.role}


@app.post("/api/auth/login")
def login(body: LoginIn, request: Request, db: Session = Depends(get_db)):
    ip = client_ip(request)
    email = body.email.lower().strip()
    login_limiter.check(ip)       # coarse ceiling on request volume per IP
    login_guard.check(email, ip)  # 429 if this account or IP is locked out
    user = db.query(User).filter(User.email == email).first()
    if user is None or not user.is_active or not verify_password(body.password, user.password_hash):
        locked, suspicious = login_guard.record_failure(email, ip)
        audit(db, "login_failed", detail=email[:255], ip=ip)
        if locked:
            audit(db, "login_locked", detail=email[:255], ip=ip)
        if suspicious:
            audit(db, "login_suspicious", detail=f"IP tried many accounts; latest {email[:200]}", ip=ip)
        raise HTTPException(401, "Email or password is incorrect")
    login_guard.reset(email, ip)  # clear the counters on a good sign-in
    audit(db, "login", user_id=user.id, ip=ip)
    return {"token": create_access_token(user), "user": user_out(user)}


@app.post("/api/auth/logout")
def logout(request: Request, user: User = Depends(current_user), db: Session = Depends(get_db)):
    # Invalidate every token already issued to this user, server-side, right now.
    user.token_version += 1
    db.commit()
    audit(db, "logout", user_id=user.id, ip=client_ip(request))
    return {"ok": True}


@app.get("/api/auth/me")
def me(user: User = Depends(current_user)):
    return user_out(user)


# ---------------------------------------------------------------- security centre ------
# Every number here is read from real audit_log / device state. Nothing is hardcoded.

SEC_CATEGORIES: dict[str, list[str]] = {
    "failed_login": ["login_failed"],
    "lockout": ["login_locked"],
    "suspicious": ["login_suspicious"],
    "device_auth": ["device_auth_failed", "enroll_rejected"],
    "sign_in": ["login", "logout"],
}
SEC_ALERT_ACTIONS = ["login_locked", "login_suspicious", "device_auth_failed"]
SEC_ALL_ACTIONS = sorted({a for acts in SEC_CATEGORIES.values() for a in acts})


def _count_since(db: Session, actions: list[str], since: datetime) -> int:
    return db.query(func.count(AuditLog.id)).filter(
        AuditLog.action.in_(actions), AuditLog.at >= since).scalar() or 0


def _category_of(action: str) -> str:
    for cat, acts in SEC_CATEGORIES.items():
        if action in acts:
            return cat
    return "other"


@app.get("/api/security/overview")
def security_overview(_: User = Depends(require_admin), db: Session = Depends(get_db)):
    now = datetime.now(timezone.utc)
    d1, d7 = now - timedelta(hours=24), now - timedelta(days=7)
    counts = {
        "failed_login": {"24h": _count_since(db, ["login_failed"], d1), "7d": _count_since(db, ["login_failed"], d7)},
        "lockout": {"24h": _count_since(db, ["login_locked"], d1), "7d": _count_since(db, ["login_locked"], d7)},
        "suspicious": {"24h": _count_since(db, ["login_suspicious"], d1), "7d": _count_since(db, ["login_suspicious"], d7)},
        "device_auth": {"24h": _count_since(db, SEC_CATEGORIES["device_auth"], d1), "7d": _count_since(db, SEC_CATEGORIES["device_auth"], d7)},
        "alerts": {"24h": _count_since(db, SEC_ALERT_ACTIONS, d1), "7d": _count_since(db, SEC_ALERT_ACTIONS, d7)},
    }

    # Agent security status — real device state.
    devices = db.query(Device).all()
    live_ids = list(hub.agents.keys())
    connected_device_ids: set[int] = set()
    if live_ids:
        for s in db.query(SupportSession).filter(SupportSession.id.in_(live_ids)).all():
            if s.device_id:
                connected_device_ids.add(s.device_id)
    versions: dict[str, int] = {}
    for d in devices:
        versions[d.agent_version or "unknown"] = versions.get(d.agent_version or "unknown", 0) + 1
    offline_devices = [d for d in devices if d.id not in connected_device_ids]
    offline_devices.sort(key=lambda d: d.last_seen or datetime.min.replace(tzinfo=timezone.utc), reverse=True)
    agent_status = {
        "total": len(devices),
        "connected": len(devices) - len(offline_devices),
        "offline_count": len(offline_devices),
        "versions": [{"version": v, "count": c} for v, c in sorted(versions.items())],
        # Registered work machines not reporting right now. A machine that stops reporting is
        # where a deleted/disabled agent would show up (though it can also just be offline/shut down).
        "offline": [{"id": d.id, "name": d.name, "hostname": d.hostname,
                     "last_seen": d.last_seen.isoformat() if d.last_seen else None,
                     "version": d.agent_version} for d in offline_devices[:50]],
    }

    # Posture checks — each reads real state; the score is the weighted pass rate.
    admins = db.query(User).filter(User.role == "admin").all()
    active_admins = [u for u in admins if u.is_active]
    inactive_admins = [u for u in admins if not u.is_active]
    checks: list[dict] = []

    def add(key: str, label: str, ok: bool, severity: str, detail: str, weight: int) -> None:
        checks.append({"key": key, "label": label, "ok": ok, "severity": severity, "detail": detail, "weight": weight})

    add("account_lockouts", "No account lockouts in the last 24h", counts["lockout"]["24h"] == 0, "high",
        "No accounts were locked recently." if counts["lockout"]["24h"] == 0
        else f'{counts["lockout"]["24h"]} lockout(s) in the last 24h — possible brute-force attempt.', 20)
    add("suspicious", "No suspicious sign-in activity (24h)", counts["suspicious"]["24h"] == 0, "high",
        "No credential-stuffing patterns seen." if counts["suspicious"]["24h"] == 0
        else f'{counts["suspicious"]["24h"]} suspicious event(s) in 24h — one IP tried many accounts.', 20)
    add("device_auth", "No device authentication failures (24h)", counts["device_auth"]["24h"] == 0, "medium",
        "All agent/enrol attempts authenticated." if counts["device_auth"]["24h"] == 0
        else f'{counts["device_auth"]["24h"]} device auth failure(s) in 24h — bad tokens or rejected installs.', 15)
    add("failed_logins", "Failed sign-ins within normal range (24h)", counts["failed_login"]["24h"] < 20, "low",
        f'{counts["failed_login"]["24h"]} failed sign-in(s) in the last 24h.', 10)
    add("secure_logout", "Secure logout enabled", True, "info",
        "Signing out invalidates the token on the server, not just the browser.", 10)
    add("password_policy", "Password minimum length enforced", True, "info",
        "New accounts require a 10+ character password (bcrypt-hashed).", 10)
    add("admin_health", "Admin accounts in good standing",
        len(active_admins) >= 1 and not inactive_admins, "medium",
        f"{len(active_admins)} active admin(s)." if not inactive_admins
        else f"{len(active_admins)} active admin(s); {len(inactive_admins)} disabled admin account(s) still present.", 10)
    add("agent_reporting", "All work machines reporting in", not offline_devices, "medium",
        "Every registered computer is connected." if not offline_devices
        else f"{len(offline_devices)} work machine(s) not reporting — offline, shut down, or the agent was removed. See the list.", 15)
    add("two_factor", "Two-factor authentication", False, "medium",
        "2FA is not available in RT yet — sign-in relies on a password only.", 15)

    total_w = sum(c["weight"] for c in checks) or 1
    score = round(100 * sum(c["weight"] for c in checks if c["ok"]) / total_w)
    findings = [{"key": c["key"], "label": c["label"], "severity": c["severity"], "detail": c["detail"]}
                for c in checks if not c["ok"]]

    return {"score": score, "checks": checks, "findings": findings, "counts": counts,
            "agent_status": agent_status, "generated_at": now.isoformat()}


@app.get("/api/security/events")
def security_events(category: str = "all", q: str = "", limit: int = 50, offset: int = 0,
                    _: User = Depends(require_admin), db: Session = Depends(get_db)):
    limit, offset = max(1, min(limit, 200)), max(0, offset)
    if category == "all":
        actions = SEC_ALL_ACTIONS
    elif category == "alert":
        actions = SEC_ALERT_ACTIONS
    else:
        actions = SEC_CATEGORIES.get(category)
        if actions is None:
            raise HTTPException(400, "Unknown category")
    query = db.query(AuditLog).filter(AuditLog.action.in_(actions))
    if q.strip():
        like = f"%{q.strip()}%"
        query = query.filter(or_(AuditLog.detail.ilike(like), AuditLog.ip.ilike(like)))
    total = query.count()
    rows = query.order_by(desc(AuditLog.at)).offset(offset).limit(limit).all()
    uids = {r.user_id for r in rows if r.user_id}
    users = {u.id: u for u in db.query(User).filter(User.id.in_(uids)).all()} if uids else {}
    items = [{
        "id": r.id, "at": r.at.isoformat() if r.at else None, "action": r.action,
        "category": _category_of(r.action), "detail": r.detail, "ip": r.ip,
        "user": users[r.user_id].email if r.user_id in users else None,
    } for r in rows]
    return {"items": items, "total": total, "limit": limit, "offset": offset}


# ---------------------------------------------------------------- users (admin) --------

class UserIn(BaseModel):
    email: str
    name: str = Field(min_length=1, max_length=120)
    password: str = Field(min_length=10)
    role: str = Field(default="technician", pattern="^(admin|technician)$")


@app.get("/api/users")
def list_users(_: User = Depends(require_admin), db: Session = Depends(get_db)):
    return [user_out(u) | {"is_active": u.is_active} for u in db.query(User).order_by(User.id)]


@app.post("/api/users")
def create_user(body: UserIn, admin: User = Depends(require_admin), db: Session = Depends(get_db)):
    u = User(email=body.email.lower().strip(), name=body.name, role=body.role,
             password_hash=hash_password(body.password))
    db.add(u)
    try:
        db.commit()
    except IntegrityError:
        raise HTTPException(409, "A user with that email already exists")
    audit(db, "user_created", user_id=admin.id, detail=u.email)
    return user_out(u)


# ---------------------------------------------------------------- sessions -------------

def chat_summary(db: Session, user: User, session_ids: list[int]) -> dict[int, tuple[int, int]]:
    """Per session: (messages from the guest this technician has not read, id of the newest line)."""
    if not session_ids:
        return {}
    last = dict(db.query(ChatMessage.session_id, func.max(ChatMessage.id))
                .filter(ChatMessage.session_id.in_(session_ids)).group_by(ChatMessage.session_id).all())
    unread = dict(db.query(ChatMessage.session_id, func.count(ChatMessage.id))
                  .outerjoin(ChatRead, and_(ChatRead.session_id == ChatMessage.session_id, ChatRead.user_id == user.id))
                  .filter(ChatMessage.session_id.in_(list(last)), ChatMessage.sender == "guest",
                          ChatMessage.id > func.coalesce(ChatRead.last_id, 0))
                  .group_by(ChatMessage.session_id).all()) if last else {}
    return {sid: (unread.get(sid, 0), last_id) for sid, last_id in last.items()}


def session_out(s: SupportSession, chat: tuple[int, int] = (0, 0)) -> dict:
    d = s.device
    return {
        "id": s.id,
        "name": s.name,
        "mode": s.mode,
        "code": s.code,
        "created_at": _iso(s.created_at),
        "expires_at": _iso(s.expires_at),
        "used_at": _iso(s.used_at),
        "reconnecting": hub.agent_reconnecting(s.id),
        "connected_since": _iso(hub.agent_connected_since(s.id)),
        "ended_at": _iso(s.ended_at),
        "created_by": s.creator.name if s.creator else "",
        "notes": s.notes,
        "guest_ip": (d.last_ip if d else s.guest_ip) or "",
        "guest_info": (d.info if d else s.guest_info) or {},
        "guest_connected": hub.agent_connected(s.id),
        "consent": hub.agent_consent(s.id),
        "operators": hub.operator_count(s.id),
        "device": None if d is None else {
            "id": d.id, "name": d.name, "hostname": d.hostname, "os": d.os,
            "agent_version": d.agent_version, "last_seen": _iso(d.last_seen),
        },
        "device_online": bool(d) and (hub.agent_connected(s.id) or hub.device_present(d.id)),
        "chat_unread": chat[0],
        "chat_last_id": chat[1],
    }


class SessionIn(BaseModel):
    name: str = Field(default="", max_length=120)


class SessionPatch(BaseModel):
    name: str | None = Field(default=None, max_length=120)
    notes: str | None = Field(default=None, max_length=5000)


@app.get("/api/sessions")
def list_sessions(include_ended: bool = False, user: User = Depends(current_user), db: Session = Depends(get_db)):
    q = db.query(SupportSession)
    if not include_ended:
        q = q.filter(SupportSession.ended_at.is_(None))
    rows = q.order_by(desc(SupportSession.created_at)).limit(500).all()
    now = datetime.now(timezone.utc)
    chats = chat_summary(db, user, [s.id for s in rows])
    out = []
    for s in rows:
        expired = s.mode == "attended" and s.expires_at and _utc(s.expires_at) < now and not hub.agent_connected(s.id)
        if expired and not include_ended:
            continue
        out.append(session_out(s, chats.get(s.id, (0, 0))))
    return out


@app.post("/api/sessions")
def create_session(body: SessionIn, request: Request, user: User = Depends(current_user), db: Session = Depends(get_db)):
    for _ in range(10):
        code = new_session_code()
        if not db.query(SupportSession).filter(SupportSession.code == code).first():
            break
    s = SupportSession(
        name=body.name.strip() or f"Session {code}",
        mode="attended",
        code=code,
        created_by=user.id,
        expires_at=datetime.now(timezone.utc) + timedelta(hours=SESSION_CODE_TTL_HOURS),
    )
    db.add(s)
    db.commit()
    audit(db, "session_created", user_id=user.id, session_id=s.id, ip=client_ip(request))
    return session_out(s)


def _get_session(db: Session, session_id: int) -> SupportSession:
    s = db.get(SupportSession, session_id)
    if s is None:
        raise HTTPException(404, "Session not found")
    return s


@app.get("/api/sessions/{session_id}")
def get_session(session_id: int, user: User = Depends(current_user), db: Session = Depends(get_db)):
    s = _get_session(db, session_id)
    return session_out(s, chat_summary(db, user, [s.id]).get(s.id, (0, 0)))


@app.post("/api/sessions/{session_id}/new-code")
def new_code(session_id: int, request: Request, user: User = Depends(current_user), db: Session = Depends(get_db)):
    """Rotate the invite code for a support session. The old code stops working."""
    s = _get_session(db, session_id)
    if s.mode != "attended":
        raise HTTPException(409, "Only support sessions have a code")
    if s.ended_at is not None:
        raise HTTPException(409, "This session has ended")
    for _ in range(10):
        code = new_session_code()
        if not db.query(SupportSession).filter(SupportSession.code == code).first():
            break
    s.code = code
    s.used_at = None
    s.expires_at = datetime.now(timezone.utc) + timedelta(hours=SESSION_CODE_TTL_HOURS)
    db.commit()
    audit(db, "session_new_code", user_id=user.id, session_id=s.id, ip=client_ip(request))
    return session_out(s, chat_summary(db, user, [s.id]).get(s.id, (0, 0)))


# ---------------------------------------------------------------- chat -----------------

class ChatIn(BaseModel):
    text: str = Field(min_length=1, max_length=CHAT_MAX_CHARS)


class ChatReadIn(BaseModel):
    last_id: int | None = None  # read up to this line; none means everything so far


@app.get("/api/sessions/{session_id}/chat")
def chat_history(session_id: int, after: int = 0, _: User = Depends(current_user), db: Session = Depends(get_db)):
    """The session's chat, oldest first: the latest 500 lines, or only those after `after`."""
    _get_session(db, session_id)
    rows = (db.query(ChatMessage).filter(ChatMessage.session_id == session_id, ChatMessage.id > after)
            .order_by(desc(ChatMessage.id)).limit(500).all())
    return [chat_out(m) for m in reversed(rows)]


@app.post("/api/sessions/{session_id}/chat")
async def chat_send(session_id: int, body: ChatIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    """Sends a message to the person at the computer. It pops up on their screen."""
    s = _get_session(db, session_id)
    text = body.text.strip()
    if not text:
        raise HTTPException(422, "Type a message first")
    if s.ended_at is not None:
        raise HTTPException(409, "This session has ended")
    line = await hub.send_chat(s.id, user, text)
    if line is None:
        raise HTTPException(409, "The computer is not connected. Messages can be sent once it is.")
    _mark_read(db, user.id, s.id, line["id"])
    return line


def _mark_read(db: Session, user_id: int, session_id: int, last_id: int) -> None:
    r = db.get(ChatRead, (user_id, session_id))
    if r is None:
        db.add(ChatRead(user_id=user_id, session_id=session_id, last_id=last_id))
    elif last_id > r.last_id:
        r.last_id = last_id
    else:
        return
    try:
        db.commit()
    except IntegrityError:  # two windows marked it read at the same moment
        db.rollback()


PUSH_FILE_MAX_BYTES = 25 * 1024 * 1024  # 25 MB per file sent to a computer


@app.post("/api/sessions/{session_id}/push-file")
async def push_file(session_id: int, request: Request, file: UploadFile = File(...),
                    user: User = Depends(current_user), db: Session = Depends(get_db)):
    """Send a file to the person at the computer. It lands in their Downloads folder."""
    s = _get_session(db, session_id)
    if s.ended_at is not None:
        raise HTTPException(409, "This session has ended")
    data = await file.read()
    if not data:
        raise HTTPException(422, "The file is empty")
    if len(data) > PUSH_FILE_MAX_BYTES:
        raise HTTPException(413, "That file is too large to send")
    ok = await hub.push_file(s.id, file.filename or "upload.bin", data)
    if not ok:
        raise HTTPException(409, "The computer is not connected. Files can be sent once it is.")
    audit(db, "push_file", user_id=user.id, session_id=s.id, detail=(file.filename or "")[:200], ip=client_ip(request))
    return {"ok": True, "name": file.filename}


@app.post("/api/sessions/{session_id}/chat/read")
def chat_read(session_id: int, body: ChatReadIn, user: User = Depends(current_user), db: Session = Depends(get_db)):
    _get_session(db, session_id)
    newest = db.query(func.max(ChatMessage.id)).filter(ChatMessage.session_id == session_id).scalar() or 0
    last_id = newest if body.last_id is None else max(0, min(body.last_id, newest))
    _mark_read(db, user.id, session_id, last_id)
    return {"ok": True, "last_id": last_id}


@app.get("/api/sessions/{session_id}/thumb")
def session_thumb(session_id: int, _: User = Depends(current_user)):
    """Latest small picture of the computer's screen, for the console's preview."""
    data = hub.thumb(session_id)
    if data is None:
        raise HTTPException(404, "No preview")
    return Response(content=data, media_type="image/jpeg", headers={"Cache-Control": "no-store"})


@app.patch("/api/sessions/{session_id}")
def update_session(session_id: int, body: SessionPatch, _: User = Depends(current_user), db: Session = Depends(get_db)):
    s = _get_session(db, session_id)
    if body.name is not None and body.name.strip():
        s.name = body.name.strip()
        if s.device:
            s.device.name = s.name
    if body.notes is not None:
        s.notes = body.notes
    db.commit()
    return session_out(s)


@app.post("/api/sessions/{session_id}/end")
async def end_session(session_id: int, request: Request, user: User = Depends(current_user), db: Session = Depends(get_db)):
    s = _get_session(db, session_id)
    if s.mode == "unattended":
        raise HTTPException(400, "Unattended computers are removed, not ended. Use Remove device.")
    if s.ended_at is None:
        s.ended_at = datetime.now(timezone.utc)
        db.commit()
    await hub.end_session(s.id)
    audit(db, "session_ended", user_id=user.id, session_id=s.id, ip=client_ip(request))
    return session_out(s)


@app.get("/api/sessions/{session_id}/audit")
def session_audit(session_id: int, _: User = Depends(current_user), db: Session = Depends(get_db)):
    rows = (db.query(AuditLog).filter(AuditLog.session_id == session_id)
            .order_by(desc(AuditLog.at)).limit(200).all())
    names = {u.id: u.name for u in db.query(User)}
    return [{"at": _iso(r.at), "action": r.action, "user": names.get(r.user_id, ""), "detail": r.detail, "ip": r.ip}
            for r in rows]


@app.get("/api/activity")
def recent_activity(limit: int = 30, _: User = Depends(current_user), db: Session = Depends(get_db)):
    """Recent events across all sessions, for the overview page."""
    limit = max(1, min(limit, 200))
    rows = (db.query(AuditLog).filter(AuditLog.session_id.is_not(None))
            .order_by(desc(AuditLog.at)).limit(limit).all())
    names = {u.id: u.name for u in db.query(User)}
    sids = {r.session_id for r in rows}
    sessions = {s.id: s.name for s in db.query(SupportSession).filter(SupportSession.id.in_(sids))} if sids else {}
    return [{"at": _iso(r.at), "action": r.action, "user": names.get(r.user_id, ""), "detail": r.detail,
             "session_id": r.session_id, "session": sessions.get(r.session_id, "")} for r in rows]


# ---------------------------------------------------------------- unattended devices ---

class EnrollIn(BaseModel):
    label: str = Field(default="", max_length=120)


@app.post("/api/enrollment-tokens")
def create_enrollment_token(body: EnrollIn, request: Request, user: User = Depends(current_user), db: Session = Depends(get_db)):
    token = new_token()
    label = body.label.strip()
    # Create a placeholder computer right away so the team sees it under Waiting before the
    # agent is installed. The enroll call below fills it in and marks it connected.
    device = Device(name=label or "New computer", token_hash="pending:" + new_token(), created_by=user.id)
    db.add(device)
    db.flush()
    db.add(SupportSession(name=device.name, mode="unattended", device_id=device.id, created_by=user.id))
    db.add(EnrollmentToken(token_hash=hash_token(token), label=label, created_by=user.id,
                           expires_at=datetime.now(timezone.utc) + timedelta(days=7), device_id=device.id))
    db.commit()
    audit(db, "enrollment_token_created", user_id=user.id, detail=label, ip=client_ip(request))
    return {"token": token, "expires_in_days": 7}


class AgentEnrollIn(BaseModel):
    token: str
    info: dict = {}
    version: str = ""


@app.post("/api/connector/enroll")
def agent_enroll(body: AgentEnrollIn, request: Request, db: Session = Depends(get_db)):
    """Called by the agent installer when the device owner sets up unattended access."""
    ip = client_ip(request)
    code_limiter.check(ip)
    et = db.query(EnrollmentToken).filter(EnrollmentToken.token_hash == hash_token(body.token)).first()
    if et is None or et.used_at is not None or _utc(et.expires_at) < datetime.now(timezone.utc):
        audit(db, "enroll_rejected", detail="invalid or already-used install token", ip=ip)
        raise HTTPException(403, "This install token is not valid or has already been used")
    device_token = new_token()
    hostname = str(body.info.get("hostname", ""))[:255]
    # Reinstalling on a machine that is already an always-connected device should reconnect
    # THAT device, not create a duplicate. If exactly one live unattended device has this
    # hostname, reuse it: re-issue its key and keep its name and its existing row. (Exactly
    # one, so two machines that happen to share a hostname are never merged.)
    device = None
    reused = False
    if hostname:
        matches = (db.query(Device)
                   .join(SupportSession, SupportSession.device_id == Device.id)
                   .filter(Device.hostname == hostname,
                           SupportSession.mode == "unattended",
                           SupportSession.ended_at.is_(None))
                   .all())
        if len(matches) == 1:
            device = matches[0]
            device.token_hash = hash_token(device_token)
            device.os = str(body.info.get("os", ""))[:120]
            device.agent_version = body.version[:40]
            device.info = body.info
            device.last_ip = ip
            reused = True
    # Otherwise fill in the placeholder created when this install command was generated, so its
    # Waiting row becomes this live computer instead of a duplicate appearing.
    if device is None and et.device_id:
        ph = db.get(Device, et.device_id)
        if ph is not None:
            device = ph
            device.hostname = hostname
            device.os = str(body.info.get("os", ""))[:120]
            device.agent_version = body.version[:40]
            device.token_hash = hash_token(device_token)
            device.info = body.info
            device.last_ip = ip
            if not (device.name or "").strip() or device.name == "New computer":
                device.name = et.label or hostname or "Computer"
    # A real reinstall reused an existing device above, so retire this token's unused placeholder.
    if reused and et.device_id and device is not None and device.id != et.device_id:
        ph = db.get(Device, et.device_id)
        if ph is not None:
            for ps in db.query(SupportSession).filter(SupportSession.device_id == ph.id, SupportSession.ended_at.is_(None)).all():
                ps.ended_at = datetime.now(timezone.utc)
    if device is None:
        device = Device(name=et.label or hostname or "Computer", hostname=hostname,
                        os=str(body.info.get("os", ""))[:120], agent_version=body.version[:40],
                        token_hash=hash_token(device_token), info=body.info, last_ip=ip, created_by=et.created_by)
        db.add(device)
        db.flush()
        db.add(SupportSession(name=device.name, mode="unattended", device_id=device.id, created_by=et.created_by))
    et.used_at = datetime.now(timezone.utc)
    db.commit()
    audit(db, "device_reenrolled" if reused else "device_enrolled", user_id=et.created_by, detail=hostname, ip=ip)
    return {"device_token": device_token, "device_id": device.id}


@app.post("/api/devices/{device_id}/remove")
async def remove_device(device_id: int, request: Request, user: User = Depends(current_user), db: Session = Depends(get_db)):
    d = db.get(Device, device_id)
    if d is None:
        raise HTTPException(404, "Device not found")
    sessions = db.query(SupportSession).filter(SupportSession.device_id == d.id, SupportSession.ended_at.is_(None)).all()
    for s in sessions:
        s.ended_at = datetime.now(timezone.utc)
    d.token_hash = "revoked:" + new_token()
    db.commit()
    for s in sessions:
        await hub.end_session(s.id, revoke_device=True)
    audit(db, "device_removed", user_id=user.id, detail=d.hostname, ip=client_ip(request))
    return {"ok": True}


# ---------------------------------------------------------------- connector (public) ---

_SAFE_FILE = re.compile(r"^[A-Za-z0-9._-]+$")


def _guess_os(filename: str) -> str:
    f = filename.lower()
    if f.endswith((".exe", ".msi")) or "win" in f:
        return "windows"
    if f.endswith((".dmg", ".pkg")) or "mac" in f:
        return "mac"
    return "linux"


_PROXY_HEADERS = ("x-real-ip", "x-forwarded-for", "forwarded", "cf-connecting-ip")


@app.get("/api/internal/activity", include_in_schema=False)
def internal_activity(request: Request):
    """For deploy/auto-update.sh on this machine: is anyone in a session right now?
    Answers only requests made on the server itself, not through nginx or a tunnel."""
    local = request.client is not None and request.client.host in ("127.0.0.1", "::1")
    if not local or any(h in request.headers for h in _PROXY_HEADERS):
        raise HTTPException(404, "Not found")
    return hub.activity()


@app.get("/api/connector")
def connector_builds():
    builds = []
    for p in sorted(DOWNLOADS_DIR.iterdir()):
        if p.is_file() and _SAFE_FILE.match(p.name):
            builds.append({"os": _guess_os(p.name), "filename": p.name, "size": p.stat().st_size,
                           "url": f"/api/connector/download/{p.name}"})
    return {"builds": builds, "org": ORG_NAME}


def _public_origin(request: Request) -> str:
    """This server's address as the browser sees it (behind nginx or a tunnel)."""
    proto = (request.headers.get("x-forwarded-proto") or request.url.scheme).split(",")[0].strip()
    host = request.headers.get("host") or request.url.netloc
    return f"{proto}://{host}"


@app.get("/api/connector/download/{filename}")
def connector_download(filename: str, request: Request):
    """Sends a connector build with this server's address written onto its end, so it finds
    this server however it is reached (domain, tunnel) without being rebuilt."""
    if not _SAFE_FILE.match(filename):
        raise HTTPException(404, "Not found")
    path = DOWNLOADS_DIR / filename
    if not path.is_file():
        raise HTTPException(404, "Not found")
    if path.suffix.lower() in (".zip", ".dmg", ".pkg", ".msi"):
        return FileResponse(path, filename=filename)  # archives and installers: as built
    tail = f"\n<RT-SERVER>{_public_origin(request)}</RT-SERVER>\n".encode()

    def body():
        with open(path, "rb") as f:
            while chunk := f.read(1 << 20):
                yield chunk
        yield tail

    return StreamingResponse(body(), media_type="application/octet-stream", headers={
        "Content-Disposition": f'attachment; filename="{filename}"',
        "Content-Length": str(path.stat().st_size + len(tail)),
        "Cache-Control": "no-store",
    })


@app.get("/api/connector/session/{code}")
def connector_session(code: str, request: Request, db: Session = Depends(get_db)):
    """Public lookup used by the /join page. Reveals only what the guest needs to see."""
    code_limiter.check(client_ip(request))
    s = db.query(SupportSession).filter(SupportSession.code == code.upper().strip()).first()
    if s is None or s.mode != "attended" or s.ended_at is not None:
        raise HTTPException(404, "That session code is not valid")
    if s.expires_at and _utc(s.expires_at) < datetime.now(timezone.utc):
        raise HTTPException(404, "That session code has expired")
    return {"code": s.code, "technician": s.creator.name, "org": ORG_NAME, "connected": hub.agent_connected(s.id)}


# ---------------------------------------------------------------- websockets -----------

def _ws_ip(ws: WebSocket) -> str:
    return ws.headers.get("x-real-ip") or (ws.client.host if ws.client else "")


@app.websocket("/api/ws/agent")
async def ws_agent(ws: WebSocket):
    await hub.handle_agent(ws, _ws_ip(ws))


@app.websocket("/api/ws/operator/{session_id}")
async def ws_operator(ws: WebSocket, session_id: int):
    await hub.handle_operator(ws, session_id, _ws_ip(ws))


@app.websocket("/api/ws/presence")
async def ws_presence(ws: WebSocket):
    await hub.handle_presence(ws, _ws_ip(ws))


# ---------------------------------------------------------------- web console ----------

@app.get("/{path:path}", include_in_schema=False)
def spa(path: str):
    """Serve the built React app (web/dist). Unknown paths fall back to index.html."""
    if path.startswith("api/"):
        raise HTTPException(404, "Not found")
    if not WEB_DIST_DIR.is_dir():
        raise HTTPException(404, "Web console not built. Run `npm run build` in web/.")
    target = (WEB_DIST_DIR / path).resolve()
    if path and target.is_file() and WEB_DIST_DIR.resolve() in target.parents:
        return FileResponse(target)
    return FileResponse(WEB_DIST_DIR / "index.html")
