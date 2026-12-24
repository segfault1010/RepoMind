"""Scope repositories by immutable GitHub user ID. Zero is the local workspace."""

import sqlalchemy as sa
from alembic import op

revision = "0008"
down_revision = "0007"


def upgrade():
    op.create_table(
        "push_receipts",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.func.now(),
        ),
        sa.Column("fingerprint", sa.String(), nullable=False, unique=True),
    )
    op.add_column(
        "repositories",
        sa.Column("account_id", sa.BigInteger(), nullable=False, server_default="0"),
    )
    op.add_column("repositories", sa.Column("github_id", sa.BigInteger()))
    for name in ("private", "sync_pending"):
        op.add_column(
            "repositories",
            sa.Column(name, sa.Boolean(), nullable=False, server_default=sa.false()),
        )
    op.add_column("repositories", sa.Column("expires_at", sa.DateTime(timezone=True)))
    for name in ("github_id", "expires_at"):
        op.create_index(f"ix_repositories_{name}", "repositories", [name])
    for columns in (["owner", "name"], ["github_url"]):
        op.drop_constraint(
            "repositories_" + "_".join(columns) + "_key", "repositories", type_="unique"
        )
        op.create_unique_constraint(None, "repositories", ["account_id", *columns])


def downgrade():
    # An old server has no access checks and would expose these snapshots.
    if op.get_bind().scalar(
        sa.text("SELECT EXISTS (SELECT 1 FROM repositories WHERE account_id <> 0)")
    ):
        raise RuntimeError("Remove authenticated workspaces before downgrading.")
    for columns in (["owner", "name"], ["github_url"]):
        op.drop_constraint(
            "repositories_account_id_" + "_".join(columns) + "_key",
            "repositories",
            type_="unique",
        )
        op.create_unique_constraint(None, "repositories", columns)
    op.drop_table("push_receipts")
    for name in ("expires_at", "sync_pending", "private", "github_id", "account_id"):
        op.drop_column("repositories", name)
