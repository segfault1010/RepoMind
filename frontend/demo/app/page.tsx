import repos from "../public/public-data/repositories.json";
import { ArrowUpRight, GitBranch } from "lucide-react";
export default function Page() {
  return (
    <>
      <h1>Choose a sample repository</h1>
      <p>
        Start with a suggested search, then open a result to read the source. No
        sign-in needed.
      </p>
      <div className="cards">
        {[...repos]
          .sort(
            (a, b) =>
              Number(b.slug === "requests") - Number(a.slug === "requests"),
          )
          .map((r) => (
            <a className="card" key={r.slug} href={"/" + r.slug + "/"}>
              <GitBranch />
              <h2>
                {r.repo} <ArrowUpRight />
              </h2>
              <span>
                {r.slug === "requests"
                  ? "Send an HTTP request"
                  : r.slug === "flask"
                    ? "Route a web request"
                    : "Run a command"}
              </span>
            </a>
          ))}
      </div>
    </>
  );
}
