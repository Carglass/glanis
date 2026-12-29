import {
  bytesEqual,
  Digest,
  makeCryptoNoble,
  OrganizationId,
  type OrgKeyRotation,
  type Signed,
  sign,
  utf8Encode,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";
import { makeAttachmentStore, memoryBlobStore } from "./attachments";
import { makeMemoryWalletBackend } from "./memory";
import { startSyncFiber } from "./sync-fiber";
import { connectionRow } from "./test-support";
import { makeKeyVault } from "./vault";
import { PatientWallet, WalletLockedError } from "./wallet";

const crypto = makeCryptoNoble();
const orgId = OrganizationId.make("org-harbor");
type KeyPair = ReturnType<typeof crypto.generateSigningKeyPair>;

const makeRotation = (from: KeyPair, to: KeyPair, validFrom: string): Signed<OrgKeyRotation> => {
  const body: OrgKeyRotation = {
    type: "org-key-rotation",
    organizationId: orgId,
    newKeyId: crypto.keyIdOf(to.publicKey),
    newPublicKey: to.publicKey,
    validFrom,
  };
  return { body, signatures: [crypto.sign(body, from.seed), crypto.sign(body, to.seed)] };
};

const checkpoint = (key: KeyPair, seq: number) =>
  sign(
    crypto,
    {
      type: "audit-checkpoint",
      organizationId: orgId,
      seq,
      head: Digest.make("A".repeat(64)),
      at: "2026-12-06T10:05:00.000Z",
    },
    key.seed,
  );

/** A key directory entry; the wallet reads only the key and its status. */
const keyEntry = (key: KeyPair, status: "active" | "retired" | "revoked") => ({
  keyId: crypto.keyIdOf(key.publicKey),
  publicKey: key.publicKey,
  status,
  validFrom: "2026-12-06T00:00:00.000Z",
  retiredAt: status === "retired" ? "2026-12-06T10:00:00.000Z" : null,
  revokedAt: status === "revoked" ? "2026-12-06T10:01:00.000Z" : null,
});

/** A node that serves only its key directory and an empty feed; `state` is read on each request. */
const nodeFetch =
  (
    state: () => {
      keys: ReturnType<typeof keyEntry>[];
      rotations: Signed<OrgKeyRotation>[];
      checkpoint: ReturnType<typeof checkpoint>;
    },
  ): typeof fetch =>
  async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const { keys, rotations, checkpoint } = state();
    const body = url.includes("/keys") ? { keys, rotations } : { entries: [], checkpoint };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };

describe("granular WalletRepo, KeyVault and AttachmentStore", () => {
  it("writes zero rows on empty sync polls and writes only changed rows on updates", async () => {
    const backend = makeMemoryWalletBackend({ crypto });
    const orgKey = crypto.generateSigningKeyPair();
    const patientKey = await Effect.runPromise(backend.vault.generate(orgId, "active"));
    await Effect.runPromise(
      backend.repo.commit([
        connectionRow(crypto, orgId, orgKey, patientKey, { lastSyncedAt: "2026-12-06T10:00:00.000Z" }),
        { table: "cursors", key: orgId, value: { organizationId: orgId, cursor: 5, lastNewsSeq: 5 } },
      ]),
    );

    const node = { keys: [keyEntry(orgKey, "active")], rotations: [], checkpoint: checkpoint(orgKey, 5) };
    const wallet = await PatientWallet.open(backend, {
      crypto,
      fetch: nodeFetch(() => node),
      now: () => new Date("2026-12-06T10:05:00.000Z"),
    });
    // First sync caches the pinned org key chain (1 row write), then subsequent idle polls MUST write ZERO rows.
    await wallet.sync();
    const commitsAfterFirst = backend.repo.stats.commits;
    const writesAfterFirst = backend.repo.stats.writes;

    await wallet.sync();
    await wallet.sync();
    expect(backend.repo.stats.commits).toBe(commitsAfterFirst);
    expect(backend.repo.stats.writes).toBe(writesAfterFirst);
    // In-memory checkpoint and poll time are still updated without touching storage.
    expect(wallet.lastSyncedAt(orgId)).toBe("2026-12-06T10:05:00.000Z");
    expect(wallet.checkpoints(orgId).at(-1)?.body.seq).toBe(5);

    // Updating metadata writes only the single `meta` row in one commit.
    await wallet.updateMeta({ lastBackupAt: "2026-12-06T10:06:00.000Z" });
    expect(backend.repo.stats.commits).toBe(commitsAfterFirst + 1);
    expect(backend.repo.stats.writes).toBe(writesAfterFirst + 1);

    // Closing the wallet prevents any later mutation.
    await wallet.close();
    await expect(wallet.updateMeta({ lastBackupAt: "2026-12-06T10:07:00.000Z" })).rejects.toBeInstanceOf(
      WalletLockedError,
    );
  });

  it("enforces KeyVault AAD binding, key-status restrictions, and AttachmentStore tamper detection", async () => {
    const backend = makeMemoryWalletBackend({ crypto });
    const orgA = OrganizationId.make("org-a");
    const orgB = OrganizationId.make("org-b");
    const keyA = await Effect.runPromise(backend.vault.generate(orgA, "active"));

    // Tampering with AAD (moving sealed ciphertext to another organizationId) fails authentication.
    const stored = backend.vaultStore.entries.get(`${orgA}\u0000${keyA.keyId}`);
    expect(stored).toBeDefined();
    await backend.vaultStore.putKeys([{ ...(stored as NonNullable<typeof stored>), organizationId: orgB }]);
    await expect(Effect.runPromise(backend.vault.sign(orgB, keyA.keyId, { type: "grant" }))).rejects.toMatchObject({
      reason: "corrupt",
    });

    // Opening with a different vault key fails with corrupt.
    const wrongVault = makeKeyVault(backend.vaultStore, crypto.randomBytes(32), crypto);
    await expect(Effect.runPromise(wrongVault.sign(orgA, keyA.keyId, { type: "grant" }))).rejects.toMatchObject({
      reason: "corrupt",
    });

    // AttachmentStore encrypts each file under a random key and authenticates its ID.
    const blobs = memoryBlobStore();
    const store = makeAttachmentStore(blobs, crypto);
    const payload = utf8Encode("ECG trace bytes");
    const a1 = await Effect.runPromise(store.put(payload));
    const a2 = await Effect.runPromise(store.put(payload));
    expect(bytesEqual(a1.key, a2.key)).toBe(false);
    expect(bytesEqual(await Effect.runPromise(store.get(a1.id, a1.key)), payload)).toBe(true);
    await expect(Effect.runPromise(store.get(a1.id, a2.key))).rejects.toMatchObject({ reason: "corrupt" });
    // Tamper with a ciphertext byte on disk.
    const raw = blobs.files.get(a1.id) as Uint8Array;
    raw[raw.length - 1] = (raw.at(-1) ?? 0) ^ 1;
    await expect(Effect.runPromise(store.get(a1.id, a1.key))).rejects.toMatchObject({ reason: "corrupt" });
    await Effect.runPromise(store.remove(a1.id));
    await expect(Effect.runPromise(store.get(a1.id, a1.key))).rejects.toMatchObject({ reason: "not-found" });
  });

  it("retains observed org key revocations monotonically across stale directory refreshes", async () => {
    const backend = makeMemoryWalletBackend({ crypto });
    const k1 = crypto.generateSigningKeyPair();
    const k2 = crypto.generateSigningKeyPair();
    const k2Id = crypto.keyIdOf(k2.publicKey);
    const rot12 = makeRotation(k1, k2, "2026-12-06T10:00:00.000Z");
    const patientKey = await Effect.runPromise(backend.vault.generate(orgId, "active"));
    await Effect.runPromise(backend.repo.commit([connectionRow(crypto, orgId, k1, patientKey)]));

    let dirMode: "revoked" | "omitted" | "stale-active" = "revoked";
    const cpByK1 = checkpoint(k1, 1);
    const cpByK2 = checkpoint(k2, 1);
    const mockFetch = nodeFetch(() =>
      dirMode === "omitted"
        ? { keys: [keyEntry(k1, "active")], rotations: [], checkpoint: cpByK1 }
        : {
            keys: [keyEntry(k1, "retired"), keyEntry(k2, dirMode === "stale-active" ? "active" : "revoked")],
            rotations: [rot12],
            checkpoint: cpByK2,
          },
    );

    const wallet = await PatientWallet.open(backend, { crypto, fetch: mockFetch });
    // 1. Directory revokes k2 -> wallet persists k2 in conn.revokedOrgKeys immediately and rejects cpByK2.
    await expect(wallet.sync()).rejects.toThrow(/changed its security key/);
    expect(wallet.organizationKeys(orgId).find((k) => k.keyId === k2Id)?.status).toBe("revoked");
    expect(wallet.connections()[0]?.revokedOrgKeys).toContain(k2Id);

    // 1b. Close & reopen the wallet immediately after that failed sync: the persisted revocation MUST survive!
    await wallet.close();
    const reopened = await PatientWallet.open(backend, { crypto, fetch: mockFetch });
    expect(reopened.connections()[0]?.revokedOrgKeys).toContain(k2Id);

    // 2. An intermediate response omits rot12 entirely -> chain shrinks to [k1], but revokedOrgKeys stays intact.
    dirMode = "omitted";
    await reopened.sync();
    expect(reopened.connections()[0]?.revokedOrgKeys).toContain(k2Id);

    // 3. A later response re-introduces rot12 claiming k2 is active -> wallet still rejects k2!
    dirMode = "stale-active";
    await expect(reopened.sync()).rejects.toThrow(/changed its security key/);
    expect(reopened.organizationKeys(orgId).find((k) => k.keyId === k2Id)?.status).toBe("revoked");

    // 4. Even when a directory reports a revocation alongside a fork (so followOrgKeyChain throws
    //    OrgKeyChainError and leaves the cached chain unchanged), trustedKeys applies conn.revokedOrgKeys
    //    and rejects checkpoints signed by the newly revoked key!
    const forkBackend = makeMemoryWalletBackend({ crypto });
    const fkPatient = await Effect.runPromise(forkBackend.vault.generate(orgId, "active"));
    const kFork = crypto.generateSigningKeyPair();
    const forkRot = makeRotation(k1, kFork, "2026-12-06T10:02:00.000Z");
    await Effect.runPromise(
      forkBackend.repo.commit([
        connectionRow(crypto, orgId, k1, fkPatient),
        {
          table: "orgKeys",
          key: JSON.stringify([orgId, crypto.keyIdOf(k1.publicKey)]),
          value: {
            organizationId: orgId,
            position: 0,
            keyId: crypto.keyIdOf(k1.publicKey),
            publicKey: k1.publicKey,
            status: "retired",
            rotation: null,
          },
        },
        {
          table: "orgKeys",
          key: JSON.stringify([orgId, k2Id]),
          value: {
            organizationId: orgId,
            position: 1,
            keyId: k2Id,
            publicKey: k2.publicKey,
            status: "active",
            rotation: rot12,
          },
        },
      ]),
    );
    const forkFetch = nodeFetch(() => ({
      keys: [keyEntry(k1, "retired"), keyEntry(k2, "revoked")],
      rotations: [rot12, forkRot],
      checkpoint: cpByK2,
    }));
    const walletFork = await PatientWallet.open(forkBackend, { crypto, fetch: forkFetch });
    await expect(walletFork.sync()).rejects.toThrow(/has more than one successor/i);
    expect(walletFork.checkpoints(orgId)).toEqual([]);
    expect(walletFork.connections()[0]?.revokedOrgKeys).toContain(k2Id);
  });
});

describe("Effect sync fiber", () => {
  it("backs off exponentially on failure, wakes immediately on manual trigger, and stops immediately on lock", async () => {
    let attempts = 0;
    const errors: unknown[] = [];
    let successes = 0;
    const timestamps: number[] = [];

    const handle = startSyncFiber({
      intervalMs: 60_000,
      backoffInitialMs: 25,
      backoffMaxMs: 200,
      sync: async () => {
        attempts++;
        timestamps.push(Date.now());
        if (attempts <= 2) throw new Error(`transient-${attempts}`);
      },
      onError: (e) => errors.push(e),
      onSuccess: () => {
        successes++;
      },
    });

    // Wait until the third attempt succeeds after exponential backoff (25 ms, then 50 ms).
    for (let i = 0; i < 40 && successes === 0; i++) await new Promise((r) => setTimeout(r, 15));
    expect(attempts).toBe(3);
    expect(errors).toHaveLength(2);
    expect(successes).toBe(1);
    expect((timestamps[2] ?? 0) - (timestamps[1] ?? 0)).toBeGreaterThanOrEqual(35);

    // Manual wake interrupts the 60 s idle sleep immediately.
    handle.wake();
    for (let i = 0; i < 20 && successes < 2; i++) await new Promise((r) => setTimeout(r, 10));
    expect(successes).toBe(2);

    // Stopping interrupts the fiber immediately and prevents further runs.
    await handle.stop();
    const afterStop = attempts;
    handle.wake();
    await new Promise((r) => setTimeout(r, 40));
    expect(attempts).toBe(afterStop);
  });
});
