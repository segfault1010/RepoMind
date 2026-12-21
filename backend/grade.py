"""Summarize source reviews, rejecting incomplete or stale grading files."""

import json
import sys
from hashlib import sha256
from pathlib import Path
from statistics import mean

from benchmark import questions


def summarize(data, answers, review):
    scores = {"dev": [], "test": []}
    if len(answers) != len(data) or {a["id"] for a in answers} != {
        q["id"] for q in data
    }:
        raise ValueError("Expected one answer per question")
    by_id = {a["id"]: a for a in answers}
    if set(review) != {str(a["id"]) for a in answers if a["status"] == "answered"}:
        raise ValueError("Review each accepted answer exactly once")
    for q in data:
        a = by_id[q["id"]]
        cites = set(a["citations"])
        if a["status"] == "answered":
            grade = review[str(q["id"])]
            score = grade["score"]
            supported = grade["supported"]
            if (
                score not in (0, 1, 2)
                or not cites
                or not set(supported) <= cites
                or len(set(supported)) != len(supported)
                or not grade["reason"].strip()
                or (score == 2 and len(supported) != len(cites))
                or (score and not q["answerable"])
            ):
                raise ValueError(f"Invalid review for {q['id']}")
        else:
            if a["status"] not in {"abstained", "invalid"} or cites:
                raise ValueError("Invalid answer status or unexpected citations")
            score = 2 if a["status"] == "abstained" and not q["answerable"] else 0
            supported = []
        scores[q["split"]].append((score, len(supported), len(cites)))
    report = {}
    for split, rows in scores.items():
        points, support, total = zip(*rows, strict=True)
        report[split] = {
            "mean_score": mean(points),
            "full_credit": points.count(2),
            "supported": sum(support),
            "citations": sum(total),
            "citation_precision": sum(support) / sum(total) if sum(total) else None,
        }
    return report


def grade(folder):
    raw = (folder / "answers.jsonl").read_bytes()
    review = json.loads((folder / "review.json").read_text())
    if review["answers_sha256"] != sha256(raw).hexdigest():
        raise ValueError("Review does not match these answers")
    return summarize(
        questions(), [json.loads(line) for line in raw.splitlines()], review["grades"]
    )


if __name__ == "__main__":
    print(json.dumps(grade(Path(sys.argv[1])), indent=2))
