import type { FeedEntry } from "@glanis/api-contract";
import type { Queryable } from "../db/database";
import { json } from "./rows";

export type FeedKind = FeedEntry["kind"];

export async function initFeedHead(tx: Queryable, organizationId: string, subject: string): Promise<void> {
  await tx.query("INSERT INTO feed_heads (organization_id, subject, seq) VALUES ($1, $2, 0)", [
    organizationId,
    subject,
  ]);
}

export async function appendFeed(
  tx: Queryable,
  organizationId: string,
  subject: string,
  kind: FeedKind,
  payload: unknown,
  at: string,
): Promise<number> {
  const [head] = await tx.query<{ seq: number }>(
    "UPDATE feed_heads SET seq = seq + 1 WHERE organization_id = $1 AND subject = $2 RETURNING seq",
    [organizationId, subject],
  );
  if (!head) throw new Error("no feed head for patient");
  const seq = Number(head.seq);
  await tx.query(
    "INSERT INTO feed_entries (organization_id, subject, seq, kind, payload, created_at) VALUES ($1, $2, $3, $4, $5, $6)",
    [organizationId, subject, seq, kind, json(payload), at],
  );
  return seq;
}

export async function readFeed(
  q: Queryable,
  organizationId: string,
  subject: string,
  after: number,
  limit = 500,
): Promise<FeedEntry[]> {
  const rows = await q.query<{ seq: number; kind: FeedKind; payload: unknown }>(
    `SELECT seq, kind, payload FROM feed_entries
      WHERE organization_id = $1 AND subject = $2 AND seq > $3 ORDER BY seq LIMIT $4`,
    [organizationId, subject, after, limit],
  );
  return rows.map((r) => ({ seq: Number(r.seq), kind: r.kind, payload: r.payload }) as FeedEntry);
}
