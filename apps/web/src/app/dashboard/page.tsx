"use client";

import { CollectionView } from "@/components/CollectionView";
import { InlineReport } from "@/components/Explore";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  balanceGroups,
  type AccountResponse,
  type GoalResponse,
  type HoldingResponse,
  type TransactionResponse,
  type PeriodSummary,
} from "@woney/api-client";
import { AccountList } from "@/components/AccountList";
import { accountPreview, bankingMovement, direction, portfolioSeries } from "@woney/api-client";
import { DashboardSkeleton } from "@/components/Skeleton";
import { AppShell, CategoryIcon } from "@/components/ui";
import { api } from "@/lib/api";
import { isUnauthorized, userFacingError } from "@/lib/errors";
import { formatMoney as showMoney, isInvestment, needsSync } from "@/lib/ui";

type Overview = {
  user: string;
  household: string;
  name: string;
  accounts: AccountResponse[];
  extrasLoaded: boolean;
  goals: GoalResponse[];
  holdings: HoldingResponse[];
  activity: TransactionResponse[];
};

function CashSummary({ overview, masked }: { overview: Overview; masked: boolean }) {
  const currencies = Array.from(
    new Set(
      overview.accounts
        .filter((a) => !isInvestment(a) && a.currency && a.currency !== "XXX")
        .map((a) => a.currency),
    ),
  );
  const [selection, select] = useState("");
  const currency = currencies.includes(selection)
    ? selection
    : currencies.includes("CAD")
      ? "CAD"
      : currencies[0];
  const [result, setResult] = useState<{
    scope: AccountResponse[];
    currency: string;
    data: PeriodSummary | null;
  }>();
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!currency || masked) return;
    let current = true;
    api
      .getPeriodSummary(overview.household, 30, currency)
      .then((data) => {
        if (current) setResult({ scope: overview.accounts, currency, data: data.currency === currency ? data : null });
      })
      .catch(() => {
        if (current) setResult({ scope: overview.accounts, currency, data: null });
      });
    return () => {
      current = false;
    };
  }, [overview.accounts, overview.household, currency, masked, retry]);
  if (!currency) return null;
  const summary = result?.scope === overview.accounts && result.currency === currency ? result.data : undefined;
  const scale = Math.max(1, Number(summary?.income_total || 0), Number(summary?.spending_total || 0));
  return (
    <section>
      <h2>
        Cash flow{" "}
        <Link href={`/insights?view=sankey&currency=${encodeURIComponent(currency)}`}>Sankey diagram</Link>
      </h2>
      <div className="list-card monthly-summary">
        <div>
          <span>Last 30 days</span>
          {currencies.length > 1 && (
            <select
              aria-label="Cash flow currency"
              value={currency}
              onChange={(event) => select(event.target.value)}
            >
              {currencies.map((code) => (
                <option key={code}>{code}</option>
              ))}
            </select>
          )}
        </div>
        {masked ? (
          <p>Amounts hidden</p>
        ) : summary === undefined ? (
          <p role="status">Loading cash flow…</p>
        ) : !summary ? (
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => {
              setResult(undefined);
              setRetry((n) => n + 1);
            }}
          >
            Retry cash flow
          </button>
        ) : (
          <dl>
            <div>
              <dt>Income</dt>
              <dd>{showMoney(summary.income_total, currency)}</dd>
              <meter aria-hidden="true" value={Number(summary.income_total)} max={scale} />
            </div>
            <div className="expense">
              <dt>Spending</dt>
              <dd>{showMoney(summary.spending_total, currency)}</dd>
              <meter aria-hidden="true" value={Number(summary.spending_total)} max={scale} />
            </div>
            <div>
              <dt>Net cash flow</dt>
              <dd>{showMoney(summary.net, currency)}</dd>
            </div>
          </dl>
        )}
      </div>
    </section>
  );
}

export default function DashboardPage() {
  const router = useRouter();
  const [masked, setMasked] = useState(true);
  useEffect(() => {
    try {
      setMasked(localStorage.getItem("woney.hideAmounts") === "1");
    } catch {
      setMasked(false);
    }
  }, []);
  const formatMoney = (value: string | null, currency: string) =>
    masked ? "••••" : showMoney(value, currency);
  const version = useRef(0);
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(true);
  const load = useCallback(async () => {
    const request = ++version.current;
    setPending(true);
    setError("");
    try {
      const [me, households] = await Promise.all([api.me(), api.listHouseholds()]);
      if (request !== version.current) return;
      const household = households[0]?.id;
      setData((previous) =>
        previous?.user === me.id && previous.household === household ? previous : null,
      );
      if (!household) throw new Error("No household");
      const core = Promise.all([api.listAccounts(household, false, true), api.listTransactions(household, 10)]);
      // Let the ledger and cash report start while the optional sections are still loading.
      const extras = Promise.allSettled([api.listGoals(household), api.listHoldings(household)]);
      const [accounts, activity] = await core;
      if (request !== version.current) return;
      const visible = accounts.filter((a) => !a.hidden && a.sync_status !== "disconnected");
      const ids = new Set(visible.map((a) => a.id));
      const overview: Overview = {
        user: me.id,
        household,
        name: me.display_name.trim().split(/\s+/)[0],
        accounts: visible,
        extrasLoaded: false, goals: [], holdings: [],
        activity: activity.items.filter((t) => ids.has(t.account_id)),
      };
      setData(overview);
      const [goals, holdings] = await extras;
      if (request !== version.current) return;
      for (const result of [goals, holdings]) {
        if (result.status === "rejected" && isUnauthorized(result.reason)) throw result.reason;
      }
      if (goals.status === "rejected" || holdings.status === "rejected")
        setError("Some details are unavailable. Refresh to try again.");
      setData({
        ...overview, extrasLoaded: true,
        goals: goals.status === "fulfilled" ? goals.value.filter(g => g.status === "active") : [],
        holdings: holdings.status === "fulfilled" ? holdings.value.items.filter(h => ids.has(h.account_id)) : [],
      });
    } catch (err) {
      if (request !== version.current) return;
      if (isUnauthorized(err)) {
        setData(null);
        router.replace("/login");
      } else setError(userFacingError(err, "Could not refresh the overview."));
    } finally {
      if (request === version.current) setPending(false);
    }
  }, [router]);
  useEffect(() => {
    void load();
    return () => {
      version.current++;
    };
  }, [load]);
  const totals = balanceGroups(data?.accounts ?? []);
  const outdated = Boolean(error || data?.accounts.some(needsSync));
  const sections = [
    { label: "Banking", rows: data?.accounts.filter((a) => !isInvestment(a)) ?? [] },
    { label: "Investments", rows: data?.accounts.filter((a) => isInvestment(a)) ?? [] },
  ]
    .map((s) => ({ ...s, groups: balanceGroups(s.rows) }))
    .filter((s) => s.groups.length);
  return (
    <AppShell householdId={data?.household} onRefresh={load}>
      {error && (
        <div className="error" role="alert">
          {error}{" "}
          <button className="btn btn-ghost" onClick={load}>
            Try again
          </button>
        </div>
      )}
      {pending && !data && <DashboardSkeleton />}
      {data && (
        <>
          <div className="page-header overview-head">
            <h1>{data.name ? "Hello, " + data.name : "Overview"}</h1>
            <Link className="btn btn-primary" href="/connect">
              Add an activity
            </Link>
          </div>
          <section className="ledger" aria-label="Balances" aria-busy={pending}>
            <div>
              <div className="ledger-tools">
                <h2>
                  {totals.length === 0
                    ? data.accounts.length
                      ? "Statement activity only"
                      : "Your first account"
                    : totals.length === 1
                      ? "Total balance"
                      : "Balances by currency"}
                </h2>
                <button
                  className="mask-toggle"
                  type="button"
                  aria-label={masked ? "Show amounts" : "Hide amounts"}
                  onClick={() => {
                    try {
                      localStorage.setItem("woney.hideAmounts", masked ? "0" : "1");
                    } catch {
                      /* Tab only */
                    }
                    setMasked(!masked);
                  }}
                >
                  <svg
                    viewBox="0 0 24 24"
                    width="21"
                    height="21"
                    stroke="currentColor"
                    strokeWidth="1.7"
                    fill="none"
                    aria-hidden="true"
                  >
                    <path d="M2 12Q12 -4 22 12Q12 28 2 12Z" />
                    <circle cx="12" cy="12" r="3" />
                    {masked && <path d="M3 3l18 18" />}
                  </svg>
                </button>
              </div>
              {totals.length ? (
                <>
                  {totals.map((t) => (
                    <strong key={t.currency}>
                      {t.amount == null
                        ? (t.currency === "XXX" ? "Currency unknown" : t.currency) + " · Unavailable"
                        : formatMoney(t.amount, t.currency)}
                    </strong>
                  ))}
                  <p>
                    {outdated
                      ? "Some balances may be out of date. Refresh to check."
                      : totals.some((t) => t.amount == null)
                        ? "Refresh your accounts to check missing values."
                        : totals.length > 1
                          ? "Each currency is totalled separately."
                          : "Across visible accounts with balances."}
                  </p>
                </>
              ) : (
                <>
                  <strong>
                    {data.accounts.length ? "No balance reported" : "Start with a bank or statement"}
                  </strong>
                  <p>
                    {data.accounts.length
                      ? "A statement includes transactions only."
                      : "You can also explore Woney with demo transactions."}
                  </p>
                  <Link href={data.accounts.length ? "/transactions" : "/connect?tab=demo"}>
                    {data.accounts.length ? "Review activity" : "Explore demo options"}
                  </Link>
                </>
              )}
            </div>
          </section>
          {sections.length > 0 && (
            <div className="asset-split">
              {sections.map((s) => (
                <div key={s.label}>
                  <span>{s.label}</span>
                  {s.groups.map((t) => {
                    const banking = s.label === "Banking";
                    const latest = banking ? bankingMovement(s.rows, data.activity, t.currency) : null;
                    const series = banking || masked ? null : portfolioSeries(s.rows, data.holdings, t.currency);
                    const shift = series?.change ?? latest ?? 0;
                    return (
                      <div className="asset-day" key={t.currency}>
                        <div>
                          <b>{formatMoney(t.amount, t.currency)}</b>
                          {!masked && <small className={shift > 0 ? "gain" : shift < 0 ? "loss" : ""}>
                            {banking ? latest != null ? direction(latest) + " Last transaction · " +
                              showMoney(latest, t.currency) : "No recent transaction"
                              : !data.extrasLoaded ? "Checking prices…" : series ? series.label + " · " + series.date : "Waiting for price history"}
                          </small>}
                        </div>
                        {series && <svg viewBox="0 0 100 36" role="img"
                          className={shift < 0 ? "loss" : "gain"}
                          aria-label={`Price change of current ${t.currency} holdings through ${series.date}, ${series.label}`}>
                          <title>Current holdings at observed prices · {series.points[0].date} to {series.date}</title>
                          <path d={series.line} fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
                        </svg>}
                      </div>
                    );
                  })}
                </div>
              ))}
            </div>
          )}
          {!masked && data.accounts.length > 0 && (
            <InlineReport
              householdId={data.household}
              source={data.accounts}
              currency={data.accounts.find((a) => !isInvestment(a))?.currency}
            />
          )}
          <div className="books">
            <div>
              {data.accounts.length > 0 && (
                <section>
                  <h2>Accounts {data.accounts.length > 5 && <Link href="/accounts">Show all</Link>}</h2>
                  {data.accounts.length > 5 && totals.length > 1 && !masked &&
                    <p className="scope-line">Largest balances in each currency</p>}
                  <AccountList rows={accountPreview(data.accounts)} masked={masked} />
                </section>
              )}
              <section>
                <h2>
                  Recent activity <Link href="/transactions">View all</Link>
                </h2>
                <div className="list-card">
                  {!data.activity.length && (
                    <p className="empty-state">Your latest transactions will appear here.</p>
                  )}
                  {data.activity.map((t) => (
                    <div className="book-row" key={t.id}>
                      <CategoryIcon name={t.category_name} />
                      <span>
                        {t.display_name}
                        <small>
                          {t.date}
                          {t.needs_review ? " · Needs review" : t.category_name && " · " + t.category_name}
                        </small>
                      </span>
                      <b className={Number(t.amount) > 0 ? "positive" : ""}>
                        {formatMoney(t.amount, t.currency)}
                      </b>
                    </div>
                  ))}
                </div>
              </section>
            </div>
            <div>
              <CashSummary overview={data} masked={masked} />
              <section>
                <h2>
                  Savings goals <Link href="/goals">{data.goals.length || !data.extrasLoaded || error ? "Manage" : "Set a goal"}</Link>
                </h2>
                <CollectionView
                  items={data.goals}
                  name={(a) => a.name}
                  amount={(a) => a.current_amount}
                  masked={masked}
                >
                  {(rows) => (
                    <div className="list-card">
                      {!data.goals.length && (
                        <p className="empty-state">
                          {!data.extrasLoaded ? "Loading goals…" : error ? "Check your goals in Plan." :
                            "Choose a target and a date to see how much to save each month."}
                        </p>
                      )}
                      {rows.map((g) => (
                        <Link href="/goals" key={g.id} className="target">
                          <b>{g.name}</b>
                          {!masked && <progress aria-label={g.name} value={g.progress_pct} max={100} />}
                          <small>
                            {!masked && Math.round(g.progress_pct) + "% · "}
                            {formatMoney(g.current_amount, g.currency)} of{" "}
                            {formatMoney(g.target_amount, g.currency)}
                          </small>
                        </Link>
                      ))}
                    </div>
                  )}
                </CollectionView>
              </section>
              {data.holdings.length > 0 && (
                <section>
                  <h2>Holdings</h2>
                  <CollectionView
                    items={data.holdings}
                    name={(a) => a.symbol + " " + (a.name || "")}
                    amount={(a) => a.market_value}
                    masked={masked}
                  >
                    {(rows) => (
                      <div className="list-card">
                        {rows.map((h) => (
                          <Link key={h.id} className="book-row holding" href={"/accounts/" + h.account_id}>
                            <span>
                              {h.symbol}
                              <small>
                                {h.name || "Position"} ·{" "}
                                {masked
                                  ? "••••"
                                  : Number(h.quantity).toLocaleString("en-CA", {
                                      maximumFractionDigits: 8,
                                    })}{" "}
                                units
                              </small>
                            </span>
                            <b>{formatMoney(h.market_value, h.currency)}</b>
                          </Link>
                        ))}
                      </div>
                    )}
                  </CollectionView>
                </section>
              )}
            </div>
          </div>
        </>
      )}
    </AppShell>
  );
}
