"use client";

import { useEffect, useRef, useState } from "react";
import { isMfaChallenge } from "@woney/api-client";
import { AuthBrand } from "@/components/AuthBrand";
import { FadeIn } from "@/components/MotionEnter";
import { SignInWait } from "@/components/SignInOptions";
import { api } from "@/lib/api";
import { afterSignIn } from "@/lib/afterSignIn";
import { authErrorMessage, getApiStatus } from "@/lib/errors";
import { mfaChallengeHref } from "@/lib/mfaChallenge";

type Identity = {
  initialize: (config: {
    client_id: string; nonce: string; ux_mode: "popup"; use_fedcm_for_button: boolean;
    callback: (response: { credential?: string }) => void;
  }) => void;
  renderButton: (target: HTMLElement, config: {
    type: "standard"; shape: "pill"; text: "continue_with"; size: "large"; width: number;
    click_listener: () => void;
  }) => void;
  prompt: (notify: (notice: { isSkippedMoment?: () => boolean }) => void) => void;
};

type Phase = "loading" | "ready" | "choosing" | "help" | "verifying" | "failed" | "closed";

// This document is loaded by full navigation so the GIS script never shares
// a document with the password, authenticator or pairing code.
export default function GooglePage() {
  const button = useRef<HTMLDivElement>(null);
  const [error, setError] = useState("");
  const proceed = useRef<(() => void) | null>(null);
  const [phase, setPhase] = useState<Phase>("loading");
  const [mobileBack, setMobileBack] = useState("");

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const intent = params.get("intent") === "signup" ? "signup" : "login";
    const pairing = params.get("mobile") === "1";
    const promptOnLoad = params.get("prompt") === "1";
    if (pairing) setMobileBack("/login?mobile=google&intent=" + intent);
    let active = true;
    let submitted = false;
    let selected = false;
    const script = document.createElement("script");
    let timeout: number | undefined;
    let chooserTimer: number | undefined;
    let expiry: number | undefined;
    let resize: ResizeObserver | undefined;
    let choice = 0;

    function fail() {
      if (!active) return;
      setError("Google sign-in couldn’t load. Check your connection and try again.");
      setPhase("failed");
      active = false;
    }

    // Google can close or suppress its chooser without sending a credential.
    // Keep the original callback valid even if the user takes longer to choose.
    function choosing() {
      const ticket = ++choice;
      window.clearTimeout(chooserTimer);
      setPhase("choosing");
      const help = () => {
        if (active && !selected && ticket === choice) setPhase("help");
      };
      chooserTimer = window.setTimeout(help, 8_000);
      return help;
    }

    function selectAccount({ credential }: { credential?: string }) {
      if (!active || selected) return;
      if (!credential) return fail();
      selected = true;
      window.clearTimeout(chooserTimer);
      resize?.disconnect();
      // Selecting the account in Google's own chooser is the confirmation.
      // Never decode, display or persist the credential.
      void finish(credential);
    }

    async function finish(credential: string) {
      if (!active || submitted) return;
      submitted = true;
      proceed.current = null;
      window.clearTimeout(expiry);
      setPhase("verifying");
      try {
        const result = await api.loginWithGoogleIdToken(credential, intent, pairing);
        if (!active) return;
        if (isMfaChallenge(result)) {
          window.location.replace(mfaChallengeHref(result, intent === "signup", pairing));
        } else if (pairing) {
          await api.logout();
          throw new Error();
        } else {
          // Leave the isolated Google document before rendering financial data.
          window.location.replace(afterSignIn());
        }
      } catch (err) {
        if (!active) return;
        setPhase("failed");
        setError(getApiStatus(err) === 409 ? "An account already exists. Use your original sign-in method."
          : authErrorMessage(err, "Google sign-in couldn’t finish. Please try again."));
      }
    }

    async function prepare() {
      // A normal handoff already checked the provider. The one-use nonce
      // endpoint also validates the current origin and active client ID.
      const options = promptOnLoad ? null : await api.listOAuthProviders();
      if (!active) return;
      if (intent === "signup" && options && options.email_signup_available !== true) {
        setPhase("closed");
        setError("New registrations are paused during the private beta.");
        return;
      }
      const google = options?.providers.find(p => p.id === "google" && p.enabled);
      if (options && !google?.client_id) return fail();
      const challenge = api.googleSignInNonce();
      const sdk = new Promise<void>((resolve, reject) => {
        script.src = "https://accounts.google.com/gsi/client";
        script.async = true;
        script.onerror = () => reject(new Error());
        script.onload = () => {
          window.clearTimeout(timeout);
          resolve();
        };
        timeout = window.setTimeout(() => reject(new Error()), 20_000);
        document.head.appendChild(script);
      });
      const [current] = await Promise.all([challenge, sdk]);
      const { nonce } = current;
      if (!active || !nonce) return fail();
      const fallback = !current.client_id && !google ? await api.listOAuthProviders() : options;
      if (!active) return;
      if (intent === "signup" && (current.email_signup_available ?? fallback?.email_signup_available) !== true) {
        setPhase("closed");
        setError("New registrations are paused during the private beta.");
        return;
      }
      const clientId = current.client_id ?? fallback?.providers.find(p => p.id === "google" && p.enabled)?.client_id;
      if (!clientId?.endsWith(".apps.googleusercontent.com")) return fail();
      // The server accepts the single-use challenge for ten minutes.
      expiry = window.setTimeout(() => {
        if (!active || submitted) return;
        active = false;
        proceed.current = null;
        resize?.disconnect();
        setPhase("failed");
        setError("Your Google sign-in expired. Please try again.");
      }, 10 * 60_000);
      function showGoogle(clientId: string) {
        if (!active || !button.current) return;
        const identity = (window as Window & { google?: { accounts?: { id?: Identity } } }).google?.accounts?.id;
        if (!identity) return fail();
        try {
          identity.initialize({
            // The browser-managed chooser can reject both flows in embedded
            // browsers. Keep the standard Google window independent of One Tap.
            client_id: clientId, nonce, ux_mode: "popup", use_fedcm_for_button: false, callback: selectAccount,
          });
          const host = button.current;
          let width = 0;
          const render = () => {
            const next = Math.min(400, host.clientWidth);
            if (!active || selected || !next || next === width) return;
            width = next;
            host.replaceChildren();
            identity.renderButton(host, {
              type: "standard", shape: "pill", size: "large", text: "continue_with", width,
              click_listener: () => { if (active && !selected) choosing(); },
            });
          };
          render();
          resize = new ResizeObserver(render);
          resize.observe(host);
          // Use Google's supported alternate prompt. Never simulate a click
          // inside the account iframe or infer an identity from its text.
          proceed.current = () => {
            if (!active || selected) return;
            const help = choosing();
            try {
              identity.prompt(notice => {
                if (notice.isSkippedMoment?.()) help();
              });
            } catch {
              help();
            }
          };
          window.clearTimeout(timeout);
          setPhase("ready");
          // The supported One Tap prompt is optional. Browsers may suppress
          // it, so keep Google's standard account button usable throughout.
          if (promptOnLoad) {
            try {
              identity.prompt(() => {});
            } catch { /* The standard button remains available. */ }
          }
        } catch {
          fail();
        }
      }
      showGoogle(clientId);
    }

    prepare().catch(fail);
    const cleanup = () => {
      active = false;
      window.clearTimeout(timeout);
      window.clearTimeout(chooserTimer);
      window.clearTimeout(expiry);
      resize?.disconnect();
      proceed.current = null;
      script.remove();
    };
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) window.location.reload();
    };
    window.addEventListener("pagehide", cleanup);
    window.addEventListener("pageshow", restore);
    return () => {
      cleanup();
      window.removeEventListener("pagehide", cleanup);
      window.removeEventListener("pageshow", restore);
    };
  }, []);

  return (
    <main className="auth">
      <div className="auth-shell">
        <AuthBrand headline="Your money, in clear view." lede="Review recent spending and check in on your goals." />
        <section className="auth-panel">
          <FadeIn y={10} className="auth-card google-card">
            <div className="google-flow">
              <h1>Sign in with Google</h1>
              <p className="sub">{mobileBack
                ? "Continue only if you started sign-in on your phone. You’ll get a pairing code for the Woney app."
                : "Choose the Google account you use with Woney."}</p>
              <div className="google-account" ref={button} hidden={!!error || phase === "verifying"} />
              {error && <p className="error" role="alert">{error}</p>}
              {phase === "help" && (
                <p className="muted" role="status">
                  No Google prompt? Allow pop-ups for Woney and choose your account above, or try Continue in Chrome or Safari.
                </p>
              )}
              {phase !== "closed" && phase !== "ready" && (
                <button type="button" className="btn btn-primary"
                  disabled={phase === "loading" || phase === "choosing" || phase === "verifying"}
                  onClick={() => phase === "failed" ? window.location.reload() : proceed.current?.()}>
                  {phase === "loading" ? <SignInWait label="Preparing Google sign-in…" />
                    : phase === "verifying" ? <SignInWait label="Verifying…" />
                    : phase === "choosing" ? <span role="status">Waiting for Google…</span>
                    : phase === "failed" ? "Try again" : "Continue"}
                </button>
              )}
              <a className="google-back" href={mobileBack || "/login"}>Back to sign in</a>
            </div>
          </FadeIn>
        </section>
      </div>
    </main>
  );
}
