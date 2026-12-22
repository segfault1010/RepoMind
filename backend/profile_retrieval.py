"""Profile production retrieval separately from indexing on the pinned corpus."""

import json
import resource
from time import perf_counter, process_time

from benchmark import PINS, ROOT, aggregate, database, index, questions, search, sources


def main():
    with database() as db:
        runs = {}
        stages = {}
        for repo in PINS:
            files = sources(repo)
            cpu = process_time()
            run, stats = index(db, repo, files, "ast")
            runs[repo, "ast"] = run
            stages[repo] = {
                "cpu_seconds": round(process_time() - cpu, 3),
                "wall_seconds": round(stats["seconds"], 3),
                "chunks": stats["chunks"],
            }
        data = questions()
        start, cpu = perf_counter(), process_time()
        rows = [search(db, runs, q, "C")[1] for q in data]
        report = {
            "indexing": stages,
            "local_semantic": aggregate(rows),
            "search_cpu_seconds": round(process_time() - cpu, 3),
            "search_wall_seconds": round(perf_counter() - start, 3),
            "peak_rss_mib_linux": round(
                resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024, 1
            ),
            "questions": len(data),
            "answerable": sum(q["answerable"] for q in data),
        }
        print(json.dumps(report, indent=2))
        (ROOT / ".local/local-profile.json").write_text(
            json.dumps(report, indent=2) + "\n"
        )


if __name__ == "__main__":
    main()
