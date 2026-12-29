import { useCallback, useState } from "react";
import { Text, View } from "react-native";
import {
  defaultView, matchesLabel, planProgress, spendingBuckets,
  type BudgetDetailResponse, type BudgetResponse,
} from "@woney/api-client";
import { api } from "../api";
import { Action, Choice, Link, Notice, ui } from "../components/Ledger";
import { Segments, ViewControls } from "../components/ViewControls";
import { dayLabel, monthlyTargets } from "../mobile";
import { colors, money } from "../theme";
import { failure, outcomeUnknown, useAction, useData } from "./data";
import { Amounts } from "./InsightsScreen";
import { BudgetBuilder } from "./BudgetBuilder";
import { BudgetEditor } from "./BudgetEditor";

function Meter({ label, state }: { label: string; state: ReturnType<typeof planProgress> }) {
  return (
    <View style={ui.track} accessible accessibilityRole="progressbar" accessibilityLabel={label}
      accessibilityValue={{ min: 0, max: 100, now: state.fill, text: state.label }}>
      <View style={{ width: `${state.fill}%`, height: "100%", backgroundColor: colors[state.tone] }} />
    </View>
  );
}

export function BudgetsScreen({ householdId, currency, budgets, budget, onSelect, onChanged, disabled }: {
  householdId: string; currency: string; budgets: BudgetResponse[]; budget?: BudgetDetailResponse | null;
  onSelect: (id: string) => void; onChanged: () => void; disabled: boolean;
}) {
  const categories = useData(useCallback(() => api.listCategories(householdId), [householdId]));
  const [notice, setNotice] = useState("");
  const [uncertain, setUncertain] = useState(false);
  const [editor, open] = useState<"create" | "edit" | "builder" | null>(null);
  const initial = { ...defaultView(currency, 0), chart: "list" as const };
  const [view, setView] = useState<ReturnType<typeof defaultView>>(initial);
  const action = useAction();
  const locked = disabled || action.busy || uncertain || categories.busy || !categories.data?.length || !!categories.error;
  const names = Object.fromEntries(spendingBuckets(categories.data ?? [], budget).map(c => [c.id, c.name]));
  const targets = monthlyTargets(budget, names);
  const rows = targets.filter(row => matchesLabel(row.search, view.query) &&
    (!view.exclude || !matchesLabel(row.search, view.exclude)) && (view.status !== "over" || +row.remaining < 0));
  if (view.sort === "largest") rows.sort((a, b) => +b.target - +a.target);
  const target = rows.reduce((sum, row) => sum + Math.round(+row.target * 100), 0);
  const spent = rows.reduce((sum, row) => sum + Math.round(+row.actual * 100), 0);
  const total = planProgress(spent, target);
  const unassigned = budget?.planned_amount != null && rows.length === targets.length
    ? Math.round(+budget.planned_amount * 100) - target : 0;
  function propose() {
    setNotice("");
    void action.run("create", async () => {
      const result = await api.createBudget(householdId, { propose: true, name: "Suggested budget", currency });
      onSelect(result.id);
      setView(initial);
      setNotice("Created monthly limits from the last 90 days of spending.");
      onChanged();
    }, error => {
      if (outcomeUnknown(error)) { setUncertain(true); onChanged(); }
      return failure(error, "This budget couldn’t be saved. Try again.", true);
    });
  }

  function saved(result: BudgetDetailResponse) {
    open(null);
    onSelect(result.id);
    setNotice("Monthly budget saved.");
    setView(initial);
    onChanged();
  }
  function close(refresh: boolean) {
    open(null);
    if (refresh) onChanged();
  }

  return (
    <>
      <Notice info message={notice} />
      <Notice message={categories.error} retry={categories.refresh} />
      {budgets.length > 1 && <View style={ui.row}>{budgets.map((item, i) => (
        <Choice key={item.id} label={budgets.some(b => b.id !== item.id && b.name === item.name)
          ? `${item.name} (${budgets.length - i})` : item.name}
          selected={item.id === budget?.id} disabled={locked}
          onPress={() => { onSelect(item.id); setNotice(""); setView(initial); }} />
      ))}</View>}
      {budget && rows.length > 0 && (
        <View style={ui.form}>
          <Text style={ui.title}>{budget.name}{rows.length !== targets.length ? " · Filtered" : ""}</Text>
          {budget.period_start && budget.period_end && <Text style={ui.detail}>
            {dayLabel(budget.period_start)} to {dayLabel(budget.period_end)}
          </Text>}
          <Text style={ui.detail}>{total.over ? "Over budget" : "Left in buckets"}</Text>
          <Text style={[ui.mast, { fontSize: 28, color: total.over ? colors.danger : colors.text }]}>
            {money(Math.abs(target - spent) / 100, currency)}
          </Text>
          <Meter label="Budget used" state={total} />
          <Text style={[ui.title, { color: colors[total.tone] }]}>{total.label}</Text>
          <Text style={ui.detail}>{money(spent / 100, currency)} of {money(target / 100, currency)}</Text>
          {unassigned > 0 && <Text style={ui.detail}>{money(unassigned / 100, currency)} unassigned</Text>}
        </View>
      )}
      <View style={ui.row}>
        <Action label="Create budget" disabled={locked} onPress={() => { open("create"); setNotice(""); }} />
        {!!budget && <Action secondary label="Edit budget" disabled={locked} onPress={() => { open("edit"); setNotice(""); }} />}
        <Link label="Sankey builder" disabled={locked} onPress={() => { open("builder"); setNotice(""); }} />
      </View>
      {editor === "builder" && <BudgetBuilder householdId={householdId} currency={currency} budget={budget}
        names={names} onClose={close} onSaved={saved} />}
      {(editor === "create" || editor === "edit") && <BudgetEditor householdId={householdId} currency={currency}
        budget={editor === "edit" ? budget : null} categories={categories.data ?? []} onSaved={saved} onClose={close} />}
      {budget && <>
        <Segments value={view.chart} values={["list", "bar", "pie"] as const}
          onChange={chart => setView({ ...view, chart })} />
        <ViewControls scope="budget" value={view}
          labels={[...Object.values(names), ...targets.flatMap(t => t.breakdown.map(p => p.label))]} reset={initial}
          onChange={setView} disabled={locked} />
        {!rows.length ? <Text style={ui.detail}>{targets.length ? "No matching buckets." : "Edit this budget to set limits."}</Text>
          : view.chart !== "list" ? <Amounts currency={currency} pie={view.chart === "pie"} title="Bucket limits"
            values={rows.map(row => ({ name: row.name, amount: row.target }))} />
          : <View style={ui.paper}>
            {rows.map(c => {
              const state = planProgress(Math.round(+c.actual * 100), Math.round(+c.target * 100));
              return (
                <View style={ui.entry} key={c.category_id}>
                  <View style={ui.between}>
                    <Text style={ui.title}>{c.name}</Text>
                    <Text style={[ui.title, { color: colors[state.tone] }]}>{state.label}</Text>
                  </View>
                  <Meter label={c.name} state={state} />
                  <View style={ui.between}>
                    <Text style={ui.detail}>{money(c.actual, currency)} of {money(c.target, currency)}</Text>
                    <Text style={ui.detail}>{money(Math.abs(+c.remaining), currency)} {state.over ? "over" : "left"}</Text>
                  </View>
                  {c.breakdown.map(part => (
                    <View accessible key={part.label} style={ui.between}>
                      <Text style={[ui.detail, { flexShrink: 1 }]}>{part.label}</Text>
                      <Text style={ui.detail}>{money(part.amount, currency)}</Text>
                    </View>
                  ))}
                </View>
              );
            })}
          </View>}
        <Text style={ui.detail}>Purchases count automatically. Credits in the same bucket reduce spending. Transfers and investments are excluded. Correct categories in Activity.</Text>
      </>}
      <Notice message={action.error} />
      {uncertain && <Link label="I’ve checked the budget" disabled={disabled}
        onPress={() => { setUncertain(false); action.setError(""); }} />}
      <Action secondary label="Create a budget from 90 days of spending"
        disabled={locked} busy={action.pending === "create"} onPress={propose} />
    </>
  );
}
