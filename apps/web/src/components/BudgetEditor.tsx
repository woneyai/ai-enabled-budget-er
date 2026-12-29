"use client";

import { useEffect, useRef, useState } from "react";
import {
  bucketDraft, bucketLimits, namedBudgetPlan, spendingBuckets,
  type BudgetDetailResponse, type CategoryResponse,
} from "@woney/api-client";
import { api } from "@/lib/api";
import { getApiStatus, userFacingError } from "@/lib/errors";
import { formatMoney } from "@/lib/ui";
import styles from "./Plan.module.css";

type Props = {
  budget: BudgetDetailResponse | null;
  householdId: string;
  categories: CategoryResponse[];
  currency: string;
  close: (saved?: BudgetDetailResponse, reload?: boolean) => void;
};

export function BudgetEditor({ budget, householdId, categories, currency, close }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const pending = useRef(false);
  const [name, setName] = useState(budget?.name ?? "");
  const [limits, setLimits] = useState(() => bucketLimits(budget));
  const [error, fail] = useState("");
  const [reload, requireReload] = useState(false);
  const [busy, wait] = useState(false);
  const options = spendingBuckets(categories, budget);
  const names = Object.fromEntries(options.map(c => [c.id, c.name]));
  const draft = bucketDraft(limits, names, budget);
  const title = budget ? "Edit budget" : "Create budget";
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);

  function cancel() {
    if (pending.current) return;
    const dirty = name !== (budget?.name ?? "") || JSON.stringify(limits) !== JSON.stringify(bucketLimits(budget));
    if (!reload && dirty && !confirm("Discard these budget changes?")) return;
    close(undefined, reload);
  }

  async function save() {
    if (pending.current || reload) return;
    let body;
    try {
      body = namedBudgetPlan(name, draft, householdId, currency, budget);
    } catch (e) {
      fail(e instanceof Error ? e.message : "Check your limits.");
      return;
    }
    pending.current = true;
    wait(true);
    fail("");
    try {
      close(await api.saveBudgetPlan(body));
    } catch (err) {
      const status = getApiStatus(err);
      if (status === 409 || !status || status === 408 || status >= 500) {
        requireReload(true);
        fail(status === 409 ? "This budget changed elsewhere. Reload before editing." :
          "We couldn’t confirm the save. Reload to check your budgets.");
      } else {
        fail(userFacingError(err, "Check the name and bucket limits."));
      }
    } finally {
      pending.current = false;
      wait(false);
    }
  }

  return (
    <dialog ref={dialog} aria-labelledby="editor-title" className={styles.editor}
      onCancel={e => { e.preventDefault(); cancel(); }}>
      <form onSubmit={e => { e.preventDefault(); void save(); }}>
        <header>
          <h2 id="editor-title">{title}</h2>
          <button type="button" className="text-action" disabled={busy} onClick={cancel}>Cancel</button>
        </header>
        <div className={styles.fields}>
          <label className="field">
            Budget name
            <input value={name} disabled={busy || reload} onChange={e => setName(e.target.value)}
              maxLength={120} placeholder="Everyday spending" autoComplete="off" />
          </label>
          <p className="muted">Each budget compares its own limits with this month’s activity.</p>
          <div className={styles.line}><strong>Buckets</strong><strong>Limit in {currency}</strong></div>
          {options.map(({ id, name: category }) => {
            const selected = id in limits;
            const split = draft.splits.has(id);
            return (
              <div className={styles.bucket} key={id}>
                <label>
                  <input type="checkbox" checked={selected} disabled={split || busy || reload}
                    onChange={e => {
                      const next = { ...limits };
                      if (e.target.checked) next[id] = bucketLimits(budget)[id] ?? "";
                      else delete next[id];
                      setLimits(next);
                      fail("");
                    }} />
                  {category}
                </label>
                {selected && <input aria-label={category + " monthly limit"} inputMode="decimal"
                  placeholder="0.00" value={limits[id]} disabled={split || busy || reload}
                  onChange={e => { setLimits({ ...limits, [id]: e.target.value }); fail(""); }} />}
                {split && <small>Use the Sankey builder to change this split.</small>}
              </div>
            );
          })}
        </div>
        <footer>
          {error && <p className="error" role="alert">{error}</p>}
          {draft.unassigned > 0 && <small>Includes {formatMoney(draft.unassigned / 100, currency)} unassigned</small>}
          <div className={styles.line}>
            <div>Monthly total<br /><strong>{formatMoney(draft.total / 100, currency)}</strong></div>
            {reload
              ? <button type="button" className="btn btn-ghost" onClick={cancel}>Reload budgets</button>
              : <button className="btn btn-primary" disabled={busy}>{busy ? "Saving…" : "Save budget"}</button>}
          </div>
        </footer>
      </form>
    </dialog>
  );
}
