from __future__ import annotations

import asyncio
import hashlib
import hmac
import secrets
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta

from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.db import SessionLocal
from app.models import User, UserSession, utcnow

BOOTSTRAP_ADMIN = "admin"
COOKIE_NAME = "taskflow_session"
PASSWORD_MIN_LENGTH = 12
PASSWORD_MAX_LENGTH = 256
_KDF_POOL = ThreadPoolExecutor(max_workers=2, thread_name_prefix="taskflow-password")
_DUMMY_HASH = "0" * 32 + ":" + "0" * 128


def _derive(password: str, salt: bytes) -> str:
    return hashlib.scrypt(
        password.encode(), salt=salt, n=2**17, r=8, p=1, maxmem=192 * 1024**2
    ).hex()


async def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    derived = await asyncio.get_running_loop().run_in_executor(_KDF_POOL, _derive, password, salt)
    return f"{salt.hex()}:{derived}"


async def verify_password(password: str, password_hash: str | None) -> bool:
    salt, expected = (password_hash or _DUMMY_HASH).split(":")
    actual = await asyncio.get_running_loop().run_in_executor(
        _KDF_POOL, _derive, password, bytes.fromhex(salt)
    )
    return hmac.compare_digest(actual, expected) and password_hash is not None


async def new_user(username: str, password: str, role: str) -> User:
    return User(
        username=username,
        password_hash=await hash_password(password),
        role=role,
        session_version=secrets.token_hex(16),
    )


def token_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


async def issue_session(session: AsyncSession, user: User, previous: str | None) -> str:
    now = utcnow()
    await session.execute(delete(UserSession).where(UserSession.expires <= now))
    if previous:
        await session.execute(delete(UserSession).where(UserSession.token_hash == token_hash(previous)))
    token = secrets.token_urlsafe(32)
    session.add(
        UserSession(
            token_hash=token_hash(token),
            username=user.username,
            version=user.session_version,
            expires=now + timedelta(hours=settings.auth_session_hours),
        )
    )
    await session.commit()
    return token


async def authenticated_user(token: str | None) -> User | None:
    if not token or len(token) != 43:
        return None
    async with SessionLocal() as session:
        return await session.scalar(
            select(User)
            .join(UserSession, UserSession.username == User.username)
            .where(
                UserSession.token_hash == token_hash(token),
                UserSession.expires > utcnow(),
                UserSession.version == User.session_version,
                User.active.is_(True),
            )
        )


def revoke_sessions(user: User) -> None:
    # Rotate in the same transaction as the account change. Old sessions can
    # no longer authenticate, even if a simultaneous login issued one.
    user.session_version = secrets.token_hex(16)
