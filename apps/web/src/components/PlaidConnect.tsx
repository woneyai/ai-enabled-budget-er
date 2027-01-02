"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { usePlaidLink } from "react-plaid-link";
import { ApiError, type ConnectionResponse } from "@woney/api-client";
import { OtpInput } from "./OtpInput";
import { rememberConnection } from "@/lib/afterSignIn";
import { api } from "@/lib/api";
import { getApiDetail, isUnauthorized, userFacingError } from "@/lib/errors";

export const plaidResumeKey = "woney.plaid.resume";

export type PlaidReturn = {
  attemptId: string;
  receivedRedirectUri: string;
};

type Props = {
  resume?: PlaidReturn;
  householdId: string;
  reconnectId: string | null;
  sandbox: boolean;
  onBusy: (busy: boolean) => void;
};

type Failure = { message: string; review?: boolean };

function failureFor(err: unknown, submitted: boolean): Failure {
  switch (getApiDetail(err, "")) {
    case "plaid_setup":
      return { message: "Plaid setup is incomplete. Try again once the connection settings are updated." };
    case "plaid_unavailable":
      return { message: "Plaid is temporarily unavailable. Please try again in a few minutes." };
    case "plaid_duplicate":
      return { message: "This bank is already linked. Refresh it in Account.", review: true };
    case "plaid_limit":
      return { message: "You’ve reached the limit for new bank connections. You can still manage your linked banks or upload a statement.", review: true };
    case "plaid_incompatible":
      return { message: "This bank can’t share transactions with Woney. Choose another bank or upload a statement." };
    case "plaid_expired":
      return { message: "Your Plaid session expired. Start again to get a fresh link." };
    default:
      return submitted
        ? { message: "We couldn’t confirm the result. Check your linked banks before trying again.", review: true }
        : { message: userFacingError(err, "Couldn’t start Plaid. Please try again.") };
  }
}

export function PlaidConnect(props: Props) {
  const [attempt, setAttempt] = useState(0);
  // A retry owns a new token and a new Link handler. The hook disposes the old one.
  return <PlaidAttempt key={attempt} {...props} retry={() => setAttempt((n) => n + 1)} />;
}

type AttemptProps = Props & { retry: () => void };
type Prepared = { token: string; id?: string };

function useBankSignIn() {
  const router = useRouter();
  return () => {
    rememberConnection("plaid");
    router.replace("/login");
  };
}

function BankVerification({ enroll, retry, onBusy }: {
  enroll: boolean; retry: () => void; onBusy: Props["onBusy"];
}) {
  const signIn = useBankSignIn();
  const [setup, setSetup] = useState(enroll);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [entry, setEntry] = useState(0);
  if (setup) return <>
    <p>Set up an authenticator app in Account security, then come back to link your bank.</p>
    <Link href="/account#security" className="btn btn-primary">Set up an authenticator</Link>
  </>;

  async function verify() {
    if (busy || code.length !== 6) return;
    setBusy(true);
    onBusy(true);
    setError("");
    try {
      await api.verifyBankMfa(code);
      retry();
    } catch (err) {
      if (isUnauthorized(err)) return signIn();
      const detail = getApiDetail(err);
      if (detail === "bank_totp_required") return setSetup(true);
      setError(err instanceof ApiError && err.status === 429
        ? "Too many attempts. Wait a few minutes before trying again."
        : detail === "bank_code_invalid"
          ? "That code is invalid or already used. Try the next code from your app."
          : "We couldn’t verify your code. Try again in a moment.");
      setCode("");
      setEntry((n) => n + 1);
    } finally {
      onBusy(false);
      setBusy(false);
    }
  }

  return (
    <form method="post" onSubmit={(event) => { event.preventDefault(); void verify(); }}
      style={{ display: "grid", gap: 16, maxWidth: 400 }}>
      <label htmlFor="bank-code">Enter the six-digit Woney code from your authenticator app to continue to Plaid.</label>
      <OtpInput id="bank-code" key={entry} aria-label="Authenticator code" value={code}
        onChange={setCode} autoFocus disabled={busy} errorKey={error} />
      {error && <div role="alert" className="error">{error}</div>}
      <button className="btn btn-primary" type="submit" disabled={busy || code.length !== 6}>
        {busy ? "Verifying…" : "Verify and continue"}
      </button>
    </form>
  );
}

function PlaidAttempt(props: AttemptProps) {
  const { resume, householdId, reconnectId, retry, onBusy } = props;
  const signIn = useBankSignIn();
  const [prepared, setPrepared] = useState<Prepared | null>(null);
  const [verification, setVerification] = useState<"enroll" | "verify" | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const request = useRef<ReturnType<typeof api.createPlaidLinkToken> | null>(null);
  useEffect(() => {
    let cancelled = false;
    // Keep the in-flight request across React's development effect replay.
    request.current ??= resume
      ? api.resumePlaidLink(householdId, resume.attemptId, reconnectId || undefined)
      : api.createPlaidLinkToken(householdId, reconnectId || undefined);
    request.current.then((result) => {
      if (cancelled) return;
      if (!result.link_token || Boolean(result.update_mode) !== Boolean(reconnectId)) {
        setFailure({ message: "We couldn’t prepare this bank link. Please try again." });
        return;
      }
      if (resume && result.attempt_id !== resume.attemptId) {
        setFailure({ message: "This bank link expired. Start again from your accounts." });
        return;
      }
      setPrepared({ token: result.link_token, id: result.attempt_id ?? undefined });
    }).catch((err) => {
      if (cancelled) return;
      if (isUnauthorized(err)) signIn();
      else if (getApiDetail(err) === "bank_totp_required") setVerification("enroll");
      else if (getApiDetail(err) === "bank_mfa_required") setVerification("verify");
      else setFailure(failureFor(err, false));
    });
    return () => { cancelled = true; };
  }, [householdId, reconnectId, resume]);

  if (verification) return <BankVerification enroll={verification === "enroll"} retry={retry} onBusy={onBusy} />;
  if (failure) return <div className="plaid-recovery">
    <p className="error" role="alert">{failure.message}</p>
    {failure.review ? <Link className="btn btn-primary" href="/account#connections">Review linked banks</Link>
      : resume ? <Link className="btn btn-primary" href="/connect?tab=plaid">Start a new link</Link>
      : <button type="button" className="btn btn-primary" onClick={retry}>Try again</button>}
  </div>;
  if (!prepared) return <button type="button" className="btn btn-primary" disabled>Preparing Link…</button>;
  // The SDK requests Plaid's script on mount, even when its token is null.
  return <VerifiedLink {...props} {...prepared} />;
}

function VerifiedLink({ resume, householdId, reconnectId, sandbox, onBusy, retry, token, id }: AttemptProps & Prepared) {
  const router = useRouter();
  const signIn = useBankSignIn();
  const [loaded, setLoaded] = useState(false);
  const [stalled, setStalled] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const attemptId = useRef(id);
  const resumed = useRef(false);
  const active = useRef(false);
  const phase = useRef<"idle" | "open" | "submitted">("idle");
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  async function save(create: () => Promise<ConnectionResponse>) {
    if (!active.current || phase.current === "submitted") return;
    phase.current = "submitted";
    if (attemptId.current) sessionStorage.removeItem(plaidResumeKey);
    onBusy(true);
    setSaving(true);
    setFailure(null);
    try {
      const bank = await create();
      if (!active.current) return;
      router.replace(bank.status === "active" ? "/dashboard" : "/account#connections");
    } catch (err) {
      if (!active.current) return;
      if (isUnauthorized(err)) return signIn();
      setFailure(failureFor(err, true));
      onBusy(false);
      setSaving(false);
    }
  }

  const { ready, open, error } = usePlaidLink({
    token,
    ...(token && resume ? { receivedRedirectUri: resume.receivedRedirectUri } : {}),
    onLoad: () => setLoaded(true),
    onSuccess: (publicToken, metadata) => {
      if (!active.current || phase.current !== "open") return;
      if (reconnectId) {
        // Update mode repairs the existing Item. It never exchanges a new public token.
        void save(() => api.completePlaidReauth(reconnectId, attemptId.current));
      } else if (publicToken) {
        void save(() => api.createPlaidConnection(
          householdId, publicToken, metadata?.link_session_id, attemptId.current,
          metadata?.institution?.institution_id,
        ));
      } else {
        phase.current = "idle";
        onBusy(false);
        setFailure({ message: "Plaid didn’t finish connecting. Please try again." });
      }
    },
    onExit: (err) => {
      if (!active.current || phase.current === "submitted") return;
      phase.current = "idle";
      onBusy(false);
      if (resume && !err) {
        router.replace("/account#connections");
        return;
      }
      if (err) {
        setFailure({ message: err.error_code === "INVALID_LINK_TOKEN"
          ? "Your Plaid session expired. Start again to get a fresh link."
          : "Plaid couldn’t finish connecting. Please try again." });
      }
    },
  });

  const canOpen = ready && loaded;
  function launch() {
    if (!canOpen || phase.current !== "idle") return;
    phase.current = "open";
    onBusy(true);
    try {
      // Keep only opaque references for the bank redirect. The server authenticates
      // the attempt against the current user, household, environment and update ID.
      if (attemptId.current) {
        sessionStorage.setItem(plaidResumeKey, JSON.stringify({
          householdId, reconnectId, attemptId: attemptId.current, sandbox,
        }));
      }
      open();
    } catch {
      phase.current = "idle";
      onBusy(false);
      setFailure({ message: "Plaid Link couldn’t open. Check that this tab allows storage." });
    }
  }
  useEffect(() => {
    if (resume && canOpen && !resumed.current) {
      resumed.current = true;
      launch();
    }
  }, [resume, canOpen]);

  useEffect(() => {
    if (!token || canOpen || failure || saving) return;
    const timer = setTimeout(() => setStalled(true), 20_000);
    return () => clearTimeout(timer);
  }, [token, canOpen, failure, saving]);

  const reload = Boolean(error || (stalled && !canOpen));
  return (
    <>
      <p className="sub">
        {sandbox ? "Test mode. Use only Plaid test credentials." : "Select your bank and authorize access in Plaid."}
      </p>
      {saving ? (
        <p role="status" className="sub">Connecting your bank and checking for transactions…</p>
      ) : failure || reload ? (
        <div className="plaid-recovery">
          <p className="error" role="alert">
            {failure?.message ?? "Couldn’t load Plaid Link. Check your connection and reload this page."}
          </p>
          {resume && !failure?.review ? (
            <Link className="btn btn-primary" href="/connect?tab=plaid">Start a new link</Link>
          ) : failure?.review ? (
            <Link className="btn btn-primary" href="/account#connections">Review linked banks</Link>
          ) : (
            <button type="button" className="btn btn-primary" onClick={reload ? () => window.location.reload() : retry}>
              {reload ? "Reload page" : "Try again"}
            </button>
          )}
        </div>
      ) : (
        <button
          type="button"
          className="btn btn-primary"
          disabled={!canOpen}
          onClick={launch}
        >
          {!canOpen ? "Preparing Link…" : reconnectId ? "Reconnect with Plaid" : "Open Plaid Link"}
        </button>
      )}
      {sandbox && !resume && !reconnectId && !saving && phase.current !== "submitted" && (
        <div className="plaid-sandbox">
          <div>
            <strong>Tartan-Dominion Bank of Canada</strong>
            <p className="sub">Add sample accounts and transactions without signing in.</p>
          </div>
          <button type="button" className="btn btn-ghost" onClick={() => {
            if (phase.current === "idle") void save(() => api.createPlaidSandboxConnection(householdId));
          }}>
            Add test bank
          </button>
        </div>
      )}
    </>
  );
}
