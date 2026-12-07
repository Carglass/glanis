import {
  AES_256_GCM,
  type Argon2idShape,
  argon2idNoble,
  BACKUP_MAGIC,
  base64urlDecode,
  base64urlEncode,
  bytesEqual,
  bytesToHex,
  ContainerReader,
  concatBytes,
  DEVICE_MASTER_KEY_LENGTH,
  DMK_ENVELOPE_FORMAT,
  deriveDeviceKeys,
  makeCryptoNoble,
  utf8Encode,
} from "@glanis/domain";
import {
  type BlobStore,
  commitPreparedRecovery,
  exportBackup,
  type KeyVaultShape,
  makeAttachmentStore,
  makeKeyVault,
  openDmkEnvelope,
  openSqliteWalletDatabase,
  PatientWallet,
  type PreparedRecovery,
  prepareRecoveryCode,
  restoreBackup,
  type SqlDriver,
  type SqliteWalletDatabase,
  type StagedWalletArea,
  type StagedWalletTarget,
  sealDmkEnvelope,
} from "@glanis/patient-core";
import * as Effect from "effect/Effect";
import { Directory, File, FileMode, Paths } from "expo-file-system";
import * as SecureStore from "expo-secure-store";
import * as SQLite from "expo-sqlite";
import {
  type BackupByteSource,
  DmkInvalidatedError,
  type OpenedWalletSession,
  type PendingRecovery,
  type WalletCustody,
} from "./walletCustody";

const POINTER_SLOTS = ["pointer-a.json", "pointer-b.json"] as const;
const DMK_KEY_PREFIX = "glanis.wallet.dmk.gen.";
const DB_NAME = "wallet.db";
const ENVELOPE_RE = /^envelope-(\d+)\.glns$/;
const ENVELOPE_CANDIDATE_RE = /^envelope-(\d+)\.glns(\.tmp)?$/;
const ENVELOPE_MAC_RE = /^envelope-(\d+)\.glns\.mac$/;
const ENVELOPE_MAC_INFO = utf8Encode("glanis/dmk-envelope-mac/v1");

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

// Module-level serialization for generation lifecycle transitions and pruning protection:
// prevents a concurrent unlock from pruning a staging generation directory in flight.
let custodyQueue: Promise<void> = Promise.resolve();
const inFlightGenerations = new Set<string>();

function runSerialized<A>(fn: () => Promise<A>): Promise<A> {
  const next = custodyQueue.then(fn, fn);
  custodyQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

interface GenerationPointer {
  readonly seq: number;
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

function dmkKeyFor(generationId: string): string {
  return `${DMK_KEY_PREFIX}${generationId}`;
}

/**
 * Reads both A/B generation pointer slots and returns the highest valid `seq`, plus whether
 * either existing slot failed to read or parse (so pruning is skipped when a slot is unreadable).
 */
async function readActivePointer(): Promise<{
  readonly pointer: (GenerationPointer & { readonly slotIndex: 0 | 1 }) | null;
  readonly hadReadError: boolean;
}> {
  let best: (GenerationPointer & { readonly slotIndex: 0 | 1 }) | null = null;
  let hadReadError = false;
  for (const [idx, name] of POINTER_SLOTS.entries()) {
    const f = new File(rootDir(), name);
    if (!f.exists) continue;
    try {
      const parsed = JSON.parse(await f.text()) as Partial<GenerationPointer>;
      if (
        typeof parsed.seq === "number" &&
        Number.isInteger(parsed.seq) &&
        parsed.seq >= 1 &&
        typeof parsed.generationId === "string" &&
        /^[0-9a-f]{16}$/.test(parsed.generationId)
      ) {
        if (!best || parsed.seq > best.seq) {
          best = { seq: parsed.seq, generationId: parsed.generationId, slotIndex: idx as 0 | 1 };
        }
      } else {
        hadReadError = true;
      }
    } catch {
      hadReadError = true;
    }
  }
  return { pointer: best, hadReadError };
}

async function commitActiveGeneration(generationId: string): Promise<void> {
  const { pointer: current } = await readActivePointer();
  const nextSeq = (current?.seq ?? 0) + 1;
  const targetSlot = POINTER_SLOTS[current?.slotIndex === 0 ? 1 : 0];
  const tmp = new File(rootDir(), `${targetSlot}.tmp`);
  const target = new File(rootDir(), targetSlot);
  const payload = JSON.stringify({ seq: nextSeq, generationId } satisfies GenerationPointer);
  await tmp.write(payload);
  try {
    await tmp.move(target, { overwrite: true });
  } catch (e) {
    // Android's move fallback can copy to `target` then throw while deleting `tmp`.
    // Re-read the pointer: if `target` already carries our commit, clean up `tmp` and succeed.
    const { pointer: verified } = await readActivePointer();
    if (verified?.seq === nextSeq && verified.generationId === generationId) {
      if (tmp.exists) {
        try {
          tmp.delete();
        } catch {}
      }
      return;
    }
    throw e;
  }
}

async function moveChecked(tmp: File, dest: File, expectedBytes: Uint8Array): Promise<void> {
  try {
    await tmp.move(dest, { overwrite: true });
  } catch (e) {
    // On Android move fallback, copy may complete before source unlink throws; accept ONLY if
    // the destination matches the staged bytes byte-for-byte (never a partial copy).
    if (dest.exists) {
      try {
        if (bytesEqual(await dest.bytes(), expectedBytes)) {
          if (tmp.exists) {
            try {
              tmp.delete();
            } catch {}
          }
          return;
        }
      } catch {
        // Fall through to rethrow the original move error.
      }
    }
    throw e;
  }
  // Verify destination bytes even after a successful move (guards against Android short binary writes).
  if (!dest.exists || !bytesEqual(await dest.bytes(), expectedBytes)) {
    throw new Error(`Destination file ${dest.name} did not match written bytes`);
  }
}

/** Lists monotonic `envelope-<seq>.glns` files in `dir`, sorted ascending by sequence number. */
function listEnvelopes(dir: Directory): { readonly seq: number; readonly file: File }[] {
  if (!dir.exists) return [];
  const found: { seq: number; file: File }[] = [];
  for (const entry of dir.list()) {
    if (!(entry instanceof File)) continue;
    const m = ENVELOPE_RE.exec(entry.name);
    if (m) found.push({ seq: Number(m[1]), file: entry });
  }
  return found.sort((a, b) => a.seq - b.seq);
}

/** Lists both committed and staged `.tmp` envelope candidates, newest sequence first. */
function listEnvelopeCandidates(
  dir: Directory,
): { readonly seq: number; readonly isTmp: boolean; readonly file: File }[] {
  if (!dir.exists) return [];
  const found: { seq: number; isTmp: boolean; file: File }[] = [];
  for (const entry of dir.list()) {
    if (!(entry instanceof File)) continue;
    const m = ENVELOPE_CANDIDATE_RE.exec(entry.name);
    if (m) found.push({ seq: Number(m[1]), isTmp: Boolean(m[2]), file: entry });
  }
  // Highest seq first; committed file before .tmp for the same seq.
  return found.sort((a, b) => (b.seq !== a.seq ? b.seq - a.seq : Number(a.isTmp) - Number(b.isTmp)));
}

function latestEnvelopeFile(generationId: string): File | null {
  const list = listEnvelopes(generationDir(generationId));
  return list.at(-1)?.file ?? null;
}

function envelopeMacFile(dir: Directory, seq: number): File {
  return new File(dir, `envelope-${seq}.glns.mac`);
}

/**
 * Computes an authenticated 32-byte tag binding every byte of an envelope file (header, KEM
 * ciphertext, AES-GCM ciphertext, and tag) to `(dmk, createdAt, salt)` so unlock reconciliation
 * detects single-bit ciphertext/tag corruption, not just framing truncation.
 */
function computeEnvelopeMac(dmk: Uint8Array, createdAt: string, salt: Uint8Array, envBytes: Uint8Array): Uint8Array {
  const digest = crypto.hash(concatBytes(utf8Encode(createdAt), salt, envBytes));
  return crypto.hkdf(dmk, digest, ENVELOPE_MAC_INFO, 32);
}

async function writeEnvelopeMacBytes(dir: Directory, seq: number, mac: Uint8Array): Promise<void> {
  const tmp = new File(dir, `envelope-${seq}.glns.mac.tmp`);
  const dest = envelopeMacFile(dir, seq);
  await tmp.write(mac);
  await moveChecked(tmp, dest, mac);
}

async function writeEnvelopeMac(
  dir: Directory,
  seq: number,
  dmk: Uint8Array,
  createdAt: string,
  salt: Uint8Array,
  envBytes: Uint8Array,
): Promise<void> {
  await writeEnvelopeMacBytes(dir, seq, computeEnvelopeMac(dmk, createdAt, salt, envBytes));
}

/**
 * Checks whether `bytes` is a complete, structurally valid one-chunk `glanis-dmk-envelope/v1`
 * container matching `expectedCreatedAt` and `expectedSalt` AND its DMK-authenticated integrity
 * tag matches every byte of the file.
 */
async function isVerifiedDmkEnvelopeFor(
  dir: Directory,
  seq: number,
  bytes: Uint8Array,
  dmk: Uint8Array,
  expectedCreatedAt: string,
  expectedSalt: Uint8Array,
): Promise<boolean> {
  try {
    const reader = new ContainerReader(crypto, DMK_ENVELOPE_FORMAT);
    reader.push(bytes);
    const first = reader.next();
    if (first?.kind !== "header") return false;
    if (first.header.createdAt !== expectedCreatedAt || !bytesEqual(first.salt, expectedSalt)) return false;
    if (bytes.length < BACKUP_MAGIC.length + 4) return false;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const headerLen = view.getUint32(BACKUP_MAGIC.length);
    const chunkPrefixOff = BACKUP_MAGIC.length + 4 + headerLen;
    const expectedChunkLen = DEVICE_MASTER_KEY_LENGTH + AES_256_GCM.tagLength;
    if (bytes.length !== chunkPrefixOff + 4 + expectedChunkLen) return false;
    if (view.getUint32(chunkPrefixOff) !== expectedChunkLen) return false;
    const macFile = envelopeMacFile(dir, seq);
    if (!macFile.exists) return false;
    const storedMac = await macFile.bytes();
    const expectedMac = computeEnvelopeMac(dmk, expectedCreatedAt, expectedSalt, bytes);
    return bytesEqual(storedMac, expectedMac);
  } catch {
    return false;
  }
}

function deleteEnvelopeAndMac(dir: Directory, seq: number): void {
  for (const name of [`envelope-${seq}.glns`, `envelope-${seq}.glns.mac`, `envelope-${seq}.glns.mac.tmp`]) {
    const f = new File(dir, name);
    if (f.exists) {
      try {
        f.delete();
      } catch {}
    }
  }
}

interface ReconcileLifecycle {
  readonly isCancelled: () => boolean;
  readonly registerSecret?: (buf: Uint8Array) => () => void;
}

/**
 * Reconciles the local DMK envelope on unlock against the ACID-committed `vault_recovery` row
 * inside SQLCipher. Recovers cleanly from a process crash between vault commit and envelope move,
 * authenticates every byte of the envelope via a DMK-keyed MAC (resealing on any bit-rot or
 * tampering while the DMK is live), and always prunes stale envelopes.
 *
 * Returns `true` when the local envelope is verified on disk (or no recovery code is configured),
 * and `false` if verification/repair failed or was cancelled by `lock()` so unlock stays
 * non-blocking while the UI can warn the patient and offer a retry.
 */
/**
 * A recovery-code rotation can commit its `vault_recovery` row and then be interrupted by a lock (or
 * the process dying) before confirmation records it. On unlock, a recovery row newer than every
 * recorded rotation and backup means a NEW code is active: record the change so Settings tells the
 * patient that older backups need the previous code and that a fresh backup is required.
 */
async function noteCommittedRecoveryRotation(wallet: PatientWallet, vault: KeyVaultShape): Promise<void> {
  const rec = await Effect.runPromise(vault.recovery);
  if (!rec) return;
  const createdAt = rec.createdAt;
  rec.psk.fill(0);
  const { lastBackupAt, recoveryCodeChangedAt } = wallet.meta;
  // No earlier code or backup exists on a first setup: nothing older to warn about.
  if (lastBackupAt === null && recoveryCodeChangedAt === null) return;
  const newest = Math.max(
    lastBackupAt ? Date.parse(lastBackupAt) : 0,
    recoveryCodeChangedAt ? Date.parse(recoveryCodeChangedAt) : 0,
  );
  if (Date.parse(createdAt) > newest) await wallet.updateMeta({ recoveryCodeChangedAt: createdAt });
}

async function reconcileRecoveryEnvelope(
  genDir: Directory,
  dmk: Uint8Array,
  vault: KeyVaultShape,
  lifecycle?: ReconcileLifecycle,
): Promise<boolean> {
  const isCancelled = () => lifecycle?.isCancelled() ?? false;
  if (isCancelled()) return false;
  const rec = await Effect.runPromise(vault.recovery);
  if (!rec) {
    if (isCancelled()) return false;
    try {
      for (const entry of genDir.list()) {
        if (
          entry instanceof File &&
          (ENVELOPE_RE.test(entry.name) ||
            ENVELOPE_MAC_RE.test(entry.name) ||
            entry.name.endsWith(".glns.tmp") ||
            entry.name.endsWith(".glns.mac.tmp"))
        ) {
          try {
            entry.delete();
          } catch {}
        }
      }
    } catch {}
    return true;
  }
  const unregisterPsk = lifecycle?.registerSecret?.(rec.psk);
  try {
    if (isCancelled()) return false;
    let existing: ReturnType<typeof listEnvelopes>;
    let allCandidates: ReturnType<typeof listEnvelopeCandidates>;
    try {
      existing = listEnvelopes(genDir);
      allCandidates = listEnvelopeCandidates(genDir);
    } catch {
      return false;
    }
    const hasTemp = allCandidates.some((c) => c.isTmp);
    const latest = existing.at(-1);
    let matchesVault = false;
    // If a staged `.tmp` candidate exists, always publish a fresh verified envelope before pruning.
    if (latest && !hasTemp) {
      try {
        const latestBytes = await latest.file.bytes();
        if (isCancelled()) return false;
        matchesVault = await isVerifiedDmkEnvelopeFor(genDir, latest.seq, latestBytes, dmk, rec.createdAt, rec.salt);
      } catch {
        matchesVault = false;
      }
    }
    if (isCancelled()) return false;
    if (matchesVault && latest) {
      // Always prune stale older envelopes even when no rewrite is needed.
      for (const old of existing.slice(0, -1)) {
        deleteEnvelopeAndMac(genDir, old.seq);
      }
      return true;
    }
    // Allocate sequence strictly above BOTH committed and staged `.tmp` candidates so repair never
    // overwrites a staged `.tmp` file before the new committed envelope is verified on disk.
    // A repair write failure (e.g. full disk / read-only storage) must never block or close an
    // already-unlocked wallet: keep existing candidates intact and report repair-needed state.
    const maxSeq = allCandidates.reduce((m, c) => Math.max(m, c.seq), 0);
    const nextSeq = maxSeq + 1;
    const tmp = new File(genDir, `envelope-${nextSeq}.glns.tmp`);
    const next = new File(genDir, `envelope-${nextSeq}.glns`);
    try {
      if (isCancelled()) return false;
      // Seal envelope and compute MAC synchronously while the session is unlocked and secrets are live.
      const envBytes = sealDmkEnvelope(crypto, dmk, rec, rec.createdAt);
      const macBytes = computeEnvelopeMac(dmk, rec.createdAt, rec.salt, envBytes);
      await tmp.write(envBytes);
      if (isCancelled()) {
        if (tmp.exists) {
          try {
            tmp.delete();
          } catch {}
        }
        return false;
      }
      await moveChecked(tmp, next, envBytes);
      if (isCancelled()) return false;
      await writeEnvelopeMacBytes(genDir, nextSeq, macBytes);
    } catch {
      if (tmp.exists) {
        try {
          tmp.delete();
        } catch {}
      }
      // Leave existing candidates intact; without a verified `.mac`, next unlock or manual retry will repair.
      return false;
    }
    if (isCancelled()) return false;
    for (const old of existing) {
      deleteEnvelopeAndMac(genDir, old.seq);
    }
    for (const cand of allCandidates) {
      if (cand.isTmp) {
        try {
          cand.file.delete();
        } catch {}
      }
    }
    return true;
  } finally {
    unregisterPsk?.();
    rec.psk.fill(0);
  }
}

function removeDirectoryQuietly(dir: Directory): void {
  if (!dir.exists) return;
  try {
    dir.delete();
  } catch {
    // Best-effort cleanup of retired generation directory.
  }
}

/** Removes only generation directories confirmed neither active nor in-flight. */
function pruneInactiveGenerations(activeGenerationId: string): void {
  const keep = `gen-${activeGenerationId}`;
  for (const entry of rootDir().list()) {
    if (!(entry instanceof Directory) || !entry.name.startsWith("gen-") || entry.name === keep) continue;
    const id = entry.name.slice(4);
    if (inFlightGenerations.has(id)) continue;
    removeDirectoryQuietly(entry);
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
      const tmp = new File(dir, `${name}.tmp`);
      const target = new File(dir, name);
      await tmp.write(bytes);
      await tmp.move(target, { overwrite: true });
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
  const { pointer: active, hadReadError } = await readActivePointer();
  if (active) {
    const existing = await SecureStore.getItemAsync(dmkKeyFor(active.generationId), DMK_STORE_OPTIONS);
    if (existing !== null) {
      const bytes = base64urlDecode(existing);
      if (bytes.length !== DEVICE_MASTER_KEY_LENGTH) {
        throw new DmkInvalidatedError("Stored device master key is invalid. Use your recovery code to unlock.");
      }
      return { generationId: active.generationId, dmk: bytes };
    }
    // Active generation exists on disk, so null means biometrics/passcode changed: NEVER create a new DMK!
    throw new DmkInvalidatedError();
  }
  // Never treat an unreadable pointer slot as a fresh installation: overwriting it would let
  // subsequent pruning delete the original wallet generation.
  if (hadReadError) {
    throw new Error(
      "Your wallet metadata could not be read. Existing files were preserved — try again or restore from an encrypted backup.",
    );
  }

  // Genuine first launch (clean pointer read confirmed no active generation): create generation 1.
  const generationId = bytesToHex(crypto.randomBytes(8));
  inFlightGenerations.add(generationId);
  const freshDmk = crypto.randomBytes(DEVICE_MASTER_KEY_LENGTH);
  try {
    generationDir(generationId).create({ idempotent: true, intermediates: true });
    await storeDmk(generationId, freshDmk);
    await commitActiveGeneration(generationId);
    return { generationId, dmk: freshDmk };
  } catch (e) {
    freshDmk.fill(0);
    removeDirectoryQuietly(generationDir(generationId));
    await deleteDmkQuietly(generationId);
    throw e;
  } finally {
    inFlightGenerations.delete(generationId);
  }
}

/**
 * Restores a backup stream into a brand-new, isolated wallet generation (`gen-<nextId>`) under a
 * fresh DMK and fresh per-attachment keys. Only after every chunk + EOF authenticate does it store
 * the new DMK under `glanis.wallet.dmk.gen.<nextId>` and write the alternate A/B pointer slot with
 * `seq + 1`. The previous generation, its DMK, and its pointer slot remain completely untouched
 * until that switch succeeds (ADR-0010 §3).
 */
async function restoreIntoNewGeneration(
  source: BackupByteSource,
  recoveryCode: string,
  argon2: Argon2idShape,
  previous?: { readonly generationId: string; readonly lock: () => Promise<void> },
): Promise<OpenedWalletSession> {
  const nextGenId = bytesToHex(crypto.randomBytes(8));
  inFlightGenerations.add(nextGenId);
  const nextDir = generationDir(nextGenId);
  const nextAttDir = generationAttachmentsDir(nextGenId);
  const freshDmk = crypto.randomBytes(DEVICE_MASTER_KEY_LENGTH);
  const stageKeys = deriveDeviceKeys(crypto, freshDmk);
  let dmkStored = false;
  let pointerPublicationAttempted = false;
  let openedReplacement: OpenedWalletSession | undefined;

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
          const preRestorePtr = await readActivePointer();
          // 1. Seal the new generation's first local DMK envelope (`envelope-1.glns`) + MAC using
          //    `rec.createdAt` so its header and integrity tag match `vault_recovery` immediately.
          const rec = await Effect.runPromise(stageVault.recovery);
          if (rec) {
            try {
              const envBytes = sealDmkEnvelope(crypto, freshDmk, rec, rec.createdAt);
              const tmp = new File(nextDir, "envelope-1.glns.tmp");
              await tmp.write(envBytes);
              await moveChecked(tmp, new File(nextDir, "envelope-1.glns"), envBytes);
              await writeEnvelopeMac(nextDir, 1, freshDmk, rec.createdAt, rec.salt, envBytes);
            } finally {
              rec.psk.fill(0);
            }
          }
          await closeStage();
          // 2. Open and validate the replacement session BEFORE switching the active pointer or
          //    touching the previous generation so any open failure leaves the previous wallet intact.
          openedReplacement = await openSessionWithDmk(nextGenId, freshDmk, argon2, { skipPrune: true });
          // 3. Store new DMK under its own generation key (previous generation's DMK is untouched).
          await storeDmk(nextGenId, freshDmk);
          dmkStored = true;
          // 4. Write inactive A/B pointer slot with `seq + 1` (previous slot untouched).
          //    Once attempted, never discard `nextGenId` on uncertain outcome (prune cleans up on next unlock if uncommitted).
          pointerPublicationAttempted = true;
          await commitActiveGeneration(nextGenId);
          // 5. Post-commit cleanup is strictly best-effort: never throw after pointer publication
          //    has committed, and skip pruning unknown generations if the pre-restore pointer state
          //    had a read error.
          try {
            if (previous) {
              await previous.lock().catch(() => undefined);
              removeDirectoryQuietly(generationDir(previous.generationId));
              await deleteDmkQuietly(previous.generationId);
            }
            if (!preRestorePtr.hadReadError) {
              const ptrCheck = await readActivePointer();
              if (!ptrCheck.hadReadError && ptrCheck.pointer?.generationId === nextGenId) {
                pruneInactiveGenerations(nextGenId);
              }
            }
          } catch {
            // Committed restore must return its validated session even if cleanup/pruning fails.
          }
        },
        discard: async () => {
          await openedReplacement?.lock().catch(() => undefined);
          openedReplacement = undefined;
          await closeStage().catch(() => undefined);
          // Preserve the generation whenever pointer publication was attempted (uncertain outcome)
          // or already committed; an uncommitted orphan will be pruned on the next clean unlock.
          if (pointerPublicationAttempted) return;
          const current = await readActivePointer().catch(() => ({ pointer: null, hadReadError: true }));
          if (current.hadReadError || current.pointer?.generationId === nextGenId) return;
          removeDirectoryQuietly(nextDir);
          if (dmkStored) await deleteDmkQuietly(nextGenId);
        },
      };
    },
  };

  try {
    await restoreBackup(source, recoveryCode, target, { crypto, argon2 });
    if (!openedReplacement) {
      throw new Error("Restored wallet session was not initialized");
    }
    return openedReplacement;
  } finally {
    inFlightGenerations.delete(nextGenId);
    freshDmk.fill(0);
    stageKeys.sqlcipher.fill(0);
    stageKeys.keyVault.fill(0);
  }
}

async function openSessionWithDmk(
  generationId: string,
  rawDmk: Uint8Array,
  argon2: Argon2idShape,
  options: { readonly skipPrune?: boolean } = {},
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
  // Skip pruning if requested (pre-promotion validation) or if either pointer slot had a read/parse error.
  if (!options.skipPrune) {
    const ptrCheck = await readActivePointer();
    if (!ptrCheck.hadReadError && ptrCheck.pointer?.generationId === generationId) {
      pruneInactiveGenerations(generationId);
    }
  }

  const vault = makeKeyVault(sqlDb.vaultStore, deviceKeys.keyVault, crypto);
  deviceKeys.keyVault.fill(0);
  const attachments = makeAttachmentStore(fileBlobStore(generationAttachmentsDir(generationId)), crypto);
  let wallet: PatientWallet | undefined;
  let recoveryEnvelopeNeedsRepair = false;
  try {
    wallet = await PatientWallet.open({ repo: sqlDb.repo, vault, attachments }, { crypto });
    // Reconcile any interrupted recovery-code install (e.g. process terminated after vault commit
    // but before the new envelope moved into place): vault_recovery is ACID-committed inside
    // SQLCipher, so re-sealing from `(dmk, rec)` restores a matching monotonic envelope on unlock.
    recoveryEnvelopeNeedsRepair = !(await reconcileRecoveryEnvelope(genDir, dmk, vault));
    await noteCommittedRecoveryRotation(wallet, vault).catch(() => undefined);
  } catch (e) {
    dmk.fill(0);
    vault.wipe();
    await wallet?.close().catch(() => undefined);
    await sqlDb.close().catch(() => undefined);
    throw e;
  }

  const pendingRecoveries = new Set<PreparedRecovery>();
  const activeSecrets = new Set<Uint8Array>();
  const registerSecret = (buf: Uint8Array) => {
    activeSecrets.add(buf);
    return () => {
      activeSecrets.delete(buf);
    };
  };
  let locked = false;
  const lock = async () => {
    if (locked) return;
    locked = true;
    for (const p of pendingRecoveries) p.wipe();
    pendingRecoveries.clear();
    for (const s of activeSecrets) s.fill(0);
    activeSecrets.clear();
    dmk.fill(0);
    vault.wipe();
    await wallet.close();
    await sqlDb.close();
  };

  return {
    wallet,
    encrypted: true,
    recoveryEnvelopeNeedsRepair,
    hasRecoveryCode: async () => {
      // Presence only: wipe the decrypted PSK copy at once.
      const rec = await Effect.runPromise(vault.recovery);
      rec?.psk.fill(0);
      return rec !== null;
    },
    repairRecoveryEnvelope: () =>
      runSerialized(async () => {
        if (locked) return false;
        const dmkSnapshot = dmk.slice();
        const unregisterDmk = registerSecret(dmkSnapshot);
        try {
          return await reconcileRecoveryEnvelope(genDir, dmkSnapshot, vault, {
            isCancelled: () => locked,
            registerSecret,
          });
        } finally {
          unregisterDmk();
          dmkSnapshot.fill(0);
        }
      }),
    prepareRecovery: async (): Promise<PendingRecovery> => {
      if (locked) throw new Error("The wallet is locked");
      // Snapshot DMK for the async Argon2id derivation so a concurrent lock cannot cause sealing
      // of a zeroed DMK; if locked while deriving, wipe and reject before registering anything.
      const dmkSnapshot = dmk.slice();
      const unregisterDmk = registerSecret(dmkSnapshot);
      let prepared: PreparedRecovery;
      try {
        prepared = await prepareRecoveryCode(dmkSnapshot, { crypto, argon2 });
      } finally {
        unregisterDmk();
        dmkSnapshot.fill(0);
      }
      if (locked) {
        prepared.wipe();
        throw new Error("The wallet locked before recovery setup finished");
      }
      pendingRecoveries.add(prepared);
      let settled = false;
      const discard = () => {
        if (settled) return;
        settled = true;
        pendingRecoveries.delete(prepared);
        prepared.wipe();
      };
      return {
        recoveryCode: prepared.recoveryCode,
        createdAt: prepared.createdAt,
        discard,
        commit: () =>
          runSerialized(async () => {
            if (settled || locked) {
              prepared.wipe();
              throw new Error("The wallet locked before recovery setup was confirmed");
            }
            settled = true;
            // Stays registered with the lock until the confirmation finishes, so backgrounding during
            // the database and envelope writes still wipes it immediately.
            try {
              const previousRecord = await Effect.runPromise(vault.recovery);
              // Presence only: the decrypted copy is wiped immediately.
              previousRecord?.psk.fill(0);
              const hadPrevious = previousRecord !== null;
              if (locked) throw new Error("The wallet locked before recovery setup was confirmed");
              // Non-destructive monotonic envelope naming (`envelope-<seq>.glns`): serialized through
              // `runSerialized` so two confirmations in one generation never share a sequence slot.
              const existingEnvelopes = listEnvelopes(genDir);
              const nextSeq = listEnvelopeCandidates(genDir).reduce((m, c) => Math.max(m, c.seq), 0) + 1;
              const tmpEnv = new File(genDir, `envelope-${nextSeq}.glns.tmp`);
              const nextEnv = new File(genDir, `envelope-${nextSeq}.glns`);
              let stagedEnvelopeBytes: Uint8Array | null = null;
              let touchedNextEnv = false;
              await commitPreparedRecovery(vault, prepared, {
                isCancelled: () => locked,
                registerSecret,
                stageEnvelope: async (envelope) => {
                  stagedEnvelopeBytes = envelope;
                  await tmpEnv.write(envelope);
                },
                commitEnvelope: async () => {
                  if (!stagedEnvelopeBytes) throw new Error("Envelope was not staged");
                  if (locked) throw new Error("The wallet locked before recovery setup was confirmed");
                  touchedNextEnv = true;
                  await moveChecked(tmpEnv, nextEnv, stagedEnvelopeBytes);
                  // The integrity tag needs the live DMK: a lock during the move wiped it.
                  if (locked) throw new Error("The wallet locked before recovery setup was confirmed");
                  await writeEnvelopeMac(
                    genDir,
                    nextSeq,
                    dmk,
                    prepared.createdAt,
                    prepared.material.salt,
                    stagedEnvelopeBytes,
                  );
                },
                discardEnvelope: async () => {
                  if (tmpEnv.exists) {
                    try {
                      tmpEnv.delete();
                    } catch {}
                  }
                  if (touchedNextEnv) {
                    deleteEnvelopeAndMac(genDir, nextSeq);
                  }
                },
              });
              if (hadPrevious) {
                await wallet.updateMeta({ recoveryCodeChangedAt: prepared.createdAt }).catch(() => undefined);
              }
              // Only after vault + new envelope are durable (and the session is still unlocked, so the
              // replacement tag was computed with the live DMK), prune older envelope files.
              if (locked) return;
              for (const old of existingEnvelopes) {
                deleteEnvelopeAndMac(genDir, old.seq);
              }
            } finally {
              pendingRecoveries.delete(prepared);
              prepared.wipe();
            }
          }),
      };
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
          { crypto, recordBackupMeta: false },
        );
        handle.close();
        await tmp.move(target, { overwrite: true });
        await wallet.updateMeta({ lastBackupAt: summary.createdAt }).catch(() => undefined);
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
      runSerialized(() => restoreIntoNewGeneration(source, recoveryCode, argon2, { generationId, lock })),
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
      const { pointer: active } = await readActivePointer();
      if (!active) return { hasWallet: false, hasDmkEnvelope: false };
      return {
        hasWallet: generationDbFile(active.generationId).exists,
        hasDmkEnvelope:
          latestEnvelopeFile(active.generationId) !== null ||
          listEnvelopeCandidates(generationDir(active.generationId)).length > 0,
      };
    },
    unlock: () =>
      runSerialized(async () => {
        const { generationId, dmk } = await readOrCreateActiveGeneration();
        try {
          return await openSessionWithDmk(generationId, dmk, argon2);
        } finally {
          dmk.fill(0);
        }
      }),
    unlockWithRecoveryCode: (recoveryCode) =>
      runSerialized(async () => {
        const { pointer: active } = await readActivePointer();
        if (!active) {
          throw new Error("No wallet exists on this device. Restore from an encrypted backup file instead.");
        }
        const genDir = generationDir(active.generationId);
        const candidates = listEnvelopeCandidates(genDir);
        if (candidates.length === 0) {
          throw new Error("No local recovery envelope was found on this device. Restore from a backup file instead.");
        }
        // Try committed and staged `.tmp` candidates (newest seq first) so an interrupted install
        // where the vault already committed still recovers cleanly; verify against the committed
        // `vault_recovery` row inside SQLCipher before accepting.
        let lastError: unknown;
        for (const cand of candidates) {
          let opened: { readonly dmk: Uint8Array; readonly createdAt: string };
          let candSalt: Uint8Array | null = null;
          try {
            const bytes = await cand.file.bytes();
            const hdrReader = new ContainerReader(crypto, DMK_ENVELOPE_FORMAT);
            hdrReader.push(bytes);
            const hdr = hdrReader.next();
            if (hdr?.kind === "header") candSalt = hdr.salt;
            opened = await openDmkEnvelope(bytes, recoveryCode, { crypto, argon2 });
          } catch (e) {
            lastError = e;
            continue;
          }
          let session: OpenedWalletSession | undefined;
          try {
            session = await openSessionWithDmk(active.generationId, opened.dmk, argon2);
            const committed = await Effect.runPromise(session.wallet.internals.services.vault.recovery);
            const matchesCommitted =
              committed !== null &&
              committed.createdAt === opened.createdAt &&
              candSalt !== null &&
              bytesEqual(committed.salt, candSalt);
            committed?.psk.fill(0);
            if (!matchesCommitted) {
              await session.lock().catch(() => undefined);
              session = undefined;
              lastError = new Error("Recovery code does not match the committed recovery key for this wallet");
              continue;
            }
            // Re-store the verified DMK under the current biometric enrollment.
            await storeDmk(active.generationId, opened.dmk);
            return session;
          } catch (e) {
            await session?.lock().catch(() => undefined);
            throw e;
          } finally {
            opened.dmk.fill(0);
          }
        }
        throw lastError instanceof Error ? lastError : new Error("Invalid recovery code");
      }),
    restoreWhileLocked: (source, recoveryCode) =>
      runSerialized(async () => {
        const { pointer: active } = await readActivePointer();
        return restoreIntoNewGeneration(
          source,
          recoveryCode,
          argon2,
          active ? { generationId: active.generationId, lock: async () => undefined } : undefined,
        );
      }),
  };
}
