"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { AccountResponse } from "@woney/api-client";
import { AppShell } from "@/components/ui";
import { CollectionView } from "@/components/CollectionView";
import { AccountList } from "@/components/AccountList";
import { api } from "@/lib/api";
import { isUnauthorized, userFacingError } from "@/lib/errors";

export default function AccountsPage() {
  const [accounts, set] = useState<AccountResponse[]>();
  const [household, identify] = useState("");
  const [masked, hide] = useState(true);
  const [error, fail] = useState("");
  const current = useRef(0);
  const router = useRouter();
  const refresh = useCallback(async () => {
    const id = ++current.current;
    fail("");
    try {
      const hid = (await api.listHouseholds())[0]?.id;
      if (!hid) throw new Error();
      const rows = await api.listAccounts(hid);
      if (current.current !== id) return;
      identify(hid);
      set(rows.filter(a => !a.hidden && a.sync_status !== "disconnected"));
    } catch (e) {
      if (id !== current.current) return;
      if (isUnauthorized(e)) { set(undefined); router.replace("/login"); }
      else fail(userFacingError(e, "Couldn’t load accounts."));
    }
  }, [router]);
  useEffect(() => {
    try { hide(localStorage.getItem("woney.hideAmounts") === "1"); } catch { /* keep amounts hidden */ }
    void refresh();
    return () => { current.current++; };
  }, [refresh]);
  return (
    <AppShell householdId={household} onRefresh={refresh}>
      <Link className="text-action" href="/dashboard">‹ Home</Link>
      <div className="page-header">
        <h1>Accounts</h1>
        <Link className="btn btn-primary" href="/connect">Add an activity</Link>
      </div>
      {error && <p className="error" role="alert">{error} <button className="text-action" onClick={refresh}>Retry</button></p>}
      {!accounts && !error && <p role="status">Loading accounts…</p>}
      {accounts && (accounts.length ?
        <CollectionView items={accounts} name={a => a.display_name || a.name} amount={a => a.balance} masked={masked} expanded>
          {rows => <AccountList rows={rows} masked={masked} />}
        </CollectionView> : <p>No visible accounts yet.</p>)}
    </AppShell>
  );
}
