"use client";

import { useEffect, useState } from "react";

export default function Home() {
  const [status, setStatus] = useState("Checking");
  useEffect(() => {
    const controller = new AbortController();
    async function check() {
      try {
        const response = await fetch("/api/health", {
          cache: "no-store",
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(4000),
          ]),
        });
        setStatus(
          response.ok && (await response.json()).status === "ok"
            ? "Online"
            : "Offline",
        );
      } catch {
        if (!controller.signal.aborted) setStatus("Offline");
      }
    }
    void check();
    const timer = setInterval(check, 10000);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, []);
  return (
    <main className="mx-auto flex min-h-screen max-w-3xl flex-col justify-center p-8">
      <p className="font-mono text-xs uppercase tracking-[.18em] text-teal-300">
        Phase 01 / Local development
      </p>
      <h1 className="my-6 text-6xl font-semibold tracking-tighter sm:text-8xl">
        RepoMind<span className="text-teal-300">.</span>
      </h1>
      <p className="text-lg text-slate-300">
        Local workspace for exploring source code.
      </p>
      <section className="mt-12 divide-y divide-slate-800 border-y border-slate-800 font-mono text-sm">
        <div className="flex justify-between py-5">
          Next.js interface <span className="text-teal-300">Online</span>
        </div>
        <div className="flex justify-between py-5">
          FastAPI backend{" "}
          <span
            role="status"
            className={status === "Online" ? "text-teal-300" : "text-amber-300"}
          >
            {status}
          </span>
        </div>
      </section>
      <p className="mt-6 text-sm text-slate-400">
        Repository imports will be available in Phase 2.
      </p>
    </main>
  );
}
