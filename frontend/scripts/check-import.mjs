// Opt-in network test. Use a disposable, empty database and queue.
import { chromium, expect } from "@playwright/test";
import assert from "node:assert/strict";

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH,
});
try {
  const page = await browser.newPage();
  const errors = [];
  const monaco = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.startsWith("/monaco/"))
      monaco.push(request.url());
  });
  await page.goto("http://127.0.0.1:3000/");
  await expect(page.getByText("No repositories yet")).toBeVisible();
  assert.equal(
    monaco.length,
    0,
    "Monaco should load only after opening source",
  );
  const url = "https://github.com/pypa/sampleproject";
  await page.getByLabel("GitHub repository URL").fill(url);
  const submission = page.waitForResponse(
    (r) => r.url().endsWith("/api/v1/repos") && r.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Import repository" }).click();
  const accepted = await submission;
  assert.equal(accepted.status(), 202);
  const id = (await accepted.json()).repository_id;
  await expect(page.getByRole("progressbar")).toBeVisible({ timeout: 15000 });
  const ready = page.getByText("Ready", { exact: true });
  await expect(ready.or(page.locator("main [role=alert]"))).toBeVisible({
    timeout: 120000,
  });
  assert(await ready.isVisible(), await page.locator("main").innerText());
  const search = page.getByLabel("Search repository");
  await search.fill("simple.py");
  await search.press("Enter");
  await page.locator(".matches>button").first().click();
  await expect(page.locator(".range-highlight").first()).toBeVisible({
    timeout: 15000,
  });
  assert(monaco.length > 0);
  const status = await page.request.get(
    "http://127.0.0.1:3000/api/v1/repos/" + id + "/status",
  );
  const { total_chunks, commit_sha } = await status.json();
  assert(total_chunks > 0 && /^[a-f0-9]{40}$/.test(commit_sha));
  await page.reload();
  await expect(ready).toBeVisible();
  const removal = page.waitForResponse(
    (r) =>
      r.url().endsWith("/api/v1/repos/" + id) &&
      r.request().method() === "DELETE",
  );
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Remove local snapshot" }).click();
  assert.equal((await removal).status(), 204);
  await expect(page.getByText("No repositories yet")).toBeVisible();
  assert.deepEqual(errors, []);
  console.log(
    "Live import, worker, search, lazy Monaco, reload and deletion passed",
    commit_sha,
    total_chunks,
  );
} finally {
  await browser.close();
}
