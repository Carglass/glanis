import type { PatientWallet } from "@glanis/patient-core";

/**
 * Thrown when an encrypted wallet exists on this device but the hardware-backed DMK in
 * `expo-secure-store` was invalidated (e.g. biometric enrollment changed, ADR-0010 §2).
 * The user recovers access on the same device using their recovery code and local DMK envelope.
 */
export class DmkInvalidatedError extends Error {
  constructor(message = "Your device biometrics changed. Enter your recovery code to unlock your wallet.") {
    super(message);
    this.name = "DmkInvalidatedError";
  }
}

export type BackupByteSource = Uint8Array | AsyncIterable<Uint8Array>;

export interface ExportedBackupFile {
  readonly uri: string;
  readonly fileName: string;
  readonly createdAt: string;
  /** Present on web for Blob download; omitted on native where chunks stream directly to disk. */
  readonly bytes?: Uint8Array;
}

export interface OpenedWalletSession {
  readonly wallet: PatientWallet;
  readonly encrypted: boolean;
  readonly hasRecoveryCode: () => Promise<boolean>;
  /** Generates (first time) or rotates (`R -> R'`) the recovery code and updates the local DMK envelope atomically. */
  readonly setupOrRotateRecovery: () => Promise<{ readonly recoveryCode: string; readonly createdAt: string }>;
  /**
   * Streams a complete encrypted `glanis-backup/v1` file to private app storage BEFORE any
   * share sheet or Android document picker is opened (ADR-0010 §2: Android background auto-lock).
   */
  readonly exportBackupFile: () => Promise<ExportedBackupFile>;
  /**
   * Stages and atomically promotes a `glanis-backup/v1` restore into a new wallet generation,
   * returning a fresh unlocked session. On any failure, staging is discarded and the current
   * session and active generation remain intact.
   */
  readonly restoreFromBackup: (source: BackupByteSource, recoveryCode: string) => Promise<OpenedWalletSession>;
  /**
   * Locks immediately (ADR-0010 §2): closes the wallet and SQLCipher connection and zeroes/drops
   * the DMK and derived keys from memory with no grace timer.
   */
  readonly lock: () => Promise<void>;
}

export interface WalletCustody {
  readonly encrypted: boolean;
  readonly status: () => Promise<{ readonly hasWallet: boolean; readonly hasDmkEnvelope: boolean }>;
  /** Unlocks via hardware-backed DMK (creating a fresh 256-bit DMK on first launch). */
  readonly unlock: () => Promise<OpenedWalletSession>;
  /** Recovers the DMK from the local `glanis-dmk-envelope/v1` using recovery code `R` (ADR-0010 §3). */
  readonly unlockWithRecoveryCode: (recoveryCode: string) => Promise<OpenedWalletSession>;
  /** Restores a `glanis-backup/v1` onto this device while locked, into a new wallet generation with a fresh DMK. */
  readonly restoreWhileLocked: (source: BackupByteSource, recoveryCode: string) => Promise<OpenedWalletSession>;
}
