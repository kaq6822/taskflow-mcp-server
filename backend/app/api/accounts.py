from __future__ import annotations

import time
from collections import deque
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.access import require_user, verify_mutation
from app.config import settings
from app.db import get_session
from app.models import User, UserSession
from app.services.audit import append_event
from app.services.users import (
    BOOTSTRAP_ADMIN,
    COOKIE_NAME,
    PASSWORD_MAX_LENGTH,
    PASSWORD_MIN_LENGTH,
    authenticated_user,
    hash_password,
    issue_session,
    new_user,
    revoke_sessions,
    token_hash,
    verify_password,
)

router = APIRouter(prefix="/api", tags=["accounts"])
_attempts: deque[tuple[float, str]] = deque()
Username = Annotated[str, Field(min_length=1, max_length=64, pattern=r"^[a-z0-9][a-z0-9_.-]*$")]
Password = Annotated[
    str, Field(min_length=PASSWORD_MIN_LENGTH, max_length=PASSWORD_MAX_LENGTH)
]


class UserOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    username: str
    role: Literal["admin", "viewer"]
    active: bool


class AuthStatus(BaseModel):
    enabled: bool
    user: UserOut | None


class Login(BaseModel):
    username: Username
    password: Annotated[str, Field(min_length=1, max_length=PASSWORD_MAX_LENGTH)]


class UserCreate(BaseModel):
    username: Username
    password: Password
    role: Literal["admin", "viewer"] = "viewer"


class UserUpdate(BaseModel):
    active: bool


class PasswordChange(BaseModel):
    current_password: Annotated[str, Field(min_length=1, max_length=PASSWORD_MAX_LENGTH)]
    new_password: Password


class PasswordReset(BaseModel):
    new_password: Password


def require_enabled() -> None:
    if not settings.auth_enabled:
        raise HTTPException(404, "Account authentication is disabled")


async def account_user(request: Request) -> User:
    require_enabled()
    verify_mutation(request)
    return await require_user(request)


async def admin_user(user: User = Depends(account_user)) -> User:
    if user.role != "admin":
        raise HTTPException(403, "Administrator access required")
    return user


def throttle_login(request: Request) -> None:
    ip = request.client.host if request.client else ""
    now = time.monotonic()
    while _attempts and _attempts[0][0] <= now - 60:
        _attempts.popleft()
    if len(_attempts) >= 40 or sum(address == ip for _, address in _attempts) >= 10:
        raise HTTPException(429, "Too many sign-in attempts. Try again in a minute.")
    _attempts.append((now, ip))


def clear_cookie(response: Response) -> None:
    response.delete_cookie(
        COOKIE_NAME, path="/api", secure=settings.secure_session_cookie,
        httponly=True, samesite="strict",
    )


@router.get("/auth/status", response_model=AuthStatus)
async def auth_status(request: Request, response: Response) -> AuthStatus:
    response.headers["Cache-Control"] = "no-store"
    user = (
        await authenticated_user(request.cookies.get(COOKIE_NAME)) if settings.auth_enabled else None
    )
    return AuthStatus(enabled=settings.auth_enabled, user=UserOut.model_validate(user) if user else None)


@router.post("/auth/login", response_model=UserOut)
async def login(
    body: Login, request: Request, response: Response, session: AsyncSession = Depends(get_session)
) -> User:
    require_enabled()
    verify_mutation(request)
    throttle_login(request)
    user = await session.get(User, body.username)
    valid = await verify_password(body.password, user.password_hash if user else None)
    if not valid or user is None or not user.active:
        raise HTTPException(401, "Invalid username or password")
    token = await issue_session(session, user, request.cookies.get(COOKIE_NAME))
    response.headers["Cache-Control"] = "no-store"
    response.set_cookie(
        COOKIE_NAME, token, path="/api", max_age=settings.auth_session_hours * 3600,
        secure=settings.secure_session_cookie, httponly=True, samesite="strict",
    )
    return user


@router.post("/auth/logout", status_code=204)
async def logout(
    request: Request, response: Response, session: AsyncSession = Depends(get_session)
) -> None:
    require_enabled()
    verify_mutation(request)
    token = request.cookies.get(COOKIE_NAME)
    if token:
        await session.execute(delete(UserSession).where(UserSession.token_hash == token_hash(token)))
        await session.commit()
    clear_cookie(response)


@router.post("/auth/password", status_code=204)
async def change_password(
    body: PasswordChange, response: Response, user: User = Depends(account_user),
    session: AsyncSession = Depends(get_session),
) -> None:
    if not await verify_password(body.current_password, user.password_hash):
        raise HTTPException(400, "Current password is incorrect")
    password_hash = await hash_password(body.new_password)
    account = await session.get(User, user.username)
    if not account or not account.active or account.session_version != user.session_version:
        raise HTTPException(401, "Sign in to TaskFlow")
    account.password_hash = password_hash
    revoke_sessions(account)
    await append_event(session, who=user.username, kind="user.password.change", target=user.username)
    clear_cookie(response)


@router.get("/users", response_model=list[UserOut])
async def list_users(
    _admin: User = Depends(admin_user), session: AsyncSession = Depends(get_session)
) -> list[User]:
    return list((await session.execute(select(User).order_by(User.username))).scalars())


@router.post("/users", response_model=UserOut, status_code=201)
async def create_user(
    body: UserCreate, admin: User = Depends(admin_user), session: AsyncSession = Depends(get_session)
) -> User:
    if await session.get(User, body.username):
        raise HTTPException(409, "Username already exists")
    user = await new_user(body.username, body.password, body.role)
    session.add(user)
    try:
        await append_event(session, who=admin.username, kind="user.create", target=user.username)
    except IntegrityError:
        await session.rollback()
        raise HTTPException(409, "Username already exists") from None
    return user


def require_manageable_user(username: str, admin: User) -> None:
    if username == BOOTSTRAP_ADMIN or username == admin.username:
        raise HTTPException(403, "Use your own password settings or the local admin recovery command")


@router.patch("/users/{username}", response_model=UserOut)
async def update_user(
    username: Username, body: UserUpdate, admin: User = Depends(admin_user),
    session: AsyncSession = Depends(get_session),
) -> User:
    require_manageable_user(username, admin)
    user = await session.get(User, username)
    if not user:
        raise HTTPException(404, "User not found")
    if user.active != body.active:
        user.active = body.active
        revoke_sessions(user)
        kind = "user.enable" if body.active else "user.disable"
        await append_event(session, who=admin.username, kind=kind, target=username)
    return user


@router.post("/users/{username}/password", status_code=204)
async def reset_password(
    username: Username, body: PasswordReset, admin: User = Depends(admin_user),
    session: AsyncSession = Depends(get_session),
) -> None:
    require_manageable_user(username, admin)
    user = await session.get(User, username)
    if not user:
        raise HTTPException(404, "User not found")
    user.password_hash = await hash_password(body.new_password)
    revoke_sessions(user)
    await append_event(session, who=admin.username, kind="user.password.reset", target=username)
