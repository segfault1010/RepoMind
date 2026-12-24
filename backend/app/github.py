"""Read authorized snapshots exclusively through GitHub's REST API."""

import base64
import hashlib
import re
import time
from collections import deque
from dataclasses import dataclass
from urllib.parse import quote

import httpx

from .languages import SourceLanguage, language_for

MAX_FILES = 1000
MAX_FILE_SIZE = 500_000
MAX_TOTAL = 25_000_000
SKIP = {
    ".git",
    ".github-actions-cache",
    "node_modules",
    "dist",
    "build",
    "coverage",
    ".next",
    "vendor",
    "venv",
    ".venv",
    "env",
    "__pycache__",
    "generated",
    "site-packages",
    ".tox",
    ".aws",
    ".ssh",
    "secrets",
    "credentials",
    ".mypy_cache",
    ".pytest_cache",
}
URL = re.compile(
    r"https://github\.com/([a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?)/([a-z0-9._-]{1,100}?)(?:\.git)?/?",
    re.IGNORECASE | re.ASCII,
)


class ImportFailure(Exception):
    """Actionable error safe to display to the user."""


def parse_url(url: str) -> tuple[str, str]:
    match = URL.fullmatch(url.strip())
    if not match or match[2] in {".", ".."}:
        raise ValueError("Expected https://github.com/owner/repository")
    return match[1].lower(), match[2].lower()


def sha(value: str) -> str:
    if not re.fullmatch("[a-f0-9]{40}", value):
        raise ImportFailure("Invalid GitHub object ID.")
    return value


@dataclass(frozen=True)
class Entry:
    path: str
    oid: str
    size: int

    @property
    def language(self) -> SourceLanguage:
        language = language_for(self.path)
        if language is None:
            raise ImportFailure("Unsupported file extension.")
        return language


def eligible(path: str) -> bool:
    parts = path.casefold().split("/")
    name = parts[-1]
    return (
        language_for(name) is not None
        and not any(p in SKIP or p.startswith(".env") for p in parts)
        and not re.search(
            r"(^|[._-])(secrets?|credentials?|private[_-]?key|generated|autogen|passwords?|tokens?|id_rsa|pem)([._-]|$)",
            name,
        )
        and not name.endswith(("_pb2.py", "_pb2_grpc.py"))
        and ".min." not in name
    )


class GitHub:
    def __init__(self, client: httpx.Client, owner: str, name: str):
        self.client = client
        self.base = f"https://api.github.com/repos/{owner}/{name}"

    def get(self, path: str = ""):
        for attempt in range(3):
            try:
                response = self.client.get(self.base + path, follow_redirects=False)
            except httpx.TransportError:
                if attempt == 2:
                    raise ImportFailure(
                        "GitHub connection failed. Retry later."
                    ) from None
            else:
                status = response.status_code
                if status == 200:
                    return response.json()
                if status in {403, 429}:
                    raise ImportFailure(
                        "GitHub rate limit or access restriction. Wait before retrying."
                    )
                if status == 401:
                    raise ImportFailure("GitHub rejected the configured token.")
                if status in {404, 409}:
                    raise ImportFailure(
                        "Repository or revision unavailable. Check access and the default branch."
                    )
                if status < 500 or attempt == 2:
                    raise ImportFailure(
                        f"GitHub returned HTTP {status}. Check the canonical URL or retry later."
                    )
            time.sleep(0.5 * 2**attempt)
        raise AssertionError("unreachable")

    def snapshot(self, expected_id: int | None = None):
        info = self.get()
        self.private = (
            info.get("private") is not False
            or info.get("visibility", "public") != "public"
        )
        if expected_id is not None:
            if (
                info.get("id") != expected_id
                or info.get("permissions", {}).get("pull") is False
            ):
                raise ImportFailure(
                    "GitHub repository access changed. Check your installation."
                )
        elif self.private:
            raise ImportFailure("Only public repositories are supported.")
        branch = info["default_branch"]
        commit = self.get("/commits/" + quote(branch, safe=""))
        return branch, sha(commit["sha"]), sha(commit["commit"]["tree"]["sha"])

    def renames(self, base: str, head: str):
        """Optional hints for moves that also edited the blob."""
        try:
            compare = self.get(f"/compare/{sha(base)}...{sha(head)}")
        except ImportFailure:
            # A force-pushed base may be unavailable. The tree is authoritative.
            return []
        return [
            (item["previous_filename"], item["filename"])
            for item in compare.get("files", [])
            if item.get("status") == "renamed" and item.get("previous_filename")
        ]

    def objects(self, root: str):
        prefix = "/git/trees/"
        tree = self.get(prefix + sha(root) + "?recursive=1")
        if not tree["truncated"]:
            for item in tree["tree"]:
                yield item["path"], item
            return
        # A truncated recursive result is incomplete. Restart at the root.
        pending = deque([("", root)])
        while pending:
            directory, oid = pending.popleft()
            tree = self.get(prefix + sha(oid))
            if tree["truncated"]:
                raise ImportFailure(
                    "GitHub truncated a directory. Try a smaller repository."
                )
            for item in tree["tree"]:
                path = directory + item["path"]
                if item["type"] == "tree":
                    if item["path"].casefold() not in SKIP:
                        pending.append((path + "/", item["sha"]))
                else:
                    yield path, item

    def entries(self, root: str, *, allow_empty: bool = False):
        entries = []
        total = 0
        for path, item in self.objects(root):
            if (
                item["type"] != "blob"
                or item["mode"] not in {"100644", "100755"}
                or not eligible(path)
            ):
                continue
            size = item["size"]
            if size > MAX_FILE_SIZE:
                continue
            total += size
            if len(entries) >= MAX_FILES or total > MAX_TOTAL:
                raise ImportFailure(
                    "Repository exceeds 1,000 files or 25 MB of eligible source."
                )
            entries.append(Entry(path, sha(item["sha"]), size))
        if not entries and not allow_empty:
            raise ImportFailure("No eligible source or Markdown files up to 500 KB.")
        return entries

    def content(self, entry: Entry):
        data = self.get("/git/blobs/" + entry.oid)
        if data["encoding"] != "base64":
            raise ImportFailure("Unsupported GitHub blob encoding.")
        raw = base64.b64decode("".join(data["content"].split()), validate=True)
        if len(raw) != entry.size or len(raw) > MAX_FILE_SIZE:
            raise ImportFailure("Downloaded file size did not match its tree entry.")
        try:
            text = raw.decode("utf-8")
        except UnicodeDecodeError:
            return None
        if (
            "\0" in text
            or text.startswith("version https://git-lfs.github.com/spec/")
            or re.search(
                r"-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:gh[pousr]_|github_pat_)[\w]{30,}",
                text,
            )
            or re.search(
                r"(?im)^.{0,30}(?:auto[- ]?generated|generated by .*do not edit)",
                text[:500],
            )
        ):
            return None
        return text, hashlib.sha256(raw).hexdigest()
