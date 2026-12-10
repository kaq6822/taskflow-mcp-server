from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field


class StepSpec(BaseModel):
    id: str
    cmd: list[str]
    timeout: int = 60
    on_failure: Literal["STOP", "CONTINUE", "RETRY", "ROLLBACK"] = "STOP"
    deps: list[str] = Field(default_factory=list)
    env: dict[str, str] = Field(default_factory=dict)
    cwd: str | None = None
    success_contains: list[str] = Field(default_factory=list)
    failure_contains: list[str] = Field(default_factory=list)


class ConsumesArtifact(BaseModel):
    """One artifact a Job consumes.

    `alias` is what steps see: `ARTIFACT_<ALIAS>_PATH` and friends. It is kept
    separate from `name` so renaming an artifact does not break deploy scripts,
    and so names containing `.`/`-` cannot collide on the same env key.
    """

    alias: str
    name: str


class JobParam(BaseModel):
    """One value a caller may supply when triggering a run.

    Steps receive it as `PARAM_<NAME>`. `default=None` makes the parameter
    required; `pattern` is matched against the whole value.
    """

    name: str
    default: str | None = None
    pattern: str | None = None


class JobCreate(BaseModel):
    id: str
    name: str
    description: str = ""
    owner: str
    tags: list[str] = Field(default_factory=list)
    schedule: str = "manual"
    schedule_enabled: bool = False
    schedule_timezone: str = "UTC"
    timeout: int = 600
    concurrency: int = 1
    on_failure: Literal["STOP", "CONTINUE", "RETRY", "ROLLBACK"] = "STOP"
    consumes_artifacts: list[ConsumesArtifact] = Field(default_factory=list)
    params: list[JobParam] = Field(default_factory=list)
    steps: list[StepSpec]


class JobUpdate(BaseModel):
    name: str | None = None
    description: str | None = None
    owner: str | None = None
    tags: list[str] | None = None
    schedule: str | None = None
    schedule_enabled: bool | None = None
    schedule_timezone: str | None = None
    timeout: int | None = None
    concurrency: int | None = None
    on_failure: Literal["STOP", "CONTINUE", "RETRY", "ROLLBACK"] | None = None
    consumes_artifacts: list[ConsumesArtifact] | None = None
    params: list[JobParam] | None = None
    steps: list[StepSpec] | None = None


class JobOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    name: str
    description: str
    owner: str
    tags: list[str]
    schedule: str
    schedule_enabled: bool
    schedule_timezone: str
    timeout: int
    concurrency: int
    on_failure: str
    consumes_artifacts: list[dict[str, Any]]
    params: list[dict[str, Any]] = Field(default_factory=list)
    steps: list[dict[str, Any]]
    created_at: datetime
    updated_at: datetime


class RunStepOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    step_id: str
    state: str
    elapsed_sec: float
    started_at: datetime | None
    finished_at: datetime | None
    exit_code: int | None


class RunOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    job_id: str
    status: str
    trigger: str
    actor: str
    started_at: datetime
    finished_at: datetime | None
    duration_sec: float
    order: list[str]
    artifact_refs: dict[str, Any] = Field(default_factory=dict)
    params: dict[str, str] = Field(default_factory=dict)
    outputs: dict[str, str] = Field(default_factory=dict)
    failed_step: str | None
    err_message: str | None
    steps: list[RunStepOut] = Field(default_factory=list)


class RunCreate(BaseModel):
    trigger: Literal["manual", "schedule", "mcp"] = "manual"
    actor: str = "web"
    # {alias: "uploads://<name>@<version|latest>"} — partial maps are fine;
    # any alias the Job declares but the caller omits defaults to `@latest`.
    artifact_refs: dict[str, str] = Field(default_factory=dict)
    # {name: value} for the Job's declared params; omitted ones use their
    # default. Typed `Any` so a non-string answers INVALID_PARAM like the MCP
    # path does, instead of a bare 422.
    params: dict[str, Any] = Field(default_factory=dict)
    idempotency_key: str | None = None


class AgentRunResult(BaseModel):
    """MCP Agent 응답 스키마 — docs/02 §10.4"""

    run_id: int
    job_id: str
    status: Literal["SUCCESS", "FAILED", "TIMEOUT", "RUNNING"]
    started_at: datetime
    finished_at: datetime | None
    duration_sec: float
    artifact_refs: dict[str, Any] = Field(default_factory=dict)
    steps: list[dict[str, Any]]
    failed_step: str | None
    err_message: str | None
    logs_uri: str
    audit_event_ids: list[int] = Field(default_factory=list)
    degraded_to: str | None = None


class ArtifactOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    name: str
    version: str
    ext: str
    size_bytes: int
    sha256: str
    uploader: str
    uploaded_at: datetime
    latest: bool
    status: str
    consumers: list[str]


class AuditOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    at: datetime
    who: str
    kind: str
    target: str
    src: str
    ip: str
    result: str


class KeyOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    label: str
    key_prefix: str
    key_suffix: str
    scopes: list[str]
    created: datetime
    expires: datetime | None
    last_used: datetime | None
    rate_limit: str
    state: str


class KeyCreate(BaseModel):
    label: str
    scopes: list[str]
    # None = 만료 없음(무제한)
    expires_days: int | None = Field(default=90, ge=1, le=36500)
    rate_limit: Literal["10/min", "30/min", "60/min"] = "30/min"


class KeyIssued(KeyOut):
    plaintext: str
