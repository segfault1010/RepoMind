"""Source-preserving multilingual segmentation for BGE retrieval."""

import hashlib
import re
from bisect import bisect_left, bisect_right
from dataclasses import dataclass
from functools import cache
from pathlib import Path

from tokenizers import Tokenizer

from .parsers import Region, parse_regions

# Bump when segmentation, tokenization or embedding_text metadata changes.
PARSER_VERSION = "ast-v2"
TOKENIZER = Path(__file__).resolve().parents[2] / ".local/bge-tokenizer.json"
SOURCE_LIMIT = 400
INPUT_LIMIT = 512
# Avoid huge [UNK] strings and unbounded work on pathological single lines.
MAX_CHARS = 4096


@cache
def tokenizer():
    return Tokenizer.from_file(str(TOKENIZER)).compile()


def token_count(text: str) -> int:
    return len(tokenizer().encode(text, truncation=None, padding=None))


def embedding_text(
    path: str, language: str, kind: str, name: str | None, content: str
) -> str:
    """Canonical Phase 4 input. Keep the original path/name intact in storage."""
    context = f"File: {path}\nLanguage: {language}\n{kind}: {name or ''}\n"
    if len(context) > 512 or token_count(context) > 108:
        context = f"File: {path[-36:]}\n{language} {kind}: {(name or '')[-36:]}\n"
    return context + content


@dataclass(frozen=True)
class Chunk:
    symbol_type: str
    symbol_name: str | None
    start_line: int
    end_line: int
    start_char: int
    content: str
    content_hash: str
    token_count: int


def pieces(text, start, end, preferred, offsets):
    """Prefer complete statements, then lines, then bounded character windows."""
    while start < end:
        stop = min(end, start + MAX_CHARS)
        if token_count(text[start:stop]) > SOURCE_LIMIT:
            lo, hi = start + 1, stop
            while hi - lo > 1:
                mid = (lo + hi) // 2
                if token_count(text[start:mid]) <= SOURCE_LIMIT:
                    lo = mid
                else:
                    hi = mid
            stop = lo
        if stop < end:
            for choices in (preferred, offsets):
                index = bisect_right(choices, stop) - 1
                if (
                    index >= 0
                    and choices[index] > start
                    and token_count(text[start : choices[index]]) <= SOURCE_LIMIT
                ):
                    stop = choices[index]
                    break
        if text[start:stop].strip():
            yield start, stop
        start = stop


def chunk_file(path: str, language: str, text: str) -> list[Chunk]:
    if not text.strip():
        return []
    offsets = [0] + [match.end() for match in re.finditer(r"\r\n?|\n", text)]
    if offsets[-1] != len(text):
        offsets.append(len(text))
    regions, preferred = parse_regions(language, text, offsets)
    chunks = []

    def emit(region, first, last):
        for start, stop in pieces(text, first, last, preferred, offsets):
            content = text[start:stop]
            full = embedding_text(path, language, region.kind, region.name, content)
            count = token_count(full)
            if count > INPUT_LIMIT:
                raise ValueError("Embedding input exceeded model limit")
            chunks.append(
                Chunk(
                    region.kind,
                    region.name,
                    bisect_right(offsets, start),
                    bisect_left(offsets, stop),
                    start,
                    content,
                    hashlib.sha256(content.encode()).hexdigest(),
                    count,
                )
            )

    # Preserve small enclosing definitions intact, with separate child symbols.
    # For oversized scopes, emit only the gaps around children to avoid copying
    # entire methods into multiple overlapping class chunks.
    scopes = [(Region(0, len(text), "module"), 0)]
    for region in regions:
        while len(scopes) > 1 and region.start >= scopes[-1][0].end:
            parent, cursor = scopes.pop()
            emit(parent, cursor, parent.end)
        parent, cursor = scopes[-1]
        if cursor < region.start:
            emit(parent, cursor, region.start)
        scopes[-1] = (parent, max(cursor, region.end))
        start, end = region.start, region.end
        compact = (
            end - start <= MAX_CHARS and token_count(text[start:end]) <= SOURCE_LIMIT
        )
        if compact:
            emit(region, region.start, region.end)
        scopes.append((region, region.end if compact else region.start))
    for region, cursor in reversed(scopes):
        emit(region, cursor, region.end)
    return chunks
