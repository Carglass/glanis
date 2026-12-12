import {
  type AuditCheckpoint,
  bytesEqual,
  Digest,
  followOrgKeyChain,
  makeCryptoNoble,
  OrganizationId,
  OrgKeyChainError,
  type OrgKeyRotation,
  type Signed,
  Subject,
  sign,
  trustedOrgKeys,
  utf8Encode,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { makeAttachmentStore, memoryBlobStore } from "./attachments";
import { makeMemoryWalletBackend } from "./memory";
import { startSyncFiber } from "./sync-fiber";
import { makeKeyVault } from "./vault";
import { deliveryBatches, PatientWallet, packDeliveryBatches, WalletLockedError } from "./wallet";

const crypto = makeCryptoNoble();

describe("delivery batches", () => {
  it("bounds each request by record count and by serialized size", () => {
    const small = Array.from({ length: 1201 }, (_, i) => ({ i }));
    expect(deliveryBatches(small).map((b) => b.length)).toEqual([500, 500, 201]);

    // 600-byte bundles under a 2000-byte budget: three per request.
    const large = Array.from({ length: 7 }, () => ({ text: "x".repeat(589) }));
    expect(deliveryBatches(large, 2000).map((b) => b.length)).toEqual([3, 3, 1]);

    // A bundle larger than the budget still goes, alone.
    expect(deliveryBatches([{ a: 1 }, { text: "x".repeat(5000) }, { b: 2 }], 2000).map((b) => b.length)).toEqual([
      1, 1, 1,
    ]);
  });

  it("deduplicates shared (sourceLink, binding) proofs per batch in packDeliveryBatches", () => {
    const proofA = { sourceLink: { body: { id: "a" } }, binding: { body: { id: "a" } } };
    const proofB = { sourceLink: { body: { id: "b" } }, binding: { body: { id: "b" } } };
    const makeBundle = (i: number, proof: typeof proofA) =>
      ({
        version: {
          header: { body: { versionId: `v-${i}`, organizationId: proof.sourceLink.body.id } },
          content: { title: `R${i}` },
        },
        sourceLink: proof.sourceLink,
        binding: proof.binding,
        labelAssertions: [],
        restrictions: [],
      }) as never;
    const packed = packDeliveryBatches([
      makeBundle(1, proofA),
      makeBundle(2, proofA),
      makeBundle(3, proofB),
      makeBundle(4, proofA),
    ]);
    expect(packed).toHaveLength(1);
    const batch = packed[0];
    expect(batch?.proofs).toHaveLength(2);
    expect(batch?.bundles.map((b) => b.proofIndex)).toEqual([0, 0, 1, 0]);
    // Empty labelAssertions and restrictions are omitted from wire items.
    const first = batch?.bundles[0] as object | undefined;
    expect(first).toBeDefined();
    expect("labelAssertions" in (first ?? {})).toBe(false);
    expect("restrictions" in (first ?? {})).toBe(false);
  });
});

describe("granular WalletRepo, KeyVault and AttachmentStore", () => {
  it("writes zero rows on empty sync polls and writes only changed rows on updates", async () => {
    const backend = makeMemoryWalletBackend({ crypto });
    const orgId = OrganizationId.make("org-harbor");
    const orgKey = crypto.generateSigningKeyPair();
    const patientKey = await Effect.runPromise(backend.vault.generate(orgId, "active"));
    const subject = Subject.make("subj-1");
    const linkStatement = sign(
      crypto,
      {
        type: "link-statement",
        organizationId: orgId,
        subject,
        patientKey: patientKey.publicKey,
        issuedAt: "2026-12-06T10:00:00.000Z",
      },
      orgKey.seed,
    );
    await Effect.runPromise(
      backend.repo.commit([
        {
          table: "connections",
          key: orgId,
          value: {
            organizationId: orgId,
            organizationName: "Harbor Clinic",
            organizationKey: orgKey.publicKey,
            nodeUrl: "https://harbor.test",
            nodeId: "node-harbor",
            subject,
            keyId: patientKey.keyId,
            publicKey: patientKey.publicKey,
            linkGeneration: 1,
            linkStatement,
            deviceToken: "tok-1",
            status: "active",
            lastSyncedAt: "2026-12-06T10:00:00.000Z",
            discovery: { include: [], exclude: [] },
            manifest: { categories: [], issuedAt: "2026-12-06T10:00:00.000Z", acknowledged: true },
          },
        },
        { table: "cursors", key: orgId, value: { organizationId: orgId, cursor: 5, lastNewsSeq: 5 } },
      ]),
    );

    const checkpoint: Signed<AuditCheckpoint> = sign(
      crypto,
      {
        type: "audit-checkpoint",
        organizationId: orgId,
        seq: 5,
        head: Digest.make("A".repeat(64)),
        at: "2026-12-06T10:05:00.000Z",
      },
      orgKey.seed,
    );
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/keys")) {
        return new Response(
          JSON.stringify({
            organizationId: orgId,
            keys: [
              {
                keyId: crypto.keyIdOf(orgKey.publicKey),
                publicKey: orgKey.publicKey,
                status: "active",
                validFrom: "2026-12-06T00:00:00.000Z",
                retiredAt: null,
                revokedAt: null,
              },
            ],
            rotations: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ entries: [], checkpoint }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const wallet = await PatientWallet.open(backend, {
      crypto,
      fetch: mockFetch,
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
    raw[raw.length - 1] = (raw[raw.length - 1] ?? 0) ^ 1;
    await expect(Effect.runPromise(store.get(a1.id, a1.key))).rejects.toMatchObject({ reason: "corrupt" });
    await Effect.runPromise(store.remove(a1.id));
    await expect(Effect.runPromise(store.get(a1.id, a1.key))).rejects.toMatchObject({ reason: "not-found" });
  });

  it("follows dual-signed org key chains (active, retired, revoked) and fails closed on forks or unchained keys", () => {
    const orgId = OrganizationId.make("org-harbor");
    const k1 = crypto.generateSigningKeyPair();
    const k2 = crypto.generateSigningKeyPair();
    const k3 = crypto.generateSigningKeyPair();
    const rogue = crypto.generateSigningKeyPair();

    const makeRotation = (
      from: ReturnType<typeof crypto.generateSigningKeyPair>,
      to: ReturnType<typeof crypto.generateSigningKeyPair>,
      validFrom: string,
    ): Signed<OrgKeyRotation> => {
      const body: OrgKeyRotation = {
        type: "org-key-rotation",
        organizationId: orgId,
        newKeyId: crypto.keyIdOf(to.publicKey),
        newPublicKey: to.publicKey,
        validFrom,
      };
      return {
        body,
        signatures: [crypto.sign(body, from.seed), crypto.sign(body, to.seed)],
      };
    };

    const r12 = makeRotation(k1, k2, "2026-12-06T10:00:00.000Z");
    const r23 = makeRotation(k2, k3, "2026-12-06T11:00:00.000Z");
    const rogueRot = makeRotation(rogue, k3, "2026-12-06T11:00:00.000Z");

    // Normal chain: k1 retired, k2 retired, k3 active; all three trusted; unchained rogue ignored.
    const chain = followOrgKeyChain(crypto, orgId, k1.publicKey, [r23, r12, rogueRot]);
    expect(chain.map((k) => [k.publicKey, k.status])).toEqual([
      [k1.publicKey, "retired"],
      [k2.publicKey, "retired"],
      [k3.publicKey, "active"],
    ]);
    expect(trustedOrgKeys(chain)).toEqual([k1.publicKey, k2.publicKey, k3.publicKey]);

    // Revoking k2 stops the chain at k2 (never follows past a compromised key) and excludes k2 from trusted keys.
    const revokedChain = followOrgKeyChain(
      crypto,
      orgId,
      k1.publicKey,
      [r12, r23],
      new Set([crypto.keyIdOf(k2.publicKey)]),
    );
    expect(revokedChain.map((k) => [k.publicKey, k.status])).toEqual([
      [k1.publicKey, "retired"],
      [k2.publicKey, "revoked"],
    ]);
    expect(trustedOrgKeys(revokedChain)).toEqual([k1.publicKey]);

    // Fork: two distinct successors from k1 fail closed.
    const forkRot = makeRotation(k1, rogue, "2026-12-06T10:05:00.000Z");
    expect(() => followOrgKeyChain(crypto, orgId, k1.publicKey, [r12, forkRot])).toThrow(OrgKeyChainError);
  });

  it("retains observed org key revocations monotonically across stale directory refreshes", async () => {
    const backend = makeMemoryWalletBackend({ crypto });
    const orgId = OrganizationId.make("org-harbor");
    const k1 = crypto.generateSigningKeyPair();
    const k2 = crypto.generateSigningKeyPair();
    const k2Id = crypto.keyIdOf(k2.publicKey);
    const rotBody: OrgKeyRotation = {
      type: "org-key-rotation",
      organizationId: orgId,
      newKeyId: k2Id,
      newPublicKey: k2.publicKey,
      validFrom: "2026-12-06T10:00:00.000Z",
    };
    const rot12: Signed<OrgKeyRotation> = {
      body: rotBody,
      signatures: [crypto.sign(rotBody, k1.seed), crypto.sign(rotBody, k2.seed)],
    };
    const patientKey = await Effect.runPromise(backend.vault.generate(orgId, "active"));
    const subject = Subject.make("subj-mono");
    await Effect.runPromise(
      backend.repo.commit([
        {
          table: "connections",
          key: orgId,
          value: {
            organizationId: orgId,
            organizationName: "Harbor Clinic",
            organizationKey: k1.publicKey,
            nodeUrl: "https://harbor.test",
            nodeId: "node-harbor",
            subject,
            keyId: patientKey.keyId,
            publicKey: patientKey.publicKey,
            linkGeneration: 1,
            linkStatement: sign(
              crypto,
              {
                type: "link-statement",
                organizationId: orgId,
                subject,
                patientKey: patientKey.publicKey,
                issuedAt: "2026-12-06T09:00:00.000Z",
              },
              k1.seed,
            ),
            deviceToken: "tok-mono",
            status: "active",
            lastSyncedAt: null,
            discovery: { include: [], exclude: [] },
            manifest: { categories: [], issuedAt: "2026-12-06T09:00:00.000Z", acknowledged: true },
          },
        },
      ]),
    );

    let dirMode: "revoked" | "omitted" | "stale-active" = "revoked";
    const cpByK2 = sign(
      crypto,
      {
        type: "audit-checkpoint",
        organizationId: orgId,
        seq: 1,
        head: Digest.make("A".repeat(64)),
        at: "2026-12-06T10:05:00.000Z",
      },
      k2.seed,
    );
    const cpByK1 = sign(
      crypto,
      {
        type: "audit-checkpoint",
        organizationId: orgId,
        seq: 1,
        head: Digest.make("A".repeat(64)),
        at: "2026-12-06T10:05:00.000Z",
      },
      k1.seed,
    );
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/keys")) {
        const keys =
          dirMode === "omitted"
            ? [
                {
                  keyId: crypto.keyIdOf(k1.publicKey),
                  publicKey: k1.publicKey,
                  status: "active",
                  validFrom: "2026-12-06T00:00:00.000Z",
                  retiredAt: null,
                  revokedAt: null,
                },
              ]
            : [
                {
                  keyId: crypto.keyIdOf(k1.publicKey),
                  publicKey: k1.publicKey,
                  status: "retired",
                  validFrom: "2026-12-06T00:00:00.000Z",
                  retiredAt: "2026-12-06T10:00:00.000Z",
                  revokedAt: null,
                },
                {
                  keyId: k2Id,
                  publicKey: k2.publicKey,
                  status: dirMode === "stale-active" ? "active" : "revoked",
                  validFrom: "2026-12-06T10:00:00.000Z",
                  retiredAt: null,
                  revokedAt: dirMode === "stale-active" ? null : "2026-12-06T10:01:00.000Z",
                },
              ];
        return new Response(
          JSON.stringify({
            organizationId: orgId,
            keys,
            rotations: dirMode === "omitted" ? [] : [rot12],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ entries: [], checkpoint: dirMode === "omitted" ? cpByK1 : cpByK2 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const wallet = await PatientWallet.open(backend, { crypto, fetch: mockFetch });
    // 1. Directory revokes k2 -> wallet persists k2 in conn.revokedOrgKeys immediately and rejects cpByK2.
    await expect(wallet.sync()).rejects.toThrow(/does not verify/i);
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
    await expect(reopened.sync()).rejects.toThrow(/does not verify/i);
    expect(reopened.organizationKeys(orgId).find((k) => k.keyId === k2Id)?.status).toBe("revoked");

    // 4. Even when a directory reports a revocation alongside a fork (so followOrgKeyChain throws
    //    OrgKeyChainError and leaves the cached chain unchanged), trustedKeys applies conn.revokedOrgKeys
    //    and rejects checkpoints signed by the newly revoked key!
    const forkBackend = makeMemoryWalletBackend({ crypto });
    const fkPatient = await Effect.runPromise(forkBackend.vault.generate(orgId, "active"));
    const kFork = crypto.generateSigningKeyPair();
    const forkRotBody: OrgKeyRotation = {
      type: "org-key-rotation",
      organizationId: orgId,
      newKeyId: crypto.keyIdOf(kFork.publicKey),
      newPublicKey: kFork.publicKey,
      validFrom: "2026-12-06T10:02:00.000Z",
    };
    const forkRot: Signed<OrgKeyRotation> = {
      body: forkRotBody,
      signatures: [crypto.sign(forkRotBody, k1.seed), crypto.sign(forkRotBody, kFork.seed)],
    };
    await Effect.runPromise(
      forkBackend.repo.commit([
        {
          table: "connections",
          key: orgId,
          value: {
            organizationId: orgId,
            organizationName: "Harbor Clinic",
            organizationKey: k1.publicKey,
            nodeUrl: "https://harbor.test",
            nodeId: "node-harbor",
            subject,
            keyId: fkPatient.keyId,
            publicKey: fkPatient.publicKey,
            linkGeneration: 1,
            linkStatement: sign(
              crypto,
              {
                type: "link-statement",
                organizationId: orgId,
                subject,
                patientKey: fkPatient.publicKey,
                issuedAt: "2026-12-06T09:00:00.000Z",
              },
              k1.seed,
            ),
            deviceToken: "tok-fork",
            status: "active",
            lastSyncedAt: null,
            discovery: { include: [], exclude: [] },
            manifest: { categories: [], issuedAt: "2026-12-06T09:00:00.000Z", acknowledged: true },
          },
        },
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
    const forkFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/keys")) {
        return new Response(
          JSON.stringify({
            organizationId: orgId,
            keys: [
              {
                keyId: crypto.keyIdOf(k1.publicKey),
                publicKey: k1.publicKey,
                status: "retired",
                validFrom: "2026-12-06T00:00:00.000Z",
                retiredAt: "2026-12-06T10:00:00.000Z",
                revokedAt: null,
              },
              {
                keyId: k2Id,
                publicKey: k2.publicKey,
                status: "revoked",
                validFrom: "2026-12-06T10:00:00.000Z",
                retiredAt: null,
                revokedAt: "2026-12-06T10:03:00.000Z",
              },
            ],
            rotations: [rot12, forkRot],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ entries: [], checkpoint: cpByK2 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const walletFork = await PatientWallet.open(forkBackend, { crypto, fetch: forkFetch });
    await expect(walletFork.sync()).rejects.toThrow(/has more than one successor|does not verify/i);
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
