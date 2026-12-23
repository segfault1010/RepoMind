"""Snapshot-scoped retrieval with deterministic ties and optional pair scoring."""

import re
from functools import cache
from threading import Lock
from time import perf_counter
from typing import Literal

import numpy as np
import onnxruntime as ort
from fastapi import HTTPException
from sqlalchemy import case, func, select
from tokenizers import Truncation

from . import embeddings
from .chunking import TOKENIZER, tokenizer
from .models import CodeChunk, Dependency, File, IndexingRun

Mode = Literal["keyword", "semantic", "hybrid", "hybrid_reranked", "graph"]
CANDIDATES = 20
RRF_K = 60
_lock = Lock()


def terms(query):
    query = re.sub(r"([A-Z])([A-Z][a-z])", r"\1 \2", query)
    query = re.sub(r"([a-z0-9])([A-Z])", r"\1 \2", query)
    return list(dict.fromkeys(re.findall(r"[^\W_]+", query.lower())))


def keyword(db, base, query):
    words = terms(query)
    if not words:
        return []
    # Only alphanumeric lexemes reach the tsquery grammar.
    ts = func.to_tsquery("simple", " | ".join(words))
    symbol = func.lower(CodeChunk.symbol_name)
    path = func.lower(File.path)
    q = query.lower()
    exact = case(
        (symbol == q, 10),
        (symbol.endswith("." + q, autoescape=True), 9),
        (func.replace(symbol, "_", "") == q.replace("_", ""), 8),
        (path == q, 7),
        (path.endswith("/" + q, autoescape=True), 6),
        else_=0,
    )
    code = CodeChunk.code_terms
    paths = File.path_terms
    score = exact + func.ts_rank_cd(code, ts, 32) + func.ts_rank_cd(paths, ts, 32)
    # Separate indexable branches instead of OR across two joined tables.
    ids = base.with_only_columns(CodeChunk.id)
    hits = ids.where(code.bool_op("@@")(ts)).union(ids.where(paths.bool_op("@@")(ts)))
    return db.execute(
        base.add_columns(score.label("score"))
        .where(CodeChunk.id.in_(hits))
        .order_by(score.desc(), CodeChunk.id)
        .limit(CANDIDATES)
    ).all()


def query_vector(query):
    try:
        return embeddings.encode([embeddings.PREFIX + query])[0]
    except embeddings.InputTooLong as exc:
        raise HTTPException(422, "Query exceeds the token limit.") from exc
    except Exception as exc:
        raise HTTPException(
            503, "Search model unavailable. Check the local encoder."
        ) from exc


def semantic(db, base, vector):
    distance = CodeChunk.embedding.cosine_distance(vector)
    return db.execute(
        base.add_columns((1 - distance).label("score"))
        .order_by(distance, CodeChunk.id)
        .limit(CANDIDATES)
    ).all()


def fuse(*lists):
    scores = {}
    rows = {}
    for candidates in lists:
        for rank, row in enumerate(candidates, 1):
            key = row.chunk_id
            rows[key] = row
            scores[key] = scores.get(key, 0) + 1 / (RRF_K + rank)
    return [(rows[k], scores[k]) for k in sorted(rows, key=lambda k: (-scores[k], k))]


def distinct(ranked):
    spans = {}
    for row, score in ranked:
        start = row.start_char
        stop = start + len(row.content)
        ranges = spans.setdefault(row.file_id, [])
        if any(min(stop, b) > max(start, a) for a, b in ranges):
            continue
        ranges.append((start, stop))
        yield row, score


@cache
def reranker():
    options = ort.SessionOptions()
    options.intra_op_num_threads = 4
    return ort.InferenceSession(
        str(TOKENIZER.with_name("msmarco.onnx")),
        options,
        providers=["CPUExecutionProvider"],
    )


def rerank(query, rows):
    # MiniLM and BGE use byte-identical tokenizer.json files.
    pairs = [
        tokenizer().encode(
            (query, f"{r.path} {r.symbol_name or ''}\n{r.content}"),
            truncation=Truncation(max_length=512),
            padding=None,
        )
        for r in rows
    ]
    ids = np.zeros((len(rows), max(map(len, pairs))), dtype=np.int64)
    mask = np.zeros_like(ids)
    types = np.zeros_like(ids)
    for i, pair in enumerate(pairs):
        ids[i, : len(pair)] = pair.ids
        mask[i, : len(pair)] = 1
        types[i, : len(pair)] = pair.type_ids
    with _lock:
        (logits,) = reranker().run(
            ["logits"],
            {"input_ids": ids, "attention_mask": mask, "token_type_ids": types},
        )
    if logits.shape != (len(rows), 1) or not np.isfinite(logits).all():
        raise ValueError("Invalid reranking scores")
    return sorted(
        zip(rows, logits[:, 0].tolist(), strict=True), key=lambda pair: -pair[1]
    )


def expand(db, base, ranked, vector):
    """Keep the strongest hybrid hit and interleave up to two related chunks."""
    seed = ranked[0][0]
    related = (
        select(Dependency.target_id)
        .where(Dependency.source_id == seed.file_id)
        .union(select(Dependency.source_id).where(Dependency.target_id == seed.file_id))
    )
    # Prefer definitions referenced in the seed, then query similarity.
    # Apply the original run and language constraints even to graph candidates.
    names = sorted(set(re.findall(r"\b[A-Za-z_]\w{2,80}\b", seed.content)))
    symbol = func.regexp_replace(CodeChunk.symbol_name, r"^.*\.", "")
    distance = CodeChunk.embedding.cosine_distance(vector)
    candidates = db.execute(
        base.where(File.id.in_(related), File.id != seed.file_id)
        .order_by(case((symbol.in_(names), 0), else_=1), distance, CodeChunk.id)
        .limit(CANDIDATES)
    ).all()
    if not candidates:
        return ranked
    ordered = [row for row, _ in ranked]
    used = set()
    for row in candidates:
        if row.file_id in used:
            continue
        ordered.insert(1 + 2 * len(used), row)
        used.add(row.file_id)
        if len(used) == 2:
            break
    return list(distinct((row, 0) for row in ordered))


def retrieve(db, run_id, data):
    base = (
        select(
            CodeChunk.id.label("chunk_id"),
            CodeChunk.file_id,
            File.path,
            CodeChunk.symbol_name,
            CodeChunk.symbol_type,
            CodeChunk.start_line,
            CodeChunk.end_line,
            CodeChunk.start_char,
            CodeChunk.content,
            IndexingRun.commit_sha,
        )
        .select_from(CodeChunk)
        .join(File)
        .join(IndexingRun)
        .where(File.indexing_run_id == run_id, CodeChunk.embedding.is_not(None))
    )
    if data.file_id is not None:
        base = base.where(File.id == data.file_id)
    if data.language is not None:
        base = base.where(File.language == data.language)
    lists = []
    if data.mode != "keyword":
        vector = query_vector(data.query)
        lists.append(semantic(db, base, vector))
    if data.mode != "semantic":
        lists.append(keyword(db, base, data.query))
    ranked = fuse(*lists) if len(lists) > 1 else [(row, row.score) for row in lists[0]]
    ranked = list(distinct(ranked))[: max(15, data.top_k)]
    if data.mode == "graph" and ranked:
        if data.file_id is None:
            ranked = expand(db, base, ranked, vector)
        ranked = [(row, 1 / i) for i, (row, _) in enumerate(ranked, 1)]
    elapsed = 0
    if data.mode == "hybrid_reranked" and ranked:
        start = perf_counter()
        try:
            ranked = rerank(data.query, [row for row, _ in ranked])
        except Exception as exc:
            raise HTTPException(503, "Reranker unavailable. Run make encoder.") from exc
        elapsed = (perf_counter() - start) * 1000
    return [
        {**row._mapping, "score": score} for row, score in ranked[: data.top_k]
    ], elapsed
