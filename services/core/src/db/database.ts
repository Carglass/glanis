import type { PGlite } from "@electric-sql/pglite";
import type { Pool, PoolClient } from "pg";

/** The minimal query surface repositories need. */
export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]>;
  /** Runs a parameterless script that may hold several statements (migrations). */
  exec(sql: string): Promise<void>;
}

export interface Database extends Queryable {
  /** Runs `fn` in one transaction: commit on success, rollback on any error. */
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
  readonly driver: "pglite" | "postgres";
}

export async function createPgliteDatabase(dataDir?: string): Promise<Database> {
  const { PGlite } = await import("@electric-sql/pglite");
  // Same type behavior as the pg driver below: `date` stays text.
  const parsers = { 1082: (v: string) => v };
  // PGlite creates only the last path segment; make sure its parents exist (fresh checkout).
  if (dataDir) {
    const { mkdirSync } = await import("node:fs");
    const { dirname } = await import("node:path");
    mkdirSync(dirname(dataDir), { recursive: true });
  }
  const db: PGlite = dataDir ? await PGlite.create(dataDir, { parsers }) : await PGlite.create({ parsers });
  const wrap = (q: Pick<PGlite, "query" | "exec">): Queryable => ({
    async query<T>(sql: string, params: readonly unknown[] = []) {
      return (await q.query<T>(sql, params as unknown[])).rows;
    },
    async exec(sql: string) {
      await q.exec(sql);
    },
  });
  let queue: Promise<unknown> = Promise.resolve();
  return {
    driver: "pglite",
    ...wrap(db),
    // PGlite has one connection: serialize transactions so they never interleave.
    transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> {
      const run = queue.then(() => db.transaction((tx) => fn(wrap(tx))));
      queue = run.catch(() => undefined);
      return run;
    },
    close: () => db.close(),
  };
}

export async function createPostgresDatabase(connectionString: string): Promise<Database> {
  const pg = await import("pg");
  // Match PGlite: `date` stays text, `bigint` becomes a number (sequence numbers stay far below 2^53).
  pg.default.types.setTypeParser(1082, (v: string) => v);
  pg.default.types.setTypeParser(20, (v: string) => Number(v));
  const pool: Pool = new pg.default.Pool({ connectionString });
  const wrap = (q: Pool | PoolClient): Queryable => ({
    async query<T>(sql: string, params: readonly unknown[] = []) {
      return (await q.query(sql, params as unknown[])).rows as T[];
    },
    async exec(sql: string) {
      await q.query(sql);
    },
  });
  return {
    driver: "postgres",
    ...wrap(pool),
    async transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await fn(wrap(client));
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

/** `postgres://…` uses a server; anything else (or nothing) uses PGlite, in memory or at a directory. */
export function createDatabase(url: string | undefined): Promise<Database> {
  if (url && /^postgres(ql)?:\/\//.test(url)) return createPostgresDatabase(url);
  return createPgliteDatabase(url?.replace(/^pglite:\/\//, "") || undefined);
}
