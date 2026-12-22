"""Time a one-file update using local GitHub responses, real pgvector and BGE."""

import base64
import hashlib
from statistics import median
from time import perf_counter

import httpx
import numpy as np
from sqlalchemy import select

from app import embeddings, ingestion
from app.incremental import blob_id
from app.models import CodeChunk, File, IndexingRun, Repository
from benchmark import database


class Snapshot:
    """A deterministic public tree with Git blob IDs and no network latency."""

    def __init__(self, files):
        self.files = files
        self.blobs = {blob_id(v): v.encode() for v in files.values()}
        self.tree = [
            {
                "path": p,
                "type": "blob",
                "mode": "100644",
                "sha": blob_id(t),
                "size": len(t.encode()),
            }
            for p, t in sorted(files.items())
        ]
        self.sha = hashlib.sha256(str(self.tree).encode()).hexdigest()[:40]
        self.downloads = []

    def respond(self, request):
        path = request.url.path
        if "/commits/" in path:
            data = {"sha": self.sha, "commit": {"tree": {"sha": self.sha}}}
        elif "/git/trees/" in path:
            data = {"truncated": False, "tree": self.tree}
        elif "/git/blobs/" in path:
            oid = path.split("/")[-1]
            self.downloads.append(oid)
            data = {
                "encoding": "base64",
                "content": base64.b64encode(self.blobs[oid]).decode(),
            }
        else:
            data = {"private": False, "default_branch": "main"}
        return httpx.Response(200, json=data)


def measure(db, name, source):
    repo = db.scalar(select(Repository).filter_by(name=name))
    if not repo:
        repo = Repository(
            owner="bench", name=name, github_url=f"https://github.com/bench/{name}"
        )
        db.add(repo)
        db.flush()
    run = IndexingRun(repository_id=repo.id)
    db.add(run)
    db.commit()
    with httpx.Client(transport=httpx.MockTransport(source.respond)) as client:
        start = perf_counter()
        ingestion.download(db, run.id, client)
        elapsed = perf_counter() - start
    if repo.active_indexing_run_id != run.id or run.status != "READY":
        raise RuntimeError("No new index published")
    return run, elapsed


def chunks(db, run):
    return db.execute(
        select(
            File.path,
            CodeChunk.start_line,
            CodeChunk.end_line,
            CodeChunk.symbol_type,
            CodeChunk.symbol_name,
            CodeChunk.content,
            CodeChunk.embedding,
        )
        .join(File)
        .where(File.indexing_run_id == run.id)
        .order_by(File.path.collate("C"), CodeChunk.start_char)
    ).all()


def main():
    files = {
        f"mod{i}.py": "".join(
            f"def value_{i}_{j}():\n    return {j}\n\n" for j in range(4)
        )
        for i in range(24)
    }
    edited = {**files, "mod0.py": files["mod0.py"].replace("return 0", "return 99")}
    embeddings.encode(["warm up"])
    full_times = []
    sync_times = []
    with database() as db:
        for i in range(3):
            measure(db, f"sync{i}", Snapshot(files))
            updated, sync_time = measure(db, f"sync{i}", Snapshot(edited))
            full, full_time = measure(db, f"full{i}", Snapshot(edited))
            if (
                updated.changes["embedded"] != 1
                or updated.changes["reused"] != full.total_chunks - 1
            ):
                raise RuntimeError("Unexpected vector reuse")
            for a, b in zip(chunks(db, updated), chunks(db, full), strict=True):
                if a[:-1] != b[:-1]:
                    raise RuntimeError("Snapshot mismatch")
                np.testing.assert_allclose(a[-1], b[-1], atol=1e-5)
            print(f"Full {full_time:.4f}s, sync {sync_time:.4f}s, {updated.changes}")
            full_times.append(full_time)
            sync_times.append(sync_time)
    print(f"Median speedup {median(full_times) / median(sync_times):.2f}x")


if __name__ == "__main__":
    main()
