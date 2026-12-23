# Custom embedding experiment

23 December 2026 · [Training history and per-query results](results/embeddings.json) · [Evaluation questions](questions.jsonl)

**Keep BGE as the workspace default.** All three models found at least one
marked line in 39 of 50 answerable questions. The adapted model had higher
recall than BGE but a lower mean reciprocal rank, higher query latency and
larger weights. The code-specific baseline already achieved the same recall
as the adapted model.

| Encoder | Hit@5 | Recall@5 | MRR@5 | p50 | p95 | Weights |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Original BGE-small-en-v1.5 | 78% | 74% | 0.595 | 6.55 ms | 7.87 ms | 126.93 MiB |
| Jina Code, quantized | 78% | 76% | 0.571 | 9.11 ms | 11.65 ms | 154.40 MiB |
| Jina Code with trained projection | 78% | 76% | 0.576 | 8.91 ms | 11.77 ms | 156.65 MiB |

| Answerable questions with a hit | Flask | Requests | Click |
| --- | ---: | ---: | ---: |
| Original BGE | 14/17 | 14/17 | 11/16 |
| Jina Code | 16/17 | 13/17 | 10/16 |
| Adapted Jina Code | 16/17 | 13/17 | 10/16 |

The projection recovered the Requests CA bundle question (36) but lost
the response hook question (32). Its 0.005 gain in MRR@5 over frozen
Jina Code is small. With 50 scored questions, one hit moves Hit@5 by two
percentage points. The timing difference between the two Jina variants
is within the variation expected from this short CPU run. This experiment
does not establish a general improvement or measure answer generation,
other programming languages or GPU performance.

## Reproduce on CPU

From a checkout with [local setup](../README.md#local-installation) complete,
run the following command from the repository root.

```sh
make benchmark-embeddings
```

This includes `make train-embeddings`, which can also run on its own.
The first run downloads five pinned Python wheels, an ONNX encoder and
tokenizer, and the existing benchmark archives. The [download script](../scripts/embedding-lab.sh)
checks SHA-256 digests. Releases are read as ZIP files. The experiment
parses Python with `ast` and never installs or imports training packages.
The [benchmark loader](../backend/benchmark.py) checks the repository
commits and file contents. No GPU, database server or generation model is
required.

Generated artifacts stay in `.local/embedding-lab/`.

| File | Contents |
| --- | --- |
| `train.jsonl` | Release, path, line number, function name, question, stripped code and zero-based hard negative row indices |
| `validation.jsonl` | Independent positive pairs for checkpoint selection |
| `projection.npy` | Selected 768 × 768 float32 query projection |
| `training.json`, `runs/<digest>.json` | Latest training record and a history keyed by manifest hash |
| `comparison.json` | Training record, model sizes, retrieval scores, timings and top five spans for each query and model |

A clean run with a second empty feature cache reproduced the pair files,
selected projection and training manifest byte for byte on this machine.
The [training manifest in the results](results/embeddings.json) includes
their hashes, all 20 epoch records and the selected checkpoint.

The cache stores frozen features keyed by model revision, encoding recipe,
batch size and exact ordered texts. To recompute everything, start with an
empty `.local/embedding-lab/` directory. Use the locked Python environment
and one OpenBLAS thread as in the Makefile. Hardware and inference library
changes can affect numeric results and timing.

### Use the checkpoint

After training, run this from the checkout root. Load only the model you
trained locally. The loader checks the projection against the training
manifest and uses NumPy with pickle disabled.

```sh
cd backend
uv run --locked python - <<'PY'
from embedding_lab import AdaptedEncoder

model = AdaptedEncoder()
queries = model.encode_queries(["Which function adds two numbers?"])
docs = model.encode_documents(["def add(a, b): return a + b", "def greet(): return 'hi'"])
print((queries @ docs.T).argmax(axis=1))
PY
```

## Training protocol

The [training pipeline](../backend/embedding_lab.py) extracts ordinary and
async functions, including methods. It wraps the first docstring paragraph
in a question and removes the docstring from the candidate code. It skips
ambiguous one-line bodies, doctests in the label, descriptions outside
25–180 characters and code outside 40–1,600 characters. It removes repeated
questions and whitespace-normalized code across the two splits. These are
weak labels. A docstring may be outdated, and more than one implementation
can be relevant.

| Role | Releases | Pairs |
| --- | --- | ---: |
| Train | HTTPX 0.28.1, Rich 14.0.0, Werkzeug 3.1.3 | 116 + 397 + 293 = 806 |
| Validation | Starlette 0.46.2, Jinja2 3.1.6 | 23 + 241 = 264 |

The code baseline uses the [pinned Jina code encoder](https://huggingface.co/jinaai/jina-embeddings-v2-base-code/tree/516f4baf13dec4ddddda8631e019b5737c8bc250)
with quantized ONNX weights, masked mean pooling and unit normalization.
For each training question, the seven nearest training functions by cosine
similarity with a different function name become hard negatives. The
5,642 assignments can reuse a candidate across questions. Similar functions
can be false negatives.

The transformer and document embeddings stay frozen. Fine-tuning learns
589,824 parameters in an identity-initialized linear query projection.
Each example uses an eight-way InfoNCE loss over its positive and seven
hard negatives, with temperature 0.05. We differentiate through query
normalization and use shuffled SGD with seed 1601, batch size 64 and ten
epochs for each learning rate (0.02 and 0.1). The checkpoint with highest
validation MRR@5 wins, with ties going to the first encountered. The
validation pool contains all 264 validation functions. The selected rate
was 0.02 at epoch nine. Validation MRR@5 rose from 0.8473 to 0.8570 while
Hit@5 stayed at 97.35%.

## Held-out evaluation

The [evaluation runner](../backend/embedding_eval.py) excludes Flask,
Requests and Click from training, hard negative mining and checkpoint
selection. It checks package names and question overlap, and compares
eligible stripped function bodies against training and validation examples.
The audit found no matches among 455 eligible evaluation functions or
the 60 questions. It cannot rule out near duplicates or shared concepts.
This isolation applies to our fine-tuning stage. Upstream pretraining may
have included these repositories. Flask also shares an ecosystem with
Werkzeug and Jinja2.

Each model searches the same 2,845 AST chunks from 60 Python files at the
[existing pinned commits](results/embeddings.json). We evaluate all 60
questions because whole repositories were held out. The original benchmark
used a different development/test split. For 50 answerable queries, Hit@5
requires a marked line in the correct file, Recall@5 averages the fraction
of marked lines retrieved per question, and MRR@5 scores the first relevant
rank. All 60 contribute to latency. Search uses exact in-memory cosine
ranking, stable ties and the workspace's 20-candidate overlap filtering.
There is no reranking, graph expansion or generation.

BGE uses its production query instruction, CLS pooling and 384 dimensions.
Both Jina variants use 768 dimensions and share document vectors. All
models use the same path, language, symbol and content formatting. The
code encoder caps inputs at 512 tokens. No evaluation chunk exceeded that
cap in this run. A production switch would require a new index and a change
to the database vector dimension.

Measurements used an Intel Core i5-12450HX with four ONNX inference
threads and one OpenBLAS thread. Each encoder gets a warm-up. For each question the three models rotate
through all three positions. We report p50 and p95 of the 60 per-question
median times, including tokenization, forward pass, pooling, normalization
and the projection where applicable. Timing excludes document encoding,
ranking, storage and HTTP. Model size counts ONNX and projection files,
excluding tokenizers and cached features.
