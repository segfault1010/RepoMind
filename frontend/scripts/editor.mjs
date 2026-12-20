// Serve Monaco and its workers from the same origin, including offline.
import { cpSync, rmSync } from "node:fs";
const assets = new URL("../public/monaco/vs/", import.meta.url);
rmSync(assets, { recursive: true, force: true });
cpSync(
  new URL("../node_modules/monaco-editor/min/vs/", import.meta.url),
  assets,
  { recursive: true },
);
