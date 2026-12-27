import { githubLimit } from "./limits.mjs";
// Only background jobs use installation credentials. Browser requests must
// continue to use GitHub user authorization, including after a later login.
import { access, check, enc, gh, now, pathFor } from "./auth.mjs";

const encode = (bytes) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
const part = (value) => encode(enc.encode(JSON.stringify(value)));

export function backgroundEnabled(env) {
  return !!(env.GITHUB_APP_PKCS8 && env.GITHUB_APP_CLIENT_ID);
}

async function appJwt(env) {
  const key = await crypto.subtle.importKey(
    "pkcs8",
    Uint8Array.from(atob(env.GITHUB_APP_PKCS8), (c) => c.charCodeAt(0)),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const time = now();
  const message =
    part({ alg: "RS256", typ: "JWT" }) +
    "." +
    part({
      iss: env.GITHUB_APP_CLIENT_ID,
      iat: time - 60,
      exp: time + 300,
    });
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    enc.encode(message),
  );
  return message + "." + encode(signature);
}

// Reuse a repository-scoped token briefly within a warm worker. No tokens
// are written to D1 or queue messages. GitHub checks every source request.
const tokens = new Map();
async function mint(env, r) {
  const jwt = await appJwt(env);
  const installation = await gh(jwt, pathFor(r) + "/installation");
  check(
    Number.isSafeInteger(installation.id) &&
      installation.id > 0 &&
      !installation.suspended_at &&
      ["User", "Organization"].includes(installation.target_type),
    403,
    "GitHub installation unavailable.",
  );
  const response = await fetch(
    "https://api.github.com/app/installations/" +
      installation.id +
      "/access_tokens",
    {
      method: "POST",
      redirect: "manual",
      headers: {
        "User-Agent": "RepoMind",
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        Authorization: "Bearer " + jwt,
      },
      body: JSON.stringify({
        repository_ids: [r.github_id],
        permissions: { contents: "read" },
      }),
    },
  );
  githubLimit(response);
  check(
    response.ok,
    response.status >= 500 ? 503 : 403,
    "Unable to authorize background sync.",
  );
  const result = await response.json();
  check(
    result.token &&
      result.permissions?.contents === "read" &&
      result.repositories?.length === 1 &&
      result.repositories[0].id === r.github_id,
    403,
    "Expected read access to one repository.",
  );
  return result.token;
}

export async function backgroundAccess(env, r) {
  check(backgroundEnabled(env), 401, "Sign in and retry the import.");
  const key = env.GITHUB_APP_CLIENT_ID + ":" + r.github_id;
  const cached = tokens.get(key);
  const token =
    cached && cached.until > now() ? cached.token : await mint(env, r);
  try {
    const info = await access(token, r, { installation: true });
    if (info.owner?.id !== r.uid) {
      const user = await gh(token, "/user/" + r.uid);
      check(
        user.id === r.uid && user.login,
        403,
        "Repository access unavailable.",
      );
      const permission = await gh(
        token,
        pathFor(r) +
          "/collaborators/" +
          encodeURIComponent(user.login) +
          "/permission",
      );
      check(
        permission.user?.id === r.uid &&
          ["read", "write", "admin", "maintain", "triage"].includes(
            permission.permission,
          ),
        403,
        "Repository access unavailable.",
      );
    }
    if (cached?.token !== token) {
      if (tokens.size >= 64) tokens.delete(tokens.keys().next().value);
      tokens.set(key, { token, until: now() + 300 });
    }
    return { token, info };
  } catch (error) {
    tokens.delete(key);
    throw error;
  }
}
