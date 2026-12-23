# Graph-assisted retrieval vs hybrid search

23 December 2026 · [Paired results and generated answers](results/graph.json) · [Questions and evidence](questions.jsonl)

**Keep graph search optional.** It found at least one annotated line on
12 of 17 answerable test questions, versus 11 for hybrid. The extra hit
was partial. Mean test recall stayed at 64.7%, and graph search found
both required lines on three of ten multi-file questions versus four for
hybrid. These small samples do not establish a general advantage.

| Split | Mode | Hit@5 | Recall@5 | MRR@5 | Median retrieval |
| --- | --- | ---: | ---: | ---: | ---: |
| Development | Hybrid | 72.7% | 66.7% | 0.567 | 31.1 ms |
| Development | Graph | 63.6% | 59.1% | 0.520 | 37.0 ms |
| Test | Hybrid | 64.7% | 64.7% | 0.495 | 25.5 ms |
| Test | Graph | 70.6% | 64.7% | 0.502 | 30.6 ms |

The tradeoff shows up in individual queries.

- **Flask route registration (13)** gained the concrete
  `App.add_url_rule` implementation at rank two alongside `Scaffold.route`.
- **Requests preparation (33)** gained the public helper in `api.py` at
  rank two. Neither mode reached the required line in `Session.request`.
- **Flask blueprint registration (14)** lost the second part of
  `Blueprint.register` from the first five results. Both modes found the
  right symbol, but only hybrid included the registration at line 319.
- **Click context injection (52)** lost `pass_context` when neighboring
  chunks displaced the decorator. These misses explain why following
  imports can reduce coverage within a fixed passage budget.

## Controlled comparison

We changed one part of the local pipeline. Hybrid search combines BGE and
PostgreSQL keyword ranks. Graph-assisted search keeps the first hybrid hit
and promotes up to two chunks from neighboring files in the static import
graph. The [ranking rules](../docs/guide.md#repository-search) also apply
to the workspace and chat.

Both arms used the same 2,845 AST chunks from 60 Python files in the pinned
Flask, Requests and Click snapshots. Each question ran once in each mode
against the same index. Odd IDs ran hybrid first and even IDs ran graph
first. The benchmark checks the archive hashes and evidence anchors before
indexing. Graph construction and model loading during indexing are outside
the query timer.

We scored the first five of eight results using the [original metrics](README.md#protocol).
Hit requires one annotated line in the right file. Recall counts the fraction
of required lines found. MRR uses the first relevant rank. The denominators
are 33 answerable development questions and 17 answerable test questions.
Median retrieval time includes all 40 development and 20 test queries per
mode, including those without an answer. Timings are single-run observations
on a shared CPU.

## Multi-file reasoning and citations

All ten two-file questions (seven development, three test) received one
generation per mode, with no history. Both arms used the same production
prompt, up to five passages, the same 7,400-byte prompt budget, Qwen2.5-Coder
3B (Ollama digest `f72c60cabf62`) at temperature zero, an 8,192-token context and a 512-token output cap.
The API validator rejects missing or malformed references. The raw file
retains uncited responses for inspection. Generations that reached the
output cap are recorded as `truncated` with no answer text. The workspace
withholds both kinds of rejected answers.

The raw `supported` field counts distinct validated citations whose line
range includes a gold anchor in the correct file. The `both` field requires
coverage of both anchors. These are location checks. A correct answer can
cite different lines, and a passage containing the right line can still be
misinterpreted. We also reviewed answers against the cited source using
the [source review rubric](README.md#source-review-rubric).

| Outcome on ten questions | Hybrid | Graph |
| --- | ---: | ---: |
| Both anchors in first five results | 4 | 3 |
| Answer with valid references | 1 | 2 |
| Rejected by citation validator | 7 | 6 |
| Output cap reached | 1 | 1 |
| Abstained | 1 | 1 |
| Citations covering an anchor | 2/2 | 3/4 |
| Answers citing both anchors | 1 | 1 |
| Fully correct and grounded answers | 0 | 0 |

A single review scored each answer from 0 (wrong, missing or rejected)
through 1 (partially grounded) to 2 (correct and complete). Only three
answers passed validation, all on Flask. The sample is too small to rank
citation quality reliably. No independent second reviewer was used.

| ID | Hybrid | Graph | Source review |
| --- | ---: | ---: | --- |
| 13 | 0 | 0 | Both route explanations failed citation validation. |
| 14 | 0 | 1 | Hybrid failed validation. Graph correctly names the blueprint delegation and naming option but invents a call back to the application’s register method. |
| 15 | 1 | 1 | Hybrid confuses autoescape with template reload. Graph identifies the selector and SVG suffix, then contradicts itself about SVG. |
| 33 | 0 | 0 | Neither request preparation answer passed citation validation. |
| 34 | 0 | 0 | Both modes retrieved both header validation anchors, but neither generated a valid cited answer. |
| 35 | 0 | 0 | Neither cookie transfer answer passed citation validation. |
| 52 | 0 | 0 | Both abstained. Hybrid had retrieved both anchors for context injection. |
| 53 | 0 | 0 | Both generations reached the 512-token cap before completing the output path explanation. |
| 54 | 0 | 0 | Both context entry responses failed citation validation. |
| 55 | 0 | 0 | Both context exit responses failed citation validation. |

The generation run used a checkpoint after the initial model interruption.
All 20 final trials used the same citation rules, including normalization of
grouped source IDs. A capped trial was repeated after updating the runner
to record the cap and continue. The repeated trial also reached the cap.

## Reproduce

After [local setup](../README.md#local-installation), start PostgreSQL and
Ollama, pull `qwen2.5-coder:3b`, then run `make benchmark-graph`. This uses
a disposable database and writes `.local/evaluation/graph.json`. The first
run needs access to the pinned GitHub archives. If generation stops, keep
the same code, data and model and run the following from the checkout root.

```sh
cd backend
uv run --locked python graph_benchmark.py --resume
```

The checkpoint contains pending source passages and completed trials. It
stays under the ignored `.local` directory and is removed after success.
Model output and timings may vary. This comparison does not measure
follow-up rewriting, summary usefulness or other programming languages.
