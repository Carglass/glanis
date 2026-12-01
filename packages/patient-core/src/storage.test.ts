import { describe, expect, it } from "vitest";
import { emptyWallet } from "./state";
import { EncryptedStorage, firstValidWallet, newDataKey, openWallet, sealWallet } from "./storage";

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

  it("recovers from an interrupted save by taking the first snapshot that opens", () => {
    const key = newDataKey();
    const good = sealWallet(emptyWallet(), key);
    const torn = good.slice(0, Math.floor(good.length / 2));
    expect(firstValidWallet([null, good], key)?.index).toBe(1);
    expect(firstValidWallet([torn, good], key)?.index).toBe(1);
    expect(firstValidWallet([good, torn], key)?.index).toBe(0);
    expect(firstValidWallet([null, torn], key)).toBeNull();
  });
});
