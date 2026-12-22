"""Exercise the real import, encoder and retrieval with a deterministic GitHub tree."""

import json
from pathlib import Path

import httpx
import pytest
from sqlalchemy.orm import Session

from app import ingestion
from app.models import IndexingRun
from app.repositories import RepositoryCreate, create_repository
from sync_benchmark import Snapshot

DATA = Path(__file__).resolve().parents[2] / "evaluation/multilingual"


def publish(db, repo, files):
    snapshot = Snapshot(files)
    run = IndexingRun(repository_id=repo.id)
    db.add(run)
    db.commit()
    with httpx.Client(transport=httpx.MockTransport(snapshot.respond)) as github:
        ingestion.download(db, run.id, github)
    assert run.status == "READY"
    return run


@pytest.mark.anyio
async def test_multilingual_retrieval(database, client):
    files = {p.name: p.read_text() for p in (DATA / "src").iterdir() if p.is_file()}
    cases = [
        json.loads(line) for line in (DATA / "questions.jsonl").read_text().splitlines()
    ]
    with Session(database) as db:
        repo = create_repository(db, RepositoryCreate(owner="demo", name="shop"))
        url = f"/api/v1/repos/{repo.id}"
        # A v1 snapshot must be rebuilt even if the upstream commit is unchanged.
        old = publish(
            db,
            repo,
            {"inventory.py": files["inventory.py"], "guide.md": files["guide.md"]},
        )
        old.parser_version = "ast-v1"
        old.commit_sha = Snapshot(files).sha
        db.commit()
        run = publish(db, repo, files)
        assert repo.active_indexing_run_id == run.id
        assert run.parser_version != old.parser_version
        tree = (await client.get(url + "/tree")).raise_for_status().json()
        languages = {f["path"]: f["language"] for f in tree}
        assert languages.keys() == files.keys()
        for case in cases:
            language, path = case["language"], case["path"]
            assert languages[path] == language
            for mode, filtered in (
                ("keyword", True),
                ("semantic", True),
                ("hybrid", True),
                ("semantic", False),
            ):
                query = case["symbol"] if mode == "keyword" else case["query"]
                body = {"query": query, "mode": mode}
                if filtered:
                    body["language"] = language
                hits = (
                    (await client.post(url + "/search", json=body))
                    .raise_for_status()
                    .json()
                )
                if filtered:
                    assert all(languages[h["path"]] == language for h in hits)
                assert any(
                    h["path"] == path
                    and h["start_line"] <= case["line"] <= h["end_line"]
                    and h["commit_sha"] == run.commit_sha
                    for h in hits
                ), (mode, case, hits)
                if mode == "keyword":
                    assert hits[0]["symbol_name"] == case["symbol"]
        bad = await client.post(
            url + "/search", json={"query": "cart", "language": "ruby"}
        )
        assert bad.status_code == 422
        updated = publish(
            db, repo, {**files, "settings.js": 'export const currency = "EUR";'}
        )
        assert updated.changes["reused"] == run.total_chunks - 1
        assert updated.changes["embedded"] == 1
