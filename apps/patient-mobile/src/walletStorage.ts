import {
  base64urlDecode,
  base64urlEncode,
  DEVICE_MASTER_KEY_LENGTH,
  deriveDeviceKeys,
  makeCryptoNoble,
} from "@glanis/domain";
import {
  type BlobStore,
  exportBackup,
  makeAttachmentStore,
  makeKeyVault,
  openDmkEnvelope,
  openSqliteWalletDatabase,
  PatientWallet,
  restoreBackup,
  rotateRecoveryCode,
  type SqlDriver,
  type SqliteWalletDatabase,
  type StagedWalletArea,
  type StagedWalletTarget,
  sealDmkEnvelope,
  setupRecoveryCode,
} from "@glanis/patient-core";
import * as Effect from "effect/Effect";
import { Directory, File, Paths } from "expo-file-system";
import * as SecureStore from "expo-secure-store";
import * as SQLite from "expo-sqlite";
import { DmkInvalidatedError, type OpenedWalletSession, type WalletCustody } from "./walletCustody";

const DMK_STORE_KEY = "glanis.wallet.dmk.v1";
const LIVE_DB_NAME = "wallet.db";
const STAGING_DB_NAME = "wallet.restore.db";
const DMK_ENVELOPE_NAME = "dmk.envelope.glns";
const DMK_ENVELOPE_NEXT_NAME = "dmk.envelope.glns.next";

/**
 * Hardware-backed DMK options (ADR-0010 §2): never synced to iCloud/backups, requires user
 * authentication on unlock. Biometric changes invalidate the item, and the local
 * `glanis-dmk-envelope/v1` recovers access on the same device.
 */
const DMK_STORE_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
  requireAuthentication: true,
  authenticationPrompt: "Unlock your Glanis health wallet",
};

const crypto = makeCryptoNoble();

function walletDir(): Directory {
  const dir = new Directory(Paths.document, "glanis-wallet");
  dir.create({ idempotent: true, intermediates: true });
  return dir;
}

function attachmentsDir(name: "attachments" | "attachments.restore" | "attachments.old"): Directory {
  return new Directory(walletDir(), name);
}

function dbFile(name: string): File {
  return new File(walletDir(), name);
}

function envelopeFile(): File {
  return new File(walletDir(), DMK_ENVELOPE_NAME);
}

async function writeFileAtomic(target: File, next: File, bytes: Uint8Array): Promise<void> {
  await next.write(bytes);
  await next.move(target, { overwrite: true });
}

function removeDbFiles(name: string): void {
  for (const suffix of ["", "-wal", "-shm"]) {
    const f = dbFile(`${name}${suffix}`);
    if (f.exists) {
      try {
        f.delete();
      } catch {
        // Best-effort cleanup of sidecar files.
      }
    }
  }
}

function removeDirectoryIfExists(dir: Directory): void {
  if (dir.exists) {
    try {
      dir.delete();
    } catch {
      // Best-effort cleanup.
    }
  }
}

/**
 * Wraps `expo-sqlite`'s `SQLiteDatabase` into a single-connection `SqlDriver`.
 * NEVER uses `withExclusiveTransactionAsync()` (ADR-0008 §6: opens an unkeyed second connection).
 */
function wrapExpoSqlite(db: SQLite.SQLiteDatabase): SqlDriver {
  return {
    exec: (sql) => db.execAsync(sql),
    run: async (sql, params = []) => {
      await db.runAsync(sql, params as SQLite.SQLiteBindParams);
    },
    getAll: <T extends Record<string, unknown>>(sql: string, params: readonly unknown[] = []) =>
      db.getAllAsync<T>(sql, params as SQLite.SQLiteBindParams),
    close: () => db.closeAsync(),
  };
}

function fileBlobStore(dir: Directory): BlobStore {
  dir.create({ idempotent: true, intermediates: true });
  return {
    write: async (name, bytes) => {
      dir.create({ idempotent: true, intermediates: true });
      const target = new File(dir, name);
      const next = new File(dir, `${name}.tmp`);
      await writeFileAtomic(target, next, bytes);
    },
    read: async (name) => {
      const f = new File(dir, name);
      if (!f.exists) return null;
      return f.bytes();
    },
    remove: async (name) => {
      const f = new File(dir, name);
      if (f.exists) f.delete();
    },
    list: async () => {
      if (!dir.exists) return [];
      return dir
        .list()
        .filter((entry): entry is File => entry instanceof File)
        .map((f) => f.name)
        .filter((n) => !n.endsWith(".tmp"));
    },
  };
}

async function storeDmk(dmk: Uint8Array): Promise<void> {
  await SecureStore.setItemAsync(DMK_STORE_KEY, base64urlEncode(dmk), DMK_STORE_OPTIONS);
}

async function readOrCreateDmk(): Promise<Uint8Array> {
  const existing = await SecureStore.getItemAsync(DMK_STORE_KEY, DMK_STORE_OPTIONS);
  if (existing !== null) {
    const bytes = base64urlDecode(existing);
    if (bytes.length !== DEVICE_MASTER_KEY_LENGTH) {
      throw new DmkInvalidatedError("Stored device master key is invalid. Use your recovery code to unlock.");
    }
    return bytes;
  }
  // If a wallet DB or DMK envelope already exists on disk, SecureStore returning null means
  // biometric enrollment changed and invalidated the key: NEVER overwrite with a new DMK!
  if (dbFile(LIVE_DB_NAME).exists || envelopeFile().exists) {
    throw new DmkInvalidatedError();
  }
  const fresh = crypto.randomBytes(DEVICE_MASTER_KEY_LENGTH);
  await storeDmk(fresh);
  return fresh;
}

/**
 * Opens the SQLCipher database with `dmk`, returning an unlocked session.
 * Note: native Argon2id module is a Phase 4 native-build gate (ADR-0010 §3); until compiled with
 * native toolchains, `setupRecoveryCode` / `openDmkEnvelope` / `restoreBackup` use the pure-JS
 * `@noble/hashes` Argon2id fallback (byte-identical to RFC 9106 vectors).
 */
async function openSessionWithDmk(rawDmk: Uint8Array): Promise<OpenedWalletSession> {
  const dmk = rawDmk.slice();
  const deviceKeys = deriveDeviceKeys(crypto, dmk);
  const dir = walletDir();
  const rawDb = await SQLite.openDatabaseAsync(LIVE_DB_NAME, undefined, dir.uri);
  let sqlDb: SqliteWalletDatabase;
  try {
    sqlDb = await openSqliteWalletDatabase(wrapExpoSqlite(rawDb), deviceKeys.sqlcipher);
  } catch (e) {
    deviceKeys.sqlcipher.fill(0);
    deviceKeys.keyVault.fill(0);
    dmk.fill(0);
    await rawDb.closeAsync().catch(() => undefined);
    throw e;
  }
  // The SQLCipher connection is now keyed; drop the derived SQLCipher key immediately.
  deviceKeys.sqlcipher.fill(0);

  const vault = makeKeyVault(sqlDb.vaultStore, deviceKeys.keyVault, crypto);
  deviceKeys.keyVault.fill(0);
  const attachments = makeAttachmentStore(fileBlobStore(attachmentsDir("attachments")), crypto);
  const wallet = await PatientWallet.open({ repo: sqlDb.repo, vault, attachments }, { crypto });

  let locked = false;
  const lock = async () => {
    if (locked) return;
    locked = true;
    dmk.fill(0);
    vault.wipe();
    await wallet.close();
    await sqlDb.close();
  };

  const makeStagingTarget = (
    targetDmk: Uint8Array,
    closeLiveBeforePromote: () => Promise<void>,
  ): StagedWalletTarget => ({
    begin: async (): Promise<StagedWalletArea> => {
      const stageKeys = deriveDeviceKeys(crypto, targetDmk);
      const stageAttDir = attachmentsDir("attachments.restore");
      removeDbFiles(STAGING_DB_NAME);
      removeDirectoryIfExists(stageAttDir);
      const stageRaw = await SQLite.openDatabaseAsync(STAGING_DB_NAME, undefined, walletDir().uri);
      const stageSql = await openSqliteWalletDatabase(wrapExpoSqlite(stageRaw), stageKeys.sqlcipher);
      stageKeys.sqlcipher.fill(0);
      const stageVault = makeKeyVault(stageSql.vaultStore, stageKeys.keyVault, crypto);
      stageKeys.keyVault.fill(0);
      const stageAttachments = makeAttachmentStore(fileBlobStore(stageAttDir), crypto);

      const closeStage = async () => {
        stageVault.wipe();
        if (!stageSql.isClosed()) {
          await stageRaw.execAsync("PRAGMA wal_checkpoint(TRUNCATE)").catch(() => undefined);
          await stageSql.close();
        }
      };

      return {
        services: { repo: stageSql.repo, vault: stageVault, attachments: stageAttachments },
        promote: async () => {
          // Seal a fresh local DMK envelope from the restored recovery material before closing staging.
          const rec = await Effect.runPromise(stageVault.recovery);
          const envBytes = rec ? sealDmkEnvelope(crypto, targetDmk, rec) : null;
          await closeStage();
          await closeLiveBeforePromote();
          removeDbFiles(LIVE_DB_NAME);
          await dbFile(STAGING_DB_NAME).move(dbFile(LIVE_DB_NAME), { overwrite: true });
          removeDbFiles(STAGING_DB_NAME);

          // Atomically replace attachments directory.
          const liveAtt = attachmentsDir("attachments");
          const oldAtt = attachmentsDir("attachments.old");
          removeDirectoryIfExists(oldAtt);
          if (liveAtt.exists) await liveAtt.move(oldAtt, { overwrite: true });
          if (stageAttDir.exists) await stageAttDir.move(liveAtt, { overwrite: true });
          removeDirectoryIfExists(oldAtt);

          if (envBytes) {
            await writeFileAtomic(envelopeFile(), new File(walletDir(), DMK_ENVELOPE_NEXT_NAME), envBytes);
          }
        },
        discard: async () => {
          await closeStage().catch(() => undefined);
          removeDbFiles(STAGING_DB_NAME);
          removeDirectoryIfExists(stageAttDir);
        },
      };
    },
  });

  return {
    wallet,
    encrypted: true,
    hasRecoveryCode: async () => (await Effect.runPromise(vault.recovery)) !== null,
    setupOrRotateRecovery: async () => {
      const existing = await Effect.runPromise(vault.recovery);
      const res = existing
        ? await rotateRecoveryCode(wallet, dmk, { crypto })
        : await setupRecoveryCode(vault, dmk, { crypto });
      await writeFileAtomic(envelopeFile(), new File(walletDir(), DMK_ENVELOPE_NEXT_NAME), res.envelope);
      return { recoveryCode: res.recoveryCode, createdAt: res.createdAt };
    },
    exportBackupFile: async () => {
      // Complete all cryptographic work and write the encrypted file BEFORE opening any system picker (ADR-0010 §2).
      const exportsDir = new Directory(walletDir(), "exports");
      exportsDir.create({ idempotent: true, intermediates: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const fileName = `glanis-backup-${stamp}.glnsbk`;
      const parts: Uint8Array[] = [];
      const summary = await exportBackup(
        wallet,
        (chunk) => {
          parts.push(chunk);
        },
        { crypto },
      );
      let total = 0;
      for (const p of parts) total += p.length;
      const bytes = new Uint8Array(total);
      let off = 0;
      for (const p of parts) {
        bytes.set(p, off);
        off += p.length;
      }
      const target = new File(exportsDir, fileName);
      const next = new File(exportsDir, `${fileName}.tmp`);
      await writeFileAtomic(target, next, bytes);
      return { uri: target.uri, fileName, bytes, createdAt: summary.createdAt };
    },
    restoreFromBackup: async (bytes, recoveryCode) => {
      const nextDmk = dmk.slice();
      try {
        await restoreBackup(bytes, recoveryCode, makeStagingTarget(nextDmk, lock), { crypto });
        return await openSessionWithDmk(nextDmk);
      } finally {
        nextDmk.fill(0);
      }
    },
    lock,
  };
}

/**
 * Native SQLCipher + hardware-backed DMK custody (ADR-0008 §6, ADR-0010 §2–§3).
 */
export function createWalletCustody(): WalletCustody {
  return {
    encrypted: true,
    status: async () => ({
      hasWallet: dbFile(LIVE_DB_NAME).exists,
      hasDmkEnvelope: envelopeFile().exists,
    }),
    unlock: async () => {
      const dmk = await readOrCreateDmk();
      try {
        return await openSessionWithDmk(dmk);
      } finally {
        dmk.fill(0);
      }
    },
    unlockWithRecoveryCode: async (recoveryCode) => {
      const env = envelopeFile();
      if (!env.exists) {
        throw new Error("No local recovery envelope was found on this device. Restore from a backup file instead.");
      }
      const bytes = await env.bytes();
      const { dmk } = await openDmkEnvelope(bytes, recoveryCode, { crypto });
      try {
        // Re-store the recovered DMK under the current biometric enrollment.
        await storeDmk(dmk);
        return await openSessionWithDmk(dmk);
      } finally {
        dmk.fill(0);
      }
    },
    restoreWhileLocked: async (bytes, recoveryCode) => {
      const freshDmk = crypto.randomBytes(DEVICE_MASTER_KEY_LENGTH);
      const stageKeys = deriveDeviceKeys(crypto, freshDmk);
      const stageAttDir = attachmentsDir("attachments.restore");
      const target: StagedWalletTarget = {
        begin: async (): Promise<StagedWalletArea> => {
          removeDbFiles(STAGING_DB_NAME);
          removeDirectoryIfExists(stageAttDir);
          const stageRaw = await SQLite.openDatabaseAsync(STAGING_DB_NAME, undefined, walletDir().uri);
          const stageSql = await openSqliteWalletDatabase(wrapExpoSqlite(stageRaw), stageKeys.sqlcipher);
          const stageVault = makeKeyVault(stageSql.vaultStore, stageKeys.keyVault, crypto);
          const stageAttachments = makeAttachmentStore(fileBlobStore(stageAttDir), crypto);
          const closeStage = async () => {
            stageVault.wipe();
            if (!stageSql.isClosed()) {
              await stageRaw.execAsync("PRAGMA wal_checkpoint(TRUNCATE)").catch(() => undefined);
              await stageSql.close();
            }
          };
          return {
            services: { repo: stageSql.repo, vault: stageVault, attachments: stageAttachments },
            promote: async () => {
              const rec = await Effect.runPromise(stageVault.recovery);
              const envBytes = rec ? sealDmkEnvelope(crypto, freshDmk, rec) : null;
              await closeStage();
              await storeDmk(freshDmk);
              removeDbFiles(LIVE_DB_NAME);
              await dbFile(STAGING_DB_NAME).move(dbFile(LIVE_DB_NAME), { overwrite: true });
              removeDbFiles(STAGING_DB_NAME);

              const liveAtt = attachmentsDir("attachments");
              const oldAtt = attachmentsDir("attachments.old");
              removeDirectoryIfExists(oldAtt);
              if (liveAtt.exists) await liveAtt.move(oldAtt, { overwrite: true });
              if (stageAttDir.exists) await stageAttDir.move(liveAtt, { overwrite: true });
              removeDirectoryIfExists(oldAtt);

              if (envBytes) {
                await writeFileAtomic(envelopeFile(), new File(walletDir(), DMK_ENVELOPE_NEXT_NAME), envBytes);
              }
            },
            discard: async () => {
              await closeStage().catch(() => undefined);
              removeDbFiles(STAGING_DB_NAME);
              removeDirectoryIfExists(stageAttDir);
            },
          };
        },
      };
      try {
        await restoreBackup(bytes, recoveryCode, target, { crypto });
        return await openSessionWithDmk(freshDmk);
      } finally {
        freshDmk.fill(0);
        stageKeys.sqlcipher.fill(0);
        stageKeys.keyVault.fill(0);
      }
    },
  };
}
