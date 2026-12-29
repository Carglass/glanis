import type { ClinicianPrincipal } from "@glanis/api-contract";
import { type AuditActor, Digest, type NodeId } from "@glanis/domain";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { driverOf } from "../db/database";
import { batch, type Query, query } from "../repos/query";
import { DbBigint, rowsOf } from "../repos/rows";

export type { ClinicianPrincipal, DevicePrincipal } from "@glanis/api-contract";

export const actorOf = (c: ClinicianPrincipal): AuditActor => ({ kind: "clinician", id: c.clinicianId });

export const DAY_MS = 24 * 60 * 60 * 1000;

/** The provider node's stable identifier, supplied as an Effect service. */
export class NodeIdentity extends Context.Service<NodeIdentity, { readonly nodeId: NodeId }>()("glanis/NodeIdentity") {}

/**
 * The authenticated device's SHA-384 token hash for the current request, used inside
 * `ingestDelivery`'s commit transaction to re-verify the credential was not revoked
 * between authentication and commit.
 */
export const CurrentDeviceTokenHash = Context.Reference<string | undefined>("glanis/CurrentDeviceTokenHash", {
  defaultValue: () => undefined,
});

/**
 * Cached audit head locked `FOR UPDATE` by the active `orgTransaction`.
 * Avoids redundant `SELECT seq, head FROM audit_heads FOR UPDATE` round-trips inside `appendAudit`.
 */
export interface LockedAuditHead {
  readonly organizationId: string;
  seq: number;
  head: Digest;
}

export const CurrentAuditHead = Context.Reference<LockedAuditHead | undefined>("glanis/CurrentAuditHead", {
  defaultValue: () => undefined,
});

export const nowMillis: Effect.Effect<number> = Clock.currentTimeMillis;

/** Epoch milliseconds as the ISO instant stored and sent on the wire. */
export const isoAt = (ms: number): string => new Date(ms).toISOString();

export const nowIso: Effect.Effect<string> = Effect.map(Clock.currentTimeMillis, isoAt);

/**
 * Sets PostgreSQL's transaction-local RLS tenant context (`SET LOCAL glanis.organization_id`).
 * Must be called inside an open transaction (`sql.withTransaction`).
 */
export const setOrgContext = (organizationId: string): Effect.Effect<void, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(sql`SELECT set_config('glanis.organization_id', ${organizationId}, true)`),
  );

/**
 * Runs `effect` inside a lightweight read-only transaction with the organization's RLS context set,
 * without acquiring the organization write lock (`audit_heads FOR UPDATE`).
 */
export const orgRead = <A, E, R>(
  organizationId: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | SqlError, R | SqlClient.SqlClient> =>
  orgWrite(organizationId, effect).pipe(Effect.provideService(SqlClient.BeginTransaction, "BEGIN READ ONLY"));

/**
 * `orgRead` for a single query, in one round trip instead of four.
 *
 * PostgreSQL runs a batch sent outside a transaction as one implicit transaction, so both transaction-local
 * settings end with it, whether it succeeds, fails or is interrupted. Inside an open transaction they would
 * outlive the query and change what the caller may see and write, so that is a defect. PGlite runs a batch as
 * separate transactions, so it gets an explicit one.
 */
export const orgQuery = <A>(organizationId: string, q: Query<A>): Effect.Effect<A, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    if (Option.isSome(yield* Effect.serviceOption(sql.transactionService)))
      return yield* Effect.die(new Error("orgQuery must not run inside a transaction"));
    // `SET TRANSACTION READ ONLY` would log a warning here: the server sees no transaction block.
    const settings = query(
      (sql) =>
        sql`SELECT set_config('glanis.organization_id', ${organizationId}, true), set_config('transaction_read_only', 'on', true)`,
      () => undefined,
    );
    const run = batch([settings, q]);
    const [, result] = yield* driverOf(sql) === "postgres" ? run : sql.withTransaction(run);
    return result;
  });

/**
 * Runs `effect` inside a `REPEATABLE READ READ ONLY` transaction with the organization's RLS
 * context set, so multi-statement reads (e.g. key directory + rotations, or stored integrity
 * verification) observe one consistent database snapshot.
 */
export const orgReadSnapshot = <A, E, R>(
  organizationId: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | SqlError, R | SqlClient.SqlClient> =>
  orgWrite(organizationId, effect).pipe(
    Effect.provideService(SqlClient.BeginTransaction, "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"),
  );

/**
 * Runs `effect` inside a read-write transaction with the organization's RLS context set,
 * without acquiring the organization-wide `audit_heads` lock. Use for writes that do not
 * append to the organization's hash-chained audit log (e.g. draft saves, session touches, scheduling
 * config, check-in codes, appointment cancellations).
 */
export const orgWrite = <A, E, R>(
  organizationId: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | SqlError, R | SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql.withTransaction(
      Effect.gen(function* () {
        yield* setOrgContext(organizationId);
        return yield* effect;
      }),
    ),
  );

/**
 * Runs `effect` inside an RLS-scoped transaction serialized per `(organizationId, clinicianId)` via
 * a transaction-scoped advisory lock, in a single SQL round-trip. Prevents double-booking and
 * overlapping schedule blocks for one provider without contending with other providers or the
 * organization's `audit_heads` lock.
 */
export const providerScheduleTransaction = <A, E, R>(
  organizationId: string,
  clinicianId: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | SqlError, R | SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
          SELECT set_config('glanis.organization_id', ${organizationId}, true),
                 pg_advisory_xact_lock(hashtext('glanis:sched:' || ${organizationId}), hashtext(${clinicianId}))
        `;
        return yield* effect;
      }),
    ),
  );

const auditHeadRows = rowsOf({ seq: DbBigint, head: Digest });

/**
 * Runs `effect` inside a transaction that sets the organization's RLS context and locks
 * the organization's audit head first (`FOR UPDATE`) in a single SQL round-trip, caching the
 * locked `(seq, head)` in `CurrentAuditHead` so `appendAudit` needs no extra `SELECT ... FOR UPDATE`.
 *
 * Every transaction that writes audit events, feed entries or holdings for an organization
 * takes this lock first, so they serialize per organization and always acquire row locks in
 * one fixed order (no deadlocks).
 */
export const orgTransaction = <A, E, R>(
  organizationId: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | SqlError, R | SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const outer = yield* CurrentAuditHead;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        // OFFSET 0 acts as an optimization fence so `set_config` always executes before the
        // LATERAL scan evaluates `audit_heads`'s RLS policy.
        const rows = auditHeadRows(
          yield* sql`
          SELECT a.seq, a.head
            FROM (SELECT set_config('glanis.organization_id', ${organizationId}, true) AS org_id OFFSET 0) ctx
            JOIN LATERAL (
              SELECT seq, head FROM audit_heads WHERE organization_id = ctx.org_id FOR UPDATE
            ) a ON true
        `,
        );
        const row = rows[0];
        if (!row) return yield* effect;
        if (outer && outer.organizationId === organizationId) {
          const prevSeq = outer.seq;
          const prevHead = outer.head;
          outer.seq = Number(row.seq);
          outer.head = row.head;
          return yield* effect.pipe(
            Effect.onError(() =>
              Effect.sync(() => {
                outer.seq = prevSeq;
                outer.head = prevHead;
              }),
            ),
          );
        }
        const box: LockedAuditHead = { organizationId, seq: Number(row.seq), head: row.head };
        return yield* Effect.provideService(effect, CurrentAuditHead, box);
      }),
    );
  });
