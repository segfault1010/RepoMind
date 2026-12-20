import Editor, { loader } from "@monaco-editor/react";

loader.config({ paths: { vs: "/monaco/vs" } });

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
