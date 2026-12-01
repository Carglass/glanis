import { EncryptedStorage, newDataKey, type WalletStorage } from "@glanis/patient-core";
import { File, Paths } from "expo-file-system";
import * as SecureStore from "expo-secure-store";

const DATA_KEY = "glanis.wallet.data-key";

/**
 * Native wallet storage (ADR-0005 §3): the wallet is encrypted with
 * XChaCha20-Poly1305 under a data key held by the platform keystore, and the
 * ciphertext lives in the app's private document directory.
 */
export function createWalletStorage(): { storage: WalletStorage; encrypted: true } {
  const file = new File(Paths.document, "wallet.sealed.json");
  const next = new File(Paths.document, "wallet.sealed.json.next");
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
  const storage = new EncryptedStorage(
    {
      // A save writes `.next` before replacing the wallet; if it was interrupted after the old wallet
      // was removed, the complete `.next` snapshot is the wallet (decryption authenticates it).
      read: async () => (file.exists ? file.text() : next.exists ? next.text() : null),
      // Write a complete snapshot beside the wallet, then swap it in: an interrupted save never
      // leaves a half-written wallet behind.
      write: async (data) => {
        await next.write(data);
        await next.move(file, { overwrite: true });
      },
    },
    dataKey,
  );
  return { storage, encrypted: true };
}
