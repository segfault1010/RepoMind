# RepoMind v1.0.0

22 December 2026 · [Public explorer](https://repomind.repomind-labs.workers.dev/) ·
[Captioned walkthrough, 2 min 13 sec](media/repomind.mp4) ·
[Install locally](../README.md#local-installation)

## What ships

- A local Python and Markdown workspace with commit-pinned imports, background indexing, incremental sync and historical citations.
- Keyword, semantic, hybrid and reranked search, plus local streaming Q&A with source links, feedback and conversation history.
- A public browser explorer for Flask, Requests and Click, with optional browser models and hosted generation.
- A [reproducible evaluation](../evaluation/README.md), [performance measurements](../evaluation/reliability.md) and release checks for the local and public builds.

## Changes since v1.0.0-rc1

The API and both package manifests now report 1.0.0. The new
[architecture notes](architecture.md), [API and workspace guide](guide.md)
and recorded walkthrough cover installation through citation verification.
The release workflow builds the Worker alongside the two web apps and tests
the resulting static files before packaging.

No database migration or model change is required from the release
candidate. Stop the development servers, check out the tag, run `make setup`
and restart with `make dev`. Existing snapshots and conversations remain
in PostgreSQL. Earlier installations should follow the
[upgrade instructions](guide.md#upgrade-from-phase-2-or-3).

**Build command change.** Use `make local-build` for the previous
frontend-only build. `make build` now also exports the pinned packages
using a temporary database and performs a Wrangler dry run.
`make export` runs just the data export. `make deploy` rebuilds, tests
and publishes the public site with Wrangler credentials. It requires the
[public deployment prerequisites](guide.md#build-and-verify-the-public-site).

## Verification and limits

The release checks exercised native PostgreSQL with pgvector, Redis, a
live GitHub import, local Qwen, desktop and mobile Chromium layouts,
production builds and the public demo. The clean installation reused
checksum-verified encoder files. The backend suite passed 114 tests
with 96% line coverage. Two frontend stream tests, eight Worker tests and
20 Playwright cases passed. The hosted test exercised a real answer and
simulated quota and model failures. No manual production deployment was
performed during local verification.

This pass did not repeat the full evaluation, Docker startup, optional
browser model downloads, physical second-device testing or WebGPU checks.
The [published measurements](../evaluation/README.md) use the original
pinned inputs. Local Qwen produced accepted cited answers for only 12 of
50 answerable questions across both splits. Review the source before
using generated claims. The v1.0.0 API had no authentication. Keep that version on
loopback and import only public code. Newer versions support [GitHub App sign-in](github.md).

## Résumé bullets

- Built a code search and Q&A workspace with FastAPI, Next.js, Tree-sitter and pgvector, preserving commit-specific citations across repository updates.
- Evaluated five retrieval configurations on 60 annotated questions across three Python projects. Default semantic search achieved 76.5% Hit@5 and 11.9 ms p95 retrieval latency on the held-out split.
- Implemented incremental indexing that reused 95 of 96 vectors in a controlled one-function edit, reducing median worker time from 519 ms to 42 ms across three trials.
