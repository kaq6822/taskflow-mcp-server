from __future__ import annotations

from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.access import request_actor
from app.db import get_session
from app.engine.dag import DagValidationError, validate_steps
from app.engine.policies import PolicyError, check_forbidden_state_command
from app.engine.run_engine import get_engine
from app.models import Job, Run
from app.schemas import JobCreate, JobOut, JobUpdate
from app.services.artifacts import ArtifactValidationError, validate_consumes
from app.services.audit import append_event
from app.services.params import ParamValidationError, validate_params
from app.services.schedules import TIMEZONES, next_occurrences

router = APIRouter(prefix="/api/jobs", tags=["jobs"])


@router.get("", response_model=list[JobOut])
async def list_jobs(session: AsyncSession = Depends(get_session)) -> list[Job]:
    rows = (await session.execute(select(Job).order_by(Job.updated_at.desc()))).scalars().all()
    return list(rows)


@router.get("/schedule/timezones")
async def schedule_timezones() -> list[str]:
    return sorted(TIMEZONES)


@router.get("/schedule/preview")
async def preview_schedule(
    schedule: str = Query(max_length=100), zone: str = Query(max_length=100)
) -> list[datetime]:
    try:
        return next_occurrences(schedule, zone, datetime.now(timezone.utc), count=3)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@router.get("/{job_id}", response_model=JobOut)
async def get_job(job_id: str, session: AsyncSession = Depends(get_session)) -> Job:
    job = await session.get(Job, job_id)
    if not job:
        raise HTTPException(404, "job not found")
    return job


@router.post("", response_model=JobOut, status_code=201)
async def create_job(
    body: JobCreate, request: Request, session: AsyncSession = Depends(get_session)
) -> Job:
    if await session.get(Job, body.id):
        raise HTTPException(409, "job already exists")
    steps_raw = [s.model_dump() for s in body.steps]
    consumes_raw = [c.model_dump() for c in body.consumes_artifacts]
    params_raw = [p.model_dump() for p in body.params]
    try:
        validate_consumes(consumes_raw)
        validate_params(params_raw)
        _validate_schedule(body.schedule_enabled, body.schedule, body.schedule_timezone, params_raw)
        validate_steps(steps_raw)
        for s in steps_raw:
            check_forbidden_state_command(s["cmd"])
    except (DagValidationError, PolicyError, ArtifactValidationError, ValueError) as e:
        await append_event(
            session,
            who=request_actor(request),
            kind="policy.violation" if isinstance(e, PolicyError) else "job.create",
            target=body.id,
            src="web",
            ip=_ip(request),
            result="DENY",
        )
        raise HTTPException(400, str(e))
    job = Job(
        id=body.id,
        name=body.name,
        description=body.description,
        owner=body.owner,
        tags=body.tags,
        schedule=body.schedule,
        schedule_enabled=body.schedule_enabled,
        schedule_timezone=body.schedule_timezone,
        timeout=body.timeout,
        concurrency=body.concurrency,
        on_failure=body.on_failure,
        consumes_artifacts=consumes_raw,
        params=params_raw,
        steps=steps_raw,
    )
    session.add(job)
    await append_event(
        session,
        who=request_actor(request),
        kind="job.create",
        target=body.id,
        src="web",
        ip=_ip(request),
        result="OK",
    )
    await session.refresh(job)
    return job


@router.patch("/{job_id}", response_model=JobOut)
async def update_job(
    job_id: str,
    body: JobUpdate,
    request: Request,
    session: AsyncSession = Depends(get_session),
) -> Job:
    job = await session.get(Job, job_id)
    if not job:
        raise HTTPException(404, "job not found")

    # Every JobUpdate field is Optional only to mark it "unset", but no Job
    # column is nullable. An explicit `null` in the body must therefore be
    # treated as "not provided": writing it through persists a NULL that makes
    # every later JobOut serialization fail, bricking the jobs API.
    data = {k: v for k, v in body.model_dump(exclude_unset=True).items() if v is not None}
    if "consumes_artifacts" in data or "params" in data:
        try:
            if "consumes_artifacts" in data:
                validate_consumes(data["consumes_artifacts"])
            if "params" in data:
                validate_params(data["params"])
        except (ArtifactValidationError, ParamValidationError) as e:
            await append_event(
                session,
                who=request_actor(request),
                kind="job.edit",
                target=job_id,
                src="web",
                ip=_ip(request),
                result="DENY",
            )
            raise HTTPException(400, str(e))
    if "params" in data:
        # `exclude_unset` above recurses into the entries and drops an omitted
        # `default`/`pattern`; store the full shape so readers see every key.
        data["params"] = [p.model_dump() for p in body.params]
    if "steps" in data:
        steps_raw = [s.model_dump() if hasattr(s, "model_dump") else s for s in data["steps"]]
        try:
            validate_steps(steps_raw)
            for s in steps_raw:
                check_forbidden_state_command(s["cmd"])
        except (DagValidationError, PolicyError) as e:
            await append_event(
                session,
                who=request_actor(request),
                kind="policy.violation" if isinstance(e, PolicyError) else "job.edit",
                target=job_id,
                src="web",
                ip=_ip(request),
                result="DENY",
            )
            raise HTTPException(400, str(e))
        data["steps"] = steps_raw

    try:
        _validate_schedule(
            data.get("schedule_enabled", job.schedule_enabled),
            data.get("schedule", job.schedule),
            data.get("schedule_timezone", job.schedule_timezone),
            data.get("params", job.params),
        )
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc

    for k, v in data.items():
        setattr(job, k, v)
    await append_event(
        session,
        who=request_actor(request),
        kind="job.edit",
        target=job_id,
        src="web",
        ip=_ip(request),
        result="OK",
    )
    await session.refresh(job)
    return job


@router.delete("/{job_id}", status_code=204)
async def delete_job(
    job_id: str, request: Request, session: AsyncSession = Depends(get_session)
) -> None:
    job = await session.get(Job, job_id)
    if not job:
        raise HTTPException(404, "job not found")

    current_run_id = get_engine().live_run_for(job_id)
    if current_run_id is None:
        current_run_id = (
            await session.execute(
                select(Run.id)
                .where(Run.job_id == job_id, Run.status == "RUNNING")
                .order_by(Run.id.desc())
                .limit(1)
            )
        ).scalar_one_or_none()
    if current_run_id is not None:
        await append_event(
            session,
            who=request_actor(request),
            kind="job.delete",
            target=job_id,
            src="web",
            ip=_ip(request),
            result="DENY",
        )
        raise HTTPException(
            409,
            detail={"error": "CONFLICT", "current_run_id": current_run_id},
        )

    await session.delete(job)
    await append_event(
        session,
        who=request_actor(request),
        kind="job.delete",
        target=job_id,
        src="web",
        ip=_ip(request),
        result="OK",
    )


def _ip(request: Request) -> str:
    return request.client.host if request.client else ""



def _validate_schedule(enabled: bool, expression: str, zone: str, params: list[dict]) -> None:
    if not enabled:
        return
    next_occurrences(expression, zone, datetime.now(timezone.utc), count=3)
    missing = [param["name"] for param in params if param.get("default") is None]
    if missing:
        raise ValueError(f"Scheduled runs need defaults for: {', '.join(missing)}")
