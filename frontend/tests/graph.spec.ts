import { expect, test } from "@playwright/test";

const paths = [
  "api/main.ts",
  "lib/auth.ts",
  "lib/storage.ts",
  "site.tsx",
  "docs/notes.md",
  "lib/db.ts",
  "lib/cache.ts",
  "lib/user.ts",
  "lib/log.ts",
];
const nodes = paths.map((path, i) => ({
  id: i + 1,
  path,
  language: path.endsWith(".md") ? "markdown" : "typescript",
  line_count: 1,
}));
const repo = {
  id: 7,
  name: "shop",
  owner: "demo",
  github_url: "https://github.com/demo/shop",
  default_branch: "main",
};

test.beforeEach(async ({ page }) => {
  await page.route("**/api/v1/**", (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (path.endsWith("/auth/session"))
      return route.fulfill({
        json: { enabled: false, login: null, install_url: null },
      });
    if (path.endsWith("/repos")) return route.fulfill({ json: [repo] });
    if (path.endsWith("/status"))
      return route.fulfill({
        json: {
          id: 12,
          status: "READY",
          total_chunks: 9,
          commit_sha: "abc1234",
        },
      });
    if (path.endsWith("/tree")) return route.fulfill({ json: nodes });
    if (path.endsWith("/conversations")) return route.fulfill({ json: [] });
    if (path.includes("/files/")) {
      const file = nodes[Number(path.split("/").pop()) - 1];
      return route.fulfill({
        json: { ...file, content: "// " + file.path, chunks: [] },
      });
    }
    if (path.endsWith("/graph")) {
      const id = Number(url.searchParams.get("file_id"));
      const edges = [
        [1, 2],
        [1, 3],
        [1, 6],
        [1, 7],
        [1, 8],
        [1, 9],
        [2, 3],
        [3, 2],
        [4, 1],
      ];
      const dependencies = edges.filter(([s]) => s === id).map(([, t]) => t);
      const dependents = edges.filter(([, t]) => t === id).map(([s]) => s);
      return route.fulfill({
        json: {
          nodes,
          commit_sha: "abc1234",
          dependencies,
          dependents,
          cycles: [[2, 3]],
          impact: id === 2 ? [1, 3, 4] : dependents,
        },
      });
    }
    return route.fulfill({ status: 404 });
  });
  await page.goto("/");
});

test("inspect imports, reverse impact, cycles and source on a paged graph", async ({
  page,
}) => {
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  await button("Dependency graph").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.locator(".dep-selected strong")).toHaveText(
    "api/main.ts",
  );
  await expect(dialog.locator(".react-flow__edge-path")).toHaveCount(6);
  await expect(dialog.locator(".dep-dependency")).toHaveCount(5);
  await button("Next").click();
  await expect(dialog.locator(".dep-dependency")).toHaveCount(1);
  await button("Previous").click();
  await dialog.getByLabel("Graph direction").selectOption("Dependents");
  await expect(dialog.locator(".dep-dependency")).toHaveCount(0);
  await expect(dialog.locator(".dep-dependent")).toHaveText("site.tsx/");
  await dialog.getByLabel("Graph direction").selectOption("Both");
  const zoom = button("Zoom In");
  const viewport = dialog.locator(".react-flow__viewport");
  const before = await viewport.getAttribute("style");
  await zoom.click();
  await expect(viewport).not.toHaveAttribute("style", before!);
  await button("Fit View").click();
  await dialog
    .locator(".dep-dependency")
    .filter({ hasText: "auth.ts" })
    .click();
  await expect(dialog.locator(".dep-selected strong")).toHaveText(
    "lib/auth.ts",
  );
  await expect(dialog.getByText("Dependents · 2")).toBeVisible();
  await expect(dialog.getByText("Dependencies · 1")).toBeVisible();
  await expect(dialog.getByText("Circular group · 2")).toBeVisible();
  await dialog.getByText("Potential impact · 3").click();
  await expect(
    dialog.locator(".dep-inspect").getByText("site.tsx"),
  ).toBeVisible();
  const group = dialog
    .locator(".dep-groups details")
    .filter({ hasText: "auth.ts" });
  await group.locator("summary").click();
  await expect(group.getByRole("button", { name: "auth.ts" })).toBeHidden();
  await dialog.getByLabel("Circular only").check();
  await expect(dialog.locator(".dep-groups button")).toHaveCount(2);
  await dialog.getByLabel("Find graph file").fill("storage");
  await expect(dialog.locator(".dep-groups button")).toHaveCount(1);
  await dialog.locator(".dep-groups button").click();
  await expect(dialog.locator(".dep-selected strong")).toHaveText(
    "lib/storage.ts",
  );
  expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
    true,
  );
  await button("Open source").click();
  await expect(dialog).toHaveCount(0);
  await button("Plain text").click();
  await expect(page.locator("pre")).toHaveText("// lib/storage.ts");
});

test("retry graph errors, inspect isolated nodes and dismiss with Escape", async ({
  page,
}) => {
  await page.route("**/graph?*", (route) => route.fulfill({ status: 503 }), {
    times: 1,
  });
  await page.getByRole("button", { name: "Dependency graph" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("alert")).toContainText("Could not load");
  await dialog.getByRole("button", { name: "Retry" }).click();
  await dialog.getByLabel("Find graph file").fill("notes");
  await dialog.getByRole("button", { name: "notes.md" }).click();
  await expect(
    dialog.getByText("No local imports or dependents found."),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});
