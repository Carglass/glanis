import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type * as Statement from "effect/sql/Statement";

/** One SQL statement and the mapper of its rows. Yield it to run it alone, or send it with others in `batch`. */
export interface Query<A> extends Effect.Effect<A, SqlError, SqlClient.SqlClient> {
  readonly statement: (sql: SqlClient.SqlClient) => Statement.Statement<unknown>;
  readonly read: (rows: readonly unknown[]) => A;
}

export const query = <Row, A>(
  statement: (sql: SqlClient.SqlClient) => Statement.Statement<Row>,
  read: (rows: readonly Row[]) => A,
): Query<A> =>
  Object.assign(
    Effect.flatMap(SqlClient.SqlClient, (sql) => Effect.map(statement(sql), read)),
    // Only rows of this same statement reach `read`.
    { statement, read: read as (rows: readonly unknown[]) => A },
  );

/**
 * Runs queries in order in one round trip on PostgreSQL (PGlite runs them one at a time). Call it inside an
 * organization transaction, which holds the RLS context, and never batch `BEGIN` or `COMMIT`. For one query on its
 * own, use `orgQuery`.
 */
export const batch = <const Q extends readonly Query<unknown>[]>(
  queries: Q,
): Effect.Effect<{ readonly [K in keyof Q]: Effect.Success<Q[K]> }, SqlError, SqlClient.SqlClient> =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql.batch(queries.map((q) => q.statement(sql))),
      (results) => queries.map((q, i) => q.read(results[i] ?? [])) as { readonly [K in keyof Q]: Effect.Success<Q[K]> },
    ),
  );
