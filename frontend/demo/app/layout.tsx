import Link from "next/link";
import "./style.css";
import type { ReactNode } from "react";
import { Box } from "lucide-react";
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
              <Box /> RepoMind
            </Link>
            <small>PUBLIC BETA</small>
          </header>
          {children}
        </main>
      </body>
    </html>
  );
}
