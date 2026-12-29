import Link from "next/link";
import "./style.css";
import type { ReactNode } from "react";
import { Layers3 } from "lucide-react";
export const metadata = {
  icons: { icon: "/icon.svg" },
  title: "RepoMind · Public code explorer",
};
export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <main>
          <header>
            <Link href="/">
              <Layers3 /> RepoMind
            </Link>
            <small>Public explorer</small>
          </header>
          {children}
        </main>
      </body>
    </html>
  );
}
