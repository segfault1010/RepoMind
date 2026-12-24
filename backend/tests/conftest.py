from uuid import uuid4

import httpx
import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app import main
from app.database import engine, get_session, settings


def pytest_addoption(parser):
    parser.addoption(
        "--integration",
        action="store_true",
        help="Use a disposable PostgreSQL database",
    )


@pytest.fixture(autouse=True)
def isolated_credentials(monkeypatch):
    # Never use a developer's live credentials in fixture imports.
    monkeypatch.setattr(settings, "github_app_client_id", "")
    monkeypatch.setattr(settings, "github_token", "")


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture
async def client():
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=main.app), base_url="http://test"
    ) as client:
        yield client


@pytest.fixture
def database(request, monkeypatch):
    if not request.config.getoption("--integration"):
        pytest.skip("run make integration with PostgreSQL and Redis")
    name = "test_repomind_" + uuid4().hex
    test_engine = create_engine(engine.url.set(database=name))
    config = Config("alembic.ini")
    config.attributes["url"] = test_engine.url
    with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as admin:
        admin.exec_driver_sql(f"CREATE DATABASE {name}")
        try:
            command.upgrade(config, "head")
            command.check(config)
            command.downgrade(config, "base")
            command.upgrade(config, "head")

            def session():
                with Session(test_engine) as db:
                    yield db

            monkeypatch.setattr(main, "engine", test_engine)
            monkeypatch.setitem(main.app.dependency_overrides, get_session, session)
            yield test_engine
        finally:
            test_engine.dispose()
            admin.exec_driver_sql(f"DROP DATABASE {name}")
