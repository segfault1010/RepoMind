import "./globals.css";
import type { ReactNode } from "react";

export const metadata = { title: "RepoMind · Local workspace" };

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
