# RepoMind · Phase 5

Import public GitHub repositories and browse their Python and Markdown files.
RepoMind pins each snapshot to a commit. It displays source as text without
executing it. Inspect Python symbols and Markdown sections with exact source
locations. Search code and documentation locally using natural language. Ask questions
through the API and get answers with commit-specific source links.

## Try an import

Open the workspace, paste a URL such as `https://github.com/segfault1010/RepoMind`
and choose **Import repository**. The app shows progress while the worker
fetches files. Select a file to view its source or follow the commit link
to see the original snapshot. Removal deletes only the local copy.

Select **Full file** above the source to browse named chunks. Each option
shows its original line range. The token count includes the context that
accompanies the code during embedding.

## Semantic search

Once the badge reads **Ready**, try “join strings with a separator” on
`pallets/markupsafe`. Select a result to open its exact source range. Choose
**Full file** to read surrounding code. Scores measure cosine similarity. Even an unrelated query can return nearest neighbors.

```sh
curl -fsS http://127.0.0.1:8000/api/v1/repos/1/search \
  -H 'Content-Type: application/json' \
  -d '{"query":"database connection settings","top_k":5}'
```

Replace `1` with a local repository ID. Queries must contain 1–512 characters
and fit the 512-token input including the retrieval instruction. `top_k` is
an integer from 1 to 20 and defaults to 5. An empty index returns `[]`.
Missing repositories return 404, unavailable or incompatible indexes 409,
invalid requests 422 and model outages 503.

The worker encodes batches of up to 16 passages with the pinned BGE-small-en-v1.5
ONNX model on CPU. It normalizes the first token's 384-dimensional vector and
stores it in pgvector. Only queries get the BGE retrieval instruction. Search
uses exact cosine distance within the active run, breaking ties by chunk ID.
The scan cost grows with snapshot size. No external inference service is used.

## Ask a repository

For an existing Phase 4 installation, run `make migrate` and restart the app.
Your current index stays usable. Start Ollama and pull the model as described
below. Use a READY repository ID in place of `3`.

```sh
curl -fsS http://127.0.0.1:8000/api/v1/repos/3/chat \
  -H 'Content-Type: application/json' \
  -d '{"question":"How does Markup.join handle each item?"}'
```

Pass the returned `conversation_id` alongside the next `question` to continue.
Questions accept 1–512 characters. The API uses the previous question for
retrieval and up to two completed turns for context. Only one answer can be
in progress per conversation. Chat is API-only in this phase.

For streaming, use `curl -N` with the same request at `/chat/stream`.
Read server-sent events in order. `sources` lists candidate references and
the conversation and message IDs. Append `delta.text` as provisional plain
text. Replace it with `done.answer` and display only `done.citations` as links.
Discard the draft on an `error` event or a disconnect before completion.
Closing the stream cancels generation. History marks unfinished turns
as interrupted, with a four-minute grace period after an abrupt process exit.

The API takes up to five distinct passages from the top 20 search results.
It bounds the system and user prompt to 7,400 UTF-8 bytes, reserving space
for chat formatting and 512 generated tokens in an 8,192-token window.
Only local Ollama receives the prompt. The model gets no tools. Repository
text and history are untrusted. An empty context or the model's insufficient
evidence signal produces an explicit answer without citations. The server
checks citation numbers and constructs GitHub links from the original file,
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
under `.local` (about 134 MB). `make encoder` verifies both SHA-256 checksums.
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
5. Run `make dev` for Next.js, FastAPI and one serial RQ worker and open [RepoMind](http://127.0.0.1:3000).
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

- `make test` runs API tests, Ruff, ESLint, TypeScript and Prettier checks.
- `make build` builds the production frontend.
- Ctrl+C stops the dev servers. Stop the Ollama terminal separately.
- Keep .env, local databases and model files private. Services bind to
  loopback. A GitHub token is optional.

## Backend

Run `make setup` after updating the checkout and `make migrate` after starting
PostgreSQL. Migrations use DATABASE_URL from the root .env or environment.
The initial migration installs pgvector and creates the eight application tables.
The database role needs permission to create the extension on first use.

| Endpoint | Behavior |
| --- | --- |
| GET /health | Process liveness |
| GET /ready | Checks the repository table, vector type and Redis ping. Returns 503 if unavailable. |
| POST /api/v1/repos | JSON body `{"url":"https://github.com/owner/repo"}`. Returns 202 with repository_id and job_id. |
| GET /api/v1/repos/{id}/status | Latest run, file progress, total_chunks, SHA and any failure reason |
| POST /api/v1/repos/{id}/search | Ranked chunks with scores, paths, symbols, inclusive line ranges, text and commit SHA |
| POST /api/v1/repos/{id}/chat | Answer a question with validated citations |
| POST /api/v1/repos/{id}/chat/stream | Stream sources, deltas and a final answer or error |
| GET /api/v1/repos/{id}/conversations | List conversations newest first |
| GET /api/v1/conversations/{id} | Read ordered messages, turn status and citations |
| POST /api/v1/messages/{id}/feedback | Rate a completed answer with integer `rating` of 1 or -1 and optional `comment` up to 2,000 characters |
| GET /api/v1/repos/{id}/tree | Sorted snapshot paths, file IDs, language, line counts and SHA-256 |
| GET /api/v1/repos/{id}/files/{file_id} | Source, metadata and ordered chunks for one file |
| GET /api/v1/repos | Newest first, with limit (1–100, default 50) and offset (default 0) |
| GET /api/v1/repos/{id} | Repository metadata or 404 |
| DELETE /api/v1/repos/{id} | Deletes the repository and associated records. Returns 204 or 404. |

Keep this unauthenticated API on
loopback. Browser access is restricted to localhost and 127.0.0.1 on port 3000.
Use X-Request-ID to match API responses with structured server logs.

Run `make integration` with PostgreSQL and Redis running. The configured role
must be able to create databases. Tests create a uniquely named database,
exercise upgrade, downgrade, schema comparison and repository lifecycle, then
drop only that test database. Ordinary `make test` skips these live database tests.

## Import behavior

- The worker resolves the public default branch, reads Git trees and downloads
  eligible blobs. Truncated trees are traversed directory by directory.
- Imports move through QUEUED, FETCHING, PARSING, EMBEDDING and READY. Progress counts candidates
  checked. Binary, non-UTF-8, generated, dependency and likely sensitive content
  can be skipped. File filtering is heuristic. Only import public code.
- Limit of 1,000 eligible files and 25 MB per snapshot. Individual files over
  500 KB are skipped. Symlinks and submodules are excluded. Only complete
  snapshots are published. Only READY snapshots are searchable.
- GitHub API limits apply, especially because each file requires a request.
  Set GITHUB_TOKEN in the ignored root .env for higher limits if needed,
  then restart the worker. Never include a token in a repository URL.
- Temporary connection and server errors get two retries. For a FAILED import,
  correct the issue or wait for GitHub's rate limit to reset, then retry.
  Duplicate requests are rejected. Remove a fetched copy to reimport.
- Run `make worker` only if starting services individually. Jobs have a
  30-minute queue lifetime and a 30-minute execution limit. A status check
  marks abandoned runs failed after a one-minute grace period.

## Chunk format

- Tree-sitter identifies Python functions, classes, methods, imports and module
  code. Qualified names retain nesting. Small definitions stay whole and
  nested symbols also get their own entries, so source ranges may overlap.
  Large definitions split around child symbols and at statement boundaries.
- CommonMark sections start at top-level ATX or Setext headings. Heading-like
  text in fenced code blocks stays in its section. Files with Python syntax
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
