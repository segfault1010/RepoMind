import { ai, limitFor, midnight, Pause } from "./limits.mjs";
import { backgroundEnabled, backgroundAccess } from "./installation.mjs";
import {
  sql,
  rows,
  check,
  gh,
  pathFor,
  access,
  account,
  Problem,
  now,
} from "./auth.mjs";
export const embedding = "@cf/baai/bge-small-en-v1.5";
const languages = new Map(
  Object.entries({
    py: "python",
    md: "markdown",
    js: "javascript",
    jsx: "javascript",
    cjs: "javascript",
    mjs: "javascript",
    ts: "typescript",
    tsx: "tsx",
    mts: "typescript",
    cts: "typescript",
  }),
);
export function language(path) {
  const parts = path.toLowerCase().split("/"),
    name = parts.at(-1);
  if (
    parts.some(
      (p) =>
        /^([.]git|[.]aws|[.]ssh|[.]next|[.]tox|[.]venv|[.]mypy_cache|[.]pytest_cache|venv|env|vendor|node_modules|dist|build|coverage|secrets|credentials|__pycache__)$/.test(
          p,
        ) || p.startsWith(".env"),
    ) ||
    /(^|[._-])(secrets?|credentials?|private[_-]?key|generated|autogen|passwords?|tokens?|id_rsa|pem|min|pb2|pb2_grpc)([._-]|$)/.test(
      name,
    )
  )
    return;
  return languages.get(name.split(".").at(-1));
}
export function split(content) {
  const chunks = [],
    lines = content.split("\n");
  let offset = 0,
    start = 0;
  while (start < lines.length) {
    const header = lines[start].match(
      /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(class|def|function|interface|type|const|#{1,6})\s+([\w$.-]+)/,
    );
    let end = start,
      length = 0;
    while (end < lines.length && end - start < 32) {
      if (
        end > start &&
        (length + lines[end].length > 1300 ||
          /^\s*(?:export\s+)?(?:async\s+)?(?:def|class|function|interface|#{1,6})\s/.test(
            lines[end],
          ))
      )
        break;
      length += lines[end++].length + 1;
    }
    const text = lines.slice(start, end).join("\n");
    const points = Array.from(text);
    for (let i = 0; i < points.length; i += 1400) {
      const content = points.slice(i, i + 1400).join("");
      if (content.trim())
        chunks.push({
          content,
          start_line: start + 1,
          end_line: end,
          start_char: offset + i,
          char_count: Array.from(content).length,
          symbol_type: header?.[1] || "source",
          symbol_name: header?.[2] || null,
        });
    }
    offset += points.length + 1;
    start = end;
  }
  return chunks;
}
export function imports(text) {
  const found = new Set();
  for (const match of text.matchAll(
    /(?:^\s*(?:from|import)\s+([.\w]+)|\b(?:from\s*|import\s*(?:\(\s*)?|require\s*\(\s*)["']([.][^"'\n]+)["'])/gm,
  ))
    found.add(match[1] || match[2]);
  return JSON.stringify([...found].slice(0, 150));
}
export function pack(vector) {
  check(vector?.length === 384, 503, "Embedding service unavailable.");
  return btoa(
    String.fromCharCode(
      ...vector.map(
        (x) => 128 + Math.max(-127, Math.min(127, Math.round(x * 256))),
      ),
    ),
  );
}
// Claim only pending work. The partial unique index serializes imports and
// syncs, including a webhook racing the previous job's completion.
export async function enqueue(env, repo, pendingOnly = false, pause = null) {
  const run = await sql(
    env,
    pendingOnly
      ? `INSERT OR IGNORE INTO runs(repo)
       SELECT r.id FROM repos r LEFT JOIN sessions s ON s.uid=r.uid
       WHERE r.id=? AND r.pending=1 AND (?=1 OR s.expires>unixepoch())
       AND (r.expires_at IS NULL OR r.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now'))
       RETURNING id`
      : "INSERT OR IGNORE INTO runs(repo) VALUES (?) RETURNING id",
    repo,
    ...(pendingOnly ? [+backgroundEnabled(env)] : []),
  ).first();
  if (!run) return false;
  await sql(
    env,
    "UPDATE repos SET latest=?,pending=0 WHERE id=?",
    run.id,
    repo,
  ).run();
  if (pause) await pauseRun(env, run.id, pause);
  else await sendRun(env, run.id);
  return true;
}
export async function failed(env, id, message) {
  await sql(
    env,
    "UPDATE runs SET status='FAILED',error_message=? WHERE id=? AND status IN ('QUEUED','FETCHING')",
    message,
    id,
  ).run();
}
async function prepare(env, r, user, info) {
  const base = pathFor(r);
  const head = await gh(
    user.token,
    base + "/commits/" + encodeURIComponent(info.default_branch),
  );
  check(/^[a-f0-9]{40}$/.test(head.sha), 422, "Invalid revision.");
  const old =
    r.active &&
    (await sql(
      env,
      "SELECT commit_sha FROM runs WHERE id=?",
      r.active,
    ).first());
  if (old?.commit_sha === head.sha) {
    await sql(
      env,
      "UPDATE runs SET status='READY',commit_sha=?,changes=? WHERE id=?",
      head.sha,
      JSON.stringify({
        up_to_date: true,
        reused: r.previous_chunks,
        embedded: 0,
      }),
      r.latest,
    ).run();
    return false;
  }
  const tree = await gh(
    user.token,
    base + "/git/trees/" + head.sha + "?recursive=1",
  );
  check(
    !tree.truncated,
    422,
    "GitHub truncated the repository tree. Import a smaller project.",
  );
  const files = [];
  let total = 0;
  for (const f of tree.tree) {
    const lang = language(f.path);
    if (
      !lang ||
      f.type !== "blob" ||
      !["100644", "100755"].includes(f.mode) ||
      !f.size
    )
      continue;
    check(
      f.size <= 500000 && /^[a-f0-9]{40}$/.test(f.sha),
      422,
      "A source file exceeds the 500 KB limit.",
    );
    total += f.size;
    files.push({ path: f.path, language: lang, oid: f.sha });
  }
  check(
    files.length && files.length <= 1000 && total <= 25000000,
    422,
    "Import a repository with 1–1,000 supported files and up to 25 MB of source.",
  );
  const statements = [];
  for (let i = 0; i < files.length; i += 100)
    statements.push(
      sql(
        env,
        "INSERT OR IGNORE INTO files(run,path,language,oid) SELECT ?,json_extract(value,'$.path'),json_extract(value,'$.language'),json_extract(value,'$.oid') FROM json_each(?)",
        r.latest,
        JSON.stringify(files.slice(i, i + 100)),
      ),
    );
  statements.push(
    sql(
      env,
      "UPDATE runs SET status='FETCHING',commit_sha=?,total_files=?,updated=unixepoch() WHERE id=? AND status='QUEUED'",
      head.sha,
      files.length,
      r.latest,
    ),
    sql(
      env,
      "UPDATE repos SET default_branch=?,private=? WHERE id=?",
      info.default_branch,
      +info.private,
      r.id,
    ),
  );
  await env.DB.batch(statements);
  return true;
}
async function indexFile(env, r, user, f) {
  const previous =
    r.active &&
    (await sql(
      env,
      "SELECT id FROM files WHERE run=? AND path=? AND oid=?",
      r.active,
      f.path,
      f.oid,
    ).first());
  if (previous) {
    await env.DB.batch([
      sql(
        env,
        "INSERT OR IGNORE INTO chunks(file_id,start_line,end_line,start_char,char_count,symbol_type,symbol_name,content,vector) SELECT ?,start_line,end_line,start_char,char_count,symbol_type,symbol_name,content,vector FROM chunks WHERE file_id=?",
        f.id,
        previous.id,
      ),
      sql(
        env,
        "UPDATE files SET (content,line_count,imports)=(SELECT content,line_count,imports FROM files WHERE id=?) WHERE id=?",
        previous.id,
        f.id,
      ),
    ]);
    return;
  }
  const blob = await gh(user.token, pathFor(r) + "/git/blobs/" + f.oid, true);
  const data = await blob.arrayBuffer();
  check(data.byteLength <= 500000, 422, "Source too large.");
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    text = "";
  }
  if (
    text.includes("\0") ||
    /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/.test(text)
  )
    text = "";
  const chunks = split(text);
  const writes = [];
  for (let i = 0; i < chunks.length; i += 16) {
    const batch = chunks.slice(i, i + 16);
    const result = await ai(env, embedding, {
      text: batch.map((c) => c.content),
    });
    batch.forEach((c, j) => {
      c.vector = pack(result.data[j]);
    });
    writes.push(
      sql(
        env,
        `INSERT OR IGNORE INTO chunks(file_id,start_line,end_line,start_char,char_count,symbol_type,symbol_name,content,vector)
 SELECT ?,value->>'start_line',value->>'end_line',value->>'start_char',value->>'char_count',value->>'symbol_type',value->>'symbol_name',value->>'content',value->>'vector' FROM json_each(?)`,
        f.id,
        JSON.stringify(batch),
      ),
    );
  }
  writes.push(
    sql(
      env,
      "UPDATE files SET content=?,line_count=?,imports=? WHERE id=?",
      text,
      text.split("\n").length,
      imports(text),
      f.id,
    ),
  );
  await env.DB.batch(writes);
}
async function publish(env, r) {
  const stats = await sql(
    env,
    `SELECT count(*) total, count(old.id) existing,coalesce(sum(old.oid<>f.oid),0) modified,
 (SELECT count(*) FROM files WHERE run=?) previous FROM files f LEFT JOIN files old ON old.run=? AND old.path=f.path WHERE f.run=?`,
    r.active,
    r.active,
    r.latest,
  ).first();
  const { total, reused } = await sql(
    env,
    `SELECT count(*) total,count(old.id) reused FROM chunks c JOIN files f ON f.id=c.file_id LEFT JOIN files old ON old.run=? AND old.path=f.path AND old.oid=f.oid WHERE f.run=?`,
    r.active,
    r.latest,
  ).first();
  check(total > 0, 422, "No indexable source found.");
  const changes = {
    added: stats.total - stats.existing,
    modified: stats.modified,
    deleted: stats.previous - stats.existing,
    renamed: 0,
    embedded: total - reused,
    reused,
  };
  await env.DB.batch([
    sql(
      env,
      "UPDATE runs SET status='READY',processed_files=total_files,total_chunks=?,changes=? WHERE id=? AND status='FETCHING'",
      total,
      JSON.stringify(changes),
      r.latest,
    ),
    sql(
      env,
      "UPDATE repos SET active=? WHERE latest=? AND EXISTS(SELECT 1 FROM runs WHERE id=? AND status='READY')",
      r.latest,
      r.latest,
      r.latest,
    ),
  ]);
}
export async function processJob(env, id) {
  const r = await sql(
    env,
    `SELECT r.*,j.status,a.total_chunks previous_chunks FROM repos r JOIN runs j ON j.id=r.latest LEFT JOIN runs a ON a.id=r.active WHERE r.latest=? AND NOT EXISTS(SELECT 1 FROM sync_pauses WHERE run=j.id) AND j.status IN ('QUEUED','FETCHING') AND (expires_at IS NULL OR expires_at>?)`,
    id,
    new Date().toISOString(),
  ).first();
  if (!r) return;
  const session = await account(env, null, r.uid);
  const user = session ?? (await backgroundAccess(env, r));
  const info = session ? await access(session.token, r) : user.info;
  if (r.status === "QUEUED") {
    if (!(await prepare(env, r, user, info))) return enqueue(env, r.id, true);
  } else {
    const todo = await rows(
      env,
      "SELECT id,path,oid FROM files WHERE run=? AND content IS NULL LIMIT 4",
      id,
    );
    for (const file of todo) await indexFile(env, r, user, file);
    if (todo.length < 4) {
      await publish(env, r);
      return enqueue(env, r.id, true);
    }
    await sql(
      env,
      "UPDATE runs SET updated=unixepoch(),processed_files=(SELECT count(*) FROM files WHERE run=? AND content IS NOT NULL) WHERE id=?",
      id,
      id,
    ).run();
  }
  await sendRun(env, id);
}
export async function dispatchPending(env, githubId = null) {
  const candidates = await rows(
    env,
    `SELECT r.id FROM repos r LEFT JOIN sessions s ON s.uid=r.uid
 WHERE r.pending=1 AND (?=1 OR s.expires>?) AND (r.expires_at IS NULL OR r.expires_at>?)
 AND NOT EXISTS (SELECT 1 FROM runs j WHERE j.repo=r.id AND j.status IN ('QUEUED','FETCHING'))
 ${githubId === null ? "" : "AND r.github_id=?"} LIMIT 6`,
    +backgroundEnabled(env),
    now(),
    new Date().toISOString(),
    ...(githubId === null ? [] : [githubId]),
  );
  for (const r of candidates.slice(0, 5)) await enqueue(env, r.id, true);
  if (candidates.length > 5) await env.JOBS.send({ dispatch: true, githubId });
}
export async function scheduled(env) {
  await env.DB.batch(
    ["sessions", "oauth", "deliveries"]
      .map((t) => sql(env, "DELETE FROM " + t + " WHERE expires<=?", now()))
      .concat([
        sql(
          env,
          "DELETE FROM repos WHERE expires_at<=?",
          new Date().toISOString(),
        ),
      ]),
  );
  // D1 can hit a write limit between creating a run and linking it.
  // Repair only abandoned, unfinished runs. Keep any later push pending.
  await sql(
    env,
    `UPDATE repos SET latest=j.id FROM runs j WHERE j.repo=repos.id
    AND j.status='QUEUED' AND j.updated<? AND (repos.latest IS NULL OR repos.latest<j.id)`,
    now() - 1800,
  ).run();
  await resumeRuns(env);
  await reconcile(env);
  await dispatchPending(env);
}

// A run keeps its original status and unique job slot while paused. Completed
// files, the last published snapshot and any later pending push stay intact.
export async function pauseRun(env, id, limit) {
  await sql(
    env,
    `INSERT INTO sync_pauses(run,retry_at,reason)
    SELECT id,?,? FROM runs WHERE id=? AND status IN ('QUEUED','FETCHING')
    ON CONFLICT(run) DO UPDATE SET retry_at=excluded.retry_at, reason=excluded.reason
    WHERE excluded.retry_at>=sync_pauses.retry_at`,
    limit.retryAt,
    limit.message,
    id,
  ).run();
}
async function sendRun(env, id) {
  try {
    await env.JOBS.send({ id });
  } catch (error) {
    await pauseRun(env, id, limitFor(error, "queue"));
  }
}
async function resumeRuns(env) {
  // If D1 or Workers was unavailable even the pause may not have been
  // recorded. Recover stale jobs instead of failing them after 30 minutes.
  const due = await rows(
    env,
    `SELECT j.id FROM runs j JOIN repos r ON r.latest=j.id
    LEFT JOIN sync_pauses p ON p.run=j.id
    LEFT JOIN sessions s ON s.uid=r.uid
    WHERE j.status IN ('QUEUED','FETCHING') AND (?=1 OR s.expires>?)
    AND ((p.run IS NULL AND j.updated<?) OR p.retry_at<=?)
    ORDER BY coalesce(p.retry_at,j.updated),j.id LIMIT 5`,
    +backgroundEnabled(env),
    now(),
    now() - 1800,
    now(),
  );
  for (const { id } of due) {
    const [claim] = await env.DB.batch([
      sql(
        env,
        `UPDATE runs SET updated=? WHERE id=? AND status IN ('QUEUED','FETCHING')
        AND coalesce((SELECT retry_at FROM sync_pauses WHERE run=?),updated+1800)<=?`,
        now(),
        id,
        id,
        now(),
      ),
      sql(
        env,
        "DELETE FROM sync_pauses WHERE run=? AND retry_at<=?",
        id,
        now(),
      ),
    ]);
    if (claim.meta.changes) await sendRun(env, id);
  }
}

// A webhook can be lost before the Worker or D1 accepts it. Compare heads
// after the daily reset, with a bounded number of installations per tick.
async function reconcile(env) {
  if (!backgroundEnabled(env)) return;
  const repos = await rows(
    env,
    `SELECT r.*,a.commit_sha FROM repos r
    JOIN runs a ON a.id=r.active JOIN runs j ON j.id=r.latest
    LEFT JOIN sync_checks c ON c.repo=r.id
    WHERE j.status='READY' AND r.pending=0 AND (c.next_check IS NULL OR c.next_check<=?)
    ORDER BY coalesce(c.next_check,0),r.id LIMIT 3`,
    now(),
  );
  for (const repo of repos) {
    let next = midnight();
    try {
      const { token, info } = await backgroundAccess(env, repo);
      const head = await gh(
        token,
        pathFor(repo) + "/commits/" + encodeURIComponent(info.default_branch),
      );
      if (head.sha !== repo.commit_sha && /^[a-f0-9]{40}$/.test(head.sha)) {
        await sql(
          env,
          "UPDATE repos SET pending=1 WHERE id=? AND active=? AND latest=?",
          repo.id,
          repo.active,
          repo.latest,
        ).run();
      }
    } catch (error) {
      // An installation may be absent or revoked. Never fetch without it.
      if (error instanceof Pause) next = error.retryAt;
      else if (!(error instanceof Problem) || error.status >= 500)
        next = now() + 900;
    }
    await sql(
      env,
      "INSERT OR REPLACE INTO sync_checks(repo,next_check) SELECT id,? FROM repos WHERE id=?",
      next,
      repo.id,
    ).run();
  }
}
