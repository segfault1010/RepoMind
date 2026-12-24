"""Transfer only workspace secrets to Wrangler via stdin, never CLI arguments."""

import json
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
KEYS = (
    "GITHUB_APP_CLIENT_ID",
    "GITHUB_APP_CLIENT_SECRET",
    "GITHUB_APP_SLUG",
    "GITHUB_WEBHOOK_SECRET",
    "SESSION_ENCRYPTION_KEY",
)


def main():
    path = ROOT / "deploy/.env"
    if not path.is_file() or path.is_symlink() or path.stat().st_mode & 0o077:
        raise SystemExit("Missing or unprotected deploy/.env")
    config = dict(
        line.split("=", 1) for line in path.read_text().splitlines() if "=" in line
    )
    host = config.get("WORKSPACE_HOST")
    settings = (ROOT / "cloud/wrangler.jsonc").read_text()
    if not host or json.dumps("https://" + host) not in settings:
        raise SystemExit("GitHub App hostname does not match the cloud workspace")
    if not all(config.get(key) for key in KEYS):
        raise SystemExit("Incomplete GitHub App settings")
    subprocess.run(
        [
            "node_modules/.bin/wrangler",
            "secret",
            "bulk",
            "--config",
            "../cloud/wrangler.jsonc",
        ],
        cwd=ROOT / "frontend",
        input=json.dumps({k: config[k] for k in KEYS}),
        text=True,
        check=True,
    )


if __name__ == "__main__":
    main()
