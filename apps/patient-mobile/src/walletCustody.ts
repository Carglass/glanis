import type { PatientWallet } from "@glanis/patient-core";
import * as Data from "effect/Data";

/**
 * Thrown when an encrypted wallet exists on this device but the hardware-backed DMK in
 * `expo-secure-store` was invalidated (e.g. biometric enrollment changed).
 * The user recovers access on the same device using their recovery code and local DMK envelope.
 */
export class DmkInvalidatedError extends Data.TaggedError("DmkInvalidatedError")<{ readonly message: string }> {
  constructor(message = "Your device biometrics changed. Enter your recovery code to unlock your wallet.") {
    super({ message });
  }
}

export type BackupByteSource = Uint8Array | AsyncIterable<Uint8Array>;

export interface PickedBackupFile {
  readonly name: string;
  readonly openSource: () => BackupByteSource;
}

export interface ExportedBackupFile {
  readonly uri: string;
  readonly fileName: string;
  /** Present on web for Blob download; omitted on native where chunks stream directly to disk. */
  readonly bytes?: Uint8Array;
}

/**
 * A newly generated recovery code held only in memory until the patient confirms they saved it.
 * Backgrounding or locking before `commit()` wipes it and leaves previous recovery state intact.
 */
export interface PendingRecovery {
  readonly recoveryCode: string;
  readonly commit: () => Promise<void>;
  readonly discard: () => void;
}

export interface OpenedWalletSession {
  readonly wallet: PatientWallet;
  /**
   * True when local DMK recovery envelope verification or repair failed during unlock.
   * Unlock remains non-blocking so the patient can still access records, while the UI warns that
   * recovery-code unlock may be unavailable until repaired or rotated.
   */
  readonly recoveryEnvelopeNeedsRepair: boolean;
  /** Unlock found a committed code whose confirmation did not finish. */
  readonly recoveryActivated: boolean;
  readonly hasRecoveryCode: () => Promise<boolean>;
  /**
   * Attempts to re-verify or re-seal the local DMK recovery envelope from the live DMK and
   * committed `vault_recovery` row. Returns `true` when the envelope is verified on disk (or no
   * recovery code is configured), `false` if repair still fails.
   */
  readonly repairRecoveryEnvelope: () => Promise<boolean>;
  /**
   * Generates a fresh 256-bit recovery code `R` and seals its DMK envelope in memory without
   * mutating vault or disk until `pending.commit()` is called after the patient confirms saving it.
   */
  readonly prepareRecovery: () => Promise<PendingRecovery>;
  /**
   * Streams a complete encrypted `glanis-backup/v1` file to private app storage BEFORE any
   * share sheet or Android document picker is opened (Android background auto-lock).
   */
  readonly exportBackupFile: () => Promise<ExportedBackupFile>;
  /**
   * Stages and atomically promotes a `glanis-backup/v1` restore into a new wallet generation,
   * returning a fresh unlocked session. A failed verification leaves the current wallet intact.
   * Uncertain pointer publication preserves both generations and locks the previous session.
   */
  readonly restoreFromBackup: (source: BackupByteSource, recoveryCode: string) => Promise<OpenedWalletSession>;
  /**
   * Locks immediately: closes the wallet and SQLCipher connection and zeroes/drops
   * the DMK, derived keys, and any unconfirmed recovery material from memory with no grace timer.
   */
  readonly lock: () => Promise<void>;
}

export interface WalletCustody {
  readonly encrypted: boolean;
  readonly status: () => Promise<{ readonly hasDmkEnvelope: boolean }>;
  /** Unlocks via hardware-backed DMK (creating a fresh 256-bit DMK on first launch). */
  readonly unlock: () => Promise<OpenedWalletSession>;
  /** Recovers the DMK from the local `glanis-dmk-envelope/v1` using recovery code `R`. */
  readonly unlockWithRecoveryCode: (recoveryCode: string) => Promise<OpenedWalletSession>;
  /** Restores a `glanis-backup/v1` onto this device while locked, into a new wallet generation with a fresh DMK. */
  readonly restoreWhileLocked: (source: BackupByteSource, recoveryCode: string) => Promise<OpenedWalletSession>;
}
