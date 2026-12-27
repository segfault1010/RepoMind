"""Validate the GitHub App private key, then stream it into one Worker secret."""

import base64
import json
import subprocess
import sys
import time
from pathlib import Path

import httpx

ROOT = Path(__file__).resolve().parents[1]


def encode(value):
    return base64.urlsafe_b64encode(value).rstrip(b"=")


def main(path):
    if not path.is_file() or path.is_symlink() or path.stat().st_size > 16384:
        raise SystemExit("Expected a GitHub App PEM file")
    if path.stat().st_mode & 0o077:
        raise SystemExit("Restrict the PEM file to its owner with chmod 600")
    settings = dict(
        line.split("=", 1)
        for line in (ROOT / "deploy/.env").read_text().splitlines()
        if "=" in line
    )
    if (
        json.dumps("https://" + settings["WORKSPACE_HOST"])
        not in (ROOT / "cloud/wrangler.jsonc").read_text()
    ):
        raise SystemExit("Wrong deployment hostname")
    key = path.read_bytes()
    der = subprocess.run(
        ["openssl", "pkcs8", "-topk8", "-nocrypt", "-outform", "DER"],
        input=key,
        capture_output=True,
        check=True,
    ).stdout
    now = int(time.time())
    payload = {
        "iss": settings["GITHUB_APP_CLIENT_ID"],
        "iat": now - 60,
        "exp": now + 180,
    }
    body = (
        encode(b'{"alg":"RS256","typ":"JWT"}')
        + b"."
        + encode(json.dumps(payload).encode())
    )
    signature = subprocess.run(
        ["openssl", "dgst", "-sha256", "-sign", str(path.resolve())],
        input=body,
        capture_output=True,
        check=True,
    ).stdout
    token = (body + b"." + encode(signature)).decode()
    response = httpx.get(
        "https://api.github.com/app",
        headers={
            "Authorization": "Bearer " + token,
            "User-Agent": "RepoMind-setup",
        },
        timeout=20,
        follow_redirects=False,
        trust_env=False,
    )
    if response.status_code != 200:
        raise SystemExit("GitHub App verification failed")
    app = response.json()
    if app["slug"] != settings["GITHUB_APP_SLUG"]:
        raise SystemExit("Wrong GitHub App")
    subprocess.run(
        [
            "node_modules/.bin/wrangler",
            "secret",
            "put",
            "GITHUB_APP_PKCS8",
            "--config",
            "../cloud/wrangler.jsonc",
        ],
        cwd=ROOT / "frontend",
        input=base64.b64encode(der),
        check=True,
    )


if __name__ == "__main__":
    main(Path(sys.argv[1]))
