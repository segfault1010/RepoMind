# Phase 13 multilingual retrieval checks

The [ten questions](questions.jsonl) target a [small shop example](src)
containing Python, JavaScript, TypeScript, TSX and Markdown. Each row names
the expected language, file, symbol and one-based evidence line. These
fixtures exercise language handling separately from the [60-question Python
benchmark](../README.md). Their small size makes them useful for regression
testing and unsuitable for estimating general retrieval accuracy.

After [local setup](../../README.md#local-installation), start PostgreSQL
with pgvector and Redis. The database role must be able to create a temporary
database. Run `make integration` or isolate this check from the repository root.

```sh
make encoder
cd backend
uv run --locked python -m pytest -q --integration tests/test_multilingual.py
```

The [test](../../backend/tests/test_multilingual.py) supplies GitHub tree
and blob responses locally and runs the actual importer, Tree-sitter
grammars, BGE encoder, PostgreSQL indexes and search API. It simulates
upgrading an older snapshot at an unchanged commit, then edits one JS
file and checks that only one vector needs regeneration.

| Search | Input | Phase 13 result |
| --- | --- | ---: |
| Keyword with language filter | Exact symbol | 10/10 expected symbols ranked first |
| Semantic with language filter | Question | 10/10 evidence hits in the first five |
| Hybrid with language filter | Question | 10/10 evidence hits in the first five |
| Semantic across all languages | Question | 10/10 evidence hits in the first five |

An evidence hit must cover the annotated line in the expected file and
commit. Every filtered result must belong to the requested language.
The test also rejects unsupported filters. These checks measure retrieval
only. They do not assess generated answers.

## Live import checks

The local worker also imported the following public revisions. Keyword,
semantic and hybrid searches returned results for each query. Exact
keyword search put the named definition or signature first in each case.

| Repository | Language | Query | First keyword match |
| --- | --- | --- | --- |
| [pypa/sampleproject](https://github.com/pypa/sampleproject/tree/621e4974ca25ce531773def586ba3ed8e736b3fc) | Python | `add_one` | src/sample/simple.py, lines 1–2 |
| [sindresorhus/is-plain-obj](https://github.com/sindresorhus/is-plain-obj/tree/666df7c10035f7e26f27ec214fe5ae3173435f34) | JavaScript | `isPlainObject` | index.js, lines 1–8 |
| [vercel/ms](https://github.com/vercel/ms/tree/4ff48cec099f0514c3e9bbca18706c9c21122bfb) | TypeScript | `parse` | src/index.ts, lines 71–77 |

For the single word `parse`, semantic search returned tests and imports in
the top five. Keyword search found the implementation and the overloads.
Use the file filter to restrict a broad query to implementation code.
TSX was verified with the local fixture and desktop and mobile Chromium
tests. A separate live TSX repository and physical mobile devices were
not tested. The public explorer remains limited to its pinned Python packages.
