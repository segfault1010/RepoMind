import { guest } from "./guest.mjs";
import { usage, refreshUsage } from "./usage.mjs";
import {
  Pause,
  limitFor,
  limitDetail,
  storageFull,
  storageMessage,
} from "./limits.mjs";
import {
  sql,
  rows,
  check,
  Problem,
  json,
  auth,
  account,
  access,
  gh,
  pathFor,
  enc,
  now,
  hash,
} from "./auth.mjs";
import {
  dispatchPending,
  enqueue,
  failed,
  pauseRun,
  processJob,
  scheduled,
} from "./indexing.mjs";
import { chat, graph, nodes, search } from "./search.mjs";

async function input(req, max = 8192) {
  check(req.body, 400, "Missing request body.");
  let size = 0,
    parts = [];
  for await (const part of req.body) {
    size += part.length;
    check(size <= max, 413, "Request too large.");
    parts.push(part);
  }
  return new Uint8Array(await new Blob(parts).arrayBuffer());
}
async function body(req) {
  let data;
  try {
    data = JSON.parse(new TextDecoder().decode(await input(req)));
  } catch (e) {
    if (e instanceof Problem) throw e;
  }
  check(
    data && typeof data === "object" && !Array.isArray(data),
    400,
    "Invalid JSON.",
  );
  return data;
}
async function webhook(req, env) {
  const sig = req.headers.get("X-Hub-Signature-256");
  check(
    env.GITHUB_WEBHOOK_SECRET && /^sha256=[0-9a-f]{64}$/.test(sig),
    403,
    "Invalid signature.",
  );
  const bytes = await input(req, 2_000_000);
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(env.GITHUB_WEBHOOK_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  check(
    await crypto.subtle.verify(
      "HMAC",
      key,
      Uint8Array.from(sig.slice(7).match(/../g), (b) => parseInt(b, 16)),
      bytes,
    ),
    403,
    "Invalid signature.",
  );
  if (req.headers.get("X-GitHub-Event") === "push") {
    const data = JSON.parse(new TextDecoder().decode(bytes));
    if (
      data.repository?.id &&
      data.ref === "refs/heads/" + data.repository.default_branch
    ) {
      const d = await sql(
        env,
        "INSERT OR IGNORE INTO deliveries VALUES(?,?)",
        await hash(sig),
        now() + 86400,
      ).run();
      if (d.meta.changes) {
        await sql(
          env,
          "UPDATE repos SET pending=1 WHERE github_id=?",
          data.repository.id,
        ).run();
        // Keep pending flags for the recovery cron if the queue is unavailable.
        await dispatchPending(env, data.repository.id).catch(() =>
          console.warn("Push dispatch deferred"),
        );
      }
    }
  }
  return json({ status: "accepted" }, 202);
}
const visible = "(expires_at IS NULL OR expires_at>?)";
const current = () => new Date().toISOString();
async function owned(env, user, id) {
  const repo = await sql(
    env,
    "SELECT * FROM repos WHERE uid=? AND id=? AND " + visible,
    user.uid,
    id,
    current(),
  ).first();
  check(repo, 404, "Repository not found.");
  return repo;
}
function view(r) {
  return {
    id: r.id,
    owner: r.owner,
    name: r.name,
    private: !!r.private,
    default_branch: r.default_branch,
    github_url: "https://github.com/" + r.owner + "/" + r.name,
    expires_at: r.expires_at,
    active_indexing_run_id: r.active,
  };
}
async function add(env, user, req) {
  const { url } = await body(req);
  const m =
    typeof url === "string" &&
    url
      .trim()
      .match(
        /^https:\/\/github\.com\/([a-z0-9][a-z0-9-]{0,38})\/([a-z0-9._-]{1,100}?)(?:\.git)?\/?$/i,
      );
  check(
    m && ![".", ".."].includes(m[2]),
    422,
    "Expected https://github.com/owner/repository",
  );
  const owner = m[1].toLowerCase(),
    name = m[2].toLowerCase();
  const info = await gh(user.token, pathFor({ owner, name })).catch((error) => {
    if (error instanceof Problem && error.status === 404)
      throw new Problem(
        404,
        "Check the repository URL. For a private repository, open Manage GitHub access, select the repository, save and retry.",
      );
    throw error;
  });
  check(
    info.full_name?.toLowerCase() === owner + "/" + name &&
      Number.isSafeInteger(info.id) &&
      info.permissions?.pull !== false,
    404,
    "Repository unavailable.",
  );
  if (info.private !== false || info.visibility !== "public")
    await gh(user.token, pathFor({ owner, name }) + "/commits?per_page=1");
  await sql(
    env,
    `INSERT OR IGNORE INTO repos(uid,github_id,owner,name,default_branch,private)
 SELECT ?,?,?,?,?,? WHERE (SELECT count(*) FROM repos WHERE uid=?)<5`,
    user.uid,
    info.id,
    owner,
    name,
    info.default_branch,
    +info.private,
    user.uid,
  ).run();
  const r = await sql(
    env,
    "SELECT * FROM repos WHERE uid=? AND github_id=? AND " + visible,
    user.uid,
    info.id,
    current(),
  ).first();
  check(
    r,
    429,
    "The free workspace holds five repositories per account. Remove a snapshot before importing another.",
  );
  check(!r.active, 409, "Already imported. Use Sync to refresh.");
  check(await enqueue(env, r.id), 409, "An import is already running.");
  return json({ repository_id: r.id }, 202);
}
async function status(env, r) {
  const runs = await rows(
    env,
    "SELECT id,status,commit_sha,total_files,processed_files,total_chunks,error_message,changes FROM runs WHERE repo=? AND id IN (?,?)",
    r.id,
    r.latest,
    r.active,
  );
  const latest = runs.find((j) => j.id === r.latest);
  check(latest, 409, "Import is starting. Try again.");
  const pause = await sql(
    env,
    "SELECT reason,retry_at FROM sync_pauses WHERE run=?",
    r.latest,
  ).first();
  const active = runs.find((j) => j.id === r.active);
  return json({
    ...latest,
    ...(pause
      ? {
          status: "PAUSED",
          retry_at: pause.retry_at,
          error_message: pause.reason,
        }
      : {}),
    changes: JSON.parse(latest.changes),
    active: active ?? null,
  });
}
async function history(env, user, id, feedback, req) {
  const from = feedback
    ? "messages m JOIN chats c ON c.id=m.chat WHERE m.id=?"
    : "chats c WHERE c.id=?";
  const row = await sql(env, "SELECT c.repo FROM " + from, id).first();
  check(row, 404, "Conversation unavailable.");
  const r = await owned(env, user, row.repo);
  await access(user.token, r);
  if (feedback) {
    const { rating } = await body(req);
    check([1, -1].includes(rating), 422, "Invalid rating.");
    await sql(
      env,
      "UPDATE messages SET rating=? WHERE id=? AND role='assistant'",
      rating,
      id,
    ).run();
    return json({ rating });
  }
  const messages = await rows(
    env,
    "SELECT id,role,content,citations FROM messages WHERE chat=? ORDER BY id",
    id,
  );
  return json({
    id,
    messages: messages.map((m) => ({
      ...m,
      status: "complete",
      citations: JSON.parse(m.citations),
    })),
  });
}
async function workspace(req, env, url, user) {
  const path = url.pathname.slice("/api/v1".length),
    method = req.method;
  const read = method === "GET",
    write = method === "POST";
  const conv = path.match(/^\/conversations\/(\d+)$/),
    feedback = path.match(/^\/messages\/(\d+)\/feedback$/);
  if (conv && read) return history(env, user, +conv[1], false, req);
  if (feedback && write) return history(env, user, +feedback[1], true, req);
  if (read && path === "/usage") return json(await usage(env, user.uid));
  if (path === "/repos") {
    if (read)
      return json(
        (
          await rows(
            env,
            "SELECT * FROM repos WHERE uid=? AND " +
              visible +
              " ORDER BY id DESC LIMIT 100 OFFSET ?",
            user.uid,
            current(),
            Math.max(0, Number(url.searchParams.get("offset")) || 0),
          )
        ).map(view),
      );
    if (write) return add(env, user, req);
  }
  const match = path.match(/^\/repos\/(\d+)(?:\/(.+))?$/);
  check(match, 404, "Unknown route.");
  const r = await owned(env, user, +match[1]),
    action = match[2] || "";
  if (!action && method === "DELETE") {
    await sql(
      env,
      "DELETE FROM repos WHERE uid=? AND id=?",
      user.uid,
      r.id,
    ).run();
    return new Response(null, { status: 204 });
  }
  if (action === "retention" && write) {
    const { days } = await body(req);
    check(
      days === null || (Number.isInteger(days) && days >= 1 && days <= 3650),
      422,
      "Invalid retention period.",
    );
    r.expires_at =
      days === null
        ? null
        : new Date(Date.now() + days * 86400000).toISOString();
    await sql(
      env,
      "UPDATE repos SET expires_at=? WHERE id=?",
      r.expires_at,
      r.id,
    ).run();
    return json(view(r));
  }
  if (action === "status" && read) return status(env, r);
  if (action === "sync" && write) {
    // Ownership is checked above. Defer the GitHub read without exposing
    // source and repeat full authorization in the queue consumer.
    let pause;
    try {
      await access(user.token, r);
    } catch (error) {
      if (!(error instanceof Pause)) throw error;
      pause = error;
    }
    check(await enqueue(env, r.id, false, pause), 409, "Already indexing.");
    return json({ repository_id: r.id }, 202);
  }
  await access(user.token, r);
  if (!action && read) return json(view(r));
  const pull = action.match(/^pulls\/(\d+)$/);
  if (read && pull) {
    const base = pathFor(r) + "/pulls/" + pull[1];
    const p = await gh(user.token, base),
      files = await gh(user.token, base + "/files?per_page=100");
    check(p.base.repo.id === r.github_id, 404, "Pull request unavailable.");
    return json({
      url: view(r).github_url + "/pull/" + pull[1],
      number: p.number,
      title: p.title,
      state: p.state,
      summary:
        p.head.ref +
        " → " +
        p.base.ref +
        " · " +
        p.commits +
        (p.commits === 1 ? " commit · " : " commits · ") +
        p.changed_files +
        (p.changed_files === 1 ? " file · +" : " files · +") +
        p.additions +
        " −" +
        p.deletions,
      truncated: p.changed_files > 100,
      files: files
        .sort((a, b) => b.changes - a.changes)
        .slice(0, 5)
        .map(({ filename, status, additions, deletions }) => ({
          filename,
          status,
          additions,
          deletions,
        })),
    });
  }
  check(r.active, 409, "Wait for indexing to finish.");
  if (read && action === "tree")
    return json(
      await rows(
        env,
        "SELECT id,path,language,line_count FROM files WHERE run=? AND content<>'' ORDER BY path",
        r.active,
      ),
    );
  const file = action.match(/^files\/(\d+)$/),
    archived = action.match(/^chunks\/(\d+)\/source$/);
  if (read && (file || archived)) {
    const f = file
      ? await sql(
          env,
          "SELECT id,path,language,line_count,content FROM files WHERE run=? AND id=?",
          r.active,
          +file[1],
        ).first()
      : await sql(
          env,
          "SELECT f.id,path,language,line_count,f.content FROM files f JOIN chunks c ON c.file_id=f.id JOIN runs j ON j.id=f.run WHERE c.id=? AND j.repo=? AND j.status='READY'",
          +archived[1],
          r.id,
        ).first();
    check(f, 404, "File unavailable.");
    f.chunks = await rows(
      env,
      "SELECT id,start_line,end_line,start_char,char_count,symbol_name,symbol_type FROM chunks WHERE file_id=? ORDER BY start_char",
      f.id,
    );
    return json(f);
  }
  if (read && ["summary", "graph"].includes(action)) {
    const files = await nodes(env, r),
      focus = Number(url.searchParams.get("file_id"));
    const { commit_sha } = await sql(
      env,
      "SELECT commit_sha FROM runs WHERE id=?",
      r.active,
    ).first();
    const { incoming, ...g } = graph(files, focus);
    if (action === "graph") {
      check(
        files.some((f) => f.id === focus),
        404,
        "File missing.",
      );
      return json({ ...g, commit_sha });
    }
    const languages = {};
    for (const f of files)
      languages[f.language] = (languages[f.language] || 0) + 1;
    const readme = await sql(
      env,
      "SELECT substr(content,1,1200) text FROM files WHERE run=? AND lower(path)='readme.md'",
      r.active,
    ).first();
    return json({
      commit_sha,
      languages,
      readme: readme?.text ?? null,
      modules: files
        .map(({ id, path }) => ({
          id,
          path,
          importers: incoming.get(id)?.length || 0,
        }))
        .filter((m) => m.importers)
        .sort((a, b) => b.importers - a.importers)
        .slice(0, 8),
    });
  }
  if (action === "search" && write) {
    const start = Date.now(),
      data = await body(req),
      result = json(await search(env, r, data));
    if (data.mode === "hybrid_reranked")
      result.headers.set("Server-Timing", "total;dur=" + (Date.now() - start));
    return result;
  }
  if (action === "conversations" && read)
    return json(
      await rows(
        env,
        "SELECT id,title,created_at FROM chats WHERE repo=? ORDER BY id DESC LIMIT 100",
        r.id,
      ),
    );
  if (action === "chat/stream" && write) return chat(env, r, await body(req));
  throw new Problem(404, "Unknown route.");
}
export async function route(req, env) {
  const url = new URL(req.url);
  // GitHub still delivers signed pushes to the original Worker endpoint.
  if (url.origin !== env.ORIGIN) {
    if (req.method === "GET" || req.method === "HEAD")
      return Response.redirect(env.ORIGIN + "/", 302);
    check(
      req.method === "POST" && url.pathname === "/api/v1/github/webhook",
      403,
      "Incorrect workspace origin.",
    );
  }
  const ip = req.headers.get("CF-Connecting-IP") || "local";
  check(
    (await env.API.limit({ key: ip })).success,
    429,
    "Request limit reached. Please retry in a minute.",
  );
  if (url.pathname === "/api/v1/github/webhook" && req.method === "POST")
    return webhook(req, env);
  const demo =
    /^\/api\/demo\/(requests|flask|click)\/(search|chat\/stream)$/.exec(
      url.pathname,
    );
  // Only the public, stateless demo accepts the production Vercel origin.
  const vercelDemo =
    demo &&
    req.method === "POST" &&
    env.ORIGIN === "https://getrepomind.pages.dev" &&
    req.headers.get("Origin") === "https://getrepomind.vercel.app";
  if (req.method !== "GET")
    check(
      req.headers.get("Origin") === env.ORIGIN || vercelDemo,
      403,
      "Invalid workspace origin.",
    );
  if (req.method === "POST" || url.pathname === "/api/v1/auth/login")
    check(
      (await env.LIMIT.limit({ key: ip })).success,
      429,
      "Rate limit reached. Retry in a minute.",
    );
  if (demo && req.method === "POST") {
    check(
      req.headers.get("Content-Type")?.split(";")[0] === "application/json",
      415,
      "Expected JSON.",
    );
    return guest(
      { AI: env.AI, EXAMPLES: env.EXAMPLES },
      demo[1],
      demo[2],
      await body(req),
    );
  }
  if (url.pathname.startsWith("/api/v1/auth/")) return auth(req, env, url);
  const user = await account(env, req);
  check(user, 401, "Sign in with GitHub.");
  return workspace(req, env, url, user);
}
export default {
  async fetch(req, env) {
    try {
      return await route(req, env);
    } catch (e) {
      const limit = limitFor(e);
      if (limit) {
        const response = json(
          { detail: limitDetail(limit), retry_at: limit.retryAt },
          429,
        );
        response.headers.set(
          "Retry-After",
          String(Math.max(1, limit.retryAt - now())),
        );
        return response;
      }
      if (storageFull(e)) return json({ detail: storageMessage }, 507);
      if (e instanceof Problem) return json({ detail: e.message }, e.status);
      return json(
        {
          detail:
            "Cloud service unavailable. Retry later or use keyword search.",
        },
        503,
      );
    }
  },
  async queue(batch, env) {
    for (const msg of batch.messages) {
      try {
        if (msg.body.dispatch) await dispatchPending(env, msg.body.githubId);
        else await processJob(env, msg.body.id);
      } catch (e) {
        const limit = limitFor(e);
        if (limit && !msg.body.dispatch) {
          try {
            await pauseRun(env, msg.body.id, limit);
          } catch {
            /* D1 itself may be exhausted. The cron recovers stale runs. */
            console.warn("Pause unavailable, waiting for scheduled recovery");
          }
          continue;
        }
        if (msg.attempts < 3 && (!(e instanceof Problem) || e.status >= 429)) {
          msg.retry({ delaySeconds: 30 });
          continue;
        }
        if (msg.body.dispatch) continue;
        await failed(
          env,
          msg.body.id,
          storageFull(e)
            ? storageMessage
            : e instanceof Problem
              ? e.message
              : "Cloud indexing unavailable. Check free quotas and retry.",
        );
      }
    }
  },
  async scheduled(event, env) {
    await scheduled(env);
    await refreshUsage(env).catch(() =>
      console.warn("Usage refresh unavailable"),
    );
  },
};
