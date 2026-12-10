from __future__ import annotations

import asyncio
import hashlib
import logging
import re
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError, available_timezones

from croniter import CroniterError, croniter
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError

from app.db import SessionLocal
from app.engine.run_engine import JobBusyError, get_engine
from app.models import Job, Run
from app.services.artifacts import ArtifactResolutionError
from app.services.audit import append_event
from app.services.params import ParamResolutionError

logger = logging.getLogger(__name__)
MINUTE = timedelta(minutes=1)
TIMEZONES = frozenset(available_timezones())


def next_occurrences(
    expression: str, timezone_name: str, after: datetime, count: int = 1
) -> list[datetime]:
    # Restrict to five calendar fields. Croniter also accepts macros, random
    # values and other extensions that aren't suitable for deterministic runs.
    fields = expression.split()
    if (
        len(expression) > 100
        or len(fields) != 5
        or any(not re.fullmatch(r"[0-9*/,\-]+", field) for field in fields[:3])
        or any(not re.fullmatch(r"[0-9a-zA-Z*/,\-]+", field) for field in fields[3:])
        or any(re.search(r"(?:^|[,/\-])[RHL](?:$|[,/\-])", f, re.I) for f in fields[3:])
    ):
        raise ValueError("Enter a five-field cron expression (minute, hour, day, month, weekday).")
    try:
        if timezone_name not in TIMEZONES:
            raise ZoneInfoNotFoundError(timezone_name)
        zone = ZoneInfo(timezone_name)
    except ZoneInfoNotFoundError as exc:
        raise ValueError("Select a valid IANA time zone.") from exc
    try:
        iterator = croniter(expression, after.astimezone(zone))
        dates = []
        for _ in range(count + 8):
            candidate = iterator.get_next(datetime)
            # A forward DST jump can move a candidate to the first valid
            # wall-clock time. Skip it if it no longer matches the expression.
            if croniter.match(expression, candidate.replace(tzinfo=None)):
                dates.append(candidate)
                if len(dates) == count:
                    return dates
        raise CroniterError("No matching local times")
    except CroniterError as exc:
        raise ValueError("Invalid cron expression or no matching execution dates.") from exc


async def _dispatch(job_id: str, slot: datetime) -> None:
    engine = get_engine()
    digest = hashlib.sha256(f"{job_id}\n{slot.isoformat()}".encode()).hexdigest()
    key = f"schedule:{digest}"

    async with SessionLocal() as session:
        job = await session.get(Job, job_id)
        if not job or not job.schedule_enabled:
            return
        # A change recorded after this minute began takes effect at the next
        # matching minute, even if this tick was delayed by another Job.
        if job.updated_at.replace(tzinfo=timezone.utc) > slot:
            return
        due = next_occurrences(job.schedule, job.schedule_timezone, slot - MINUTE)[0]
        if due.astimezone(timezone.utc) != slot:
            return
        if await session.scalar(select(Run.id).where(Run.idempotency_key == key)):
            return

        try:
            run = await engine.start(
                session, job=job, trigger="schedule", actor="cron", idempotency_key=key
            )
        except (JobBusyError, ArtifactResolutionError, ParamResolutionError) as exc:
            # An IntegrityError inside start can roll back and expire the Job.
            reason = "busy" if isinstance(exc, JobBusyError) else exc.code
            await append_event(
                session, who="cron", kind="job.schedule.skip",
                target=f"{job_id} {slot.isoformat()} ({reason})", src="sched", result="SKIP",
            )
            return
        except IntegrityError:
            await session.rollback()
            if await session.scalar(select(Run.id).where(Run.idempotency_key == key)):
                return
            raise
        run_id = run.id
        try:
            await append_event(
                session, who="cron", kind="job.run", target=f"{job_id} #{run_id}", src="sched"
            )
        except Exception:
            engine.discard_pending_launch(run_id)
            raise
        engine.launch(run_id)


async def run_scheduler(stop: asyncio.Event) -> None:
    # Start with the current minute already observed. A restart never replays
    # missed slots. If processing falls behind, only check the latest minute.
    last_slot = datetime.now(timezone.utc).replace(second=0, microsecond=0)
    while not stop.is_set():
        now = datetime.now(timezone.utc)
        slot = now.replace(second=0, microsecond=0)
        if slot > last_slot:
            last_slot = slot
            try:
                async with SessionLocal() as session:
                    job_ids = (await session.scalars(
                        select(Job.id).where(Job.schedule_enabled.is_(True))
                    )).all()
                for job_id in job_ids:
                    if stop.is_set() or datetime.now(timezone.utc) >= slot + MINUTE:
                        break
                    try:
                        await _dispatch(job_id, slot)
                    except Exception:
                        logger.exception("Scheduled dispatch failed for Job %s", job_id)
            except Exception:
                logger.exception("Could not read scheduled Jobs")
        delay = max(0, (slot + MINUTE - datetime.now(timezone.utc)).total_seconds())
        try:
            await asyncio.wait_for(stop.wait(), timeout=delay)
        except TimeoutError:
            pass
