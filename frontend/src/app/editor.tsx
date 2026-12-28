import Editor, { loader, type Monaco } from "@monaco-editor/react";
import { useEffect, useState } from "react";

type Require = {
  config(options: { paths: { vs: string } }): void;
  (
    modules: string[],
    loaded: (monaco: Monaco) => void,
    failed: () => void,
  ): void;
};

// Share the download across file switches. Handle failed or cancelled AMD
// requests before mounting the editor so plain text remains available.
let loading: Promise<boolean> | undefined;
function loadEditor() {
  return (loading ??= new Promise<boolean>((resolve) => {
    const script = document.createElement("script");
    script.src = "/monaco/vs/loader.js";
    script.onerror = () => resolve(false);
    script.onload = () => {
      const amd = window.require as unknown as Require | undefined;
      if (!amd?.config) return resolve(false);
      amd.config({ paths: { vs: "/monaco/vs" } });
      amd(
        ["vs/editor/editor.main"],
        (monaco) => {
          loader.config({ monaco });
          resolve(true);
        },
        () => resolve(false),
      );
    };
    document.body.appendChild(script);
  }));
}

export default function SourceEditor({
  text,
  language,
  start,
  end,
  path,
}: {
  text: string;
  language: string;
  start?: number;
  end?: number;
  path: string;
}) {
  const [ready, setReady] = useState<boolean>();
  useEffect(() => {
    let active = true;
    void loadEditor().then((ok) => {
      if (active) setReady(ok);
    });
    return () => {
      active = false;
    };
  }, []);
  if (ready === undefined)
    return <div className="skeleton">Loading editor…</div>;
  if (!ready)
    return (
      <>
        <div role="status">
          Editor unavailable. Showing plain text. Reload to retry.
        </div>
        <pre tabIndex={0}>{text}</pre>
      </>
    );
  return (
    <Editor
      value={text}
      language={language}
      theme="vs-dark"
      loading={<div className="skeleton">Loading editor…</div>}
      options={{
        ariaLabel: path + " read-only source",
        readOnly: true,
        domReadOnly: true,
        links: false,
        automaticLayout: true,
        scrollBeyondLastLine: false,
        minimap: { enabled: false },
        fontSize: 13,
        lineHeight: 22,
        fontFamily: "ui-monospace, monospace",
        padding: { top: 14 },
        lineNumbers: (n) => String(n + (start ?? 1) - 1),
        lineNumbersMinChars: 4,
        renderLineHighlight: "none",
        folding: false,
        wordWrap: "on",
        tabFocusMode: true,
        fixedOverflowWidgets: true,
      }}
      beforeMount={(monaco) =>
        monaco.editor.defineTheme("repomind", {
          base: "vs-dark",
          inherit: true,
          rules: [],
          colors: {
            "editor.background": "#0c1119",
            "editorLineNumber.foreground": "#79869a",
          },
        })
      }
      onMount={(editor, monaco) => {
        monaco.editor.setTheme("repomind");
        if (start && end)
          editor.createDecorationsCollection([
            {
              range: new monaco.Range(1, 1, end - start + 1, 1),
              options: { isWholeLine: true, className: "range-highlight" },
            },
          ]);
      }}
    />
  );
}
