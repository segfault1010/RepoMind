"use client";

import dynamic from "next/dynamic";
import { SessionGate, AccountBar, RepositoryTools } from "./account";
import Chat from "./chat";
import { repoUrl, responseDetail, type Citation } from "./stream";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useState,
  useRef,
  type FormEvent,
} from "react";
import {
  ArrowUpRight,
  BookOpen,
  Box,
  Layers3,
  PanelsTopLeft,
  PanelLeft,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  FileCode2,
  Folder,
  GitBranch,
  Network,
  GitCommitHorizontal,
  LoaderCircle,
  Plus,
  RefreshCw,
  Search,
  MessageSquare,
  Trash2,
} from "lucide-react";

const cloud = process.env.NEXT_PUBLIC_APP_MODE === "cloud";
const DependencyGraph = dynamic(() => import("./graph"), { ssr: false });
const SourceEditor = dynamic(() => import("./editor"), {
  ssr: false,
  loading: () => <div className="skeleton">Loading editor…</div>,
});
type Repo = {
  id: number;
  name: string;
  owner: string;
  github_url: string;
  default_branch: string | null;
  private?: boolean;
  expires_at?: string | null;
};
type SnapshotInfo = {
  id: number;
  status: string;
  commit_sha: string | null;
  processed_files: number;
  total_files: number;
  total_chunks: number;
  error_message: string | null;
  retry_at?: number;
};
type Progress = SnapshotInfo & {
  active?: SnapshotInfo | null;
  changes?: {
    up_to_date?: boolean;
    added: number;
    modified: number;
    deleted: number;
    renamed: number;
    embedded: number;
    reused: number;
  } | null;
};
const languages = {
  python: "Python",
  javascript: "JavaScript",
  typescript: "TypeScript",
  tsx: "TSX",
  markdown: "Markdown",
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
type Selection = Pick<Entry, "id" | "path"> & { archive?: Citation };
type Source = Entry & { content: string; chunks?: Chunk[] };

async function request(
  path: string,
  options?: RequestInit,
  repoId?: number | string,
) {
  const response = await fetch(
    repoId === undefined ? "/api/v1/repos" + path : repoUrl(repoId, path),
    {
      cache: "no-store",
      signal: AbortSignal.timeout(12000),
      ...options,
    },
  );
  if (response.status === 401)
    window.dispatchEvent(new Event("repomind-session"));
  if (!response.ok) {
    throw new Error(
      await responseDetail(response, "Could not reach the API. Try again."),
    );
  }
  return response;
}

async function api<T>(
  path: string,
  options?: RequestInit,
  repoId?: number | string,
): Promise<T> {
  return (await request(path, options, repoId)).json();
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
        <details
          key={folder}
          open={base === "" || items.some((item) => item.id === selected)}
        >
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
          {entry.language === "markdown" ? <BookOpen /> : <FileCode2 />}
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
  const [plain, raw] = useState(false);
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
      <div className="outline-row">
        {chunks.length > 0 && (
          <label>
            <select
              aria-label="Browse source chunks"
              value={id}
              onChange={(event) => choose(event.target.value)}
            >
              <option value="">
                Full file · {chunks.length}{" "}
                {chunks.length === 1 ? "section" : "sections"}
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
        )}
        {chunk && (
          <span>
            {chunk.symbol_type} ·{" "}
            {chunk.token_count == null
              ? chunk.char_count + " characters"
              : chunk.token_count + " tokens"}
          </span>
        )}
        <button className="push" onClick={() => raw(!plain)}>
          {plain ? "Editor" : "Plain text"}
        </button>
      </div>
      {!text || plain ? (
        <pre tabIndex={0} key={id}>
          {text || "Empty file"}
        </pre>
      ) : (
        <div className="editor">
          <SourceEditor
            key={id}
            path={file.path}
            language={file.language === "tsx" ? "typescript" : file.language}
            start={chunk?.start_line}
            end={chunk?.end_line}
            text={text}
          />
        </div>
      )}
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

const scores = {
  graph: "Reciprocal rank",
  hybrid: "RRF",
  semantic: "Cosine",
  keyword: "Keyword",
  hybrid_reranked: cloud ? "Relevance" : "Logit",
};
function RepositorySearch({
  repoId,
  files,
  browse,
  open,
}: {
  repoId: number | string;
  files: Entry[];
  browse: () => void;
  open: (match: Match) => void;
}) {
  // Sample prompts name real symbols and can run without the hosted AI quota.
  const defaultMode = typeof repoId === "string" ? "keyword" : "semantic";
  const [mode, setMode] = useState<keyof typeof scores>(defaultMode);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [guided, guide] = useState(typeof repoId === "string");
  const [rerankMs, setRerankMs] = useState(0);
  const [language, filter] = useState("");
  const [fileId, pick] = useState("");
  const [elapsed, time] = useState(0);
  const [query, setQuery] = useState(
    repoId === "requests"
      ? "Session.request"
      : repoId === "flask"
        ? "dispatch_request"
        : repoId === "click"
          ? "Command.invoke"
          : "",
  );
  const [matches, setMatches] = useState<Match[]>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const activeFilters =
    Number(Boolean(language)) +
    Number(Boolean(fileId)) +
    Number(mode !== defaultMode);
  async function search(event: FormEvent) {
    event.preventDefault();
    if (!query.trim() || pending) return;
    setPending(true);
    setError("");
    setMatches(undefined);
    const started = performance.now();
    try {
      const response = await request(
        "search",
        {
          signal: AbortSignal.timeout(60000),
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            mode,
            query: query.trim(),
            language: language || undefined,
            file_id: fileId ? Number(fileId) : undefined,
          }),
        },
        repoId,
      );
      setRerankMs(
        Number(
          response.headers
            .get("Server-Timing")
            ?.match(/rerank;dur=([\d.]+)/)?.[1] ?? 0,
        ),
      );
      const results: Match[] = await response.json();
      // Put the exact symbol before related names such as Session.prepare_request.
      if (typeof repoId === "string" && mode === "keyword") {
        const name = query.trim().toLowerCase();
        const exact = (match: Match) =>
          Number(match.symbol_name?.toLowerCase() === name);
        results.sort((a, b) => exact(b) - exact(a));
      }
      setMatches(results);
    } catch (e) {
      setError(problem(e));
    } finally {
      time(Math.round(performance.now() - started));
      setPending(false);
    }
  }
  return (
    <div className="semantic">
      {guided && (
        <div className="guide">
          <div>
            <strong>
              {repoId === "requests"
                ? "How does Requests send an HTTP request?"
                : repoId === "flask"
                  ? "How does Flask route a request?"
                  : "How does Click run a command?"}
            </strong>
            <p>
              {matches?.length
                ? "Choose a result to see the matching lines in the file."
                : "Run the suggested search, or type your own."}
            </p>
          </div>
          <button
            onClick={() => {
              guide(false);
              setMatches(undefined);
              browse();
            }}
          >
            Browse files
          </button>
        </div>
      )}
      <form role="search" onSubmit={search}>
        <Search />
        <input
          aria-label="Search repository"
          placeholder="Search source code"
          maxLength={512}
          value={query}
          disabled={pending}
          onChange={(e) => {
            setQuery(e.target.value);
            guide(false);
            setMatches(undefined);
            setError("");
          }}
        />
        <button
          type="button"
          className="filters-button"
          aria-expanded={filtersOpen}
          aria-controls="filters"
          onClick={() => setFiltersOpen(!filtersOpen)}
        >
          Filters{activeFilters ? " (" + activeFilters + ")" : ""}
        </button>
        <div id="filters" hidden={!filtersOpen}>
          <select
            aria-label="Filter by language"
            disabled={pending}
            value={language}
            onChange={(e) => {
              filter(e.target.value);
              pick("");
              setMatches(undefined);
            }}
          >
            <option value="">All languages</option>
            {Object.entries(languages)
              .filter(
                ([lang]) => typeof repoId === "number" || lang === "python",
              )
              .map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
          </select>
          <select
            aria-label="Filter by file"
            disabled={pending}
            value={fileId}
            onChange={(e) => {
              pick(e.target.value);
              setMatches(undefined);
            }}
          >
            <option value="">All files</option>
            {files
              .filter((f) => !language || f.language === language)
              .map((f) => (
                <option key={f.id} value={f.id}>
                  {f.path}
                </option>
              ))}
          </select>
          <select
            className="mode"
            aria-label="Retrieval mode"
            value={mode}
            disabled={pending}
            onChange={(e) => {
              setMode(e.target.value as keyof typeof scores);
              setMatches(undefined);
              setError("");
            }}
          >
            {typeof repoId === "number" && (
              <option value="graph">Graph-assisted</option>
            )}
            <option value="hybrid">Hybrid</option>
            <option value="semantic">Semantic</option>
            <option value="keyword">Keyword</option>
            {typeof repoId === "number" && (
              <option value="hybrid_reranked">Hybrid + reranking</option>
            )}
          </select>
          <button
            type="button"
            disabled={pending || !activeFilters}
            onClick={() => {
              filter("");
              pick("");
              setMode(defaultMode);
              setMatches(undefined);
              setError("");
            }}
          >
            Reset
          </button>
        </div>
        <button className="run-search" disabled={!query.trim() || pending}>
          {pending ? "Searching…" : "Search"}
        </button>
      </form>
      {error && <div role="alert">{error}</div>}
      {pending && <div className="skeleton">Searching indexed sources…</div>}
      {matches && (
        <div aria-live="polite" className="matches">
          <div className="results-head">
            {matches.length} {matches.length === 1 ? "result" : "results"} ·{" "}
            {elapsed} ms{" "}
            {mode === "hybrid_reranked" &&
              !cloud &&
              ` · Reranking ${rerankMs.toFixed(1)} ms`}
            <button onClick={() => setMatches(undefined)}>Close results</button>
          </div>
          {matches.length === 0 && (
            <p>No matches. Try a different name or clear your filters.</p>
          )}
          {matches.map((m) => (
            <button
              key={m.chunk_id}
              onClick={() => {
                guide(false);
                open(m);
              }}
            >
              <strong>
                {m.path} · L{m.start_line}–{m.end_line}
              </strong>
              <small hidden={!filtersOpen}>
                {scores[mode]} {m.score.toFixed(mode === "hybrid" ? 6 : 3)}
              </small>
              <span>{m.symbol_name || m.symbol_type}</span>
              <code>{m.content.slice(0, 180)}</code>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

type Summary = {
  commit_sha: string | null;
  languages: Record<string, number>;
  readme: string | null;
  modules: { id: number; path: string; importers: number }[];
};

function RepositorySummary({
  repoId,
  commit,
  open,
}: {
  repoId: number | string;
  commit: string | null;
  open: (id: number) => void;
}) {
  const [data, setData] = useState<Summary>();
  const [error, fail] = useState("");
  const [attempt, retry] = useState(0);
  useEffect(() => {
    const request = new AbortController();
    api<Summary>(
      "summary",
      {
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(30000)]),
      },
      repoId,
    )
      .then((result) => {
        if (result.commit_sha !== commit)
          throw new Error("Snapshot changed. Reload the workspace.");
        if (!request.signal.aborted) setData(result);
      })
      .catch((e) => {
        if (!request.signal.aborted) fail(problem(e));
      });
    return () => request.abort();
  }, [repoId, commit, attempt]);
  return (
    <section
      className="repo-summary"
      id="repo-summary"
      aria-label="Repository summary"
    >
      {error ? (
        <div role="alert">
          {error}
          <button
            onClick={() => {
              fail("");
              retry(attempt + 1);
            }}
          >
            Retry
          </button>
        </div>
      ) : !data ? (
        <p role="status">Reading snapshot…</p>
      ) : (
        <>
          <div>
            <h2>Languages</h2>
            <p>
              {Object.entries(data.languages)
                .map(
                  ([lang, n]) =>
                    n +
                    " " +
                    (languages[lang as keyof typeof languages] ?? lang),
                )
                .join(" · ") || "No indexed files"}
            </p>
            {data.readme && (
              <>
                <h2>From the README</h2>
                <p>{data.readme}</p>
              </>
            )}
          </div>
          <div>
            <h2>Most imported files</h2>
            {data.modules.length > 0 && <p>Open a file to see its source.</p>}
            {!data.modules.length && <p>No local imports found.</p>}
            {data.modules.map((file) => (
              <button key={file.id} onClick={() => open(file.id)}>
                {file.path}
                <small>
                  {file.importers}{" "}
                  {file.importers === 1 ? "importer" : "importers"}
                </small>
              </button>
            ))}
          </div>
        </>
      )}
    </section>
  );
}

export function Browser({
  repo,
  progress,
}: {
  repo: Omit<Repo, "id"> & { id: number | string };
  progress: Pick<SnapshotInfo, "status" | "commit_sha" | "total_chunks">;
}) {
  const [tab, show] = useState("Source");
  const [chatOpen, setChatOpen] = useState(false);
  const chatToggle = useRef<HTMLButtonElement>(null);
  const mobileChat = useRef<HTMLButtonElement>(null);
  function closeChat() {
    setChatOpen(false);
    show("Source");
    const toggle = chatToggle.current;
    if (toggle?.offsetWidth) toggle.focus();
    else mobileChat.current?.focus();
  }
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [graphOpen, setGraphOpen] = useState(false);
  const [collapsed, collapse] = useState(false);
  const [loaded, ready] = useState(false);
  const [sourceError, fail] = useState("");
  const [chunkId, chooseChunk] = useState("");
  const [location, revisit] = useState(0);
  const viewer = useRef<HTMLElement>(null);
  const [files, setFiles] = useState<Entry[]>([]);
  const [selected, select] = useState<Selection>();
  const focusSource = useRef(false);
  useLayoutEffect(() => {
    if (!focusSource.current) return;
    focusSource.current = false;
    viewer.current?.focus({ preventScroll: true });
    viewer.current?.scrollIntoView({ block: "nearest" });
  }, [selected]);
  const [source, setSource] = useState<Source>();
  const [error, setError] = useState("");
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let active = true;
    api<Entry[]>("tree", undefined, repo.id)
      .then((data) => {
        if (active) {
          setFiles(data);
          ready(true);
          select(
            data.find(
              (f) =>
                f.path ===
                (typeof repo.id === "string"
                  ? `src/${repo.id}/${({ requests: "sessions", flask: "app", click: "core" } as Record<string, string>)[repo.id]}.py`
                  : "README.md"),
            ) ?? data[0],
          );
        }
      })
      .catch((e) => {
        if (active) setError(problem(e));
      });
    return () => {
      active = false;
    };
  }, [repo.id, attempt]);
  const sampleSource = typeof repo.id === "string" ? source?.id : undefined;
  useEffect(() => {
    // Pinned sample files are immutable for this Browser instance.
    if (!selected || sampleSource === selected.id) return;
    let active = true;
    api<Source>(
      selected.archive
        ? `chunks/${selected.archive.chunk_id}/source`
        : "files/" + selected.id,
      undefined,
      repo.id,
    )
      .then((data) => {
        if (active) {
          setSource(data);
          fail("");
        }
      })
      .catch((e) => {
        if (active) fail(problem(e));
      });
    return () => {
      active = false;
    };
  }, [repo.id, selected, sampleSource]);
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
  function navigate(file: Selection, chunk?: number) {
    fail("");
    focusSource.current = true;
    select({ ...file });
    chooseChunk(chunk ? String(chunk) : "");
    if (chunk) revisit((n) => n + 1);
    show("Source");
  }
  function cite(c: Citation) {
    const file = files.find((f) => f.path === c.file_path);
    if (c.archived_file_id) {
      navigate(
        {
          id: c.archived_file_id,
          path: c.file_path,
          archive: c,
        },
        c.chunk_id,
      );
    } else if (file && c.commit_sha === progress.commit_sha)
      navigate(file, c.chunk_id);
    else {
      fail("Citation belongs to another snapshot. Use the GitHub link.");
      show("Source");
    }
  }
  const shown = source && source.id === selected?.id ? source : null;
  return (
    <>
      <div className="meta">
        {typeof repo.id === "string" ? (
          <a
            className="sample-files"
            target="_blank"
            rel="noreferrer"
            href={repo.github_url + "/tree/" + progress.commit_sha}
          >
            {files.length} files · {progress.commit_sha?.slice(0, 7)}
            <ArrowUpRight size={14} />
          </a>
        ) : (
          <>
            {" "}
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
            <span>
              {files.length} {files.length === 1 ? "file" : "files"}
            </span>
          </>
        )}{" "}
        {loaded && progress.status === "READY" && (
          <button
            className="summary-toggle"
            aria-controls={summaryOpen ? "repo-summary" : undefined}
            aria-expanded={summaryOpen}
            onClick={() => setSummaryOpen(!summaryOpen)}
          >
            <BookOpen size={16} /> Repository summary
          </button>
        )}
        {progress.status === "READY" && selected && !selected.archive && (
          <button className="graph-toggle" onClick={() => setGraphOpen(true)}>
            <Network size={16} /> Dependency graph
          </button>
        )}
        {typeof repo.id === "number" && progress.total_chunks > 0 && (
          <details className="index-info">
            <summary>Index details</summary>
            <span>
              {progress.total_chunks}{" "}
              {progress.total_chunks === 1 ? "chunk" : "chunks"}
            </span>
          </details>
        )}
        {progress.status === "READY" && (
          <button
            className="ask-toggle"
            ref={chatToggle}
            aria-controls="repo-chat"
            aria-expanded={chatOpen}
            onClick={() => (chatOpen ? closeChat() : setChatOpen(true))}
          >
            <MessageSquare size={16} /> {chatOpen ? "Hide AI" : "Ask AI"}
          </button>
        )}
      </div>
      {summaryOpen && (
        <RepositorySummary
          repoId={repo.id}
          commit={progress.commit_sha}
          open={(id) => {
            const file = files.find((f) => f.id === id);
            if (file) {
              setSummaryOpen(false);
              navigate(file);
            }
          }}
        />
      )}
      {graphOpen && selected && (
        <DependencyGraph
          repoId={repo.id}
          commit={progress.commit_sha}
          selected={selected.id}
          close={() => setGraphOpen(false)}
          openSource={(id) => {
            const file = files.find((f) => f.id === id);
            setGraphOpen(false);
            if (file) navigate(file);
          }}
        />
      )}
      {!loaded ? (
        <div className="skeleton">Loading files…</div>
      ) : (
        <>
          {progress.status === "READY" && files.length > 0 && (
            <RepositorySearch
              browse={() => {
                collapse(false);
                show("Files");
                requestAnimationFrame(() =>
                  viewer.current?.parentElement
                    ?.querySelector<HTMLElement>(
                      "aside .tree :is(summary,button)",
                    )
                    ?.focus(),
                );
              }}
              files={files}
              repoId={repo.id}
              open={(m) => {
                const file = files.find((f) => f.id === m.file_id);
                if (file) navigate(file, m.chunk_id);
              }}
            />
          )}
          <nav className="tabs" aria-label="Workspace panels">
            {[
              "Files",
              "Source",
              ...(progress.status === "READY" ? ["Ask AI"] : []),
            ].map((t) => (
              <button
                key={t}
                ref={t === "Ask AI" ? mobileChat : undefined}
                aria-pressed={tab === t}
                onClick={() => {
                  show(t);
                  setChatOpen(t === "Ask AI");
                }}
              >
                {t}
              </button>
            ))}
          </nav>
          <div
            data-panel={tab}
            className={`browser ${collapsed ? "collapsed" : ""} ${progress.status === "READY" && chatOpen ? "ready" : ""}`}
          >
            <aside>
              <div className="bar">
                <button
                  aria-label={
                    collapsed ? "Expand explorer" : "Collapse explorer"
                  }
                  onClick={() => collapse(!collapsed)}
                >
                  <PanelLeft />
                </button>
                <span>Explorer</span>
              </div>
              <div className="tree">
                <Tree
                  entries={files}
                  selected={selected?.id}
                  onSelect={(file) => navigate(file)}
                />
              </div>
            </aside>
            <article ref={viewer} tabIndex={-1}>
              <div className="bar">
                <Code2 />
                {selected?.archive && (
                  <a
                    href={selected.archive.url}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Archived · {selected.archive.commit_sha.slice(0, 7)}
                  </a>
                )}
                <span title={selected?.path}>{selected?.path}</span>
                <small>
                  {shown?.line_count ?? "…"}{" "}
                  {shown?.line_count === 1 ? "line" : "lines"}
                </small>
              </div>
              {!selected && !files.length ? (
                <div className="empty">
                  No supported files in this snapshot.
                </div>
              ) : sourceError ? (
                <div role="alert">
                  {sourceError}
                  <button
                    onClick={() =>
                      selected && navigate(selected, Number(chunkId))
                    }
                  >
                    Retry
                  </button>
                </div>
              ) : shown ? (
                <SourcePane
                  key={shown.id + "-" + location}
                  file={shown}
                  id={chunkId}
                  choose={chooseChunk}
                />
              ) : (
                <div className="skeleton">Loading source…</div>
              )}
            </article>
            {progress.status === "READY" && (
              <Chat repoId={repo.id} open={cite} close={closeChat} />
            )}
          </div>
        </>
      )}
    </>
  );
}

function Statistics({ id }: { id: number }) {
  const [files, set] = useState<Entry[]>();
  const [error, fail] = useState(false);
  useEffect(() => {
    let active = true;
    api<Entry[]>("/" + id + "/tree")
      .then((data) => {
        if (active) set(data);
      })
      .catch(() => {
        if (active) fail(true);
      });
    return () => {
      active = false;
    };
  }, [id]);
  if (!files)
    return <p>{error ? "Open workspace to retry" : "Loading files…"}</p>;
  const counts = new Map<string, number>();
  for (const { language } of files) {
    counts.set(language, (counts.get(language) ?? 0) + 1);
  }
  return (
    <div className="stats">
      <span>
        {files.length} {files.length === 1 ? "file" : "files"}
      </span>
      {Object.entries(languages).map(([key, label]) =>
        counts.has(key) ? (
          <span key={key} data-language={key}>
            {counts.get(key)} {label}
          </span>
        ) : null,
      )}
    </div>
  );
}

function Snapshot({
  authenticated,
  overview,
  enter,
  onSync,
  repo,
  refresh,
  submit,
  remove,
  pending,
}: {
  authenticated: boolean;
  overview?: boolean;
  enter?: () => void;
  onSync?: () => void;
  repo: Repo;
  refresh: () => void;
  submit: (url: string) => void;
  remove: () => void;
  pending: boolean;
}) {
  const [state, setState] = useState<Progress>();
  const [starting, setStarting] = useState(false);
  async function sync() {
    onSync?.();
    setStarting(true);
    setError("");
    try {
      await request("/" + repo.id + "/sync", { method: "POST" });
      setState(
        (prev) =>
          prev && {
            ...prev,
            active: prev.active ?? prev,
            status: "QUEUED",
            changes: null,
            error_message: null,
          },
      );
      retry((v) => v + 1);
    } catch (e) {
      setError(problem(e));
    } finally {
      setStarting(false);
    }
  }
  const [error, setError] = useState("");
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    let watching = false;
    let inFlight = false;
    let refreshAfterImport = !repo.default_branch || attempt > 0;
    const watch = authenticated && !overview;
    function scheduleWatch() {
      if (!watch) return;
      watching = true;
      timer = setTimeout(resume, cloud ? 10000 : 60000);
    }
    function resume() {
      if (!active || !watching || inFlight || document.hidden) return;
      clearTimeout(timer);
      void poll();
    }
    async function poll() {
      inFlight = true;
      try {
        const data = await api<Progress>("/" + repo.id + "/status");
        if (!active) return;
        setState(data);
        setError("");
        if (["FETCHED", "PARSED", "READY"].includes(data.status)) {
          if (refreshAfterImport) refresh();
          refreshAfterImport = false;
          scheduleWatch();
        } else if (data.status === "PAUSED") {
          // Avoid the one-second import poll while waiting for quota.
          const delay = (data.retry_at ?? 0) * 1000 - Date.now();
          timer = setTimeout(poll, Math.max(60000, Math.min(900000, delay)));
        } else if (data.status === "FAILED") {
          scheduleWatch();
        } else {
          watching = false;
          timer = setTimeout(poll, 1000);
        }
      } catch (e) {
        if (active) {
          setError(problem(e));
          scheduleWatch();
        }
      } finally {
        inFlight = false;
      }
    }
    void poll();
    if (watch) document.addEventListener("visibilitychange", resume);
    return () => {
      active = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [repo.id, repo.default_branch, refresh, attempt, authenticated, overview]);
  const done = state && ["FETCHED", "PARSED", "READY"].includes(state.status);
  const failed = state?.status === "FAILED";
  const paused = state?.status === "PAUSED";
  const visible = state?.active ?? (done ? state : undefined);
  const syncing = starting || (!!visible && !done && !failed && !paused);
  const changes = state?.status === "READY" ? state.changes : null;
  return (
    <section>
      <div className="heading">
        <h2>
          <Box size={17} />
          <span>
            {repo.owner} / <strong>{repo.name}</strong>
            {repo.private && " · Private"}
          </span>
        </h2>
        {visible && (
          <span className="badge">
            <Check />
            {visible.status === "PARSED"
              ? "Parsed"
              : visible.status === "READY"
                ? "Ready"
                : "Fetched"}
          </span>
        )}
        {visible?.status === "READY" && (
          <button
            className="sync"
            onClick={sync}
            disabled={pending || syncing || paused}
          >
            <RefreshCw className={syncing ? "spin" : undefined} />
            {syncing ? "Syncing…" : failed ? "Retry sync" : "Sync"}
          </button>
        )}
        {(done || failed || paused || error) && (
          <button
            disabled={pending || syncing}
            className="delete"
            title={cloud ? "Remove cloud snapshot" : "Remove local snapshot"}
            aria-label={
              cloud ? "Remove cloud snapshot" : "Remove local snapshot"
            }
            onClick={remove}
          >
            <Trash2 />
          </button>
        )}
      </div>
      {error && (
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
      )}
      {!overview && (
        <RepositoryTools
          id={repo.id}
          authenticated={authenticated}
          expires={repo.expires_at}
          refresh={refresh}
        />
      )}
      {paused && (
        <p className="sync-note" role="status">
          {visible ? "Sync paused. " : "Import paused. "}
          {state.error_message} RepoMind will retry automatically
          {state.retry_at
            ? " after " + new Date(state.retry_at * 1000).toLocaleString()
            : ""}
          . Checks run every 15 minutes.
          {visible && " You can keep using the last snapshot."}
        </p>
      )}
      {visible && failed && (
        <div role="alert">
          Sync failed. {state.error_message} The previous snapshot is still
          available.
        </div>
      )}
      {visible && syncing && (
        <p className="sync-note" aria-live="polite">
          Checking GitHub for changes. You can keep using this snapshot.
        </p>
      )}
      {changes && !syncing && (
        <p className="sync-note" aria-live="polite">
          {changes.up_to_date
            ? "Already up to date"
            : `${changes.added} added · ${changes.modified} modified · ${changes.renamed} renamed · ${changes.deleted} deleted`}
          {" · "}
          {changes.reused} {changes.reused === 1 ? "vector" : "vectors"} reused
          · {changes.embedded} generated
        </p>
      )}
      {visible ? (
        overview ? (
          <>
            <Statistics key={visible.id} id={repo.id} />
            <button className="enter" onClick={enter}>
              Open workspace <ArrowUpRight />
            </button>
          </>
        ) : (
          <Browser key={visible.id} repo={repo} progress={visible} />
        )
      ) : error || paused ? null : failed ? (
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
            aria-label="Repository import"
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
  return (
    <SessionGate>
      {(session) => (
        <Workspace
          key={session.login || "local"}
          login={session.login}
          install={session.install_url}
          usage={session.usage}
        />
      )}
    </SessionGate>
  );
}

function Workspace({
  login,
  install,
  usage,
}: {
  usage?: boolean;
  login: string | null;
  install: string | null;
}) {
  const [dashboard, overview] = useState(false);
  const [repos, setRepos] = useState<Repo[]>([]);
  const [id, choose] = useState<number>();
  const [url, setUrl] = useState("");
  const [importError, setImportError] = useState("");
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
  async function submit(value: string, fromForm = false) {
    setImportError("");
    setPending(true);
    setError("");
    try {
      const job = await api<{ repository_id: number }>("", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: value.trim() }),
      });
      overview(false);
      choose(job.repository_id);
      setUrl("");
      bump((v) => v + 1);
    } catch (e) {
      if (fromForm) setImportError(problem(e));
      else setError(problem(e));
    } finally {
      await refresh();
      setPending(false);
    }
  }
  async function remove(target: Repo) {
    if (
      !window.confirm(
        `Remove ${target.owner}/${target.name}, its files and conversations from RepoMind? GitHub will be unchanged.`,
      )
    )
      return;
    setPending(true);
    setError("");
    try {
      await request("/" + target.id, { method: "DELETE" });
      if (target.id === repo.id) choose(undefined);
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
          <Layers3 />
        </span>
        RepoMind
        {repo && (
          <nav>
            <button aria-pressed={dashboard} onClick={() => overview(true)}>
              Repositories
            </button>
            <button aria-pressed={!dashboard} onClick={() => overview(false)}>
              Workspace
            </button>
          </nav>
        )}
        <small>
          <i /> {login ? "GitHub workspace" : "Local workspace"}
        </small>
      </header>
      {login && install && (
        <AccountBar
          login={login}
          install={install}
          usageCount={usage && loaded ? repos.length : undefined}
        />
      )}
      {(dashboard || !repo) && loaded && (
        <div className="dashboard">
          <h1>Repositories</h1>
          <label className="url-label" htmlFor="repository-url">
            GitHub repository URL
          </label>
          <p>
            Use a{" "}
            {login
              ? "GitHub repository available to your app"
              : "public GitHub repository"}{" "}
            with Python, JavaScript, TypeScript, TSX or Markdown files.
            {cloud &&
              " Up to five repositories per account. Cloudflare stores the imported files and processes them with Workers AI. Installed repositories keep syncing after sign-out. Remove a snapshot to stop syncing it."}
          </p>
          <form
            onSubmit={(e: FormEvent) => {
              e.preventDefault();
              void submit(url, true);
            }}
          >
            <GitBranch />
            <input
              type="url"
              id="repository-url"
              required
              maxLength={256}
              value={url}
              onChange={(e) => {
                setUrl(e.target.value);
                setImportError("");
              }}
              aria-invalid={!!importError}
              aria-describedby={importError ? "import-error" : undefined}
              placeholder="https://github.com/owner/repository"
              aria-label="GitHub repository URL"
            />
            <button disabled={pending || !url.trim()}>
              <Plus />
              Import repository
            </button>
          </form>
          {importError && (
            <div id="import-error" role="alert">
              {importError}
            </div>
          )}
          {repos.length > 0 && (
            <h2 className="saved">
              Saved repositories <span>{repos.length}</span>
            </h2>
          )}
          <div className="repositories">
            {repos.map((r) => (
              <Snapshot
                authenticated={!!login}
                key={r.id + "-" + version}
                overview
                onSync={() => setImportError("")}
                enter={() => {
                  choose(r.id);
                  overview(false);
                }}
                repo={r}
                refresh={refresh}
                submit={submit}
                remove={() => remove(r)}
                pending={pending}
              />
            ))}
          </div>
        </div>
      )}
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
        !dashboard && (
          <>
            <div className="picker">
              <label>
                <PanelsTopLeft />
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
              <button className="import push" onClick={() => overview(true)}>
                <Plus />
                Import
              </button>
            </div>
            <Snapshot
              authenticated={!!login}
              key={repo.id + "-" + version}
              repo={repo}
              refresh={refresh}
              submit={submit}
              remove={() => remove(repo)}
              pending={pending}
            />
          </>
        )
      ) : loaded ? (
        <div className="empty">
          <Folder />
          <strong>No repositories yet</strong>Paste a GitHub URL above to start
          exploring the code.
          {!cloud && (
            <a
              href="https://getrepomind.pages.dev/demo"
              target="_blank"
              rel="noreferrer"
            >
              Try the public demo first <ArrowUpRight size={15} />
            </a>
          )}
        </div>
      ) : (
        !error && <div className="skeleton">Loading repositories…</div>
      )}
    </main>
  );
}
