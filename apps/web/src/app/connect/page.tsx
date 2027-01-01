"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { DocumentUpload } from "@/components/DocumentUpload";
import FlinksConnect from "@/components/FlinksConnect";
import { PlaidConnect } from "@/components/PlaidConnect";
import { canLinkBank, type BankStatus, type HouseholdResponse } from "@woney/api-client";
import { BankConsent } from "./BankConsent";
import { mobileDestination, wrongBankTarget } from "@/lib/bankTarget";
import { BankDestination } from "@/components/BankDestination";
import { AnimatedToast } from "@/components/AnimatedToast";
import { Segmented } from "@/components/Segmented";
import { ConnectCardSkeleton } from "@/components/Skeleton";
import { AppShell } from "@/components/ui";
import { rememberConnection } from "@/lib/afterSignIn";
import { api, hasSession } from "@/lib/api";
import { isUnauthorized, userFacingError } from "@/lib/errors";

const EASE = [0.22, 1, 0.36, 1] as const;

type Tab = "flinks" | "plaid" | "brokerages" | "csv" | "demo";
type Status = "idle" | "syncing" | "error";
function ConnectInner() {
  const router = useRouter();
  const params = useSearchParams();
  const reduceMotion = useReducedMotion();
  const requested = params.get("household");
  const [household, setHousehold] = useState<HouseholdResponse>();
  const [destination, setDestination] = useState<HouseholdResponse>();
  const householdId = household?.id;
  const [attempt, setAttempt] = useState(0);
  const [banks, setBanks] = useState<BankStatus>();
  const beta = banks?.private_beta === true;
  const [personal, setPersonal] = useState(false);
  const plaid = canLinkBank(banks, "plaid") && (!personal || banks?.plaid_mode === "live");
  const flinks = canLinkBank(banks, "flinks") && (!personal || banks?.flinks_mode === "live");
  const available = plaid || flinks;
  const sampleOnly = banks?.statements_enabled === false;
  const [methodBusy, setMethodBusy] = useState(false);
  const reconnectId = params.get("reconnect");
  const snaptradeReturn = params.get("snaptrade");
  const snaptradeConnectionId = params.get("connection_id") || params.get("authorization_id");
  const snapStatus = params.get("status");
  const [tab, setTab] = useState<Tab>(
    snaptradeReturn || snaptradeConnectionId
      ? "brokerages"
      : params.get("tab") === "flinks"
        ? "flinks"
        : params.get("tab") === "documents"
          ? "csv"
          : !reconnectId && ["csv", "brokerages", "demo"].includes(params.get("tab") ?? "")
            ? (params.get("tab") as Tab)
            : "plaid",
  );
  const [status, setStatus] = useState<Status>("idle");
  const [error, setError] = useState<string | null>(null);
  const [mfaEnabled, setMfaEnabled] = useState<boolean | null>(null);
  const submitted = useRef(false);
  const snaptradeDone = useRef(false);

  useEffect(() => {
    if (householdId) return;
    let current = true;
    function signIn() {
      rememberConnection(tab);
      router.replace("/login");
    }
    if (!hasSession()) {
      signIn();
      return;
    }
    api
      .listHouseholds()
      .then(async (list) => {
        if (!current) return;
        const mobile = await mobileDestination(list);
        if (!current) return;
        if (mobile === null || (mobile && requested && mobile.id !== requested)) {
          setError(wrongBankTarget);
          return;
        }
        const choice = mobile ?? (requested ? list.find((h) => h.id === requested) : list[0]);
        if (!choice) {
          setError("This household is unavailable. Open your dashboard to choose another account.");
          return;
        }
        if (choice.id !== list[0]?.id) setDestination(choice);
        else setHousehold(choice);
      })
      .catch((err) => {
        if (!current) return;
        if (isUnauthorized(err)) signIn();
        else setError(userFacingError(err, "Could not load your household."));
      });
    return () => {
      current = false;
    };
  }, [householdId, requested, attempt, router, tab]);

  useEffect(() => {
    if (!householdId) return;
    let cancelled = false;
    setStatus("idle");
    setError(null);
    (async () => {
      try {
        const [me, health, connections] = await Promise.all([
          api.me(), api.getBankStatus(), api.listConnections(householdId).catch(() => []),
        ]);
        if (cancelled) return;
        const isPersonal = connections.some(c => c.bank_mode === "live");
        setPersonal(isPersonal);
        setBanks(health);
        if (health.private_beta && isPersonal) {
          const live = (p: "plaid" | "flinks") =>
            canLinkBank(health, p) && (p === "plaid" ? health.plaid_mode : health.flinks_mode) === "live";
          if ((tab !== "plaid" && tab !== "flinks") || !live(tab)) {
            if (!reconnectId && (live("plaid") || live("flinks"))) {
              setTab(live("plaid") ? "plaid" : "flinks");
            } else {
              router.replace("/account#connections");
            }
            return;
          }
        }
        if (health.private_beta && tab !== "demo" && tab !== "csv" && !canLinkBank(health, tab)) {
          const fallback = health.statements_enabled === true ? "csv" : "demo";
          setTab(!reconnectId && !params.has("tab") && canLinkBank(health, "flinks") ? "flinks" : fallback);
          return;
        }
        if (cancelled) return;
        setMfaEnabled(me.mfa_enabled);
        if (!me.mfa_enabled) {
          setStatus("idle");
          setError(null);
          return;
        }
        // Brokerage return from SnapTrade portal — complete connection.
        if (!health.private_beta && snaptradeReturn && !snaptradeConnectionId && !snaptradeDone.current) {
          snaptradeDone.current = true;
          setStatus("error");
          setError(
            snapStatus === "ABANDONED"
              ? "Connection cancelled."
              : "The brokerage did not confirm a connection. Check your accounts before trying again.",
          );
          return;
        }
        if (!health.private_beta && !snaptradeDone.current && snaptradeConnectionId && tab === "brokerages") {
          if (snapStatus === "ERROR" || snapStatus === "ABANDONED") {
            setTab("brokerages");
            setStatus("error");
            setError(
              snapStatus === "ABANDONED"
                ? "Brokerage connection was cancelled."
                : "Brokerage connection failed. Please try again.",
            );
            return;
          }
          snaptradeDone.current = true;
          setTab("brokerages");
          setStatus("syncing");
          await api.completeSnapTradeConnection(householdId, snaptradeConnectionId);
          if (!cancelled) router.replace("/dashboard");
          return;
        }

      } catch (err) {
        if (!cancelled) {
          if (isUnauthorized(err)) {
            rememberConnection(tab);
            router.replace("/login");
            return;
          }
          setStatus("error");
          setError(
            snaptradeConnectionId
              ? userFacingError(err, "Could not finish brokerage connection. Please try again.")
              : userFacingError(err, "Could not start bank connection. Please try again."),
          );
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [householdId, tab, attempt, reconnectId, router, snapStatus, snaptradeConnectionId, snaptradeReturn, params]);

  const openBrokerage = useCallback(
    async (broker?: string) => {
      if (!householdId || submitted.current) return;
      submitted.current = true;
      setError(null);
      setStatus("syncing");
      try {
        const redirect = `${window.location.origin}/connect?household=${householdId}&snaptrade=return`;
        const { portal_url } = await api.createSnapTradePortal(householdId, {
          broker,
          customRedirect: redirect,
        });
        window.location.assign(portal_url);
      } catch (err) {
        submitted.current = false;
        setStatus("error");
        setError(userFacingError(err, "Could not open brokerage connection. Please try again."));
      }
    },
    [householdId],
  );

  async function onDemo() {
    if (!householdId || submitted.current) return;
    submitted.current = true;
    setStatus("syncing");
    setError(null);
    try {
      await api.createConnection(householdId, "demo-seed:scotia:180");
      router.replace("/dashboard");
    } catch (err) {
      submitted.current = false;
      setStatus("error");
      setError(userFacingError(err, "Could not load demo data. Please try again."));
    }
  }

  if (destination) return <BankDestination household={destination} />;
  if (!householdId || !household) {
    return (
      <main className="auth">
        {error ? (
          <div className="card">
            <p role="alert">{error}</p>
            <button
              className="btn btn-primary"
              onClick={() => {
                setError(null);
                setAttempt((n) => n + 1);
              }}
            >
              Try again
            </button>
            <Link href="/dashboard" className="btn btn-ghost">
              Home
            </Link>
          </div>
        ) : (
          <p role="status">Opening your household…</p>
        )}
      </main>
    );
  }

  return (
    <AppShell householdId={householdId}>
      <div className="page-header">
        <div>
          <h1>{reconnectId && canLinkBank(banks, tab) ? "Reconnect your bank" : !banks || beta ? "Add an activity" : "Link accounts"}</h1>
          <p>
            {!banks ? "Checking available methods…" : beta && !personal && banks.statements_enabled === true && (tab === "csv" || tab === "demo") ? (
              <>
                Activity added to <strong style={{ overflowWrap: "anywhere" }}>{household.name}</strong> is visible to everyone in that household.{" "}
                {!methodBusy && <Link style={{ display: "inline-block", textDecoration: "underline" }} href="/account#households">Switch or create a household</Link>}
              </>
            ) : beta && !available ? "Explore Woney with sample activity. Live bank connections are paused." : reconnectId && canLinkBank(banks, tab)
              ? "Sign in with your bank to restore your existing connection."
              : "Choose how to add accounts and transactions to your household."}
          </p>
        </div>
        <div className="page-actions">
          <button type="button" className="btn btn-ghost" disabled={methodBusy} onClick={() => router.push("/dashboard")}>
            Cancel
          </button>
        </div>
      </div>

      <div className="connect-flow">
        {banks && (!reconnectId || (beta && !canLinkBank(banks, tab))) && (
          <Segmented<Tab>
            aria-label="Connection method"
            layoutId="connect-method-pill"
            value={tab}
            onChange={(next) => {
              if (status !== "syncing" && !methodBusy && next !== tab) {
                if (reconnectId) {
                  router.replace(`/connect?tab=${next}`);
                  return;
                }
                setTab(next);
              }
            }}
            options={beta ? [
              ...(!personal ? [
                { value: "demo" as const, label: "Sample bank" },
                { value: "csv" as const, label: sampleOnly ? "Sample statement" : "Upload documents" },
              ] : []),
              ...(plaid ? [{ value: "plaid" as const, label: "Plaid" }] : []),
              ...(flinks ? [{ value: "flinks" as const, label: "Flinks" }] : []),
            ] : [
              { value: "plaid", label: "Plaid" },
              { value: "flinks", label: "Flinks" },
              { value: "brokerages", label: "Brokerages" },
              { value: "csv", label: "Upload documents" },
              { value: "demo", label: "Demo data" },
            ]}
          />
        )}

        <AnimatedToast
          message={
            status === "syncing"
              ? tab === "brokerages"
                ? "Connecting brokerage and syncing holdings…"
                : "Pulling accounts and transactions — this can take a minute…"
              : null
          }
        />
        <AnimatePresence>
          {status === "error" && error ? (
            <motion.p
              key="connect-error"
              className="error"
              role="alert"
              initial={reduceMotion ? false : { opacity: 0, y: -4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={reduceMotion ? undefined : { opacity: 0 }}
              transition={{ duration: reduceMotion ? 0 : 0.2, ease: EASE }}
            >
              {error}{" "}
              {(tab === "plaid" || tab === "flinks" || mfaEnabled === null) && (
                <button className="btn btn-ghost" onClick={() => setAttempt((n) => n + 1)}>
                  Try again
                </button>
              )}
            </motion.p>
          ) : null}
        </AnimatePresence>

        <AnimatePresence mode="wait" initial={false}>
          {tab === "plaid" ? (
            mfaEnabled === null && status === "idle" ? (
              <motion.div
                key="plaid-sk"
                initial={reduceMotion ? false : { opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                exit={reduceMotion ? undefined : { opacity: 0, y: -6 }}
                transition={{ duration: reduceMotion ? 0 : 0.22, ease: EASE }}
              >
                <ConnectCardSkeleton />
              </motion.div>
            ) : (
              <motion.section
                key="plaid"
                className="card connect-card"
                initial={reduceMotion ? false : { opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                exit={reduceMotion ? undefined : { opacity: 0, y: -6 }}
                transition={{ duration: reduceMotion ? 0 : 0.22, ease: EASE }}
              >
                {mfaEnabled === false ? (
                  <div>
                    <p className="error" style={{ marginTop: 0 }}>
                      Enable multi-factor authentication before linking a bank.
                    </p>
                    <Link href="/account#security" className="btn btn-primary">
                      Open Account security
                    </Link>
                  </div>
                ) : !banks ? (
                  <p className="sub" role="status">
                    {status === "error" ? "Plaid is unavailable." : "Checking Plaid availability…"}
                  </p>
                ) : plaid && mfaEnabled ? (
                  <BankConsent key={`${householdId}:${reconnectId}:${banks.plaid_mode}`}
                    provider="Plaid" test={banks.plaid_mode === "test"} household={household.name}>
                    <h2>Secure bank link</h2>
                    <PlaidConnect
                      householdId={householdId}
                      reconnectId={reconnectId}
                      sandbox={banks.plaid_mode === "test"}
                      onBusy={setMethodBusy}
                    />
                  </BankConsent>
                ) : (
                  <>
                    <p className="sub">Plaid is unavailable. You can still upload a statement.</p>
                    <button className="btn btn-primary" onClick={() => setTab("csv")}>
                      Upload documents
                    </button>
                  </>
                )}
              </motion.section>
            )
          ) : null}

          {tab === "brokerages" && banks && !beta ? (
            mfaEnabled === null ? (
              <motion.div
                key="broker-sk"
                initial={reduceMotion ? false : { opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                exit={reduceMotion ? undefined : { opacity: 0, y: -6 }}
                transition={{ duration: reduceMotion ? 0 : 0.22, ease: EASE }}
              >
                <ConnectCardSkeleton />
              </motion.div>
            ) : (
              <motion.section
                key="brokerages"
                className="card connect-card"
                initial={reduceMotion ? false : { opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                exit={reduceMotion ? undefined : { opacity: 0, y: -6 }}
                transition={{ duration: reduceMotion ? 0 : 0.22, ease: EASE }}
              >
                <h2>Wealthsimple &amp; Interactive Brokers</h2>
                <p className="sub">
                  Brokerage holdings sync through SnapTrade (separate from Plaid banks). Read-only — Woney
                  never places trades. Two-factor authentication is required.
                </p>
                {mfaEnabled === false ? (
                  <div>
                    <p className="error" style={{ marginTop: 0 }}>
                      Enable multi-factor authentication before linking a brokerage.
                    </p>
                    <Link href="/account#security" className="btn btn-primary">
                      Open Account security
                    </Link>
                  </div>
                ) : (
                  <div className="stack" style={{ gap: 12 }}>
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={status === "syncing"}
                      onClick={() => openBrokerage("wealthsimple")}
                    >
                      Connect Wealthsimple
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost"
                      disabled={status === "syncing"}
                      onClick={() => openBrokerage("ibkr")}
                    >
                      Connect Interactive Brokers
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost"
                      disabled={status === "syncing"}
                      onClick={() => openBrokerage()}
                    >
                      Choose another brokerage
                    </button>
                    <p className="muted" style={{ marginTop: 4, fontSize: "0.88rem" }}>
                      <strong>IBKR:</strong> In Client Portal go to Settings → Account Settings → Configure
                      Third-Party Services, create a Flex Query, then paste the Query ID and token when
                      SnapTrade asks.{" "}
                      <a
                        href="https://snaptrade.com/brokerage-integrations/ibkr-api"
                        target="_blank"
                        rel="noreferrer"
                      >
                        IBKR setup help
                      </a>
                      .
                    </p>
                  </div>
                )}
              </motion.section>
            )
          ) : null}

          {(tab === "flinks" || tab === "csv") && (
            <motion.section key={tab} className="card connect-card">
              {mfaEnabled === null ? (
                <ConnectCardSkeleton />
              ) : !mfaEnabled ? (
                <Link href="/account#security">Turn on email verification to continue</Link>
              ) : tab === "csv" ? (
                <DocumentUpload sampleOnly={sampleOnly}
                  householdId={householdId}
                  onBusy={setMethodBusy}
                  onDone={() => router.replace("/dashboard")}
                />
              ) : banks && flinks ? (
                <BankConsent key={`${householdId}:${reconnectId}:${banks.flinks_mode}`}
                  provider="Flinks" test={banks.flinks_mode === "test"} household={household.name}>
                  <FlinksConnect
                    householdId={householdId}
                    connectionId={reconnectId ?? undefined}
                    status={banks}
                    onBusy={setMethodBusy}
                    onDone={(bank) => router.replace(bank.status === "active" ? "/dashboard" : "/account#connections")}
                  />
                </BankConsent>
              ) : banks ? (
                <p className="sub">Flinks is unavailable. Choose another method.</p>
              ) : (
                status !== "error" && <p role="status">Checking Flinks availability…</p>
              )}
            </motion.section>
          )}

          {tab === "demo" ? (
            mfaEnabled === null ? (
              <motion.div
                key="demo-sk"
                initial={reduceMotion ? false : { opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                exit={reduceMotion ? undefined : { opacity: 0, y: -6 }}
                transition={{ duration: reduceMotion ? 0 : 0.22, ease: EASE }}
              >
                <ConnectCardSkeleton />
              </motion.div>
            ) : (
              <motion.section
                key="demo"
                className="card connect-card"
                initial={reduceMotion ? false : { opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                exit={reduceMotion ? undefined : { opacity: 0, y: -6 }}
                transition={{ duration: reduceMotion ? 0 : 0.22, ease: EASE }}
              >
                <h2>Six months of sample activity</h2>
                <p className="sub">
                  Explore a Canadian chequing account, savings and credit card with pay deposits, bills and everyday purchases.
                  Sample activity appears alongside your existing accounts.
                </p>
                {mfaEnabled === false ? (
                  <div>
                    <p className="error" style={{ marginTop: 0 }}>
                      Enable multi-factor authentication before loading demo data.
                    </p>
                    <Link href="/account" className="btn btn-primary">
                      Open Account security
                    </Link>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={status === "syncing"}
                    onClick={onDemo}
                  >
                    Load demo data
                  </button>
                )}
              </motion.section>
            )
          ) : null}
        </AnimatePresence>
      </div>
    </AppShell>
  );
}

function ConnectRoute() {
  // Never carry consent from another household, method or reconnect attempt.
  const params = useSearchParams();
  return <ConnectInner key={params.toString()} />;
}

export default function ConnectPage() {
  return (
    <Suspense>
      <ConnectRoute />
    </Suspense>
  );
}
