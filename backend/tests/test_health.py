from unittest.mock import Mock

import pytest
from redis.exceptions import RedisError
from sqlalchemy.exc import OperationalError

from app import main
from app.database import get_session

pytestmark = pytest.mark.anyio


async def test_health(client):
    response = await client.get(
        "/health",
        headers={"X-Request-ID": "test-123", "Origin": "http://localhost:3000"},
    )
    assert response.status_code == 200
    assert response.json() == {"status": "ok"}
    assert response.headers["x-request-id"] == "test-123"
    assert response.headers["access-control-allow-origin"] == "http://localhost:3000"


async def test_errors(client, monkeypatch):
    def unavailable():
        raise OperationalError("secret sql", {}, Exception("secret password"))

    monkeypatch.setitem(main.app.dependency_overrides, get_session, unavailable)
    response = await client.get(
        "/api/v1/repos", headers={"Origin": "https://untrusted.example"}
    )
    assert response.status_code == 503
    assert "secret" not in response.text
    assert response.json()["request_id"] == response.headers["x-request-id"]
    assert "access-control-allow-origin" not in response.headers


async def test_unready(client, monkeypatch):
    monkeypatch.setattr(
        main.engine, "connect", Mock(side_effect=OperationalError("", {}, None))
    )
    monkeypatch.setattr(main.queue, "ping", Mock(side_effect=RedisError))
    response = await client.get("/ready")
    assert response.status_code == 503
    assert response.json() == {"database": False, "redis": False}
