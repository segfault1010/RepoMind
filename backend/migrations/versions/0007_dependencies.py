"""Persist directed file imports and distinguish empty graphs from legacy runs."""

import sqlalchemy as sa
from alembic import op

revision = "0007"
down_revision = "0006"


def upgrade():
    op.add_column(
        "indexing_runs",
        sa.Column(
            "graph_ready", sa.Boolean(), nullable=False, server_default=sa.false()
        ),
    )
    op.create_table(
        "dependencies",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.func.now(),
            nullable=False,
        ),
        sa.Column(
            "source_id",
            sa.Integer(),
            sa.ForeignKey("files.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column(
            "target_id",
            sa.Integer(),
            sa.ForeignKey("files.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.UniqueConstraint("source_id", "target_id"),
    )
    op.create_index("ix_dependencies_target_id", "dependencies", ["target_id"])


def downgrade():
    op.drop_table("dependencies")
    op.drop_column("indexing_runs", "graph_ready")
