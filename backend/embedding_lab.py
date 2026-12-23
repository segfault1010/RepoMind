"""Offline query-adapter training. See evaluation/embeddings.md."""

import ast
import json
import re
from hashlib import sha256
from pathlib import Path
from zipfile import ZipFile

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer, Truncation

from app import chunking, embeddings

LAB = Path(__file__).resolve().parents[1] / ".local/embedding-lab"
TRAIN = ("httpx-0.28.1", "rich-14.0.0", "werkzeug-3.1.3")
VALIDATION = ("starlette-0.46.2", "jinja2-3.1.6")
CODE_MODEL = (
    "jinaai/jina-embeddings-v2-base-code@516f4baf13dec4ddddda8631e019b5737c8bc250"
)
SEED = 1601
HARD = 7


def digest(data):
    return sha256(data).hexdigest()


def pairs(path, text):
    """Use the first docstring paragraph as a weak label, hiding it from the code."""
    lines = text.splitlines()
    for node in ast.walk(ast.parse(text)):
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        doc = ast.get_docstring(node)
        if not doc or len(node.body) == 1:
            continue
        description = " ".join(doc.split("\n\n")[0].split()).strip(".: ?")
        if not 25 <= len(description) <= 180 or ">>>" in description:
            continue
        label = node.body[0]
        if label.lineno == node.lineno or label.end_lineno >= node.body[1].lineno:
            continue
        body = (
            lines[node.lineno - 1 : label.lineno - 1]
            + lines[label.end_lineno : node.end_lineno]
        )
        code = "\n".join(body)
        if not 40 <= len(code) <= 1600 or description in code:
            continue
        question = f"Which function implements this behavior: {description}?"
        yield {
            "path": path,
            "line": node.lineno,
            "symbol": node.name,
            "question": question,
            "code": code,
        }


def corpus(release):
    package = release.split("-")[0]
    rows = []
    with ZipFile(LAB / f"{release}-py3-none-any.whl") as wheel:
        for path in sorted(wheel.namelist()):
            if path.startswith(package + "/") and path.endswith(".py"):
                rows.extend(pairs(path, wheel.read(path).decode()))
    return rows


def body_key(row):
    return re.sub(r"\s+", "", row["code"])


def datasets():
    train, valid = [], []
    questions, bodies = set(), set()
    for release in (*TRAIN, *VALIDATION):
        for row in corpus(release):
            key = body_key(row)
            if row["question"] in questions or key in bodies:
                continue
            bodies.add(key)
            questions.add(row["question"])
            (valid if release in VALIDATION else train).append(
                {"release": release, **row}
            )
    return train, valid


def unit(x):
    norms = np.linalg.norm(x, axis=-1, keepdims=True)
    if not np.isfinite(norms).all() or (norms == 0).any():
        raise ValueError("Invalid embedding")
    return x / norms


class CodeEncoder:
    def __init__(self):
        self.tokenizer = Tokenizer.from_file(str(LAB / "tokenizer.json")).compile()
        options = ort.SessionOptions()
        options.intra_op_num_threads = 4
        self.session = ort.InferenceSession(
            str(LAB / "code.onnx"), options, providers=["CPUExecutionProvider"]
        )

    def encode(self, texts):
        tokens = [
            self.tokenizer.encode(
                t, truncation=Truncation(max_length=512), padding=None
            ).ids
            for t in texts
        ]
        ids = np.ones((len(tokens), max(map(len, tokens))), dtype=np.int64)
        mask = np.zeros_like(ids)
        for i, row in enumerate(tokens):
            ids[i, : len(row)] = row
            mask[i, : len(row)] = 1
        (hidden,) = self.session.run(
            ["last_hidden_state"], {"input_ids": ids, "attention_mask": mask}
        )
        return unit((hidden * mask[:, :, None].astype(np.float32)).sum(axis=1))


def vectors(texts, encoder, name, queries=False):
    """Cache only immutable, frozen features. Batch like-sized documents together."""
    model = CODE_MODEL if encoder else embeddings.MODEL
    batch = 1 if queries else 8
    key = digest(json.dumps([model, "mean-int8-v1", batch, texts]).encode())
    path = LAB / f"{name}-{key}.npy"
    if not path.exists():
        order = sorted(range(len(texts)), key=lambda i: len(texts[i]))
        encode = encoder.encode if encoder else embeddings.encode
        output = np.empty((len(texts), 768 if encoder else 384), dtype=np.float32)
        for offset in range(0, len(order), batch):
            indices = order[offset : offset + batch]
            output[indices] = encode([texts[i] for i in indices])
            if offset % 256 == 0:
                print(name, offset, len(order), flush=True)
        temp = path.with_suffix(".tmp.npy")
        np.save(temp, output)
        temp.replace(path)
    result = np.load(path, allow_pickle=False)
    if result.shape != (len(texts), 768 if encoder else 384) or not np.allclose(
        np.linalg.norm(result, axis=1), 1, atol=1e-5
    ):
        raise ValueError(f"Invalid frozen features: {path.name}")
    return result


def features(rows, encoder):
    questions = [r["question"] for r in rows]
    documents = [
        chunking.embedding_text(r["path"], "python", "function", r["symbol"], r["code"])
        for r in rows
    ]
    return vectors(questions, encoder, "questions", True), vectors(
        documents, encoder, "functions"
    )


def mine(rows, queries, documents, count=HARD):
    """Mine frozen cosine neighbors without sampling the positive or its namesakes."""
    order = np.argsort(-(queries @ documents.T), axis=1, kind="stable")
    negatives = []
    for i, ranked in enumerate(order):
        eligible = [j for j in ranked if rows[i]["symbol"] != rows[j]["symbol"]]
        if len(eligible) < count:
            raise ValueError("Not enough distinct negative candidates")
        negatives.append(eligible[:count])
    return np.asarray(negatives)


def contrastive(queries, candidates, weight, temperature):
    """InfoNCE with the positive at column zero. Differentiate through L2 normalization."""
    raw = queries @ weight
    projected = unit(raw)
    scores = np.einsum("bd,bkd->bk", projected, candidates) / temperature
    scores -= scores.max(axis=1, keepdims=True)
    exps = np.exp(scores)
    sums = exps.sum(axis=1, keepdims=True)
    loss = np.mean(np.log(sums[:, 0]) - scores[:, 0])
    residual = exps / sums
    residual[:, 0] -= 1
    upstream = np.einsum("bk,bkd->bd", residual, candidates) / (
        len(queries) * temperature
    )
    tangent = upstream - projected * (projected * upstream).sum(axis=1, keepdims=True)
    grad = queries.T @ (tangent / np.linalg.norm(raw, axis=1, keepdims=True))
    return float(loss), grad


def validation(q, d, weight):
    ranked = np.argsort(-(unit(q @ weight) @ d.T), axis=1, kind="stable")
    ranks = np.argmax(ranked == np.arange(len(q))[:, None], axis=1) + 1
    return {
        "hit": float(np.mean(ranks <= 5)),
        "mrr": float(np.mean(np.where(ranks <= 5, 1 / ranks, 0))),
    }


def fit(train, valid, negatives, config):
    queries, docs = train
    history = []
    best = None
    for rate in config["rates"]:
        weight = np.eye(queries.shape[1], dtype=np.float32)
        rng = np.random.default_rng(config["seed"])
        for epoch in range(1, config["epochs"] + 1):
            loss = 0
            order = rng.permutation(len(queries))
            for start in range(0, len(queries), config["batch"]):
                ids = order[start : start + config["batch"]]
                choices = np.column_stack((ids, negatives[ids]))
                value, grad = contrastive(
                    queries[ids], docs[choices], weight, config["temperature"]
                )
                weight -= rate * grad
                loss += len(ids) * value
            record = {
                "rate": rate,
                "epoch": epoch,
                "loss": loss / len(queries),
                **validation(*valid, weight),
            }
            history.append(record)
            if best is None or record["mrr"] > best[0]["mrr"]:
                best = record, weight.copy()
    return best, history


CONFIG = {
    "seed": SEED,
    "rates": [0.02, 0.1],
    "epochs": 10,
    "batch": 64,
    "temperature": 0.05,
    "hard": HARD,
}


def load_projection():
    manifest = json.loads((LAB / "training.json").read_text())
    path = LAB / "projection.npy"
    if (
        manifest["encoder"] != CODE_MODEL
        or digest(path.read_bytes()) != manifest["sha256"][path.name]
    ):
        raise ValueError("Projection does not match training manifest")
    weight = np.load(path, allow_pickle=False)
    if weight.shape != (768, 768) or not np.isfinite(weight).all():
        raise ValueError("Invalid projection")
    return weight, manifest


class AdaptedEncoder:
    """The projection only changes queries. Frozen document vectors stay reusable."""

    def __init__(self):
        self.weight, self.training = load_projection()
        self.base = CodeEncoder()

    def encode_queries(self, texts):
        return unit(self.base.encode(texts) @ self.weight)

    def encode_documents(self, texts):
        return self.base.encode(texts)


def train_model():
    train, valid = datasets()
    encoder = CodeEncoder()
    features_train = features(train, encoder)
    features_valid = features(valid, encoder)
    negatives = mine(train, *features_train, count=CONFIG["hard"])
    rows = [
        dict(**row, negative_indices=indices)
        for row, indices in zip(train, negatives.tolist(), strict=True)
    ]
    for name, samples in [("train", rows), ("validation", valid)]:
        (LAB / f"{name}.jsonl").write_text(
            "".join(json.dumps(r) + "\n" for r in samples)
        )
    (selected, weight), history = fit(features_train, features_valid, negatives, CONFIG)
    model = LAB / "projection.npy"
    np.save(model, weight, allow_pickle=False)
    manifest = {
        "encoder": CODE_MODEL,
        "config": CONFIG,
        "numpy": np.__version__,
        "onnxruntime": ort.__version__,
        "pairs": {
            release: sum(r["release"] == release for r in train + valid)
            for release in (*TRAIN, *VALIDATION)
        },
        "splits": {"train": TRAIN, "validation": VALIDATION},
        "sha256": {
            name: digest((LAB / name).read_bytes())
            for name in ("train.jsonl", "validation.jsonl", "projection.npy")
        },
        "baseline": validation(
            *features_valid, np.eye(weight.shape[0], dtype=np.float32)
        ),
        "history": history,
        "selected": selected,
    }
    serialized = json.dumps(manifest, indent=2) + "\n"
    runs = LAB / "runs"
    runs.mkdir(exist_ok=True)
    (runs / f"{digest(serialized.encode())}.json").write_text(serialized)
    (LAB / "training.json").write_text(serialized)
    print("Baseline", manifest["baseline"], "Selected", selected)


if __name__ == "__main__":
    train_model()
