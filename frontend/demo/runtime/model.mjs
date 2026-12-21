export async function pipeline(...args) {
  const lib = await import("/transformers.min.js");
  lib.env.allowLocalModels = false;
  lib.env.backends.onnx.wasm.wasmPaths = location.origin + "/";
  lib.env.backends.onnx.wasm.numThreads = 1;
  return lib.pipeline(...args);
}
