from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import Depends, FastAPI
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from starlette.requests import Request

from app.api import accounts as accounts_api
from app.api import artifacts as artifacts_api
from app.api import audit as audit_api
from app.api import jobs as jobs_api
from app.api import keys as keys_api
from app.api import runs as runs_api
from app.api import stream as stream_api
from app.api.access import protect_api, protect_keys
from app.config import LOOPBACK_HOSTS, settings
from app.db import SessionLocal, engine
from app.engine.run_engine import get_engine
from app.models import Base, User, UserSession
from app.services.artifacts import ensure_storage_dirs
from app.services.schedules import run_scheduler
from app.services.users import BOOTSTRAP_ADMIN


@asynccontextmanager
async def lifespan(app: FastAPI):
    if not settings.auth_enabled and settings.api_host not in LOOPBACK_HOSTS:
        raise RuntimeError("Non-loopback REST binding requires TASKFLOW_AUTH_ENABLED=true.")
    # Account tables are owned by Alembic, including on upgraded installations.
    runtime_tables = [
        table for table in Base.metadata.sorted_tables
        if table not in (User.__table__, UserSession.__table__)
    ]
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all, tables=runtime_tables)
    if settings.auth_enabled:
        async with SessionLocal() as session:
            if await session.get(User, BOOTSTRAP_ADMIN) is None:
                raise RuntimeError("Set up the administrator first with make migrate and make admin-create.")
    ensure_storage_dirs()
    await get_engine().recover_orphans()
    stop_scheduler = asyncio.Event()
    scheduler = asyncio.create_task(run_scheduler(stop_scheduler))
    try:
        yield
    finally:
        stop_scheduler.set()
        try:
            await scheduler
        finally:
            await get_engine().shutdown()


app = FastAPI(title="TaskFlow API", version="0.1.0", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.effective_cors_origins,
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

@app.exception_handler(RequestValidationError)
async def validation_error(request: Request, exc: RequestValidationError):
    if request.url.path.startswith(("/api/auth/", "/api/users")):
        # Validation errors normally echo user input, which can include passwords.
        return JSONResponse(status_code=422, content={"detail": "Invalid account input"})
    return await request_validation_exception_handler(request, exc)


app.include_router(accounts_api.router)
for router in (
    jobs_api.router, runs_api.router, stream_api.router, artifacts_api.router, audit_api.router
):
    app.include_router(router, dependencies=[Depends(protect_api)])
app.include_router(keys_api.router, dependencies=[Depends(protect_keys)])

@app.get("/api/health")
async def health() -> dict:
    return {"status": "ok", "env": settings.env}


# ---- Production static SPA ------------------------------------------------
# In production we serve the Vite `dist/` output from the same origin as the
# API so there is no cross-origin concern and no second process to deploy.
# `index.html` handles client routing; unknown non-API paths fall back to it.
def _mount_frontend() -> None:
    if settings.env != "production":
        return
    if settings.frontend_dist_dir is None:
        raise RuntimeError(
            "TASKFLOW_ENV=production requires TASKFLOW_FRONTEND_DIST_DIR to be set "
            "(e.g. ../frontend/dist). Use `make start` or set the variable manually."
        )
    dist = Path(settings.frontend_dist_dir)
    if not dist.exists() or not (dist / "index.html").exists():
        raise RuntimeError(
            f"TASKFLOW_FRONTEND_DIST_DIR={dist} does not contain index.html. "
            "Run `make build` first (or `cd frontend && npm run build`)."
        )

    assets_dir = dist / "assets"
    if assets_dir.exists():
        app.mount("/assets", StaticFiles(directory=str(assets_dir)), name="assets")

    @app.get("/{full_path:path}", include_in_schema=False)
    async def spa_fallback(request: Request, full_path: str) -> FileResponse:
        # Let API and docs routes keep their 404s.
        if full_path.startswith(("api/", "api")) or full_path in {"openapi.json", "docs", "redoc"}:
            from fastapi import HTTPException

            raise HTTPException(status_code=404)
        candidate = (dist / full_path).resolve()
        if candidate.is_relative_to(dist.resolve()) and candidate.is_file():
            return FileResponse(candidate)
        return FileResponse(dist / "index.html")


_mount_frontend()
