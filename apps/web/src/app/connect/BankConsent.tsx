import Link from "next/link";
import { useState, type ReactNode } from "react";

/** Children include the provider SDK and must stay unmounted until the user opts in. */
export function BankConsent({ provider, test, household, children }: {
  provider: "Plaid" | "Flinks"; test: boolean; household: string; children: ReactNode;
}) {
  const [accepted, setAccepted] = useState(false);
  if (accepted) return <>{children}</>;
  return <>
    <h2>{test ? `Test with ${provider}` : `Connect with ${provider}`}</h2>
    <p className="sub">
      {test
        ? "Use a simulated bank only. Never enter real banking details here."
        : `Review access and sign in with your bank through ${provider}. Woney can read activity and cannot move money.`}
    </p>
    <p style={{ overflowWrap: "anywhere" }}>
      Woney will import accounts, balances and transactions into <strong>{household || "your household"}</strong>.
      {test ? " Everyone in the household can see this activity." :
        " Live banking requires a private household you own, with no other members or sample data."}
    </p>
    {!test && <p><Link href="/account#households">Choose or create a personal household</Link></p>}
    {provider === "Plaid" && !test && <p>
      Woney uses this data to track spending and budgets. Select only the accounts you want to share.
      Have your Woney authenticator ready. Preparing a new connection uses one spot even if you cancel.
      Reconnecting an existing bank doesn’t use another spot.
    </p>}
    <p>Woney can refresh these records until you disconnect in Account. Imported activity stays in your household after you disconnect.</p>
    <p><Link href="/privacy" target="_blank" rel="noreferrer">How Woney uses your data</Link></p>
    <button type="button" className="btn btn-primary" onClick={() => setAccepted(true)}>
      Agree and continue
    </button>
  </>;
}
