# How RepoMind keeps search and citations consistent

## Local data model

A repository has one active snapshot at most. A new indexing run can fail
without invalidating that snapshot. Reads follow the active pointer, while
historical citations follow a chunk ID. The [SQLAlchemy models](../backend/app/models.py)
and [Alembic migrations](../backend/migrations/versions) define the schema.

```mermaid
erDiagram
    repositories ||--o{ indexing_runs : owns
    repositories |o--o| indexing_runs : selects
    indexing_runs ||--o{ files : contains
    files ||--o{ code_chunks : contains
    files ||--o{ dependencies : imports
    files ||--o{ dependencies : imported_by
    repositories ||--o{ conversations : scopes
    conversations ||--o{ messages : orders
    messages ||--o{ citations : includes
    code_chunks ||--o{ citations : supports
    messages ||--o{ feedback : receives
```

| Table | Key data and constraints |
| --- | --- |
| push_receipts | One-day digest of a signed push, committed with pending sync flags |
| repositories | Account-scoped owner/name and URL, immutable GitHub ID, visibility, pending sync flag and expiration. The composite foreign key checks that the active run belongs to this repository. |
| indexing_runs | Commit, state, file and chunk counts, parser and model versions, change summary, errors and timestamps |
| files | Run ID, path, language, original source and digest |
| dependencies | Unique source and target file pair with cascading deletion and a reverse index on the target |
| code_chunks | File ID, symbol, inclusive lines, character offsets, token count, search terms and a 384-dimensional vector |
| conversations | Repository ID and title |
| messages | Conversation ID, role, status, text and generation metadata |
| citations | Message ID, chunk ID, source number, commit, path and inclusive lines |
| feedback | Message ID, rating of +1 or −1 and optional comment |

## From import to citation

1. FastAPI checks [workspace access](github.md), creates an indexing run and queues its ID. RQ resolves the
   default branch and fetches eligible blobs from that commit. A manual sync
   compares Git blob IDs and file hashes to identify reusable content.
2. [Language adapters](../backend/app/parsers.py) select a Tree-sitter grammar
   for Python, JavaScript, TypeScript or TSX. CommonMark separates Markdown
   sections. A chunk carries path and symbol context within a 512-token
   encoder budget. See [splitting rules](guide.md#chunk-format).
3. The worker copies compatible chunks and encodes new inputs with BGE.
   Moving a definition to another path changes its context. A parser or
   model version change forces a rebuild. Only after all chunks have
   vectors can the worker publish the run. See [sync](guide.md#sync-an-indexed-repository).
4. Queries run against one published run. Local semantic retrieval uses
   exact cosine distance. In hybrid mode each keyword or vector list contributes
   `1 / (60 + rank)` per entry, with ranks starting at one. Duplicate
   overlaps are suppressed. [Ranking details](guide.md#repository-search)
   explain the optional MiniLM reranker and graph expansion. Graph mode
   follows local imports in both directions from the best hybrid hit.
5. Chat takes up to five passages from eight ranked results. Ollama
   receives numbered evidence and bounded history. The API streams
   provisional text, then checks reference numbers and saves citations.
   A user can open a cited chunk even after its file disappears upstream.
   Deleting the repository cascades through snapshots and chat history.

## Static dependencies

The [resolver](../backend/app/dependencies.py) reads Tree-sitter nodes
without executing code. It resolves imports only against the indexed
paths in one snapshot and stores each directed pair once.

- Python absolute names use the repository root and then `src/`. Relative
  names use the importing package. A from-import looks for a matching
  submodule first and falls back to its containing module for attributes.
  Packages can resolve to `__init__.py`.
- JavaScript, TypeScript and TSX support relative string literals in
  ES imports, re-exports, CommonJS `require` calls and TypeScript import
  assignments. Resolution checks exact paths, TypeScript equivalents
  for compiled extensions, extension candidates and directory indexes.
- Markdown files contribute no outgoing imports. External packages, path aliases,
  dynamic imports and runtime call graphs are outside the analysis.
  Conditional and type-only imports count as static references. Ambiguous
  package layouts or shadowed names can produce false matches.

New imports and syncs resolve the entire file set before publication.
An unchanged importer may gain or lose a target when another file changes.
Vector reuse remains independent. Migration 0007 marks older graphs as
unbuilt. The first graph read locks the run and fills the edges in one
transaction. A ready flag distinguishes an empty graph from an unbuilt one.

The API uses iterative Kosaraju traversal to identify strongly connected
components, retaining multi-file components and self-loops. Walking reverse
edges with a visited set gives the potential impact. Both traversals take
linear time in files plus edges before sorting results. See the
[graph API and controls](guide.md#dependency-graph).

## Public deployment

```mermaid
flowchart TD
    P[Pinned package archives] --> E[Disposable PostgreSQL export]
    E --> S[Static Next.js site and index shards]
    S --> B[Browser]
    B --> K[MiniSearch and optional BGE]
    K --> B
    B -->|question and excerpt IDs| W[Cloudflare Worker]
    W -->|resolve IDs| S
    W <-->|prompt and stream| A[Workers AI]
    W -->|validated references| B
    B -->|optional after outage| Q[Browser Qwen]
```

The export verifies package files and notices. It never selects local
workspace rows. IndexedDB can cache indexes and recent answers on the
device. Browser and server rankings differ, so compare them using the
[separate browser measurements](../evaluation/reliability.md).

The [local API](guide.md#backend) and the public endpoint have different
contracts. The hosted Worker accepts `POST /api/chat` with JSON such as
`{"repository":"flask","question":"What does this excerpt define?","source_ids":[0]}`.
Use `flask`, `click` or `requests`, a nonblank question up to 1,000
characters and one to six distinct zero-based excerpt IDs from that index.
Read newline-delimited JSON. Append `delta` values until a final `text`
and `refs` record arrives. Discard incomplete output on `error`.
The Worker retrieves the excerpts from static assets and limits requests
to six per minute per client IP at each location. A quota error or outage
leaves browser search available. The [public guide](guide.md#public-demo)
covers model downloads and the opt-in fallback.

## Troubleshooting

| Symptom | Check and recovery |
| --- | --- |
| API starts but readiness fails | Inspect `curl -sS http://127.0.0.1:8000/ready`. Start PostgreSQL and Redis, check the root environment URLs and run `make migrate`. |
| Import stays queued | Confirm the worker logs show `Listening on repomind-imports` and the API and worker share a Redis URL. Run `make worker` to add a consumer. Check [capacity and heartbeats](../evaluation/workers.md). |
| GitHub refuses an import | Check the public URL and rate limit. Wait for reset or configure the optional token and restart the worker. Retry the failed import. |
| Search returns 409 | Check the run status. Wait for indexing or sync the repository to rebuild an incompatible index. |
| Chat returns 502 or 503 | For rejected citations inspect the search results directly. For a model outage check `ollama list`, start Ollama and run `make model`. |
| Browser executable missing | Install Chromium with the project's Playwright version or set `CHROMIUM_PATH` to an installed executable. |
| Public build cannot create a database | Use a local development role with database creation rights and pgvector installed. For local UI work alone run `make local-build`. |
