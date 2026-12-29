import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { makeSqlLayer } from "../db/database";
import { listPatients } from "../repos/patients";
import { query } from "../repos/query";
import { rowsOf } from "../repos/rows";
import { orgQuery, orgRead, orgWrite } from "../services/context";
import { startTestNode, type TestNode } from "./testing";

const NORTHSIDE = "org-northside";
const HARBOR = "org-harbor";
const base = process.env.TEST_DATABASE_URL;

type Sql = Effect.Effect<unknown, SqlError, SqlClient.SqlClient>;

const rename = query(
  (sql) => sql`UPDATE clinicians SET display_name = 'Renamed' RETURNING id`,
  (rows) => rows.length,
);
const fails = query(
  (sql) => sql`SELECT 1 / (count(*) - count(*)) FROM clinicians`,
  (rows) => rows,
);
const sleeps = query(
  (sql) => sql`SELECT pg_sleep(30) AS org_query_sleep`,
  (rows) => rows,
);
/** No organization filter: only row-level security keeps the other clinic's rows out. */
const visibleOrgs = query(
  (sql) => sql`SELECT DISTINCT organization_id AS org FROM clinicians`,
  (rows) => rowsOf({ org: Schema.String })(rows).map((r) => r.org),
);

describe("orgQuery", () => {
  let t: TestNode;
  beforeAll(async () => {
    t = await startTestNode();
    await t.clinician("dev-brandt").clinician.registerPatient({
      payload: { displayName: "Maya North", birthDate: "1990-07-05" },
    });
  });
  afterAll(() => t.close());

  it("returns what orgRead returns", async () => {
    const patients = await t.node.runEffect(orgQuery(NORTHSIDE, listPatients(NORTHSIDE)));
    expect(patients.map((p) => p.displayName)).toEqual(["Maya North"]);
    expect(patients).toEqual(await t.node.runEffect(orgRead(NORTHSIDE, listPatients(NORTHSIDE))));
  });

  it("refuses a write", async () => {
    const error = await t.node.runEffect(Effect.flip(orgQuery(NORTHSIDE, rename)));
    expect(error).toMatchObject({ reason: { cause: { code: "25006" } } });
    const names = await t.node.runEffect(
      orgRead(
        NORTHSIDE,
        Effect.flatMap(SqlClient.SqlClient, (sql) => sql`SELECT 1 FROM clinicians WHERE display_name = 'Renamed'`),
      ),
    );
    expect(names).toEqual([]);
  });

  it.each([
    ["orgRead", orgRead],
    ["orgWrite", orgWrite],
  ])("refuses to run inside %s", async (_, outer) => {
    const exit = await t.node.runEffect(Effect.exit(outer(NORTHSIDE, orgQuery(HARBOR, visibleOrgs))));
    expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
    expect(Exit.isFailure(exit) && Cause.pretty(exit.cause)).toContain("must not run inside a transaction");
  });
});

// PGlite connects as a superuser, which row-level security does not hold, and has one session.
describe.skipIf(!base).each([
  ["one connection", "0"],
  ["one multiplexed connection", "1"],
])("orgQuery isolation on PostgreSQL, %s", (_, multiplex) => {
  let t: TestNode;
  let pid: number;

  const session = Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql`
      SELECT pg_backend_pid() AS pid, current_setting('glanis.organization_id', true) AS org,
             current_setting('transaction_read_only') AS "readOnly", (SELECT count(*)::int FROM clinicians) AS rows`,
      rowsOf({ pid: Schema.Int, org: Schema.NullOr(Schema.String), readOnly: Schema.String, rows: Schema.Int }),
    ),
  );
  /** The same backend session, with nothing left of the last organization read. */
  const expectClean = async () => {
    const [state] = await t.node.runEffect(session);
    expect({ ...state, org: state?.org || null }).toEqual({ pid, org: null, readOnly: "off", rows: 0 });
  };

  beforeAll(async () => {
    vi.stubEnv("DATABASE_POOL_MAX", "1");
    vi.stubEnv("DATABASE_MULTIPLEX", multiplex);
    t = await startTestNode();
    pid = (await t.node.runEffect(session))[0]?.pid ?? 0;
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await t.close();
  });

  it("leaves no organization or read-only mode after success", async () => {
    expect(await t.node.runEffect(orgQuery(NORTHSIDE, visibleOrgs))).toEqual([NORTHSIDE]);
    await expectClean();
  });

  it("leaves none after a failing query", async () => {
    const error = await t.node.runEffect(Effect.flip(orgQuery(NORTHSIDE, fails)));
    expect(error).toMatchObject({ reason: { cause: { code: "22012" } } });
    await expectClean();
  });

  it("leaves none after an interruption", async () => {
    const admin = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
      Effect.runPromise(effect.pipe(Effect.provide(makeSqlLayer(base))));
    const fiber = await t.node.runEffect(Effect.forkDetach(orgQuery(NORTHSIDE, sleeps)));
    const sleeping = Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql`SELECT 1 FROM pg_stat_activity WHERE pid = ${pid} AND wait_event = 'PgSleep'`,
    );
    await vi.waitFor(async () => expect(await admin(sleeping)).toHaveLength(1), { timeout: 10_000 });
    const interrupted = t.node.runEffect(Fiber.interrupt(fiber));
    // A multiplexed connection lets the abandoned query finish; end it so the test need not wait for it.
    if (multiplex === "1")
      await admin(Effect.flatMap(SqlClient.SqlClient, (sql) => sql`SELECT pg_cancel_backend(${pid})`));
    await interrupted;
    await expectClean();
  });

  it("never shows one organization another's rows", async () => {
    const wrong: string[] = [];
    const saw = (label: string, orgs: readonly string[], expected: readonly string[]) =>
      Effect.sync(() => {
        if (orgs.join() !== expected.join()) wrong.push(`${label} saw ${orgs.join() || "nothing"}`);
      });
    const read = (i: number): Sql => {
      const org = i % 2 ? NORTHSIDE : HARBOR;
      if (i % 7 === 0) return Effect.ignore(orgQuery(org, fails));
      if (i % 11 === 0) return Effect.flatMap(visibleOrgs, (orgs) => saw("no organization", orgs, []));
      if (i % 13 === 0) return Effect.ignore(orgQuery(org, visibleOrgs).pipe(Effect.timeout("1 millis")));
      if (i % 17 === 0) return Effect.flatMap(orgRead(org, visibleOrgs), (orgs) => saw(`orgRead ${org}`, orgs, [org]));
      return Effect.flatMap(orgQuery(org, visibleOrgs), (orgs) => saw(`orgQuery ${org}`, orgs, [org]));
    };
    await t.node.runEffect(
      Effect.forEach(
        Array.from({ length: 1000 }, (_, i) => i),
        read,
        { concurrency: 40, discard: true },
      ),
    );
    expect(wrong).toEqual([]);
    await expectClean();
  });
});
