import { check, json } from "./auth.mjs";
import { ai } from "./limits.mjs";
import { embedding } from "./indexing.mjs";
import { chatQuery, isGreeting, streamAnswer } from "./search.mjs";
import { rank } from "../frontend/demo/runtime/search.mjs";

function lexical(rows, query) {
  const words = [...new Set(query.toLowerCase().match(/[a-z0-9_]+/g))].slice(
    0,
    12,
  );
  return rows
    .map(({ symbol_name, path, content }, id) => {
      const name = symbol_name?.toLowerCase() || "",
        text = content.toLowerCase();
      const score = words.reduce(
        (n, w) =>
          n +
          (name.includes(w) ? 5 : 0) +
          (path.includes(w) ? 2 : 0) +
          Number(text.includes(w)),
        0,
      );
      return { id, score };
    })
    .filter((m) => m.score)
    .sort((a, b) => b.score - a.score);
}

// Only the public snapshot and AI binding are available here. Never forward cookies.
export async function guest(env, slug, action, body) {
  const chat = action === "chat/stream";
  let query = chat ? body.question : body.query;
  const mode = body.mode ?? "semantic";
  check(
    typeof query === "string" && query.trim() && query.length <= 512,
    422,
    "Enter up to 512 characters.",
  );
  check(
    ["keyword", "semantic", "hybrid"].includes(mode),
    422,
    "Unknown retrieval mode.",
  );
  if (chat && isGreeting(query)) return streamAnswer(env, null, [], query);
  if (chat && typeof body.previous === "string")
    query = chatQuery(query, body.previous);
  async function asset(file) {
    const response = await env.EXAMPLES.fetch(
      "https://examples.invalid/" + slug + "/" + file,
    );
    check(response.ok, 503, "Example unavailable. Please retry.");
    return response;
  }
  const [{ rows, repo, sha }, vectors, embedded] = await Promise.all([
    asset("index.json").then((r) => r.json()),
    mode !== "keyword" && asset("vectors.bin").then((r) => r.arrayBuffer()),
    mode !== "keyword" &&
      ai(env, embedding, {
        text: [
          "Represent this sentence for searching relevant passages: " + query,
        ],
      }),
  ]);
  const allowed = ({ id }) =>
    (!body.file_id || rows[id].file_id === body.file_id) &&
    (!body.language || body.language === "python");
  const lists = [];
  if (mode !== "semantic") lists.push(lexical(rows, query).filter(allowed));
  if (mode !== "keyword") {
    check(
      vectors.byteLength === rows.length * 384 * 4,
      503,
      "Example index unavailable.",
    );
    lists.push(
      rank(embedded.data[0], [new Float32Array(vectors)]).filter(allowed),
    );
  }
  let results = lists[0];
  if (mode === "hybrid") {
    const scores = new Map();
    for (const list of lists)
      list
        .slice(0, 50)
        .forEach(({ id }, i) =>
          scores.set(id, (scores.get(id) || 0) + 1 / (61 + i)),
        );
    results = Array.from(scores, ([id, score]) => ({ id, score })).sort(
      (a, b) => b.score - a.score,
    );
  }
  const matches = results
    .slice(0, 10)
    .map(({ id, score }) => ({ ...rows[id], score }));
  if (!chat) return json(matches);
  const [owner, name] = repo.split("/");
  return streamAnswer(
    env,
    { owner, name },
    matches,
    body.question,
    sha,
    0,
    query === body.question ? undefined : body.previous,
  );
}
