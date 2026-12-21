import { pipeline } from "./model.mjs";
import { prompt, references } from "./grounding.mjs";
let generator;
async function model(device) {
  return pipeline("text-generation", "onnx-community/Qwen2.5-0.5B-Instruct", {
    revision: "22942cb7d7ba4cc81bb4673549ca4d4614469b5e",
    device,
    dtype: "q4",
    progress_callback(event) {
      if (
        event.status === "progress" &&
        event.file.endsWith(".onnx") &&
        Number.isFinite(event.progress)
      )
        self.postMessage({ progress: Math.floor(event.progress) });
    },
  });
}
self.onmessage = async ({ data: { question, chunks } }) => {
  try {
    const sources = chunks.slice(0, 3);
    if (
      !generator &&
      navigator.gpu &&
      (await navigator.gpu.requestAdapter().catch(() => null))
    )
      generator = await model("webgpu").catch(() => null);
    generator ??= await model("wasm");
    const [out] = await generator(prompt(question, sources), {
      max_new_tokens: 160,
      do_sample: false,
      return_full_text: false,
    });
    const text = out.generated_text.at(-1).content;
    if (typeof text !== "string" || !text.trim()) throw Error("No response");
    self.postMessage(references(text, sources));
  } catch {
    self.postMessage({
      error: "Browser AI unavailable. Search and source links still work.",
    });
  }
};
