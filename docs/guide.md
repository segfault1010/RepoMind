# RepoMind workspace and API guide

See the [release checks and performance measurements](../evaluation/reliability.md) for coverage, clean startup, browser benchmarks and CI.

Import public GitHub repositories and browse code and Markdown locally.
For private repositories, see [GitHub App sign-in, webhooks and retention](github.md).
RepoMind pins each snapshot to a commit. It displays source as text without
executing it. Inspect code symbols and Markdown sections with exact source
locations. Search code and documentation locally using natural language. Ask questions
in the workspace and get answers with commit-specific source links.

## Public demo

[Explore Flask, Requests and Click](https://repomind.repomind-labs.workers.dev/)
without signing in. The public site contains only the pinned Python package
sources. To index other repositories, run the local workspace below.

Search for a symbol or enter a question and choose **Search**. Select a
result to jump to the source. **Ask AI** sends your question and up to six
excerpt IDs to Cloudflare Workers AI. Avoid entering secrets. The Worker
loads the corresponding code itself and streams a Llama 3.3 70B answer.
Numbered references open the same snapshot. If an answer has no valid
references, the UI labels the retrieved excerpts separately.

Keyword search runs in a Web Worker. Optional semantic search downloads
BGE (~134 MB) from Hugging Face and combines both rankings with reciprocal
rank fusion. After a hosted failure, you can opt into Qwen2.5 0.5B Instruct
(~790 MB, quantized) on your device. It uses the first three excerpts and
may give less accurate answers. Both downloads depend on browser support,
memory and storage. Search and file browsing work without either model.
IndexedDB keeps indexes and up to 20 recent answers per snapshot when
available. **Clear history** removes that snapshot’s saved answers.

### Build and verify the public site

After local setup, start PostgreSQL with pgvector. The database role must
be able to create a temporary database. Run these from the repository root.

```sh
make public-build
CHROMIUM_PATH=/usr/bin/chromium make public-test
```

The exporter uses the [evaluation pins](../backend/benchmark.py), verifies
package and license hashes, and indexes a disposable database. It exports
source files, line maps, chunks and 384-dimensional normalized float32
vectors. The browser build generates MiniSearch indexes and a separate
Next.js static site in `frontend/demo/out`. The locally generated data
and model binaries stay out of Git. Each exported data file is under
10 MiB. The ONNX runtime is a separate WebAssembly asset.

Use `LIVE_BGE=1` to compare a browser embedding with Python and
`LIVE_BROWSER_AI=1` to exercise the full optional Qwen download.
The default browser checks simulate quota exhaustion, a hosted outage
and failed model loading. Set `PUBLIC_URL=https://repomind.repomind-labs.workers.dev`
to test a real hosted answer instead of the local fixture.
Omit `CHROMIUM_PATH` when using Playwright’s bundled Chromium.

Review the generated site before deploying. Authenticate Wrangler on a
Workers Free account with a registered workers.dev subdomain. From
`frontend/`, run `npx --no-install wrangler deploy --config ../public-worker/wrangler.jsonc`.
Only the static export and Worker are published. No GitHub token, database
connection or model API key is needed. The rate limiter allows six requests
per minute per client IP at each Cloudflare location. There is no paid
fallback. The release check used a fresh Chromium session with local
service requests blocked. A separate physical device with the development
machine disconnected and hardware-specific WebGPU acceleration remain
unverified. Citation checks validate the source ID and line navigation.
Generated claims can still be inaccurate.

## Supported languages

| Local filter and API value | Extensions | Example search |
| --- | --- | --- |
| Python · `python` | .py | `add_one` |
| JavaScript · `javascript` | .js, .jsx, .mjs, .cjs | `isPlainObject` |
| TypeScript · `typescript` | .ts (including .d.ts), .mts, .cts | `parse` |
| TSX · `tsx` | .tsx | `Checkout` |
| Markdown · `markdown` | .md | A section heading |

Extensions are case-insensitive. Choose **All languages** to search across
the entire snapshot. JSX uses the JavaScript filter. TSX has its own parser
and filter and uses TypeScript mode in the read-only editor. Dependency
directories, generated files and names containing `.min.` are skipped.

For a JavaScript example, import `https://github.com/sindresorhus/is-plain-obj`
and use keyword search for `isPlainObject`. For TypeScript, import
`https://github.com/vercel/ms` and search for `parse` in `src/index.ts`.
Overloads can produce multiple matches. Open the implementation to see
the function body. The public explorer still serves three Python packages.

To upgrade from v1.0.0, stop the app and worker, run `make setup` to install
the new grammars, run `make migrate` with PostgreSQL running, then restart
`make dev`. Choose **Sync** on each existing
repository. The parser version change rebuilds the snapshot once, even if
the branch has not moved. The previous index stays readable during sync.
A repository may now exceed the file or size limit as more extensions qualify.

## Try an import

Open **Repositories**, paste `https://github.com/pypa/sampleproject`
and choose **Import repository**. The app shows progress while the worker
fetches, parses and indexes files. The dashboard cards show file counts by
language. Choose **Open workspace** to return to a saved repository.
Select a file to view its source or follow the commit link
to see the original snapshot. Removal deletes only the local copy.

The read-only Monaco editor loads from the local Next.js server.
Choose **Plain text** for an accessible alternative. On narrow screens
switch between **Files**, **Source** and **Ask AI** without losing the chat.
Select **Full file** above the source to browse named chunks. Each option
shows its original line range. The token count includes the context that
accompanies the code during embedding.

## Repository summary

Choose **Repository summary** in a ready local workspace. The summary
shows file counts by language, the first 600 characters of a root README.md
when available, and up to five files with the most distinct local importers.
Select a path to open its source. Counts exclude self-imports. The summary
uses indexed metadata and plain text, so it works without Ollama.

## Dependency graph

In a ready local workspace, select a file and choose **Dependency graph**.
For example, open `tests/test_simple.py` in `pypa/sampleproject`. Follow
the arrow to `src/sample/simple.py`. The test now appears under **Dependents**.
Choose **Open source** to return to the editor at the selected file.
Escape closes the graph without changing the source selection.

- Arrows run from an importer to the file it imports. Purple nodes on
  the left are direct dependents. Green nodes on the right are direct
  dependencies. A mutual import can put a file on both sides.
- Search by path, expand or collapse directory groups, or choose one
  direction. Drag the canvas to pan and use the zoom and fit controls.
  Each page shows up to five neighbors per direction. The lists below
  the diagram include all direct neighbors and support keyboard selection.
- **Circular only** filters the file picker to files in cycles. **Circular
  group** lists files mutually reachable from the selection, including
  a self-import when present.
- Expand **Potential impact** to see all files that import the selection
  directly or indirectly. A file counts once even when several paths lead
  to it. The selected file is excluded. Use this estimate to decide which
  tests to inspect. It cannot predict which code will run or break.

Graph data stays local. Before upgrading, stop the app and worker. Run
`make setup` and `make migrate` with PostgreSQL running, then `make dev`.
Existing ready snapshots populate edges on first access.

The graph was checked against a live PyPA sampleproject import and local
fixtures covering Python and web modules. Browser checks used Chromium
at desktop and mobile viewport sizes. Physical touch devices, other
browser engines and large real-world monorepos remain unverified.

### Query the graph

Replace the repository and file IDs with values from your local API.

```sh
curl -fsS http://127.0.0.1:8000/api/v1/repos/1/graph
curl -fsS 'http://127.0.0.1:8000/api/v1/repos/1/graph?file_id=2'
```

Both responses include `commit_sha`, all `nodes` (file ID, path and language)
and `cycles` (groups of file IDs). Each edge is an ordered pair
`[importer_id, imported_id]`. Without a file ID you get every edge.
With a file ID the response contains only incident edges and fills in
`dependencies`, `dependents` and `impact` with file IDs. Those three fields
are null for the whole graph. Files outside the active snapshot return
404. A pending initial import returns 409. Use the current file IDs after
a sync. See [resolution rules](architecture.md#static-dependencies).

## Sync an indexed repository

When upgrading from Phase 8, stop the previous worker, run `make migrate`
with PostgreSQL running, then restart `make dev`. Existing READY snapshots
remain available. Choose **Sync** on a repository card or in the workspace
to check the default branch. You can keep browsing and searching
the last successful snapshot during the update.

```sh
curl -fsS -X POST http://127.0.0.1:8000/api/v1/repos/1/sync
curl -fsS http://127.0.0.1:8000/api/v1/repos/1/status
```

The POST returns 202 and a job ID. An unfinished initial import or another
in-flight sync returns 409. Poll status until READY or FAILED. Top-level
fields describe the latest attempt. `active` identifies the snapshot serving
reads. On failure select **Retry sync**. The worker publishes the branch,
READY state and active pointer together after checking the number of chunks
and verifying every vector is present.

- An unchanged commit with compatible versions keeps its original file and
  chunk IDs. The check records `changes.up_to_date` and generates no vectors.
- For a new commit, the worker matches Git blob IDs against saved content
  and fetches missing blobs. SHA-256 matches identify unchanged files and
  exact moves. GitHub comparison data can identify moves with edits. If
  comparison data is unavailable or incomplete, unmatched moves count as
  deletions and additions. The pinned tree determines the actual snapshot.
- The worker copies unchanged chunks in bulk. An edited file is parsed
  again, but only chunks with new embedding inputs need inference. Reuse
  requires matching text, path, language, symbol type, qualified name, parser
  version and model revision. Moving a file changes its embedding input.
  When changing segmentation or passage formatting, bump `PARSER_VERSION`.
  Change `MODEL` for a different encoder revision. Either change forces a
  full rebuild on sync, even at the same commit.
- Deleted files leave the active tree and search results. A sync can publish
  an empty tree. Successful older snapshots occupy local database space
  until repository removal so saved citations can open their original
  source, including deleted files. The editor labels historical revisions
  **Archived** and retains commit-pinned GitHub links.

### Small-change benchmark

Run `make benchmark-sync` after setup with PostgreSQL running and permission
to create a disposable database. The [benchmark](../backend/sync_benchmark.py)
uses deterministic local GitHub responses, a warm BGE encoder and real
PostgreSQL/pgvector. It changes one function in 24 Python files, then
compares paths, spans, symbols, text and all 96 vectors against a clean
index of the same revision (absolute tolerance `1e-5`).

| Trial | Full index | Incremental sync | Reused | Generated |
| --- | ---: | ---: | ---: | ---: |
| 1 | 504.1 ms | 55.9 ms | 95 | 1 |
| 2 | 518.6 ms | 38.2 ms | 95 | 1 |
| 3 | 522.2 ms | 42.4 ms | 95 | 1 |

The ratio of median times was **12.24×** on an Intel Core i5-12450HX,
23.2 GiB RAM and PostgreSQL 18.7. This measures the worker through database
publication. GitHub network latency, queue wait and model startup are
excluded. Changes affecting more chunks will generally save less work.

## Repository search

Once the badge reads **Ready**, try “join strings with a separator” on
`pallets/markupsafe`. Select a result to open its exact source range. Choose
**Full file** to read surrounding code. Language and file filters run before
ranking. The elapsed time includes the API round trip.

Select a retrieval mode in the search bar or send `mode` to the same endpoint.
Scores are comparable only within a mode. Vector retrieval can return nearest
neighbors even for unrelated queries.

| Mode | Ranking and score |
| --- | --- |
| `keyword` | PostgreSQL full-text rank with bonuses for exact symbols and file paths. No model inference. |
| `semantic` (default) | Cosine similarity to the local BGE query vector. |
| `hybrid` | Reciprocal rank fusion (RRF) of keyword and semantic candidates. |
| `graph` | Hybrid search with local import expansion. Score is 1 divided by final rank. |
| `hybrid_reranked` | MiniLM cross-encoder logit for each query and passage pair. |

GIN indexes cover normalized code, symbols and paths. Keyword matching splits
snake_case, camelCase and acronym boundaries and accepts any query term.
Each branch returns up to 20 candidates. Each chunk earns `1 / (60 + rank)`
per branch, starting at rank 1. Ties break by chunk ID. Search keeps the
highest-ranked overlapping span per file, retaining independent locations
even when the text is identical. The reranker scores up to 15 distinct
candidates, expanding to `top_k` for explicit requests above 15.
Equal logits retain fusion order. The `Server-Timing` response header reports
`rerank;dur=...` in milliseconds, including tokenization and cold model loading.
It is zero when reranking does not run.

**Graph-assisted** keeps the first hybrid match. It looks for chunks in
files imported by that match’s file or importing it, within the same
snapshot and language filter. Among those chunks it favors definitions
whose names occur in the first match, then sorts by query similarity
and chunk ID. From the first 20 candidates it inserts up to two distinct
neighboring files at positions two and four before removing overlapping
spans. With a single-file filter or no neighbors, the hybrid order stands.
Static imports can lead to unrelated code. See the [paired comparison](../evaluation/graph.md).

Search and chat default to semantic retrieval over AST chunks. On the
[Phase 8 benchmark](../evaluation/README.md), it found evidence for 13 of 17
answerable held-out questions in the first five results with an 11.9 ms
retrieval p95. Reranking exceeded the development latency limit.
Run `make benchmark` after local setup to repeat all five experiments.

```sh
curl -fsS http://127.0.0.1:8000/api/v1/repos/1/search \
  -H 'Content-Type: application/json' \
  -d '{"query":"database connection settings","mode":"hybrid","top_k":5}'
```

Replace `1` with a local repository ID. Queries must contain 1–512 characters
and, except in keyword mode, fit the 512-token BGE input with its instruction. `top_k` is
an integer from 1 to 20 and defaults to 5. An empty index returns `[]`.
The optional `language` filter takes one [supported value](#supported-languages). Use a positive
`file_id` from the repository tree to restrict the search to one file.
Missing repositories return 404, unavailable or incompatible indexes 409,
invalid requests 422 and model outages 503.

The worker encodes batches of up to 16 passages with the pinned BGE-small-en-v1.5
ONNX model on CPU. It normalizes the first token's 384-dimensional vector and
stores it in pgvector. Only queries get the BGE retrieval instruction. Semantic search
uses exact cosine distance within the active run, breaking ties by chunk ID.
The scan cost grows with snapshot size. No external inference service is used.

## Ask a repository

In **Ask AI**, try “What does the function add_one return?” on the sample
project. Press Enter to send or Shift+Enter for a new line. Stop generation
to discard the draft and edit your question. Select a citation to open the
highlighted source lines or use the arrow to visit the pinned GitHub file.
Use **Conversation history** to reopen a thread and ask a follow-up.
Switching repositories or leaving the workspace cancels an active request.

To upgrade from Phase 4, 5 or 6, stop the app, run `make setup` and
`make migrate`, then restart. The npm install step copies Monaco and its
workers into the ignored `frontend/public/monaco` directory.
Migration 0005 builds full-text indexes on existing rows without re-embedding. Start Ollama and pull the model as described
below. Use a READY repository ID in place of `3`.

```sh
curl -fsS http://127.0.0.1:8000/api/v1/repos/3/chat \
  -H 'Content-Type: application/json' \
  -d '{"question":"How does Markup.join handle each item?"}'
```

Pass the returned `conversation_id` alongside the next `question` to continue.
Questions accept 1–512 characters. Choose **Sources** in chat independently
of search, or pass `"mode":"graph"` to either chat endpoint. The API accepts
the same modes as search. For follow-ups such as “What does it return?”,
retrieval looks back up to two completed turns for a user-supplied symbol
or topic. It substitutes a pronoun or appends context and falls back to the
original query if the encoder limit is exceeded. This English heuristic can
misread ambiguous references. The model receives the original question
and bounded history. Only one answer can be in progress per conversation.

For streaming, use `curl -N` with the same request at `/chat/stream`.
Read server-sent events in order. `sources` lists candidate references and
the conversation and message IDs. Append `delta.text` as provisional plain
text. Replace it with `done.answer` and display only `done.citations` as links.
Discard the draft on an `error` event or a disconnect before completion.
Closing the stream cancels generation. History marks unfinished turns
as interrupted, with a four-minute grace period after an abrupt process exit.

The API takes up to five distinct passages from the top eight results from the selected mode.
It bounds the system and user prompt to 7,400 UTF-8 bytes, reserving space
for chat formatting and 512 generated tokens in an 8,192-token window.
Only local Ollama receives the prompt. The model gets no tools. Repository
text and history are untrusted. An empty context or the model's insufficient
evidence signal produces an explicit answer without citations. The server
normalizes grouped citations such as `[1, 2]` to `[1][2]`, checks every
source number and constructs GitHub links from the original file,
commit and inclusive line range. It cannot prove that every claim follows
from its citation. Review the linked source before relying on an answer.

Invalid or incomplete model answers return 502, unavailable Ollama returns
503 and timeouts return 504. After streaming starts, these codes appear in
the error event. Questions, completed answers and feedback stay in local
PostgreSQL until the repository is removed. Avoid entering secrets.

Run `REPOMIND_LIVE_CHAT=1 make integration` to include the real Qwen
grounding, follow-up and unsupported-question checks on a disposable fixture.

## Upgrade from Phase 2 or 3

Stop the previous worker, start your local database and Redis, then run:

```sh
make setup
make migrate
make parse
make embed
make dev
```

`make parse` processes existing FETCHED snapshots without downloading the
source again. It skips snapshots already parsed. New imports parse automatically.
`make embed` indexes the latest PARSED snapshot per repository and skips READY
runs. A failed backfill rolls back that snapshot and can be rerun. Setup caches
the [tokenizer and ONNX weights](https://huggingface.co/BAAI/bge-small-en-v1.5/tree/5c38ec7c405ec4b44b94cc5a9bb96e735b38267a)
and the [MiniLM reranker](https://huggingface.co/cross-encoder/ms-marco-MiniLM-L-6-v2/tree/233902d25c440f23af6f7d6e94d2946bac0bee0a)
under `.local` (about 225 MB total). `make encoder` verifies all three SHA-256 checksums.
If a checksum fails, remove the affected cache file and run `make encoder` again.

## First run

Use Bash, Make, OpenSSL, curl, Python 3, uv and Node 24.24.0 with npm.
With mise installed, run `mise install node@24.24.0`. Make selects that
installation on Linux. Run commands from the repository root.

1. Run `make setup` to generate a private .env if absent and install locked
   Python 3.12 and frontend dependencies.
2. Choose **one** database setup below, then run `make migrate`.
3. For chat and smoke checks, start `make ollama` in a separate terminal unless Ollama is already serving.
4. Run `make model` once to download Qwen2.5-Coder 3B (about 1.9 GB).
5. Run `make dev` for Next.js, FastAPI and one RQ worker and open [RepoMind](http://127.0.0.1:3000).
   [API docs](http://127.0.0.1:8000/docs) include the process health check.
6. Run `make smoke` in another terminal to verify the UI, API, proxy, vector
   operations, Redis and a real model response.

### Docker Compose

Install Ollama and Docker with Compose. Run `make infra` for PostgreSQL 16
with pgvector and Redis 7. Docker daemon access is required.
Use `docker compose down` to stop the containers and preserve data.

### Native fallback on Arch Linux

With pacman, GNU tar, zstd and base-devel available, run `make native-install`
once on a fresh checkout, then `make native`. This downloads PostgreSQL,
pgvector and CPU Ollama from the configured distribution mirrors and builds
Redis locally. No system packages are installed. Native PostgreSQL follows
the distribution version. Keep its data separate from the Docker volume.
Do not reinstall native binaries over running services or upgrade a database
major version without migration. Run `make native-stop` to stop the databases.

## Development

- `make test` runs API and frontend stream tests, Ruff, ESLint, TypeScript and Prettier checks.
- `make local-build` builds the local production frontend. `make build` also exports the public indexes and bundles the site and Worker.
- Ctrl+C stops the dev servers. Stop the Ollama terminal separately.
- Keep .env, local databases and model files private. Services bind to
  loopback. A GitHub token is optional.

## Backend

Run `make setup` after updating the checkout and `make migrate` after starting
PostgreSQL. Migrations use DATABASE_URL from the root .env or environment.
The initial migration installs pgvector. Migration 0007 adds stored dependency edges.
The database role needs permission to create the extension on first use.

| Endpoint | Behavior |
| --- | --- |
| GET /health | Process liveness |
| GET /ready | Checks the repository table, vector type and Redis ping. Returns 503 if unavailable. |
| POST /api/v1/repos | JSON body `{"url":"https://github.com/owner/repo"}`. Returns 202 with repository_id and job_id. |
| POST /api/v1/repos/{id}/sync | Queue a default-branch update for a ready repository |
| GET /api/v1/repos/{id}/status | Latest attempt, active snapshot, change counts, vector reuse and failure reason |
| GET /api/v1/repos/{id}/chunks/{chunk_id}/source | Original file and chunks from a published revision of this repository |
| POST /api/v1/repos/{id}/search | Ranked chunks with scores, paths, symbols, inclusive line ranges, text and commit SHA |
| POST /api/v1/repos/{id}/chat | Answer a question with validated citations |
| POST /api/v1/repos/{id}/chat/stream | Stream sources, deltas and a final answer or error |
| GET /api/v1/repos/{id}/conversations | List conversations newest first |
| GET /api/v1/conversations/{id} | Read ordered messages, turn status and citations |
| POST /api/v1/messages/{id}/feedback | Rate a completed answer with integer `rating` of 1 or -1 and optional `comment` up to 2,000 characters |
| GET /api/v1/repos/{id}/summary | Active commit, file counts, README excerpt and most imported files |
| GET /api/v1/repos/{id}/graph | Directed imports and circular groups. Add `file_id` for reverse dependencies and change impact. |
| GET /api/v1/repos/{id}/tree | Sorted snapshot paths, file IDs, language, line counts and SHA-256 |
| GET /api/v1/repos/{id}/files/{file_id} | Source, metadata and ordered chunks for one file |
| GET /api/v1/repos | Newest first, with limit (1–100, default 50) and offset (default 0) |
| GET /api/v1/repos/{id} | Repository metadata or 404 |
| DELETE /api/v1/repos/{id} | Deletes the repository and associated records. Returns 204 or 404. |

Keep the default unauthenticated API on loopback. For sign-in, see the
[GitHub workspace API](github.md#api-and-synchronization).
Use X-Request-ID to match API responses with structured server logs.

Run `make integration` with PostgreSQL and Redis running. The configured role
must be able to create databases. Tests create a uniquely named database,
exercise upgrade, downgrade, schema comparison and repository lifecycle, then
drop only that test database. Ordinary `make test` skips these live database tests.

## Import behavior

- The worker resolves the default branch, reads Git trees and downloads
  eligible blobs. Truncated trees are traversed directory by directory.
- Imports move through QUEUED, FETCHING, PARSING, EMBEDDING and READY. Progress counts candidates
  checked. Binary, non-UTF-8, generated, dependency and likely sensitive content
  can be skipped. File filtering is heuristic. Only import code you are authorized to store.
- Limit of 1,000 eligible files and 25 MB per snapshot. Individual files over
  500 KB are skipped. Symlinks and submodules are excluded. Only complete
  snapshots are published. Only READY snapshots are searchable.
- GitHub API limits apply, especially during initial imports, which request each file.
  In public-only mode set GITHUB_TOKEN in the ignored root .env for higher limits if needed,
  then restart the worker. Never include a token in a repository URL.
- Temporary connection and server errors get two retries. For a FAILED import,
  correct the issue or wait for GitHub's rate limit to reset, then retry.
  Duplicate imports are rejected. Use Sync to update a ready repository.
- Run `make worker` only if starting services individually. Jobs have a
  30-minute queue lifetime and a 30-minute execution limit. A status check
  marks abandoned runs failed after a one-minute grace period.

## Chunk format

- Tree-sitter identifies Python functions, classes, methods, imports and module
  code. Qualified names retain nesting. Small definitions stay whole and
  nested symbols also get their own entries, so source ranges may overlap.
  Large definitions split around child symbols and at statement boundaries.
- JavaScript, TypeScript and TSX adapters extract ES imports, direct CommonJS
  `require()` bindings, exported declarations, arrow functions, classes,
  methods, interfaces and types. Offsets distinguish declarations that share a
  line. Anonymous callbacks can lack a symbol name. The parser reads syntax
  without executing modules or resolving dependencies.
- CommonMark sections start at top-level ATX or Setext headings. Heading-like
  text in fenced code blocks stays in its section. Files with syntax
  errors detected by Tree-sitter use fallback text windows. Empty files
  remain browsable without creating empty chunks.
- Each piece uses at most 400 source tokens. The complete BGE input must fit
  512 tokens including special tokens. Long lines can produce multiple
  chunks on the same line. Line numbers are one-based and inclusive.
  `start_char` and `char_count` use zero-based Unicode code points in the
  original file. SHA-256 covers the unmodified UTF-8 slice.
- The database publishes the source and its chunks in one transaction.
  A failed parse leaves no partial results. Vectors, model revision and the active run pointer are published together after inference succeeds.

## Browser tests

With the app running, run `make e2e`. Set CHROMIUM_PATH to a local Chromium
executable or run `cd frontend && npx playwright install chromium` first.
The browser suite simulates API responses so it never deletes real snapshots.
