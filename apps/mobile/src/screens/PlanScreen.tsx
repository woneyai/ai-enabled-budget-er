import { useCallback, useState } from "react";
import { Text, View } from "react-native";
import { planProgress } from "@woney/api-client";
import { api } from "../api";
import { Link, Notice, Page, Progress, ui } from "../components/Ledger";
import { Segments } from "../components/ViewControls";
import { money } from "../theme";
import { BudgetsScreen } from "./BudgetsScreen";
import { GoalsScreen } from "./GoalsScreen";
import { useData } from "./data";

type Section = "budget" | "goals";
type PlanProps = { householdId: string; onChanged: () => void };

export function PlanScreen({ householdId, section, onSection, onChanged }: PlanProps & {
  section: Section; onSection: (value: Section) => void;
}) {
  const [currency, setCurrency] = useState("CAD");
  const [selection, select] = useState("");
  // Only load the visible section. An unavailable goal service shouldn't block a budget.
  const goals = useData(useCallback(async () => section === "goals" ? api.listGoals(householdId) : [],
    [householdId, section]), section);
  const budgets = useData(useCallback(async () => section === "budget" ? api.listBudgets(householdId) : [],
    [householdId, section]), section);
  const list = budgets.data?.filter(item => item.currency === currency).reverse() ?? [];
  const id = list.find(b => b.id === selection)?.id ?? list[0]?.id;
  const detail = useData(useCallback(async () => id ? api.getBudget(id) : null, [id]), id ?? "");
  const currencies = [...new Set(["CAD", "USD", currency, ...[...goals.data ?? [], ...budgets.data ?? []].map(g => g.currency)])];
  const matching = goals.data?.filter(goal => goal.currency === currency);
  const active = matching?.filter(g => g.status === "active") ?? [];
  const target = active.reduce((s, g) => s + Math.round(+g.target_amount * 100), 0);
  const saved = active.reduce((s, g) => s + Math.round(+g.current_amount * 100), 0);
  const progress = planProgress(saved, target, true);
  function refresh() {
    if (section === "goals") return void goals.refresh();
    void budgets.refresh();
    void detail.refresh();
  }
  const problem = section === "goals" ? goals.error : budgets.error || detail.error;
  const busy = section === "goals" ? goals.busy : budgets.busy || detail.busy;
  return (
    <Page title="Plan">
      <View style={ui.between}>
        <Segments values={["budget", "goals"] as const} labels={{ budget: "Budgets", goals: "Savings goals" }}
          value={section} onChange={onSection} />
        <Segments values={currencies} value={currency} onChange={setCurrency} />
      </View>
      <Notice message={problem} retry={refresh} />
      {busy && <Text accessibilityLiveRegion="polite" style={ui.detail}>Refreshing your plan…</Text>}
      {section === "budget" ? (
        <BudgetsScreen key={currency} householdId={householdId} currency={currency} budgets={list}
          budget={detail.data} onSelect={select} onChanged={onChanged} disabled={busy || !!problem} />
      ) : (
        <>
          {!!target && !problem && <View style={ui.form}>
            <Text style={ui.detail}>Active savings goals</Text>
            <Text style={ui.heading}>{progress.label}</Text>
            <Progress label="Active savings goal progress" value={progress.fill} />
            <Text style={ui.detail}>{money(saved / 100, currency)} of {money(target / 100, currency)}</Text>
          </View>}
          <GoalsScreen key={currency} householdId={householdId} currency={currency} goals={matching}
            onChanged={onChanged} disabled={busy || !!problem} />
        </>
      )}
      <Link label="Refresh plan" onPress={refresh} disabled={busy} />
    </Page>
  );
}
