"use client";

import { useState, type ReactNode } from "react";
import { defaultView, matchesLabel, type ViewSpec } from "@woney/api-client";
import { Breakdown, ChartPicker } from "./Explore";

function initial(): ViewSpec {
  return { ...defaultView("", 0), chart: "list" };
}

export function CollectionView<T extends { id: string; currency: string }>({
  items, name, amount, masked, children, expanded = false,
}: {
  items: T[];
  name: (row: T) => string;
  amount: (row: T) => string | null;
  masked?: boolean;
  expanded?: boolean;
  children: (rows: T[]) => ReactNode;
}) {
  const [view, change] = useState(initial);
  const [combined, combine] = useState(false);
  const [extra, setExtra] = useState<"bar" | "pie">("bar");
  if (masked || !items.length) return <>{children(items)}</>;
  const currencies = Array.from(new Set(items.map(r => r.currency))).filter(c => c && c !== "XXX");
  const chart = view.chart === "list" ? combined ? extra : null : view.chart;
  const currency = view.currency || (chart ? currencies[0] : "");
  const list = items.filter(r => (!currency || currency === r.currency) && matchesLabel(name(r), view.query));
  if (view.sort === "largest") list.sort((a, b) => a.currency.localeCompare(b.currency) ||
    Number(amount(b) ?? -Infinity) - Number(amount(a) ?? -Infinity));
  const positive = list.filter(r => Number(amount(r)) > 0);
  function reset() { change(initial()); combine(false); }
  const controls = (
    <div className="choice-row collection-tools">
      <input type="search" aria-label="Filter by name" value={view.query} placeholder="Filter by name"
        onChange={e => change({ ...view, query: e.target.value })} />
      {currencies.length > 1 && (
        <select aria-label="Select currency" value={currency} onChange={e => change({ ...view, currency: e.target.value })}>
          {!chart && <option value="">All currencies</option>}
          {currencies.map(c => <option key={c}>{c}</option>)}
        </select>
      )}
      <select aria-label="Sort by" value={view.sort} onChange={e => change({ ...view, sort: e.target.value as ViewSpec["sort"] })}>
        <option value="newest">Default order</option>
        <option value="largest">Largest first</option>
      </select>
      {!!currencies.length && <ChartPicker view={view} change={v => { change(v); combine(false); }} kinds={["list", "bar", "pie"]} />}
      {(view.query || view.currency || view.sort !== "newest") && <button className="text-action" onClick={reset}>Reset</button>}
    </div>
  );
  return (
    <>
      {expanded ? controls : <details className="collection-filters"><summary>Filter or chart</summary>{controls}</details>}
      {!list.length ? <p className="muted">No matches. <button className="text-action" onClick={reset}>Reset</button></p> :
        view.chart === "list" && <>
          {children(list)}
          {!!currencies.length && <div className="choice-row visual-option">
            <button type="button" className="text-action" aria-expanded={combined} onClick={() => combine(!combined)}>
              {combined ? "Hide chart" : "Visualize with chart"}
            </button>
            {combined && <ChartPicker view={{...view, chart: extra}} kinds={["bar", "pie"]}
              change={v => setExtra(v.chart === "pie" ? "pie" : "bar")} />}
          </div>}
        </>}
      {!!list.length && chart && currency && (
        <div className="tile">
          <p className="scope-line">Positive values in {currency} · {positive.length} of {list.length} shown</p>
          <Breakdown data={positive.map(r => ({ name: name(r), amount: amount(r)! }))} currency={currency} pie={chart === "pie"} />
        </div>
      )}
    </>
  );
}
