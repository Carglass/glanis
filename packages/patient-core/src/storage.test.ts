import { describe, expect, it } from "vitest";
import { emptyWallet } from "./state";
import { EncryptedStorage, newDataKey, openWallet, resolveStoredWallet, sealWallet } from "./storage";

describe("wallet encryption (ADR-0005 §3)", () => {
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
});
