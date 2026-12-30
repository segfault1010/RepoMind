import { chromium, firefox, webkit, expect } from "@playwright/test";
import assert from "node:assert/strict";

const origin = new URL(process.argv[2]).origin;
for (const [engine, width, executablePath] of [
  [chromium, 375, process.env.CHROMIUM_PATH],
  [firefox, 1366],
  [webkit, 768, process.env.WEBKIT_PATH],
]) {
  const browser = await engine.launch({ executablePath });
  try {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("response", (r) => {
      if (r.status() >= 400) console.error(r.status(), r.url());
    });
    const button = (name) => page.getByRole("button", { name, exact: true });
    await page.goto(origin);
    const link = page.getByRole("link", { name: "Try Live Demo" });
    await expect(link).toBeVisible();
    if (process.env.SHOTS)
      await page.screenshot({
        path: process.env.SHOTS + "/home" + width + ".png",
      });
    await link.click();
    await expect(page).toHaveURL(origin + "/demo");
    page.on("request", (r) => {
      if (new URL(r.url()).pathname.startsWith("/api/v1/"))
        errors.push(r.url());
    });
    const picker = page.getByLabel("Example repository");
    for (const [slug, file] of [
      ["flask", "app.py"],
      ["click", "core.py"],
      ["requests", "sessions.py"],
    ]) {
      await picker.selectOption(slug);
      await expect(page.locator("article .bar span[title]")).toHaveText(
        "src/" + slug + "/" + file,
      );
      await expect(page.getByLabel("Browse source chunks")).toBeVisible();
      await expect(
        page.locator("article .monaco-editor .view-line").first(),
      ).toBeVisible({ timeout: 15000 });
      await button("Repository summary").click();
      await expect(page.locator(".repo-summary button").first()).toBeVisible();
      await button("Repository summary").click();
      await button("Dependency graph").click();
      await expect(page.getByLabel("Find graph file")).toBeVisible();
      await expect(
        page.locator(".react-flow__edge-path").first(),
      ).toBeAttached();
      await expect(page.locator(".dep-focus").first()).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog")).toHaveCount(0);
    }
    await expect(
      page.getByRole("button", { name: "Conversation history" }),
    ).toHaveCount(0);
    assert.equal(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
      true,
    );
    if (process.env.SHOTS)
      await page.screenshot({
        path: process.env.SHOTS + "/demo" + width + ".png",
      });
    await expect(page.getByLabel("Retrieval mode")).toBeHidden();
    await expect(page.getByLabel("Search repository")).toHaveValue(
      "Session.request",
    );
    const extraFiles = [];
    const watch = (request) => {
      if (new URL(request.url()).pathname.includes("/requests/files/"))
        extraFiles.push(request.url());
    };
    page.on("request", watch);
    await button("Search").click();
    const suggested = page.locator(".matches > button").first();
    await expect(suggested.locator("span")).toHaveText("Session.request", {
      timeout: 60000,
    });
    await suggested.click();
    await expect(page.locator(".range-highlight").first()).toBeVisible();
    page.off("request", watch);
    assert.deepEqual(
      extraFiles,
      [],
      "Opening the suggested symbol should reuse sessions.py",
    );
    await button("Filters").click();
    await page
      .getByLabel("Retrieval mode")
      .selectOption(
        width === 375 ? "semantic" : width === 768 ? "hybrid" : "keyword",
      );
    await button("Search").click();
    const result = page.locator(".matches > button").first();
    await expect(result).toBeVisible({ timeout: 60000 });
    await result.click();
    await expect(page.getByLabel("Browse source chunks")).not.toHaveValue("");
    await expect(page.locator(".range-highlight").first()).toBeVisible({
      timeout: 15000,
    });
    if (width === 375) {
      if (await button("Ask AI").isVisible()) await button("Ask AI").click();
      await page.locator(".intro button").first().click();
      await button("Send question").click();
      const citation = page.locator(".citation button").first();
      await expect(citation).toBeVisible({ timeout: 120000 });
      await citation.click();
      await expect(page.locator(".range-highlight").first()).toBeVisible();
      if (await button("Ask AI").isVisible()) await button("Ask AI").click();
      await button("New conversation").click();
      await expect(page.locator(".citation")).toHaveCount(0);
    }
    await page.reload();
    await expect(picker).toHaveValue("requests");
    assert.deepEqual(errors, []);
    console.log(engine.name(), width, "guest demo passed");
  } finally {
    await browser.close();
  }
}
