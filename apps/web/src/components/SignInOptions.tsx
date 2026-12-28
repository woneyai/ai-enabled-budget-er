"use client";

import { useEffect, useState } from "react";
import { api } from "@/lib/api";

type Options = Awaited<ReturnType<typeof api.listOAuthProviders>>;

export function useSignInOptions() {
  const [attempt, setAttempt] = useState(0);
  const [options, setOptions] = useState<Options | null>();
  useEffect(() => {
    let active = true;
    api.listOAuthProviders().then(
      result => { if (active) setOptions(result); },
      () => { if (active) setOptions(null); },
    );
    return () => { active = false; };
  }, [attempt]);

  return {
    providers: options?.providers ?? [],
    open: options ? options.email_signup_available !== false : undefined,
    loading: options === undefined,
    failed: options === null,
    retry: () => {
      setOptions(undefined);
      setAttempt(n => n + 1);
    },
  };
}

export function SignInWait({ label }: { label: string }) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setSlow(true), 5_000);
    return () => window.clearTimeout(timer);
  }, []);

  return <span role="status">{slow ? "Still connecting. This can take about a minute." : label}</span>;
}

export function SignInRetry({ retry, disabled }: { retry: () => void; disabled?: boolean }) {
  return (
    <div className="sso-row">
      <p className="muted" role="alert">Sign-in providers unavailable. Check your connection and try again.</p>
      <button type="button" className="sso-btn" onClick={retry} disabled={disabled}>Retry sign-in options</button>
    </div>
  );
}
