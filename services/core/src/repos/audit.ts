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
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { appendFeed } from "./feed";
import { fromCanonicalBytes, json, toUint8Array } from "./rows";

export const initAuditHead = (organizationId: string): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(
      sql`INSERT INTO audit_heads (organization_id, seq, head) VALUES (${organizationId}, 0, ${GENESIS_HASH})`,
    ),
  );

/**
 * Appends to the organization's hash-chained log. Stores exact canonical `preimage_bytes`
 * and 48-byte `hash_bytes` alongside `event` jsonb (ADR-0009 §8).
 * Events about a patient that the patient may see are pushed to their feed in the same transaction.
 */
export const appendAudit = (
  organizationId: OrganizationId,
  input: AuditEventInput,
): Effect.Effect<AuditEvent, SqlError, SqlClient.SqlClient | Crypto> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const crypto = yield* Crypto;
    const rows = yield* sql<{ seq: number | bigint; head: Digest }>`
      SELECT seq, head FROM audit_heads WHERE organization_id = ${organizationId} FOR UPDATE
    `;
    const head = rows[0];
    if (!head) return yield* Effect.die(new Error(`no audit head for organization ${organizationId}`));
    const seqNum = Number(head.seq);
    const previous = seqNum === 0 ? null : { seq: seqNum, hash: head.head };
    const event = appendAuditEvent(crypto, organizationId, previous, input);
    const { hash, ...unhashed } = event;
    const preimageBytes = auditEventPreimage(unhashed);
    const hashBytes = base64urlDecode(hash);
    yield* sql`
      INSERT INTO audit_events (organization_id, seq, event, subject, hash, preimage_bytes, hash_bytes)
      VALUES (${organizationId}, ${event.seq}::bigint, ${json(event)}::jsonb, ${event.subject},
              ${event.hash}, ${preimageBytes}, ${hashBytes})
    `;
    yield* sql`
      UPDATE audit_heads SET seq = ${event.seq}::bigint, head = ${event.hash}
       WHERE organization_id = ${organizationId}
    `;
    if (event.subject && PATIENT_VISIBLE_EVENTS.has(event.type)) {
      yield* appendFeed(organizationId, event.subject, "audit-event", event, input.at, { preimageBytes });
    }
    return event;
  });

export const auditHead = (
  organizationId: string,
): Effect.Effect<{ seq: number; head: Digest }, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ seq: number | bigint; head: Digest }>`
      SELECT seq, head FROM audit_heads WHERE organization_id = ${organizationId}
    `;
    const row = rows[0];
    if (!row) return yield* Effect.die(new Error(`no audit head for organization ${organizationId}`));
    return { seq: Number(row.seq), head: row.head };
  });

/** Returns audit events reconstructed from exact stored `preimage_bytes` and `hash_bytes` (ADR-0009 §8). */
export const listAudit = (organizationId: string): Effect.Effect<AuditEvent[], SqlError, SqlClient.SqlClient> =>
  Effect.map(listStoredAuditRows(organizationId), (rows) => rows.map((r) => r.event));

/** Returns audit rows reconstructed strictly from exact stored `preimage_bytes` and 48-byte `hash_bytes` (ADR-0009 §8). */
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
