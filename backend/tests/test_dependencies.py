from types import SimpleNamespace

import pytest
from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session

from app.dependencies import analyze, imports
from app.languages import language_for
from app.models import Dependency, IndexingRun
from app.repositories import RepositoryCreate, create_repository
from sync_benchmark import Snapshot, measure


def targets(path, text, paths):
    file = SimpleNamespace(path=path, content=text, language=language_for(path))
    return set(imports(file, set(paths)))


def test_python_imports():
    text = """import os, pkg.api as api
from pkg import sub as child
from .util import helper
from .. import shared
from ... import escape
from external import ignored
def run():
    from . import nested
# import fake
"""
    expected = {
        "src/pkg/api.py",
        "src/pkg/sub/__init__.py",
        "src/pkg/views/util.py",
        "src/pkg/shared.py",
        "src/pkg/views/nested.py",
    }
    assert (
        targets("src/pkg/views/main.py", text, expected | {"fake.py", "ignored.py"})
        == expected
    )
    assert targets("pkg/view.py", "from .. import escape", {"escape.py"}) == set()
    assert targets("app.py", "from lib import *", {"lib/__init__.py"}) == {
        "lib/__init__.py"
    }
    assert not targets("guide.md", "import main", {"main.py"})


@pytest.mark.parametrize("path", ["src/view.js", "src/view.ts", "src/view.tsx"])
def test_web_modules(path):
    text = """import {x} from "./tools";
import "../style.js";
export * from "./folder";
const y = require("./nested/../util");
import "library";
const example = "require('./fake')";
import('./dynamic');
require(variable);
require("../../outside");
"""
    expected = {"src/tools.ts", "style.tsx", "src/folder/index.js", "src/util.cjs"}
    assert (
        targets(
            path,
            text,
            expected | {"src/fake.js", "library.js", "src/dynamic.ts", "outside.js"},
        )
        == expected
    )
    assert targets("src/view.ts", "import api = require('./api');", {"src/api.ts"}) == {
        "src/api.ts"
    }


def test_cycles_and_impact():
    result = analyze(
        range(8), [(0, 1), (0, 2), (1, 3), (2, 3), (3, 4), (4, 3), (5, 5), (6, 7)], 3
    )
    assert result == {
        "dependencies": [4],
        "dependents": [1, 2, 4],
        "impact": [0, 1, 2, 4],
        "cycles": [[3, 4], [5]],
    }
    chain = analyze(range(1000), [(i, i + 1) for i in range(999)], 999)
    assert not chain["cycles"] and chain["impact"] == list(range(999))


@pytest.mark.anyio
async def test_graph_lifecycle(database, client):
    with Session(database) as db:
        repo = create_repository(db, RepositoryCreate(owner="bench", name="graph"))
        url = f"/api/v1/repos/{repo.id}/graph"
        db.add(IndexingRun(repository_id=repo.id))
        db.commit()
        assert (await client.get(url)).status_code == 409
        files = {
            "main.py": "import a, a\nimport missing",
            "a.py": "import b",
            "b.py": "import a",
            "empty.md": "# Read me",
        }
        run, _ = measure(db, "graph", Snapshot(files))
        assert run.graph_ready
        assert db.scalar(select(func.count()).select_from(Dependency)) == 3
        result = (await client.get(url)).raise_for_status().json()
        ids = {n["path"]: n["id"] for n in result["nodes"]}
        a, b, main = ids["a.py"], ids["b.py"], ids["main.py"]
        assert result["edges"] == sorted([[a, b], [b, a], [main, a]])
        assert result["cycles"] == [sorted([a, b])]
        assert result["commit_sha"] == run.commit_sha
        # Simulate a pre-migration snapshot and verify the lazy backfill persists.
        db.execute(delete(Dependency))
        run.graph_ready = False
        db.commit()
        for _ in range(2):
            data = (
                (await client.get(url, params={"file_id": b})).raise_for_status().json()
            )
            assert data["dependencies"] == data["dependents"] == [a]
            assert data["impact"] == sorted([main, a])
            assert data["edges"] == sorted([[a, b], [b, a]])
        db.refresh(run)
        assert (
            run.graph_ready
            and db.scalar(select(func.count()).select_from(Dependency)) == 3
        )
        isolated = (await client.get(url, params={"file_id": ids["empty.md"]})).json()
        assert (
            isolated["impact"]
            == isolated["dependencies"]
            == isolated["dependents"]
            == []
        )
        assert (await client.get(url + "?file_id=0")).status_code == 422
        other, _ = measure(
            db, "other", Snapshot({"a.py": "import main", "main.py": "pass"})
        )
        assert (
            await client.get(f"/api/v1/repos/{other.repository_id}/graph?file_id={a}")
        ).status_code == 404
        del files["b.py"]
        files["missing.py"] = "pass"
        updated, _ = measure(db, "graph", Snapshot(files))
        assert updated.changes["reused"] > 0
        assert (await client.get(url, params={"file_id": a})).status_code == 404
        result = (await client.get(url)).json()
        ids = {n["path"]: n["id"] for n in result["nodes"]}
        assert not result["cycles"]
        assert result["edges"] == sorted(
            [[ids["main.py"], ids[p]] for p in ("a.py", "missing.py")]
        )
        assert (await client.delete(url.removesuffix("/graph"))).status_code == 204
        assert db.scalar(select(func.count()).select_from(Dependency)) == 1
        assert (await client.get(url)).status_code == 404


@pytest.mark.anyio
async def test_web_cycle_and_change_impact(database, client):
    files = {
        "src/entry.js": 'const { boot } = require("./app");',
        "src/app.ts": 'export { View } from "./ui";',
        "src/ui/index.tsx": 'import { boot } from "../app.js";',
        "src/unused.ts": 'import("external");',
    }
    with Session(database) as db:
        run, _ = measure(db, "web", Snapshot(files))
        path = f"/api/v1/repos/{run.repository_id}/graph"
        graph = (await client.get(path)).raise_for_status().json()
        ids = {node["path"]: node["id"] for node in graph["nodes"]}
        entry, app, view = (
            ids[p] for p in ("src/entry.js", "src/app.ts", "src/ui/index.tsx")
        )
        assert graph["edges"] == sorted([[entry, app], [app, view], [view, app]])
        assert graph["cycles"] == [sorted([app, view])]
        result = (
            (await client.get(path, params={"file_id": view})).raise_for_status().json()
        )
        assert result["impact"] == sorted([entry, app])
