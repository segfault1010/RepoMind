import logging
from dataclasses import asdict
from datetime import UTC, datetime

import httpx
from rq import Queue
from rq.serializers import JSONSerializer
from sqlalchemy import delete, insert, select, update
from sqlalchemy.orm import Session

from . import chunking, incremental
from .auth import load_account
from .chunking import chunk_file
from .database import engine, queue, settings
from .dependencies import store_graph
from .embeddings import publish
from .github import GitHub, ImportFailure
from .models import CodeChunk, File, IndexingRun, Repository

QUEUE_NAME = "repomind-imports"
TIMEOUT = 1800
imports = Queue(QUEUE_NAME, connection=queue, serializer=JSONSerializer)
urgent = Queue(QUEUE_NAME + "-high", connection=queue, serializer=JSONSerializer)
QUEUES = (urgent, imports)
PENDING = ("QUEUED", "FETCHING", "PARSING", "EMBEDDING")
log = logging.getLogger(__name__)


def discard_failed_run(db: Session, run_id: int, message: str):
    failed = db.scalar(
        update(IndexingRun)
        .where(
            IndexingRun.id == run_id,
            IndexingRun.status.in_(PENDING),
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
    # A duplicate must not lock a run already close to publication (NOWAIT).
    run = db.scalar(
        select(IndexingRun)
        .where(IndexingRun.id == run_id, IndexingRun.status == "QUEUED")
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if run is None:
        return
    repo = db.get(Repository, run.repository_id)
    if repo.account_id:
        account = load_account(repo.account_id)
        if not account or not repo.github_id:
            raise ImportFailure("Sign in again to index this repository.")
        client.headers["Authorization"] = "Bearer " + account.token
    github = GitHub(client, repo.owner, repo.name)
    run.status = "FETCHING"
    run.started_at = datetime.now(UTC)
    db.commit()
    branch, commit, root = github.snapshot(repo.github_id if repo.account_id else None)
    if repo.account_id:
        repo.private = github.private
    previous = (
        db.get(IndexingRun, repo.active_indexing_run_id)
        if repo.active_indexing_run_id
        else None
    )
    reuse = incremental.compatible(previous)
    if reuse and previous.commit_sha == commit:
        # A check with no new revision leaves IDs (including local citations) stable.
        db.refresh(run, with_for_update=True)
        if run.status != "FETCHING":
            return
        run.commit_sha = commit
        run.status = "READY"
        run.completed_at = datetime.now(UTC)
        run.total_files = run.processed_files = previous.total_files
        run.total_chunks = previous.total_chunks
        run.parser_version = previous.parser_version
        run.model_version = previous.model_version
        run.changes = {
            "embedded": 0,
            "reused": previous.total_chunks,
            "up_to_date": True,
        }
        repo.default_branch = branch
        db.commit()
        return
    run.commit_sha = commit
    db.commit()
    entries = (
        github.entries(root, allow_empty=True) if previous else github.entries(root)
    )
    run.total_files = len(entries)
    db.commit()
    old = (
        {
            f.path: f
            for f in db.scalars(select(File).where(File.indexing_run_id == previous.id))
        }
        if previous
        else {}
    )
    blobs = {incremental.blob_id(f.content): f for f in old.values()}
    files = []
    for i, entry in enumerate(entries, 1):
        cached = blobs.get(entry.oid)
        result = (
            (cached.content, cached.content_hash) if cached else github.content(entry)
        )
        if result is not None:
            content, digest = result
            files.append(
                File(
                    indexing_run_id=run_id,
                    path=entry.path,
                    language=entry.language,
                    content=content,
                    content_hash=digest,
                    line_count=len(content.splitlines()),
                )
            )
        # Persist progress independently of the bounded, unpublished file set.
        if not previous or i % 25 == 0 or i == len(entries):
            run.processed_files = i
            db.commit()
    if not files and not previous:
        raise ImportFailure("No readable, eligible text files were found.")
    changes = (
        incremental.changes(
            old, files, lambda: github.renames(previous.commit_sha, commit)
        )
        if previous
        else None
    )
    db.refresh(run, with_for_update=True)
    if run.status != "FETCHING":
        return
    run.status = "PARSING"
    db.commit()
    # Serialize parsing with timeout cleanup, including the gap after commit.
    db.refresh(run, with_for_update=True)
    if run.status != "PARSING":
        return
    run.changes = changes
    db.add_all(files)
    db.flush()
    if reuse:
        copied = incremental.copy_unchanged(db, previous.id, run.id)
        changed = [
            f
            for f in files
            if f.path not in old
            or (f.content_hash, f.language)
            != (old[f.path].content_hash, old[f.path].language)
        ]
        parse_snapshot(db, run, changed)
        run.total_chunks += copied
        if run.changes["modified"]:
            incremental.reuse_modified(db, previous.id, run.id)
    else:
        parse_snapshot(db, run, files)
    store_graph(db, run, files)
    run.status = "EMBEDDING"
    run.completed_at = None
    db.commit()
    publish(db, run)
    repo.default_branch = branch
    db.commit()


def parse_snapshot(db: Session, run: IndexingRun, files: list[File]):
    """Publish the snapshot and all its chunks in a single transaction."""
    run.parser_version = chunking.PARSER_VERSION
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


def ingest(run_id: int) -> bool:
    headers = {"Accept": "application/vnd.github+json", "User-Agent": "RepoMind"}
    if settings.github_token and not settings.github_app_client_id:
        headers["Authorization"] = "Bearer " + settings.github_token
    with (
        Session(engine, expire_on_commit=False) as db,
        httpx.Client(headers=headers, timeout=15) as client,
    ):
        try:
            download(db, run_id, client)
            return True
        except ImportFailure as exc:
            fail(db, run_id, str(exc))
        except Exception as exc:  # noqa: BLE001 - isolate worker failures without exposing input
            log.error("Import %s failed: %s", run_id, type(exc).__name__)
            fail(db, run_id, "Import interrupted. Check the worker and retry.")
    return False


def index_job(run_id: int):
    # Keep source text, credentials and upstream errors out of RQ tracebacks.
    if not ingest(run_id):
        raise RuntimeError("Indexing failed. See repository status.") from None
