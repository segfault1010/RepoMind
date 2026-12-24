import { prompt, references } from "../../frontend/demo/runtime/grounding.mjs";

function failure(status, error) {
  return Response.json({ error }, { status });
}

async function asset(env, url, path) {
  const response = await env.ASSETS.fetch(new URL("/public-data/" + path, url));
  if (!response.ok) throw new Error("Missing source");
  return response.json();
}

async function readInput(request) {
  let body = "";
  for await (const chunk of request.body.pipeThrough(new TextDecoderStream())) {
    body += chunk;
    if (body.length > 8192) throw new Error("Oversize request");
  }
  return JSON.parse(body);
}

export async function* events(stream) {
  let pending = "";
  for await (const part of stream.pipeThrough(new TextDecoderStream())) {
    pending += part;
    const lines = pending.split(/\r?\n/);
    pending = lines.pop();
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") return;
      const value = JSON.parse(data);
      if (value.error) throw new Error("Inference failed");
      if (value.response != null) yield String(value.response);
    }
  }
  if (pending.trim() !== "data: [DONE]") throw new Error("Incomplete stream");
}

function answer(stream, sources) {
  return new Response(
    new ReadableStream({
      async start(controller) {
        const send = (value) =>
          controller.enqueue(
            new TextEncoder().encode(JSON.stringify(value) + "\n"),
          );
        let text = "";
        let pending = "";
        try {
          for await (const delta of events(stream)) {
            // An ID can span multiple model tokens. Hold it until the closing bracket.
            const chunk = pending + delta;
            pending = chunk.match(/\[\d*$/)?.[0] ?? "";
            const complete = chunk.slice(0, chunk.length - pending.length);
            const safe = references(complete, sources).text;
            if (safe) send({ delta: safe });
            text += complete;
          }
          const result = references(text, sources);
          if (!result.text.trim()) throw new Error("Empty response");
          send(result);
        } catch {
          send({ error: "Hosted inference unavailable" });
        } finally {
          controller.close();
        }
      },
    }),
    {
      headers: {
        "Content-Type": "application/x-ndjson",
        "Cache-Control": "no-store",
      },
    },
  );
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== "/api/chat") return failure(404, "Unknown route");
    if (request.method !== "POST") return failure(405, "POST required");
    const origin = request.headers.get("Origin");
    if (origin && origin !== url.origin) return failure(403, "Invalid origin");
    if (
      request.headers.get("Content-Type")?.split(";")[0] !== "application/json"
    )
      return failure(415, "JSON required");
    let input;
    try {
      input = await readInput(request);
    } catch {
      return failure(400, "Invalid request");
    }
    const { repository, question, source_ids: ids } = input ?? {};
    if (
      !["flask", "requests", "click"].includes(repository) ||
      typeof question !== "string" ||
      !question.trim() ||
      question.length > 1000 ||
      !Array.isArray(ids) ||
      !ids.length ||
      ids.length > 6 ||
      new Set(ids).size !== ids.length ||
      !ids.every((id) => Number.isSafeInteger(id) && id >= 0)
    )
      return failure(400, "Invalid question or sources");
    try {
      const limit = await env.LIMIT.limit({
        key: request.headers.get("CF-Connecting-IP") ?? "anonymous",
      });
      if (!limit.success) return failure(429, "Too many questions");
      const { count, shard } = await asset(
        env,
        url,
        repository + "/manifest.json",
      );
      if (ids.some((id) => id >= count)) return failure(400, "Unknown source");
      const parts = new Map();
      const sources = await Promise.all(
        ids.map(async (id) => {
          const part = Math.floor(id / shard);
          if (!parts.has(part))
            parts.set(
              part,
              asset(env, url, repository + "/chunks/" + part + ".json"),
            );
          const chunk = (await parts.get(part))[id % shard];
          if (chunk?.id !== id) throw new Error("Invalid source");
          return chunk;
        }),
      );
      const stream = await env.AI.run(
        "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
        {
          messages: prompt(question, sources),
          max_tokens: 512,
          temperature: 0.1,
          stream: true,
        },
      );
      if (!(stream instanceof ReadableStream)) throw new Error("Unavailable");
      return answer(stream, sources);
    } catch (error) {
      return error.status === 429 ||
        /quota|neurons|rate limit/i.test(error.message)
        ? failure(429, "Hosted quota exhausted")
        : failure(503, "Hosted inference unavailable");
    }
  },
};
