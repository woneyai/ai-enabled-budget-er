"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { Landing } from "@/components/Landing";
import { api, hasSession } from "@/lib/api";

export default function Home() {
  const router = useRouter();
  useEffect(() => {
    if (hasSession()) router.replace("/dashboard");
    else if (document.visibilityState === "visible") {
      // One public configuration read during a visit. Login shares it while it is pending.
      void api.listOAuthProviders().catch(() => undefined);
    }
  }, [router]);

  return <Landing />;
}
