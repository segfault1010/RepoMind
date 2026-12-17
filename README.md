# RepoMind · Phase 2

Import public GitHub repositories and browse their Python and Markdown files.
RepoMind pins each snapshot to a commit. It displays source as text without
executing it. Parsing, search and AI chat are planned for later phases.

## Try an import

Open the workspace, paste a URL such as `https://github.com/segfault1010/RepoMind`
and choose **Import repository**. The app shows progress while the worker
fetches files. Select a file to view its source or follow the commit link
to see the original snapshot. Removal deletes only the local copy.

## First run

Use Bash, Make, OpenSSL, curl, Python 3, uv and Node 24.24.0 with npm.
With mise installed, run `mise install node@24.24.0`. Make selects that
installation on Linux. Run commands from the repository root.

1. Run `make setup` to generate a private .env if absent and install locked
   Python 3.12 and frontend dependencies.
2. Choose **one** database setup below, then run `make migrate`.
3. Optional for the model smoke check only. Start `make ollama` in a separate terminal unless Ollama is already serving.
4. For that check, run `make model` once to download Qwen2.5-Coder 3B (about 1.9 GB).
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
| GET /api/v1/repos/{id}/status | Latest run, progress, SHA and any failure reason |
| GET /api/v1/repos/{id}/tree | Sorted snapshot paths, file IDs, language, line counts and SHA-256 |
| GET /api/v1/repos/{id}/files/{file_id} | Source and metadata for one file |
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
- Imports move through QUEUED, FETCHING and FETCHED. Progress counts candidates
  checked. Binary, non-UTF-8, generated, dependency and likely sensitive content
  can be skipped. File filtering is heuristic. Only import public code.
- Limit of 1,000 eligible files and 25 MB per snapshot. Individual files over
  500 KB are skipped. Symlinks and submodules are excluded. Only complete
  snapshots are published. A fetched snapshot is not yet a searchable index.
- GitHub API limits apply, especially because each file requires a request.
  Set GITHUB_TOKEN in the ignored root .env for higher limits if needed,
  then restart the worker. Never include a token in a repository URL.
- Temporary connection and server errors get two retries. For a FAILED import,
  correct the issue or wait for GitHub's rate limit to reset, then retry.
  Duplicate requests are rejected. Remove a fetched copy to reimport.
- Run `make worker` only if starting services individually. Jobs have a
  30-minute queue lifetime and a 30-minute execution limit. A status check
  marks abandoned runs failed after a one-minute grace period.

## Browser tests

With the app running, run `make e2e`. Set CHROMIUM_PATH to a local Chromium
executable or run `cd frontend && npx playwright install chromium` first.
The browser suite simulates API responses so it never deletes real snapshots.
