import { test, expect } from "@playwright/test";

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
  await page.getByRole("textbox").fill(repo.github_url);
  await page.getByRole("button", { name: "Import repository" }).click();
  await expect(page.getByRole("progressbar")).toBeVisible();
  await expect(page.getByRole("progressbar")).toHaveAttribute("value", "1");
  finished = true;
  await expect(page.locator("pre")).toHaveText("Read me");
  await page.getByRole("button", { name: "app.py" }).click();
  await expect(page.locator("pre")).toContainText("<script>");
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
  await expect(page.locator("pre")).toHaveText(code);
  await expect(page.getByText("function · 25 tokens")).toBeVisible();
  await expect(picker.locator("option:checked")).toContainText("load · L2–3");
  await picker.selectOption("");
  await expect(page.locator("pre")).toHaveText(prefix + code);
});
