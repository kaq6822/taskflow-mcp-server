from __future__ import annotations

import asyncio
import json
import time

from fastapi import APIRouter, HTTPException, Request
from sse_starlette.sse import EventSourceResponse

from app.config import settings
from app.services.users import COOKIE_NAME, authenticated_user
from app.engine.log_bus import log_bus
from app.engine.run_engine import get_engine

router = APIRouter(prefix="/api", tags=["stream"])


@router.get("/runs/{run_id}/stream")
async def stream_run(run_id: int, request: Request):
    engine = get_engine()
    if not engine.has_run(run_id) and not await engine.run_exists(run_id):
        raise HTTPException(404, "run not found")

    token = request.cookies.get(COOKIE_NAME)
    auth_enabled = settings.auth_enabled

    async def events():
        queue = log_bus.subscribe(run_id)
        try:
            snapshot = log_bus.snapshot(run_id)
            for ev in snapshot:
                yield {"event": ev["event"], "data": json.dumps(ev["data"])}
            auth_check_at = time.monotonic() + 5
            heartbeat_at = time.monotonic() + 30
            while True:
                now = time.monotonic()
                if auth_enabled and now >= auth_check_at:
                    if not await authenticated_user(token):
                        break
                    auth_check_at = now + 5
                if now >= heartbeat_at:
                    yield {"event": "ping", "data": "{}"}
                    heartbeat_at = now + 30
                wake_at = min(auth_check_at, heartbeat_at) if auth_enabled else heartbeat_at
                try:
                    ev = await asyncio.wait_for(queue.get(), timeout=max(0, wake_at - now))
                except asyncio.TimeoutError:
                    continue
                heartbeat_at = time.monotonic() + 30
                if ev is None:
                    break
                yield {"event": ev["event"], "data": json.dumps(ev["data"])}
                if ev["event"] == "run.finished":
                    break
        finally:
            log_bus.unsubscribe(run_id, queue)

    return EventSourceResponse(events())
