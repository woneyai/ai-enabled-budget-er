import { useRef, useState } from "react";
import { Keyboard, Text, TextInput, View } from "react-native";
import { defaultView, matchesLabel, planProgress, type GoalResponse, type PlanResponse } from "@woney/api-client";
import { api } from "../api";
import { Action, Field, Link, Notice, Progress, ui } from "../components/Ledger";
import { Segments, ViewControls } from "../components/ViewControls";
import { Amounts } from "./InsightsScreen";
import { validGoalAmount } from "../mobile";
import { money } from "../theme";
import { failure, outcomeUnknown, useAction } from "./data";

export function GoalsScreen({ householdId, currency, goals, onChanged, disabled }: {
  householdId: string; currency: string; goals?: GoalResponse[]; onChanged: () => void; disabled: boolean;
}) {
  const [newGoal, setNewGoal] = useState(false);
  const [name, setName] = useState("");
  const [target, setTarget] = useState("");
  const [alreadySaved, setAlreadySaved] = useState("");
  const [adjusting, setAdjusting] = useState("");
  const [direction, setDirection] = useState<"contribute" | "release">("contribute");
  const [amount, setAmount] = useState("");
  const initial = { ...defaultView(currency, 0), chart: "list" as const };
  const [view, setView] = useState<ReturnType<typeof defaultView>>(initial);
  const [uncertain, setUncertain] = useState(false);
  const matching = goals?.filter((g) => matchesLabel(g.name, view.query) &&
    (!view.exclude || !matchesLabel(g.name, view.exclude)) &&
    (!view.status || (view.status === "behind" ? g.on_track === false && g.status === "active" :
      view.status === "high" ? g.priority === "high" : g.status === view.status)));
  const [notice, setNotice] = useState("");
  const [plan, setPlan] = useState<PlanResponse>();
  const nameInput = useRef<TextInput>(null);
  const targetInput = useRef<TextInput>(null);
  const action = useAction();

  function create() {
    if (action.busy || disabled || uncertain) return;
    if (!name.trim()) {
      action.setError("Give this goal a name.");
      nameInput.current?.focus();
      return;
    }
    const value = validGoalAmount(target);
    if (!value) {
      action.setError("Enter a positive target amount with up to two decimal places.");
      targetInput.current?.focus();
      return;
    }
    const initialAmount = !alreadySaved.trim() || /^0([,.]0{1,2})?$/.test(alreadySaved.trim())
      ? "0" : validGoalAmount(alreadySaved);
    if (!initialAmount || +initialAmount > +value) {
      return action.setError("Enter an amount already saved between zero and your target.");
    }
    Keyboard.dismiss();
    void action.run("create", async () => {
      const goal = await api.createGoal(householdId, name.trim(), value, undefined,
        { currency, current_amount: initialAmount });
      setName("");
      setTarget("");
      setAlreadySaved("");
      setView(initial);
      setNewGoal(false);
      setNotice(`Saved ${goal.name}.`);
      onChanged();
    }, (e) => {
      if (outcomeUnknown(e)) setUncertain(true);
      onChanged();
      return failure(e, "Couldn’t create this goal. Check your entries.", true);
    });
  }

  function adjust(goal: GoalResponse) {
    const value = validGoalAmount(amount);
    const maximum = direction === "release" ? goal.current_amount : goal.remaining;
    if (!value || +value > +maximum) {
      return action.setError("Enter an amount above zero and up to " + money(maximum, currency) + ".");
    }
    if (disabled || action.busy || uncertain) return;
    Keyboard.dismiss();
    void action.run("adjust", async () => {
      await api.contributeToGoal(goal.id, value, direction, goal.current_amount);
      setAmount("");
      setPlan(undefined);
      setAdjusting("");
      setNotice(direction === "release" ? "Savings released." : "Contribution recorded.");
      onChanged();
    }, e => {
      if (outcomeUnknown(e)) setUncertain(true);
      setAdjusting("");
      onChanged();
      return failure(e, "Check the refreshed balance before adjusting savings.", true);
    });
  }

  function build(id: string) {
    setNotice("");
    setPlan(undefined);
    void action.run(id, async () => setPlan(await api.buildPlan(id)),
      (e) => failure(e, "Couldn’t build the plan. Check this goal and try again.", true));
  }

  const editing = newGoal || goals?.length === 0;
  return (
    <>
      <Notice message={notice} info />
      {!!goals?.length && !editing && <>
        <Segments values={["list", "bar", "pie"] as const} value={view.chart}
          onChange={(chart) => setView({ ...view, chart })} />
        <ViewControls scope="goals" labels={goals.map((g) => g.name)} value={view}
          onChange={setView} reset={initial} disabled={action.busy} />
        {view.chart !== "list" && <Amounts currency={currency} title="Goal targets" pie={view.chart === "pie"}
          values={(matching ?? []).map((g) => ({ name: g.name, amount: g.target_amount }))} />}
        {!matching?.length && <Text style={ui.detail}>No goals match these filters.</Text>}
      </>}
      {editing ? (
        <View style={ui.form}>
          <Text style={ui.heading} accessibilityRole="header">New savings goal</Text>
          <Text style={ui.detail}>Use only money set aside for this goal. Woney tracks it without moving funds.</Text>
          <Field label="Goal name" placeholder="Emergency fund" maxLength={120} value={name}
            onChangeText={(text) => { setName(text); action.setError(""); }}
            editable={!action.busy} ref={nameInput} onSubmitEditing={() => targetInput.current?.focus()} returnKeyType="next" />
          <Field label={`Target amount in ${currency}`} placeholder="0.00" ref={targetInput} value={target}
            editable={!action.busy} onChangeText={(text) => { setTarget(text); action.setError(""); }}
            keyboardType="decimal-pad" />
          <Field label="Already saved" placeholder="0.00" value={alreadySaved}
            editable={!action.busy} onChangeText={setAlreadySaved}
            keyboardType="decimal-pad" onSubmitEditing={create} returnKeyType="done" />
          <Notice message={action.error} />
          {uncertain && <Link label="I’ve checked my goals" disabled={disabled}
            onPress={() => { setUncertain(false); action.setError(""); }} />}
          <Action label="Save goal" onPress={create} busy={action.pending === "create"} disabled={action.busy || disabled || uncertain} />
          {!!goals?.length && <Link label="Cancel" onPress={() => {
            setNewGoal(false); action.setError("");
          }} disabled={action.busy} />}
        </View>
      ) : (
        <>
          <Action label="New savings goal" disabled={action.busy || disabled || uncertain} onPress={() => {
            setNewGoal(true); setNotice(""); action.setError(""); setAdjusting("");
          }} />
          {!adjusting && <Notice message={action.error} />}
          {uncertain && <Link label="I’ve checked my goals" disabled={disabled}
            onPress={() => { setUncertain(false); action.setError(""); }} />}
        </>
      )}
      {!editing && view.chart === "list" && !!matching?.length && <>
        <Text style={ui.heading} accessibilityRole="header">Savings tracker</Text>
        <Text style={ui.detail}>Record each contribution once. Your bank balance stays unchanged.</Text>
      </>}
      {!editing && view.chart === "list" && matching?.map(goal => {
        const state = planProgress(Math.round(+goal.current_amount * 100), Math.round(+goal.target_amount * 100), true);
        return (
        <View style={ui.form} key={goal.id}>
          <View style={ui.between}>
            <Text style={[ui.title, { flexShrink: 1 }]}>{goal.name}</Text>
            <Text style={ui.amount}>{state.label}</Text>
          </View>
          <Progress label={goal.name} value={state.fill} />
          <Text style={ui.detail}>{money(goal.current_amount, currency)} of {money(goal.target_amount, currency)}</Text>
          {goal.target_date && <Text style={ui.detail}>Target date {goal.target_date}</Text>}
          {adjusting === goal.id ? <>
            {goal.status === "active" && +goal.current_amount > 0 &&
              <Segments values={["contribute", "release"] as const} labels={{ contribute: "Set aside" }}
                disabled={action.busy} value={direction} onChange={setDirection} />}
            <Field label={(direction === "release" ? "Release in " : "Set aside in ") + currency}
              value={amount} keyboardType="decimal-pad" editable={!action.busy} onChangeText={setAmount} placeholder="0.00" />
            <Notice message={action.error} />
            <Action label="Record" disabled={disabled || action.busy || uncertain}
              busy={action.pending === "adjust"} onPress={() => adjust(goal)} />
            <Link label="Cancel" disabled={action.busy} onPress={() => { setAdjusting(""); action.setError(""); }} />
          </> : goal.status !== "paused" && (
            <Action label={goal.status === "completed" ? "Release savings" : "Adjust savings"}
              disabled={disabled || action.busy || uncertain} onPress={() => {
                setAdjusting(goal.id); setAmount(""); action.setError(""); setNotice("");
                setDirection(goal.status === "completed" ? "release" : "contribute");
              }} />
          )}
          {goal.status === "active" ?
            <Action label={goal.id === plan?.goal_id ? "Update plan" : "Build plan"} secondary
              busy={action.pending === goal.id} onPress={() => build(goal.id)} disabled={action.busy || !!editing} /> :
            <Text style={ui.detail}>{goal.status === "completed" ? "Completed" : "Paused"}</Text>}
          {plan?.goal_id === goal.id && (
            <>
              <Text style={ui.heading} accessibilityRole="header">Your plan</Text>
              <Text style={ui.body}>{plan.summary}</Text>
              <Text style={ui.amount}>{money(plan.monthly_surplus_needed, goal.currency)} needed per month</Text>
              {plan.items.map((item) => (
                <View key={item.id} style={ui.entry}>
                  <Text style={ui.title}>{item.action === "save" ? "Save" : "Reduce spending by"} {money(item.amount, goal.currency)}</Text>
                  <Text style={ui.detail}>{item.rationale}</Text>
                </View>
              ))}
            </>
          )}
        </View>
        );
      })}
    </>
  );
}
