"use client";

import { PlanHeader, PlanView, initialPlan } from "@/components/PlanView";
import { matchesLabel, parseBudgetAmount, planProgress } from "@woney/api-client";
import styles from "@/components/Plan.module.css";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import type { GoalResponse, GoalType, PlanResponse } from "@woney/api-client";
import { GoalRing } from "@/components/charts/GoalRing";
import { FadeIn } from "@/components/MotionEnter";
import { GoalsSkeleton } from "@/components/Skeleton";
import { AppShell } from "@/components/ui";
import { api } from "@/lib/api";
import { getApiStatus, isUnauthorized, userFacingError } from "@/lib/errors";
import { formatMoney } from "@/lib/ui";

const GOAL_TYPES: { value: GoalType; label: string }[] = [
  { value: "save", label: "Save" },
  { value: "emergency_fund", label: "Emergency fund" },
  { value: "debt_payoff", label: "Debt payoff" },
  { value: "custom", label: "Custom" },
];

function todayISO() {
  return new Date().toISOString().slice(0, 10);
}

export default function GoalsPage() {
  const router = useRouter();
  const [householdId, setHouseholdId] = useState<string | null>(null);
  const [goals, setGoals] = useState<GoalResponse[]>([]);
  const [plans, setPlans] = useState<Record<string, PlanResponse>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [name, setName] = useState("");
  const [type, setType] = useState<GoalType>("save");
  const [target, setTarget] = useState("");
  const [current, setCurrent] = useState("0");
  const [startDate, setStartDate] = useState(todayISO());
  const [targetDate, setTargetDate] = useState("");
  const [priority, setPriority] = useState<"low" | "medium" | "high">("medium");
  const [notes, setNotes] = useState("");
  const [contributeAmt, setContributeAmt] = useState<Record<string, string>>({});
  const [directions, setDirections] = useState<Record<string, "release" | "contribute">>({});
  const [feedback, setFeedback] = useState<{ id: string; text: string }>();
  const adjusting = useRef(false);
  const [currency, setCurrency] = useState("CAD");
  const [view, change] = useState(() => initialPlan());
  const [adding, toggle] = useState(false);
  const [ready, setReady] = useState(false);

  async function refresh(hid: string) {
    setGoals(await api.listGoals(hid));
  }

  const reload = useCallback(async () => {
    if (householdId) await refresh(householdId);
  }, [householdId]);

  useEffect(() => {
    (async () => {
      try {
        const households = await api.listHouseholds();
        const hid = households[0]?.id ?? null;
        setHouseholdId(hid);
        if (hid) await refresh(hid);
      } catch (err) {
        if (isUnauthorized(err)) router.replace("/login");
        else setError(userFacingError(err));
      } finally {
        setReady(true);
      }
    })();
  }, [router]);

  async function create() {
    if (!householdId || busy) return;
    if (!name.trim()) return setError("Give this savings goal a name.");
    if (Number(current) > Number(target)) return setError("The amount already saved exceeds your target.");
    setBusy(true);
    setError(null);
    try {
      const saved = await api.createGoal(householdId, name.trim(), target, targetDate || undefined, {
        type,
        currency,
        current_amount: current || "0",
        start_date: startDate || null,
        notes: notes || null,
        priority,
      });
      setGoals(prev => [...prev, saved]);
      setName("");
      setTarget("");
      setCurrent("0");
      setTargetDate("");
      setNotes("");
      toggle(false);
      change(initialPlan());
    } catch (err) {
      setError(userFacingError(err, "Could not create goal. Please try again."));
    } finally {
      setBusy(false);
    }
  }

  async function build(goalId: string) {
    setBusy(true);
    setError(null);
    try {
      const plan = await api.buildPlan(goalId);
      setPlans((p) => ({ ...p, [goalId]: plan }));
    } catch (err) {
      setError(userFacingError(err, "Could not build plan. Please try again."));
    } finally {
      setBusy(false);
    }
  }

  async function contribute(goal: GoalResponse) {
    if (adjusting.current || busy) return;
    const id = goal.id;
    const direction = goal.status === "completed" ? "release" : directions[id] ?? "contribute";
    const amount = contributeAmt[id]?.trim().replace(",", ".") ?? "";
    const cents = parseBudgetAmount(amount);
    const max = direction === "release" ? goal.current_amount : goal.remaining;
    if (!cents || cents > Math.round(Number(max) * 100)) {
      setFeedback({ id, text: "Enter a positive amount up to " + formatMoney(max, goal.currency) + "." });
      return;
    }
    adjusting.current = true;
    setBusy(true);
    setError(null);
    try {
      const updated = await api.contributeToGoal(id, amount, direction, goal.current_amount);
      setGoals(prev => prev.map(g => g.id === id ? updated : g));
      setPlans(prev => { const next = { ...prev }; delete next[id]; return next; });
      setDirections(prev => ({ ...prev, [id]: "contribute" }));
      setContributeAmt(m => ({ ...m, [id]: "" }));
      setFeedback({ id, text: direction === "release" ? "Savings released." : "Contribution recorded." });
    } catch (err) {
      setFeedback({ id, text: getApiStatus(err) === 409 ? "Savings have changed. Refresh before adjusting." :
        "Couldn’t confirm your change. Refresh and check the saved amount." });
    } finally {
      adjusting.current = false;
      setBusy(false);
    }
  }

  async function setStatus(goalId: string, status: "active" | "paused" | "completed") {
    if (!householdId) return;
    setBusy(true);
    try {
      const updated = await api.updateGoal(goalId, { status });
      setGoals(prev => prev.map(g => g.id === goalId ? updated : g));
    } catch (err) {
      setError(userFacingError(err));
    } finally {
      setBusy(false);
    }
  }

  async function remove(goalId: string) {
    if (!householdId || !confirm("Delete this goal?")) return;
    setBusy(true);
    try {
      await api.deleteGoal(goalId);
      setPlans((p) => {
        const next = { ...p };
        delete next[goalId];
        return next;
      });
      setGoals(prev => prev.filter(g => g.id !== goalId));
    } catch (err) {
      setError(userFacingError(err));
    } finally {
      setBusy(false);
    }
  }

  const visible = goals.filter(
    (g) =>
      matchesLabel(g.name, view.query) &&
      (!view.currency || g.currency === view.currency) &&
      (!view.status ||
        g.status === view.status ||
        (view.status === "high" && g.priority === "high") ||
        (view.status === "behind" && g.status === "active" && g.on_track === false)),
  );
  if (view.sort === "largest") visible.sort((a, b) => +b.target_amount - +a.target_amount);
  const currencies = Array.from(new Set(visible.map((g) => g.currency)));
  const totals = currencies.map((currency) => {
    const rows = visible.filter((g) => g.currency === currency);
    return {
      currency,
      current: rows.reduce(
        (s, g) => s + Math.min(Math.round(+g.current_amount * 100), Math.round(+g.target_amount * 100)),
        0,
      ),
      target: rows.reduce((s, g) => s + Math.round(+g.target_amount * 100), 0),
    };
  });
  const groups = Object.fromEntries(
    currencies.map((currency) => [
      currency,
      visible
        .filter((g) => g.currency === currency)
        .map((g) => ({ name: g.name, amount: g.target_amount, currency })),
    ]),
  );
  return (
    <AppShell householdId={householdId} onRefresh={reload}>
      <PlanHeader goals>
        {goals.length > 0 && (
          <button className="btn btn-primary" aria-expanded={adding} onClick={() => toggle(!adding)}>
            {adding ? "Cancel" : "New savings goal"}
          </button>
        )}
      </PlanHeader>
      {error && (
        <div className="toast" role="alert" style={{ marginBottom: 16 }}>
          {error}
        </div>
      )}

      {!ready ? (
        <GoalsSkeleton />
      ) : (
        <FadeIn>
          {(adding || !goals.length) && (
            <form
              className="tile goal-form"
              onSubmit={(e) => {
                e.preventDefault();
                if (!busy) void create();
              }}
            >
              <h2>New savings goal</h2>
              <p className={styles.note}>Record only money you’ve already set aside for this goal. Woney tracks it without moving funds.</p>
              <div className="goal-form-grid">
                <div className="field">
                  <label htmlFor="gname">Name</label>
                  <input id="gname" required maxLength={120} placeholder="Emergency fund" value={name} onChange={(e) => setName(e.target.value)} />
                </div>
                <div className="field">
                  <label htmlFor="gtype">Type</label>
                  <select id="gtype" value={type} onChange={(e) => setType(e.target.value as GoalType)}>
                    {GOAL_TYPES.map((t) => (
                      <option key={t.value} value={t.value}>
                        {t.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="field">
                  <label htmlFor="gcurrency">Currency</label>
                  <select id="gcurrency" value={currency} onChange={(e) => setCurrency(e.target.value)}>
                    <option>CAD</option>
                    <option>USD</option>
                  </select>
                </div>
                <div className="field">
                  <label htmlFor="gtarget">Target amount</label>
                  <input
                    id="gtarget"
                    required
                    type="number"
                    min="0.01"
                    step="0.01"
                    inputMode="decimal"
                    value={target}
                    onChange={(e) => setTarget(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label htmlFor="gcurrent">Already saved</label>
                  <input
                    id="gcurrent"
                    type="number"
                    min="0"
                    step="0.01"
                    max={target || undefined}
                    inputMode="decimal"
                    value={current}
                    onChange={(e) => setCurrent(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label htmlFor="gstart">Start date</label>
                  <input
                    id="gstart"
                    type="date"
                    value={startDate}
                    onChange={(e) => setStartDate(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label htmlFor="gdeadline">Target date</label>
                  <input
                    id="gdeadline"
                    min={startDate || undefined}
                    type="date"
                    value={targetDate}
                    onChange={(e) => setTargetDate(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label htmlFor="gpriority">Priority</label>
                  <select
                    id="gpriority"
                    value={priority}
                    onChange={(e) => setPriority(e.target.value as "low" | "medium" | "high")}
                  >
                    <option value="low">Low</option>
                    <option value="medium">Medium</option>
                    <option value="high">High</option>
                  </select>
                </div>
                <div className="field" style={{ gridColumn: "1 / -1" }}>
                  <label htmlFor="gnotes">Notes</label>
                  <textarea
                    id="gnotes"
                    rows={2}
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    placeholder="Why this goal matters…"
                  />
                </div>
              </div>
              <button type="submit" className="btn btn-primary" disabled={busy}>
                Create goal
              </button>
            </form>
          )}
          {!!goals.length && (
            <PlanView
              goals
              view={view}
              change={change}
              totals={totals}
              groups={groups}
              labels={goals.map((g) => g.name)}
            />
          )}
          {!!goals.length && !visible.length && (
            <p className="muted">No matching goals. Try resetting the filters.</p>
          )}
          {view.chart === "list" && !!visible.length && <>
          <h2>Savings tracker</h2>
          <p className={styles.note}>Record each contribution once. Adjusting a goal never changes your bank balance.</p>
          <div className={`goals-grid ${styles.tracker}`}>
            {visible.map((g) => {
              const plan = plans[g.id];
              const track = g.status !== "active" ? g.status : g.on_track == null ? null : g.on_track ? "On track" : "Behind";
              const progress = planProgress(Math.round(+g.current_amount * 100), Math.round(+g.target_amount * 100), true);
              const direction = g.status === "completed" ? "release" : directions[g.id] ?? "contribute";
              return (
                <div className="tile goal-card" key={g.id}>
                  <div className="goal-card-top">
                    <div>
                      <span className="muted">{g.type === "save" ? "Savings goal" : g.type.replace("_", " ")}
                        {g.priority !== "medium" ? " · " + g.priority + " priority" : ""}{track ? " · " + track : ""}</span>
                      <h2>{g.name}</h2>
                      {g.notes && <p className="muted goal-notes">{g.notes}</p>}
                    </div>
                    <GoalRing pct={progress.fill} size={96} />
                  </div>

                  <div className="amount">
                    {formatMoney(g.current_amount, g.currency)}
                    <span className="goal-target"> / {formatMoney(g.target_amount, g.currency)}</span>
                  </div>
                  <p className="muted" style={{ marginTop: 6 }}>
                    {progress.label} · {formatMoney(g.remaining, g.currency)} left
                    {g.target_date && +g.monthly_needed > 0 ? ` · ${formatMoney(g.monthly_needed, g.currency)}/mo` : ""}
                  </p>

                  {g.target_date && g.status !== "completed" && <p className={styles.note}>Target date {g.target_date}
                    {g.days_left != null && (g.days_left < 0 ? ` · ${-g.days_left} days overdue` : ` · ${g.days_left} days left`)}
                  </p>}
                  {g.status !== "paused" && (
                  <form className={styles.adjust} onSubmit={e => { e.preventDefault(); void contribute(g); }}>
                    <select aria-label={"Adjustment for " + g.name} value={direction} disabled={busy}
                      onChange={e => setDirections({ ...directions, [g.id]: e.target.value as "release" | "contribute" })}>
                      {g.status !== "completed" && <option value="contribute">Set aside</option>}
                      {+g.current_amount > 0 && <option value="release">Release</option>}
                    </select>
                    <input
                      inputMode="decimal"
                      aria-label={"Amount for " + g.name}
                      placeholder={g.currency + " 0.00"}
                      disabled={busy}
                      value={contributeAmt[g.id] ?? ""}
                      onChange={(e) => setContributeAmt((m) => ({ ...m, [g.id]: e.target.value }))}
                    />
                    <button className="btn btn-primary" disabled={busy || !contributeAmt[g.id]}>Record</button>
                  </form>)}
                  {feedback?.id === g.id && <p role="status">{feedback.text}</p>}

                  <details>
                  <summary>Manage goal</summary>
                  <div className="goal-actions">
                    <button
                      type="button"
                      className="btn btn-ghost"
                      disabled={busy}
                      onClick={() => build(g.id)}
                    >
                      Build plan
                    </button>
                    {g.status === "active" ? (
                      <button
                        type="button"
                        className="btn btn-ghost"
                        disabled={busy}
                        onClick={() => setStatus(g.id, "paused")}
                      >
                        Pause
                      </button>
                    ) : g.status === "paused" ? (
                      <button
                        type="button"
                        className="btn btn-ghost"
                        disabled={busy}
                        onClick={() => setStatus(g.id, "active")}
                      >
                        Resume
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="btn btn-ghost"
                      disabled={busy}
                      onClick={() => remove(g.id)}
                    >
                      Delete
                    </button>
                  </div>
                  </details>

                  {plan && (
                    <div className="goal-plan">
                      <h3>Plan</h3>
                      <p>{plan.summary}</p>
                      <p className="muted">
                        Need {formatMoney(plan.monthly_surplus_needed, g.currency)}/month
                        {plan.projected_completion ? ` · finish by ${plan.projected_completion}` : ""}
                      </p>
                      <ul>
                        {plan.items.map((i) => (
                          <li key={i.id}>
                            <strong>{i.action}</strong>: {formatMoney(i.amount, g.currency)} — {i.rationale}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          </>}
        </FadeIn>
      )}
    </AppShell>
  );
}
