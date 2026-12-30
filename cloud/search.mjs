import {
  fields,
  expandEvidence,
  evidencePrompt,
  groundedClaim,
  supportedBy,
} from "./evidence.mjs";
import { ai, limitFor, limitDetail } from "./limits.mjs";
import { rows, sql, check } from "./auth.mjs";
import { embedding } from "./indexing.mjs";
import { prompt, references } from "../frontend/demo/runtime/grounding.mjs";
import { events } from "../public-worker/src/index.mjs";

// Kosaraju's algorithm groups mutually reachable files across the snapshot.
// The file picker needs every group, even when focus is outside a cycle.
function circularGroups(out, incoming) {
  const seen = new Set(),
    order = [],
    groups = [];
  function visit(id, edges, result) {
    if (seen.has(id)) return;
    seen.add(id);
    for (const next of edges.get(id) || []) visit(next, edges, result);
    result.push(id);
  }
  for (const id of out.keys()) visit(id, out, order);
  seen.clear();
  for (const id of order.reverse()) {
    const group = [];
    visit(id, incoming, group);
    if (group.length > 1) groups.push(group);
  }
  return groups;
}

const extensions = [
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
];
const suffixes = [
  "",
  ...extensions,
  ...extensions.map((ext) => "/index" + ext),
];

export function graph(files, focus) {
  const paths = new Map(files.map((f) => [f.path, f.id]));
  const out = new Map(),
    incoming = new Map();
  for (const f of files) {
    const links = new Set();
    for (let name of JSON.parse(f.imports || "[]")) {
      let parts = f.path.split("/").slice(0, -1);
      const python = f.language === "python";
      if (!python && (f.language === "markdown" || !/^\.{1,2}\//.test(name)))
        continue;
      const absolute = python && !name.startsWith(".");
      if (python) {
        const dots = name.match(/^[.]+/)?.[0].length || 0;
        if (!dots) parts = [];
        else parts = parts.slice(0, Math.max(0, parts.length - dots + 1));
        name = name.slice(dots).replaceAll(".", "/");
      }
      for (const p of name.split("/")) {
        if (p === "..") parts.pop();
        else if (p && p !== ".") parts.push(p);
      }
      const base = parts.join("/");
      if (python) {
        // Resolve absolute imports from the root first, then the Python
        // src layout. Relative imports stay in the importing package.
        for (const path of absolute ? [base, "src/" + base] : [base]) {
          const id =
            paths.get(path + ".py") ?? paths.get(path + "/__init__.py");
          if (id) {
            if (id !== f.id) links.add(id);
            break;
          }
        }
        continue;
      }
      let id = paths.get(base);
      if (!id) {
        const emitted = base.match(/\.(?:js|jsx|mjs|cjs)$/)?.[0];
        const candidates = emitted
          ? (emitted === ".js"
              ? [".ts", ".tsx"]
              : [emitted.replace("j", "t")]
            ).map((ext) => base.slice(0, -emitted.length) + ext)
          : suffixes.map((suffix) => base + suffix);
        for (const path of candidates) {
          id = paths.get(path);
          if (id) break;
        }
      }
      if (id && id !== f.id) links.add(id);
    }
    out.set(f.id, [...links]);
    for (const id of links) {
      if (!incoming.has(id)) incoming.set(id, []);
      incoming.get(id).push(f.id);
    }
  }
  function reach(start, map) {
    const seen = new Set([start]);
    for (const id of seen) for (const n of map.get(id) || []) seen.add(n);
    seen.delete(start);
    return [...seen];
  }
  const impacted = reach(focus, incoming);
  return {
    nodes: files.map(({ id, path, language }) => ({ id, path, language })),
    dependencies: out.get(focus) || [],
    dependents: incoming.get(focus) || [],
    impact: impacted,
    cycles: circularGroups(out, incoming),
    incoming,
  };
}
export const nodes = (env, r) =>
  rows(
    env,
    "SELECT id,path,language,imports FROM files WHERE run=? AND content<>? ORDER BY path",
    r.active,
    "",
  );
export async function search(
  env,
  r,
  { query, language, file_id, mode = "semantic" },
) {
  check(
    typeof query === "string" && query.trim() && query.length <= 2000,
    422,
    "Enter a query up to 2,000 characters.",
  );
  check(
    ["keyword", "semantic", "hybrid", "hybrid_reranked", "graph"].includes(
      mode,
    ),
    422,
    "Unknown search mode.",
  );
  const terms = [
    ...new Set(
      query
        .toLowerCase()
        .split(/[^a-z0-9_]+/)
        .filter(Boolean),
    ),
  ].slice(0, 18);
  const where =
    " FROM chunks c JOIN files f ON f.id=c.file_id WHERE f.run=? AND (? IS NULL OR f.language=?) AND (? IS NULL OR f.id=?)";
  const args = [
    r.active,
    language ?? null,
    language ?? null,
    file_id ?? null,
    file_id ?? null,
  ];
  const keyword =
    mode === "semantic" || !terms.length
      ? []
      : await rows(
          env,
          "SELECT c.id,(" +
            terms
              .map(
                () =>
                  "(8*(lower(c.symbol_name) IS ?)+3*(instr(lower(f.path),?)>0)+(instr(lower(c.content),?)>0))",
              )
              .join("+") +
            ") AS score" +
            where +
            " AND score>0 ORDER BY score DESC,c.id LIMIT 40",
          ...terms.flatMap((t) => [t, t, t]),
          ...args,
        );
  let semantic = [];
  if (mode !== "keyword") {
    const {
      data: [q],
    } = await ai(env, embedding, {
      text: [
        "Represent this sentence for searching relevant passages: " + query,
      ],
    });
    const vectors = await rows(
      env,
      "SELECT c.id,c.vector" + where + " ORDER BY c.id LIMIT 4001",
      ...args,
    );
    check(
      vectors.length <= 4000,
      422,
      "Narrow semantic search by file or language, or use keyword search.",
    );
    semantic = vectors
      .map(({ id, vector }) => {
        const v = atob(vector);
        let dot = 0,
          n = 0;
        for (let i = 0; i < v.length; i++) {
          const x = v.charCodeAt(i) - 128;
          dot += q[i] * x;
          n += x * x;
        }
        return { id, score: dot / Math.sqrt(n || 1) };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, 40);
  }
  const scores = new Map();
  for (const list of [semantic, keyword])
    list.forEach(({ id, score }, i) =>
      scores.set(
        id,
        ["keyword", "semantic"].includes(mode)
          ? score
          : (scores.get(id) || 0) + 1 / (61 + i),
      ),
    );
  const ids = [...scores.keys()]
    .sort((a, b) => scores.get(b) - scores.get(a))
    .slice(0, 20);
  if (!ids.length) return [];
  const matches = await rows(
    env,
    fields + " AND c.id IN (SELECT value FROM json_each(?))",
    r.active,
    JSON.stringify(ids),
  );
  matches.forEach((m) => (m.score = scores.get(m.chunk_id)));
  matches.sort((a, b) => b.score - a.score);
  if (mode === "hybrid_reranked") {
    const result = await ai(env, "@cf/baai/bge-reranker-base", {
      query,
      contexts: matches.map((m) => ({ text: m.content })),
      top_k: matches.length,
    });
    const ranking = result.response ?? result.data;
    check(Array.isArray(ranking), 503, "Reranker unavailable.");
    return ranking
      .slice(0, 10)
      .map(({ id, score }) => ({ ...matches[id], score }));
  }
  if (mode === "graph" && matches.length) {
    const g = graph(await nodes(env, r), matches[0].file_id);
    const extra = await rows(
      env,
      fields +
        " AND file_id IN (SELECT value FROM json_each(?)) ORDER BY c.id LIMIT 6",
      r.active,
      JSON.stringify([...g.dependencies, ...g.dependents]),
    );
    const unique = extra
      .filter((m) => !ids.slice(0, 4).includes(m.chunk_id))
      .slice(0, 2);
    matches.splice(4, 0, ...unique.map((m) => ({ ...m, score: 1 / 65 })));
  }
  return [...new Map(matches.map((m) => [m.chunk_id, m])).values()].slice(
    0,
    10,
  );
}
const greeting = /^(?:hi|hello|hey)(?:\s+there)?[\s!.,?👋️]*$/iu;
export const isGreeting = (text) => greeting.test(text.trim());

export function chatQuery(question, previous) {
  // A pronoun in a later clause can refer to a subject in this question.
  // Only infer a follow-up from the opening words of the first clause.
  const followUp =
    /^(?:(?:\w+\s+){0,4}(?:it|its|they|them|their|that|those|these|the same)\b|(?:and|also|what about|how about|where else|explain further)\b|why\W*$)/i;
  return previous && !isGreeting(previous) && followUp.test(question.trim())
    ? previous.slice(0, 400) + "\nFollow-up: " + question
    : question;
}

export async function chat(env, r, body) {
  const { question, conversation_id: id } = body;
  check(
    typeof question === "string" && question.trim() && question.length <= 1000,
    422,
    "Enter a question up to 1,000 characters.",
  );
  if (id != null)
    check(
      Number.isSafeInteger(id) &&
        (await sql(
          env,
          "SELECT id FROM chats WHERE repo=? AND id=?",
          r.id,
          id,
        ).first()),
      404,
      "Conversation unavailable.",
    );
  const prev = id
    ? await sql(
        env,
        "SELECT content FROM messages WHERE chat=? AND role='user' ORDER BY id DESC LIMIT 1",
        id,
      ).first()
    : null;
  const query = chatQuery(question, prev?.content);
  let matches = isGreeting(question)
    ? []
    : await search(env, r, { query, mode: body.mode });
  // Broad questions often rank individual features over the project description.
  const topic = question
    .trim()
    .toLowerCase()
    .replace(/[?.!]+$/, "")
    .replace(/\b(?:this|the) (?:repo|repository|project)\b/, "this project");
  if (
    [
      "what does this project do",
      "what is this project",
      "what is this project about",
      "summarize this project",
      "describe this project",
      "where should i start reading",
    ].includes(topic)
  ) {
    const intro = await rows(
      env,
      fields + " AND lower(f.path)='readme.md' ORDER BY c.start_char LIMIT 2",
      r.active,
    );
    matches = [
      ...intro,
      ...matches.filter((m) => !intro.some((i) => i.chunk_id === m.chunk_id)),
    ];
  } else {
    matches = await expandEvidence(env, r, query, matches);
  }
  const { commit_sha } = await sql(
    env,
    "SELECT commit_sha FROM runs WHERE id=?",
    r.active,
  ).first();
  const cid =
    id ??
    (
      await sql(
        env,
        "INSERT INTO chats(repo,title) VALUES(?,?) RETURNING id",
        r.id,
        question.slice(0, 96),
      ).first()
    ).id;
  return streamAnswer(
    env,
    r,
    matches,
    question,
    commit_sha,
    cid,
    query === question ? undefined : prev?.content,
  );
}

const insufficient =
  "There is insufficient cited repository evidence to answer this question.";

// Require evidence for claims, not for statements about missing context.
// Keep supported sentences when the model can answer only part of a question.
function unsupported(sentence) {
  // A source filename cannot be a class name in the indexed languages.
  if (/\b[\w-]+\.(?:py|[cm]?[jt]sx?)[`'"]? class\b/i.test(sentence))
    return true;
  return [
    /^INSUFFICIENT\b/i,
    /\b(?:insufficient|not enough|no(?: relevant| direct| clear| specific)?)\s+(?:evidence|information|context|details?)\b/i,
    /\b(?:evidence|information|context) (?:is |was )?(?:insufficient|lacking|missing|not (?:enough|available|provided))\b/i,
    /\b(?:cannot|can't|couldn't|unable to) (?:be )?(?:determine[ds]?|answer(?:ed)?|confirm(?:ed)?|infer(?:red)?|find|tell|identify|identified|establish(?:ed)?)\b/i,
    /\b(?:excerpts?|sources?|snippets?|context|provided code|repository|files?)\b.{0,60}\b(?:do not|does not|don't|doesn't|never) (?:explicitly )?(?:mention|specify|show|contain|provide|include|describe|indicate|cover)\b/i,
    /\b(?:not (?:mentioned|specified|shown|covered|provided|found|described) in|no mention of)\b/i,
  ].some((pattern) => pattern.test(sentence));
}

const sentenceBoundary = /(?<=[.!?])\s+(?=[A-Z`*])/;

export function cleanHistory(message) {
  const citations = JSON.parse(message.citations);
  if (message.role !== "assistant" || !citations.length)
    return { ...message, citations };
  const sentences = message.content.split(sentenceBoundary);
  if (!sentences.some(unsupported)) return { ...message, citations };
  const content = sentences.filter((s) => !unsupported(s)).join(" ");
  const kept = citations.filter((c) =>
    content.includes("[" + c.source_id + "]"),
  );
  return {
    ...message,
    content: kept.length ? content : insufficient,
    citations: kept,
  };
}

// Expand grouped markers before checking each source number.
function citedText(raw, sources) {
  const expanded = raw.replace(/\[(\d+(?:\s*,\s*\d+)+)\]/g, (_, ids) =>
    ids
      .split(",")
      .map((id) => "[" + id.trim() + "]")
      .join(""),
  );
  return references(expanded, sources);
}

async function generate(env, messages) {
  return ai(env, "@cf/meta/llama-3.3-70b-instruct-fp8-fast", {
    messages,
    stream: true,
    temperature: 0,
    max_tokens: 512,
  });
}

export function streamAnswer(
  env,
  r,
  matches,
  question,
  commit_sha,
  cid = 0,
  previousQuestion,
) {
  const sources = matches.slice(0, cid ? 12 : 6).map((m, i) => ({
    ...m,
    id: m.chunk_id,
    number: i + 1,
    symbol: m.symbol_name,
    text: m.content,
  }));
  return new Response(
    new ReadableStream({
      async start(controller) {
        const send = (event, data) =>
          controller.enqueue(
            new TextEncoder().encode(
              "event: " + event + "\ndata: " + JSON.stringify(data) + "\n\n",
            ),
          );
        try {
          send("sources", { conversation_id: cid });
          let answer = "";
          let incomplete = false;
          const complex =
            question.length >= 80 ||
            /\b(?:compare|versus|trace|contrast|calculate)\b/i.test(question);
          function publish(sentence) {
            if (!sentence.trim()) return;
            if (complex) {
              sentence = groundedClaim(sentence.trim(), sources);
              if (!sentence) {
                incomplete = true;
                return;
              }
            }
            if (unsupported(sentence)) return;
            const { text, refs } = citedText(sentence.trim(), sources);
            if (
              !refs.length ||
              !/[\p{L}\p{N}]/u.test(text.replace(/\[\d+\]/g, ""))
            )
              return;
            if (
              !supportedBy(
                text,
                refs.map(({ number }) => sources[number - 1]),
              )
            ) {
              incomplete = true;
              return;
            }
            for (const [, quote] of text.matchAll(/["“]([^"”\n]{4,})["”]/g)) {
              if (
                !refs.some(({ number }) =>
                  sources[number - 1].text?.includes(quote),
                )
              ) {
                incomplete = true;
                return;
              }
            }
            const delta = (answer ? " " : "") + text;
            answer += delta;
            send("delta", { text: delta });
          }
          if (sources.length) {
            const messages = prompt(
              question,
              sources,
              previousQuestion?.slice(0, 400),
            );
            messages[0].content +=
              " Answer only the current question. For a single fact, give one direct sentence and stop. Do not repeat the answer or infer a class from a file path. Use previousQuestion only to resolve references, never as evidence. If no part is supported, reply exactly INSUFFICIENT without citations. Never guess. For a partially supported question, answer the supported part with citations and state separately which part is unknown without citations. Put citations before final punctuation.";
            if (complex) messages[0].content = evidencePrompt;
            const stream = await generate(env, messages);
            // Hold a whole claim, including any split citation markers.
            let pending = "";
            for await (const delta of events(stream)) {
              const sentences = (pending + delta).split(
                complex ? /\r?\n/ : sentenceBoundary,
              );
              pending = sentences.pop();
              for (const sentence of sentences) publish(sentence);
            }
            publish(pending);
          }
          if (!answer) {
            answer = isGreeting(question)
              ? "Hi! What would you like to know about this repository?"
              : insufficient;
            send("delta", { text: answer });
          }
          if (incomplete && answer !== insufficient) {
            const text =
              " The available excerpts do not establish the rest of the answer.";
            answer += text;
            send("delta", { text });
          }
          const { refs } = references(answer, sources);
          const citations = refs.map(({ number, id }) => {
            const m = sources[number - 1];
            return {
              source_id: number,
              chunk_id: id,
              file_path: m.path,
              archived_file_id: cid ? m.file_id : undefined,
              start_line: m.start_line,
              end_line: m.end_line,
              commit_sha,
              url:
                "https://github.com/" +
                r.owner +
                "/" +
                r.name +
                "/blob/" +
                commit_sha +
                "/" +
                m.path.split("/").map(encodeURIComponent).join("/") +
                "#L" +
                m.start_line +
                "-L" +
                m.end_line,
            };
          });
          const saved = cid
            ? await env.DB.batch([
                sql(
                  env,
                  "INSERT INTO messages(chat,role,content) VALUES(?,'user',?)",
                  cid,
                  question,
                ),
                sql(
                  env,
                  "INSERT INTO messages(chat,role,content,citations) VALUES(?,'assistant',?,?)",
                  cid,
                  answer,
                  JSON.stringify(citations),
                ),
              ])
            : null;
          send("done", {
            answer,
            citations,
            conversation_id: cid,
            message_id: saved?.[1].meta.last_row_id,
          });
        } catch (error) {
          const limit = limitFor(error, "AI");
          send("error", {
            detail: limit
              ? limitDetail(limit)
              : "Hosted generation unavailable. Retry later or use search.",
          });
        } finally {
          controller.close();
        }
      },
    }),
    {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-store, no-transform",
      },
    },
  );
}
