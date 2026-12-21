from unittest.mock import Mock

import httpx
import pytest
from sqlalchemy import select
from sqlalchemy.orm import Session

from app import chunking, embeddings, ingestion
from app.models import Citation, Conversation, File, IndexingRun, Message
from app.repositories import imports
from sync_benchmark import Snapshot

BASE = "/api/v1/repos"


@pytest.mark.anyio
async def test_sync_lifecycle(database, client, monkeypatch):
    enqueue = Mock()
    monkeypatch.setattr(imports, "enqueue", enqueue)
    monkeypatch.setattr(ingestion, "engine", database)
    factory = httpx.Client
    files = {
        "old.py": "def removed(): pass\n",
        "keep.py": "def stable(): pass\n",
        "move.py": "def move(): pass\n",
        "edit.py": "def edit(): return 1\n\ndef same(): pass\n",
    }
    original = Snapshot(files)

    def finish(snapshot):
        with monkeypatch.context() as patch:
            patch.setattr(
                ingestion.httpx,
                "Client",
                lambda **kw: factory(
                    transport=httpx.MockTransport(snapshot.respond), **kw
                ),
            )
            ingestion.ingest(enqueue.call_args.args[1])

    assert (await client.post(BASE + "/999/sync")).status_code == 404
    rid = (
        await client.post(BASE, json={"url": "https://github.com/example/test"})
    ).json()["repository_id"]
    path = f"{BASE}/{rid}"

    async def sync(status=202):
        result = await client.post(path + "/sync")
        assert result.status_code == status

    async def progress():
        return (await client.get(path + "/status")).raise_for_status().json()

    async def search():
        return (
            (
                await client.post(
                    path + "/search", json={"query": "removed", "mode": "keyword"}
                )
            )
            .raise_for_status()
            .json()
        )

    await sync(409)
    finish(original)
    before = await progress()
    assert before["status"] == "READY"
    hit = (await search())[0]
    with Session(database) as db:
        chat = Conversation(repository_id=rid, title="Prior answer")
        db.add(chat)
        db.flush()
        cid = chat.id
        msg = Message(conversation_id=cid, role="assistant", content="See [1]")
        db.add(msg)
        db.flush()
        db.add(
            Citation(
                message_id=msg.id,
                chunk_id=hit["chunk_id"],
                source_id=1,
                commit_sha=original.sha,
                file_path="old.py",
                start_line=1,
                end_line=1,
            )
        )
        db.commit()

    encode = Mock(wraps=embeddings.encode)
    parse = Mock(wraps=ingestion.chunk_file)
    monkeypatch.setattr(embeddings, "encode", encode)
    monkeypatch.setattr(ingestion, "chunk_file", parse)
    await sync()
    await sync(409)
    assert (await client.delete(path)).status_code == 409
    assert (await progress())["active"]["id"] == before["id"]
    assert (await search())[0] == hit
    unchanged = Snapshot(files)
    finish(unchanged)
    check = await progress()
    assert check["changes"]["up_to_date"] and check["commit_sha"] == original.sha
    assert check["active"]["id"] == before["id"]
    assert not unchanged.downloads and not encode.called and not parse.called

    files["edit.py"] = files["edit.py"].replace("return 1", "return 10")
    files["renamed.py"] = files.pop("move.py")
    files["new.py"] = "def fresh(): pass\n"
    del files["old.py"]
    update = Snapshot(files)
    await sync()
    with monkeypatch.context() as patch:
        patch.setattr(embeddings, "encode", Mock(side_effect=ValueError("sensitive")))
        finish(update)
    failed = await progress()
    assert failed["status"] == "FAILED" and "sensitive" not in failed["error_message"]
    assert (await search())[0] == hit
    assert (
        await client.post(BASE, json={"url": "https://github.com/example/test"})
    ).status_code == 409
    assert (await client.get(path + f"/files/{hit['file_id']}")).status_code == 200
    with Session(database) as db:
        assert not db.scalar(select(File).filter_by(indexing_run_id=failed["id"]))
    await sync()
    parse.reset_mock()
    update = Snapshot(files)
    finish(update)
    result = await progress()
    assert result["status"] == "READY" and result["id"] == result["active"]["id"]
    assert result["changes"] == {
        "added": 1,
        "modified": 1,
        "renamed": 1,
        "deleted": 1,
        "unchanged": 1,
        "embedded": 3,
        "reused": 2,
    }
    assert len(update.downloads) == 2
    assert {call.args[0] for call in parse.call_args_list} == {
        "edit.py",
        "renamed.py",
        "new.py",
    }
    inputs = [s for c in encode.call_args_list for s in c.args[0]]
    assert len(inputs) == 3 and any("renamed.py" in s for s in inputs)
    assert all("def same" not in s for s in inputs)
    assert not await search()
    assert {x["path"] for x in (await client.get(path + "/tree")).json()} == set(files)
    assert (await client.get(path + f"/files/{hit['file_id']}")).status_code == 404
    history = (await client.get(f"/api/v1/conversations/{cid}")).json()
    ref = history["messages"][0]["citations"][0]
    assert ref["archived_file_id"] == hit["file_id"] and original.sha in ref["url"]
    route = f"/chunks/{hit['chunk_id']}/source"
    assert (await client.get(path + route)).json()["content"] == "def removed(): pass\n"
    assert (await client.get(BASE + "/999" + route)).status_code == 404

    for module, key in [(chunking, "PARSER_VERSION"), (embeddings, "MODEL")]:
        monkeypatch.setattr(module, key, "next-version")
        encode.reset_mock()
        await sync()
        finish(Snapshot(files))
        result = await progress()
        assert result["changes"]["reused"] == 0
        assert result["changes"]["embedded"] == 5
        assert sum(len(c.args[0]) for c in encode.call_args_list) == 5

    await sync()
    finish(Snapshot({}))
    assert (await progress())["changes"]["deleted"] == 4
    assert (await client.get(path + "/tree")).json() == []
    assert not await search()
    assert (await client.get(path + route)).status_code == 200
    assert (await client.delete(path)).status_code == 204
    with Session(database) as db:
        assert not db.scalar(select(IndexingRun))


def test_rename_hints_only_pair_unmatched_paths_once():
    from app.incremental import changes

    old = {
        p: File(path=p, content_hash=h)
        for p, h in [("a.py", "1"), ("b.py", "1"), ("c.py", "2")]
    }
    current = [
        File(path=p, content_hash=h)
        for p, h in [("d.py", "1"), ("e.py", "3"), ("f.py", "4")]
    ]

    def hints():
        return [("c.py", "e.py"), ("c.py", "f.py"), ("a.py", "not-imported.py")]

    assert changes(old, current, hints) == {
        "renamed": 2,
        "deleted": 1,
        "added": 1,
        "modified": 0,
        "unchanged": 0,
    }


def test_new_commit_same_tree_and_changed_symbol(database, monkeypatch):
    from sync_benchmark import measure

    code = "class One:\n    def method(self): return 1\n"
    files = {"example.py": code}
    with Session(database, expire_on_commit=False) as db:
        original, _ = measure(db, "example", Snapshot(files))
        unchanged = Snapshot(files)
        unchanged.sha = "a" * 40
        with monkeypatch.context() as patch:
            patch.setattr(ingestion, "chunk_file", Mock(side_effect=AssertionError))
            patch.setattr(embeddings, "encode", Mock(side_effect=AssertionError))
            new, _ = measure(db, "example", unchanged)
        assert new.commit_sha != original.commit_sha
        assert new.changes["reused"] == original.total_chunks == 2
        assert not unchanged.downloads

        encode = Mock(wraps=embeddings.encode)
        monkeypatch.setattr(embeddings, "encode", encode)
        changed, _ = measure(
            db, "example", Snapshot({"example.py": code.replace("One", "Two")})
        )
        assert changed.changes["embedded"] == 2
        assert any("Two.method" in item for item in encode.call_args.args[0])


@pytest.mark.anyio
async def test_abandoned_and_unqueueable_sync(database, client, monkeypatch):
    from datetime import UTC, datetime, timedelta

    from redis.exceptions import RedisError

    from sync_benchmark import measure

    with Session(database, expire_on_commit=False) as db:
        current, _ = measure(db, "timeout", Snapshot({"file.py": "pass"}))
        run = IndexingRun(
            repository_id=current.repository_id,
            status="EMBEDDING",
            started_at=datetime.now(UTC) - timedelta(hours=2),
        )
        db.add(run)
        db.commit()
        path = f"{BASE}/{current.repository_id}"
        enqueue = Mock(side_effect=RedisError("sensitive"))
        monkeypatch.setattr(imports, "enqueue", enqueue)
        assert (await client.post(path + "/sync")).status_code == 503
        db.refresh(run)
        assert run.status == "FAILED"
        status = (await client.get(path + "/status")).json()
        assert status["active"]["id"] == current.id and status["status"] == "FAILED"
        assert "sensitive" not in status["error_message"]
        assert (await client.get(path + "/tree")).json()[0]["path"] == "file.py"
        enqueue.side_effect = None
        assert (await client.post(path + "/sync")).status_code == 202
