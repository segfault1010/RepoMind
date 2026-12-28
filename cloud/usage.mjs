import { sql, now } from "./auth.mjs";
import { midnight } from "./limits.mjs";

// Only account-wide sums are requested. Keep identifiers and credentials out
// of both the stored snapshot and the response sent to signed-in users.
const daily = [
  ["AI neurons", 10000, "aiInferenceAdaptiveGroups", "totalNeurons"],
  ["Worker requests", 100000, "workersInvocationsAdaptive", "requests"],
  [
    "Queue operations",
    10000,
    "queueMessageOperationsAdaptiveGroups",
    "billableOperations",
  ],
  ["Database rows read", 5000000, "d1AnalyticsAdaptiveGroups", "rowsRead"],
  ["Database rows written", 100000, "d1AnalyticsAdaptiveGroups", "rowsWritten"],
];

export async function sampleUsage(account, token, at = now()) {
  if (!/^[a-f0-9]{32}$/.test(account) || !token)
    throw Error("Missing analytics credentials");
  const iso = (time) =>
    new Date(time * 1000).toISOString().replace(".000Z", "Z");
  const start = at - (at % 86400);
  if (start === at) return { at, used: daily.map(() => 0) };
  const range =
    '(filter:{datetime_geq:"' +
    iso(start) +
    '",datetime_lt:"' +
    iso(at) +
    '"},limit:1)';
  const query =
    '{viewer{accounts(filter:{accountTag:"' +
    account +
    '"}){' +
    [...new Set(daily.map((row) => row[2]))]
      .map(
        (group) =>
          group +
          range +
          "{sum{" +
          daily
            .filter((row) => row[2] === group)
            .map((row) => row[3])
            .join(" ") +
          "}}",
      )
      .join(" ") +
    "}}}";
  const response = await fetch("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    // Workers supports manual redirects at our compatibility date. The
    // response.ok check below rejects 3xx without forwarding the token.
    redirect: "manual",
    signal: AbortSignal.timeout(8000),
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + token,
    },
    body: JSON.stringify({ query }),
  });
  if (!response.ok) throw Error("Analytics unavailable");
  const { data, errors } = await response.json();
  const totals = data?.viewer?.accounts?.[0];
  if (errors?.length || !totals) throw Error("Incomplete analytics response");
  const used = daily.map(([, , group, key]) => {
    const rows = totals[group];
    const value =
      Array.isArray(rows) && rows.length === 0 ? 0 : rows?.[0]?.sum?.[key];
    if (!Number.isFinite(value) || value < 0)
      throw Error("Missing usage metric");
    return Math.ceil(value);
  });
  return { at, used };
}

export async function refreshUsage(env) {
  if (!env.CF_ANALYTICS_TOKEN) return;
  const { at, used } = await sampleUsage(
    env.CF_ANALYTICS_ACCOUNT,
    env.CF_ANALYTICS_TOKEN,
  );
  await sql(
    env,
    `INSERT INTO usage_snapshot(id,measured,totals) VALUES(1,?,?)
    ON CONFLICT(id) DO UPDATE SET measured=excluded.measured,totals=excluded.totals
    WHERE excluded.measured>usage_snapshot.measured`,
    at,
    JSON.stringify(used),
  ).run();
}

export async function usage(env, uid) {
  const result = await sql(
    env,
    `SELECT (SELECT count(*) FROM repos WHERE uid=? AND (expires_at IS NULL OR expires_at>?)) AS slots,
    measured,totals FROM (SELECT 1) LEFT JOIN usage_snapshot ON usage_snapshot.id=1`,
    uid,
    new Date().toISOString(),
  ).all();
  const { slots, measured, totals } = result.results[0];
  const reset = midnight();
  const fresh = measured >= reset - 86400 && measured <= now();
  const used = fresh ? JSON.parse(totals) : [];
  const size = result.meta?.size_after;
  function metric(name, limit, count) {
    return {
      name,
      limit,
      left: Number.isFinite(count) ? Math.max(0, limit - count) : null,
    };
  }
  return {
    reset,
    measured: fresh ? measured : null,
    daily: daily.map(([name, limit], i) => metric(name, limit, used[i])),
    storage: metric(
      "Workspace storage (MB)",
      500,
      Number.isFinite(size) ? Math.ceil(size / 1000000) : null,
    ),
    repositories: metric("Your repositories", 5, slots),
  };
}
