import logging
from dataclasses import asdict
from datetime import UTC, datetime

import httpx
from rq import Queue
from rq.serializers import JSONSerializer
from sqlalchemy import delete, insert, update
from sqlalchemy.orm import Session

from .chunking import chunk_file
from .database import engine, queue, settings
from .embeddings import publish
from .github import GitHub, ImportFailure
from .models import CodeChunk, File, IndexingRun, Repository

QUEUE_NAME = "repomind-imports"
TIMEOUT = 1800
imports = Queue(QUEUE_NAME, connection=queue, serializer=JSONSerializer)
log = logging.getLogger(__name__)


def discard_failed_run(db: Session, run_id: int, message: str):
    failed = db.scalar(
        update(IndexingRun)
        .where(
            IndexingRun.id == run_id,
            IndexingRun.status.in_(["QUEUED", "FETCHING", "PARSING", "EMBEDDING"]),
        )
        .values(status="FAILED", error_message=message, completed_at=datetime.now(UTC))
        .returning(IndexingRun.id)
    )
    if failed is not None:
        # Only unpublished imports reach this branch. Chunks cascade with files.
        db.execute(delete(File).where(File.indexing_run_id == failed))


def fail(db: Session, run_id: int, message: str):
    db.rollback()
    discard_failed_run(db, run_id, message)
    db.commit()


def download(db: Session, run_id: int, client: httpx.Client):
    run = db.get(IndexingRun, run_id, with_for_update=True)
    if not run or run.status != "QUEUED":
        return
    repo = db.get(Repository, run.repository_id)
    github = GitHub(client, repo.owner, repo.name)
    run.status = "FETCHING"
    run.started_at = datetime.now(UTC)
    db.commit()
    repo.default_branch, run.commit_sha, root = github.snapshot()
    db.commit()
    entries = github.entries(root)
    run.total_files = len(entries)
    db.commit()
    files = []
    for i, entry in enumerate(entries, 1):
        result = github.content(entry)
        if result is not None:
            content, digest = result
            files.append(
                File(
                    indexing_run_id=run_id,
                    path=entry.path,
                    language="python"
                    if entry.path.lower().endswith(".py")
                    else "markdown",
                    content=content,
                    content_hash=digest,
                    line_count=len(content.splitlines()),
                )
            )
        # Persist progress independently of the bounded, unpublished file set.
        run.processed_files = i
        db.commit()
    if not files:
        raise ImportFailure("No readable, eligible text files were found.")
    run.status = "PARSING"
    db.commit()
    db.add_all(files)
    db.flush()
    parse_snapshot(db, run, files)
    run.status = "EMBEDDING"
    run.completed_at = None
    db.commit()
    publish(db, run)
    db.commit()


def parse_snapshot(db: Session, run: IndexingRun, files: list[File]):
    """Publish the snapshot and all its chunks in a single transaction."""
    count = 0
    for source in files:
        chunks = chunk_file(source.path, source.language, source.content)
        if chunks:
            db.execute(
                insert(CodeChunk), [{"file_id": source.id, **asdict(c)} for c in chunks]
            )
            count += len(chunks)
    run.total_chunks = count
    run.status = "PARSED"
    run.completed_at = datetime.now(UTC)


def ingest(run_id: int):
    headers = {"Accept": "application/vnd.github+json", "User-Agent": "RepoMind"}
    if settings.github_token:
        headers["Authorization"] = "Bearer " + settings.github_token
    with (
        Session(engine, expire_on_commit=False) as db,
        httpx.Client(headers=headers, timeout=15) as client,
    ):
        try:
            download(db, run_id, client)
        except ImportFailure as exc:
            fail(db, run_id, str(exc))
        except Exception as exc:  # noqa: BLE001 - isolate worker failures without exposing input
            log.error("Import %s failed: %s", run_id, type(exc).__name__)
            fail(db, run_id, "Import interrupted. Check the worker and retry.")
