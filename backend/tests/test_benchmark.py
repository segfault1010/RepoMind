from collections import Counter
from xml.etree import ElementTree

import pytest

import benchmark as bench


def test_manifest():
    data = bench.questions()
    counts = {
        "exact": 10,
        "behavior": 15,
        "architecture": 10,
        "multi": 10,
        "config": 5,
        "unknown": 10,
    }
    assert Counter(q["category"] for q in data) == counts
    assert len({q["question"] for q in data}) == 60
    for split, size in [("dev", 40), ("test", 20)]:
        subset = [q for q in data if q["split"] == split]
        assert len(subset) == size
        assert {q["repo"] for q in subset} == set(bench.PINS)
        assert {q["category"] for q in subset} == set(counts)
    for q in data:
        assert q["reference"] and q["question"]
        assert q["answerable"] == (q["category"] != "unknown")
        assert len({e["path"] for e in q["evidence"]}) == (
            2 if q["category"] == "multi" else int(q["answerable"])
        )


def test_scoring():
    gold = [{"path": "a", "line": 10}, {"path": "b", "line": 10}]
    a = {"path": "a", "start_line": 5, "end_line": 10}
    b = {**a, "path": "b"}
    miss = {**a, "end_line": 9}
    rows = [miss, a, a, miss, miss, b]
    assert bench.metrics(gold, rows) == {"hit": 1, "recall": 0.5, "rr": 0.5}
    assert bench.metrics(gold, [a, b]) == {"hit": 1, "recall": 1, "rr": 1}
    assert bench.metrics(gold, []) == {"hit": 0, "recall": 0, "rr": 0}
    assert bench.metrics([], rows) == {}
    scored = bench.aggregate([{"ms": 10, **bench.metrics(gold, rows)}, {"ms": 30}])
    assert scored["hit"] == 1 and scored["p50_ms"] == 20 and scored["p95_ms"] == 29


@pytest.mark.parametrize(
    ("hit", "ms", "winner"),
    [(0.8, 9, "D"), (0.9, 20, "E"), (0.9, 20.1, "D"), (0.7, 2, "D")],
)
def test_selection(hit, ms, winner):
    assert (
        bench.choose(
            {
                "C": {"hit": 0.6},
                "D": {"hit": 0.8, "p95_ms": 10},
                "E": {"hit": hit, "p95_ms": ms},
            }
        )
        == winner
    )


def test_chart():
    values = {key: {"hit": 0.9, "p95_ms": 30} for key in bench.CONFIGS}
    svg = bench.chart({"dev": values, "test": values})
    ElementTree.fromstring(svg)
    assert svg.count("90.0%") == 10


def test_reference_drift():
    data = [
        {
            "id": 1,
            "repo": "example",
            "evidence": [{"path": "a.py", "symbol": "foo", "line": 2}],
        }
    ]
    bench.validate_evidence("example", {"a.py": "def foo():\n    pass"}, data)
    with pytest.raises(ValueError, match="question 1"):
        bench.validate_evidence("example", {"a.py": "def bar():\n    pass"}, data)


def test_semantic_tie_break():
    dev = {key: {"hit": 0.8, "p95_ms": 10} for key in bench.CONFIGS}
    assert bench.choose(dev) == "C"
    dev["E"]["hit"] = 0.9
    dev["C"]["hit"] = 0.9
    assert bench.choose(dev) == "C"


def test_grading():
    from grade import summarize

    data = [
        {"id": 1, "split": "dev", "answerable": True},
        {"id": 2, "split": "test", "answerable": False},
    ]
    answers = [
        {"id": 1, "status": "answered", "citations": {"1": [], "3": []}},
        {"id": 2, "status": "abstained", "citations": {}},
    ]
    review = {
        "1": {
            "score": 1,
            "supported": ["3"],
            "reason": "Only the second source supports the claim.",
        }
    }
    scores = summarize(data, answers, review)
    assert scores["dev"]["citation_precision"] == 0.5
    assert scores["test"]["citation_precision"] is None
    assert scores["test"]["full_credit"] == 1
    for invalid in (["2"], ["1", "1"]):
        review["1"]["supported"] = invalid
        with pytest.raises(ValueError):
            summarize(data, answers, review)
    with pytest.raises(ValueError):
        summarize(data, answers, {})


def test_published_results():
    import json

    from grade import grade

    folder = bench.ROOT / "evaluation/results"
    report = json.loads((folder / "results.json").read_text())
    assert report["commits"] == bench.PINS
    assert report["selected"] == bench.choose(report["dev"])
    assert (
        bench.SearchRequest(query="example").mode
        == bench.CONFIGS[report["selected"]][1]
    )
    assert (folder / "quality.svg").read_text() == bench.chart(report)
    assert grade(folder) == json.loads((folder / "scores.json").read_text())
    data = {q["id"]: q for q in bench.questions()}
    for split in ("dev", "test"):
        rows = [
            json.loads(line)
            for line in (folder / f"{split}.jsonl").read_text().splitlines()
        ]
        ids = {i for i, q in data.items() if q["split"] == split}
        assert len(rows) == len(ids) * len(bench.CONFIGS)
        for label in bench.CONFIGS:
            sample = [r for r in rows if r["config"] == label]
            assert {r["id"] for r in sample} == ids
            assert report[split][label] == bench.aggregate(sample)
            for r in sample:
                spans = [
                    {"path": p, "start_line": lo, "end_line": hi}
                    for p, lo, hi in r["top5"]
                ]
                expected = bench.metrics(data[r["id"]]["evidence"], spans)
                assert expected == {k: r[k] for k in ("hit", "rr", "recall") if k in r}
