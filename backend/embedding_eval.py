"""Repository-held-out comparison of frozen and adapted search models."""

import json
from statistics import median
from time import perf_counter

import numpy as np

from app import chunking, embeddings
from benchmark import PINS, aggregate, metrics, questions, sources, validate_evidence
from embedding_lab import LAB, AdaptedEncoder, body_key, digest, pairs, vectors

MODES = ("bge", "code", "adapted")


def documents(repo):
    files = sources(repo)
    validate_evidence(repo, files, questions())
    chunks = []
    texts = []
    for path, source in files.items():
        for c in chunking.chunk_file(path, "python", source):
            texts.append(
                chunking.embedding_text(
                    path, "python", c.symbol_type, c.symbol_name, c.content
                )
            )
            chunks.append((path, c))
    return chunks, texts


def index(repo, encoder):
    chunks, texts = documents(repo)
    return chunks, vectors(texts, None, "bge"), vectors(texts, encoder, "jina")


def rank(chunks, scores):
    """Use the same 20-candidate cutoff and overlapping-span filter as semantic search."""
    result = []
    spans = {}
    for i in np.argsort(-scores, kind="stable")[:20]:
        path, c = chunks[i]
        start = c.start_char
        end = start + len(c.content)
        previous = spans.setdefault(path, [])
        if any(start < b and end > a for a, b in previous):
            continue
        previous.append((start, end))
        result.append(
            {"path": path, "start_line": c.start_line, "end_line": c.end_line}
        )
        if len(result) == 5:
            break
    return result


def check_split(splits):
    train, valid = (
        {s.split("-")[0] for s in splits[key]} for key in ("train", "validation")
    )
    test = {name.split("/")[1] for name in PINS}
    if train & valid or (train | valid) & test:
        raise ValueError("Repository overlap between splits")


def audit_inputs(training):
    """Reject duplicated evaluation questions and exact stripped function bodies."""
    check_split(training["splits"])
    seen = set()
    labels = {q["question"] for q in questions()}
    for split in ("train", "validation"):
        path = LAB / f"{split}.jsonl"
        if digest(path.read_bytes()) != training["sha256"][path.name]:
            raise ValueError("Pair file does not match training manifest")
        for line in path.read_text().splitlines():
            row = json.loads(line)
            if (
                row["release"] not in training["splits"][split]
                or row["question"] in labels
            ):
                raise ValueError("Unexpected release or duplicate question")
            seen.add(body_key(row))
    scanned = 0
    for repo in PINS:
        for path, source in sources(repo).items():
            for row in pairs(path, source):
                scanned += 1
                if body_key(row) in seen:
                    raise ValueError("Duplicate function in evaluation corpus")
    return scanned


def summarize(rows):
    summary = {}
    for mode in MODES:
        subset = [r for r in rows if r["mode"] == mode]
        summary[mode] = {"all": aggregate(subset)}
        for repo in PINS:
            summary[mode][repo] = aggregate([r for r in subset if r["repo"] == repo])
    return summary


def main():
    adapted = AdaptedEncoder()
    training = adapted.training
    scanned = audit_inputs(training)
    encoder = adapted.base
    corpus = {repo: index(repo, encoder) for repo in PINS}
    bge_path = chunking.TOKENIZER.with_name("bge.onnx")
    size = (LAB / "code.onnx").stat().st_size
    sizes = {
        "bge": bge_path.stat().st_size,
        "code": size,
        "adapted": size + (LAB / "projection.npy").stat().st_size,
    }

    def encode(mode, text):
        if mode == "bge":
            return embeddings.encode([embeddings.PREFIX + text])[0]
        if mode == "adapted":
            return adapted.encode_queries([text])[0]
        return encoder.encode([text])[0]

    for mode in MODES:
        encode(mode, "Warm up the local encoder")
    rows = []
    for q in questions():
        repo = q["repo"]
        chunks, bge, code = corpus[repo]
        timings = {mode: [] for mode in MODES}
        queries = {}
        for shift in range(len(MODES)):
            for mode in MODES[shift:] + MODES[:shift]:
                start = perf_counter()
                queries[mode] = encode(mode, q["question"])
                timings[mode].append(round((perf_counter() - start) * 1000, 3))
        for mode, query in queries.items():
            hits = rank(chunks, (bge if mode == "bge" else code) @ query)
            rows.append(
                {
                    "id": q["id"],
                    "repo": repo,
                    "mode": mode,
                    "ms": median(timings[mode]),
                    "trials_ms": timings[mode],
                    **metrics(q["evidence"], hits),
                    "top5": [[h["path"], h["start_line"], h["end_line"]] for h in hits],
                }
            )
    report = {
        "training": training,
        "bge": embeddings.MODEL,
        "commits": PINS,
        "functions_checked": scanned,
        "chunks": {repo: len(data[0]) for repo, data in corpus.items()},
        "model_bytes": sizes,
        "summary": summarize(rows),
        "results": rows,
    }
    (LAB / "comparison.json").write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps(report["summary"], indent=2))


if __name__ == "__main__":
    main()
