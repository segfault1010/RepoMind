# Phase 11 release checks

## Retrieval on the same pinned snapshots

The [60 questions](questions.jsonl) cover Flask, Requests and Click. For the
50 answerable questions, a hit means that a top-five result contains an
annotated line in the correct file. Recall counts the fraction of expected
lines found per question. MRR uses the first hit within five results. The
ten unanswerable questions contribute to timing only. These are descriptive
measurements across both splits, separate from the Phase 8 model selection.

| Search path | Hit@5 | Recall@5 | MRR@5 | Median | p95 |
|---|---:|---:|---:|---:|---:|
| Local BGE and pgvector | 78% | 74% | 0.595 | 12.1 ms | 15.1 ms |
| Hosted site, browser MiniSearch | 26% | 24% | 0.225 | 4.0 ms | 668.1 ms |
| Hosted site, browser MiniSearch and BGE with RRF | 62% | 57% | 0.500 | 37.0 ms | 776.6 ms |

The local run used the application retrieval function and a warm encoder.
Chromium opened the deployed HTTPS routes in a fresh profile. Each repository
used its own production search worker. Keyword and hybrid times run from the
same request to the respective result, including index and model loading.
Browser startup to the file picker was 990 ms for Flask, 1,336 ms for Requests
and 684 ms for Click. The first keyword result took 996 ms and the first
hybrid result took 35.36 seconds. The browser downloaded BGE once across
all three repositories. A warm median hides the cost of that first download.
Use keyword search for immediate results and enable semantic matching when
the extra recall justifies the download. No hosted generation was used here.

## Resource profile

Linux process measurements include the Python application and native encoder
threads. They exclude the separate PostgreSQL and Redis processes. Peak
resident memory across indexing and search was 1,120 MiB. All 60 local
queries together took 0.723 seconds of wall time and 2.67 CPU seconds.

| Index | Chunks | Wall seconds | CPU seconds |
|---|---:|---:|---:|
| Flask | 976 | 53.39 | 210.52 |
| Requests | 673 | 35.64 | 141.32 |
| Click | 1,196 | 76.08 | 301.31 |

In three paired trials on the 24-file change fixture, the median full rebuild
took 471.9 ms and the median incremental update took 44.2 ms (10.68× faster).
Each update reused 95 vectors, embedded one change and matched a full rebuild
within the benchmark tolerance. The fixture uses a simulated GitHub transport.
Production timings vary with hardware, network, cache state and change size.

## Reproduction

Run `make profile` with PostgreSQL, pinned models and Playwright Chromium
available. Set `CHROMIUM_PATH` for a system browser. The local and browser
reports go to `.local/local-profile.json` and `.local/browser-profile.json`.
The sync benchmark prints the paired trials. The public benchmark defaults
to the deployed worker and checks the commit SHA of every question.
Override `PUBLIC_URL` for a matching preview. Use a fresh browser context to
verify cross-repository reuse. Disabled browser storage can prevent caching.

## Reliability and release

- `make coverage` creates disposable databases, exercises migration upgrades,
  downgrades and schema checks, and enforces 80% application line coverage.
  The release run measured 96%. The worker entry point runs in a different
  process during startup tests. Error and race branches account for most
  remaining uncovered lines. Use `REPOMIND_LIVE_CHAT=1` with local Qwen
  running to include the real chat test.
- `make ci-local` expects a built local app, migrated database, dedicated Redis
  instance and free ports 3000 and 8000. It starts the API, worker and
  production frontend, verifies readiness and proxy access, runs desktop and
  mobile tests and stops its processes. Set `REPOMIND_LIVE_IMPORT=1` only
  with an empty disposable database to import pypa/sampleproject through
  GitHub and RQ, verify search and lazy Monaco loading, then remove that import.
- `make public-export`, `make public-build` and `make preview` check the
  allowlisted data, source maps, asset sizes, Worker stream, mocked quota
  and outage handling, model download failure, cached search and navigation.
  The largest release asset is the 21,596,019-byte ONNX WebAssembly runtime.
  Repository data files have a separate 10 MiB ceiling. The no-referrer
  policy on the model workers prevents rejected model requests from the
  public origin. Live browser inference stays opt-in.
- [GitHub Actions](../.github/workflows/verify.yml) checks pushes and pull
  requests with mocked generation, local pinned encoders and disposable
  services. The preview artifact includes a bundled Worker and static site.
  A successful main push packages those same files with a SHA-256 checksum.
  Automatic Cloudflare publication uses repository secrets
  `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` only on main.
  Without them, verify the downloaded archive with
  `sha256sum -c repomind.tar.gz.sha256`, extract into an empty directory,
  and run `npx wrangler@4.176.1 deploy --config wrangler.jsonc` there
  with an authenticated Workers Free account. No deployment credentials
  are required for verification or packaging.
