import hashlib
import re

import pytest

from app.chunking import chunk_file, embedding_text, token_count


def check(text, language="python", path="src/example.py"):
    chunks = chunk_file(path, language, text)
    assert chunks == chunk_file(path, language, text)
    assert [c.start_char for c in chunks] == sorted(c.start_char for c in chunks)
    covered = bytearray(len(text))
    for c in chunks:
        lo = c.start_char
        hi = lo + len(c.content)
        assert c.content.strip() and c.content == text[lo:hi]
        covered[lo:hi] = bytes([1]) * (hi - lo)
        assert c.content_hash == hashlib.sha256(c.content.encode()).hexdigest()
        assert c.start_line == 1 + len(re.findall(r"\r\n?|\n", text[:lo]))
        assert c.end_line == len(text[:hi].splitlines())
        assert token_count(c.content) <= 400
        enriched = embedding_text(
            path, language, c.symbol_type, c.symbol_name, c.content
        )
        assert token_count(enriched) == c.token_count <= 512
    assert not any(
        not flag and not char.isspace()
        for flag, char in zip(covered, text, strict=True)
    )
    return chunks


@pytest.mark.parametrize("newline", ["\n", "\r\n", "\r"])
def test_symbols(newline):
    text = newline.join(
        [
            "from os import (",
            "    getenv,",
            ")",
            "FLAG = True",
            "@service",
            "class Café:",
            '    """π"""',
            "    @staticmethod",
            "    async def fetch():",
            '        """😀"""',
            "        def nested():",
            "            return 123",
            "        return nested()",
            "def other():",
            "    pass",
        ]
    )
    chunks = check(text)
    assert [(c.symbol_type, c.start_line, c.end_line) for c in chunks] == [
        ("import", 1, 3),
        ("module", 4, 4),
        ("class", 5, 13),
        ("method", 8, 13),
        ("function", 11, 12),
        ("function", 14, 15),
    ]
    assert chunks[2].content.startswith("@service")
    assert chunks[3].symbol_name == "Café.fetch"
    assert chunks[4].symbol_name == "Café.fetch.nested"
    assert chunks[3].content.startswith("    @staticmethod")
    assert '"""😀"""' in chunks[3].content


def test_control_flow_and_local_imports():
    text = "if True:\n    def outer():\n        import math\n        if True:\n            class Inner:\n                def answer(self): return 42\n"
    assert [c.symbol_name for c in check(text)] == [
        None,
        "outer",
        "import math",
        "outer.Inner",
        "outer.Inner.answer",
    ]


def test_large_class():
    body = "".join(f"    def method{i}(self):\n        return {i}\n" for i in range(75))
    chunks = check("class Example:\n" + body)
    assert chunks[0].symbol_type == "class" and chunks[0].content == "class Example:\n"
    assert len(chunks) == 76
    assert all(c.symbol_type == "method" for c in chunks[1:])
    assert chunks[-1].symbol_name == "Example.method74"


def test_statement_boundaries():
    text = "@logged\ndef long_job():\n" + (
        "    value = (\n        1 + 2\n    )\n" * 130
    )
    chunks = check(text)
    assert len(chunks) > 2
    assert all(c.symbol_name == "long_job" for c in chunks)
    assert all(c.content.endswith("    )\n") for c in chunks)
    assert "".join(c.content for c in chunks) == text


@pytest.mark.parametrize(
    "bad",
    [
        "def ???(",
        "def unfinished():\n",
        "class Broken(:\n    pass\n",
        "x = " + "[(1," * 350,
    ],
)
def test_broken_python(bad):
    chunks = check(bad)
    assert chunks and all(c.symbol_type == "fallback" for c in chunks)


@pytest.mark.parametrize("text", ["", "\n  \t\n"])
def test_blank(text):
    assert check(text) == []


def test_markdown():
    text = "Intro\n# Setup\n```py\n# not a heading\n```\n\nGuide\n-----\nSee below\n## Use\n> # Quoted\n"
    chunks = check(text, "markdown", "README.md")
    assert [(c.symbol_name, c.start_line, c.end_line) for c in chunks] == [
        (None, 1, 1),
        ("Setup", 2, 6),
        ("Guide", 7, 9),
        ("Use", 10, 11),
    ]
    assert all(c.symbol_type == "markdown" for c in chunks)


def test_long_unicode_line_and_metadata():
    text = "# " + "界" * 400 + "\r\n" + "🪴,中文! " * 450
    chunks = check(text, "markdown", "☀/" * 300 + "manual.md")
    assert len(chunks) >= 5
    assert "".join(c.content for c in chunks) == text
    assert sum(c.end_line == 1 for c in chunks) == 2
    assert all(c.start_line == c.end_line == 2 for c in chunks[2:])


def test_tokenizer_is_not_silently_truncated():
    assert token_count("test " * 700) == 702
    chunks = check("test " * 700, "text", "data.txt")
    assert len(chunks) == 2 and chunks[0].symbol_type == "fallback"


def test_semicolon_imports():
    text = "import a; import b\nimport c\n"
    chunks = check(text)
    assert [c.symbol_name for c in chunks] == ["import a; import b", "import c"]


def test_terminal_newline():
    text = "def hello():\n    return 1\n"
    assert check(text)[0].end_line == 2
