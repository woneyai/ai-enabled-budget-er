import type { BankStatus } from "./types";

/** A configured provider alone cannot open linking in a private beta. */
export function canLinkBank(status: BankStatus | null | undefined, provider: string) {
  if (!status || status.bank_linking_enabled === false) return false;
  if (status.private_beta && status.bank_linking_enabled !== true) return false;
  const mode = provider === "plaid" ? status.plaid_mode : provider === "flinks" ? status.flinks_mode : undefined;
  return mode === "test" || mode === "live";
}

/** Non-authorizing, opaque account/household match. Never use this value as a credential. */
export function isBankTarget(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

/** The fragment stays local to the browser. The marker makes a dropped fragment fail closed. */
export function bankVisitPath(method: string, target: string) {
  if (!isBankTarget(target)) throw new Error("Invalid bank destination.");
  if (method === "manage") return "/account?mobile=1#target=" + target;
  if (!["plaid", "flinks", "brokerages"].includes(method)) throw new Error("Invalid bank method.");
  return "/connect?tab=" + method + "&mobile=1#target=" + target;
}
