import type { AccountResponse, HoldingResponse, TransactionResponse } from "./types";
import { merchantLabel } from "./explore";

// Avoid inventing exchange rates. Give each currency its largest account first,
// then the second largest, and so on. Unpriced accounts come after balances.
export function accountPreview(accounts: AccountResponse[], limit = 5) {
  const ranks = new Map<string, number>();
  return accounts.slice().sort((a, b) =>
    a.currency.localeCompare(b.currency) ||
    Number(b.balance ?? -Infinity) - Number(a.balance ?? -Infinity)
  ).map(row => {
    const rank = row.balance == null ? Infinity : ranks.get(row.currency) || 0;
    ranks.set(row.currency, rank + 1);
    return { row, rank };
  }).sort((a, b) => a.rank - b.rank).slice(0, limit).map(({ row }) => row);
}

export function direction(change: number) {
  return change > 0 ? "↑" : change < 0 ? "↓" : "→";
}

export function bankingMovement(accounts: AccountResponse[], rows: TransactionResponse[], code: string) {
  const bank = accounts.filter(a => a.currency === code);
  const amount = bank.find(a => a.latest_amount != null)?.latest_amount ??
    rows.find(t => t.currency === code && bank.some(a => a.id === t.account_id))?.amount;
  return amount != null && Number.isFinite(+amount) ? +amount : null;
}

const day = 86400000;
// Reprice the current basket on common observation dates. Deposits and trades
// must not inflate daily price performance. Never interpolate an absent price.
export function portfolioSeries(accounts: AccountResponse[], positions: HoldingResponse[], code: string) {
  const selected = accounts.filter(a => a.currency === code);
  const basket = positions.filter(p => selected.some(a => a.id === p.account_id));
  if (!/^[A-Z]{3}$/.test(code) || code === "XXX" || !selected.length || selected.some(a => !basket.some(p => p.account_id === a.id))) return null;
  const date = basket[0].as_of?.slice(0, 10);
  if (!date || !Number.isFinite(Date.parse(date)) || basket.some(p =>
    p.currency !== code || p.as_of?.slice(0, 10) !== date || !(Number(p.price) > 0) || !(Number(p.market_value) > 0) || !(+p.quantity > 0)
  )) return null;
  const observations = basket.map(p => {
    const quotes = new Map((p.price_history || []).map(q => [q.date, +q.price]));
    quotes.set(date, Number(p.price));
    return quotes;
  });
  const points = Array.from(observations[0].keys()).sort().filter(d => d <= date &&
    observations.every(q => Number(q.get(d)) > 0)).map(d => ({
    date: d,
    // Reported market values include any instrument multiplier.
    value: basket.reduce((v, p, i) => v + Number(p.market_value) * Number(observations[i].get(d)) / Number(p.price), 0),
  })).filter(p => Number.isFinite(p.value) && p.value > 0);
  if (points.length < 2) return null;
  const previous = points[points.length - 2];
  const today = points[points.length - 1];
  const days = Math.round((Date.parse(date) - Date.parse(previous.date)) / day);
  const change = (today.value / previous.value - 1) * 100;
  const values = points.map(p => p.value);
  const low = Math.min(...values);
  const height = Math.max(...values) - low;
  const line = points.map((p, i) =>
    (i ? "L" : "M") + (2 + i * 96 / (points.length - 1)).toFixed(2) + " " +
    (height ? 32 - 28 * (p.value - low) / height : 18).toFixed(2)
  ).join(" ");
  return { change, date, days, line, points, label:
    direction(change) + " " + Math.abs(change).toFixed(2) + "% · " + (days === 1 ? "1 day" : days + " days") };
}

function expenses(rows: TransactionResponse[], currency: string) {
  return rows.filter(t => t.currency === currency && Number(t.amount) < 0 &&
    !/^(transfers?|credit card payments?|investments?)$/i.test(t.category_name?.trim() || ""));
}
function byCategory(rows: TransactionResponse[]) {
  const categories = new Map<string, number>();
  let total = 0;
  for (const row of rows) {
    const name = row.category_name || "Uncategorized";
    const amount = Math.round(-Number(row.amount) * 100);
    if (!Number.isSafeInteger(amount)) continue;
    total += amount;
    categories.set(name, (categories.get(name) || 0) + amount);
  }
  return { categories, total };
}

// Prior windows use calendar days, independent of DST. Treat a missing
// comparison as unknown rather than reporting a 100% improvement.
export function spendingChanges(rows: TransactionResponse[], currency: string, from: string, to: string) {
  const start = Date.parse(from), end = Date.parse(to);
  if (!(end >= start)) return null;
  const prior = new Date(start - (end - start + day)).toISOString().slice(0, 10);
  const sameCurrency = rows.filter(r => r.currency === currency && r.date <= to);
  const debits = expenses(sameCurrency, currency);
  const now = byCategory(debits.filter(r => r.date >= from));
  const then = byCategory(debits.filter(r => r.date >= prior && r.date < from));
  const comparable = sameCurrency.some(r => r.date >= prior && r.date < from) &&
    sameCurrency.some(r => r.date >= from);
  const changes = Array.from(new Set([...now.categories.keys(), ...then.categories.keys()])).map(name => {
    const current = (now.categories.get(name) || 0) / 100;
    const past = (then.categories.get(name) || 0) / 100;
    return { name, current, past, change: current - past };
  }).filter(c => c.change).sort((a, b) => Math.abs(b.change) - Math.abs(a.change));
  return { prior, from, to, comparable, changes: comparable ? changes : [], current: now.total / 100,
    previous: then.total / 100, change: (now.total - then.total) / 100 };
}

export function recurringPayments(rows: TransactionResponse[], currency: string, to: string) {
  const matches = new Map<string, TransactionResponse[]>();
  for (const row of expenses(rows, currency)) {
    if (row.date > to || Date.parse(to) - Date.parse(row.date) > 120 * day) continue;
    const name = merchantLabel(row).trim().toLowerCase();
    if (!name || name === "unknown") continue;
    const key = JSON.stringify([row.account_id, name]);
    const group = matches.get(key) ?? [];
    group.push(row);
    matches.set(key, group);
  }
  const result = [];
  for (const group of matches.values()) {
    if (group.length < 3) continue;
    const [a, b, c] = group.sort((x, y) => y.date.localeCompare(x.date));
    const gaps = [Date.parse(a.date) - Date.parse(b.date), Date.parse(b.date) - Date.parse(c.date)];
    const weekly = gaps.every(n => n >= 6 * day && n <= 8 * day);
    if (!weekly && !gaps.every(n => n >= 26 * day && n <= 35 * day)) continue;
    if (Date.parse(to) - Date.parse(a.date) > (weekly ? 9 : 36) * day) continue;
    result.push({ id: a.id, name: merchantLabel(a), date: a.date, interval: weekly ? "Weekly" : "Monthly",
      amount: -Number(a.amount), previous: -Number(b.amount) });
  }
  return result.sort((a, b) => b.amount - a.amount);
}
