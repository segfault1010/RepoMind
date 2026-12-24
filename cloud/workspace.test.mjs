import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { randomBytes, createHmac } from "node:crypto";
import worker from "./worker.mjs";
import { processJob, scheduled, language, split } from "./indexing.mjs";
const origin = "https://workspace.example.org";
const vector = (text) =>
  Array.from({ length: 384 }, (_, i) =>
    Number(i === (text.includes("compute") ? 0 : 1)),
  );
function fixture() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("./schema.sql", import.meta.url), "utf8"));
  const queue = [];
  function prepare(q) {
    const stmt = db.prepare(q);
    let args = [];
    return {
      bind(...a) {
        args = a;
        return this;
      },
      async first() {
        return stmt.get(...args);
      },
      async all() {
        return { results: stmt.all(...args) };
      },
      async run() {
        const meta = stmt.run(...args);
        return { meta: { ...meta, last_row_id: meta.lastInsertRowid } };
      },
    };
  }
  const rate = { limit: async () => ({ success: true }) };
  const env = {
    ORIGIN: origin,
    DB: {
      prepare,
      batch: async (batch) => {
        const out = [];
        for (const s of batch) out.push(await s.run());
        return out;
      },
    },
    JOBS: {
      async send(m) {
        queue.push(m.id);
      },
    },
    API: rate,
    LIMIT: rate,
    GITHUB_APP_CLIENT_ID: "test",
    GITHUB_APP_CLIENT_SECRET: randomBytes(16).toString("hex"),
    GITHUB_APP_SLUG: "test",
    GITHUB_WEBHOOK_SECRET: randomBytes(32).toString("hex"),
    SESSION_ENCRYPTION_KEY: randomBytes(32).toString("base64url"),
    AI: {
      async run(model, body) {
        if (model.includes("reranker"))
          return { response: [{ id: 0, score: 0.99 }] };
        if (model.includes("bge")) return { data: body.text.map(vector) };
        return new Response(
          'data: {"response":"Returns 1 [1] [99]"}\n\ndata: [DONE]\n\n',
        ).body;
      },
    },
  };
  const state = { revision: "a", revoked: false };
  const api = async (url, opts) => {
    const path = new URL(url).pathname;
    if (path === "/login/oauth/access_token") {
      assert.equal(opts.redirect, "manual");
      assert.equal(opts.headers["User-Agent"], "RepoMind");
      return Response.json({
        access_token: JSON.parse(opts.body).code,
        expires_in: 3500,
      });
    }
    if (path === "/user")
      return Response.json(
        opts.headers.Authorization === "Bearer bob"
          ? { id: 2, login: "bob" }
          : { id: 1, login: "alice" },
      );
    if (state.revoked) return new Response(null, { status: 404 });
    if (path === "/repos/test/private")
      return Response.json({
        id: 71,
        full_name: "test/private",
        default_branch: "main",
        private: true,
      });
    if (path.endsWith("/commits")) return Response.json([{}]);
    if (path.endsWith("/commits/main"))
      return Response.json({ sha: state.revision.repeat(40) });
    if (path.includes("/git/trees/"))
      return Response.json({
        tree: ["abc.py", "helper.py", ".env.py", "README.md", "secret.ts"].map(
          (path, i) => ({
            mode: "100644",
            type: "blob",
            size: 35,
            sha: (i === 0 ? state.revision : String(i)).repeat(40),
            path,
          }),
        ),
      });
    if (path.includes("/git/blobs/"))
      return new Response(
        path.endsWith("1")
          ? "import abc\ndef helper(): return 1"
          : path.endsWith("3")
            ? "# Test"
            : "def compute(): return 1",
      );
    if (path.endsWith("/pulls/1"))
      return Response.json({
        base: { repo: { id: 71 }, ref: "main" },
        head: { ref: "fix" },
        number: 1,
        changed_files: 0,
      });
    if (path.endsWith("/pulls/1/files")) return Response.json([]);
    throw Error(path);
  };
  const call = (path, cookie = "", method = "GET", data, headers = {}) =>
    worker.fetch(
      new Request(origin + "/api/v1" + path, {
        method,
        headers: { Origin: origin, Cookie: cookie, ...headers },
        body: data && JSON.stringify(data),
      }),
      env,
    );
  const login = async (code) => {
    const login = await call("/auth/login");
    const url = new URL(login.headers.get("location"));
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    const path =
      "/auth/callback?code=" + code + "&state=" + url.searchParams.get("state");
    const cookie = login.headers.get("set-cookie").split(";")[0];
    assert.equal((await call(path)).status, 400);
    const auth = await call(path, cookie);
    assert.equal(auth.status, 303);
    assert.equal((await call(path, cookie)).status, 400);
    assert.match(auth.headers.get("set-cookie"), /HttpOnly/);
    return auth.headers.get("set-cookie").split(";")[0];
  };
  const drain = async () => {
    for (let i = 0; queue.length && i < 10; i++)
      await processJob(env, queue.shift());
    assert.equal(queue.length, 0);
  };
  return { db, env, api, call, login, drain, state };
}
test("exclude environment files, keys, vendor code and generated source", () => {
  for (const f of [
    "tokens.js",
    "x/credentials.py",
    ".env.ts",
    "node_modules/x.js",
    "a.min.js",
    "secret.ts",
  ])
    assert.equal(language(f), undefined);
  assert.equal(language("src/a.tsx"), "tsx");
  const chunks = split("😀\ndef main(): pass");
  assert.equal(chunks[1].start_char, 2);
});
test("authenticated private import, search, citations, history, sync and deletion", async (t) => {
  const { env, db, api, call, login, drain, state } = fixture();
  t.mock.method(globalThis, "fetch", api);
  const alice = await login("alice"),
    bob = await login("bob");
  const get = async (path) => (await call("/repos/1/" + path, alice)).json();
  const post = (path, data) => call("/repos/1/" + path, alice, "POST", data);
  assert.equal((await call("/repos")).status, 401);
  assert.equal(
    (
      await call(
        "/repos",
        alice,
        "POST",
        {},
        { Origin: "https://other.example" },
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await call("/repos", alice, "POST", {
        url: "https://github.com/test/private",
      })
    ).status,
    202,
  );
  await drain();
  assert.equal((await get("status")).status, "READY");
  const files = (await get("tree")).sort((a, b) => a.id - b.id);
  assert.equal(files.length, 3);
  assert.equal(
    (await get("files/" + files[0].id)).chunks[0].symbol_name,
    "compute",
  );
  assert.equal((await get("summary")).readme, "# Test");
  assert.deepEqual((await get("graph?file_id=" + files[0].id)).dependents, [
    files[1].id,
  ]);
  assert.equal((await get("pulls/1")).number, 1);
  for (const mode of [
    "semantic",
    "hybrid",
    "keyword",
    "hybrid_reranked",
    "graph",
  ]) {
    const response = await post("search", { query: "compute", mode });
    assert.equal(response.status, 200, mode);
    assert.equal((await response.json())[0].path, "abc.py");
  }
  const result = await (
    await post("chat/stream", { question: "What does compute return?" })
  ).text();
  assert.match(result, /event: done/);
  assert.doesNotMatch(result, /\[99\]/);
  const conversation = await (await call("/conversations/1", alice)).json();
  const citation = conversation.messages[1].citations[0];
  assert.equal(citation.commit_sha, "a".repeat(40));
  assert.equal(
    (await call("/messages/2/feedback", alice, "POST", { rating: 1 })).status,
    200,
  );
  for (const path of [
    "/repos/1/tree",
    "/repos/1/status",
    "/repos/1/files/1",
    "/conversations/1",
    "/repos/1/chunks/1/source",
  ])
    assert.equal((await call(path, bob)).status, 404);
  assert.equal((await call("/repos/1", bob, "DELETE")).status, 404);
  state.revoked = true;
  assert.equal((await call("/repos/1/tree", alice)).status, 404);
  assert.equal((await call("/conversations/1", alice)).status, 404);
  state.revoked = false;
  await post("sync");
  await drain();
  assert.ok((await get("status")).changes.up_to_date);
  state.revision = "b";
  const payload = {
    repository: { id: 71, default_branch: "main" },
    ref: "refs/heads/main",
  };
  assert.equal(
    (await call("/github/webhook", "", "POST", payload)).status,
    403,
  );
  const sig = createHmac("sha256", env.GITHUB_WEBHOOK_SECRET)
    .update(JSON.stringify(payload))
    .digest("hex");
  const push = () =>
    call("/github/webhook", "", "POST", payload, {
      "X-Hub-Signature-256": "sha256=" + sig,
      "X-GitHub-Event": "push",
    });
  assert.equal((await push()).status, 202);
  await scheduled(env);
  await drain();
  await push();
  assert.equal(db.prepare("select pending from repos").get().pending, 0);
  assert.equal((await get("status")).changes.reused, 3);
  assert.equal(
    (await get("chunks/" + citation.chunk_id + "/source")).id,
    citation.archived_file_id,
  );
  assert.equal((await post("retention", { days: 7 })).status, 200);
  assert.equal((await call("/repos/1", alice, "DELETE")).status, 204);
  for (const table of ["repos", "runs", "files", "chunks", "chats", "messages"])
    assert.equal(db.prepare("select count(*) n from " + table).get().n, 0);
  await call("/auth/logout", alice, "POST");
  assert.equal((await call("/repos", alice)).status, 401);
});

test("only the exact Pages site can select the alternate OAuth callback", async () => {
  const { env } = fixture();
  env.ORIGIN = "https://repomind-app.repomind-labs.workers.dev";
  const site = "https://getrepomind.pages.dev";
  for (const candidate of [site, site + ".example.org", ""]) {
    const req = new Request(env.ORIGIN + "/api/v1/auth/login", {
      headers: { "X-RepoMind-Site": candidate },
    });
    const response = await worker.fetch(req, env);
    const location = new URL(response.headers.get("Location"));
    assert.equal(
      location.searchParams.get("redirect_uri"),
      (candidate === site ? site : env.ORIGIN) + "/api/v1/auth/callback",
    );
  }
});
