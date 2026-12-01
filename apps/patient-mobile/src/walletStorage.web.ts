import type { WalletState, WalletStorage } from "@glanis/patient-core";

const KEY = "glanis.wallet.dev";

/**
 * Development-only storage for the web build: browsers have no platform
 * keystore, so the wallet is NOT encrypted at rest here (ADR-0005 §3).
 */
export function createWalletStorage(): { storage: WalletStorage; encrypted: false } {
  const storage: WalletStorage = {
    async load() {
      try {
        const raw = globalThis.localStorage?.getItem(KEY);
        return raw ? (JSON.parse(raw) as WalletState) : null;
      } catch {
        return null;
      }
    },
    async save(state) {
      try {
        globalThis.localStorage?.setItem(KEY, JSON.stringify(state));
      } catch {}
    },
  };
  return { storage, encrypted: false };
}
