from datetime import UTC, datetime, timedelta
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Path, Query, Response
from pydantic import BaseModel, ConfigDict, Field
from redis.exceptions import RedisError
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from . import embeddings, retrieval
from .auth import github_json, identity, repository_info, workspace
from .database import settings
from .dependencies import analyze, store_graph
from .github import parse_url
from .ingestion import (
    PENDING,
    TIMEOUT,
    discard_failed_run,
    fail,
    imports,
    index_job,
    urgent,
)
from .languages import SourceLanguage
from .models import CodeChunk, Dependency, File, IndexingRun, Repository

router = APIRouter(prefix="/api/v1/repos", tags=["repositories"])
DB = Annotated[Session, Depends(workspace)]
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
    private: bool
    expires_at: datetime | None
    active_indexing_run_id: int | None
    created_at: datetime


def create_repository(db: Session, data: RepositoryCreate) -> Repository:
    """Register metadata within the caller's transaction. Import is a later step."""
    repo = Repository(
        **data.model_dump(),
        account_id=identity(db).id,
        github_url=f"https://github.com/{data.owner}/{data.name}",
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
        select(Repository)
        .where(
            Repository.account_id == identity(db).id,
            (Repository.expires_at.is_(None) | (Repository.expires_at > func.now())),
        )
        .order_by(Repository.id.desc())
        .limit(limit)
        .offset(offset)
    ).all()


def owned(db: Session, id: int, *, lock=False):
    query = select(Repository).where(
        Repository.id == id,
        Repository.account_id == identity(db).id,
        Repository.expires_at.is_(None) | (Repository.expires_at > func.now()),
    )
    repo = db.scalar(query.with_for_update() if lock else query)
    if repo is None:
        raise HTTPException(404, "Repository not found")
    return repo


def get_repository(db: DB, id: RepoId) -> Repository:
    repo = owned(db, id)
    account = identity(db)
    if account.id and repo.id not in db.info.setdefault("checked", set()):
        repository_info(account, repo.owner, repo.name, repo.github_id)
        db.info["checked"].add(repo.id)
    return repo


@router.get("/{id}", response_model=RepositoryRead)
def detail(repo: Annotated[Repository, Depends(get_repository)]):
    return repo


@router.delete("/{id}", status_code=204)
def delete_repository(db: DB, id: RepoId):
    repo = owned(db, id, lock=True)
    if busy(latest(db, repo.id)):
        raise HTTPException(409, "Wait for the current import to finish.")
    db.delete(repo)
    db.commit()


Priority = Literal["normal", "high"]


class ImportRequest(BaseModel):
    priority: Priority = "normal"
    url: str = Field(max_length=256)


class ImportAccepted(BaseModel):
    repository_id: int
    job_id: str
    status: str


class SnapshotInfo(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: int
    status: str
    processed_files: int
    total_files: int
    total_chunks: int
    commit_sha: str | None
    error_message: str | None
    model_version: str | None
    parser_version: str | None
    changes: dict | None


class Progress(SnapshotInfo):
    active: SnapshotInfo | None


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
    return run and run.status in PENDING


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
    account = identity(db)
    info = repository_info(account, owner, name) if account.id else None
    repo = db.scalar(
        select(Repository)
        .filter_by(account_id=account.id, owner=owner, name=name)
        .with_for_update()
    )
    if repo is None:
        repo = create_repository(db, RepositoryCreate(owner=owner, name=name))
    elif repo.active_indexing_run_id:
        raise HTTPException(409, "Repository already imported. Use Sync to update it.")
    else:
        previous = latest(db, repo.id)
        if previous and expired(previous):
            discard_failed_run(db, previous.id, "Import timed out.")
        elif previous and previous.status != "FAILED":
            raise HTTPException(409, "Repository already imported or queued.")
    if info:
        if repo.github_id and repo.github_id != info["id"]:
            raise HTTPException(
                409, "Repository identity changed. Remove the old snapshot first."
            )
        repo.github_id = info["id"]
        repo.private = (
            info.get("private") is not False
            or info.get("visibility", "public") != "public"
        )
    return enqueue_run(db, repo, data.priority)


@router.post("/{id}/sync", status_code=202)
def sync(db: DB, id: RepoId, priority: Priority = "normal") -> ImportAccepted:
    get_repository(db, id)
    repo = owned(db, id, lock=True)
    previous = latest(db, id)
    if not repo.active_indexing_run_id:
        raise HTTPException(409, "Finish the initial import before syncing.")
    if previous and expired(previous):
        discard_failed_run(db, previous.id, "Sync timed out.")
    elif busy(previous):
        raise HTTPException(409, "A sync is already running.")
    return enqueue_run(db, repo, priority)


def enqueue_run(db, repo, priority: Priority):
    # Serialize only admission. Count committed reservations even if a producer
    # is still between the database commit and the Redis enqueue.
    db.execute(select(func.pg_advisory_xact_lock(17001, 1)))
    pending = db.scalar(
        select(func.count())
        .select_from(IndexingRun)
        .where(IndexingRun.status.in_(PENDING))
    )
    if pending >= settings.indexing_capacity:
        raise HTTPException(
            429, "Indexing at capacity. Retry later.", headers={"Retry-After": "15"}
        )
    target = urgent if priority == "high" else imports
    rid = repo.id
    run = IndexingRun(repository_id=rid)
    db.add(run)
    db.flush()
    run_id = run.id
    db.commit()
    job_id = f"repomind-{run_id}"
    try:
        target.enqueue(
            index_job,
            run_id,
            job_id=job_id,
            job_timeout=TIMEOUT,
            ttl=TIMEOUT,
            failure_ttl=604800,
        )
    except RedisError as exc:
        fail(db, run_id, "Queue unavailable. Restore Redis and retry.")
        raise HTTPException(503, "Import queue unavailable. Retry later.") from exc
    return ImportAccepted(repository_id=rid, job_id=job_id, status="QUEUED")


@router.get("/{id}/status", response_model=Progress)
def progress(db: DB, id: RepoId):
    repo = get_repository(db, id)
    run = latest(db, id)
    if not run:
        raise HTTPException(404, "No import found")
    if expired(run):
        fail(db, run.id, "Import timed out. Check the worker and retry.")
        db.refresh(run)
    active = (
        db.get(IndexingRun, repo.active_indexing_run_id)
        if repo.active_indexing_run_id
        else None
    )
    return Progress(**SnapshotInfo.model_validate(run).model_dump(), active=active)


def snapshot(db: Session, id: int):
    repo = get_repository(db, id)
    if repo.active_indexing_run_id:
        return repo.active_indexing_run_id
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
        .order_by(File.path.collate("C"))
    ).all()


def ensure_graph(db: Session, run: IndexingRun):
    if not run.graph_ready:
        # Older releases did not persist edges. Serialize first readers so
        # even an empty graph is built once, without a new GitHub download.
        run = db.get(IndexingRun, run.id, populate_existing=True, with_for_update=True)
        if not run:
            raise HTTPException(404, "Snapshot no longer available")
        if not run.graph_ready:
            store_graph(
                db,
                run,
                db.scalars(select(File).filter_by(indexing_run_id=run.id)).all(),
            )
        db.flush()


class GraphNode(BaseModel):
    id: int
    path: str
    language: str


class Graph(BaseModel):
    commit_sha: str | None
    nodes: list[GraphNode]
    edges: list[tuple[int, int]]
    cycles: list[list[int]]
    dependencies: list[int] | None = None
    dependents: list[int] | None = None
    impact: list[int] | None = None


class SummaryFile(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: int
    path: str
    importers: int


class Summary(BaseModel):
    commit_sha: str | None
    languages: dict[str, int]
    readme: str | None
    modules: list[SummaryFile]


@router.get("/{id}/summary", response_model=Summary)
def summary(db: DB, id: RepoId):
    run = db.get(IndexingRun, snapshot(db, id))
    if not run or run.status != "READY":
        raise HTTPException(409, "Finish indexing before opening the summary.")
    ensure_graph(db, run)
    scope = File.indexing_run_id == run.id
    counts = db.execute(
        select(File.language, func.count())
        .where(scope)
        .group_by(File.language)
        .order_by(func.count().desc(), File.language)
    )
    readme = db.scalar(
        select(func.left(File.content, 600))
        .where(scope, func.lower(File.path) == "readme.md")
        .order_by(File.path)
        .limit(1)
    )
    modules = db.execute(
        select(File.id, File.path, func.count().label("importers"))
        .join(Dependency, Dependency.target_id == File.id)
        .where(
            scope,
            Dependency.source_id != File.id,
            Dependency.source_id.in_(select(File.id).where(scope).correlate(None)),
        )
        .group_by(File.id)
        .order_by(func.count().desc(), File.path)
        .limit(5)
    ).all()
    result = Summary(
        commit_sha=run.commit_sha,
        languages=dict(counts.all()),
        readme=readme,
        modules=modules,
    )
    db.commit()
    return result


@router.get("/{id}/graph", response_model=Graph)
def graph(
    db: DB,
    id: RepoId,
    file_id: Annotated[int | None, Query(gt=0, le=2147483647)] = None,
):
    run_id = snapshot(db, id)
    run = db.get(IndexingRun, run_id)
    if not run or run.status != "READY":
        raise HTTPException(409, "Finish indexing before opening the graph.")
    files = select(File).where(File.indexing_run_id == run_id)
    ensure_graph(db, run)
    db.commit()

    nodes = db.execute(
        files.with_only_columns(File.id, File.path, File.language).order_by(
            File.path.collate("C")
        )
    ).all()
    ids = {node.id for node in nodes}
    if file_id is not None and file_id not in ids:
        raise HTTPException(404, "File not found in this snapshot")
    edges = [
        (source, target)
        for source, target in db.execute(
            select(Dependency.source_id, Dependency.target_id)
            .where(Dependency.source_id.in_(ids), Dependency.target_id.in_(ids))
            .order_by(Dependency.source_id, Dependency.target_id)
        )
    ]
    return {
        "commit_sha": run.commit_sha,
        "nodes": nodes,
        "edges": edges
        if file_id is None
        else [pair for pair in edges if file_id in pair],
        **analyze(ids, edges, file_id),
    }


@router.get("/{id}/files/{file_id}", response_model=Source)
def source(db: DB, id: RepoId, file_id: RepoId):
    file = db.scalar(
        select(File).filter_by(id=file_id, indexing_run_id=snapshot(db, id))
    )
    return read_source(db, file)


@router.get("/{id}/chunks/{chunk_id}/source", response_model=Source)
def historical_source(db: DB, id: RepoId, chunk_id: RepoId):
    get_repository(db, id)
    file = db.scalar(
        select(File)
        .join(IndexingRun)
        .join(CodeChunk, CodeChunk.file_id == File.id)
        .where(
            IndexingRun.repository_id == id,
            IndexingRun.status == "READY",
            CodeChunk.id == chunk_id,
        )
    )
    return read_source(db, file)


def read_source(db, file):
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
    mode: retrieval.Mode = "semantic"
    query: str = Field(min_length=1, max_length=512, pattern=r"^[^\x00]+$")
    file_id: int | None = Field(default=None, gt=0, le=2147483647, strict=True)
    language: SourceLanguage | None = None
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
def search(db: DB, id: RepoId, data: SearchRequest, response: Response):
    results, elapsed = search_snapshot(db, id, data)
    if data.mode == "graph":
        db.commit()
    response.headers["Server-Timing"] = f"rerank;dur={elapsed:.3f}"
    return results


def search_snapshot(db: DB, id: RepoId, data: SearchRequest):
    repo = get_repository(db, id)
    run = (
        db.get(IndexingRun, repo.active_indexing_run_id)
        if repo.active_indexing_run_id
        else None
    )
    if not run or run.status != "READY" or run.model_version != embeddings.MODEL:
        raise HTTPException(409, "Search index unavailable. Finish indexing first.")
    if data.mode == "graph":
        ensure_graph(db, run)
    return retrieval.retrieve(db, run.id, data)


class Retention(BaseModel):
    days: int | None = Field(ge=1, le=3650, strict=True)


@router.post("/{id}/retention", response_model=RepositoryRead)
def retention(db: DB, id: RepoId, policy: Retention):
    repo = owned(db, id, lock=True)
    repo.expires_at = (
        datetime.now(UTC) + timedelta(days=policy.days) if policy.days else None
    )
    db.commit()
    return repo


@router.get("/{id}/pulls/{number}")
def pull_summary(db: DB, id: RepoId, number: Annotated[int, Path(gt=0, le=2147483647)]):
    account = identity(db)
    if not account.id:
        raise HTTPException(401, "Connect a GitHub App to read pull requests.")
    repo = get_repository(db, id)
    path = f"/repos/{repo.owner}/{repo.name}/pulls/{number}"
    pr = github_json(path, account.token)
    if pr["base"]["repo"]["id"] != repo.github_id:
        raise HTTPException(404, "Pull request not found.")
    files = github_json(path + "/files?per_page=100", account.token)
    largest = sorted(files, key=lambda f: f["changes"], reverse=True)[:5]
    areas = list(dict.fromkeys(f["filename"].split("/")[0] for f in largest))
    state = "merged" if pr.get("merged") else pr["state"]
    commits = "1 commit" if pr["commits"] == 1 else f"{pr['commits']} commits"
    changed = "1 file" if pr["changed_files"] == 1 else f"{pr['changed_files']} files"
    return {
        "number": number,
        "title": pr["title"],
        "state": state,
        "url": f"{repo.github_url}/pull/{number}",
        "summary": f"{pr['head']['ref']} → {pr['base']['ref']} · {commits} across {changed} (+{pr['additions']} / −{pr['deletions']})."
        + (" Most changed: " + ", ".join(areas) + "." if areas else ""),
        "truncated": pr["changed_files"] > len(files),
        "files": [
            {k: f[k] for k in ("filename", "status", "additions", "deletions")}
            for f in largest
        ],
    }
