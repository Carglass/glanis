import { newDataKey, resolveStoredWallet, sealWallet, type WalletStorage } from "@glanis/patient-core";
import { File, Paths } from "expo-file-system";
import * as SecureStore from "expo-secure-store";

const DATA_KEY = "glanis.wallet.data-key";

/**
 * Native wallet storage (ADR-0005 §3): the wallet is encrypted with
 * AES-256-GCM (ADR-0009 §5) under a data key held by the platform keystore, and the
 * ciphertext lives in the app's private document directory.
 */
export function createWalletStorage(): { storage: WalletStorage; encrypted: true } {
  // Fresh File objects every time: expo-file-system's move() re-points the source object at its
  // destination, so a reused object would end up aliasing the wallet itself.
  const primary = () => new File(Paths.document, "wallet.sealed.json");
  const staging = () => new File(Paths.document, "wallet.sealed.json.next");
  let key: Promise<string> | null = null;
  const dataKey = () => {
    key ??= (async () => {
      const existing = await SecureStore.getItemAsync(DATA_KEY);
      if (existing) return existing;
      const created = newDataKey();
      await SecureStore.setItemAsync(DATA_KEY, created, {
        keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
      });
      return created;
    })().catch((error: unknown) => {
      // A locked keychain is transient: try again on the next call instead of failing forever.
      key = null;
      throw error;
    });
    return key;
  };

  const storage: WalletStorage = {
    /** See resolveStoredWallet for the recovery rules; an unreadable existing wallet throws. */
    async load() {
      const read = async (f: File) => (f.exists ? f.text() : null);
      const found = resolveStoredWallet(await read(primary()), await read(staging()), await dataKey());
      // The staging snapshot won: make it the wallet before any save can overwrite it.
      if (found?.promoteStaging) await staging().move(primary(), { overwrite: true });
      return found?.state ?? null;
    },
    /** Writes a complete snapshot beside the wallet, then swaps it in. */
    async save(state) {
      const next = staging();
      await next.write(sealWallet(state, await dataKey()));
      await next.move(primary(), { overwrite: true });
    },
  };
  return { storage, encrypted: true };
}
