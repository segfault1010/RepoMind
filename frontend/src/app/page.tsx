"use client";

import { Welcome } from "./account";
import Home from "./workspace";

export default function Page() {
  // Keep private sessions and the OAuth callback on the registered host.
  return process.env.NEXT_PUBLIC_GUEST_SITE === "1" ? (
    <Welcome loginUrl="https://getrepomind.pages.dev/api/v1/auth/login" />
  ) : (
    <Home />
  );
}
