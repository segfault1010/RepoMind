"""Language adapters return nested regions in source order, in Unicode characters."""

from dataclasses import dataclass

import tree_sitter_python
from markdown_it import MarkdownIt
from tree_sitter import Language, Parser

from .ecmascript import GRAMMARS, script_regions

PYTHON = Language(tree_sitter_python.language())


@dataclass(frozen=True)
class Region:
    # Half-open spans. Line adapters convert to character offsets at the boundary.
    start: int
    end: int
    kind: str
    name: str | None = None


def markdown_regions(text, lines, boundaries):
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


LINE_ADAPTERS = {"markdown": markdown_regions, "python": python_regions}


def parse_regions(language, text, offsets):
    if language in GRAMMARS:
        spans, breaks = script_regions(GRAMMARS[language], text)
        return [Region(*span) for span in spans], breaks
    adapter = LINE_ADAPTERS.get(language)
    if not adapter:
        return [Region(0, len(text), "fallback")], []
    boundaries = set()
    normalized = text.replace("\r\n", "\n").replace("\r", "\n")
    regions = [
        Region(offsets[r.start], offsets[r.end], r.kind, r.name)
        for r in adapter(normalized, len(offsets) - 1, boundaries)
    ]
    return regions, sorted(offsets[row] for row in boundaries if row < len(offsets) - 1)
