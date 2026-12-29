"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";
import { isMfaChallenge } from "@woney/api-client";
import { AuthBrand } from "@/components/AuthBrand";
import { AuthAlert, FadeIn } from "@/components/MotionEnter";
import { SsoButtons } from "@/components/SsoButtons";
import { SignInRetry, useSignInOptions } from "@/components/SignInOptions";
import { afterSignIn } from "@/lib/afterSignIn";
import { api } from "@/lib/api";
import { kickoffBankSync } from "@/lib/bankSync";
import { authErrorMessage, sanitizeUserMessage } from "@/lib/errors";
import { mfaChallengeHref } from "@/lib/mfaChallenge";
import styles from "@/components/SignIn.module.css";

function LoginInner() {
  const router = useRouter();
  const params = useSearchParams();
  const via = params.get("mobile");
  const mobile = via === "google" || via === "apple";
  const signup = params.get("intent") === "signup";
  const { open, providers, loading: ssoLoading, failed, retry } = useSignInOptions();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const fromQuery = params.get("error")?.trim();
    if (!fromQuery) return;
    setError(sanitizeUserMessage(fromQuery, "Something went wrong. Please try again."));
    try {
      window.history.replaceState({}, "", "/login");
    } catch {
      /* ignore */
    }
  }, [params]);

  async function submitLogin(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setError(null);
    setBusy(true);
    try {
      const result = await api.login(email.trim(), password);
      if (isMfaChallenge(result)) {
        router.replace(mfaChallengeHref(result));
      } else {
        kickoffBankSync();
        router.replace(afterSignIn());
      }
    } catch (err) {
      setError(authErrorMessage(err, "Invalid email or password."));
    } finally {
      setBusy(false);
    }
  }

  if (mobile) {
    const matching = providers.filter(p => p.id === via && p.enabled && (p.auth_url || (p.id === "google" && p.client_id)));
    const closed = signup && open === false;
    return (
      <main className="auth">
        <div className="auth-shell">
          <AuthBrand headline="Finish on your phone." lede="Use this page only if you started sign-in from Woney on your phone." />
          <section className="auth-panel">
            <FadeIn y={10} className="auth-card">
              <h1>Sign in to the app</h1>
              {failed ? <SignInRetry retry={retry} /> : closed || (!ssoLoading && !matching.length) ? (
                <p role="alert" className="sub">
                  {closed ? "New registrations are paused during the private beta."
                    : "This sign-in method is unavailable. Return to the app and sign in with email."}
                </p>
              ) : (
                <>
                  <p className="sub">Continue here, then enter the pairing code in the Woney app on your own phone.</p>
                  <SsoButtons providers={matching} intent={signup ? "signup" : "login"} loading={ssoLoading}
                    autoStart={params.get("start") === "1" ? via : undefined} mobile />
                </>
              )}
              <p className="alt"><Link href="/login">Sign in on the web instead</Link></p>
            </FadeIn>
          </section>
        </div>
      </main>
    );
  }

  return (
    <main className="auth">
      <div className="auth-shell">
        <AuthBrand
          headline="Your money, in clear view."
          lede="Review recent spending and check in on your goals."
        />
        <section className="auth-panel">
          <FadeIn y={10} className="auth-card">
            <h1>Welcome back</h1>
            <p className="sub" id="sign-in-note">{open === false
              ? "Private beta · Existing accounts only"
              : "Sign in to your Woney account"}</p>
            {failed ? <SignInRetry retry={retry} disabled={busy} /> :
              <SsoButtons providers={providers} intent="login" loading={ssoLoading} disabled={busy} />}
            <form onSubmit={submitLogin}>
              <div className="field">
                <label htmlFor="email">Email</label>
                <input
                  id="email"
                  name="username"
                  type="email"
                  autoComplete="username"
                  autoCapitalize="none"
                  spellCheck={false}
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  required
                />
              </div>
              <div className="field">
                <label htmlFor="password">Password</label>
                <input
                  id="password"
                  type="password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                />
              </div>
              <AuthAlert message={error} />
              <button className="btn btn-primary btn-block" disabled={busy}>
                {busy ? "Signing in…" : "Sign in"}
              </button>
            </form>
            <div className={styles.actions}>
              <Link href="/forgot-password">Forgot password?</Link>
              {open === true ? <Link href="/register">Create account</Link> :
                <button type="button" disabled aria-describedby="sign-in-note">Create account</button>}
            </div>
          </FadeIn>
        </section>
      </div>
    </main>
  );
}

export default function LoginPage() {
  return (
    <Suspense fallback={<main className="auth" />}>
      <LoginInner />
    </Suspense>
  );
}
