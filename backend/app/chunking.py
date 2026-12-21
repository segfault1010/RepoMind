"""Source-preserving Python and CommonMark segmentation for BGE retrieval."""

import hashlib
import re
from bisect import bisect_left, bisect_right
from dataclasses import dataclass
from functools import cache
from pathlib import Path

import tree_sitter_python
from markdown_it import MarkdownIt
from tokenizers import Tokenizer
from tree_sitter import Language, Parser

# Bump when segmentation, tokenization or embedding_text metadata changes.
PARSER_VERSION = "ast-v1"
PYTHON = Language(tree_sitter_python.language())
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


@dataclass(frozen=True)
class Region:
    # Zero-based lines, end exclusive.
    start: int
    end: int
    kind: str
    name: str | None = None


def markdown_regions(text, lines):
    start, heading = 0, None
    tokens = MarkdownIt("commonmark").parse(text)
    for i, token in enumerate(tokens):
        if token.type == "heading_open" and token.level == 0:
            row = token.map[0]
            yield Region(start, row, "markdown", heading)
            start, heading = row, tokens[i + 1].content[:240]
    yield Region(start, lines, "markdown", heading)


def python_regions(text, lines, boundaries):
    root = Parser(PYTHON).parse(text.encode()).root_node
    if root.has_error:
        return [Region(0, lines, "fallback")]
    regions = []
    stack = [(root, "", "module")]
    while stack:
        node, prefix, parent = stack.pop()
        if node.type == "block" and not node.named_child_count:
            return [Region(0, lines, "fallback")]
        if node.type in {"module", "block"}:
            boundaries.update(c.start_point.row for c in node.named_children)
        first = node.start_point.row
        if node.type == "decorated_definition":
            node = node.child_by_field_name("definition")
        last = node.end_point.row + 1
        if node.type in {"class_definition", "function_definition"}:
            local = node.child_by_field_name("name").text.decode()
            prefix = f"{prefix}.{local}" if prefix else local
            if node.type == "class_definition":
                parent = "class"
            else:
                parent = "method" if parent == "class" else "function"
            regions.append(Region(first, last, parent, prefix))
            stack.append((node.child_by_field_name("body"), prefix, parent))
        elif node.type in {
            "import_statement",
            "import_from_statement",
            "future_import_statement",
        }:
            # Multiple imports on a semicolon-separated line share one source
            # span. Never tokenize the same very long line once per statement.
            label = node.text.decode()[:160]
            if regions and regions[-1].kind == "import" and first < regions[-1].end:
                previous = regions.pop()
                first = previous.start
                label = f"{previous.name}; {label}"[:160]
            regions.append(Region(first, last, "import", label))
        else:
            # Descend through control flow but skip expressions and literals.
            stack.extend(
                (child, prefix, parent)
                for child in reversed(node.named_children)
                if child.type.endswith(("_statement", "_clause", "_definition"))
                or child.type == "block"
            )
    return regions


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
    lines = len(offsets) - 1
    normalized = text.replace("\r\n", "\n").replace("\r", "\n")
    boundaries = set()
    if language == "python":
        regions = python_regions(normalized, lines, boundaries)
    elif language == "markdown":
        regions = list(markdown_regions(normalized, lines))
    else:
        regions = [Region(0, lines, "fallback")]
    preferred = sorted(offsets[row] for row in boundaries if row < lines)
    chunks = []

    def emit(region, first, last):
        for start, stop in pieces(
            text, offsets[first], offsets[last], preferred, offsets
        ):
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
    scopes = [(Region(0, lines, "module"), 0)]
    for region in regions:
        while len(scopes) > 1 and region.start >= scopes[-1][0].end:
            parent, cursor = scopes.pop()
            emit(parent, cursor, parent.end)
        parent, cursor = scopes[-1]
        if cursor < region.start:
            emit(parent, cursor, region.start)
        scopes[-1] = (parent, max(cursor, region.end))
        start, end = offsets[region.start], offsets[region.end]
        compact = (
            end - start <= MAX_CHARS and token_count(text[start:end]) <= SOURCE_LIMIT
        )
        if compact:
            emit(region, region.start, region.end)
        scopes.append((region, region.end if compact else region.start))
    for region, cursor in reversed(scopes):
        emit(region, cursor, region.end)
    return chunks
