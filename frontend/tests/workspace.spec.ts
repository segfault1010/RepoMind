import { expect, test, type Page } from "@playwright/test";

const repo = {
  id: 7,
  name: "example",
  owner: "demo",
  github_url: "https://github.com/demo/example",
  default_branch: "main",
};
const files = [
  { id: 1, path: "README.md", language: "markdown", line_count: 1 },
  { id: 2, path: "src/lib/demo.py", language: "python", line_count: 3 },
];
const chunk = {
  id: 10,
  start_line: 2,
  end_line: 3,
  start_char: 4,
  char_count: 27,
  symbol_name: "demo",
  symbol_type: "function",
  token_count: 25,
};
const citation = {
  source_id: 1,
  chunk_id: 10,
  file_path: files[1].path,
  start_line: 2,
  end_line: 3,
  commit_sha: "abc1234",
  url: repo.github_url + "/blob/abc1234/src/lib/demo.py#L2-L3",
};
const question = "What does demo return?";
const answer =
  "**Returns** a number [1].\n\n```python\nreturn 42\n```\n\n<script>alert(1)</script> ![invalid](https://invalid.example/pixel)";
const done = {
  conversation_id: 20,
  message_id: 21,
  answer,
  citations: [citation],
};
const event = (name: string, data: unknown) =>
  "event: " + name + "\r\ndata: " + JSON.stringify(data) + "\r\n\r\n";
const start = event("sources", { conversation_id: 20, sources: [citation] });
const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });
async function ask(page: Page) {
  const tab = button(page, "Ask AI");
  if (await tab.isVisible()) await tab.press("Enter");
  const field = page.getByLabel("Ask a question");
  await field.fill(question);
  await field.press("Enter");
}
test.beforeEach(async ({ page }) => {
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/auth/session"))
      return route.fulfill({
        json: { enabled: false, login: null, install_url: null },
      });
    if (path.endsWith("/repos")) return route.fulfill({ json: [repo] });
    if (path.endsWith("/status"))
      return route.fulfill({
        json: { status: "READY", total_chunks: 1, commit_sha: "abc1234" },
      });
    if (path.endsWith("/tree")) return route.fulfill({ json: files });
    if (path.endsWith("/files/1"))
      return route.fulfill({ json: { ...files[0], content: "Read me" } });
    if (path.endsWith("/files/2"))
      return route.fulfill({
        json: {
          ...files[1],
          content: "# 🐍\ndef demo():\n    return 42",
          chunks: [chunk],
        },
      });
    if (path.endsWith("/conversations"))
      return route.fulfill({ json: [{ id: 20, title: question }] });
    if (path.endsWith("/conversations/20"))
      return route.fulfill({
        json: {
          messages: [
            { id: 19, role: "user", content: question },
            {
              id: 21,
              role: "assistant",
              content: answer,
              citations: [citation],
              status: "complete",
            },
          ],
        },
      });
    if (path.endsWith("/messages/21/feedback")) {
      expect(route.request().postDataJSON()).toEqual({ rating: 1 });
      return route.fulfill({ status: 201, json: { id: 1 } });
    }
    if (path.endsWith("/search")) {
      expect(route.request().postDataJSON()).toEqual({
        mode: "semantic",
        query: "demo",
        language: "python",
        file_id: 2,
      });
      return route.fulfill({
        json: [
          {
            ...chunk,
            chunk_id: 10,
            path: files[1].path,
            file_id: 2,
            content: "def demo():",
            score: 0.9,
          },
        ],
      });
    }
    return route.fulfill({ status: 404 });
  });
  await page.goto("/");
  await expect(page.getByLabel("Search repository")).toBeVisible();
});

test("dashboard, keyboard navigation, filters and read-only source", async ({
  page,
}) => {
  await button(page, "Repositories").press("Enter");
  await expect(page.locator(".stats")).toHaveText("2 files1 Python1 Markdown");
  await button(page, "Open workspace").press("Enter");
  await page.getByLabel("Search repository").focus();
  await page.keyboard.press("Tab");
  await expect(button(page, "Filters")).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await expect(page.getByLabel("Filter by language")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByLabel("Filter by file")).toBeFocused();
  await page.getByLabel("Filter by language").selectOption("python");
  await expect(page.getByLabel("Filter by file").locator("option")).toHaveCount(
    2,
  );
  await page.getByLabel("Filter by file").selectOption("2");
  await page.getByLabel("Search repository").fill("demo");
  await page.getByLabel("Search repository").press("Enter");
  await expect(page.locator(".results-head")).toContainText(/\d+ ms/);
  await page.locator(".matches>button").press("Enter");
  await expect(page.locator(".range-highlight").first()).toBeVisible();
  await expect(
    page.locator(".monaco-editor .line-numbers:visible").first(),
  ).toHaveText("2");
  const lines = page.locator(".monaco-editor .view-lines");
  const original = await lines.textContent();
  await lines.click();
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Backspace");
  expect(await lines.textContent()).toBe(original);
  await page.keyboard.press("Escape");
  const collapse = button(page, "Collapse explorer");
  if (await collapse.isVisible()) {
    await collapse.press("Enter");
    await expect(page.locator(".tree")).toBeHidden();
    await button(page, "Expand explorer").press("Enter");
  } else await button(page, "Files").press("Enter");
  await expect(button(page, "demo.py")).toBeVisible();
  await expect(
    page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
  ).resolves.toBe(true);
});

test("safe highlighted answer, feedback, citation and conversation history", async ({
  page,
}) => {
  const remote: string[] = [];
  page.on("request", (r) => {
    if (r.url().startsWith("https:")) remote.push(r.url());
  });
  let attempts = 0;
  await page.route("**/chat/stream", (route) => {
    expect(route.request().postDataJSON()).toEqual(
      ++attempts === 1 ? { question } : { question, conversation_id: 20 },
    );
    return route.fulfill({
      contentType: "text/event-stream",
      body:
        start +
        event("delta", { text: "draft" }) +
        event("done", { ...done, message_id: 20 + attempts }),
    });
  });
  await ask(page);
  await expect(page.locator(".markdown strong")).toHaveText("Returns");
  await expect(page.locator(".markdown .hljs-keyword")).toHaveText("return");
  await expect(page.locator(".markdown img,.markdown script")).toHaveCount(0);
  await button(page, "Helpful answer").press("Enter");
  await expect(page.getByText("Feedback saved")).toBeVisible();
  await expect(page.locator(".citation a")).toHaveAttribute(
    "href",
    citation.url,
  );
  await page.locator(".citation button").press("Enter");
  await expect(page.getByLabel("Browse source chunks")).toHaveValue("10");
  await expect(page.locator(".range-highlight").first()).toBeVisible();
  if (await button(page, "Ask AI").isVisible())
    await button(page, "Ask AI").press("Enter");
  await button(page, "New conversation").press("Enter");
  await button(page, "Conversation history").press("Enter");
  await button(page, question).press("Enter");
  await expect(page.locator(".citation")).toBeVisible();
  await ask(page);
  await expect(page.locator(".citation")).toHaveCount(2);
  expect(remote).toEqual([]);
});

test("cancel, discard a broken draft and retry a model error", async ({
  page,
}) => {
  let count = 0;
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  await page.route("**/chat/stream", async (route) => {
    count++;
    if (count === 1) {
      await pending;
      return route.abort();
    }
    const tail =
      count === 2
        ? ""
        : count === 3
          ? event("error", { detail: "Ollama unavailable." })
          : event("done", done);
    await route.fulfill({
      contentType: "text/event-stream",
      body: start + event("delta", { text: "Unverified text" }) + tail,
    });
  });
  await ask(page);
  await expect.poll(() => count).toBe(1);
  await button(page, "Stop generation").press("Enter");
  finish();
  await expect(page.locator(".chat").getByRole("alert")).toContainText(
    "Generation stopped",
  );
  for (const error of ["interrupted", "Ollama unavailable"]) {
    await expect(page.getByLabel("Ask a question")).toHaveValue(question);
    await button(page, "Send question").click();
    await expect(page.locator(".chat").getByRole("alert")).toContainText(error);
    await expect(page.getByText("Unverified text")).toHaveCount(0);
  }
  await button(page, "Send question").click();
  await expect(page.locator(".citation")).toBeVisible();
});

test("reranking displays independent model timing and clears stale scores", async ({
  page,
}) => {
  await page.route("**/search", (route) => {
    expect(route.request().postDataJSON()).toEqual({
      query: "demo",
      mode: "hybrid_reranked",
    });
    return route.fulfill({
      headers: { "Server-Timing": "rerank;dur=83.125" },
      json: [
        {
          ...chunk,
          chunk_id: 10,
          path: files[1].path,
          file_id: 2,
          content: "def demo():",
          score: -2.3,
        },
      ],
    });
  });
  await button(page, "Filters").click();
  const picker = page.getByLabel("Retrieval mode");
  await expect(picker).toHaveValue("semantic");
  await picker.selectOption("hybrid_reranked");
  await page.getByLabel("Search repository").fill("demo");
  await button(page, "Search").click();
  await expect(page.locator(".results-head")).toContainText(
    "Reranking 83.1 ms",
  );
  await expect(page.locator(".matches")).toContainText("Logit -2.300");
  await picker.selectOption("keyword");
  await expect(page.locator(".matches")).toHaveCount(0);
});

test("sync keeps the active workspace through failure and refreshes on retry", async ({
  page,
}) => {
  let attempts = 0;
  let failed = false;
  const active = {
    id: 3,
    status: "READY",
    commit_sha: "abc1234",
    total_chunks: 1,
  };
  await page.route("**/repos/7/sync", (route) => {
    expect(route.request().method()).toBe("POST");
    attempts++;
    return route.fulfill({
      status: 202,
      json: { repository_id: 7, status: "QUEUED" },
    });
  });
  await page.route("**/repos/7/status", (route) => {
    if (attempts === 1)
      return route.fulfill({
        json: {
          active,
          id: 4,
          status: failed ? "FAILED" : "EMBEDDING",
          error_message: failed ? "Worker stopped" : null,
        },
      });
    const next = { ...active, id: 5, commit_sha: "def5678" };
    return route.fulfill({
      json: {
        ...next,
        active: next,
        changes: {
          added: 0,
          modified: 1,
          deleted: 1,
          renamed: 0,
          reused: 3,
          embedded: 1,
        },
      },
    });
  });
  await page.route("**/repos/7/tree", (route) =>
    route.fulfill({ json: [files[1]] }),
  );
  await button(page, "Sync").click();
  await expect(button(page, "Syncing…")).toBeDisabled();
  await expect(page.getByLabel("Search repository")).toBeVisible();
  await expect(page.getByText("abc1234")).toBeVisible();
  failed = true;
  await expect(
    page.getByRole("alert").filter({ hasText: "Sync failed" }),
  ).toContainText("Worker stopped");
  await expect(page.getByLabel("Search repository")).toBeVisible();
  await button(page, "Retry sync").click();
  await expect(page.getByText("def5678")).toBeVisible();
  await expect(page.getByText(/3 vectors reused/)).toBeVisible();
  await expect(page.getByLabel("Filter by file").locator("option")).toHaveCount(
    2,
  );
  await expect(
    page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
  ).resolves.toBe(true);
});

test("a historical citation opens the archived file even after deletion", async ({
  page,
}) => {
  await page.route("**/conversations/20", (route) =>
    route.fulfill({
      json: {
        messages: [
          {
            id: 21,
            role: "assistant",
            content: answer,
            status: "complete",
            citations: [
              {
                ...citation,
                archived_file_id: 9,
                file_path: "deleted.py",
                commit_sha: "aabbccd",
              },
            ],
          },
        ],
      },
    }),
  );
  await page.route("**/repos/7/chunks/10/source", (route) =>
    route.fulfill({
      json: {
        ...files[1],
        id: 9,
        path: "deleted.py",
        content: "# 🐍\ndef demo():\n    return 42",
        chunks: [chunk],
      },
    }),
  );
  if (await button(page, "Ask AI").isVisible())
    await button(page, "Ask AI").click();
  await button(page, "Conversation history").click();
  await button(page, question).click();
  await page.locator(".citation button").click();
  await expect(page.getByText("Archived · aabbccd")).toBeVisible();
  await expect(page.getByLabel("Browse source chunks")).toHaveValue("10");
  await expect(page.locator(".range-highlight").first()).toBeVisible();
});

test("web language counts, filters and TSX source selection", async ({
  page,
}) => {
  const web = [
    { id: 3, path: "prices.cjs", language: "javascript", line_count: 1 },
    { id: 4, path: "shipping.ts", language: "typescript", line_count: 1 },
    { id: 5, path: "Button.tsx", language: "tsx", line_count: 2 },
  ];
  const source = "export const Pay = () => <button>Pay</button>;";
  const component = {
    ...chunk,
    symbol_name: "Pay",
    symbol_type: "arrow_function",
    start_char: 5,
    end_line: 2,
    char_count: source.length,
  };
  await page.route("**/repos/7/tree", (route) =>
    route.fulfill({ json: [...files, ...web] }),
  );
  await page.route("**/repos/7/files/5", (route) =>
    route.fulfill({
      json: { ...web[2], content: "// 🛒\n" + source, chunks: [component] },
    }),
  );
  await page.route("**/repos/7/search", (route) => {
    expect(route.request().postDataJSON()).toEqual({
      mode: "semantic",
      language: "tsx",
      file_id: 5,
      query: "Pay",
    });
    return route.fulfill({
      json: [
        {
          ...component,
          chunk_id: 10,
          file_id: 5,
          path: "Button.tsx",
          content: source,
          score: 0.99,
        },
      ],
    });
  });
  await button(page, "Repositories").click();
  await expect(page.locator(".stats")).toHaveText(
    "5 files1 Python1 JavaScript1 TypeScript1 TSX1 Markdown",
  );
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await button(page, "Open workspace").click();
  await button(page, "Filters").click();
  const picker = page.getByLabel("Filter by file");
  for (const file of web) {
    await page.getByLabel("Filter by language").selectOption(file.language);
    await expect(picker.locator("option")).toHaveText(["All files", file.path]);
    await picker.selectOption(String(file.id));
  }
  await page.getByLabel("Search repository").fill("Pay");
  await page.getByLabel("Search repository").press("Enter");
  await page.locator(".matches>button").click();
  await expect(page.locator(".range-highlight").first()).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(() => {
        const { monaco } = window as Window & {
          monaco?: typeof import("monaco-editor");
        };
        return monaco?.editor.getModels().map((model) => model.getLanguageId());
      }),
    )
    .toContain("typescript");
  await button(page, "Plain text").click();
  await expect(page.locator("pre")).toHaveText(source);
});

test("repository summary links, graph search and chat", async ({ page }) => {
  await page.route("**/summary", (route) =>
    route.fulfill({
      json: {
        commit_sha: "abc1234",
        languages: { python: 1, markdown: 1 },
        readme: "Example project <img src=x>",
        modules: [{ ...files[1], importers: 3 }],
      },
    }),
  );
  await button(page, "Repository summary").click();
  const summary = page.getByRole("region", { name: "Repository summary" });
  await expect(summary).toContainText("Example project <img src=x>");
  await expect(summary.locator("img")).toHaveCount(0);
  await summary.getByRole("button").click();
  await expect(page.locator("article .bar")).toContainText("src/lib/demo.py");
  await page.route("**/search", (route) => {
    expect(route.request().postDataJSON().mode).toBe("graph");
    return route.fulfill({
      json: [
        {
          ...chunk,
          file_id: 2,
          chunk_id: 10,
          path: files[1].path,
          content: "return 42",
          score: 1,
        },
      ],
    });
  });
  await button(page, "Filters").click();
  await page.getByLabel("Retrieval mode").selectOption("graph");
  await page.getByLabel("Search repository").fill("demo");
  await page.getByLabel("Search repository").press("Enter");
  await expect(page.locator(".results-head")).toContainText("1 result ·");
  await expect(page.locator(".matches")).toContainText("Reciprocal rank 1.000");
  await button(page, "Close results").click();
  await page.route("**/chat/stream", (route) => {
    expect(route.request().postDataJSON()).toEqual({ question, mode: "graph" });
    return route.fulfill({
      contentType: "text/event-stream",
      body: start + event("done", done),
    });
  });
  const tab = button(page, "Ask AI");
  if (await tab.isVisible()) await tab.click();
  await page.getByLabel("Chat retrieval").selectOption("graph");
  await ask(page);
  await expect(page.locator(".citation button")).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
});

test("chat suggestions, history dismissal and negative feedback recovery", async ({
  page,
}) => {
  const tab = button(page, "Ask AI");
  if (await tab.isVisible()) await tab.click();
  for (const prompt of [
    "What does this project do?",
    "Where should I start reading?",
  ]) {
    await button(page, prompt).click();
    await expect(page.getByLabel("Ask a question")).toHaveValue(prompt);
  }
  await page.route("**/conversations", (r) => r.fulfill({ status: 503 }), {
    times: 1,
  });
  await button(page, "Conversation history").click();
  await button(page, "Dismiss").click();
  await expect(page.locator(".chat [role=alert]")).toHaveCount(0);
  await button(page, "Conversation history").click();
  await button(page, "Back to chat").click();
  await page.route("**/chat/stream", (r) =>
    r.fulfill({
      contentType: "text/event-stream",
      body: start + event("done", done),
    }),
  );
  await ask(page);
  let ratings = 0;
  await page.route("**/messages/21/feedback", (r) => {
    expect(r.request().postDataJSON()).toEqual({ rating: -1 });
    return r.fulfill({ status: ++ratings === 1 ? 503 : 201 });
  });
  await button(page, "Unhelpful answer").click();
  await expect(page.locator(".rating")).toContainText("Retry?");
  await button(page, "Unhelpful answer").click();
  await expect(page.getByText("Feedback saved")).toBeVisible();
});

test("retry loading the repository list, snapshot, tree, source and summary", async ({
  page,
}) => {
  // Finish the initial source request before injecting failures on reload.
  await expect(button(page, "Plain text")).toBeVisible();
  const paths = ["repos", "status", "tree", "files/1", "summary"];
  const failed = new Set<string>();
  await page.route("**/api/v1/**", (route) => {
    const pathname = new URL(route.request().url()).pathname;
    const target = paths.find((path) => pathname.endsWith("/" + path));
    if (!target || failed.has(target)) return route.fallback();
    failed.add(target);
    return route.fulfill({ status: 503, json: { detail: "Failed " + target } });
  });
  await page.reload();
  const retry = async (path: string, name = "Retry") => {
    const error = page.getByRole("alert").filter({ hasText: "Failed " + path });
    await error.getByRole("button", { name }).click();
    await expect(error).toHaveCount(0);
  };
  await retry("repos", "Refresh");
  await retry("status");
  await retry("tree");
  await retry("files/1");
  await button(page, "Plain text").click();
  await expect(page.locator("article pre")).toHaveText("Read me");
  await button(page, "Editor").click();
  await expect(page.locator(".monaco-editor .view-lines")).toContainText(
    "Read",
  );
  await button(page, "Repository summary").click();
  await expect(
    page.getByText("Failed summary", { exact: false }).first(),
  ).toBeVisible();
  await page.route("**/summary", (r) =>
    r.fulfill({
      json: {
        commit_sha: "abc1234",
        languages: { python: 1 },
        modules: [],
        readme: "Recovered",
      },
    }),
  );
  await retry("summary");
  await expect(
    page.getByRole("region", { name: "Repository summary" }),
  ).toContainText("Recovered");
});

test("filters can be hidden and reset without losing the query", async ({
  page,
}) => {
  const query = page.getByLabel("Search repository");
  await query.fill("demo");
  await button(page, "Filters").click();
  await page.getByLabel("Filter by language").selectOption("python");
  await page.getByLabel("Retrieval mode").selectOption("keyword");
  await button(page, "Filters (2)").click();
  await expect(page.getByLabel("Filter by language")).toBeHidden();
  await button(page, "Filters (2)").click();
  await button(page, "Reset").click();
  await expect(query).toHaveValue("demo");
  await expect(page.getByLabel("Retrieval mode")).toHaveValue("semantic");
  await expect(page.getByLabel("Filter by language")).toHaveValue("");
});

test("closing chat preserves a draft and a pending answer", async ({
  page,
}) => {
  const field = page.getByLabel("Ask a question");
  await expect(field).toBeHidden();
  await button(page, "Ask AI").click();
  await field.fill(question);
  await button(page, "Close chat").click();
  await expect(button(page, "Ask AI")).toBeFocused();
  await expect(field).toBeHidden();
  await button(page, "Ask AI").click();
  await expect(field).toHaveValue(question);
  const request = page.waitForRequest("**/chat/stream");
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  await page.route("**/chat/stream", async (route) => {
    await pending;
    await route.fulfill({
      contentType: "text/event-stream",
      body: start + event("done", done),
    });
  });
  await field.press("Enter");
  await request;
  await button(page, "Close chat").click();
  finish();
  await expect(page.locator(".citation")).toHaveCount(1);
  await button(page, "Ask AI").click();
  await expect(page.locator(".citation")).toBeVisible();
});

test("sync dismisses the previous duplicate import warning", async ({
  page,
}) => {
  await button(page, "Repositories").click();
  await page.route("**/api/v1/repos", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({
          status: 409,
          json: { detail: "Already imported. Use Sync to refresh." },
        })
      : route.fallback(),
  );
  await page.route("**/repos/7/sync", (route) => route.fulfill({ json: {} }));
  await page
    .getByLabel("GitHub repository URL")
    .fill("https://github.com/test/example");
  await button(page, "Import repository").click();
  const warning = page.getByText("Already imported. Use Sync to refresh.");
  await expect(warning).toBeVisible();
  await button(page, "Sync").click();
  await expect(warning).toBeHidden();
});
