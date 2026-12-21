import repos from "../public/public-data/repositories.json";
import { ArrowUpRight, GitBranch } from "lucide-react";
export default function Page() {
  return (
    <>
      <h1>Explore a codebase</h1>
      <p>
        Search Python source in your browser. Ask questions and follow the
        evidence back to a pinned commit.
      </p>
      <div className="cards">
        {repos.map((r) => (
          <a className="card" key={r.slug} href={"/" + r.slug + "/"}>
            <GitBranch />
            <h2>
              {r.repo} <ArrowUpRight />
            </h2>
            <span>
              {r.count} code excerpts · {r.sha.slice(0, 7)}
            </span>
          </a>
        ))}
      </div>
    </>
  );
}
