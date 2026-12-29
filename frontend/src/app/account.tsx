import UsageIndicator from "./usage";
import { responseDetail } from "./stream";
import { useEffect, useState, type ReactNode } from "react";
import {
  ArrowUpRight,
  GitPullRequest,
  LockKeyhole,
  Layers3,
  LogOut,
} from "lucide-react";

function DemoLink() {
  if (process.env.NEXT_PUBLIC_APP_MODE !== "cloud") return null;
  return (
    <div className="try-demo">
      <p>
        Search code, explore dependencies and ask AI about Requests, Flask or
        Click. No GitHub account needed.
      </p>
      <a href="/demo">
        Try Live Demo <ArrowUpRight />
      </a>
    </div>
  );
}

type Session = {
  enabled: boolean;
  configured?: boolean;
  login: string | null;
  install_url: string | null;
  usage?: boolean;
};
type Pull = {
  title: string;
  url: string;
  summary: string;
  state: string;
  number: number;
  truncated: boolean;
  files: {
    filename: string;
    status: string;
    additions: number;
    deletions: number;
  }[];
};

export function SessionGate({
  children,
}: {
  children: (session: Session) => ReactNode;
}) {
  const [session, set] = useState<Session>();
  const [error, fail] = useState("");
  useEffect(() => {
    let active = true;
    let revision = 0;
    async function check() {
      const current = ++revision;
      try {
        const r = await fetch("/api/v1/auth/session", {
          cache: "no-store",
          signal: AbortSignal.timeout(10000),
        });
        if (!r.ok)
          throw Error(
            await responseDetail(r, "Could not verify your workspace."),
          );
        const data: Session = await r.json();
        if (active && current === revision) {
          set(data);
          fail("");
        }
      } catch (e) {
        if (active && current === revision) {
          set(undefined);
          fail(
            e instanceof Error && e.name === "Error"
              ? e.message
              : "Could not verify your workspace.",
          );
        }
      }
    }
    void check();
    const timer = setInterval(check, 60000);
    window.addEventListener("pageshow", check);
    window.addEventListener("focus", check);
    window.addEventListener("repomind-session", check);
    return () => {
      active = false;
      clearInterval(timer);
      window.removeEventListener("pageshow", check);
      window.removeEventListener("focus", check);
      window.removeEventListener("repomind-session", check);
    };
  }, []);
  if (error)
    return (
      <main className="signin">
        <div role="alert">
          {error}
          <button onClick={() => location.reload()}>Retry</button>
        </div>
        <DemoLink />
      </main>
    );
  if (!session)
    return (
      <main>
        <div className="skeleton">Opening workspace…</div>
      </main>
    );
  if (session.configured === false)
    return (
      <main className="signin">
        <LockKeyhole />
        <h1>RepoMind</h1>
        <p role="status">
          GitHub sign-in is awaiting app registration. Please check back soon.
        </p>
        <DemoLink />
      </main>
    );
  if (
    session.enabled &&
    !session.login &&
    process.env.NEXT_PUBLIC_APP_MODE === "cloud"
  )
    return (
      <main className="welcome">
        <header>
          <Layers3 />
          RepoMind<a href="#import">Import a repository ↓</a>
        </header>
        <div className="opening">
          <div>
            <h1>Find your way through a codebase.</h1>
            <p>
              Search a real Python project, follow imports and check AI answers
              against the source.
            </p>
            <a className="primary" href="/demo">
              Try Live Demo <ArrowUpRight size={17} />
            </a>
            <p className="caption">
              Requests, Flask and Click · No sign-in needed
            </p>
          </div>
          <figure aria-label="Example from the Requests library">
            <figcaption>
              psf / requests <span>sessions.py</span>
            </figcaption>
            <pre>
              <span>
                <b>557</b> <em>def</em> <strong>request</strong>(
              </span>
              <span>
                <b>558</b> self,
              </span>
              <span>
                <b>559</b> method: <em>str</em>,
              </span>
              <span>
                <b>560</b> url: _t.UriType,
              </span>
              <span>
                <b>561</b> params: _t.ParamsType = <em>None</em>,
              </span>
              <span>
                <b>562</b> data: _t.DataType = <em>None</em>,
              </span>
            </pre>
          </figure>
        </div>
        <div id="import">
          <div>
            <h2>Explore your own repositories</h2>
            <p>
              Choose what to share on GitHub. Cloudflare stores imported source
              and chats until you delete them or set an expiry. Workers AI
              processes code, searches and questions. Only import code you have
              permission to share.
            </p>
          </div>
          <a href="/api/v1/auth/login">
            Continue with GitHub <ArrowUpRight size={16} />
          </a>
        </div>
      </main>
    );
  if (session.enabled && !session.login)
    return (
      <main className="signin">
        <LockKeyhole />
        <h1>Sign in to RepoMind</h1>
        <p>
          Choose which repositories to share with RepoMind. This server stores
          imported source and chats until you delete them or set an expiry. Only
          import code you have permission to share.
        </p>
        <a href="/api/v1/auth/login">
          Continue with GitHub <ArrowUpRight />
        </a>
      </main>
    );
  return children(session);
}

export function AccountBar({
  login,
  install,
  usageCount,
}: {
  usageCount?: number;
  login: string;
  install: string;
}) {
  const [error, fail] = useState("");
  async function logout() {
    try {
      const response = await fetch("/api/v1/auth/logout", { method: "POST" });
      if (!response.ok) {
        fail(await responseDetail(response, "Sign out failed. Try again."));
        return;
      }
      location.replace("/");
    } catch {
      fail("Sign out failed. Try again.");
    }
  }
  return (
    <div className="account-row">
      <strong>@{login}</strong>
      {usageCount !== undefined && <UsageIndicator count={usageCount} />}
      <a href={install} target="_blank" rel="noreferrer">
        Manage GitHub access <ArrowUpRight />
      </a>
      <button onClick={logout}>
        <LogOut />
        Sign out
      </button>
      {error && <span role="alert">{error}</span>}
    </div>
  );
}

export function RepositoryTools({
  id,
  authenticated,
  expires,
  refresh,
}: {
  id: number;
  authenticated: boolean;
  expires?: string | null;
  refresh: () => void;
}) {
  const [selection, setDays] = useState<string>();
  const current = expires ? "current" : "";
  const days = selection ?? current;
  const [number, choose] = useState("");
  const [pull, show] = useState<Pull>();
  const [error, fail] = useState("");
  const [pending, busy] = useState(false);
  const [saved, confirm] = useState(false);
  async function run(retention: boolean) {
    if (retention && days === current) return;
    busy(true);
    fail("");
    confirm(false);
    if (!retention) show(undefined);
    try {
      const base = "/api/v1/repos/" + id;
      const response = retention
        ? await fetch(base + "/retention", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ days: days ? Number(days) : null }),
          })
        : await fetch(base + "/pulls/" + number, { cache: "no-store" });
      if (response.status === 401)
        window.dispatchEvent(new Event("repomind-session"));
      if (!response.ok)
        throw Error(await responseDetail(response, "Request failed."));
      const data = await response.json();
      if (retention) {
        setDays(undefined);
        refresh();
        confirm(true);
      } else show(data);
    } catch (e) {
      fail(e instanceof Error ? e.message : "Request failed.");
    } finally {
      busy(false);
    }
  }
  return (
    <details className="repo-controls">
      <summary>
        {authenticated ? "Pull requests & retention" : "Data retention"}
        {expires && (
          <span>Deletes {new Date(expires).toLocaleDateString()}</span>
        )}
      </summary>
      {authenticated && (
        <>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void run(false);
            }}
          >
            <GitPullRequest />
            <input
              type="number"
              min="1"
              max="2147483647"
              required
              placeholder="Pull request number"
              aria-label="Pull request number"
              value={number}
              onChange={(e) => choose(e.target.value)}
            />
            <button disabled={pending || !number}>Summarize PR</button>
          </form>
          {pull && (
            <div className="pull-summary" aria-live="polite">
              <a href={pull.url} target="_blank" rel="noreferrer">
                #{pull.number} · {pull.title} ({pull.state}) <ArrowUpRight />
              </a>
              <p>{pull.summary}</p>
              {pull.files.map((file) => (
                <div key={file.filename}>
                  {file.status} · {file.filename}{" "}
                  <span>
                    +{file.additions} / −{file.deletions}
                  </span>
                </div>
              ))}
              {pull.truncated && <p>Highlights cover the first 100 files.</p>}
            </div>
          )}
        </>
      )}
      <p>
        {expires
          ? "Scheduled deletion: " + new Date(expires).toLocaleString() + "."
          : "Kept until you remove it."}{" "}
        Deletion removes all snapshots and chats from RepoMind.
      </p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void run(true);
        }}
      >
        <select
          aria-label="Automatic deletion"
          disabled={pending}
          value={days}
          onChange={(e) => {
            setDays(e.target.value);
            confirm(false);
          }}
        >
          {expires && (
            <option value="current">
              Scheduled for {new Date(expires).toLocaleDateString()}
            </option>
          )}
          <option value="">Keep indefinitely</option>
          {[1, 7, 30, 90, 365].map((n) => (
            <option key={n} value={n}>
              Delete in {n} {n === 1 ? "day" : "days"}
            </option>
          ))}
        </select>
        <button disabled={pending || days === current}>Save retention</button>
      </form>
      {saved && <p role="status">Retention saved.</p>}
      {error && <div role="alert">{error}</div>}
    </details>
  );
}
