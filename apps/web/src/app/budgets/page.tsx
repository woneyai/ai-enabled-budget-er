"use client";

import { PlanHeader, PlanMeter, PlanView, initialPlan } from "@/components/PlanView";
import { BudgetEditor } from "@/components/BudgetEditor";
import styles from "@/components/Plan.module.css";
import { matchesLabel, planProgress, spendingBuckets } from "@woney/api-client";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import type { BudgetDetailResponse, BudgetResponse, CategoryResponse } from "@woney/api-client";
import { BudgetsSkeleton } from "@/components/Skeleton";
import { AppShell, CategoryIcon } from "@/components/ui";
import { api } from "@/lib/api";
import { isUnauthorized, userFacingError } from "@/lib/errors";
import { formatMoney } from "@/lib/ui";

const BudgetBuilder = dynamic(() => import("@/components/BudgetBuilder").then(m => m.BudgetBuilder), {
  loading: () => <p role="status">Opening the Sankey builder…</p>,
});

export default function BudgetsPage() {
  const router = useRouter();
  const [householdId, setHouseholdId] = useState<string | null>(null);
  const [budget, setBudget] = useState<BudgetDetailResponse | null>(null);
  const [categories, setCategories] = useState<CategoryResponse[]>([]);
  const [view, change] = useState(() => initialPlan("CAD"));
  const [versions, setVersions] = useState<BudgetResponse[]>([]);
  const [editor, setEditor] = useState<"create" | "edit" | "builder" | null>(null);
  const [saved, setSaved] = useState(false);
  const currency = view.currency;
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [readFailed, setReadFailed] = useState(false);
  const [ready, setReady] = useState(false);
  const selection = useRef("");
  const version = useRef(0);

  const load = useCallback(async () => {
    const current = ++version.current;
    setReady(false);
    setError("");
    try {
      const households = await api.listHouseholds();
      const hid = households[0]?.id;
      if (!hid) throw new Error("No household");
      const [budgets, cats] = await Promise.all([api.listBudgets(hid), api.listCategories(hid)]);
      const list = budgets.filter(b => b.currency === currency).reverse();
      const match = list.find(b => b.id === selection.current) ?? list[0];
      const detail = match ? await api.getBudget(match.id) : null;
      if (version.current !== current) return;
      if (detail && (detail.currency !== currency || detail.household_id !== hid)) throw new Error("Wrong budget");
      setReadFailed(false);
      setHouseholdId(hid);
      setCategories(cats);
      setVersions(list);
      setBudget(detail);
      selection.current = detail?.id ?? "";
    } catch (err) {
      if (version.current !== current) return;
      setReadFailed(true);
      if (isUnauthorized(err)) router.replace("/login");
      else setError(userFacingError(err, "Could not refresh your budgets."));
    } finally {
      if (version.current === current) setReady(true);
    }
  }, [currency, router]);

  useEffect(() => {
    void load();
    return () => { version.current++; };
  }, [load]);

  async function choose(id: string) {
    const current = ++version.current;
    setReady(false);
    setSaved(false);
    setError("");
    selection.current = id;
    change(initialPlan(currency));
    try {
      const detail = await api.getBudget(id);
      if (current !== version.current) return;
      if (detail.currency !== currency || detail.household_id !== householdId || detail.id !== id) {
        throw new Error("Wrong budget");
      }
      setBudget(detail);
    } catch (err) {
      if (current !== version.current) return;
      setReadFailed(true);
      if (isUnauthorized(err)) router.replace("/login");
      else setError(userFacingError(err, "Could not load this budget."));
    } finally {
      if (current === version.current) setReady(true);
    }
  }

  async function propose() {
    if (!householdId || busy) return;
    setBusy(true);
    setSaved(false);
    setError("");
    try {
      const created = await api.createBudget(householdId, {
        propose: true, currency, name: "Suggested budget",
      });
      setVersions(prev => [created, ...prev]);
      await choose(created.id);
    } catch (err) {
      setReadFailed(true);
      setError(userFacingError(err, "We couldn’t confirm the save. Refresh to check your budgets."));
    } finally {
      setBusy(false);
    }
  }

  function close(result?: BudgetDetailResponse, refresh?: boolean) {
    setEditor(null);
    if (refresh) void load();
    if (!result) return;
    selection.current = result.id;
    setBudget(result);
    setVersions(prev => prev.some(b => b.id === result.id)
      ? prev.map(b => b.id === result.id ? result : b) : [result, ...prev]);
    setSaved(true);
    setError("");
    change(initialPlan(currency));
  }

  function switchCurrency(code: string) {
    setSaved(false);
    setBudget(null);
    setVersions([]);
    selection.current = "";
    change(initialPlan(code));
  }

  const catNames = Object.fromEntries(spendingBuckets(categories, budget).map(c => [c.id, c.name]));
  const locked = busy || !ready || readFailed || !householdId || !categories.length || !!editor;
  const planned = budget?.planned_amount == null ? undefined : Math.round(Number(budget.planned_amount) * 100);
  const list = (budget?.categories ?? []).filter(c =>
    (matchesLabel(catNames[c.category_id] || "Category", view.query) ||
      budget?.allocations?.some(a => a.category_id === c.category_id && matchesLabel(a.label, view.query))) &&
    (!view.status || Number(c.remaining) < 0),
  );
  if (view.sort === "largest") list.sort((a, b) => +b.target - +a.target);
  const groups = list.map(c => ({ name: catNames[c.category_id] || "Category", amount: c.target, currency }));
  const sum = (key: "target" | "actual") => list.reduce((acc, c) => acc + Math.round(Number(c[key]) * 100), 0);

  return (
    <AppShell householdId={householdId} onRefresh={editor || busy ? undefined : load}>
      <PlanHeader>
        <div className="page-actions">
          {budget && <button type="button" className="btn btn-ghost" aria-haspopup="dialog" disabled={locked}
            onClick={() => { setSaved(false); setEditor("edit"); }}>Edit budget</button>}
          <button type="button" className="btn btn-primary" disabled={locked} aria-haspopup="dialog"
            onClick={() => { setSaved(false); setEditor("create"); }}>Create budget</button>
        </div>
      </PlanHeader>
      <div className={styles.controls}>
        {versions.length > 0 && (
          <select aria-label="View budget" value={selection.current} disabled={locked}
            onChange={e => void choose(e.target.value)}>
            {versions.map((b, i) => (
              <option key={b.id} value={b.id}>{b.name}
                {versions.some(other => b.id !== other.id && b.name === other.name) ? " · " + (versions.length - i) : ""}
              </option>
            ))}
          </select>
        )}
        <select aria-label="Budget currency" value={currency} disabled={busy || !ready || !!editor}
          onChange={e => switchCurrency(e.target.value)}>
          <option>CAD</option><option>USD</option>
        </select>
        <button type="button" className="btn btn-ghost" aria-haspopup="dialog" disabled={locked}
          onClick={() => { setSaved(false); setEditor("builder"); }}>Sankey builder</button>
      </div>
      {editor === "builder" && householdId && <BudgetBuilder budget={budget} householdId={householdId}
        currency={currency} names={catNames} close={close} />}
      {(editor === "create" || editor === "edit") && householdId && (
        <BudgetEditor budget={editor === "edit" ? budget : null} householdId={householdId}
          categories={categories} currency={currency} close={close} />
      )}
      {saved && <p role="status">Monthly budget saved.</p>}
      {error && <p role="alert" className="error">{error} <button className="btn btn-ghost"
        onClick={load}>Refresh</button></p>}
      {!ready ? <BudgetsSkeleton /> : readFailed ? null : (
        <>
          {!budget || !budget.categories.length ? (
            <section className="tile">
              <h2>{budget ? "No limits for this month" : "No budget yet"}</h2>
              <p className="muted">{budget ? "Edit this budget" : "Create a budget"} to choose spending buckets and set monthly limits.</p>
            </section>
          ) : (
            <>
              <PlanView view={view} change={v => {
                if (locked) return;
                if (v.currency !== currency) switchCurrency(v.currency);
                else change(v);
              }} labels={[...Object.values(catNames), ...(budget.allocations ?? []).map(a => a.label)]}
                groups={{ [currency]: groups }}
                totals={list.length ? [{ currency, target: sum("target"), current: sum("actual"), planned }] : []} />
              {!list.length ? <p className="muted">No matching buckets. Try resetting your filters.</p>
                : view.chart === "list" && (
                  <section aria-label="Monthly buckets" className="list-card">
                    {list.map(c => {
                      const name = catNames[c.category_id] ?? "Category";
                      const parts = budget.allocations?.filter(a => a.category_id === c.category_id);
                      const state = planProgress(Math.round(+c.actual * 100), Math.round(+c.target * 100));
                      return (
                        <div className={`txn-row ${styles.row}`} key={c.category_id}>
                          <CategoryIcon name={name} />
                          <div className={styles.entry}>
                            <div className={styles.line}>
                              <strong>{name}</strong>
                              <strong data-tone={state.tone}>{state.label}</strong>
                            </div>
                            <PlanMeter state={state} label={name} />
                            <div className={styles.line}>
                              <span>{formatMoney(c.actual, currency)} of {formatMoney(c.target, currency)}</span>
                              <span>{formatMoney(Math.abs(+c.remaining), currency)} {state.over ? "over" : "left"}</span>
                            </div>
                            {parts && (parts.length > 1 || (parts.length && parts[0].label !== name)) ? (
                              <small>{parts.map(a => a.label + " " + formatMoney(a.amount, currency)).join(" · ")}</small>
                            ) : null}
                          </div>
                        </div>
                      );
                    })}
                  </section>
                )}
              <p className={styles.note}>
                This month’s purchases count automatically. Credits in the same bucket reduce spending.
                Transfers and investments are excluded. Correct categories in Activity.
              </p>
            </>
          )}
          <button className="text-action" disabled={locked} onClick={propose}>
            {busy ? "Creating…" : "Propose from history · Last 90 days"}
          </button>
        </>
      )}
    </AppShell>
  );
}
