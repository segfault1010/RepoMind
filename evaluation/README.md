# Evaluating RepoMind

See also the [custom embedding experiment](embeddings.md) and the [graph-assisted retrieval comparison](graph.md).

This benchmark measures retrieval across the Python implementations of Flask, Requests and Click. It also measures the answers produced by one local model with the selected retrieval mode. The [question set](questions.jsonl) has 40 development and 20 held-out questions. Each split covers all three repositories and all six categories.

## Results

**AST semantic search (C) is the default for search and chat.** It covered at least one marked line for 26 of 33 answerable development questions. Reranking reached 27, but took 756.2 ms at p95 against a 95.5 ms limit. Fixed semantic search tied C on development hits while covering fewer required lines and ranking the first hit lower on average.

On held-out questions, C got 13 of 17 hits (76.5%). It missed the proposed 80% hit target by one question and met the 500 ms retrieval target at 11.9 ms p95. Each held-out hit moves this estimate by 5.9 percentage points. These samples do not establish a general ranking of retrieval methods.

![Hit rate and retrieval latency across five configurations and two splits](results/quality.svg)

| Split | Configuration | Recall@5 | Hit@5 | MRR@5 | p50 ms | p95 ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| dev | A | 25.8% | 30.3% | 0.202 | 10.1 | 15.5 |
| dev | B | 72.7% | 78.8% | 0.457 | 8.5 | 11.4 |
| dev | C | 75.8% | 78.8% | 0.611 | 8.9 | 10.3 |
| dev | D | 66.7% | 72.7% | 0.567 | 24.7 | 47.7 |
| dev | E | 77.3% | 81.8% | 0.567 | 690.5 | 756.2 |
| test | A | 41.2% | 41.2% | 0.314 | 9.0 | 13.7 |
| test | B | 55.9% | 58.8% | 0.425 | 12.7 | 13.9 |
| test | C | 70.6% | 76.5% | 0.565 | 9.4 | 11.9 |
| test | D | 64.7% | 64.7% | 0.495 | 21.0 | 27.7 |
| test | E | 67.6% | 70.6% | 0.522 | 686.7 | 735.0 |

### Answer quality

**Only 12 of 50 answerable questions produced an accepted cited answer.** All 36 rejected drafts lacked citation markers. Two more answerable questions received an abstention. The validator correctly withheld the uncited drafts. This is a major limitation of this model and prompt. Search results remain available even when generation fails.

| Split | Accepted / answerable | Rejected | Correct abstentions / unknowns | Supported citations | Mean score / 2 | Generation p50 / p95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Development | 7 / 33 | 24 | 7 / 7 | 13 / 19 (68.4%) | 0.575 | 21.1 / 32.1 s |
| Held out | 5 / 17 | 12 | 3 / 3 | 5 / 5 (100%) | 0.700 | 17.4 / 26.5 s |

The proposed 90% citation precision target was missed on development and reached on only five held-out citations. **Five supported citations do not imply five fully correct answers.** For example, question 37 correctly cites the exception but misidentifies the module. The source review counts a passage once if it directly supports a material claim, and penalizes omissions and erroneous extra claims in the answer score. Only three held-out answers to answerable questions received full credit. See the [raw drafts and citations](results/answers.jsonl), [review decisions](results/review.json) and [scores](results/scores.json). Drafts are model output and may contain errors.

### Indexing and memory

| Package | Files | Fixed chunks | AST chunks | Fixed files/s | AST files/s | Fixed chunks/s | AST chunks/s |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Flask | 24 | 248 | 976 | 1.29 | 0.47 | 13.28 | 19.06 |
| Requests | 19 | 162 | 673 | 1.59 | 0.59 | 13.52 | 20.90 |
| Click | 17 | 308 | 1196 | 0.72 | 0.24 | 13.03 | 16.89 |

The runner peaked at 1,871 MiB RSS. The AST indexes contain many small definitions and imports, which increases total indexing time despite higher chunk throughput. [Raw measurements](results/results.json) include elapsed seconds per index. Local application checks overlapped part of answer generation, so those times include some CPU contention.

### Where retrieval failed

These examples refer to the question IDs and [development](results/dev.jsonl) or [held-out](results/test.jsonl) results for C.

| ID | What the top five missed |
| --- | --- |
| 8 | The two Flask template signal imports ranked highly. Neither shows emission order around the render call in `templating.py:129`. |
| 29 | Requests retrieved `Session.mount`, which orders URL prefixes, but missed the case-insensitive lookup in `get_adapter`. Registration and selection answer different parts of the question. |
| 32 | The retrieved `Session.send` chunk ended at line 790. The call to the response hook is on line 791. The separate hook definition cannot establish the order of operations. |
| 51 | Click returned `Group.list_commands` starting at line 2388. The requested dictionary lookup ends two lines earlier. Listing names does not demonstrate lookup by name. |
| 52 | Click retrieved the context decorator and overload signatures. The thread-local stack access occurs in the concrete implementation at line 36. This earns half recall. |
| 14 | Flask returned the registration delegate and the start of `Blueprint.register`, through line 309. The assignment to the application registry is later at line 319. |
| 45 | Click returned both ANSI helpers but missed their use in `echo`. The helpers explain the mechanism, illustrating how a strict line label can penalize useful evidence. |

Adjacent chunks and overloads are candidates for future evaluation. No changes were tuned on the held-out examples.

## Reproduce the run

Complete the [local setup](../README.md), start PostgreSQL with pgvector, and serve `qwen2.5-coder:3b` with Ollama. The database role needs permission to create databases, as for integration tests. From the repository root on Linux run

```sh
make benchmark
```

The first run needs network access for public GitHub archives and any missing encoder files. The runner checks the ZIP commit and hashes the sorted source map. A mismatched archive fails validation. Move the affected `.local/<commit>.zip` aside before retrying. The benchmark reads UTF-8 text directly from the archives without executing it. It builds both indexes in a new disposable database and drops that database on exit. No application imports, API server, Redis worker or paid services are required.

Outputs go to `.local/evaluation/`. Compare them with the [published run](results/). Each split's JSONL records the top five spans as path, first line and last line, plus elapsed milliseconds and reranker time. The summary includes indexing speeds and the Python process's peak resident memory. The SVG compares quality and latency. The answers file contains text, status, generation time and cited spans by source number. Wait for the process to finish before grading. Later runs overwrite local outputs.

## Corpus and labels

| Repository | Pinned source | Python files |
| --- | --- | ---: |
| Flask | [49943b5](https://github.com/pallets/flask/tree/49943b5a94413a530761350f04e896f76e8d620e/src/flask) | 24 |
| Requests | [76dfda3](https://github.com/psf/requests/tree/76dfda3dbbe33933fa68700320ad889a3b97aa6a/src/requests) | 19 |
| Click | [656c391](https://github.com/pallets/click/tree/656c391b60c93f2cb052967f7e9c66a8d678900d/src/click) | 17 |

Only `src/<package>/**/*.py` is in scope, including direct children. Tests, examples and documentation could change rankings in full imports. There are 10 exact names, 15 behavior questions, 10 architecture questions, 10 multi-file questions, 5 configuration/error questions and 10 requests for unavailable information. A bare name asks for the definition. I checked the reference facts against the pinned source. The runner verifies that each marked line lies inside the expected qualified symbol. The labels and reviews are agent-authored and have no independent human validation.

## Protocol

Each repository is searched independently. A and B use the fallback splitter with a 400-token ceiling, preferring complete lines and omitting AST names. C through E use the production Tree-sitter splitter. All configurations build BGE vectors so even the keyword baseline uses the same searchable-row eligibility. Indexing time covers chunking, embedding, database writes and publication, excluding download and evidence validation. The fixed-window throughput is shared by A and B.

Each query runs once per configuration in A–E order. The runner requests eight hits as chat does. Recall@5 is the fraction of marked evidence lines covered by the first five spans, averaged over answerable questions. Hit@5 requires at least one covered line. MRR@5 averages the reciprocal of the first relevant rank, assigning zero on a miss. Repeated spans cannot earn duplicate credit. Query latency includes retrieval, model inference and SQL, including first use, across all questions. HTTP, repository status checks and generation are excluded. Percentiles use linear interpolation.

A and B are baselines. Production retains AST symbol browsing. Among C, D and E, maximize development Hit@5 and break ties in that order. E qualifies only if it beats D on development Hit@5 and its p95 is at most twice D's. Freeze the choice before the test split. Generate one answer per question with the winning mode, no history, the production prompt, up to five sources, and final citation validation. Generation latency measures the model stream and validation separately. Abstention accuracy counts explicit abstentions on the ten unanswerable prompts. A malformed answer gets no credit.

## Source review rubric

Read each accepted answer against the pinned lines in its citations. Count a distinct cited source once per answer. Mark it supported only when the passage substantiates the claim attributed to it. A matching filename or a valid number alone earns no credit. An alternative passage can support a claim even if it misses the retrieval anchor. Report supported citations divided by all accepted citations. Abstentions and rejected outputs have no citations and are scored separately.

- **2** — Correct and complete, with all material claims supported, or an appropriate abstention.
- **1** — Some correct, grounded content but an incomplete explanation or unsupported detail.
- **0** — Wrong, unsupported, invalid, an unnecessary abstention, or a substantive answer to an unanswerable question.

To review a new run, create `review.json` beside its answers using the [published review](results/review.json) as a schema. Set `answers_sha256` to the digest of the raw answers file. For each answered ID supply a score, a list of supported source numbers as strings, and a reason. The grader scores invalid outputs and abstentions automatically. Recalculate the published scores with

```sh
cd backend
uv run --locked python grade.py ../evaluation/results
```

Use `../.local/evaluation` for fresh reviews. A changed answer file requires a new review.

## Reference environment

- Linux x86-64, Intel Core i5-12450HX (8 cores, 12 logical CPUs), 23.2 GiB RAM, CPU inference, PostgreSQL 18.7. RSS excludes PostgreSQL and Ollama.
- BAAI/bge-small-en-v1.5 at `5c38ec7c405ec4b44b94cc5a9bb96e735b38267a`, 384 dimensions, batch size 16. Cross-encoder ms-marco-MiniLM-L-6-v2 at `233902d25c440f23af6f7d6e94d2946bac0bee0a` scores up to 15 candidates. Both ONNX sessions use four intra-op threads. [Model checksums](../scripts/tokenizer.sh) and [Python dependency lock](../backend/uv.lock) are versioned.
- Ollama 0.40.19, Qwen2.5-Coder 3B Q4_K_M, digest `f72c60cabf6237b07f6e632b2c48d533cef25eda2efbd34bed21c5e9c01e6225`, 8192-token context, temperature 0, maximum 512 generated tokens. Check the model digest in the local Ollama tags API before comparing generations. Tags can change.
- These are single-run observations on a small Python corpus. Cache state, CPU load, model builds and threading can change timings and generated text. The held-out set shares repositories with development. It tests new questions within these snapshots and gives no estimate for unseen languages or production traffic.
