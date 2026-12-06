import type {
  AccessRequest,
  AuditCheckpoint,
  AuditEvent,
  CategoryId,
  DeliveryBinding,
  Grant,
  LinkStatement,
  OrganizationId,
  PublicKey,
  RecordVersion,
  RequestDecline,
  Revocation,
  Signed,
  SigningKeyPair,
  Subject,
} from "@glanis/domain";

/** One organization the patient has linked to (ADR-0002 §6). */
export interface Connection {
  organizationId: OrganizationId;
  organizationName: string;
  /** Pinned at link time (ADR-0007 §5). */
  organizationKey: PublicKey;
  nodeUrl: string;
  nodeId: string;
  subject: Subject;
  /** K_O, an ML-DSA-87 seed and its public key: never reused for another organization. */
  keys: SigningKeyPair;
  linkStatement: Signed<LinkStatement>;
  deviceToken: string;
  cursor: number;
  lastSyncedAt: string | null;
  /** Signed audit checkpoints kept as evidence (ADR-0002 §5); the latest few. */
  checkpoints: Signed<AuditCheckpoint>[];
  /** Audit sequence of the last checkpoint that came with feed entries (that one is always kept). */
  lastNewsSeq?: number;
  discovery: { include: CategoryId[]; exclude: CategoryId[] };
  manifest: { categories: CategoryId[]; issuedAt: string; acknowledged: boolean } | null;
}

export interface StoredRecord {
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
 * and shows as pending until the node acknowledges it (ADR-0002 §3).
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

export interface WalletState {
  /** 2: ML-DSA-87 keys (ADR-0009). Wallets of format 1 held Ed25519 keys and are not migrated. */
  format: 2;
  connections: Record<string, Connection>;
  records: Record<string, StoredRecord>;
  requests: Record<string, StoredRequest>;
  grants: Record<string, StoredGrant>;
  /** Delivery bindings by `${source}→${target}`. */
  bindings: Record<string, Signed<DeliveryBinding>>;
  /** Access transparency: patient-visible audit events, by organization. */
  activity: Record<string, AuditEvent[]>;
  holdings: Record<string, Record<string, HoldingState>>;
}

export const emptyWallet = (): WalletState => ({
  format: 2,
  connections: {},
  records: {},
  requests: {},
  grants: {},
  bindings: {},
  activity: {},
  holdings: {},
});
