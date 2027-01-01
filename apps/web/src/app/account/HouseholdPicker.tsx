import { useRef, useState } from "react";
import { canLinkBank, type BankStatus, type HouseholdResponse } from "@woney/api-client";
import { api, switchHousehold } from "@/lib/api";

export function HouseholdPicker({ choices, status }: {
  choices: HouseholdResponse[]; status: BankStatus | null;
}) {
  const [selected, setSelected] = useState(choices[0]?.id);
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const locked = useRef(false);
  const live = (canLinkBank(status, "plaid") && status?.plaid_mode === "live")
    || (canLinkBank(status, "flinks") && status?.flinks_mode === "live");
  const statements = status?.private_beta === true && status.statements_enabled === true;
  const canCreate = live || statements;
  if (choices.length < 2 && !canCreate) return null;

  async function create() {
    if (!canCreate || locked.current) return;
    const label = name.trim();
    if (!label || choices.some(row => row.name.trim().toLowerCase() === label.toLowerCase())) {
      setError("Use a new name so you can tell your households apart.");
      return;
    }
    locked.current = true;
    setBusy(true);
    setError("");
    try {
      const household = await api.createHousehold(label);
      switchHousehold(household.id, "connect");
    } catch {
      // A lost reply may have already created the household. Avoid duplicate writes.
      setError("We couldn’t confirm creation. Reload Account and check the household list before trying again.");
      setBusy(false);
    }
  }

  return <section className="account-panel" id="households" style={{ marginBottom: 20, overflowWrap: "anywhere" }}>
    <h3>Household</h3>
    {choices[0] && <p className="panel-lede">This tab is using <strong>{choices[0].name}</strong>. Each household has its own activity, plans and chats.</p>}
    {choices.length > 1 && <form onSubmit={event => {
      event.preventDefault();
      if (!busy && selected && choices.some(row => row.id === selected)) switchHousehold(selected, "connect");
    }}>
      <div className="field">
        <label htmlFor="household-choice">Choose a household</label>
        <select id="household-choice" value={selected} disabled={busy} onChange={event => setSelected(event.target.value)}>
          {choices.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
        </select>
      </div>
      <button type="submit" className="btn btn-ghost" disabled={busy || selected === choices[0]?.id}>Switch household</button>
    </form>}
    {canCreate && <details style={{ marginTop: 12 }}>
      <summary style={{ paddingBlock: 12 }}>Create a personal household</summary>
      <p>{statements ? "Keep statements separate from sample activity and live bank connections." : "Use a separate household for live banks."} You’ll be its only member. Your current data stays where it is.</p>
      <form onSubmit={event => { event.preventDefault(); void create(); }}>
        <div className="field">
          <label htmlFor="new-household">Household name</label>
          <input id="new-household" required maxLength={120} value={name} disabled={busy}
            onChange={event => { setName(event.target.value); setError(""); }} />
        </div>
        {error && <p className="error" role="alert">{error} <button type="button" className="btn btn-ghost" onClick={() => window.location.reload()}>Reload Account</button></p>}
        <button type="submit" className="btn btn-primary" disabled={busy || locked.current}>
          {busy ? "Creating…" : "Create and switch"}
        </button>
      </form>
    </details>}
  </section>;
}
