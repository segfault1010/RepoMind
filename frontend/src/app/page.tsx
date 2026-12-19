"use client";

import {
  useCallback,
  useEffect,
  useState,
  useRef,
  type FormEvent,
} from "react";
import {
  ArrowUpRight,
  BookOpen,
  Box,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  FileCode2,
  Folder,
  GitBranch,
  GitCommitHorizontal,
  LoaderCircle,
  Plus,
  RefreshCw,
  Search,
  Trash2,
} from "lucide-react";

type Repo = {
  id: number;
  name: string;
  owner: string;
  github_url: string;
  default_branch: string | null;
};
type Progress = {
  status: string;
  commit_sha: string | null;
  processed_files: number;
  total_files: number;
  total_chunks: number;
  error_message: string | null;
};
type Entry = { id: number; path: string; language: string; line_count: number };
type Chunk = {
  id: number;
  symbol_type: string;
  symbol_name: string | null;
  start_line: number;
  end_line: number;
  start_char: number;
  char_count: number;
  token_count: number;
};
type Source = Entry & { content: string; chunks?: Chunk[] };

async function request(path: string, options?: RequestInit) {
  const response = await fetch("/api/v1/repos" + path, {
    cache: "no-store",
    signal: AbortSignal.timeout(12000),
    ...options,
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(
      body?.detail ?? "Could not reach the API. Check the local services.",
    );
  }
  return response;
}

async function api<T>(path: string, options?: RequestInit): Promise<T> {
  return (await request(path, options)).json();
}

function problem(error: unknown) {
  return error instanceof Error ? error.message : "Connection interrupted.";
}

function Tree({
  entries,
  base = "",
  selected,
  onSelect,
}: {
  entries: Entry[];
  base?: string;
  selected?: number;
  onSelect: (entry: Entry) => void;
}) {
  const folders = new Map<string, Entry[]>();
  const leaves: Entry[] = [];
  for (const entry of entries) {
    const parts = entry.path.slice(base.length).split("/");
    if (parts.length === 1) leaves.push(entry);
    else {
      const dir = parts[0];
      if (!folders.has(dir)) folders.set(dir, []);
      folders.get(dir)!.push(entry);
    }
  }
  return (
    <>
      {Array.from(folders, ([folder, items]) => (
        <details key={folder} open={base === ""}>
          <summary>
            <ChevronRight className="caret" />
            <Folder />
            {folder}
          </summary>
          <div className="nested">
            <Tree
              entries={items}
              base={base + folder + "/"}
              selected={selected}
              onSelect={onSelect}
            />
          </div>
        </details>
      ))}
      {leaves.map((entry) => (
        <button
          key={entry.id}
          className="leaf"
          aria-pressed={selected === entry.id}
          onClick={() => onSelect(entry)}
        >
          {entry.language === "python" ? <FileCode2 /> : <BookOpen />}
          <span>{entry.path.slice(base.length)}</span>
        </button>
      ))}
    </>
  );
}

function SourcePane({
  file,
  id,
  choose,
}: {
  file: Source;
  id: string;
  choose: (value: string) => void;
}) {
  const chunks = file.chunks ?? [];
  const chunk = chunks.find((item) => String(item.id) === id);
  // PostgreSQL and Python count code points. JavaScript slice uses UTF-16.
  const text = chunk
    ? Array.from(file.content)
        .slice(chunk.start_char, chunk.start_char + chunk.char_count)
        .join("")
    : file.content;
  return (
    <>
      {chunks.length > 0 && (
        <div className="outline-row">
          <label>
            <select
              aria-label="Browse source chunks"
              value={id}
              onChange={(event) => choose(event.target.value)}
            >
              <option value="">
                Full file · {chunks.length}{" "}
                {chunks.length === 1 ? "chunk" : "chunks"}
              </option>
              {chunks.map((item, index) => (
                <option key={item.id} value={item.id}>
                  {index + 1}. {item.symbol_name || item.symbol_type} · L
                  {item.start_line}–{item.end_line}
                </option>
              ))}
            </select>
            <ChevronDown />
          </label>
          {chunk && (
            <span>
              {chunk.symbol_type} · {chunk.token_count} tokens
            </span>
          )}
        </div>
      )}
      <pre tabIndex={0} key={id}>
        {text || "Empty file"}
      </pre>
    </>
  );
}

type Match = Pick<
  Chunk,
  "symbol_name" | "symbol_type" | "start_line" | "end_line"
> & {
  chunk_id: number;
  file_id: number;
  path: string;
  score: number;
  content: string;
};

function SemanticSearch({
  repoId,
  open,
}: {
  repoId: number;
  open: (match: Match) => void;
}) {
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<Match[]>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  async function search(event: FormEvent) {
    event.preventDefault();
    if (!query.trim() || pending) return;
    setPending(true);
    setError("");
    setMatches(undefined);
    try {
      setMatches(
        await api<Match[]>(`/${repoId}/search`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ query: query.trim() }),
        }),
      );
    } catch (e) {
      setError(problem(e));
    } finally {
      setPending(false);
    }
  }
  return (
    <div className="semantic">
      <form role="search" onSubmit={search}>
        <Search />
        <input
          aria-label="Search repository"
          placeholder="Describe the code you need"
          maxLength={512}
          value={query}
          disabled={pending}
          onChange={(e) => {
            setQuery(e.target.value);
            setMatches(undefined);
            setError("");
          }}
        />
        <button disabled={!query.trim() || pending}>
          {pending ? "Searching…" : "Search"}
        </button>
      </form>
      {error && <div role="alert">{error}</div>}
      {matches && (
        <div aria-live="polite" className="matches">
          {matches.length === 0 && <p>No indexed chunks found.</p>}
          {matches.map((m) => (
            <button key={m.chunk_id} onClick={() => open(m)}>
              <strong>{m.symbol_name || m.symbol_type}</strong>
              <small>Cosine {m.score.toFixed(3)}</small>
              <span>
                {m.path} · L{m.start_line}–{m.end_line}
              </span>
              <code>{m.content.slice(0, 180)}</code>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function Browser({ repo, progress }: { repo: Repo; progress: Progress }) {
  const [chunkId, chooseChunk] = useState("");
  const viewer = useRef<HTMLElement>(null);
  const [files, setFiles] = useState<Entry[]>([]);
  const [selected, select] = useState<Entry>();
  const [source, setSource] = useState<Source>();
  const [error, setError] = useState("");
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let active = true;
    api<Entry[]>("/" + repo.id + "/tree")
      .then((data) => {
        if (active) {
          setFiles(data);
          select(data.find((f) => f.path === "README.md") ?? data[0]);
        }
      })
      .catch((e) => {
        if (active) setError(problem(e));
      });
    return () => {
      active = false;
    };
  }, [repo.id, attempt]);
  useEffect(() => {
    if (!selected) return;
    let active = true;
    api<Source>("/" + repo.id + "/files/" + selected.id)
      .then((data) => {
        if (active) setSource(data);
      })
      .catch((e) => {
        if (active) setError(problem(e));
      });
    return () => {
      active = false;
    };
  }, [repo.id, selected, attempt]);
  if (error)
    return (
      <div role="alert">
        {error}{" "}
        <button
          onClick={() => {
            setError("");
            retry(attempt + 1);
          }}
        >
          Retry
        </button>
      </div>
    );
  const shown = source && source.id === selected?.id ? source : null;
  return (
    <>
      <div className="meta">
        <span>
          <GitBranch />
          {repo.default_branch}
        </span>
        <a
          target="_blank"
          rel="noreferrer"
          href={repo.github_url + "/tree/" + progress.commit_sha}
        >
          <GitCommitHorizontal />
          {progress.commit_sha?.slice(0, 7)}
          <ArrowUpRight />
        </a>
        <span>{files.length} files</span>
        {progress.total_chunks > 0 && (
          <span>{progress.total_chunks} chunks</span>
        )}
      </div>
      {progress.status === "READY" && files.length > 0 && (
        <SemanticSearch
          repoId={repo.id}
          open={(m) => {
            const file = files.find((f) => f.id === m.file_id);
            if (file) {
              select(file);
              chooseChunk(String(m.chunk_id));
              viewer.current?.focus();
              viewer.current?.scrollIntoView({ block: "start" });
            }
          }}
        />
      )}
      <div className="browser">
        <aside>
          <div className="bar">Files</div>
          <div className="tree">
            <Tree
              entries={files}
              selected={selected?.id}
              onSelect={(file) => {
                chooseChunk("");
                select(file);
              }}
            />
          </div>
        </aside>
        <article ref={viewer} tabIndex={-1}>
          <div className="bar">
            <Code2 />
            <span title={selected?.path}>{selected?.path}</span>
            <small>{shown?.line_count ?? "…"} lines</small>
          </div>
          {shown ? (
            <SourcePane
              key={shown.id}
              file={shown}
              id={chunkId}
              choose={chooseChunk}
            />
          ) : (
            <pre>Loading source…</pre>
          )}
        </article>
      </div>
    </>
  );
}

function Snapshot({
  repo,
  refresh,
  submit,
  remove,
  pending,
}: {
  repo: Repo;
  refresh: () => void;
  submit: (url: string) => void;
  remove: () => void;
  pending: boolean;
}) {
  const [state, setState] = useState<Progress>();
  const [error, setError] = useState("");
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const data = await api<Progress>("/" + repo.id + "/status");
        if (!active) return;
        setState(data);
        if (["FETCHED", "PARSED", "READY"].includes(data.status)) {
          if (!repo.default_branch) refresh();
        } else if (data.status !== "FAILED") timer = setTimeout(poll, 1000);
      } catch (e) {
        if (active) setError(problem(e));
      }
    }
    void poll();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [repo.id, repo.default_branch, refresh, attempt]);
  const done = state && ["FETCHED", "PARSED", "READY"].includes(state.status);
  const failed = state?.status === "FAILED";
  return (
    <section>
      <div className="heading">
        <h2>
          <Box />
          <span>
            {repo.owner} / <strong>{repo.name}</strong>
          </span>
        </h2>
        {done && (
          <span className="badge">
            <Check />
            {state.status === "PARSED"
              ? "Parsed"
              : state.status === "READY"
                ? "Ready"
                : "Fetched"}
          </span>
        )}
        {(done || failed) && (
          <button
            disabled={pending}
            className="delete"
            title="Remove local snapshot"
            aria-label="Remove local snapshot"
            onClick={remove}
          >
            <Trash2 />
          </button>
        )}
      </div>
      {error ? (
        <div role="alert">
          {error}{" "}
          <button
            onClick={() => {
              setError("");
              retry(attempt + 1);
            }}
          >
            Retry
          </button>
        </div>
      ) : done ? (
        <Browser repo={repo} progress={state} />
      ) : failed ? (
        <div role="alert">
          {state.error_message}
          <button disabled={pending} onClick={() => submit(repo.github_url)}>
            <RefreshCw />
            Retry import
          </button>
        </div>
      ) : (
        <div role="status">
          <LoaderCircle className="spin" />
          {state?.status === "QUEUED"
            ? "Queued for import"
            : state?.status === "EMBEDDING"
              ? "Indexing source for search…"
              : state?.status === "PARSING"
                ? "Parsing source files…"
                : state?.total_files
                  ? `Checking files · ${state.processed_files} / ${state.total_files}`
                  : "Reading repository…"}
          <progress
            value={
              state?.status !== "PARSING" &&
              state?.status !== "EMBEDDING" &&
              state?.total_files
                ? state.processed_files
                : undefined
            }
            max={state?.total_files || 1}
          />
        </div>
      )}
    </section>
  );
}

export default function Home() {
  const [repos, setRepos] = useState<Repo[]>([]);
  const [id, choose] = useState<number>();
  const [url, setUrl] = useState("");
  const [pending, setPending] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const [version, bump] = useState(0);
  const revision = useRef(0);
  const refresh = useCallback(async () => {
    const token = ++revision.current;
    try {
      const rows: Repo[] = [];
      for (;;) {
        const page = await api<Repo[]>("?limit=100&offset=" + rows.length);
        rows.push(...page);
        if (page.length < 100) break;
      }
      if (token === revision.current) {
        setRepos(rows);
        setLoaded(true);
      }
    } catch (e) {
      if (token === revision.current) setError(problem(e));
    }
  }, []);
  useEffect(() => {
    const timer = setTimeout(refresh, 0);
    return () => clearTimeout(timer);
  }, [refresh]);
  const repo = repos.find((r) => r.id === id) ?? repos[0];
  async function submit(value: string) {
    setPending(true);
    setError("");
    try {
      const job = await api<{ repository_id: number }>("", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: value.trim() }),
      });
      choose(job.repository_id);
      setUrl("");
      bump((v) => v + 1);
    } catch (e) {
      setError(problem(e));
    } finally {
      await refresh();
      setPending(false);
    }
  }
  async function remove() {
    if (
      !window.confirm(
        "Remove this repository and its files from RepoMind? GitHub will be unchanged.",
      )
    )
      return;
    setPending(true);
    setError("");
    try {
      await request("/" + repo.id, { method: "DELETE" });
      choose(undefined);
      await refresh();
    } catch (e) {
      setError(problem(e));
    } finally {
      setPending(false);
    }
  }
  return (
    <main>
      <header>
        <span className="logo">
          <Code2 />
        </span>
        RepoMind<small>Local workspace</small>
      </header>
      <h1>Repositories</h1>
      <p>
        Import a public GitHub repository to search and browse its Python and
        Markdown files.
      </p>
      <form
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          void submit(url);
        }}
      >
        <GitBranch />
        <input
          type="url"
          required
          maxLength={256}
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="https://github.com/owner/repository"
          aria-label="GitHub repository URL"
        />
        <button disabled={pending || !url.trim()}>
          <Plus />
          Import repository
        </button>
      </form>
      {error && (
        <div role="alert">
          {error}
          <button
            onClick={() => {
              setError("");
              void refresh();
            }}
          >
            Refresh
          </button>
        </div>
      )}
      {repo ? (
        <>
          <div className="picker">
            <label>
              <Box />
              <select
                aria-label="Select repository"
                value={repo.id}
                onChange={(e) => choose(Number(e.target.value))}
              >
                {repos.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.owner}/{r.name}
                  </option>
                ))}
              </select>
              <ChevronDown />
            </label>
            <span>{repos.length} saved</span>
          </div>
          <Snapshot
            key={repo.id + "-" + version}
            repo={repo}
            refresh={refresh}
            submit={submit}
            remove={remove}
            pending={pending}
          />
        </>
      ) : loaded ? (
        <div className="empty">
          <Folder />
          <strong>No repositories yet</strong>Paste a GitHub URL above to import
          your first snapshot.
        </div>
      ) : (
        !error && <p>Loading repositories…</p>
      )}
    </main>
  );
}
