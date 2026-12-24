import base64
import hashlib
import hmac
import json
import secrets
from datetime import UTC, datetime, timedelta
from unittest.mock import Mock
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest
from cryptography.fernet import Fernet
from pydantic import ValidationError
from sqlalchemy import select
from sqlalchemy.orm import Session

from app import auth, hooks, ingestion, main
from app.database import Settings, queue, settings
from app.models import (
    CodeChunk,
    Conversation,
    Feedback,
    File,
    IndexingRun,
    Message,
    Repository,
)
from sync_benchmark import Snapshot

BASE = "/api/v1/repos"
AUTH = "/api/v1/auth"
HOOK = "/api/v1/github/webhook"
URL = {"url": "https://github.com/demo/private"}
ORIGIN = {"origin": "http://127.0.0.1:3000"}


def test_incomplete_settings_fail_closed():
    with pytest.raises(ValidationError):
        Settings(
            github_app_client_id="incomplete",
            _env_file=None,
            database_url="test",
            redis_url="test",
        )


@pytest.fixture
def app_access(database, monkeypatch):
    for key, value in {
        "github_app_client_id": secrets.token_hex(8),
        "github_app_client_secret": secrets.token_hex(),
        "github_app_slug": "repo-test",
        "github_webhook_secret": secrets.token_hex(),
        "session_encryption_key": Fernet.generate_key().decode(),
        "workspace_origin": ORIGIN["origin"],
    }.items():
        monkeypatch.setattr(settings, key, value)
    enqueue = Mock()
    monkeypatch.setattr(ingestion.imports, "enqueue", enqueue)
    monkeypatch.setattr(ingestion, "engine", database)
    info = {
        "id": 42,
        "full_name": "demo/private",
        "private": True,
        "default_branch": "main",
        "permissions": {"pull": True},
    }
    challenge = {}

    def oauth(url, data, **kwargs):
        assert url == "https://github.com/login/oauth/access_token"
        assert data["client_secret"] == settings.github_app_client_secret
        code = data["code"]
        verifier = data["code_verifier"].encode()
        assert (
            base64.urlsafe_b64encode(hashlib.sha256(verifier).digest())
            .decode()
            .rstrip("=")
            == challenge[code]
        )
        return httpx.Response(
            200,
            request=httpx.Request("POST", url),
            json={"access_token": "access-" + code, "expires_in": 3600},
        )

    def github(url, headers, **kwargs):
        uid = int(headers["Authorization"].removeprefix("Bearer access-"))
        path = urlsplit(url).path
        assert url.startswith("https://api.github.com/")
        if path == "/user":
            body = {"id": uid, "login": f"user{uid}"}
        elif path == "/repos/demo/private":
            body = info
        elif path.endswith("/commits"):
            if info.get("deny_contents"):
                return httpx.Response(404)
            body = [{"sha": "a" * 40}]
        elif path.endswith("/pulls/7"):
            body = {
                "title": "Fix parser",
                "state": "open",
                "base": {"repo": {"id": 42}, "ref": "main"},
                "head": {"ref": "fix"},
                "additions": 5,
                "deletions": 2,
                "commits": 2,
                "changed_files": 1,
            }
        elif path.endswith("/pulls/7/files"):
            body = [
                {
                    "filename": "src/parser.py",
                    "changes": 7,
                    "status": "modified",
                    "additions": 5,
                    "deletions": 2,
                    "patch": "private contents",
                }
            ]
        else:
            raise AssertionError(path)
        return httpx.Response(200, request=httpx.Request("GET", url), json=body)

    monkeypatch.setattr(auth.httpx, "get", github)
    monkeypatch.setattr(auth.httpx, "post", oauth)

    async def login(client, uid):
        r = await client.get(AUTH + "/login")
        assert r.status_code == 303 and "HttpOnly" in r.headers["set-cookie"]
        params = parse_qs(urlsplit(r.headers["location"]).query)
        assert params["code_challenge_method"] == ["S256"]
        challenge[str(uid)] = params["code_challenge"][0]
        state = params["state"][0]
        assert (
            await client.get(AUTH + "/callback?state=wrong&code=1")
        ).status_code == 400
        path = AUTH + f"/callback?code={uid}&state={state}"
        callback = await client.get(path)
        assert (
            callback.status_code == 303
            and callback.headers["location"] == settings.workspace_origin + "/"
        )
        assert "access-" not in str(callback.headers)
        assert b"access-" not in queue.get(auth.session_key(uid))
        assert (
            await client.get(path, headers={"cookie": f"{auth.STATE}={state}"})
        ).status_code == 400
        assert (await client.get(AUTH + "/session")).json()["login"] == f"user{uid}"
        client.headers.update(ORIGIN)

    yield login, info, enqueue
    for uid in challenge:
        queue.delete(auth.session_key(int(uid)))


def finish(monkeypatch, run_id, info, uid):
    snapshot = Snapshot({"module.py": "def confidential_sentinel(): return 19"})

    def respond(req):
        assert req.headers["authorization"] == f"Bearer access-{uid}"
        if req.url.path == "/repos/demo/private":
            return httpx.Response(200, json=info)
        return snapshot.respond(req)

    factory = httpx.Client
    with monkeypatch.context() as patch:
        patch.setattr(
            ingestion.httpx,
            "Client",
            lambda **kw: factory(transport=httpx.MockTransport(respond), **kw),
        )
        return ingestion.ingest(run_id)


@pytest.mark.anyio
async def test_private_workspaces(database, app_access, client, monkeypatch):
    login, info, enqueue = app_access
    assert (await client.get(BASE)).status_code == 401
    await login(client, 101)
    assert (
        await client.post(
            BASE, json=URL, headers={"Origin": "https://elsewhere.example"}
        )
    ).status_code == 403
    result = (await client.post(BASE, json=URL)).raise_for_status().json()
    rid = result["repository_id"]
    path = f"{BASE}/{rid}"
    assert "access-" not in repr(enqueue.call_args)
    assert finish(monkeypatch, enqueue.call_args.args[1], info, 101)
    listing = (await client.get(BASE)).json()
    assert (
        len(listing) == 1 and listing[0]["private"] and "account_id" not in listing[0]
    )
    with Session(database) as db:
        file = db.scalar(select(File))
        chunk = db.scalar(select(CodeChunk))
        chat = Conversation(repository_id=rid, title="private discussion")
        db.add(chat)
        db.flush()
        message = Message(
            conversation_id=chat.id, role="assistant", content="private reply"
        )
        db.add(message)
        db.flush()
        fid, cid, chat_id, mid = file.id, chunk.id, chat.id, message.id
        db.commit()
    assert "confidential_sentinel" in (await client.get(f"{path}/files/{fid}")).text
    pull = (await client.get(path + "/pulls/7")).raise_for_status()
    assert (
        "Fix parser" in pull.text
        and "src/parser.py" in pull.text
        and "private contents" not in pull.text
    )
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=main.app), base_url="http://test"
    ) as other:
        await login(other, 202)
        assert (await other.get(BASE)).json() == []
        second = (
            (await other.post(BASE, json=URL))
            .raise_for_status()
            .json()["repository_id"]
        )
        assert second != rid
        for suffix in [
            "",
            "/tree",
            "/status",
            "/summary",
            "/graph",
            f"/files/{fid}",
            f"/chunks/{cid}/source",
            "/conversations",
            "/pulls/7",
        ]:
            r = await other.get(path + suffix)
            assert r.status_code == 404, (suffix, r.text)
        assert (await other.get(f"/api/v1/conversations/{chat_id}")).status_code == 404
        assert (
            await other.post(f"/api/v1/messages/{mid}/feedback", json={"rating": 1})
        ).status_code == 404
        for suffix, data in [
            ("/search", {"query": "private"}),
            ("/chat", {"question": "private"}),
            ("/chat/stream", {"question": "private"}),
            ("/sync", {}),
            ("/retention", {"days": 1}),
        ]:
            assert (await other.post(path + suffix, json=data)).status_code == 404
        assert (await other.delete(path)).status_code == 404
        assert (
            await other.get(f"{BASE}/{second}/chunks/{cid}/source")
        ).status_code == 404
        assert (await other.post(AUTH + "/logout")).status_code == 204
        assert (await other.get(BASE)).status_code == 401
        assert not finish(monkeypatch, enqueue.call_args.args[1], info, 202)
    with Session(database) as db:
        assert db.scalar(select(Feedback)) is None
    assert (await client.get(f"/api/v1/conversations/{chat_id}")).status_code == 200
    info["deny_contents"] = True
    assert (await client.get(f"{path}/files/{fid}")).status_code == 404
    info["deny_contents"] = False
    info["permissions"]["pull"] = False
    assert (await client.get(f"{path}/files/{fid}")).status_code == 404
    assert (await client.post(path + "/sync")).status_code == 404
    assert (await client.delete(path)).status_code == 204
    with Session(database) as db:
        assert db.get(Message, mid) is None and db.get(CodeChunk, cid) is None
    monkeypatch.setattr(settings, "github_app_client_id", "")
    assert (await client.get(BASE)).json() == []
    assert (await client.get(f"{BASE}/{second}")).status_code == 404


@pytest.mark.anyio
async def test_webhook_and_expiration(database, app_access, client, monkeypatch):
    login, info, enqueue = app_access
    await login(client, 303)
    rid = (await client.post(BASE, json=URL)).json()["repository_id"]
    path = f"{BASE}/{rid}"

    async def push(branch, valid=True):
        body = json.dumps(
            {
                "ref": "refs/heads/" + branch,
                "repository": info,
                "after": settings.github_app_client_id,
            }
        ).encode()
        signature = hmac.new(
            settings.github_webhook_secret.encode(), body, hashlib.sha256
        ).hexdigest()
        return await client.post(
            HOOK,
            content=body,
            headers={
                "X-GitHub-Event": "push",
                "X-Hub-Signature-256": "sha256=" + signature if valid else "wrong",
            },
        )

    assert (await push("main", False)).status_code == 403
    assert (await push("topic")).json()["status"] == "ignored"
    assert (await push("main")).json()["status"] == "accepted"
    assert (await push("main")).json()["status"] == "duplicate"
    with Session(database) as db:
        hooks.maintain(db)
        assert enqueue.call_count == 1
        assert finish(monkeypatch, enqueue.call_args.args[1], info, 303)
        hooks.maintain(db)
        hooks.maintain(db)
        assert enqueue.call_count == 2
        assert finish(monkeypatch, enqueue.call_args.args[1], info, 303)
    for days in [0, -1, 3651]:
        assert (
            await client.post(path + "/retention", json={"days": days})
        ).status_code == 422
    for days in [7, None, 1]:
        result = await client.post(path + "/retention", json={"days": days})
        assert bool(result.raise_for_status().json()["expires_at"]) == bool(days)
    with Session(database) as db:
        db.get(Repository, rid).expires_at = datetime.now(UTC) - timedelta(seconds=1)
        db.commit()
        assert (await client.get(path + "/tree")).status_code == 404
        assert (await client.get(BASE)).json() == []
        hooks.maintain(db)
        assert db.get(Repository, rid) is None
        assert db.scalar(select(IndexingRun)) is None
        assert db.scalar(select(File)) is None


def test_hosted_workspace_requires_auth_and_tls():
    config = {
        "_env_file": None,
        "require_github_auth": True,
        "database_url": "test",
        "redis_url": "test",
    }
    with pytest.raises(ValidationError):
        Settings(**config, workspace_origin="https://example.com")
    config.update(
        github_app_client_id="test",
        github_app_client_secret=secrets.token_hex(),
        github_app_slug="test",
        github_webhook_secret=secrets.token_hex(),
        session_encryption_key=Fernet.generate_key().decode(),
    )
    with pytest.raises(ValidationError):
        Settings(**config, workspace_origin="http://127.0.0.1:3000")
    assert Settings(
        **config, workspace_origin="https://example.com"
    ).require_github_auth
    with pytest.raises(ValidationError):
        Settings(
            **config,
            workspace_origin="https://example.com",
            ollama_base_url="https://example.com",
        )
