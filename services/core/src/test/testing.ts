import * as PgClient from "@effect/sql-pg/PgClient";
import * as PgliteClient from "@effect/sql-pglite/PgliteClient";
import { PGlite } from "@electric-sql/pglite";
import { createClient } from "@glanis/api-contract";
import { makeMemoryWalletBackend, PatientWallet, type WalletOptions } from "@glanis/patient-core";
import type * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import { migrate } from "../db/migrate";
import { createNode, type GlanisNode, type NodeConfig } from "../node";

/**
 * Controllable Effect `Clock` for tests: implements Effect's built-in `Clock.Clock`
 * interface so services use `Clock.currentTimeMillis` everywhere without a custom clock service.
 */
export class ManualEffectClock implements Clock.Clock {
  private t: number;
  constructor(start: string | Date) {
    this.t = new Date(start).getTime();
  }
  now(): Date {
    return new Date(this.t);
  }
  advance(ms: number): void {
    this.t += ms;
  }
  set(at: string | Date): void {
    this.t = new Date(at).getTime();
  }
  currentTimeMillisUnsafe(): number {
    return this.t;
  }
  readonly currentTimeMillis: Effect.Effect<number> = Effect.sync(() => this.t);
  currentTimeNanosUnsafe(): bigint {
    return BigInt(this.t) * 1_000_000n;
  }
  readonly currentTimeNanos: Effect.Effect<bigint> = Effect.sync(() => BigInt(this.t) * 1_000_000n);
  monotonicTimeNanosUnsafe(): bigint {
    return BigInt(this.t) * 1_000_000n;
  }
  readonly monotonicTimeNanos: Effect.Effect<bigint> = Effect.sync(() => BigInt(this.t) * 1_000_000n);
  sleep(duration: Duration.Duration): Effect.Effect<void> {
    return Effect.promise(() => new Promise((r) => setTimeout(r, Duration.toMillis(duration))));
  }
}

export async function runAdminPostgresSql(baseUrl: string, statements: readonly string[]): Promise<void> {
  await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      for (const stmt of statements) {
        yield* sql.unsafe(stmt).unprepared;
      }
    }).pipe(Effect.provide(PgClient.layer({ url: Redacted.make(baseUrl) }))),
  );
}

/** Migration-owner and runtime roles every PostgreSQL test node uses. */
export const TEST_OWNER_ROLE = "glanis_test_owner";
export const TEST_APP_ROLE = "glanis_test_app";
const TEST_ROLE_PASSWORD = "glanis_test";

/**
 * Creates the roles of the production layout once per cluster: the `NOLOGIN` lookup role, a migration
 * owner, and a runtime role that owns nothing. Neither login role is a superuser or has `BYPASSRLS`,
 * so the suite runs under the row-level security policies. The owner's membership in the lookup role
 * is `INHERIT FALSE`: it may hand functions to it, but never reads through its policies. One DO block
 * under an advisory lock, because test files start nodes in parallel and roles are cluster-wide.
 */
export async function ensureTestRoles(baseUrl: string): Promise<void> {
  await runAdminPostgresSql(baseUrl, [
    `DO $$
     BEGIN
       PERFORM pg_advisory_xact_lock(hashtext('glanis-test-roles'));
       IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'glanis_lookup') THEN
         CREATE ROLE glanis_lookup NOLOGIN;
       END IF;
       IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${TEST_OWNER_ROLE}') THEN
         CREATE ROLE ${TEST_OWNER_ROLE} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${TEST_ROLE_PASSWORD}';
       END IF;
       IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${TEST_APP_ROLE}') THEN
         CREATE ROLE ${TEST_APP_ROLE} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${TEST_ROLE_PASSWORD}';
       END IF;
       IF NOT EXISTS (
         SELECT 1 FROM pg_auth_members
          WHERE roleid = 'glanis_lookup'::regrole AND member = '${TEST_OWNER_ROLE}'::regrole
       ) THEN
         GRANT glanis_lookup TO ${TEST_OWNER_ROLE} WITH INHERIT FALSE, SET TRUE;
       END IF;
     END $$`,
  ]);
}

/** Connection URL for `role` on `baseUrl`, with `search_path` pinned to `schema`. */
export function roleUrl(baseUrl: string, role: string, schema: string, password = TEST_ROLE_PASSWORD): string {
  const u = new URL(baseUrl);
  u.username = role;
  u.password = password;
  // Query credentials would override the role set in the authority.
  u.searchParams.delete("user");
  u.searchParams.delete("password");
  u.searchParams.set("options", `-c search_path=${schema}`);
  return u.toString();
}

/**
 * Creates a fresh schema owned by `owner`, where `app` may use every table and function the owner's
 * migrations create (the production grants of `docs/deployment.md`).
 */
export async function createRoleSchema(baseUrl: string, schema: string, owner: string, app: string): Promise<void> {
  await runAdminPostgresSql(baseUrl, [
    `CREATE SCHEMA ${schema} AUTHORIZATION ${owner}`,
    `GRANT USAGE ON SCHEMA ${schema} TO ${app}`,
    `ALTER DEFAULT PRIVILEGES FOR ROLE ${owner} IN SCHEMA ${schema} GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${app}`,
    `ALTER DEFAULT PRIVILEGES FOR ROLE ${owner} IN SCHEMA ${schema} GRANT EXECUTE ON FUNCTIONS TO ${app}`,
  ]);
}

let migratedSnapshot: Promise<Blob> | undefined;

/**
 * An empty, migrated PGlite database, built once per test file. `initdb` costs about a CPU-second, so
 * running it for every test node dominated the suite; loading this archive costs about a fifth of that.
 */
function pgliteSnapshot(): Promise<Blob> {
  migratedSnapshot ??= (async () => {
    const db = await PGlite.create();
    try {
      const layer = PgliteClient.layerFrom(PgliteClient.fromClient({ liveClient: db }));
      await Effect.runPromise(migrate.pipe(Effect.provide(layer)));
      return await db.dumpDataDir("none");
    } finally {
      await db.close();
    }
  })();
  return migratedSnapshot;
}

/**
 * Starts a seeded node, called in process through its web handler: no socket is opened.
 * With `TEST_DATABASE_URL` set, it runs against that PostgreSQL in a fresh schema via `@effect/sql-pg`,
 * migrated by an owner role and served by a non-owner, non-superuser runtime role, so every test runs
 * under row-level security. Otherwise it runs on in-memory PGlite via `@effect/sql-pglite`,
 * its own copy of an already migrated database.
 */
export async function startTestNode(start = "2026-06-01T09:00:00.000Z", overrides: Partial<NodeConfig> = {}) {
  const clock = new ManualEffectClock(start);
  let databaseUrl: string | undefined = overrides.databaseUrl;
  let migrationDatabaseUrl: string | undefined = overrides.migrationDatabaseUrl;
  let schema: string | undefined;
  let dropSchema: (() => Promise<void>) | undefined;
  const base = process.env.TEST_DATABASE_URL;
  if (!databaseUrl && base) {
    schema = `t_${Math.random().toString(36).slice(2, 10)}`;
    await ensureTestRoles(base);
    await createRoleSchema(base, schema, TEST_OWNER_ROLE, TEST_APP_ROLE);
    migrationDatabaseUrl = roleUrl(base, TEST_OWNER_ROLE, schema);
    databaseUrl = roleUrl(base, TEST_APP_ROLE, schema);
    dropSchema = () => runAdminPostgresSql(base, [`DROP SCHEMA IF EXISTS ${schema} CASCADE`]);
  }
  const node: GlanisNode = await createNode({
    nodeId: "node-test",
    clock,
    seed: true,
    requireIsolatedRuntimeRole: base !== undefined && overrides.databaseUrl === undefined,
    ...(databaseUrl === undefined ? { pgliteSnapshot: await pgliteSnapshot() } : {}),
    ...overrides,
    databaseUrl,
    migrationDatabaseUrl,
  });
  const url = "https://node.test";
  /** `fetch`, answered by the node in process. */
  const fetch: typeof globalThis.fetch = (input, init) => node.fetch(new Request(input, init));
  return {
    node,
    clock,
    schema,
    url,
    fetch,
    client: (token?: string | null) => createClient({ baseUrl: url, token: token ?? undefined, fetch }),
    clinician: (token: string) => createClient({ baseUrl: url, token, fetch }),
    async close() {
      await node.close();
      await dropSchema?.();
    },
  };
}

export type TestNode = Awaited<ReturnType<typeof startTestNode>>;

/** A wallet on fresh in-memory services, for tests. */
export async function openMemoryWallet(options: WalletOptions = {}): Promise<PatientWallet> {
  return PatientWallet.open(makeMemoryWalletBackend({ crypto: options.crypto }), options);
}

/**
 * The seed of a wallet's active key for an organization. Tests use it to forge objects the wallet
 * itself would refuse to sign; the app never takes a seed out of its vault.
 */
export async function walletSeed(wallet: PatientWallet, organizationId: string): Promise<string> {
  const seeds = await Effect.runPromise(wallet.internals.services.vault.exportSeeds);
  const seed = seeds.find((s) => s.organizationId === organizationId && s.status === "active");
  if (!seed) throw new Error(`No active wallet key for ${organizationId}`);
  return seed.seed;
}
