import {
  type AuditEvent,
  type AuditEventInput,
  appendAuditEvent,
  auditEventPreimage,
  base64urlDecode,
  base64urlEncode,
  Crypto,
  type Digest,
  GENESIS_HASH,
  type OrganizationId,
  PATIENT_VISIBLE_EVENTS,
  type StoredAuditRow,
  type Subject,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type * as Statement from "effect/sql/Statement";
import { CurrentAuditHead } from "../services/context";
import { appendFeed, appendFeedBatch, type FeedAppendInput } from "./feed";
import { chunks, fromCanonicalBytes, toUint8Array } from "./rows";

export const initAuditHead = (organizationId: string): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(
      sql`INSERT INTO audit_heads (organization_id, seq, head) VALUES (${organizationId}, 0, ${GENESIS_HASH})`,
    ),
  );

/**
 * Appends one event to the organization's hash-chained log.
 * Uses the `CurrentAuditHead` locked by `orgTransaction` when available (saving a `SELECT FOR UPDATE`
 * round-trip), and stores exact canonical `preimage_bytes` and 48-byte `hash_bytes` without any
 * duplicate jsonb projection.
 */
export const appendAudit = (
  organizationId: OrganizationId,
  input: AuditEventInput,
): Effect.Effect<AuditEvent, SqlError, SqlClient.SqlClient | Crypto> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const crypto = yield* Crypto;
    const cached = yield* CurrentAuditHead;
    let seqNum: number;
    let headHash: Digest;
    if (cached && cached.organizationId === organizationId) {
      seqNum = cached.seq;
      headHash = cached.head;
    } else {
      const rows = yield* sql<{ seq: number | bigint; head: Digest }>`
        SELECT seq, head FROM audit_heads WHERE organization_id = ${organizationId} FOR UPDATE
      `;
      const head = rows[0];
      if (!head) return yield* Effect.die(new Error(`no audit head for organization ${organizationId}`));
      seqNum = Number(head.seq);
      headHash = head.head;
    }
    const previous = seqNum === 0 ? null : { seq: seqNum, hash: headHash };
    const event = appendAuditEvent(crypto, organizationId, previous, input);
    const { hash, ...unhashed } = event;
    const preimageBytes = auditEventPreimage(unhashed);
    const hashBytes = base64urlDecode(hash);
    yield* sql`
      INSERT INTO audit_events (organization_id, seq, subject, hash, preimage_bytes, hash_bytes)
      VALUES (${organizationId}, ${event.seq}::bigint, ${event.subject},
              ${event.hash}, ${preimageBytes}, ${hashBytes})
    `;
    yield* sql`
      UPDATE audit_heads SET seq = ${event.seq}::bigint, head = ${event.hash}
       WHERE organization_id = ${organizationId}
    `;
    if (cached && cached.organizationId === organizationId) {
      cached.seq = event.seq;
      cached.head = event.hash;
    }
    if (event.subject && PATIENT_VISIBLE_EVENTS.has(event.type)) {
      yield* appendFeed(organizationId, event.subject, "audit-event", input.at, { auditSeq: event.seq });
    }
    return event;
  });

/**
 * Appends a batch of audit events to one organization's hash chain in a single multi-row `INSERT`
 * and a single `audit_heads` update, and batches all patient-visible feed entries per subject.
 */
export const appendAuditBatch = (
  organizationId: OrganizationId,
  inputs: readonly AuditEventInput[],
): Effect.Effect<AuditEvent[], SqlError, SqlClient.SqlClient | Crypto> =>
  Effect.gen(function* () {
    if (inputs.length === 0) return [];
    if (inputs.length === 1) return [yield* appendAudit(organizationId, inputs[0] as AuditEventInput)];
    const sql = yield* SqlClient.SqlClient;
    const crypto = yield* Crypto;
    const cached = yield* CurrentAuditHead;
    let seqNum: number;
    let headHash: Digest;
    if (cached && cached.organizationId === organizationId) {
      seqNum = cached.seq;
      headHash = cached.head;
    } else {
      const rows = yield* sql<{ seq: number | bigint; head: Digest }>`
        SELECT seq, head FROM audit_heads WHERE organization_id = ${organizationId} FOR UPDATE
      `;
      const head = rows[0];
      if (!head) return yield* Effect.die(new Error(`no audit head for organization ${organizationId}`));
      seqNum = Number(head.seq);
      headHash = head.head;
    }

    const events: AuditEvent[] = [];
    const values: Statement.Fragment[] = [];
    const feedBySubject = new Map<Subject, FeedAppendInput[]>();

    for (const input of inputs) {
      const previous = seqNum === 0 ? null : { seq: seqNum, hash: headHash };
      const event = appendAuditEvent(crypto, organizationId, previous, input);
      const { hash, ...unhashed } = event;
      const preimageBytes = auditEventPreimage(unhashed);
      const hashBytes = base64urlDecode(hash);
      events.push(event);
      values.push(
        sql`(${organizationId}, ${event.seq}::bigint, ${event.subject}, ${event.hash}, ${preimageBytes}, ${hashBytes})`,
      );
      seqNum = event.seq;
      headHash = event.hash;
      if (event.subject && PATIENT_VISIBLE_EVENTS.has(event.type)) {
        const list = feedBySubject.get(event.subject) ?? [];
        list.push({ kind: "audit-event", at: input.at, auditSeq: event.seq });
        feedBySubject.set(event.subject, list);
      }
    }

    for (const batch of chunks(values)) {
      yield* sql`
        INSERT INTO audit_events (organization_id, seq, subject, hash, preimage_bytes, hash_bytes)
        VALUES ${sql.csv(batch)}
      `;
    }
    yield* sql`
      UPDATE audit_heads SET seq = ${seqNum}::bigint, head = ${headHash}
       WHERE organization_id = ${organizationId}
    `;
    if (cached && cached.organizationId === organizationId) {
      cached.seq = seqNum;
      cached.head = headHash;
    }
    for (const [subject, entries] of feedBySubject) {
      yield* appendFeedBatch(organizationId, subject, entries);
    }
    return events;
  });

export const auditHead = (
  organizationId: string,
): Effect.Effect<{ seq: number; head: Digest }, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const cached = yield* CurrentAuditHead;
    if (cached && cached.organizationId === organizationId) {
      return { seq: cached.seq, head: cached.head };
    }
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ seq: number | bigint; head: Digest }>`
      SELECT seq, head FROM audit_heads WHERE organization_id = ${organizationId}
    `;
    const row = rows[0];
    if (!row) return yield* Effect.die(new Error(`no audit head for organization ${organizationId}`));
    return { seq: Number(row.seq), head: row.head };
  });

/** Returns audit events reconstructed from exact stored `preimage_bytes` and `hash_bytes`. */
export const listAudit = (organizationId: string): Effect.Effect<AuditEvent[], SqlError, SqlClient.SqlClient> =>
  Effect.map(listStoredAuditRows(organizationId), (rows) => rows.map((r) => r.event));

/** Returns audit rows reconstructed strictly from exact stored `preimage_bytes` and 48-byte `hash_bytes`. */
export const listStoredAuditRows = (
  organizationId: string,
): Effect.Effect<StoredAuditRow[], SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ preimage_bytes: Uint8Array; hash_bytes: Uint8Array }>`
      SELECT preimage_bytes, hash_bytes
        FROM audit_events
       WHERE organization_id = ${organizationId}
       ORDER BY seq
    `;
    return rows.map((r) => {
      const preimageBytes = toUint8Array(r.preimage_bytes);
      const hashBytes = toUint8Array(r.hash_bytes);
      const unhashed = fromCanonicalBytes<Omit<AuditEvent, "hash">>(preimageBytes);
      return {
        event: { ...unhashed, hash: base64urlEncode(hashBytes) as Digest },
        preimageBytes,
        hashBytes,
      };
    });
  });
