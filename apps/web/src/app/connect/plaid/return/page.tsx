"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { canLinkBank } from "@woney/api-client";
import { PlaidConnect, plaidResumeKey, type PlaidReturn } from "@/components/PlaidConnect";
import { api, hasSession } from "@/lib/api";
import { isUnauthorized } from "@/lib/errors";

type ReturnState = {
  householdId: string;
  reconnectId: string | null;
  sandbox: boolean;
  resume: PlaidReturn;
};

const expired = "This bank link has expired or belongs to another tab. Start again from your accounts.";

export default function PlaidReturnPage() {
  const [attempt, setAttempt] = useState<ReturnState>();
  const [problem, setProblem] = useState<string>();
  const [signIn, setSignIn] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    async function restore() {
      const url = new URL(window.location.href);
      const state = url.searchParams.getAll("oauth_state_id");
      if (!hasSession()) {
        setSignIn(true);
        setProblem("Sign in again before connecting your bank.");
        return;
      }
      const pending = JSON.parse(sessionStorage.getItem(plaidResumeKey) || "null");
      if (state.length !== 1 || !state[0] || !pending?.attemptId || !pending.householdId) {
        setProblem(expired);
        return;
      }
      const [health, households] = await Promise.all([api.getBankStatus(), api.listHouseholds()]);
      if (!active) return;
      if (!canLinkBank(health, "plaid") || pending.sandbox !== (health.plaid_mode === "test")) {
        setProblem("Bank linking is currently unavailable. You can review existing accounts.");
      } else if (households[0]?.id !== pending.householdId) {
        setProblem("Return to the Woney household you started with and connect again.");
      } else {
        setAttempt({
          householdId: pending.householdId,
          reconnectId: pending.reconnectId,
          sandbox: pending.sandbox,
          resume: { attemptId: pending.attemptId, receivedRedirectUri: url.href },
        });
      }
    }
    restore().catch((err) => {
      if (!active) return;
      setSignIn(isUnauthorized(err));
      setProblem(isUnauthorized(err) ? "Sign in again before connecting your bank." : expired);
    });
    return () => { active = false; };
  }, []);

  return (
    <main className="auth">
      <section className="card connect-card">
        <h1>Finish connecting your bank</h1>
        {attempt ? (
          <PlaidConnect {...attempt} onBusy={setBusy} />
        ) : problem ? (
          <p className="error" role="alert">{problem}</p>
        ) : (
          <p className="sub" role="status">Checking your secure connection…</p>
        )}
        {!busy && (
          <Link className="btn btn-ghost" href={signIn ? "/login" : "/account#connections"}>
            {signIn ? "Sign in" : "Back to accounts"}
          </Link>
        )}
      </section>
    </main>
  );
}
