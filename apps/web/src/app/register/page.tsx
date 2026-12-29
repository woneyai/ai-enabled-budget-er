"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { isMfaChallenge, passwordScore } from "@woney/api-client";
import { AuthBrand } from "@/components/AuthBrand";
import { AuthAlert, FadeIn } from "@/components/MotionEnter";
import { SsoButtons } from "@/components/SsoButtons";
import { SignInRetry, SignInWait, useSignInOptions } from "@/components/SignInOptions";
import { PasswordChecks } from "@/components/PasswordChecks";
import { afterSignIn } from "@/lib/afterSignIn";
import { api } from "@/lib/api";
import { kickoffBankSync } from "@/lib/bankSync";
import { authErrorMessage, getApiStatus } from "@/lib/errors";
import { mfaChallengeHref } from "@/lib/mfaChallenge";

function loginAccountExistsHref(message: string): string {
  const q = new URLSearchParams();
  q.set("error", message);
  return `/login?${q.toString()}`;
}

export default function RegisterPage() {
  const router = useRouter();
  const [displayName, setDisplayName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [stage, setStage] = useState<"form" | "creating" | "created">("form");
  const { open, providers, loading: ssoLoading, failed, retry } = useSignInOptions();
  const strength = useMemo(() => passwordScore(password), [password]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (stage !== "form" || open !== true) return;
    setError(null);
    if (!strength.valid) {
      setError("Complete each password requirement before continuing.");
      return;
    }
    setStage("creating");
    try {
      await api.register(email.trim(), password, displayName.trim());
    } catch (err) {
      const message = authErrorMessage(err);
      if (getApiStatus(err) === 409) {
        router.replace(loginAccountExistsHref(message));
        return;
      }
      setError(message);
      setStage("form");
      return;
    }

    // Registration is complete even if the sign-in code cannot be delivered.
    setPassword("");
    setStage("created");
    try {
      const result = await api.login(email.trim(), password);
      if (isMfaChallenge(result)) {
        router.replace(mfaChallengeHref(result, true));
        return;
      }
      kickoffBankSync();
      router.replace(afterSignIn());
    } catch (err) {
      setError(authErrorMessage(err, "We couldn't sign you in. Please try again."));
    }
  }

  return (
    <main className="auth">
      <div className="auth-shell">
        <AuthBrand
          headline="Start with clarity."
          lede="Bring your accounts together, then see how your spending fits your goals."
          footer="A clearer view of your money."
        />
        <section className="auth-panel">
          {ssoLoading ? (
            <div className="auth-card"><SignInWait label="Checking registration availability…" /></div>
          ) : open === false ? (
            <FadeIn y={10} className="auth-card">
              <h1>Private beta</h1>
              <p className="sub">New registrations are paused. If you already have a Woney account, you can still sign in.</p>
              <Link href="/login" className="btn btn-primary btn-block">Go to sign in</Link>
            </FadeIn>
          ) : stage === "created" ? (
            <FadeIn y={10} className="auth-card">
              <h1>Account created</h1>
              {error ? (
                <>
                  <AuthAlert message={error} />
                  <p className="sub">Sign in with the same email and password you just used.</p>
                  <Link href="/login" replace className="btn btn-primary btn-block">
                    Go to sign in
                  </Link>
                </>
              ) : (
                <p className="sub" role="status">Signing you in...</p>
              )}
            </FadeIn>
          ) : (
            <FadeIn y={10} className="auth-card">
              <h1>Create your account</h1>
              <p className="sub">We’ll email a six-digit code to verify your address. You can then add an authenticator app.</p>
              {failed ? <SignInRetry retry={retry} /> :
                <SsoButtons providers={providers} intent="signup" disabled={stage !== "form"} />}
              <form onSubmit={submit}>
                <div className="field">
                  <label htmlFor="name">Full name</label>
                  <input
                    id="name"
                    name="name"
                    maxLength={120}
                    autoComplete="name"
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    required
                  />
                </div>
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
                    name="new-password"
                    type="password"
                    autoComplete="new-password"
                    minLength={10}
                    aria-describedby="password-checks"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    required
                  />
                  <PasswordChecks checks={strength.checks} />
                </div>
                <button className="btn btn-primary btn-block" disabled={open !== true || stage === "creating" || !strength.valid || !displayName.trim()}>
                  {stage === "creating" ? "Creating…" : "Create account"}
                </button>
              </form>
              <AuthAlert message={error} />
              <p className="alt">
                Already have an account? <Link href="/login">Sign in</Link>
              </p>
            </FadeIn>
          )}
        </section>
      </div>
    </main>
  );
}
