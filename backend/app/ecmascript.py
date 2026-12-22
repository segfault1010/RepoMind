"""Tree-sitter adapters for JavaScript (including JSX), TypeScript and TSX."""

import re

import tree_sitter_javascript
import tree_sitter_typescript
from tree_sitter import Language, Parser

GRAMMARS = {
    "javascript": Language(tree_sitter_javascript.language()),
    "typescript": Language(tree_sitter_typescript.language_typescript()),
    "tsx": Language(tree_sitter_typescript.language_tsx()),
}
DECLARATIONS = {
    "class_declaration": "class",
    "abstract_class_declaration": "class",
    "function_declaration": "function",
    "generator_function_declaration": "function",
    "function_signature": "function",
    "method_definition": "method",
    "method_signature": "method",
    "abstract_method_signature": "method",
    "interface_declaration": "interface",
    "type_alias_declaration": "type",
    "enum_declaration": "enum",
    "internal_module": "namespace",
}
VALUES = {
    "arrow_function": "arrow_function",
    "function_expression": "function",
    "generator_function": "function",
    "class": "class",
}
BINDINGS = {
    "variable_declarator": ("name", "value"),
    "public_field_definition": ("name", "value"),
    "field_definition": ("property", "value"),
    "pair": ("key", "value"),
    "assignment_expression": ("left", "right"),
}


def label(node):
    return node.text.decode()[:160] if node else None


def unwrap(value):
    # TypeScript assertions and parentheses do not change the binding name.
    while value and value.type in {
        "parenthesized_expression",
        "as_expression",
        "satisfies_expression",
        "non_null_expression",
    }:
        value = next(
            (child for child in value.named_children if not child.is_extra), None
        )
    return value


def is_require(value):
    while value and value.type in {"member_expression", "subscript_expression"}:
        value = value.child_by_field_name("object")
    return (
        value
        and value.type == "call_expression"
        and label(value.child_by_field_name("function")) == "require"
    )


def symbol(node):
    """Return the symbol and subtree to visit, keeping the outer export span."""
    exported = node.type == "export_statement"
    if exported:
        declaration = node.child_by_field_name("declaration")
        if not declaration:
            value = unwrap(node.child_by_field_name("value"))
            if value and value.type in VALUES:
                return VALUES[value.type], "default", value
            return "export", label(node), node
        node = declaration
    if node.type == "ambient_declaration" and node.named_child_count == 1:
        node = node.named_child(0)
    if node.type in {"lexical_declaration", "variable_declaration"}:
        declarations = [
            c for c in node.named_children if c.type == "variable_declarator"
        ]
        if len(declarations) > 1:
            return "export" if exported else "declaration", None, node
        if declarations:
            node = declarations[0]
    if node.type == "expression_statement" and node.named_child_count:
        expr = node.named_child(0)
        if is_require(expr):
            return "import", label(node), expr
        if expr.type == "arrow_function":
            return "arrow_function", None, expr
        if expr.type == "assignment_expression":
            node = expr
    if node.type == "import_statement":
        return "import", label(node), node
    if node.type in DECLARATIONS:
        return DECLARATIONS[node.type], label(node.child_by_field_name("name")), node
    if node.type in BINDINGS:
        key, field = BINDINGS[node.type]
        name = label(node.child_by_field_name(key))
        value = unwrap(node.child_by_field_name(field))
        if is_require(value):
            return "import", label(node), value
        if value and value.type in VALUES:
            return VALUES[value.type], name, value
        if name and (
            name == "module.exports" or name.startswith(("module.exports.", "exports."))
        ):
            return "export", name, node
        if node.type == "variable_declarator":
            return "variable", name, node
    if node.type == "arrow_function":
        return "arrow_function", None, node
    return None, None, node


def script_regions(grammar, text):
    # Replacing lone CR preserves byte positions and allows ASI after CR.
    raw = re.sub(r"\r(?!\n)", "\n", text).encode()
    root = Parser(grammar).parse(raw).root_node
    if root.has_error:
        return [(0, len(text), "fallback", None)], []
    spans = []
    boundaries = set()
    stack = [(root, "")]
    while stack:
        outer, prefix = stack.pop()
        kind, name, node = symbol(outer)
        if kind:
            if name and kind not in {"import", "export"}:
                name = f"{prefix}.{name}"[-240:] if prefix else name
                prefix = name
            spans.append((outer.start_byte, outer.end_byte, kind, name))
        children = node.named_children
        if node.type in {"program", "statement_block", "class_body", "interface_body"}:
            boundaries.update(c.start_byte for c in children)
        stack.extend((child, prefix) for child in reversed(children))

    # Convert Tree-sitter UTF-8 boundaries in one pass, even for many
    # declarations on a single line. Keep original CRLF and Unicode slices.
    points = boundaries.union(a for a, *_ in spans)
    points.update(b for _, b, *_ in spans)
    offsets = {}
    previous = chars = 0
    for point in sorted(points):
        chars += len(raw[previous:point].decode())
        offsets[point] = chars
        previous = point
    return [(offsets[a], offsets[b], kind, name) for a, b, kind, name in spans], sorted(
        offsets[b] for b in boundaries
    )
