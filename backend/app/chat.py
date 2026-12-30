import asyncio
import json
import re
from contextlib import aclosing
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from time import monotonic
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select, update
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from . import rag, retrieval
from .auth import identity
from .models import (
    Citation,
    CodeChunk,
    Conversation,
    Feedback,
    File,
    Message,
    Repository,
)
from .repositories import (
    DB,
    Match,
    RepoId,
    SearchRequest,
    get_repository,
    search_snapshot,
)

router = APIRouter(prefix="/api/v1", tags=["chat"])


GREETING = "Hi! What would you like to know about this repository?"


def is_greeting(text: str) -> bool:
    return bool(
        re.fullmatch(
            r"(?:hi|hello|hey)(?:\s+there)?[\s!.,?👋️]*", text.strip(), re.IGNORECASE
        )
    )


class Question(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    mode: retrieval.Mode = "semantic"
    question: str = Field(min_length=1, max_length=512, pattern=r"^[^\x00]+$")
    conversation_id: int | None = Field(default=None, gt=0, le=2147483647, strict=True)


@dataclass
class Turn:
    conversation_id: int
    user_id: int
    message_id: int
    repo_url: str
    prompt: str
    sources: list[rag.Source]
    greeting: bool = False
    completed: bool = False


def current_status(message: Message):
    stale = datetime.now(UTC) - message.created_at > timedelta(minutes=4)
    if message.status == "generating" and stale:
        return "interrupted"
    return message.status


def prepare(db: DB, id: RepoId, data: Question):
    repo = get_repository(db, id)
    history = []
    if data.conversation_id is not None:
        chat = db.scalar(
            select(Conversation)
            .filter_by(id=data.conversation_id, repository_id=id)
            .with_for_update()
        )
        if not chat:
            raise HTTPException(404, "Conversation not found.")
        last = db.scalar(
            select(Message)
            .filter_by(conversation_id=chat.id)
            .order_by(Message.id.desc())
            .limit(1)
        )
        if last and current_status(last) == "generating":
            raise HTTPException(409, "Wait for the current answer.")
        rows = db.execute(
            select(Message.role, Message.content)
            .where(Message.conversation_id == chat.id, Message.status == "complete")
            .order_by(Message.id.desc())
            .limit(4)
        ).all()
        history = [{"role": r.role, "content": r.content[:300]} for r in reversed(rows)]
    else:
        chat = Conversation(repository_id=id, title=data.question[:100])

    greeting = is_greeting(data.question)
    if greeting:
        prompt, sources = "", []
    else:
        history = [
            h
            for h in history
            if h["content"] != GREETING and not is_greeting(h["content"])
        ]
        query = rag.rewrite(data.question, history)
        try:
            rows, _ = search_snapshot(
                db, id, SearchRequest(query=query, mode=data.mode, top_k=8)
            )
        except HTTPException as exc:
            if exc.status_code != 422 or query == data.question:
                raise
            rows, _ = search_snapshot(
                db, id, SearchRequest(query=data.question, mode=data.mode, top_k=8)
            )
        prompt, sources = rag.prompt(
            data.question,
            history,
            [Match.model_validate(row, from_attributes=True) for row in rows],
        )
    db.add(chat)
    db.flush()
    # Reserve the pair before inference. A disconnect or process exit leaves
    # no partial content, and neither half enters follow-up context.
    user = Message(
        conversation_id=chat.id,
        role="user",
        content=data.question,
        status="generating",
    )
    reply = Message(
        conversation_id=chat.id,
        role="assistant",
        content="",
        model=rag.MODEL,
        status="generating",
    )
    db.add_all([user, reply])
    db.flush()
    turn = Turn(chat.id, user.id, reply.id, repo.github_url, prompt, sources, greeting)
    db.commit()
    try:
        yield turn
    finally:
        if not turn.completed:
            db.rollback()
            db.execute(
                update(Message)
                .where(
                    Message.id.in_([turn.user_id, turn.message_id]),
                    Message.status == "generating",
                )
                .values(status="interrupted")
            )
            db.commit()


def finish(
    db: Session,
    turn: Turn,
    answer: str,
    cited: list[rag.Source],
    latency: int,
):
    db.execute(
        update(Message).where(Message.id == turn.user_id).values(status="complete")
    )
    result = db.execute(
        update(Message)
        .where(Message.id == turn.message_id)
        .values(status="complete", content=answer, latency_ms=latency)
    )
    if not result.rowcount:
        db.rollback()
        raise rag.GenerationError("Conversation removed.", 409)
    db.add_all(Citation(message_id=turn.message_id, **s.model_dump()) for s in cited)
    db.commit()
    turn.completed = True


async def events(request, db, turn: Turn, provider: rag.Provider):
    ids = {"conversation_id": turn.conversation_id, "message_id": turn.message_id}
    yield "sources", {**ids, "sources": [s.linked(turn.repo_url) for s in turn.sources]}
    started = monotonic()
    try:
        text = ""
        pending = ""
        if turn.sources:
            async with (
                asyncio.timeout(180),
                aclosing(provider.generate(turn.prompt)) as stream,
            ):
                async for delta in stream:
                    if await request.is_disconnected():
                        return
                    text += delta
                    pending += delta
                    if text.strip() and "INSUFFICIENT.".startswith(text.strip()):
                        continue
                    ready, pending = rag.checked_delta(pending, turn.sources)
                    if ready:
                        yield "delta", {"text": ready}
        else:
            text = GREETING if turn.greeting else rag.INSUFFICIENT
            yield "delta", {"text": text}
        answer, cited = (
            (GREETING, []) if turn.greeting else rag.validate(text, turn.sources)
        )
        if pending and answer == rag.INSUFFICIENT:
            yield "delta", {"text": answer}
        latency = round((monotonic() - started) * 1000)
        await run_in_threadpool(finish, db, turn, answer, cited, latency)
        yield (
            "done",
            {
                **ids,
                "status": "complete",
                "answer": answer,
                "citations": [s.linked(turn.repo_url) for s in cited],
                "latency_ms": latency,
            },
        )
    except TimeoutError:
        yield "error", {"status": 504, "detail": "Model timed out."}
    except rag.GenerationError as exc:
        yield "error", {"status": exc.status, "detail": str(exc)}
    except SQLAlchemyError:
        yield "error", {"status": 503, "detail": "Could not save answer."}


Prepared = Annotated[Turn, Depends(prepare)]
Model = Annotated[rag.Provider, Depends(rag.Ollama)]


@router.post("/repos/{id}/chat")
async def chat(request: Request, db: DB, prepared: Prepared, provider: Model):
    async for event, data in events(request, db, prepared, provider):
        if event == "error":
            raise HTTPException(data["status"], data["detail"])
        if event == "done":
            return data
    raise HTTPException(499, "Request cancelled.")


@router.post("/repos/{id}/chat/stream", response_class=StreamingResponse)
async def stream(request: Request, db: DB, prepared: Prepared, provider: Model):
    async def body():
        async with aclosing(events(request, db, prepared, provider)) as results:
            async for event, data in results:
                yield f"event: {event}\ndata: {json.dumps(data)}\n\n"

    return StreamingResponse(
        body(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no"},
    )


@router.get("/repos/{id}/conversations")
def conversations(id: RepoId, db: DB):
    get_repository(db, id)
    return db.scalars(
        select(Conversation)
        .filter_by(repository_id=id)
        .order_by(Conversation.id.desc())
    ).all()


@router.get("/conversations/{id}")
def conversation(id: RepoId, db: DB):
    chat = db.scalar(
        select(Conversation)
        .join(Repository)
        .where(Conversation.id == id, Repository.account_id == identity(db).id)
    )
    if not chat:
        raise HTTPException(404, "Conversation not found.")
    repo = get_repository(db, chat.repository_id)
    messages = db.scalars(
        select(Message).filter_by(conversation_id=id).order_by(Message.id)
    ).all()
    refs = {}
    for row, file_id, run_id in db.execute(
        select(Citation, File.id, File.indexing_run_id)
        .select_from(Citation)
        .join(Message)
        .join(CodeChunk, CodeChunk.id == Citation.chunk_id)
        .join(File, File.id == CodeChunk.file_id)
        .where(Message.conversation_id == id)
        .order_by(Citation.id)
    ):
        items = refs.setdefault(row.message_id, [])
        source = rag.Source.model_validate(
            {**vars(row), "source_id": row.source_id or len(items) + 1}
        )
        linked = source.linked(repo.github_url)
        if run_id != repo.active_indexing_run_id:
            linked["archived_file_id"] = file_id
        items.append(linked)
    return {
        "id": id,
        "repository_id": chat.repository_id,
        "title": chat.title,
        "messages": [
            {
                "id": m.id,
                "role": m.role,
                "content": m.content,
                "status": current_status(m),
                "created_at": m.created_at,
                "model": m.model,
                "latency_ms": m.latency_ms,
                "citations": refs.get(m.id, []),
            }
            for m in messages
        ],
    }


class Rating(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    rating: int = Field(strict=True, ge=-1, le=1)
    comment: str | None = Field(default=None, max_length=2000, pattern=r"^[^\x00]*$")


@router.post("/messages/{id}/feedback", status_code=201)
def feedback(id: RepoId, data: Rating, db: DB):
    if data.rating == 0:
        raise HTTPException(422, "Rating must be -1 or 1.")
    rid = db.scalar(
        select(Conversation.repository_id)
        .join(Message)
        .join(Repository, Repository.id == Conversation.repository_id)
        .where(
            Message.id == id,
            Message.role == "assistant",
            Message.status == "complete",
            Repository.account_id == identity(db).id,
        )
    )
    if not rid:
        raise HTTPException(404, "Completed answer not found.")
    get_repository(db, rid)
    item = Feedback(message_id=id, **data.model_dump())
    db.add(item)
    db.flush()
    result = {"id": item.id, "message_id": id}
    db.commit()
    return result
