import type { NodeId } from "@glanis/domain";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

export type { ClinicianPrincipal, DevicePrincipal } from "@glanis/api-contract";

export const DAY_MS = 24 * 60 * 60 * 1000;

/** The provider node's stable identifier, supplied as an Effect service. */
export class NodeIdentity extends Context.Service<NodeIdentity, { readonly nodeId: NodeId }>()("glanis/NodeIdentity") {}

/**
 * The authenticated device's SHA-384 token hash for the current request, used inside
 * `ingestDelivery`'s commit transaction to re-verify the credential was not revoked
 * between authentication and commit (ADR-0009 §9).
 */
export const CurrentDeviceTokenHash = Context.Reference<string | undefined>("glanis/CurrentDeviceTokenHash", {
  defaultValue: () => undefined,
});

/** Current wall-clock time in milliseconds via Effect's built-in `Clock`. */
export const nowMillis: Effect.Effect<number> = Clock.currentTimeMillis;

/** Current wall-clock time as ISO-8601 UTC string via Effect's built-in `Clock`. */
export const nowIso: Effect.Effect<string> = Effect.map(Clock.currentTimeMillis, (ms) => new Date(ms).toISOString());

/**
 * Sets PostgreSQL's transaction-local RLS tenant context (`SET LOCAL glanis.organization_id`, ADR-0008 §8).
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
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* setOrgContext(organizationId);
          return yield* effect;
        }),
      )
      .pipe(Effect.provideService(SqlClient.BeginTransaction, "BEGIN READ ONLY")),
  );

/**
 * Runs `effect` inside a `REPEATABLE READ READ ONLY` transaction with the organization's RLS
 * context set, so multi-statement reads (e.g. key directory + rotations, or stored integrity
 * verification) observe one consistent database snapshot.
 */
export const orgReadSnapshot = <A, E, R>(
  organizationId: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | SqlError, R | SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* setOrgContext(organizationId);
          return yield* effect;
        }),
      )
      .pipe(Effect.provideService(SqlClient.BeginTransaction, "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")),
  );

/**
 * Runs `effect` inside a transaction that sets the organization's RLS context and locks
 * the organization's audit head first (`FOR UPDATE`, ADR-0006 §5, ADR-0008 §8, ADR-0009 §9).
 *
 * Every transaction that writes audit events, feed entries or holdings for an organization
 * takes this lock first, so they serialize per organization and always acquire row locks in
 * one fixed order (no deadlocks).
 */
export const orgTransaction = <A, E, R>(
  organizationId: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | SqlError, R | SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql.withTransaction(
      Effect.gen(function* () {
        yield* setOrgContext(organizationId);
        yield* sql`SELECT 1 FROM audit_heads WHERE organization_id = ${organizationId} FOR UPDATE`;
        return yield* effect;
      }),
    ),
  );
