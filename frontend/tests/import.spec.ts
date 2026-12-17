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
