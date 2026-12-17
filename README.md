# RepoMind · Phase 1

A local development workspace for codebase search and question answering.
The current screen checks the Next.js → FastAPI connection every ten seconds.
Repository ingestion and AI chat are planned for subsequent phases.

## First run

Use Bash, Make, OpenSSL, curl, Python 3, uv and Node 24.24.0 with npm.
With mise installed, run `mise install node@24.24.0`. Make selects that
installation on Linux. Run commands from the repository root.

1. Run `make setup` to generate a private .env if absent and install locked
   Python 3.12 and frontend dependencies.
2. Choose **one** database setup below, then run `make migrate`.
3. Start `make ollama` in a separate terminal unless Ollama is already serving.
4. Run `make model` once to download Qwen2.5-Coder 3B (about 1.9 GB).
5. Run `make dev` and open [RepoMind](http://127.0.0.1:3000).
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
  loopback. No GitHub token or paid inference key is needed in Phase 0.

## Phase 1 backend

Run `make setup` after updating the checkout and `make migrate` after starting
PostgreSQL. Migrations use DATABASE_URL from the root .env or environment.
The initial migration installs pgvector and creates the eight application tables.
The database role needs permission to create the extension on first use.

| Endpoint | Behavior |
| --- | --- |
| GET /health | Process liveness |
| GET /ready | Checks the repository table, vector type and Redis ping. Returns 503 if unavailable. |
| GET /api/v1/repos | Newest first, with limit (1–100, default 50) and offset (default 0) |
| GET /api/v1/repos/{id} | Repository metadata or 404 |
| DELETE /api/v1/repos/{id} | Deletes the repository and associated records. Returns 204 or 404. |

Repository creation is an internal transaction helper until the Phase 2 import
endpoint is added. The list starts empty. Keep this unauthenticated API on
loopback. Browser access is restricted to localhost and 127.0.0.1 on port 3000.
Use X-Request-ID to match API responses with structured server logs.

Run `make integration` with PostgreSQL and Redis running. The configured role
must be able to create databases. Tests create a uniquely named database,
exercise upgrade, downgrade, schema comparison and repository lifecycle, then
drop only that test database. Ordinary `make test` skips this live database test.
