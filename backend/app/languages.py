"""File classification shared by import and search."""

from typing import Literal

SourceLanguage = Literal["python", "markdown", "javascript", "typescript", "tsx"]
EXTENSIONS: dict[str, SourceLanguage] = {
    "py": "python",
    "md": "markdown",
    "js": "javascript",
    "jsx": "javascript",
    "mjs": "javascript",
    "cjs": "javascript",
    "ts": "typescript",
    "mts": "typescript",
    "cts": "typescript",
    "tsx": "tsx",
}


def language_for(path: str) -> SourceLanguage | None:
    _, dot, extension = path.rpartition(".")
    return EXTENSIONS.get(extension.casefold()) if dot else None
