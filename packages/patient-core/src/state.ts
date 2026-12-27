import type {
  AccessRequest,
  AuditCheckpoint,
  AuditEvent,
  CategoryId,
  ChainedOrgKey,
  DeliveryBinding,
  Grant,
  KeyId,
  LinkStatement,
  NodeId,
  OrganizationId,
  PatientKeyRotation,
  PublicKey,
  RecordVersion,
  RequestDecline,
  Revocation,
  Signed,
  StatusAssertion,
  Subject,
} from "@glanis/domain";

/**
 * Where a connection stands:
 * - `active`: the device holds a working credential and the current key K_O;
 * - `relink-required`: restored from a backup; the restored key is never used for new signatures and
 *   the device token was never backed up, so the clinic must re-link it;
 * - `device-revoked`: the clinic revoked this device's credential (a remote kill, or a re-link
 *   from another device).
 */
export type ConnectionStatus = "active" | "relink-required" | "device-revoked";

/** One organization the patient has linked to. Its signing key lives in the `KeyVault`. */
export interface Connection {
  organizationId: OrganizationId;
  organizationName: string;
  /**
   * Pinned at link time. Later keys are trusted only through the rotation chain. After a revocation breaks
   * that chain, a re-link replaces the pin with the key its code names.
   */
  organizationKey: PublicKey;
  nodeUrl: string;
  nodeId: string;
  subject: Subject;
  /** K_O: the vault key that signs for this organization. Never reused for another organization. */
  keyId: KeyId;
  publicKey: PublicKey;
  linkGeneration: number;
  linkStatement: Signed<LinkStatement>;
  /** Never part of a backup: a restored wallet must re-link. */
  deviceToken: string | null;
  status: ConnectionStatus;
  /** Last pull that brought news. Empty polls are not written (they are kept in memory). */
  lastSyncedAt: string | null;
  discovery: { include: CategoryId[]; exclude: CategoryId[] };
  manifest: { categories: CategoryId[]; issuedAt: string; acknowledged: boolean } | null;
  /** Monotonic set of organization key IDs observed as revoked (never un-revoked by stale responses). */
  revokedOrgKeys?: KeyId[];
  /** Last observed `ETag` of `GET /v1/organizations/:id/keys`, for `304` revalidation across unlocks. */
  orgKeysEtag?: string | undefined;
  /** Content-free notices retained for prior holders that sync later. */
  notices?: Signed<StatusAssertion>[];
  /** Expected signed-header digest per grant and version, mapped to local disclosure keys. */
  expectedReceipts?: Record<string, string[]>;
}

/** Feed position per organization. */
export interface SyncCursor {
  cursor: number;
  /** Audit sequence of the last checkpoint that came with feed entries (that one is always kept). */
  lastNewsSeq: number | null;
}

export interface StoredRecord {
  enteredInError?: boolean;
  version: RecordVersion;
  /** The organization whose feed delivered it. */
  sourceOrganizationId: OrganizationId;
}

export type RequestState = "pending" | "approved" | "declined";

export interface StoredRequest {
  request: Signed<AccessRequest>;
  state: RequestState;
  decidedAt: string | null;
  grantId: string | null;
  /** A signed decline waits here until the node acknowledges it. */
  decline: Signed<RequestDecline> | null;
  declineAppliedAt: string | null;
}

/**
 * Local view of a grant. A revocation counts from the moment it is signed here
 * and shows as pending until the node acknowledges it.
 */
export interface StoredGrant {
  grant: Signed<Grant>;
  appliedAt: string | null;
  revocation: Signed<Revocation> | null;
  revocationAppliedAt: string | null;
  replacedBy: string | null;
  /** Versions the node accepted under this grant. */
  delivered: string[];
}

/** What the patient knows of each version an organization holds, from audit events. */
export type HoldingState = "held" | "sealed" | "deleted";

/** An encrypted file in the `AttachmentStore`; its key lives only here, in the database row. */
export interface StoredAttachment {
  id: string;
  /** Per-file AES-256-GCM key, base64url. */
  key: string;
  mediaType: string;
  size: number;
  createdAt: string;
}

/** Bounded in-flight re-link proof persisted in encrypted storage so recovery survives lock/reopen. */
export interface PendingRelinkRecord {
  readonly nodeUrl: string;
  /** SHA-384 base64url hash of the normalized one-time re-link code (never plaintext). */
  readonly codeHash: string;
  readonly organizationId: OrganizationId;
  readonly organizationName: string;
  readonly organizationPublicKey: PublicKey;
  readonly nodeId: NodeId;
  readonly subject: Subject;
  readonly linkGeneration: number;
  readonly oldKeyId: KeyId;
  readonly expiresAt: string;
  readonly freshKeyId: KeyId;
  readonly freshPublicKey: PublicKey;
  readonly rotation: Signed<PatientKeyRotation>;
}

export interface WalletMeta {
  /** When the recovery code last changed: backups made before it open only with the older code. */
  recoveryCodeChangedAt: string | null;
  lastBackupAt: string | null;
  restoredAt: string | null;
  /** Identity (`recoveryCodeId`) of the recovery code this wallet last recorded as active. */
  recoveryCodeId?: string;
  /** Identity of the recovery code that protects the last successful backup. */
  lastBackupRecoveryCodeId?: string;
  /** Transient in-flight re-link proofs keyed by `(nodeUrl, codeHash)` (cleared on adoption/expiry; never backed up). */
  pendingRelinks?: PendingRelinkRecord[];
  /**
   * Per organization, the newest re-link generation whose key this device activated in its vault,
   * recorded durably BEFORE activation. A delayed response for an older generation is rejected even
   * if that newer adoption's commit failed; a newer response whose pending key an older activation
   * retired is still adopted.
   */
  activatedRelinks?: Record<string, { readonly linkGeneration: number; readonly keyId: string }>;
}

/** The wallet's read model, loaded from the `WalletRepo` at unlock and written back incrementally. */
export interface WalletState {
  connections: Record<string, Connection>;
  /** Each organization's key chain, followed from the pinned key. */
  orgKeys: Record<string, ChainedOrgKey[]>;
  cursors: Record<string, SyncCursor>;
  /** Signed checkpoints kept as evidence, oldest first. */
  checkpoints: Record<string, Signed<AuditCheckpoint>[]>;
  records: Record<string, StoredRecord>;
  requests: Record<string, StoredRequest>;
  grants: Record<string, StoredGrant>;
  /** Delivery bindings keyed by `bindingKey(source, target)`. */
  bindings: Record<string, Signed<DeliveryBinding>>;
  /** Access transparency: patient-visible audit events, by organization. */
  activity: Record<string, AuditEvent[]>;
  holdings: Record<string, Record<string, HoldingState>>;
  attachments: Record<string, StoredAttachment>;
  meta: WalletMeta;
}

export const emptyWallet = (): WalletState => ({
  connections: {},
  orgKeys: {},
  cursors: {},
  checkpoints: {},
  records: {},
  requests: {},
  grants: {},
  bindings: {},
  activity: {},
  holdings: {},
  attachments: {},
  meta: { recoveryCodeChangedAt: null, lastBackupAt: null, restoredAt: null },
});
