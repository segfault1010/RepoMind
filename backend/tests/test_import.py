from datetime import UTC, datetime, timedelta
from unittest.mock import Mock

import httpx
import pytest
from redis.exceptions import RedisError
from sqlalchemy import select
from sqlalchemy.orm import Session

from app import ingestion
from app.backfill import backfill
from app.models import CodeChunk, File, IndexingRun
from app.repositories import RepositoryCreate, create_repository, imports

BASE = "/api/v1/repos"
URL = {"url": "https://github.com/Example/demo.git"}
pytestmark = pytest.mark.anyio


async def test_bad_input(client):
    assert (
        await client.post(BASE, json={"url": "https://example.org/foo/bar"})
    ).status_code == 422


async def test_pipeline(database, client, monkeypatch):
    enqueue = Mock()
    monkeypatch.setattr(imports, "enqueue", enqueue)
    monkeypatch.setattr(ingestion, "engine", database)
    first = await client.post(BASE, json=URL)
    assert first.status_code == 202
    rid = first.json()["repository_id"]
    path = f"{BASE}/{rid}"
    assert first.json()["job_id"] == enqueue.call_args.kwargs["job_id"]
    assert (await client.get(path + "/status")).json()["status"] == "QUEUED"
    assert (
        await client.post(BASE, json={"url": "https://github.com/example/DEMO"})
    ).status_code == 409
    assert enqueue.call_count == 1
    assert (await client.delete(path)).status_code == 409
    assert (await client.get(path + "/tree")).status_code == 409
    fail = True

    def handle(req):
        assert req.url.host == "api.github.com"
        if req.url.path.endswith("/demo"):
            data = {"private": False, "default_branch": "release/dev"}
        elif "/commits/" in req.url.path:
            assert req.url.raw_path.endswith(b"release%2Fdev")
            data = {"sha": "a" * 40, "commit": {"tree": {"sha": "b" * 40}}}
        elif "/trees/" in req.url.path:
            data = {
                "truncated": False,
                "tree": [
                    {
                        "path": f"{oid}.py",
                        "size": 4,
                        "mode": "100644",
                        "type": "blob",
                        "sha": oid * 40,
                    }
                    for oid in ("c", "d")
                ],
            }
        else:
            if req.url.path.endswith("d" * 40):
                with Session(database) as db:
                    assert (
                        db.get(IndexingRun, enqueue.call_args.args[1]).processed_files
                        == 1
                    )
                    assert db.scalar(select(File)) is None
                if fail:
                    return httpx.Response(429)
            data = {"encoding": "base64", "content": "cGFzcw=="}
        return httpx.Response(200, json=data)

    factory = httpx.Client
    monkeypatch.setattr(
        ingestion.httpx,
        "Client",
        lambda **kwargs: factory(transport=httpx.MockTransport(handle), **kwargs),
    )
    ingestion.ingest(enqueue.call_args.args[1])
    progress = (await client.get(path + "/status")).json()
    assert progress["status"] == "FAILED" and "rate limit" in progress["error_message"]
    assert (await client.get(path + "/tree")).status_code == 409
    fail = False
    assert (await client.post(BASE, json=URL)).json()["repository_id"] == rid
    # Inject a failure after the first chunk is written. Nothing may be visible.
    real_chunker = ingestion.chunk_file
    observed = []

    def broken(path, language, text):
        if path == "d.py":
            with Session(database) as db:
                observed.append(
                    (
                        db.get(IndexingRun, enqueue.call_args.args[1]).status,
                        db.scalar(select(File)),
                        db.scalar(select(CodeChunk)),
                    )
                )
            raise ValueError("private data")
        return real_chunker(path, language, text)

    with monkeypatch.context() as patch:
        patch.setattr(ingestion, "chunk_file", broken)
        ingestion.ingest(enqueue.call_args.args[1])
    assert observed == [("PARSING", None, None)]
    progress = (await client.get(path + "/status")).json()
    assert (
        progress["status"] == "FAILED"
        and "private data" not in progress["error_message"]
    )
    with Session(database) as db:
        assert db.scalar(select(File)) is None
        assert db.scalar(select(CodeChunk)) is None
    assert (await client.post(BASE, json=URL)).status_code == 202
    with monkeypatch.context() as patch:
        patch.setattr(
            ingestion, "publish", Mock(side_effect=RuntimeError("private data"))
        )
        ingestion.ingest(enqueue.call_args.args[1])
    with Session(database) as db:
        assert db.scalar(select(File)) is None
        assert db.scalar(select(CodeChunk)) is None
    failed = (await client.get(path + "/status")).json()
    assert (
        failed["status"] == "FAILED" and "private data" not in failed["error_message"]
    )
    assert (
        await client.post(path + "/search", json={"query": "pass"})
    ).status_code == 409
    assert (await client.post(BASE, json=URL)).status_code == 202
    ingestion.ingest(enqueue.call_args.args[1])
    ingestion.ingest(enqueue.call_args.args[1])
    progress = (await client.get(path + "/status")).json()
    assert progress["status"] == "READY" and progress["commit_sha"] == "a" * 40
    matches = (
        (await client.post(path + "/search", json={"query": "pass"}))
        .raise_for_status()
        .json()
    )
    assert len(matches) == 2
    assert progress["total_chunks"] == 2
    assert progress["total_files"] == progress["processed_files"] == 2
    files = (await client.get(path + "/tree")).json()
    assert [f["path"] for f in files] == ["c.py", "d.py"]
    assert "content" not in files[0]
    source = f"/files/{files[0]['id']}"
    data = (await client.get(path + source)).json()
    assert data["content"] == "pass"
    (chunk,) = data["chunks"]
    assert chunk["content_hash"] == files[0]["content_hash"]
    assert chunk["start_char"] == 0 and chunk["char_count"] == 4
    assert chunk["start_line"] == chunk["end_line"] == 1
    assert chunk["symbol_type"] == "module" and 0 < chunk["token_count"] <= 512
    assert (await client.post(BASE, json=URL)).status_code == 409
    other = await client.post(BASE, json={"url": "https://github.com/example/demo2"})
    with Session(database) as db:
        db.get(IndexingRun, enqueue.call_args.args[1]).status = "FETCHED"
        db.commit()
    assert (
        await client.get(f"{BASE}/{other.json()['repository_id']}" + source)
    ).status_code == 404
    assert (await client.delete(path)).status_code == 204


async def test_broker_failure_and_expiry(database, client, monkeypatch):
    enqueue = Mock(side_effect=RedisError("private data"))
    monkeypatch.setattr(imports, "enqueue", enqueue)
    result = await client.post(BASE, json=URL)
    assert result.status_code == 503 and "private data" not in result.text
    enqueue.side_effect = None
    result = await client.post(BASE, json=URL)
    assert result.status_code == 202
    with Session(database) as db:
        db.get(IndexingRun, enqueue.call_args.args[1]).created_at = datetime.now(
            UTC
        ) - timedelta(hours=2)
        db.commit()
    progress = (
        await client.get(f"{BASE}/{result.json()['repository_id']}/status")
    ).json()
    assert progress["status"] == "FAILED"
    assert (await client.post(BASE, json=URL)).status_code == 202


async def test_backfill(database, client):
    with Session(database) as db:
        repo = create_repository(db, RepositoryCreate(owner="a", name="legacy"))
        rid = repo.id
        run = IndexingRun(repository_id=rid, status="FETCHED", commit_sha="a" * 40)
        db.add(run)
        db.flush()
        for path, language, text in [
            ("a.py", "python", "def bad("),
            ("README.md", "markdown", "# Getting started\n\n## Next steps\n"),
            ("blank.py", "python", ""),
        ]:
            db.add(
                File(
                    indexing_run_id=run.id,
                    path=path,
                    content=text,
                    language=language,
                    content_hash="test",
                    line_count=len(text.splitlines()),
                )
            )
        db.commit()
        assert backfill(db) == 1
        assert backfill(db) == 0
        assert run.total_chunks == 3
        assert run.status == "PARSED"
        chunks = db.scalars(select(CodeChunk).order_by(CodeChunk.id)).all()
        assert [c.symbol_type for c in chunks] == ["markdown", "markdown", "fallback"]
        assert all(c.embedding is None for c in chunks)
    path = f"{BASE}/{rid}"
    assert (await client.get(path + "/status")).json()["total_chunks"] == 3
    files = (await client.get(path + "/tree")).json()
    assert [f["path"] for f in files] == ["README.md", "a.py", "blank.py"]
    assert (await client.delete(path)).status_code == 204
    with Session(database) as db:
        assert db.scalar(select(CodeChunk)) is None


@pytest.mark.parametrize("phase", ["FETCHING", "PARSING", "EMBEDDING"])
async def test_interrupted_import_can_restart(database, client, monkeypatch, phase):
    from sync_benchmark import Snapshot

    enqueue = Mock()
    monkeypatch.setattr(imports, "enqueue", enqueue)
    monkeypatch.setattr(ingestion, "engine", database)
    first = (await client.post(BASE, json=URL)).raise_for_status().json()
    rid = first["repository_id"]
    old = enqueue.call_args.args[1]
    with Session(database) as db:
        run = db.get(IndexingRun, old)
        run.status = phase
        run.started_at = datetime.now(UTC) - timedelta(hours=2)
        if phase == "EMBEDDING":
            db.add(
                File(
                    indexing_run_id=old,
                    path="partial.py",
                    content="pass",
                    content_hash="x",
                    language="python",
                    line_count=1,
                )
            )
        db.commit()
    retry = (await client.post(BASE, json=URL)).raise_for_status().json()
    assert retry["repository_id"] == rid and retry["job_id"] != first["job_id"]
    snapshot = Snapshot({"recovered.py": "def recovered(): return 1"})
    factory = httpx.Client
    monkeypatch.setattr(
        ingestion.httpx,
        "Client",
        lambda **kw: factory(transport=httpx.MockTransport(snapshot.respond), **kw),
    )
    ingestion.ingest(old)
    assert not snapshot.downloads
    ingestion.ingest(enqueue.call_args.args[1])
    assert (await client.get(f"{BASE}/{rid}/status")).json()["status"] == "READY"
    with Session(database) as db:
        assert db.get(IndexingRun, old).status == "FAILED"
        assert db.scalars(select(File.path)).all() == ["recovered.py"]


async def test_invalid_import_never_queues(database, client, monkeypatch):
    enqueue = Mock()
    monkeypatch.setattr(imports, "enqueue", enqueue)
    response = await client.post(BASE, json={"url": "https://github.com/owner/.."})
    assert response.status_code == 422
    enqueue.assert_not_called()
    assert (await client.get(BASE)).json() == []
