"""Reconcile lost RQ executions and expose aggregate, low-cardinality metrics."""

import asyncio
import logging
from datetime import UTC, datetime, timedelta

from fastapi import HTTPException, Response
from redis.exceptions import RedisError
from rq import Worker
from rq.job import Job, JobStatus
from rq.serializers import JSONSerializer
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from .database import engine, queue, settings
from .hooks import maintain
from .ingestion import PENDING, QUEUES, TIMEOUT, discard_failed_run, imports
from .models import IndexingRun

log = logging.getLogger("uvicorn.error")


def reconcile(db: Session):
    # RQ uses its own cleanup lock and execution heartbeats. Keep this running
    # in the API so losing the last worker does not strand a reservation.
    for lane in QUEUES:
        lane.started_job_registry.cleanup()
    ids = db.scalars(
        select(IndexingRun.id).where(IndexingRun.status.in_(PENDING))
    ).all()
    if not ids:
        return
    jobs = Job.fetch_many(
        [f"repomind-{i}" for i in ids], connection=queue, serializer=JSONSerializer
    )
    cutoff = datetime.now(UTC) - timedelta(seconds=TIMEOUT + 60)
    lost = {
        run_id
        for run_id, job in zip(ids, jobs, strict=True)
        if job is not None
        and job.get_status(refresh=False) in (JobStatus.FAILED, JobStatus.STOPPED)
    }
    # Recheck eligibility under lock. A claim or publication may have
    # completed between the initial snapshot and the Redis lookup.
    candidates = db.scalars(
        select(IndexingRun.id)
        .where(
            IndexingRun.status.in_(PENDING),
            IndexingRun.id.in_(lost)
            | (func.coalesce(IndexingRun.started_at, IndexingRun.created_at) < cutoff),
        )
        .with_for_update(skip_locked=True)
    ).all()
    for run_id in candidates:
        discard_failed_run(
            db,
            run_id,
            "Worker stopped. Retry indexing."
            if run_id in lost
            else "Import timed out. Check the worker and retry.",
        )
    db.commit()


def sweep():
    with Session(engine) as db:
        try:
            reconcile(db)
        finally:
            db.rollback()
            maintain(db)


async def watchdog():
    while True:
        try:
            await asyncio.to_thread(sweep)
        except Exception as exc:  # noqa: BLE001 - keep recovery alive across outages
            log.warning("Index recovery unavailable (%s)", type(exc).__name__)
        await asyncio.sleep(15)


def metrics(db: Session):
    rows = dict(
        db.execute(
            select(IndexingRun.status, func.count()).group_by(IndexingRun.status)
        ).all()
    )
    lines = [
        "# HELP repomind_indexing_runs Retained indexing runs by current status.",
        "# TYPE repomind_indexing_runs gauge",
    ]
    for status in (*PENDING, "FAILED", "READY", "FETCHED", "PARSED"):
        lines.append(
            f'repomind_indexing_runs{{status="{status}"}} {rows.get(status, 0)}'
        )
    lines.extend(
        [
            "# HELP repomind_indexing_capacity Maximum queued and running imports combined.",
            "# TYPE repomind_indexing_capacity gauge",
            f"repomind_indexing_capacity {settings.indexing_capacity}",
        ]
    )
    try:
        now = datetime.now(UTC)
        workers = Worker.all(queue=imports, serializer=JSONSerializer)
        live = [
            w
            for w in workers
            if w.last_heartbeat and now - w.last_heartbeat < timedelta(seconds=60)
        ]
        lines.extend(
            [
                "# HELP repomind_workers Consumers with a heartbeat in the last minute.",
                "# TYPE repomind_workers gauge",
                f"repomind_workers {len(live)}",
            ]
        )
        for name, description, read in (
            ("queue_depth", "Waiting RQ entries by priority.", lambda lane: lane.count),
            (
                "failed_jobs",
                "Retained RQ failures by priority.",
                lambda lane: lane.failed_job_registry.get_job_count(cleanup=False),
            ),
        ):
            lines.append(f"# HELP repomind_{name} {description}")
            lines.append(f"# TYPE repomind_{name} gauge")
            for lane in QUEUES:
                priority = "normal" if lane is imports else "high"
                lines.append(f'repomind_{name}{{priority="{priority}"}} {read(lane)}')
    except RedisError as exc:
        raise HTTPException(503, "Indexing metrics unavailable") from exc
    return Response("\n".join(lines) + "\n", media_type="text/plain; version=0.0.4")
