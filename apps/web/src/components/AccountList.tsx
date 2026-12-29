import Link from "next/link";
import type { AccountResponse } from "@woney/api-client";
import { BankLogo } from "./BankLogo";
import { formatMoney as showMoney, needsSync } from "@/lib/ui";

export function AccountList({ rows, masked }: { rows: AccountResponse[]; masked: boolean }) {
  const formatMoney = (amount: string | null, currency: string) => masked ? "••••" : showMoney(amount, currency);
  return (
    <div className="list-card">
      {rows.map((a) => (
        <Link className="book-row" href={"/accounts/" + a.id} key={a.id}>
          <BankLogo institutionName={a.institution_name || a.name} size={38} />
          <span>
            {a.display_name || a.name}
            <small>
              {a.provider === "demo" ? "Demo" : a.institution_name || a.type}
              {a.masked_number && " ••" + a.masked_number}
              {a.sync_status === "reauth" ? " · Sign in again in Account"
                : a.sync_status === "pending" ? " · Sync pending"
                  : needsSync(a) && " · Refresh needed"}
            </small>
          </span>
          <b>
            {a.provider === "csv" && a.balance == null
              ? "Activity only"
              : formatMoney(a.balance, a.currency)}
          </b>
        </Link>
      ))}
    </div>
  );
}
