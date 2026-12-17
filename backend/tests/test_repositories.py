import pytest
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.models import (
    Base,
    Citation,
    CodeChunk,
    Conversation,
    Feedback,
    File,
    IndexingRun,
    Message,
    Repository,
)
from app.repositories import RepositoryCreate, create_repository


@pytest.mark.anyio
async def test_lifecycle(database, client):
    url = "/api/v1/repos"
    assert (await client.get("/ready")).json() == {"database": True, "redis": True}
    assert (await client.get(url)).json() == []
    assert (await client.get(url + "/0")).status_code == 422
    with Session(database) as db:
        repo = create_repository(
            db, RepositoryCreate(owner="demo", name="sample", default_branch="main")
        )
        other = create_repository(
            db, RepositoryCreate(owner="demo", name="other", default_branch="main")
        )
        rid, oid = repo.id, other.id
        run = IndexingRun(repository_id=rid, commit_sha="a" * 40, status="READY")
        chat = Conversation(repository_id=rid, title="Question")
        db.add_all([run, chat])
        db.flush()
        repo.active_indexing_run_id = run.id
        file = File(
            indexing_run_id=run.id,
            path="a.py",
            language="python",
            content_hash="hash",
            line_count=1,
            content="pass",
        )
        message = Message(conversation_id=chat.id, role="assistant", content="See [1]")
        db.add_all([file, message])
        db.flush()
        chunk = CodeChunk(
            file_id=file.id,
            content="pass",
            content_hash="hash",
            symbol_type="module",
            start_line=1,
            end_line=1,
            embedding=[0.0] * 384,
        )
        db.add(chunk)
        db.flush()
        db.add_all(
            [
                Citation(
                    message_id=message.id,
                    chunk_id=chunk.id,
                    commit_sha=run.commit_sha,
                    file_path=file.path,
                    start_line=1,
                    end_line=1,
                ),
                Feedback(message_id=message.id, rating=1),
            ]
        )
        db.commit()
        other.active_indexing_run_id = run.id
        with pytest.raises(IntegrityError):
            db.commit()
        db.rollback()
    database.dispose()
    assert (await client.get(url + "?limit=1")).json()[0]["id"] == oid
    detail = await client.get(f"{url}/{rid}")
    assert detail.json()["github_url"] == "https://github.com/demo/sample"
    assert detail.json()["active_indexing_run_id"]
    deleted = await client.delete(f"{url}/{rid}")
    assert deleted.status_code == 204 and not deleted.content
    assert (await client.get(f"{url}/{rid}")).status_code == 404
    assert (await client.delete(f"{url}/{rid}")).status_code == 404
    with Session(database) as db:
        for table in Base.metadata.tables.values():
            assert db.scalar(select(func.count()).select_from(table)) == int(
                table is Repository.__table__
            )
