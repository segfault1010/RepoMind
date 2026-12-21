"""Run from backend/ against a disposable database. See evaluation/README.md."""

import asyncio
import json
import resource
from contextlib import contextmanager
from dataclasses import asdict
from hashlib import sha256
from pathlib import Path
from statistics import mean
from time import perf_counter
from uuid import uuid4
from zipfile import ZipFile

import httpx
import numpy as np
from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, insert
from sqlalchemy.orm import Session

from app import chunking, embeddings, rag, retrieval
from app.database import engine
from app.models import CodeChunk, File, IndexingRun, Repository
from app.repositories import Match, SearchRequest

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / ".local" / "evaluation"
PINS = {
    "pallets/flask": "49943b5a94413a530761350f04e896f76e8d620e",
    "psf/requests": "76dfda3dbbe33933fa68700320ad889a3b97aa6a",
    "pallets/click": "656c391b60c93f2cb052967f7e9c66a8d678900d",
}


DIGESTS = {
    "pallets/flask": "e411cfcc71df5502c02a0330c0e1e9ae94bcd9551c77b18db3c370476fa25c6a",
    "psf/requests": "f5a936f4849cb02c10a32ac74b2a6160d7cfeb8339a4b410f47154458edf05fe",
    "pallets/click": "73d52100e4d5dbf772b5186881e2763599fc0bcc7a340ea8d28b4e7e1230a48c",
}


def sources(repo):
    sha = PINS[repo]
    archive = ROOT / ".local" / f"{sha}.zip"
    if not archive.exists():
        response = httpx.get(
            f"https://codeload.github.com/{repo}/zip/{sha}", timeout=120
        )
        response.raise_for_status()
        archive.write_bytes(response.content)
    package = repo.split("/")[1]
    with ZipFile(archive) as z:
        if z.comment.decode() != sha:
            raise ValueError("Wrong snapshot")
        files = {
            p.split("/", 1)[1]: z.read(p).decode()
            for p in sorted(z.namelist())
            if p.startswith(f"{package}-{sha}/src/{package}/") and p.endswith(".py")
        }

    if sha256(json.dumps(files, sort_keys=True).encode()).hexdigest() != DIGESTS[repo]:
        raise ValueError(f"Snapshot contents changed for {repo}")
    return files


@contextmanager
def database():
    name = "benchmark_" + uuid4().hex
    target = create_engine(engine.url.set(database=name))
    with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as admin:
        admin.exec_driver_sql(f"CREATE DATABASE {name}")
        try:
            config = Config("alembic.ini")
            config.attributes["url"] = target.url
            command.upgrade(config, "head")
            with Session(target, expire_on_commit=False) as db:
                yield db
        finally:
            target.dispose()
            admin.exec_driver_sql(f"DROP DATABASE {name}")


def index(db, repo, files, method):
    start = perf_counter()
    owner, name = repo.split("/")
    project = Repository(
        owner=owner,
        name=name + "-" + method,
        github_url=f"https://github.com/{repo}#{method}",
    )
    db.add(project)
    db.flush()
    run = IndexingRun(
        repository_id=project.id,
        commit_sha=PINS[repo],
        status="PARSED",
        total_files=len(files),
        processed_files=len(files),
        total_chunks=0,
    )
    db.add(run)
    db.flush()
    for path, content in files.items():
        file = File(
            indexing_run_id=run.id,
            path=path,
            language="python",
            content=content,
            content_hash=sha256(content.encode()).hexdigest(),
            line_count=len(content.splitlines()),
        )
        db.add(file)
        db.flush()
        # The fallback window splitter has no access to AST boundaries or names.
        chunks = chunking.chunk_file(
            path, "python" if method == "ast" else "fixed", content
        )
        if chunks:
            db.execute(
                insert(CodeChunk), [dict(file_id=file.id, **asdict(c)) for c in chunks]
            )
            run.total_chunks += len(chunks)
    embeddings.publish(db, run)
    db.commit()
    seconds = perf_counter() - start
    stats = {
        "repo": repo,
        "method": method,
        "files": len(files),
        "chunks": run.total_chunks,
        "seconds": seconds,
        "files_per_second": len(files) / seconds,
        "chunks_per_second": run.total_chunks / seconds,
    }
    print(stats, flush=True)
    return run.id, stats


def validate_evidence(repo, files, data):
    spans = {}
    for q in data:
        if q["repo"] != repo:
            continue
        for e in q["evidence"]:
            path = e["path"]
            if path not in spans:
                spans[path] = chunking.chunk_file(path, "python", files[path])
            if not any(
                c.symbol_name == e["symbol"] and c.start_line <= e["line"] <= c.end_line
                for c in spans[path]
            ):
                raise ValueError(f"Missing evidence for question {q['id']}")


def build(db):
    runs = {}
    stats = []
    for repo in PINS:
        files = sources(repo)
        validate_evidence(repo, files, questions())
        for method in ("fixed", "ast"):
            runs[repo, method], measurement = index(db, repo, files, method)
            stats.append(measurement)
    return runs, stats


CONFIGS = {
    "A": ("fixed", "keyword"),
    "B": ("fixed", "semantic"),
    "C": ("ast", "semantic"),
    "D": ("ast", "hybrid"),
    "E": ("ast", "hybrid_reranked"),
}


def questions():
    data = [
        json.loads(line)
        for line in (ROOT / "evaluation/questions.jsonl").read_text().splitlines()
    ]

    for i, q in enumerate(data, 1):
        if (
            q["id"] != i
            or q["commit"] != PINS[q["repo"]]
            or q["answerable"] != bool(q["evidence"])
        ):
            raise ValueError(f"Inconsistent question {i}")
    return data


def metrics(evidence, rows):
    if not evidence:
        return {}
    ranks = [
        next(
            (
                i
                for i, r in enumerate(rows[:5], 1)
                if r["path"] == e["path"]
                and r["start_line"] <= e["line"] <= r["end_line"]
            ),
            0,
        )
        for e in evidence
    ]
    hits = [rank for rank in ranks if rank]
    return {
        "recall": len(hits) / len(ranks),
        "hit": int(bool(hits)),
        "rr": 1 / min(hits) if hits else 0,
    }


def latency(values):
    return {f"p{p}_ms": round(float(np.percentile(values, p)), 3) for p in (50, 95)}


def aggregate(rows):
    return {
        key: mean(r[key] for r in rows if key in r) for key in ["recall", "hit", "rr"]
    } | latency([r["ms"] for r in rows])


def choose(dev):
    d, e = dev["D"], dev["E"]
    eligible = ["C", "D"]
    if e["hit"] > d["hit"] and e["p95_ms"] <= 2 * d["p95_ms"]:
        eligible.append("E")
    # max keeps the first (simplest) pipeline on ties.
    return max(eligible, key=lambda k: dev[k]["hit"])


def search(db, runs, q, label):
    method, mode = CONFIGS[label]
    data = SearchRequest(query=q["question"], mode=mode, top_k=8)
    start = perf_counter()
    rows, rerank_ms = retrieval.retrieve(db, runs[q["repo"], method], data)
    ms = (perf_counter() - start) * 1000
    return rows, dict(
        id=q["id"],
        config=label,
        ms=round(ms, 3),
        rerank_ms=round(rerank_ms, 3),
        **metrics(q["evidence"], rows),
        top5=[[r["path"], r["start_line"], r["end_line"]] for r in rows[:5]],
    )


async def generate(q, rows):
    prompt, sources = rag.prompt(
        q["question"], [], [Match.model_validate(r) for r in rows]
    )
    start = perf_counter()
    answer = "".join([s async for s in rag.Ollama().generate(prompt)])
    try:
        answer, cited = rag.validate(answer, sources)
        status = "answered" if cited else "abstained"
    except rag.GenerationError:
        status = "invalid"
        cited = []
    return {
        "id": q["id"],
        "status": status,
        "answer": answer,
        "ms": round((perf_counter() - start) * 1000, 3),
        "citations": {
            s.source_id: [s.file_path, s.start_line, s.end_line] for s in cited
        },
    }


def save(name, data):
    (OUT / name).write_text(json.dumps(data, indent=2) + "\n")


def chart(summary):
    """Compare both splits on common linear axes, with numbers for small bars."""
    labels = [
        "Fixed / keyword",
        "Fixed / semantic",
        "AST / semantic",
        "AST / hybrid",
        "AST / reranked",
    ]
    peak = max(summary[s][k]["p95_ms"] for k in CONFIGS for s in ("dev", "test"))
    svg = [
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 860 520" role="img" aria-labelledby="title">',
        '<title id="title">Hit rate at five and p95 retrieval time in milliseconds</title>',
        '<rect width="860" height="520" fill="#f8fafc"/>',
        '<g font-family="sans-serif" font-size="15" fill="#10283f">',
        '<text x="24" y="34" font-size="21" font-weight="bold">RepoMind retrieval benchmark</text>',
        '<text x="235" y="70">Hit rate @ 5 · higher is better</text>',
        '<text x="550" y="70">p95 (ms) · lower is better</text>',
    ]
    for n, (split, title) in enumerate([("dev", "Development"), ("test", "Held out")]):
        y = 98 + n * 210
        svg.append(f'<text x="24" y="{y}" font-weight="bold">{title}</text>')
        for label, key in zip(labels, CONFIGS, strict=True):
            y += 33
            row = summary[split][key]
            svg.append(f'<text x="24" y="{y}">{key}   {label}</text>')
            for x, value, color, caption in [
                (235, row["hit"], "#08786a", f"{row['hit']:.1%}"),
                (550, row["p95_ms"] / peak, "#4157a2", f"{row['p95_ms']:.1f}"),
            ]:
                svg.append(
                    f'<rect x="{x}" y="{y - 13}" width="{210 * value:.2f}" height="14" rx="2" fill="{color}"/>'
                )
                svg.append(f'<text x="{x + 220}" y="{y}">{caption}</text>')
    return "\n".join([*svg, "</g></svg>", ""])


def evaluate(db, runs, stats):
    data = questions()
    summary = {
        "index": stats,
        "configs": CONFIGS,
        "commits": PINS,
        "encoder": embeddings.MODEL,
        "generator": rag.MODEL,
    }
    matches = {}
    for split in ("dev", "test"):
        report = {}
        results = []
        for label in CONFIGS:
            for q in data:
                if q["split"] != split:
                    continue
                rows, row = search(db, runs, q, label)
                if label in ("C", "D", "E"):
                    matches[q["id"], label] = rows
                results.append(row)
            report[label] = aggregate([r for r in results if r["config"] == label])
            print(split, label, report[label], flush=True)
        summary[split] = report
        if split == "dev":
            summary["selected"] = choose(report)
        (OUT / f"{split}.jsonl").write_text(
            "".join(json.dumps(r) + "\n" for r in results)
        )
        save("results.json", summary)
    (OUT / "quality.svg").write_text(chart(summary))
    answers = []
    with (OUT / "answers.jsonl").open("w") as out:
        for q in sorted(data, key=lambda q: q["split"]):
            a = asyncio.run(generate(q, matches[q["id"], summary["selected"]]))
            answers.append(a)
            print(json.dumps(a), file=out, flush=True)
            print(a["id"], a["status"], a["ms"], flush=True)
    summary["peak_runner_mib"] = (
        resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024
    )
    for split in ("dev", "test"):
        subset = [a for a in answers if data[a["id"] - 1]["split"] == split]
        unknown = [a for a in subset if not data[a["id"] - 1]["answerable"]]
        summary[split]["generation"] = dict(
            **latency([a["ms"] for a in subset]),
            abstention_accuracy=mean(a["status"] == "abstained" for a in unknown),
            invalid=sum(a["status"] == "invalid" for a in subset),
        )
    save("results.json", summary)


if __name__ == "__main__":
    OUT.mkdir(parents=True, exist_ok=True)
    with database() as db:
        evaluate(db, *build(db))
