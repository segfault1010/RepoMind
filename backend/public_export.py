"""Build the demo in a disposable database, never from user imports or chats."""

import json
from hashlib import sha256
from zipfile import ZipFile

import numpy as np
from sqlalchemy import select

from app.embeddings import MODEL, PREFIX, encode
from app.models import CodeChunk, File
from benchmark import PINS, ROOT, database, index, sources

OUTPUT = ROOT / "frontend/demo/public/public-data"
LICENSES = {
    "flask": {
        "LICENSE.txt": "489a8e1108509ed98a37bb983e11e0f7e1d31f0bd8f99a79c8448e7ff37d07ea"
    },
    "click": {
        "LICENSE.txt": "9a8ad106a394e853bfe21f42f4e72d592819a22805d991b5f3275029292b658d"
    },
    "requests": {
        "LICENSE": "09e8a9bcec8067104652c168685ab0931e7868f9c8284b66f5ae6edae5f1130b",
        "NOTICE": "f5110972dedad2b4e9d314518daf3b7d72d6e02e499acd802181de6f74571dcc",
    },
}
SHARD = 128


def write(path, value):
    data = (
        value
        if isinstance(value, bytes)
        else json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()
    )
    if len(data) >= 10 * 1024**2:
        raise ValueError(f"Oversize public asset: {path}")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)


def attribution(repo):
    slug = repo.split("/")[1]
    sha = PINS[repo]
    parts = [f"https://github.com/{repo}/tree/{sha}"]
    with ZipFile(ROOT / ".local" / f"{sha}.zip") as archive:
        for name, digest in LICENSES[slug].items():
            data = archive.read(f"{slug}-{sha}/{name}")
            if sha256(data).hexdigest() != digest:
                raise ValueError("Unexpected attribution file")
            parts.append(data.decode())
    return "\n\n".join(parts).encode()


def export(db, repo):
    if repo not in ("pallets/flask", "psf/requests", "pallets/click"):
        raise ValueError("Only the pinned public demo repositories can be exported")
    slug = repo.split("/")[1]
    folder = OUTPUT / slug
    files = sources(repo)
    write(folder / "license.txt", attribution(repo))
    run, _ = index(db, repo, files, "ast")
    rows = db.execute(
        select(CodeChunk, File.path)
        .join(File)
        .where(File.indexing_run_id == run)
        .order_by(File.path.collate("C"), CodeChunk.id)
    ).all()
    paths = list(files)
    for i, path in enumerate(paths):
        write(folder / f"files/{i}.json", files[path])
    for start in range(0, len(rows), SHARD):
        batch = rows[start : start + SHARD]
        vectors = np.array([chunk.embedding for chunk, _ in batch], dtype="<f4")
        if vectors.shape != (len(batch), 384) or not np.allclose(
            np.linalg.norm(vectors, axis=1), 1, atol=1e-5
        ):
            raise ValueError("Invalid BGE vectors")
        part = start // SHARD
        write(folder / f"embeddings/{part}.bin", vectors.tobytes())
        write(
            folder / f"chunks/{part}.json",
            [
                {
                    "id": start + i,
                    "path": path,
                    "file": paths.index(path),
                    "symbol": c.symbol_name or "",
                    "start": c.start_line,
                    "end": c.end_line,
                    "text": c.content,
                }
                for i, (c, path) in enumerate(batch)
            ],
        )
    info = {"repo": repo, "slug": slug, "sha": PINS[repo], "count": len(rows)}
    write(
        folder / "manifest.json",
        dict(**info, paths=paths, shard=SHARD, model=MODEL, prefix=PREFIX),
    )
    return info


if __name__ == "__main__":
    with database() as session:
        write(OUTPUT / "repositories.json", [export(session, repo) for repo in PINS])
    probe = "How does request routing work?"
    write(
        ROOT / ".local/p10-probe.json",
        {"query": probe, "vector": encode([PREFIX + probe])[0].tolist()},
    )
