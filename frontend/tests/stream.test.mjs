import { test } from "node:test";
import assert from "node:assert/strict";
import { readAnswer } from "../src/app/stream.ts";

test("streams split Unicode and CRLF before the final frame arrives", async () => {
  let writer;
  const stream = new ReadableStream({
    start(controller) {
      writer = controller;
    },
  });
  const frames = readAnswer(new Response(stream));
  const bytes = new TextEncoder().encode(
    'event: delta\r\ndata: {"text":"a 🐍"}\r\n\r\n',
  );
  for (const byte of bytes) writer.enqueue(Uint8Array.of(byte));
  assert.deepEqual((await frames.next()).value, {
    event: "delta",
    data: { text: "a 🐍" },
  });
  writer.enqueue(
    new TextEncoder().encode(
      'event: delta\ndata: {"text":"b"}\n\nevent: error\ndata: {"detail":"offline"}\n\n',
    ),
  );
  assert.equal((await frames.next()).value.data.text, "b");
  assert.equal((await frames.next()).value.data.detail, "offline");
  assert.equal((await frames.next()).done, true);
});

test("rejects truncated answers and surfaces API errors", async () => {
  const frames = readAnswer(
    new Response('event: delta\ndata: {"text":"partial"}\n\n'),
  );
  assert.equal((await frames.next()).value.data.text, "partial");
  await assert.rejects(frames.next(), /interrupted/);
  await assert.rejects(
    readAnswer(
      Response.json({ detail: "Index unavailable" }, { status: 409 }),
    ).next(),
    /Index unavailable/,
  );
});

test("a platform error page is replaced by free-tier guidance", async () => {
  await assert.rejects(
    readAnswer(new Response("<html>Error 1027</html>", { status: 429 })).next(),
    /00:00 UTC/,
  );
  await assert.rejects(
    readAnswer(new Response("slow down", { status: 429 })).next(),
    /wait a minute/,
  );
});
