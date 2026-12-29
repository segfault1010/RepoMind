import { test, expect, type Page } from "@playwright/test";

async function showFiles(page: Page) {
  const button = page.getByRole("button", { name: "Files", exact: true });
  if (await button.isVisible()) await button.click();
}
async function plain(page: Page) {
  await page.getByRole("button", { name: "Plain text", exact: true }).click();
}

test("import, inspect escaped source, reopen on reload and remove", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  let present = false,
    finished = false;
  const repo = {
    id: 42,
    owner: "example",
    name: "demo",
    github_url: "https://github.com/example/demo",
    default_branch: "main",
  };
  const file = { id: 5, path: "src/app.py", language: "python", line_count: 1 };
  await page.route(/\/api\/v1\/repos(\?|\/|$)/, async (route) => {
    const req = route.request(),
      path = new URL(req.url()).pathname;
    if (req.method() === "POST") {
      if (req.postDataJSON().url === "https://example.org/invalid")
        return route.fulfill({
          status: 422,
          json: { detail: "Expected GitHub URL" },
        });
      expect(req.postDataJSON()).toEqual({ url: repo.github_url });
      present = true;
      return route.fulfill({ status: 202, json: { repository_id: 42 } });
    }
    if (req.method() === "DELETE") {
      present = false;
      return route.fulfill({ status: 204 });
    }
    if (path.endsWith("/status"))
      return route.fulfill({
        json: {
          status: finished ? "FETCHED" : "FETCHING",
          processed_files: finished ? 2 : 1,
          total_files: 2,
          commit_sha: "abc1234",
        },
      });
    if (path.endsWith("/tree"))
      return route.fulfill({
        json: [file, { ...file, id: 6, path: "README.md" }],
      });
    if (path.endsWith("/files/6"))
      return route.fulfill({ json: { ...file, id: 6, content: "Read me" } });
    if (path.endsWith("/files/5"))
      return route.fulfill({
        json: { ...file, content: "<script>throw 'unsafe'</script>" },
      });
    return route.fulfill({ json: present ? [repo] : [] });
  });
  await page.goto("/");
  await expect(page.getByText("No repositories yet")).toBeVisible();
  await page.getByRole("textbox").fill("https://example.org/invalid");
  await page.getByRole("button", { name: "Import repository" }).click();
  await expect(page.getByText("Expected GitHub URL")).toBeVisible();
  await page.getByRole("textbox").fill(repo.github_url);
  await expect(page.getByText("Expected GitHub URL")).toHaveCount(0);
  await page.getByRole("button", { name: "Import repository" }).click();
  await expect(page.getByRole("progressbar")).toBeVisible();
  await expect(page.getByRole("progressbar")).toHaveAttribute("value", "1");
  finished = true;
  await plain(page);
  await expect(page.locator("article pre")).toHaveText("Read me");
  await showFiles(page);
  await page.getByRole("button", { name: "app.py" }).click();
  await plain(page);
  await expect(page.locator("article pre")).toContainText("<script>");
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBeTruthy();
  await page.reload();
  await expect(page.getByText("Fetched", { exact: true })).toBeVisible();
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Remove local snapshot" }).click();
  await expect(page.getByText("No repositories yet")).toBeVisible();
  expect(errors).toEqual([]);
});

test("retry a failed import without adding a duplicate", async ({ page }) => {
  let attempts = 0;
  const repo = {
    id: 3,
    owner: "demo",
    name: "retry",
    github_url: "https://github.com/demo/retry",
    default_branch: "main",
  };
  await page.route(/\/api\/v1\/repos(\?|\/|$)/, async (route) => {
    const req = route.request();
    if (req.method() === "POST") {
      attempts++;
      expect(req.postDataJSON()).toEqual({ url: repo.github_url });
      return route.fulfill({ status: 202, json: { repository_id: 3 } });
    }
    if (req.url().endsWith("/status")) {
      return route.fulfill({
        json: attempts
          ? { status: "QUEUED" }
          : { status: "FAILED", error_message: "GitHub rate limit" },
      });
    }
    return route.fulfill({ json: [repo] });
  });
  await page.goto("/");
  await expect(page.getByText(/GitHub rate limit/)).toBeVisible();
  await page.getByRole("button", { name: "Retry import" }).click();
  await expect(page.getByText("Queued for import")).toBeVisible();
  expect(attempts).toBe(1);
  await expect(page.getByText("1 saved")).toBeVisible();
});

test("inspect a parsed symbol after Unicode text and return to the full file", async ({
  page,
}) => {
  const repo = {
    id: 11,
    owner: "demo",
    name: "parsed",
    github_url: "https://github.com/demo/parsed",
    default_branch: "main",
  };
  const file = {
    id: 27,
    path: "src/entry.py",
    language: "python",
    line_count: 3,
  };
  const prefix = "# 🦊\r\n";
  const code = "def load():\r\n    pass";
  await page.route(/\/api\/v1\/repos(\?|\/|$)/, (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/status"))
      return route.fulfill({
        json: { status: "PARSED", total_chunks: 2, commit_sha: "abc1234" },
      });
    if (path.endsWith("/tree")) return route.fulfill({ json: [file] });
    if (path.endsWith("/files/27"))
      return route.fulfill({
        json: {
          ...file,
          content: prefix + code,
          chunks: [
            {
              id: 1,
              symbol_type: "module",
              symbol_name: null,
              start_line: 1,
              end_line: 1,
              start_char: 0,
              char_count: 5,
              token_count: 18,
            },
            {
              id: 2,
              symbol_type: "function",
              symbol_name: "load",
              start_line: 2,
              end_line: 3,
              start_char: 5,
              char_count: code.length,
              token_count: 25,
            },
          ],
        },
      });
    return route.fulfill({ json: [repo] });
  });
  await page.goto("/");
  const picker = page.getByRole("combobox", { name: "Browse source chunks" });
  await expect(page.getByText("Parsed", { exact: true })).toBeVisible();
  await picker.selectOption("2");
  await expect(page.locator(".range-highlight").first()).toBeVisible();
  await plain(page);
  await expect(page.locator("pre")).toHaveText(code);
  await expect(page.getByText("function · 25 tokens")).toBeVisible();
  await expect(picker.locator("option:checked")).toContainText("load · L2–3");
  await picker.selectOption("");
  await expect(page.locator("pre")).toHaveText(prefix + code);
});

test("search recovers from errors and opens the matched file and symbol", async ({
  page,
}) => {
  const repo = {
    id: 9,
    name: "search",
    owner: "demo",
    default_branch: "main",
    github_url: "https://github.com/demo/search",
  };
  const files = [
    { id: 4, path: "README.md", language: "markdown", line_count: 1 },
    { id: 5, path: "src/db.py", language: "python", line_count: 2 },
  ];
  const content = "def connect(): pass";
  const chunk = {
    id: 11,
    symbol_type: "function",
    symbol_name: "connect",
    start_line: 2,
    end_line: 2,
    start_char: 4,
    char_count: content.length,
    token_count: 24,
  };
  let attempts = 0;
  await page.route(/\/api\/v1\/repos(\?|\/|$)/, (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/status"))
      return route.fulfill({
        json: { status: "READY", total_chunks: 1, commit_sha: "abcdef0" },
      });
    if (path.endsWith("/tree")) return route.fulfill({ json: files });
    if (path.endsWith("/files/4"))
      return route.fulfill({
        json: { ...files[0], content: "Read me", chunks: [] },
      });
    if (path.endsWith("/files/5"))
      return route.fulfill({
        json: { ...files[1], content: "# 🐘\n" + content, chunks: [chunk] },
      });
    if (path.endsWith("/9/search")) {
      expect(route.request().postDataJSON()).toEqual({
        mode: "semantic",
        query: "connect to database",
      });
      if (++attempts === 1)
        return route.fulfill({
          status: 503,
          json: { detail: "Search model unavailable." },
        });
      if (attempts === 2) return route.fulfill({ json: [] });
      return route.fulfill({
        json: [
          {
            ...chunk,
            chunk_id: 11,
            file_id: 5,
            path: files[1].path,
            score: 0.789,
            content,
          },
        ],
      });
    }
    return route.fulfill({ json: [repo] });
  });
  await page.goto("/");
  const input = page.getByLabel("Search repository");
  const search = page.getByRole("button", { name: "Search", exact: true });
  await expect(search).toBeDisabled();
  await page.getByRole("button", { name: "Filters" }).click();
  await page.getByLabel("Retrieval mode").selectOption("semantic");
  await input.fill(" connect to database ");
  await search.click();
  await expect(page.locator(".semantic").getByRole("alert")).toContainText(
    "Search model unavailable",
  );
  await search.click();
  await expect(
    page.getByText("No matches. Try a different name or clear your filters."),
  ).toBeVisible();
  await search.click();
  await page.getByRole("button", { name: /Cosine 0.789/ }).click();
  await expect(page.locator(".range-highlight").first()).toBeVisible();
  await plain(page);
  await expect(page.locator("pre")).toHaveText(content);
  await expect(page.getByLabel("Browse source chunks")).toHaveValue("11");
  await showFiles(page);
  await page.getByRole("button", { name: "db.py", exact: true }).click();
  await expect(page.locator("pre")).toHaveText("# 🐘\n" + content);
  await showFiles(page);
  // Move back to search before the next paint. Deferred viewer focus must
  // not redirect the user's next keystroke away from the input.
  await page
    .getByRole("button", { name: "db.py", exact: true })
    .evaluate(async (button) => {
      (button as HTMLButtonElement).click();
      await Promise.resolve();
      document
        .querySelector<HTMLInputElement>('[aria-label="Search repository"]')!
        .focus();
      await new Promise(requestAnimationFrame);
    });
  await expect(input).toBeFocused();
  await input.clear();
  await expect(page.locator(".matches button")).toHaveCount(0);
});

test("editor download failure leaves readable source and reload recovers", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const file = {
    id: 1,
    path: "README.md",
    language: "markdown",
    line_count: 1,
  };
  await page.route("**/api/v1/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/auth/session"))
      return route.fulfill({ json: { enabled: false } });
    if (path.endsWith("/repos"))
      return route.fulfill({
        json: [
          {
            id: 7,
            owner: "demo",
            name: "test",
            github_url: "https://github.com/demo/test",
            default_branch: "main",
          },
        ],
      });
    if (path.endsWith("/status"))
      return route.fulfill({
        json: { status: "FETCHED", commit_sha: "abc1234" },
      });
    if (path.endsWith("/tree")) return route.fulfill({ json: [file] });
    return route.fulfill({ json: { ...file, content: "Offline source" } });
  });
  await page.route("**/monaco/vs/loader.js", (route) => route.abort(), {
    times: 1,
  });
  await page.goto("/");
  await expect(page.getByText(/Editor unavailable/)).toBeVisible();
  await expect(page.locator("article pre")).toHaveText("Offline source");
  await page.reload();
  await expect(page.locator(".monaco-editor .view-lines")).toContainText(
    "Offline",
  );
  expect(errors).toEqual([]);
});
