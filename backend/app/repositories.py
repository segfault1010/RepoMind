from datetime import UTC, datetime, timedelta
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Path, Query
from pydantic import BaseModel, ConfigDict, Field
from redis.exceptions import RedisError
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from . import embeddings
from .database import get_session
from .github import parse_url
from .ingestion import TIMEOUT, discard_failed_run, fail, imports, ingest
from .models import CodeChunk, File, IndexingRun, Repository

router = APIRouter(prefix="/api/v1/repos", tags=["repositories"])
DB = Annotated[Session, Depends(get_session)]
RepoId = Annotated[int, Path(gt=0, le=2147483647)]


class RepositoryCreate(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)
    owner: str = Field(pattern=r"^[a-zA-Z0-9-]{1,39}$")
    name: str = Field(pattern=r"^[a-zA-Z0-9._-]{1,100}$")
    default_branch: str | None = Field(default=None, min_length=1)


class RepositoryRead(RepositoryCreate):
    model_config = ConfigDict(from_attributes=True)
    id: int
    github_url: str
    active_indexing_run_id: int | None
    created_at: datetime


def create_repository(db: Session, data: RepositoryCreate) -> Repository:
    """Register metadata within the caller's transaction. Import is a later step."""
    repo = Repository(
        **data.model_dump(), github_url=f"https://github.com/{data.owner}/{data.name}"
    )
    db.add(repo)
    db.flush()
    return repo


@router.get("", response_model=list[RepositoryRead])
def list_repositories(
    db: DB,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    offset: Annotated[int, Query(ge=0)] = 0,
):
    return db.scalars(
        select(Repository).order_by(Repository.id.desc()).limit(limit).offset(offset)
    ).all()


def get_repository(db: DB, id: RepoId) -> Repository:
    repo = db.get(Repository, id)
    if repo is None:
        raise HTTPException(404, "Repository not found")
    return repo


@router.get("/{id}", response_model=RepositoryRead)
def detail(repo: Annotated[Repository, Depends(get_repository)]):
    return repo


@router.delete("/{id}", status_code=204)
def delete_repository(db: DB, repo: Annotated[Repository, Depends(get_repository)]):
    if busy(latest(db, repo.id)):
        raise HTTPException(409, "Wait for the current import to finish.")
    db.delete(repo)
    db.commit()


class ImportRequest(BaseModel):
    url: str = Field(max_length=256)


class ImportAccepted(BaseModel):
    repository_id: int
    job_id: str
    status: str


class Progress(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: int
    status: str
    processed_files: int
    total_files: int
    total_chunks: int
    commit_sha: str | None
    error_message: str | None
    model_version: str | None


class FileInfo(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: int
    path: str
    language: str
    line_count: int
    content_hash: str


class ChunkInfo(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: int
    symbol_type: str
    symbol_name: str | None
    start_line: int
    end_line: int
    start_char: int
    char_count: int
    content_hash: str
    token_count: int


class Source(FileInfo):
    content: str
    chunks: list[ChunkInfo]


def latest(db: Session, repo_id: int):
    return db.scalar(
        select(IndexingRun)
        .where(IndexingRun.repository_id == repo_id)
        .order_by(IndexingRun.id.desc())
        .limit(1)
    )


def busy(run: IndexingRun | None):
    return run and run.status in {"QUEUED", "FETCHING", "PARSING", "EMBEDDING"}


def expired(run: IndexingRun):
    return busy(run) and datetime.now(UTC) - (
        run.started_at or run.created_at
    ) > timedelta(seconds=TIMEOUT + 60)


@router.post("", status_code=202)
def submit(data: ImportRequest, db: DB) -> ImportAccepted:
    try:
        owner, name = parse_url(data.url)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    repo = db.scalar(
        select(Repository).filter_by(owner=owner, name=name).with_for_update()
    )
    if repo is None:
        repo = create_repository(db, RepositoryCreate(owner=owner, name=name))
    else:
        previous = latest(db, repo.id)
        if previous and expired(previous):
            discard_failed_run(db, previous.id, "Import timed out.")
        elif previous and previous.status != "FAILED":
            raise HTTPException(409, "Repository already imported or queued.")
    rid = repo.id
    run = IndexingRun(repository_id=rid)
    db.add(run)
    db.flush()
    run_id = run.id
    db.commit()
    job_id = f"repomind-{run_id}"
    try:
        imports.enqueue(ingest, run_id, job_id=job_id, job_timeout=TIMEOUT, ttl=TIMEOUT)
    except RedisError as exc:
        fail(db, run_id, "Queue unavailable. Restore Redis and retry.")
        raise HTTPException(503, "Import queue unavailable. Retry later.") from exc
    return ImportAccepted(repository_id=rid, job_id=job_id, status="QUEUED")


@router.get("/{id}/status", response_model=Progress)
def progress(db: DB, id: RepoId):
    run = latest(db, id)
    if not run:
        raise HTTPException(404, "No import found")
    if expired(run):
        fail(db, run.id, "Import timed out. Check the worker and retry.")
        db.refresh(run)
    return run


def snapshot(db: Session, id: int):
    run = latest(db, id)
    if not run:
        raise HTTPException(404, "No import found")
    if run.status not in {"FETCHED", "PARSED", "READY"}:
        raise HTTPException(409, "No complete snapshot available.")
    return run.id


@router.get("/{id}/tree", response_model=list[FileInfo])
def tree(db: DB, id: RepoId):
    return db.execute(
        select(File.id, File.path, File.language, File.line_count, File.content_hash)
        .where(File.indexing_run_id == snapshot(db, id))
        .order_by(File.path)
    ).all()


@router.get("/{id}/files/{file_id}", response_model=Source)
def source(db: DB, id: RepoId, file_id: RepoId):
    file = db.scalar(
        select(File).filter_by(id=file_id, indexing_run_id=snapshot(db, id))
    )
    if file is None:
        raise HTTPException(404, "File not found")
    chunks = db.execute(
        select(
            CodeChunk.id,
            CodeChunk.symbol_type,
            CodeChunk.symbol_name,
            CodeChunk.start_line,
            CodeChunk.end_line,
            CodeChunk.start_char,
            func.char_length(CodeChunk.content).label("char_count"),
            CodeChunk.content_hash,
            CodeChunk.token_count,
        )
        .where(
            CodeChunk.file_id == file.id,
            CodeChunk.start_char.is_not(None),
            CodeChunk.token_count.is_not(None),
        )
        .order_by(CodeChunk.start_char, CodeChunk.id)
    ).all()
    return Source(
        **FileInfo.model_validate(file).model_dump(),
        content=file.content,
        chunks=chunks,
    )


class SearchRequest(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")
    query: str = Field(min_length=1, max_length=512)
    file_id: int | None = Field(default=None, gt=0, le=2147483647, strict=True)
    language: str | None = Field(default=None, pattern="^(python|markdown)$")
    top_k: int = Field(default=5, ge=1, le=20, strict=True)


class Match(BaseModel):
    chunk_id: int
    file_id: int
    path: str
    symbol_name: str | None
    symbol_type: str
    start_line: int
    end_line: int
    content: str
    score: float
    commit_sha: str


@router.post("/{id}/search", response_model=list[Match])
def search(db: DB, id: RepoId, data: SearchRequest):
    repo = get_repository(db, id)
    run = latest(db, id)
    if (
        not run
        or run.id != repo.active_indexing_run_id
        or run.status != "READY"
        or run.model_version != embeddings.MODEL
    ):
        raise HTTPException(409, "Search index unavailable. Finish indexing first.")
    try:
        vector = embeddings.encode([embeddings.PREFIX + data.query])[0]
    except embeddings.InputTooLong as exc:
        raise HTTPException(422, "Query exceeds the token limit.") from exc
    except Exception as exc:
        raise HTTPException(
            503, "Search model unavailable. Check the local encoder."
        ) from exc
    distance = CodeChunk.embedding.cosine_distance(vector)
    filters = [File.indexing_run_id == run.id, CodeChunk.embedding.is_not(None)]
    if data.file_id is not None:
        filters.append(File.id == data.file_id)
    if data.language is not None:
        filters.append(File.language == data.language)
    return db.execute(
        select(
            CodeChunk.id.label("chunk_id"),
            CodeChunk.file_id,
            File.path,
            CodeChunk.symbol_name,
            CodeChunk.symbol_type,
            CodeChunk.start_line,
            CodeChunk.end_line,
            CodeChunk.content,
            (1 - distance).label("score"),
            IndexingRun.commit_sha,
        )
        .select_from(CodeChunk)
        .join(File)
        .join(IndexingRun)
        .where(*filters)
        .order_by(distance, CodeChunk.id)
        .limit(data.top_k)
    ).all()
