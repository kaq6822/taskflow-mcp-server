from __future__ import annotations

from datetime import datetime, timedelta, timezone

from httpx import ASGITransport, AsyncClient
from sqlalchemy import select

from app.db import get_session
from app.engine.run_engine import RunEngine
from app.main import app
from app.models import AuditEvent, Job, Run
from app.services import schedules


async def test_schedule_is_opt_in_and_validated_on_save(session):
    async def override_session():
        yield session

    app.dependency_overrides[get_session] = override_session
    try:
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://127.0.0.1"
        ) as client:
            created = await client.post(
                "/api/jobs",
                json={
                    "id": "scheduled",
                    "name": "Scheduled",
                    "owner": "ops",
                    "steps": [{"id": "example", "cmd": ["echo", "ok"]}],
                    "schedule": "0 9 * * MON",
                },
            )
            assert created.status_code == 201
            assert created.json()["schedule_enabled"] is False
            assert created.json()["schedule"] == "0 9 * * MON"

            url = "/api/jobs/scheduled"
            for invalid in (
                {"schedule": "0 9 * * * *"},
                {"schedule": "0 9 31 2 *"},
                {"schedule_timezone": "Invalid/Zone"},
                {"params": [{"name": "branch"}]},
            ):
                bad = await client.patch(url, json={"schedule_enabled": True, **invalid})
                assert bad.status_code == 400, bad.text
            assert (await client.get(url)).json()["schedule_enabled"] is False

            enabled = await client.patch(
                url, json={"schedule_enabled": True, "schedule_timezone": "Asia/Seoul"}
            )
            assert enabled.status_code == 200
            assert enabled.json()["schedule_enabled"] is True
            assert (await client.patch(url, json={"params": [{"name": "branch"}]})).status_code == 400

            preview = await client.get(
                "/api/jobs/schedule/preview",
                params={"schedule": "0 9 * * MON", "zone": "Asia/Seoul"},
            )
            assert preview.status_code == 200
            times = [datetime.fromisoformat(value) for value in preview.json()]
            assert len(times) == 3
            assert all(time.weekday() == 0 and time.hour == 9 for time in times)
            assert all(time.utcoffset() == timedelta(hours=9) for time in times)
    finally:
        app.dependency_overrides.pop(get_session, None)


async def test_slot_dispatch_is_idempotent_and_busy_slot_is_audited(session, monkeypatch):
    engine = RunEngine()
    launched = []
    monkeypatch.setattr(engine, "launch", launched.append)
    monkeypatch.setattr(schedules, "get_engine", lambda: engine)

    slot = datetime(2026, 12, 14, tzinfo=timezone.utc)  # Monday 09:00 in Seoul
    job = Job(
        id="test-cron",
        name="Test Cron",
        owner="ops",
        schedule="0 9 * * MON",
        schedule_enabled=False,
        schedule_timezone="Asia/Seoul",
        params=[{"name": "branch", "default": "stable"}],
        steps=[{"id": "greet", "cmd": ["echo", "ok"], "deps": []}],
        updated_at=(slot - timedelta(days=1)).replace(tzinfo=None),
    )
    session.add(job)
    await session.commit()
    await schedules._dispatch(job.id, slot)
    assert not launched

    job.schedule_enabled = True
    job.updated_at -= timedelta(days=1)
    await session.commit()
    await schedules._dispatch(job.id, slot - timedelta(minutes=1))
    assert not launched

    await schedules._dispatch(job.id, slot)
    await schedules._dispatch(job.id, slot)
    await schedules._dispatch(job.id, slot + timedelta(days=7))

    run = (await session.scalars(select(Run))).one()
    assert launched == [run.id]
    assert (run.trigger, run.actor, run.params) == ("schedule", "cron", {"branch": "stable"})
    skipped = (await session.scalars(
        select(AuditEvent).where(AuditEvent.kind == "job.schedule.skip")
    )).one()
    assert skipped.result == "SKIP"
    assert skipped.target.endswith("(busy)")



def test_preview_skips_nonexistent_wall_time_and_preserves_repeated_slots():
    zone = "America/New_York"
    before_spring = datetime(2026, 3, 8, tzinfo=timezone.utc)
    after_jump = schedules.next_occurrences("30 2 * * *", zone, before_spring)[0]
    assert (after_jump.day, after_jump.hour, after_jump.minute) == (9, 2, 30)

    before_fall = datetime(2026, 11, 1, tzinfo=timezone.utc)
    repeated = schedules.next_occurrences("30 1 * * *", zone, before_fall, count=2)
    assert [date.hour for date in repeated] == [1, 1]
    assert repeated[1].timestamp() - repeated[0].timestamp() == 3600
    for date in repeated:
        slot = date.astimezone(timezone.utc)
        due = schedules.next_occurrences("30 1 * * *", zone, slot - timedelta(minutes=1))[0]
        assert due.astimezone(timezone.utc) == slot
