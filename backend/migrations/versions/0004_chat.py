"""Preserve turn completion and prompt-local citation numbers."""

import sqlalchemy as sa
from alembic import op

revision = "0004"
down_revision = "0003"


def upgrade():
    op.add_column(
        "messages",
        sa.Column("status", sa.String(), nullable=False, server_default="complete"),
    )
    op.add_column("citations", sa.Column("source_id", sa.Integer()))


def downgrade():
    op.drop_column("citations", "source_id")
    op.drop_column("messages", "status")
