from unittest.mock import Mock

import numpy as np
import pytest
from sqlalchemy import select, text
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from app import embeddings, retrieval
from app.ingestion import parse_snapshot
from app.models import CodeChunk, File, IndexingRun, Repository
from app.repositories import RepositoryCreate, create_repository


def test_encoder_padding_and_ranking():
    query = embeddings.PREFIX + "how to connect to postgres"
    vectors = embeddings.encode(
        [query, "Database connection URL for PostgreSQL", "resize a jpeg image"]
    )
    assert vectors.shape == (3, 384)
    np.testing.assert_allclose(np.linalg.norm(vectors, axis=1), 1, atol=1e-6)
    np.testing.assert_allclose(
        embeddings.encode(["resize a jpeg image"])[0], vectors[2], atol=1e-5
    )
    assert vectors[0] @ vectors[1] > vectors[0] @ vectors[2]
    for inputs in [[], ["x"] * 17, ["! " * 513]]:
        with pytest.raises(ValueError):
            embeddings.encode(inputs)


@pytest.mark.parametrize("value", [0.0, np.nan, np.inf])
def test_invalid_vectors(monkeypatch, value):
    fake = Mock()
    fake.run.return_value = [np.full((1, 1, 384), value)]
    monkeypatch.setattr(embeddings, "model", lambda: fake)
    with pytest.raises(RuntimeError):
        embeddings.encode(["test"])


@pytest.mark.anyio
@pytest.mark.parametrize(
    "body",
    [
        {"query": "  "},
        {"query": "x" * 513},
        {"query": "x", "top_k": 0},
        {"query": "x", "top_k": 21},
        {"query": "x", "top_k": True},
        {"query": "x", "mode": "unknown"},
    ],
)
async def test_validation(client, body):
    assert (await client.post("/api/v1/repos/1/search", json=body)).status_code == 422


def snapshot(db, name, text):
    repo = create_repository(db, RepositoryCreate(owner="demo", name=name))
    run = IndexingRun(repository_id=repo.id, commit_sha="c" * 40)
    db.add(run)
    db.flush()
    file = File(
        indexing_run_id=run.id,
        path=name + ".py",
        content=text,
        language="python",
        line_count=len(text.splitlines()),
        content_hash="test",
    )
    db.add(file)
    db.flush()
    parse_snapshot(db, run, [file])
    db.commit()
    return repo.id


@pytest.mark.anyio
async def test_backfill_search_and_failure(database, client, monkeypatch):
    data = {"query": "open database connection"}
    with Session(database) as db:
        rid = snapshot(
            db,
            "example",
            "def connect_database():\n    return postgres.connect()\n\ndef resize_image():\n    return jpeg.resize()\n",
        )
        url = f"/api/v1/repos/{rid}/search"
        assert (await client.post(url, json=data)).status_code == 409
        with monkeypatch.context() as patch:
            patch.setattr(embeddings, "BATCH", 1)
            patch.setattr(
                embeddings,
                "encode",
                Mock(side_effect=[np.ones((1, 384)), RuntimeError("private")]),
            )
            with pytest.raises(RuntimeError, match="private"):
                embeddings.index_existing(db)
        assert (
            db.scalar(select(CodeChunk).where(CodeChunk.embedding.is_not(None))) is None
        )
        assert db.get(Repository, rid).active_indexing_run_id is None
        assert db.scalar(select(IndexingRun.status)) == "PARSED"
        empty = snapshot(db, "empty", "")
        snapshot(db, "other", "def open_database_connection(): pass")
        assert embeddings.index_existing(db) == 3
        assert embeddings.index_existing(db) == 0
        assert (
            await client.post(f"/api/v1/repos/{empty}/search", json=data)
        ).json() == []
        matches = (await client.post(url, json=data)).raise_for_status().json()
        assert [m["symbol_name"] for m in matches] == [
            "connect_database",
            "resize_image",
        ]
        for filters, expected in [
            ({"file_id": matches[0]["file_id"], "language": "python"}, matches),
            ({"file_id": matches[0]["file_id"] + 1}, []),
            ({"language": "markdown"}, []),
        ]:
            assert (await client.post(url, json={**data, **filters})).json() == expected
        assert matches[0]["score"] > matches[1]["score"]
        assert matches[0]["commit_sha"] == "c" * 40 and matches[0]["start_line"] == 1
        assert all(m["path"] == "example.py" and "embedding" not in m for m in matches)
        assert (await client.post(url, json={**data, "top_k": 1})).json() == matches[:1]
        assert (await client.post(url, json={"query": "!" * 512})).status_code == 422
        with monkeypatch.context() as patch:
            patch.setattr(
                embeddings, "encode", Mock(side_effect=RuntimeError("private"))
            )
            result = await client.post(url, json=data)
            assert result.status_code == 503 and "private" not in result.text
        run = db.get(IndexingRun, db.get(Repository, rid).active_indexing_run_id)
        run.model_version = "obsolete"
        db.commit()
        assert (await client.post(url, json=data)).status_code == 409
        assert (await client.delete(f"/api/v1/repos/{rid}")).status_code == 204
        assert (await client.post(url, json=data)).status_code == 404


def test_publication_racing_cleanup(database):
    with Session(database) as db, Session(database) as cleanup:
        rid = snapshot(db, "race", "def example(): pass")
        run = db.scalar(select(IndexingRun))
        cleanup.get(IndexingRun, run.id, with_for_update=True)
        with pytest.raises(OperationalError) as caught:
            embeddings.publish(db, run)
        assert caught.value.orig.sqlstate == "55P03"
        db.rollback()
        cleanup.rollback()
        assert db.get(Repository, rid).active_indexing_run_id is None
        assert db.scalar(select(CodeChunk.embedding)) is None
        assert embeddings.index_existing(db) == 1


def test_fusion_and_overlap():
    from types import SimpleNamespace

    from app.retrieval import distinct, fuse, terms

    assert terms("parseHTTPResponse/get_userId.py") == [
        "parse",
        "http",
        "response",
        "get",
        "user",
        "id",
        "py",
    ]
    a, b, c = [
        SimpleNamespace(chunk_id=i, file_id=1, start_char=start, content="abc")
        for i, start in [(1, 0), (2, 1), (3, 3)]
    ]
    ranked = fuse([b, a, c], [a, b])
    assert ranked == [(a, 1 / 61 + 1 / 62), (b, 1 / 61 + 1 / 62), (c, 1 / 63)]
    assert [r.chunk_id for r, _ in distinct(ranked)] == [1, 3]


@pytest.mark.anyio
async def test_modes(database, client, monkeypatch):
    with Session(database) as db:
        rid = snapshot(
            db,
            "tools",
            "def connect_database():\n    return postgres.connect()\n\ndef resizeImage():\n    return jpeg.resize()\n",
        )
        embeddings.index_existing(db)
        assert set(
            db.scalars(
                text(
                    "SELECT indexname FROM pg_indexes WHERE indexdef LIKE '%USING gin%'"
                )
            )
        ) >= {"ix_code_terms", "ix_path_terms"}
    url = f"/api/v1/repos/{rid}/search"

    async def ask(query, mode):
        res = (
            await client.post(url, json={"mode": mode, "query": query})
        ).raise_for_status()
        duration = float(res.headers["server-timing"].split("=")[1])
        assert (duration > 0) == (mode == "hybrid_reranked")
        return res.json()

    for mode in ("keyword", "semantic", "hybrid", "hybrid_reranked"):
        results = await ask("connect_database", mode)
        assert results[0]["symbol_name"] == "connect_database"
        assert len({r["chunk_id"] for r in results}) == len(results)
    assert await ask("open database connection", "hybrid") == await ask(
        "open database connection", "hybrid"
    )
    assert (await ask("open database connection", "hybrid"))[0][
        "symbol_name"
    ] == "connect_database"
    with monkeypatch.context() as patch:
        patch.setattr(retrieval, "reranker", Mock(side_effect=RuntimeError("private")))
        res = await client.post(url, json={"query": "demo", "mode": "hybrid_reranked"})
        assert res.status_code == 503 and "private" not in res.text
    monkeypatch.setattr(embeddings, "encode", Mock(side_effect=RuntimeError("private")))
    for query in ["resize_image", "resizeImage", "resize image"]:
        assert (await ask(query, "keyword"))[0]["symbol_name"] == "resizeImage"
    assert len(await ask("tools.py", "keyword")) == 2
    assert not await ask("! | & ()", "keyword")
    assert not await ask("nonexistent", "keyword")
