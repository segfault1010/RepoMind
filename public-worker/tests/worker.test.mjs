import test from "node:test";
import assert from "node:assert/strict";
import worker, { events } from "../src/index.mjs";
import {
  references,
  selectSources,
} from "../../frontend/demo/runtime/grounding.mjs";
import { rank, fuse } from "../../frontend/demo/runtime/search.mjs";
const input = {
  repository: "flask",
  source_ids: [0],
  question: "How does routing work?",
};
function request(body = {}, overrides = {}, origin = "https://demo.example") {
  const req = new Request("https://demo.example/api/chat", {
    method: "POST",
    headers: { origin, "Content-Type": "application/json" },
    body: JSON.stringify({ ...input, ...body }),
  });
  return worker.fetch(req, {
    LIMIT: { limit: async () => ({ success: true }) },
    ASSETS: {
      fetch: async (url) =>
        Response.json(
          url.pathname.endsWith("manifest.json")
            ? { count: 1, shard: 128 }
            : [{ id: 0, path: "app.py", text: "trusted" }],
        ),
    },
    AI: {
      run: async () => {
        throw Error("offline");
      },
    },
    ...overrides,
  });
}
test("rejects invalid input, unknown IDs and cross-origin requests", async () => {
  for (const body of [
    { repository: "../click" },
    { question: " " },
    { question: "x".repeat(1001) },
    ...[[0, 0], [], [-1], [1], ["0"], [0, 1, 2, 3, 4, 5, 6]].map(
      (source_ids) => ({ source_ids }),
    ),
  ])
    assert.equal((await request(body)).status, 400);
  assert.equal((await request({}, {}, "https://other.example")).status, 403);
});
test("fails closed on rate limits, quota and unavailable AI", async () => {
  assert.equal(
    (await request({}, { LIMIT: { limit: async () => ({ success: false }) } }))
      .status,
    429,
  );
  assert.equal(
    (
      await request(
        {},
        {
          AI: {
            run: async () => {
              throw Error("quota");
            },
          },
        },
      )
    ).status,
    429,
  );
  assert.equal((await request()).status, 503);
});
test("streams UTF-8 across boundaries and accepts only trusted references", async () => {
  const res = await request(
    { sources: ["fake"] },
    {
      AI: {
        run: async (name, options) => {
          assert.equal(name, "@cf/meta/llama-3.3-70b-instruct-fp8-fast");
          assert.equal(options.max_tokens, 512);
          assert.equal(options.stream, true);
          assert.match(options.messages[1].content, /trusted/);
          assert.doesNotMatch(options.messages[1].content, /fake/);
          const bytes = new TextEncoder().encode(
            'data: {"response":"é [1] [9]"}\r\n\r\ndata: [DONE]\n\n',
          );
          return new ReadableStream({
            start(c) {
              for (const byte of bytes) c.enqueue(Uint8Array.of(byte));
              c.close();
            },
          });
        },
      },
    },
  );
  const messages = (await res.text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(messages[0].delta, "é [1] ");
  assert.deepEqual(messages[1], {
    text: "é [1] ",
    refs: [{ number: 1, id: 0 }],
  });
  assert.deepEqual(references("[0][2][1][1]", [{ id: 4 }]).refs, [
    { number: 1, id: 4 },
  ]);
});
test("truncated streams cannot be saved as complete answers", async () => {
  const res = await request(
    {},
    {
      AI: {
        run: async () => new Response('data: {"response":"Partial"}\n').body,
      },
    },
  );
  assert.match(await res.text(), /unavailable/);
});
test("scores normalized vectors and fuses by reciprocal rank", () => {
  const a = new Float32Array(384),
    b = new Float32Array(384);
  a[0] = b[1] = 1;
  const scores = rank(b, [a, b]);
  assert.equal(scores[0].id, 1);
  assert.deepEqual(fuse(scores, [{ id: 0 }]), [0, 1]);
});

test("preserves numeric zero tokens in streamed code", async () => {
  const stream = new Response('data: {"response":0}\n\ndata: [DONE]\n').body;
  assert.deepEqual(await Array.fromAsync(events(stream)), ["0"]);
});

test("qualified methods exclude unrelated classes from the prompt", () => {
  const chunks = [
    { symbol: "View.dispatch_request" },
    { symbol: "Flask.dispatch_request" },
  ];
  assert.deepEqual(
    selectSources("How does Flask.dispatch_request work?", chunks, 6),
    [chunks[1]],
  );
  assert.deepEqual(
    selectSources(
      "Compare View.dispatch_request and Flask.dispatch_request.",
      chunks,
      6,
    ),
    chunks,
  );
  assert.deepEqual(selectSources("Explain request dispatch", chunks, 1), [
    chunks[0],
  ]);
});

test("never streams a fabricated citation even when split across tokens", async () => {
  const deltas = ["Read [", "1", "] here [1", "0", "] and [", "0] now"];
  const data =
    deltas
      .map((response) => "data: " + JSON.stringify({ response }) + "\n\n")
      .join("") + "data: [DONE]\n";
  const result = await request(
    {},
    { AI: { run: async () => new Response(data).body } },
  );
  const messages = (await result.text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const final = messages.pop();
  assert.equal(
    messages.map((m) => m.delta).join(""),
    "Read [1] here  and  now",
  );
  assert.deepEqual(final, {
    text: "Read [1] here  and  now",
    refs: [{ number: 1, id: 0 }],
  });
});
