import { chromium, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { once } from "node:events";
import assert from "node:assert/strict";

const port = process.env.TEST_PORT || "3467";
const origin = process.env.PUBLIC_URL || "http://127.0.0.1:" + port;
const server = process.env.PUBLIC_URL
  ? null
  : spawn(
      "python3",
      [
        "-u",
        "-m",
        "http.server",
        port,
        "--bind",
        "127.0.0.1",
        "--directory",
        "demo/out",
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
try {
  if (server) await once(server.stdout, "data");
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
  });
  try {
    const page = await browser.newPage();
    const errors = [];
    const modelRequests = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (
        url.pathname === "/transformers.min.js" ||
        url.hostname === "huggingface.co"
      )
        modelRequests.push(url.pathname);
    });
    if (process.env.PUBLIC_URL) {
      // The hosted site must work with no path to local development services.
      await page.route(
        /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/)/,
        (route) => {
          errors.push("Unexpected local dependency");
          return route.abort();
        },
      );
    }
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("requestfailed", (req) =>
      console.log(req.url().split("?")[0], req.failure().errorText),
    );
    page.on("console", (m) => {
      if (m.type() === "error") console.log(m.text().slice(0, 200));
    });
    await page.goto(origin);
    await expect(page.locator(".card")).toHaveCount(3);
    for (const [slug, query] of [
      ["requests", "Session"],
      ["click", "Command"],
      ["flask", "dispatch_request"],
    ]) {
      await page.setViewportSize({
        width: slug === "click" ? 375 : 1366,
        height: 820,
      });
      await page.goto(origin + "/" + slug + "/");
      await expect(page.getByLabel("Browse files")).toBeVisible();
      const suggested = page.getByLabel("Search code");
      await expect(suggested).toHaveValue(
        slug === "requests"
          ? "Session.request"
          : slug === "click"
            ? "Command.invoke"
            : "dispatch_request",
      );
      await page.getByRole("button", { name: "Search", exact: true }).click();
      await expect(page.locator(".result").first()).toBeVisible();
      await suggested.fill(query);
      await page.getByRole("button", { name: "Search", exact: true }).click();
      await expect(page.locator(".result strong").first()).toContainText(query);
      await page.locator(".result").first().click();
      await expect(page.locator(".selected")).toBeVisible();
      assert(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      );
      console.log(slug, await page.locator(".source a").textContent());
    }
    assert.deepEqual(
      modelRequests,
      [],
      "Keyword search must not download models",
    );
    if (process.env.PUBLIC_URL) {
      for (const file of ["retrieve.js", "generate.js"]) {
        const response = await page.request.get(origin + "/" + file);
        assert.equal(response.headers()["referrer-policy"], "no-referrer");
      }
    }
    await page.route("**/api/chat", (r) =>
      r.fulfill({ status: 429, json: { error: "Quota exhausted" } }),
    );
    await page.getByText("Ask AI", { exact: true }).click();
    await expect(page.locator("aside")).toContainText("quota");
    const fallback = page.getByRole("button", { name: /Download & run/ });
    await expect(fallback).toBeVisible();
    if (process.env.LIVE_BROWSER_AI) {
      await fallback.click();
      await expect(page.locator("summary").first()).toContainText("Browser", {
        timeout: 600000,
      });
      console.log("Qwen", await page.locator("article").first().innerText());
    }
    await page.unroute("**/api/chat");
    if (!process.env.PUBLIC_URL)
      await page.route("**/api/chat", (r) =>
        r.fulfill({
          body:
            JSON.stringify({
              text: "Request dispatch [1]",
              refs: [
                { number: 1, id: r.request().postDataJSON().source_ids[0] },
              ],
            }) + "\n",
        }),
      );
    else {
      await page
        .getByLabel("Search code")
        .fill(
          "How does Flask.dispatch_request handle automatic OPTIONS requests?",
        );
      await page.getByRole("button", { name: "Search", exact: true }).click();
      await expect(page.locator(".result").first()).toBeVisible();
    }
    await page.getByText("Ask AI", { exact: true }).click();
    await expect(page.locator("summary").first()).toContainText("Cloudflare", {
      timeout: 95000,
    });
    await expect(page.locator("details").first().locator("strong")).toHaveText(
      "Citations",
    );
    if (process.env.PUBLIC_URL) {
      await expect(page.locator("article").first()).toContainText(/options/i);
      await expect(page.locator("article").first()).not.toContainText(
        /MethodView|View class/,
      );
      await expect(page.locator("details button").first()).toContainText(
        "src/flask/app.py",
      );
    }
    console.log("Hosted", await page.locator("article").first().innerText());
    await page.reload();
    await page.locator("details button").first().click({ timeout: 10000 });
    await expect(page.locator(".selected")).toBeVisible();
    await page.getByText("Clear history").click();
    if (process.env.LIVE_BGE) {
      const probe = JSON.parse(await readFile("../.local/p10-probe.json"));
      const result = await page.evaluate(async (query) => {
        const info = await (
          await fetch("/public-data/flask/manifest.json")
        ).json();
        const worker = new Worker("/retrieve.js", { type: "module" });
        return new Promise((resolve, reject) => {
          worker.onmessage = (e) => {
            worker.terminate();
            resolve(e.data);
          };
          worker.onerror = () => reject(Error("BGE worker error"));
          worker.postMessage({ query, info, probe: true });
        });
      }, probe.query);
      assert(result.vector, result.mode);
      const cosine = probe.vector.reduce(
        (v, x, i) => v + x * result.vector[i],
        0,
      );
      console.log("Browser to Python BGE similarity", cosine);
      assert(cosine > 0.9999);
      await page.getByRole("checkbox").check();
      await page.getByLabel("Search code").fill(probe.query);
      await page.getByRole("button", { name: "Search", exact: true }).click();
      await expect(page.getByRole("status")).toHaveText("Hybrid", {
        timeout: 120000,
      });
      await page.reload();
    }
    await page.route("**/keyword-index/index.json", (r) => r.abort());
    await page.route("**/transformers.min.js", (r) => r.abort());
    await page.getByRole("checkbox").check();
    await page.getByLabel("Search code").fill("request");
    await page.getByRole("button", { name: "Search", exact: true }).click();
    await expect(page.getByRole("status")).toContainText(
      "embeddings unavailable",
    );
    await expect(page.locator(".result").first()).toBeVisible();
    await page.route("**/api/chat", (r) => r.fulfill({ status: 503 }));
    await page.getByText("Ask AI", { exact: true }).click();
    await fallback.click();
    await expect(page.locator("aside")).toContainText("Browser AI unavailable");
    await page.locator(".result").first().click();
    await expect(page.locator(".selected")).toBeVisible();
    assert.deepEqual(errors, []);
    console.log("Public checks passed");
  } finally {
    await browser.close();
  }
} finally {
  server?.kill();
}
