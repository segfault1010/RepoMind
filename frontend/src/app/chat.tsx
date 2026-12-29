import { repoUrl } from "./stream";
import { useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import {
  ArrowUp,
  ArrowUpRight,
  History,
  Plus,
  MessageSquare,
  X,
  Square,
  ThumbsUp,
  ThumbsDown,
  FileCode2,
} from "lucide-react";
import { responseDetail, readAnswer, type Citation } from "./stream";

const Answer = dynamic(() => import("./answer"), {
  loading: () => <div className="skeleton">Formatting answer…</div>,
});
type Summary = { id: number; title: string; created_at: string };
type Message = {
  id?: number;
  role: "user" | "assistant";
  content: string;
  status: string;
  citations: Citation[];
};
type Open = (citation: Citation) => void;

function Rating({ id }: { id: number }) {
  const [status, set] = useState("");
  async function rate(rating: number) {
    set("Saving…");
    try {
      const response = await fetch(`/api/v1/messages/${id}/feedback`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rating }),
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) {
        set((await responseDetail(response, "Could not save.")) + " Retry?");
        return;
      }
      set("Feedback saved");
    } catch {
      set("Could not save. Retry?");
    }
  }
  return (
    <div className="rating">
      <span aria-live="polite">{status}</span>
      {(!status || status.includes("Retry")) && (
        <>
          <button aria-label="Helpful answer" onClick={() => rate(1)}>
            <ThumbsUp />
          </button>
          <button aria-label="Unhelpful answer" onClick={() => rate(-1)}>
            <ThumbsDown />
          </button>
        </>
      )}
    </div>
  );
}

function Reply({ message, open }: { message: Message; open: Open }) {
  if (message.role === "user")
    return <div className="user">{message.content}</div>;
  if (message.status !== "complete")
    return (
      <p>
        {message.status === "generating"
          ? "Still generating. Reopen this conversation to refresh."
          : "Answer interrupted."}
      </p>
    );
  return (
    <div className="reply">
      <Answer text={message.content} />
      {message.citations.map((c) => (
        <div className="citation" key={c.source_id}>
          <button onClick={() => open(c)}>
            <FileCode2 />
            <span>
              [{c.source_id}] {c.file_path}
              <small>
                Lines {c.start_line}–{c.end_line}
              </small>
            </span>
          </button>
          <a
            aria-label={`Open source ${c.source_id} on GitHub`}
            href={c.url}
            target="_blank"
            rel="noreferrer"
          >
            <ArrowUpRight />
          </a>
        </div>
      ))}
      {message.id && <Rating id={message.id} />}
    </div>
  );
}

export default function Chat({
  repoId,
  open,
  close,
}: {
  close: () => void;
  repoId: number | string;
  open: Open;
}) {
  const [id, choose] = useState<number>();
  const [messages, setMessages] = useState<Message[]>([]);
  const [history, setHistory] = useState<Summary[]>();
  const [mode, setMode] = useState("semantic");
  const [question, edit] = useState("");
  const [asking, setAsking] = useState("");
  const [draft, setDraft] = useState("");
  const [error, warn] = useState("");
  const [loading, setLoading] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const pinned = useRef(true);
  const busy = !!asking || loading;
  useEffect(() => () => controller.current?.abort(), []);
  useEffect(() => {
    if (list.current && pinned.current)
      list.current.scrollTop = list.current.scrollHeight;
  }, [draft, messages, asking, history]);
  function start() {
    choose(undefined);
    setMessages([]);
    setHistory(undefined);
    warn("");
    edit("");
    field.current?.focus();
  }
  async function load(chatId?: number) {
    warn("");
    setLoading(true);
    try {
      const url = chatId
        ? `conversations/${chatId}`
        : `repos/${repoId}/conversations`;
      const res = await fetch("/api/v1/" + url, {
        cache: "no-store",
        signal: AbortSignal.timeout(12000),
      });
      if (!res.ok) {
        warn(
          await responseDetail(
            res,
            "Could not open conversation history. Try again.",
          ),
        );
        return;
      }
      const data = await res.json();
      if (chatId) {
        choose(chatId);
        setMessages(data.messages);
        edit("");
        setHistory(undefined);
        pinned.current = true;
      } else {
        setHistory(data);
        pinned.current = false;
      }
    } catch {
      warn("Could not open conversation history. Try again.");
    } finally {
      setLoading(false);
    }
  }
  async function send() {
    const q = question.trim();
    if (!q || busy) return;
    pinned.current = true;
    const abort = new AbortController();
    controller.current = abort;
    setAsking(q);
    edit("");
    warn("");
    setDraft("");
    try {
      const response = await fetch(repoUrl(repoId, "chat/stream"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          question: q,
          conversation_id: typeof repoId === "number" ? id : undefined,
          previous:
            typeof repoId === "string" ? messages.at(-2)?.content : undefined,
          mode: mode === "semantic" ? undefined : mode,
        }),
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(200000)]),
      });
      for await (const frame of readAnswer(response)) {
        if (abort.signal.aborted) throw new Error();
        switch (frame.event) {
          case "sources":
            choose(frame.data.conversation_id);
            break;
          case "delta":
            setDraft((old) => old + frame.data.text);
            break;
          case "error":
            throw new Error(frame.data.detail);
          case "done": {
            const result = frame.data;
            choose(result.conversation_id);
            setMessages((old) => [
              ...old,
              { role: "user", content: q, status: "complete", citations: [] },
              {
                role: "assistant",
                content: result.answer,
                id: result.message_id,
                citations: result.citations,
                status: "complete",
              },
            ]);
            break;
          }
        }
      }
    } catch (e) {
      edit(q);
      warn(
        abort.signal.aborted
          ? "Generation stopped."
          : e instanceof Error
            ? e.message
            : "Could not generate an answer.",
      );
    } finally {
      controller.current = null;
      setAsking("");
      setDraft("");
      requestAnimationFrame(() =>
        field.current?.focus({ preventScroll: true }),
      );
    }
  }
  return (
    <div
      className="chat"
      id="repo-chat"
      role="region"
      aria-label="Repository chat"
    >
      <div className="bar">
        <MessageSquare size={16} />
        Ask AI
        {typeof repoId === "number" && (
          <button
            className="push"
            title="Conversation history"
            aria-label="Conversation history"
            aria-pressed={!!history}
            disabled={busy}
            onClick={() => (history ? setHistory(undefined) : load())}
          >
            <History />
          </button>
        )}
        <button
          className={typeof repoId === "string" ? "push" : undefined}
          title="New conversation"
          aria-label="New conversation"
          disabled={busy}
          onClick={start}
        >
          <Plus />
        </button>
        <button onClick={close} aria-label="Close chat">
          <X size={17} />
        </button>
      </div>
      <div
        className="messages"
        ref={list}
        onScroll={(e) => {
          const el = e.currentTarget;
          pinned.current =
            el.scrollHeight - el.scrollTop - el.clientHeight < 50;
        }}
      >
        {loading ? (
          <div className="skeleton">Opening history…</div>
        ) : history ? (
          <div className="history">
            <strong>Conversation history</strong>
            {!history.length && <p>No conversations yet.</p>}
            {history.map((h) => (
              <button
                key={h.id}
                aria-label={h.title}
                onClick={() => load(h.id)}
              >
                {h.title}
                {h.created_at && (
                  <small>{new Date(h.created_at).toLocaleString()}</small>
                )}
              </button>
            ))}
            <button onClick={() => setHistory(undefined)}>Back to chat</button>
          </div>
        ) : (
          <>
            {!messages.length && !asking && (
              <div className="intro">
                <strong>Ask about this repository</strong>
                <p>Answers use indexed files and link back to the source.</p>
                {[
                  repoId === "requests"
                    ? "How does Session.request send a request?"
                    : repoId === "flask"
                      ? "How does Flask.dispatch_request route a request?"
                      : repoId === "click"
                        ? "How does Command.invoke call the callback?"
                        : "What does this project do?",
                  "Where should I start reading?",
                ].map((q) => (
                  <button
                    key={q}
                    onClick={() => {
                      edit(q);
                      field.current?.focus();
                    }}
                  >
                    {q}
                    <ArrowUpRight />
                  </button>
                ))}
              </div>
            )}
            {messages.map((m, i) => (
              <Reply key={m.id ?? "user" + i} message={m} open={open} />
            ))}
            {asking && (
              <>
                <div className="user">{asking}</div>
                <div className="draft">
                  {draft || "Reading sources…"}
                  <i />
                </div>
              </>
            )}
          </>
        )}
      </div>
      {error && (
        <div role="alert">
          {error}
          <button onClick={() => warn("")}>Dismiss</button>
        </div>
      )}
      {!history && (
        <form
          className="composer"
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
        >
          <label className="chat-mode">
            Sources
            <select
              aria-label="Chat retrieval"
              disabled={busy}
              value={mode}
              onChange={(e) => setMode(e.target.value)}
            >
              <option value="semantic">Semantic</option>
              <option value="hybrid">Hybrid</option>
              {typeof repoId === "number" && (
                <option value="graph">Graph-assisted</option>
              )}
            </select>
          </label>
          <textarea
            aria-label="Ask a question"
            rows={2}
            maxLength={512}
            placeholder="Ask a question…"
            disabled={busy}
            ref={field}
            value={question}
            onChange={(e) => edit(e.target.value)}
            onKeyDown={(e) => {
              if (
                e.key === "Enter" &&
                !e.shiftKey &&
                !e.nativeEvent.isComposing
              ) {
                e.preventDefault();
                void send();
              }
            }}
          />
          <div>
            <small aria-live="polite">
              {asking
                ? "Generating…"
                : process.env.NEXT_PUBLIC_APP_MODE === "cloud"
                  ? "Llama 3.3 · Cloudflare"
                  : "Qwen2.5-Coder · Local"}
            </small>
            {asking ? (
              <button
                type="button"
                key="stop"
                aria-label="Stop generation"
                onClick={() => controller.current?.abort()}
              >
                <Square />
              </button>
            ) : (
              <button
                key="send"
                aria-label="Send question"
                disabled={busy || !question.trim()}
              >
                <ArrowUp />
              </button>
            )}
          </div>
        </form>
      )}
    </div>
  );
}
