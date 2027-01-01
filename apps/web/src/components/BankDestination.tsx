import type { HouseholdResponse } from "@woney/api-client";
import { switchHousehold } from "@/lib/api";

export function BankDestination({ household }: { household: HouseholdResponse }) {
  return <main className="auth">
    <section className="card connect-card">
      <h2>Switch households?</h2>
      <p style={{ overflowWrap: "anywhere" }}>This link is for <strong>{household.name}</strong>. Open this household in this tab to continue.</p>
      <button className="btn btn-primary" onClick={() => switchHousehold(household.id, "current")}>
        Switch household
      </button>
    </section>
  </main>;
}
