import {
  type Argon2idShape,
  argon2idNoble,
  BACKUP_CHUNK_SIZE,
  BACKUP_FORMAT,
  BackupError,
  base64urlDecode,
  bytesEqual,
  concatBytes,
  deriveDeviceKeys,
  deriveRecoveryKeys,
  type LinkStatement,
  makeCryptoNoble,
  OrganizationId,
  openContainer,
  parseRecoveryCode,
  type Signed,
  Subject,
  sealContainer,
  sign,
  utf8Decode,
  utf8Encode,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import {
  commitPreparedRecovery,
  confirmedRecoveryMeta,
  exportBackup,
  exportBackupToBytes,
  noteCommittedRecoveryCode,
  openDmkEnvelope,
  prepareRecoveryCode,
  recoveryBackupRequired,
  restoreBackup,
  rotateRecoveryCode,
  type StagedWalletArea,
  type StagedWalletTarget,
  setupRecoveryCode,
} from "./backup";
import { makeMemoryWalletBackend } from "./memory";
import { makeKeyVault } from "./vault";
import { PatientWallet } from "./wallet";

const crypto = makeCryptoNoble();

/** Fast deterministic KDF for negative/tamper tests; real RFC 9106 Argon2id is tested separately below. */
const fastArgon2: Argon2idShape = {
  name: "test-fast",
  derive: async (password, salt, params) => crypto.hkdf(password, salt, utf8Encode("glanis-test-kdf"), params.length),
};

/** Splits a container into its prefix (magic + length + header) and framed chunks. */
function frames(file: Uint8Array): { prefix: Uint8Array; chunks: Uint8Array[] } {
  const view = new DataView(file.buffer, file.byteOffset);
  let offset = 12 + view.getUint32(8);
  const prefix = file.subarray(0, offset);
  const chunks: Uint8Array[] = [];
  while (offset < file.length) {
    const len = view.getUint32(offset);
    chunks.push(file.subarray(offset, offset + 4 + len));
    offset += 4 + len;
  }
  return { prefix, chunks };
}

async function seedRichWallet() {
  const dmk = crypto.randomBytes(32);
  const deviceKeys = deriveDeviceKeys(crypto, dmk);
  const backend = makeMemoryWalletBackend({ crypto, vaultKey: deviceKeys.keyVault });
  const orgId = OrganizationId.make("org-harbor");
  const orgPair = crypto.generateSigningKeyPair();
  const patientKey = await Effect.runPromise(backend.vault.generate(orgId, "active"));
  const subject = Subject.make("subj-1");
  const linkStatement: Signed<LinkStatement> = sign(
    crypto,
    {
      type: "link-statement",
      organizationId: orgId,
      subject,
      patientKey: patientKey.publicKey,
      issuedAt: "2026-12-06T10:00:00.000Z",
    },
    orgPair.seed,
  );
  await Effect.runPromise(
    backend.repo.commit([
      {
        table: "connections",
        key: orgId,
        value: {
          organizationId: orgId,
          organizationName: "Harbor Clinic",
          organizationKey: orgPair.publicKey,
          nodeUrl: "https://harbor.example",
          nodeId: "node-harbor",
          subject,
          keyId: patientKey.keyId,
          publicKey: patientKey.publicKey,
          linkGeneration: 1,
          linkStatement,
          deviceToken: "secret-device-token-must-never-be-backed-up",
          status: "active",
          lastSyncedAt: "2026-12-06T10:01:00.000Z",
          discovery: { include: [], exclude: [] },
          manifest: null,
        },
      },
      {
        table: "cursors",
        key: orgId,
        value: { organizationId: orgId, cursor: 42, lastNewsSeq: 12 },
      },
    ]),
  );
  // Also add a pending key that MUST NOT be exported in a backup.
  const pendingKey = await Effect.runPromise(backend.vault.generate(orgId, "pending"));
  const wallet = await PatientWallet.open(backend, { crypto });
  // One small attachment and one >1 MiB attachment to force multi-chunk streaming.
  const smallBytes = utf8Encode("Patient lab report summary");
  const largeBytes = new Uint8Array(BACKUP_CHUNK_SIZE + 123_456).map((_, i) => (i * 31) & 0xff);
  const smallAtt = await wallet.addAttachment(smallBytes, "text/plain");
  const largeAtt = await wallet.addAttachment(largeBytes, "application/pdf");
  return { dmk, backend, wallet, orgId, patientKey, pendingKey, smallAtt, largeAtt, smallBytes, largeBytes };
}

// Keep the mobile package independent of Node ambient types.
declare const Buffer: { alloc(size: number, fill: number): Uint8Array };

describe("recovery code setup, DMK envelope and rotation (ADR-0010 §3)", () => {
  it("owns the vault key independently of a caller Buffer and wipes decrypted seed bytes on export", async () => {
    const backend = makeMemoryWalletBackend({ crypto });
    const key = Buffer.alloc(32, 42);
    let decrypted: Uint8Array | undefined;
    const vault = makeKeyVault(backend.vaultStore, key, {
      ...crypto,
      aeadDecrypt(...args) {
        decrypted = crypto.aeadDecrypt(...args);
        return decrypted;
      },
    });
    const created = await Effect.runPromise(vault.generate(OrganizationId.make("org"), "active"));
    key.fill(0);
    const seeds = await Effect.runPromise(vault.exportSeeds);
    expect(seeds[0]?.keyId).toBe(created.keyId);
    expect(decrypted?.some(Boolean)).toBe(false);
  });

  it.each([1, 2])(
    "cancels a backup locked during write %i without publishing the next chunk or metadata",
    async (stopAt) => {
      const { dmk, backend, wallet } = await seedRichWallet();
      await setupRecoveryCode(backend.vault, dmk, { crypto, argon2: fastArgon2 });
      let writes = 0;
      let key: Uint8Array | undefined;
      await expect(
        exportBackup(
          wallet,
          async () => {
            if (++writes === stopAt) {
              await wallet.close();
              expect(key?.some(Boolean)).toBe(false);
            }
          },
          {
            crypto: {
              ...crypto,
              hkdf(...args) {
                key = crypto.hkdf(...args);
                return key;
              },
            },
          },
        ),
      ).rejects.toMatchObject({ reason: "locked" });
      expect(writes).toBe(stopAt);
      expect(wallet.meta.lastBackupAt).toBeNull();
      await expect(exportBackupToBytes(wallet, { crypto })).rejects.toMatchObject({ reason: "locked" });
    },
  );

  it("tracks recovery codes by identity: a lock-interrupted rotation before the first backup asks for a backup", async () => {
    const { dmk, backend, wallet } = await seedRichWallet();
    const opts = (at: string) => ({ crypto, argon2: fastArgon2, now: () => new Date(at) });
    // First setup, confirmed: the app records every confirmed code.
    const setup = await setupRecoveryCode(backend.vault, dmk, opts("2026-12-06T11:00:00.000Z"));
    await wallet.updateMeta(confirmedRecoveryMeta(setup));
    expect(await noteCommittedRecoveryCode(wallet, { crypto })).toBe(false);
    expect(recoveryBackupRequired(wallet.meta)).toBe(true);

    // A rotation commits its vault row, then a lock interrupts confirmation. Its clock even ran
    // backwards: identity, not time, still tells the codes apart.
    const rotated = await setupRecoveryCode(backend.vault, dmk, opts("2026-12-06T10:00:00.000Z"));
    expect(wallet.meta.recoveryCodeId).toBe(setup.recoveryCodeId);

    // Next unlock: the committed code is recorded and a fresh backup is required.
    expect(await noteCommittedRecoveryCode(wallet, { crypto })).toBe(true);
    expect(wallet.meta.recoveryCodeId).toBe(rotated.recoveryCodeId);
    expect(recoveryBackupRequired(wallet.meta)).toBe(true);
    expect(await noteCommittedRecoveryCode(wallet, { crypto })).toBe(false);

    const summary = await exportBackupToBytes(wallet, { crypto, now: () => new Date("2026-12-06T12:05:00.000Z") });
    expect(summary.summary.recoveryCodeId).toBe(rotated.recoveryCodeId);
    expect(recoveryBackupRequired(wallet.meta)).toBe(false);
  });

  it("does not count a backup made with the previous code as covering a code confirmed later", async () => {
    const { dmk, backend, wallet } = await seedRichWallet();
    const opts = (at: string) => ({ crypto, argon2: fastArgon2, now: () => new Date(at) });
    const a = await setupRecoveryCode(backend.vault, dmk, opts("2026-12-06T09:00:00.000Z"));
    await wallet.updateMeta(confirmedRecoveryMeta(a));
    // Code B is prepared at 11:00, a backup with A is exported at 12:00, then B is confirmed.
    const b = await prepareRecoveryCode(dmk, opts("2026-12-06T11:00:00.000Z"));
    await exportBackupToBytes(wallet, { crypto, now: () => new Date("2026-12-06T12:00:00.000Z") });
    expect(recoveryBackupRequired(wallet.meta)).toBe(false);
    await commitPreparedRecovery(backend.vault, b);
    await wallet.updateMeta(confirmedRecoveryMeta(b));
    expect(recoveryBackupRequired(wallet.meta)).toBe(true);
  });

  it("records an initial setup that committed during a lock", async () => {
    const { dmk, backend, wallet } = await seedRichWallet();
    await setupRecoveryCode(backend.vault, dmk, {
      crypto,
      argon2: fastArgon2,
      now: () => new Date("2026-12-06T11:00:00.000Z"),
    });
    expect(await noteCommittedRecoveryCode(wallet, { crypto })).toBe(true);
    expect(recoveryBackupRequired(wallet.meta)).toBe(true);
  });

  it("sets up recovery with real Argon2id, seals DMK envelope, never stores R, and rotates R -> R'", async () => {
    const { dmk, backend, wallet } = await seedRichWallet();

    // Real RFC 9106 Argon2id (t=3, m=64 MiB, p=4) on setup + envelope open.
    const setup = await setupRecoveryCode(backend.vault, dmk, {
      crypto,
      argon2: argon2idNoble,
      now: () => new Date("2026-12-06T11:00:00.000Z"),
    });
    expect(setup.recoveryCode).toMatch(/^([A-Z2-7]{4}-){12}[A-Z2-7]{4}$/);

    // Neither R nor rsk is ever persisted in the vault store.
    const storedRecovery = await backend.vaultStore.getRecovery();
    expect(storedRecovery).not.toBeNull();
    expect(JSON.stringify(storedRecovery)).not.toContain(setup.recoveryCode);

    // Local DMK envelope opens back to the exact 32-byte DMK.
    const opened = await openDmkEnvelope(setup.envelope, setup.recoveryCode, { crypto, argon2: argon2idNoble });
    expect(bytesEqual(opened.dmk, dmk)).toBe(true);
    expect(opened.createdAt).toBe("2026-12-06T11:00:00.000Z");

    // Export a backup under the first recovery code R.
    const { bytes: oldBackup } = await exportBackupToBytes(wallet, {
      crypto,
      now: () => new Date("2026-12-06T11:05:00.000Z"),
    });
    expect(wallet.meta.lastBackupAt).toBe("2026-12-06T11:05:00.000Z");

    // Cross-purpose rejection: a backup is never accepted as a DMK envelope.
    await expect(openDmkEnvelope(oldBackup, setup.recoveryCode, { crypto, argon2: fastArgon2 })).rejects.toMatchObject({
      reason: "wrong-format",
    });

    // Rotate recovery code R -> R' (using fast KDF for the rotation step).
    const rotated = await rotateRecoveryCode(wallet, dmk, {
      crypto,
      argon2: fastArgon2,
      now: () => new Date("2026-12-06T12:00:00.000Z"),
    });
    expect(rotated.recoveryCode).not.toBe(setup.recoveryCode);
    expect(wallet.meta.recoveryCodeChangedAt).toBe("2026-12-06T12:00:00.000Z");

    // New envelope opens with R' and rejects old R.
    const openedRotated = await openDmkEnvelope(rotated.envelope, rotated.recoveryCode, { crypto, argon2: fastArgon2 });
    expect(bytesEqual(openedRotated.dmk, dmk)).toBe(true);
    await expect(
      openDmkEnvelope(rotated.envelope, setup.recoveryCode, { crypto, argon2: fastArgon2 }),
    ).rejects.toMatchObject({ reason: "chunk-auth-failed" });

    // A fresh backup opens with R', while the older backup still opens with old R.
    const { bytes: newBackup } = await exportBackupToBytes(wallet, {
      crypto,
      now: () => new Date("2026-12-06T12:05:00.000Z"),
    });
    const destNew = makeMemoryWalletBackend({ crypto });
    await restoreBackup(newBackup, rotated.recoveryCode, destNew.stagingTarget, { crypto, argon2: fastArgon2 });
    const destOld = makeMemoryWalletBackend({ crypto });
    await restoreBackup(oldBackup, setup.recoveryCode, destOld.stagingTarget, { crypto, argon2: argon2idNoble });
    await expect(
      restoreBackup(newBackup, setup.recoveryCode, makeMemoryWalletBackend({ crypto }).stagingTarget, {
        crypto,
        argon2: fastArgon2,
      }),
    ).rejects.toMatchObject({ reason: "chunk-auth-failed" });

    // Failed atomic envelope commit rolls vault recovery back to the previous recovery material.
    let discarded = false;
    await expect(
      rotateRecoveryCode(wallet, dmk, {
        crypto,
        argon2: fastArgon2,
        stageEnvelope: async () => undefined,
        commitEnvelope: async () => {
          throw new Error("simulated filesystem rename failure");
        },
        discardEnvelope: async () => {
          discarded = true;
        },
      }),
    ).rejects.toThrow("simulated filesystem rename failure");
    expect(discarded).toBe(true);
    // Backups exported after the aborted rotation still open under `rotated.recoveryCode`.
    const { bytes: afterFailedRotate } = await exportBackupToBytes(wallet, { crypto });
    await restoreBackup(afterFailedRotate, rotated.recoveryCode, makeMemoryWalletBackend({ crypto }).stagingTarget, {
      crypto,
      argon2: fastArgon2,
    });

    // Failed first-time envelope commit rolls an empty vault back to null (never leaves uncommitted recovery).
    const emptyBackend = makeMemoryWalletBackend({ crypto });
    await expect(
      setupRecoveryCode(emptyBackend.vault, dmk, {
        crypto,
        argon2: fastArgon2,
        stageEnvelope: async () => undefined,
        commitEnvelope: async () => {
          throw new Error("first-time envelope commit failed");
        },
      }),
    ).rejects.toThrow("first-time envelope commit failed");
    expect(await Effect.runPromise(emptyBackend.vault.recovery)).toBeNull();
  });
});

describe("streaming glanis-backup/v1 export and atomic staged restore (ADR-0010 §3)", () => {
  it("streams multi-chunk backups and restores into a fresh DMK with fresh per-attachment keys", async () => {
    const { dmk, backend, wallet, orgId, patientKey, pendingKey, smallAtt, largeAtt, smallBytes, largeBytes } =
      await seedRichWallet();
    const setup = await setupRecoveryCode(backend.vault, dmk, { crypto, argon2: fastArgon2 });

    // Stream export out to discrete chunks (proving multi-chunk emission).
    const emitted: Uint8Array[] = [];
    const summary = await exportBackup(
      wallet,
      (chunk) => {
        emitted.push(chunk);
      },
      { crypto, now: () => new Date("2026-12-06T13:00:00.000Z") },
    );
    expect(emitted.length).toBeGreaterThanOrEqual(3); // header + at least 2 chunks (> 1 MiB)
    expect(summary).toMatchObject({ seedCount: 1, attachmentCount: 2 });
    const fullBytes = concatBytes(...emitted);

    // Restore onto a new device with its own fresh DMK, feeding arbitrary 64 KiB stream slices.
    const newDmk = crypto.randomBytes(32);
    const newDeviceKeys = deriveDeviceKeys(crypto, newDmk);
    const dest = makeMemoryWalletBackend({ crypto, vaultKey: newDeviceKeys.keyVault });
    let promoted = 0;
    let discarded = 0;
    const trackedTarget: StagedWalletTarget = {
      begin: async (): Promise<StagedWalletArea> => {
        const inner = await dest.stagingTarget.begin();
        return {
          services: inner.services,
          promote: async () => {
            promoted++;
            await inner.promote();
          },
          discard: async () => {
            discarded++;
            await inner.discard();
          },
        };
      },
    };

    async function* slicedStream(data: Uint8Array, step: number) {
      for (let i = 0; i < data.length; i += step) yield data.subarray(i, Math.min(i + step, data.length));
    }

    const restoredSummary = await restoreBackup(slicedStream(fullBytes, 65_537), setup.recoveryCode, trackedTarget, {
      crypto,
      argon2: fastArgon2,
      now: () => new Date("2026-12-06T14:00:00.000Z"),
    });
    expect(restoredSummary).toEqual(summary);
    expect(promoted).toBe(1);
    expect(discarded).toBe(0);

    const restored = await PatientWallet.open(dest, { crypto });
    expect(restored.meta.restoredAt).toBe("2026-12-06T14:00:00.000Z");

    // Decrypt exported fixture directly and assert the exported connection frame contains NO device token.
    const openedRaw = await openContainer(crypto, BACKUP_FORMAT, fullBytes, async (salt) =>
      deriveRecoveryKeys(crypto, fastArgon2, parseRecoveryCode(setup.recoveryCode), salt),
    );
    const exportedFrames: Record<string, unknown>[] = [];
    {
      const pt = openedRaw.plaintext;
      let off = 0;
      while (off < pt.length) {
        const len = new DataView(pt.buffer, pt.byteOffset + off, 4).getUint32(0);
        off += 4;
        const frame = JSON.parse(utf8Decode(pt.subarray(off, off + len))) as Record<string, unknown>;
        off += len;
        exportedFrames.push(frame);
        if (frame.kind === "attachment") off += frame.size as number;
      }
    }
    const exportedConnFrame = exportedFrames.find((f) => f.kind === "row" && f.table === "connections") as
      | { value: { deviceToken: string | null; status: string } }
      | undefined;
    expect(exportedConnFrame).toBeDefined();
    expect(exportedConnFrame?.value.deviceToken).toBeNull();
    expect(exportedConnFrame?.value.status).toBe("relink-required");

    // Connections have device tokens stripped and require re-link.
    const conn = restored.connections().find((c) => c.organizationId === orgId);
    expect(conn).toBeDefined();
    expect(conn?.deviceToken).toBeNull();
    expect(conn?.status).toBe("relink-required");
    expect(conn?.keyId).toBe(patientKey.keyId);

    // Restored seeds are retired (never sign consent again) and pending keys were never exported.
    const keys = await Effect.runPromise(dest.vault.keys);
    expect(keys.map((k) => k.keyId)).toEqual([patientKey.keyId]);
    expect(keys.find((k) => k.keyId === pendingKey.keyId)).toBeUndefined();
    expect(keys[0]?.status).toBe("retired");
    await expect(Effect.runPromise(dest.vault.sign(orgId, patientKey.keyId, { type: "grant" }))).rejects.toMatchObject({
      reason: "not-allowed",
    });
    // Still allowed to sign historical evidence for key rotation and remote kill.
    const killSig = await Effect.runPromise(dest.vault.sign(orgId, patientKey.keyId, { type: "device-revocation" }));
    expect(killSig.keyId).toBe(patientKey.keyId);

    // Restored vault seed ciphertext is re-encrypted under the new device's DMK.
    const origSealed = backend.vaultStore.entries.get(`${orgId}\u0000${patientKey.keyId}`)?.sealed;
    const nextSealed = dest.vaultStore.entries.get(`${orgId}\u0000${patientKey.keyId}`)?.sealed;
    expect(origSealed).toBeDefined();
    expect(nextSealed).toBeDefined();
    expect(bytesEqual(origSealed as Uint8Array, nextSealed as Uint8Array)).toBe(false);
    // And cannot be opened with the old device's vault key.
    const wrongVault = makeKeyVault(dest.vaultStore, deriveDeviceKeys(crypto, dmk).keyVault, crypto);
    await expect(Effect.runPromise(wrongVault.exportSeeds)).rejects.toMatchObject({ reason: "corrupt" });

    // Attachments match byte-for-byte, and each was re-encrypted under a fresh per-file AES-256-GCM key.
    expect(bytesEqual(await restored.attachment(smallAtt.id), smallBytes)).toBe(true);
    expect(bytesEqual(await restored.attachment(largeAtt.id), largeBytes)).toBe(true);
    expect(restored.snapshot.attachments[smallAtt.id]?.key).not.toBe(smallAtt.key);
    expect(restored.snapshot.attachments[largeAtt.id]?.key).not.toBe(largeAtt.key);
    expect(
      bytesEqual(base64urlDecode(restored.snapshot.attachments[largeAtt.id]?.key ?? ""), base64urlDecode(largeAtt.key)),
    ).toBe(false);
  });

  it("discards staging and leaves the live wallet untouched on tamper, truncation, reorder, splice, or cross-purpose input", async () => {
    const { dmk, backend, wallet, smallBytes } = await seedRichWallet();
    const setup = await setupRecoveryCode(backend.vault, dmk, { crypto, argon2: fastArgon2 });
    const { bytes: validBackup } = await exportBackupToBytes(wallet, { crypto });
    const { bytes: otherBackup } = await exportBackupToBytes(wallet, { crypto });

    // Prepare a live wallet with existing data that MUST survive any failed restore.
    const live = makeMemoryWalletBackend({ crypto });
    const liveWallet = await PatientWallet.open(live, { crypto });
    const liveAtt = await liveWallet.addAttachment(utf8Encode("keep-me"), "text/plain");
    await liveWallet.updateMeta({ lastBackupAt: "2026-12-01T00:00:00.000Z" });
    const liveRowsBefore = new Map([...live.repo.tables.entries()].map(([t, m]) => [t, new Map(m)]));

    const { prefix, chunks } = frames(validBackup);
    const otherChunks = frames(otherBackup).chunks;
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    const c0 = chunks[0] as Uint8Array;
    const c1 = chunks[1] as Uint8Array;
    const rest = chunks.slice(2);

    const tamperedChunk = c1.slice();
    tamperedChunk[tamperedChunk.length - 1] = (tamperedChunk[tamperedChunk.length - 1] ?? 0) ^ 0xff;

    const badCases: [string, Uint8Array, string][] = [
      ["missing final chunk", concatBytes(prefix, ...chunks.slice(0, -1)), "missing-final"],
      ["truncated mid-chunk", validBackup.subarray(0, validBackup.length - 17), "truncated"],
      ["trailing garbage after EOF", concatBytes(validBackup, new Uint8Array([1, 2, 3])), "trailing-data"],
      ["tampered final chunk tag", concatBytes(prefix, c0, tamperedChunk, ...rest), "chunk-auth-failed"],
      ["reordered chunks", concatBytes(prefix, c1, c0, ...rest), "chunk-auth-failed"],
      [
        "spliced chunk from another backup",
        concatBytes(prefix, c0, otherChunks[1] as Uint8Array, ...rest),
        "chunk-auth-failed",
      ],
      ["cross-purpose DMK envelope", setup.envelope, "wrong-format"],
    ];

    for (const [label, badBytes, expectedReason] of badCases) {
      let promoted = 0;
      let discarded = 0;
      let began = 0;
      const target: StagedWalletTarget = {
        begin: async () => {
          began++;
          const inner = await live.stagingTarget.begin();
          return {
            services: inner.services,
            promote: async () => {
              promoted++;
              await inner.promote();
            },
            discard: async () => {
              discarded++;
              await inner.discard();
            },
          };
        },
      };
      let err: unknown;
      try {
        await restoreBackup(badBytes, setup.recoveryCode, target, { crypto, argon2: fastArgon2 });
      } catch (e) {
        err = e;
      }
      expect(err, label).toBeInstanceOf(BackupError);
      expect((err as BackupError).reason, label).toBe(expectedReason);
      expect(promoted, label).toBe(0);
      // Whenever staging began (e.g. chunk 0 succeeded before chunk 1 failed), discard MUST have run.
      expect(discarded, label).toBe(began);

      // Live wallet rows & attachments are completely untouched.
      expect(live.repo.tables).toEqual(liveRowsBefore);
      expect(bytesEqual(await liveWallet.attachment(liveAtt.id), utf8Encode("keep-me"))).toBe(true);
    }

    // Sanity check: live wallet never saw the aborted backup's attachment.
    expect(bytesEqual(await liveWallet.attachment(liveAtt.id), smallBytes)).toBe(false);
  });

  it("restores zero-byte attachments at chunk boundaries and rejects malformed row schemas before promotion", async () => {
    const dmk = crypto.randomBytes(32);
    const backend = makeMemoryWalletBackend({ crypto, vaultKey: deriveDeviceKeys(crypto, dmk).keyVault });
    const wallet = await PatientWallet.open(backend, { crypto });
    const setup = await setupRecoveryCode(backend.vault, dmk, { crypto, argon2: fastArgon2 });

    // Zero-byte attachment round-trip (tested with 1-byte stream slices to hit exact boundary conditions).
    const emptyAtt = await wallet.addAttachment(new Uint8Array(0), "application/octet-stream");
    const { bytes: emptyExport } = await exportBackupToBytes(wallet, { crypto });
    const dest = makeMemoryWalletBackend({
      crypto,
      vaultKey: deriveDeviceKeys(crypto, crypto.randomBytes(32)).keyVault,
    });
    async function* singleByteStream(data: Uint8Array) {
      for (let i = 0; i < data.length; i += 17) yield data.subarray(i, Math.min(i + 17, data.length));
    }
    await restoreBackup(singleByteStream(emptyExport), setup.recoveryCode, dest.stagingTarget, {
      crypto,
      argon2: fastArgon2,
    });
    const reopened = await PatientWallet.open(dest, { crypto });
    expect((await reopened.attachment(emptyAtt.id)).length).toBe(0);

    // Authenticated backup carrying a malformed `records` row (`value: {}`) must fail before promotion.
    const salt = crypto.randomBytes(16);
    const derived = await deriveRecoveryKeys(crypto, fastArgon2, parseRecoveryCode(setup.recoveryCode), salt);
    const frameBytes = (f: unknown) => {
      const encoded = utf8Encode(JSON.stringify(f));
      const len = new Uint8Array(4);
      new DataView(len.buffer).setUint32(0, encoded.length);
      return concatBytes(len, encoded);
    };
    const badPlaintext = concatBytes(
      frameBytes({
        kind: "manifest",
        version: 1,
        createdAt: "2026-12-06T12:00:00.000Z",
        seedCount: 0,
        rowCount: 1,
        attachmentCount: 0,
      }),
      frameBytes({ kind: "row", table: "records", key: "ver-bad", value: {} }),
      frameBytes({ kind: "end", seedCount: 0, rowCount: 1, attachmentCount: 0 }),
    );
    const badContainer = sealContainer(
      crypto,
      {
        format: BACKUP_FORMAT,
        salt,
        recoveryPublicKey: derived.publicKey,
        psk: derived.psk,
        createdAt: "2026-12-06T12:00:00.000Z",
      },
      badPlaintext,
    );
    let promoted = 0;
    let discarded = 0;
    const guardTarget: StagedWalletTarget = {
      begin: async () => {
        const inner = await dest.stagingTarget.begin();
        return {
          services: inner.services,
          promote: async () => {
            promoted++;
            await inner.promote();
          },
          discard: async () => {
            discarded++;
            await inner.discard();
          },
        };
      },
    };
    await expect(
      restoreBackup(badContainer, setup.recoveryCode, guardTarget, { crypto, argon2: fastArgon2 }),
    ).rejects.toMatchObject({ reason: "chunk-invalid" });
    expect(promoted).toBe(0);
    expect(discarded).toBe(1);
  });
});
