import asyncio
import json
import logging
import re
from contextlib import asynccontextmanager, suppress
from time import perf_counter
from typing import Annotated
from uuid import uuid4

from fastapi import Depends, FastAPI, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from redis.exceptions import RedisError
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError, SQLAlchemyError
from sqlalchemy.orm import Session
from starlette.exceptions import HTTPException

from .auth import router as auth_router
from .chat import router as chat_router
from .database import engine, get_session, queue, settings
from .hooks import router as hooks_router
from .indexing import metrics, watchdog
from .repositories import router

log = logging.getLogger("uvicorn.error")


@asynccontextmanager
async def lifespan(app: FastAPI):
    task = asyncio.create_task(watchdog())
    try:
        yield
    finally:
        task.cancel()
        with suppress(asyncio.CancelledError):
            await task
        queue.close()
        engine.dispose()


app = FastAPI(title="RepoMind", version="1.0.0", lifespan=lifespan)
app.include_router(router)
app.include_router(chat_router)
app.include_router(auth_router)
app.include_router(hooks_router)


def error(request: Request, status: int, message: str):
    return JSONResponse(
        status_code=status,
        content={"detail": message, "request_id": request.state.request_id},
    )


@app.exception_handler(HTTPException)
async def http_error(request, exc):
    response = error(request, exc.status_code, exc.detail)
    response.headers.update(exc.headers or {})
    return response


@app.exception_handler(RequestValidationError)
async def invalid(request, exc):
    return error(request, 422, "Invalid request parameters")


@app.exception_handler(RedisError)
async def session_error(request, exc):
    return error(request, 503, "Session service unavailable")


@app.exception_handler(SQLAlchemyError)
async def db_error(request, exc):
    if isinstance(exc, IntegrityError):
        return error(request, 409, "Database constraint conflict")
    return error(request, 503, "Database unavailable")


@app.middleware("http")
async def trace(request: Request, call_next):
    start = perf_counter()
    supplied = request.headers.get("X-Request-ID", "")
    rid = supplied if re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", supplied) else uuid4().hex
    request.state.request_id = rid
    try:
        response = await call_next(request)
    except Exception as exc:  # noqa: BLE001 - sanitize uncaught errors at the API boundary
        log.error(json.dumps({"request_id": rid, "exception": type(exc).__name__}))
        response = error(request, 500, "Internal server error")
    if request.url.path == "/api/v1/auth/callback":
        # Uvicorn formats its access log from the ASGI scope at response start.
        request.scope["query_string"] = b""
    if request.url.path.startswith("/api/v1/"):
        response.headers["Cache-Control"] = "no-store, no-transform"
        response.headers["Referrer-Policy"] = "no-referrer"
    response.headers["X-Request-ID"] = rid
    log.info(
        json.dumps(
            {
                "request_id": rid,
                "method": request.method,
                "route": getattr(request.scope.get("route"), "path", "unmatched"),
                "status": response.status_code,
                "duration_ms": round((perf_counter() - start) * 1000, 2),
            }
        )
    )
    return response


app.add_middleware(
    CORSMiddleware,
    allow_origins=[settings.workspace_origin]
    if settings.github_app_client_id
    else ["http://localhost:3000", "http://127.0.0.1:3000"],
    allow_methods=["GET", "POST", "DELETE"],
    allow_headers=["X-Request-ID"],
    expose_headers=["X-Request-ID"],
)


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/ready")
def ready(response: Response):
    try:
        with engine.connect() as conn:
            database = bool(
                conn.scalar(
                    text(
                        "SELECT to_regclass('repositories') IS NOT NULL AND '[1]'::vector IS NOT NULL"
                    )
                )
            )
    except SQLAlchemyError:
        database = False
    try:
        redis = bool(queue.ping())
    except RedisError:
        redis = False
    if not (database and redis):
        response.status_code = 503
    return {"database": database, "redis": redis}


@app.get("/metrics", include_in_schema=False)
def scrape(db: Annotated[Session, Depends(get_session)]):
    return metrics(db)
