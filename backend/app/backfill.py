"""Parse legacy snapshots locally, without downloading files or replacing chunks."""

from sqlalchemy import select
from sqlalchemy.orm import Session

from .database import engine
from .ingestion import parse_snapshot
from .models import CodeChunk, File, IndexingRun


def backfill(db: Session) -> int:
    # Downgrading to Phase 2 can leave chunks with citations; never replace them.
    populated = (
        select(CodeChunk.id)
        .join(File)
        .where(File.indexing_run_id == IndexingRun.id)
        .exists()
    )
    ids = db.scalars(
        select(IndexingRun.id).where(IndexingRun.status == "FETCHED", ~populated)
    ).all()
    updated = 0
    for run_id in ids:
        run = db.get(IndexingRun, run_id, with_for_update=True, populate_existing=True)
        if run and run.status == "FETCHED":
            files = db.scalars(
                select(File)
                .filter_by(indexing_run_id=run.id)
                .order_by(File.path.collate("C"))
            ).all()
            if files:
                parse_snapshot(db, run, files)
                updated += 1
        db.commit()
    return updated


if __name__ == "__main__":
    with Session(engine) as session:
        print(f"Parsed {backfill(session)} existing snapshots.")
