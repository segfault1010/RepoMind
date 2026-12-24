"""Exercise real RQ forks, Postgres, BGE and the API with deterministic GitHub I/O."""

import os
import subprocess
import sys
import tempfile
import time
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import patch

import httpx
from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.orm import Session

from app import ingestion
from app.database import engine, queue
from app.main import app
from app.models import File, IndexingRun
from app.worker import worker
from benchmark import database
from sync_benchmark import Snapshot

BASE = "/api/v1/repos"


def consume():
    snapshot = Snapshot(
        {f"m{i}.py": f"def square_{i}(x): return x*x\n" for i in range(8)}
    )
    client = httpx.Client
    publish = ingestion.publish

    def before_publish(db, run):
        if queue.get("interrupt") == str(run.id).encode():
            parent = os.getppid()
            queue.set("paused", 1)
            while os.getppid() == parent:
                time.sleep(0.05)
            os._exit(1)
        publish(db, run)

    with (
        patch.object(ingestion, "publish", before_publish),
        patch.object(
            ingestion.httpx,
            "Client",
            lambda **kw: client(transport=httpx.MockTransport(snapshot.respond), **kw),
        ),
    ):
        worker().work(logging_level="WARNING")


def wait(check, timeout=60):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if check():
            return
        time.sleep(0.1)
    raise TimeoutError(check)


def stop(proc):
    if proc.poll() is None:
        proc.terminate()
        proc.wait(timeout=30)


def exercise():
    with TestClient(app) as client, ExitStack() as stack:

        def start():
            proc = subprocess.Popen([sys.executable, __file__, "consumer"])
            stack.callback(stop, proc)
            return proc

        def submit(name, priority="normal"):
            return (
                client.post(
                    BASE,
                    json={
                        "url": f"https://github.com/bench/{name}",
                        "priority": priority,
                    },
                )
                .raise_for_status()
                .json()["repository_id"]
            )

        def status(rid):
            return client.get(f"{BASE}/{rid}/status").raise_for_status().json()

        def ready(rid):
            state = status(rid)
            assert state["status"] != "FAILED", state
            return state["status"] == "READY" and state["total_chunks"] == 8

        def live(count):
            return (
                f"repomind_workers {count}\n"
                in client.get("/metrics").raise_for_status().text
            )

        # Fill both lanes before starting consumers. Verify actual dequeue order.
        normal = submit("normal")
        high = submit("high", "high")
        first = start()
        wait(lambda: ready(normal) and ready(high))
        with Session(engine) as db:
            assert (
                db.get(IndexingRun, status(high)["id"]).completed_at
                <= db.get(IndexingRun, status(normal)["id"]).started_at
            )
        for count in (1, 2):
            if count == 2:
                start()
            wait(lambda count=count: live(count))
            begin = time.monotonic()
            ids = [submit(f"batch-{count}-{i}") for i in range(6)]
            wait(lambda ids=ids: all(ready(i) for i in ids), 120)
            elapsed = time.monotonic() - begin
            with Session(engine) as db:
                runs = db.scalars(
                    select(IndexingRun).where(IndexingRun.repository_id.in_(ids))
                ).all()
                peak = max(
                    sum(r.started_at <= t.started_at < r.completed_at for r in runs)
                    for t in runs
                )
                assert peak == count
            print(
                f"{count} workers, peak {peak}, 6 jobs in {elapsed:.2f}s, {6 / elapsed:.2f} jobs/s",
                flush=True,
            )
        stop(first)
        wait(lambda: live(1))
        # Drain the pool before starting the sole failure-test consumer.
        stack.close()
        wait(lambda: live(0))
        victim = submit("victim")
        old = status(victim)["id"]
        queue.set("interrupt", old)
        doomed = start()
        wait(lambda: queue.exists("paused"))
        assert status(victim)["status"] == "EMBEDDING"
        begin = time.monotonic()
        doomed.kill()
        doomed.wait(timeout=10)
        wait(lambda: status(victim)["status"] == "FAILED", 110)
        assert f"repomind-{old}" in ingestion.imports.failed_job_registry
        with Session(engine) as db:
            assert db.scalar(select(File).where(File.indexing_run_id == old)) is None
        print(f"Lost worker reconciled in {time.monotonic() - begin:.2f}s", flush=True)
        start()
        assert submit("victim") == victim
        wait(lambda: ready(victim))
        assert status(victim)["active"]["id"] != old
        print("Priority, cleanup, failed registry and retry OK")


def main():
    with tempfile.TemporaryDirectory() as tmp, database() as db:
        sock = Path(tmp) / "redis.sock"
        proc = subprocess.Popen(
            [
                "redis-server",
                "--port",
                "0",
                "--unixsocket",
                str(sock),
                "--dir",
                tmp,
                "--save",
                "",
                "--loglevel",
                "warning",
            ]
        )
        try:
            wait(sock.exists, 5)
            env = dict(
                os.environ,
                DATABASE_URL=db.get_bind().url.render_as_string(hide_password=False),
                REDIS_URL=f"unix://{sock}",
                GITHUB_TOKEN="",
                GITHUB_APP_CLIENT_ID="",
                GITHUB_APP_CLIENT_SECRET="",
                GITHUB_WEBHOOK_SECRET="",
                GITHUB_APP_SLUG="",
                SESSION_ENCRYPTION_KEY="",
                INDEXING_CAPACITY="32",
            )
            subprocess.run([sys.executable, __file__, "exercise"], env=env, check=True)
        finally:
            stop(proc)


if __name__ == "__main__":
    if len(sys.argv) == 1:
        main()
    elif not (
        engine.url.database.startswith("benchmark_")
        and os.environ.get("REDIS_URL", "").startswith("unix://")
    ):
        sys.exit("Run make benchmark-workers to provision isolated services.")
    elif sys.argv[1] == "exercise":
        exercise()
    elif sys.argv[1] == "consumer":
        consume()
    else:
        sys.exit("Unknown benchmark role")
