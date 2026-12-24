from datetime import datetime

import sqlalchemy as sa
from pgvector.sqlalchemy import Vector
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column


class Base(DeclarativeBase):
    id: Mapped[int] = mapped_column(primary_key=True, autoincrement=True)
    created_at: Mapped[datetime] = mapped_column(
        sa.DateTime(timezone=True), server_default=sa.func.now()
    )


def parent(table: str):
    return mapped_column(sa.ForeignKey(f"{table}.id", ondelete="CASCADE"), index=True)


class PushReceipt(Base):
    __tablename__ = "push_receipts"
    fingerprint: Mapped[str] = mapped_column(unique=True)


class Repository(Base):
    __tablename__ = "repositories"
    owner: Mapped[str]
    name: Mapped[str]
    github_url: Mapped[str]
    account_id: Mapped[int] = mapped_column(sa.BigInteger, server_default="0")
    github_id: Mapped[int | None] = mapped_column(sa.BigInteger, index=True)
    private: Mapped[bool] = mapped_column(server_default=sa.false())
    sync_pending: Mapped[bool] = mapped_column(server_default=sa.false())
    expires_at: Mapped[datetime | None] = mapped_column(
        sa.DateTime(timezone=True), index=True
    )
    default_branch: Mapped[str | None]
    active_indexing_run_id: Mapped[int | None]
    __table_args__ = (
        sa.UniqueConstraint("account_id", "owner", "name"),
        sa.UniqueConstraint("account_id", "github_url"),
        sa.ForeignKeyConstraint(
            ["id", "active_indexing_run_id"],
            ["indexing_runs.repository_id", "indexing_runs.id"],
            name="fk_active_run",
            use_alter=True,
        ),
    )


class IndexingRun(Base):
    __tablename__ = "indexing_runs"
    repository_id: Mapped[int] = parent("repositories")
    commit_sha: Mapped[str | None]
    status: Mapped[str] = mapped_column(server_default="QUEUED")
    total_files: Mapped[int] = mapped_column(server_default="0")
    processed_files: Mapped[int] = mapped_column(server_default="0")
    total_chunks: Mapped[int] = mapped_column(server_default="0")
    model_version: Mapped[str | None]
    parser_version: Mapped[str | None]
    graph_ready: Mapped[bool] = mapped_column(server_default=sa.false())
    changes: Mapped[dict | None] = mapped_column(sa.JSON)
    error_message: Mapped[str | None]
    started_at: Mapped[datetime | None] = mapped_column(sa.DateTime(timezone=True))
    completed_at: Mapped[datetime | None] = mapped_column(sa.DateTime(timezone=True))
    __table_args__ = (
        sa.UniqueConstraint("repository_id", "id"),
        sa.CheckConstraint(
            "processed_files BETWEEN 0 AND total_files AND total_chunks >= 0"
        ),
        sa.CheckConstraint(
            "status IN ('QUEUED','FETCHING','FETCHED','PARSING','PARSED','EMBEDDING','READY','FAILED')"
        ),
    )


class File(Base):
    __tablename__ = "files"
    indexing_run_id: Mapped[int] = parent("indexing_runs")
    path: Mapped[str]
    language: Mapped[str]
    content_hash: Mapped[str]
    line_count: Mapped[int]
    content: Mapped[str]
    path_terms = mapped_column(
        sa.dialects.postgresql.TSVECTOR,
        sa.Computed("repomind_terms(path)", persisted=True),
    )
    __table_args__ = (
        sa.UniqueConstraint("indexing_run_id", "path"),
        sa.Index("ix_path_terms", "path_terms", postgresql_using="gin"),
    )


class Dependency(Base):
    __tablename__ = "dependencies"
    source_id: Mapped[int] = mapped_column(
        sa.ForeignKey("files.id", ondelete="CASCADE")
    )
    target_id: Mapped[int] = parent("files")
    __table_args__ = (sa.UniqueConstraint("source_id", "target_id"),)


class CodeChunk(Base):
    __tablename__ = "code_chunks"
    file_id: Mapped[int] = parent("files")
    symbol_name: Mapped[str | None]
    symbol_type: Mapped[str]
    start_line: Mapped[int]
    end_line: Mapped[int]
    content: Mapped[str]
    content_hash: Mapped[str]
    start_char: Mapped[int | None]
    token_count: Mapped[int | None]
    embedding = mapped_column(Vector(384), nullable=True)
    code_terms = mapped_column(
        sa.dialects.postgresql.TSVECTOR,
        sa.Computed(
            "repomind_terms(coalesce(symbol_name, '') || ' ' || content)",
            persisted=True,
        ),
    )
    search_vector = mapped_column(
        sa.dialects.postgresql.TSVECTOR,
        sa.Computed(
            "to_tsvector('simple', coalesce(symbol_name, '') || ' ' || content)",
            persisted=True,
        ),
    )
    __table_args__ = (
        sa.Index("ix_code_terms", "code_terms", postgresql_using="gin"),
        sa.CheckConstraint("start_line > 0 AND end_line >= start_line"),
        sa.CheckConstraint(
            "start_char >= 0 AND token_count BETWEEN 1 AND 512",
            name="valid_chunk_bounds",
        ),
    )


class Conversation(Base):
    __tablename__ = "conversations"
    repository_id: Mapped[int] = parent("repositories")
    title: Mapped[str]


class Message(Base):
    status: Mapped[str] = mapped_column(server_default="complete")
    __tablename__ = "messages"
    conversation_id: Mapped[int] = parent("conversations")
    role: Mapped[str]
    content: Mapped[str]
    model: Mapped[str | None]
    latency_ms: Mapped[int | None]
    token_count: Mapped[int | None]


class Citation(Base):
    source_id: Mapped[int | None]
    __tablename__ = "citations"
    message_id: Mapped[int] = parent("messages")
    chunk_id: Mapped[int] = parent("code_chunks")
    commit_sha: Mapped[str]
    file_path: Mapped[str]
    start_line: Mapped[int]
    end_line: Mapped[int]


class Feedback(Base):
    __tablename__ = "feedback"
    message_id: Mapped[int] = parent("messages")
    rating: Mapped[int]
    comment: Mapped[str | None]
    __table_args__ = (sa.CheckConstraint("rating IN (-1, 1)"),)
