import { join, relative } from "node:path";
import { readFile, readdir, stat } from "node:fs/promises";
import assert from "node:assert/strict";
import MiniSearch from "minisearch";
import { options } from "../demo/runtime/search.mjs";

const base = "demo/out/public-data/";
const read = async (path) => JSON.parse(await readFile(base + path, "utf8"));
const repos = await read("repositories.json");
assert.deepEqual(
  repos.map((r) => r.slug),
  ["flask", "requests", "click"],
);
const expected = new Set(["repositories.json"]);
for (const { slug, sha, count } of repos) {
  const info = await read(slug + "/manifest.json");
  assert.equal(info.sha, sha);
  assert.equal(info.count, count);
  for (const path of [
    "manifest.json",
    "license.txt",
    "keyword-index/index.json",
  ])
    expected.add(slug + "/" + path);
  const index = MiniSearch.loadJS(
    await read(slug + "/keyword-index/index.json"),
    options,
  );
  assert.equal(index.documentCount, count);
  const files = await Promise.all(
    info.paths.map(async (path, i) => {
      assert(path.startsWith("src/" + slug + "/") && path.endsWith(".py"));
      const name = slug + "/files/" + i + ".json";
      expected.add(name);
      return (await read(name)).split(/\r?\n/);
    }),
  );
  for (let i = 0; i < Math.ceil(count / info.shard); i++) {
    const part = slug + "/chunks/" + i + ".json";
    const binary = slug + "/embeddings/" + i + ".bin";
    expected.add(part);
    expected.add(binary);
    const chunks = await read(part);
    assert.equal(chunks.length, Math.min(info.shard, count - i * info.shard));
    assert.equal((await stat(base + binary)).size, chunks.length * 384 * 4);
    for (const [j, c] of chunks.entries()) {
      assert.equal(c.id, i * info.shard + j);
      assert(index.has(c.id));
      assert.equal(info.paths[c.file], c.path);
      assert(
        files[c.file]
          .slice(c.start - 1, c.end)
          .join("\n")
          .includes(c.text.trim()),
        c.path + " at " + c.start,
      );
    }
  }
}
for (const file of await readdir(base, {
  recursive: true,
  withFileTypes: true,
})) {
  if (file.isDirectory()) continue;
  const name = join(file.parentPath, file.name);
  assert(expected.delete(relative(base, name)), name);
  assert((await stat(name)).size < 10 * 1024 ** 2);
}
assert.equal(expected.size, 0);
console.log(
  "All public files, source maps, index IDs and vector dimensions verified",
);

const out = "demo/out";
const headers = await readFile(join(out, "_headers"), "utf8");
for (const file of ["retrieve.js", "generate.js"]) {
  assert(headers.includes("/" + file + "\n  Referrer-Policy: no-referrer"));
}
let largest = 0;
for (const file of await readdir(out, {
  recursive: true,
  withFileTypes: true,
})) {
  if (file.isDirectory()) continue;
  const name = join(file.parentPath, file.name);
  const size = (await stat(name)).size;
  assert(file.isFile() && size < 25 * 1024 ** 2, name);
  largest = Math.max(largest, size);
}
console.log("Largest deployment asset in bytes", largest);
