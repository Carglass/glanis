import type { AuditCheckpoint, AuditEvent, ChainedOrgKey, DeliveryBinding, Revocation, Signed } from "@glanis/domain";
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
 * The wallet's storage rows (ADR-0008 §3, §6). The read model in `WalletState` is written back one row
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

/** `record[key]`, created with `init` when missing. */
export function bucket<T>(record: Record<string, T>, key: string, init: () => NoInfer<T>): T {
  const existing = record[key];
  if (existing !== undefined) return existing;
  const created = init();
  record[key] = created;
  return created;
}

export const compositeKey = (...parts: (string | number)[]) => JSON.stringify(parts);
const parts = (key: string) => JSON.parse(key) as [string, string | number];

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

export const bindingKey = (source: string, target: string) => `${source}→${target}`;

/** The row `key` of `table` currently holds in `state`, or `null` if it no longer exists. */
export function rowValue(state: WalletState, table: WalletTable, key: string): unknown | null {
  switch (table) {
    case "meta":
      return state.meta;
    case "connections":
      return state.connections[key] ?? null;
    case "orgKeys": {
      const [org, keyId] = parts(key);
      const chain = state.orgKeys[org] ?? [];
      const position = chain.findIndex((k) => k.keyId === keyId);
      const k = chain[position];
      return k ? ({ ...k, organizationId: org, position } satisfies OrgKeyRow) : null;
    }
    case "cursors": {
      const c = state.cursors[key];
      return c ? ({ ...c, organizationId: key } satisfies CursorRow) : null;
    }
    case "checkpoints": {
      const [org, seq] = parts(key);
      const checkpoint = state.checkpoints[org]?.find((c) => c.body.seq === seq);
      return checkpoint ? ({ organizationId: org, checkpoint } satisfies CheckpointRow) : null;
    }
    case "records":
      return state.records[key] ?? null;
    case "requests":
      return state.requests[key] ?? null;
    case "grants": {
      const g = state.grants[key];
      if (!g) return null;
      const { revocation: _r, revocationAppliedAt: _a, ...row } = g;
      return row satisfies GrantRow;
    }
    case "revocations": {
      const g = state.grants[key];
      return g?.revocation
        ? ({ grantId: key, revocation: g.revocation, appliedAt: g.revocationAppliedAt } satisfies RevocationRow)
        : null;
    }
    case "bindings": {
      const [source, target] = key.split("→") as [string, string];
      const binding = state.bindings[key];
      return binding ? ({ source, target, binding } satisfies BindingRow) : null;
    }
    case "auditEvents": {
      const [org, seq] = parts(key);
      return state.activity[org]?.find((e) => e.seq === seq) ?? null;
    }
    case "holdings": {
      const [org, versionId] = parts(key) as [string, string];
      const s = state.holdings[org]?.[versionId];
      return s ? ({ organizationId: org, versionId, state: s } satisfies HoldingRow) : null;
    }
    case "attachments":
      return state.attachments[key] ?? null;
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
  for (const [org, chain] of Object.entries(state.orgKeys))
    for (const k of chain) add("orgKeys", compositeKey(org, k.keyId));
  for (const org of Object.keys(state.cursors)) add("cursors", org);
  for (const [org, list] of Object.entries(state.checkpoints)) {
    for (const c of list) add("checkpoints", compositeKey(org, c.body.seq));
  }
  for (const id of Object.keys(state.records)) add("records", id);
  for (const id of Object.keys(state.requests)) add("requests", id);
  for (const id of Object.keys(state.grants)) {
    add("grants", id);
    add("revocations", id);
  }
  for (const key of Object.keys(state.bindings)) add("bindings", key);
  for (const [org, events] of Object.entries(state.activity))
    for (const e of events) add("auditEvents", compositeKey(org, e.seq));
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
        state.connections[key] = value as Connection;
        break;
      case "orgKeys":
        orgKeys.push(value as OrgKeyRow);
        break;
      case "cursors": {
        const { organizationId, ...cursor } = value as CursorRow;
        state.cursors[organizationId] = cursor;
        break;
      }
      case "checkpoints": {
        const r = value as CheckpointRow;
        bucket(state.checkpoints, r.organizationId, () => []).push(r.checkpoint);
        break;
      }
      case "records":
        state.records[key] = value as StoredRecord;
        break;
      case "requests":
        state.requests[key] = value as StoredRequest;
        break;
      case "grants":
        state.grants[key] = { ...(value as GrantRow), revocation: null, revocationAppliedAt: null };
        break;
      case "revocations":
        revocations.push(value as RevocationRow);
        break;
      case "bindings":
        state.bindings[key] = (value as BindingRow).binding;
        break;
      case "auditEvents": {
        const e = value as AuditEvent;
        bucket(state.activity, e.organizationId, () => []).push(e);
        break;
      }
      case "holdings": {
        const h = value as HoldingRow;
        bucket(state.holdings, h.organizationId, () => ({}))[h.versionId] = h.state;
        break;
      }
      case "attachments":
        state.attachments[key] = value as StoredAttachment;
        break;
    }
  }
  for (const r of revocations) {
    const g = state.grants[r.grantId];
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
