import type { FeedEntry } from "@glanis/api-contract";
import type { Signature } from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { json } from "./rows";

export type FeedKind = FeedEntry["kind"];

export interface FeedCanonicalMeta {
  readonly signedBytes?: Uint8Array;
  readonly signatures?: readonly Signature[];
  readonly preimageBytes?: Uint8Array;
}

export const initFeedHead = (
  organizationId: string,
  subject: string,
): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(
      sql`INSERT INTO feed_heads (organization_id, subject, seq) VALUES (${organizationId}, ${subject}, 0)`,
    ),
  );

export const appendFeed = (
  organizationId: string,
  subject: string,
  kind: FeedKind,
  payload: unknown,
  at: string,
  canonical: FeedCanonicalMeta = {},
): Effect.Effect<number, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ seq: number | bigint }>`
      UPDATE feed_heads SET seq = seq + 1
       WHERE organization_id = ${organizationId} AND subject = ${subject}
       RETURNING seq
    `;
    const head = rows[0];
    if (!head) return yield* Effect.die(new Error("no feed head for patient"));
    const seq = Number(head.seq);
    yield* sql`
      INSERT INTO feed_entries
        (organization_id, subject, seq, kind, payload, signed_bytes, signatures, preimage_bytes, created_at)
      VALUES
        (${organizationId}, ${subject}, ${seq}::bigint, ${kind}, ${json(payload)}::jsonb,
         ${canonical.signedBytes ?? null}, ${canonical.signatures ? json(canonical.signatures) : null}::jsonb,
         ${canonical.preimageBytes ?? null}, ${at}::timestamptz)
    `;
    return seq;
  });

export const readFeed = (
  organizationId: string,
  subject: string,
  after: number,
  limit = 500,
): Effect.Effect<FeedEntry[], SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ seq: number | bigint; kind: FeedKind; payload: unknown }>`
      SELECT seq, kind, payload FROM feed_entries
       WHERE organization_id = ${organizationId} AND subject = ${subject} AND seq > ${after}::bigint
       ORDER BY seq
       LIMIT ${limit}
    `;
    return rows.map((r) => ({ seq: Number(r.seq), kind: r.kind, payload: r.payload }) as FeedEntry);
  });
