"""Local BGE inference and atomic publication of searchable snapshots."""

from datetime import UTC, datetime
from functools import cache
from threading import Lock

import numpy as np
import onnxruntime as ort
from sqlalchemy import func, select, update
from sqlalchemy.orm import Session

from .chunking import INPUT_LIMIT, TOKENIZER, embedding_text, tokenizer
from .models import CodeChunk, File, IndexingRun, Repository

MODEL = "BAAI/bge-small-en-v1.5@5c38ec7c405ec4b44b94cc5a9bb96e735b38267a"
PREFIX = "Represent this sentence for searching relevant passages: "
BATCH = 16
_inference = Lock()


class InputTooLong(ValueError):
    pass


@cache
def model():
    ort.disable_telemetry_events()
    options = ort.SessionOptions()
    options.intra_op_num_threads = 4
    return ort.InferenceSession(
        str(TOKENIZER.with_name("bge.onnx")),
        options,
        providers=["CPUExecutionProvider"],
    )


def encode(texts: list[str]) -> np.ndarray:
    if not 1 <= len(texts) <= BATCH:
        raise ValueError("Invalid batch size")
    rows = [
        tokenizer().encode(text, truncation=None, padding=None).ids for text in texts
    ]
    width = max(map(len, rows))
    if width > INPUT_LIMIT:
        raise InputTooLong("Input exceeds model limit")
    ids = np.zeros((len(rows), width), dtype=np.int64)
    mask = np.zeros_like(ids)
    for i, row in enumerate(rows):
        ids[i, : len(row)] = row
        mask[i, : len(row)] = 1
    with _inference:
        (hidden,) = model().run(
            ["last_hidden_state"],
            {
                "input_ids": ids,
                "attention_mask": mask,
                "token_type_ids": np.zeros_like(ids),
            },
        )
    vectors = hidden[:, 0, :]
    norms = np.linalg.norm(vectors, axis=1, keepdims=True)
    if (
        vectors.shape != (len(rows), 384)
        or not np.isfinite(norms).all()
        or (norms == 0).any()
    ):
        raise RuntimeError("Invalid model output")
    return vectors / norms


def publish(db: Session, run: IndexingRun):
    """Commit only through the caller. A failed batch rolls back every vector."""
    last = generated = 0
    while rows := db.execute(
        select(
            CodeChunk.id,
            File.path,
            File.language,
            CodeChunk.symbol_type,
            CodeChunk.symbol_name,
            CodeChunk.content,
        )
        .join(File)
        .where(
            File.indexing_run_id == run.id,
            CodeChunk.id > last,
            CodeChunk.embedding.is_(None),
        )
        .order_by(CodeChunk.id)
        .limit(BATCH)
    ).all():
        vectors = encode([embedding_text(*row[1:]) for row in rows])
        db.execute(
            update(CodeChunk),
            [
                {"id": row.id, "embedding": v}
                for row, v in zip(rows, vectors, strict=True)
            ],
        )
        generated += len(rows)
        last = rows[-1].id
    count, missing = db.execute(
        select(func.count(), func.count().filter(CodeChunk.embedding.is_(None)))
        .select_from(CodeChunk)
        .join(File)
        .where(File.indexing_run_id == run.id)
    ).one()
    if missing or count != run.total_chunks:
        raise RuntimeError("Incomplete snapshot")
    # An expired job or an older backfill must never replace a newer snapshot.
    # Timeout cleanup can hold the parent locks while waiting for chunk rows.
    # Abort publication immediately in that case to release our writes.
    repo = db.get(
        Repository,
        run.repository_id,
        with_for_update={"nowait": True},
        populate_existing=True,
    )
    db.refresh(run, with_for_update={"nowait": True})
    newest = db.scalar(
        select(IndexingRun.id)
        .filter_by(repository_id=run.repository_id)
        .order_by(IndexingRun.id.desc())
        .limit(1)
    )
    if run.status not in ("PARSED", "EMBEDDING") or newest != run.id:
        raise RuntimeError("Snapshot no longer eligible")
    if run.changes is not None:
        run.changes = {
            **run.changes,
            "reused": count - generated,
            "embedded": generated,
        }
    run.status = "READY"
    run.model_version = MODEL
    run.completed_at = datetime.now(UTC)
    repo.active_indexing_run_id = run.id


def index_existing(db: Session) -> int:
    latest = select(func.max(IndexingRun.id)).group_by(IndexingRun.repository_id)
    ids = db.scalars(
        select(IndexingRun.id).where(
            IndexingRun.id.in_(latest), IndexingRun.status == "PARSED"
        )
    ).all()
    for run_id in ids:
        with db.begin_nested():
            publish(db, db.get(IndexingRun, run_id))
        db.commit()
    return len(ids)


if __name__ == "__main__":
    from .database import engine

    with Session(engine) as session:
        print(f"Indexed {index_existing(session)} parsed snapshots.")
