import {
  argon2idNoble,
  BACKUP_CHUNK_SIZE,
  BACKUP_FORMAT,
  BackupError,
  bytesEqual,
  concatBytes,
  deriveDeviceKeys,
  deriveRecoveryKeys,
  makeCryptoNoble,
  OrganizationId,
  openContainer,
  parseRecoveryCode,
  sealContainer,
  uint32be,
  utf8Decode,
  utf8Encode,
} from "@glanis/domain";
import { frames, fastArgon2 as makeFastArgon2 } from "@glanis/domain/conformance";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";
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
  type StagedWalletTarget,
  setupRecoveryCode,
} from "./backup";
import { makeMemoryWalletBackend } from "./memory";
import { connectionRow } from "./test-support";
import { makeKeyVault } from "./vault";
import { PatientWallet } from "./wallet";

const crypto = makeCryptoNoble();

/** Fast KDF for negative/tamper tests; real RFC 9106 Argon2id is tested separately below. */
const fastArgon2 = makeFastArgon2(crypto);
const fastOpts = (at: string) => ({ crypto, argon2: fastArgon2, now: () => new Date(at) });

async function* slicedStream(data: Uint8Array, step: number) {
  for (let i = 0; i < data.length; i += step) yield data.subarray(i, i + step);
}

/** Wraps a staging target and counts what happens to its areas. */
function trackStaging(inner: StagedWalletTarget) {
  const counts = { began: 0, promoted: 0, discarded: 0 };
  const target: StagedWalletTarget = {
    begin: async () => {
      counts.began++;
      const area = await inner.begin();
      return {
        services: area.services,
        promote: async () => {
          counts.promoted++;
          await area.promote();
        },
        discard: async () => {
          counts.discarded++;
          await area.discard();
        },
      };
    },
  };
  return { target, counts };
}

async function seedRichWallet() {
  const dmk = crypto.randomBytes(32);
  const deviceKeys = deriveDeviceKeys(crypto, dmk);
  const backend = makeMemoryWalletBackend({ crypto, vaultKey: deviceKeys.keyVault });
  const orgId = OrganizationId.make("org-harbor");
  const orgPair = crypto.generateSigningKeyPair();
  const patientKey = await Effect.runPromise(backend.vault.generate(orgId, "active"));
  await Effect.runPromise(
    backend.repo.commit([
      connectionRow(crypto, orgId, orgPair, patientKey, {
        deviceToken: "secret-device-token-must-never-be-backed-up",
        lastSyncedAt: "2026-12-06T10:01:00.000Z",
        manifest: null,
      }),
      {
        table: "cursors",
        key: orgId,
        value: { organizationId: orgId, cursor: 42, lastNewsSeq: 12 },
      },
    ]),
  );
  // Also add a pending key that MUST NOT be exported in a backup.
  await Effect.runPromise(backend.vault.generate(orgId, "pending"));
  const wallet = await PatientWallet.open(backend, { crypto });
  // One small attachment and one >1 MiB attachment to force multi-chunk streaming.
  const smallBytes = utf8Encode("Patient lab report summary");
  const largeBytes = new Uint8Array(BACKUP_CHUNK_SIZE + 123_456).map((_, i) => (i * 31) & 0xff);
  const smallAtt = await wallet.addAttachment(smallBytes, "text/plain");
  const largeAtt = await wallet.addAttachment(largeBytes, "application/pdf");
  return { dmk, backend, wallet, orgId, patientKey, smallAtt, largeAtt, smallBytes, largeBytes };
}

// Keep the mobile package independent of Node ambient types.
declare const Buffer: { alloc(size: number, fill: number): Uint8Array };

describe("recovery code setup, DMK envelope and rotation", () => {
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
    // First setup, confirmed: the app records every confirmed code.
    const setup = await setupRecoveryCode(backend.vault, dmk, fastOpts("2026-12-06T11:00:00.000Z"));
    await wallet.updateMeta(confirmedRecoveryMeta(setup));
    expect(await noteCommittedRecoveryCode(wallet, { crypto })).toBe(false);
    expect(recoveryBackupRequired(wallet.meta)).toBe(true);

    // A rotation commits its vault row, then a lock interrupts confirmation. Its clock even ran
    // backwards: identity, not time, still tells the codes apart.
    const rotated = await setupRecoveryCode(backend.vault, dmk, fastOpts("2026-12-06T10:00:00.000Z"));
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
    const a = await setupRecoveryCode(backend.vault, dmk, fastOpts("2026-12-06T09:00:00.000Z"));
    await wallet.updateMeta(confirmedRecoveryMeta(a));
    // Code B is prepared at 11:00, a backup with A is exported at 12:00, then B is confirmed.
    const b = await prepareRecoveryCode(dmk, fastOpts("2026-12-06T11:00:00.000Z"));
    await exportBackupToBytes(wallet, { crypto, now: () => new Date("2026-12-06T12:00:00.000Z") });
    expect(recoveryBackupRequired(wallet.meta)).toBe(false);
    await commitPreparedRecovery(backend.vault, b);
    await wallet.updateMeta(confirmedRecoveryMeta(b));
    expect(recoveryBackupRequired(wallet.meta)).toBe(true);
  });

  it("records an initial setup that committed during a lock", async () => {
    const { dmk, backend, wallet } = await seedRichWallet();
    await setupRecoveryCode(backend.vault, dmk, fastOpts("2026-12-06T11:00:00.000Z"));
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
    const rotated = await setupRecoveryCode(backend.vault, dmk, fastOpts("2026-12-06T12:00:00.000Z"));
    await wallet.updateMeta(confirmedRecoveryMeta(rotated));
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
      setupRecoveryCode(backend.vault, dmk, {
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

describe("streaming glanis-backup/v1 export and atomic staged restore", () => {
  it("streams multi-chunk backups and restores into a fresh DMK with fresh per-attachment keys", async () => {
    const { dmk, backend, wallet, orgId, patientKey, smallAtt, largeAtt, smallBytes, largeBytes } =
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
    const fullBytes = concatBytes(...emitted);

    // Restore onto a new device with its own fresh DMK, feeding arbitrary 64 KiB stream slices.
    const newDmk = crypto.randomBytes(32);
    const newDeviceKeys = deriveDeviceKeys(crypto, newDmk);
    const dest = makeMemoryWalletBackend({ crypto, vaultKey: newDeviceKeys.keyVault });
    const { target, counts } = trackStaging(dest.stagingTarget);
    const restoredSummary = await restoreBackup(slicedStream(fullBytes, 65_537), setup.recoveryCode, target, {
      crypto,
      argon2: fastArgon2,
      now: () => new Date("2026-12-06T14:00:00.000Z"),
    });
    expect(restoredSummary).toEqual(summary);
    expect(counts).toEqual({ began: 1, promoted: 1, discarded: 0 });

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
    expect(exportedFrames.find((f) => f.kind === "row" && f.table === "connections")).toMatchObject({
      value: { deviceToken: null, status: "relink-required" },
    });

    // Connections have device tokens stripped and require re-link.
    const conn = restored.connections().find((c) => c.organizationId === orgId);
    expect(conn?.deviceToken).toBeNull();
    expect(conn?.status).toBe("relink-required");
    expect(conn?.keyId).toBe(patientKey.keyId);

    // Restored seeds are retired (never sign consent again) and pending keys were never exported.
    const keys = await Effect.runPromise(dest.vault.keys);
    expect(keys.map((k) => k.keyId)).toEqual([patientKey.keyId]);
    expect(keys[0]?.status).toBe("retired");
    await expect(Effect.runPromise(dest.vault.sign(orgId, patientKey.keyId, { type: "grant" }))).rejects.toMatchObject({
      reason: "not-allowed",
    });
    // Still allowed to sign historical evidence for key rotation and remote kill.
    const killSig = await Effect.runPromise(dest.vault.sign(orgId, patientKey.keyId, { type: "device-revocation" }));
    expect(killSig.keyId).toBe(patientKey.keyId);

    // Restored seeds are re-encrypted under the new device's DMK: the old vault key cannot open them.
    const wrongVault = makeKeyVault(dest.vaultStore, deriveDeviceKeys(crypto, dmk).keyVault, crypto);
    await expect(Effect.runPromise(wrongVault.exportSeeds)).rejects.toMatchObject({ reason: "corrupt" });

    // Attachments match byte-for-byte, and each was re-encrypted under a fresh per-file AES-256-GCM key.
    expect(bytesEqual(await restored.attachment(smallAtt.id), smallBytes)).toBe(true);
    expect(bytesEqual(await restored.attachment(largeAtt.id), largeBytes)).toBe(true);
    expect(restored.snapshot.attachments[smallAtt.id]?.key).not.toBe(smallAtt.key);
    expect(restored.snapshot.attachments[largeAtt.id]?.key).not.toBe(largeAtt.key);
  });

  it("discards staging and leaves the live wallet untouched on tamper, truncation, reorder, splice, or cross-purpose input", async () => {
    const { dmk, backend, wallet } = await seedRichWallet();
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
    tamperedChunk[tamperedChunk.length - 1] = (tamperedChunk.at(-1) ?? 0) ^ 0xff;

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
      const { target, counts } = trackStaging(live.stagingTarget);
      let err: unknown;
      try {
        await restoreBackup(badBytes, setup.recoveryCode, target, { crypto, argon2: fastArgon2 });
      } catch (e) {
        err = e;
      }
      expect(err, label).toBeInstanceOf(BackupError);
      expect((err as BackupError).reason, label).toBe(expectedReason);
      expect(counts.promoted, label).toBe(0);
      // Whenever staging began (e.g. chunk 0 succeeded before chunk 1 failed), discard MUST have run.
      expect(counts.discarded, label).toBe(counts.began);

      // Live wallet rows & attachments are completely untouched.
      expect(live.repo.tables).toEqual(liveRowsBefore);
      expect(bytesEqual(await liveWallet.attachment(liveAtt.id), utf8Encode("keep-me"))).toBe(true);
    }
  });

  it("restores zero-byte attachments at chunk boundaries and rejects malformed row schemas before promotion", async () => {
    const dmk = crypto.randomBytes(32);
    const backend = makeMemoryWalletBackend({ crypto, vaultKey: deriveDeviceKeys(crypto, dmk).keyVault });
    const wallet = await PatientWallet.open(backend, { crypto });
    const setup = await setupRecoveryCode(backend.vault, dmk, { crypto, argon2: fastArgon2 });

    // Zero-byte attachment round-trip (17-byte stream slices).
    const emptyAtt = await wallet.addAttachment(new Uint8Array(0), "application/octet-stream");
    const { bytes: emptyExport } = await exportBackupToBytes(wallet, { crypto });
    const dest = makeMemoryWalletBackend({
      crypto,
      vaultKey: deriveDeviceKeys(crypto, crypto.randomBytes(32)).keyVault,
    });
    await restoreBackup(slicedStream(emptyExport, 17), setup.recoveryCode, dest.stagingTarget, {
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
      return concatBytes(uint32be(encoded.length), encoded);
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
    const { target, counts } = trackStaging(dest.stagingTarget);
    await expect(
      restoreBackup(badContainer, setup.recoveryCode, target, { crypto, argon2: fastArgon2 }),
    ).rejects.toMatchObject({ reason: "chunk-invalid" });
    expect(counts).toEqual({ began: 1, promoted: 0, discarded: 1 });
  });
});
