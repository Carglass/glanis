import {
  type Argon2idShape,
  argon2idNoble,
  base64urlDecode,
  base64urlEncode,
  bytesToHex,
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
import { Directory, File, FileMode, Paths } from "expo-file-system";
import * as SecureStore from "expo-secure-store";
import * as SQLite from "expo-sqlite";
import {
  type BackupByteSource,
  DmkInvalidatedError,
  type OpenedWalletSession,
  type WalletCustody,
} from "./walletCustody";

const ACTIVE_GEN_FILE = "active-generation.json";
const ACTIVE_GEN_NEXT_FILE = "active-generation.json.next";
const DMK_KEY_PREFIX = "glanis.wallet.dmk.gen.";
const DB_NAME = "wallet.db";
const DMK_ENVELOPE_NAME = "dmk.envelope.glns";
const DMK_ENVELOPE_NEXT_NAME = "dmk.envelope.glns.next";

/**
 * Hardware-backed DMK options (ADR-0010 §2): never synced to iCloud/backups, deleted if the
 * device passcode is removed (`WHEN_PASSCODE_SET_THIS_DEVICE_ONLY`), and gated by user
 * authentication (`requireAuthentication: true`).
 *
 * Passcode-only fallback (iOS `.userPresence` / Android `AUTH_DEVICE_CREDENTIAL`) requires a
 * custom native Expo module compiled with Xcode/Android SDK (Phase 4 native-build gate).
 */
const DMK_STORE_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_PASSCODE_SET_THIS_DEVICE_ONLY,
  requireAuthentication: true,
  authenticationPrompt: "Unlock your Glanis health wallet",
};

const crypto = makeCryptoNoble();

interface ActiveGenerationPointer {
  readonly generationId: string;
}

function rootDir(): Directory {
  const dir = new Directory(Paths.document, "glanis-wallet");
  dir.create({ idempotent: true, intermediates: true });
  return dir;
}

function generationDir(generationId: string): Directory {
  return new Directory(rootDir(), `gen-${generationId}`);
}

function generationDbFile(generationId: string): File {
  return new File(generationDir(generationId), DB_NAME);
}

function generationAttachmentsDir(generationId: string): Directory {
  return new Directory(generationDir(generationId), "attachments");
}

function generationEnvelopeFile(generationId: string): File {
  return new File(generationDir(generationId), DMK_ENVELOPE_NAME);
}

function dmkKeyFor(generationId: string): string {
  return `${DMK_KEY_PREFIX}${generationId}`;
}

async function writeFileAtomic(target: File, next: File, content: string | Uint8Array): Promise<void> {
  await next.write(content);
  await next.move(target, { overwrite: true });
}

async function readActiveGenerationId(): Promise<string | null> {
  const ptr = new File(rootDir(), ACTIVE_GEN_FILE);
  if (!ptr.exists) return null;
  try {
    const parsed = JSON.parse(await ptr.text()) as Partial<ActiveGenerationPointer>;
    return typeof parsed.generationId === "string" && /^[0-9a-f]{16}$/.test(parsed.generationId)
      ? parsed.generationId
      : null;
  } catch {
    return null;
  }
}

async function commitActiveGenerationId(generationId: string): Promise<void> {
  const payload = JSON.stringify({ generationId } satisfies ActiveGenerationPointer);
  await writeFileAtomic(new File(rootDir(), ACTIVE_GEN_FILE), new File(rootDir(), ACTIVE_GEN_NEXT_FILE), payload);
}

function removeDirectoryQuietly(dir: Directory): void {
  if (!dir.exists) return;
  try {
    dir.delete();
  } catch {
    // Best-effort cleanup of retired generation directory.
  }
}

/** Removes orphaned staging or superseded `gen-*` directories left behind by a crash. */
function pruneInactiveGenerations(activeGenerationId: string): void {
  const keep = `gen-${activeGenerationId}`;
  for (const entry of rootDir().list()) {
    if (entry instanceof Directory && entry.name.startsWith("gen-") && entry.name !== keep) {
      removeDirectoryQuietly(entry);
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
      await writeFileAtomic(new File(dir, name), new File(dir, `${name}.tmp`), bytes);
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

function assertBiometricSupport(): void {
  if (!SecureStore.canUseBiometricAuthentication()) {
    throw new Error(
      "Biometric authentication must be enrolled on this device to protect your Glanis wallet (ADR-0010 §2).",
    );
  }
}

async function storeDmk(generationId: string, dmk: Uint8Array): Promise<void> {
  assertBiometricSupport();
  await SecureStore.setItemAsync(dmkKeyFor(generationId), base64urlEncode(dmk), DMK_STORE_OPTIONS);
}

async function deleteDmkQuietly(generationId: string): Promise<void> {
  try {
    await SecureStore.deleteItemAsync(dmkKeyFor(generationId));
  } catch {
    // Best-effort cleanup of retired generation DMK.
  }
}

async function readOrCreateActiveGeneration(): Promise<{ generationId: string; dmk: Uint8Array }> {
  const activeId = await readActiveGenerationId();
  if (activeId) {
    const existing = await SecureStore.getItemAsync(dmkKeyFor(activeId), DMK_STORE_OPTIONS);
    if (existing !== null) {
      const bytes = base64urlDecode(existing);
      if (bytes.length !== DEVICE_MASTER_KEY_LENGTH) {
        throw new DmkInvalidatedError("Stored device master key is invalid. Use your recovery code to unlock.");
      }
      return { generationId: activeId, dmk: bytes };
    }
    // Active generation exists on disk, so null means biometrics/passcode changed: NEVER create a new DMK!
    throw new DmkInvalidatedError();
  }

  // Genuine first launch: create generation 1 with a fresh 256-bit DMK.
  const generationId = bytesToHex(crypto.randomBytes(8));
  const freshDmk = crypto.randomBytes(DEVICE_MASTER_KEY_LENGTH);
  generationDir(generationId).create({ idempotent: true, intermediates: true });
  await storeDmk(generationId, freshDmk);
  await commitActiveGenerationId(generationId);
  return { generationId, dmk: freshDmk };
}

/**
 * Restores a backup stream into a brand-new, isolated wallet generation (`gen-<nextId>`) under a
 * fresh DMK and fresh per-attachment keys. Only after every chunk + EOF authenticate does it store
 * the new DMK under `glanis.wallet.dmk.gen.<nextId>` and atomically move `active-generation.json`.
 * The previous generation and its DMK remain completely untouched until that atomic pointer switch
 * succeeds (ADR-0010 §3).
 */
async function restoreIntoNewGeneration(
  source: BackupByteSource,
  recoveryCode: string,
  argon2: Argon2idShape,
  previous?: { readonly generationId: string; readonly lock: () => Promise<void> },
): Promise<OpenedWalletSession> {
  const nextGenId = bytesToHex(crypto.randomBytes(8));
  const nextDir = generationDir(nextGenId);
  const nextAttDir = generationAttachmentsDir(nextGenId);
  const freshDmk = crypto.randomBytes(DEVICE_MASTER_KEY_LENGTH);
  const stageKeys = deriveDeviceKeys(crypto, freshDmk);
  let dmkStored = false;

  const target: StagedWalletTarget = {
    begin: async (): Promise<StagedWalletArea> => {
      removeDirectoryQuietly(nextDir);
      nextDir.create({ idempotent: true, intermediates: true });
      const stageRaw = await SQLite.openDatabaseAsync(DB_NAME, undefined, nextDir.uri);
      let stageSql: SqliteWalletDatabase;
      try {
        // Fail closed if SQLCipher is not active (ADR-0008 §6).
        stageSql = await openSqliteWalletDatabase(wrapExpoSqlite(stageRaw), stageKeys.sqlcipher, {
          requireSqlCipher: true,
        });
      } catch (e) {
        await stageRaw.closeAsync().catch(() => undefined);
        throw e;
      }
      const stageVault = makeKeyVault(stageSql.vaultStore, stageKeys.keyVault, crypto);
      const stageAttachments = makeAttachmentStore(fileBlobStore(nextAttDir), crypto);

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
          // 1. Seal the new generation's local DMK envelope before closing staging.
          const rec = await Effect.runPromise(stageVault.recovery);
          if (rec) {
            const envBytes = sealDmkEnvelope(crypto, freshDmk, rec);
            await writeFileAtomic(
              generationEnvelopeFile(nextGenId),
              new File(nextDir, DMK_ENVELOPE_NEXT_NAME),
              envBytes,
            );
          }
          await closeStage();
          // 2. Store new DMK under its own generation key (previous generation's DMK is untouched).
          await storeDmk(nextGenId, freshDmk);
          dmkStored = true;
          // 3. Single atomic pointer switch to the complete new generation.
          await commitActiveGenerationId(nextGenId);
          // 4. Only now lock and clean up the superseded generation (best-effort).
          if (previous) {
            await previous.lock().catch(() => undefined);
            removeDirectoryQuietly(generationDir(previous.generationId));
            await deleteDmkQuietly(previous.generationId);
          }
        },
        discard: async () => {
          await closeStage().catch(() => undefined);
          removeDirectoryQuietly(nextDir);
          if (dmkStored) await deleteDmkQuietly(nextGenId);
        },
      };
    },
  };

  try {
    await restoreBackup(source, recoveryCode, target, { crypto, argon2 });
    return await openSessionWithDmk(nextGenId, freshDmk, argon2);
  } finally {
    freshDmk.fill(0);
    stageKeys.sqlcipher.fill(0);
    stageKeys.keyVault.fill(0);
  }
}

async function openSessionWithDmk(
  generationId: string,
  rawDmk: Uint8Array,
  argon2: Argon2idShape,
): Promise<OpenedWalletSession> {
  const dmk = rawDmk.slice();
  const deviceKeys = deriveDeviceKeys(crypto, dmk);
  const genDir = generationDir(generationId);
  genDir.create({ idempotent: true, intermediates: true });
  const rawDb = await SQLite.openDatabaseAsync(DB_NAME, undefined, genDir.uri);
  let sqlDb: SqliteWalletDatabase;
  try {
    // Fail closed if SQLCipher is not active (ADR-0008 §6).
    sqlDb = await openSqliteWalletDatabase(wrapExpoSqlite(rawDb), deviceKeys.sqlcipher, {
      requireSqlCipher: true,
    });
  } catch (e) {
    deviceKeys.sqlcipher.fill(0);
    deviceKeys.keyVault.fill(0);
    dmk.fill(0);
    await rawDb.closeAsync().catch(() => undefined);
    throw e;
  }
  deviceKeys.sqlcipher.fill(0);
  pruneInactiveGenerations(generationId);

  const vault = makeKeyVault(sqlDb.vaultStore, deviceKeys.keyVault, crypto);
  deviceKeys.keyVault.fill(0);
  const attachments = makeAttachmentStore(fileBlobStore(generationAttachmentsDir(generationId)), crypto);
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

  return {
    wallet,
    encrypted: true,
    hasRecoveryCode: async () => (await Effect.runPromise(vault.recovery)) !== null,
    setupOrRotateRecovery: async () => {
      const existing = await Effect.runPromise(vault.recovery);
      const nextEnv = new File(genDir, DMK_ENVELOPE_NEXT_NAME);
      const liveEnv = generationEnvelopeFile(generationId);
      const hook = {
        crypto,
        argon2,
        stageEnvelope: async (envelope: Uint8Array) => {
          await nextEnv.write(envelope);
        },
        commitEnvelope: async () => {
          await nextEnv.move(liveEnv, { overwrite: true });
        },
        discardEnvelope: async () => {
          if (nextEnv.exists) nextEnv.delete();
        },
      };
      const res = existing ? await rotateRecoveryCode(wallet, dmk, hook) : await setupRecoveryCode(vault, dmk, hook);
      return { recoveryCode: res.recoveryCode, createdAt: res.createdAt };
    },
    exportBackupFile: async () => {
      // Stream encrypted container chunks directly to a temp file (no full-file RAM buffer),
      // then move atomically into place BEFORE any share/document picker opens (ADR-0010 §2, §3).
      const exportsDir = new Directory(rootDir(), "exports");
      exportsDir.create({ idempotent: true, intermediates: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const fileName = `glanis-backup-${stamp}.glnsbk`;
      const tmp = new File(exportsDir, `${fileName}.tmp`);
      const target = new File(exportsDir, fileName);
      if (tmp.exists) tmp.delete();
      tmp.create({ overwrite: true });
      const handle = tmp.open(FileMode.Truncate);
      try {
        const summary = await exportBackup(
          wallet,
          async (chunk) => {
            await handle.writeBytes(chunk);
          },
          { crypto },
        );
        handle.close();
        await tmp.move(target, { overwrite: true });
        return { uri: target.uri, fileName, createdAt: summary.createdAt };
      } catch (e) {
        try {
          handle.close();
        } catch {}
        if (tmp.exists) {
          try {
            tmp.delete();
          } catch {}
        }
        throw e;
      }
    },
    restoreFromBackup: (source, recoveryCode) =>
      restoreIntoNewGeneration(source, recoveryCode, argon2, { generationId, lock }),
    lock,
  };
}

/**
 * Native SQLCipher + hardware-backed DMK custody (ADR-0008 §6, ADR-0010 §2–§3).
 * Accepts an optional native `Argon2idShape` (defaults to the pure-JS `@noble/hashes` fallback
 * until the native Argon2id module is compiled and vector-verified in the native build gate).
 */
export function createWalletCustody(options: { readonly argon2?: Argon2idShape } = {}): WalletCustody {
  const argon2 = options.argon2 ?? argon2idNoble;
  return {
    encrypted: true,
    status: async () => {
      const activeId = await readActiveGenerationId();
      if (!activeId) return { hasWallet: false, hasDmkEnvelope: false };
      return {
        hasWallet: generationDbFile(activeId).exists,
        hasDmkEnvelope: generationEnvelopeFile(activeId).exists,
      };
    },
    unlock: async () => {
      const { generationId, dmk } = await readOrCreateActiveGeneration();
      try {
        return await openSessionWithDmk(generationId, dmk, argon2);
      } finally {
        dmk.fill(0);
      }
    },
    unlockWithRecoveryCode: async (recoveryCode) => {
      const activeId = await readActiveGenerationId();
      if (!activeId) {
        throw new Error("No wallet exists on this device. Restore from an encrypted backup file instead.");
      }
      const env = generationEnvelopeFile(activeId);
      if (!env.exists) {
        throw new Error("No local recovery envelope was found on this device. Restore from a backup file instead.");
      }
      const bytes = await env.bytes();
      const { dmk } = await openDmkEnvelope(bytes, recoveryCode, { crypto, argon2 });
      try {
        // Re-store the recovered DMK under the current biometric enrollment.
        await storeDmk(activeId, dmk);
        return await openSessionWithDmk(activeId, dmk, argon2);
      } finally {
        dmk.fill(0);
      }
    },
    restoreWhileLocked: async (source, recoveryCode) => {
      const activeId = await readActiveGenerationId();
      return restoreIntoNewGeneration(
        source,
        recoveryCode,
        argon2,
        activeId ? { generationId: activeId, lock: async () => undefined } : undefined,
      );
    },
  };
}
