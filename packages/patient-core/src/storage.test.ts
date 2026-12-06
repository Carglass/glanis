import { describe, expect, it } from "vitest";
import { emptyWallet } from "./state";
import { EncryptedStorage, newDataKey, openWallet, resolveStoredWallet, sealWallet } from "./storage";

describe("wallet encryption (AES-256-GCM, ADR-0009 §1)", () => {
  it("round-trips and never stores plaintext", async () => {
    let blob: string | null = null;
    const key = newDataKey();
    const storage = new EncryptedStorage(
      {
        read: async () => blob,
        write: async (d) => {
          blob = d;
        },
      },
      async () => key,
    );
    const state = emptyWallet();
    state.connections.x = { organizationName: "Harbor Family Clinic" } as never;
    await storage.save(state);
    expect(blob).not.toContain("Harbor");
    expect(await storage.load()).toEqual(state);
  });

  it("rejects the wrong key and tampered ciphertext", () => {
    const key = newDataKey();
    const sealed = sealWallet(emptyWallet(), key);
    expect(openWallet(sealed, key)).toEqual(emptyWallet());
    expect(() => openWallet(sealed, newDataKey())).toThrow();
    const parsed = JSON.parse(sealed);
    const flipped = (parsed.ciphertext[0] === "0" ? "1" : "0") + parsed.ciphertext.slice(1);
    expect(() => openWallet(JSON.stringify({ ...parsed, ciphertext: flipped }), key)).toThrow();
  });

  it("recovers from interrupted saves and never silently replaces an unreadable wallet", () => {
    const key = newDataKey();
    const good = sealWallet(emptyWallet(), key);
    const torn = good.slice(0, Math.floor(good.length / 2));
    expect(resolveStoredWallet(good, null, key)?.promoteStaging).toBe(false);
    expect(resolveStoredWallet(good, torn, key)?.promoteStaging).toBe(false);
    // The old wallet was removed before the snapshot moved in: take the snapshot, promote it.
    expect(resolveStoredWallet(null, good, key)?.promoteStaging).toBe(true);
    // A corrupt primary with a good snapshot: the snapshot wins and is promoted.
    expect(resolveStoredWallet(torn, good, key)?.promoteStaging).toBe(true);
    // First save cut short, or nothing stored yet: a new wallet.
    expect(resolveStoredWallet(null, torn, key)).toBeNull();
    expect(resolveStoredWallet(null, null, key)).toBeNull();
    // A wallet exists but nothing opens it (corruption, lost key): an error, not an empty wallet.
    expect(() => resolveStoredWallet(torn, null, key)).toThrow();
    expect(() => resolveStoredWallet(good, null, newDataKey())).toThrow();
    // The swap was interrupted and the key is unavailable: the complete snapshot is still the wallet.
    expect(() => resolveStoredWallet(null, good, newDataKey())).toThrow();
  });

  it("discards a complete wallet in the retired XChaCha20-Poly1305 format instead of refusing to open", () => {
    const key = newDataKey();
    const retired = JSON.stringify({
      format: "glanis-wallet/xchacha20poly1305/v1",
      nonce: "00".repeat(24),
      ciphertext: "ab".repeat(64),
    });
    expect(resolveStoredWallet(retired, null, key)).toBeNull();
    expect(resolveStoredWallet(retired, retired, key)).toBeNull();
    // A current-format snapshot next to a retired primary still wins.
    const good = sealWallet(emptyWallet(), key);
    expect(resolveStoredWallet(retired, good, key)?.promoteStaging).toBe(true);
    // A primary that is not a complete envelope of any known format is still an error, as before.
    expect(() => resolveStoredWallet(retired.slice(0, 20), null, key)).toThrow();
  });

  it("seals with a 96-bit nonce and authenticates the format tag", () => {
    const key = newDataKey();
    const sealed = JSON.parse(sealWallet(emptyWallet(), key));
    expect(sealed.format).toBe("glanis-wallet/aes-256-gcm/v2");
    expect(sealed.nonce).toMatch(/^[0-9a-f]{24}$/);
    expect(() =>
      openWallet(JSON.stringify({ ...sealed, format: "glanis-wallet/xchacha20poly1305/v1" }), key),
    ).toThrow();
  });
});
