"""Allow queued imports before GitHub resolves the branch and commit."""

from alembic import op

revision = "0002"
down_revision = "0001"


def upgrade():
    op.alter_column("repositories", "default_branch", nullable=True)
    op.alter_column("indexing_runs", "commit_sha", nullable=True)


def downgrade():
    # Refuse to invent a revision for unresolved jobs.
    op.alter_column("indexing_runs", "commit_sha", nullable=False)
    op.alter_column("repositories", "default_branch", nullable=False)
