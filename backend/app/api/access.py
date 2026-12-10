from __future__ import annotations

from urllib.parse import urlsplit

from fastapi import HTTPException, Request

from app.config import LOOPBACK_HOSTS, settings
from app.models import User
from app.services.users import COOKIE_NAME, authenticated_user

SAFE_METHODS = {"GET", "HEAD", "OPTIONS"}


def verify_mutation(request: Request) -> None:
    if request.method in SAFE_METHODS:
        return
    origin = request.headers.get("origin")
    if origin is not None:
        try:
            parsed = urlsplit(origin)
            same_origin = parsed.scheme in {"http", "https"} and parsed.netloc.lower() == (
                request.headers.get("host", "").lower()
            )
        except ValueError:
            same_origin = False
        if not same_origin:
            raise HTTPException(403, "Cross-origin write requests are blocked")
    if settings.auth_enabled and request.headers.get("X-TaskFlow-Request") != "1":
        raise HTTPException(403, "Missing X-TaskFlow-Request header")


async def require_user(request: Request) -> User:
    user = await authenticated_user(request.cookies.get(COOKIE_NAME))
    if not user:
        raise HTTPException(401, "Sign in to TaskFlow")
    return user


async def protect_api(request: Request) -> None:
    verify_mutation(request)
    if not settings.auth_enabled:
        try:
            host = request.url.hostname
        except ValueError:
            host = None
        if host not in LOOPBACK_HOSTS:
            raise HTTPException(403, "Login-free API access requires a loopback host")
        return
    user = await require_user(request)
    if request.method not in SAFE_METHODS and user.role != "admin":
        raise HTTPException(403, "Administrator access required")
    request.state.user = user


async def protect_keys(request: Request) -> None:
    await protect_api(request)
    if settings.auth_enabled:
        # Reading MCP key metadata is also an administrator operation.
        if request.state.user.role != "admin":
            raise HTTPException(403, "Administrator access required")


def request_actor(request: Request, fallback: str | None = None) -> str:
    user = getattr(request.state, "user", None)
    return user.username if user else fallback or request.headers.get("X-Actor", "admin")
