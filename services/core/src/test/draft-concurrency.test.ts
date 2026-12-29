import type { Subject } from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { devClinicianById, revokeSession } from "../repos/sessions";
import { createDraft, editDraft, signOff } from "../services/clinical";
import { orgTransaction, orgWrite } from "../services/context";
import {
  authenticateSession,
  CurrentClinicianSession,
  createSession,
  DEFAULT_SESSION_POLICY,
} from "../services/sessions";
import { startTestNode, type TestNode } from "./testing";

const ORG = "org-northside";
const fields = (title: string) =>
  ({ category: "conditions", labels: [], content: { title, clinicalStatus: "active" } }) as const;

/** PGlite has a single connection, so only PostgreSQL can run two transactions at once. */
const pgDescribe = process.env.TEST_DATABASE_URL ? describe : describe.skip;

pgDescribe("draft saves without the clinic lock (PostgreSQL)", () => {
  let t: TestNode;
  let subject: Subject;
  beforeEach(async () => {
    t = await startTestNode();
    ({ subject } = await doctor().registerPatient({ payload: { displayName: "Draft race", birthDate: "1980-01-01" } }));
  });
  afterEach(() => t.close());

  const doctor = () => t.clinician("dev-brandt").clinician;
  const nurse = () => t.clinician("dev-moreau").clinician;
  const create = (key: string, title = key) =>
    doctor().createDraft({ params: { subject }, payload: { ...fields(title), clientDraftId: key } });

  const signIn = async () => {
    const clinician = await t.node.runEffect(devClinicianById("clin-brandt"));
    if (!clinician) throw new Error("The seeded physician is missing");
    const { token } = await t.node.runEffect(createSession(clinician, "dev", DEFAULT_SESSION_POLICY));
    return t.node.runEffect(authenticateSession(token, DEFAULT_SESSION_POLICY));
  };

  /** Waits until `count` transactions queue behind the calling one, directly or behind each other. */
  const waitForBlocked = (count: number) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const waiting = sql`
        WITH RECURSIVE queue AS (
          SELECT pg_backend_pid() AS pid
          UNION
          SELECT l.pid FROM pg_locks l JOIN queue q ON q.pid = ANY(pg_blocking_pids(l.pid)) WHERE NOT l.granted
        )
        SELECT pid FROM queue WHERE pid <> pg_backend_pid()`;
      for (let i = 0; (yield* waiting).length < count; i++) {
        if (i === 500) return yield* Effect.die(`fewer than ${count} saves waited on this transaction`);
        yield* Effect.sleep(10);
      }
    });

  it("never leaves both a signed version and a draft when sign-off races an edit and a create retry", async () => {
    for (let i = 0; i < 40; i++) {
      const draft = await create(`race-${i}`);
      const params = { draftId: draft.id };
      const expectedRevision = draft.revision;
      const start = <A>(run: () => Promise<A>) =>
        new Promise((resolve) => setTimeout(resolve, Math.random() * 6)).then(run);
      const [signed, edited, retried] = await Promise.allSettled([
        start(() => doctor().signOffDraft({ params, payload: { expectedRevision } })),
        start(() => nurse().updateDraft({ params, payload: { ...fields(`edited-${i}`), expectedRevision } })),
        start(() => create(`race-${i}`)),
      ]);
      const chart = await doctor().chart({ params: { subject } });
      const versions = chart.records.filter((r) => r.header.body.recordId === draft.id);
      const drafts = chart.drafts.filter((d) => d.id === draft.id);
      const titles = [versions, drafts].map((rows) => rows.map((r) => r.content.title));
      // Either the reviewed text was signed, or the edit won and stays a draft.
      if (signed.status === "fulfilled") {
        expect(edited.status).toBe("rejected");
        expect(titles).toEqual([[`race-${i}`], []]);
      } else {
        expect(signed.reason).toMatchObject({ status: 409 });
        expect(edited.status).toBe("fulfilled");
        expect(titles).toEqual([[], [`edited-${i}`]]);
      }
      if (retried.status === "rejected") expect(retried.reason).toMatchObject({ status: 409 });
    }
  });

  it.each(["before", "after"] as const)(
    "refuses saves that wait on a sign-off, starting %s it deletes the draft",
    async (when) => {
      const draft = await create("waiting");
      const { principal } = await signIn();
      let saves: Promise<PromiseSettledResult<unknown>[]> | undefined;
      const save = () =>
        Promise.allSettled([
          create("waiting"),
          nurse().updateDraft({
            params: { draftId: draft.id },
            payload: { ...fields("Late edit"), expectedRevision: draft.revision },
          }),
        ]);
      const startSaves = Effect.suspend(() => {
        saves = save();
        return waitForBlocked(2);
      });
      await t.node.runEffect(
        orgTransaction(
          ORG,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`SELECT 1 FROM drafts WHERE id = ${draft.id} FOR UPDATE`;
            if (when === "before") yield* startSaves;
            yield* signOff(principal, draft.id, draft.revision);
            if (when === "after") yield* startSaves;
          }),
        ),
      );
      const [retried, edited] = (await saves) ?? [];
      expect(retried).toMatchObject({ status: "rejected", reason: { status: 409 } });
      expect(edited).toMatchObject({ status: "rejected", reason: { status: 404 } });
      const chart = await doctor().chart({ params: { subject } });
      expect(chart.drafts).toEqual([]);
      expect(chart.records.map((r) => r.content.title)).toEqual(["waiting"]);
    },
  );

  const suspend = () =>
    Effect.flatMap(SqlClient.SqlClient, (sql) => sql`UPDATE clinicians SET active = false WHERE id = 'clin-brandt'`);
  const revoke = (sessionId: string) => revokeSession(sessionId, t.clock.now().toISOString());

  it.each([
    ["suspension", suspend, /Staff authorization changed/],
    ["session revocation", revoke, /Staff session ended/],
  ] as const)("refuses saves that wait during a %s", async (_name, change, message) => {
    const draft = await create("kept");
    const { principal, info } = await signIn();
    const inSession = Effect.provideService(CurrentClinicianSession, info);
    const meanwhile: Effect.Effect<unknown, SqlError, SqlClient.SqlClient> = change(info.sessionId);
    const save = () =>
      Promise.allSettled([
        t.node.runEffect(createDraft(principal, subject, { ...fields("New"), clientDraftId: "new" }).pipe(inSession)),
        t.node.runEffect(
          editDraft(principal, draft.id, { ...fields("Edited"), expectedRevision: draft.revision }).pipe(inSession),
        ),
      ]);
    let saves: Promise<PromiseSettledResult<unknown>[]> | undefined;
    await t.node.runEffect(
      orgWrite(
        ORG,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`SELECT 1 FROM clinicians WHERE id = 'clin-brandt' FOR UPDATE`;
          saves = save();
          yield* waitForBlocked(2);
          yield* meanwhile;
        }),
      ),
    );
    for (const save of (await saves) ?? []) {
      expect(save.status).toBe("rejected");
      expect(String((save as PromiseRejectedResult).reason)).toMatch(message);
    }
    expect((await nurse().chart({ params: { subject } })).drafts).toEqual([draft]);
  });

  it("saves a draft while another transaction holds the clinic lock", async () => {
    await t.node.runEffect(
      orgTransaction(
        ORG,
        Effect.promise(async () => {
          const draft = await create("unblocked");
          const edited = await doctor().updateDraft({
            params: { draftId: draft.id },
            payload: { ...fields("Edited"), expectedRevision: draft.revision },
          });
          expect(edited.content.title).toBe("Edited");
        }).pipe(Effect.timeout("5 seconds")),
      ),
    );
  });
});
