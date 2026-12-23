import json
from types import SimpleNamespace

import numpy as np
import pytest

import embedding_eval as evaluation
import embedding_lab as lab


def test_training_pair_hides_docstring_and_skips_ambiguous_lines():
    text = '''async def save(account):
    """Write an account to the configured store.

    Private implementation details.
    """
    return await store.persist(account)

def blank():
    """Empty definition without an implementation."""

def ambiguous():
    """A label and code sharing a line."""; return 3
'''
    (row,) = lab.pairs("api.py", text)
    assert (
        row["question"]
        == "Which function implements this behavior: Write an account to the configured store?"
    )
    assert (
        row["code"]
        == "async def save(account):\n    return await store.persist(account)"
    )
    assert row["symbol"] == "save" and row["line"] == 1


def test_splits_and_deduplication(monkeypatch):
    evaluation.check_split({"train": lab.TRAIN, "validation": lab.VALIDATION})
    for release in ("click-1", lab.TRAIN[0]):
        with pytest.raises(ValueError, match="overlap"):
            evaluation.check_split({"train": lab.TRAIN, "validation": [release]})

    def samples(release):
        yield {"question": "same", "code": release}
        yield {
            "question": release,
            "code": "same   body" if release in lab.TRAIN else "same body",
        }

    monkeypatch.setattr(lab, "corpus", samples)
    train, valid = lab.datasets()
    assert len(train) == 2 and not valid


def test_mining_excludes_positive_and_namesakes():
    docs = lab.unit(np.array([[1, 0], [1, 0], [1, 1], [0, 1]], dtype=float))
    rows = [{"symbol": n} for n in ("a", "a", "b", "c")]
    ids = lab.mine(rows, docs, docs, count=2)
    assert ids.tolist() == [[2, 3], [2, 3], [0, 1], [2, 0]]
    with pytest.raises(ValueError):
        lab.mine(rows, docs, docs, count=3)


def test_contrastive_gradient_and_loss():
    rng = np.random.default_rng(42)
    q = lab.unit(rng.normal(size=(4, 3)))
    docs = lab.unit(rng.normal(size=(4, 3, 3)))
    weight = np.eye(3)

    def loss(w):
        return lab.contrastive(q, docs, w, 0.2)[0]

    start, grad = lab.contrastive(q, docs, weight, 0.2)
    for entry in np.ndindex(weight.shape):
        delta = np.zeros_like(weight)
        delta[entry] = 1e-6
        estimate = (loss(weight + delta) - loss(weight - delta)) / 2e-6
        assert grad[entry] == pytest.approx(estimate, abs=1e-7)
    assert loss(weight - 0.01 * grad) < start
    with pytest.raises(ValueError):
        lab.unit(np.zeros((1, 3)))


def test_training_is_reproducible_and_selects_by_validation():
    rng = np.random.default_rng(7)
    q, d = [lab.unit(rng.normal(size=(12, 6)).astype(np.float32)) for _ in range(2)]
    negative = lab.mine([{"symbol": i} for i in range(12)], q, d)
    config = {**lab.CONFIG, "epochs": 3, "batch": 5}
    (best, w), trials = lab.fit((q, d), (d, d), negative, config)
    (repeat, w2), again = lab.fit((q, d), (d, d), negative, config)
    assert trials == again and len(trials) == 6
    assert best == repeat == max(trials, key=lambda r: r["mrr"])
    np.testing.assert_array_equal(w, w2)
    assert not np.array_equal(w, np.eye(6))
    assert lab.validation(d, d, w)["mrr"] == best["mrr"]


def test_weight_integrity(tmp_path, monkeypatch):
    monkeypatch.setattr(lab, "LAB", tmp_path)
    path = tmp_path / "projection.npy"
    np.save(path, np.eye(768, dtype=np.float32))
    manifest = {
        "encoder": lab.CODE_MODEL,
        "sha256": {path.name: lab.digest(path.read_bytes())},
    }
    (tmp_path / "training.json").write_text(json.dumps(manifest))
    assert lab.load_projection()[0].shape == (768, 768)
    path.write_bytes(b"changed")
    with pytest.raises(ValueError, match="manifest"):
        lab.load_projection()


def test_ranking_filters_overlaps_and_respects_file_boundaries():
    def chunk(i):
        return SimpleNamespace(
            start_char=i, content="abc", start_line=i + 1, end_line=i + 1
        )

    chunks = [("a", chunk(0)), ("a", chunk(1)), ("b", chunk(0)), ("a", chunk(3))]
    hits = evaluation.rank(chunks, np.array([1, 0.9, 0.9, 0.8]))
    assert [(r["path"], r["start_line"]) for r in hits] == [
        ("a", 1),
        ("b", 1),
        ("a", 4),
    ]


def test_frozen_features_sort_restore_cache_and_validate(tmp_path, monkeypatch):
    monkeypatch.setattr(lab, "LAB", tmp_path)
    calls = []

    def encode(texts):
        calls.extend(texts)
        return np.eye(768, dtype=np.float32)[[len(t) for t in texts]]

    encoder = SimpleNamespace(encode=encode)
    texts = ["longest", "a", "mid"]
    first = lab.vectors(texts, encoder, "test")
    assert calls == ["a", "mid", "longest"]
    assert first.argmax(axis=1).tolist() == [7, 1, 3]
    np.testing.assert_array_equal(first, lab.vectors(texts, encoder, "test"))
    assert len(calls) == 3
    np.save(next(tmp_path.glob("*.npy")), np.zeros_like(first))
    with pytest.raises(ValueError, match="Invalid frozen features"):
        lab.vectors(texts, encoder, "test")


def test_audit_rejects_leaks_and_stale_data(tmp_path, monkeypatch):
    monkeypatch.setattr(evaluation, "LAB", tmp_path)
    monkeypatch.setattr(evaluation, "PINS", {"demo/test": "abc"})
    monkeypatch.setattr(
        evaluation, "questions", lambda: [{"question": "test question"}]
    )
    monkeypatch.setattr(
        evaluation,
        "sources",
        lambda _: {
            "test.py": '''def sample():
    """Return a long enough string to use as an example."""
    return "some long answer here"
'''
        },
    )
    manifest = {"splits": {"train": ["a-1"], "validation": ["b-1"]}, "sha256": {}}

    def store(split, code, question):
        path = tmp_path / f"{split}.jsonl"
        path.write_text(
            json.dumps(
                {
                    "release": manifest["splits"][split][0],
                    "code": code,
                    "question": question,
                }
            )
        )
        manifest["sha256"][path.name] = lab.digest(path.read_bytes())

    store("train", "a", "question")
    store("validation", "b", "other")
    assert evaluation.audit_inputs(manifest) == 1
    store("train", 'def sample(): return "some long answer here"', "question")
    with pytest.raises(ValueError, match="Duplicate function"):
        evaluation.audit_inputs(manifest)
    store("train", "a", "test question")
    with pytest.raises(ValueError, match="duplicate question"):
        evaluation.audit_inputs(manifest)
    (tmp_path / "train.jsonl").write_text("changed")
    with pytest.raises(ValueError, match="manifest"):
        evaluation.audit_inputs(manifest)


def test_published_experiment():
    from statistics import median

    from benchmark import ROOT, metrics, questions

    result = json.loads((ROOT / "evaluation/results/embeddings.json").read_text())
    assert result["commits"] == evaluation.PINS
    assert result["bge"] == lab.embeddings.MODEL
    info = result["training"]
    evaluation.check_split(info["splits"])
    assert info["encoder"] == lab.CODE_MODEL
    assert info["config"] == lab.CONFIG
    assert info["splits"] == {
        "train": list(lab.TRAIN),
        "validation": list(lab.VALIDATION),
    }
    assert len(info["history"]) == len(lab.CONFIG["rates"]) * lab.CONFIG["epochs"]
    assert info["selected"] == max(info["history"], key=lambda r: r["mrr"])
    assert result["functions_checked"] > 0
    assert result["model_bytes"]["adapted"] > result["model_bytes"]["code"] > 0
    data = {q["id"]: q for q in questions()}
    rows = result["results"]
    assert len(rows) == len(data) * len(evaluation.MODES)
    assert {(r["id"], r["mode"]) for r in rows} == {
        (i, m) for i in data for m in evaluation.MODES
    }
    for r in rows:
        q = data[r["id"]]
        assert r["repo"] == q["repo"]
        assert len(r["trials_ms"]) == 3 and min(r["trials_ms"]) > 0
        assert r["ms"] == median(r["trials_ms"])
        assert len(r["top5"]) <= 5
        spans = [
            {"path": p, "start_line": lo, "end_line": hi} for p, lo, hi in r["top5"]
        ]
        assert metrics(q["evidence"], spans) == {
            k: r[k] for k in ("rr", "hit", "recall") if k in r
        }
    assert result["summary"] == evaluation.summarize(rows)
