import { githubLimit, limitFor } from "./limits.mjs";
export const enc = new TextEncoder();
export const now = () => Math.floor(Date.now() / 1000);
export const sql = (env, q, ...args) =>
  args.length ? env.DB.prepare(q).bind(...args) : env.DB.prepare(q);
export const rows = async (...args) => (await sql(...args).all()).results;
export class Problem extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
export function check(ok, status, message) {
  if (!ok) throw new Problem(status, message);
}
export const json = (data, status = 200) =>
  Response.json(data, {
    status,
    headers: {
      "cache-control": "private, no-store",
      "referrer-policy": "no-referrer",
    },
  });
const b64 = (a) =>
  btoa(String.fromCharCode(...new Uint8Array(a)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
const bytes = (s) =>
  Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) =>
    c.charCodeAt(0),
  );
const random = () => b64(crypto.getRandomValues(new Uint8Array(32)));
export const hash = async (s) =>
  b64(await crypto.subtle.digest("SHA-256", enc.encode(s)));
const cookie = (req, key) =>
  req.headers
    .get("cookie")
    ?.split(/;\s*/)
    .find((s) => s.startsWith(key + "="))
    ?.slice(key.length + 1);
function redirect(url, name, value, ttl) {
  return new Response(null, {
    status: 303,
    headers: {
      Location: url,
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "Set-Cookie":
        name +
        "=" +
        value +
        "; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=" +
        ttl,
    },
  });
}
async function crypt(env, uid, value, decrypt = false) {
  const key = await crypto.subtle.importKey(
    "raw",
    bytes(env.SESSION_ENCRYPTION_KEY),
    "AES-GCM",
    false,
    ["encrypt", "decrypt"],
  );
  const iv = decrypt
    ? bytes(value.split(".")[0])
    : crypto.getRandomValues(new Uint8Array(12));
  const params = {
    name: "AES-GCM",
    iv,
    additionalData: enc.encode(String(uid)),
  };
  if (decrypt)
    return new TextDecoder().decode(
      await crypto.subtle.decrypt(params, key, bytes(value.split(".")[1])),
    );
  return (
    b64(iv) +
    "." +
    b64(await crypto.subtle.encrypt(params, key, enc.encode(value)))
  );
}
export async function gh(token, path, raw = false) {
  const res = await fetch("https://api.github.com" + path, {
    redirect: "manual",
    headers: {
      "User-Agent": "RepoMind",
      Authorization: "Bearer " + token,
      Accept: raw
        ? "application/vnd.github.raw+json"
        : "application/vnd.github+json",
    },
  });
  check(res.status !== 401, 401, "GitHub session expired. Sign in again.");
  githubLimit(res);
  check(
    res.ok,
    res.status >= 500 ? 503 : 404,
    "GitHub resource unavailable. Check installation access.",
  );
  return raw ? res : res.json();
}
export const pathFor = (r) =>
  "/repos/" + encodeURIComponent(r.owner) + "/" + encodeURIComponent(r.name);
export async function access(token, r, { installation = false } = {}) {
  const info = await gh(token, pathFor(r));
  check(
    info.id === r.github_id &&
      (installation || info.permissions?.pull !== false) &&
      info.full_name.toLowerCase() === (r.owner + "/" + r.name).toLowerCase(),
    404,
    "Repository unavailable.",
  );
  // Installation tokens can report pull=false even with contents:read.
  // Always verify them against the commits endpoint, including public repos.
  if (installation || info.private !== false || info.visibility !== "public")
    await gh(token, pathFor(r) + "/commits?per_page=1");
  return info;
}
export async function account(env, req, uid) {
  const sid = req && cookie(req, "__Host-repomind");
  if (!uid && !sid) return null;
  const user = await sql(
    env,
    "SELECT * FROM sessions WHERE expires>? AND " + (uid ? "uid=?" : "sid=?"),
    now(),
    uid || (await hash(sid)),
  ).first();
  if (!user) return null;
  user.token = await crypt(env, user.uid, user.ciphertext, true);
  return user;
}
export async function auth(req, env, url) {
  const route = url.pathname.slice("/api/v1/auth/".length);
  const ready = !!(
    env.GITHUB_APP_CLIENT_ID &&
    env.GITHUB_APP_CLIENT_SECRET &&
    env.GITHUB_APP_SLUG &&
    env.SESSION_ENCRYPTION_KEY &&
    env.GITHUB_WEBHOOK_SECRET
  );
  if (route === "session" && req.method === "GET") {
    const user = ready ? await account(env, req) : null;
    return json({
      enabled: true,
      configured: ready,
      login: user?.login ?? null,
      usage: !!user,
      install_url: user
        ? "https://github.com/apps/" +
          env.GITHUB_APP_SLUG +
          "/installations/new"
        : null,
    });
  }
  check(ready, 503, "GitHub registration is pending.");
  const callback = env.ORIGIN + "/api/v1/auth/callback";
  if (route === "login" && req.method === "GET") {
    const state = random(),
      verifier = random();
    await sql(
      env,
      "INSERT INTO oauth VALUES (?,?,?)",
      await hash(state),
      verifier,
      now() + 600,
    ).run();
    const args = new URLSearchParams({
      client_id: env.GITHUB_APP_CLIENT_ID,
      redirect_uri: callback,
      state,
      code_challenge: await hash(verifier),
      code_challenge_method: "S256",
    });
    return redirect(
      "https://github.com/login/oauth/authorize?" + args,
      "__Host-rmstate",
      state,
      600,
    );
  }
  if (route === "callback" && req.method === "GET") {
    const state = url.searchParams.get("state"),
      code = url.searchParams.get("code");
    check(
      state && code && state === cookie(req, "__Host-rmstate"),
      400,
      "Invalid sign-in. Start again.",
    );
    const record = await sql(
      env,
      "DELETE FROM oauth WHERE state=? AND expires>? RETURNING verifier",
      await hash(state),
      now(),
    ).first();
    check(record, 400, "Expired sign-in. Start again.");
    const res = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      redirect: "manual",
      headers: {
        "User-Agent": "RepoMind",
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        client_id: env.GITHUB_APP_CLIENT_ID,
        client_secret: env.GITHUB_APP_CLIENT_SECRET,
        code,
        redirect_uri: callback,
        code_verifier: record.verifier,
      }),
    }).catch(() => {
      throw new Problem(502, "Could not reach GitHub for sign-in.");
    });
    githubLimit(res);
    check(res.ok, 502, "GitHub token exchange unavailable.");
    const data = await res.json().catch(() => {
        throw new Problem(502, "Unexpected GitHub token response.");
      }),
      ttl = Math.min(28800, data.expires_in ?? 28800);
    check(
      res.ok && data.access_token && ttl > 0,
      400,
      "GitHub sign-in failed.",
    );
    const user = await gh(data.access_token, "/user").catch((e) => {
        if (e instanceof Problem || limitFor(e)) throw e;
        throw new Problem(502, "GitHub profile unavailable.");
      }),
      sid = random();
    check(
      Number.isSafeInteger(user.id) && user.id > 0 && user.login,
      400,
      "Invalid account.",
    );
    const ciphertext = await crypt(env, user.id, data.access_token).catch(
      () => {
        throw new Problem(503, "Session encryption unavailable.");
      },
    );
    await sql(
      env,
      "INSERT OR REPLACE INTO sessions VALUES (?,?,?,?,?)",
      user.id,
      await hash(sid),
      user.login,
      ciphertext,
      now() + ttl,
    )
      .run()
      .catch((error) => {
        throw (
          limitFor(error) ?? new Problem(503, "Session storage unavailable.")
        );
      });
    return redirect(env.ORIGIN + "/", "__Host-repomind", sid, ttl);
  }
  if (route === "logout" && req.method === "POST") {
    await sql(
      env,
      "DELETE FROM sessions WHERE sid=?",
      await hash(cookie(req, "__Host-repomind") || ""),
    ).run();
    return new Response(null, {
      status: 204,
      headers: {
        "Set-Cookie":
          "__Host-repomind=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0",
        "Cache-Control": "no-store",
      },
    });
  }
  throw new Problem(404, "Unknown authentication route.");
}
