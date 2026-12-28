import { expect, test } from "@playwright/test";

test("signed-out workspace hides repository data until sign-in", async ({
  page,
}) => {
  let calls = 0;
  await page.route("**/api/v1/**", (route) => {
    if (route.request().url().endsWith("/auth/session"))
      return route.fulfill({ json: { enabled: true, login: null } });
    calls++;
    return route.fulfill({ status: 401 });
  });
  await page.goto("/");
  await expect(page.getByText(/This server stores/)).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Continue with GitHub" }),
  ).toHaveAttribute("href", "/api/v1/auth/login");
  await expect(page.getByLabel("GitHub repository URL")).toHaveCount(0);
  expect(calls).toBe(0);
});

test("signed-in private workspace, PR summary, retention and logout", async ({
  page,
}) => {
  let signedIn = true;
  let expires: string | null = null;
  await page.route("**/api/v1/**", (route) => {
    const req = route.request(),
      path = new URL(req.url()).pathname;
    if (path.endsWith("/auth/session"))
      return route.fulfill({
        json: {
          enabled: true,
          login: signedIn ? "alice" : null,
          install_url: "https://github.com/apps/test/installations/new",
        },
      });
    if (path.endsWith("/auth/logout")) {
      signedIn = false;
      return route.fulfill({ status: 204 });
    }
    if (path.endsWith("/repos"))
      return route.fulfill({
        json: [
          {
            id: 7,
            owner: "example",
            name: "internal",
            private: true,
            default_branch: "main",
            expires_at: expires,
            github_url: "https://github.com/example/internal",
          },
        ],
      });
    if (path.endsWith("/status"))
      return route.fulfill({
        json: {
          id: 1,
          status: "READY",
          total_chunks: 0,
          commit_sha: "ab12345",
        },
      });
    if (path.endsWith("/pulls/5"))
      return route.fulfill({
        json: {
          title: "Fix parser",
          number: 5,
          state: "open",
          url: "https://github.com/example/internal/pull/5",
          summary: "2 commits",
          files: [
            {
              filename: "src/parser.py",
              status: "modified",
              additions: 10,
              deletions: 2,
            },
          ],
        },
      });
    if (path.endsWith("/retention")) {
      expect(req.postDataJSON()).toEqual({ days: 7 });
      expires = "2031-01-01T00:00:00Z";
      return route.fulfill({ json: { expires_at: expires } });
    }
    return route.fulfill({ json: [] });
  });
  await page.goto("/");
  await expect(page.getByText("@alice")).toBeVisible();
  await expect(page.getByRole("heading", { name: /Private/ })).toBeVisible();
  await page.getByText("Pull requests & retention").click();
  await page.getByLabel("Pull request number").fill("5");
  await page.getByRole("button", { name: "Summarize PR" }).click();
  await expect(page.getByText(/src\/parser.py/)).toBeVisible();
  const retention = page.getByLabel("Automatic deletion");
  const save = page.getByRole("button", { name: "Save retention" });
  await expect(retention).toHaveValue("");
  await expect(save).toBeDisabled();
  await retention.selectOption("7");
  await page.getByRole("button", { name: "Save retention" }).click();
  await expect(page.getByText(/Scheduled deletion/)).toBeVisible();
  await expect(retention).toHaveValue("current");
  await page.reload();
  await page.getByText(/Pull requests & retention/).click();
  await expect(retention).toHaveValue("current");
  await expect(save).toBeDisabled();
  await retention.selectOption("");
  await expect(save).toBeEnabled();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBeTruthy();
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByText("Continue with GitHub")).toBeVisible();
  await expect(page.getByText("@alice")).toHaveCount(0);
});

test("an open private workspace follows a pushed commit without requesting sync", async ({
  page,
}) => {
  await page.clock.install();
  let pushed = false;
  const writes: string[] = [];
  await page.route("**/api/v1/**", (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() !== "GET") writes.push(path);
    if (path.endsWith("/auth/session"))
      return route.fulfill({
        json: {
          enabled: true,
          login: "alice",
          install_url: "https://github.com/apps/test/installations/new",
        },
      });
    if (path.endsWith("/repos"))
      return route.fulfill({
        json: [
          {
            id: 7,
            owner: "example",
            name: "private",
            private: true,
            default_branch: "main",
            github_url: "https://github.com/example/private",
          },
        ],
      });
    if (path.endsWith("/status"))
      return route.fulfill({
        json: {
          id: pushed ? 2 : 1,
          status: "READY",
          total_chunks: 0,
          commit_sha: pushed ? "def9876" : "abc1234",
        },
      });
    return route.fulfill({ json: [] });
  });
  await page.goto("/");
  await expect(page.getByRole("link", { name: "abc1234" })).toBeVisible();
  pushed = true;
  await page.clock.fastForward(61000);
  await expect(page.getByRole("link", { name: "def9876" })).toBeVisible();
  await expect(page.getByRole("link", { name: "abc1234" })).toHaveCount(0);
  expect(writes).toEqual([]);
});

test("quota pause keeps the previous commit usable and recovers without a click", async ({
  page,
}) => {
  await page.clock.install();
  let paused = true,
    reads = 0;
  const active = {
    id: 1,
    status: "READY",
    commit_sha: "abc1234",
    total_chunks: 0,
  };
  await page.route("**/api/v1/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/auth/session"))
      return route.fulfill({ json: { enabled: true, login: "alice" } });
    if (path.endsWith("/repos"))
      return route.fulfill({
        json: [
          {
            id: 7,
            owner: "test",
            name: "fixture",
            default_branch: "main",
            github_url: "https://github.com/test/fixture",
          },
        ],
      });
    if (path.endsWith("/status")) {
      reads++;
      return route.fulfill({
        json: paused
          ? {
              id: 2,
              status: "PAUSED",
              active,
              error_message: "Daily AI allowance used up.",
              retry_at: Math.floor(Date.now() / 1000) + 3600,
            }
          : { ...active, id: 2, commit_sha: "def9876" },
      });
    }
    return route.fulfill({ json: [] });
  });
  await page.goto("/");
  await expect(
    page.getByText(/Sync paused.*retry automatically/),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Sync", exact: true }),
  ).toBeDisabled();
  await expect(page.getByRole("link", { name: "abc1234" })).toBeVisible();
  await page.clock.fastForward(30000);
  expect(reads).toBe(1);
  paused = false;
  await page.clock.fastForward(901000);
  await expect(page.getByRole("link", { name: "def9876" })).toBeVisible();
  await expect(page.getByText(/Sync paused/)).toHaveCount(0);
});

test("free tier shows shared balances and personal capacity and refreshes after reset", async ({
  page,
}) => {
  await page.clock.install({ time: new Date("2030-01-01T23:59:00Z") });
  let day = 1;
  await page.route("**/api/v1/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/auth/session"))
      return route.fulfill({
        json: {
          enabled: true,
          login: "alice",
          usage: true,
          install_url: "https://github.com/apps/test/installations/new",
        },
      });
    if (path.endsWith("/usage"))
      return route.fulfill({
        json: {
          measured:
            day === 1 ? Date.parse("2030-01-01T23:55:00Z") / 1000 : null,
          reset:
            Date.parse(
              day === 1 ? "2030-01-02T00:00:00Z" : "2030-01-03T00:00:00Z",
            ) / 1000,
          daily: [
            { name: "AI neurons", limit: 10000, left: day === 1 ? 1000 : null },
            {
              name: "Queue operations",
              limit: 10000,
              left: day === 1 ? 0 : null,
            },
          ],
          storage: { name: "Workspace storage (MB)", limit: 500, left: 450 },
          repositories: { name: "Your repositories", limit: 5, left: 4 },
        },
      });
    return route.fulfill({ json: [] });
  });
  await page.goto("/");
  const button = page.getByRole("button", { name: /Free tier/ });
  await expect(button).toContainText("AI neurons");
  await button.click();
  const panel = page.getByRole("region", { name: "Free tier usage" });
  await expect(panel.getByText(/Resets .*midnight UTC/)).toBeVisible();
  await expect(panel.getByText("4 of 5 left")).toBeVisible();
  await expect(panel.getByLabel("Queue operations remaining")).toHaveAttribute(
    "value",
    "0",
  );
  await expect(
    page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
  ).resolves.toBe(true);
  day = 2;
  await page.clock.fastForward(65000);
  await expect(panel.getByText(/first Cloudflare reading/)).toBeVisible();
  await expect(panel.getByText("Unavailable")).toHaveCount(2);
  await panel.getByRole("button", { name: "Refresh usage" }).click();
  await button.click();
  await expect(panel).toBeHidden();
});

test("session retry, repository switching, removal cancellation and sign-out retry", async ({
  page,
}) => {
  let offline = true,
    logoutAttempts = 0;
  const repos = ["first", "second"].map((name, id) => ({
    id: id + 1,
    name,
    owner: "alice",
    default_branch: "main",
    github_url: "https://github.com/alice/" + name,
  }));
  await page.route("**/api/v1/**", (route) => {
    const req = route.request(),
      path = new URL(req.url()).pathname;
    if (path.endsWith("/auth/session")) {
      if (offline) return route.fulfill({ status: 503 });
      return route.fulfill({
        json: {
          enabled: true,
          login: logoutAttempts === 2 ? null : "alice",
          install_url: "https://github.com/apps/test/installations/new",
        },
      });
    }
    if (path.endsWith("/auth/logout"))
      return route.fulfill({ status: ++logoutAttempts === 1 ? 503 : 204 });
    expect(req.method()).toBe("GET");
    if (path.endsWith("/repos")) return route.fulfill({ json: repos });
    if (path.endsWith("/status"))
      return route.fulfill({
        json: {
          id: 1,
          status: "READY",
          total_chunks: 0,
          commit_sha: "abc1234",
        },
      });
    return route.fulfill({ json: [] });
  });
  const click = (name: string) =>
    page.getByRole("button", { name, exact: true }).click();
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Retry" })).toBeVisible();
  offline = false;
  await click("Retry");
  await page.getByLabel("Select repository").selectOption("2");
  const selected = page.getByRole("heading", { name: "alice / second" });
  await expect(selected).toBeVisible();
  page.once("dialog", async (d) => {
    expect(d.message()).toContain("alice/second");
    await d.dismiss();
  });
  await page
    .getByRole("button", { name: /Remove (local|cloud) snapshot/ })
    .click();
  await expect(selected).toBeVisible();
  await click("Import");
  await expect(page.getByLabel("GitHub repository URL")).toBeVisible();
  await click("Workspace");
  await expect(selected).toBeVisible();
  await click("Sign out");
  await expect(page.getByText(/Sign out failed/)).toBeVisible();
  await click("Sign out");
  await expect(page.getByText("Continue with GitHub")).toBeVisible();
});
