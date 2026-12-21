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
    const body = await response.json().catch(() => null);
    throw new Error(
      body?.detail ?? "Could not reach chat. Check the local services.",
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
