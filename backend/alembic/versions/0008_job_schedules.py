"""Add opt-in Job schedules with an explicit time zone."""

import sqlalchemy as sa
from alembic import op

revision = "0008"
down_revision = "0007"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "jobs", sa.Column("schedule_enabled", sa.Boolean(), nullable=False, server_default="0")
    )
    op.add_column(
        "jobs",
        sa.Column("schedule_timezone", sa.String(100), nullable=False, server_default="UTC"),
    )


def downgrade() -> None:
    op.drop_column("jobs", "schedule_timezone")
    op.drop_column("jobs", "schedule_enabled")
