import { readFileSync, writeFileSync, copyFileSync, mkdirSync } from "node:fs";
import assert from "node:assert/strict";
import { imports } from "./indexing.mjs";
import { graph } from "./search.mjs";
import examples from "../frontend/src/app/demo/examples.json" with { type: "json" };

for (const { repo, slug, sha, count } of examples) {
  const input = "frontend/demo/public/public-data/" + slug + "/";
  const out = process.argv[2] + "/" + slug + "/";
  for (const dir of ["files", "graph"])
    mkdirSync(out + dir, { recursive: true });
  const read = (p) => JSON.parse(readFileSync(input + p + ".json", "utf8"));
  const write = (p, data) =>
    writeFileSync(out + p + ".json", JSON.stringify(data));
  const m = read("manifest");
  assert.equal(m.sha, sha);
  assert.equal(m.repo, repo);
  assert.equal(m.count, count);
  copyFileSync(input + "license.txt", out + "license.txt");
  const rows = [],
    vectors = [];
  for (let i = 0; i * m.shard < count; i++) {
    vectors.push(readFileSync(input + "embeddings/" + i + ".bin"));
    for (const c of read("chunks/" + i)) {
      assert.equal(c.id, rows.length);
      rows.push({
        chunk_id: c.id + 1,
        file_id: c.file + 1,
        path: c.path,
        symbol_name: c.symbol || null,
        symbol_type: "source",
        start_line: c.start,
        end_line: c.end,
        content: c.text,
      });
    }
  }
  assert.equal(rows.length, count);
  const bin = Buffer.concat(vectors);
  assert.equal(bin.length, count * 384 * 4);
  writeFileSync(out + "vectors.bin", bin);
  write("index", { repo, sha, rows });
  const nodes = m.paths.map((path, i) => {
    const content = read("files/" + i);
    const file = {
      id: i + 1,
      path,
      language: "python",
      line_count: content.split("\n").length,
    };
    const chunks = rows
      .filter((r) => r.file_id === file.id)
      .map(
        ({
          chunk_id,
          content: text,
          start_line,
          end_line,
          symbol_name,
          symbol_type,
        }) => {
          const offset = content.split("\n", start_line - 1).join("\n").length;
          const pos = content.indexOf(text, offset);
          assert(pos >= 0, path + " " + start_line);
          return {
            id: chunk_id,
            start_line,
            end_line,
            symbol_type,
            symbol_name,
            start_char: Array.from(content.slice(0, pos)).length,
            char_count: Array.from(text).length,
          };
        },
      );
    write("files/" + file.id, { ...file, content, chunks });
    return { ...file, imports: imports(content) };
  });
  write(
    "tree",
    nodes.map(({ imports, ...file }) => file),
  );
  const modules = nodes.map(({ id, path }) => {
    const { incoming, ...data } = graph(nodes, id);
    write("graph/" + id, { ...data, commit_sha: sha });
    return { id, path, importers: incoming.get(id)?.length || 0 };
  });
  write("summary", {
    commit_sha: sha,
    languages: { python: nodes.length },
    modules: modules
      .filter((f) => f.importers)
      .sort((a, b) => b.importers - a.importers)
      .slice(0, 8),
  });
}
