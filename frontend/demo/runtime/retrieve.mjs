import MiniSearch from "minisearch";
import { get, set } from "idb-keyval";
import { options, rank, fuse, keyword } from "./search.mjs";
import { pipeline } from "./model.mjs";

let index, encoder, vectors;
async function load(info, path) {
  const url = "/public-data/" + info.slug + "/" + path;
  const key = info.version + ":" + url;
  const cached = await get(key).catch(() => null);
  if (cached) return cached;
  const res = await fetch(url);
  if (!res.ok) throw Error("Data unavailable");
  const value = path.endsWith(".bin")
    ? new Float32Array(await res.arrayBuffer())
    : await res.json();
  await set(key, value).catch(() => {});
  return value;
}
async function embed(info, query) {
  const [name, revision] = info.model.split("@");
  encoder ??= pipeline("feature-extraction", name, {
    revision,
    dtype: "fp32",
    device: "wasm",
  });
  const result = await (
    await encoder
  )(info.prefix + query, { pooling: "cls", normalize: true });
  return result.data;
}
self.onmessage = async ({ data: { id, info, query, semantic, probe } }) => {
  try {
    if (probe)
      return self.postMessage({ id, vector: await embed(info, query) });
    const parts = Array.from(
      { length: Math.ceil(info.count / info.shard) },
      (_, i) => i,
    );
    index ??= load(info, "keyword-index/index.json").then((data) =>
      MiniSearch.loadJS(data, options),
    );
    const words = keyword(await index, query);
    async function show(ids, mode) {
      const chunks = await Promise.all(
        ids.map(
          async (id) =>
            (
              await load(
                info,
                "chunks/" + Math.floor(id / info.shard) + ".json",
              )
            )[id % info.shard],
        ),
      );
      self.postMessage({ id, chunks, mode });
    }
    await show(fuse(words), "Keyword");
    if (!semantic) return;
    try {
      const vector = await embed(info, query);
      vectors ??= Promise.all(
        parts.map((i) => load(info, "embeddings/" + i + ".bin")),
      );
      await show(fuse(words, rank(vector, await vectors)), "Hybrid");
    } catch {
      encoder = vectors = null;
      self.postMessage({ id, mode: "Keyword · embeddings unavailable" });
    }
  } catch {
    index = null;
    self.postMessage({ id, mode: "Search unavailable. Please retry." });
  }
};
