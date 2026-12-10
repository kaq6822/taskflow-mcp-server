from __future__ import annotations

from datetime import datetime, timezone

from sqlalchemy import (
    JSON,
    Boolean,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
    text,
)
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, relationship


def utcnow() -> datetime:
    """Naive UTC. SQLite's DateTime adapter can lose tzinfo on round-trip, which
    breaks the audit hash-chain reproducibility. We normalise to tz-naive UTC
    everywhere so write/read produce identical isoformat()."""
    return datetime.now(timezone.utc).replace(tzinfo=None)


class Base(DeclarativeBase):
    pass


class Job(Base):
    __tablename__ = "jobs"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    name: Mapped[str] = mapped_column(String(200))
    description: Mapped[str] = mapped_column(Text, default="")
    owner: Mapped[str] = mapped_column(String(100))
    tags: Mapped[list[str]] = mapped_column(JSON, default=list)
    schedule: Mapped[str] = mapped_column(String(100), default="manual")
    schedule_enabled: Mapped[bool] = mapped_column(Boolean, default=False, server_default="0")
    schedule_timezone: Mapped[str] = mapped_column(String(100), default="UTC", server_default="UTC")
    timeout: Mapped[int] = mapped_column(Integer, default=600)
    concurrency: Mapped[int] = mapped_column(Integer, default=1)
    on_failure: Mapped[str] = mapped_column(String(20), default="STOP")
    # [{"alias": "jar", "name": "myapp"}, …] — alias is the env-var fragment
    # each step sees as ARTIFACT_<ALIAS>_PATH.
    consumes_artifacts: Mapped[list[dict]] = mapped_column(JSON, default=list)
    # [{"name": "branch", "default": "dev", "pattern": "…"}, …] — trigger-time
    # values each step sees as PARAM_<NAME>. A null default makes it required.
    params: Mapped[list[dict]] = mapped_column(JSON, default=list)
    steps: Mapped[list[dict]] = mapped_column(JSON, default=list)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, onupdate=utcnow
    )

    runs: Mapped[list[Run]] = relationship(back_populates="job", cascade="all,delete-orphan")


# A job has at most one run in progress. The partial unique index makes a second
# RUNNING row for the same job fail at insert, however two triggers interleave —
# and it still holds if two processes are ever pointed at the same database.
RUNNING_RUN_INDEX = "uq_runs_job_running"
_RUNNING = text("status = 'RUNNING'")


class Run(Base):
    __tablename__ = "runs"
    __table_args__ = (
        Index(
            RUNNING_RUN_INDEX,
            "job_id",
            unique=True,
            sqlite_where=_RUNNING,
            postgresql_where=_RUNNING,
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    job_id: Mapped[str] = mapped_column(ForeignKey("jobs.id"))
    status: Mapped[str] = mapped_column(String(20), default="RUNNING")
    trigger: Mapped[str] = mapped_column(String(20), default="manual")
    actor: Mapped[str] = mapped_column(String(100))
    started_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    duration_sec: Mapped[float] = mapped_column(default=0.0)
    order: Mapped[list[str]] = mapped_column(JSON, default=list)
    # {"jar": {"ref": "uploads://myapp@v1.2.4", "sha256": "a9f3…"}, …}
    # Pinned at run start: `@latest` is resolved once and the concrete version
    # recorded, so an audit months later can still tell what was deployed.
    artifact_refs: Mapped[dict] = mapped_column(JSON, default=dict)
    # {"branch": "feature/x", …} — every declared param with its resolved
    # value (defaults filled in), so the record shows what the run actually used.
    params: Mapped[dict] = mapped_column(JSON, default=dict)
    # {"commit": "9535057…", …} — values steps published with `::output k=v`
    # (see services/outputs.py), e.g. which commit a deploy actually shipped.
    outputs: Mapped[dict] = mapped_column(JSON, default=dict)
    failed_step: Mapped[str | None] = mapped_column(String(100), nullable=True)
    err_message: Mapped[str | None] = mapped_column(Text, nullable=True)
    idempotency_key: Mapped[str | None] = mapped_column(String(100), nullable=True, unique=True)

    job: Mapped[Job] = relationship(back_populates="runs")
    steps: Mapped[list[RunStep]] = relationship(
        back_populates="run", cascade="all,delete-orphan", order_by="RunStep.id"
    )


class RunStep(Base):
    __tablename__ = "run_steps"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    run_id: Mapped[int] = mapped_column(ForeignKey("runs.id"))
    step_id: Mapped[str] = mapped_column(String(100))
    state: Mapped[str] = mapped_column(String(20), default="PENDING")
    elapsed_sec: Mapped[float] = mapped_column(default=0.0)
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    logs_path: Mapped[str | None] = mapped_column(String(400), nullable=True)
    exit_code: Mapped[int | None] = mapped_column(Integer, nullable=True)

    run: Mapped[Run] = relationship(back_populates="steps")


class Artifact(Base):
    __tablename__ = "artifacts"
    __table_args__ = (UniqueConstraint("name", "version", name="uq_artifact_name_version"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    name: Mapped[str] = mapped_column(String(200))
    version: Mapped[str] = mapped_column(String(100))
    ext: Mapped[str] = mapped_column(String(20))
    size_bytes: Mapped[int] = mapped_column(Integer)
    sha256: Mapped[str] = mapped_column(String(100))
    uploader: Mapped[str] = mapped_column(String(100))
    uploaded_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    latest: Mapped[bool] = mapped_column(Boolean, default=True)
    status: Mapped[str] = mapped_column(String(20), default="SCANNING")
    blob_path: Mapped[str] = mapped_column(String(400))
    consumers: Mapped[list[str]] = mapped_column(JSON, default=list)


class AuditEvent(Base):
    __tablename__ = "audit"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    who: Mapped[str] = mapped_column(String(200))
    kind: Mapped[str] = mapped_column(String(50))
    target: Mapped[str] = mapped_column(String(400), default="")
    src: Mapped[str] = mapped_column(String(20))  # web | mcp | api | sched
    ip: Mapped[str] = mapped_column(String(64), default="")
    result: Mapped[str] = mapped_column(String(10))  # OK | DENY | FAIL
    prev_hash: Mapped[str] = mapped_column(String(100), default="")
    content_hash: Mapped[str] = mapped_column(String(100), default="")


class Key(Base):
    __tablename__ = "keys"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    label: Mapped[str] = mapped_column(String(200))
    key_hash: Mapped[str] = mapped_column(String(200))
    key_prefix: Mapped[str] = mapped_column(String(50))
    key_suffix: Mapped[str] = mapped_column(String(20))
    scopes: Mapped[list[str]] = mapped_column(JSON, default=list)
    created: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    expires: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    last_used: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    rate_limit: Mapped[str] = mapped_column(String(20), default="30/min")
    state: Mapped[str] = mapped_column(String(20), default="ACTIVE")


class Session(Base):
    """Legacy bootstrap token table retained for existing databases."""

    __tablename__ = "sessions"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    token_hash: Mapped[str] = mapped_column(String(200))
    label: Mapped[str] = mapped_column(String(100), default="admin")
    created: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    last_used: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class User(Base):
    __tablename__ = "users"

    username: Mapped[str] = mapped_column(String(64), primary_key=True)
    password_hash: Mapped[str] = mapped_column(String(200))
    role: Mapped[str] = mapped_column(String(20))
    active: Mapped[bool] = mapped_column(Boolean, default=True)
    session_version: Mapped[str] = mapped_column(String(64))


class UserSession(Base):
    __tablename__ = "user_sessions"

    token_hash: Mapped[str] = mapped_column(String(64), primary_key=True)
    username: Mapped[str] = mapped_column(ForeignKey("users.username"), index=True)
    version: Mapped[str] = mapped_column(String(64))
    expires: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)
