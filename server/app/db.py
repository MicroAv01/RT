from __future__ import annotations

from collections.abc import Iterator

from sqlalchemy import create_engine
from sqlalchemy.orm import DeclarativeBase, Session, sessionmaker

from .config import DATABASE_URL

_connect_args = {"check_same_thread": False} if DATABASE_URL.startswith("sqlite") else {}
engine = create_engine(DATABASE_URL, connect_args=_connect_args, pool_pre_ping=True)
SessionLocal = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)


class Base(DeclarativeBase):
    pass


def get_db() -> Iterator[Session]:
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


def init_db() -> None:
    from . import models  # noqa: F401  (registers tables)

    Base.metadata.create_all(engine)
    _migrate()


def _migrate() -> None:
    """Add columns that create_all does not add to tables that already exist. Idempotent."""
    from sqlalchemy import inspect, text

    insp = inspect(engine)
    cols = {c["name"] for c in insp.get_columns("support_sessions")}
    if "used_at" not in cols:
        with engine.begin() as conn:
            conn.execute(text("ALTER TABLE support_sessions ADD COLUMN used_at TIMESTAMP"))
    et_cols = {c["name"] for c in insp.get_columns("enrollment_tokens")}
    if "device_id" not in et_cols:
        with engine.begin() as conn:
            conn.execute(text("ALTER TABLE enrollment_tokens ADD COLUMN device_id INTEGER"))
    user_cols = {c["name"] for c in insp.get_columns("users")}
    if "token_version" not in user_cols:
        with engine.begin() as conn:
            conn.execute(text("ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 1"))
