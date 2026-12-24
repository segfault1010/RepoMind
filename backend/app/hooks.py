"""Coalesce verified default-branch pushes until the workspace can sync."""

import hashlib
import hmac
import json
from datetime import timedelta
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy import delete, func, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from .auth import load_account
from .database import get_session, settings
from .ingestion import PENDING
from .models import IndexingRun, PushReceipt, Repository
from .repositories import enqueue_run

router = APIRouter(prefix="/api/v1/github", tags=["GitHub App"])


@router.post("/webhook", status_code=202)
async def webhook(request: Request, db: Annotated[Session, Depends(get_session)]):
    if not settings.github_app_client_id:
        raise HTTPException(404)
    raw = bytearray()
    async for part in request.stream():
        if len(raw) + len(part) > 25 * 1024 * 1024:
            raise HTTPException(413, "Webhook too large.")
        raw.extend(part)
    signature = (
        "sha256="
        + hmac.new(
            settings.github_webhook_secret.encode(), raw, hashlib.sha256
        ).hexdigest()
    )
    if not hmac.compare_digest(
        signature.encode(), request.headers.get("x-hub-signature-256", "").encode()
    ):
        raise HTTPException(403, "Invalid webhook signature.")
    if request.headers.get("x-github-event") != "push":
        return {"status": "ignored"}
    try:
        payload = json.loads(raw)
        repository = payload["repository"]
        rid = repository["id"]
        branch = repository["default_branch"]
        if type(rid) is not int or rid <= 0 or not isinstance(branch, str):
            raise ValueError
        if payload["ref"] != "refs/heads/" + branch or payload.get("deleted"):
            return {"status": "ignored"}
    except (ValueError, KeyError, TypeError) as exc:
        raise HTTPException(400, "Invalid push payload.") from exc
    return await run_in_threadpool(
        record_push, db, rid, hashlib.sha256(raw).hexdigest()
    )


def record_push(db: Session, rid: int, fingerprint: str):
    # The signature covers the body, not the delivery ID header.
    receipt = db.scalar(
        insert(PushReceipt)
        .values(fingerprint=fingerprint)
        .on_conflict_do_nothing()
        .returning(PushReceipt.id)
    )
    if receipt is None:
        return {"status": "duplicate"}
    db.execute(
        update(Repository)
        .where(Repository.github_id == rid, Repository.account_id != 0)
        .values(sync_pending=True)
    )
    db.commit()
    return {"status": "accepted"}


def maintain(db: Session):
    busy = (
        select(IndexingRun.id)
        .where(
            IndexingRun.repository_id == Repository.id, IndexingRun.status.in_(PENDING)
        )
        .exists()
    )
    db.execute(
        delete(PushReceipt).where(
            PushReceipt.created_at < func.now() - timedelta(days=1)
        )
    )
    db.execute(delete(Repository).where(Repository.expires_at <= func.now(), ~busy))
    db.commit()
    if not settings.github_app_client_id:
        return
    pending = select(Repository).where(
        Repository.sync_pending,
        Repository.active_indexing_run_id.is_not(None),
        ~busy,
        Repository.expires_at.is_(None) | (Repository.expires_at > func.now()),
    )
    ids = db.scalars(pending.with_only_columns(Repository.id)).all()
    for rid in ids:
        repo = db.scalar(
            pending.where(Repository.id == rid).with_for_update(skip_locked=True)
        )
        if not repo or not load_account(repo.account_id):
            db.rollback()
            continue
        repo.sync_pending = False
        try:
            enqueue_run(db, repo, "normal")
        except HTTPException as exc:
            db.rollback()
            if exc.status_code == 429:
                break
            # enqueue_run already committed the reservation before contacting Redis.
            db.execute(
                update(Repository).where(Repository.id == rid).values(sync_pending=True)
            )
            db.commit()
            raise
