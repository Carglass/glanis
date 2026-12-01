import type {
  AccessRequest,
  AuditCheckpoint,
  AuditEvent,
  CategoryId,
  DeliveryBinding,
  Grant,
  KeyPair,
  LinkStatement,
  RecordVersion,
  RequestDecline,
  Revocation,
  Signed,
} from "@glanis/domain";

/** One organization the patient has linked to (ADR-0002 §6). */
export interface Connection {
  organizationId: string;
  organizationName: string;
  /** Pinned at link time (ADR-0007 §5). */
  organizationKey: string;
  nodeUrl: string;
  nodeId: string;
  subject: string;
  /** K_O: never reused for another organization. */
  keys: KeyPair;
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
  sourceOrganizationId: string;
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
  format: 1;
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
  format: 1,
  connections: {},
  records: {},
  requests: {},
  grants: {},
  bindings: {},
  activity: {},
  holdings: {},
});
