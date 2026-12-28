import type { TokenPair, TokenStorage } from "@woney/api-client";
import type * as SecureStore from "expo-secure-store";

type Keychain = Pick<typeof SecureStore, "getItem" | "setItem" | "deleteItemAsync">;

export class KeychainUnavailable extends Error {}

/** Only the refresh credential survives a restart. Read it inside the launch
 * flow so an unavailable keychain can be retried without restarting the app. */
export class SecureTokenStorage implements TokenStorage {
  private readonly vault: Keychain;
  private readonly key: string;
  private access: string | null = null;
  private refresh: string | null | undefined;
  private clearing = false;
  private onClear?: (cleared: boolean) => void;

  constructor(vault: Keychain, apiUrl: string) {
    this.vault = vault;
    const origin = apiUrl.replace(/\/+$/, "");
    // A development build must never send a production credential to a local server.
    this.key = origin === "https://woney-api.onrender.com"
      ? "woney.refresh"
      : "woney.refresh." + origin.replace(/[^a-zA-Z0-9.-]/g, c => "_" + c.charCodeAt(0).toString(16).padStart(4, "0"));
  }

  getAccessToken() {
    return this.access;
  }

  observeClear(listener: (cleared: boolean) => void) {
    this.onClear = listener;
    return () => { if (this.onClear === listener) this.onClear = undefined; };
  }

  getRefreshToken() {
    if (this.clearing) this.clear();
    if (this.refresh === undefined) {
      try {
        const saved = this.vault.getItem(this.key);
        const legacy = saved === null && this.key === "woney.refresh" ? this.vault.getItem("ledger.refresh") : null;
        this.refresh = (saved ?? legacy) || null;
      } catch {
        throw new KeychainUnavailable();
      }
    }
    return this.refresh;
  }

  private persist(value: string) {
    try {
      this.vault.setItem(this.key, value);
    } catch {
      throw new KeychainUnavailable();
    }
    if (this.key === "woney.refresh") {
      for (const name of ["ledger.refresh", "ledger.access", "woney.access"]) {
        void this.vault.deleteItemAsync(name).catch(() => undefined);
      }
    }
  }

  setTokens(tokens: TokenPair) {
    // A mobile session must receive both credentials. Never pair a new access
    // token with the previous user's refresh token.
    if (typeof tokens.access_token !== "string" || !tokens.access_token.trim() ||
        typeof tokens.refresh_token !== "string" || !tokens.refresh_token.trim()) {
      throw new Error("Incomplete mobile session");
    }
    this.persist(tokens.refresh_token);
    this.refresh = tokens.refresh_token;
    this.access = tokens.access_token;
  }

  clear() {
    this.access = null;
    this.refresh = null;
    this.clearing = true;
    // Overwrite synchronously. A pending delete could erase a new sign-in or
    // let an older credential reappear if the app quits while offline.
    try {
      this.persist("");
      this.clearing = false;
    } finally {
      this.onClear?.(!this.clearing);
    }
  }
}
