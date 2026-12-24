import "./globals.css";
import type { ReactNode } from "react";

export const metadata = {
  title:
    process.env.NEXT_PUBLIC_APP_MODE === "cloud"
      ? "RepoMind · GitHub workspace"
      : "RepoMind · Local workspace",
};

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
