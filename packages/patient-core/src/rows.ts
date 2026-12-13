import {
  AccessRequest,
  AuditCheckpoint,
  AuditEvent,
  CategoryId,
  type ChainedOrgKey,
  DeliveryBinding,
  Grant,
  GrantId,
  IsoDateTime,
  KeyId,
  LinkStatement,
  NodeId,
  OrganizationId,
  OrgKeyRotation,
  OrgKeyStatus,
  PatientKeyRotation,
  PublicKey,
  RecordVersion,
  RequestDecline,
  Revocation,
  Signed,
  StatusAssertion,
  Subject,
  VersionId,
} from "@glanis/domain";
import * as Schema from "effect/Schema";
import {
  type Connection,
  emptyWallet,
  type HoldingState,
  type StoredAttachment,
  type StoredGrant,
  type StoredRecord,
  type StoredRequest,
  type SyncCursor,
  type WalletMeta,
  type WalletState,
} from "./state";

/**
 * The wallet's storage rows. The read model in `WalletState` is written back one row
 * at a time: a change to one grant writes that grant, and an empty sync poll writes nothing.
 */
export const WALLET_TABLES = [
  "meta",
  "connections",
  "orgKeys",
  "cursors",
  "checkpoints",
  "records",
  "requests",
  "grants",
  "revocations",
  "bindings",
  "auditEvents",
  "holdings",
  "attachments",
] as const;
export type WalletTable = (typeof WALLET_TABLES)[number];

/** One stored row. Composite keys are JSON arrays, so no separator can be ambiguous. */
export interface WalletRow {
  readonly table: WalletTable;
  readonly key: string;
  readonly value: unknown;
}

/** A put (`value` set) or a delete (`value: null`). */
export interface WalletChange {
  readonly table: WalletTable;
  readonly key: string;
  readonly value: unknown | null;
}

function setOwn<T>(record: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(record, key, { value, enumerable: true, writable: true, configurable: true });
}

/** `record[key]`, created with `init` when missing (own-property safe for keys like `constructor`). */
export function bucket<T>(record: Record<string, T>, key: string, init: () => NoInfer<T>): T {
  if (Object.hasOwn(record, key)) {
    const existing = record[key];
    if (existing !== undefined) return existing;
  }
  const created = init();
  setOwn(record, key, created);
  return created;
}

export const compositeKey = (...parts: (string | number)[]) => JSON.stringify(parts);
const parts = (key: string) => JSON.parse(key) as [string, ...(string | number)[]];

/**
 * Row key for a signed audit checkpoint: includes `head` and `at` as well as `seq` so distinct
 * signed checkpoints at the same sequence (evidence of audit rewrites) survive
 * persistence, reopen, and restore while identical checkpoints remain deduplicated.
 */
export const checkpointKey = (organizationId: string, checkpoint: Signed<AuditCheckpoint>): string =>
  compositeKey(organizationId, checkpoint.body.seq, checkpoint.body.head, checkpoint.body.at);

export interface OrgKeyRow extends ChainedOrgKey {
  readonly organizationId: string;
  readonly position: number;
}
export interface CheckpointRow {
  readonly organizationId: string;
  readonly checkpoint: Signed<AuditCheckpoint>;
}
export interface CursorRow extends SyncCursor {
  readonly organizationId: string;
}
export interface RevocationRow {
  readonly grantId: string;
  readonly revocation: Signed<Revocation>;
  readonly appliedAt: string | null;
}
export interface BindingRow {
  readonly source: string;
  readonly target: string;
  readonly binding: Signed<DeliveryBinding>;
}
export interface HoldingRow {
  readonly organizationId: string;
  readonly versionId: string;
  readonly state: HoldingState;
}
export type GrantRow = Omit<StoredGrant, "revocation" | "revocationAppliedAt">;

/** Tuple-encoded binding key so organization IDs containing `→` cannot collide. */
export const bindingKey = (source: string, target: string) => compositeKey(source, target);

// ── Runtime row schemas (restore & storage boundary validation) ──────────

const PendingRelinkRecordSchema = Schema.Struct({
  nodeUrl: Schema.String,
  codeHash: Schema.String,
  organizationId: OrganizationId,
  organizationName: Schema.String,
  organizationPublicKey: PublicKey,
  nodeId: NodeId,
  subject: Subject,
  linkGeneration: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  oldKeyId: KeyId,
  expiresAt: IsoDateTime,
  freshKeyId: KeyId,
  freshPublicKey: PublicKey,
  rotation: Signed(PatientKeyRotation),
});

const WalletMetaSchema = Schema.Struct({
  recoveryCodeChangedAt: Schema.NullOr(IsoDateTime),
  lastBackupAt: Schema.NullOr(IsoDateTime),
  restoredAt: Schema.NullOr(IsoDateTime),
  recoveryCodeId: Schema.optionalKey(Schema.String),
  lastBackupRecoveryCodeId: Schema.optionalKey(Schema.String),
  pendingRelinks: Schema.optionalKey(Schema.Array(PendingRelinkRecordSchema)),
});

const ConnectionSchema = Schema.Struct({
  organizationId: OrganizationId,
  organizationName: Schema.String,
  organizationKey: PublicKey,
  nodeUrl: Schema.String,
  nodeId: NodeId,
  subject: Subject,
  keyId: KeyId,
  publicKey: PublicKey,
  linkGeneration: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  linkStatement: Signed(LinkStatement),
  deviceToken: Schema.NullOr(Schema.String),
  status: Schema.Literals(["active", "relink-required", "device-revoked"]),
  lastSyncedAt: Schema.NullOr(IsoDateTime),
  discovery: Schema.Struct({
    include: Schema.Array(CategoryId),
    exclude: Schema.Array(CategoryId),
  }),
  manifest: Schema.NullOr(
    Schema.Struct({
      categories: Schema.Array(CategoryId),
      issuedAt: IsoDateTime,
      acknowledged: Schema.Boolean,
    }),
  ),
  revokedOrgKeys: Schema.optionalKey(Schema.Array(KeyId)),
  orgKeysEtag: Schema.optionalKey(Schema.String),
  notices: Schema.optionalKey(Schema.Array(Signed(StatusAssertion))),
  expectedReceipts: Schema.optionalKey(Schema.Record(Schema.String, Schema.Array(Schema.String))),
});

const OrgKeyRowSchema = Schema.Struct({
  organizationId: OrganizationId,
  position: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  keyId: KeyId,
  publicKey: PublicKey,
  status: OrgKeyStatus,
  rotation: Schema.NullOr(Signed(OrgKeyRotation)),
});

const CursorRowSchema = Schema.Struct({
  organizationId: OrganizationId,
  cursor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  lastNewsSeq: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});

const CheckpointRowSchema = Schema.Struct({
  organizationId: OrganizationId,
  checkpoint: Signed(AuditCheckpoint),
});

const StoredRecordSchema = Schema.Struct({
  enteredInError: Schema.optionalKey(Schema.Boolean),
  version: RecordVersion,
  sourceOrganizationId: OrganizationId,
});

const StoredRequestSchema = Schema.Struct({
  request: Signed(AccessRequest),
  state: Schema.Literals(["pending", "approved", "declined"]),
  decidedAt: Schema.NullOr(IsoDateTime),
  grantId: Schema.NullOr(Schema.String),
  decline: Schema.NullOr(Signed(RequestDecline)),
  declineAppliedAt: Schema.NullOr(IsoDateTime),
});

const GrantRowSchema = Schema.Struct({
  grant: Signed(Grant),
  appliedAt: Schema.NullOr(IsoDateTime),
  replacedBy: Schema.NullOr(Schema.String),
  delivered: Schema.Array(Schema.String),
});

const RevocationRowSchema = Schema.Struct({
  grantId: GrantId,
  revocation: Signed(Revocation),
  appliedAt: Schema.NullOr(IsoDateTime),
});

const BindingRowSchema = Schema.Struct({
  source: OrganizationId,
  target: OrganizationId,
  binding: Signed(DeliveryBinding),
});

const HoldingRowSchema = Schema.Struct({
  organizationId: OrganizationId,
  versionId: VersionId,
  state: Schema.Literals(["held", "sealed", "deleted"]),
});

const StoredAttachmentSchema = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/)),
  key: Schema.String,
  mediaType: Schema.String,
  size: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  createdAt: IsoDateTime,
});

const decodeMeta = Schema.decodeUnknownSync(WalletMetaSchema);
const decodeConnection = Schema.decodeUnknownSync(ConnectionSchema);
const decodeOrgKey = Schema.decodeUnknownSync(OrgKeyRowSchema);
const decodeCursor = Schema.decodeUnknownSync(CursorRowSchema);
const decodeCheckpoint = Schema.decodeUnknownSync(CheckpointRowSchema);
const decodeRecord = Schema.decodeUnknownSync(StoredRecordSchema);
const decodeRequest = Schema.decodeUnknownSync(StoredRequestSchema);
const decodeGrant = Schema.decodeUnknownSync(GrantRowSchema);
const decodeRevocation = Schema.decodeUnknownSync(RevocationRowSchema);
const decodeBinding = Schema.decodeUnknownSync(BindingRowSchema);
const decodeAuditEvent = Schema.decodeUnknownSync(AuditEvent);
const decodeHolding = Schema.decodeUnknownSync(HoldingRowSchema);
const decodeAttachment = Schema.decodeUnknownSync(StoredAttachmentSchema);

/**
 * Checks that a put change's row key matches the identity embedded in its value so puts and
 * deletes always address the exact same primary key in both memory and SQLite adapters.
 */
export function assertWalletChangeIdentity(change: WalletChange): void {
  if (change.value === null) return;
  const v = change.value as Record<string, unknown> | null;
  if (typeof v !== "object" || v === null || Array.isArray(v)) {
    throw new Error(`Invalid row value for ${change.table}[${change.key}]`);
  }
  switch (change.table) {
    case "meta":
      return;
    case "connections":
      if (v.organizationId !== change.key) {
        throw new Error(`Connection key ${change.key} does not match organizationId ${String(v.organizationId)}`);
      }
      return;
    case "orgKeys":
      if (change.key !== compositeKey(String(v.organizationId), String(v.keyId))) {
        throw new Error(`OrgKey row key ${change.key} does not match organizationId/keyId`);
      }
      return;
    case "cursors":
      if (v.organizationId !== change.key) {
        throw new Error(`Cursor key ${change.key} does not match organizationId ${String(v.organizationId)}`);
      }
      return;
    case "checkpoints": {
      const cp = v.checkpoint as Signed<AuditCheckpoint> | undefined;
      if (!cp?.body) throw new Error(`Checkpoint row ${change.key} is missing checkpoint body`);
      const canonical = checkpointKey(String(v.organizationId), cp);
      if (change.key !== canonical) {
        throw new Error(`Checkpoint row key ${change.key} does not match canonical checkpoint identity`);
      }
      return;
    }
    case "records": {
      const r = v as unknown as StoredRecord;
      if (r.version?.header?.body?.versionId !== change.key) {
        throw new Error(`Record key ${change.key} does not match versionId`);
      }
      return;
    }
    case "requests": {
      const r = v as unknown as StoredRequest;
      if (r.request?.body?.id !== change.key) {
        throw new Error(`Request key ${change.key} does not match request id`);
      }
      return;
    }
    case "grants": {
      const g = v as unknown as GrantRow;
      if (g.grant?.body?.id !== change.key) {
        throw new Error(`Grant key ${change.key} does not match grant id`);
      }
      return;
    }
    case "revocations":
      if (v.grantId !== change.key) {
        throw new Error(`Revocation key ${change.key} does not match grantId ${String(v.grantId)}`);
      }
      return;
    case "bindings": {
      const b = v as unknown as BindingRow;
      const bodySource = b.binding?.body?.source?.organizationId;
      const bodyTarget = b.binding?.body?.target?.organizationId;
      if (!bodySource || !bodyTarget || b.source !== bodySource || b.target !== bodyTarget) {
        throw new Error(`Binding row ${change.key} source/target does not match signed body`);
      }
      const canonical = bindingKey(bodySource, bodyTarget);
      if (change.key !== canonical) {
        throw new Error(`Binding key ${change.key} does not match canonical binding parties`);
      }
      return;
    }
    case "auditEvents":
      if (change.key !== compositeKey(String(v.organizationId), Number(v.seq))) {
        throw new Error(`AuditEvent key ${change.key} does not match organizationId/seq`);
      }
      return;
    case "holdings":
      if (change.key !== compositeKey(String(v.organizationId), String(v.versionId))) {
        throw new Error(`Holding key ${change.key} does not match organizationId/versionId`);
      }
      return;
    case "attachments":
      if (v.id !== change.key) {
        throw new Error(`Attachment key ${change.key} does not match id ${String(v.id)}`);
      }
      return;
  }
}

/**
 * Validates a wallet row against its table's runtime schema and key identity before restoring it
 * into a staging database. Returns the normalized key and validated value.
 */
export function validateWalletRow(
  table: WalletTable,
  key: string,
  value: unknown,
): { readonly key: string; readonly value: unknown } {
  let normalizedKey = key;
  let validated: unknown;
  switch (table) {
    case "meta":
      validated = decodeMeta(value);
      break;
    case "connections":
      validated = decodeConnection(value);
      break;
    case "orgKeys":
      validated = decodeOrgKey(value);
      break;
    case "cursors":
      validated = decodeCursor(value);
      break;
    case "checkpoints": {
      const cp = decodeCheckpoint(value);
      validated = cp;
      // Upgrade any legacy [org, seq] key to the full checkpoint identity key.
      const legacy = compositeKey(cp.organizationId, cp.checkpoint.body.seq);
      if (key === legacy) normalizedKey = checkpointKey(cp.organizationId, cp.checkpoint);
      break;
    }
    case "records":
      validated = decodeRecord(value);
      break;
    case "requests":
      validated = decodeRequest(value);
      break;
    case "grants":
      validated = decodeGrant(value);
      break;
    case "revocations":
      validated = decodeRevocation(value);
      break;
    case "bindings": {
      const b = decodeBinding(value);
      validated = b;
      const legacy = `${b.source}→${b.target}`;
      if (key === legacy) normalizedKey = bindingKey(b.source, b.target);
      break;
    }
    case "auditEvents":
      validated = decodeAuditEvent(value);
      break;
    case "holdings":
      validated = decodeHolding(value);
      break;
    case "attachments":
      validated = decodeAttachment(value);
      break;
  }
  assertWalletChangeIdentity({ table, key: normalizedKey, value: validated });
  return { key: normalizedKey, value: validated };
}

/** The row `key` of `table` currently holds in `state`, or `null` if it no longer exists. */
export function rowValue(state: WalletState, table: WalletTable, key: string): unknown | null {
  switch (table) {
    case "meta":
      return state.meta;
    case "connections":
      return Object.hasOwn(state.connections, key) ? (state.connections[key] ?? null) : null;
    case "orgKeys": {
      const [org, keyId] = parts(key);
      const chain = Object.hasOwn(state.orgKeys, org) ? (state.orgKeys[org] ?? []) : [];
      const position = chain.findIndex((k) => k.keyId === keyId);
      const k = chain[position];
      return k ? ({ ...k, organizationId: org, position } satisfies OrgKeyRow) : null;
    }
    case "cursors": {
      const c = Object.hasOwn(state.cursors, key) ? state.cursors[key] : undefined;
      return c ? ({ ...c, organizationId: key } satisfies CursorRow) : null;
    }
    case "checkpoints": {
      const [org, seq, head, at] = parts(key);
      const list = Object.hasOwn(state.checkpoints, org) ? state.checkpoints[org] : undefined;
      const checkpoint = list?.find(
        (c) =>
          c.body.seq === seq && (head === undefined || c.body.head === head) && (at === undefined || c.body.at === at),
      );
      return checkpoint ? ({ organizationId: org, checkpoint } satisfies CheckpointRow) : null;
    }
    case "records":
      return Object.hasOwn(state.records, key) ? (state.records[key] ?? null) : null;
    case "requests":
      return Object.hasOwn(state.requests, key) ? (state.requests[key] ?? null) : null;
    case "grants": {
      const g = Object.hasOwn(state.grants, key) ? state.grants[key] : undefined;
      if (!g) return null;
      const { revocation: _r, revocationAppliedAt: _a, ...row } = g;
      return row satisfies GrantRow;
    }
    case "revocations": {
      const g = Object.hasOwn(state.grants, key) ? state.grants[key] : undefined;
      return g?.revocation
        ? ({ grantId: key, revocation: g.revocation, appliedAt: g.revocationAppliedAt } satisfies RevocationRow)
        : null;
    }
    case "bindings": {
      const binding = Object.hasOwn(state.bindings, key) ? state.bindings[key] : undefined;
      return binding
        ? ({
            source: binding.body.source.organizationId,
            target: binding.body.target.organizationId,
            binding,
          } satisfies BindingRow)
        : null;
    }
    case "auditEvents": {
      const [org, seq] = parts(key);
      const list = Object.hasOwn(state.activity, org) ? state.activity[org] : undefined;
      return list?.find((e) => e.seq === seq) ?? null;
    }
    case "holdings": {
      const [org, versionId] = parts(key) as [string, string];
      const byOrg = Object.hasOwn(state.holdings, org) ? state.holdings[org] : undefined;
      const s = byOrg && Object.hasOwn(byOrg, versionId) ? byOrg[versionId] : undefined;
      return s ? ({ organizationId: org, versionId, state: s } satisfies HoldingRow) : null;
    }
    case "attachments":
      return Object.hasOwn(state.attachments, key) ? (state.attachments[key] ?? null) : null;
  }
}

/** Every row of `state` (a backup's logical export, and the restore staging area's input). */
export function rowsOf(state: WalletState): WalletRow[] {
  const rows: WalletRow[] = [];
  const add = (table: WalletTable, key: string) => {
    const value = rowValue(state, table, key);
    if (value !== null) rows.push({ table, key, value });
  };
  add("meta", "wallet");
  for (const id of Object.keys(state.connections)) add("connections", id);
  for (const [org, chain] of Object.entries(state.orgKeys)) {
    for (let position = 0; position < chain.length; position++) {
      const k = chain[position];
      if (!k) continue;
      rows.push({
        table: "orgKeys",
        key: compositeKey(org, k.keyId),
        value: { ...k, organizationId: org, position } satisfies OrgKeyRow,
      });
    }
  }
  for (const org of Object.keys(state.cursors)) add("cursors", org);
  for (const [org, list] of Object.entries(state.checkpoints)) {
    for (const checkpoint of list) {
      rows.push({
        table: "checkpoints",
        key: checkpointKey(org, checkpoint),
        value: { organizationId: org, checkpoint } satisfies CheckpointRow,
      });
    }
  }
  for (const id of Object.keys(state.records)) add("records", id);
  for (const id of Object.keys(state.requests)) add("requests", id);
  for (const id of Object.keys(state.grants)) {
    add("grants", id);
    add("revocations", id);
  }
  for (const key of Object.keys(state.bindings)) add("bindings", key);
  for (const [org, events] of Object.entries(state.activity)) {
    for (const e of events) {
      rows.push({ table: "auditEvents", key: compositeKey(org, e.seq), value: e });
    }
  }
  for (const [org, held] of Object.entries(state.holdings)) {
    for (const versionId of Object.keys(held)) add("holdings", compositeKey(org, versionId));
  }
  for (const id of Object.keys(state.attachments)) add("attachments", id);
  return rows;
}

/** Rebuilds the read model from stored rows. */
export function stateFromRows(rows: Iterable<WalletRow>): WalletState {
  const state = emptyWallet();
  const revocations: RevocationRow[] = [];
  const orgKeys: OrgKeyRow[] = [];
  for (const { table, key, value } of rows) {
    switch (table) {
      case "meta":
        state.meta = { ...state.meta, ...(value as WalletMeta) };
        break;
      case "connections":
        setOwn(state.connections, key, value as Connection);
        break;
      case "orgKeys":
        orgKeys.push(value as OrgKeyRow);
        break;
      case "cursors": {
        const { organizationId, ...cursor } = value as CursorRow;
        setOwn(state.cursors, organizationId, cursor);
        break;
      }
      case "checkpoints": {
        const r = value as CheckpointRow;
        bucket(state.checkpoints, r.organizationId, () => []).push(r.checkpoint);
        break;
      }
      case "records":
        setOwn(state.records, key, value as StoredRecord);
        break;
      case "requests":
        setOwn(state.requests, key, value as StoredRequest);
        break;
      case "grants":
        setOwn(state.grants, key, { ...(value as GrantRow), revocation: null, revocationAppliedAt: null });
        break;
      case "revocations":
        revocations.push(value as RevocationRow);
        break;
      case "bindings": {
        const b = value as BindingRow;
        const normalizedKey = bindingKey(b.binding.body.source.organizationId, b.binding.body.target.organizationId);
        setOwn(state.bindings, normalizedKey, b.binding);
        break;
      }
      case "auditEvents": {
        const e = value as AuditEvent;
        bucket(state.activity, e.organizationId, () => []).push(e);
        break;
      }
      case "holdings": {
        const h = value as HoldingRow;
        setOwn(
          bucket(state.holdings, h.organizationId, () => ({})),
          h.versionId,
          h.state,
        );
        break;
      }
      case "attachments":
        setOwn(state.attachments, key, value as StoredAttachment);
        break;
    }
  }
  for (const r of revocations) {
    const g = Object.hasOwn(state.grants, r.grantId) ? state.grants[r.grantId] : undefined;
    if (g) Object.assign(g, { revocation: r.revocation, revocationAppliedAt: r.appliedAt });
  }
  for (const k of orgKeys.sort((a, b) => a.position - b.position)) {
    const { organizationId, position: _p, ...key } = k;
    bucket(state.orgKeys, organizationId, () => []).push(key);
  }
  for (const list of Object.values(state.checkpoints)) list.sort((a, b) => a.body.seq - b.body.seq);
  for (const list of Object.values(state.activity)) list.sort((a, b) => a.seq - b.seq);
  return state;
}
