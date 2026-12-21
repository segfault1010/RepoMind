"""Reuse immutable source and vector data only from the active repository run."""

import hashlib
from collections import defaultdict

from sqlalchemy import func, insert, select, update
from sqlalchemy.orm import aliased

from . import chunking, embeddings
from .models import CodeChunk, File


def compatible(previous):
    return (
        previous is not None
        and previous.model_version == embeddings.MODEL
        and previous.parser_version == chunking.PARSER_VERSION
    )


def blob_id(content):
    # GitHub tree entries use Git blob IDs, while our content hashes are SHA-256.
    raw = content.encode()
    return hashlib.sha1(
        f"blob {len(raw)}\0".encode() + raw, usedforsecurity=False
    ).hexdigest()


def changes(old, files, rename_hints):
    current = {f.path: f.content_hash for f in files}
    removed = defaultdict(list)
    for path in sorted(old.keys() - current.keys()):
        removed[old[path].content_hash].append(path)
    added = set()
    renamed = modified = unchanged = 0
    for path, digest in current.items():
        if path in old:
            if old[path].content_hash == digest:
                unchanged += 1
            else:
                modified += 1
        elif removed[digest]:
            removed[digest].pop()
            renamed += 1
        else:
            added.add(path)
    deleted = {path for paths in removed.values() for path in paths}
    if deleted and added:
        for source, target in rename_hints():
            if source in deleted and target in added:
                deleted.remove(source)
                added.remove(target)
                renamed += 1
    return {
        "added": len(added),
        "renamed": renamed,
        "modified": modified,
        "unchanged": unchanged,
        "deleted": len(deleted),
    }


def copy_unchanged(db, previous_id, run_id):
    """Copy unchanged chunks in one statement, preserving independent IDs."""
    prior = aliased(File)
    columns = (
        "symbol_type",
        "symbol_name",
        "start_line",
        "end_line",
        "start_char",
        "content",
        "content_hash",
        "token_count",
        "embedding",
    )
    rows = (
        select(File.id, *(getattr(CodeChunk, k) for k in columns))
        .select_from(CodeChunk)
        .join(prior, prior.id == CodeChunk.file_id)
        .join(
            File,
            (File.path == prior.path)
            & (File.language == prior.language)
            & (File.content_hash == prior.content_hash),
        )
        .where(prior.indexing_run_id == previous_id, File.indexing_run_id == run_id)
        .order_by(CodeChunk.id)
    )
    db.execute(insert(CodeChunk.__table__).from_select(["file_id", *columns], rows))
    return db.scalar(
        select(func.count())
        .select_from(CodeChunk)
        .join(File)
        .where(File.indexing_run_id == run_id)
    )


def reuse_modified(db, previous_id, run_id):
    """Line offsets may change. Every component of embedding_text must match."""
    prior = aliased(File)
    cached = aliased(CodeChunk)
    db.execute(
        update(CodeChunk.__table__)
        .where(
            File.indexing_run_id == run_id,
            CodeChunk.file_id == File.id,
            CodeChunk.embedding.is_(None),
            prior.indexing_run_id == previous_id,
            prior.path == File.path,
            prior.language == File.language,
            cached.file_id == prior.id,
            cached.content_hash == CodeChunk.content_hash,
            cached.symbol_type == CodeChunk.symbol_type,
            cached.symbol_name.is_not_distinct_from(CodeChunk.symbol_name),
            cached.content == CodeChunk.content,
        )
        .values(embedding=cached.embedding)
    )
