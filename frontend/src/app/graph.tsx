"use client";
import { repoUrl } from "./stream";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  Background,
  Controls,
  MarkerType,
  Position,
  ReactFlow,
  type Edge,
  type Node,
} from "@xyflow/react";
import { ArrowUpRight, Folder, Search, X } from "lucide-react";
import { responseDetail } from "./stream";
import "@xyflow/react/style.css";
import "./graph.css";

type FileNode = { id: number; path: string; language: string };
type Graph = {
  commit_sha: string;
  nodes: FileNode[];
  dependencies: number[];
  dependents: number[];
  cycles: number[][];
  impact: number[];
};
type Props = {
  repoId: number | string;
  commit: string | null;
  selected: number;
  close: () => void;
  openSource: (id: number) => void;
};
type Direction = "Both" | "Dependencies" | "Dependents";

function diagram(center: FileNode, incoming: FileNode[], outgoing: FileNode[]) {
  const nodes: Node[] = [];
  const edges: Edge[] = [];
  function add(file: FileNode, column: number, row: number) {
    const id = column + ":" + file.id;
    const split = file.path.lastIndexOf("/") + 1;
    const kind = column < 0 ? "dependent" : column > 0 ? "dependency" : "focus";
    nodes.push({
      id,
      className: "dep-" + kind,
      ariaLabel: kind + " " + file.path,
      position: { x: column * 290, y: row * 98 },
      sourcePosition: Position.Right,
      targetPosition: Position.Left,
      data: {
        fileId: file.id,
        label: (
          <div title={file.path}>
            <strong>{file.path.slice(split)}</strong>
            <span>{file.path.slice(0, split) || "/"}</span>
          </div>
        ),
      },
    });
    return id;
  }
  const focus = add(center, 0, 0);
  function side(files: FileNode[], column: number, color: string) {
    files.forEach((file, i) => {
      const id = add(file, column, i - (files.length - 1) / 2);
      edges.push({
        id,
        source: column < 0 ? id : focus,
        target: column < 0 ? focus : id,
        style: { stroke: color, strokeWidth: 2 },
        markerEnd: { type: MarkerType.ArrowClosed, color },
      });
    });
  }
  side(incoming, -1, "#b7bdcc");
  side(outgoing, 1, "#9daeff");
  return { nodes, edges };
}

function GraphView({
  graph,
  center,
  choose,
  openSource,
}: {
  graph: Graph;
  center: FileNode;
  choose: (id: number) => void;
  openSource: Props["openSource"];
}) {
  const [direction, filter] = useState<Direction>("Both");
  const [query, search] = useState("");
  const [page, setPage] = useState(0);
  const [onlyCycles, limitCycles] = useState(false);
  const cycle = graph.cycles.find((group) => group.includes(center.id));
  const cyclic = new Set(graph.cycles.flat());
  const groups = new Map<string, FileNode[]>();
  const match = query.trim().toLowerCase();
  for (const file of graph.nodes) {
    if (
      !file.path.toLowerCase().includes(match) ||
      (onlyCycles && !cyclic.has(file.id))
    )
      continue;
    const dir = file.path.slice(0, file.path.lastIndexOf("/") + 1) || "/";
    const group = groups.get(dir) ?? [];
    group.push(file);
    groups.set(dir, group);
  }
  const select = (ids: number[]) => {
    const wanted = new Set(ids);
    return graph.nodes.filter((file) => wanted.has(file.id));
  };
  const incoming = select(graph.dependents);
  const outgoing = select(graph.dependencies);
  const perPage = 5;
  const left = direction === "Dependencies" ? [] : incoming;
  const right = direction === "Dependents" ? [] : outgoing;
  const pages = Math.ceil(Math.max(left.length, right.length) / perPage);
  const slice = (items: FileNode[]) =>
    items.slice(page * perPage, (page + 1) * perPage);
  const flow = diagram(center, slice(left), slice(right));
  function links(label: string, files: FileNode[], expanded = false) {
    return (
      <details open={expanded}>
        <summary>
          {label} · {files.length}
        </summary>
        {files.map((file) => (
          <button key={file.id} onClick={() => choose(file.id)}>
            {file.path}
          </button>
        ))}
      </details>
    );
  }
  return (
    <>
      <div className="dep-library">
        <label>
          <Search size={15} />
          <input
            aria-label="Find graph file"
            placeholder="Find a file"
            value={query}
            onChange={(e) => search(e.target.value)}
          />
        </label>
        <label>
          <input
            type="checkbox"
            checked={onlyCycles}
            onChange={(e) => limitCycles(e.target.checked)}
          />
          Circular only · {cyclic.size}
        </label>
        <div className="dep-groups">
          {!groups.size && <p>No matching files</p>}
          {[...groups].map(([dir, files]) => (
            <details
              key={JSON.stringify([dir, match, onlyCycles])}
              open={
                !!match ||
                onlyCycles ||
                files.some((f) => f.id === center.id) ||
                groups.size === 1
              }
            >
              <summary>
                <Folder size={14} />
                {dir} ({files.length})
              </summary>
              {files.map((file) => (
                <button
                  key={file.id}
                  title={file.path}
                  aria-pressed={file.id === center.id}
                  onClick={() => choose(file.id)}
                >
                  {file.path.split("/").pop()}
                </button>
              ))}
            </details>
          ))}
        </div>
      </div>
      <div className="dep-main">
        <div className="dep-selected">
          <strong>{center.path}</strong>
          <button onClick={() => openSource(center.id)}>
            Open source <ArrowUpRight size={16} />
          </button>
        </div>
        <div className="dep-tools">
          <select
            aria-label="Graph direction"
            value={direction}
            onChange={(e) => {
              filter(e.target.value as Direction);
              setPage(0);
            }}
          >
            <option value="Both">Both directions</option>
            <option value="Dependencies">Files this file imports</option>
            <option value="Dependents">Files importing this file</option>
          </select>
          <span>
            Arrows point to imported files. Select a file to follow its imports.
          </span>
          {pages > 1 && (
            <div>
              <button disabled={!page} onClick={() => setPage(page - 1)}>
                Previous
              </button>
              {page + 1} / {pages}
              <button
                disabled={page + 1 === pages}
                onClick={() => setPage(page + 1)}
              >
                Next
              </button>
            </div>
          )}
        </div>
        <div className="dep-canvas">
          <ReactFlow
            key={direction + page}
            {...flow}
            fitView
            fitViewOptions={{ padding: 0.16, maxZoom: 1.2 }}
            minZoom={0.12}
            nodesDraggable={false}
            nodesConnectable={false}
            elementsSelectable={false}
            onNodeClick={(_, node) => choose(Number(node.data.fileId))}
          >
            <Background color="#40414b" gap={19} />
            <Controls showInteractive={false} />
          </ReactFlow>
        </div>
        <div className="dep-inspect">
          <div>{links("Dependents", incoming, true)}</div>
          <div>{links("Dependencies", outgoing, true)}</div>
          <div>
            {links("Potential impact", select(graph.impact))}
            <p>Direct and indirect dependents, counted once.</p>
            {cycle && (
              <div className="dep-cycle">
                {links("Circular group", select(cycle), true)}
              </div>
            )}
          </div>
        </div>
        {!incoming.length && !outgoing.length && (
          <p>No local imports or dependents found.</p>
        )}
      </div>
    </>
  );
}

export default function DependencyGraph({
  repoId,
  commit,
  selected,
  close,
  openSource,
}: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [focus, setFocus] = useState(selected);
  const [attempt, retry] = useState(0);
  const [graph, setGraph] = useState<Graph>();
  const [error, fail] = useState("");
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      const response = await fetch(
        typeof repoId === "string"
          ? repoUrl(repoId, "graph/" + focus)
          : `/api/v1/repos/${repoId}/graph?file_id=${focus}`,
        {
          cache: "no-store",
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(30000),
          ]),
        },
      );
      if (!response.ok)
        throw new Error(
          response.status === 404
            ? "This file is no longer in the active snapshot. Reload the workspace."
            : await responseDetail(response, "Could not load dependencies."),
        );
      const data: Graph = await response.json();
      if (data.commit_sha !== commit || !data.nodes.some((n) => n.id === focus))
        throw new Error("The snapshot changed. Reload the workspace.");
      if (!controller.signal.aborted) setGraph(data);
    }
    load().catch((e) => {
      if (!controller.signal.aborted)
        fail(e.message || "Could not load dependencies.");
    });
    return () => controller.abort();
  }, [repoId, focus, attempt, commit]);
  const center = useMemo(
    () => graph?.nodes.find((f) => f.id === focus),
    [graph, focus],
  );
  function choose(id: number) {
    if (id === focus) return;
    setGraph(undefined);
    setFocus(id);
  }
  return (
    <dialog
      className="dep-dialog"
      ref={dialog}
      aria-label="Dependency graph"
      onCancel={close}
    >
      <div className="dep-heading">
        <strong>Dependency graph</strong>
        <code>{commit?.slice(0, 7)}</code>
        <button aria-label="Close graph" onClick={close}>
          <X size={19} />
        </button>
      </div>
      <div className="dep-body">
        {error ? (
          <div role="alert">
            {error}
            <button
              onClick={() => {
                fail("");
                retry(attempt + 1);
              }}
            >
              Retry
            </button>
          </div>
        ) : graph && center ? (
          <GraphView
            graph={graph}
            center={center}
            choose={choose}
            openSource={openSource}
          />
        ) : (
          <p role="status">Loading graph…</p>
        )}
      </div>
    </dialog>
  );
}
