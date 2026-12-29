# RepoMind v1.0.0

22 December 2026 · [RepoMind](https://getrepomind.pages.dev/) ·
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
and publishes the [cloud workspace](../cloud/README.md) with Wrangler credentials.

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

## 24 December 2026 follow-up after Phase 18

The original explorer served only Flask, Requests and Click. Cloudflare returned error 5028 for
the retired Llama 3.2 model. The Worker now uses Llama 3.3 70B. A Chromium
run against the rebuilt preview exercised a real Workers AI response,
opened a Flask citation after reload and verified search during simulated
quota and inference failures. The regular CI suite mocks hosted generation.
Run the [live checks](guide.md#build-and-verify-the-public-site) before release.

The local production run passed 161 backend tests with 95% line coverage
including live Qwen, two frontend unit tests, eight Worker tests and 32
desktop and mobile Chromium cases. A disposable workspace imported a live
GitHub project, opened search results and deleted the snapshot. The
two-account test used a simulated GitHub provider. Real private GitHub App
authorization, a separate physical device, WebGPU and billing settings
remain unverified.

The npm and uv advisory checks found no known vulnerabilities. The review
pinned GitHub Actions to immutable commits. Remaining Semgrep findings
covered Git blob ID compatibility and a test counting two rows. Bandit
flagged locally generated test XML, assertions and benchmark helpers.
The secret scan found only placeholders, test markers, revisions and
checksums. These checks cannot rule out every vulnerability.

The [original evaluation](../evaluation/README.md) remains the evidence
for model quality. Held-out Hit@5 was 76.5% against an 80% goal. Development
citation precision was 68.4% against 90%. Only 12 of 50 answerable questions
produced accepted cited answers with local Qwen. These scores do not
measure the replacement hosted model.

## Frontend redesign verification

The five UI milestones cover the guided demo, saved repositories, code
search, chat and repository insights. See the [workspace guide](guide.md)
for the revised navigation. No database migration is needed.

The release checks use local production builds. The guest preview runs the
repository's sample search code with pinned files, a simulated session and
stubbed hosted AI. The first suggested keyword search opens `Session.request`
in `src/requests/sessions.py` without calling a model. Browser checks cover
Chromium at 375 pixels, WebKit at 768 and Firefox at 1366. The local suite
covers desktop and phone layouts in Chromium. Database integration also
passed with the optional live local Qwen test enabled.

Live GitHub authorization, a new private repository import, hosted AI
responses and optional browser model downloads were not verified in this
redesign. No first-time user study, physical device test or full accessibility
audit was performed. Browser assertions verify that the actions work, but
cannot establish how easily a new user discovers them.
