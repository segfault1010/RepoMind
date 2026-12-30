"use client";
import Link from "next/link";
import { useState, useSyncExternalStore } from "react";
import { Layers3 } from "lucide-react";
import { Browser } from "../workspace";
import examples from "./examples.json";

const subscribe = () => () => {};
export default function Demo() {
  // Keep the static select inert until React can handle changes.
  const ready = useSyncExternalStore(
    subscribe,
    () => true,
    () => false,
  );
  const [slug, select] = useState("requests");
  if (process.env.NEXT_PUBLIC_APP_MODE !== "cloud")
    return (
      <main>
        <a href="https://getrepomind.pages.dev/demo">Open the live demo</a>
      </main>
    );
  const { repo, sha, count } = examples.find((e) => e.slug === slug)!;
  const [owner, name] = repo.split("/");
  return (
    <main>
      <header>
        <span className="logo">
          <Layers3 />
        </span>
        RepoMind{" "}
        <Link
          className="demo-home"
          href={
            process.env.NEXT_PUBLIC_GUEST_SITE === "1"
              ? "https://getrepomind.pages.dev/"
              : "/"
          }
          prefetch={false}
        >
          Sign in to import
        </Link>
      </header>
      <div className="demo-picker">
        <h1>Live demo</h1>
        <select
          aria-label="Example repository"
          disabled={!ready}
          value={slug}
          onChange={(e) => select(e.target.value)}
        >
          {examples.map((e) => (
            <option key={e.slug} value={e.slug}>
              {e.repo}
            </option>
          ))}
        </select>
        <a
          href={`/examples/${slug}/license.txt`}
          target="_blank"
          rel="noreferrer"
        >
          License
        </a>
      </div>
      <p className="demo-note">
        Read-only sample. Cloudflare processes queries. RepoMind doesn’t save
        demo chats.
      </p>
      <section>
        <Browser
          key={slug}
          repo={{
            id: slug,
            owner,
            name,
            github_url: "https://github.com/" + repo,
            default_branch: "Pinned snapshot",
          }}
          progress={{ status: "READY", commit_sha: sha, total_chunks: count }}
        />
      </section>
    </main>
  );
}
