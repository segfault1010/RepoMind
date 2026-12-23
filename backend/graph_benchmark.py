"""Paired hybrid vs graph evaluation on the frozen Phase 8 manifest."""

import argparse
import asyncio
import json
from statistics import mean, median
from time import perf_counter

from app import rag, retrieval
from app.models import IndexingRun
from app.repositories import SearchRequest, ensure_graph
from benchmark import (
    OUT,
    PINS,
    database,
    generate,
    index,
    metrics,
    questions,
    sources,
    validate_evidence,
)


def citation_scores(evidence, citations):
    spans = list(citations.values())

    def matches(span, e):
        path, start, end = span
        return e["path"] == path and start <= e["line"] <= end

    return {
        "supported": sum(any(matches(span, e) for e in evidence) for span in spans),
        "cited": len(spans),
        "both": all(any(matches(span, e) for span in spans) for e in evidence),
    }


def summarize(results):
    summary = {}
    for mode in ("hybrid", "graph"):
        rows = [r for r in results if r["mode"] == mode]
        multi = [r for r in rows if "generation" in r]
        scores = [r["generation"] for r in multi]
        groups = {}
        for split in ("dev", "test"):
            subset = [r for r in rows if r["split"] == split]
            groups[split] = {
                k: mean(r[k] for r in subset if k in r) for k in ("hit", "recall", "rr")
            }
            groups[split]["median_ms"] = median(r["ms"] for r in subset)
        groups["multi"] = {
            "both_retrieved": sum(r["recall"] == 1 for r in multi),
            "answered": sum(g["status"] == "answered" for g in scores),
            **{
                key: sum(g[key] for g in scores)
                for key in ("supported", "cited", "both")
            },
        }
        summary[mode] = groups
    return summary


def retrieve_pairs():
    data = questions()
    results = []
    generations = []
    with database() as db:
        runs = {}
        for repo in PINS:
            files = sources(repo)
            validate_evidence(repo, files, data)
            run_id, _ = index(db, repo, files, "ast")
            ensure_graph(db, db.get(IndexingRun, run_id))
            db.commit()
            runs[repo] = run_id
        for q in data:
            modes = ("hybrid", "graph")
            for mode in modes if q["id"] % 2 else reversed(modes):
                request = SearchRequest(query=q["question"], mode=mode, top_k=8)
                start = perf_counter()
                rows, _ = retrieval.retrieve(db, runs[q["repo"]], request)
                record = dict(
                    id=q["id"],
                    mode=mode,
                    split=q["split"],
                    ms=round((perf_counter() - start) * 1000, 3),
                    top5=[
                        [r["path"], r["start_line"], r["end_line"]] for r in rows[:5]
                    ],
                    **metrics(q["evidence"], rows),
                )
                results.append(record)
                if q["category"] == "multi":
                    generations.append((len(results) - 1, q, rows))
    return results, generations


async def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--resume",
        action="store_true",
        help="Resume an interrupted generation run with unchanged code, data and models",
    )
    args = parser.parse_args()
    OUT.mkdir(parents=True, exist_ok=True)
    checkpoint = OUT / "graph.partial.json"
    if args.resume:
        saved = json.loads(checkpoint.read_text())
        results = saved["results"]
        pending = saved["pending"]
    else:
        results, pending = retrieve_pairs()
    while pending:
        temp = checkpoint.with_suffix(".tmp")
        temp.write_text(json.dumps({"results": results, "pending": pending}))
        temp.replace(checkpoint)
        i, q, rows = pending.pop(0)
        record = results[i]
        started = perf_counter()
        try:
            answer = await generate(q, rows)
        except rag.OutputLimit:
            # A capped answer earns no credit. Transport failures still
            # interrupt the run and leave this trial pending for --resume.
            answer = {
                "id": q["id"],
                "status": "truncated",
                "answer": "",
                "citations": {},
                "ms": round((perf_counter() - started) * 1000, 3),
            }
        answer.update(citation_scores(q["evidence"], answer["citations"]))
        record["generation"] = answer
        print(q["id"], record["mode"], answer["status"], flush=True)
    report = {"commits": PINS, "summary": summarize(results), "results": results}
    (OUT / "graph.json").write_text(json.dumps(report, indent=2) + "\n")
    checkpoint.unlink(missing_ok=True)
    print(json.dumps(report["summary"], indent=2))


if __name__ == "__main__":
    asyncio.run(main())
