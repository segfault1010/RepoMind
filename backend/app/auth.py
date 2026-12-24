"""GitHub App web flow and opaque, revocable workspace sessions."""

import base64
import hashlib
import hmac
import json
import re
import secrets
from dataclasses import dataclass, field
from typing import Annotated
from urllib.parse import urlencode

import httpx
from cryptography.fernet import Fernet, InvalidToken
from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import RedirectResponse
from sqlalchemy.orm import Session

from .database import get_session, queue, settings

router = APIRouter(prefix="/api/v1/auth", tags=["authentication"])
COOKIE = "repomind_session"
STATE = "repomind_state"
MAX_AGE = 8 * 3600


@dataclass(frozen=True)
class Account:
    id: int = 0
    login: str = ""
    token: str = field(default="", repr=False)
    digest: str = field(default="", repr=False)


def digest(value: str):
    return hashlib.sha256(value.encode()).hexdigest()


def session_key(uid: int):
    return f"repomind:session:{settings.github_app_client_id}:{uid}"


def load_account(uid: int) -> Account | None:
    if not settings.github_app_client_id:
        return None
    encrypted = queue.get(session_key(uid))
    if not encrypted:
        return None
    try:
        data = Fernet(settings.session_encryption_key).decrypt(encrypted, ttl=MAX_AGE)
        account = Account(**json.loads(data))
        return account if account.id == uid else None
    except InvalidToken:
        return None


def current(request: Request) -> Account | None:
    if not settings.github_app_client_id:
        return Account()
    cookie = request.cookies.get(COOKIE, "")
    if not re.fullmatch(r"[1-9][0-9]{0,18}\.[a-zA-Z0-9_-]{43}", cookie):
        return None
    account = load_account(int(cookie.split(".")[0]))
    if account and hmac.compare_digest(account.digest, digest(cookie)):
        return account
    return None


def check_origin(request: Request):
    if (
        settings.github_app_client_id
        and request.method not in ("GET", "HEAD")
        and request.headers.get("origin") != settings.workspace_origin
    ):
        raise HTTPException(403, "Invalid workspace origin.")


def workspace(request: Request, db: Annotated[Session, Depends(get_session)]):
    account = current(request)
    if account is None:
        raise HTTPException(401, "Sign in with GitHub.")
    check_origin(request)
    db.info["account"] = account
    return db


def identity(db: Session) -> Account:
    if "account" not in db.info and settings.github_app_client_id:
        raise HTTPException(401, "Sign in with GitHub.")
    return db.info.get("account", Account())


def github_json(path: str, token: str):
    try:
        response = httpx.get(
            "https://api.github.com" + path,
            headers={
                "Authorization": "Bearer " + token,
                "Accept": "application/vnd.github+json",
            },
            timeout=8,
            follow_redirects=False,
        )
        if response.status_code == 401:
            raise HTTPException(401, "GitHub access expired. Sign in again.")
        if response.status_code in (403, 404, 301, 302):
            raise HTTPException(404, "GitHub resource unavailable. Check app access.")
        return response.raise_for_status().json()
    except (httpx.HTTPError, ValueError) as exc:
        raise HTTPException(503, "GitHub is unavailable. Retry later.") from exc


def repository_info(
    account: Account, owner: str, name: str, expected: int | None = None
):
    info = github_json(f"/repos/{owner}/{name}", account.token)
    if (
        not isinstance(info, dict)
        or type(info.get("id")) is not int
        or info["id"] <= 0
        or info.get("full_name", "").lower() != f"{owner}/{name}".lower()
        or (expected is not None and info["id"] != expected)
        or info.get("permissions", {}).get("pull") is False
    ):
        raise HTTPException(404, "Repository not available to this account.")
    # Metadata permission alone is insufficient to serve retained private files.
    if info.get("private") is not False or info.get("visibility", "public") != "public":
        github_json(f"/repos/{owner}/{name}/commits?per_page=1", account.token)
    return info


def cookie(response, name, value, ttl):
    response.set_cookie(
        name,
        value,
        max_age=ttl,
        httponly=True,
        secure=settings.workspace_origin.startswith("https://"),
        samesite="lax",
        path="/api/v1",
    )


@router.get("/session")
def session(request: Request):
    account = current(request)
    return {
        "enabled": bool(settings.github_app_client_id),
        "login": account.login if account else None,
        "install_url": f"https://github.com/apps/{settings.github_app_slug}/installations/new"
        if account and account.id
        else None,
    }


@router.get("/login")
def login():
    if not settings.github_app_client_id:
        raise HTTPException(404)
    state = secrets.token_urlsafe(32)
    verifier = secrets.token_urlsafe(48)
    challenge = (
        base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest())
        .decode()
        .rstrip("=")
    )
    queue.set("repomind:oauth:" + digest(state), verifier, ex=600)
    params = urlencode(
        {
            "client_id": settings.github_app_client_id,
            "redirect_uri": settings.workspace_origin + "/api/v1/auth/callback",
            "state": state,
            "code_challenge": challenge,
            "code_challenge_method": "S256",
        }
    )
    response = RedirectResponse(
        "https://github.com/login/oauth/authorize?" + params, 303
    )
    cookie(response, STATE, state, 600)
    return response


@router.get("/callback")
def callback(request: Request, state: str = "", code: str = ""):
    if (
        not settings.github_app_client_id
        or not code
        or not re.fullmatch(r"[a-zA-Z0-9_-]{43}", state)
        or not hmac.compare_digest(
            state.encode(), request.cookies.get(STATE, "").encode()
        )
    ):
        raise HTTPException(400, "Sign-in canceled or expired. Start again.")
    verifier = queue.getdel("repomind:oauth:" + digest(state))
    if not verifier:
        raise HTTPException(400, "Sign-in expired. Start again.")
    try:
        result = (
            httpx.post(
                "https://github.com/login/oauth/access_token",
                headers={"Accept": "application/json"},
                data={
                    "client_id": settings.github_app_client_id,
                    "client_secret": settings.github_app_client_secret,
                    "code": code,
                    "redirect_uri": settings.workspace_origin + "/api/v1/auth/callback",
                    "code_verifier": verifier.decode(),
                },
                timeout=10,
                follow_redirects=False,
            )
            .raise_for_status()
            .json()
        )
        token = result["access_token"]
        ttl = min(MAX_AGE, int(result.get("expires_in", MAX_AGE)))
        if not token or ttl <= 0:
            raise ValueError
        user = github_json("/user", token)
        uid, handle = int(user["id"]), user["login"]
        if uid <= 0 or not handle:
            raise ValueError
    except (httpx.HTTPError, ValueError, KeyError, TypeError) as exc:
        raise HTTPException(400, "GitHub sign-in failed. Start again.") from exc
    value = f"{uid}.{secrets.token_urlsafe(32)}"
    payload = json.dumps(
        {"id": uid, "login": handle, "token": token, "digest": digest(value)}
    ).encode()
    queue.set(
        session_key(uid),
        Fernet(settings.session_encryption_key).encrypt(payload),
        ex=ttl,
    )
    response = RedirectResponse(settings.workspace_origin + "/", 303)
    response.delete_cookie(STATE, path="/api/v1")
    cookie(response, COOKIE, value, ttl)
    return response


@router.post("/logout", status_code=204)
def logout(request: Request, response: Response):
    check_origin(request)
    account = current(request)
    if account and account.id:
        queue.delete(session_key(account.id))
    response.delete_cookie(COOKIE, path="/api/v1")
