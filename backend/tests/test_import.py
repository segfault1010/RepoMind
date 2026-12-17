from datetime import UTC, datetime, timedelta
from unittest.mock import Mock

import httpx
import pytest
from redis.exceptions import RedisError
from sqlalchemy import select
from sqlalchemy.orm import Session

from app import ingestion
from app.models import File, IndexingRun
from app.repositories import imports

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
    ingestion.ingest(enqueue.call_args.args[1])
    ingestion.ingest(enqueue.call_args.args[1])
    progress = (await client.get(path + "/status")).json()
    assert progress["status"] == "FETCHED" and progress["commit_sha"] == "a" * 40
    assert progress["total_files"] == progress["processed_files"] == 2
    files = (await client.get(path + "/tree")).json()
    assert [f["path"] for f in files] == ["c.py", "d.py"]
    assert "content" not in files[0]
    source = f"/files/{files[0]['id']}"
    assert (await client.get(path + source)).json()["content"] == "pass"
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
