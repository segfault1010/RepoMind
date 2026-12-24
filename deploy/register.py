"""Register the GitHub App through a one-time loopback callback."""

import base64
import html
import http.client
import json
import os
import re
import secrets
import sys
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

OUTPUT = Path(__file__).resolve().parent / ".env"


def manifest(host, callback):
    if not re.fullmatch(
        r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}", host
    ):
        raise ValueError("Pass a DNS hostname without scheme or path")
    origin = "https://" + host
    return {
        "name": "RepoMind-" + secrets.token_hex(4),
        "url": origin,
        "redirect_url": callback,
        "callback_urls": [origin + "/api/v1/auth/callback"],
        "hook_attributes": {"url": origin + "/api/v1/github/webhook", "active": True},
        "public": True,
        "default_permissions": {
            "contents": "read",
            "metadata": "read",
            "pull_requests": "read",
        },
        "default_events": ["push"],
    }


def save(host, data, path=OUTPUT):
    values = {
        "WORKSPACE_HOST": host,
        "GITHUB_APP_CLIENT_ID": data["client_id"],
        "GITHUB_APP_CLIENT_SECRET": data["client_secret"],
        "GITHUB_APP_SLUG": data["slug"],
        "GITHUB_WEBHOOK_SECRET": data["webhook_secret"],
        "POSTGRES_PASSWORD": secrets.token_hex(32),
        "SESSION_ENCRYPTION_KEY": base64.urlsafe_b64encode(
            secrets.token_bytes(32)
        ).decode(),
    }
    if not all(
        isinstance(v, str) and re.fullmatch(r"[a-zA-Z0-9_.=+-]+", v)
        for v in values.values()
    ):
        raise ValueError("Unexpected registration response")
    with os.fdopen(
        os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "w"
    ) as f:
        for key, value in values.items():
            print(f"{key}={value}", file=f)


def exchange(code):
    conn = http.client.HTTPSConnection("api.github.com", timeout=30)
    try:
        conn.request(
            "POST",
            f"/app-manifests/{code}/conversions",
            headers={
                "User-Agent": "RepoMind-setup",
                "Accept": "application/vnd.github+json",
            },
        )
        response = conn.getresponse()
        if response.status != 201:
            raise ValueError("GitHub declined registration")
        return json.load(response)
    finally:
        conn.close()


def register(host):
    if OUTPUT.exists():
        raise SystemExit("deploy/.env already exists. Refusing to replace it.")
    state = secrets.token_urlsafe(32)
    start = "/" + secrets.token_urlsafe(24)
    done = False

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass  # Never log the short-lived conversion code.

        def reply(self, status, body):
            self.send_response(status)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Referrer-Policy", "no-referrer")
            self.send_header(
                "Content-Security-Policy",
                "default-src 'none'; frame-ancestors 'none'; form-action https://github.com",
            )
            self.end_headers()
            self.wfile.write(body.encode())

        def do_GET(self):
            nonlocal done
            if self.headers.get("Host") != address:
                return self.reply(403, "Invalid host")
            url = urlsplit(self.path)
            if url.path == start:
                payload = html.escape(json.dumps(config), quote=True)
                return self.reply(
                    200,
                    f"""<title>RepoMind setup</title>
                <h1>Connect {host} to GitHub</h1>
                <p>Register a public GitHub App with read-only access to selected repositories,
                metadata and pull requests. Push events trigger sync.</p>
                <form method="post" action="https://github.com/settings/apps/new?state={state}">
                <input type="hidden" name="manifest" value="{payload}">
                <button>Review registration on GitHub</button></form>""",
                )
            params = parse_qs(url.query)
            code = params.get("code", [""])[0]
            if (
                url.path != "/complete"
                or params.get("state") != [state]
                or not re.fullmatch(r"[a-zA-Z0-9_-]{1,256}", code)
            ):
                return self.reply(400, "Invalid registration request")
            try:
                save(host, exchange(code))
            except (OSError, ValueError, KeyError, http.client.HTTPException):
                return self.reply(
                    502,
                    "Registration failed. Check GitHub App settings before retrying.",
                )
            done = True
            self.reply(
                200,
                "Registration saved. Close this window and return to RepoMind setup.",
            )

    with HTTPServer(("127.0.0.1", 0), Handler) as server:
        address = f"127.0.0.1:{server.server_port}"
        config = manifest(host, f"http://{address}/complete")
        print(f"Open http://{address}{start} in your browser.", flush=True)
        server.timeout = 2
        deadline = time.monotonic() + 1800
        while not done and time.monotonic() < deadline:
            server.handle_request()
        if not done:
            raise SystemExit("Registration expired")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("Usage: python3 deploy/register.py workspace.example.org")
    register(sys.argv[1])
