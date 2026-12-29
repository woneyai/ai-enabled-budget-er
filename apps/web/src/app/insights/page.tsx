"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  analyzeView, recurringPayments, spendingChanges,
  defaultView,
  type AccountResponse,
  type TransactionResponse,
  type ViewSpec,
} from "@woney/api-client";
import { CashFlowSankey } from "@/components/charts/CashFlowSankey";
import { ReportBody, ChartPicker } from "@/components/Explore";
import { InsightsSkeleton } from "@/components/Skeleton";
import { AppShell } from "@/components/ui";
import { api } from "@/lib/api";
import { isUnauthorized, userFacingError } from "@/lib/errors";
import { isInvestment, formatMoney } from "@/lib/ui";

export default function InsightsPage() {
  const router = useRouter();
  const [household, setHousehold] = useState("");
  const [rows, setRows] = useState<TransactionResponse[]>([]);
  const [accounts, setAccounts] = useState<AccountResponse[]>([]);
  const [worth, setWorth] = useState<Record<string, string | null>>({});
  const [view, change] = useState<ViewSpec>(() => defaultView());
  const [error, fail] = useState("");
  const [loading, wait] = useState(true);
  const latest = useRef(0);
  const load = useCallback(async () => {
    const seq = ++latest.current;
    wait(true);
    fail("");
    try {
      const hid = (await api.listHouseholds())[0]?.id;
      if (!hid) throw new Error();
      const [activity, list, nw] = await Promise.all([
        api.listAllTransactions(hid),
        api.listAccounts(hid, true),
        api.getNetWorth(hid),
      ]);
      if (seq !== latest.current) return;
      const cash = list.filter((a) => !isInvestment(a));
      const ids = new Set(cash.map((a) => a.id));
      setHousehold(hid);
      setAccounts(cash);
      setRows(activity.filter((t) => ids.has(t.account_id)));
      setWorth(nw.totals);
    } catch (err) {
      if (seq !== latest.current) return;
      if (isUnauthorized(err)) router.replace("/login");
      else fail(userFacingError(err, "Couldn’t load complete activity."));
    } finally {
      if (seq === latest.current) wait(false);
    }
  }, [router]);
  useEffect(() => {
    const p = new URLSearchParams(window.location.search);
    const code = p.get("currency");
    change({
      ...defaultView(code && /^[A-Z]{3}$/.test(code) && code !== "XXX" ? code : "CAD"),
      chart: p.get("view") === "sankey" ? "sankey" : "line",
    });
    void load();
    return () => {
      latest.current++;
    };
  }, [load]);
  const data = useMemo(
    () => analyzeView(rows, view), [rows, view],
  );
  const comparisons = useMemo(() => spendingChanges(rows, view.currency, view.from, view.to), [rows, view.currency, view.from, view.to]);
  const recurring = useMemo(() => recurringPayments(rows, view.currency, view.to || defaultView().to), [rows, view.currency, view.to]);
  const currencies = Array.from(new Set(["CAD", "USD", view.currency, ...accounts.map(a => a.currency)])).filter(c => c !== "XXX");
  const money = (n: number) => formatMoney(n, view.currency);
  const signed = (n: number) => (n > 0 ? "+" : "") + money(n);
  const simpleDays = [7, 30, 90, 365].find((days) => {
    const v = defaultView(view.currency, days);
    return (
      !view.query &&
      !view.exclude &&
      !view.compare &&
      !view.min &&
      !view.max &&
      view.group === "category" &&
      view.direction === "all" &&
      view.day === "all" &&
      view.from === v.from &&
      view.to === v.to
    );
  });
  return (
    <AppShell householdId={household} onRefresh={load}>
      <div className="page-header">
        <div>
          <h1>Insights</h1>
          <p>Track spending changes and spot regular payments.</p>
        </div>
        <div className="chart-picker" role="group" aria-label="Period">
          {[7, 30, 90, 365, 0].map((n) => {
            const period = defaultView(view.currency, n);
            return (
              <button
                type="button"
                key={n}
                aria-pressed={view.from === period.from && view.to === period.to}
                onClick={() => change({ ...view, from: period.from, to: period.to })}
              >
                {n === 365 ? "1y" : n ? n + "d" : "All"}
              </button>
            );
          })}
        </div>
      </div>
      {error ? (
        <p role="alert" className="error">
          {error}{" "}
          <button className="btn btn-ghost" onClick={load}>
            Try again
          </button>
        </p>
      ) : loading ? (
        <InsightsSkeleton />
      ) : (
        <>
          <div className="choice-row insight-select">
            <select value={view.currency} aria-label="Report currency" onChange={e => change({...view, currency:e.target.value})}>
              {currencies.map(code => <option key={code}>{code}</option>)}
            </select>
            <span className="scope-line">{view.from ? view.from + " – " + view.to : "All available dates"}</span>
          </div>
          <div className="insight-panels">
            <section className="tile insight-change">
              <h2>What changed</h2>
              {comparisons ? <>
                <strong>{money(comparisons.current)} spent</strong>
                {comparisons.comparable ? <>
                  <p>{signed(comparisons.change)} vs. the previous period</p>
                  {comparisons.changes.slice(0, 4).map(c =>
                    <div className="comparison" key={c.name}>
                      <span>{c.name}<small>{money(c.past)} → {money(c.current)}</small></span>
                      <b className={c.change > 0 ? "loss" : "gain"}>{signed(c.change)}</b>
                    </div>)}
                  {!comparisons.changes.length && <p>Category totals held steady.</p>}
                </> : <p>Activity in both periods is needed to compare spending.</p>}
              </> : <p>Pick a period to compare it with the same number of days before it.</p>}
              <small>Recorded debits, excluding tagged transfers, card payments and investments. Gaps in imported records affect comparisons.</small>
            </section>
            <section className="tile">
              <h2>Possible recurring payments</h2>
              {recurring.slice(0, 4).map(r => <div className="comparison" key={r.id}>
                <span>{r.name}<small>{r.interval} · Last paid {r.date}</small></span>
                <b>{money(r.amount)}{r.previous !== r.amount && <small>Was {money(r.previous)}</small>}</b>
              </div>)}
              {!recurring.length && <p>No recent weekly or monthly pattern found.</p>}
              <small>Based on three regularly spaced payments to the same merchant from one account in the past 120 days.</small>
            </section>
          </div>
          <div className="page-header">
            <div><h2>Cash flow</h2><p>Includes transfers and excludes investments.</p></div>
            <ChartPicker view={view} change={change} kinds={["line", "sankey"]} />
          </div>
          <div className="tile report-paper">
            <ReportBody
              view={view}
              data={data}
              graph={
                view.chart === "sankey" && simpleDays ? (
                  <CashFlowSankey
                    key={household + simpleDays + view.currency}
                    householdId={household}
                    days={simpleDays}
                    currency={view.currency}
                  />
                ) : null
              }
            />
          </div>
          <p className="scope-line">
            Current net worth across visible accounts ·{" "}
            {formatMoney(worth[view.currency] ?? null, view.currency)}
          </p>
        </>
      )}
    </AppShell>
  );
}
