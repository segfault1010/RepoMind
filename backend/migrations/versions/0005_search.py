"""Index normalized programming identifiers and paths on existing snapshots."""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import TSVECTOR

revision = "0005"
down_revision = "0004"


def upgrade():
    op.execute(r"""
    CREATE FUNCTION repomind_terms(value text) RETURNS tsvector
    LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
      SELECT to_tsvector('simple', regexp_replace(
        regexp_replace(regexp_replace(value, '([A-Z])([A-Z][a-z])', '\1 \2', 'g'),
          '([a-z0-9])([A-Z])', '\1 \2', 'g'),
          '[^[:alnum:]]+', ' ', 'g'))
    $$""")
    for table, column, expression in [
        ("files", "path_terms", "repomind_terms(path)"),
        (
            "code_chunks",
            "code_terms",
            "repomind_terms(coalesce(symbol_name, '') || ' ' || content)",
        ),
    ]:
        op.add_column(
            table, sa.Column(column, TSVECTOR, sa.Computed(expression, persisted=True))
        )
        op.create_index("ix_" + column, table, [column], postgresql_using="gin")


def downgrade():
    op.drop_column("code_chunks", "code_terms")
    op.drop_column("files", "path_terms")
    op.execute("DROP FUNCTION repomind_terms(text)")
