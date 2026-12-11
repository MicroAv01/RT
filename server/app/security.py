from __future__ import annotations

import hashlib
import math
import secrets
import time
from collections import defaultdict, deque
from datetime import datetime, timedelta, timezone

import bcrypt
import jwt
from fastapi import Depends, HTTPException, Request, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy.orm import Session

from .config import SECRET_KEY, TOKEN_TTL_HOURS
from .db import get_db
from .models import AuditLog, User

ALGORITHM = "HS256"
_bearer = HTTPBearer(auto_error=False)

# Session codes avoid look-alike characters (0/O, 1/I/L).
CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"


def hash_password(password: str) -> str:
    return bcrypt.hashpw(password.encode(), bcrypt.gensalt()).decode()


def verify_password(password: str, hashed: str) -> bool:
    try:
        return bcrypt.checkpw(password.encode(), hashed.encode())
    except ValueError:
        return False


def hash_token(token: str) -> str:
    """Device and enrollment tokens are random, so a fast hash is enough."""
    return hashlib.sha256(token.encode()).hexdigest()


def new_token() -> str:
    return secrets.token_urlsafe(32)


def new_session_code(length: int = 6) -> str:
    return "".join(secrets.choice(CODE_ALPHABET) for _ in range(length))


def create_access_token(user: User) -> str:
    now = datetime.now(timezone.utc)
    payload = {
        "sub": str(user.id),
        "role": user.role,
        "ver": user.token_version,
        "iat": now,
        "exp": now + timedelta(hours=TOKEN_TTL_HOURS),
    }
    return jwt.encode(payload, SECRET_KEY, algorithm=ALGORITHM)


def user_from_token(db: Session, token: str) -> User | None:
    try:
        payload = jwt.decode(token, SECRET_KEY, algorithms=[ALGORITHM])
    except jwt.PyJWTError:
        return None
    user = db.get(User, int(payload.get("sub", 0)))
    if not user or not user.is_active:
        return None
    # Token was issued before the user's last logout / password change -> reject it.
    if payload.get("ver") != user.token_version:
        return None
    return user


def current_user(
    creds: HTTPAuthorizationCredentials | None = Depends(_bearer),
    db: Session = Depends(get_db),
) -> User:
    if creds is None:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Not signed in")
    user = user_from_token(db, creds.credentials)
    if user is None:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Your sign-in has expired")
    return user


def require_admin(user: User = Depends(current_user)) -> User:
    if user.role != "admin":
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Admins only")
    return user


def client_ip(request: Request) -> str:
    # nginx sets X-Real-IP (see deploy/nginx.conf). Only trust it behind the proxy.
    return request.headers.get("x-real-ip") or (request.client.host if request.client else "")


def audit(db: Session, action: str, *, user_id: int | None = None, session_id: int | None = None,
          detail: str = "", ip: str = "") -> None:
    db.add(AuditLog(action=action, user_id=user_id, session_id=session_id, detail=detail, ip=ip))
    db.commit()


class RateLimiter:
    """Small in-memory sliding-window limiter (per process) for login and code lookups."""

    def __init__(self, limit: int, window_seconds: float) -> None:
        self.limit = limit
        self.window = window_seconds
        self.hits: dict[str, deque[float]] = defaultdict(deque)

    def check(self, key: str) -> None:
        now = time.monotonic()
        q = self.hits[key]
        while q and now - q[0] > self.window:
            q.popleft()
        if len(q) >= self.limit:
            raise HTTPException(status.HTTP_429_TOO_MANY_REQUESTS, "Too many attempts. Wait a minute and try again.")
        q.append(now)


class LoginGuard:
    """Brute-force protection for sign-in. Tracks failed attempts per account and per IP
    (in-memory, single process) and applies an escalating lockout: each repeated lockout lasts
    longer, so repeated guessing is progressively delayed. Also flags credential stuffing -
    one IP failing against many different accounts.

    All state is in RAM, so it resets on restart; that is fine for throttling and means no
    attacker lands in a permanent lock through a server bounce.
    """

    def __init__(self, max_fails: int = 5, ip_max_fails: int = 20, window: float = 900,
                 base_lock: float = 60, max_lock: float = 3600, stuffing_accounts: int = 6) -> None:
        self.max_fails = max_fails          # failures against one account before it locks
        self.ip_max_fails = ip_max_fails    # failures from one IP before it locks (higher: shared office NAT)
        self.window = window                # how long failures are remembered (seconds)
        self.base_lock = base_lock          # first lockout length (seconds)
        self.max_lock = max_lock            # longest a lockout can grow to
        self.stuffing_accounts = stuffing_accounts
        self._fails: dict[str, deque[float]] = defaultdict(deque)
        self._locks: dict[str, tuple[float, int]] = {}            # key -> (locked_until, lock_count)
        self._ip_accounts: dict[str, deque[tuple[float, str]]] = defaultdict(deque)

    @staticmethod
    def _ukey(email: str) -> str:
        return "user:" + email.lower().strip()

    def _remaining(self, key: str) -> float:
        lock = self._locks.get(key)
        if not lock:
            return 0.0
        rem = lock[0] - time.monotonic()
        return rem if rem > 0 else 0.0

    def check(self, email: str, ip: str) -> None:
        """Raise 429 if the account or the IP is currently locked out."""
        rem = max(self._remaining(self._ukey(email)), self._remaining("ip:" + ip))
        if rem > 0:
            mins = math.ceil(rem / 60)
            raise HTTPException(
                status.HTTP_429_TOO_MANY_REQUESTS,
                f"Too many failed sign-in attempts. Try again in {mins} minute{'s' if mins != 1 else ''}.",
                headers={"Retry-After": str(int(rem))},
            )

    def record_failure(self, email: str, ip: str) -> tuple[bool, bool]:
        """Record one failed sign-in. Returns (locked_now, suspicious)."""
        now = time.monotonic()
        locked_now = False
        for key, limit in ((self._ukey(email), self.max_fails), ("ip:" + ip, self.ip_max_fails)):
            q = self._fails[key]
            while q and now - q[0] > self.window:
                q.popleft()
            q.append(now)
            if len(q) >= limit:
                count = self._locks.get(key, (0.0, 0))[1] + 1
                duration = min(self.max_lock, self.base_lock * (2 ** (count - 1)))
                self._locks[key] = (now + duration, count)
                q.clear()
                locked_now = True
        accounts = self._ip_accounts[ip]
        while accounts and now - accounts[0][0] > self.window:
            accounts.popleft()
        if email.lower().strip() not in {a for _, a in accounts}:
            accounts.append((now, email.lower().strip()))
        suspicious = len(accounts) >= self.stuffing_accounts
        return locked_now, suspicious

    def reset(self, email: str, ip: str) -> None:
        """Clear counters after a successful sign-in."""
        for key in (self._ukey(email), "ip:" + ip):
            self._fails.pop(key, None)
            self._locks.pop(key, None)
        self._ip_accounts.pop(ip, None)
