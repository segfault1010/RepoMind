import { build } from "esbuild";
import MiniSearch from "minisearch";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { options } from "../demo/runtime/search.mjs";
const root = "demo/public/";
const data = root + "public-data/";
const read = async (path) => JSON.parse(await readFile(data + path, "utf8"));
for (const { slug } of await read("repositories.json")) {
  const info = await read(slug + "/manifest.json");
  const hash = createHash("sha256").update(info.sha).update(info.model);
  await mkdir(data + slug + "/keyword-index", { recursive: true });
  const index = new MiniSearch(options);
  for (let i = 0; i < Math.ceil(info.count / info.shard); i++) {
    const chunks = await read(slug + "/chunks/" + i + ".json");
    index.addAll(chunks);
    hash
      .update(JSON.stringify(chunks))
      .update(await readFile(data + slug + "/embeddings/" + i + ".bin"));
  }
  const serialized = JSON.stringify(index);
  if (Buffer.byteLength(serialized) >= 10 * 1024 ** 2)
    throw Error("Oversize index");
  hash.update(serialized);
  await writeFile(data + slug + "/keyword-index/index.json", serialized);
  await writeFile(
    data + slug + "/manifest.json",
    JSON.stringify({ ...info, version: hash.digest("hex") }),
  );
}
await copyFile("demo/_headers", root + "_headers");
await copyFile("src/app/icon.svg", root + "icon.svg");
for (const file of [
  "transformers.min.js",
  "ort-wasm-simd-threaded.jsep.mjs",
  "ort-wasm-simd-threaded.jsep.wasm",
])
  await copyFile(
    "node_modules/@huggingface/transformers/dist/" + file,
    root + file,
  );
await build({
  entryPoints: ["demo/runtime/retrieve.mjs", "demo/runtime/generate.mjs"],
  format: "esm",
  bundle: true,
  external: ["/transformers.min.js"],
  outdir: root,
  minify: true,
});
