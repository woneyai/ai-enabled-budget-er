import type { HouseholdResponse } from "@woney/api-client";
import { mobileBankTarget } from "./afterSignIn";
import { api } from "./api";

export const wrongBankTarget = "This browser couldn’t match your Woney account and household to the app. Sign out in this browser, then reopen the link from the app and sign in with the same account.";

/** The app opens a separate browser login. Verify the destination before exposing any bank actions. */
export async function mobileDestination(households: HouseholdResponse[]) {
  const target = mobileBankTarget();
  if (target === null) return undefined;
  if (!target) return null;
  for (const household of households) {
    if ((await api.getBankTarget(household.id)).target === target) return household;
  }
  return null;
}
