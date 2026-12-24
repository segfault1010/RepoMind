import asyncio
from datetime import UTC, datetime, timedelta
from unittest.mock import Mock

import pytest
from redis.exceptions import RedisError
from rq.job import JobStatus
from sqlalchemy import select
from sqlalchemy.orm import Session

from app import indexing, ingestion
from app.database import settings
from app.models import IndexingRun, Repository

BASE = "/api/v1/repos"


@pytest.mark.anyio
async def test_concurrent_capacity_and_priority(database, client, monkeypatch):
    normal, high = Mock(), Mock()
    monkeypatch.setattr(ingestion.imports, "enqueue", normal)
    monkeypatch.setattr(ingestion.urgent, "enqueue", high)
    monkeypatch.setattr(settings, "indexing_capacity", 2)

    async def submit(i, priority="normal"):
        return await client.post(
            BASE,
            json={"url": f"https://github.com/test/project{i}", "priority": priority},
        )

    assert (await submit(0, "invalid")).status_code == 422
    assert (await submit(0, "high")).status_code == 202
    high.assert_called_once()
    assert high.call_args.args[0] is ingestion.index_job
    responses = await asyncio.gather(*(submit(i) for i in range(1, 7)))
    assert sorted(r.status_code for r in responses) == [202] + [429] * 5
    assert all(
        r.headers["retry-after"] == "15" for r in responses if r.status_code == 429
    )
    normal.assert_called_once()
    with Session(database) as db:
        assert len(db.scalars(select(Repository)).all()) == 2
        ingestion.fail(db, high.call_args.args[1], "test")
    results = await asyncio.gather(submit(0), submit(0))
    assert sorted(r.status_code for r in results) == [202, 409]
    assert normal.call_count == 2


@pytest.mark.anyio
async def test_recovery_and_metrics(database, client, monkeypatch):
    lane = Mock()
    lane.count = 2
    lane.failed_job_registry.get_job_count.return_value = 1
    monkeypatch.setattr(indexing, "QUEUES", [lane])
    monkeypatch.setattr(indexing, "imports", lane)
    now = datetime.now(UTC)
    workers = Mock(
        return_value=[
            Mock(last_heartbeat=now),
            Mock(last_heartbeat=now - timedelta(minutes=5)),
        ]
    )
    monkeypatch.setattr(indexing.Worker, "all", workers)
    with Session(database) as db:
        repo = Repository(owner="hidden", name="private", github_url="hidden")
        db.add(repo)
        db.flush()
        runs = [
            IndexingRun(repository_id=repo.id, status=status)
            for status in ["FETCHING", "QUEUED", "QUEUED", "READY"]
        ]
        runs[1].created_at = now - timedelta(hours=1)
        db.add_all(runs)
        db.commit()
        failed = Mock()
        failed.get_status.return_value = JobStatus.FAILED
        jobs = {f"repomind-{runs[0].id}": failed}
        monkeypatch.setattr(
            indexing.Job, "fetch_many", lambda ids, **kw: [jobs.get(i) for i in ids]
        )
        indexing.reconcile(db)
        indexing.reconcile(db)
        assert [r.status for r in runs] == ["FAILED", "FAILED", "QUEUED", "READY"]
    response = await client.get("/metrics")
    assert response.status_code == 200
    assert "hidden" not in response.text
    assert 'repomind_indexing_runs{status="FAILED"} 2' in response.text
    assert 'repomind_queue_depth{priority="normal"} 2' in response.text
    assert 'repomind_failed_jobs{priority="normal"} 1' in response.text
    assert "repomind_workers 1\n" in response.text
    workers.side_effect = RedisError("secret")
    response = await client.get("/metrics")
    assert response.status_code == 503 and "secret" not in response.text


def test_failed_job_raises_sanitized_error(monkeypatch):
    monkeypatch.setattr(ingestion, "ingest", lambda _: False)
    with pytest.raises(RuntimeError, match="Indexing failed"):
        ingestion.index_job(1)


@pytest.mark.anyio
async def test_simultaneous_duplicate_delivery(database, client, monkeypatch):
    import threading

    import httpx

    from sync_benchmark import Snapshot

    enqueue = Mock()
    monkeypatch.setattr(ingestion.imports, "enqueue", enqueue)
    monkeypatch.setattr(ingestion, "engine", database)
    accepted = await client.post(
        BASE, json={"url": "https://github.com/example/concurrent"}
    )
    assert accepted.status_code == 202
    run_id = enqueue.call_args.args[1]
    snapshot = Snapshot({"mod.py": "def example(): return 1"})
    started, resume = threading.Event(), threading.Event()
    factory = httpx.Client

    def respond(request):
        started.set()
        assert resume.wait(10)
        return snapshot.respond(request)

    monkeypatch.setattr(
        ingestion.httpx,
        "Client",
        lambda **kw: factory(transport=httpx.MockTransport(respond), **kw),
    )
    first = asyncio.create_task(asyncio.to_thread(ingestion.index_job, run_id))
    try:
        assert await asyncio.to_thread(started.wait, 5)
        await asyncio.wait_for(asyncio.to_thread(ingestion.index_job, run_id), 5)
    finally:
        resume.set()
        await first
    with Session(database) as db:
        run = db.get(IndexingRun, run_id)
        assert run.status == "READY" and run.total_chunks == 1
        assert len(snapshot.downloads) == 1
        assert db.get(Repository, run.repository_id).active_indexing_run_id == run_id
