"""Resolve static imports using only paths present in one immutable snapshot."""

import posixpath
import re

from sqlalchemy import insert
from tree_sitter import Parser

from .ecmascript import GRAMMARS
from .models import Dependency
from .parsers import PYTHON

SCRIPT_SUFFIXES = (
    ".ts",
    ".tsx",
    ".js",
    ".jsx",
    ".mts",
    ".mjs",
    ".cts",
    ".cjs",
    ".d.ts",
)
TS_EQUIVALENTS = {
    ".js": (".ts", ".tsx", ".d.ts"),
    ".jsx": (".tsx",),
    ".mjs": (".mts",),
    ".cjs": (".cts",),
}


def python_targets(node, directory, paths):
    names = []
    for item in node.children_by_field_name("name"):
        if item.type == "aliased_import":
            item = item.child_by_field_name("name")
        names.append("".join(item.text.decode().split()).replace(".", "/"))
    module = node.child_by_field_name("module_name")
    if module:
        spec = "".join(module.text.decode().split())
        depth = len(spec) - len(spec.lstrip("."))
        base = spec[depth:].replace(".", "/")
        if depth:
            parts = directory.split("/") if directory else []
            if depth > len(parts):
                return
            base = "/".join([*parts[: len(parts) - depth + 1], base]).rstrip("/")
        names = [posixpath.join(base, name) for name in names] or [base]
    else:
        base = None

    def find(stem):
        for root in ("",) if module and depth else ("", "src/"):
            for suffix in ("/__init__.py", ".py"):
                path = root + stem + suffix
                if path in paths:
                    return path
        return None

    for name in names:
        # A from-import can name either a submodule or an attribute.
        target = find(name) or (find(base) if base else None)
        if target:
            yield target


def script_specifier(node):
    if node.type in {"import_statement", "import_require_clause", "export_statement"}:
        source = node.child_by_field_name("source")
    elif node.type == "call_expression":
        callee = node.child_by_field_name("function")
        args = node.child_by_field_name("arguments")
        if (
            not callee
            or callee.type != "identifier"
            or callee.text != b"require"
            or not args
        ):
            return None
        values = [n for n in args.named_children if not n.is_extra]
        source = values[0] if len(values) == 1 else None
    else:
        return None
    if source and source.type == "string":
        return source.text.decode()[1:-1]
    return None


def script_target(directory, spec, paths):
    if not spec or not (spec in {".", ".."} or spec.startswith(("./", "../"))):
        return None
    stem = posixpath.normpath(posixpath.join(directory, spec))
    if stem == ".." or stem.startswith("../"):
        return None
    if stem in paths:
        return stem
    base, extension = posixpath.splitext(stem)
    for suffix in TS_EQUIVALENTS.get(extension, ()):
        if base + suffix in paths:
            return base + suffix
    for candidate in (stem, posixpath.normpath(posixpath.join(stem, "index"))):
        for suffix in SCRIPT_SUFFIXES:
            if candidate + suffix in paths:
                return candidate + suffix
    return None


def imports(file, paths):
    grammar = PYTHON if file.language == "python" else GRAMMARS.get(file.language)
    if not grammar:
        return
    directory = posixpath.dirname(file.path)
    raw = re.sub(r"\r(?!\n)", "\n", file.content).encode()
    stack = [Parser(grammar).parse(raw).root_node]
    while stack:
        node = stack.pop()
        if file.language == "python":
            if (
                node.type in {"import_statement", "import_from_statement"}
                and not node.has_error
            ):
                yield from python_targets(node, directory, paths)
                continue
        else:
            spec = script_specifier(node)
            if spec:
                target = script_target(directory, spec, paths)
                if target:
                    yield target
        stack.extend(node.named_children)


def store_graph(db, run, files):
    # Re-resolve unchanged importers too. Adding a new module can change
    # resolution even when its importers and their vectors were copied.
    paths = {file.path: file.id for file in files}
    rows = []
    for file in files:
        for target in sorted(set(imports(file, paths))):
            rows.append({"source_id": file.id, "target_id": paths[target]})
        if len(rows) >= 1000:
            db.execute(insert(Dependency), rows)
            rows.clear()
    if rows:
        db.execute(insert(Dependency), rows)
    run.graph_ready = True


def reachable(start, adjacency):
    seen = {start}
    stack = [start]
    while stack:
        node = stack.pop()
        for neighbor in adjacency[node]:
            if neighbor not in seen:
                seen.add(neighbor)
                stack.append(neighbor)
    seen.remove(start)
    return seen


def cycles(outgoing, incoming):
    """Iterative Kosaraju traversal keeps deep chains off the Python call stack."""
    order = []
    visited = set()
    for root in outgoing:
        if root in visited:
            continue
        visited.add(root)
        stack = [(root, iter(outgoing[root]))]
        while stack:
            node, neighbors = stack[-1]
            child = next(neighbors, None)
            if child is None:
                order.append(node)
                stack.pop()
            elif child not in visited:
                visited.add(child)
                stack.append((child, iter(outgoing[child])))

    groups = []
    while order:
        root = order.pop()
        if root not in visited:
            continue
        visited.remove(root)
        group = [root]
        for node in group:
            for parent in incoming[node]:
                if parent in visited:
                    visited.remove(parent)
                    group.append(parent)
        if len(group) > 1 or root in outgoing[root]:
            groups.append(sorted(group))
    return sorted(groups)


def analyze(ids, edges, focus=None):
    outgoing = {i: set() for i in ids}
    incoming = {i: set() for i in ids}
    for source, target in edges:
        outgoing[source].add(target)
        incoming[target].add(source)
    result = {"cycles": cycles(outgoing, incoming)}
    if focus is not None:
        result.update(
            dependencies=sorted(outgoing[focus]),
            dependents=sorted(incoming[focus]),
            impact=sorted(reachable(focus, incoming)),
        )
    return result
