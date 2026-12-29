"use client";

import Link from "next/link";
import {
  analyzeView,
  defaultView,
  merchantLabel,
  suggestedCategory,
  suggestionLabel,
  type ViewSpec,
} from "@woney/api-client";
import { ReportBody, ViewControls } from "@/components/Explore";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AccountResponse, CategoryResponse, TransactionResponse } from "@woney/api-client";
import { AnimatedToast } from "@/components/AnimatedToast";
import { FadeIn } from "@/components/MotionEnter";
import { TransactionsSkeleton } from "@/components/Skeleton";
import { AppShell, CategoryIcon } from "@/components/ui";
import { api } from "@/lib/api";
import { isUnauthorized, userFacingError } from "@/lib/errors";
import { formatMoney, isInvestment } from "@/lib/ui";

function CorrectionForm({
  householdId,
  transaction,
  categories,
  onDone,
}: {
  householdId: string;
  transaction: TransactionResponse;
  categories: CategoryResponse[];
  onDone: (message: string) => void;
}) {
  const suggestion = suggestedCategory(transaction);
  const [categoryId, setCategoryId] = useState(
    transaction.category_id || categories.find((c) => c.name === suggestion)?.id || "",
  );
  const [custom, editCustom] = useState("");
  const [advice, say] = useState("");
  async function suggest() {
    if (saving.current || busy) return;
    setBusy(true);
    say("");
    setError("");
    try {
      const hint = await api.suggestCategory(transaction.id);
      const match = categories.find((c) => c.id === hint.category_id);
      if (match) {
        setCategoryId(match.id);
        say(suggestionLabel(hint.source) + " · " + match.name + ". Review before saving.");
      } else say("No confident match. Pick a category or create one.");
    } catch {
      say("Suggestions are unavailable. Pick a category or create one.");
    } finally {
      setBusy(false);
    }
  }
  const [merchant, setMerchant] = useState(transaction.merchant_name ?? merchantLabel(transaction));
  const [busy, setBusy] = useState(false);

  const saving = useRef(false);
  const [error, setError] = useState("");
  async function save() {
    if (!categoryId || saving.current || busy) return;
    saving.current = true;
    setError("");
    setBusy(true);
    try {
      let id = categoryId;
      if (categoryId === "new") {
        id = (await api.createCategory(householdId, custom.trim())).id;
        setCategoryId(id);
      }
      const result = await api.correctTransaction(transaction.id, id, merchant.trim() || undefined);
      onDone(
        result.reapplied_count > 0
          ? `Saved — also fixed ${result.reapplied_count} matching transaction${result.reapplied_count === 1 ? "" : "s"}`
          : "Saved",
      );
    } catch (err) {
      setError(userFacingError(err, "Could not save that change. Please try again."));
      saving.current = false;
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="correction"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <input
        disabled={busy}
        aria-label="Merchant name"
        value={merchant}
        onChange={(e) => setMerchant(e.target.value)}
        style={{ maxWidth: 220 }}
      />
      <select
        disabled={busy}
        aria-label="Category"
        value={categoryId}
        onChange={(e) => setCategoryId(e.target.value)}
        style={{
          background: "var(--surface)",
          color: "var(--text)",
          border: "1px solid var(--border-strong)",
          borderRadius: 10,
          padding: "10px 12px",
        }}
      >
        <option value="" disabled>
          Pick a category
        </option>
        {categories.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
          </option>
        ))}
        <option value="new">Create category…</option>
      </select>
      {categoryId === "new" && (
        <input
          required
          disabled={busy}
          maxLength={60}
          value={custom}
          aria-label="New category"
          onChange={(e) => editCustom(e.target.value)}
          placeholder="New category"
        />
      )}
      <button type="button" className="text-action" disabled={busy} onClick={suggest}>
        Suggest category
      </button>
      {advice && <small role="status">{advice}</small>}
      <small>Also applies to matching purchases in your household.</small>
      <button type="submit" className="btn btn-primary" disabled={busy || !categoryId}>
        {busy && saving.current ? "Saving…" : "Save"}
      </button>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </form>
  );
}



const initial = (): ViewSpec => ({ ...defaultView("", 0), chart: "list" });
export default function TransactionsPage() {
  const router = useRouter();

  const [householdId, setHouseholdId] = useState<string | null>(null);
  const [transactions, setTransactions] = useState<TransactionResponse[]>([]);
  const [categories, setCategories] = useState<CategoryResponse[]>([]);
  const [accounts, setAccounts] = useState<AccountResponse[]>([]);
  const [editing, setEditing] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [view, change] = useState(initial);
  const [expanded, expand] = useState(false);
  const [limit, more] = useState(60);
  const [total, count] = useState(0);
  const [applying, setApplying] = useState(false);
  const [complete, markComplete] = useState(false);
  useEffect(() => {
    const sync = () => expand(new URLSearchParams(location.search).get("all") === "1");
    sync();
    window.addEventListener("popstate", sync);
    return () => window.removeEventListener("popstate", sync);
  }, []);
  function navigate(all: boolean) {
    window.history.pushState({}, "", all ? "/transactions?all=1" : "/transactions");
    expand(all);
    more(60);
    setEditing(null);
    window.scrollTo(0, 0);
    requestAnimationFrame(() => document.querySelector<HTMLElement>("main h1")?.focus({ preventScroll: true }));
  }
  const [accountId, setAccountId] = useState("");
  const [categoryId, setCategoryId] = useState("");

  const [reviewOnly, setReviewOnly] = useState(false);
  const [ready, setReady] = useState(false);
  const [listLoading, setListLoading] = useState(false);

  const request = useRef(0);
  const [loadError, setLoadError] = useState("");
  const detailed = expanded || !!(accountId || categoryId || reviewOnly) ||
    JSON.stringify(view) !== JSON.stringify(initial());
  const load = useCallback(async (hid: string) => {
    const id = ++request.current;
    setListLoading(true);
    setLoadError("");
    try {
      const page = detailed
        ? await api.listAllTransactions(hid).then(items => ({items, total: items.length}))
        : await api.listTransactions(hid, 20);
      if (id !== request.current) return;
      setTransactions(page.items);
      count(page.total);
      markComplete(page.items.length === page.total);
    } catch (err) {
      if (id !== request.current) return;
      if (isUnauthorized(err)) { setTransactions([]); router.replace("/login"); }
      else setLoadError(userFacingError(err, "Could not load activity."));
    } finally {
      if (id === request.current) setListLoading(false);
    }
  }, [router, detailed]);

  useEffect(() => {
    let live = true;
    void api.listHouseholds().then(async households => {
      if (!live) return;
      const hid = households[0]?.id;
      if (!hid) { setReady(true); return; }
      setHouseholdId(hid);
      setListLoading(true);
      setReady(true);
      const [cats, accs] = await Promise.all([api.listCategories(hid), api.listAccounts(hid, true)]);
      if (live) { setCategories(cats); setAccounts(accs); }
    }).catch(err => {
      if (!live) return;
      if (isUnauthorized(err)) router.replace("/login");
      else { setReady(true); setLoadError(userFacingError(err)); }
    });
    return () => { live = false; request.current++; };
  }, [router]);

  useEffect(() => {
    if (!householdId || complete) return;
    void load(householdId);
    return () => { request.current++; };
  }, [load, householdId, complete]);
  const cashIds = useMemo(() => new Set(accounts.filter(a => !isInvestment(a)).map(a => a.id)), [accounts]);
  const report = useMemo(() => analyzeView(
    transactions.filter(t => (view.chart === "list" || cashIds.has(t.account_id)) &&
      (!categoryId || t.category_id === categoryId) &&
      (!accountId || t.account_id === accountId) && (!reviewOnly || t.needs_review)), view,
  ), [transactions, categoryId, accountId, reviewOnly, view, cashIds]);
  const displayed = expanded ? limit : 20;
  function reset() {
    setAccountId("");
    setCategoryId("");
    setReviewOnly(false);
    change(initial());
    more(60);
    setEditing(null);
  }
  const catMap = Object.fromEntries(categories.map((c) => [c.id, c]));

  const reload = useCallback(async () => {
    if (householdId) {
      await load(householdId);
      void api
        .listCategories(householdId)
        .then(setCategories)
        .catch(() => setLoadError("Reload to refresh categories."));
    }
  }, [householdId, load]);

  return (
    <AppShell householdId={householdId} onRefresh={reload}>
      <div className="page-header activity-head">
        <div>
          {expanded && <button className="text-action" onClick={() => navigate(false)}>‹ Activity</button>}
          <h1 tabIndex={-1}>{expanded ? "Transactions" : "Activity"}</h1>
        </div>
        <Link className="btn btn-primary" href="/connect">
          Add an activity
        </Link>
      </div>

      <ViewControls
        rows={transactions}
        unavailable={listLoading || !householdId}
        onApplying={setApplying}
        completeRows={complete ? undefined : async () => {
          if (!householdId || listLoading) throw new Error("Activity is loading. Try again in a moment.");
          const id = request.current;
          const rows = await api.listAllTransactions(householdId).catch(() => {
            throw new Error("Couldn’t check all merchants. Try again.");
          });
          if (id !== request.current) throw new Error("Activity changed. Try again.");
          setTransactions(rows);
          count(rows.length);
          markComplete(true);
          return rows;
        }}
        view={view}
        change={(v) => {
          change(v);
          setEditing(null);
          more(60);
        }}
        mixed
        reset={reset}
        extra={!!(categoryId || accountId || reviewOnly)}
      >
        <div>
          <label htmlFor="acc">Account</label>
          <select id="acc" value={accountId} onChange={(e) => setAccountId(e.target.value)}>
            <option value="">All accounts</option>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.display_name || a.name}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="cat">Category</label>
          <select id="cat" value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
            <option value="">All categories</option>
            {categories.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </div>
        <div style={{ display: "flex", alignItems: "end" }}>
          <button
            type="button"
            className={`btn ${reviewOnly ? "btn-primary" : "btn-ghost"}`}
            onClick={() => setReviewOnly(!reviewOnly)}
          >
            {reviewOnly ? "Needs review ✓" : "Needs review"}
          </button>
        </div>
      </ViewControls>
      {(accountId || categoryId || reviewOnly) && (
        <p>
          {[
            accounts.find((a) => a.id === accountId)?.name,
            categories.find((c) => c.id === categoryId)?.name,
            reviewOnly && "Needs review",
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
      )}

      <AnimatedToast message={toast} />
      {loadError && (
        <p role="alert" className="error">
          {loadError}{" "}
          <button
            className="btn btn-ghost"
            onClick={() => (householdId && accounts.length ? reload() : window.location.reload())}
          >
            Retry
          </button>
        </p>
      )}

      {!ready || (detailed && !complete && householdId) || (listLoading && transactions.length === 0) ? (
        loadError ? null : <TransactionsSkeleton />
      ) : (
        <FadeIn>
          {view.chart !== "list" && (
            <div className="tile">
              <p className="scope-line">Cash activity only. Investment trades stay in the list.</p>
              <ReportBody view={view} data={report} />
            </div>
          )}
          {view.chart === "list" && (
            <>
              <div className="list-card">
                  {report.items.slice(0, displayed).map((t) => {
                    const pref = t.category_id ? catMap[t.category_id] : undefined;
                    return (
                      <div key={t.id}
                        style={{ borderBottom: "1px solid var(--border)" }}
                      >
                        <div className="txn-row" style={{ borderBottom: "none" }}>
                          <CategoryIcon name={t.category_name} pref={pref} />
                          <div className="txn-meta">
                            <div className="name">{t.display_name}</div>
                            <div className="sub">
                              {t.date}
                              {t.category_name ? ` · ${t.category_name}` : ""}
                              {t.needs_review ? " · needs review" : ""}
                              <button
                                type="button"
                                disabled={applying}
                                onClick={() => setEditing(editing === t.id ? null : t.id)}
                                style={{
                                  marginLeft: 8,
                                  background: "none",
                                  border: "none",
                                  color: "var(--accent)",
                                  fontWeight: 700,
                                  cursor: "pointer",
                                  padding: 0,
                                }}
                              >
                                {editing === t.id ? "Cancel" : "Edit type"}
                              </button>
                            </div>
                          </div>
                          <div className={`txn-amount${Number(t.amount) >= 0 ? " in" : ""}`}>
                            {formatMoney(t.amount, t.currency)}
                          </div>
                        </div>
                        {editing === t.id && (
                          <div style={{ padding: "0 16px 16px" }}>
                            <CorrectionForm
                              householdId={householdId!}
                              transaction={t}
                              categories={categories}
                              onDone={async (message) => {
                                setEditing(null);
                                setToast(message);
                                if (householdId) {
                                  await load(householdId);
                                  void api
                                    .listCategories(householdId)
                                    .then(setCategories)
                                    .catch(() => setLoadError("Reload to refresh categories."));
                                }
                                setTimeout(() => setToast(null), 4000);
                              }}
                            />
                          </div>
                        )}
                      </div>
                    );
                  })}
                {!expanded && (complete ? report.items.length : total) > 20 && (
                  <button className="text-action more-rows" onClick={() => navigate(true)}>Show all transactions</button>
                )}
                {expanded && report.items.length > limit && (
                  <button className="btn btn-ghost more-rows" onClick={() => more(limit + 60)}>
                    Show more
                  </button>
                )}
                {report.items.length === 0 && !loadError && (
                  <div className="empty-state">
                    <p>No activity matches this view.</p>
                    <button
                      className="btn btn-ghost"
                      onClick={() => {
                        reset();
                      }}
                    >
                      Clear filters
                    </button>
                  </div>
                )}
              </div>
            </>
          )}
        </FadeIn>
      )}
    </AppShell>
  );
}
