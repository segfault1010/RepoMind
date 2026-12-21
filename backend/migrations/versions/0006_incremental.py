"""Version the parser and record synchronization results."""

import sqlalchemy as sa
from alembic import op

revision = "0006"
down_revision = "0005"


def upgrade():
    op.add_column("indexing_runs", sa.Column("parser_version", sa.String()))
    op.add_column("indexing_runs", sa.Column("changes", sa.JSON()))
    # Existing production snapshots use the Phase 3 parser and Phase 4 input.
    op.execute(
        "UPDATE indexing_runs SET parser_version = 'ast-v1' WHERE status IN ('READY','PARSED')"
    )


def downgrade():
    op.drop_column("indexing_runs", "changes")
    op.drop_column("indexing_runs", "parser_version")
