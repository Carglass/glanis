import { DatabaseSync } from "node:sqlite";
import * as PgClient from "@effect/sql-pg/PgClient";
import * as PgliteClient from "@effect/sql-pglite/PgliteClient";
import { PGlite } from "@electric-sql/pglite";
import { type Client, createClient, type DraftInput } from "@glanis/api-contract";
import { ClinicianId, type ClinicianLabel, type Coding, OrganizationId, type Subject } from "@glanis/domain";
import {
  makeMemoryWalletBackend,
  PatientWallet,
  type SqlDriver,
  type SqlParam,
  type WalletOptions,
} from "@glanis/patient-core";
import type * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import { migrate } from "../db/migrate";
import { createNode, type GlanisNode, type NodeConfig } from "../node";
import { nowIso, orgTransaction } from "../services/context";
import { openEncounterAtCheckIn } from "../services/encounters/check-in";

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

/** Runs DDL as the schema owner: the admin connection on PostgreSQL, the node itself on PGlite. */
export async function runAsSchemaOwner(t: TestNode, statements: readonly string[]): Promise<void> {
  const base = process.env.TEST_DATABASE_URL;
  if (t.schema && base) return runAdminPostgresSql(base, statements);
  await t.node.runEffect(
    Effect.flatMap(SqlClient.SqlClient, (sql) =>
      Effect.forEach(statements, (stmt) => sql.unsafe(stmt).unprepared, { concurrency: 1, discard: true }),
    ),
  );
}

/** Every message in an error's chain of causes. */
export function errorDetail(err: unknown): string {
  const parts: string[] = [];
  let cur: unknown = err;
  for (let i = 0; i < 6 && cur; i++) {
    if (typeof cur === "object") {
      if ("message" in cur && typeof cur.message === "string") parts.push(cur.message);
      if ("reason" in cur && cur.reason) cur = cur.reason;
      else if ("cause" in cur && cur.cause) cur = cur.cause;
      else break;
    } else break;
  }
  return parts.join(" | ");
}

/** Migration-owner and runtime roles every PostgreSQL test node uses. */
const TEST_OWNER_ROLE = "glanis_test_owner";
const TEST_APP_ROLE = "glanis_test_app";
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

/** Opens a Northside visit for `subject` with Dr. Brandt, as the front desk's check-in does. */
export const checkIn = (
  t: TestNode,
  subject: Subject,
  opts: { appointmentId?: string | null; visitType?: string | null; reason?: string | null } = {},
) =>
  t.node.runEffect(
    orgTransaction(
      "org-northside",
      Effect.flatMap(nowIso, (at) =>
        openEncounterAtCheckIn({
          organizationId: OrganizationId.make("org-northside"),
          subject,
          appointmentId: opts.appointmentId === undefined ? `appt-${subject}` : opts.appointmentId,
          clinicianId: ClinicianId.make("clin-brandt"),
          visitType: opts.visitType ?? null,
          reasonForVisit: opts.reason ?? null,
          source: "front-desk",
          actor: { kind: "clinician", id: "clin-desk" },
          at,
        }),
      ),
    ),
  );

/** Opens a visit for `subject` and places a laboratory order from it, as Dr. Brandt. */
export async function placeLabOrder(
  t: TestNode,
  subject: Subject,
  code: Coding,
  labels: readonly ClinicianLabel[] = [],
) {
  const { encounterId } = await checkIn(t, subject, { appointmentId: null });
  const [params, doctor] = [{ encounterId }, t.clinician("dev-brandt")];
  const diagnosis = { system: "http://hl7.org/fhir/sid/icd-10-cm", code: "I10" };
  const { revision } = await doctor.encounters.get({ params });
  const rooming = {
    chiefComplaint: "Check",
    vitals: {},
    medicationReconciliation: [],
    allergyReview: { state: "no-known-allergies" as const, items: [], added: [] },
  };
  const saved = await doctor.encounters.saveRooming({ params, payload: { expectedRevision: revision, rooming } });
  const roomed = await doctor.encounters.completeRooming({ params, payload: { expectedRevision: saved.revision } });
  await doctor.encounters.saveDocumentation({
    params,
    payload: {
      expectedRevision: roomed.revision,
      documentation: {
        ...roomed.documentation,
        diagnoses: [{ code: diagnosis, title: "Hypertension", primary: true, addToProblemList: false }],
      },
    },
  });
  const expectedBy = t.clock.now().toISOString().slice(0, 10);
  const { id: orderId } = await doctor.labOrders.draft({
    params,
    payload: {
      submissionId: crypto.randomUUID(),
      title: "Test",
      code,
      instructions: "None",
      diagnoses: [diagnosis],
      expectedBy,
      labels,
    },
  });
  await doctor.labOrders.authorize({ params: { orderId } });
  return { orderId, encounterId };
}

/** Drafts a record for `subject` and signs it off. */
export async function signRecord(
  clinician: Client["clinician"],
  subject: Subject,
  record: Omit<DraftInput, "labels"> & Partial<Pick<DraftInput, "labels">>,
) {
  const draft = await clinician.createDraft({
    params: { subject },
    payload: { clientDraftId: crypto.randomUUID(), labels: [], ...record },
  });
  return clinician.signOffDraft({ params: { draftId: draft.id }, payload: { expectedRevision: draft.revision } });
}

/** A wallet on fresh in-memory services, for tests. */
export async function openMemoryWallet(options: WalletOptions = {}): Promise<PatientWallet> {
  return PatientWallet.open(makeMemoryWalletBackend({ crypto: options.crypto }), options);
}

/** The wallet's SQL driver over a file, on `node:sqlite` (which ignores the SQLCipher key). */
export function makeNodeSqliteDriver(path: string, log: string[] = []): { driver: SqlDriver; raw: DatabaseSync } {
  const raw = new DatabaseSync(path);
  const driver: SqlDriver = {
    exec: async (sql) => {
      log.push(sql.trim());
      raw.exec(sql);
    },
    run: async (sql, params = []) => {
      log.push(sql.trim());
      raw.prepare(sql).run(...params);
    },
    getAll: async <T extends Record<string, unknown>>(sql: string, params: readonly SqlParam[] = []) => {
      log.push(sql.trim());
      return raw.prepare(sql).all(...params) as unknown as T[];
    },
    close: async () => {
      raw.close();
    },
  };
  return { driver, raw };
}

export const conn = (wallet: PatientWallet, orgId: string) => {
  const c = wallet.connections().find((x) => x.organizationId === orgId);
  if (!c) throw new Error(`No connection to ${orgId}`);
  return c;
};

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
