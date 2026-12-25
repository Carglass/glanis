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
 * Thin PGlite adapter over `@effect/sql-pglite`.
 * Keeps `date` (OID 1082) as text to match `@effect/sql-pg` and owns the
 * underlying `PGlite` lifecycle cleanly via `Effect.acquireRelease`.
 * An in-memory database can start from `snapshot` (a `dumpDataDir` archive), which skips `initdb`.
 */
export function pgliteLayer(dataDir?: string, snapshot?: Blob): Layer.Layer<SqlClient.SqlClient, SqlError> {
  const acquire = Effect.gen(function* () {
    const liveClient = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: async () => {
          const parsers = { 1082: (v: string) => v };
          if (dataDir) mkdirSync(dirname(dataDir), { recursive: true });
          return dataDir
            ? PGlite.create(dataDir, { parsers })
            : PGlite.create({ parsers, ...(snapshot ? { loadDataDir: snapshot } : {}) });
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
      (client) => Effect.promise(() => client.close().catch(() => undefined)),
    );
    return yield* PgliteClient.fromClient({ liveClient });
  });
  return PgliteClient.layerFrom(acquire);
}

export function postgresLayer(connectionString: string): Layer.Layer<SqlClient.SqlClient, SqlError> {
  // `@effect/sql-pg` reads `sslmode` from the URL but not `sslrootcert`: a private CA is passed explicitly,
  // with certificate and host name verification left on.
  const sslrootcert = new URL(connectionString).searchParams.get("sslrootcert");
  const poolMax = Number(process.env.DATABASE_POOL_MAX ?? 20);
  return PgClient.layer({
    url: Redacted.make(connectionString),
    maxConnections: Number.isSafeInteger(poolMax) && poolMax >= 1 ? poolMax : 20,
    idleTimeout: "60 seconds",
    preparedStatementCacheSize: 512,
    ...(process.env.DATABASE_MULTIPLEX === "1" ? { multiplex: true } : {}),
    ...(sslrootcert ? { ssl: { ca: readFileSync(sslrootcert), rejectUnauthorized: true } } : {}),
  });
}

/**
 * Builds the `SqlClient` layer for a database URL:
 * - `postgres://` or `postgresql://` -> `@effect/sql-pg`
 * - `pglite://<dir>` or undefined -> embedded `@electric-sql/pglite`
 */
export function makeSqlLayer(url: string | undefined, snapshot?: Blob): Layer.Layer<SqlClient.SqlClient, SqlError> {
  if (url && isPostgresUrl(url)) return postgresLayer(url);
  return pgliteLayer(url?.replace(/^pglite:\/\//, "") || undefined, snapshot);
}
