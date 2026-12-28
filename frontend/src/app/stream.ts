// Edge limits may return an HTML page before the API Worker can send JSON.
export async function responseDetail(response: Response, fallback: string) {
  const text = await response.text().catch(() => "");
  try {
    const data = JSON.parse(text);
    if (typeof data?.detail === "string") return data.detail;
  } catch {
    // Never render raw provider pages or internal error text.
  }
  if (/\b1027\b|daily (request|usage) limit/i.test(text))
    return "The free daily request allowance is used up. It resets at 00:00 UTC. Saved sync jobs will retry automatically.";
  if (response.status === 429)
    return "Too many requests. Please wait a minute and try again.";
  return fallback;
}

export type Citation = {
  source_id: number;
  file_path: string;
  archived_file_id?: number;
  chunk_id: number;
  start_line: number;
  end_line: number;
  commit_sha: string;
  url: string;
};
type Frame =
  | { event: "sources"; data: { conversation_id: number } }
  | { event: "delta"; data: { text: string } }
  | {
      event: "done";
      data: {
        answer: string;
        message_id: number;
        conversation_id: number;
        citations: Citation[];
      };
    }
  | { event: "error"; data: { detail: string } };

// A network read can split UTF-8 characters and SSE frames or include several.
export async function* readAnswer(response: Response): AsyncGenerator<Frame> {
  if (!response.ok) {
    throw new Error(
      await responseDetail(response, "Could not reach chat. Try again later."),
    );
  }
  if (!response.body) throw new Error("No response from chat.");
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) throw new Error("Answer interrupted before completion.");
      buffer += value;
      const blocks = buffer.split(/\r?\n\r?\n/);
      buffer = blocks.pop()!;
      for (const block of blocks) {
        const event = /^event: (\w+)/m.exec(block)?.[1];
        const payload = /^data: (.+)/m.exec(block)?.[1];
        if (!event || !payload) continue;
        yield { event, data: JSON.parse(payload) } as Frame;
        if (event === "error" || event === "done") return;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export function repoUrl(id: number | string, action: string) {
  if (typeof id === "number") return `/api/v1/repos/${id}/${action}`;
  if (action === "search" || action === "chat/stream")
    return `/api/demo/${id}/${action}`;
  return `/examples/${id}/${action}.json`;
}
