import { bankVisitPath, isBankTarget } from "@woney/api-client";

const key = "woney.connectTab";

// A missing or malformed target on a mobile visit must not fall back to an ordinary web visit.
export function mobileBankTarget() {
  const { search, hash } = window.location;
  if (!new URLSearchParams(search).has("mobile") && !hash.startsWith("#target=")) return null;
  const target = hash.slice("#target=".length);
  return hash.startsWith("#target=") && isBankTarget(target) ? target : "";
}

// Only remember a method and an opaque match value, never an arbitrary redirect or an account ID.
export function rememberConnection(tab: string) {
  try {
    const target = mobileBankTarget();
    const method = new URLSearchParams(window.location.search).has("reconnect") ? "manage" : tab;
    sessionStorage.setItem(key, target === null ? method : method + ":" + target);
  } catch { /* Sign-in can still proceed. */ }
}

export function afterSignIn() {
  try {
    const [tab, target] = (sessionStorage.getItem(key) ?? "").split(":");
    sessionStorage.removeItem(key);
    if (target !== undefined) return bankVisitPath(tab, target);
    if (tab === "manage") return "/account#connections";
    if (tab && ["flinks", "plaid", "brokerages", "csv", "demo"].includes(tab)) return "/connect?tab=" + tab;
  } catch { /* Storage unavailable. */ }
  return "/dashboard";
}
