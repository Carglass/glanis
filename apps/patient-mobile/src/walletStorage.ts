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
  const dataKey = async () => {
    const existing = await SecureStore.getItemAsync(DATA_KEY);
    if (existing) return existing;
    const key = newDataKey();
    await SecureStore.setItemAsync(DATA_KEY, key, { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY });
    return key;
  };
  const storage = new EncryptedStorage(
    {
      read: async () => (file.exists ? file.text() : null),
      write: (data) => file.write(data),
    },
    dataKey,
  );
  return { storage, encrypted: true };
}
