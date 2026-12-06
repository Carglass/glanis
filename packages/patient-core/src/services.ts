import type { KeyId, OrganizationId, PublicKey, Signature, SigningSeed, Typed } from "@glanis/domain";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import type * as Effect from "effect/Effect";
import type { WalletChange, WalletRow } from "./rows";

/**
 * The patient wallet's services (ADR-0008 §3). Each has a fast memory layer for tests and a device
 * layer in the app (SQLCipher, hardware-backed key custody, encrypted files).
 */

export class WalletStorageError extends Data.TaggedError("WalletStorageError")<{
  readonly reason: "closed" | "io" | "corrupt" | "locked";
  readonly message: string;
}> {}

/** Transactional, incremental wallet storage. */
export interface WalletRepoShape {
  /** Every row, read once at unlock to build the read model. */
  readonly load: Effect.Effect<WalletRow[], WalletStorageError>;
  /** Applies puts and deletes in one transaction. An empty list writes nothing at all. */
  readonly commit: (changes: readonly WalletChange[]) => Effect.Effect<void, WalletStorageError>;
}

export class WalletRepo extends Context.Service<WalletRepo, WalletRepoShape>()("glanis/patient/WalletRepo") {}

export class KeyVaultError extends Data.TaggedError("KeyVaultError")<{
  readonly reason: "unknown-key" | "not-allowed" | "corrupt" | "storage";
  readonly message: string;
}> {}

/**
 * - `pending`: generated for a re-link, not yet accepted by the organization;
 * - `active`: the current K_O;
 * - `retired`: superseded, or restored from a backup. It never signs consent again: only the optional
 *   historical signature on a patient key rotation and a remote kill (ADR-0010 §4).
 */
export type VaultKeyStatus = "pending" | "active" | "retired";

export interface VaultKeyInfo {
  readonly organizationId: OrganizationId;
  readonly keyId: KeyId;
  readonly publicKey: PublicKey;
  readonly status: VaultKeyStatus;
  readonly createdAt: string;
}

/** What the device keeps to make backups without the recovery code: never `R`, never `rsk`. */
export interface RecoveryMaterial {
  /** `rpk`, the ML-KEM-1024 recovery public key. */
  readonly publicKey: Uint8Array;
  readonly salt: Uint8Array;
  readonly psk: Uint8Array;
  readonly createdAt: string;
}

/** A seed on its way into or out of an encrypted backup. Only the backup code handles these. */
export interface ExportedSeed {
  readonly organizationId: OrganizationId;
  readonly keyId: KeyId;
  readonly status: VaultKeyStatus;
  readonly seed: SigningSeed;
}

/** The types a retired key may still sign: both only ever reduce or transfer authority. */
export const RETIRED_KEY_TYPES: readonly string[] = ["patient-key-rotation", "device-revocation"];

/**
 * The patient's per-organization ML-DSA-87 seeds, sealed under the vault key (ADR-0010 §2). Keys are
 * generated and used inside the vault: callers get public keys and signatures, never a seed.
 */
export interface KeyVaultShape {
  readonly generate: (
    organizationId: OrganizationId,
    status: "pending" | "active",
  ) => Effect.Effect<VaultKeyInfo, KeyVaultError>;
  /**
   * Moves a key generated before its organization was known (a first link) to that organization,
   * as its active key.
   */
  readonly bind: (from: OrganizationId, keyId: KeyId, to: OrganizationId) => Effect.Effect<VaultKeyInfo, KeyVaultError>;
  /** Makes `keyId` the organization's active key and retires every other key of it. */
  readonly activate: (organizationId: OrganizationId, keyId: KeyId) => Effect.Effect<void, KeyVaultError>;
  readonly sign: (organizationId: OrganizationId, keyId: KeyId, body: Typed) => Effect.Effect<Signature, KeyVaultError>;
  readonly keys: Effect.Effect<VaultKeyInfo[], KeyVaultError>;
  readonly setRecovery: (material: RecoveryMaterial | null) => Effect.Effect<void, KeyVaultError>;
  readonly recovery: Effect.Effect<RecoveryMaterial | null, KeyVaultError>;
  /** For the backup writer only: the seeds leave the vault inside an encrypted backup. */
  readonly exportSeeds: Effect.Effect<ExportedSeed[], KeyVaultError>;
  /** Restores a seed from a backup, as `retired`. */
  readonly importSeed: (seed: ExportedSeed) => Effect.Effect<VaultKeyInfo, KeyVaultError>;
}

export class KeyVault extends Context.Service<KeyVault, KeyVaultShape>()("glanis/patient/KeyVault") {}

export class AttachmentError extends Data.TaggedError("AttachmentError")<{
  readonly reason: "not-found" | "corrupt" | "io";
  readonly message: string;
}> {}

/** Encrypted binary attachments, one random AES-256-GCM key per file. The key stays in the wallet row. */
export interface AttachmentStoreShape {
  readonly put: (bytes: Uint8Array, id?: string) => Effect.Effect<{ id: string; key: Uint8Array }, AttachmentError>;
  readonly get: (id: string, key: Uint8Array) => Effect.Effect<Uint8Array, AttachmentError>;
  readonly remove: (id: string) => Effect.Effect<void, AttachmentError>;
}

export class AttachmentStore extends Context.Service<AttachmentStore, AttachmentStoreShape>()(
  "glanis/patient/AttachmentStore",
) {}
