"use client";
import { selectSources } from "../runtime/grounding.mjs";
import { useState, useEffect, useRef } from "react";
import { get, set, del } from "idb-keyval";
import { Search, ArrowUpRight } from "lucide-react";

type Info = {
  slug: string;
  repo: string;
  paths: string[];
  sha: string;
  version: string;
};
type Chunk = {
  id: number;
  file: number;
  path: string;
  symbol: string;
  start: number;
  end: number;
  text: string;
};
type Answer = { text: string; refs: { number: number; id: number }[] };
type Turn = Answer & { question: string; mode: string; chunks: Chunk[] };

export default function Explorer({ slug }: { slug: string }) {
  const base = "/public-data/" + slug + "/";
  const [info, setInfo] = useState<Info>();
  const [query, setQuery] = useState(
    slug === "requests"
      ? "Session.request"
      : slug === "flask"
        ? "dispatch_request"
        : "Command.invoke",
  );
  const [question, setQuestion] = useState("");
  const [semantic, setSemantic] = useState(false);
  const [mode, setMode] = useState("");
  const [results, setResults] = useState<Chunk[]>([]);
  const [history, setHistory] = useState<Turn[]>([]);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState("");
  const [file, setFile] = useState<{
    path: string;
    content: string;
    line: number;
  }>();
  const search = useRef<Worker | null>(null);
  const local = useRef<Worker | null>(null);
  const serial = useRef(0);
  const selection = useRef(0);
  const historyKey = "chat:" + slug + ":" + info?.version;
  useEffect(() => {
    const controller = new AbortController();
    fetch(base + "manifest.json", { signal: controller.signal })
      .then((r) => r.json())
      .then(async (data) => {
        const saved = await get("chat:" + slug + ":" + data.version).catch(
          () => null,
        );
        if (!controller.signal.aborted) {
          setHistory(saved ?? []);
          setInfo(data);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setMode("Could not load repository. Reload to retry.");
      });
    return () => {
      controller.abort();
      search.current?.terminate();
      local.current?.terminate();
    };
  }, [base, slug]);
  async function openFile(i: number, line = 1) {
    if (!info) return;
    const id = ++selection.current;
    try {
      const res = await fetch(base + "files/" + i + ".json");
      if (!res.ok) throw Error();
      const content = await res.json();
      if (id === selection.current)
        setFile({ path: info.paths[i], content, line });
    } catch {
      if (id === selection.current) setMode("File unavailable. Please retry.");
    }
  }
  useEffect(() => {
    if (file)
      document
        .getElementById("L" + file.line)
        ?.scrollIntoView({ block: "center" });
  }, [file]);

  function run() {
    if (!query.trim() || !info || busy) return;
    setQuestion(query.trim());
    setResults([]);
    setNotice("");
    setMode("Searching…");
    const id = ++serial.current;
    search.current ??= new Worker("/retrieve.js", { type: "module" });
    search.current.onmessage = ({ data }) => {
      if (data.id !== id) return;
      if (data.chunks) setResults(data.chunks);
      if (semantic && data.mode === "Keyword") {
        setMode("Keyword · loading semantic search…");
        return;
      }
      setMode(data.mode + (data.chunks?.length === 0 ? " · No matches" : ""));
    };
    search.current.onerror = () => {
      setMode("Search worker unavailable");
      search.current = null;
    };
    search.current.postMessage({ id, info, query: query.trim(), semantic });
  }
  function finish(answer: Answer, chunks: Chunk[], mode: string) {
    const turns = [{ ...answer, question, chunks, mode }, ...history].slice(
      0,
      20,
    );
    setHistory(turns);
    setDraft("");
    setBusy("");
    setNotice("");
    void set(historyKey, turns).catch(() =>
      setMode("History storage unavailable"),
    );
  }
  async function ask() {
    const chunks = selectSources(question, results, 6);
    setBusy("Cloudflare · Llama 3.3 70B");
    setNotice("");
    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          repository: slug,
          question,
          source_ids: chunks.map((c) => c.id),
        }),
        signal: AbortSignal.timeout(90000),
      });
      if (!res.ok || !res.body)
        throw Error(
          res.status === 429
            ? "Hosted quota or rate limit reached."
            : "Hosted AI unavailable.",
        );
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let pending = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) throw Error();
        const lines = (pending + value).split("\n");
        pending = lines.pop()!;
        for (const line of lines) {
          const event = JSON.parse(line);
          if (event.error) throw Error();
          if (event.refs) {
            finish(event, chunks, "Cloudflare · Llama 3.3 70B");
            return;
          }
          setDraft((d) => d + event.delta);
        }
      }
    } catch (e) {
      setBusy("");
      setDraft("");
      setNotice(
        e instanceof Error && e.message.startsWith("Hosted quota")
          ? e.message
          : "Hosted AI unavailable.",
      );
    }
  }
  function generate() {
    setBusy("Browser · Qwen 0.5B");
    setNotice("");
    function failed() {
      local.current?.terminate();
      local.current = null;
      setBusy("");
      setNotice(
        "Browser AI unavailable. You can still search and read sources.",
      );
    }
    try {
      local.current ??= new Worker("/generate.js", { type: "module" });
      const chunks = selectSources(question, results, 3);
      local.current.onmessage = ({ data }) => {
        if (data.progress !== undefined) {
          setBusy("Browser · Qwen 0.5B · " + data.progress + "%");
          return;
        }
        if (data.error) failed();
        else finish(data, chunks, "Browser · Qwen 0.5B");
      };
      local.current.onerror = failed;
      local.current.postMessage({ question, chunks });
    } catch {
      failed();
    }
  }
  return (
    <>
      <h1>{info?.repo ?? slug}</h1>
      {info && (
        <nav>
          <a href={"https://github.com/" + info.repo + "/tree/" + info.sha}>
            {info.sha.slice(0, 7)} <ArrowUpRight size={15} />
          </a>
          <a href={base + "license.txt"}>License & credits</a>
          <select
            aria-label="Browse files"
            value=""
            onChange={(e) => openFile(Number(e.target.value))}
          >
            <option value="" disabled>
              Browse {info.paths.length} files
            </option>
            {info.paths.map((path, i) => (
              <option key={path} value={i}>
                {path}
              </option>
            ))}
          </select>
        </nav>
      )}
      {!question && (
        <p>
          Run the suggested search or enter a symbol. Choose a result to see its
          definition.
        </p>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          run();
        }}
      >
        <input
          aria-label="Search code"
          placeholder="Ask a question or find a symbol"
          maxLength={1000}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <button disabled={!info || !!busy || !query.trim()}>
          <Search size={17} /> Search
        </button>
      </form>
      <label>
        <input
          type="checkbox"
          checked={semantic}
          onChange={(e) => setSemantic(e.target.checked)}
        />{" "}
        Include semantic matches · BGE download (~134 MB)
      </label>
      <p>
        Search runs here. Ask AI sends your question and up to six excerpt IDs
        to Cloudflare. Recent chats stay in this browser. Model downloads come
        from Hugging Face. AI can make mistakes. Check claims against the
        source.
      </p>
      <div role="status">
        {mode} {busy && " · " + busy + "…"}
      </div>
      {busy.startsWith("Browser") && (
        <button
          className="quiet"
          onClick={() => {
            local.current?.terminate();
            local.current = null;
            setBusy("");
          }}
        >
          Cancel browser AI
        </button>
      )}
      {results.length > 0 && (
        <nav>
          <button disabled={!!busy || query.trim() !== question} onClick={ask}>
            Ask AI
          </button>
          <strong>{question}</strong>
        </nav>
      )}
      {notice && (
        <aside role="alert">
          {notice}{" "}
          {notice.startsWith("Hosted") && (
            <>
              <p>
                Run a smaller model on this device. Answers may be less
                accurate.
              </p>
              <button onClick={generate}>
                Download & run Qwen 0.5B (~790 MB)
              </button>
            </>
          )}
        </aside>
      )}
      {draft && <article>{draft}</article>}
      {history.length > 0 && (
        <section>
          <button
            className="quiet"
            disabled={!!busy}
            onClick={() => {
              setHistory([]);
              void del(historyKey).catch(() =>
                setMode("Could not clear saved chats"),
              );
            }}
          >
            Clear history
          </button>
          {history.map((turn, i) => (
            <details open={i === 0} key={i}>
              <summary>
                {turn.question} · {turn.mode}
              </summary>
              <article>{turn.text}</article>
              <strong>
                {turn.refs.length ? "Citations" : "Retrieved sources"}
              </strong>
              {turn.chunks.map((c, n) =>
                turn.refs.length &&
                !turn.refs.some((ref) => ref.id === c.id) ? null : (
                  <button
                    className="quiet"
                    key={c.id}
                    onClick={() => openFile(c.file, c.start)}
                  >
                    [{n + 1}] {c.path}:{c.start}–{c.end}
                  </button>
                ),
              )}
            </details>
          ))}
        </section>
      )}
      <div className="workspace">
        <div>
          {results.map((c) => (
            <button
              className="result"
              key={c.id}
              onClick={() => openFile(c.file, c.start)}
            >
              <strong>{c.symbol || c.path}</strong>
              <span>
                {c.path}:{c.start}–{c.end}
              </span>
              <code>{c.text.slice(0, 160)}</code>
            </button>
          ))}
        </div>
        {file && (
          <section className="source">
            <a
              href={
                "https://github.com/" +
                info?.repo +
                "/blob/" +
                info?.sha +
                "/" +
                file.path +
                "#L" +
                file.line
              }
            >
              {file.path}:{file.line} <ArrowUpRight size={16} />
            </a>
            <pre>
              {file.content.split("\n").map((line, i) => (
                <span
                  id={"L" + (i + 1)}
                  key={i}
                  className={i + 1 === file.line ? "selected" : ""}
                >
                  {String(i + 1).padStart(4)} {line}
                  {"\n"}
                </span>
              ))}
            </pre>
          </section>
        )}
      </div>
    </>
  );
}
