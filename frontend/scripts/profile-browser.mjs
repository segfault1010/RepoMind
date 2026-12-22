// Run separately from CI. Only the pinned BGE encoder is needed, never hosted AI.
import { chromium } from "@playwright/test";
import { readFile, writeFile } from "node:fs/promises";
import assert from "node:assert/strict";

const origin =
  process.env.PUBLIC_URL || "https://repomind.repomind-labs.workers.dev";
const questions = (await readFile("../evaluation/questions.jsonl", "utf8"))
  .trim()
  .split("\n")
  .map(JSON.parse);
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH,
});
try {
  const page = await browser.newPage();
  page.on("requestfailed", (r) =>
    console.warn(r.url().split("?")[0], r.failure().errorText),
  );
  page.on("response", (r) => {
    if (!r.ok() && r.status() >= 400)
      console.warn(r.status(), r.url().split("?")[0]);
  });
  page.on("console", (m) => {
    if (m.type() === "error")
      console.warn(m.text().split("?")[0].slice(0, 150));
  });
  const startup = [],
    rows = [],
    downloads = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.endsWith("/onnx/model.onnx"))
      downloads.push(request.url());
  });
  for (const repo of new Set(questions.map((q) => q.repo))) {
    const slug = repo.split("/")[1];
    const corpus = questions.filter((q) => q.repo === repo);
    await page.goto(origin + "/" + slug + "/", {
      waitUntil: "domcontentloaded",
    });
    await page.getByLabel("Browse files").waitFor();
    startup.push(await page.evaluate(() => performance.now()));
    const results = await page.evaluate(
      async ({ slug, corpus }) => {
        const info = await (
          await fetch("/public-data/" + slug + "/manifest.json")
        ).json();
        const worker = new Worker("/retrieve.js", { type: "module" });
        try {
          const rows = [];
          for (const q of corpus) {
            if (q.commit !== info.sha) throw Error("Unexpected snapshot");
            const start = performance.now();
            await new Promise((resolve, reject) => {
              const deadline = setTimeout(
                () => reject(Error("Retrieval timed out")),
                240000,
              );
              worker.onerror = () => reject(Error("Search worker failed"));
              worker.onmessage = ({ data }) => {
                if (!data.chunks || data.id !== q.id)
                  return reject(Error(data.mode));
                rows.push({
                  id: q.id,
                  mode: data.mode,
                  ms: performance.now() - start,
                  top5: data.chunks
                    .slice(0, 5)
                    .map((c) => [c.path, c.start, c.end]),
                });
                if (data.mode === "Hybrid") {
                  clearTimeout(deadline);
                  resolve();
                }
              };
              worker.postMessage({
                id: q.id,
                query: q.question,
                info,
                semantic: true,
              });
            });
          }
          return rows;
        } finally {
          worker.terminate();
        }
      },
      { slug, corpus },
    );
    rows.push(...results);
    console.log(repo, results.length, "rankings");
  }
  assert.equal(
    downloads.length,
    1,
    "Expected a single BGE model download across all repositories",
  );
  const report = { origin, startup_ms: startup, downloads: downloads.length };
  for (const mode of ["Keyword", "Hybrid"]) {
    const subset = rows.filter((r) => r.mode === mode);
    assert.equal(subset.length, questions.length);
    const times = subset.map((r) => r.ms).sort((a, b) => a - b);
    const scores = [];
    for (const row of subset) {
      const q = questions.find((q) => q.id === row.id);
      if (!q.answerable) continue;
      const ranks = q.evidence
        .map(
          (e) =>
            row.top5.findIndex(
              ([path, start, end]) =>
                path === e.path && start <= e.line && end >= e.line,
            ) + 1,
        )
        .filter(Boolean);
      scores.push({
        hit: Number(ranks.length > 0),
        recall: ranks.length / q.evidence.length,
        rr: ranks.length ? 1 / Math.min(...ranks) : 0,
      });
    }
    const mean = (key) =>
      scores.reduce((sum, s) => sum + s[key], 0) / scores.length;
    function percentile(p) {
      const x = p * (times.length - 1);
      return (
        times[Math.floor(x)] +
        (times[Math.ceil(x)] - times[Math.floor(x)]) * (x % 1)
      );
    }
    report[mode] = {
      questions: subset.length,
      answerable: scores.length,
      hit: mean("hit"),
      recall: mean("recall"),
      rr: mean("rr"),
      p50_ms: percentile(0.5),
      p95_ms: percentile(0.95),
      first_ms: subset[0].ms,
    };
  }
  console.log(report);
  await writeFile(
    "../.local/browser-profile.json",
    JSON.stringify(report, null, 2) + "\n",
  );
} finally {
  await browser.close();
}
