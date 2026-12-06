import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import * as PgClient from "@effect/sql-pg/PgClient";
import * as PgliteClient from "@effect/sql-pglite/PgliteClient";
import { PGlite } from "@electric-sql/pglite";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import type * as SqlClient from "effect/sql/SqlClient";
import { ConnectionError, SqlError } from "effect/sql/SqlError";

export type DatabaseDriver = "pglite" | "postgres";

export const isPostgresUrl = (url: string | undefined): boolean =>
  typeof url === "string" && /^postgres(ql)?:\/\//.test(url);

export const driverOf = (sql: SqlClient.SqlClient): DatabaseDriver => (sql.driver === "pg" ? "postgres" : "pglite");

/**
 * Thin PGlite 0.6.1 adapter over `@effect/sql-pglite` (ADR-0008 §2).
 * Keeps `date` (OID 1082) as text to match `@effect/sql-pg` and owns the
 * underlying `PGlite` lifecycle cleanly via `Effect.acquireRelease`.
 */
export function pgliteLayer(dataDir?: string): Layer.Layer<SqlClient.SqlClient, SqlError> {
  const acquire = Effect.gen(function* () {
    const liveClient = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: async () => {
          const parsers = { 1082: (v: string) => v };
          if (dataDir) mkdirSync(dirname(dataDir), { recursive: true });
          return dataDir ? PGlite.create(dataDir, { parsers }) : PGlite.create({ parsers });
        },
        catch: (cause) =>
          new SqlError({
            reason: new ConnectionError({
              cause,
              message: "Failed to initialize PGlite database",
              operation: "connect",
            }),
          }),
      }),
      (client) => Effect.promise(() => client.close()).pipe(Effect.catch(() => Effect.void)),
    );
    return yield* PgliteClient.fromClient({ liveClient });
  });
  return PgliteClient.layerFrom(acquire);
}

/**
 * PostgreSQL client layer powered by `@effect/sql-pg` (ADR-0008 §2).
 */
export function postgresLayer(connectionString: string): Layer.Layer<SqlClient.SqlClient, SqlError> {
  // `@effect/sql-pg` reads `sslmode` from the URL but not `sslrootcert`: a private CA is passed explicitly,
  // with certificate and host name verification left on.
  const sslrootcert = new URL(connectionString).searchParams.get("sslrootcert");
  return PgClient.layer({
    url: Redacted.make(connectionString),
    ...(sslrootcert ? { ssl: { ca: readFileSync(sslrootcert), rejectUnauthorized: true } } : {}),
  });
}

/**
 * Builds the `SqlClient` layer for a database URL:
 * - `postgres://` or `postgresql://` -> `@effect/sql-pg`
 * - `pglite://<dir>` or undefined -> embedded `@electric-sql/pglite`
 */
export function makeSqlLayer(url: string | undefined): Layer.Layer<SqlClient.SqlClient, SqlError> {
  if (url && isPostgresUrl(url)) return postgresLayer(url);
  return pgliteLayer(url?.replace(/^pglite:\/\//, "") || undefined);
}
