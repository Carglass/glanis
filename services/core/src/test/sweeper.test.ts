import * as PgClient from "@effect/sql-pg/PgClient";
import { base64urlEncode } from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { Connection } from "effect/sql/SqlConnection";
import { SqlError, UnknownError } from "effect/sql/SqlError";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { CryptoNodeLive } from "../crypto/node";
import { rowsOf } from "../repos/rows";
import { insertLoginState, insertSession, revokeSession } from "../repos/sessions";
import { orgRead, orgWrite } from "../services/context";
import { sweepEndedSessions, sweepLoginStates } from "../services/sessions";
import { runSweeps } from "../services/sweeper";
import { startTestNode, type TestNode } from "./testing";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

describe("auth state sweeps", () => {
  let t: TestNode;
  const at = (offset: number) => new Date(t.clock.now().getTime() + offset).toISOString();

  beforeEach(async () => {
    t = await startTestNode();
  });
  afterEach(() => t.close());

  const addSession = (id: string, org: string, clinicianId: string, expires: number, revoked?: number) =>
    t.node.runEffect(
      orgWrite(
        org,
        Effect.gen(function* () {
          yield* insertSession({
            id,
            tokenHash: `hash-${id}`,
            organizationId: org,
            clinicianId,
            method: "dev",
            createdAt: at(-3 * DAY),
            expiresAt: at(expires),
          });
          if (revoked !== undefined) yield* revokeSession(id, at(revoked));
        }),
      ),
    );
  const sessionIds = async (org: string) => {
    const rows = await t.node.runEffect(
      orgRead(
        org,
        Effect.flatMap(SqlClient.SqlClient, (sql) =>
          Effect.map(
            sql`SELECT id FROM clinician_sessions WHERE organization_id = ${org} ORDER BY id`,
            rowsOf({ id: Schema.String }),
          ),
        ),
      ),
    );
    return rows.map((r) => r.id);
  };
  const addLoginState = (refHash: string, expires: number) =>
    t.node.runEffect(
      insertLoginState({
        refHash,
        state: "state",
        nonce: "nonce",
        codeVerifier: "verifier",
        previousSessionHash: null,
        createdAt: at(-HOUR),
        expiresAt: at(expires),
      }),
    );
  const loginStates = async () => {
    const rows = await t.node.runEffect(
      Effect.flatMap(SqlClient.SqlClient, (sql) =>
        Effect.map(sql`SELECT ref_hash FROM oidc_login_states ORDER BY ref_hash`, rowsOf({ ref_hash: Schema.String })),
      ),
    );
    return rows.map((r) => r.ref_hash);
  };

  it("deletes sessions that ended over 24 hours ago in every hosted organization, and nothing else", async () => {
    for (const [org, clinician] of [
      ["org-northside", "clin-brandt"],
      ["org-harbor", "clin-okafor"],
    ] as const) {
      await addSession(`${org}-expired-old`, org, clinician, -DAY - 1);
      await addSession(`${org}-expired-recent`, org, clinician, -DAY + 1);
      await addSession(`${org}-revoked-old`, org, clinician, HOUR, -DAY - 1);
      await addSession(`${org}-revoked-recent`, org, clinician, HOUR, -DAY + 1);
      await addSession(`${org}-live`, org, clinician, HOUR);
    }
    await addLoginState("expired", -1);

    await t.node.runEffect(sweepEndedSessions);

    for (const org of ["org-northside", "org-harbor"]) {
      expect(await sessionIds(org)).toEqual([`${org}-expired-recent`, `${org}-live`, `${org}-revoked-recent`]);
    }
    expect(await loginStates()).toEqual(["expired"]);
  });

  it("deletes login states as soon as they expire, and no session", async () => {
    await addLoginState("expired", -1);
    await addLoginState("pending", 1);
    await addSession("ended", "org-northside", "clin-brandt", -2 * DAY);

    await t.node.runEffect(sweepLoginStates);

    expect(await loginStates()).toEqual(["pending"]);
    expect(await sessionIds("org-northside")).toEqual(["ended"]);
  });
});

describe("sweep cadence", () => {
  const INTERVAL = 30_000;
  const PUBLIC_KEY = base64urlEncode(new Uint8Array(2592));
  const GRANTS = "FROM grants";
  const LOGIN_STATES = "DELETE FROM oidc_login_states";
  const SESSIONS = "DELETE FROM clinician_sessions";

  /** Runs the sweeps on a test clock, over a client that answers at once, with one hosted organization. */
  const withSweeps = (
    body: (h: {
      /** How many statements containing `text` ran since the last call for it. */
      readonly ran: (text: string) => number;
      /** Makes statements containing `text` fail, or none. */
      readonly fail: (text: string | undefined, how?: "error" | "defect") => void;
    }) => Effect.Effect<void>,
  ) =>
    Effect.gen(function* () {
      let statements: string[] = [];
      let failing: { text: string; how: "error" | "defect" } | undefined;
      const execute = (sql: string) =>
        Effect.suspend((): Effect.Effect<readonly unknown[], SqlError> => {
          statements.push(sql);
          if (failing && sql.includes(failing.text)) {
            return failing.how === "defect"
              ? Effect.die(new Error("defect"))
              : Effect.fail(new SqlError({ reason: new UnknownError({ cause: new Error("down") }) }));
          }
          return Effect.succeed(
            sql.includes("glanis_list_organizations")
              ? [{ id: "org-1", name: "One", public_key: PUBLIC_KEY, hosted: true }]
              : [],
          );
        });
      const connection: Connection = {
        execute,
        executeRaw: execute,
        executeUnprepared: execute,
        executeValues: () => Effect.succeed([]),
        executeValuesUnprepared: () => Effect.succeed([]),
        executeStream: () => Stream.empty,
      };
      const sql = yield* SqlClient.make({
        acquirer: Effect.succeed(connection),
        compiler: PgClient.makeCompiler(),
        driver: "pg",
        spanAttributes: [],
      });
      yield* Effect.forkScoped(runSweeps(INTERVAL).pipe(Effect.provideService(SqlClient.SqlClient, sql)));
      yield* TestClock.adjust(0);
      yield* body({
        ran: (text) => {
          const count = statements.filter((s) => s.includes(text)).length;
          statements = statements.filter((s) => !s.includes(text));
          return count;
        },
        fail: (text, how = "error") => {
          failing = text === undefined ? undefined : { text, how };
        },
      });
    }).pipe(Effect.scoped, Effect.provide([TestClock.layer(), CryptoNodeLive, Reactivity.layer]), Effect.runPromise);

  it("sweeps ended sessions at startup and hourly, and the rest on every interval", () =>
    withSweeps(({ ran }) =>
      Effect.gen(function* () {
        expect([ran(GRANTS), ran(LOGIN_STATES), ran(SESSIONS)]).toEqual([1, 1, 1]);
        yield* TestClock.adjust(HOUR - 1);
        expect([ran(GRANTS), ran(LOGIN_STATES), ran(SESSIONS)]).toEqual([119, 119, 0]);
        yield* TestClock.adjust(1);
        expect([ran(GRANTS), ran(LOGIN_STATES), ran(SESSIONS)]).toEqual([1, 1, 1]);
        yield* TestClock.adjust(HOUR);
        expect(ran(SESSIONS)).toBe(1);
      }),
    ));

  it.each(["error", "defect"] as const)("retries a failed session sweep on the short interval (%s)", (how) =>
    withSweeps(({ ran, fail }) =>
      Effect.gen(function* () {
        ran(SESSIONS);
        fail(SESSIONS, how);
        yield* TestClock.adjust(HOUR);
        expect(ran(SESSIONS)).toBe(1);
        ran(GRANTS);
        ran(LOGIN_STATES);
        yield* TestClock.adjust(2 * INTERVAL);
        expect([ran(GRANTS), ran(LOGIN_STATES), ran(SESSIONS)]).toEqual([2, 2, 2]);
        fail(undefined);
        yield* TestClock.adjust(INTERVAL);
        expect(ran(SESSIONS)).toBe(1);
        yield* TestClock.adjust(HOUR - 1);
        expect(ran(SESSIONS)).toBe(0);
        yield* TestClock.adjust(1);
        expect(ran(SESSIONS)).toBe(1);
      }),
    ),
  );

  it("keeps every other sweep going when the organization listing or the login state sweep fails", () =>
    withSweeps(({ ran, fail }) =>
      Effect.gen(function* () {
        const listing = "glanis_list_organizations";
        for (const text of [GRANTS, LOGIN_STATES, SESSIONS, listing]) ran(text);
        fail(listing);
        yield* TestClock.adjust(2 * INTERVAL);
        expect([ran(listing), ran(LOGIN_STATES)]).toEqual([2, 2]);
        fail(LOGIN_STATES);
        yield* TestClock.adjust(HOUR);
        expect([ran(GRANTS), ran(LOGIN_STATES), ran(SESSIONS)]).toEqual([120, 120, 1]);
      }),
    ));
});
