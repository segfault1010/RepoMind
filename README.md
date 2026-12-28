# RepoMind

Find the code behind a question and open the exact lines that support an answer.
Search Python, JavaScript, TypeScript, TSX and Markdown across GitHub
repositories. Each result points to a specific commit, so you can revisit
a citation after a sync.

[**Try Live Demo**](https://getrepomind.pages.dev/demo) ·
[**Open RepoMind**](https://getrepomind.pages.dev/) ·
[Watch the walkthrough (MP4)](https://raw.githubusercontent.com/segfault1010/RepoMind/v1.0.0/docs/media/repomind.mp4) ·
[Local setup](#local-installation) · [API reference](docs/guide.md#backend) ·
[Release notes](docs/release.md)

**Explore without signing in.** Choose Requests, Flask or Click in the
[read-only demo](https://getrepomind.pages.dev/demo). Run the sample search,
open the dependency graph or ask AI a question and follow a citation back
to the code. These are pinned public snapshots. RepoMind does not save
guest conversations. Cloudflare processes queries and free AI limits apply.

**Import your own repository.** Sign in with GitHub, paste a repository URL
and select **Import repository**. For private repositories, use **Manage
GitHub access** to grant access to selected repositories. Cloudflare stores
imported code and chats, and Workers AI processes source excerpts and queries.
See [cloud limits](cloud/README.md) or [set up GitHub sign-in locally](docs/github.md).

**Automatic sync.** Use **Manage GitHub access** to install RepoMind on
each repository you want to sync, including public ones. Once imported,
pushes to the default branch update the cloud snapshot even after you
sign out or close the app. Remove the snapshot to stop syncing it. Free
usage limits and queue depth can delay updates. If a temporary quota pauses
sync, RepoMind shows when it can retry and checks every 15 minutes.
[See recovery behavior and exceptions](cloud/README.md#quota-recovery).

**Free tier.** Sign in and open **Free tier** beside your username to see
estimated daily balances and your local reset time. The panel separates
your repository slots from shared storage and daily allowances.
[How usage is measured](cloud/README.md#usage-indicator)

Keep secrets out of prompts.

![RepoMind search opens the implementation of add_one](docs/media/search.png)

| Local dashboard | Public explorer |
| --- | --- |
| ![Imported sample project](docs/media/dashboard.png) | ![Three pinned Python packages](docs/media/public.png) |

## What you can do

- Browse files in a read-only editor. Jump to an arrow function, class method, interface or Markdown section.
- Search by symbol, natural language or both. Compare five ranking modes and filter by file or language.
- Stream a local answer, inspect its [source citations](docs/media/citation.png), rate it and reopen the conversation.
- Open a repository summary and jump to the most imported files. Choose graph-assisted search or chat to follow local imports.
- [Explore dependencies](docs/guide.md#dependency-graph), trace reverse imports and estimate which files a change could affect.
- Sync the default branch while the previous snapshot stays searchable.
- Sign in with GitHub, synchronize on push, summarize pull requests and schedule deletion of indexed data.

## Architecture

```mermaid
flowchart LR
  UI[Next.js and Monaco] -->|HTTP and SSE| API[FastAPI]
  API -->|enqueue| Q[Redis and RQ]
  Q --> W[Python worker]
  W -->|commit and blobs| GH[GitHub]
  W -->|Tree-sitter and BGE| DB[(PostgreSQL and pgvector)]
  API <-->|search and history| DB
  API <-->|local generation| L[Ollama]
```

The local stack uses React and TypeScript, Python 3.12, SQLAlchemy, Alembic
and ONNX Runtime. See the [database schema and deployment diagram](docs/architecture.md)
and [workspace guide](docs/guide.md) for the data flow and API examples.

## Local installation

Install Git, Bash, Make, curl, OpenSSL, Python 3, uv, Node.js 24.24.0 with
npm, Docker Compose and Ollama. The [native Arch Linux setup](docs/guide.md#native-fallback-on-arch-linux)
can replace Docker. Run from the checkout root.

```sh
git clone https://github.com/segfault1010/RepoMind.git
cd RepoMind
make setup
make infra
make migrate
```

Start `make ollama` in another terminal if Ollama is not already running.
Then download the chat model once and start the app.

```sh
make model
make dev
```

Open [the dashboard](http://127.0.0.1:3000) and import
`https://github.com/pypa/sampleproject`. Once **Ready**, search for
“Which function adds one to a number?” and select **add_one**. Run
`make smoke` in another terminal to check all services. Ctrl+C stops
the application. Run `docker compose down` to stop the containers.

### Configuration

`make setup` creates a private root `.env` if absent. Keep it out of Git.
`POSTGRES_PASSWORD` and the password in `DATABASE_URL` must agree.
`REDIS_URL` selects the queue. Set `GITHUB_TOKEN` only if you need higher
GitHub limits in public-only mode, then restart the worker. See the
[GitHub App setup](docs/github.md) for account-specific access. The app pins its encoder, vector
size and local Qwen model in code. Ollama must listen on 127.0.0.1 port
11434. Allow about 225 MB for encoder files and 1.9 GB for Qwen.

### Developer commands

| Command | Purpose |
| --- | --- |
| `make test` | Backend and frontend unit tests, lint, types and formatting |
| `make integration` | Database round trips and API tests with PostgreSQL and Redis |
| `make e2e` | Desktop and mobile Playwright tests against a running app |
| `make train-embeddings` | Mine hard negatives and train a query projection on CPU |
| `make benchmark-embeddings` | Train and compare BGE, Jina Code and the adapted encoder on held-out repositories |
| `make worker` | Add one consumer for the high and normal indexing queues |
| `make benchmark-workers` | Measure concurrent indexing and kill a disposable worker during embedding |
| `make monitor` | Start local Prometheus and Grafana with two provisioned dashboards |
| `make benchmark-graph` | Compare hybrid and graph retrieval, then generate paired multi-file answers with local Qwen |
| `make benchmark` | Compare five retrieval configurations on pinned packages |
| `make local-build` | Build only the local Next.js app |
| `make export` | Generate public indexes in a disposable database |
| `make build` | Build both apps, including export, and bundle the Worker locally |
| `make preview` | Rebuild and check the public site and Worker without publishing |
| `make deploy` | Test and publish the cloud workspace with authenticated Wrangler |

Integration, export and the database benchmarks require a role that can
create databases. The embedding experiment runs offline after its first
download and needs no database server or Ollama. For browser checks, run `cd frontend && npx playwright install chromium`
in a separate shell or set `CHROMIUM_PATH` to your Chromium executable.
See [troubleshooting](docs/architecture.md#troubleshooting) and the
[release checks](evaluation/reliability.md).

## Indexing and retrieval

`make dev` starts one consumer. Run `make worker` in another terminal for
parallel indexing. See [worker operations and measurements](evaluation/workers.md)
for priority requests, capacity limits, recovery and dashboard setup.

The worker pins a commit, filters the tree and splits source code by syntax
and Markdown by heading. BGE encodes each passage into 384 dimensions. A sync
reuses compatible vectors and publishes the new snapshot atomically.
[Chunk boundaries](docs/guide.md#chunk-format) and
[reuse rules](docs/guide.md#sync-an-indexed-repository) determine what changes.

Semantic search ranks chunks by cosine similarity. Hybrid search fuses
keyword and semantic results by reciprocal rank. An optional cross-encoder
reranks candidates. [Local chat](docs/guide.md#ask-a-repository) sends up to
five retrieved passages to Qwen2.5-Coder 3B and validates reference numbers
before linking to the source. Check the lines yourself before trusting a claim.

To upgrade, stop the app and worker. With PostgreSQL running, run
`make setup`, `make migrate` and `make dev`. Existing ready snapshots build
their dependency graph on first use. If upgrading from v1.0.0, choose
**Sync** to include the new source languages even at the same commit. See [supported extensions and
examples](docs/guide.md#supported-languages).

## Evaluation

The [custom embedding experiment](evaluation/embeddings.md) includes a
reproducible training recipe, held-out retrieval results and CPU latency
measurements. All three encoders reached 78% Hit@5 on 50 answerable
questions. BGE remains the default because it was smaller and faster.

See the [graph-assisted retrieval comparison](evaluation/graph.md) for paired
search results, citation coverage and multi-file answer reviews.

The [multilingual retrieval checks](evaluation/multilingual/README.md)
cover mixed-language imports, symbol search and source lines. They run
with `make integration` and are separate from the Python benchmark below.

The [60 annotated questions](evaluation/questions.jsonl) cover Flask,
Requests and Click. We selected the default on 40 development questions
and measured it on 20 held-out questions. A hit requires a marked line
in the correct file within five results.

| Held-out retrieval | Hit@5 | Recall@5 | p95 |
| --- | ---: | ---: | ---: |
| AST semantic (default) | 76.5% | 70.6% | 11.9 ms |
| Hybrid | 64.7% | 64.7% | 27.7 ms |
| Hybrid with reranking | 70.6% | 67.6% | 735.0 ms |

The default found evidence for 13 of 17 answerable held-out questions,
one short of the 80% target. Only five received accepted cited answers.
Retrieval timing excludes generation. Read the [evaluation and raw results](evaluation/README.md)
and [incremental sync measurements](docs/guide.md#small-change-benchmark).

## Public deployment

The [cloud workspace](cloud/README.md) runs GitHub sign-in, imports, search and chat on Cloudflare.

For GitHub sign-in and user imports, see the [full server deployment](deploy/README.md).

The sample explorer remains available as a [local preview](docs/guide.md#public-demo).

## Limitations and next steps

The unauthenticated local service belongs on loopback. Import limits are
1,000 eligible files, 25 MB per snapshot and 500 KB per file. Filtering
can miss sensitive content. Archived snapshots consume disk space until
repository removal. Exact vector scans grow with the index. Models can
omit citations or misinterpret evidence. The graph shows static local imports.
Dynamic imports, runtime calls and build-tool aliases can be missing.

## License and attribution

This repository does not specify a license for RepoMind’s own code.
The local demo export includes license notices for Flask, Requests and Click.
The walkthrough uses [PyPA sampleproject](https://github.com/pypa/sampleproject).
Third-party code and models remain subject to their respective terms.
