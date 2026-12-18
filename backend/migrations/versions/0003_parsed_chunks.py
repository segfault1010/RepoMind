"""Separate parsed snapshots from searchable indexes; preserve Phase 2 rows."""

import sqlalchemy as sa
from alembic import op

revision = "0003"
down_revision = "0002"
CHECK = "indexing_runs_status_check"


def statuses(parsed):
    values = "'QUEUED','FETCHING','FETCHED','PARSING','EMBEDDING','READY','FAILED'"
    if parsed:
        values += ",'PARSED'"
    op.drop_constraint(CHECK, "indexing_runs", type_="check")
    op.create_check_constraint(CHECK, "indexing_runs", f"status IN ({values})")


def upgrade():
    statuses(True)
    op.add_column("code_chunks", sa.Column("start_char", sa.Integer()))
    op.add_column("code_chunks", sa.Column("token_count", sa.Integer()))
    op.create_check_constraint(
        "valid_chunk_bounds",
        "code_chunks",
        "start_char >= 0 AND token_count BETWEEN 1 AND 512",
    )


def downgrade():
    op.execute("UPDATE indexing_runs SET status='FETCHED' WHERE status='PARSED'")
    statuses(False)
    op.drop_constraint("valid_chunk_bounds", "code_chunks", type_="check")
    op.drop_column("code_chunks", "token_count")
    op.drop_column("code_chunks", "start_char")
