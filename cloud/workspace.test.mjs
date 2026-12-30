import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { randomBytes, createHmac } from "node:crypto";
import { access } from "./auth.mjs";
import worker from "./worker.mjs";
import { backgroundAccess } from "./installation.mjs";
import { graph, streamAnswer } from "./search.mjs";
import {
  processJob,
  scheduled,
  language,
  split,
  imports,
} from "./indexing.mjs";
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
        commits: 1,
        changed_files: 1,
        additions: 9,
        deletions: 0,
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
  return { db, env, api, call, login, drain, state, queue };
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
  state.revoked = true;
  const denied = await call("/repos", alice, "POST", {
    url: "https://github.com/test/private",
  });
  assert.equal(denied.status, 404);
  assert.match((await denied.json()).detail, /Manage GitHub access/);
  state.revoked = false;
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
  const pull = await get("pulls/1");
  assert.equal(pull.number, 1);
  assert.equal(pull.summary, "fix → main · 1 commit · 1 file · +9 −0");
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
  const greeting = await (
    await post("chat/stream", { question: "hi", conversation_id: 1 })
  ).text();
  assert.match(greeting, /Hi!/);
  assert.match(greeting, /"citations":\[\]/);
  const conversation = await (await call("/conversations/1", alice)).json();
  assert.match(conversation.messages[3].content, /Hi!/);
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
  assert.equal((await get("status")).status, "QUEUED");
  await drain();
  assert.equal((await get("status")).commit_sha, "b".repeat(40));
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

test("request headers cannot override the canonical OAuth callback", async () => {
  const { env } = fixture();
  env.ORIGIN = "https://getrepomind.pages.dev";
  const site = "https://getrepomind.pages.dev";
  for (const candidate of [site, site + ".example.org", ""]) {
    const req = new Request(env.ORIGIN + "/api/v1/auth/login", {
      headers: { "X-RepoMind-Site": candidate },
    });
    const response = await worker.fetch(req, env);
    const location = new URL(response.headers.get("Location"));
    assert.equal(
      location.searchParams.get("redirect_uri"),
      site + "/api/v1/auth/callback",
    );
  }
});

test("Pages isolates previews and forwards only API requests to the private service", async () => {
  const { default: pages } = await import("./pages/_worker.js");
  const env = {
    ASSETS: { fetch: () => new Response("asset") },
    WORKSPACE: { fetch: (r) => new Response(r.url) },
  };
  const site = "https://getrepomind.pages.dev";
  assert.equal(
    (
      await pages.fetch(
        new Request("https://preview.getrepomind.pages.dev/"),
        env,
      )
    ).status,
    404,
  );
  assert.equal(
    await (await pages.fetch(new Request(site), env)).text(),
    "asset",
  );
  const url = site + "/api/v1/auth/callback?state=sample";
  assert.equal(await (await pages.fetch(new Request(url), env)).text(), url);
});

if (process.env.REPOMIND_STRESS === "1")
  test("mixed concurrent reads retain account isolation", async (t) => {
    const { api, call, login, drain } = fixture();
    t.mock.method(globalThis, "fetch", api);
    const alice = await login("alice"),
      bob = await login("bob");
    assert.equal(
      (
        await call("/repos", alice, "POST", {
          url: "https://github.com/test/private",
        })
      ).status,
      202,
    );
    await drain();
    for (const concurrency of [1, 8, 32, 64]) {
      const times = [];
      const start = performance.now();
      await Promise.all(
        Array.from({ length: concurrency }, async (_, i) => {
          for (let j = 0; j < 40; j++) {
            const k = (i + j) % 5,
              before = performance.now();
            const r =
              k === 0
                ? await call("/repos/1/search", alice, "POST", {
                    query: "compute",
                    mode: "hybrid",
                  })
                : await call(
                    "/repos/1/" + ["", "status", "tree", "tree", "summary"][k],
                    k === 3 ? bob : alice,
                  );
            assert.equal(r.status, k === 3 ? 404 : 200);
            const data = await r.json();
            if (k === 0) assert.equal(data[0].path, "abc.py");
            if (k === 1) assert.equal(data.status, "READY");
            if (k === 2) assert.equal(data.length, 3);
            if (k === 4) assert.equal(data.readme, "# Test");
            times.push(performance.now() - before);
          }
        }),
      );
      times.sort((a, b) => a - b);
      console.log({
        concurrency,
        requests: times.length,
        p95: Math.round(times[Math.floor(times.length * 0.95)]),
        rps: Math.round((times.length * 1000) / (performance.now() - start)),
      });
    }
  });

test("legacy hosts cannot serve the workspace, redirect query data or accept app writes", async () => {
  const { env } = fixture();
  for (const path of [
    "/",
    "/api/v1/repos",
    "/api/v1/auth/callback?code=sample",
  ]) {
    const url = "https://old.example.org" + path;
    const r = await worker.fetch(new Request(url), env);
    assert.equal(r.status, 302);
    assert.equal(r.headers.get("location"), env.ORIGIN + "/");
    assert.equal(
      (await worker.fetch(new Request(url, { method: "POST" }), env)).status,
      403,
    );
  }
  assert.equal(
    (
      await worker.fetch(
        new Request("https://old.example.org/api/v1/github/webhook", {
          method: "POST",
        }),
        env,
      )
    ).status,
    403,
  );
});

test("signed pushes dispatch immediately, combine while busy and survive queue outages", async (t) => {
  const { api, db, env, call, login, queue, drain, state } = fixture();
  t.mock.method(globalThis, "fetch", api);
  const alice = await login("alice");
  await call("/repos", alice, "POST", {
    url: "https://github.com/test/private",
  });
  await drain();
  const push = async (after, branch = "main") => {
    const data = {
      repository: { id: 71, default_branch: "main" },
      ref: "refs/heads/" + branch,
      after,
    };
    const sig = createHmac("sha256", env.GITHUB_WEBHOOK_SECRET)
      .update(JSON.stringify(data))
      .digest("hex");
    const result = await call("/github/webhook", "", "POST", data, {
      "X-Hub-Signature-256": "sha256=" + sig,
      "X-GitHub-Event": "push",
    });
    assert.equal(result.status, 202);
  };
  const repo = () =>
    db
      .prepare(
        "SELECT pending,commit_sha,status FROM repos JOIN runs ON runs.id=repos.latest",
      )
      .get();
  await push("branch", "feature");
  assert.equal(queue.length, 0);
  state.revision = "b";
  await push("b");
  assert.equal(queue.length, 1);
  await processJob(env, queue.shift());
  assert.equal(repo().status, "FETCHING");
  state.revision = "c";
  await push("c");
  await push("c");
  await push("d");
  state.revision = "d";
  assert.equal(repo().pending, 1);
  await drain();
  assert.equal(repo().commit_sha, "d".repeat(40));
  assert.equal(db.prepare("SELECT count(*) n FROM runs").get().n, 3);
  await push("d");
  assert.equal(queue.length, 0);
  const send = env.JOBS.send;
  env.JOBS.send = async () => {
    throw Error("offline");
  };
  await push("e");
  assert.equal(repo().status, "QUEUED");
  const paused = await (await call("/repos/1/status", alice)).json();
  assert.equal(paused.status, "PAUSED");
  assert.match(paused.error_message, /queue/);
  await scheduled(env);
  assert.equal(queue.length, 0);
  db.exec("UPDATE sync_pauses SET retry_at=0");
  env.JOBS.send = send;
  state.revision = "e";
  await scheduled(env);
  await drain();
  assert.equal(repo().commit_sha, "e".repeat(40));
  await call("/auth/logout", alice, "POST");
  await push("f");
  assert.equal(queue.length, 0);
  assert.equal(repo().pending, 1);
});

test("private push after logout uses scoped installation access and leaves the browser signed out", async (t) => {
  const { env, api, call, db, state, login, queue, drain } = fixture();
  const kp = await enableBackground(env);
  let offline = false,
    issued = 0,
    allowed = true;
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    if (!offline) return api(url, opts);
    const path = new URL(url).pathname;
    if (path.endsWith("/installation") || path.endsWith("/access_tokens")) {
      const [header, payload, sig] =
        opts.headers.Authorization.slice(7).split(".");
      assert.equal(
        await crypto.subtle.verify(
          "RSASSA-PKCS1-v1_5",
          kp.publicKey,
          Buffer.from(sig, "base64url"),
          Buffer.from(header + "." + payload),
        ),
        true,
      );
      assert.equal(
        JSON.parse(Buffer.from(payload, "base64url")).iss,
        env.GITHUB_APP_CLIENT_ID,
      );
      if (path.endsWith("/installation"))
        return Response.json({ id: 234, target_type: "Organization" });
      assert.equal(path, "/app/installations/234/access_tokens");
      assert.deepEqual(JSON.parse(opts.body), {
        repository_ids: [71],
        permissions: { contents: "read" },
      });
      issued++;
      return Response.json({
        token: "scoped",
        permissions: { contents: "read" },
        repositories: [{ id: 71 }],
      });
    }
    assert.equal(opts.headers.Authorization, "Bearer scoped");
    if (path === "/user/1") return Response.json({ id: 1, login: "alice" });
    if (path.endsWith("/collaborators/alice/permission"))
      return Response.json({
        user: { id: 1 },
        permission: allowed ? "read" : "none",
      });
    return api(url, opts);
  });
  const alice = await login("alice");
  await call("/repos", alice, "POST", {
    url: "https://github.com/test/private",
  });
  await drain();
  await call("/auth/logout", alice, "POST");
  assert.equal(db.prepare("SELECT count(*) n FROM sessions").get().n, 0);
  offline = true;
  const push = async (after) => {
    const data = {
      repository: { id: 71, default_branch: "main" },
      ref: "refs/heads/main",
      after,
    };
    const sig = createHmac("sha256", env.GITHUB_WEBHOOK_SECRET)
      .update(JSON.stringify(data))
      .digest("hex");
    assert.equal(
      (
        await call("/github/webhook", "", "POST", data, {
          "X-Hub-Signature-256": "sha256=" + sig,
          "X-GitHub-Event": "push",
        })
      ).status,
      202,
    );
  };
  state.revision = "b";
  await push("b");
  assert.equal(queue.length, 1);
  await drain();
  const active = () =>
    db
      .prepare("SELECT commit_sha FROM runs JOIN repos ON runs.id=repos.active")
      .get().commit_sha;
  assert.equal(active(), "b".repeat(40));
  assert.equal(issued, 1);
  assert.equal((await call("/repos/1/tree", alice)).status, 401);
  assert.equal((await call("/repos/1/tree")).status, 401);
  // A push missed while D1 was unavailable is found on the next head check.
  state.revision = "d";
  await scheduled(env);
  assert.equal(queue.length, 1);
  await processJob(env, queue.shift());
  const run = env.AI.run;
  env.AI.run = async () => {
    throw Error("3036: daily free allocation exhausted");
  };
  await consume(env, queue);
  assert.equal(db.prepare("SELECT count(*) n FROM sync_pauses").get().n, 1);
  assert.equal(active(), "b".repeat(40));
  state.revision = "e";
  await push("e");
  await scheduled(env);
  assert.equal(queue.length, 0);
  db.exec("UPDATE sync_pauses SET retry_at=0");
  env.AI.run = run;
  await scheduled(env);
  await drain();
  assert.equal(active(), "e".repeat(40));
  assert.equal(db.prepare("SELECT count(*) n FROM sessions").get().n, 0);
  allowed = false;
  state.revision = "c";
  await push("c");
  await assert.rejects(drain(), /Repository access unavailable/);
  assert.equal(active(), "e".repeat(40));
});

async function enableBackground(env) {
  const kp = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  env.GITHUB_APP_PKCS8 = Buffer.from(
    await crypto.subtle.exportKey("pkcs8", kp.privateKey),
  ).toString("base64");
  return kp;
}

test("personal installation rejects extra repositories, suspension and revoked source access", async (t) => {
  const { env } = fixture();
  await enableBackground(env);
  const repo = { github_id: 82, owner: "alice", name: "demo", uid: 1 };
  let suspended = true,
    extra = true,
    revoked = false,
    issued = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/installation"))
      return Response.json({
        id: 235,
        target_type: "User",
        suspended_at: suspended ? "2026-01-01" : null,
      });
    if (path.endsWith("/access_tokens")) {
      issued++;
      return Response.json({
        token: "personal",
        permissions: { contents: "read" },
        repositories: extra ? [{ id: 82 }, { id: 83 }] : [{ id: 82 }],
      });
    }
    if (path === "/repos/alice/demo")
      return Response.json({
        id: 82,
        full_name: "alice/demo",
        permissions: { pull: false },
        private: true,
        owner: { id: 1 },
      });
    assert.equal(path, "/repos/alice/demo/commits");
    return Response.json([], { status: revoked ? 404 : 200 });
  });
  await assert.rejects(access("user", repo), /Repository unavailable/);
  const authorize = () => backgroundAccess(env, repo);
  await assert.rejects(authorize(), /installation unavailable/);
  assert.equal(issued, 0);
  suspended = false;
  await assert.rejects(authorize(), /one repository/);
  extra = false;
  assert.equal((await authorize()).token, "personal");
  revoked = true;
  await assert.rejects(authorize());
  assert.equal(issued, 2);
  suspended = true;
  await assert.rejects(authorize(), /installation unavailable/);
});

async function consume(env, queue) {
  assert.ok(queue.length);
  await worker.queue(
    {
      messages: [
        {
          body: { id: queue.shift() },
          attempts: 1,
          retry: () => assert.fail("unexpected hot retry"),
        },
      ],
    },
    env,
  );
}

test("AI reset preserves partial work and resumes once, with keyword fallback and chat errors", async (t) => {
  const { api, env, queue, login, call, db, drain } = fixture();
  t.mock.method(globalThis, "fetch", api);
  const alice = await login("alice");
  const post = (path, body) => call("/repos/1/" + path, alice, "POST", body);
  await call("/repos", alice, "POST", {
    url: "https://github.com/test/private",
  });
  await consume(env, queue);
  const normal = env.AI.run;
  let count = 0;
  env.AI.run = async (...args) => {
    if (++count >= 2)
      throw Error("AiError: 3036: used up daily free allocation");
    return normal(...args);
  };
  const id = queue[0];
  await consume(env, queue);
  const status = async () => (await call("/repos/1/status", alice)).json();
  const paused = await status();
  assert.equal(paused.status, "PAUSED");
  assert.equal(paused.retry_at % 86400, 0);
  assert.match(paused.error_message, /00:00 UTC/);
  assert.equal(
    db.prepare("SELECT count(*) n FROM files WHERE content IS NOT NULL").get()
      .n,
    1,
  );
  await processJob(env, id);
  await scheduled(env);
  assert.equal(count, 2);
  assert.equal(queue.length, 0);
  const clock = t.mock.method(Date, "now", () => paused.retry_at * 1000);
  // The mocked session would expire before midnight. Extend the fixture only.
  db.exec("UPDATE sessions SET expires=expires+86400");
  env.AI.run = normal;
  await scheduled(env);
  await scheduled(env);
  assert.deepEqual(queue, [id]);
  await drain();
  clock.mock.restore();
  assert.equal((await status()).status, "READY");
  assert.equal((await status()).id, id);
  assert.equal((await status()).total_chunks, 4);
  env.AI.run = async () => {
    throw Error("3036: quota");
  };
  const exhausted = await post("search", {
    mode: "semantic",
    query: "compute",
  });
  assert.equal(exhausted.status, 429);
  assert.ok(+exhausted.headers.get("retry-after") > 0);
  assert.match((await exhausted.json()).detail, /Keyword search/);
  assert.equal(
    (await post("search", { mode: "keyword", query: "compute" })).status,
    200,
  );
  env.AI.run = async (model, input) => {
    if (input.stream) throw Error("3036: quota");
    return normal(model, input);
  };
  assert.match(
    await (await post("chat/stream", { question: "compute" })).text(),
    /event: error.*\n.*00:00 UTC/,
  );
  assert.equal(db.prepare("SELECT count(*) n FROM messages").get().n, 0);
});

test("GitHub reset, queue exhaustion, stale runs and deletion survive scheduled recovery", async (t) => {
  const { api, env, queue, login, call, db, drain } = fixture();
  let throttled = false;
  const reset = Math.floor(Date.now() / 1000) + 1200;
  t.mock.method(globalThis, "fetch", (url, opts) =>
    throttled
      ? new Response("", {
          status: 403,
          headers: {
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": String(reset),
          },
        })
      : api(url, opts),
  );
  const alice = await login("alice");
  const send = env.JOBS.send;
  env.JOBS.send = async () => {
    throw Error("Free daily queue operations limit reached");
  };
  assert.equal(
    (
      await call("/repos", alice, "POST", {
        url: "https://github.com/test/private",
      })
    ).status,
    202,
  );
  const status = async () => (await call("/repos/1/status", alice)).json();
  assert.match((await status()).error_message, /daily queue/);
  env.JOBS.send = send;
  db.exec("UPDATE sync_pauses SET retry_at=0");
  await scheduled(env);
  throttled = true;
  await consume(env, queue);
  assert.equal((await status()).retry_at, reset);
  throttled = false;
  db.exec("UPDATE sync_pauses SET retry_at=0");
  await scheduled(env);
  queue.shift();
  db.exec("UPDATE runs SET updated=0");
  await scheduled(env);
  await drain();
  assert.equal((await status()).status, "READY");
  env.JOBS.send = async () => {
    throw Error("queue unavailable");
  };
  await call("/repos/1/sync", alice, "POST", {});
  assert.equal((await status()).active.status, "READY");
  await call("/repos/1", alice, "DELETE");
  assert.equal(db.prepare("SELECT count(*) n FROM sync_pauses").get().n, 0);
  await scheduled(env);
  assert.equal(queue.length, 0);
});

test("database daily limits are distinct from storage exhaustion", async (t) => {
  const { env, api, login, call } = fixture();
  t.mock.method(globalThis, "fetch", api);
  const cookie = await login("alice");
  env.DB.prepare = () => {
    throw Error("D1_ERROR: daily read limit exceeded");
  };
  const response = await call("/repos", cookie);
  assert.equal(response.status, 429);
  assert.match((await response.json()).detail, /database.*00:00 UTC/);
  env.DB.prepare = () => {
    throw Error("D1_ERROR: database or disk is full");
  };
  assert.equal((await call("/repos", cookie)).status, 507);
});

test("manual sync waits for GitHub, while a denied repository stays denied", async (t) => {
  const { api, env, queue, login, call, db, drain, state } = fixture();
  let blocked = false;
  t.mock.method(globalThis, "fetch", (url, opts) =>
    blocked
      ? new Response("", { status: 429, headers: { "retry-after": "600" } })
      : api(url, opts),
  );
  const alice = await login("alice");
  await call("/repos", alice, "POST", {
    url: "https://github.com/test/private",
  });
  await drain();
  state.revoked = true;
  assert.equal((await call("/repos/1/sync", alice, "POST", {})).status, 404);
  state.revoked = false;
  blocked = true;
  const before = Math.floor(Date.now() / 1000);
  assert.equal((await call("/repos/1/sync", alice, "POST", {})).status, 202);
  const paused = await (await call("/repos/1/status", alice)).json();
  assert.equal(paused.status, "PAUSED");
  assert.ok(paused.retry_at >= before + 600);
  assert.equal(queue.length, 0);
  db.exec("UPDATE sync_pauses SET retry_at=0");
  blocked = false;
  state.revision = "b";
  await scheduled(env);
  await drain();
  assert.equal(
    (await (await call("/repos/1/status", alice)).json()).commit_sha,
    "b".repeat(40),
  );
  // Simulate loss of D1 writes immediately after creating the next job.
  db.exec("INSERT INTO runs(repo,updated) VALUES(1,0)");
  await scheduled(env);
  await drain();
  assert.equal(
    db.prepare("SELECT status FROM runs ORDER BY id DESC").get().status,
    "READY",
  );
});

test("usage isolates personal slots, shares aggregate counts and discards yesterday's data", async (t) => {
  const { api, env, login, call, db } = fixture();
  let bad = false;
  const account = "a".repeat(32);
  env.CF_ANALYTICS_ACCOUNT = account;
  env.CF_ANALYTICS_TOKEN = randomBytes(16).toString("hex");
  const clock = t.mock.method(Date, "now", () =>
    Date.parse("2030-01-01T23:58:00Z"),
  );
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    if (url !== "https://api.cloudflare.com/client/v4/graphql")
      return api(url, opts);
    assert.equal(opts.redirect, "manual");
    assert.equal(
      opts.headers.Authorization,
      "Bearer " + env.CF_ANALYTICS_TOKEN,
    );
    assert.match(JSON.parse(opts.body).query, /2030-01-01T00:00:00Z/);
    if (bad) return Response.json({ errors: [{ message: "provider error" }] });
    return Response.json({
      data: {
        viewer: {
          accounts: [
            {
              aiInferenceAdaptiveGroups: [{ sum: { totalNeurons: 100.1 } }],
              workersInvocationsAdaptive: [{ sum: { requests: 100001 } }],
              queueMessageOperationsAdaptiveGroups: [],
              d1AnalyticsAdaptiveGroups: [
                { sum: { rowsRead: 301, rowsWritten: 53 } },
              ],
            },
          ],
        },
      },
    });
  });
  assert.equal((await call("/usage")).status, 401);
  const alice = await login("alice"),
    bob = await login("bob");
  await call("/repos", alice, "POST", {
    url: "https://github.com/test/private",
  });
  const get = async (cookie) => {
    const response = await call("/usage", cookie);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control"), /no-store/);
    return response.json();
  };
  assert.equal((await get(alice)).daily[0].left, null);
  await worker.scheduled({}, env);
  const data = await get(alice);
  assert.deepEqual(
    data.daily.map((x) => x.left),
    [9899, 0, 10000, 4999699, 99947],
  );
  assert.equal(data.repositories.left, 4);
  assert.equal((await get(bob)).repositories.left, 5);
  assert.ok(!JSON.stringify(data).includes(env.CF_ANALYTICS_TOKEN));
  assert.equal(data.reset, Date.parse("2030-01-02T00:00:00Z") / 1000);
  bad = true;
  await worker.scheduled({}, env);
  assert.deepEqual((await get(bob)).daily, data.daily);
  clock.mock.mockImplementation(() => Date.parse("2030-01-02T00:01:00Z"));
  assert.equal((await get(alice)).measured, null);
  assert.ok((await get(alice)).daily.every((x) => x.left === null));
  assert.equal(db.prepare("SELECT count(*) n FROM usage_snapshot").get().n, 1);
});

test("Python graph resolves src packages without redirecting relative imports or shadowing root modules", () => {
  const file = (id, path, text = "") => ({
    id,
    path,
    language: "python",
    imports: imports(text),
  });
  const files = [
    file(1, "tests/test_simple.py", "from sample.simple import add_one"),
    file(2, "src/sample/simple.py", "from .helper import run"),
    file(3, "src/sample/helper.py"),
    file(4, "src/sample/__init__.py"),
    file(5, "tests/demo.py", "import sample"),
    file(6, "demo.py", "from .sample.simple import add_one"),
  ];
  const g = graph(files, 2);
  assert.deepEqual(g.dependencies, [3]);
  assert.deepEqual(g.dependents, [1]);
  assert.deepEqual(graph(files, 3).impact, [2, 1]);
  assert.deepEqual(graph(files, 5).dependencies, [4]);
  assert.deepEqual(
    graph([...files, file(7, "sample/simple.py")], 1).dependencies,
    [7],
  );
});

test("guest requests use only pinned public assets, with no account or database", async () => {
  const { env } = fixture();
  delete env.DB;
  env.EXAMPLES = {
    async fetch(url, opts) {
      assert.equal(opts, undefined);
      assert.ok(url.startsWith("https://examples.invalid/requests/"));
      if (url.endsWith("/vectors.bin"))
        return new Response(Float32Array.from(vector("compute")));
      assert.ok(url.endsWith("/index.json"));
      return Response.json({
        repo: "psf/requests",
        sha: "a".repeat(40),
        rows: [
          {
            path: "api.py",
            chunk_id: 1,
            file_id: 1,
            symbol_name: "compute",
            content: "def compute(): return 1",
            start_line: 1,
            end_line: 1,
          },
        ],
      });
    },
  };
  const post = (path, data, from = origin) =>
    worker.fetch(
      new Request(origin + "/api/" + path, {
        method: "POST",
        body: JSON.stringify(data),
        headers: {
          Origin: from,
          "Content-Type": "application/json",
          Cookie: "demo=unused",
        },
      }),
      env,
    );
  const search = "demo/requests/search";
  for (const mode of ["keyword", "semantic", "hybrid"]) {
    const res = await post(search, { mode, query: "compute" });
    assert.equal(res.status, 200);
    assert.equal((await res.json())[0].symbol_name, "compute");
  }
  assert.deepEqual(
    await (await post(search, { query: "compute", file_id: 10 })).json(),
    [],
  );
  const result = await (
    await post("demo/requests/chat/stream", {
      question: "compute",
      conversation_id: 42,
    })
  ).text();
  assert.match(result, /event: done/);
  assert.match(result, /psf\/requests\/blob/);
  assert.doesNotMatch(
    result,
    /archived_file_id|message_id|conversation_id":42/,
  );
  assert.equal(
    (await post(search, { query: "x" }, "https://invalid.example")).status,
    403,
  );
  assert.equal((await post(search, { query: "x".repeat(513) })).status, 422);
  for (const path of [
    "demo/private/search",
    "demo/requests/sync",
    "v1/repos/1/search",
  ])
    assert.equal((await post(path, { query: "x" })).status, 401);
  const vercel = "https://getrepomind.vercel.app";
  const sample = { mode: "keyword", query: "compute" };
  assert.equal((await post(search, sample, vercel)).status, 403);
  env.ORIGIN = "https://getrepomind.pages.dev";
  const deployed = (path, from = vercel) =>
    worker.fetch(
      new Request(env.ORIGIN + "/api/" + path, {
        method: "POST",
        headers: { Origin: from, "Content-Type": "application/json" },
        body: JSON.stringify(sample),
      }),
      env,
    );
  assert.equal((await deployed(search)).status, 200);
  assert.equal((await deployed(search, vercel + ".example.org")).status, 403);
  assert.equal((await deployed("v1/repos/1/search")).status, 403);
  assert.equal((await deployed("demo/requests/sync")).status, 403);
  env.LIMIT.limit = async () => ({ success: false });
  assert.equal((await deployed(search)).status, 429);
  env.ORIGIN = origin;
  assert.equal((await post(search, { query: "x" })).status, 429);
});

test("graph reports all cycles even when the selected file is isolated", () => {
  const files = ["README.md", "a.ts", "b.ts", "lib/index.mjs", "c.tsx"].map(
    (path, i) => ({
      id: i + 1,
      path,
      language: i ? "typescript" : "markdown",
      imports: imports(
        [
          "",
          "import './b.js'",
          "export * from './a'",
          "require('../c')",
          "import('./lib')",
        ][i],
      ),
    }),
  );
  const view = graph(files, 1);
  assert.deepEqual(view.cycles.map((group) => group.sort()).sort(), [
    [2, 3],
    [4, 5],
  ]);
  assert.deepEqual(view.impact, []);
  assert.deepEqual(graph(files, 2).dependents, [3]);
  assert.deepEqual(graph(files, 2).impact, [3]);
});

test("greetings skip retrieval and independent questions ignore stale topics", async () => {
  const { guest } = await import("./guest.mjs");
  const { chatQuery } = await import("./search.mjs");
  const response = await guest({}, "requests", "chat/stream", {
    question: " Hi there! 👋 ",
    previous: "Explain Session",
  });
  const data = await response.text();
  assert.match(data, /event: done/);
  assert.match(data, /Hi!/);
  assert.match(data, /"citations":\[\]/);
  assert.equal(
    chatQuery("Hi, explain login", "Explain Session"),
    "Hi, explain login",
  );
  assert.equal(
    chatQuery("What does this project do?", "hi"),
    "What does this project do?",
  );
  assert.match(chatQuery("Where is it called?", "Explain Session"), /Session/);
  for (const question of [
    "Which file implements the OAuth callback and what URL does it redirect to?",
    "Which files import each other, and what do they import?",
    "What does launchCode return and who approved that value?",
    "What does thatMissingSymbol do?",
  ])
    assert.equal(
      chatQuery(question, "What do alpha(0) and beta(0) return?"),
      question,
    );
});

test("overview starts with README and grouped references link each valid source", async (t) => {
  const { env, api, call, login, drain } = fixture();
  t.mock.method(globalThis, "fetch", api);
  const cookie = await login("alice");
  await call("/repos", cookie, "POST", {
    url: "https://github.com/test/private",
  });
  await drain();
  const original = env.AI.run;
  env.AI.run = async (model, body) =>
    model.includes("bge")
      ? original(model, body)
      : new Response(
          'data: {"response":"Project [1,"}\n\ndata: {"response":" 2,99]."}\n\ndata: [DONE]\n\n',
        ).body;
  const response = await call("/repos/1/chat/stream", cookie, "POST", {
    question: "What does this project do?",
  });
  const stream = await response.text();
  const done = JSON.parse(stream.split("event: done\ndata: ")[1]);
  assert.equal(done.answer, "Project [1][2].");
  assert.equal(done.citations.length, 2);
  assert.equal(done.citations[0].file_path, "README.md");
  assert.notEqual(done.citations[1].file_path, "README.md");
  assert.doesNotMatch(stream, /99/);
});

test("abstentions never stream or save references, including legacy history", async (t) => {
  const { env, api, call, login, drain, db } = fixture();
  t.mock.method(globalThis, "fetch", api);
  const cookie = await login("alice");
  await call("/repos", cookie, "POST", {
    url: "https://github.com/test/private",
  });
  await drain();
  const original = env.AI.run;
  const legacy =
    "The provided excerpts do not mention PostgreSQL or customer invoices [1][2][3]. Therefore, the evidence is insufficient to determine which table stores invoices.";
  for (const reply of [
    legacy,
    "INSUFFICIENT",
    "There is no evidence of an invoice table [1, 2].",
    "I can't determine that from the provided code [2].",
    "The table is invoices.",
  ]) {
    env.AI.run = async (model, body) =>
      model.includes("bge")
        ? original(model, body)
        : new Response(
            [...reply]
              .map(
                (response) => "data: " + JSON.stringify({ response }) + "\n\n",
              )
              .join("") + "data: [DONE]\n\n",
          ).body;
    const stream = await (
      await call("/repos/1/chat/stream", cookie, "POST", {
        question: "Which table stores invoices?",
      })
    ).text();
    const done = JSON.parse(stream.split("event: done\ndata: ")[1]);
    assert.deepEqual(done.citations, []);
    assert.match(done.answer, /insufficient/i);
    assert.doesNotMatch(stream, /\[\d|INSUFFICIENT|table is invoices/);
  }
  const history = async () =>
    (await (await call("/conversations/1", cookie)).json()).messages;
  assert.deepEqual((await history())[1].citations, []);
  db.prepare("UPDATE messages SET content=?,citations=? WHERE id=2").run(
    legacy,
    JSON.stringify([{ source_id: 1 }]),
  );
  const messages = await history();
  assert.equal(messages[0].content, "Which table stores invoices?");
  assert.deepEqual(messages[1].citations, []);
  assert.doesNotMatch(messages[1].content, /\[1\]/);
});

test("partial answers keep the numeric result and drop citations for missing context", async () => {
  const reply =
    "42 [1]. The method is defined in the config.ts class [2]. The excerpts do not specify a database [2].";
  const env = {
    AI: {
      run: async () =>
        new Response(
          "data: " +
            JSON.stringify({ response: reply }) +
            "\n\ndata: [DONE]\n\n",
        ).body,
    },
  };
  const stream = await streamAnswer(
    env,
    { owner: "test", name: "example" },
    [1, 2].map((chunk_id) => ({ chunk_id, path: chunk_id + ".ts" })),
    "What number and database?",
    "a".repeat(40),
  ).text();
  assert.doesNotMatch(stream, /\[2\]|database|config.ts class/);
  const done = JSON.parse(stream.split("event: done\ndata: ")[1]);
  assert.equal(done.answer, "42 [1].");
  assert.deepEqual(
    done.citations.map((c) => c.source_id),
    [1],
  );
});

test("chat follows same-file helpers and constants, keeping unrelated snapshots out", async () => {
  const { env, db } = fixture();
  const { expandEvidence } = await import("./evidence.mjs");
  db.exec(`INSERT INTO repos(uid,github_id,owner,name,default_branch,private) VALUES(1,7,'test','example','main',1);
    INSERT INTO runs(repo,status) VALUES(1,'READY'),(1,'READY');
    INSERT INTO files(run,path,language,oid) VALUES(1,'core.ts','typescript','a'),(2,'core.ts','typescript','b'),(1,'screen.tsx','tsx','c');`);
  const add = db.prepare(
    "INSERT INTO chunks(file_id,start_line,end_line,start_char,char_count,symbol_name,symbol_type,content) VALUES(?,1,2,?,10,?,?,?)",
  );
  add.run(1, 0, "UNIT", "const", "const UNIT=2; const MIN_SIZE=10;");
  add.run(
    1,
    10,
    "checkSize",
    "function",
    "function checkSize(n){ return allowedSize(n) }",
  );
  add.run(
    1,
    20,
    "allowedSize",
    "function",
    "function allowedSize(n){ return n >= MIN_SIZE }",
  );
  add.run(
    2,
    0,
    "allowedSize",
    "function",
    "function allowedSize(n){ return false }",
  );
  add.run(
    3,
    0,
    null,
    "source",
    "<button disabled={!canResize}>Resize</button>",
  );
  const start = {
    chunk_id: 10,
    file_id: 1,
    path: "core.ts",
    content: "function resize(n){checkSize(n)}",
    symbol_name: "resize",
  };
  const result = await expandEvidence(
    env,
    { active: 1 },
    "How does resize work and what does the user see?",
    [start],
  );
  assert.deepEqual(
    result.map((x) => x.chunk_id).sort((a, b) => a - b),
    [1, 2, 3, 5, 10],
  );
});

test("complex chat maps quotes to real chunks and drops unsupported recovery claims", async () => {
  let calls = 0;
  const env = {
    AI: {
      async run() {
        calls++;
        const response =
          'It writes once. ::: writeOnce()\nIt rolls back on failure. ::: writeOnce()\nA forged quote. ::: invented recovery\nThe user sees "Please try again" ::: render(error)\nThe tables store everything. ::: writeOnce()\nThe user sees an alert. ::: writeOnce()\nUNKNOWN';
        return new Response(
          "data: " + JSON.stringify({ response }) + "\n\ndata: [DONE]\n\n",
        ).body;
      },
    },
  };
  const matches = ["writeOnce()", "render(error)"].map((content, i) => ({
    content,
    chunk_id: i + 1,
    path: "app.js",
  }));
  const stream = await streamAnswer(
    env,
    { owner: "test", name: "example" },
    matches,
    "Trace how the app writes the record and what recovery message is displayed?",
    "a",
  ).text();
  assert.equal(calls, 1);
  assert.match(stream, /It writes once \[1\]/);
  assert.doesNotMatch(
    stream,
    /tables store|sees an alert|rolls back|forged quote|invented recovery|Please try again|UNKNOWN|\[2\]/,
  );
});

test("literal arguments are not evidence of a stored value", async () => {
  const { supportedBy } = await import("./evidence.mjs");
  const caller = {
    text: "if (active) state.rev = Math.max(state.rev ?? 0, remaining); else update(state, 0)",
    path: "caller.js",
  };
  const helper = {
    text: "state.remaining = active ? seconds : null",
    path: "helper.js",
  };
  assert.equal(supportedBy("The timer is set to 0", [caller]), false);
  assert.equal(supportedBy("The timer is set to null", [caller]), false);
  assert.equal(supportedBy("The timer is set to null", [helper]), true);
  assert.equal(supportedBy("It passes 0 to update", [caller]), true);
  assert.equal(supportedBy("The data is stored in tables", [caller]), false);
  assert.equal(supportedBy("The player sees a message", [caller]), false);
});
