import {
  type Argon2idShape,
  argon2idNoble,
  BACKUP_FORMAT,
  BackupError,
  base64urlDecode,
  base64urlEncode,
  ContainerReader,
  ContainerWriter,
  type CryptoShape,
  concatBytes,
  DEVICE_MASTER_KEY_LENGTH,
  DMK_ENVELOPE_FORMAT,
  deriveRecoveryKeys,
  formatRecoveryCode,
  type KeyId,
  makeCryptoNoble,
  type OrganizationId,
  openContainer,
  parseJson,
  parseRecoveryCode,
  RECOVERY_SALT_LENGTH,
  RECOVERY_SECRET_LENGTH,
  type SigningSeed,
  sealContainer,
  utf8Encode,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import { MAX_ATTACHMENT_BYTES } from "./attachments";
import { rowsOf, validateWalletRow, WALLET_TABLES, type WalletChange, type WalletTable } from "./rows";
import type { ExportedSeed, KeyVaultShape, RecoveryMaterial } from "./services";
import type { Connection, StoredAttachment, WalletMeta } from "./state";
import type { PatientWallet, WalletServices } from "./wallet";

const MAX_FRAME_META_BYTES = 16 * 1024 * 1024;
const STREAM_SLICE_BYTES = 256 * 1024;
const ROW_COMMIT_BATCH = 100;
const EMPTY_BYTES = new Uint8Array(0);

// Per-vault serialization for recovery code installs so two overlapping calls sharing a vault
// cannot roll back a newer committed recovery install (initial read through commit/rollback).
const vaultRecoveryQueues = new WeakMap<KeyVaultShape, Promise<void>>();

async function withVaultRecoveryLock<A>(vault: KeyVaultShape, fn: () => Promise<A>): Promise<A> {
  const prev = vaultRecoveryQueues.get(vault) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const next = prev.then(() => gate);
  vaultRecoveryQueues.set(vault, next);
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect);

const uint32be = (n: number): Uint8Array => {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, n);
  return out;
};

function corrupt(message: string): never {
  throw new BackupError({ reason: "chunk-invalid", message });
}

// ── Local DMK recovery envelope (ADR-0010 §3) ────────────────────────────

/**
 * Seals the 256-bit Device Master Key into a one-chunk `glanis-dmk-envelope/v1` container using the
 * vault's recovery public key and PSK. Stored in private device files so a biometric change can
 * unlock the wallet on the same device with the recovery code (ADR-0010 §2, §3).
 */
export function sealDmkEnvelope(
  crypto: CryptoShape,
  dmk: Uint8Array,
  recovery: RecoveryMaterial,
  createdAt: string = new Date().toISOString(),
): Uint8Array {
  if (dmk.length !== DEVICE_MASTER_KEY_LENGTH) {
    throw new BackupError({ reason: "locked", message: "The device master key is 32 bytes" });
  }
  return sealContainer(
    crypto,
    {
      format: DMK_ENVELOPE_FORMAT,
      salt: recovery.salt,
      recoveryPublicKey: recovery.publicKey,
      psk: recovery.psk,
      createdAt,
    },
    dmk,
  );
}

/**
 * Opens a `glanis-dmk-envelope/v1` container with the patient's recovery code, returning the 32-byte
 * Device Master Key. Refuses `glanis-backup/v1` files (separate HKDF info and format tag).
 */
export async function openDmkEnvelope(
  envelopeBytes: Uint8Array,
  recoveryCode: string,
  options: { crypto?: CryptoShape; argon2?: Argon2idShape } = {},
): Promise<{ readonly dmk: Uint8Array; readonly createdAt: string }> {
  const crypto = options.crypto ?? makeCryptoNoble();
  const argon2 = options.argon2 ?? argon2idNoble;
  const secret = parseRecoveryCode(recoveryCode);
  let kemSeed: Uint8Array | undefined;
  let psk: Uint8Array | undefined;
  try {
    const opened = await openContainer(crypto, DMK_ENVELOPE_FORMAT, envelopeBytes, async (salt) => {
      const derived = await deriveRecoveryKeys(crypto, argon2, secret, salt);
      kemSeed = derived.kemSeed;
      psk = derived.psk;
      return derived;
    });
    if (opened.plaintext.length !== DEVICE_MASTER_KEY_LENGTH) {
      return corrupt(`Expected a ${DEVICE_MASTER_KEY_LENGTH}-byte DMK, got ${opened.plaintext.length}`);
    }
    return { dmk: opened.plaintext, createdAt: opened.header.createdAt };
  } finally {
    secret.fill(0);
    kemSeed?.fill(0);
    psk?.fill(0);
  }
}

// ── Recovery code setup and rotation (ADR-0010 §3) ───────────────────────

/**
 * A recovery code's public identity: the hash of its ML-KEM-1024 recovery public key `rpk`. Compared
 * by equality, never by time, so clock changes cannot confuse which code is active or protects a backup.
 */
export function recoveryCodeId(crypto: CryptoShape, recoveryPublicKey: Uint8Array): string {
  return base64urlEncode(crypto.hash(recoveryPublicKey));
}

export interface SetupRecoveryResult {
  /** Shown once to the patient as 13 groups of 4 base32 chars; never stored by the app. */
  readonly recoveryCode: string;
  readonly recoveryCodeId: string;
  /** Fresh `glanis-dmk-envelope/v1` wrapping the current device master key. */
  readonly envelope: Uint8Array;
  readonly createdAt: string;
}

export interface SetupRecoveryOptions {
  readonly crypto?: CryptoShape;
  readonly argon2?: Argon2idShape;
  readonly now?: () => Date;
  /** Optional two-phase envelope install: stage to disk BEFORE mutating vault, then atomically promote. */
  readonly stageEnvelope?: (envelope: Uint8Array) => Promise<void>;
  readonly commitEnvelope?: () => Promise<void>;
  readonly discardEnvelope?: () => Promise<void>;
}

export interface CommitRecoveryOptions
  extends Pick<SetupRecoveryOptions, "stageEnvelope" | "commitEnvelope" | "discardEnvelope"> {
  /** True once the session locked: the commit stops before writing the vault or promoting the envelope. */
  readonly isCancelled?: () => boolean;
  /** Hands the decrypted previous recovery secret to the session lock, which wipes it immediately. */
  readonly registerSecret?: (buf: Uint8Array) => () => void;
}

export interface PreparedRecovery {
  /** Shown once to the patient as 13 groups of 4 base32 chars; never stored by the app. */
  readonly recoveryCode: string;
  readonly recoveryCodeId: string;
  readonly createdAt: string;
  readonly material: RecoveryMaterial;
  /** Fresh `glanis-dmk-envelope/v1` wrapping the current device master key. */
  readonly envelope: Uint8Array;
  /** Zeroes in-memory key material if the patient cancels or locks before confirming. */
  readonly wipe: () => void;
}

/**
 * Generates a fresh 256-bit recovery secret `R`, derives `(rpk, salt, psk)`, and seals a local
 * DMK envelope in memory WITHOUT mutating vault or disk yet. Call `commitPreparedRecovery` once
 * the patient confirms they have saved the code (ADR-0010 §3).
 */
export async function prepareRecoveryCode(
  dmk: Uint8Array,
  options: { readonly crypto?: CryptoShape; readonly argon2?: Argon2idShape; readonly now?: () => Date } = {},
): Promise<PreparedRecovery> {
  if (dmk.length !== DEVICE_MASTER_KEY_LENGTH) {
    throw new BackupError({ reason: "locked", message: "The device master key is 32 bytes" });
  }
  const crypto = options.crypto ?? makeCryptoNoble();
  const argon2 = options.argon2 ?? argon2idNoble;
  const createdAt = (options.now?.() ?? new Date()).toISOString();
  const secret = crypto.randomBytes(RECOVERY_SECRET_LENGTH);
  const salt = crypto.randomBytes(RECOVERY_SALT_LENGTH);
  const recoveryCode = formatRecoveryCode(secret);
  let kemSeed: Uint8Array | undefined;
  try {
    const derived = await deriveRecoveryKeys(crypto, argon2, secret, salt);
    kemSeed = derived.kemSeed;
    const material: RecoveryMaterial = { publicKey: derived.publicKey, salt, psk: derived.psk, createdAt };
    const envelope = sealDmkEnvelope(crypto, dmk, material, createdAt);
    return {
      recoveryCode,
      recoveryCodeId: recoveryCodeId(crypto, material.publicKey),
      createdAt,
      material,
      envelope,
      wipe: () => {
        material.psk.fill(0);
      },
    };
  } finally {
    secret.fill(0);
    kemSeed?.fill(0);
  }
}

/**
 * Atomically installs a prepared recovery material + local DMK envelope into `vault` and disk,
 * rolling `vault` back (including to empty `null` on first-time setup) if envelope commit fails.
 */
export async function commitPreparedRecovery(
  vault: KeyVaultShape,
  prepared: PreparedRecovery,
  options: CommitRecoveryOptions = {},
): Promise<SetupRecoveryResult> {
  const assertLive = () => {
    if (options.isCancelled?.()) {
      throw new BackupError({ reason: "locked", message: "The wallet locked before recovery setup was confirmed" });
    }
  };
  return withVaultRecoveryLock(vault, async () => {
    let previous: RecoveryMaterial | null = null;
    let unregisterPrevious: (() => void) | undefined;
    let vaultCommitted = false;
    try {
      previous = await run(vault.recovery);
      if (previous) unregisterPrevious = options.registerSecret?.(previous.psk);
      assertLive();
      if (options.stageEnvelope) await options.stageEnvelope(prepared.envelope);
      // Checked synchronously right before the vault seals the PSK: a lock wipes the prepared PSK and
      // the vault together, so nothing zeroed can be sealed into the recovery record.
      assertLive();
      await run(vault.setRecovery(prepared.material));
      vaultCommitted = true;
      if (options.commitEnvelope) {
        try {
          // A lock during the pending `setRecovery` must still stop promotion (rolled back below).
          assertLive();
          await options.commitEnvelope();
        } catch (e) {
          let rolledBack = false;
          try {
            await run(vault.setRecovery(previous));
            rolledBack = true;
          } catch {
            rolledBack = false;
          }
          // Only remove the staged candidate envelope after confirming the previous vault row
          // was restored; otherwise keep candidates so recovery can match the durable vault row.
          if (rolledBack) {
            await options.discardEnvelope?.().catch(() => undefined);
          }
          throw e;
        }
      }
      return {
        recoveryCode: prepared.recoveryCode,
        recoveryCodeId: prepared.recoveryCodeId,
        envelope: prepared.envelope,
        createdAt: prepared.createdAt,
      };
    } catch (e) {
      if (!vaultCommitted) {
        await options.discardEnvelope?.().catch(() => undefined);
      }
      throw e;
    } finally {
      prepared.wipe();
      unregisterPrevious?.();
      previous?.psk.fill(0);
    }
  });
}

/**
 * Generates and commits a fresh 256-bit recovery secret `R`, rolling back vault recovery
 * (including to empty on first setup) if the envelope commit fails.
 */
export async function setupRecoveryCode(
  vault: KeyVaultShape,
  dmk: Uint8Array,
  options: SetupRecoveryOptions = {},
): Promise<SetupRecoveryResult> {
  const prepared = await prepareRecoveryCode(dmk, options);
  return commitPreparedRecovery(vault, prepared, options);
}

/** What a confirmed recovery code records in wallet metadata. */
export const confirmedRecoveryMeta = (result: {
  readonly recoveryCodeId: string;
  readonly createdAt: string;
}): Partial<WalletMeta> => ({ recoveryCodeId: result.recoveryCodeId, recoveryCodeChangedAt: result.createdAt });

/**
 * Records an active recovery code that confirmation never recorded: a lock (or the process dying)
 * after `vault_recovery` committed but before confirmation finished. Every confirmed code, first
 * setup included, records its identity, so a committed code with a different identity (whatever its
 * timestamp) is exactly such a code. Returns `true` when it recorded one. The decrypted PSK copy is
 * wiped immediately: only the public key and `createdAt` are read.
 */
export async function noteCommittedRecoveryCode(
  wallet: PatientWallet,
  options: { readonly crypto?: CryptoShape } = {},
): Promise<boolean> {
  const rec = await run(wallet.internals.services.vault.recovery);
  if (!rec) return false;
  rec.psk.fill(0);
  const id = recoveryCodeId(options.crypto ?? makeCryptoNoble(), rec.publicKey);
  if (wallet.meta.recoveryCodeId === id) return false;
  await wallet.updateMeta(confirmedRecoveryMeta({ recoveryCodeId: id, createdAt: rec.createdAt }));
  return true;
}

/** True when no successful backup is protected by the active recovery code. */
export function recoveryBackupRequired(meta: WalletMeta): boolean {
  return meta.recoveryCodeId !== undefined && meta.lastBackupRecoveryCodeId !== meta.recoveryCodeId;
}

/**
 * Rotates the recovery code (`R` -> `R'`): replaces vault recovery material and local DMK envelope
 * atomically, and records `recoveryCodeChangedAt` in wallet metadata. Older backups still open
 * only with the older recovery code (ADR-0010 §3).
 */
export async function rotateRecoveryCode(
  wallet: PatientWallet,
  dmk: Uint8Array,
  options: SetupRecoveryOptions = {},
): Promise<SetupRecoveryResult> {
  const result = await setupRecoveryCode(wallet.internals.services.vault, dmk, options);
  // The new recovery code and envelope are already committed; a metadata timestamp failure
  // must never suppress returning the code to the caller.
  await wallet.updateMeta(confirmedRecoveryMeta(result)).catch(() => undefined);
  return result;
}

// ── Streaming backup export (glanis-backup/v1, ADR-0010 §3) ──────────────

interface ManifestFrame {
  readonly kind: "manifest";
  readonly version: 1;
  readonly createdAt: string;
  readonly seedCount: number;
  readonly rowCount: number;
  readonly attachmentCount: number;
}

interface SeedFrame {
  readonly kind: "seed";
  readonly organizationId: string;
  readonly keyId: string;
  readonly status: "active" | "retired";
  readonly seed: string;
  readonly subject: string | null;
  readonly linkGeneration: number | null;
}

interface RowFrame {
  readonly kind: "row";
  readonly table: WalletTable;
  readonly key: string;
  readonly value: unknown;
}

interface AttachmentFrame {
  readonly kind: "attachment";
  readonly id: string;
  readonly mediaType: string;
  readonly size: number;
  readonly createdAt: string;
}

interface EndFrame {
  readonly kind: "end";
  readonly seedCount: number;
  readonly rowCount: number;
  readonly attachmentCount: number;
}

type BackupFrame = ManifestFrame | SeedFrame | RowFrame | AttachmentFrame | EndFrame;

function sanitizeConnectionForBackup(conn: Connection): Connection {
  // Device tokens are never backed up; every restored connection must re-link (ADR-0010 §4).
  return { ...conn, deviceToken: null, status: "relink-required" };
}

function sanitizeMetaForBackup(meta: WalletMeta): WalletMeta {
  // In-flight re-link proofs and this vault's activation record belong to this device, never to backups.
  const { pendingRelinks: _p, activatedRelinks: _a, ...rest } = meta;
  return rest;
}

export interface ExportBackupOptions {
  readonly crypto?: CryptoShape;
  readonly now?: () => Date;
  /** Whether to stamp `wallet.meta.lastBackupAt` after export succeeds (default true). */
  readonly recordBackupMeta?: boolean;
}

export interface BackupSummary {
  readonly createdAt: string;
  /** Identity of the recovery code that protects this backup. */
  readonly recoveryCodeId: string;
  readonly seedCount: number;
  readonly rowCount: number;
  readonly attachmentCount: number;
}

/**
 * Streams an encrypted `glanis-backup/v1` container out chunk by chunk to `sink`.
 * Includes manifest, every non-pending `KeyVault` seed, logical wallet rows (with device tokens
 * stripped and connections marked `relink-required`), and attachments streamed one at a time.
 */
export async function exportBackup(
  wallet: PatientWallet,
  sink: (chunk: Uint8Array) => Promise<void> | void,
  options: ExportBackupOptions = {},
): Promise<BackupSummary> {
  const crypto = options.crypto ?? makeCryptoNoble();
  const createdAt = (options.now?.() ?? new Date()).toISOString();
  const { services, state, lockSignal } = wallet.internals;
  const checkOpen = () => {
    if (lockSignal.aborted)
      throw new BackupError({ reason: "locked", message: "Backup export stopped when the wallet locked" });
  };
  checkOpen();
  const recovery = await run(services.vault.recovery);
  if (!recovery) {
    throw new BackupError({ reason: "locked", message: "Set up a recovery code before exporting a backup" });
  }
  let activeWriter: ContainerWriter | undefined;
  let attachmentKey: Uint8Array | undefined;
  let attachmentBytes: Uint8Array | undefined;
  // Lock runs synchronously, including while a file write is suspended.
  const wipe = () => {
    recovery.psk.fill(0);
    activeWriter?.destroy();
    attachmentKey?.fill(0);
    attachmentBytes?.fill(0);
  };
  lockSignal.addEventListener("abort", wipe);
  try {
    checkOpen();
    const seeds = await run(services.vault.exportSeeds);
    checkOpen();
    const logicalRows = rowsOf(state).filter((r) => r.table !== "attachments");
    const attachments = Object.values(state.attachments);
    for (const att of attachments) {
      if (att.size > MAX_ATTACHMENT_BYTES) {
        throw new BackupError({
          reason: "chunk-too-large",
          message: `Attachment ${att.id} (${att.size} bytes) exceeds the ${MAX_ATTACHMENT_BYTES}-byte backup limit`,
        });
      }
    }

    const writer = new ContainerWriter(crypto, {
      format: BACKUP_FORMAT,
      salt: recovery.salt,
      recoveryPublicKey: recovery.publicKey,
      psk: recovery.psk,
      createdAt,
    });

    activeWriter = writer;
    recovery.psk.fill(0);
    const write = async (bytes: Uint8Array) => {
      checkOpen();
      await sink(bytes);
      checkOpen();
    };
    const emit = async (data: Uint8Array) => {
      checkOpen();
      for (const framed of writer.push(data)) await write(framed);
    };
    const emitFrame = async (frame: BackupFrame) => {
      const meta = utf8Encode(JSON.stringify(frame));
      await emit(uint32be(meta.length));
      await emit(meta);
    };

    await write(writer.start());
    await emitFrame({
      kind: "manifest",
      version: 1,
      createdAt,
      seedCount: seeds.length,
      rowCount: logicalRows.length,
      attachmentCount: attachments.length,
    });

    for (const s of seeds) {
      const conn = state.connections[s.organizationId];
      await emitFrame({
        kind: "seed",
        organizationId: s.organizationId,
        keyId: s.keyId,
        status: s.status === "active" ? "active" : "retired",
        seed: s.seed,
        subject: conn?.subject ?? null,
        linkGeneration: conn?.linkGeneration ?? null,
      });
    }

    for (const row of logicalRows) {
      const value =
        row.table === "connections"
          ? sanitizeConnectionForBackup(row.value as Connection)
          : row.table === "meta"
            ? sanitizeMetaForBackup(row.value as WalletMeta)
            : row.value;
      await emitFrame({ kind: "row", table: row.table, key: row.key, value });
    }

    for (const att of attachments) {
      checkOpen();
      attachmentKey = base64urlDecode(att.key);
      const plaintext = await run(services.attachments.get(att.id, attachmentKey));
      attachmentKey.fill(0);
      attachmentBytes = plaintext;
      checkOpen();
      if (plaintext.length > MAX_ATTACHMENT_BYTES) {
        throw new BackupError({
          reason: "chunk-too-large",
          message: `Attachment ${att.id} (${plaintext.length} bytes) exceeds the ${MAX_ATTACHMENT_BYTES}-byte backup limit`,
        });
      }
      await emitFrame({
        kind: "attachment",
        id: att.id,
        mediaType: att.mediaType,
        size: plaintext.length,
        createdAt: att.createdAt,
      });
      for (let off = 0; off < plaintext.length; off += STREAM_SLICE_BYTES) {
        await emit(plaintext.subarray(off, Math.min(off + STREAM_SLICE_BYTES, plaintext.length)));
      }
      plaintext.fill(0);
      attachmentBytes = undefined;
    }

    await emitFrame({
      kind: "end",
      seedCount: seeds.length,
      rowCount: logicalRows.length,
      attachmentCount: attachments.length,
    });

    checkOpen();
    await write(writer.finish());

    const protectedBy = recoveryCodeId(crypto, recovery.publicKey);
    if (options.recordBackupMeta !== false) {
      await wallet.updateMeta({ lastBackupAt: createdAt, lastBackupRecoveryCodeId: protectedBy });
    }
    return {
      createdAt,
      recoveryCodeId: protectedBy,
      seedCount: seeds.length,
      rowCount: logicalRows.length,
      attachmentCount: attachments.length,
    };
  } finally {
    lockSignal.removeEventListener("abort", wipe);
    wipe();
  }
}

/** Convenience wrapper that collects a streamed `glanis-backup/v1` into a single `Uint8Array`. */
export async function exportBackupToBytes(
  wallet: PatientWallet,
  options: ExportBackupOptions = {},
): Promise<{ readonly bytes: Uint8Array; readonly summary: BackupSummary }> {
  const parts: Uint8Array[] = [];
  const summary = await exportBackup(
    wallet,
    (chunk) => {
      parts.push(chunk);
    },
    options,
  );
  return { bytes: concatBytes(...parts), summary };
}

// ── Atomic staged restore (ADR-0010 §3) ──────────────────────────────────

/**
 * Isolated staging area for restore: holds a staging DB under the device's DMK, a staging vault,
 * and staging attachments re-encrypted under fresh per-file keys. Promoted atomically ONLY after
 * final chunk authentication and EOF; discarded completely on any failure.
 */
export interface StagedWalletArea {
  readonly services: WalletServices;
  readonly promote: () => Promise<void>;
  readonly discard: () => Promise<void>;
}

export interface StagedWalletTarget {
  readonly begin: () => Promise<StagedWalletArea>;
}

export interface RestoreBackupOptions {
  readonly crypto?: CryptoShape;
  readonly argon2?: Argon2idShape;
  readonly now?: () => Date;
}

class StreamBuffer {
  private chunks: Uint8Array[] = [];
  private headChunk = 0;
  private headOffset = 0;
  private total = 0;

  get length(): number {
    return this.total;
  }

  push(data: Uint8Array): void {
    if (data.length === 0) return;
    this.chunks.push(data);
    this.total += data.length;
  }

  peek(n: number): Uint8Array | null {
    if (this.total < n) return null;
    if (n === 0) return new Uint8Array(0);
    const first = this.chunks[this.headChunk] as Uint8Array;
    if (first.length - this.headOffset >= n) {
      return first.subarray(this.headOffset, this.headOffset + n);
    }
    const out = new Uint8Array(n);
    let copied = 0;
    let idx = this.headChunk;
    let off = this.headOffset;
    while (copied < n) {
      const chunk = this.chunks[idx] as Uint8Array;
      const take = Math.min(n - copied, chunk.length - off);
      out.set(chunk.subarray(off, off + take), copied);
      copied += take;
      idx++;
      off = 0;
    }
    return out;
  }

  take(n: number): Uint8Array {
    if (n === 0) return new Uint8Array(0);
    const view = this.peek(n);
    if (!view) throw new Error("StreamBuffer underflow");
    const out = view.slice();
    let remaining = n;
    while (remaining > 0) {
      const chunk = this.chunks[this.headChunk] as Uint8Array;
      const avail = chunk.length - this.headOffset;
      if (remaining < avail) {
        this.headOffset += remaining;
        remaining = 0;
      } else {
        remaining -= avail;
        // Release the consumed plaintext chunk immediately so large attachment restores stay bounded.
        this.chunks[this.headChunk] = EMPTY_BYTES;
        this.headChunk++;
        this.headOffset = 0;
      }
    }
    this.total -= n;
    if (this.headChunk >= this.chunks.length) {
      this.chunks = [];
      this.headChunk = 0;
      this.headOffset = 0;
    } else if (this.headChunk > 1024 && this.headChunk * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.headChunk);
      this.headChunk = 0;
    }
    return out;
  }
}

async function* asAsyncIterable(
  source: Uint8Array | Iterable<Uint8Array> | AsyncIterable<Uint8Array>,
): AsyncIterable<Uint8Array> {
  if (source instanceof Uint8Array) {
    yield source;
    return;
  }
  if (Symbol.asyncIterator in source) {
    for await (const chunk of source) yield chunk;
    return;
  }
  for (const chunk of source) yield chunk;
}

const VALID_TABLES = new Set<string>(WALLET_TABLES);

/**
 * Restores a `glanis-backup/v1` stream into a fresh staging area and promotes it atomically only
 * after every chunk, the final chunk flag, EOF, and all manifest counts have been verified.
 * Any error at any point discards the staging area and leaves the existing live wallet untouched.
 */
export async function restoreBackup(
  source: Uint8Array | Iterable<Uint8Array> | AsyncIterable<Uint8Array>,
  recoveryCode: string,
  target: StagedWalletTarget,
  options: RestoreBackupOptions = {},
): Promise<BackupSummary> {
  const crypto = options.crypto ?? makeCryptoNoble();
  const argon2 = options.argon2 ?? argon2idNoble;
  const restoredAt = (options.now?.() ?? new Date()).toISOString();
  const secret = parseRecoveryCode(recoveryCode);
  const reader = new ContainerReader(crypto, BACKUP_FORMAT);
  const stream = new StreamBuffer();

  let kemSeed: Uint8Array | undefined;
  let recoveryMaterial: RecoveryMaterial | undefined;
  let area: StagedWalletArea | undefined;
  let manifest: ManifestFrame | undefined;
  let endSeen = false;
  let seedCount = 0;
  let rowCount = 0;
  let attachmentCount = 0;
  let pendingAttachment: AttachmentFrame | null = null;
  const seenAttachments = new Set<string>();
  let restoredMeta: WalletMeta = { recoveryCodeChangedAt: null, lastBackupAt: null, restoredAt };
  const pendingRows: WalletChange[] = [];

  const flushRows = async () => {
    if (!area || pendingRows.length === 0) return;
    const batch = pendingRows.splice(0, pendingRows.length);
    await run(area.services.repo.commit(batch));
  };

  const applyFrame = async (raw: unknown) => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw corrupt("Backup frame is not an object");
    const frame = raw as Record<string, unknown>;
    const kind = frame.kind;
    if (!manifest) {
      if (kind !== "manifest") throw corrupt("Backup stream must start with a manifest frame");
      if (
        frame.version !== 1 ||
        typeof frame.createdAt !== "string" ||
        typeof frame.seedCount !== "number" ||
        typeof frame.rowCount !== "number" ||
        typeof frame.attachmentCount !== "number" ||
        !Number.isInteger(frame.seedCount) ||
        !Number.isInteger(frame.rowCount) ||
        !Number.isInteger(frame.attachmentCount) ||
        frame.seedCount < 0 ||
        frame.rowCount < 0 ||
        frame.attachmentCount < 0
      ) {
        throw corrupt("Invalid backup manifest frame");
      }
      manifest = frame as unknown as ManifestFrame;
      return;
    }
    if (endSeen) throw corrupt("Unexpected backup frame after end trailer");
    if (!area) throw corrupt("Staging area not initialized");

    switch (kind) {
      case "seed": {
        if (
          typeof frame.organizationId !== "string" ||
          typeof frame.keyId !== "string" ||
          typeof frame.seed !== "string"
        ) {
          throw corrupt("Invalid seed frame");
        }
        const exported: ExportedSeed = {
          organizationId: frame.organizationId as OrganizationId,
          keyId: frame.keyId as KeyId,
          status: "retired",
          seed: frame.seed as SigningSeed,
        };
        await run(area.services.vault.importSeed(exported));
        seedCount++;
        return;
      }
      case "row": {
        if (typeof frame.table !== "string" || !VALID_TABLES.has(frame.table) || frame.table === "attachments") {
          throw corrupt(`Invalid backup row table ${String(frame.table)}`);
        }
        if (typeof frame.key !== "string" || frame.value === undefined || frame.value === null) {
          throw corrupt("Invalid backup row key or value");
        }
        const table = frame.table as WalletTable;
        let validated: { readonly key: string; readonly value: unknown };
        try {
          validated = validateWalletRow(table, frame.key, frame.value);
        } catch (e) {
          throw corrupt(`Invalid backup row ${table}[${frame.key}]: ${e instanceof Error ? e.message : e}`);
        }
        let value = validated.value;
        if (table === "connections") {
          value = sanitizeConnectionForBackup(value as Connection);
        } else if (table === "meta") {
          restoredMeta = { ...restoredMeta, ...sanitizeMetaForBackup(value as WalletMeta), restoredAt };
          value = restoredMeta;
        }
        pendingRows.push({ table, key: validated.key, value });
        rowCount++;
        if (pendingRows.length >= ROW_COMMIT_BATCH) await flushRows();
        return;
      }
      case "attachment": {
        if (
          typeof frame.id !== "string" ||
          typeof frame.mediaType !== "string" ||
          typeof frame.createdAt !== "string" ||
          typeof frame.size !== "number" ||
          !Number.isInteger(frame.size) ||
          frame.size < 0 ||
          frame.size > MAX_ATTACHMENT_BYTES
        ) {
          throw corrupt("Invalid attachment frame");
        }
        if (seenAttachments.has(frame.id)) throw corrupt(`Duplicate attachment ${frame.id} in backup`);
        seenAttachments.add(frame.id);
        pendingAttachment = frame as unknown as AttachmentFrame;
        return;
      }
      case "end": {
        if (
          frame.seedCount !== manifest.seedCount ||
          frame.rowCount !== manifest.rowCount ||
          frame.attachmentCount !== manifest.attachmentCount
        ) {
          throw corrupt("Backup trailer counts do not match manifest");
        }
        endSeen = true;
        return;
      }
      default:
        throw corrupt(`Unknown backup frame kind ${String(kind)}`);
    }
  };

  const drainStream = async () => {
    for (;;) {
      if (pendingAttachment) {
        if (stream.length < pendingAttachment.size) return;
        const bytes = stream.take(pendingAttachment.size);
        const att = pendingAttachment;
        pendingAttachment = null;
        if (!area) throw corrupt("Staging area not initialized");
        // Re-encrypts into staging under a fresh random per-file AES-256-GCM key and nonce.
        const stored = await run(area.services.attachments.put(bytes, att.id));
        const row: StoredAttachment = {
          id: stored.id,
          key: base64urlEncode(stored.key),
          mediaType: att.mediaType,
          size: bytes.length,
          createdAt: att.createdAt,
        };
        pendingRows.push({ table: "attachments", key: row.id, value: row });
        attachmentCount++;
        if (pendingRows.length >= ROW_COMMIT_BATCH) await flushRows();
        continue;
      }
      const lenPrefix = stream.peek(4);
      if (!lenPrefix) return;
      const metaLen = new DataView(lenPrefix.buffer, lenPrefix.byteOffset).getUint32(0);
      if (metaLen === 0 || metaLen > MAX_FRAME_META_BYTES) {
        throw corrupt(`Invalid backup frame length ${metaLen}`);
      }
      if (stream.length < 4 + metaLen) return;
      stream.take(4);
      const metaBytes = stream.take(metaLen);
      let parsed: unknown;
      try {
        parsed = parseJson(metaBytes);
      } catch {
        throw corrupt("Backup frame metadata is not valid JSON");
      }
      await applyFrame(parsed);
    }
  };

  try {
    for await (const chunk of asAsyncIterable(source)) {
      reader.push(chunk);
      for (let event = reader.next(); event !== null; event = reader.next()) {
        if (event.kind === "header") {
          const derived = await deriveRecoveryKeys(crypto, argon2, secret, event.salt);
          kemSeed = derived.kemSeed;
          reader.unlock(derived);
          secret.fill(0);
          kemSeed.fill(0);
          recoveryMaterial = {
            publicKey: derived.publicKey,
            salt: event.salt.slice(),
            psk: derived.psk,
            createdAt: event.header.createdAt,
          };
        } else {
          // Lazily open the staging area only after at least one chunk has authenticated.
          area ??= await target.begin();
          stream.push(event.plaintext);
          await drainStream();
        }
      }
    }

    reader.end();
    await drainStream();

    if (!area || !manifest || !recoveryMaterial) {
      throw corrupt("Backup container is missing its manifest");
    }
    if (!endSeen || pendingAttachment !== null || stream.length > 0) {
      throw corrupt("Backup payload is truncated or contains trailing bytes");
    }
    if (
      seedCount !== manifest.seedCount ||
      rowCount !== manifest.rowCount ||
      attachmentCount !== manifest.attachmentCount
    ) {
      throw corrupt("Backup contents do not match manifest counts");
    }

    // Ensure meta.restoredAt is always stamped even if the backup had no meta row. The restored
    // recovery code is the one this backup was opened with, and this backup is protected by it.
    const restoredCodeId = recoveryCodeId(crypto, recoveryMaterial.publicKey);
    restoredMeta = {
      ...restoredMeta,
      recoveryCodeChangedAt: recoveryMaterial.createdAt,
      recoveryCodeId: restoredCodeId,
      lastBackupAt: recoveryMaterial.createdAt,
      lastBackupRecoveryCodeId: restoredCodeId,
    };
    pendingRows.push({ table: "meta", key: "wallet", value: restoredMeta });
    await flushRows();
    await run(area.services.vault.setRecovery(recoveryMaterial));

    // Only promote after every chunk, EOF, and all integrity checks have succeeded.
    await area.promote();

    return {
      createdAt: manifest.createdAt,
      recoveryCodeId: restoredCodeId,
      seedCount,
      rowCount,
      attachmentCount,
    };
  } catch (err) {
    if (area) {
      await area.discard().catch(() => undefined);
    }
    throw err;
  } finally {
    secret.fill(0);
    kemSeed?.fill(0);
    recoveryMaterial?.psk.fill(0);
  }
}
